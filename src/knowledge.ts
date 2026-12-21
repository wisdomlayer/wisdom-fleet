// What the fleet has learned, in two files the developer can read and edit:
//
//   .fleet/policies.md  the developer's standing decisions. The lead saves them (save_policy).
//   .fleet/memory.md    facts about the project that workers found out. Workers add them (remember).
//
// Every entry is one bullet with its source under it, so anyone can open the conversation it came from:
//
//   - Don't add a dependency. Ask first.
//     Why: keep the install small.
//     From: 175e51c4 t12, t13, t17 (2026-12-21)
//
//   - The tests need TZ=UTC or the date checks fail.
//     Learned: 7e1f2a3b t2 (tester, task t4a98a002)
//     Instructed by: lead 175e51c4 t14
//
// A source is a Wisdom session and its turns: `wisdom open t12 --capture 175e51c4`. The fleet writes
// the source lines itself; an agent never supplies a session. Only the entry being changed is
// rewritten: headings, comments and entries written by hand stay as they are.

import fs from "node:fs";
import path from "node:path";
import { parseGlance, readWhole } from "./wisdom.ts";

export const POLICIES_FILE = ".fleet/policies.md";
export const MEMORY_FILE = ".fleet/memory.md";

const MAX_ENTRY = 500;
const HEADERS: Record<string, string> = {
  [POLICIES_FILE]: "# Policies\n\nThe developer's standing decisions. Every agent reads this file. Edit it freely.\n\n",
  [MEMORY_FILE]: "# Memory\n\nWhat workers learned about this project. Every agent reads this file. Edit it freely.\n\n",
};

export type Entry = {
  text: string;
  why: string | null;
  /** Source lines as written: "From: …", "Learned: …", "Instructed by: …". */
  sources: string[];
  /** The entry's lines in the file: first, and one past the last. */
  start: number;
  end: number;
};

const FIELD = /^(Why|From|Learned|Instructed by):\s*(.*)$/;

function read(repo: string, file: string): string {
  try {
    return fs.readFileSync(path.join(repo, file), "utf8").replace(/\r\n/g, "\n");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw e;
  }
}

function write(repo: string, file: string, lines: string[]) {
  const full = path.join(repo, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, `${lines.join("\n").replace(/\n+$/, "")}\n`);
}

/** Entries are top-level bullets; the indented lines under a bullet belong to it. */
export function parseEntries(body: string): Entry[] {
  const out: Entry[] = [];
  let cur: Entry | null = null;
  body.split("\n").forEach((line, i) => {
    const bullet = /^[-*]\s+(.*\S)\s*$/.exec(line);
    if (bullet) {
      out.push((cur = { text: bullet[1], why: null, sources: [], start: i, end: i + 1 }));
    } else if (cur && /^\s+\S/.test(line)) {
      const t = line.trim();
      const f = FIELD.exec(t);
      if (!f) {
        if (cur.sources.length) cur.sources.push(t);
        else if (cur.why !== null) cur.why += ` ${t}`;
        else cur.text += ` ${t}`;
      } else if (f[1] === "Why") cur.why = f[2];
      else cur.sources.push(t);
      cur.end = i + 1;
    } else cur = null;
  });
  return out;
}

export const policies = (repo: string) => parseEntries(read(repo, POLICIES_FILE));
export const memories = (repo: string) => parseEntries(read(repo, MEMORY_FILE));

/** One line, so text from an agent can never write a source line or a second entry. */
function oneLine(text: string, what: string): string {
  const t = text.replace(/\s+/g, " ").replace(/^[-*]\s+/, "").trim();
  if (!t) throw new Error(`${what} is empty`);
  if (t.length > MAX_ENTRY) throw new Error(`${what} is too long (${t.length} characters, at most ${MAX_ENTRY}): keep one entry to one point`);
  return t;
}

const key = (s: string) => s.toLowerCase().replace(/\s+/g, " ").replace(/[.\s]+$/, "").trim();

/** The one entry whose text is, or contains, `text`. */
function find(entries: Entry[], text: string, what: string): Entry {
  const k = key(text);
  if (!k) throw new Error(`which ${what}? Give its text`);
  const exact = entries.filter((e) => key(e.text) === k);
  const hits = exact.length ? exact : entries.filter((e) => key(e.text).includes(k));
  if (hits.length === 1) return hits[0];
  const list = (hits.length ? hits : entries).map((e) => `- ${e.text}`).join("\n");
  throw new Error(hits.length ? `"${text}" matches ${hits.length} entries; give more of the text:\n${list}` : `no ${what} matches "${text}"${list ? `. There are:\n${list}` : ""}`);
}

/** Replaces `old` with the new entry, or adds it at the end. */
function put(repo: string, file: string, entry: string[], old?: Entry) {
  const body = read(repo, file) || HEADERS[file];
  const lines = body.replace(/\n+$/, "").split("\n");
  if (old) lines.splice(old.start, old.end - old.start, ...entry);
  else {
    // After a heading or a paragraph, a blank line; entries follow each other directly.
    const last = parseEntries(lines.join("\n")).at(-1);
    if (last?.end !== lines.length) lines.push("");
    lines.push(...entry);
  }
  write(repo, file, lines);
}

