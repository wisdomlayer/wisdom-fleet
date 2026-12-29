import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeFleet, makeRepo, sh } from "./helpers.ts";
import { approveCandidate, buildCandidate, previewCleanup, removeTask } from "../src/land.ts";
import * as g from "../src/git.ts";
import type { Fleet } from "../src/fleet.ts";

/** Creates a task and an attempt with a real worktree, without launching an agent. */
async function attemptWith(fleet: Fleet, title: string, edit: (dir: string) => void) {
  const task = await fleet.createTask({ prompt: title, start: false });
  const n = 1;
  const id = `a${task.id.slice(1)}`;
  const branch = `fleet/${task.id}-${n}`;
  const worktree = path.join(fleet.paths.worktrees, `${task.id}-${n}`);
  await g.createWorktree(fleet.repo, worktree, branch, task.base_commit);
  fleet.db.insertAttempt({ id, task_id: task.id, n, worktree, branch, session_id: crypto.randomUUID(), state: "idle", harness: "claude" });
  fleet.db.updateTask(task.id, { current_attempt: id, status: "active" });
  edit(worktree);
  return { task, attempt: fleet.db.getAttempt(id)! };
}

const CHECK = `node -e "const u=require('./user.js'); const c=require('./consumer.js'); if (c.shout(u.make('ada'))!=='ADA') process.exit(1)"`;
const BASE = {
  "user.js": "exports.make = (n) => ({ name: n });\n",
  "consumer.js": "exports.shout = (u) => u.name.toUpperCase();\n",
};

test("two changes that pass alone but break together fail on the candidate; the target is untouched", async () => {
  const repo = makeRepo(BASE);
  const fleet = makeFleet(repo);
  const before = sh(repo, "rev-parse", "main");
  // A renames the field; B adds a consumer of the old field. Git sees no conflict.
  const a = await attemptWith(fleet, "rename name to displayName", (d) => fs.writeFileSync(path.join(d, "user.js"), "exports.make = (n) => ({ displayName: n });\n"));
  const b = await attemptWith(fleet, "add a greeting", (d) => fs.writeFileSync(path.join(d, "greet.js"), "exports.greet = (u) => 'hi ' + u.name;\n"));

  const cand = await buildCandidate(fleet, [a.task.id, b.task.id], { check: CHECK });
  assert.equal(cand.state, "failed");
  assert.equal(sh(repo, "rev-parse", "main"), before, "target must not move");
  await assert.rejects(approveCandidate(fleet, cand.id), /failed/);

  // Fix the consumer in A's worktree, rebuild, and land exactly the tested commit.
  fs.writeFileSync(path.join(a.attempt.worktree, "consumer.js"), "exports.shout = (u) => u.displayName.toUpperCase();\n");
  const fixed = await buildCandidate(fleet, [a.task.id, b.task.id], { check: CHECK });
  assert.equal(fixed.state, "passed", JSON.stringify(fixed.check));
  const landed = await approveCandidate(fleet, fixed.id);
  assert.equal(landed.state, "landed");
  assert.equal(sh(repo, "rev-parse", "main"), fixed.commit);
  assert.equal(fleet.db.getTask(a.task.id)!.status, "landed");
});

test("a candidate is not landed if the target moved after it was built", async () => {
  const repo = makeRepo(BASE);
  const fleet = makeFleet(repo);
  const a = await attemptWith(fleet, "tweak", (d) => fs.writeFileSync(path.join(d, "x.txt"), "x\n"));
  const cand = await buildCandidate(fleet, [a.task.id], { check: null });
  assert.equal(cand.state, "unchecked");
  await assert.rejects(approveCandidate(fleet, cand.id), /not checked/);
  fs.writeFileSync(path.join(repo, "other.txt"), "someone else\n");
  sh(repo, "add", "-A");
  sh(repo, "commit", "-qm", "moved");
  await assert.rejects(approveCandidate(fleet, cand.id, { allowUnchecked: true }), /moved/);
  assert.equal(fleet.db.getCandidate(cand.id)!.state, "stale");
});

