// Claude Code adapter.
//
// Start: `claude --session-id <uuid>` (or `--resume <uuid>`), with the fleet's hooks and the
// developer's local settings in one `--settings` file, the fleet's MCP bridge in `--mcp-config`,
// and the fleet's instructions in `--append-system-prompt`. A worker runs in a worktree outside
// the repo, where the repo's gitignored `.claude/settings.local.json` (Wisdom's recording hooks)
// does not exist, so the fleet carries it over. The lead runs in the main checkout, where
// Claude reads that file itself.
//
// What Claude Code reads to decide (tracked by persona.ts):
//   managed policy  C:\Program Files\ClaudeCode\ (Windows), /Library/Application Support/ClaudeCode/ (macOS), /etc/claude-code/ (Linux)
//   user            ~/.claude/CLAUDE.md, rules/, settings.json (hooks, permissions, enabled plugins), skills/, agents/, commands/, output-styles/
//                   ~/.claude.json (MCP servers, user and per project), enabled plugins' skills, agents, commands, hooks
//   project         CLAUDE.md, CLAUDE.local.md and .claude/CLAUDE.md in the working folder and every folder above it,
//                   .claude/settings.json, .claude/settings.local.json, .claude/rules/, skills/, agents/, commands/, .mcp.json
//   memory          ~/.claude/projects/<project folder>/memory/ (MEMORY.md and the notes it indexes)

import fs from "node:fs";
import path from "node:path";
import { fwd, SRC_DIR } from "../paths.ts";
import type { SourceSpec } from "../persona.ts";
import { ancestors } from "../persona.ts";
import type { DoctorLine, HarnessAdapter, ScanContext, SeatLaunch, SeatPlan } from "./types.ts";
import { displayArgs } from "./types.ts";
import { childIgnoringCase, claudeProjectDir, home, readJson, runnable, versionOf } from "./util.ts";
import { IN, homeEnv, inSeat } from "../sandbox.ts";
import { WORKER_TOOLS } from "../tools.ts";

export const CLAUDE_HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "Stop", "Notification", "PermissionRequest", "SessionEnd"];
const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest"]);
const LEAD_DENIED = ["Edit", "Write", "MultiEdit", "NotebookEdit"];

export function hookCommand(inContainer = false): string {
  return inContainer ? `node ${IN.src}/hook.ts` : `node "${fwd(path.join(SRC_DIR, "hook.ts"))}"`;
}

function configDir(env: Record<string, string | undefined>): string {
  return env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(home(), ".claude");
}

function managedDir(): string {
  if (process.platform === "win32") return "C:\\Program Files\\ClaudeCode";
  if (process.platform === "darwin") return "/Library/Application Support/ClaudeCode";
  return "/etc/claude-code";
}

function sameDir(a: string, b: string): boolean {
  const n = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
  return n(a) === n(b);
}

/** The MCP servers in ~/.claude.json that apply to this session: the user's, and those of the session's projects. */
function pickClaudeJson(projects: string[]) {
  return (raw: string): string => {
    const j = JSON.parse(raw) as { mcpServers?: unknown; projects?: Record<string, { mcpServers?: unknown }> };
    const want = new Set(projects.map((p) => path.resolve(p).replaceAll("\\", "/").toLowerCase()));
    const proj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(j.projects ?? {})) if (want.has(path.resolve(k).replaceAll("\\", "/").toLowerCase())) proj[k] = { mcpServers: v?.mcpServers ?? {} };
    return JSON.stringify({ mcpServers: j.mcpServers ?? {}, projects: proj }, null, 2);
  };
}

