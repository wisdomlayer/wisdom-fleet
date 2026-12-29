import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeFleet, makeRepo, tmpDir } from "./helpers.ts";
import { loadFactory, parseFactory, rosterText, STARTER, STARTER_CULTURE, STARTER_IMPLEMENTER } from "../src/factory.ts";
import { installSkills } from "../src/sandbox.ts";
import { leadTool } from "../src/lead.ts";
import type { Fleet } from "../src/fleet.ts";
import type { Task } from "../src/db.ts";

const FACTORY = `
version: 1
name: shop
culture: culture.md
lead: { harness: codex, model: lead-model, instructions: Review everything. }
default_persona: implementer
personas:
  implementer:
    summary: Implements changes
    harness: claude
    model: impl-model
    guidance: personas/implementer.md
    instructions: Inline rule.
    skills: [skills/tdd]
    criteria: [Tests pass]
    max: 1
  tester:
    summary: Writes tests
    harness: codex
`;
const FILES = {
  "a.txt": "a\n",
  ".fleet/factory.yaml": FACTORY,
  ".fleet/culture.md": "Be careful.\n",
  ".fleet/personas/implementer.md": "Read first.\n",
  ".fleet/skills/tdd/SKILL.md": "---\nname: tdd\n---\nTest first.\n",
};
const instructions = (fleet: Fleet, task: Task, sandbox: string | null = null): string =>
  (fleet as any).instructionsFor(task, { worktree: "/wt", branch: "b", sandbox });
/** Gives a task a live attempt without launching an agent. */
function live(fleet: Fleet, t: Task) {
  const id = `a${t.id.slice(1)}`;
  fleet.db.insertAttempt({ id, task_id: t.id, n: 1, worktree: fleet.repo, branch: "b", session_id: crypto.randomUUID(), state: "working", harness: t.harness });
  fleet.db.updateTask(t.id, { current_attempt: id, status: "active" });
}

test("a persona sets a task's harness, model and standing criteria; the task can override them", async () => {
  const fleet = makeFleet(makeRepo(FILES));
  const byDefault = await fleet.createTask({ prompt: "x", criteria: ["Works", "Tests pass"], start: false });
  assert.deepEqual([byDefault.persona, byDefault.harness, byDefault.model], ["implementer", "claude", "impl-model"]);
  assert.deepEqual(byDefault.criteria, ["Works", "Tests pass"], "no duplicate criterion");
  const over = await fleet.createTask({ prompt: "x", persona: "implementer", harness: "claude", model: "other", start: false });
  assert.equal(over.model, "other");
  await assert.rejects(fleet.createTask({ prompt: "x", persona: "nobody", start: false }), /implementer, tester/);
});

test("a worker reads the culture and its own persona only; the lead reads the roster", async () => {
  const fleet = makeFleet(makeRepo(FILES));
  const t = await fleet.createTask({ prompt: "x", start: false });
  const w = instructions(fleet, t);
  for (const s of ["Be careful.", "Your role: implementer", "Read first.", "Inline rule."]) assert.ok(w.includes(s), s);
  assert.ok(!w.includes("Writes tests"), "other personas stay out");
  assert.ok(w.includes(path.join("skills", "tdd")), "without a sandbox, the skill's folder is named");
  assert.match(instructions(fleet, t, "docker"), /installed for you: tdd/);
  const lead = instructions(fleet, { ...t, role: "lead", persona: null });
  for (const s of ["Be careful.", "Review everything.", "implementer (default)", "tester: Writes tests"]) assert.ok(lead.includes(s), s);
});

test("the lead picks a persona with create_task and sees it in fleet_status", async () => {
  const fleet = makeFleet(makeRepo(FILES));
  assert.match(await leadTool(fleet, "a1", "create_task", { prompt: "cover it", persona: "tester", start: false }), /as tester on codex/);
  // Seen live: a lead wrote "acceptance" for "criteria". It must hear about it, not lose them.
  await assert.rejects(leadTool(fleet, "a1", "create_task", { prompt: "x", acceptance: ["y"] }), /unknown field acceptance .*criteria/);
  await assert.rejects(leadTool(fleet, "a1", "create_task", { prompt: "x", criteria: "[\"y\"]" }), /criteria must be a list/);
  const status = await leadTool(fleet, "a1", "fleet_status", {});
  assert.match(status, /tester: Writes tests/);
  assert.match(status, /cover it · tester · codex/);
});

test("a persona's max holds back its own tasks, not other personas'", async () => {
  const fleet = makeFleet(makeRepo(FILES));
  live(fleet, await fleet.createTask({ prompt: "one", start: false }));
  const started: string[] = [];
  (fleet as any).startAttempt = async (t: Task) => {
    started.push(t.title);
    live(fleet, t);
  };
  const two = await fleet.createTask({ prompt: "two" });
  await fleet.createTask({ prompt: "three", persona: "tester" });
  await fleet.schedule();
  assert.deepEqual(started, ["three"]);
  assert.match(fleet.queuedReason(fleet.db.getTask(two.id)!) ?? "", /1 of 1 implementer/);
});

test("mistakes are named, files stay inside the repo, and a broken factory shows on the board", async () => {
  const repo = makeRepo(FILES);
  const bad = (yaml: string, re: RegExp) => assert.throws(() => parseFactory(repo, yaml), re);
  bad("personas: { a: { summary: s, modle: x } }", /personas\.a: unknown field modle/);
  bad("personas: { a: { harness: claude } }", /personas\.a\.summary/);
  bad("personas: { a: { summary: s, harness: gpt } }", /unknown harness "gpt"/);
  bad("personas: { a: { summary: s, guidance: ../../x.md } }", /outside the repository/);
  bad("personas: { a: { summary: s, skills: [personas] } }", /no SKILL\.md/);
  bad("personas: { a: { summary: s, max: 0 } }", /max/);
  bad("default_persona: ghost", /ghost/);
  bad("a: [", /not valid YAML/);
  fs.writeFileSync(path.join(repo, ".fleet", "factory.yaml"), "nope: 1\n");
  const fleet = makeFleet(repo);
  assert.match(fleet.board().factory?.error ?? "", /unknown field nope/);
  await assert.rejects(fleet.createTask({ prompt: "x", start: false }), /unknown field nope/);
});

test("without a factory nothing changes, and the starter that fleet init writes is valid", async () => {
  const fleet = makeFleet(makeRepo({ "a.txt": "a\n" }));
  assert.equal(fleet.board().factory, null);
  assert.equal((await fleet.createTask({ prompt: "x", start: false })).persona, null);
  await assert.rejects(fleet.createTask({ prompt: "x", persona: "tester", start: false }), /fleet init/);
  const f = loadFactory(makeRepo({ ".fleet/factory.yaml": STARTER, ".fleet/culture.md": STARTER_CULTURE, ".fleet/personas/implementer.md": STARTER_IMPLEMENTER }))!;
  assert.deepEqual(f.personas.map((p) => p.id), ["implementer", "tester", "reviewer"]);
  assert.match(rosterText(f), /reviewer/);
});

test("a persona's skills are installed where each harness looks, and an edit replaces them", () => {
  const src = path.join(tmpDir("skill"), "tdd");
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, "SKILL.md"), "v1");
  const h = tmpDir("home");
  assert.deepEqual(installSkills(h, [src]), ["tdd"]);
  fs.writeFileSync(path.join(src, "SKILL.md"), "v2");
  installSkills(h, [src]);
  for (const d of [".claude", ".agents"]) assert.equal(fs.readFileSync(path.join(h, d, "skills", "tdd", "SKILL.md"), "utf8"), "v2");
});
