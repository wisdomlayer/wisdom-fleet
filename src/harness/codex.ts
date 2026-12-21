// Codex adapter (Codex CLI 0.164 or newer).
//
// Start: `codex [-c …] [PROMPT]`, resume: `codex resume [-c …] <session id> [PROMPT]`.
// Everything the fleet adds goes in `-c` session flags, so the developer's ~/.codex is never
// written: the fleet's instructions (`developer_instructions`), its hooks (`hooks.<Event>`), its
// MCP bridge (`mcp_servers.fleet`), and `check_for_update_on_startup=false` so an update screen
// cannot block a seat.
//
// Codex differs from Claude Code in three ways the fleet handles here and in fleet.ts:
//   - It names its own session, and starts it only with the first prompt: no hook fires before
//     that. So the first message goes on the command line, and the session id is learned from
//     the first SessionStart hook.
//   - It runs a hook only after the developer trusted it in /hooks. Session-flag hooks are
//     trusted by position and content, so the fleet's hook command never changes: trusted once,
//     it stays trusted. (Setting codexHookTrust=bypass passes --dangerously-bypass-hook-trust.)
//   - A worktree counts as part of its repository for folder trust (verified on 0.164.0).
//
// What Codex reads to decide (tracked by persona.ts):
//   user     $CODEX_HOME (~/.codex): AGENTS.override.md or AGENTS.md, config.toml (model, personality,
//            approvals, MCP servers, plugins), rules/ (command policy), skills/, prompts/, agents/, hooks.json,
//            memories/ (MEMORY.md, memory_summary.md, raw_memories.md, rollout_summaries/, skills/), memories_*.sqlite;
//            ~/.agents/skills
//   project  AGENTS.override.md or AGENTS.md (and configured fallback names) in each folder from the
//            repository root down to the working folder, .codex/config.toml, .codex/hooks.json, .codex/agents/,
//            .agents/skills/ from the working folder up to the repository root

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { SRC_DIR } from "../paths.ts";
import type { SourceSpec } from "../persona.ts";
import { between } from "../persona.ts";
import { hookCommand } from "./claude.ts";
import type { DoctorLine, HarnessAdapter, ScanContext, SeatLaunch, SeatPlan } from "./types.ts";
import { displayArgs } from "./types.ts";
import { gitTop, home, hooksFrom, runnable, toToml, versionOf } from "./util.ts";
import { IN, homeEnv } from "../sandbox.ts";

export const CODEX_HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "Stop", "SessionEnd"];

function codexHome(env: Record<string, string | undefined>): string {
  return env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(home(), ".codex");
}

function sameDir(a: string, b: string): boolean {
  const n = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
  return n(a) === n(b);
}

/** The `-c` flags that carry the fleet's hooks, plus the repo's own Codex hooks for a worktree seat. */
export function hookFlags(repo: string, worktreeSeat: boolean, inContainer = false): string[] {
  const groups: Record<string, unknown[]> = {};
  // In a sandbox the repo's own hooks cannot run (they name host paths): the daemon runs them on the host.
  if (worktreeSeat && !inContainer) for (const [ev, list] of Object.entries(hooksFrom(path.join(repo, ".codex", "hooks.json")))) if (Array.isArray(list)) groups[ev] = [...list];
  for (const ev of CODEX_HOOK_EVENTS) {
    groups[ev] = [...(groups[ev] ?? []), { hooks: [{ type: "command", command: hookCommand(inContainer), timeout: ev === "PermissionRequest" ? 86_400 : inContainer ? 60 : 30 }] }];
  }
  return Object.entries(groups).flatMap(([ev, list]) => ["-c", `hooks.${ev}=${toToml(list)}`]);
}

