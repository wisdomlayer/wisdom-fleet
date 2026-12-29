// Which recorded sessions are still needed, and why.
//
// `fleet sessions` lists every session Wisdom recorded here with what keeps it. A session with nothing
// that keeps it is a candidate for `fleet purge`, which hands the list to `wisdom delete`: Wisdom shows
// it and asks at the terminal. The fleet never deletes by itself, and no agent can answer for the developer.
//
// What keeps a session:
//   - a policy, a memory or a skill cites it (a "From:", "Learned:" or "Instructed by:" line)
//   - its work landed
//   - its task is not finished, or its agent runs, or it is the current lead's
//   - it was active in the last KEEP_DAYS days
//   - the fleet did not start it: it is not the fleet's to judge
// An intent does not keep a session; it is deleted with it. In doubt (a cited id that fits several
// sessions), every one of them is kept.

import fs from "node:fs";
import path from "node:path";
import type { Attempt } from "./db.ts";
import type { Fleet } from "./fleet.ts";
import * as g from "./git.ts";
import { memories, policies } from "./knowledge.ts";
import { readWhole, runWisdom } from "./wisdom.ts";

export const KEEP_DAYS = 14;
const LIVE = ["starting", "idle", "working"];
const SKILL_ROOTS = [".fleet/skills", ".claude/skills", ".agents/skills"];

export type Recorded = { id: string; harness: string; recording: boolean; turns: number; lastActive: string | null; size: string | null };
export type SessionView = Recorded & { who: string | null; goal: string | null; keptBy: string[] };

/** The sessions in `wisdom glance` and the facts `wisdom delete --all --preview` adds (it leaves out those still recording). */
export function parseSessions(glance: string, preview: string): Recorded[] {
  const facts = new Map<string, { lastActive: string; size: string }>();
  for (const m of preview.matchAll(/^\s+([0-9a-f]{8}-[0-9a-f-]{27})\s+.*last active (\d{4}-\d\d-\d\d), (.+?)\s*$/gm)) facts.set(m[1], { lastActive: m[2], size: m[3] });
  return [...glance.matchAll(/^([0-9a-f]{8}-[0-9a-f-]{27})\s{2,}(\S+)\s{2,}(\w+)\s{2,}.*?\s{2,}(\d+) turns?\b/gm)].map((m) => ({
    id: m[1], harness: m[2], recording: m[3] === "recording", turns: Number(m[4]),
    lastActive: facts.get(m[1])?.lastActive ?? null, size: facts.get(m[1])?.size ?? null,
  }));
}

/** Session ids, whole or shortened to 8 or more characters, in a source line. */
function idsIn(text: string): string[] {
  return text.toLowerCase().match(/(?<![\w-])[0-9a-f]{8}(?:-[0-9a-f-]*[0-9a-f])?(?![\w-])/g) ?? [];
}

function skillFiles(repo: string): string[] {
  const out: string[] = [];
  for (const root of SKILL_ROOTS) {
    const dir = path.join(repo, root);
    if (!fs.existsSync(dir)) continue;
    for (const e of fs.readdirSync(dir)) if (fs.existsSync(path.join(dir, e, "SKILL.md"))) out.push(path.join(dir, e, "SKILL.md"));
  }
  return out;
}

const clip = (s: string) => (s.length > 60 ? `${s.slice(0, 59)}…` : s);

/** Every citation of a session: the id as written, and what cites it. */
function citations(repo: string): { id: string; by: string }[] {
  const out: { id: string; by: string }[] = [];
  for (const [kind, list] of [["policy", policies(repo)], ["memory", memories(repo)]] as const) {
    for (const e of list) for (const id of new Set(e.sources.flatMap(idsIn))) out.push({ id, by: `${kind}: ${clip(e.text)}` });
  }
  for (const f of skillFiles(repo)) {
    const lines = fs.readFileSync(f, "utf8").split(/\r?\n/).filter((l) => /^\W*(From|Learned|Instructed by):/.test(l));
    for (const id of new Set(lines.flatMap(idsIn))) out.push({ id, by: `skill: ${path.basename(path.dirname(f))}` });
  }
  return out;
}

/** Sessions named in commits that reached the checked-out branch or a task's base, whoever merged them. */
async function committed(fleet: Fleet): Promise<Set<string>> {
  const refs = ["HEAD"];
  for (const r of new Set(fleet.db.listTasks().map((t) => t.base_ref))) {
    if (await g.resolveCommit(fleet.repo, r).then(() => true, () => false)) refs.push(r);
  }
  const log = await g.out(fleet.repo, ["log", ...new Set(refs), "--grep=^Wisdom session:", "--format=%B", "--"]);
  return new Set(log.split("\n").filter((l) => l.startsWith("Wisdom session:")).flatMap(idsIn));
}

