import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { makeRepo, tmpDir } from "./helpers.ts";
import { afterHandover, contextTokens, parseBudget } from "../src/budget.ts";
import { Db, type Attempt } from "../src/db.ts";
import { parseFactory } from "../src/factory.ts";
import { Fleet } from "../src/fleet.ts";
import { ensureDirs, repoPaths } from "../src/paths.ts";
import { createServer } from "../src/server.ts";

// ------------------------------------------------------------------ reading sizes

test("budgets are written as 120k, 1.5m or a number; 0, off and blank are none", () => {
  assert.deepEqual(["120k", "1.5M", 90000, "0", "off", "", undefined].map(parseBudget), [120000, 1500000, 90000, 0, 0, 0, 0]);
  for (const bad of ["12 k", "-5", "lots"]) assert.throws(() => parseBudget(bad), /number of tokens/);
  const repo = makeRepo({ "a.txt": "a\n" });
  const f = parseFactory(repo, "lead: {budget: 0}\npersonas:\n  a: {summary: s, budget: 90k}\n  b: {summary: s}\n");
  assert.deepEqual([f.lead.budget, f.personas[0].budget, f.personas[1].budget], [0, 90000, undefined]);
  assert.throws(() => parseFactory(repo, "personas:\n  a: {summary: s, budget: big}\n"), /personas\.a\.budget/);
});

test("the context size is the last model call's, not the session's total, and not a subagent's", () => {
  const claude = (n: number, more = {}) => JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 2, cache_read_input_tokens: n, cache_creation_input_tokens: 10, output_tokens: 8 } }, ...more });
  assert.equal(contextTokens("claude", ['cut "usage" line', claude(500), claude(1000), claude(9000, { isSidechain: true }), '{"type":"user"}', claude(-20), '{"half "usage'].join("\n")), 1020);
  const codex = (total: number, last: number) => JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: total }, last_token_usage: { input_tokens: last - 5, output_tokens: 5, total_tokens: last } } } });
  assert.equal(contextTokens("codex", [codex(16000, 16000), codex(33000, 17000), '{"type":"event_msg","payload":{"type":"token_count","info":null}}'].join("\n")), 17000);
  assert.equal(contextTokens("claude", "nothing here"), null);
  assert.equal(afterHandover("[fleet] You take over…\n\nEnd of the handover.\n\n[lead] Go on"), "[lead] Go on");
});

// ------------------------------------------------------------------ whole sessions

