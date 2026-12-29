// `fleet`: the command line for people and agents. A thin client of the daemon,
// except for `daemon run`, `doctor` and `config` reads that work without it.

import path from "node:path";
import { parseArgs } from "node:util";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { readDaemonInfo, runDaemon, startDetached } from "./daemon.ts";
import { repoPaths } from "./paths.ts";
import * as g from "./git.ts";
import { resolveWisdomCli } from "./wisdom.ts";
import { DEFAULTS } from "./fleet.ts";
import { ADAPTERS, isHarness } from "./harness/index.ts";
import * as box from "./sandbox.ts";
import { fleetHome } from "./paths.ts";
import * as knowledge from "./knowledge.ts";
import { tokensText } from "./budget.ts";
import { choosePurge, sessionLine, sessionsText, type SessionView } from "./sessions.ts";
import { FACTORY_FILE, loadFactory, STARTER, STARTER_CULTURE, STARTER_IMPLEMENTER } from "./factory.ts";

const DEFAULT_PORT = Number(process.env.FLEET_PORT ?? 7480);

const HELP = `fleet: run coding agents (Claude Code, Codex, Pi) in parallel on one repo, with one lead
agent coordinating them and Wisdom as the evidence layer.

Start
  fleet up                        Start the daemon for this repo (background) and print the board's address
  fleet ui                        Open the board in your browser
  fleet doctor                    Check git, each harness, Wisdom, node-pty and folder trust
  fleet daemon run|stop|status    Run in the foreground, stop, or show the daemon

Factory (.fleet/factory.yaml: the lead, and the personas its workers take)
  fleet init                      Write a starter factory; never overwrites a file
  fleet factory                   Check the factory and show its lead and personas

Knowledge (.fleet/policies.md and .fleet/memory.md; every agent reads them)
  fleet policies                  Your standing decisions, with the session turns they came from
  fleet memory                    What workers learned, with who learned it and who asked
  fleet forget "<text>"           Remove one policy or memory (part of its text is enough)
  fleet intent                    Sessions with an intent: a cited summary, written once a session goes quiet
  fleet intent <task|session> [--write]
                                  Show one; --write writes it now (one run of the intentModel)
  fleet sessions                  Every recorded session, with what keeps it (a policy, landed work, …)
  fleet purge [<session>...]      Delete sessions nothing keeps, after Wisdom lists them and you say yes

Lead (you talk only to the lead; it creates tasks, messages workers and answers them.
      Workers run headless, one turn per message, and never talk to each other.)
  fleet lead                      The lead's state and open questions
  fleet lead start [--harness H] [--model M] [--fresh] ["<goal>"]
                                  Deploy the lead in the main checkout (it cannot edit files)
  fleet ask "<text>"              Send the lead a message (same as fleet lead say)
  fleet lead stop                 Stop the lead (its session is kept; start resumes it)
  fleet answer <id> allow|deny|terminal|"<text>"
                                  Answer the lead's own permission request or question

Work (read and control; to give a worker work, ask the lead)
  fleet ls                        The board: Needs you, Running, Queued, Ready for review, Stopped
  fleet show <task>               One task: attempts, messages, report, checks, recent events
  fleet output <task> [--follow]  A worker's headless output, turn by turn
  fleet stop|resume <task>        Stop the agent (keeps the worktree), or resume its session
  fleet retry <task> [--fresh]    New attempt; keeps the worktree unless --fresh
  fleet start <task>              Start a held task

Review and land
  fleet diff <task>               The full diff against the task's base, new files included
  fleet verify <task>             Wisdom evidence checks: do tests cover the last edit; claims vs evidence
  fleet land <task>... [--check "<cmd>"] [--target BRANCH]
                                  Commit, combine on a candidate branch, run the check on that commit
  fleet approve <candidate> [--unchecked]
                                  Fast-forward the target to exactly the tested commit
  fleet rm <task> [--force]       Remove worktrees and branches; lists what would be lost first
  fleet archive <task>            Hide from the board, delete nothing

Sandbox (workers in Docker or Podman containers: no permission prompts, only their worktree writable)
  fleet config sandbox docker|podman|""   Turn sandboxing on for new workers ("" turns it off)
  fleet sandbox build [--runtime R]       Build the image (the repo's .fleet/Dockerfile if it has one)
  fleet sandbox status                    Runtime, image, logins, network, limits, blocked requests
  fleet config sandboxNetwork open|allowlist|<network>
                                          open: full internet; allowlist: only model APIs and sandboxAllow
  fleet config sandboxAllow "github.com,*.npmjs.org"   Extra hosts for allowlist mode
  fleet config sandboxCpus 2 | sandboxMemory 4g | sandboxPids 512   Per-worker limits ("" for none)

Persona (what shapes an agent's decisions: instructions, memory, skills, settings, MCP, hooks)
  fleet persona <task|lead> [--all]
                                  What the agent was launched with, and what changed since

Settings
  fleet config [key] [value]
      maxParallel, defaultHarness (claude|codex|pi), checkCommand, setupCommand
      claudeBin, model, permissionMode                Claude Code
      codexBin, codexModel, codexSandbox, codexApproval, codexHookTrust (review|bypass)
      piBin, piModel                                  Pi
      leadHarness, leadModel, leadAnswersPermissions (off|on)
      sandbox (docker|podman), sandboxImage, sandboxShareLogins (off|on)
      sandboxNetwork (open|allowlist|<network>), sandboxAllow, sandboxCpus, sandboxMemory, sandboxPids

<task> is a task id or its first characters.`;

