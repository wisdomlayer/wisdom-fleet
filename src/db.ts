// The fleet's own mutable state, in SQLite (node:sqlite, no native dependency).
// Wisdom's ledger stays the append-only evidence; this database holds tasks, attempts,
// pending human interactions, messages and landing candidates.

import type { IntentBody } from "./intents.ts";
import { DatabaseSync } from "node:sqlite";

export type TaskStatus = "queued" | "active" | "landed" | "archived";

/** Which coding agent runs a task's attempts. */
export type HarnessId = "claude" | "codex" | "pi";
export const HARNESSES: HarnessId[] = ["claude", "codex", "pi"];

/** worker: does a task in its own worktree.  lead: the orchestrator, in the main checkout. */
export type Role = "worker" | "lead";

export type Task = {
  id: string;
  title: string;
  prompt: string;
  criteria: string[];
  base_ref: string;
  base_commit: string;
  status: TaskStatus;
  current_attempt: string | null;
  harness: HarnessId;
  role: Role;
  model: string | null;
  /** The factory persona this task's workers take (.fleet/factory.yaml), if any. */
  persona: string | null;
  /** Sessions (full ids) the lead opened to this worker in full; others it knows by their intents. */
  sessions: string[];
  /** The lead's session and turn that created it, e.g. "175e51c4 t14". */
  instructed_by: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
};

/**
 * starting: seat launched, Claude not ready yet.  idle: ready, no turn running.
 * working: a turn is running.  exited: the Claude process ended (resumable).
 * stopped: stopped on purpose.  superseded: replaced by a newer attempt.
 */
export type AttemptState = "starting" | "idle" | "working" | "exited" | "stopped" | "superseded";

export type Attempt = {
  id: string;
  task_id: string;
  n: number;
  worktree: string;
  branch: string;
  /** The harness's session id. Codex names its own on the first prompt: until then it is "pending-<attempt id>". */
  session_id: string;
  harness: HarnessId;
  /** The container runtime this attempt runs in (docker or podman), or null when it runs on the host. */
  sandbox: string | null;
  state: AttemptState;
  turns: number;
  /** The session's context size after its last model call seen, and after its first (see budget.ts). */
  context_tokens: number | null;
  context_first: number | null;
  /** 1 when a turn was stopped because the context was far over its budget. */
  cut: number;
  /** The attempt whose session this one continues, when that session reached its budget. */
  continues: string | null;
  seat_port: number | null;
  seat_token: string | null;
  seat_pid: number | null;
  last_activity: string | null;
  last_event_at: string | null;
  reported: number;
  exit_code: number | null;
  started_at: string;
  ended_at: string | null;
};

export type InteractionKind = "approval" | "question" | "terminal";
export type InteractionState = "open" | "resolved" | "cancelled";

export type Interaction = {
  id: string;
  attempt_id: string;
  kind: InteractionKind;
  request_id: string | null;
  payload: Record<string, unknown>;
  state: InteractionState;
  resolution: Record<string, unknown> | null;
  created_at: string;
  resolved_at: string | null;
};

/** pending: saved, not typed yet.  sent: typed into the seat.  accepted: Claude's UserPromptSubmit confirmed it.
 *  uncertain: typed but never confirmed; never resent automatically. */
export type MessageState = "pending" | "sent" | "accepted" | "uncertain" | "cancelled";

/** developer: typed by a person.  lead: sent by the orchestrator.  fleet: a notice the fleet writes for the lead. */
export type MessageSource = "developer" | "lead" | "fleet";

export type Message = {
  id: string;
  attempt_id: string;
  text: string;
  state: MessageState;
  source: MessageSource;
  instructed_by: string | null;
  created_at: string;
  sent_at: string | null;
};