test("conflicting attempts produce a conflict candidate and leave both branches intact", async () => {
  const repo = makeRepo(BASE);
  const fleet = makeFleet(repo);
  const a = await attemptWith(fleet, "A", (d) => fs.writeFileSync(path.join(d, "user.js"), "exports.make = (n) => ({ a: n });\n"));
  const b = await attemptWith(fleet, "B", (d) => fs.writeFileSync(path.join(d, "user.js"), "exports.make = (n) => ({ b: n });\n"));
  const cand = await buildCandidate(fleet, [a.task.id, b.task.id], { check: null });
  assert.equal(cand.state, "conflict");
  assert.match(cand.detail ?? "", /user\.js/);
  assert.match(fs.readFileSync(path.join(a.attempt.worktree, "user.js"), "utf8"), /a: n/);
  assert.match(fs.readFileSync(path.join(b.attempt.worktree, "user.js"), "utf8"), /b: n/);
});

test("removal lists what would be lost and refuses without force", async () => {
  const repo = makeRepo({ ...BASE, ".gitignore": ".env\n" });
  const fleet = makeFleet(repo);
  const a = await attemptWith(fleet, "wip", (d) => {
    fs.writeFileSync(path.join(d, "fix.js"), "uncommitted\n");
    fs.writeFileSync(path.join(d, ".env"), "SECRET=1\n");
  });
  const preview = await previewCleanup(fleet, a.task.id);
  assert.equal(preview[0].safe, false);
  assert.ok(preview[0].uncommitted.some((f) => f.includes("fix.js")));
  assert.ok(preview[0].ignored.includes(".env"));
  const r = await removeTask(fleet, a.task.id);
  assert.equal(r.removed, false);
  assert.ok(fs.existsSync(path.join(a.attempt.worktree, "fix.js")), "nothing deleted");
});

test("full diff includes new, modified and committed changes against the base", async () => {
  const repo = makeRepo(BASE);
  const fleet = makeFleet(repo);
  const a = await attemptWith(fleet, "diff", (d) => {
    fs.writeFileSync(path.join(d, "new.txt"), "new\n");
    fs.writeFileSync(path.join(d, "user.js"), "changed\n");
  });
  const d = await fleet.diff(a.task.id);
  assert.deepEqual(d.files.map((f) => f.path).sort(), ["new.txt", "user.js"]);
  assert.match(d.patch, /\+new/);
  assert.equal((await g.statusEntries(a.attempt.worktree)).length, 2, "the attempt's own index is untouched");
});

test("inbox: duplicate requests dedupe, answers apply once, and a superseded attempt cannot be answered", async () => {
  const repo = makeRepo(BASE);
  const fleet = makeFleet(repo);
  const a = await attemptWith(fleet, "ask", () => {});
  const r1 = fleet.onHook(a.attempt.id, { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "rm x" }, tool_use_id: "tu1" });
  const r2 = fleet.onHook(a.attempt.id, { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "rm x" }, tool_use_id: "tu1" });
  assert.equal(r1.interaction, r2.interaction);
  assert.equal(fleet.board().tasks.find((t) => t.id === a.task.id)!.group, "needs_you");

  // Workers are headless: the developer answers through the lead, never directly.
  assert.throws(() => fleet.answer(r1.interaction!, { allow: true }), (e: any) => e.status === 403);
  const waiting = fleet.waitFor(r1.interaction!, 5000);
  fleet.answer(r1.interaction!, { allow: true }, "lead");
  assert.equal((await waiting)!.state, "resolved");
  assert.throws(() => fleet.answer(r1.interaction!, { allow: false }, "lead"), /already resolved/);

  const r3 = fleet.onHook(a.attempt.id, { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "tu2" });
  fleet.db.updateAttempt(a.attempt.id, { state: "superseded" });
  assert.throws(() => fleet.answer(r3.interaction!, { allow: true }, "lead"), /no longer running/);
});

test("the developer talks only to the lead: no messages, answers or keystrokes to a worker", async () => {
  const repo = makeRepo(BASE);
  const fleet = makeFleet(repo);
  const a = await attemptWith(fleet, "policy", () => {});
  const is403 = (e: any) => e.status === 403;
  assert.throws(() => fleet.sendMessage(a.task.id, "do it differently"), is403);
  assert.throws(() => fleet.typeRaw(a.attempt.id, "y\r"), is403);
  fleet.sendMessage(a.task.id, "from the lead", "lead");
  assert.equal(fleet.db.messagesFor(a.attempt.id).length, 1);
});

