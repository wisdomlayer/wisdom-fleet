import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeFleet, makeRepo, sh, tmpDir } from "./helpers.ts";
import type { Fleet } from "../src/fleet.ts";
import { addMemory, savePolicy } from "../src/knowledge.ts";
import { leadTool } from "../src/lead.ts";
import { choosePurge, forgetPurged, KEEP_DAYS, parseSessions, sessionsView, type SessionView } from "../src/sessions.ts";

// A stand-in Wisdom whose sessions are the lines of a file: "<id> <status> <last active day>".
const dir = tmpDir("wisdom");
const list = path.join(dir, "list");
fs.writeFileSync(path.join(dir, "wisdom.mjs"), `import fs from "node:fs";
const s = fs.readFileSync(${JSON.stringify(list)}, "utf8").trim().split("\\n").map((l) => l.split(" "));
if (process.argv[2] === "glance") {
  console.log("sessions · " + s.length + ", newest first · version 9\\n");
  for (const [id, st] of s) console.log(id + "  codex  " + st + "  2026-01-01 04:00Z  3 turns  C:/some place/repo");
  console.log("\\nshared with you · 1 share, read-only\\n\\nfaffec72  codex  2026-12-18 16:43Z  22 turns  session 01a28a08-c60a-7232-86e3-4f63530ddd62  from x\\n\\ncomplete · 9 lines");
} else {
  for (const [id, st, day] of s) if (st !== "recording") console.log("  " + id + "  codex, 3 turns, last active " + day + ", 316 B");
  console.log("  (1 session still recording, left out)\\n4 sessions, 1 KB: would go from this machine for good.");
}
`);
process.env.FLEET_WISDOM_CLI = path.join(dir, "wisdom.mjs");

const id = (n: number) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
const NOW = Date.parse("2026-12-29T12:00:00Z");
const OLD = "2026-11-01";
const record = (rows: [string, string?, string?][]) => fs.writeFileSync(list, rows.map(([i, st = "closed", day = OLD]) => `${i} ${st} ${day}`).join("\n"));

function add(f: Fleet, task: string, attempt: string, session: string, o: { status?: "active" | "landed" | "archived"; role?: "lead" | "worker"; worktree?: string } = {}) {
  if (!f.db.getTask(task)) f.db.insertTask({ id: task, title: `${task} title`, prompt: "x", criteria: [], base_ref: "main", base_commit: "x", status: o.status ?? "archived", harness: "claude", role: o.role ?? "worker", model: null, created_by: "lead" });
  f.db.insertAttempt({ id: attempt, task_id: task, n: f.db.attemptsFor(task).length + 1, worktree: o.worktree ?? `w-${attempt}`, branch: "b", session_id: session, state: "superseded", harness: "claude" });
  f.db.updateTask(task, { current_attempt: attempt });
}
const kept = (v: SessionView[]) => Object.fromEntries(v.map((s) => [s.id[0], s.keptBy.join(" | ")]));

test("reads Wisdom's lists, and leaves out what teammates shared", () => {
  record([[id(1)], [id(2), "recording"]]);
  const glance = `sessions · 2\n\n${id(1)}  claude-code  closed  2026-12-29 04:00Z  1 turn  c:\\a b\\c\nfaffec72  codex  2026-12-18 16:43Z  22 turns  session ${id(3)}  from x\n`;
  assert.deepEqual(parseSessions(glance, `  ${id(1)}  claude-code, 1 turn, last active 2026-12-28, 1.2 MB\n`), [{ id: id(1), harness: "claude-code", recording: false, turns: 1, lastActive: "2026-12-28", size: "1.2 MB" }]);
});