/** A session's cited summary (see intents.ts). `body` is null while no run has produced a valid one. */
export type IntentRow = {
  session_id: string;
  attempt_id: string;
  body: IntentBody | null;
  upto_turn: number;
  /** The session's last event when this was written: a later one makes it due again. */
  covers_event_at: string;
  model: string;
  unmentioned: number[];
  error: string | null;
  edited_by: string | null;
  created_at: string;
};

/** One recorded snapshot of what shapes an agent's decisions (see persona.ts). */
export type PersonaRow = {
  id: number;
  attempt_id: string;
  phase: "launch" | "report" | "exit";
  harness: HarnessId;
  items: unknown[];
  created_at: string;
};

export type Candidate = {
  id: string;
  attempt_ids: string[];
  target: string;
  base_commit: string;
  branch: string;
  worktree: string;
  commit: string | null;
  state: "building" | "conflict" | "checking" | "failed" | "passed" | "unchecked" | "landed" | "stale";
  check_command: string | null;
  check: Record<string, unknown> | null;
  detail: string | null;
  created_at: string;
};

const SCHEMA = `
create table if not exists tasks (
  id text primary key, title text not null, prompt text not null, criteria text not null default '[]',
  base_ref text not null, base_commit text not null, status text not null, current_attempt text,
  created_at text not null, updated_at text not null
);
create table if not exists attempts (
  id text primary key, task_id text not null references tasks(id), n integer not null,
  worktree text not null, branch text not null, session_id text not null unique, state text not null,
  turns integer not null default 0, seat_port integer, seat_token text, seat_pid integer,
  last_activity text, last_event_at text, reported integer not null default 0, exit_code integer,
  started_at text not null, ended_at text
);
create table if not exists interactions (
  id text primary key, attempt_id text not null references attempts(id), kind text not null,
  request_id text, payload text not null, state text not null, resolution text,
  created_at text not null, resolved_at text,
  unique (attempt_id, kind, request_id)
);
create table if not exists messages (
  id text primary key, attempt_id text not null references attempts(id), text text not null,
  state text not null, created_at text not null, sent_at text
);
create table if not exists reports (
  id integer primary key autoincrement, attempt_id text not null references attempts(id),
  report text not null, created_at text not null
);
create table if not exists events (
  id integer primary key autoincrement, attempt_id text, type text not null, data text, at text not null
);
create table if not exists checks (
  id integer primary key autoincrement, attempt_id text not null references attempts(id), kind text not null,
  verdict text not null, details text not null, revision text, created_at text not null
);
create table if not exists candidates (
  id text primary key, attempt_ids text not null, target text not null, base_commit text not null,
  branch text not null, worktree text not null, commit_sha text, state text not null,
  check_command text, check_result text, detail text, created_at text not null
);
create table if not exists settings (key text primary key, value text not null);
create table if not exists personas (
  id integer primary key autoincrement, attempt_id text not null references attempts(id), phase text not null,
  harness text not null, items text not null, created_at text not null
);
create table if not exists intents (
  session_id text primary key, attempt_id text not null, body text, upto_turn integer not null, covers_event_at text not null,
  model text not null, unmentioned text not null default '[]', error text, edited_by text, created_at text not null
);
create index if not exists events_attempt on events(attempt_id, id);
create index if not exists personas_attempt on personas(attempt_id, id);
`;

/** Columns added after the first release, applied to existing databases. */
const COLUMNS: [table: string, column: string, definition: string][] = [
  ["tasks", "harness", "text not null default 'claude'"],
  ["tasks", "role", "text not null default 'worker'"],
  ["tasks", "model", "text"],
  ["tasks", "created_by", "text not null default 'developer'"],
  ["attempts", "harness", "text not null default 'claude'"],
  ["messages", "source", "text not null default 'developer'"],
  ["attempts", "sandbox", "text"],
  ["tasks", "persona", "text"],
  // The lead's session and turn behind a task or message, for the source of a memory: "175e51c4 t14".
  ["tasks", "instructed_by", "text"],
  ["messages", "instructed_by", "text"],
  ["tasks", "sessions", "text not null default '[]'"],
  ["attempts", "context_tokens", "integer"],
  ["attempts", "context_first", "integer"],
  ["attempts", "cut", "integer not null default 0"],
  ["attempts", "continues", "text"],
];

