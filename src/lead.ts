// The lead: one agent that runs the fleet for the developer, and the developer's only contact.
//
// It is an ordinary interactive harness session (Claude Code, Codex or Pi) in the main checkout,
// with the lead's tools (tools.ts) instead of a worker's. Workers run headless and never talk to
// each other or to the developer: the lead is the only one that creates, stops or messages them,
// and the only one that answers them. It reads their recorded sessions in Wisdom to judge their
// claims, answers their questions when the answer follows from the developer's instructions,
// passes on the developer's decisions, and prepares landings for the developer to approve.
//
// The fleet keeps the lead informed with notices ("[fleet] …") typed into its session when it is
// free: a worker reported (with the fleet's checks), asked a question, needs a permission,
// stopped, or a landing candidate finished.

import type { Fleet } from "./fleet.ts";
import type { Interaction, Task } from "./db.ts";
import { HARNESSES } from "./db.ts";
import { rosterText } from "./factory.ts";
import { tokensText } from "./budget.ts";
import { LEAD_TOOLS } from "./tools.ts";
import { buildCandidate } from "./land.ts";
import { cite, forget, knowledgeText, recordedTurns, savePolicy } from "./knowledge.ts";
import type { IntentBody } from "./intents.ts";
import { runWisdom } from "./wisdom.ts";
import { sessionsText, sessionsView } from "./sessions.ts";
import { summarizePersona, type PersonaItem } from "./persona.ts";

const LIVE = ["starting", "idle", "working"];
const MAX_TEXT = 40_000;

function clip(text: string, max = MAX_TEXT): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n… (${text.length - max} more characters; ask for a narrower position)`;
}

export function workerInstructions(task: Task, attempt: { worktree: string; branch: string; sandbox?: string | null }, hasLead: boolean): string {
  return [
    `You are one worker in a Wisdom Fleet: several coding agents work on this repository in parallel, each in its own git worktree.`,
    attempt.sandbox
      ? `Your task: ${task.id} (${task.title}). You run in a sandbox (a container): your worktree is /workspace on branch ${attempt.branch}, and only it is writable. You can run commands without asking; the developer's credentials and other repositories are not available.`
      : `Your task: ${task.id} (${task.title}). Your worktree: ${attempt.worktree} on branch ${attempt.branch}. Change files only inside it.`,
    `Do not commit, push, merge or switch branches: the developer reviews your diff and the fleet lands it.`,
    hasLead
      ? `You run headless: nobody watches your output or can answer a prompt in your terminal. When you are blocked on a decision, call the fleet tool ask_human and wait: the fleet's lead answers, or asks the developer for you. Messages that start with [lead] come from the lead, who works for the developer; [fleet] messages come from the fleet.`
      : `You run headless: nobody watches your output. When you are blocked on a decision, call the fleet tool ask_human and wait: the fleet's lead answers it when it runs. Other workers keep running meanwhile.`,
    `Earlier sessions of this fleet have intents: short summaries with turn positions. When earlier work matters to your task, call the fleet tool read_intent. Do not read a session in full (read_session, or the wisdom command) unless the lead gave you that session for this task.`,
    `Before you finish, run the project's tests or checks AFTER your last edit. Then call the fleet tool report: list every acceptance criterion with an honest status (done, partial, not_done), cite files, and list the check commands you ran. If you had to find something out that a later worker would otherwise have to find out again (how a command must be run, a misleading error, a trap), save it with the fleet tool remember before you report: other workers never see your report. The fleet compares your report with the recorded evidence.`,
  ].join("\n");
}