/** Hook trust as Codex reports it, through `codex app-server` (hooks/list). No thread starts and no model is called. */
export async function codexHookStatus(cmd: { command: string; args: string[] }, cwd: string, flags: string[]): Promise<{ command: string; event: string; trust: string }[] | null> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd.command, [...cmd.args, ...flags, "app-server"], { cwd, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      return resolve(null);
    }
    const lines = createInterface({ input: child.stdout });
    const done = (v: { command: string; event: string; trust: string }[] | null) => {
      clearTimeout(timer);
      lines.close();
      child.kill();
      resolve(v);
    };
    const timer = setTimeout(() => done(null), 15_000);
    const send = (m: unknown) => child.stdin.write(JSON.stringify(m) + "\n");
    child.on("error", () => done(null));
    child.stdin.on("error", () => done(null));
    lines.on("line", (line) => {
      let m: { id?: number; result?: { data?: { hooks?: { command: string; eventName: string; trustStatus: string }[] }[] }; error?: unknown };
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.id === 1) {
        send({ method: "initialized" });
        send({ id: 2, method: "hooks/list", params: { cwds: [cwd] } });
      } else if (m.id === 2) {
        if (m.error) return done(null);
        done((m.result?.data ?? []).flatMap((e) => e.hooks ?? []).map((h) => ({ command: h.command, event: h.eventName, trust: h.trustStatus })));
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "wisdom-fleet", version: "0.2.0" } } });
  });
}

/** Fallback instruction file names a project may configure (`project_doc_fallback_filenames`). */
function fallbackNames(configToml: string): string[] {
  const m = /^\s*project_doc_fallback_filenames\s*=\s*\[([^\]]*)\]/m.exec(configToml);
  return m ? [...m[1].matchAll(/"([^"]+)"|'([^']+)'/g)].map((x) => x[1] ?? x[2]) : [];
}

