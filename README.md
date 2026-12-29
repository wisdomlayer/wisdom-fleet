# Wisdom Fleet

Run several coding agents (Claude Code, Codex and Pi) in parallel on one repository, on your own
machine, with one **lead** agent coordinating them and [Wisdom](https://github.com/wisdomlayer/wisdom)
as the evidence layer. Part of Wisdom. Work in progress.

You talk to one agent, the **lead**, in an ordinary interactive session. It creates the tasks and
runs the **workers**: headless harness runs (`claude -p`, `codex exec`, `pi -p`), each in its own git
worktree and, if you choose, its own container. The fleet adds the coordination around them:
launching and resuming agents, messages that are saved before they are sent, an inbox for the lead,
and a guarded way to combine and land results. Because every session is recorded by Wisdom, the
fleet can also check what a worker *says* against what it *did*.

## The lead, and headless workers

`fleet lead start` deploys the orchestrator, on any of the three harnesses, in the main checkout.
You talk only to the lead (`fleet ask "..."`, or the lead's panel on the board). Workers never talk to
each other or to you; only the lead talks to them. The lead's tools (an MCP server only it gets) let it:

- see the fleet (`fleet_status`), create, start, stop, resume and retry tasks,
- message a worker, read its recorded session through Wisdom (`read_worker`), its report, diff and
  verification, and its persona,
- answer a worker's questions; for a permission request it asks you and passes on your decision,
  or decides itself when `leadAnswersPermissions` is `on`,
- prepare a landing candidate. Only you approve a landing.

The lead cannot edit files (its harness's edit tools are turned off). The fleet tells it when a
worker asks something, needs a permission, reports, ends a turn without reporting, or fails on a
harness error.

A worker has no terminal. Each message from the lead runs one **turn**: the fleet starts the harness
in print mode, resuming the worker's session, with every waiting message as the prompt on stdin. The
harness's JSON events are saved to the attempt's `stream.ndjson` and shown on the board's **Output**
tab (`fleet output <task>`). When the process exits the turn is over: the message is confirmed if the
harness finished its turn, and the lead hears if it failed or ended without a report. The fleet's
hooks, `ask_human`, `remember` and `report` work exactly as before. You still control every worker directly: stop,
resume, retry, verify, land, remove; only the conversation goes through the lead.

## Factory: personas for the workers

`fleet init` writes a starter `.fleet/factory.yaml`. It describes the lead and the **personas** its
workers can take. The lead gets the roster in its instructions and gives each task a persona; the
worker has that role from its first turn.

```yaml
version: 1
name: web-shop
culture: culture.md              # every agent reads it, the lead included (a file, or the text itself)
lead:
  harness: claude
  instructions: Give each change to a reviewer before you prepare a landing.
default_persona: implementer     # for a task the lead gives no persona
personas:
  implementer:
    summary: Implements one coherent change, with tests   # required: the lead picks by it
    harness: claude              # claude, codex or pi
    model: claude-sonnet-5-5
    guidance: personas/implementer.md      # a file or a list; `instructions:` adds text inline
    skills: [skills/house-style]           # folders with a SKILL.md
    criteria: [The project's tests pass after the last edit]   # added to every task it gets
    max: 2                       # at most this many at once, within maxParallel
    budget: 90k                  # context size at which its work moves to a new session
  reviewer:
    summary: Reviews another task's diff; changes nothing
    instructions: You review. Do not edit files.
```

Paths are relative to `.fleet/` and must stay inside the repository. `fleet factory` checks the file and
names the field that is wrong; a broken factory stops new tasks rather than being ignored. Edits apply
to the next task, turn or lead start. The harness and model named in a task, or in `fleet lead start`,
win over the factory's, which win over the settings.

- In a sandbox, a persona's skills are installed in the worker's private home, where its harness finds
  them. Without one, the worker is told where the skill folders are.
- A persona is guidance, not a permission: "changes nothing" is an instruction, not enforced.
- A persona is a role for a task, not a long-lived seat, and workers with different personas still talk
  only to the lead.

## Policies and memory, with sources

Two files hold what should outlast a session. Every agent gets both, and you can edit them by hand.

**`.fleet/policies.md`** holds your standing decisions. When you tell the lead something that should last
("always", "never", "from now on"), or give the same answer twice, it saves a policy, tells you in one
line, and follows it instead of asking again. If you change your mind, it rewrites the policy and keeps
the earlier source.

```markdown
- Don't add a dependency. Ask first.
  Why: keep the install small.
  From: 175e51c4 t12, t13, t17 (2026-12-21)
```

**`.fleet/memory.md`** holds what workers found out about the project (the `remember` tool). The fleet
writes the source, not the worker: who learned it, and which turn of the lead asked for that work.

```markdown
- The tests need TZ=UTC or the date checks fail.
  Learned: 7e1f2a3b t2 (tester, task t4a98a002)
  Instructed by: lead 175e51c4 t14
```

A source is a Wisdom session and its turns: `wisdom open t12 --capture 175e51c4`. A policy is refused when
a turn it cites is not in the recording. The fleet checks that the turns exist, not that they say what the
policy says. A memory from a session Wisdom did not record is kept and marked so.

`fleet policies` and `fleet memory` list them; `fleet forget "<text>"` removes one. The lead can also
remove them; workers can only add memories. A change reaches a worker on its next turn. Workers run with
Claude Code's and Codex's own memory turned off, so there is one store; the lead keeps its own.

## Intents: what an earlier session was about

When a session of the fleet has been quiet for 5 hours, the daemon writes its **intent**: the goal, the
outcome, which turns to read, which to skip, and what is still open, each with turn positions. Another
agent reads that first instead of the whole session.

```text
Session 771c3f1c (implementer, task t58e76046: Add divide). Intent of its turns up to t4, …
Goal: Add divide(a, b), which throws on division by zero, with tests. [t1]
Outcome: Done and tested; not landed. [t1/c2, t4]
Read:
- Why it throws a RangeError instead of returning Infinity. [t2]
Skip:
- Setup and a failed install. [t3]
```

- **It costs a model run.** A small model (`intentModel`, Claude Haiku) reads the recording once, through
  Claude Code on your account, with no tools or hooks. Sessions of Codex and Pi workers are read by it too.
  The daemon catches up on sessions of the last 14 days when it starts. `fleet config intentAfterHours 0`
  turns automatic intents off.
- **Citations are checked, wording is not.** An intent that cites a turn or call that isn't in the
  recording goes back to the model once, and is not saved if it is still wrong. It stays a summary: open
  the turns before you rely on it. It names the turns it says nothing about.
- **New turns make it out of date.** It says so, and the next quiet spell writes it again.
- **The lead keeps them right.** It can correct one, or have one written now (`write_intent`).
- **Workers read intents, not sessions.** The fleet's `read_session` tool refuses a session the lead did
  not give the worker for its task. A worker outside a sandbox could still run `wisdom` itself: it is
  told not to, not prevented.

`fleet intent` lists them, `fleet intent <task|session>` shows one, and `--write` writes it now. The
board has an **Intent** tab.

## Context budgets: long work moves to a new session

A model gets slower, dearer and more forgetful as its context fills. Each session therefore has a budget:
120k tokens for a worker, 200k for the lead. It measures how full the context is after the latest model
call, not how many tokens were spent in all.

- **At the budget** the agent finishes its turn. That session is then done, and its intent is written at
  once. Its next message starts a new session with the same persona, task and worktree. The new session
  first reads a handover: the task, what the lead said so far, the intent and the state of the work.
- **25% over it**, a turn that is still running is stopped after its current tool call, and a new session
  goes on by itself. After three such stops in a row the worker waits and the lead is told.
- **The lead** moves too, once its turn is over and its terminal has been still for 10 seconds. The new
  one starts with the intent, your last messages and the open tasks, and tells you in one line. Text
  you typed in its terminal but did not send is lost.

Set them with `fleet config workerBudget 90k` and `fleet config leadBudget 300k`, or per persona with
`budget: 90k` in the factory (also under `lead:`). `0` means no budget. `fleet status` and the board show
`context 43k of 120k`.

- Writing the intent is a model run (`intentModel`) on your Claude account, also when `intentAfterHours`
  is 0. If it fails, the new session starts without a summary and is told where to read.
- A budget too close to what a session needs just to start (over 75% of it) is not applied; the lead is told.
- If a harness compacts its context by itself before the budget, the size drops and the session goes on.
- The checks count edits and tests over all of a task's sessions.

## Sessions: what is still needed, and what can go

Recordings pile up. `fleet sessions` lists each one with what keeps it:

- a policy, a memory or a skill cites it. For a skill, put a line such as `From: 175e51c4 t12` in its
  `SKILL.md` (in `.fleet/skills`, `.claude/skills` or `.agents/skills`)
- its work landed, through the fleet or by merging its branch yourself
- its task is not finished (archive or land it), or it is the current lead's
- it was active in the last 14 days
- the fleet did not start it, so it is not the fleet's to judge

`fleet purge` takes the ones nothing keeps, or those you name, and passes them to `wisdom delete`, which
lists them and asks you at the terminal. Nothing goes without your yes, and a session something keeps is
refused. The lead can see the list and suggest a purge; it cannot run one. Removing a policy or memory
deletes no session, it only stops keeping it. A purge deletes the recording on this machine and its intent.
The harness's own copy, and one your Wisdom team already has, stay.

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
`--dangerously-skip-permissions`, Codex with approvals and its own sandbox off, Pi as usual. Each turn
is a `docker exec -i` into the attempt's container; `ask_human`, `report` and the hooks reach the
daemon from inside. The `setupCommand` runs inside the container too, before the first turn. The lead
is never sandboxed (it cannot edit).

**Network.** `fleet config sandboxNetwork`:

| Value | What the worker can reach |
|---|---|
| `open` (default) | the internet, and the daemon |
| `allowlist` | only the model APIs (Anthropic, OpenAI, Google, OpenRouter and their sign-in hosts), the hosts in `sandboxAllow`, and the daemon |
| a network name | that Docker or Podman network, as you set it up |

In `allowlist` mode the containers sit on an internal network (`wisdom-fleet-egress`) with no route
out. The only way out is an egress proxy container (`wisdom-fleet-proxy`, the fleet's own
`src/egress-proxy.ts`). It tunnels HTTPS on port 443 to allowed hosts, forwards plain HTTP only to the
daemon, and refuses the rest. Refusals are logged and shown by `fleet sandbox status`. Add hosts with
`fleet config sandboxAllow "github.com,*.npmjs.org"` (`*.` means subdomains). `none` is refused: an
agent cut off from its model cannot work.

**Resources.** `sandboxCpus` (e.g. `2`), `sandboxMemory` (e.g. `4g`, with no swap beyond it) and
`sandboxPids` (e.g. `512`) limit each worker's container. Invalid values are refused when you set
them. A changed network or limit applies from the worker's next turn: its container is replaced
between turns, and everything it keeps is in its mounts.

- **Logins.** Put keys in `~/.wisdom-fleet/sandbox.env` (`CLAUDE_CODE_OAUTH_TOKEN` from
  `claude setup-token`, `OPENAI_API_KEY`, ...; an empty value takes the daemon's environment), or
  `fleet config sandboxShareLogins on` to copy your Claude Code, Codex and Pi logins into each
  sandbox's private home (`fleet rm` deletes those copies). Either way the agent can read the login
  it runs with.
- **Recording.** The repo's own hooks (Wisdom's) name host paths and cannot run inside. The daemon
  runs them on the host for each event, with `/workspace` and `/home/agent` mapped to host paths, so
  Claude Code and Codex workers are recorded as before. Pi workers in a sandbox are not recorded yet.
- **Your tools.** The image has Node and git. A project that needs more adds `.fleet/Dockerfile`
  starting `FROM wisdom-fleet-sandbox-base:latest`; `fleet sandbox build` builds both.
- **Limits.** With an open network a misled agent can send out what it can read: the worktree and
  the keys you pass in. `allowlist` narrows that to the model APIs and your hosts, which a determined
  agent could still use. The proxy filters by host name; it does not inspect traffic. A container
  shares the kernel of Docker's VM, not your machine's.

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
node /path/to/wisdom-fleet/bin/fleet.mjs lead start --harness claude
node /path/to/wisdom-fleet/bin/fleet.mjs ask "Add a password reset flow (reset link emailed, expires after \
  1 hour, tests cover expiry), and a CSV export on a Codex worker"
```

Then open the board (`fleet ui`). `fleet help` lists every command.

## How it works

```
 fleet CLI -+                          +- seat host (detached) -- PTY ---- lead: claude | codex | pi (interactive)
 web board -+- HTTP -- fleet daemon ---+- seat host (detached) -- pipes -- worker turn: claude -p | codex exec | pi -p
  (you talk |  127.0.0.1    SQLite     |        one per agent            |  hooks / Pi extension --> /internal/hooks
  to the    |                          |                                 |  MCP bridge --> worker: ask_human, read_intent, remember, report
  lead)     |                          |                                 |                 lead:   fleet tools
            |                          +- wisdom CLI (glance/open) <---- Wisdom ledger (.wisdom/, append-only)
```

- **Seat hosts** stand in for tmux. The lead's owns a pseudo-terminal; a worker's runs one headless
  turn with pipes, writing its events to `stream.ndjson`. Both serve their output on a token-guarded
  local socket and are detached from the daemon, so agents keep running when the daemon restarts;
  the next daemon reattaches, or closes a turn that ended while it was away.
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
- **Hooks** report state: ready, working, tool activity, turn finished or failed. A worker's
  `PermissionRequest` (only outside a sandbox) waits for the lead's answer; the lead's own waits for yours.
- **Seat tokens**: every seat gets its own token, so a seat can act only as itself, and only the
  current lead can use the lead's tools.
- **Messages** are saved first and sent only when the agent is idle. The lead's are typed and confirmed
  by its harness's own prompt event; a worker's become the next turn's prompt and are confirmed when
  the harness finishes that turn. An unconfirmed message is marked `uncertain` and never resent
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
| `src/seat-host.ts`, `src/seats.ts` | The seat host (terminal or headless turn) and the daemon's client for it |
| `src/stream.ts` | Reads the harnesses' JSON events: the Output tab, and how a turn ended |
| `src/sandbox.ts`, `src/egress-proxy.ts` | Containers, mounts, network modes, limits, and the allowlist proxy |
| `src/harness/` | One adapter per harness (Claude Code, Codex, Pi) and the Pi extension |
| `src/lead.ts`, `src/tools.ts` | The lead's instructions and tools; workers' instructions |
| `src/budget.ts` | Context budgets: reads a session's context size and writes the handover to its next session |
| `src/sessions.ts` | What keeps each recorded session, and which ones a purge may delete |
| `src/factory.ts` | Reads and checks `.fleet/factory.yaml`: the lead, the culture and the personas |
| `src/intents.ts` | Writes, checks and serves the cited summaries of quiet sessions |
| `src/knowledge.ts` | Reads and edits `.fleet/policies.md` and `.fleet/memory.md`, and checks the turns they cite |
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
- Headless workers, the allowlist network and resource limits were tested live with Docker: a lead
  created a Claude Code worker and a Codex worker on its own. Each ran sandboxed turns, reached its
  model through the proxy, was refused `example.com`, and reported to the daemon through the proxy. Podman is untested.
- A worker's permission requests outside a sandbox now go through the lead. Sandboxed workers have
  none; outside one, Codex workers run with their own sandbox and no approvals.
- Runs from a checkout (Node 24 runs the TypeScript directly). A global npm install needs a build step,
  because Node does not strip types inside `node_modules`.
- The Wisdom adapter parses Wisdom's plain-text output; a format change in Wisdom needs a parser update.
- Stopping the daemon keeps agents running, but a reboot ends them; resume their sessions from the board.
- `maxParallel` and a persona's `max` count running turns. An idle worker has no process and holds no slot;
  a message to it waits for one, ahead of new tasks. Its sandbox stops once it has reported.