export function leadInstructions(fleet: Fleet): string {
  const perms = fleet.setting("leadAnswersPermissions") === "on";
  return [
    `You are the lead of a Wisdom Fleet. You coordinate coding agents ("workers") that work on this repository in parallel, each in its own git worktree, each a Claude Code, Codex or Pi session. You run in the main checkout: ${fleet.repo}.`,
    `The developer talks only to you; they never talk to a worker. Turn their goals into tasks with create_task: one clear outcome per task, a prompt that stands on its own, and acceptance criteria that can be checked. Use the harness the developer asks for; otherwise the default (${fleet.setting("defaultHarness")}).`,
    `Workers run headless: each message you send (message_worker) runs one turn of their session, and they stop when the turn ends. Workers never talk to each other. You are the only channel: when one worker's work matters to another, read it (read_worker, worker_result) and tell the other worker with message_worker, citing where you found it (task id and turn, for example t2/c3).`,
    `Do not edit files and do not run commands that change the repository. Read freely.`,
    `Messages that start with [fleet] are notices from the fleet: a worker reported, asked, needs a permission, stopped, or a landing candidate finished. Act on them. Before you trust a report, look at the fleet's checks (worker_result: did tests run after the last edit, does each claim match what was recorded) and read the worker's session (read_worker) when something looks off. A worker's report is a claim; the recording is the evidence.`,
    `Answer a worker's question (answer_worker) when the answer follows from what the developer told you. When it is the developer's call, ask them (ask_human, or say so here) and do not guess.`,
    perms
      ? `The developer lets you decide workers' permission requests yourself (answer_worker with allow): allow only what the task needs, and deny anything destructive or outside the task.`
      : `Permission requests (a worker wants to run or change something that needs approval) are the developer's decision. Ask them here, then pass on exactly what they decide with answer_worker (allow true or false). Never decide one yourself.`,
    `Stop a worker that is going the wrong way (control_task stop) and retry it with clearer instructions when needed. Use worker_persona when a worker behaves unexpectedly: it shows the instructions, memory and skills that worker loaded.`,
    `The developer's standing decisions are policies (.fleet/policies.md). Follow them instead of asking again. When the developer decides something that should last ("always", "never", "from now on"), or gives the same answer a second time, save it with save_policy: cite every turn of your session where it was discussed (my_turns lists them), and tell the developer in one line. When they change their mind, save the new rule with replaces. A one-time decision is not a policy.`,
    `A session that has been quiet for a while gets an intent: a cited summary by a small model. Start from it (read_intent) before you open an old session, your own earlier ones included. You keep intents right: when one is wrong or misses what matters, check the turns and correct it (write_intent). Workers read intents too; give one a whole session (sessions, in create_task or message_worker) only when its intent is not enough.`,
    `Every session has a context budget. When one reaches it, the fleet writes its intent and continues in a new session: a worker keeps its task, worktree and persona, and you keep your policies, memory and open tasks. So never rely on a session remembering everything: say in a message to a worker what it needs, and have what should last saved as a policy.`,
    `Workers save what they learn about the project as memories (.fleet/memory.md). Remove one that is wrong with forget. Policies and memories cite the sessions they came from, and that keeps those sessions. Sessions nothing needs any more are for the developer to delete (fleet purge): you may suggest it when list_sessions shows many, but never delete a session yourself.`,
    `Landing is the developer's decision. When work is ready, call prepare_landing: the fleet combines the chosen tasks and checks the combined commit. Then tell the developer the candidate id and the result; they approve it.`,
    `Harnesses available: ${HARNESSES.join(", ")}. Keep your reports to the developer short: what is done, what is verified, what is open, what needs them.`,
  ].join("\n");
}

/** One line per notice, so several notices pasted together stay readable. */
export function notice(text: string): string {
  return `[fleet] ${text}`;
}

function describeInteraction(i: Interaction): string {
  if (i.kind === "question") {
    const opts = Array.isArray(i.payload.options) && i.payload.options.length ? ` Options: ${(i.payload.options as string[]).join(" | ")}.` : "";
    return `question (request ${i.id}): ${String(i.payload.question ?? "")}${opts}`;
  }
  if (i.kind === "approval") return `permission (request ${i.id}): ${String(i.payload.summary ?? i.payload.tool_name ?? "")}`;
  return `waiting in its terminal (request ${i.id}): ${String(i.payload.message ?? "")}`;
}