/** Saves a policy. With `replaces` it rewrites that one and keeps its earlier sources. */
export function savePolicy(repo: string, p: { rule: string; why?: string; source: string; replaces?: string }): { text: string; replaced: string | null } {
  const text = oneLine(p.rule, "the rule");
  const all = policies(repo);
  const old = p.replaces?.trim() ? find(all, p.replaces, "policy") : all.find((e) => key(e.text) === key(text));
  if (old && all.some((e) => e !== old && key(e.text) === key(text))) throw new Error(`another policy already says: ${text}`);
  const why = p.why?.trim() ? oneLine(p.why, "why") : old?.why;
  const source = `From: ${p.source}`;
  const sources = [...(old?.sources ?? []).filter((s) => s !== source), source];
  put(repo, POLICIES_FILE, [`- ${text}`, ...(why ? [`  Why: ${why}`] : []), ...sources.map((s) => `  ${s}`)], old);
  return { text, replaced: old ? old.text : null };
}

/** Adds a memory. One that is already there keeps its first source. */
export function addMemory(repo: string, m: { text: string; learned: string; instructedBy: string }): { text: string; added: boolean } {
  const text = oneLine(m.text, "the memory");
  if (memories(repo).some((e) => key(e.text) === key(text))) return { text, added: false };
  put(repo, MEMORY_FILE, [`- ${text}`, `  Learned: ${m.learned}`, `  Instructed by: ${m.instructedBy}`]);
  return { text, added: true };
}

/** Removes one policy or memory. Without `kind`, looks in both files. */
export function forget(repo: string, text: string, kind?: "policy" | "memory"): { kind: "policy" | "memory"; entry: Entry } {
  const all = [
    ...(kind === "memory" ? [] : policies(repo).map((e) => ({ kind: "policy" as const, file: POLICIES_FILE, e }))),
    ...(kind === "policy" ? [] : memories(repo).map((e) => ({ kind: "memory" as const, file: MEMORY_FILE, e }))),
  ];
  const entry = find(all.map((x) => x.e), text, kind ?? "policy or memory");
  const hit = all.find((x) => x.e === entry)!;
  const lines = read(repo, hit.file).split("\n");
  lines.splice(entry.start, entry.end - entry.start);
  write(repo, hit.file, lines);
  return { kind: hit.kind, entry };
}

/** Both files as an agent reads them in its instructions: the rules and facts, without their sources. */
export function knowledgeText(repo: string): string {
  const list = (es: Entry[]) => es.map((e) => `- ${e.text}${e.why ? ` (Why: ${e.why})` : ""}`).join("\n");
  const p = policies(repo);
  const m = memories(repo);
  return [
    p.length ? `Policies (the developer's standing decisions; follow them):\n${list(p)}` : "",
    m.length ? `Memory (what workers learned about this project; check a fact that looks out of date):\n${list(m)}` : "",
  ].filter(Boolean).join("\n\n");
}

// ------------------------------------------------------------------ sources

/**
 * A session's short name, as `wisdom glance` takes it. Codex's ids (UUID v7) start with the time, so
 * sessions started within a minute share their first 8 characters: those keep 18.
 */
export function shortSession(id: string): string {
  return id.slice(0, id[14] === "7" ? 18 : 8);
}

/** A session's turns as Wisdom has them, or null when it has no recording (or cannot be read). */
export async function recordedTurns(repo: string, sessionId: string): Promise<{ n: number; input: string }[] | null> {
  if (sessionId.startsWith("pending-")) return null;
  const r = await readWhole(repo, ["glance", sessionId]);
  if (!r.ok) return null;
  const g = parseGlance(r.text);
  return g.turnNumbers.length ? g.turnNumbers.map((n) => ({ n, input: g.turnInputs.get(n) ?? "" })) : null;
}

/** Checks the turns an agent cites against the recording and writes them as "175e51c4 t12, t13 (2026-12-21)". */
export function cite(sessionId: string, turns: string[], recorded: { n: number }[] | null, date = new Date()): string {
  if (!recorded) throw new Error(`Wisdom has no recording of this session (${sessionId}), so the policy cannot cite it. Tell the developer; they can write the policy into ${POLICIES_FILE} themselves.`);
  const ns = [...new Set(turns.map((t) => {
    const m = /^t(\d+)$/.exec(t.trim());
    if (!m) throw new Error(`"${t}" is not a turn: give turns like "t12"`);
    return Number(m[1]);
  }))].sort((a, b) => a - b);
  if (!ns.length) throw new Error("cite every turn where this was discussed");
  const missing = ns.filter((n) => !recorded.some((r) => r.n === n));
  if (missing.length) throw new Error(`this session has no ${missing.map((n) => `t${n}`).join(", ")} (it has t${recorded[0].n} to t${recorded.at(-1)!.n}): see my_turns`);
  return `${shortSession(sessionId)} ${ns.map((n) => `t${n}`).join(", ")} (${date.toISOString().slice(0, 10)})`;
}
