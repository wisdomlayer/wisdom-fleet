import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeFleet, makeRepo, tmpDir } from "./helpers.ts";
import { condenseTurn, intentErrors, unmentioned, type IntentBody } from "../src/intents.ts";
import { leadTool } from "../src/lead.ts";
import type { Fleet } from "../src/fleet.ts";

const LEAD = "175e51c4-0000-4000-8000-000000000001";
const OLD = "7e1f2a3b-0000-4000-8000-000000000002";
const NEW = "8a8a8a8a-0000-4000-8000-000000000003";

// A stand-in Wisdom. How many turns the old session has is read from a file, so a test can add one.
const dir = tmpDir("wisdom");
const count = path.join(dir, "n");
fs.writeFileSync(path.join(dir, "wisdom.mjs"), `import fs from "node:fs";
const a = process.argv.slice(2), n = Number(fs.readFileSync(${JSON.stringify(count)}, "utf8"));
const id = a[0] === "glance" ? a[1] : a[3];
if (id !== "${OLD}") { console.error("no such session"); process.exit(1); }
if (a[0] === "glance") {
  console.log("session " + id + " · claude-code · closed · version 1\\n");
  for (let i = 1; i <= n; i++) console.log("t" + i + "  in  said " + i + "\\n    1 tool call\\n");
} else console.log(a[1] + " · session x · version 1\\nin\\n    said\\n\\nc1  Bash · ok · 1 ms\\n    input     {\\"command\\":\\"ls\\"}\\nreply     done " + a[1]);
console.log("complete");
`);
process.env.FLEET_WISDOM_CLI = path.join(dir, "wisdom.mjs");
const setTurns = (n: number) => fs.writeFileSync(count, String(n));

const body = (over: Partial<IntentBody> = {}): IntentBody => ({
  goal: { text: "Fix the login.", turns: ["t1"] },
  outcome: { text: "Fixed.", turns: ["t2/c1"] },
  read: [{ text: "The cause.", turns: ["t2"] }],
  skip: [],
  open: [],
  ...over,
});
const ago = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

/** A lead, a finished worker with a recorded session, and a second worker. */
function setup(quietHours = 6): Fleet {
  setTurns(3);
  const repo = makeRepo({ "a.txt": "a\n" });
  const fleet = makeFleet(repo);
  const add = (task: string, attempt: string, session: string, role: "lead" | "worker", at: string) => {
    fleet.db.insertTask({ id: task, title: `${task} title`, prompt: "x", criteria: [], base_ref: "main", base_commit: "x", status: "active", harness: "claude", role, model: null, created_by: "lead" });
    fleet.db.insertAttempt({ id: attempt, task_id: task, n: 1, worktree: repo, branch: "b", session_id: session, state: "idle", harness: "claude" });
    fleet.db.updateTask(task, { current_attempt: attempt });
    fleet.db.updateAttempt(attempt, { last_event_at: at });
  };
  add("lead", "alead", LEAD, "lead", ago(0));
  add("told", "aold", OLD, "worker", ago(quietHours));
  add("tnew", "anew", NEW, "worker", ago(0));
  fleet.intents.writer = async () => body();
  return fleet;
}

test("citations are checked: turns, calls and runs of turns", () => {
  const has = new Map([[1, new Set<string>()], [2, new Set(["c1"])], [3, new Set<string>()]]);
  assert.deepEqual(intentErrors(body({ skip: [{ text: "x", turns: ["t1-t3", "t1-2"] }] }), has), []);
  const errs = intentErrors(body({ goal: { text: "g", turns: [] }, read: [{ text: "r", turns: ["t9", "t1/c1", "t3-t1", "turn 2"] }] }), has).join("\n");
  for (const s of ["goal cites no turn", "no turn t9", "t1 has no call c1", "no such run", "not a position"]) assert.ok(errs.includes(s), s);
  assert.match(intentErrors({ goal: "x" }, has).join("\n"), /goal must have text[^]*read must be a list/);
  assert.deepEqual(unmentioned(body(), has), [3]);
});

test("a long turn is cut in the middle and its patches are only listed", () => {
  const t = condenseTurn(["start", ...Array.from({ length: 200 }, (_, i) => `line ${i} ${"x".repeat(20)}`), "the end", "p1  a.ts · update · +1 −0", "    + secret"].join("\n"), 1000);
  assert.ok(t.length < 1100);
  assert.match(t, /^start[^]*\(cut\)[^]*the end\np1 {2}a\.ts[^\n]*$/);
});