export const codex: HarnessAdapter = {
  id: "codex",
  label: "Codex",
  namesOwnSession: true,
  startsOnPrompt: true,

  command(setting) {
    return runnable(setting("codexBin") || "codex");
  },

  version(setting) {
    return versionOf(this.command(setting));
  },

  prepare(plan: SeatPlan): SeatLaunch {
    fs.mkdirSync(plan.seatDir, { recursive: true });
    const worktreeSeat = !sameDir(plan.cwd, plan.repo);
    const boxed = !!plan.sandbox;
    const cmd = boxed ? { command: "codex", args: [] as string[] } : this.command(plan.setting);
    const flags = [
      "-c", "check_for_update_on_startup=false",
      "-c", `developer_instructions=${toToml(plan.instructions)}`,
      ...hookFlags(plan.repo, worktreeSeat, boxed),
      "-c", `mcp_servers.fleet.command=${toToml(boxed ? "node" : process.execPath)}`,
      "-c", `mcp_servers.fleet.args=${toToml([boxed ? `${IN.src}/bridge.ts` : path.join(SRC_DIR, "bridge.ts")])}`,
      "-c", `mcp_servers.fleet.env=${toToml(plan.fleetEnv)}`,
      "-c", "mcp_servers.fleet.tool_timeout_sec=86400",
      "-c", "mcp_servers.fleet.startup_timeout_sec=30",
    ];
    // A worker's lessons go to the fleet's memory (the remember tool), which has sources; not to Codex's own.
    if (plan.role !== "lead") flags.push("-c", "features.memories=false");
    if (plan.model) flags.push("-m", plan.model);
    const headless = !!plan.headless;
    if (boxed) {
      // The container is the boundary: no approvals, no nested Codex sandbox, and the fleet's own session hooks run untrusted-by-hash.
      flags.push("--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust");
    } else if (headless) {
      // Nobody can answer an approval in a headless run: Codex's own sandbox keeps it to the worktree,
      // a command it blocks fails back to the model, and there is no terminal to trust hooks in.
      // (`exec resume` takes neither -s nor -a, so both go in -c.)
      flags.push("-c", `sandbox_mode=${toToml(plan.setting("codexSandbox") || "workspace-write")}`, "-c", `approval_policy="never"`, "--dangerously-bypass-hook-trust");
    } else {
      const sandbox = plan.setting("codexSandbox");
      if (sandbox) flags.push("-s", sandbox);
      const approval = plan.setting("codexApproval");
      if (approval) flags.push("-a", approval);
      if (plan.setting("codexHookTrust") === "bypass") flags.push("--dangerously-bypass-hook-trust");
    }
    const resuming = plan.resume && !!plan.sessionId;
    let args: string[];
    if (headless) {
      // codex exec [resume <id>] --json … - : the prompt comes on stdin ("-").
      args = [...cmd.args, "exec", ...(resuming ? ["resume"] : []), "--json", ...flags, ...(resuming ? [plan.sessionId!] : []), "-"];
    } else {
      args = [...cmd.args, ...(resuming ? ["resume", ...flags, plan.sessionId!] : flags)];
      if (plan.firstPrompt) args.push(plan.firstPrompt);
    }
    const hooksText = hookFlags(plan.repo, worktreeSeat, boxed).filter((_, i) => i % 2 === 1).join("\n");
    return {
      command: cmd.command,
      args,
      env: { ...plan.fleetEnv, ...(boxed ? homeEnv("codex") : {}) },
      ...(headless ? { stdin: plan.prompt ?? "" } : {}),
      promptInArgs: !headless && !!plan.firstPrompt,
      launchSources: [
        { kind: "launch", scope: "fleet", label: "Fleet instructions (-c developer_instructions)", text: plan.instructions },
        { kind: "launch", scope: "fleet", label: "Launch command", text: `${path.basename(cmd.command)} ${displayArgs(args.slice(cmd.args.length, !headless && plan.firstPrompt ? -1 : undefined))}` },
        { kind: "hooks", scope: "fleet", label: "Seat hooks (-c hooks.*)", text: hooksText },
        { kind: "mcp", scope: "fleet", label: "Seat MCP server (-c mcp_servers.fleet)", text: `command = ${boxed ? "node" : process.execPath}\nargs = ${boxed ? `${IN.src}/bridge.ts` : path.join(SRC_DIR, "bridge.ts")}\nenv = FLEET_URL, FLEET_TOKEN, FLEET_ATTEMPT, FLEET_ROLE, FLEET_HARNESS` },
      ],
      notes: [
        ...(boxed ? ["runs in a sandbox without approvals; the repo's own Codex hooks run on the host"] : worktreeSeat ? ["carries the repo's .codex/hooks.json into the worktree as session flags"] : []),
        ...(headless ? ["headless (codex exec): one process per turn, prompt on stdin"] : plan.firstPrompt ? ["first message passed on the command line: Codex starts its session only on a prompt"] : []),
      ],
    };
  },

  sources({ cwd, repo, env, home: homeDir }: ScanContext): SourceSpec[] {
    const h = codexHome(env);
    let configText = "";
    try {
      configText = fs.readFileSync(path.join(h, "config.toml"), "utf8");
    } catch {
      /* none */
    }
    const userAgents = fs.existsSync(path.join(h, "AGENTS.override.md")) ? "AGENTS.override.md" : "AGENTS.md";
    const out: SourceSpec[] = [
      { kind: "instructions", scope: "user", label: `${userAgents} (user)`, path: path.join(h, userAgents) },
      { kind: "settings", scope: "user", label: "config.toml (user)", path: path.join(h, "config.toml") },
      { kind: "rules", scope: "user", label: "rules (user)", path: path.join(h, "rules"), dir: true, optional: true },
      { kind: "skills", scope: "user", label: "skills (~/.codex/skills)", path: path.join(h, "skills"), dir: true, optional: true },
      { kind: "skills", scope: "user", label: "skills (~/.agents/skills)", path: path.join(homeDir ?? home(), ".agents", "skills"), dir: true, optional: true },
      { kind: "commands", scope: "user", label: "prompts (user)", path: path.join(h, "prompts"), dir: true, optional: true },
      { kind: "agents", scope: "user", label: "agents (user)", path: path.join(h, "agents"), dir: true, optional: true },
      { kind: "hooks", scope: "user", label: "hooks.json (user)", path: path.join(h, "hooks.json"), optional: true },
      { kind: "memory", scope: "user", label: "memories", path: path.join(h, "memories"), dir: true, note: "Codex's own memory: MEMORY.md, memory_summary.md, raw_memories.md, rollout summaries" },
    ];
    try {
      for (const f of fs.readdirSync(h)) if (/^memories_\d+\.sqlite$/.test(f)) out.push({ kind: "memory", scope: "user", label: `${f} (memory database)`, path: path.join(h, f) });
    } catch {
      /* no home */
    }
    const top = gitTop(cwd);
    const names = ["AGENTS.override.md", "AGENTS.md", ...fallbackNames(configText)];
    for (const d of between(top, cwd)) {
      const pick = names.find((n) => fs.existsSync(path.join(d, n)));
      if (pick) out.push({ kind: "instructions", scope: "project", label: `${pick} (${d})`, path: path.join(d, pick) });
    }
    const pc = path.join(top, ".codex");
    out.push(
      { kind: "settings", scope: "project", label: ".codex/config.toml", path: path.join(pc, "config.toml"), optional: true },
      { kind: "hooks", scope: "project", label: ".codex/hooks.json", path: path.join(pc, "hooks.json"), optional: true },
      { kind: "agents", scope: "project", label: ".codex/agents", path: path.join(pc, "agents"), dir: true, optional: true },
    );
    for (const d of between(top, cwd).reverse()) out.push({ kind: "skills", scope: "project", label: `.agents/skills (${d})`, path: path.join(d, ".agents", "skills"), dir: true, optional: true });
    if (!sameDir(cwd, repo)) out.push({ kind: "hooks", scope: "local", label: "repo .codex/hooks.json (carried to the worktree)", path: path.join(repo, ".codex", "hooks.json"), optional: true });
    return out;
  },

  async doctor(repo, setting): Promise<DoctorLine[]> {
    const v = this.version(setting);
    const lines: DoctorLine[] = [{ ok: v === null ? null : true, text: v ? `Codex: ${v}` : "Codex not found (optional): install it to run Codex workers" }];
    if (!v) return lines;
    const m = /(\d+)\.(\d+)\.(\d+)/.exec(v);
    if (m && Number(m[1]) === 0 && Number(m[2]) < 164) lines.push({ ok: false, text: "Codex 0.164.0 or newer is needed for hooks" });
    let cfg = "";
    try {
      cfg = fs.readFileSync(path.join(codexHome(process.env), "config.toml"), "utf8").toLowerCase();
    } catch {
      /* none */
    }
    const key = path.resolve(repo).toLowerCase();
    const trusted = cfg.includes(`[projects.'${key}']`) || cfg.includes(`[projects."${key.replaceAll("\\", "\\\\")}"]`);
    lines.push({ ok: trusted, text: trusted ? "Codex trusts this repo (worktrees count as part of it)" : `Codex has not trusted ${repo}: run codex there once and trust it, or answer the trust screen in a seat's terminal` });
    const rec = fs.existsSync(path.join(repo, ".codex", "hooks.json")) && fs.readFileSync(path.join(repo, ".codex", "hooks.json"), "utf8").includes("wisdom");
    lines.push({ ok: rec, text: rec ? "Wisdom records Codex here" : "Wisdom does not record Codex here: run wisdom connect" });
    if (setting("codexHookTrust") === "bypass") lines.push({ ok: true, text: "Codex hooks: trust bypassed for fleet seats (codexHookTrust=bypass)" });
    else {
      const hooks = await codexHookStatus(this.command(setting), repo, hookFlags(repo, true));
      if (!hooks) lines.push({ ok: null, text: "Codex hook trust: could not ask Codex" });
      else {
        const ours = hooks.filter((h) => h.command === hookCommand());
        const untrusted = ours.filter((h) => h.trust !== "trusted");
        lines.push({
          ok: untrusted.length === 0,
          text: untrusted.length === 0 ? "Codex trusts the fleet's hooks" : `Codex has not trusted the fleet's hooks (${untrusted.length} of ${ours.length}): in a Codex seat's terminal type /hooks and trust them once`,
        });
      }
    }
    return lines;
  },
};
