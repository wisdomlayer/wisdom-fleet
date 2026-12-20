// Pi adapter (pi-coding-agent 1.2 or newer).
//
// Start and resume are the same command: `pi --session-id <uuid>` opens that session in the
// working folder, creating it if missing. The fleet loads its own extension with `-e`
// (pi-extension.ts): it relays Pi's lifecycle events to the fleet in the same shape as Claude
// Code's hooks, and registers the fleet's MCP bridge. Pi has no permission prompts, so there is
// nothing to route to the inbox; questions still come through the fleet's ask_human tool.
//
// A worker runs in a worktree outside the repo, where the repo's gitignored `.pi/settings.json`
// (which loads Wisdom's extension) is absent, and where Wisdom's extension could not find the
// repo's `.wisdom/` from the working folder. The fleet's extension therefore loads Wisdom's
// extension itself, as if Pi had started in the main checkout.
//
// What Pi reads to decide (tracked by persona.ts):
//   user     $PI_CODING_AGENT_DIR (~/.pi/agent): AGENTS.override.md / AGENTS.md / CLAUDE.md, SYSTEM.md (replaces the
//            system prompt), APPEND_SYSTEM.md, settings.json, mcp.json, models.json, extensions/, skills/, prompts/;
//            ~/.agents/skills
//   project  AGENTS.override.md, AGENTS.md, CLAUDE.md in the working folder and every folder above it,
//            .pi/settings.json, .pi/mcp.json, .pi/SYSTEM.md, .pi/APPEND_SYSTEM.md, .pi/extensions/, .pi/skills/,
//            .pi/prompts/, .agents/skills/ from the working folder up to the repository root
//   memory   none built in; an extension may keep its own

import fs from "node:fs";
import path from "node:path";
import { SRC_DIR } from "../paths.ts";
import type { SourceSpec } from "../persona.ts";
import { ancestors, between } from "../persona.ts";
import type { DoctorLine, HarnessAdapter, ScanContext, SeatLaunch, SeatPlan } from "./types.ts";
import { displayArgs } from "./types.ts";
import { gitTop, home, readJson, runnable, versionOf } from "./util.ts";
import { IN, homeEnv } from "../sandbox.ts";

const CONTEXT_FILES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

function agentDir(env: Record<string, string | undefined>): string {
  return env.PI_CODING_AGENT_DIR ? path.resolve(env.PI_CODING_AGENT_DIR) : path.join(home(), ".pi", "agent");
}

function sameDir(a: string, b: string): boolean {
  const n = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
  return n(a) === n(b);
}