export function now(): string {
  return new Date().toISOString();
}

export function shortId(prefix: string): string {
  return prefix + crypto.randomUUID().replaceAll("-", "").slice(0, 8);
}

type Row = Record<string, unknown>;

function parse<T>(v: unknown, fallback: T): T {
  if (typeof v !== "string") return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}

export class Db {
  readonly raw: DatabaseSync;

  constructor(file: string) {
    this.raw = new DatabaseSync(file);
    this.raw.exec("pragma journal_mode = wal; pragma foreign_keys = on; pragma busy_timeout = 5000;");
    this.raw.exec(SCHEMA);
    for (const [table, column, definition] of COLUMNS) {
      const have = (this.raw.prepare(`pragma table_info(${table})`).all() as Row[]).some((c) => c.name === column);
      if (!have) this.raw.exec(`alter table ${table} add column ${column} ${definition}`);
    }
  }

  close() {
    this.raw.close();
  }

  // ---- settings ----
  getSetting(key: string): string | undefined {
    const r = this.raw.prepare("select value from settings where key = ?").get(key) as Row | undefined;
    return r ? String(r.value) : undefined;
  }
  setSetting(key: string, value: string) {
    this.raw.prepare("insert into settings(key, value) values (?, ?) on conflict(key) do update set value = excluded.value").run(key, value);
  }
  settings(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const r of this.raw.prepare("select key, value from settings").all() as Row[]) out[String(r.key)] = String(r.value);
    return out;
  }

  // ---- tasks ----
  private task(r: Row): Task {
    return { ...(r as unknown as Task), criteria: parse<string[]>(r.criteria, []), sessions: parse<string[]>(r.sessions, []) };
  }
  insertTask(t: Omit<Task, "created_at" | "updated_at" | "current_attempt" | "persona" | "instructed_by" | "sessions"> & { persona?: string | null; instructed_by?: string | null; sessions?: string[] }) {
    const at = now();
    this.raw
      .prepare("insert into tasks (id, title, prompt, criteria, base_ref, base_commit, status, harness, role, model, persona, instructed_by, sessions, created_by, created_at, updated_at) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(t.id, t.title, t.prompt, JSON.stringify(t.criteria), t.base_ref, t.base_commit, t.status, t.harness, t.role, t.model, t.persona ?? null, t.instructed_by ?? null, JSON.stringify(t.sessions ?? []), t.created_by, at, at);
  }
  getTask(id: string): Task | undefined {
    const r = this.raw.prepare("select * from tasks where id = ?").get(id) as Row | undefined;
    return r ? this.task(r) : undefined;
  }
  listTasks(): Task[] {
    return (this.raw.prepare("select * from tasks order by created_at").all() as Row[]).map((r) => this.task(r));
  }
  updateTask(id: string, patch: Partial<Pick<Task, "status" | "current_attempt" | "title" | "harness" | "model" | "prompt">>) {
    for (const [k, v] of Object.entries(patch)) {
      this.raw.prepare(`update tasks set ${k} = ?, updated_at = ? where id = ?`).run(v as string | null, now(), id);
    }
  }

  // ---- attempts ----
  insertAttempt(a: Pick<Attempt, "id" | "task_id" | "n" | "worktree" | "branch" | "session_id" | "state" | "harness"> & { sandbox?: string | null; continues?: string | null }) {
    this.raw
      .prepare("insert into attempts (id, task_id, n, worktree, branch, session_id, state, harness, sandbox, continues, started_at) values (?,?,?,?,?,?,?,?,?,?,?)")
      .run(a.id, a.task_id, a.n, a.worktree, a.branch, a.session_id, a.state, a.harness, a.sandbox ?? null, a.continues ?? null, now());
  }
  setTaskSessions(id: string, sessions: string[]) {
    this.raw.prepare("update tasks set sessions = ? where id = ?").run(JSON.stringify(sessions), id);
  }

  getIntent(sessionId: string): IntentRow | undefined {
    const r = this.raw.prepare("select * from intents where session_id = ?").get(sessionId) as Row | undefined;
    return r && ({ ...r, body: r.body ? JSON.parse(r.body as string) : null, unmentioned: JSON.parse(r.unmentioned as string) } as unknown as IntentRow);
  }
  deleteIntent(sessionId: string) {
    this.raw.prepare("delete from intents where session_id = ?").run(sessionId);
  }
  saveIntent(i: IntentRow) {
    this.raw
      .prepare("insert or replace into intents (session_id, attempt_id, body, upto_turn, covers_event_at, model, unmentioned, error, edited_by, created_at) values (?,?,?,?,?,?,?,?,?,?)")
      .run(i.session_id, i.attempt_id, i.body && JSON.stringify(i.body), i.upto_turn, i.covers_event_at, i.model, JSON.stringify(i.unmentioned), i.error, i.edited_by, i.created_at);
  }

  getAttempt(id: string): Attempt | undefined {
    return this.raw.prepare("select * from attempts where id = ?").get(id) as Attempt | undefined;
  }
  attemptsFor(taskId: string): Attempt[] {
    return this.raw.prepare("select * from attempts where task_id = ? order by n").all(taskId) as Attempt[];
  }
  listAttempts(): Attempt[] {
    return this.raw.prepare("select * from attempts order by started_at").all() as Attempt[];
  }
  liveAttempts(): Attempt[] {
    return this.raw.prepare("select * from attempts where state in ('starting','idle','working')").all() as Attempt[];
  }
  /** Live attempts of worker tasks: the ones that count against maxParallel. The lead does not. */
  liveWorkerAttempts(): Attempt[] {
    return this.raw
      .prepare("select a.* from attempts a join tasks t on t.id = a.task_id where a.state in ('starting','idle','working') and t.role = 'worker'")
      .all() as Attempt[];
  }
  updateAttempt(id: string, patch: Partial<Omit<Attempt, "id" | "task_id">>) {
    for (const [k, v] of Object.entries(patch)) {
      this.raw.prepare(`update attempts set ${k} = ? where id = ?`).run(v as string | number | null, id);
    }
  }

  // ---- interactions ----
  private interaction(r: Row): Interaction {
    return {
      ...(r as unknown as Interaction),
      payload: parse<Record<string, unknown>>(r.payload, {}),
      resolution: parse<Record<string, unknown> | null>(r.resolution, null),
    };
  }
  /** Opens an interaction, or returns the existing one for the same attempt, kind and request id (dedupe). */
  openInteraction(attemptId: string, kind: InteractionKind, payload: Record<string, unknown>, requestId: string | null): Interaction {
    if (requestId) {
      const existing = this.raw
        .prepare("select * from interactions where attempt_id = ? and kind = ? and request_id = ?")
        .get(attemptId, kind, requestId) as Row | undefined;
      if (existing) return this.interaction(existing);
    }
    const id = shortId("i");
    this.raw
      .prepare("insert into interactions (id, attempt_id, kind, request_id, payload, state, created_at) values (?,?,?,?,?,?,?)")
      .run(id, attemptId, kind, requestId, JSON.stringify(payload), "open", now());
    return this.getInteraction(id)!;
  }
  getInteraction(id: string): Interaction | undefined {
    const r = this.raw.prepare("select * from interactions where id = ?").get(id) as Row | undefined;
    return r ? this.interaction(r) : undefined;
  }
  openInteractions(attemptId?: string): Interaction[] {
    const rows = attemptId
      ? this.raw.prepare("select * from interactions where state = 'open' and attempt_id = ? order by created_at").all(attemptId)
      : this.raw.prepare("select * from interactions where state = 'open' order by created_at").all();
    return (rows as Row[]).map((r) => this.interaction(r));
  }
  /** Resolves only an open interaction. Returns false if it was already resolved or cancelled. */
  resolveInteraction(id: string, state: "resolved" | "cancelled", resolution: Record<string, unknown>): boolean {
    const r = this.raw
      .prepare("update interactions set state = ?, resolution = ?, resolved_at = ? where id = ? and state = 'open'")
      .run(state, JSON.stringify(resolution), now(), id);
    return Number(r.changes) === 1;
  }

  // ---- messages ----
  insertMessage(attemptId: string, text: string, source: MessageSource = "developer", instructedBy: string | null = null): Message {
    const id = shortId("m");
    this.raw.prepare("insert into messages (id, attempt_id, text, state, source, instructed_by, created_at) values (?,?,?,?,?,?,?)").run(id, attemptId, text, "pending", source, instructedBy, now());
    return this.raw.prepare("select * from messages where id = ?").get(id) as Message;
  }
  /** Appends to a fleet notice that has not been typed yet, so notices arriving together become one message. */
  appendToPendingNotice(attemptId: string, text: string): Message | undefined {
    const r = this.raw
      .prepare("select * from messages where attempt_id = ? and source = 'fleet' and state = 'pending' order by created_at desc limit 1")
      .get(attemptId) as Message | undefined;
    if (!r) return undefined;
    this.raw.prepare("update messages set text = ? where id = ? and state = 'pending'").run(`${r.text}\n${text}`, r.id);
    return this.raw.prepare("select * from messages where id = ?").get(r.id) as Message;
  }
  messagesFor(attemptId: string): Message[] {
    return this.raw.prepare("select * from messages where attempt_id = ? order by created_at").all(attemptId) as Message[];
  }
  /** Moves the messages an attempt has not taken yet to the one that continues it, after the messages that one has. */
  movePending(from: string, to: string) {
    const rows = this.messagesFor(from).filter((m) => m.state === "pending");
    rows.forEach((m, i) => this.raw.prepare("update messages set attempt_id = ?, created_at = ? where id = ?").run(to, new Date(Date.now() + 1 + i).toISOString(), m.id));
  }
  updateMessage(id: string, state: MessageState) {
    this.raw.prepare("update messages set state = ?, sent_at = coalesce(sent_at, case when ? = 'sent' then ? end) where id = ?").run(state, state, now(), id);
  }

  // ---- reports, events, checks ----
  insertReport(attemptId: string, report: unknown) {
    this.raw.prepare("insert into reports (attempt_id, report, created_at) values (?,?,?)").run(attemptId, JSON.stringify(report), now());
  }
  latestReport(attemptId: string): { report: Record<string, unknown>; created_at: string } | undefined {
    const r = this.raw.prepare("select * from reports where attempt_id = ? order by id desc limit 1").get(attemptId) as Row | undefined;
    return r ? { report: parse(r.report, {}), created_at: String(r.created_at) } : undefined;
  }
  insertEvent(attemptId: string | null, type: string, data: unknown) {
    this.raw.prepare("insert into events (attempt_id, type, data, at) values (?,?,?,?)").run(attemptId, type, JSON.stringify(data ?? null), now());
  }
  eventsFor(attemptId: string, limit = 200): { type: string; data: unknown; at: string }[] {
    const rows = this.raw.prepare("select type, data, at from events where attempt_id = ? order by id desc limit ?").all(attemptId, limit) as Row[];
    return rows.reverse().map((r) => ({ type: String(r.type), data: parse(r.data, null), at: String(r.at) }));
  }
  insertCheck(attemptId: string, kind: string, verdict: string, details: unknown, revision: string | null) {
    this.raw
      .prepare("insert into checks (attempt_id, kind, verdict, details, revision, created_at) values (?,?,?,?,?,?)")
      .run(attemptId, kind, verdict, JSON.stringify(details), revision, now());
  }
  latestChecks(attemptId: string): { kind: string; verdict: string; details: unknown; revision: string | null; created_at: string }[] {
    const rows = this.raw
      .prepare("select * from checks where id in (select max(id) from checks where attempt_id = ? group by kind) order by kind")
      .all(attemptId) as Row[];
    return rows.map((r) => ({
      kind: String(r.kind),
      verdict: String(r.verdict),
      details: parse(r.details, null),
      revision: (r.revision as string | null) ?? null,
      created_at: String(r.created_at),
    }));
  }

  // ---- personas ----
  insertPersona(attemptId: string, phase: PersonaRow["phase"], harness: HarnessId, items: unknown[]): number {
    const r = this.raw
      .prepare("insert into personas (attempt_id, phase, harness, items, created_at) values (?,?,?,?,?)")
      .run(attemptId, phase, harness, JSON.stringify(items), now());
    return Number(r.lastInsertRowid);
  }
  personasFor(attemptId: string): PersonaRow[] {
    const rows = this.raw.prepare("select * from personas where attempt_id = ? order by id").all(attemptId) as Row[];
    return rows.map((r) => ({ ...(r as unknown as PersonaRow), items: parse<unknown[]>(r.items, []) }));
  }
  /** Every blob hash any recorded persona refers to: the only blobs the board may serve. */
  personaReferences(hash: string): boolean {
    const r = this.raw.prepare("select 1 from personas where instr(items, ?) > 0 limit 1").get(hash);
    return !!r;
  }

  // ---- candidates ----
  private candidate(r: Row): Candidate {
    return {
      id: String(r.id),
      attempt_ids: parse<string[]>(r.attempt_ids, []),
      target: String(r.target),
      base_commit: String(r.base_commit),
      branch: String(r.branch),
      worktree: String(r.worktree),
      commit: (r.commit_sha as string | null) ?? null,
      state: r.state as Candidate["state"],
      check_command: (r.check_command as string | null) ?? null,
      check: parse<Record<string, unknown> | null>(r.check_result, null),
      detail: (r.detail as string | null) ?? null,
      created_at: String(r.created_at),
    };
  }
  insertCandidate(c: Pick<Candidate, "id" | "attempt_ids" | "target" | "base_commit" | "branch" | "worktree" | "check_command">) {
    this.raw
      .prepare("insert into candidates (id, attempt_ids, target, base_commit, branch, worktree, state, check_command, created_at) values (?,?,?,?,?,?,?,?,?)")
      .run(c.id, JSON.stringify(c.attempt_ids), c.target, c.base_commit, c.branch, c.worktree, "building", c.check_command, now());
  }
  updateCandidate(id: string, patch: { state?: Candidate["state"]; commit?: string | null; check?: unknown; detail?: string | null }) {
    if (patch.state !== undefined) this.raw.prepare("update candidates set state = ? where id = ?").run(patch.state, id);
    if (patch.commit !== undefined) this.raw.prepare("update candidates set commit_sha = ? where id = ?").run(patch.commit, id);
    if (patch.check !== undefined) this.raw.prepare("update candidates set check_result = ? where id = ?").run(JSON.stringify(patch.check), id);
    if (patch.detail !== undefined) this.raw.prepare("update candidates set detail = ? where id = ?").run(patch.detail, id);
  }
  getCandidate(id: string): Candidate | undefined {
    const r = this.raw.prepare("select * from candidates where id = ?").get(id) as Row | undefined;
    return r ? this.candidate(r) : undefined;
  }
  listCandidates(): Candidate[] {
    return (this.raw.prepare("select * from candidates order by created_at desc").all() as Row[]).map((r) => this.candidate(r));
  }
}
