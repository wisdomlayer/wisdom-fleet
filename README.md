# Wisdom Fleet

Run several coding agents (Claude Code, Codex and Pi) in parallel on one repository, on your own
machine, with one **lead** agent coordinating them and [Wisdom](https://github.com/wisdomlayer/wisdom)
as the evidence layer. Part of Wisdom. Work in progress.

Each worker is an ordinary interactive harness session (`claude`, `codex` or `pi`) in its own git
worktree. The fleet adds the coordination around them: launching and restoring agents, a **Needs you**
inbox for permission prompts and questions, messages that are saved before they are typed, and a
guarded way to combine and land results. Because every session is recorded by Wisdom, the fleet can
also check what a worker *says* against what it *did*.

## The lead

`fleet lead start` deploys one orchestrator agent, on any of the three harnesses, in the main
checkout. Workers never talk to each other; only the lead and you talk to them. The lead's tools
(an MCP server only it gets) let it:

- see the fleet (`fleet_status`), create, start, stop, resume and retry tasks,
- message a worker, read its recorded session through Wisdom (`read_worker`), its report, diff and
  verification, and its persona,
- answer a worker's questions, and its permission requests only when `leadAnswersPermissions` is `on`,
- prepare a landing candidate. Only you approve a landing.

The lead cannot edit files (its harness's edit tools are turned off). The fleet tells it when a
worker asks something, needs a permission, reports, stops without reporting, or fails on a harness
error.

## Persona: what shapes each agent's decisions

For every seat the fleet records everything its harness reads to decide what to do, at launch and
again when it reports and when it exits, and shows what changed since launch (`fleet persona <task|lead>`,
or the board's Persona tab):

| | Claude Code | Codex | Pi |
|---|---|---|---|
| Instructions | `CLAUDE.md`, `CLAUDE.local.md`, `.claude/CLAUDE.md` (user, every ancestor, managed), `rules/` | `AGENTS.override.md`/`AGENTS.md` (user, git top down to cwd, fallback names) | `AGENTS.md`/`CLAUDE.md` (user and ancestors), `SYSTEM.md`, `APPEND_SYSTEM.md` |
| Memory | `~/.claude/projects/<path>/memory/` | `~/.codex/memories/`, `memories_*.sqlite` | none built in |
| Skills, agents, commands | `skills/`, `agents/`, `commands/`, `output-styles/`, enabled plugins | `skills/`, `~/.agents/skills`, `.agents/skills`, `prompts/`, `agents/` | `skills/`, `~/.agents/skills`, `.agents/skills`, `prompts/` |
| Settings, MCP, hooks | `settings*.json`, `~/.claude.json` MCP servers, `.mcp.json` | `config.toml` (user and project), `hooks.json`, `rules/` | `settings.json`, `mcp.json`, `models.json`, `extensions/` |
| From the fleet | instructions, launch command, seat settings and MCP config | instructions, launch command, `-c` hooks and MCP | instructions, launch command, fleet extension |

Copies are kept by content hash in the fleet's state folder. Secret-looking values in JSON and TOML
settings, and every value under `env` and `headers`, are redacted before anything is stored.
Credential files (`auth.json`, `.credentials.json`, keys, `.env`) are never read.

## Sandboxes: workers that are not interrupted

Run on your machine, an agent either stops at every command for your approval, or can reach
everything your user account can. With a sandbox, each worker runs in its own Docker or Podman
container and never asks: the container is the boundary.

```sh
fleet sandbox build              # the image: Node, git, Claude Code, Codex, Pi
fleet config sandbox docker      # or podman; new workers start in containers
fleet sandbox status
```

Inside the container the worker sees only:

| Path | What | Access |
|---|---|---|
| `/workspace` | its worktree | read-write |
| `/repo.git` | the repo's `.git`, so it can commit | read-write, except `config`, `hooks`, `info` and the worktree's links, which are read-only so nothing it plants there runs later on your machine |
| `/home/agent` | a private home for this attempt (settings, sessions, memory) | read-write, kept for a resume |
| `/fleet/src`, `/fleet/seat` | the fleet's hook and MCP bridge, and the seat's config | read-only |

Your home folder, SSH keys, other repositories and logins stay outside. Claude Code runs with
`--dangerously-skip-permissions`, Codex with approvals and its own sandbox off, Pi as usual. The
worker still has the board, its terminal, `ask_human`, `report` and the lead: the fleet runs the
same interactive harness through `docker exec -it`. The lead is never sandboxed (it cannot edit).

- **Logins.** Put keys in `~/.wisdom-fleet/sandbox.env` (`CLAUDE_CODE_OAUTH_TOKEN` from
  `claude setup-token`, `OPENAI_API_KEY`, ...; an empty value takes the daemon's environment), or
  `fleet config sandboxShareLogins on` to copy your Claude Code, Codex and Pi logins into each
  sandbox's private home. Either way the agent can read the login it runs with.
- **Recording.** The repo's own hooks (Wisdom's) name host paths and cannot run inside. The daemon
  runs them on the host for each event, with `/workspace` and `/home/agent` mapped to host paths, so
  Claude Code and Codex workers are recorded as before. Pi workers in a sandbox are not recorded yet.
- **Your tools.** The image has Node and git. A project that needs more adds `.fleet/Dockerfile`
  starting `FROM wisdom-fleet-sandbox-base:latest`; `fleet sandbox build` builds both.
- **Limits.** The network is open (the agent needs its model API), so a misled agent can still send
  out what it can read: the worktree and the keys you pass in. A container shares the kernel of
  Docker's VM, not your machine's.

## What it checks with Wisdom

These two checks address the most common quality problems in parallel coding agents:

- **Do the tests cover the last edit?** Finds the last recorded test or check command and the last
  recorded edit. An edit after the last passing check is flagged `stale`: that pass does not cover the
  code you are about to land.
- **Claims vs evidence.** Workers end with a structured `report` (each acceptance criterion: done,
  partial or not done; the checks they ran). The fleet lines each criterion up with the recorded
  edits, flags criteria the report skips, checks the worker claims but never ran (or ran before its
  last edit), files it cites that nobody changed, files changed that Wisdom never observed, and later
  instructions from you. It never marks a criterion as met: a person decides.

Missing evidence is not proof that a step was skipped. Recording gaps are shown.

## Quick start

Needs Node.js 24+, git, Wisdom (`npm install -g @wisdomlayer/wisdom`) and at least one signed-in
harness: Claude Code, Codex (0.164+) or Pi.

```sh
npm install                      # in this folder
cd /path/to/your/repo
wisdom connect                   # Wisdom records Claude Code, Codex and Pi sessions here
claude                           # once, to trust the repo (fleet worktrees inherit the trust); same for codex
node /path/to/wisdom-fleet/bin/fleet.mjs doctor
node /path/to/wisdom-fleet/bin/fleet.mjs up          # prints the board's address
node /path/to/wisdom-fleet/bin/fleet.mjs add "Add a password reset flow" \
  -c "Reset link is emailed" -c "Link expires after 1 hour" -c "Tests cover expiry"
node /path/to/wisdom-fleet/bin/fleet.mjs add "Add a CSV export" --harness codex
node /path/to/wisdom-fleet/bin/fleet.mjs lead start --harness claude "Keep the workers moving; tell me what needs me"
```

Then open the board (`fleet ui`). `fleet help` lists every command.

## How it works

```
 fleet CLI -+                          +- seat host (detached) -- PTY -- claude | codex | pi (interactive, unmodified)
 web board -+- HTTP -- fleet daemon ---+        one per agent           |  hooks / Pi extension --> /internal/hooks
            |  127.0.0.1    SQLite     |                                |  MCP bridge --> worker: ask_human, report
            |                          |                                |                 lead:   fleet tools
            |                          +- wisdom CLI (glance/open) <--- Wisdom ledger (.wisdom/, append-only)
```

- **Seat hosts** stand in for tmux. Each owns a pseudo-terminal running `claude` and serves it on a
  token-guarded local socket. They are detached from the daemon, so agents keep running when the
  daemon restarts; the next daemon reattaches.
- **Adapters** (`src/harness/`) hold everything that differs per harness, in the spirit of OpenRig's
  runtime adapters: how to start or resume it, how its events reach the fleet, how the fleet's tools
  reach it, and which files shape its decisions. Events from every harness arrive in one shape.
  - *Claude Code*: `--session-id`/`--resume`, hooks and your local settings merged into `--settings`,
    tools through `--mcp-config`.
  - *Codex*: hooks and the MCP server as `-c` session flags (your repo's own Codex hooks are carried
    into the worktree). Codex names its own session, learned from its first hook, and starts it only
    on a prompt, so the first message goes on the command line. Codex asks you to trust new hooks once
    in `/hooks`; `codexHookTrust=bypass` skips that.
  - *Pi*: `--session-id` and a fleet extension (`-e`) that maps Pi's events to hooks, registers the MCP
    server, loads Wisdom's Pi extension for worktree sessions, and reports provider errors.
- **Attempts** are bound to a worktree, a branch (`fleet/<task>-<n>`) and a session ID. The same ID is
  the Wisdom session, so evidence links directly.
- **Hooks** report state: ready, working, tool activity, turn finished or failed.
  `PermissionRequest` waits for your answer in the inbox, or hands the prompt back to the terminal.
- **Seat tokens**: every seat gets its own token, so a seat can act only as itself, and only the
  current lead can use the lead's tools.
- **Messages** are saved first, typed only when the agent is idle, and confirmed by Claude's own
  `UserPromptSubmit` event (Pi's `input` event). An unconfirmed message is marked `uncertain` and never retyped
  automatically.
- **Landing** commits each chosen attempt, merges them on a separate candidate branch, runs your check
  on that exact commit, and fast-forwards the target only to the tested commit, only if the target
  has not moved and its checkout is clean.
- **Removal** lists unmerged commits, uncommitted and ignored files first, and refuses without
  `--force`. Archiving deletes nothing.

State lives in `~/.wisdom-fleet/<repo>-<hash>/` (database, worktrees, seat logs), never in your repo.

| File | What it does |
|---|---|
| `src/fleet.ts` | The coordinator: tasks, attempts, scheduler, hooks, inbox, messages, recovery |
| `src/seat-host.ts`, `src/seats.ts` | The terminal host and the daemon's client for it |
| `src/harness/` | One adapter per harness (Claude Code, Codex, Pi) and the Pi extension |
| `src/lead.ts`, `src/tools.ts` | The lead's instructions and tools; workers' instructions |
| `src/persona.ts` | Persona scanning, redaction, snapshots and diffs |
| `src/hook.ts`, `src/bridge.ts` | What each agent runs: the hook relay and the fleet's MCP tools |
| `src/wisdom.ts`, `src/checks.ts` | Reading Wisdom's ledger and the evidence checks |
| `src/land.ts`, `src/git.ts` | Candidates, checks, guarded fast-forward, cleanup |
| `src/server.ts`, `src/daemon.ts`, `src/cli.ts`, `ui/` | HTTP API, daemon, CLI and web board |

## Status and limits

Tested on Windows 11 with Claude Code 2.1.353, Codex 0.164, Pi 1.2 and Wisdom 0.12: unit tests
(`npm test`) plus live runs. Earlier: two parallel Claude Code agents (trust screen, reports,
automatic verification, resume, inbox permissions, a daemon restart while an agent was waiting, a
conflict, a checked candidate landed). Now: a Claude Code, a Codex and a Pi worker side by side, with a
Claude Code lead that read their sessions through Wisdom and reported back. The run covered Codex's
permission request answered from the inbox, its MCP report, session id capture, persona snapshots and
change detection, and a Pi provider error shown on the board and sent to the lead. All sessions,
worktrees included, were recorded by Wisdom.

- Pi's model work was not exercised live (its API key on the test machine had expired): its launch,
  events, typed messages and error reporting were.
- The board's lead panel and Persona tab have not been checked in a browser yet.
- Runs from a checkout (Node 24 runs the TypeScript directly). A global npm install needs a build step,
  because Node does not strip types inside `node_modules`.
- The Wisdom adapter parses Wisdom's plain-text output; a format change in Wisdom needs a parser update.
- Stopping the daemon keeps agents running, but a reboot ends them; resume their sessions from the board.
- Typing into the terminal and the inbox both reach the same agent; the board does not lock one out.