// A stand-in Claude Code. A prompt can hold "use N" (each: one tool call after which the context is N tokens).
// It posts the hooks itself, writes a transcript, and keeps its turns where the stand-in Wisdom finds them.
const dir = tmpDir("budget");
fs.writeFileSync(path.join(dir, "claude.mjs"), `import fs from "node:fs"; import path from "node:path";
const a = process.argv, at = (f) => a.includes(f) ? a[a.indexOf(f) + 1] : null;
const id = at("--session-id") ?? at("--resume"), dir = ${JSON.stringify(dir)}, tr = path.join(dir, id + ".jsonl"), rec = path.join(dir, id + ".turns");
const e = process.env, print = a.includes("-p");
const hook = (name, x = {}) => fetch(e.FLEET_URL + "/internal/hooks", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + e.FLEET_TOKEN, "x-fleet-attempt": e.FLEET_ATTEMPT }, body: JSON.stringify({ attempt: e.FLEET_ATTEMPT, event: { hook_event_name: name, session_id: id, transcript_path: tr, ...x } }) }).then((r) => r.text());
const out = (x) => print && console.log(JSON.stringify({ session_id: id, ...x }));
async function turn(prompt) {
  fs.appendFileSync(rec, JSON.stringify(prompt) + "\\n");
  out({ type: "system", subtype: "init" });
  await hook("UserPromptSubmit", { prompt });
  const now = prompt.includes("End of the handover.") ? prompt.split("End of the handover.")[1] : prompt;
  for (const [, n] of ("use 100 " + now).matchAll(/use (\\d+)/g)) {
    fs.appendFileSync(tr, JSON.stringify({ type: "assistant", message: { usage: { input_tokens: Number(n) } } }) + "\\n");
    await hook("PostToolUse", { tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "u" + Math.random() });
    await new Promise((r) => setTimeout(r, Number(n) >= 1300 ? 5000 : 300)); // the model thinks: a cut turn never gets past this
  }
  fs.appendFileSync(rec, JSON.stringify("finished") + "\\n");
  await hook("Stop", { last_assistant_message: "ok" });
  out({ type: "assistant", message: { content: [{ type: "text", text: "ok" }] } });
  out({ type: "result", subtype: "success", is_error: false });
}
await hook("SessionStart");
if (print) { let s = ""; for await (const c of process.stdin) s += c; await turn(s); process.exit(0); }
process.stdin.setRawMode?.(true);
console.log("ready");
let buf = "", busy = Promise.resolve();
process.stdin.on("data", (d) => {
  buf += d;
  if (!buf.endsWith("\\r")) return;
  const text = buf.replace(/\\x1b\\[\\d*~?/g, "").replace(/\\r/g, "\\n").trim(); buf = "";
  if (text) busy = busy.then(() => turn(text)).then(() => console.log("done"));
});
`);
fs.writeFileSync(path.join(dir, "wisdom.mjs"), `import fs from "node:fs";
const a = process.argv.slice(2), id = a[0] === "glance" ? a[1] : a[3], f = ${JSON.stringify(dir)} + "/" + id + ".turns";
if (!fs.existsSync(f)) { console.error("no such session"); process.exit(1); }
const turns = fs.readFileSync(f, "utf8").trim().split("\\n").map((l) => JSON.parse(l)).filter((t) => t !== "finished");
if (a[0] === "glance") {
  console.log("session " + id + " · claude-code · closed · version 1\\n");
  turns.forEach((t, i) => console.log("t" + (i + 1) + "  in  " + t.split("\\n").join("\\n        ") + "\\n    1 tool call\\n"));
} else console.log(a[1] + " · session x · version 1\\nin\\n    " + turns[Number(a[1].slice(1)) - 1].split("\\n").join("\\n    ") + "\\n\\nc1  Bash · ok · 1 ms\\n    input     {\\"command\\":\\"npm test\\"}\\nreply     ok");
console.log("complete");
`);
process.env.CLAUDE_CONFIG_DIR = tmpDir("claude"); // not the developer's own, which every launch would scan
process.env.FLEET_WISDOM_CLI = path.join(dir, "wisdom.mjs");

const closers: (() => void)[] = [];
after(() => closers.forEach((c) => c()));

async function start(settings: Record<string, string>): Promise<Fleet> {
  const port = await new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
  const repo = makeRepo({ "a.txt": "a\n" });
  process.env.FLEET_HOME = tmpDir("home");
  const paths = repoPaths(repo);
  ensureDirs(paths);
  const fleet = new Fleet({ db: new Db(paths.db), paths, url: `http://127.0.0.1:${port}`, token: "t" });
  for (const [k, v] of Object.entries({ claudeBin: path.join(dir, "claude.mjs"), ...settings })) fleet.db.setSetting(k, v);
  fleet.leadSwapQuietMs = 500;
  fleet.intents.writer = async () => ({ goal: { text: "THE GOAL", turns: ["t1"] }, outcome: { text: "Half done.", turns: ["t1"] }, read: [], skip: [], open: [] });
  const server = createServer(fleet, "t");
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  await fleet.recover();
  closers.push(() => {
    for (const a of fleet.db.liveAttempts()) void fleet.stop(a.id);
    server.closeAllConnections();
    server.close();
  });
  return fleet;
}