/** Attempts whose work a landed candidate holds: those chosen, and earlier ones in the same worktree. */
function landed(fleet: Fleet): Set<string> {
  const out = new Set<string>();
  for (const c of fleet.db.listCandidates()) {
    if (c.state !== "landed") continue;
    for (const id of c.attempt_ids) {
      const a = fleet.db.getAttempt(id);
      if (a) for (const x of fleet.db.attemptsFor(a.task_id)) if (x.worktree === a.worktree && x.n <= a.n) out.add(x.id);
    }
  }
  return out;
}

export async function sessionsView(fleet: Fleet, at = Date.now()): Promise<SessionView[]> {
  const [glance, preview, inCommits] = await Promise.all([
    readWhole(fleet.repo, ["glance"]),
    runWisdom(fleet.repo, ["delete", "--all", "--preview"]),
    committed(fleet),
  ]);
  if (!glance.ok) throw new Error(`Wisdom could not list its sessions: ${glance.error}`);
  if (preview.code !== 0) throw new Error(`Wisdom could not list what can be deleted: ${(preview.stderr || preview.stdout).trim().slice(0, 300)}`);
  const cited = citations(fleet.repo);
  const inLanding = landed(fleet);
  const attempts = new Map<string, Attempt>(fleet.db.listAttempts().map((a) => [a.session_id, a]));
  const since = new Date(at - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);

  return parseSessions(glance.text, preview.stdout).map((s) => {
    const a = attempts.get(s.id);
    const task = a && fleet.db.getTask(a.task_id);
    const keptBy = [...new Set(cited.filter((c) => s.id.startsWith(c.id)).map((c) => c.by))];
    if (!a || !task) keptBy.push("not started by the fleet");
    else {
      if (inLanding.has(a.id) || inCommits.has(s.id)) keptBy.push(`landed: ${clip(task.title)}`);
      if (task.role === "lead") {
        if (task.current_attempt === a.id) keptBy.push("the current lead");
      } else if (task.status === "queued" || task.status === "active") keptBy.push(`unfinished task: ${clip(task.title)}`);
      else if (LIVE.includes(a.state)) keptBy.push("its agent is running");
    }
    if (s.recording) keptBy.push("still recording");
    else if (!s.lastActive) keptBy.push("Wisdom does not offer it for deletion");
    else if (s.lastActive >= since) keptBy.push(`active in the last ${KEEP_DAYS} days`);
    return { ...s, who: a ? fleet.intents.who(a) : null, goal: fleet.db.getIntent(s.id)?.body?.goal.text ?? null, keptBy };
  });
}

export function sessionLine(s: SessionView): string {
  const facts = [s.harness, `${s.turns} turn${s.turns === 1 ? "" : "s"}`, s.lastActive && `last active ${s.lastActive}`, s.size].filter(Boolean).join(", ");
  return [`${s.id}  ${facts}`, ...(s.who ? [`    ${s.who}`] : []), ...(s.goal ? [`    ${clip(s.goal)}`] : [])].join("\n");
}

export function sessionsText(all: SessionView[]): string {
  if (!all.length) return "Wisdom has no sessions recorded here.";
  const kept = all.filter((s) => s.keptBy.length);
  const free = all.filter((s) => !s.keptBy.length);
  return [
    ...(kept.length ? [`Kept (${kept.length}):`, ...kept.map((s) => `${sessionLine(s)}\n${s.keptBy.map((k) => `    kept by ${k}`).join("\n")}`), ""] : []),
    free.length ? `Nothing keeps these (${free.length}); the developer can delete them with fleet purge:` : "Something keeps every session: there is nothing to purge.",
    ...free.map(sessionLine),
  ].join("\n");
}

/** The sessions a purge may delete: all candidates, or those named. A named one that something keeps is refused, with why. */
export function choosePurge(all: SessionView[], refs: string[]): SessionView[] {
  if (!refs.length) return all.filter((s) => !s.keptBy.length);
  const out = new Set<SessionView>();
  for (const ref of refs) {
    const hits = /^[0-9a-f-]{8,}$/i.test(ref) ? all.filter((s) => s.id.startsWith(ref.toLowerCase())) : [];
    if (hits.length !== 1) throw new Error(hits.length ? `"${ref}" fits ${hits.length} sessions: give more of the id` : `no recorded session ${ref} (give at least 8 characters of its id)`);
    if (hits[0].keptBy.length) throw new Error(`${ref} is still needed, so nothing was deleted. It is kept by ${hits[0].keptBy.join("; ")}`);
    out.add(hits[0]);
  }
  return [...out];
}

/** After a purge: drops the intents of those sessions Wisdom no longer has. */
export async function forgetPurged(fleet: Fleet, ids: string[]): Promise<string[]> {
  const glance = await readWhole(fleet.repo, ["glance"]);
  if (!glance.ok) throw new Error(`Wisdom could not list its sessions: ${glance.error}`);
  const left = new Set(parseSessions(glance.text, "").map((s) => s.id));
  const gone = ids.filter((id) => fleet.db.listAttempts().some((a) => a.session_id === id) && !left.has(id));
  for (const id of gone) fleet.db.deleteIntent(id);
  if (gone.length) {
    fleet.log(null, "sessions.purged", { sessions: gone });
    fleet.emit("change", "intent");
  }
  return gone;
}