test("a session is kept by what cites it, its landing, its unfinished task, recent use, or being someone else's", async () => {
  const repo = makeRepo({ "a.txt": "a\n", ".claude/skills/house/SKILL.md": `# House\nFrom: ${id(3).slice(0, 8)} t2\nSee 44444444 for fun.\n` });
  const f = makeFleet(repo);
  for (let n = 1; n <= 4; n++) add(f, `t${n}`, `a${n}`, id(n));
  savePolicy(repo, { rule: "Ask first.", source: "11111111 t1, t2 (2026-11-01)" });
  addMemory(repo, { text: "Needs TZ=UTC.", learned: "22222222 t2 (tester, task t4444444)", instructedBy: "lead 77777777 t3" });
  add(f, "t5", "a5", id(5), { status: "active" });
  add(f, "lead", "a6", id(6), { role: "lead", status: "active" });
  add(f, "lead", "a7", id(7), { role: "lead" });
  add(f, "t9", "a9", id(9));
  record([[id(1)], [id(2)], [id(3)], [id(4)], [id(5)], [id(6)], [id(7)], [id(8)], [id(9), "closed", "2026-12-16"]]);
  const all = await sessionsView(f, NOW);
  assert.deepEqual(kept(all), {
    1: "policy: Ask first.", 2: "memory: Needs TZ=UTC.", 3: "skill: house", 4: "",
    5: "unfinished task: t5 title", 6: "", 7: "memory: Needs TZ=UTC. | the current lead", 8: "not started by the fleet",
    9: `active in the last ${KEEP_DAYS} days`,
  });
  assert.deepEqual(choosePurge(all, []).map((s) => s.id), [id(4), id(6)]);
  assert.deepEqual(choosePurge(all, ["44444444"]).map((s) => s.id), [id(4)]);
  assert.throws(() => choosePurge(all, ["44444444", "11111111"]), /still needed.*policy: Ask first/);
  for (const bad of ["4444", "abcdefab", "lead"]) assert.throws(() => choosePurge(all, [bad]), /no recorded session/);
  // The rule goes; its session becomes a candidate and nothing more.
  fs.writeFileSync(path.join(repo, ".fleet/policies.md"), "# Policies\n");
  assert.equal(kept(await sessionsView(f, NOW))[1], "");
  assert.match(await leadTool(f, "a7", "list_sessions", {}), /Kept \(\d\):[^]*kept by the current lead[^]*the developer can delete them with fleet purge:[^]*44444444/);
});

test("the sessions behind landed code are kept: by the fleet's landing, and by a merge done by hand", async () => {
  const repo = makeRepo({ "a.txt": "a\n" });
  const f = makeFleet(repo);
  add(f, "t1", "a1", id(1), { status: "landed", worktree: "other" }); // thrown away by a fresh retry
  add(f, "t1", "a2", id(2), { worktree: "same" });
  add(f, "t1", "a3", id(3), { worktree: "same" });
  add(f, "t4", "a4", id(4));
  add(f, "t5", "a5", id(5));
  f.db.insertCandidate({ id: "c1", attempt_ids: ["a3"], target: "main", base_commit: "x", branch: "b", worktree: "w", check_command: null });
  record([[id(1)], [id(2)], [id(3)], [id(4)], [id(5)]]);
  assert.equal(kept(await sessionsView(f, NOW))[3], "", "a candidate that did not land keeps nothing");
  f.db.updateCandidate("c1", { state: "landed" });
  sh(repo, "commit", "--allow-empty", "-m", `Work\n\nWisdom Fleet task t4, attempt 1.\nWisdom session: ${id(8)}, ${id(4)}`);
  assert.deepEqual(kept(await sessionsView(f, NOW)), { 1: "", 2: "landed: t1 title", 3: "landed: t1 title", 4: "landed: t4 title", 5: "" });
});

test("a short id that fits several sessions keeps them all, and one still recording is never offered", async () => {
  const repo = makeRepo({ "a.txt": "a\n" });
  const f = makeFleet(repo);
  const [x, y] = ["01a297e6-c56b-7d53-b87e-6f3a852d21bd", "01a297e6-ffff-7d53-b87e-6f3a852d21bd"];
  add(f, "t1", "a1", x);
  add(f, "t2", "a2", y);
  add(f, "t3", "a3", id(3));
  savePolicy(repo, { rule: "By hand.", source: "01a297e6 t1" });
  record([[x], [y], [id(3), "recording"]]);
  assert.deepEqual((await sessionsView(f, NOW)).map((s) => s.keptBy), [["policy: By hand."], ["policy: By hand."], ["still recording"]]);
  savePolicy(repo, { rule: "By the fleet.", source: "01a297e6-c56b-7d53 t1", replaces: "By hand" });
  fs.writeFileSync(path.join(repo, ".fleet/policies.md"), "- By the fleet.\n  From: 01a297e6-c56b-7d53 t1\n");
  assert.deepEqual((await sessionsView(f, NOW)).map((s) => s.keptBy.length), [1, 0, 1]);
});

test("after a purge only the intents of sessions that are really gone are dropped", async () => {
  const f = makeFleet(makeRepo({ "a.txt": "a\n" }));
  for (const n of [1, 2]) {
    add(f, `t${n}`, `a${n}`, id(n));
    f.db.saveIntent({ session_id: id(n), attempt_id: `a${n}`, body: null, upto_turn: 1, covers_event_at: "x", model: "m", unmentioned: [], error: null, edited_by: null, created_at: "x" });
  }
  record([[id(2)]]);
  assert.deepEqual(await forgetPurged(f, [id(1), id(2), id(9)]), [id(1)]);
  assert.ok(!f.db.getIntent(id(1)) && f.db.getIntent(id(2)));
});