async function api(method: string, p: string, body?: unknown): Promise<any> {
  const paths = repoPaths(await g.repoRoot(process.cwd()));
  const info = readDaemonInfo(paths);
  if (!info) throw new Error("the fleet daemon is not running here; start it with: fleet up");
  const res = await fetch(`${info.url}${p}`, {
    method,
    headers: { "content-type": "application/json", "x-fleet-client": "1" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

const GROUPS: [string, string][] = [
  ["needs_you", "Needs you"],
  ["running", "Running"],
  ["queued", "Queued"],
  ["held", "Held"],
  ["review", "Ready for review"],
  ["stopped", "Stopped"],
  ["landed", "Landed"],
];

function ago(iso: string | null | undefined): string {
  if (!iso) return "";
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

function printOpen(open: any[], indent = "      ") {
  for (const i of open) {
    const what = i.kind === "approval" ? `permission: ${i.payload.summary}` : i.kind === "question" ? `question: ${i.payload.question}` : `terminal: ${i.payload.message}`;
    console.log(`${indent}${i.id}  ${what}`);
  }
}

function contextOf(a: any, budget: number): string {
  return a.context_tokens ? `context ${tokensText(a.context_tokens)}${budget ? ` of ${tokensText(budget)}` : ""}` : "";
}

function printLead(lead: any) {
  if (!lead?.attempt) return console.log("No lead deployed. Start one: fleet lead start [--harness claude|codex|pi] \"<goal>\"");
  const a = lead.attempt;
  console.log(`Lead (${a.harness})  [${a.state}${a.connected || a.state === "exited" || a.state === "stopped" ? "" : ", not connected"}]  ${a.last_activity ?? ""}  ${contextOf(a, lead.budget)}  ${ago(a.last_event_at)}`);
  printOpen(lead.open, "  ");
  for (const m of lead.messages) if (m.state !== "accepted") console.log(`  message ${m.id}: ${m.state}`);
}

function printBoard(state: any) {
  if (state.lead) printLead(state.lead);
  for (const [key, label] of GROUPS) {
    const tasks = state.tasks.filter((t: any) => t.group === key);
    if (!tasks.length) continue;
    console.log(`\n${label}`);
    for (const t of tasks) {
      const a = t.attempt;
      const bits = [t.id, `${t.persona ? `[${t.persona}] ` : ""}${t.title}${t.harness && t.harness !== "claude" ? ` (${t.harness})` : ""}`];
      if (a) bits.push(`[${a.state}${a.connected || a.headless ? "" : a.state === "exited" || a.state === "stopped" ? "" : ", not connected"}]`, a.branch, a.last_activity ?? "", contextOf(a, t.budget), ago(a.last_event_at));
      if (t.queuedReason) bits.push(t.queuedReason);
      console.log("  " + bits.filter(Boolean).join("  ·  "));
      printOpen(t.open);
      for (const c of t.checks) console.log(`      check ${c.kind}: ${c.verdict}  (${c.revision})`);
      for (const m of t.messages) if (m.state !== "accepted") console.log(`      message ${m.id}: ${m.state}`);
    }
  }
  const cands = state.candidates.filter((c: any) => c.state !== "landed").slice(0, 5);
  if (cands.length) {
    console.log("\nCandidates");
    for (const c of cands) console.log(`  ${c.id}  ${c.state}  → ${c.target}  ${c.detail ?? ""}`);
  }
  if (!state.tasks.length) console.log('No tasks yet. Ask the lead for work: fleet ask "<what to do>" (start it first: fleet lead start)');
}

/** Lists what nothing keeps and hands it to `wisdom delete`, which asks at this terminal. No --yes: only a person confirms. */
async function purge(refs: string[]) {
  if (process.env.FLEET_ROLE) throw new Error("only the developer purges sessions: suggest it to them");
  const chosen = choosePurge((await api("GET", "/api/sessions")) as SessionView[], refs).slice(0, 500); // a command line has a limit
  if (!chosen.length) return console.log("Nothing to purge: something keeps every session. See why with: fleet sessions");
  console.log(`Nothing keeps ${chosen.length === 1 ? "this session" : `these ${chosen.length} sessions`}:\n${chosen.map(sessionLine).join("\n")}\n`);
  const ids = chosen.map((s) => s.id);
  const cli = resolveWisdomCli();
  const cwd = await g.repoRoot(process.cwd());
  const code = await new Promise<number>((resolve, reject) => {
    const child = spawn(cli.cmd, [...cli.prefix, "delete", ...ids], { cwd, stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (c) => resolve(c ?? 1));
  });
  const { gone } = (await api("POST", "/api/sessions/purged", { sessions: ids })) as { gone: string[] };
  if (gone.length) console.log(`Their intents were removed too.`);
  process.exitCode = code;
}

async function doctor() {
  const ok = (b: boolean | null) => (b === null ? "    " : b ? "ok  " : "FIX ");
  let repo = "";
  try {
    repo = await g.repoRoot(process.cwd());
    console.log(`${ok(true)}git repository: ${repo}`);
  } catch {
    console.log(`${ok(false)}not inside a git repository: run fleet from your project`);
    return;
  }
  const info = readDaemonInfo(repoPaths(repo));
  let stored: Record<string, string> = {};
  if (info) stored = await api("GET", "/api/settings").catch(() => ({}));
  const setting = (k: string) => stored[k] || DEFAULTS[k] || "";
  const cli = resolveWisdomCli();
  try {
    const v = execFileSync(cli.cmd, [...cli.prefix, "--version"], { encoding: "utf8", windowsHide: true }).trim();
    console.log(`${ok(true)}Wisdom: ${v}`);
  } catch {
    console.log(`${ok(false)}Wisdom not found: npm install -g @wisdomlayer/wisdom, then wisdom connect`);
  }
  for (const a of Object.values(ADAPTERS)) {
    console.log(`\n${a.label}`);
    for (const line of await a.doctor(repo, setting)) console.log(`  ${ok(line.ok)}${line.text}`);
  }
  console.log("\nSandbox");
  for (const line of await sandboxLines(repo, setting)) console.log(`  ${ok(line.ok)}${line.text}`);
  console.log("");
  try {
    const { createRequire } = await import("node:module");
    createRequire(import.meta.url)("node-pty");
    console.log(`${ok(true)}node-pty (terminal host)`);
  } catch (e) {
    console.log(`${ok(false)}node-pty failed to load: ${String(e).slice(0, 200)}`);
  }
  console.log(info ? `${ok(true)}daemon running at ${info.url}` : `     daemon not running: fleet up`);
}

async function sandboxLines(repo: string, setting: (k: string) => string): Promise<{ ok: boolean | null; text: string }[]> {
  const chosen = box.runtimeFrom(setting("sandbox"));
  const lines: { ok: boolean | null; text: string }[] = [];
  for (const rt of ["docker", "podman"] as const) {
    const v = await box.runtimeVersion(rt);
    if (v || rt === chosen) lines.push({ ok: v ? true : rt === chosen ? false : null, text: v ? `${rt} ${v}` : `${rt} is not installed or not running${rt === chosen ? ": start it, or fleet config sandbox \"\"" : ""}` });
  }
  if (!chosen) {
    lines.push({ ok: null, text: "workers run on this machine (no sandbox): fleet config sandbox docker to contain them" });
    return lines;
  }
  const image = setting("sandboxImage") || box.DEFAULT_IMAGE;
  const built = await box.imageExists(chosen, image);
  lines.push({ ok: built, text: built ? `image ${image}` : `image ${image} is not built: fleet sandbox build` });
  const secrets = Object.keys(box.sandboxSecrets(fleetHome()));
  const share = setting("sandboxShareLogins") === "on";
  lines.push({
    ok: secrets.length > 0 || share ? true : false,
    text: share
      ? `logins: your Claude Code, Codex and Pi logins are copied into each sandbox${secrets.length ? `, plus ${secrets.join(", ")}` : ""}`
      : secrets.length
        ? `logins: ${secrets.join(", ")} from ${path.join(fleetHome(), "sandbox.env")}`
        : `no logins for sandboxes: put keys (CLAUDE_CODE_OAUTH_TOKEN from claude setup-token, OPENAI_API_KEY, ...) in ${path.join(fleetHome(), "sandbox.env")}, or fleet config sandboxShareLogins on`,
  });
  try {
    const net = box.networkFrom(setting("sandboxNetwork"), setting("sandboxAllow"));
    if (net.kind === "allowlist") {
      lines.push({ ok: true, text: `network: allowlist through ${box.PROXY_NAME}; allowed ${net.hosts.join(", ")}` });
      const denied = await box.recentDenials(chosen, 8).catch(() => [] as string[]);
      if (denied.length) lines.push({ ok: null, text: `recently blocked: ${denied.map((d) => d.slice(5)).join(", ")}` });
    } else if (net.kind === "named") lines.push({ ok: true, text: `network: ${net.name} (your network; the fleet does not filter it)` });
    else lines.push({ ok: null, text: "network: open (full internet). fleet config sandboxNetwork allowlist to allow only model APIs" });
  } catch (e) {
    lines.push({ ok: false, text: `network: ${(e as Error).message}` });
  }
  try {
    const r = box.resourcesFrom(setting);
    const parts = [r.cpus && `${r.cpus} CPUs`, r.memory && `${r.memory} memory`, r.pids && `${r.pids} processes`].filter(Boolean);
    lines.push({ ok: null, text: parts.length ? `limits per worker: ${parts.join(", ")}` : "limits per worker: none (sandboxCpus, sandboxMemory, sandboxPids)" });
  } catch (e) {
    lines.push({ ok: false, text: `limits: ${(e as Error).message}` });
  }
  void repo;
  return lines;
}

async function printOutput(task: string | undefined, follow: boolean) {
  if (!task) throw new Error("which task? fleet output <task>");
  const t = await api("GET", `/api/tasks/${task}`);
  const attempt = t.attempts?.[t.attempts.length - 1];
  if (!attempt) throw new Error("this task has no attempt yet");
  const info = readDaemonInfo(repoPaths(await g.repoRoot(process.cwd())))!;
  const ctl = new AbortController();
  const res = await fetch(`${info.url}/api/attempts/${attempt.id}/output`, { headers: { "x-fleet-client": "1" }, signal: ctl.signal });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const decoder = new TextDecoder();
  let buf = "";
  let quiet: NodeJS.Timeout | undefined;
  const settle = () => {
    if (follow) return;
    clearTimeout(quiet);
    quiet = setTimeout(() => ctl.abort(), 700); // the backlog arrives at once; stop when it pauses
  };
  settle();
  try {
    for await (const chunk of res.body as any) {
      buf += decoder.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const ev = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = ev.split("\n").find((l) => l.startsWith("data: "));
        if (!data) continue;
        const line = JSON.parse(data.slice(6));
        console.log(line.kind === "turn" ? `\n== ${line.text}` : line.kind === "tool" ? `  ${line.text}` : line.kind === "error" ? `  ! ${line.text}` : line.text);
      }
      settle();
    }
  } catch (e) {
    if ((e as Error).name !== "AbortError") throw e;
  }
}

const KIND_ORDER = ["launch", "instructions", "memory", "skills", "agents", "commands", "rules", "settings", "mcp", "hooks", "plugins", "extensions"];

function printPersona(p: any, all: boolean) {
  console.log(`Persona of ${p.attempt} (${p.harness})${p.launch ? `, launched ${ago(p.launch.created_at)}` : ", no launch snapshot"}`);
  const items = (p.now as any[]).filter((i) => all || i.exists);
  const kinds = [...new Set(items.map((i) => i.kind))].sort((x, y) => (KIND_ORDER.indexOf(x) + 99) % 99 - (KIND_ORDER.indexOf(y) + 99) % 99);
  for (const k of kinds) {
    console.log(`\n${k}`);
    for (const i of items.filter((x) => x.kind === k)) {
      const size = !i.exists ? "missing" : i.bytes === undefined ? "" : (i.bytes >= 1024 ? `${Math.round(i.bytes / 1024)} KB` : `${i.bytes} B`);
      const flags = [i.redacted && "redacted", i.truncated && "truncated", i.note].filter(Boolean).join(", ");
      console.log(`  [${i.scope}] ${i.label}${i.file ? ` / ${i.file}` : ""}  ${size}${flags ? `  (${flags})` : ""}\n      ${i.path}`);
    }
  }
  if (p.changes.length) {
    console.log(`\nChanged since launch`);
    for (const c of p.changes) console.log(`  ${c.change.padEnd(8)} [${c.item.kind}] ${c.item.label}${c.item.file ? ` / ${c.item.file}` : ""}`);
  } else if (p.launch) console.log("\nNothing changed since launch.");
  if (!all) console.log("\n(--all also lists the places that were checked but do not exist)");
}

function openBrowser(url: string) {
  const cmd = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true }).unref();
}

export async function main(argv: string[]) {
  const [cmd, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      criteria: { type: "string", short: "c", multiple: true },
      title: { type: "string" },
      base: { type: "string" },
      hold: { type: "boolean" },
      harness: { type: "string" },
      model: { type: "string" },
      all: { type: "boolean" },
      runtime: { type: "string" },
      fresh: { type: "boolean" },
      write: { type: "boolean" },
      follow: { type: "boolean", short: "f" },
      force: { type: "boolean" },
      check: { type: "string" },
      target: { type: "string" },
      unchecked: { type: "boolean" },
      port: { type: "string" },
      json: { type: "boolean" },
    },
  });
  const out = (v: unknown) => console.log(values.json ? JSON.stringify(v, null, 2) : typeof v === "string" ? v : JSON.stringify(v, null, 2));

  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      return console.log(HELP);
    case "up": {
      const repo = await g.repoRoot(process.cwd());
      const info = await startDetached(repo, values.port ? Number(values.port) : DEFAULT_PORT);
      return console.log(`Fleet daemon running for ${info.repo}\nBoard: ${info.url}`);
    }
    case "ui": {
      const info = readDaemonInfo(repoPaths(await g.repoRoot(process.cwd())));
      if (!info) throw new Error("the daemon is not running: fleet up");
      openBrowser(info.url);
      return console.log(info.url);
    }
    case "daemon": {
      const sub = positionals[0];
      const repo = await g.repoRoot(process.cwd());
      const paths = repoPaths(repo);
      if (sub === "run") {
        await runDaemon(repo, values.port ? Number(values.port) : DEFAULT_PORT);
        return;
      }
      const info = readDaemonInfo(paths);
      if (sub === "stop") {
        if (!info) return console.log("not running");
        // Never kill the daemon's process tree: on Windows the seat hosts are in it, and the agents must survive.
        try {
          await fetch(`${info.url}/api/shutdown`, { method: "POST", headers: { "x-fleet-client": "1" }, signal: AbortSignal.timeout(3000) });
        } catch {
          /* fall back below */
        }
        for (let i = 0; i < 20 && readDaemonInfo(paths); i++) await new Promise((r) => setTimeout(r, 150));
        if (readDaemonInfo(paths)) process.kill(info.pid); // this one process only
        return console.log(`stopped daemon ${info.pid}. Agents keep running; the next daemon reattaches to them.`);
      }
      return console.log(info ? `running at ${info.url} (pid ${info.pid})` : "not running");
    }
    case "doctor":
      return doctor();
    case "init": {
      const repo = await g.repoRoot(process.cwd());
      if (fs.existsSync(path.join(repo, FACTORY_FILE))) throw new Error(`${FACTORY_FILE} already exists; edit it, then check it with: fleet factory`);
      for (const [rel, body] of [["factory.yaml", STARTER], ["culture.md", STARTER_CULTURE], ["personas/implementer.md", STARTER_IMPLEMENTER]]) {
        const file = path.join(repo, ".fleet", rel);
        if (fs.existsSync(file)) {
          console.log(`kept   .fleet/${rel}`);
          continue;
        }
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, body, { flag: "wx" });
        console.log(`wrote  .fleet/${rel}`);
      }
      return console.log("Edit the personas, check them with: fleet factory\nThen deploy the lead: fleet lead start (a lead that is already running sees new personas in fleet_status)");
    }
    case "factory": {
      const f = loadFactory(await g.repoRoot(process.cwd()));
      if (!f) return console.log(`No ${FACTORY_FILE} here. Write a starter: fleet init`);
      if (values.json) return out(f);
      console.log(`Factory ${f.name}: valid\nLead: ${f.lead.harness ?? "default harness"}${f.lead.model ? ` (${f.lead.model})` : ""}${f.lead.guidance ? ", with its own guidance" : ""}\nCulture: ${f.cultureFile ? path.basename(f.cultureFile) : f.culture ? "inline" : "none"}\n`);
      for (const p of f.personas) {
        console.log(`${p.id}${p.id === f.defaultPersona ? " (default)" : ""}: ${p.summary}`);
        console.log(`    ${[p.harness ?? "default harness", p.model, p.max && `at most ${p.max} at once`, p.skills.length && `skills: ${p.skills.map((s) => path.basename(s)).join(", ")}`, p.criteria.length && `${p.criteria.length} standing criteria`].filter(Boolean).join(" · ")}`);
      }
      return;
    }
    case "policies":
    case "memory": {
      const repo = await g.repoRoot(process.cwd());
      const list = cmd === "memory" ? knowledge.memories(repo) : knowledge.policies(repo);
      if (values.json) return out(list);
      if (!list.length) return console.log(cmd === "memory" ? "No memories yet. Workers add them as they learn." : "No policies yet. Tell the lead what should always or never happen.");
      for (const e of list) console.log([`- ${e.text}`, ...(e.why ? [`Why: ${e.why}`] : []), ...e.sources].join("\n    "));
      return console.log("\nOpen a source with: wisdom open <turn> --capture <session>");
    }
    case "intent": {
      const ref = positionals[0];
      if (values.write && !ref) throw new Error("which one? fleet intent <task|session> --write");
      const at = ref ? `/api/intents/${encodeURIComponent(ref)}` : "/api/intents";
      const r = await (values.write ? api("POST", at, {}) : api("GET", at));
      return console.log(r.text);
    }
    case "sessions": {
      const all = (await api("GET", "/api/sessions")) as SessionView[];
      return values.json ? out(all) : console.log(sessionsText(all));
    }
    case "purge":
      return purge(positionals);
    case "forget": {
      const r = knowledge.forget(await g.repoRoot(process.cwd()), positionals.join(" "));
      return console.log(`Removed the ${r.kind}: ${r.entry.text}${r.entry.sources.length ? `\n    ${r.entry.sources.join("\n    ")}` : ""}`);
    }
    case "add":
      throw new Error(`tasks are created by the lead now. Ask it: fleet ask "${positionals.join(" ") || "<what to do>"}"`);
    case "ask":
      return out(await api("POST", "/api/lead/message", { text: positionals.join(" ") }));
    case "output":
      return printOutput(positionals[0], !!values.follow);
    case "lead": {
      const [sub, ...words] = positionals;
      if (!sub || sub === "status") {
        const l = await api("GET", "/api/lead");
        return values.json ? out(l) : printLead(l);
      }
      if (sub === "start") {
        if (values.harness && !isHarness(values.harness)) throw new Error(`unknown harness ${values.harness}: use claude, codex or pi`);
        const r = await api("POST", "/api/lead/start", { harness: values.harness, model: values.model, goal: words.join(" ") || undefined, fresh: !!values.fresh });
        return out(values.json ? r : `Lead started (${r.harness ?? values.harness ?? "default harness"}). Watch it on the board: fleet ui`);
      }
      if (sub === "stop") return out(await api("POST", "/api/lead/stop"));
      if (sub === "say") return out(await api("POST", "/api/lead/message", { text: words.join(" ") }));
      throw new Error(`unknown lead command ${sub}: use start, say, stop or status`);
    }
    case "sandbox": {
      const repo = await g.repoRoot(process.cwd());
      let stored: Record<string, string> = {};
      if (readDaemonInfo(repoPaths(repo))) stored = await api("GET", "/api/settings").catch(() => ({}));
      const setting = (k: string) => stored[k] || DEFAULTS[k] || "";
      const sub = positionals[0] ?? "status";
      if (sub === "status") {
        for (const line of await sandboxLines(repo, setting)) console.log(`${line.ok === null ? "    " : line.ok ? "ok  " : "FIX "}${line.text}`);
        return;
      }
      if (sub === "build") {
        const rt = box.runtimeFrom(values.runtime ?? "") ?? box.runtimeFrom(setting("sandbox")) ?? "docker";
        if (!(await box.runtimeVersion(rt))) throw new Error(`${rt} is not running: start it first`);
        const image = setting("sandboxImage") || box.DEFAULT_IMAGE;
        const own = path.join(repo, ".fleet");
        const context = fs.existsSync(path.join(own, "Dockerfile")) ? own : box.DOCKERFILE_DIR;
        if (context === own && image === box.DEFAULT_IMAGE) {
          // The project's image starts FROM the fleet's: build that first.
          console.log(`Building the base image ${box.DEFAULT_IMAGE} ...`);
          const code = await box.buildImage(rt, `${box.DEFAULT_IMAGE.split(":")[0]}-base:latest`, box.DOCKERFILE_DIR, (l) => console.log(`  ${l}`));
          if (code !== 0) throw new Error("the base image did not build");
        }
        console.log(`Building ${image} with ${rt} from ${context} ...`);
        const code = await box.buildImage(rt, image, context, (l) => console.log(`  ${l}`));
        if (code !== 0) throw new Error(`the build failed (exit ${code})`);
        return console.log(`Built ${image}. Turn sandboxes on for new workers: fleet config sandbox ${rt}`);
      }
      throw new Error(`unknown sandbox command ${sub}: use build or status`);
    }
    case "persona": {
      const p = await api("GET", `/api/tasks/${positionals[0] ?? "lead"}/persona`);
      return values.json ? out(p) : printPersona(p, !!values.all);
    }
    case "ls":
    case "status": {
      const s = await api("GET", "/api/state");
      return values.json ? out(s) : printBoard(s);
    }
    case "show":
      return out(await api("GET", `/api/tasks/${positionals[0]}`));
    case "say":
      throw new Error(`workers take messages only from the lead. Ask it: fleet ask "tell ${positionals[0] ?? "<task>"}: ${positionals.slice(1).join(" ") || "..."}"`);
    case "answer": {
      const [id, ...words] = positionals;
      const text = words.join(" ");
      const body = text === "allow" ? { allow: true } : text === "deny" ? { allow: false } : text === "terminal" ? { terminal: true } : { answer: text };
      return out(await api("POST", `/api/interactions/${id}/answer`, body));
    }
    case "start":
    case "stop":
    case "resume":
      return out(await api("POST", `/api/tasks/${positionals[0]}/${cmd}`));
    case "retry":
      return out(await api("POST", `/api/tasks/${positionals[0]}/retry`, { fresh: !!values.fresh }));
    case "diff": {
      const d = await api("GET", `/api/tasks/${positionals[0]}/diff`);
      return console.log(values.json ? JSON.stringify(d.files, null, 2) : d.patch || "(no changes)");
    }
    case "verify": {
      const v = await api("POST", `/api/tasks/${positionals[0]}/verify`);
      if (values.json) return out(v);
      console.log(`Revision ${v.revision}${v.recorded ? "" : "  (Wisdom has no recording of this session)"}`);
      console.log(`\nTests cover the last edit: ${v.stale.verdict}\n  ${v.stale.summary}`);
      console.log(`\nClaims vs evidence: ${v.claims.verdict}\n  ${v.claims.summary}`);
      for (const c of v.claims.criteria) console.log(`  - [${c.verdict}] ${c.criterion}\n      worker: ${c.claim}${c.workerEvidence ? ` (${c.workerEvidence})` : ""}\n      ${c.note}`);
      for (const c of v.claims.claimedChecks) console.log(`  claimed check "${c.command}": ${c.recorded ? (c.afterLastEdit ? "recorded after the last edit" : "recorded BEFORE the last edit") : "NOT in the recording"}`);
      for (const l of v.claims.laterInstructions) console.log(`  later instruction t${l.turn}: ${l.text.slice(0, 160)}`);
      if (v.gaps.length) console.log(`\nRecording gaps:\n  ${v.gaps.slice(0, 8).join("\n  ")}`);
      return;
    }
    case "land": {
      const c = await api("POST", "/api/land", { tasks: positionals, check: values.check, target: values.target });
      return out(values.json ? c : `Candidate ${c.id}: ${c.state}\n${c.detail ?? ""}${c.check?.output ? `\n--- check output (tail) ---\n${String(c.check.output).slice(-3000)}` : ""}${c.state === "passed" || c.state === "unchecked" ? `\nLand it: fleet approve ${c.id}${c.state === "unchecked" ? " --unchecked" : ""}` : ""}`);
    }
    case "approve": {
      const c = await api("POST", `/api/candidates/${positionals[0]}/approve`, { allowUnchecked: !!values.unchecked });
      return out(values.json ? c : c.detail);
    }
    case "rm": {
      const r = await api("POST", `/api/tasks/${positionals[0]}/remove`, { force: !!values.force });
      if (r.removed) return console.log("Removed.");
      console.log("Not removed: this would lose work.");
      for (const p of r.preview) {
        console.log(`  ${p.branch}: ${p.unmergedCommits} unmerged commit(s), ${p.uncommitted.length} uncommitted file(s), ${p.ignored.length} ignored file(s)`);
        for (const f of [...p.uncommitted, ...p.ignored.map((i: string) => `ignored ${i}`)].slice(0, 10)) console.log(`    ${f}`);
      }
      return console.log("Run again with --force to remove anyway, or fleet archive to hide it and keep everything.");
    }
    case "archive":
      return out(await api("POST", `/api/tasks/${positionals[0]}/archive`));
    case "config": {
      const [key, value] = positionals;
      if (key && value !== undefined) return out(await api("POST", "/api/settings", { [key]: value }));
      const s = await api("GET", "/api/settings");
      delete s.internalToken;
      return out(key ? s[key] : s);
    }
    default:
      console.error(`unknown command ${cmd}\n`);
      console.log(HELP);
      process.exitCode = 2;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`fleet: ${e instanceof Error ? e.message : e}`);
    process.exitCode = 1;
  });
}