/** Pi's own installer keeps releases under ~/.pi/agent/install; npm installs a `pi` command. */
function managedEntry(): string | null {
  const root = path.join(home(), ".pi", "agent", "install");
  try {
    const version = fs.readFileSync(path.join(root, "current-version"), "utf8").trim();
    if (!/^[\w.-]+$/.test(version) || version === "..") return null;
    const pkg = path.join(root, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent");
    const meta = readJson(path.join(pkg, "package.json")) as { bin?: string | Record<string, string> } | null;
    const bin = typeof meta?.bin === "string" ? meta.bin : meta?.bin?.pi;
    return bin ? path.join(pkg, bin) : null;
  } catch {
    return null;
  }
}

/** Wisdom's Pi extension, as the repo's `.pi/settings.json` names it after `wisdom connect`. */
export function wisdomPiExtension(repo: string): string | null {
  const ext = (readJson(path.join(repo, ".pi", "settings.json"))?.extensions ?? []) as unknown[];
  const hit = ext.find((e) => typeof e === "string" && /harnesses[\\/]pi[\\/]extension\.js$/.test(e));
  return typeof hit === "string" && fs.existsSync(hit) ? hit : null;
}

export const pi: HarnessAdapter = {
  id: "pi",
  label: "Pi",
  namesOwnSession: false,
  startsOnPrompt: false,

  command(setting) {
    const configured = setting("piBin");
    if (configured) return runnable(configured);
    const entry = managedEntry();
    return entry ? { command: process.execPath, args: [entry] } : runnable("pi");
  },

  version(setting) {
    return versionOf(this.command(setting));
  },

  prepare(plan: SeatPlan): SeatLaunch {
    fs.mkdirSync(plan.seatDir, { recursive: true });
    if (!plan.sessionId) throw new Error("Pi needs a session id from the fleet");
    const boxed = !!plan.sandbox;
    const cmd = boxed ? { command: "pi", args: [] as string[] } : this.command(plan.setting);
    const extension = path.join(SRC_DIR, "harness", "pi-extension.ts");
    const headless = !!plan.headless;
    // A headless worker: `pi -p --mode json`, one turn per process, the prompt on stdin. --session-id continues the same session.
    const args = [...cmd.args, ...(headless ? ["-p", "--mode", "json"] : []), "--session-id", plan.sessionId, "-e", boxed ? `${IN.src}/harness/pi-extension.ts` : extension, "--append-system-prompt", plan.instructions];
    if (plan.model) args.push("--model", plan.model);
    if (plan.role === "lead") args.push("--exclude-tools", "edit,write");
    const wisdomExt = wisdomPiExtension(plan.repo);
    // In a sandbox Wisdom's Pi extension cannot run (it lives on the host and writes to the host's ledger).
    const env: Record<string, string> = boxed
      ? { ...plan.fleetEnv, FLEET_NODE: "node", FLEET_BRIDGE: `${IN.src}/bridge.ts`, ...homeEnv("pi") }
      : {
          ...plan.fleetEnv,
          FLEET_NODE: process.execPath,
          FLEET_BRIDGE: path.join(SRC_DIR, "bridge.ts"),
          FLEET_REPO: plan.repo,
          ...(wisdomExt && !sameDir(plan.cwd, plan.repo) ? { FLEET_WISDOM_PI_EXTENSION: wisdomExt } : {}),
        };
    return {
      command: cmd.command,
      args,
      env,
      ...(headless ? { stdin: plan.prompt ?? "" } : {}),
      promptInArgs: false,
      launchSources: [
        { kind: "launch", scope: "fleet", label: "Fleet instructions (--append-system-prompt)", text: plan.instructions },
        { kind: "launch", scope: "fleet", label: "Launch command", text: `pi ${displayArgs(args.slice(cmd.args.length))}` },
        { kind: "extensions", scope: "fleet", label: "Fleet extension (-e)", path: extension },
      ],
      notes: [
        ...(env.FLEET_WISDOM_PI_EXTENSION ? ["loads Wisdom's Pi extension from the main checkout so the worktree session is recorded"] : []),
        ...(boxed ? ["runs in a sandbox; Wisdom does not record Pi sessions in a sandbox yet"] : !wisdomExt ? ["Wisdom is not connected for Pi in this repo: its sessions will not be recorded"] : []),
      ],
    };
  },

  sources({ cwd, repo, env, home: homeDir }: ScanContext): SourceSpec[] {
    const a = agentDir(env);
    const out: SourceSpec[] = [];
    for (const n of CONTEXT_FILES) out.push({ kind: "instructions", scope: "user", label: `${n} (user)`, path: path.join(a, n), optional: true });
    out.push(
      { kind: "instructions", scope: "user", label: "SYSTEM.md (user, replaces the system prompt)", path: path.join(a, "SYSTEM.md"), optional: true },
      { kind: "instructions", scope: "user", label: "APPEND_SYSTEM.md (user)", path: path.join(a, "APPEND_SYSTEM.md"), optional: true },
      { kind: "settings", scope: "user", label: "settings.json (user)", path: path.join(a, "settings.json") },
      { kind: "mcp", scope: "user", label: "mcp.json (user)", path: path.join(a, "mcp.json"), optional: true },
      { kind: "settings", scope: "user", label: "models.json (user)", path: path.join(a, "models.json"), optional: true },
      { kind: "extensions", scope: "user", label: "extensions (user)", path: path.join(a, "extensions"), dir: true, optional: true },
      { kind: "skills", scope: "user", label: "skills (user)", path: path.join(a, "skills"), dir: true, optional: true },
      { kind: "skills", scope: "user", label: "skills (~/.agents/skills)", path: path.join(homeDir ?? home(), ".agents", "skills"), dir: true, optional: true },
      { kind: "commands", scope: "user", label: "prompts (user)", path: path.join(a, "prompts"), dir: true, optional: true },
    );
    for (const d of ancestors(cwd)) for (const n of ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"]) out.push({ kind: "instructions", scope: "project", label: `${n} (${d})`, path: path.join(d, n), optional: true });
    const pp = path.join(cwd, ".pi");
    out.push(
      { kind: "settings", scope: "project", label: ".pi/settings.json", path: path.join(pp, "settings.json"), optional: true },
      { kind: "mcp", scope: "project", label: ".pi/mcp.json", path: path.join(pp, "mcp.json"), optional: true },
      { kind: "instructions", scope: "project", label: ".pi/SYSTEM.md", path: path.join(pp, "SYSTEM.md"), optional: true },
      { kind: "instructions", scope: "project", label: ".pi/APPEND_SYSTEM.md", path: path.join(pp, "APPEND_SYSTEM.md"), optional: true },
      { kind: "extensions", scope: "project", label: ".pi/extensions", path: path.join(pp, "extensions"), dir: true, optional: true },
      { kind: "skills", scope: "project", label: ".pi/skills", path: path.join(pp, "skills"), dir: true, optional: true },
      { kind: "commands", scope: "project", label: ".pi/prompts", path: path.join(pp, "prompts"), dir: true, optional: true },
    );
    for (const d of between(gitTop(cwd), cwd).reverse()) out.push({ kind: "skills", scope: "project", label: `.agents/skills (${d})`, path: path.join(d, ".agents", "skills"), dir: true, optional: true });
    const w = wisdomPiExtension(repo);
    if (w && !sameDir(cwd, repo)) out.push({ kind: "extensions", scope: "local", label: "Wisdom's Pi extension (loaded from the main checkout)", path: w });
    out.push({ kind: "memory", scope: "user", label: "memory", text: "Pi has no built-in memory. Extensions listed here may keep their own.", note: "nothing to track" });
    return out;
  },

  async doctor(repo, setting): Promise<DoctorLine[]> {
    const v = this.version(setting);
    const lines: DoctorLine[] = [{ ok: v === null ? null : true, text: v ? `Pi: ${v}` : "Pi not found (optional): install it to run Pi workers" }];
    if (!v) return lines;
    const w = wisdomPiExtension(repo);
    lines.push({ ok: !!w, text: w ? "Wisdom records Pi here" : "Wisdom does not record Pi here: run wisdom connect" });
    return lines;
  },
};
