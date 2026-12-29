// The fleet coordinator. It owns tasks, attempts, seats, messages and the inbox, and reads
// Wisdom for evidence. The agents themselves are unmodified Claude Code, Codex or Pi; each
// harness's specifics live in its adapter (harness/*.ts).
//
// Two roles:
//   lead    the orchestrator (lead.ts) and the developer's only contact: one interactive session
//           in the main checkout that creates, stops and messages workers and reads their
//           recorded sessions. The fleet tells it what happens to workers with "[fleet]" notices.
//   worker  does one task in its own git worktree, headless: each message from the lead runs one
//           turn (claude -p, codex exec, pi -p) that resumes the same session, prints JSON events
//           to the attempt's stream file and exits. It has two fleet tools: ask_human (answered by
//           the lead) and report. Workers never talk to each other, and the developer never talks
//           to a worker: their messages, questions and permissions all go through the lead.
// What shapes each agent's decisions (instructions, memory, skills, settings) is recorded at
// launch, at its report and when it exits (persona.ts).

import { createHmac, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { Db, now, shortId, type Attempt, type HarnessId, type Interaction, type MessageSource, type Task } from "./db.ts";
import * as g from "./git.ts";
import { type RepoPaths } from "./paths.ts";
import { killTree, launchSeat, pidAlive, readSeatInfo, SeatConnection } from "./seats.ts";
import { sessionEvidence, type SessionEvidence } from "./wisdom.ts";
import { claimsCheck, staleCheck, DEFAULT_CHECK_PATTERN, type WorkerReport } from "./checks.ts";
import { adapterFor, isHarness } from "./harness/index.ts";
import { codexHookStatus, hookFlags } from "./harness/codex.ts";
import { hookCommand } from "./harness/claude.ts";
import { diffPersona, PersonaStore, type PersonaChange, type PersonaItem, type SourceSpec } from "./persona.ts";
import { leadInstructions, notice, workerInstructions } from "./lead.ts";
import * as box from "./sandbox.ts";
import { onPath } from "./harness/util.ts";
import type { SeatLaunch } from "./harness/types.ts";
import { lastTurn } from "./stream.ts";
import { Intents } from "./intents.ts";
import { afterHandover, contextTokens, leadHandover, MAX_CUTS, OVER, parseBudget, tokensText, TOO_SMALL, workerHandover } from "./budget.ts";
import * as knowledge from "./knowledge.ts";
import { loadFactory, personaOf, rosterText, type Factory, type Persona } from "./factory.ts";

export type FleetOptions = {
  db: Db;
  paths: RepoPaths;
  url: string; // daemon base URL the seats call back to
  token: string; // internal secret: seat tokens are derived from it
};

const READY_QUIET_MS = 1200;
const ACCEPT_TIMEOUT_MS = 45_000;
const STARTUP_TIMEOUT_MS = 40_000;
const LIVE = ["starting", "idle", "working"];
export const LEAD_TASK = "lead";

export const DEFAULTS: Record<string, string> = {
  maxParallel: "3",
  defaultHarness: "claude",
  claudeBin: process.platform === "win32" ? "claude.exe" : "claude",
  codexBin: "",
  piBin: "",
  model: "",
  codexModel: "",
  piModel: "",
  permissionMode: "",
  codexSandbox: "",
  codexApproval: "",
  codexHookTrust: "review",
  leadHarness: "",
  leadModel: "",
  leadAnswersPermissions: "off",
  sandbox: "", // docker or podman: workers run in a container, without permission prompts
  sandboxImage: box.DEFAULT_IMAGE,
  sandboxShareLogins: "off", // on: copy your harness logins into each sandbox's private home
  sandboxNetwork: "open", // open, allowlist (model APIs + sandboxAllow only), or a network name
  sandboxAllow: "", // more hosts for the allowlist, comma-separated (*.example.com for subdomains)
  sandboxCpus: "", // e.g. 2
  sandboxMemory: "", // e.g. 4g
  sandboxPids: "", // e.g. 512
  intentAfterHours: "5", // a session quiet this long gets its intent written; 0 turns it off
  intentModel: "claude-haiku-5-5",
  workerBudget: "120k", // context size at which a session is continued in a new one; 0: never
  leadBudget: "200k",
  checkCommand: "",
  setupCommand: "",
};

function normText(s: string): string {
  return s
    .replace(/<\/?pasted_content[^>]*>/g, " ") // Claude wraps a multi-line paste in these tags
    .replace(/\r\n?/g, "\n")
    .replace(/\s+/g, " ")
    .trim();
}

function summarizeTool(name: string, input: Record<string, unknown> | undefined): string {
  const i = input ?? {};
  const pick = i.command ?? i.cmd ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.description ?? "";
  const s = typeof pick === "string" ? pick : JSON.stringify(pick);
  return `${name}${s ? ` ${s.length > 90 ? s.slice(0, 87) + "…" : s}` : ""}`;
}

type LiveSeat = {
  conn: SeatConnection | null;
  sessionStarted: boolean;
  lastOutput: number;
  reconnecting: boolean;
  startupTimer?: NodeJS.Timeout;
  /** A resumed Codex session with nothing to send: no hook fires until a prompt, so a quiet terminal means ready. */
  readyOnQuiet?: boolean;
  /** A headless turn's Stop hook arrived (it already told the lead how the turn ended). */
  stopSeen?: boolean;
};

const STREAM_FILE = "stream.ndjson";
const TURN_ERR_FILE = "turn.err.log";

function tailOf(file: string, bytes: number): string {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, bytes);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

const LEAD_IN: Record<MessageSource, string> = {
  developer: "The developer's request is pasted below. Treat it as their own words.",
  lead: "A message from your lead, who coordinates this fleet for the developer, is pasted below.",
  fleet: "Fleet notices are pasted below.",
};

export class Fleet extends EventEmitter {
  readonly db: Db;
  readonly paths: RepoPaths;
  readonly repo: string;
  readonly personas: PersonaStore;
  readonly intents: Intents;
  private url: string;
  private token: string;
  private seats = new Map<string, LiveSeat>();
  private waiters = new Map<string, Set<() => void>>();
  private delivering = new Set<string>();
  private scheduling = false;
  /** How long the lead's terminal must be still before its full session is replaced. Shorter in tests. */
  leadSwapQuietMs = 10_000;
  /** Attempts whose session is being continued in a new one, and those where that failed: they go on until their next turn ends. */
  private handing = new Set<string>();
  private keepSession = new Set<string>();
  /** Containers being stopped: a new turn waits for that, or it would start in one about to end. */
  private stopping = new Map<string, Promise<void>>();

  constructor(o: FleetOptions) {
    super();
    this.setMaxListeners(100);
    this.db = o.db;
    this.paths = o.paths;
    this.repo = o.paths.repo;
    this.url = o.url;
    this.token = o.token;
    this.personas = new PersonaStore(o.paths.blobs);
    this.intents = new Intents(this);
  }

  setting(key: string): string {
    return this.db.getSetting(key) || DEFAULTS[key] || "";
  }

  private changed(reason: string) {
    this.emit("change", reason);
  }

  /** Workers run headless (one process per turn); the lead runs in an interactive terminal. */
  isHeadless(a: Attempt): boolean {
    return this.db.getTask(a.task_id)?.role === "worker";
  }

  /** A worker's stream file: turn markers and the harness's JSON events. */
  streamFile(attemptId: string): string {
    return path.join(this.paths.seats, attemptId, STREAM_FILE);
  }

  log(attemptId: string | null, type: string, data: unknown) {
    this.db.insertEvent(attemptId, type, data);
  }

  // ------------------------------------------------------------ seat tokens

  /** Each seat gets its own token, so a seat can act only as its own attempt. */
  seatToken(attemptId: string): string {
    return createHmac("sha256", this.token).update(`seat:${attemptId}`).digest("hex");
  }

  verifySeat(attemptId: string, token: string): boolean {
    if (!attemptId || !token) return false;
    const want = Buffer.from(this.seatToken(attemptId));
    const got = Buffer.from(token);
    return want.length === got.length && timingSafeEqual(want, got);
  }

  // ------------------------------------------------------------------ tasks

  async createTask(input: {
    prompt: string;
    title?: string;
    criteria?: string[];
    base?: string;
    start?: boolean;
    harness?: string;
    model?: string;
    persona?: string;
    createdBy?: string;
    /** The lead's session and turn that asked for it, see turnOf. */
    instructedBy?: string;
    /** Earlier sessions the worker may read in full: session or task ids. */
    sessions?: string[];
  }): Promise<Task> {
    const prompt = input.prompt.trim();
    if (!prompt) throw new Error("a task needs a prompt");
    // A persona from the factory sets the harness, model and standing criteria, unless the task says otherwise.
    const factory = this.factory();
    const personaId = input.persona?.trim() || factory?.defaultPersona;
    let persona: Persona | undefined;
    if (personaId) {
      if (!factory) throw new Error(`there is no factory (.fleet/factory.yaml), so there is no persona "${personaId}": fleet init writes one`);
      persona = personaOf(factory, personaId);
      if (!persona) throw new Error(`no persona "${personaId}" in .fleet/factory.yaml (personas: ${factory.personas.map((p) => p.id).join(", ") || "none"})`);
    }
    const harness = input.harness || persona?.harness || this.setting("defaultHarness");
    if (!isHarness(harness)) throw new Error(`unknown harness "${harness}": use claude, codex or pi`);
    const baseRef = input.base ?? (await g.currentBranch(this.repo));
    const baseCommit = await g.resolveCommit(this.repo, baseRef);
    const id = shortId("t");
    const title = (input.title ?? prompt.split("\n")[0]).slice(0, 80);
    const criteria = [...(input.criteria ?? []), ...(persona?.criteria ?? [])].map((c) => c.trim()).filter(Boolean);
    this.db.insertTask({
      id, title, prompt, criteria: [...new Set(criteria)],
      base_ref: baseRef, base_commit: baseCommit, status: "queued", harness, role: "worker",
      model: input.model?.trim() || persona?.model || null, persona: persona?.id ?? null, instructed_by: input.instructedBy ?? null, sessions: this.intents.grants(input.sessions ?? []), created_by: input.createdBy ?? "developer",
    });
    this.log(null, "task.created", { id, title, baseRef, baseCommit, harness, persona: persona?.id, by: input.createdBy ?? "developer" });
    this.changed("task");
    if (input.start === false) this.db.updateTask(id, { status: "active" }); // held: not picked up by the scheduler
    else void this.schedule();
    return this.db.getTask(id)!;
  }

  /** Starts queued worker tasks while there is capacity. Idempotent: a task with a live attempt is never started twice. */
  async schedule(): Promise<void> {
    if (this.scheduling) return;
    this.scheduling = true;
    try {
      for (;;) {
        // Workers with a message waiting go first: started work is finished before new work starts.
        const taken = [...this.busyWorkers(), ...this.waitingWorkers()];
        if (taken.length >= this.maxParallel()) break;
        const next = this.db.listTasks().find((t) => t.status === "queued" && t.role === "worker" && !this.personaFull(t, taken));
        if (!next) break;
        this.db.updateTask(next.id, { status: "active" });
        try {
          await this.startAttempt(next, { fresh: true });
        } catch (e) {
          this.log(null, "attempt.start_failed", { task: next.id, error: String(e) });
          this.notifyLead(`${next.id} (${next.title}) could not start: ${String(e).slice(0, 300)}`);
          this.changed("error");
        }
      }
    } finally {
      this.scheduling = false;
    }
  }

  private maxParallel(): number {
    return Math.max(1, Number(this.setting("maxParallel")) || 3);
  }

  /** Workers that hold a slot: those with a turn running or about to. An idle worker has no process and holds none. */
  private busyWorkers(): Attempt[] {
    return this.db.liveWorkerAttempts().filter((a) => a.state !== "idle" || this.delivering.has(a.id) || this.handing.has(a.id) || this.seats.has(a.id));
  }

  /** Idle workers with a message to take, which could take it as soon as a slot is free. */
  private waitingWorkers(): Attempt[] {
    const busy = this.busyWorkers();
    return this.db.liveWorkerAttempts().filter(
      (a) =>
        !busy.some((b) => b.id === a.id) &&
        !this.db.openInteractions(a.id).length &&
        this.db.messagesFor(a.id).some((m) => m.state === "pending") &&
        !this.personaFull(this.db.getTask(a.task_id)!, busy),
    );
  }

  /** Why a queued task, or an idle worker with a message to take, is not running yet. */
  queuedReason(task: Task): string | null {
    const a = task.status === "active" && task.role === "worker" && task.current_attempt ? this.db.getAttempt(task.current_attempt) : undefined;
    const message = a?.state === "idle" && this.db.messagesFor(a.id).some((m) => m.state === "pending");
    if (task.status !== "queued" && !message) return null;
    const max = this.maxParallel();
    const busy = this.busyWorkers();
    if (message && busy.some((b) => b.id === a.id)) return null;
    const what = message ? "its message waits" : "waiting";
    if (busy.length >= max) return `${what} for a free slot (${busy.length} of ${max} running)`;
    const full = this.personaFull(task, busy);
    if (full) return message ? `${what}: ${full}` : `waiting: ${full}`;
    return message ? null : "starting";
  }

  /** The repo's factory (.fleet/factory.yaml), read fresh each time; null when there is none. Throws when it is broken. */
  factory(): Factory | null {
    return loadFactory(this.repo);
  }

  /** The factory as the board shows it: the roster, or what is wrong with the file. */
  private factoryView() {
    try {
      const f = this.factory();
      return f && {
        name: f.name, error: null, defaultPersona: f.defaultPersona ?? null,
        lead: { harness: f.lead.harness ?? null, model: f.lead.model ?? null },
        personas: f.personas.map((p) => ({ id: p.id, summary: p.summary, harness: p.harness ?? null, model: p.model ?? null, max: p.max ?? null, skills: p.skills.map((s) => path.basename(s)) })),
      };
    } catch (e) {
      return { name: null, error: (e as Error).message, defaultPersona: null, lead: { harness: null, model: null }, personas: [] };
    }
  }

  /** Why a task's persona has no free place (its `max` is reached), or null. */
  private personaFull(task: Task, busy: Attempt[]): string | null {
    if (!task.persona) return null;
    let persona: Persona | undefined;
    try {
      persona = personaOf(this.factory(), task.persona);
    } catch {
      return null; // a broken factory is reported where it is used, not here
    }
    if (!persona?.max) return null;
    const running = busy.filter((a) => this.db.getTask(a.task_id)?.persona === task.persona).length;
    return running >= persona.max ? `${running} of ${persona.max} ${task.persona} workers running` : null;
  }

  // --------------------------------------------------------------- attempts

  private async startAttempt(task: Task, opts: { fresh: boolean; firstMessage?: string; continues?: string }): Promise<Attempt> {
    const prev = task.current_attempt ? this.db.getAttempt(task.current_attempt) : undefined;
    if (prev && LIVE.includes(prev.state) && prev.id !== opts.continues) throw new Error(`task ${task.id} already has a live attempt (${prev.id})`);
    const adapter = adapterFor(task.harness);
    const n = this.db.attemptsFor(task.id).length + 1;
    const id = shortId("a");
    const sessionId = adapter.namesOwnSession ? `pending-${id}` : crypto.randomUUID();
    let worktree: string;
    let branch: string;
    if (task.role === "lead") {
      worktree = this.repo; // the lead reads the main checkout and changes nothing in it
      branch = await g.currentBranch(this.repo).catch(() => "");
    } else if (!opts.fresh && prev && (await g.worktreeExists(prev.worktree))) {
      worktree = prev.worktree; // a retry keeps its work unless a fresh start is asked for
      branch = prev.branch;
    } else {
      branch = `fleet/${task.id}-${n}`;
      worktree = path.join(this.paths.worktrees, `${task.id}-${n}`);
      await g.createWorktree(this.repo, worktree, branch, task.base_commit);
    }
    if (prev) {
      this.db.updateAttempt(prev.id, { state: "superseded", ended_at: prev.ended_at ?? now() });
      this.cancelInteractions(prev.id, "superseded by a new attempt");
    }
    // Bind the attempt to its worktree, branch and session before anything runs.
    // Workers run in a container when a sandbox runtime is set; the lead never does (it only reads).
    const sandbox = task.role === "worker" ? box.runtimeFrom(this.setting("sandbox")) : null;
    this.db.insertAttempt({ id, task_id: task.id, n, worktree, branch, session_id: sessionId, state: "starting", harness: task.harness, sandbox, continues: opts.continues });
    this.db.updateTask(task.id, { current_attempt: id, status: "active" });
    this.log(id, "attempt.created", { task: task.id, n, worktree, branch, sessionId, harness: task.harness, fresh: opts.fresh, continues: opts.continues });

    const first = opts.firstMessage ?? (task.role === "lead" ? undefined : this.initialPrompt(task, n > 1 && !!prev));
    if (first) this.db.insertMessage(id, first, opts.continues ? "fleet" : task.role === "lead" ? "developer" : task.created_by === "lead" ? "lead" : "developer");
    if (opts.continues) this.db.movePending(opts.continues, id);

    if (task.role === "lead") {
      await this.launch(id, { resume: false });
    } else {
      // A worker: set up its worktree (inside its container when sandboxed), then run its first turn.
      try {
        const setup = this.setting("setupCommand");
        if (setup && opts.fresh) await this.runSetup(id, setup);
        await this.runTurn(id);
      } catch (e) {
        this.db.updateAttempt(id, { state: "exited", ended_at: now(), last_activity: `could not start: ${String(e).slice(0, 200)}` });
        for (const m of this.db.messagesFor(id)) if (m.state === "pending") this.db.updateMessage(m.id, "uncertain");
        throw e;
      }
    }
    this.changed("attempt");
    return this.db.getAttempt(id)!;
  }

  /** The setup command, in the worktree: inside the attempt's container when it is sandboxed, so what it installs is built for the container. */
  private async runSetup(attemptId: string, command: string) {
    const a = this.db.getAttempt(attemptId)!;
    const rt = box.runtimeFrom(a.sandbox ?? "");
    let res: { code: number; out: string };
    if (rt) {
      const { name, seatDir } = await this.prepareContainer(a);
      const envFile = path.join(seatDir, "setup.env");
      box.writeEnvFile(envFile, { ...box.gitEnv(a.worktree), ...box.sandboxSecrets(path.dirname(this.paths.root)), ...box.homeEnv(a.harness) });
      res = await box.execShell(rt, { name, envFile, command, timeoutMs: 15 * 60_000 });
    } else {
      const { execFile } = await import("node:child_process");
      res = await new Promise<{ code: number; out: string }>((resolve) =>
        execFile(command, { cwd: a.worktree, shell: true, timeout: 15 * 60_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true, encoding: "utf8" }, (e, so, se) =>
          resolve({ code: e ? Number((e as { code?: number }).code ?? 1) : 0, out: `${so}${se}` }),
        ),
      );
    }
    this.log(attemptId, "setup", { command, code: res.code, out: res.out.slice(-8000), sandbox: rt ?? undefined });
  }

  /** The daemon's address as a seat reaches it: through the runtime's host alias from a container. */
  private daemonUrlFor(rt: box.Runtime | null): string {
    return rt ? this.url.replace(/\/\/(127\.0\.0\.1|localhost)(?=[:/]|$)/, `//${box.hostAlias(rt)}`) : this.url;
  }

  /** Whether sandboxes reach the internet only through the egress proxy. */
  private allowlisted(): boolean {
    try {
      return box.networkFrom(this.setting("sandboxNetwork"), this.setting("sandboxAllow")).kind === "allowlist";
    } catch {
      return false;
    }
  }

  /**
   * The attempt's container, created or started, with the network and limits from the settings
   * (and the allowlist's egress proxy when the network is an allowlist). Also seeds its private home.
   */
  private async prepareContainer(a: Attempt): Promise<{ rt: box.Runtime; name: string; seatDir: string; hostHome: string; image: string; notes: string[] }> {
    const rt = box.runtimeFrom(a.sandbox ?? "")!;
    await this.stopping.get(a.id);
    const task = this.db.getTask(a.task_id)!;
    const seatDir = path.join(this.paths.seats, a.id);
    const hostHome = path.join(seatDir, "home");
    const agentDir = path.join(seatDir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const notes = box.seedHome(a.harness, hostHome, this.setting("sandboxShareLogins") === "on");
    const persona = personaOf(this.factory(), task.persona);
    if (persona?.skills.length) notes.push(`skills for ${persona.id}: ${box.installSkills(hostHome, persona.skills).join(", ")}`);
    const image = this.setting("sandboxImage");
    if (!(await box.imageExists(rt, image)) && !(await box.runtimeVersion(rt))) throw new Error(`${rt} is not running: start it, then resume or retry this task`);
    if (!(await box.imageExists(rt, image))) throw new Error(`the sandbox image ${image} is not built yet: run fleet sandbox build`);
    const network = box.networkFrom(this.setting("sandboxNetwork"), this.setting("sandboxAllow"));
    const resources = box.resourcesFrom((k) => this.setting(k));
    if (network.kind === "allowlist") {
      const u = new URL(this.daemonUrlFor(rt));
      await box.ensureEgress(rt, { image, hosts: network.hosts, daemon: `${u.hostname}:${u.port || 80}` });
    }
    const name = box.containerName(a.id);
    await box.ensureContainer(rt, {
      name,
      image,
      mounts: box.mountsFor({ worktree: a.worktree, repo: this.repo, hostHome, seatDir: agentDir }),
      labels: { "wisdom-fleet.attempt": a.id, "wisdom-fleet.task": task.id },
      network,
      resources,
      env: network.kind === "allowlist" ? box.proxyEnv() : {},
    });
    const limits = [resources.cpus && `${resources.cpus} CPUs`, resources.memory && `${resources.memory} memory`, resources.pids && `${resources.pids} processes`].filter(Boolean).join(", ");
    notes.push(
      `sandbox: ${rt} container ${name} (image ${image})`,
      `network: ${network.kind === "allowlist" ? `allowlist (${network.hosts.length} hosts, through ${box.PROXY_NAME})` : network.kind === "named" ? network.name : "open"}${limits ? ` · limits: ${limits}` : ""}`,
    );
    return { rt, name, seatDir, hostHome, image, notes };
  }

  /** What every harness adapter needs to start a seat of this attempt. */
  private seatPlan(attempt: Attempt, task: Task, o: { resume: boolean; firstPrompt: string | null; headless?: boolean; prompt?: string | null }) {
    const seatDir = path.join(this.paths.seats, attempt.id);
    const rt = box.runtimeFrom(attempt.sandbox ?? "");
    const hostHome = path.join(seatDir, "home");
    const knownSession = !attempt.session_id.startsWith("pending-");
    // The task's own model, else the lead's, else the harness's default. `model` is Claude Code's (it predates the other harnesses).
    const model = task.model || (task.role === "lead" ? this.setting("leadModel") : "") || this.setting(attempt.harness === "claude" ? "model" : `${attempt.harness}Model`);
    return {
      attemptId: attempt.id,
      role: task.role,
      cwd: attempt.worktree,
      repo: this.repo,
      // In a sandbox only the agent's own config is mounted (seatDir/agent), not the seat host's files.
      seatDir: rt ? path.join(seatDir, "agent") : seatDir,
      sessionId: knownSession ? attempt.session_id : null,
      resume: o.resume && knownSession,
      firstPrompt: o.firstPrompt,
      instructions: this.instructionsFor(task, attempt),
      fleetEnv: {
        FLEET_URL: this.daemonUrlFor(rt),
        FLEET_TOKEN: this.seatToken(attempt.id),
        FLEET_ATTEMPT: attempt.id,
        FLEET_ROLE: task.role,
        FLEET_HARNESS: attempt.harness,
        // The fleet's MCP bridge and hooks reach the daemon through the egress proxy too. Some
        // harnesses (Codex) give MCP servers only the variables named here, not their own.
        ...(rt && this.allowlisted() ? box.proxyEnv() : {}),
      },
      model,
      setting: (k: string) => this.setting(k),
      sandbox: rt ? { runtime: rt, hostHome, shareLogins: this.setting("sandboxShareLogins") === "on" } : null,
      headless: o.headless,
      prompt: o.prompt ?? null,
    };
  }

  /** Same harness, same arguments, run inside the attempt's container. */
  private async boxSeat(attempt: Attempt, seat: SeatLaunch, tty: boolean) {
    const c = await this.prepareContainer(attempt);
    const envFile = path.join(c.seatDir, "exec.env");
    box.writeEnvFile(envFile, { ...box.gitEnv(attempt.worktree), ...box.sandboxSecrets(path.dirname(this.paths.root)), ...seat.env });
    seat.args = box.execArgs({ name: c.name, envFile, command: seat.command, args: seat.args, tty });
    seat.command = onPath(c.rt) ?? c.rt;
    seat.env = {};
    seat.notes.push(...c.notes);
  }

  // ------------------------------------------------------------ headless turns

  /**
   * Runs one turn of a headless worker: every pending message becomes its prompt, given on stdin
   * to a fresh harness process that resumes the attempt's session. Events go to the stream file;
   * the process exits when the turn ends (onTurnExit).
   */
  private async runTurn(attemptId: string) {
    if (this.delivering.has(attemptId) || this.seats.has(attemptId)) return;
    const attempt = this.db.getAttempt(attemptId)!;
    const task = this.db.getTask(attempt.task_id)!;
    const pending = this.db.messagesFor(attemptId).filter((m) => m.state === "pending");
    if (!pending.length) return;
    this.delivering.add(attemptId);
    try {
      const adapter = adapterFor(attempt.harness);
      const seatDir = path.join(this.paths.seats, attempt.id);
      fs.mkdirSync(seatDir, { recursive: true });
      const stream = this.streamFile(attemptId);
      const before = tailOf(stream, 64 * 1024 * 1024);
      const prompt = pending.map((m) => (m.source === "lead" ? `[lead] ${m.text}` : m.source === "fleet" ? `[fleet] ${m.text}` : m.text)).join("\n\n") + this.knowledgeUpdate(attempt, seatDir);
      // Claude Code takes --session-id once and --resume after: its first event names the session in the stream.
      const resume = attempt.harness === "claude" ? before.includes(`"session_id":"${attempt.session_id}"`) : true;
      const plan = this.seatPlan(attempt, task, { resume, firstPrompt: null, headless: true, prompt });
      const seat = adapter.prepare(plan);
      if (box.runtimeFrom(attempt.sandbox ?? "")) await this.boxSeat(attempt, seat, false);
      if (!this.db.personasFor(attemptId).some((p) => p.phase === "launch")) this.snapshotPersona(attemptId, "launch", seat.launchSources);
      const n = (before.match(/\{"type":"fleet\.turn"/g)?.length ?? 0) + 1;
      const from = [...new Set(pending.map((m) => m.source))].join(", ");
      fs.appendFileSync(stream, JSON.stringify({ type: "fleet.turn", n, at: now(), from, prompt }) + "\n");
      fs.writeFileSync(path.join(seatDir, TURN_ERR_FILE), "");
      for (const m of pending) this.db.updateMessage(m.id, "sent");
      const info = await launchSeat(seatDir, {
        mode: "pipe", stdin: seat.stdin ?? prompt, command: seat.command, args: seat.args, cwd: attempt.worktree, env: seat.env,
        cols: 120, rows: 36, logName: STREAM_FILE, errFile: path.join(seatDir, TURN_ERR_FILE),
      });
      this.db.updateAttempt(attemptId, {
        state: "working", seat_port: info.port, seat_token: info.token, seat_pid: info.pid, exit_code: null, ended_at: null, last_event_at: now(),
        last_activity: `turn ${n}: ${prompt.split("\n")[0].slice(0, 120)}`,
      });
      this.log(attemptId, "turn.started", { n, from, messages: pending.map((m) => m.id), pid: info.pid, harness: attempt.harness, notes: seat.notes });
      this.seats.set(attemptId, { conn: null, sessionStarted: true, lastOutput: Date.now(), reconnecting: false });
      if (!(await this.connect(attemptId))) {
        // The turn may already be over: let recover-style handling read how it ended.
        const s = readSeatInfo(path.join(seatDir, "seat.json"));
        if (s?.exited || !pidAlive(info.pid)) this.onTurnExit(attemptId, s?.exited?.code ?? -1);
      }
      this.changed("turn");
    } catch (e) {
      // Nothing reached the harness: the messages stay unconfirmed, never resent blindly.
      for (const m of pending) if (this.db.messagesFor(attemptId).find((x) => x.id === m.id)?.state !== "accepted") this.db.updateMessage(m.id, "uncertain");
      this.seats.delete(attemptId);
      this.log(attemptId, "turn.start_failed", { error: String(e) });
      if (this.db.getTask(attempt.task_id)?.current_attempt === attemptId && LIVE.includes(this.db.getAttempt(attemptId)!.state)) {
        this.db.updateAttempt(attemptId, { state: "idle", last_activity: `could not start a turn: ${String(e).slice(0, 200)}` });
        this.notifyLead(`${task.id} (${task.title}): its next turn could not start, so your message was not delivered: ${String(e).slice(0, 300)}`);
      }
      this.changed("turn");
      throw e;
    } finally {
      this.delivering.delete(attemptId);
    }
  }

  /** A headless turn's process ended: the worker is idle again, and the lead hears how the turn went if it went wrong. */
  private onTurnExit(attemptId: string, code: number) {
    const live = this.seats.get(attemptId);
    this.seats.delete(attemptId);
    const a = this.db.getAttempt(attemptId);
    if (!a) return;
    const task = this.db.getTask(a.task_id)!;
    const text = tailOf(this.streamFile(attemptId), 4 * 1024 * 1024);
    const turnText = text.slice(Math.max(0, text.lastIndexOf('{"type":"fleet.turn"')));
    // Codex names its session in its first event; the SessionStart hook may not have reached us.
    if (a.session_id.startsWith("pending-")) {
      const m = /"type":"thread\.started","thread_id":"([^"]+)"/.exec(turnText);
      if (m && !this.db.listAttempts().some((x) => x.session_id === m[1])) {
        this.db.updateAttempt(attemptId, { session_id: m[1] });
        this.log(attemptId, "session.named", { sessionId: m[1], via: "stream" });
      }
    }
    const out = lastTurn(a.harness, turnText);
    const errTail = tailOf(path.join(this.paths.seats, attemptId, TURN_ERR_FILE), 4000).trim();
    // A turn the harness finished took its prompt, whether or not the prompt hook was heard.
    const unconfirmed: string[] = [];
    for (const m of this.db.messagesFor(attemptId)) {
      if (m.state !== "sent") continue;
      if (out.finished || a.cut) this.db.updateMessage(m.id, "accepted"); // a cut turn had run tools
      else {
        this.db.updateMessage(m.id, "uncertain");
        unconfirmed.push(m.id);
      }
    }
    const failed = a.cut ? null : out.error ?? (code !== 0 ? errTail.split(/\r?\n/).filter(Boolean).slice(-3).join(" ").slice(0, 300) || `exit code ${code}` : null);
    const wasLive = LIVE.includes(a.state);
    if (wasLive) {
      this.db.updateAttempt(attemptId, {
        state: "idle", exit_code: code, last_event_at: now(),
        last_activity: a.cut ? "stopped in the middle of a turn: over its context budget" : failed ? `turn failed: ${failed}` : out.finished ? "turn finished" : `turn ended (exit ${code})`,
      });
    } else this.db.updateAttempt(attemptId, { exit_code: code });
    this.cancelInteractions(attemptId, "the turn ended");
    this.log(attemptId, "turn.ended", { code, finished: out.finished, error: failed ?? undefined });
    this.keepSession.delete(attemptId);
    // Over its budget: the session is done. Its intent is written now, while a message may still be far off.
    if (wasLive && this.sessionFull(this.db.getAttempt(attemptId)!)) void this.intents.write(this.db.getAttempt(attemptId)!, { onlyNewTurns: true }).catch(() => {});
    if (wasLive && task.role === "worker" && !a.cut) {
      if (unconfirmed.length) this.notifyLead(`${task.id} (${task.title}): its turn ended before it took your message${failed ? ` (${failed})` : ""}. Send it again with message_worker when the cause is fixed.`);
      else if (!live?.stopSeen) {
        // No Stop hook was heard (hooks may not run): say what the stream shows.
        const pendingMsg = this.db.messagesFor(attemptId).some((m) => m.state === "pending");
        if (failed) this.notifyLead(`${task.id} (${task.title}) stopped on an error from its harness: ${failed}`);
        else if (!this.db.getAttempt(attemptId)!.reported && !pendingMsg) this.notifyLead(`${task.id} (${task.title}) finished a turn without reporting.${out.lastText ? ` Its last words: ${out.lastText.slice(0, 300)}` : ""}`);
      }
    }
    // Its work is reported, so its container need not run on; the next message starts it again.
    if (wasLive && this.db.getAttempt(attemptId)!.reported) this.stopSandbox(a);
    this.changed("attempt");
    void this.schedule(); // its slot is free
  }

  initialPrompt(task: Task, isRetry: boolean): string {
    const lines = [task.prompt];
    if (task.criteria.length) {
      lines.push("", "Acceptance criteria:");
      task.criteria.forEach((c, i) => lines.push(`${i + 1}. ${c}`));
    }
    if (isRetry) lines.push("", "This is a retry of an earlier attempt. Check the worktree's current state before you change anything.");
    return lines.join("\n");
  }

  private instructionsFor(task: Task, attempt: Attempt): string {
    const factory = this.factory();
    const known = knowledge.knowledgeText(this.repo);
    if (task.role === "lead") {
      const extra = factory
        ? [factory.culture && `The team's culture (every agent reads it):\n${factory.culture}`, factory.lead.guidance, rosterText(factory)]
        : [];
      return [leadInstructions(this), ...extra, known].filter(Boolean).join("\n\n");
    }
    const parts = [workerInstructions(task, attempt, this.leadIsLive())];
    if (factory?.culture) parts.push(`The team's culture:\n${factory.culture}`);
    if (task.persona) {
      const p = personaOf(factory, task.persona);
      if (!p) throw new Error(`this task's persona "${task.persona}" is no longer in .fleet/factory.yaml`);
      parts.push(`Your role: ${p.id}. ${p.summary}.${p.guidance ? `\n${p.guidance}` : ""}`);
      if (p.skills.length) {
        parts.push(
          attempt.sandbox
            ? `Skills for your role are installed for you: ${p.skills.map((s) => path.basename(s)).join(", ")}.`
            : `Skills for your role: read the SKILL.md in each folder when it applies.\n${p.skills.map((s) => `- ${s}`).join("\n")}`,
        );
      }
    }
    if (known) parts.push(known);
    return parts.join("\n\n");
  }

  /**
   * A resumed Codex session keeps the instructions it started with, so policies and memories that
   * changed since its last turn go into its prompt. Claude Code and Pi read their instructions anew each turn.
   */
  private knowledgeUpdate(attempt: Attempt, seatDir: string): string {
    if (attempt.harness !== "codex") return "";
    const file = path.join(seatDir, "knowledge.txt");
    const known = knowledge.knowledgeText(this.repo);
    const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    fs.writeFileSync(file, known);
    if (before === null || before === known) return "";
    return `\n\n[fleet] The policies and memory changed. These replace the ones in your instructions:\n${known || "(none now)"}`;
  }

  /** Where an agent is now, as a source names it: "175e51c4 t14", its session and the turn it is in. */
  async turnOf(attemptId: string): Promise<string> {
    const a = this.db.getAttempt(attemptId);
    if (!a) return "unknown session";
    const turns = await knowledge.recordedTurns(this.repo, a.session_id).catch(() => null);
    const id = knowledge.shortSession(a.session_id);
    return turns ? `${id} t${turns.at(-1)!.n}` : `${id} (not recorded in Wisdom)`;
  }

  /** A worker's remember tool. The fleet writes the source: the worker's turn, and the lead's turn behind its instructions. */
  async remember(attemptId: string, fact: string): Promise<string> {
    const a = this.db.getAttempt(attemptId)!;
    const task = this.db.getTask(a.task_id)!;
    if (task.role === "lead") throw new Error("the lead saves policies (save_policy); workers save memories");
    const told = this.chain(a).flatMap((x) => this.db.messagesFor(x.id)).filter((m) => m.source === "lead" && m.state !== "pending" && m.state !== "cancelled" && m.instructed_by).at(-1);
    const by = told?.instructed_by ?? task.instructed_by;
    const learned = `${await this.turnOf(attemptId)} (${task.persona ?? a.harness}, task ${task.id})`;
    const m = knowledge.addMemory(this.repo, { text: fact, learned, instructedBy: by ? `lead ${by}` : "not recorded" });
    if (!m.added) return "The fleet already remembers that.";
    this.log(attemptId, "memory.added", { text: m.text, learned, instructedBy: by });
    this.changed("memory");
    return `Remembered: ${m.text}`;
  }

  /** Starts an interactive seat: the lead's terminal. (Workers run headless turns: runTurn.) */
  private async launch(attemptId: string, opts: { resume: boolean }) {
    const attempt = this.db.getAttempt(attemptId)!;
    const task = this.db.getTask(attempt.task_id)!;
    const adapter = adapterFor(attempt.harness);
    const seatDir = path.join(this.paths.seats, attempt.id);
    const knownSession = !attempt.session_id.startsWith("pending-");
    const resume = opts.resume && knownSession;
    // A harness that starts its session only on a prompt gets its next message on the command line.
    let firstPrompt: string | null = null;
    let firstMessageId: string | null = null;
    if (adapter.startsOnPrompt) {
      const next = this.db.messagesFor(attemptId).find((m) => m.state === "pending");
      if (next) {
        firstPrompt = next.source === "lead" ? `[lead] ${next.text}` : next.text;
        firstMessageId = next.id;
      }
    }
    const rt = box.runtimeFrom(attempt.sandbox ?? "");
    const seat = adapter.prepare(this.seatPlan(attempt, task, { resume, firstPrompt }));
    if (rt) await this.boxSeat(attempt, seat, true);
    this.snapshotPersona(attemptId, "launch", seat.launchSources);
    if (firstMessageId) {
      this.db.updateMessage(firstMessageId, "sent");
      this.log(attemptId, "message.sent", { id: firstMessageId, via: "command line" });
    }
    // Before the launch: a fast agent's first hook can arrive before launchSeat returns.
    this.db.updateAttempt(attemptId, {
      state: "starting", exit_code: null, ended_at: null, last_event_at: now(),
      last_activity: firstPrompt ? "starting with its first message" : "starting",
    });
    const info = await launchSeat(seatDir, { command: seat.command, args: seat.args, cwd: attempt.worktree, env: seat.env, cols: 120, rows: 36 });
    this.db.updateAttempt(attemptId, { seat_port: info.port, seat_token: info.token, seat_pid: info.pid });
    this.log(attemptId, resume ? "seat.resumed" : "seat.launched", { port: info.port, pid: info.pid, harness: attempt.harness, notes: seat.notes });
    await this.connect(attemptId);
    const live = this.seats.get(attemptId);
    if (live) {
      // A resumed Codex session with nothing to send stays silent until it gets a prompt.
      live.readyOnQuiet = adapter.startsOnPrompt && resume && !firstPrompt;
      live.startupTimer = setTimeout(() => {
        const a = this.db.getAttempt(attemptId);
        if (a?.state === "starting" && !this.seats.get(attemptId)?.sessionStarted) {
          this.db.openInteraction(
            attemptId,
            "terminal",
            { message: `The ${adapter.label} agent has not started after 40 s. Its terminal may be showing a startup screen (sign-in, folder trust, hook review or an update): answer it there.` },
            "startup",
          );
          this.notifyLead(`${task.id} (${task.title}) has not started after 40 s: its terminal may need the developer (sign-in, trust or an update).`);
          this.changed("interaction");
        }
      }, STARTUP_TIMEOUT_MS);
      live.startupTimer.unref();
    }
    if (attempt.harness === "codex" && !rt && this.setting("codexHookTrust") !== "bypass") void this.checkCodexHooks(attemptId, attempt.worktree);
  }

  /** Codex runs a hook only after the developer trusted it. Say so before the seat looks stuck. */
  private async checkCodexHooks(attemptId: string, cwd: string) {
    const adapter = adapterFor("codex");
    const hooks = await codexHookStatus(adapter.command((k) => this.setting(k)), cwd, hookFlags(this.repo, path.resolve(cwd) !== path.resolve(this.repo)));
    if (!hooks) return;
    const untrusted = hooks.filter((h) => h.command === hookCommand() && h.trust !== "trusted");
    if (!untrusted.length) return;
    this.db.openInteraction(
      attemptId,
      "terminal",
      { message: `Codex has not trusted the fleet's hooks yet (${untrusted.length} events), so the fleet cannot follow this agent. In its terminal type /hooks, review the fleet's hook (node …/hook.ts) and trust it. Once trusted it stays trusted for every Codex seat.` },
      "codex-hook-trust",
    );
    this.log(attemptId, "codex.hooks_untrusted", { events: untrusted.map((h) => h.event) });
    this.changed("interaction");
  }

  private async connect(attemptId: string): Promise<boolean> {
    const a = this.db.getAttempt(attemptId);
    if (!a?.seat_port || !a.seat_token) return false;
    let conn: SeatConnection;
    try {
      conn = await SeatConnection.connect(a.seat_port, a.seat_token);
    } catch {
      return false;
    }
    const live: LiveSeat = this.seats.get(attemptId) ?? { conn: null, sessionStarted: a.state !== "starting", lastOutput: Date.now(), reconnecting: false };
    live.conn = conn;
    this.seats.set(attemptId, live);
    conn.on("data", () => {
      live.lastOutput = Date.now();
    });
    conn.on("exit", (code: number) => this.onSeatExit(attemptId, code));
    conn.on("close", () => {
      if (conn.exited !== null) return;
      void this.reconnect(attemptId);
    });
    return true;
  }

  private async reconnect(attemptId: string) {
    const live = this.seats.get(attemptId);
    if (!live || live.reconnecting) return;
    live.reconnecting = true;
    live.conn = null;
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
      if (await this.connect(attemptId)) {
        live.reconnecting = false;
        return;
      }
    }
    live.reconnecting = false;
    const a = this.db.getAttempt(attemptId);
    if (a && !pidAlive(a.seat_pid)) this.onSeatExit(attemptId, -1);
  }

  private onSeatExit(attemptId: string, code: number) {
    const a = this.db.getAttempt(attemptId);
    if (a && this.isHeadless(a)) return this.onTurnExit(attemptId, code);
    const live = this.seats.get(attemptId);
    if (live?.startupTimer) clearTimeout(live.startupTimer);
    this.seats.delete(attemptId);
    if (!a) return;
    const wasRunning = LIVE.includes(a.state);
    if (wasRunning) this.db.updateAttempt(attemptId, { state: "exited", exit_code: code, ended_at: now() });
    else this.db.updateAttempt(attemptId, { exit_code: code, ended_at: a.ended_at ?? now() });
    this.cancelInteractions(attemptId, "the agent's process ended");
    for (const m of this.db.messagesFor(attemptId)) if (m.state === "sent") this.db.updateMessage(m.id, "uncertain");
    this.log(attemptId, "seat.exited", { code });
    this.snapshotPersonaSafe(attemptId, "exit");
    this.stopSandbox(a);
    const task = this.db.getTask(a.task_id);
    if (task?.role === "worker" && wasRunning && !a.reported) this.notifyLead(`${task.id} (${task.title}): its agent process ended (exit ${code}) before it reported. control_task resume continues its session.`);
    this.changed("attempt");
    if (a.cut && wasRunning && task?.role === "lead") void this.handoff(attemptId);
    void this.schedule();
  }

  /** Reattaches to seats that survived a daemon restart; marks the rest as exited (resumable). */
  async recover() {
    for (const a of this.db.liveAttempts()) {
      const info = readSeatInfo(path.join(this.paths.seats, a.id, "seat.json"));
      const alive = info && !info.exited && pidAlive(info.pid);
      if (alive && (await this.connect(a.id))) {
        const live = this.seats.get(a.id)!;
        live.sessionStarted = a.state !== "starting";
        this.log(a.id, "seat.reattached", { port: info.port });
        continue;
      }
      if (this.isHeadless(a)) {
        // A headless worker between turns, or one whose turn ended while the daemon was down.
        if (a.state === "working" || a.state === "starting") this.onTurnExit(a.id, info?.exited?.code ?? -1);
        continue;
      }
      this.db.updateAttempt(a.id, { state: "exited", exit_code: info?.exited?.code ?? null, ended_at: now() });
      this.cancelInteractions(a.id, "the fleet restarted and the agent was gone");
      this.log(a.id, "seat.lost", {});
    }
    for (const a of this.db.listAttempts()) {
      for (const m of this.db.messagesFor(a.id)) if (m.state === "sent") this.db.updateMessage(m.id, "uncertain");
    }
    this.changed("recover");
    void this.schedule();
    setInterval(() => this.tick(), 500).unref();
    // Also catches up on sessions that went quiet while the daemon was down.
    void this.intents.sweep();
    setInterval(() => void this.intents.sweep(), 60_000).unref();
  }

  /** Delivers pending messages: a new turn for an idle headless worker, typed text for the lead. */
  private tick() {
    for (const a of this.db.liveWorkerAttempts()) {
      // Only an idle worker takes its next turn: "starting" is the first turn's setup, launched by startAttempt.
      if (a.state !== "idle" || this.seats.has(a.id) || this.delivering.has(a.id)) continue;
      if (this.db.openInteractions(a.id).length) continue;
      if (!this.db.messagesFor(a.id).some((m) => m.state === "pending")) continue;
      // Read again each time: the one started just before holds a slot now.
      const busy = this.busyWorkers();
      if (busy.length >= this.maxParallel()) break;
      if (this.personaFull(this.db.getTask(a.task_id)!, busy)) continue;
      if (this.sessionFull(a)) void this.handoff(a.id);
      else this.runTurn(a.id).catch(() => {});
    }
    for (const [attemptId, live] of this.seats) {
      const a = this.db.getAttempt(attemptId);
      if (!a || !live.conn?.open || this.isHeadless(a)) continue;
      if (live.readyOnQuiet && !live.sessionStarted && Date.now() - live.lastOutput > 5000) {
        live.sessionStarted = true;
        live.readyOnQuiet = false;
        if (live.startupTimer) clearTimeout(live.startupTimer);
        this.db.updateAttempt(attemptId, { state: "idle", last_activity: "resumed, waiting for a message" });
        this.changed("attempt");
      }
      if (!live.sessionStarted || a.state !== "idle") continue;
      if (Date.now() - live.lastOutput < READY_QUIET_MS) continue;
      if (this.db.openInteractions(attemptId).length) continue;
      if (this.sessionFull(a)) {
        // The old session stays usable until its terminal is still: the developer may be typing there.
        if (Date.now() - live.lastOutput >= this.leadSwapQuietMs) void this.handoff(attemptId);
        continue;
      }
      const next = this.db.messagesFor(attemptId).find((m) => m.state === "pending");
      if (next && !this.delivering.has(attemptId)) void this.deliver(attemptId, next.id, next.text, next.source);
    }
  }

  private async deliver(attemptId: string, messageId: string, text: string, source: MessageSource) {
    const live = this.seats.get(attemptId);
    if (!live?.conn) return;
    this.delivering.add(attemptId);
    try {
      const sentAt = now();
      this.db.updateMessage(messageId, "sent");
      this.db.updateAttempt(attemptId, { state: "working", last_activity: "message typed, waiting for the agent to take it" });
      this.log(attemptId, "message.sent", { id: messageId, source });
      const typed = source === "lead" && !/[\r\n]/.test(text) ? `[lead] ${text}` : text;
      await live.conn.typeMessage(typed, LEAD_IN[source]);
      this.changed("message");
      setTimeout(() => {
        const m = this.db.messagesFor(attemptId).find((x) => x.id === messageId);
        if (m?.state === "sent") {
          // Never retyped automatically: a blind resend could start a duplicate paid turn.
          this.db.updateMessage(messageId, "uncertain");
          const a = this.db.getAttempt(attemptId);
          if (a?.state === "working" && (a.last_event_at ?? "") <= sentAt) this.db.updateAttempt(attemptId, { state: "idle", last_activity: "a message was not confirmed; check the terminal" });
          this.log(attemptId, "message.uncertain", { id: messageId });
          this.changed("message");
        }
      }, ACCEPT_TIMEOUT_MS).unref();
    } finally {
      this.delivering.delete(attemptId);
    }
  }

  // ------------------------------------------------------------------ hooks

  /** One lifecycle event from a seat, in Claude Code's hook shape (Codex sends the same; Pi's extension translates). */
  onHook(attemptId: string, event: Record<string, unknown>): { interaction?: string } {
    const a = this.db.getAttempt(attemptId);
    if (!a) return {};
    const task = this.db.getTask(a.task_id)!;
    const name = String(event.hook_event_name ?? "");
    const live = this.seats.get(attemptId);
    const t = now();
    this.db.updateAttempt(attemptId, { last_event_at: t });
    const toolName = String(event.tool_name ?? "");
    const toolInput = (event.tool_input ?? {}) as Record<string, unknown>;
    const toolUseId = typeof event.tool_use_id === "string" ? event.tool_use_id : null;
    let result: { interaction?: string } = {};
    const current = LIVE.includes(a.state);
    const headless = this.isHeadless(a);

    switch (name) {
      case "SessionStart": {
        if (live) {
          live.sessionStarted = true;
          live.readyOnQuiet = false;
          live.lastOutput = Date.now();
          if (live.startupTimer) clearTimeout(live.startupTimer);
        }
        // Codex names its session itself: learn it from the first SessionStart.
        const sid = typeof event.session_id === "string" ? event.session_id : "";
        if (sid && a.session_id.startsWith("pending-") && !this.db.listAttempts().some((x) => x.session_id === sid)) {
          this.db.updateAttempt(attemptId, { session_id: sid });
          this.log(attemptId, "session.named", { sessionId: sid });
        }
        for (const i of this.db.openInteractions(attemptId)) if (i.request_id === "startup" || i.request_id === "codex-hook-trust") this.resolve(i.id, "resolved", { by: "agent started" });
        // A harness that started on its command-line prompt is already working on it.
        const promptQueued = this.db.messagesFor(attemptId).some((m) => m.state === "sent");
        if (current && a.state === "starting") this.db.updateAttempt(attemptId, { state: promptQueued ? "working" : "idle", last_activity: promptQueued ? "working on its first message" : "ready" });
        break;
      }
      case "UserPromptSubmit": {
        const prompt = normText(String(event.prompt ?? ""));
        const sent = this.db.messagesFor(attemptId).find((m) => (m.state === "sent" || m.state === "uncertain") && prompt.includes(normText(m.text)));
        if (sent) this.db.updateMessage(sent.id, "accepted");
        if (current) this.db.updateAttempt(attemptId, { state: "working", turns: a.turns + 1, last_activity: "thinking" });
        break;
      }
      case "PreToolUse":
        if (current) this.db.updateAttempt(attemptId, { state: "working", last_activity: summarizeTool(toolName, toolInput) });
        if (toolName === "AskUserQuestion") {
          const i = this.db.openInteraction(attemptId, "terminal", { message: "The agent asked a question in its terminal.", questions: toolInput.questions ?? null }, toolUseId ?? `ask-${t}`);
          result = { interaction: i.id };
          if (task.role === "worker") this.notifyLead(`${task.id} (${task.title}) asked a question in its terminal (request ${i.id}); the developer answers it there.`);
        }
        break;
      case "PostToolUse":
      case "PostToolUseFailure":
        if (toolUseId) {
          for (const i of this.db.openInteractions(attemptId)) {
            if (i.request_id === toolUseId) this.resolve(i.id, "resolved", { by: "answered in the terminal" });
          }
        }
        if (current) this.db.updateAttempt(attemptId, { last_activity: `${name === "PostToolUseFailure" ? "failed: " : "done: "}${summarizeTool(toolName, toolInput)}` });
        break;
      case "PermissionRequest": {
        const reqId = toolUseId ?? `perm-${toolName}-${JSON.stringify(toolInput).slice(0, 200)}`;
        const fresh = !this.db.openInteractions(attemptId).some((i) => i.request_id === reqId);
        const i = this.db.openInteraction(attemptId, "approval", { tool_name: toolName, tool_input: toolInput, summary: summarizeTool(toolName, toolInput) }, reqId);
        result = { interaction: i.id };
        if (fresh && task.role === "worker") {
          const who =
            this.setting("leadAnswersPermissions") === "on"
              ? "You may decide it yourself with answer_worker (allow true or false)."
              : "It is the developer's decision: ask them, then pass on exactly what they decide with answer_worker (allow true or false).";
          this.notifyLead(`${task.id} (${task.title}) needs permission (request ${i.id}): ${summarizeTool(toolName, toolInput)}. ${who}`);
        }
        break;
      }
      case "Notification": {
        const kind = String(event.notification_type ?? "");
        if (kind === "permission_prompt" && this.db.openInteractions(attemptId).length === 0) {
          this.db.openInteraction(attemptId, "terminal", { message: String(event.message ?? "The agent is waiting in its terminal.") }, `notify-${t}`);
        }
        break;
      }
      case "Stop": {
        const failed = typeof event.error === "string" && event.error ? event.error.slice(0, 300) : "";
        const activity = failed ? `turn failed: ${failed}` : event.aborted ? "turn interrupted" : "turn finished";
        // A headless turn is over when its process exits (onTurnExit); until then it is still working.
        if (current) this.db.updateAttempt(attemptId, headless ? { last_activity: activity } : { state: "idle", last_activity: activity });
        if (headless && live) live.stopSeen = true;
        if (failed) this.log(attemptId, "turn.failed", { error: failed });
        for (const i of this.db.openInteractions(attemptId)) if (i.kind === "terminal" && i.request_id?.startsWith("notify-")) this.resolve(i.id, "resolved", { by: "turn finished" });
        const fresh = this.db.getAttempt(attemptId)!;
        const pending = this.db.messagesFor(attemptId).some((m) => m.state === "pending");
        if (task.role === "worker" && !fresh.reported && !pending) {
          const last = typeof event.last_assistant_message === "string" ? ` Its last words: ${event.last_assistant_message.slice(0, 300)}` : "";
          this.notifyLead(failed ? `${task.id} (${task.title}) stopped on an error from its harness: ${failed}` : `${task.id} (${task.title}) finished a turn without reporting.${last}`);
        }
        break;
      }
      case "SessionEnd":
        break;
    }
    if (name === "Stop" && !headless) this.keepSession.delete(attemptId);
    if (current && (name === "PostToolUse" || name === "PostToolUseFailure" || name === "Stop")) this.measureContext(attemptId, event);
    this.log(attemptId, `hook.${name}`, { tool: toolName || undefined, toolUseId: toolUseId || undefined });
    this.changed("hook");
    return result;
  }

  // ---------------------------------------------------------------- budgets

  /** The context budget of a task's sessions, in tokens; 0 is none. */
  budgetFor(task: Task): number {
    try {
      const f = this.factory();
      const own = task.role === "lead" ? f?.lead.budget : personaOf(f, task.persona)?.budget;
      return own ?? parseBudget(this.setting(task.role === "lead" ? "leadBudget" : "workerBudget"));
    } catch {
      return 0; // a broken factory or setting is reported where it is used, not here
    }
  }

  /** The attempt with those whose sessions it continues, oldest first. */
  chain(a: Attempt): Attempt[] {
    const out = [a];
    while (out[0].continues) {
      const before = this.db.getAttempt(out[0].continues);
      if (!before) break;
      out.unshift(before);
    }
    return out;
  }

  /** Whether this session has reached its budget, so that its next message belongs in a new one. */
  sessionFull(a: Attempt): boolean {
    if (a.cut) return true;
    if (this.keepSession.has(a.id) || !a.context_tokens) return false;
    const budget = this.budgetFor(this.db.getTask(a.task_id)!);
    return budget > 0 && a.context_tokens >= budget && (a.context_first ?? 0) < budget * TOO_SMALL;
  }

  /** Reads the session's context size after a tool call or a turn, and stops a turn that is far over budget. */
  private measureContext(attemptId: string, event: Record<string, unknown>) {
    const a = this.db.getAttempt(attemptId)!;
    const task = this.db.getTask(a.task_id)!;
    let tokens: number | null = typeof event.context_tokens === "number" && event.context_tokens > 0 ? event.context_tokens : null;
    let file = typeof event.transcript_path === "string" ? event.transcript_path : "";
    if (a.sandbox && file.startsWith(`${box.IN.home}/`)) file = path.join(this.paths.seats, a.id, "home", file.slice(box.IN.home.length + 1));
    if (!tokens && file.endsWith(".jsonl")) tokens = contextTokens(a.harness, tailOf(file, 1024 * 1024));
    if (!tokens) return;
    // The first size says whether the budget leaves room to work. One first seen later in a session says nothing.
    const first = a.context_first ?? (a.turns <= 1 ? tokens : 0);
    this.db.updateAttempt(attemptId, { context_tokens: tokens, context_first: first });
    const budget = this.budgetFor(task);
    if (!budget) return;
    if (first >= budget * TOO_SMALL) {
      if (a.context_first === null) {
        this.log(attemptId, "budget.too_small", { budget, first });
        this.notifyLead(`${task.role === "lead" ? "Your own" : `${task.id} (${task.title}): its`} context budget (${tokensText(budget)}) is too small: the session starts at ${tokensText(first)}, so the budget is not applied. Tell the developer to raise it.`);
      }
      return;
    }
    if (event.hook_event_name !== "Stop" && event.tool_name !== "mcp__fleet__report" && tokens >= budget * OVER && !this.keepSession.has(attemptId)) this.cutTurn(attemptId, tokens, budget);
  }

  /** Stops a running turn that is far over its budget. Its session continues in a new one. */
  private cutTurn(attemptId: string, tokens: number, budget: number) {
    const a = this.db.getAttempt(attemptId)!;
    const live = this.seats.get(attemptId);
    // Someone is answering it, or its host is not reachable just now: the next tool call decides again.
    if (a.cut || !live?.conn?.open || this.db.openInteractions(attemptId).length) return;
    const task = this.db.getTask(a.task_id)!;
    this.db.updateAttempt(attemptId, { cut: 1 });
    this.log(attemptId, "budget.cut", { tokens, budget });
    if (task.role === "worker" && !a.reported) {
      // How many sessions in a row were cut since the lead last said something.
      let cuts = 0;
      for (const x of this.chain(this.db.getAttempt(attemptId)!).reverse()) {
        if (!x.cut) break;
        cuts++;
        if (this.db.messagesFor(x.id).some((m) => m.source === "lead")) break;
      }
      if (cuts < MAX_CUTS) this.db.insertMessage(attemptId, "Continue the task from where the earlier session stopped.", "fleet");
      else this.notifyLead(`${task.id} (${task.title}) was stopped: ${cuts} sessions in a row went far over their context budget (${tokensText(budget)}) in one turn. Look at its work, then send it a smaller next step with message_worker, or split the task.`);
    }
    this.endSeat(a);
    this.changed("budget");
  }

  /**
   * Continues a full session in a new one: writes its intent, then starts a new attempt in the same
   * worktree whose first message is the handover, followed by whatever was waiting for the old one.
   */
  async handoff(attemptId: string): Promise<void> {
    const a = this.db.getAttempt(attemptId)!;
    const task = this.db.getTask(a.task_id)!;
    if (this.handing.has(a.id) || task.current_attempt !== a.id) return;
    this.handing.add(a.id);
    const lead = task.role === "lead";
    try {
      const wasLive = LIVE.includes(a.state);
      this.db.updateAttempt(a.id, { last_activity: "context budget reached: preparing a new session" });
      this.changed("budget");
      let intent: string;
      try {
        const row = await this.intents.write(a, { onlyNewTurns: true });
        // The developer went on with the lead meanwhile: write again after that turn.
        const cur = this.db.getAttempt(a.id)!;
        if (lead && wasLive && row.covers_event_at < (cur.last_event_at ?? "")) return;
        intent = await this.intents.read(a.session_id);
      } catch (e) {
        intent = `(The fleet could not summarize it: ${(e as Error).message.slice(0, 300)}. Read what you need of session ${a.session_id} yourself with ${lead ? "wisdom glance" : "read_session"}.)`;
      }
      const said = lead ? (await knowledge.recordedTurns(this.repo, a.session_id).catch(() => null)) ?? [] : [];
      const cur = this.db.getAttempt(a.id)!;
      // Stopped, retried, or busy again since.
      if (!this.handing.has(a.id) || this.db.getTask(task.id)!.current_attempt !== a.id || cur.state === "working" || (wasLive && cur.state !== "idle")) return;
      if (lead && this.db.openInteractions(a.id).length) return;
      if (!(await g.worktreeExists(a.worktree))) throw new Error(`the worktree ${a.worktree} is gone`);

      const from = { from: a, intent, cut: !!cur.cut };
      const text = lead
        ? leadHandover({
            ...from,
            said: said.map((t) => afterHandover(t.input)).filter((s) => s && !s.startsWith("[fleet]") && !s.startsWith("<")).slice(-5).map((s) => (s.length > 800 ? `${s.slice(0, 800)}…` : s)),
            tasks: this.board().tasks.filter((t) => t.status === "queued" || t.status === "active"),
          })
        : workerHandover({
            ...from,
            taskText: this.initialPrompt(task, false),
            told: this.chain(a).flatMap((x) => this.db.messagesFor(x.id)).filter((m) => m.source === "lead" && ["accepted", "uncertain"].includes(m.state) && !m.text.startsWith(task.prompt)),
            reported: (this.db.latestReport(a.id)?.report as WorkerReport | undefined)?.summary ?? null,
          });
      if (lead && LIVE.includes(cur.state)) this.endSeat(a);
      this.log(a.id, "budget.handoff", { tokens: a.context_tokens, cut: !!cur.cut });
      try {
        await this.startAttempt(this.db.getTask(task.id)!, { fresh: false, firstMessage: text, continues: a.id });
      } finally {
        this.stopSandbox(a);
      }
    } catch (e) {
      const error = String(e).slice(0, 300);
      this.log(a.id, "budget.handoff_failed", { error });
      const now_ = this.db.getTask(task.id)!.current_attempt;
      if (now_ === a.id) {
        // Better one long session than none: it goes on, and the next turn's end tries again.
        this.keepSession.add(a.id);
        this.db.updateAttempt(a.id, { cut: 0 });
      }
      this.notifyLead(`${lead ? "Your session" : `${task.id} (${task.title})`} reached its context budget, but a new session could not start: ${error}. ${now_ === a.id ? "The earlier session goes on." : "control_task resume tries again."}`);
    } finally {
      this.handing.delete(a.id);
      this.changed("budget");
    }
  }

  /** Ends an agent's process, and its process tree if the seat host is still there shortly after (ours only). */
  private endSeat(a: Attempt) {
    this.seats.get(a.id)?.conn?.kill();
    const pid = a.seat_pid;
    setTimeout(() => {
      if (pid && this.db.getAttempt(a.id)?.seat_pid === pid && pidAlive(pid)) killTree(pid);
    }, 4000);
  }

  // ----------------------------------------------------------- interactions

  /** Opened by the MCP bridge (ask_human). */
  openFromBridge(attemptId: string, kind: "question", payload: Record<string, unknown>): Interaction {
    const a = this.db.getAttempt(attemptId);
    if (!a) throw new Error("unknown attempt");
    const i = this.db.openInteraction(attemptId, kind, payload, null);
    this.log(attemptId, "interaction.opened", { id: i.id, kind });
    const task = this.db.getTask(a.task_id)!;
    if (task.role === "worker") {
      const opts = Array.isArray(payload.options) && payload.options.length ? ` Options: ${(payload.options as string[]).join(" | ")}.` : "";
      this.notifyLead(`${task.id} (${task.title}) asks (request ${i.id}): ${String(payload.question ?? "")}${opts} Answer with answer_worker, or ask the developer.`);
    }
    this.changed("interaction");
    return i;
  }

  /**
   * An answer from the developer or the lead. Bound to the attempt that asked: an answer for a
   * superseded, stopped or exited attempt is refused, so an old approval can never authorize a retry.
   */
  answer(id: string, resolution: Record<string, unknown>, by: "developer" | "lead" = "developer"): Interaction {
    const i = this.db.getInteraction(id);
    if (!i) throw new Error("unknown interaction");
    if (i.state !== "open") throw new Error(`this request is already ${i.state}`);
    const a = this.db.getAttempt(i.attempt_id);
    if (!a || !LIVE.includes(a.state)) throw new Error("the attempt that asked is no longer running");
    if (by === "developer" && this.isHeadless(a)) throw Object.assign(new Error("workers' questions and permission requests are answered by the lead: tell the lead (fleet ask …)"), { status: 403 });
    if (i.kind === "approval" && !("allow" in resolution) && !resolution.terminal) throw new Error("an approval needs allow: true|false, or terminal: true");
    if (i.kind === "question" && typeof resolution.answer !== "string") throw new Error("a question needs an answer");
    this.resolve(id, "resolved", { ...resolution, by });
    return this.db.getInteraction(id)!;
  }

  private resolve(id: string, state: "resolved" | "cancelled", resolution: Record<string, unknown>) {
    if (this.db.resolveInteraction(id, state, resolution)) {
      const i = this.db.getInteraction(id)!;
      this.log(i.attempt_id, `interaction.${state}`, { id, resolution });
      for (const w of this.waiters.get(id) ?? []) w();
      this.waiters.delete(id);
      this.changed("interaction");
    }
  }

  private cancelInteractions(attemptId: string, why: string) {
    for (const i of this.db.openInteractions(attemptId)) this.resolve(i.id, "cancelled", { why });
  }

  /** Long-poll: resolves when the interaction is no longer open, or after timeoutMs. */
  waitFor(id: string, timeoutMs = 25_000): Promise<Interaction | undefined> {
    const i = this.db.getInteraction(id);
    if (!i || i.state !== "open") return Promise.resolve(i);
    return new Promise((resolve) => {
      const set = this.waiters.get(id) ?? new Set();
      const done = () => {
        clearTimeout(timer);
        set.delete(done);
        resolve(this.db.getInteraction(id));
      };
      const timer = setTimeout(done, timeoutMs);
      set.add(done);
      this.waiters.set(id, set);
    });
  }

  onReport(attemptId: string, report: WorkerReport) {
    this.db.insertReport(attemptId, report);
    this.db.updateAttempt(attemptId, { reported: 1 });
    this.log(attemptId, "report", { summary: report.summary });
    this.changed("report");
    this.snapshotPersonaSafe(attemptId, "report");
    void this.verify(attemptId)
      .then((v) => {
        const a = this.db.getAttempt(attemptId)!;
        const task = this.db.getTask(a.task_id)!;
        this.notifyLead(
          `${task.id} (${task.title}, ${a.harness}) reported: ${String(report.summary ?? "").slice(0, 300)} Checks: tests after the last edit: ${v.stale.verdict}; claims vs evidence: ${v.claims.verdict}${v.recorded ? "" : " (Wisdom has no recording of this session)"}. Details: worker_result ${task.id}.`,
        );
      })
      .catch((e) => this.log(attemptId, "verify.failed", { error: String(e) }));
  }

  // ------------------------------------------------------------------- lead

  leadTask(): Task | undefined {
    return this.db.getTask(LEAD_TASK);
  }

  leadAttempt(): Attempt | undefined {
    const t = this.leadTask();
    return t?.current_attempt ? this.db.getAttempt(t.current_attempt) : undefined;
  }

  leadIsLive(): boolean {
    const a = this.leadAttempt();
    return !!a && LIVE.includes(a.state);
  }

  /**
   * Starts the lead, or resumes it. A new lead (or a different harness) starts a new session;
   * otherwise the lead's session continues where it stopped. `goal` is typed as its first message.
   */
  async startLead(opts: { harness?: string; model?: string; goal?: string; fresh?: boolean } = {}): Promise<Attempt> {
    const lead = this.factory()?.lead;
    if (opts.model === undefined && lead?.model) opts = { ...opts, model: lead.model };
    const harness = opts.harness || lead?.harness || this.setting("leadHarness") || this.setting("defaultHarness");
    if (!isHarness(harness)) throw new Error(`unknown harness "${harness}"`);
    let task = this.leadTask();
    const cur = this.leadAttempt();
    if (cur && LIVE.includes(cur.state)) {
      if (opts.goal) this.sendMessage(cur.id, opts.goal);
      return cur;
    }
    if (!task) {
      const branch = await g.currentBranch(this.repo).catch(() => "HEAD");
      this.db.insertTask({
        id: LEAD_TASK, title: "Fleet lead", prompt: "Coordinate the fleet for the developer.", criteria: [],
        base_ref: branch, base_commit: await g.resolveCommit(this.repo, "HEAD"), status: "active",
        harness: harness as HarnessId, role: "lead", model: opts.model?.trim() || null, created_by: "developer",
      });
      task = this.leadTask()!;
    } else {
      this.db.updateTask(LEAD_TASK, { harness: harness as HarnessId, status: "active", ...(opts.model !== undefined ? { model: opts.model.trim() || null } : {}) });
      task = this.leadTask()!;
    }
    const greeting = opts.goal?.trim() || "You are now the fleet's lead. Call fleet_status, tell the developer in two or three lines what is running, then wait for their instructions.";
    if (cur && !opts.fresh && cur.harness === harness && cur.state !== "superseded" && !cur.session_id.startsWith("pending-")) {
      if (opts.goal) this.db.insertMessage(cur.id, opts.goal, "developer");
      return this.resume(cur.id);
    }
    const a = await this.startAttempt(task, { fresh: true, firstMessage: greeting });
    this.changed("lead");
    return a;
  }

  /** A notice for the lead, typed when it is free. Notices that arrive together are sent as one message. */
  notifyLead(text: string) {
    const a = this.leadAttempt();
    if (!a || (!LIVE.includes(a.state) && !this.handing.has(a.id))) return; // one being replaced hands its messages on
    const line = notice(text);
    if (!this.db.appendToPendingNotice(a.id, line)) this.db.insertMessage(a.id, line, "fleet");
    this.log(a.id, "lead.notice", { text });
    this.changed("message");
  }

  // ----------------------------------------------------------------- persona

  private sourcesFor(attempt: Attempt) {
    const all = this.harnessSources(attempt);
    // Workers run with their harness's own memory off (the fleet's memory is in their instructions).
    return this.db.getTask(attempt.task_id)?.role === "lead" ? all : all.filter((s) => s.kind !== "memory" || s.text !== undefined);
  }

  private harnessSources(attempt: Attempt) {
    if (box.runtimeFrom(attempt.sandbox ?? "")) {
      // A sandboxed harness reads its private home, not the developer's.
      const hostHome = path.join(this.paths.seats, attempt.id, "home");
      return adapterFor(attempt.harness).sources({
        cwd: attempt.worktree, repo: this.repo, env: box.hostHomeEnv(attempt.harness, hostHome), home: hostHome, agentCwd: box.IN.workspace, sandboxed: true,
      });
    }
    return adapterFor(attempt.harness).sources({ cwd: attempt.worktree, repo: this.repo, env: process.env as Record<string, string | undefined> });
  }

  private stopSandbox(a: Attempt) {
    const rt = box.runtimeFrom(a.sandbox ?? "");
    if (!rt) return;
    const done = box.stopContainer(rt, box.containerName(a.id)).then(() => {}, () => {}).finally(() => {
      if (this.stopping.get(a.id) === done) this.stopping.delete(a.id);
    });
    this.stopping.set(a.id, done);
  }

  /** For a sandboxed seat, runs the repo's own hooks (Wisdom's recording) on the host, with container paths mapped to host paths. */
  async relayHook(attemptId: string, event: Record<string, unknown>): Promise<void> {
    const a = this.db.getAttempt(attemptId);
    if (!a || !box.runtimeFrom(a.sandbox ?? "")) return;
    try {
      await box.relayHostHooks({
        harness: a.harness,
        repo: this.repo,
        cwd: a.worktree,
        event,
        map: [
          [box.IN.workspace, a.worktree],
          [box.IN.home, path.join(this.paths.seats, a.id, "home")],
          [box.IN.gitDir, path.join(this.repo, ".git")],
        ],
      });
    } catch (e) {
      this.log(attemptId, "relay.failed", { error: String(e).slice(0, 300) });
    }
  }

  /** Records what shapes this agent's decisions now. The fleet's own launch inputs come from the launch snapshot. */
  private snapshotPersona(attemptId: string, phase: "launch" | "report" | "exit", launchSources?: SourceSpec[]) {
    const a = this.db.getAttempt(attemptId)!;
    const fleetItems = launchSources ? this.personas.scan(launchSources) : this.launchItems(attemptId);
    const items = [...fleetItems, ...this.personas.scan(this.sourcesFor(a))];
    this.db.insertPersona(attemptId, phase, a.harness, items);
    this.log(attemptId, "persona.recorded", { phase, items: items.length });
  }

  private snapshotPersonaSafe(attemptId: string, phase: "report" | "exit") {
    try {
      this.snapshotPersona(attemptId, phase);
    } catch (e) {
      this.log(attemptId, "persona.failed", { phase, error: String(e) });
    }
  }

  private launchItems(attemptId: string): PersonaItem[] {
    const launches = this.db.personasFor(attemptId).filter((p) => p.phase === "launch");
    return ((launches.at(-1)?.items ?? []) as PersonaItem[]).filter((i) => i.scope === "fleet");
  }

  /** The launch snapshot, the current state, and what changed between them. */
  persona(taskOrAttempt: string): { attempt: string; harness: HarnessId; launch: { created_at: string; items: PersonaItem[] } | null; now: PersonaItem[]; changes: PersonaChange[]; history: { phase: string; created_at: string; changes: number }[] } {
    const a = this.resolveAttempt(taskOrAttempt);
    const rows = this.db.personasFor(a.id);
    const launch = [...rows].reverse().find((r) => r.phase === "launch");
    const current = [...this.launchItems(a.id), ...this.personas.scan(this.sourcesFor(a))];
    const launchItems = (launch?.items ?? []) as PersonaItem[];
    const history = rows.map((r, i) => ({ phase: r.phase, created_at: r.created_at, changes: i === 0 ? 0 : diffPersona(rows[i - 1].items as PersonaItem[], r.items as PersonaItem[]).length }));
    return { attempt: a.id, harness: a.harness, launch: launch ? { created_at: launch.created_at, items: launchItems } : null, now: current, changes: launch ? diffPersona(launchItems, current) : [], history };
  }

  // --------------------------------------------------------------- controls

  sendMessage(taskOrAttempt: string, text: string, source: MessageSource = "developer", instructedBy: string | null = null) {
    const a = this.resolveAttempt(taskOrAttempt);
    if (!text.trim()) throw new Error("empty message");
    if (source === "developer" && this.isHeadless(a)) throw Object.assign(new Error("workers take messages only from the lead: tell the lead (fleet ask …)"), { status: 403 });
    const m = this.db.insertMessage(a.id, text, source, instructedBy);
    this.log(a.id, "message.saved", { id: m.id, source });
    this.changed("message");
    if (a.state === "exited") void this.resume(a.id);
    return m;
  }

  typeRaw(attemptId: string, data: string) {
    const a = this.db.getAttempt(attemptId);
    if (a && this.isHeadless(a)) throw Object.assign(new Error("a worker runs headless and has no terminal to type into: tell the lead"), { status: 403 });
    const live = this.seats.get(attemptId);
    if (!live?.conn?.open) throw new Error("this agent's terminal is not connected");
    live.conn.write(data);
  }

  resize(attemptId: string, cols: number, rows: number) {
    this.seats.get(attemptId)?.conn?.resize(cols, rows);
  }

  async stop(taskOrAttempt: string) {
    const a = this.resolveAttempt(taskOrAttempt);
    const handing = this.handing.delete(a.id); // a handoff under way sees this and gives up
    if (!LIVE.includes(a.state) && !handing) return a;
    this.db.updateAttempt(a.id, { state: "stopped", ended_at: now() });
    this.cancelInteractions(a.id, "stopped");
    for (const m of this.db.messagesFor(a.id)) if (m.state === "pending") this.db.updateMessage(m.id, "cancelled");
    this.endSeat(a);
    this.stopSandbox(a); // ends everything the agent started inside; its container and files are kept for a resume
    if (this.isHeadless(a)) this.snapshotPersonaSafe(a.id, "exit");
    this.log(a.id, "attempt.stopped", {});
    this.changed("attempt");
    void this.schedule();
    return this.db.getAttempt(a.id)!;
  }

  async resume(taskOrAttempt: string) {
    const a = this.resolveAttempt(taskOrAttempt);
    if (LIVE.includes(a.state) || this.handing.has(a.id)) return a;
    if (a.state === "superseded") throw new Error("this attempt was replaced; resume the task's current attempt");
    if (!(await g.worktreeExists(a.worktree))) throw new Error(`the worktree ${a.worktree} is gone`);
    if (this.isHeadless(a)) {
      // An attempt whose first turn never started still has its first messages to take.
      if (!fs.existsSync(this.streamFile(a.id))) for (const m of this.db.messagesFor(a.id)) if (m.state === "uncertain") this.db.updateMessage(m.id, "pending");
      // Its next turn resumes the same session. With nothing waiting, it continues where it stopped.
      if (!this.db.messagesFor(a.id).some((m) => m.state === "pending")) this.db.insertMessage(a.id, "Continue your task from where you stopped. Check the worktree's current state first.", "fleet");
      this.db.updateAttempt(a.id, { state: "idle", ended_at: null, last_activity: "resumed" });
      this.log(a.id, "attempt.resumed", {});
      this.changed("attempt");
      return this.db.getAttempt(a.id)!;
    }
    if (this.sessionFull(a)) {
      await this.handoff(a.id);
      const next = this.leadAttempt()!;
      if (next.id !== a.id) return next;
    }
    this.seats.set(a.id, { conn: null, sessionStarted: false, lastOutput: Date.now(), reconnecting: false });
    await this.launch(a.id, { resume: true });
    this.changed("attempt");
    return this.db.getAttempt(a.id)!;
  }

  async retry(taskId: string, opts: { fresh?: boolean } = {}) {
    const task = this.getTask(taskId);
    if (task.role === "lead") return this.startLead({ fresh: true });
    const cur = task.current_attempt ? this.db.getAttempt(task.current_attempt) : undefined;
    if (cur && LIVE.includes(cur.state)) await this.stop(cur.id);
    await new Promise((r) => setTimeout(r, 300));
    return this.startAttempt(this.getTask(taskId), { fresh: !!opts.fresh });
  }

  async start(taskId: string) {
    const task = this.getTask(taskId);
    if (task.role === "lead") return this.startLead();
    if (task.status === "archived" || task.status === "landed") throw new Error(`task is ${task.status}`);
    const cur = task.current_attempt ? this.db.getAttempt(task.current_attempt) : undefined;
    if (cur && LIVE.includes(cur.state)) return cur; // dedupe repeated starts
    if (!cur) {
      this.db.updateTask(taskId, { status: "queued" });
      await this.schedule();
      return undefined;
    }
    return this.resume(cur.id);
  }

  getTask(id: string): Task {
    const t = this.db.getTask(id) ?? this.db.listTasks().find((x) => x.id.startsWith(id));
    if (!t) throw new Error(`no task ${id}`);
    return t;
  }

  resolveAttempt(taskOrAttempt: string): Attempt {
    const direct = this.db.getAttempt(taskOrAttempt);
    if (direct) return direct;
    const task = this.getTask(taskOrAttempt);
    const a = task.current_attempt ? this.db.getAttempt(task.current_attempt) : undefined;
    if (!a) throw new Error(`task ${task.id} has no attempt yet`);
    return a;
  }

  private workerAttempt(taskOrAttempt: string): Attempt {
    const a = this.resolveAttempt(taskOrAttempt);
    if (this.db.getTask(a.task_id)?.role === "lead") throw new Error("the lead has no worktree of its own: it works in the main checkout and changes nothing");
    return a;
  }

  // ------------------------------------------------------------- evidence

  async revision(a: Attempt): Promise<string> {
    const head = await g.out(a.worktree, ["rev-parse", "HEAD"]).catch(() => "?");
    const dirty = (await g.statusEntries(a.worktree)).length > 0;
    return `${head.slice(0, 12)}${dirty ? "+uncommitted" : ""}`;
  }

  async diff(taskOrAttempt: string) {
    const a = this.workerAttempt(taskOrAttempt);
    const task = this.db.getTask(a.task_id)!;
    if (!(await g.worktreeExists(a.worktree))) return { patch: "", files: [], missing: true };
    return { ...(await g.fullDiff(a.worktree, task.base_commit)), missing: false };
  }

  /**
   * What Wisdom recorded for an attempt. When its work ran over several sessions, their turns are counted
   * through in order, and `note` says which numbers belong to which session.
   */
  private async evidence(a: Attempt): Promise<{ ev: SessionEvidence; note: string }> {
    const evs = await Promise.all(this.chain(a).map((x) => sessionEvidence(this.repo, x.session_id)));
    if (evs.length === 1) return { ev: evs[0], note: "" };
    const last = evs.at(-1)!;
    const merged: SessionEvidence = { ...last, found: evs.some((e) => e.found), turns: [], gaps: [] };
    const parts: string[] = [];
    let at = 0;
    for (const [i, e] of evs.entries()) {
      const id = knowledge.shortSession(e.sessionId);
      merged.gaps.push(...(e.found ? e.gaps.map((x) => `${id}: ${x}`) : [`session ${id} is not recorded`]));
      if (!e.turns.length) continue;
      const first = at + 1;
      for (const [k, t] of e.turns.entries()) {
        const n = ++at;
        merged.turns.push({ n, input: i && !k ? afterHandover(t.input) : t.input, calls: t.calls.map((c) => ({ ...c, turn: n })), patches: t.patches.map((p) => ({ ...p, turn: n })) });
      }
      parts.push(`t${first}-t${at} are session ${id}`);
    }
    return { ev: merged, note: ` Turns are counted over the task's ${evs.length} sessions: ${parts.join(", ")}.` };
  }

  /** Runs the Wisdom evidence checks for an attempt and stores them against the current revision. */
  async verify(taskOrAttempt: string) {
    const a = this.workerAttempt(taskOrAttempt);
    const task = this.db.getTask(a.task_id)!;
    const revision = await this.revision(a);
    const { ev, note } = await this.evidence(a);
    const checkCommand = this.setting("checkCommand") || null;
    const stale = staleCheck(ev, { pattern: DEFAULT_CHECK_PATTERN, checkCommand });
    const d = await this.diff(a.id);
    const report = this.db.latestReport(a.id)?.report as WorkerReport | undefined;
    const claims = claimsCheck({ criteria: task.criteria, report: report ?? null, evidence: ev, diffFiles: d.files.map((f) => f.path), firstPrompt: task.prompt, checkCommand });
    if (note) stale.summary += note;
    this.db.insertCheck(a.id, "tests_cover_last_edit", stale.verdict, stale, revision);
    this.db.insertCheck(a.id, "claims_vs_evidence", claims.verdict, claims, revision);
    this.log(a.id, "verified", { stale: stale.verdict, claims: claims.verdict, revision });
    this.changed("verify");
    return { revision, recorded: ev.found, gaps: ev.gaps, stale, claims };
  }

  // ------------------------------------------------------------------ board

  groupOf(task: Task, a: Attempt | undefined, open: Interaction[]): string {
    if (task.status === "landed") return "landed";
    if (task.status === "archived") return "archived";
    if (task.status === "queued" || !a) return task.status === "active" && !a ? "held" : "queued";
    if (open.length) return "needs_you";
    if (a.state === "working" || a.state === "starting") return "running";
    if (a.state === "idle") return a.reported || a.turns > 0 ? "review" : "running";
    if (a.state === "exited" || a.state === "stopped") return a.reported ? "review" : "stopped";
    return "stopped";
  }

  private taskView(t: Task) {
    const a = t.current_attempt ? this.db.getAttempt(t.current_attempt) : undefined;
    const open = a ? this.db.openInteractions(a.id) : [];
    const messages = a ? this.db.messagesFor(a.id) : [];
    return {
      ...t,
      group: this.groupOf(t, a, open),
      queuedReason: this.queuedReason(t),
      attempt: a ? { ...a, seat_token: undefined, connected: !!this.seats.get(a.id)?.conn?.open, headless: t.role === "worker" } : null,
      attempts: this.db.attemptsFor(t.id).length,
      budget: this.budgetFor(t),
      open,
      messages: messages.filter((m) => m.state !== "accepted").slice(-5),
      report: a ? this.db.latestReport(a.id) ?? null : null,
      checks: a ? this.db.latestChecks(a.id) : [],
    };
  }

  board() {
    const all = this.db.listTasks();
    const tasks = all.filter((t) => t.role !== "lead").map((t) => this.taskView(t));
    const leadTask = all.find((t) => t.role === "lead");
    const { internalToken: _secret, ...stored } = this.db.settings();
    return { repo: this.repo, settings: { ...DEFAULTS, ...stored }, factory: this.factoryView(), policies: knowledge.policies(this.repo), memories: knowledge.memories(this.repo), lead: leadTask ? this.taskView(leadTask) : null, tasks, candidates: this.db.listCandidates() };
  }

  /** The seat folder (terminal log and composed config) of an attempt. */
  seatDir(attemptId: string): string {
    return path.join(this.paths.seats, attemptId);
  }

  /** True if this file exists inside the fleet's blob store and some recorded snapshot refers to it. */
  blobVisible(hash: string): boolean {
    return /^[a-f0-9]{64}$/.test(hash) && fs.existsSync(path.join(this.paths.blobs, hash)) && this.db.personaReferences(hash);
  }
}