export const claude: HarnessAdapter = {
  id: "claude",
  label: "Claude Code",
  namesOwnSession: false,
  startsOnPrompt: false,

  command(setting) {
    return runnable(setting("claudeBin") || (process.platform === "win32" ? "claude.exe" : "claude"));
  },

  version(setting) {
    return versionOf(this.command(setting));
  },

  prepare(plan: SeatPlan): SeatLaunch {
    fs.mkdirSync(plan.seatDir, { recursive: true });
    const boxed = !!plan.sandbox;
    // The developer's local settings travel with a worker, so Wisdom's hooks record it in its worktree.
    // In a sandbox they cannot run (they name host paths): the daemon runs them on the host instead.
    let base: Record<string, unknown> = {};
    const worktreeSeat = !sameDir(plan.cwd, plan.repo);
    if (worktreeSeat && !boxed) base = readJson(path.join(plan.repo, ".claude", "settings.local.json")) ?? {};
    const hooks: Record<string, unknown[]> = { ...((base.hooks as Record<string, unknown[]>) ?? {}) };
    for (const ev of CLAUDE_HOOK_EVENTS) {
      const entry = { hooks: [{ type: "command", command: hookCommand(boxed), timeout: ev === "PermissionRequest" ? 86_400 : boxed ? 60 : 10 }] };
      hooks[ev] = [...(hooks[ev] ?? []), TOOL_EVENTS.has(ev) ? { matcher: "*", ...entry } : entry];
    }
    const settingsFile = path.join(plan.seatDir, "settings.json");
    fs.writeFileSync(settingsFile, JSON.stringify({ ...base, hooks }, null, 2));
    const mcpFile = path.join(plan.seatDir, "mcp.json");
    fs.writeFileSync(
      mcpFile,
      JSON.stringify(
        { mcpServers: { fleet: { type: "stdio", command: boxed ? "node" : process.execPath, args: [boxed ? `${IN.src}/bridge.ts` : path.join(SRC_DIR, "bridge.ts")], env: plan.fleetEnv } } },
        null,
        2,
      ),
    );
    const cmd = boxed ? { command: "claude", args: [] as string[] } : this.command(plan.setting);
    const seen = (f: string) => (boxed ? inSeat(f, plan.seatDir) : f);
    if (!plan.sessionId) throw new Error("Claude Code needs a session id from the fleet");
    const headless = !!plan.headless;
    const args = [
      ...cmd.args,
      // A headless worker: one turn per process, events as JSON lines, the prompt on stdin.
      ...(headless ? ["-p", "--output-format", "stream-json", "--verbose"] : []),
      ...(plan.resume ? ["--resume", plan.sessionId] : ["--session-id", plan.sessionId]),
      "--settings", seen(settingsFile),
      "--mcp-config", seen(mcpFile),
      ...(plan.role === "lead"
        ? ["--allowedTools", "mcp__fleet", "--disallowedTools", ...LEAD_DENIED]
        : ["--allowedTools", ...WORKER_TOOLS.map((t) => `mcp__fleet__${t.name}`), ...(headless ? ["--disallowedTools", "AskUserQuestion"] : [])]),
      "--append-system-prompt", plan.instructions,
    ];
    if (plan.model) args.push("--model", plan.model);
    const mode = plan.setting("permissionMode");
    if (boxed) args.push("--dangerously-skip-permissions"); // the container is the boundary
    else if (mode) args.push("--permission-mode", mode);
    return {
      command: cmd.command,
      args,
      env: { ...plan.fleetEnv, MCP_TOOL_TIMEOUT: "86400000", ...(boxed ? homeEnv("claude") : {}),
        // A worker's lessons go to the fleet's memory (the remember tool), which has sources; not to Claude's own.
        ...(plan.role === "lead" ? {} : { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" }) },
      ...(headless ? { stdin: plan.prompt ?? "" } : {}),
      promptInArgs: false,
      launchSources: [
        { kind: "launch", scope: "fleet", label: "Fleet instructions (--append-system-prompt)", text: plan.instructions },
        { kind: "launch", scope: "fleet", label: "Launch command", text: `${path.basename(cmd.command)} ${displayArgs(args.slice(cmd.args.length))}` },
        { kind: "settings", scope: "fleet", label: "Seat settings (--settings: fleet hooks + your local settings)", path: settingsFile },
        { kind: "mcp", scope: "fleet", label: "Seat MCP servers (--mcp-config)", path: mcpFile },
      ],
      notes: boxed ? ["runs in a sandbox without permission prompts; the repo's local hooks run on the host"] : worktreeSeat ? ["carries the repo's .claude/settings.local.json into the worktree"] : [],
    };
  },

  sources({ cwd, repo, env, home: homeDir, agentCwd, sandboxed }: ScanContext): SourceSpec[] {
    const cfg = configDir(env);
    const m = managedDir();
    const out: SourceSpec[] = sandboxed
      ? []
      : [
          { kind: "settings", scope: "managed", label: "managed-settings.json", path: path.join(m, "managed-settings.json"), optional: true },
          { kind: "mcp", scope: "managed", label: "managed-mcp.json", path: path.join(m, "managed-mcp.json"), optional: true },
          { kind: "instructions", scope: "managed", label: "CLAUDE.md (managed)", path: path.join(m, "CLAUDE.md"), optional: true },
        ];
    out.push(
      { kind: "instructions", scope: "user", label: "CLAUDE.md (user)", path: path.join(cfg, "CLAUDE.md") },
      { kind: "instructions", scope: "user", label: "rules (user)", path: path.join(cfg, "rules"), dir: true, optional: true },
      { kind: "settings", scope: "user", label: "settings.json (user)", path: path.join(cfg, "settings.json") },
      { kind: "skills", scope: "user", label: "skills (user)", path: path.join(cfg, "skills"), dir: true, optional: true },
      { kind: "agents", scope: "user", label: "agents (user)", path: path.join(cfg, "agents"), dir: true, optional: true },
      { kind: "commands", scope: "user", label: "commands (user)", path: path.join(cfg, "commands"), dir: true, optional: true },
      { kind: "settings", scope: "user", label: "output styles (user)", path: path.join(cfg, "output-styles"), dir: true, optional: true },
      { kind: "mcp", scope: "user", label: "~/.claude.json (MCP servers only)", path: env.CLAUDE_CONFIG_DIR ? path.join(cfg, ".claude.json") : path.join(homeDir ?? home(), ".claude.json"), optional: true, pick: pickClaudeJson(sandboxed ? [agentCwd ?? IN.workspace] : [cwd, repo]) },
    );
    // Instruction files in the working folder and every folder above it. A sandbox sees only its workspace.
    for (const d of sandboxed ? [cwd] : ancestors(cwd)) {
      out.push({ kind: "instructions", scope: "project", label: `CLAUDE.md (${d})`, path: path.join(d, "CLAUDE.md"), optional: true });
      out.push({ kind: "instructions", scope: "local", label: `CLAUDE.local.md (${d})`, path: path.join(d, "CLAUDE.local.md"), optional: true });
      out.push({ kind: "instructions", scope: "project", label: `.claude/CLAUDE.md (${d})`, path: path.join(d, ".claude", "CLAUDE.md"), optional: true });
    }
    const pc = path.join(cwd, ".claude");
    out.push(
      { kind: "settings", scope: "project", label: ".claude/settings.json", path: path.join(pc, "settings.json"), optional: true },
      { kind: "settings", scope: "local", label: ".claude/settings.local.json", path: path.join(pc, "settings.local.json"), optional: true },
      { kind: "instructions", scope: "project", label: ".claude/rules", path: path.join(pc, "rules"), dir: true, optional: true },
      { kind: "skills", scope: "project", label: ".claude/skills", path: path.join(pc, "skills"), dir: true, optional: true },
      { kind: "agents", scope: "project", label: ".claude/agents", path: path.join(pc, "agents"), dir: true, optional: true },
      { kind: "commands", scope: "project", label: ".claude/commands", path: path.join(pc, "commands"), dir: true, optional: true },
      { kind: "mcp", scope: "project", label: ".mcp.json", path: path.join(cwd, ".mcp.json"), optional: true },
    );
    // Auto memory: one folder per project under ~/.claude/projects. A worktree may have its own.
    const projects = path.join(cfg, "projects");
    const seen = new Set<string>();
    const places: (readonly [string, string, boolean])[] = sandboxed
      ? [[agentCwd ?? IN.workspace, "memory (sandbox)", false]]
      : [[repo, "memory (main checkout)", true], [cwd, "memory (this worktree)", true]];
    for (const [p, label, resolve] of places) {
      const dir = childIgnoringCase(projects, claudeProjectDir(p, resolve));
      if (!dir || seen.has(dir.toLowerCase())) continue;
      seen.add(dir.toLowerCase());
      out.push({ kind: "memory", scope: "user", label, path: path.join(dir, "memory"), dir: true, optional: label === "memory (this worktree)" });
    }
    if (!seen.size) {
      const [p, label, resolve] = places[0];
      out.push({ kind: "memory", scope: "user", label, path: path.join(projects, claudeProjectDir(p, resolve), "memory"), dir: true, note: "Claude has not written memory for this project yet" });
    }
    // Enabled plugins bring their own skills, agents, commands and hooks.
    const enabled = new Set<string>();
    for (const f of [path.join(cfg, "settings.json"), path.join(pc, "settings.json"), path.join(pc, "settings.local.json")]) {
      const ep = readJson(f)?.enabledPlugins as Record<string, boolean> | undefined;
      for (const [k, v] of Object.entries(ep ?? {})) v ? enabled.add(k) : enabled.delete(k);
    }
    const installed = (readJson(path.join(cfg, "plugins", "installed_plugins.json"))?.plugins ?? {}) as Record<string, { installPath?: string }[]>;
    for (const name of enabled) {
      const dir = installed[name]?.at(-1)?.installPath;
      if (!dir) continue;
      for (const [kind, sub] of [["skills", "skills"], ["agents", "agents"], ["commands", "commands"], ["hooks", "hooks"]] as const) {
        out.push({ kind, scope: "plugin", label: `${sub} (plugin ${name})`, path: path.join(dir, sub), dir: true, optional: true });
      }
      out.push({ kind: "mcp", scope: "plugin", label: `.mcp.json (plugin ${name})`, path: path.join(dir, ".mcp.json"), optional: true });
    }
    return out;
  },

  async doctor(repo, setting): Promise<DoctorLine[]> {
    const v = this.version(setting);
    const lines: DoctorLine[] = [{ ok: !!v, text: v ? `Claude Code: ${v}` : "Claude Code not found: install it and sign in by running claude once" }];
    if (!v) return lines;
    const cfg = readJson(path.join(home(), ".claude.json"));
    const want = path.resolve(repo).replaceAll("\\", "/").toLowerCase();
    const trusted = Object.entries((cfg?.projects ?? {}) as Record<string, { hasTrustDialogAccepted?: boolean }>).some(
      ([k, p]) => k.replaceAll("\\", "/").toLowerCase() === want && p.hasTrustDialogAccepted,
    );
    lines.push({ ok: trusted, text: trusted ? "Claude Code trusts this repo (worktrees inherit it)" : `Claude Code has not been trusted in ${repo}: run claude there once and accept` });
    const local = path.join(repo, ".claude", "settings.local.json");
    const rec = fs.existsSync(local) && fs.readFileSync(local, "utf8").includes("@wisdomlayer/wisdom");
    lines.push({ ok: rec, text: rec ? "Wisdom records Claude Code here" : "Wisdom does not record Claude Code here: run wisdom connect" });
    return lines;
  },
};