function statusText(fleet: Fleet): string {
  const b = fleet.board();
  const lines: string[] = [];
  try {
    const f = fleet.factory();
    if (f) lines.push(rosterText(f), "");
  } catch (e) {
    lines.push(`The factory (.fleet/factory.yaml) is broken: ${(e as Error).message}. Tell the developer.`, "");
  }
  const known = knowledgeText(fleet.repo);
  if (known) lines.push(known, "");
  const tasks = b.tasks.filter((t) => t.status !== "archived");
  if (!tasks.length) lines.push("No worker tasks yet.");
  for (const t of tasks) {
    const a = t.attempt;
    lines.push(
      `${t.id} · ${t.title}${t.persona ? ` · ${t.persona}` : ""} · ${t.harness}${t.model ? ` (${t.model})` : ""} · ${t.group}${a ? ` · attempt ${a.n} ${a.state}${a.last_activity ? ` · ${a.last_activity}` : ""}${a.context_tokens ? ` · context ${tokensText(a.context_tokens)}${t.budget ? ` of ${tokensText(t.budget)}` : ""}` : ""}` : ""}${t.queuedReason ? ` · ${t.queuedReason}` : ""}`,
    );
    for (const i of t.open) lines.push(`    open ${describeInteraction(i)}`);
    const rep = t.report?.report as { summary?: string } | undefined;
    if (rep?.summary) lines.push(`    report: ${rep.summary.slice(0, 300)}`);
    for (const c of t.checks) lines.push(`    check ${c.kind}: ${c.verdict} (revision ${c.revision})`);
  }
  const cands = b.candidates.filter((c) => c.state !== "landed").slice(0, 5);
  if (cands.length) {
    lines.push("Landing candidates:");
    for (const c of cands) lines.push(`  ${c.id} · ${c.state} · → ${c.target} · ${c.detail ?? ""}`);
  }
  return lines.join("\n");
}

async function resultText(fleet: Fleet, taskId: string, reverify: boolean): Promise<string> {
  const a = fleet.resolveAttempt(taskId);
  if (reverify) await fleet.verify(a.id);
  const rep = fleet.db.latestReport(a.id);
  const checks = fleet.db.latestChecks(a.id);
  const d = await fleet.diff(a.id).catch(() => ({ files: [] as { path: string; added: number; removed: number }[] }));
  const lines = [`Task ${a.task_id}, attempt ${a.n} (${a.harness}), state ${a.state}, session ${a.session_id}.`];
  lines.push(rep ? `Report (${rep.created_at}):\n${JSON.stringify(rep.report, null, 2)}` : "No report yet.");
  for (const c of checks) {
    const det = c.details as { summary?: string; criteria?: { criterion: string; verdict: string; note: string }[]; editsAfterCheck?: string[]; laterInstructions?: { turn: number; text: string }[] };
    lines.push(`Check ${c.kind}: ${c.verdict} (revision ${c.revision})${det?.summary ? `\n  ${det.summary}` : ""}`);
    for (const cr of det?.criteria ?? []) lines.push(`  - [${cr.verdict}] ${cr.criterion}: ${cr.note}`);
    for (const l of det?.laterInstructions ?? []) lines.push(`  later instruction t${l.turn}: ${l.text.slice(0, 200)}`);
  }
  if (!checks.length) lines.push("No checks yet: pass verify: true to run them.");
  lines.push(`Changed files: ${d.files.map((f) => `${f.path} (+${f.added} -${f.removed})`).join(", ") || "none"}`);
  return lines.join("\n");
}

export function personaText(fleet: Fleet, taskId: string): string {
  const a = fleet.resolveAttempt(taskId);
  const p = fleet.persona(a.id);
  if (!p.launch) return `No snapshot recorded for ${a.task_id} yet.`;
  const items = p.launch.items as PersonaItem[];
  const lines = [`What shaped ${a.task_id} (attempt ${a.n}, ${a.harness}), recorded at launch ${p.launch.created_at}:`];
  const counts = summarizePersona(items);
  lines.push(`  ${Object.entries(counts).map(([k, n]) => `${k}: ${n}`).join(", ")}`);
  for (const i of items.filter((x) => x.exists && x.kind !== "skills" && x.kind !== "plugins")) {
    lines.push(`  [${i.kind}/${i.scope}] ${i.label}${i.file ? ` › ${i.file}` : ""}${i.bytes !== undefined ? ` (${i.bytes} B)` : ""}`);
  }
  const skills = items.filter((x) => x.exists && x.kind === "skills" && x.file?.endsWith("SKILL.md"));
  if (skills.length) lines.push(`  skills: ${skills.map((s) => s.file!.split("/").slice(0, -1).join("/")).join(", ")}`);
  const changes = p.changes;
  lines.push(changes.length ? `Changed since launch:` : "Nothing changed since launch.");
  for (const c of changes) lines.push(`  ${c.change}: [${c.item.kind}] ${c.item.label}${c.item.file ? ` › ${c.item.file}` : ""}`);
  return clip(lines.join("\n"));
}