test("a hook confirms a typed message only when Claude actually submitted the same text", async () => {
  const repo = makeRepo(BASE);
  const fleet = makeFleet(repo);
  const a = await attemptWith(fleet, "msg", () => {});
  const m = fleet.db.insertMessage(a.attempt.id, "Please add tests\nfor the reset flow");
  fleet.db.updateMessage(m.id, "sent");
  fleet.onHook(a.attempt.id, { hook_event_name: "UserPromptSubmit", prompt: "something else" });
  assert.equal(fleet.db.messagesFor(a.attempt.id)[0].state, "sent");
  fleet.onHook(a.attempt.id, { hook_event_name: "UserPromptSubmit", prompt: "Please add tests\r\nfor the reset flow" });
  assert.equal(fleet.db.messagesFor(a.attempt.id)[0].state, "accepted");
  assert.equal(fleet.db.getAttempt(a.attempt.id)!.state, "working");
  // Headless: Stop is the end of the agent's answer, but the turn ends when the process exits.
  fleet.onHook(a.attempt.id, { hook_event_name: "Stop" });
  assert.equal(fleet.db.getAttempt(a.attempt.id)!.state, "working");
});

test("a headless turn's end: a finished turn confirms its message, a failed one leaves it unconfirmed", async () => {
  const repo = makeRepo(BASE);
  const fleet = makeFleet(repo);
  const a = await attemptWith(fleet, "turns", () => {});
  const dir = path.dirname(fleet.streamFile(a.attempt.id));
  fs.mkdirSync(dir, { recursive: true });
  const turn = (n: number, ...events: object[]) =>
    fs.appendFileSync(fleet.streamFile(a.attempt.id), [{ type: "fleet.turn", n, at: new Date().toISOString(), from: "lead", prompt: "x" }, ...events].map((e) => JSON.stringify(e)).join("\n") + "\n");

  const m1 = fleet.db.insertMessage(a.attempt.id, "first");
  fleet.db.updateMessage(m1.id, "sent");
  fleet.db.updateAttempt(a.attempt.id, { state: "working" });
  turn(1, { type: "assistant", message: { content: [{ type: "text", text: "done" }] } }, { type: "result", subtype: "success", is_error: false, result: "done" });
  (fleet as any).onTurnExit(a.attempt.id, 0);
  assert.equal(fleet.db.messagesFor(a.attempt.id)[0].state, "accepted");
  assert.equal(fleet.db.getAttempt(a.attempt.id)!.state, "idle");
  assert.equal(fleet.db.getAttempt(a.attempt.id)!.last_activity, "turn finished");

  const m2 = fleet.db.insertMessage(a.attempt.id, "second");
  fleet.db.updateMessage(m2.id, "sent");
  fleet.db.updateAttempt(a.attempt.id, { state: "working" });
  turn(2); // the process died before the harness wrote anything
  (fleet as any).onTurnExit(a.attempt.id, 1);
  assert.equal(fleet.db.messagesFor(a.attempt.id).find((m) => m.id === m2.id)!.state, "uncertain");
  assert.match(fleet.db.getAttempt(a.attempt.id)!.last_activity ?? "", /turn failed: exit code 1/);
});

test("the scheduler never runs more than maxParallel and explains why a task waits", async () => {
  const repo = makeRepo(BASE);
  const fleet = makeFleet(repo);
  fleet.db.setSetting("maxParallel", "1");
  const { attempt } = await attemptWith(fleet, "running one", () => {});
  fleet.db.updateAttempt(attempt.id, { state: "working" });
  const waiting = await fleet.createTask({ prompt: "second" });
  await fleet.schedule();
  const t = fleet.db.getTask(waiting.id)!;
  assert.equal(t.status, "queued");
  assert.match(fleet.queuedReason(t) ?? "", /1 of 1 running/);
});

test("a held task is never picked up by the scheduler and shows as held", async () => {
  const repo = makeRepo(BASE);
  const fleet = makeFleet(repo);
  const held = await fleet.createTask({ prompt: "later", start: false });
  await fleet.schedule();
  assert.equal(fleet.db.getTask(held.id)!.current_attempt, null);
  assert.equal(fleet.board().tasks.find((t) => t.id === held.id)!.group, "held");
});
