// The contract between the fleet and a coding-agent harness (Claude Code, Codex, Pi).
//
// The fleet runs every harness the same way: an unmodified interactive process in a
// pseudo-terminal, with the harness's own login and settings. What differs per harness, and
// lives in its adapter:
//   - how to start or resume it (flags, session id, where the first prompt goes),
//   - how its lifecycle events reach the fleet (hooks, or an extension),
//   - how the fleet's tools reach it (MCP config),
//   - which files shape its decisions, for tracking (persona.ts).
// Events from every harness arrive at the fleet in one shape (Claude Code's hook payload:
// hook_event_name, session_id, prompt, tool_name, tool_input, tool_use_id).

import type { HarnessId, Role } from "../db.ts";
import type { SourceSpec } from "../persona.ts";
import type { SandboxTarget } from "../sandbox.ts";

export type SeatPlan = {
  attemptId: string;
  role: Role;
  /** Where the agent runs: its worktree, or the main checkout for the lead. */
  cwd: string;
  /** The main checkout (where `.wisdom/` and the developer's local settings are). */
  repo: string;
  seatDir: string;
  /** The session to start or resume. Null when the harness names its own session (Codex before its first prompt). */
  sessionId: string | null;
  resume: boolean;
  /** For a harness that starts its session only on a prompt (Codex): the first message, passed on the command line. */
  firstPrompt: string | null;
  /** The fleet's instructions for this seat (worker or lead). */
  instructions: string;
  /** FLEET_URL, FLEET_TOKEN, FLEET_ATTEMPT, FLEET_ROLE, FLEET_HARNESS: what hooks and the MCP bridge need. */
  fleetEnv: Record<string, string>;
  model: string;
  setting: (key: string) => string;
  /**
   * Set when the seat runs in a container. The adapter then names the in-container command
   * (claude, codex, pi), writes paths as the agent sees them (/workspace, /fleet/seat, /fleet/src),
   * runs without permission prompts, and leaves the repo's own hooks to the host relay.
   */
  sandbox: SandboxTarget | null;
  /**
   * A worker runs headless: one process per turn (claude -p, codex exec, pi -p) that prints JSON
   * events and exits. `prompt` is the turn's input, given on stdin. The lead stays interactive.
   */
  headless?: boolean;
  prompt?: string | null;
};

export type SeatLaunch = {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** For a headless turn: what goes on the process's stdin (the prompt). */
  stdin?: string;
  /** True when `firstPrompt` went on the command line, so the fleet must not type it again. */
  promptInArgs: boolean;
  /** What the fleet itself contributes to this agent's decisions (its instructions, flags, composed config). */
  launchSources: SourceSpec[];
  notes: string[];
};

export type ScanContext = {
  cwd: string;
  repo: string;
  /** The harness's environment, for its home-folder variables (CLAUDE_CONFIG_DIR, CODEX_HOME, PI_CODING_AGENT_DIR). */
  env: Record<string, string | undefined>;
  /** The home folder the harness reads (a sandbox's private home), when it is not the developer's. */
  home?: string;
  /** The working folder as the harness sees it (/workspace in a sandbox); names its project folders. */
  agentCwd?: string;
  /** True in a sandbox: host-only places (managed policy on the host) do not apply. */
  sandboxed?: boolean;
};

export type DoctorLine = { ok: boolean | null; text: string };

export interface HarnessAdapter {
  readonly id: HarnessId;
  readonly label: string;
  /** Codex picks its own session id, reported by its first SessionStart. Claude Code and Pi take one from the fleet. */
  readonly namesOwnSession: boolean;
  /** Codex starts its session only when it gets a prompt; until then no hook fires. */
  readonly startsOnPrompt: boolean;
  /** The executable and leading arguments, from settings or the harness's own install. */
  command(setting: (key: string) => string): { command: string; args: string[] };
  version(setting: (key: string) => string): string | null;
  prepare(plan: SeatPlan): SeatLaunch;
  /** Every place this harness reads instructions, memory, skills and settings from, for a session in `cwd`. */
  sources(ctx: ScanContext): SourceSpec[];
  doctor(repo: string, setting: (key: string) => string): Promise<DoctorLine[]>;
}

/** Shortens long values in a command line for display and tracking. */
export function displayArgs(args: string[]): string {
  return args.map((a) => (a.length > 160 ? `${a.slice(0, 80)}…(${a.length} chars)` : /\s/.test(a) ? JSON.stringify(a) : a)).join(" ");
}