/** Carries out one of the lead's tool calls. `leadAttempt` is the authenticated caller. */
export async function leadTool(fleet: Fleet, leadAttempt: string, tool: string, args: Record<string, unknown>): Promise<string> {
  // A misnamed or mistyped field must come back to the lead: dropped silently, it would lose, say, a task's criteria.
  const schema = LEAD_TOOLS.find((t) => t.name === tool)?.inputSchema as { properties?: Record<string, { type?: string }>; required?: string[] } | undefined;
  if (schema) {
    const props = schema.properties ?? {};
    const unknown = Object.keys(args).filter((k) => !(k in props));
    if (unknown.length) throw new Error(`${tool}: unknown field ${unknown.join(", ")} (fields: ${Object.keys(props).join(", ") || "none"})`);
    const missing = (schema.required ?? []).filter((k) => args[k] === undefined);
    if (missing.length) throw new Error(`${tool}: missing ${missing.join(", ")}`);
    for (const [k, v] of Object.entries(args)) if (props[k].type === "array" && !Array.isArray(v)) throw new Error(`${tool}: ${k} must be a list`);
  }
  const s = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : "");
  const list = (k: string) => (Array.isArray(args[k]) ? (args[k] as unknown[]).map(String) : []);
  const workerTask = (id: string) => {
    const t = fleet.getTask(id);
    if (t.role === "lead") throw new Error("that is the lead's own task");
    return t;
  };
  switch (tool) {
    case "fleet_status":
      return statusText(fleet);
    case "create_task": {
      const t = await fleet.createTask({
        prompt: s("prompt"),
        title: s("title") || undefined,
        criteria: Array.isArray(args.criteria) ? (args.criteria as unknown[]).map(String) : [],
        harness: s("harness") || undefined,
        model: s("model") || undefined,
        persona: s("persona") || undefined,
        start: args.start !== false,
        createdBy: "lead",
        instructedBy: await fleet.turnOf(leadAttempt),
        sessions: list("sessions"),
      });
      return `Created ${t.id} (${t.title})${t.persona ? ` as ${t.persona}` : ""} on ${t.harness}${args.start === false ? ", held" : `; ${fleet.queuedReason(t) ?? "starting"}`}.`;
    }
    case "control_task": {
      const t = workerTask(s("task"));
      const action = s("action");
      if (action === "start") await fleet.start(t.id);
      else if (action === "stop") await fleet.stop(t.id);
      else if (action === "resume") await fleet.resume(t.id);
      else if (action === "retry" || action === "retry_fresh") await fleet.retry(t.id, { fresh: action === "retry_fresh" });
      else if (action === "archive") {
        fleet.db.updateTask(t.id, { status: "archived" });
        fleet.emit("change", "archived");
      } else throw new Error(`unknown action ${action}`);
      fleet.log(leadAttempt, "lead.control", { task: t.id, action });
      const a = t.current_attempt ? fleet.db.getAttempt(fleet.getTask(t.id).current_attempt!) : undefined;
      return `${t.id}: ${action} done${a ? `; attempt ${a.n} is ${a.state}` : ""}.`;
    }
    case "message_worker": {
      const t = workerTask(s("task"));
      const given = fleet.intents.grants(list("sessions"));
      if (given.length) fleet.db.setTaskSessions(t.id, [...new Set([...t.sessions, ...given])]);
      const m = fleet.sendMessage(t.id, s("text"), "lead", await fleet.turnOf(leadAttempt));
      return `Saved message ${m.id} for ${t.id}; it runs as the worker's next turn${fleet.queuedReason(fleet.getTask(t.id)) ? `; ${fleet.queuedReason(fleet.getTask(t.id))}` : ""}.`;
    }
    case "read_worker": {
      const t = workerTask(s("task"));
      const a = fleet.resolveAttempt(t.id);
      if (a.session_id.startsWith("pending-")) return `${t.id} has not started its session yet.`;
      const pos = s("position");
      if (pos && !/^(t\d+(\/c\d+)?|a\d+(\/c\d+)?|outside)$/.test(pos)) throw new Error('position is like "t3", "t3/c2" or "a1"');
      const r = await runWisdom(fleet.repo, pos ? ["open", pos, "--capture", a.session_id] : ["glance", a.session_id], 90_000);
      if (r.code !== 0) return `Wisdom could not read ${t.id}'s session ${a.session_id}: ${(r.stderr || r.stdout).trim().slice(0, 800)}`;
      return clip(`Wisdom, session ${a.session_id} (${t.id}, ${a.harness}):\n${r.stdout}`);
    }
    case "worker_result":
      return resultText(fleet, workerTask(s("task")).id, args.verify === true);
    case "worker_diff": {
      const t = workerTask(s("task"));
      const d = await fleet.diff(t.id);
      if (d.missing) return `${t.id}'s worktree is gone.`;
      return clip(d.patch || "(no changes)", 60_000);
    }
    case "answer_worker": {
      const i = fleet.db.getInteraction(s("request"));
      if (!i) throw new Error(`no request ${s("request")}`);
      if (i.attempt_id === leadAttempt) throw new Error("that is your own request");
      if (i.kind === "approval") {
        // The developer talks only to the lead, so their decisions reach workers through it.
        // With leadAnswersPermissions off the lead may only pass on what the developer decided.
        if (typeof args.allow !== "boolean") throw new Error("a permission request takes allow: true or false");
        const own = fleet.setting("leadAnswersPermissions") === "on";
        fleet.answer(i.id, { allow: args.allow, ...(s("message") ? { message: s("message") } : {}), decided_by: own ? "lead" : "developer, through the lead" }, "lead");
      } else if (i.kind === "question") {
        if (!s("answer")) throw new Error("a question takes answer");
        fleet.answer(i.id, { answer: s("answer") }, "lead");
      } else throw new Error("that request waits in the worker's terminal; the developer answers it there");
      return `Answered ${i.id}.`;
    }
    case "prepare_landing": {
      const ids = Array.isArray(args.tasks) ? (args.tasks as unknown[]).map(String) : [];
      for (const id of ids) workerTask(id);
      const c = await buildCandidate(fleet, ids, { check: s("check") || undefined });
      fleet.log(leadAttempt, "lead.prepare_landing", { candidate: c.id, tasks: ids });
      fleet.emit("change", "candidate");
      return `Candidate ${c.id}: ${c.state}. ${c.detail ?? ""}${c.check && typeof (c.check as { output?: string }).output === "string" ? `\nCheck output (tail):\n${String((c.check as { output: string }).output).slice(-3000)}` : ""}\n${c.state === "passed" || c.state === "unchecked" ? "The developer approves it on the board or with: fleet approve " + c.id : ""}`;
    }
    case "worker_persona":
      return personaText(fleet, workerTask(s("task")).id);
    case "read_intent":
      return s("session") ? fleet.intents.read(s("session")) : fleet.intents.index();
    case "write_intent": {
      const a = fleet.intents.attempt(s("session"));
      const { session: _session, ...fields } = args;
      if (Object.keys(fields).length) await fleet.intents.correct(a, fields as Partial<IntentBody>);
      else await fleet.intents.write(a);
      return fleet.intents.read(a.session_id);
    }
    case "list_sessions":
      return clip(sessionsText(await sessionsView(fleet)));
    case "my_turns": {
      const turns = await recordedTurns(fleet.repo, fleet.db.getAttempt(leadAttempt)!.session_id);
      if (!turns) return "Wisdom has no recording of your session.";
      return clip(turns.map((t) => `t${t.n}: ${t.input.replace(/\s+/g, " ").slice(0, 200)}`).join("\n"));
    }
    case "save_policy": {
      const session = fleet.db.getAttempt(leadAttempt)!.session_id;
      const source = cite(session, (args.turns as unknown[]).map(String), await recordedTurns(fleet.repo, session));
      const p = savePolicy(fleet.repo, { rule: s("rule"), why: s("why"), replaces: s("replaces"), source });
      fleet.log(leadAttempt, "policy.saved", { ...p, source });
      fleet.emit("change", "policy");
      return `Saved in .fleet/policies.md: ${p.text} (from ${source}).${p.replaced && p.replaced !== p.text ? ` It replaces: ${p.replaced}` : ""} Workers read it from their next turn. Tell the developer in one line.`;
    }
    case "forget": {
      const kind = s("kind");
      if (kind !== "policy" && kind !== "memory") throw new Error("kind is policy or memory");
      const r = forget(fleet.repo, s("text"), kind);
      fleet.log(leadAttempt, `${kind}.removed`, { text: r.entry.text, sources: r.entry.sources });
      fleet.emit("change", kind);
      return `Removed the ${kind}: ${r.entry.text}`;
    }
    default:
      throw new Error(`unknown lead tool ${tool}`);
  }
}