test("only quiet sessions with something new are due, and 0 hours turns it off", async () => {
  const fleet = setup();
  const due = () => fleet.intents.due().map((a) => a.id);
  assert.deepEqual(due(), ["aold"]);
  fleet.db.updateAttempt("aold", { state: "working" });
  assert.deepEqual(due(), [], "an agent in the middle of a turn is not quiet");
  fleet.db.updateAttempt("aold", { state: "exited", last_event_at: ago(24 * 20) });
  assert.deepEqual(due(), [], "too old to write without being asked");
  fleet.db.updateAttempt("aold", { last_event_at: ago(6) });
  fleet.db.setSetting("intentAfterHours", "0");
  assert.deepEqual(due(), []);
  fleet.db.setSetting("intentAfterHours", "5");
  await fleet.intents.sweep();
  assert.deepEqual(due(), [], "written");
});

test("a session is written again only when it has new turns, and says so until then", async () => {
  const fleet = setup();
  let runs = 0;
  fleet.intents.writer = async () => (runs++, body());
  await fleet.intents.sweep();
  assert.match(await fleet.intents.read("told"), /up to t3[^]*Goal: Fix the login\. \[t1\][^]*Not mentioned above: t3/);
  fleet.db.updateAttempt("aold", { last_event_at: ago(5.5) }); // the agent stopped: an event, but no turn
  await fleet.intents.sweep();
  assert.equal(runs, 1);
  assert.equal(fleet.intents.due().length, 0);
  setTurns(4);
  assert.match(await fleet.intents.read("told"), /OUT OF DATE: 1 newer/);
  fleet.db.updateAttempt("aold", { last_event_at: ago(5.2) });
  await fleet.intents.sweep();
  assert.equal(runs, 2);
  assert.match(await fleet.intents.read("told"), /up to t4/);
});

test("a wrong citation goes back once; a second one is not saved and not retried", async () => {
  const fleet = setup();
  const prompts: string[] = [];
  fleet.intents.writer = async (p) => (prompts.push(p), prompts.length === 1 ? body({ goal: { text: "g", turns: ["t8"] } }) : body());
  await fleet.intents.sweep();
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /no turn t8/);
  assert.ok(fleet.db.getIntent(OLD)?.body);

  const bad = setup();
  let runs = 0;
  bad.intents.writer = async () => (runs++, body({ goal: { text: "g", turns: ["t8"] } }));
  await bad.intents.sweep();
  await bad.intents.sweep();
  assert.equal(runs, 2);
  assert.match(await bad.intents.read("told"), /last try failed: .*not in the recording/);
});

test("the lead corrects an intent, and the next writer sees the correction", async () => {
  const fleet = setup();
  await assert.rejects(leadTool(fleet, "alead", "write_intent", { session: "told", goal: { text: "x", turns: ["t1"] } }), /no intent to correct/);
  await leadTool(fleet, "alead", "write_intent", { session: "told" });
  await assert.rejects(leadTool(fleet, "alead", "write_intent", { session: "told", goal: { text: "x", turns: ["t9"] } }), /not saved.*t9/);
  const text = await leadTool(fleet, "alead", "write_intent", { session: "7e1f2a3b", goal: { text: "Fix the logout.", turns: ["t1"] } });
  assert.match(text, /corrected by the lead[^]*Fix the logout[^]*Outcome: Fixed/);
  let prompt = "";
  fleet.intents.writer = async (p) => ((prompt = p), body());
  await fleet.intents.write(fleet.intents.attempt("told"));
  assert.match(prompt, /corrected by the lead[^]*Fix the logout/);
});

test("a worker reads every intent, but a whole session only when the lead gave it", async () => {
  const fleet = setup();
  await fleet.intents.sweep();
  assert.match(await fleet.intents.workerTool("anew", "read_intent", {}), /7e1f2a3b \(claude, task told: told title\): Fix the login\.\n2 session\(s\) have none/);
  assert.match(await fleet.intents.workerTool("anew", "read_intent", { session: "7e1f2a3b" }), /Read:\n- The cause\. \[t2\]/);
  await assert.rejects(fleet.intents.workerTool("anew", "read_session", { session: "7e1f2a3b", position: "t2" }), /has not given you[^]*ask_human/);
  await leadTool(fleet, "alead", "message_worker", { task: "tnew", text: "look at it", sessions: ["told"] });
  assert.match(await fleet.intents.workerTool("anew", "read_session", { session: "7e1f2a3b", position: "t2" }), /done t2/);
  await assert.rejects(fleet.intents.workerTool("anew", "read_session", { session: "7e1f2a3b", position: "--all" }), /position is like/);
  await assert.rejects(leadTool(fleet, "alead", "message_worker", { task: "tnew", text: "x", sessions: ["nope1234"] }), /nope1234/);
  await leadTool(fleet, "alead", "create_task", { prompt: "p", sessions: ["told"], start: false });
  assert.deepEqual(fleet.db.listTasks().at(-1)!.sessions, [OLD]);
});