async function until(what: string, ok: () => unknown, ms = 25_000) {
  for (const end = Date.now() + ms; !ok(); ) {
    if (Date.now() > end) throw new Error(`timed out waiting until ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const turnsOf = (a: Attempt): string[] => {
  const f = path.join(dir, `${a.session_id}.turns`);
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
};
const attempts = (f: Fleet, task: string) => f.db.attemptsFor(task);
const idle = (f: Fleet, task: string, n: number) => () => attempts(f, task).length === n && attempts(f, task)[n - 1].state === "idle" && attempts(f, task)[n - 1].turns > 0;

describe("whole sessions", { concurrency: 3 }, () => {
test("a worker at its budget finishes its turn; its next message starts a new session with the handover", { timeout: 60_000 }, async () => {
  const f = await start({ workerBudget: "1000" });
  const t = await f.createTask({ prompt: "Do it. use 1100", criteria: ["It works"], createdBy: "lead" });
  await until("the first turn ends", idle(f, t.id, 1));
  const [one] = attempts(f, t.id);
  assert.equal(one.context_tokens, 1100);
  assert.equal(turnsOf(one).at(-1), "finished");
  await until("its intent is written at once", () => f.db.getIntent(one.session_id)?.body);
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(attempts(f, t.id).length, 1, "no new session until there is something to do");

  fs.writeFileSync(path.join(one.worktree, "half.txt"), "half\n");
  f.sendMessage(t.id, "Now the second part.", "lead");
  await until("the new session's turn ends", idle(f, t.id, 2));
  const two = attempts(f, t.id)[1];
  assert.equal(attempts(f, t.id)[0].state, "superseded");
  assert.deepEqual([two.worktree, two.branch, two.continues], [one.worktree, one.branch, one.id]);
  assert.notEqual(two.session_id, one.session_id);
  assert.equal(turnsOf(two).length, 2, "one turn takes the handover and the message");
  assert.match(turnsOf(two)[0], /You take over a task[^]*Do it\. use 1100[^]*It works[^]*THE GOAL[^]*End of the handover\.[^]*\[lead\] Now the second part\./);
  assert.ok(!f.sessionFull(two));

  // A third session hears what the lead said to the first two, and may read their recordings.
  f.db.updateAttempt(two.id, { context_tokens: 5000 });
  f.sendMessage(t.id, "Third.", "lead");
  await until("the third session's turn ends", idle(f, t.id, 3));
  const three = attempts(f, t.id)[2];
  assert.match(turnsOf(three)[0], /What the lead told the earlier session, oldest first:\n- Now the second part\.\n\n/);
  assert.match(await f.intents.workerTool(three.id, "read_session", { session: one.session_id }), /Do it/);
  const v = await f.verify(t.id);
  assert.match(v.stale.summary, /3 sessions: t1-t1 are session \w+, t2-t2 are session \w+, t3-t3/);
  assert.deepEqual(v.claims.laterInstructions.map((l) => l.text), ["[lead] Now the second part.", "[lead] Third."]);
});

test("a turn far over its budget is stopped and goes on by itself, but not for ever", { timeout: 60_000 }, async () => {
  const f = await start({ workerBudget: "1000" });
  // The handover repeats the task, but the stand-in obeys only what comes after it: so make each session's work long.
  f.initialPrompt = () => "Long work. use 1300 use 1400";
  const t = await f.createTask({ prompt: "Long work.", createdBy: "lead" });
  await until("the second session's turn ends", idle(f, t.id, 2));
  const [one, two] = attempts(f, t.id);
  assert.equal(one.cut, 1);
  assert.equal(one.context_tokens, 1300, "stopped after the call that went over, before the next");
  assert.deepEqual(turnsOf(one).length, 1, "it did not finish");
  assert.ok(f.db.messagesFor(one.id).every((m) => m.state === "accepted"));
  assert.match(turnsOf(two)[0], /in the middle of a turn[^]*End of the handover\.[^]*Continue the task from where/);
  assert.equal(two.cut, 0);

  // Two more cut in a row, with nothing from the lead: the third waits.
  f.db.updateAttempt(one.id, { cut: 1 });
  f.db.insertMessage(two.id, "use 1300 use 1400", "fleet");
  await until("the third session is running", () => attempts(f, t.id).length === 3 && attempts(f, t.id)[2].turns > 0 && attempts(f, t.id)[2].state === "idle");
  f.db.insertMessage(attempts(f, t.id)[2].id, "use 1300 use 1400", "fleet");
  await until("the third is cut", () => attempts(f, t.id)[2].cut === 1 && attempts(f, t.id)[2].state === "idle");
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(attempts(f, t.id).length, 3);
  f.sendMessage(t.id, "A smaller step.", "lead");
  await until("the lead's message starts a fourth", idle(f, t.id, 4));
});

test("a budget too small for the session's start is not applied; 0 turns budgets off", { timeout: 60_000 }, async () => {
  const f = await start({ workerBudget: "120" });
  const t = await f.createTask({ prompt: "Do it. use 5000", createdBy: "lead" });
  await until("the turn ends", idle(f, t.id, 1));
  assert.ok(!f.sessionFull(attempts(f, t.id)[0]));
  assert.ok(f.db.eventsFor(attempts(f, t.id)[0].id).some((e) => e.type === "budget.too_small"));
  f.db.setSetting("workerBudget", "1000");
  assert.ok(f.sessionFull(attempts(f, t.id)[0]), "raised, it applies");
  f.db.setSetting("workerBudget", "0");
  assert.ok(!f.sessionFull(attempts(f, t.id)[0]));
});

test("no summary, or no new session: the work still goes on", { timeout: 60_000 }, async () => {
  const f = await start({ workerBudget: "1000" });
  f.intents.writer = async () => { throw new Error("no model today"); };
  const t = await f.createTask({ prompt: "Do it. use 1100", createdBy: "lead" });
  await until("the first turn ends", idle(f, t.id, 1));
  f.sendMessage(t.id, "More.", "lead");
  await until("the second session's turn ends", idle(f, t.id, 2));
  const two = attempts(f, t.id)[1];
  assert.match(turnsOf(two)[0], /could not summarize it: no model today[^]*\[lead\] More\./);

  // The new session cannot be started: the old one takes the message.
  f.db.updateAttempt(two.id, { context_tokens: 5000 });
  const real = f["startAttempt"];
  f["startAttempt"] = async () => { throw new Error("disk full"); };
  f.sendMessage(t.id, "Again.", "lead");
  await until("the old session takes it", () => turnsOf(two).some((x) => x.includes("Again.")) && attempts(f, t.id)[1].state === "idle");
  f["startAttempt"] = real;
  assert.equal(attempts(f, t.id).length, 2);
});

test("the lead goes on in a new session once its terminal is still, and hears what arrived meanwhile", { timeout: 60_000 }, async () => {
  const f = await start({ leadBudget: "1000" });
  let release = () => {};
  const written = new Promise<void>((r) => (release = r));
  const body = await f.intents.writer("", "");
  f.intents.writer = async () => (await written, body);
  const one = await f.startLead({ goal: "Build the shop. use 1100" });
  await until("its session is full and being handed over", () => /preparing a new session/.test(f.db.getAttempt(one.id)!.last_activity ?? ""));
  f.notifyLead("t1 reported.");
  release();
  await until("the new lead took both", () => attempts(f, "lead").length === 2 && turnsOf(attempts(f, "lead")[1]).filter((x) => x === "finished").length === 2);
  const two = attempts(f, "lead")[1];
  assert.equal(f.leadAttempt()!.id, two.id);
  const said = turnsOf(two);
  assert.match(said[0], /You take over as the lead[^]*THE GOAL[^]*last messages[^]*- Build the shop[^]*no open tasks[^]*wait for them/);
  assert.match(said[2], /t1 reported/);
  await until("the old terminal is gone", () => f.db.getAttempt(one.id)!.exit_code !== null);
  assert.equal(f.db.getAttempt(one.id)!.state, "superseded");
});

test("a slot is a running turn: an idle worker holds none, and a message to it goes before new tasks", { timeout: 60_000 }, async () => {
  const f = await start({ maxParallel: "1", workerBudget: "0" });
  const long = "use 1 use 2 use 3 use 4";
  const a = await f.createTask({ prompt: `A ${long}`, createdBy: "lead" });
  const b = await f.createTask({ prompt: `B ${long}`, createdBy: "lead" });
  const c = await f.createTask({ prompt: "C", createdBy: "lead" });
  await until("B runs while A is idle, still live", () => attempts(f, b.id)[0]?.state === "working" && attempts(f, a.id)[0].state === "idle");
  f.sendMessage(a.id, "More for A.", "lead");
  assert.match(f.queuedReason(f.getTask(a.id)) ?? "", /its message waits for a free slot \(1 of 1 running\)/);
  await until("everything ran", () => attempts(f, c.id)[0]?.state === "idle" && attempts(f, c.id)[0].turns > 0);
  assert.equal(attempts(f, a.id).length, 1, "A took it in the same session");
  assert.equal(f.queuedReason(f.getTask(a.id)), null);

  const rows = f.db.raw.prepare("select attempt_id, type from events where type in ('turn.started', 'turn.ended') order by id").all() as { attempt_id: string; type: string }[];
  const name = new Map([a, b, c].map((t, i) => [attempts(f, t.id)[0].id, "ABC"[i]]));
  assert.deepEqual(rows.map((r) => `${name.get(r.attempt_id)} ${r.type.slice(5)}`), ["A started", "A ended", "B started", "B ended", "A started", "A ended", "C started", "C ended"]);
});
});
