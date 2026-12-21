import { test } from "node:test";
import assert from "node:assert/strict";
import { claimsCheck, staleCheck } from "../src/checks.ts";
import type { EvidenceCall, EvidencePatch, SessionEvidence } from "../src/wisdom.ts";

function call(turn: number, seq: number, tool: string, input: Record<string, unknown>, status = "ok", patches: string[] = []): EvidenceCall {
  return { turn, id: `c${seq}`, seq, tool, target: null, status, input, patches };
}
function patch(turn: number, n: number, file: string, during: string | null): EvidencePatch {
  return { turn, id: `p${n}`, file, worktree: null, kind: "modify", during, stat: "" };
}
function ev(turns: { input: string; calls: EvidenceCall[]; patches?: EvidencePatch[] }[]): SessionEvidence {
  return { found: true, sessionId: "s", status: "closed", gaps: [], turns: turns.map((t, i) => ({ n: i + 1, input: t.input, calls: t.calls, patches: t.patches ?? [] })) };
}

test("a passing test after the last edit is fresh", () => {
  const e = ev([{ input: "do it", calls: [call(1, 1, "Edit", { file_path: "a.ts" }, "ok", ["p1"]), call(1, 2, "Bash", { command: "npm test" })], patches: [patch(1, 1, "a.ts", "c1")] }]);
  assert.equal(staleCheck(e).verdict, "fresh");
});

test("an edit after the last passing test is stale, and names the file", () => {
  const e = ev([
    { input: "do it", calls: [call(1, 1, "Edit", { file_path: "a.ts" }), call(1, 2, "Bash", { command: "npm test" })] },
    { input: "one more thing", calls: [call(2, 1, "Edit", { file_path: "b.ts" }, "ok", ["p1"])], patches: [patch(2, 1, "b.ts", "c1")] },
  ]);
  const r = staleCheck(e);
  assert.equal(r.verdict, "stale");
  assert.deepEqual(r.editsAfterCheck.map((x) => x.files), [["b.ts"]]);
});

test("the fleet saving a memory after the tests is not the worker's edit; a real edit still is", () => {
  const turn = (tool: string, file: string) => ev([{ input: "x", calls: [call(1, 1, "Edit", { file_path: "a.ts" }, "ok", ["p1"]), call(1, 2, "Bash", { command: "npm test" }), call(1, 3, tool, {}, "ok", ["p2"])], patches: [patch(1, 1, "a.ts", "c1"), patch(1, 2, file, "c3")] }]);
  assert.equal(staleCheck(turn("mcp__fleet__remember", ".fleet/memory.md")).verdict, "fresh");
  assert.equal(staleCheck(turn("Bash", "b.ts")).verdict, "stale");
  assert.equal(staleCheck(turn("Edit", ".fleet/memory.md")).verdict, "stale", "an edit the worker made itself counts");
});

test("a failing last check is failing; no checks at all is no_checks", () => {
  const failing = ev([{ input: "x", calls: [call(1, 1, "Write", { file_path: "a.ts" }), call(1, 2, "Bash", { command: "npx vitest run" }, "failed")] }]);
  assert.equal(staleCheck(failing).verdict, "failing");
  const none = ev([{ input: "x", calls: [call(1, 1, "Write", { file_path: "a.ts" })] }]);
  assert.equal(staleCheck(none).verdict, "no_checks");
});

test("a shell command that edits files counts as an edit through its observed patch", () => {
  const e = ev([
    {
      input: "x",
      calls: [call(1, 1, "Bash", { command: "npm test" }), call(1, 2, "Bash", { command: "sed -i s/a/b/ a.ts" }, "ok", ["p1"])],
      patches: [patch(1, 1, "a.ts", "c2")],
    },
  ]);
  assert.equal(staleCheck(e).verdict, "stale");
});

test("no recording is reported as not_recorded, never as a pass", () => {
  const r = staleCheck({ found: false, sessionId: "s", status: null, turns: [], gaps: [], error: "unknown session" });
  assert.equal(r.verdict, "not_recorded");
});

test("claims: an unreported criterion stays open even when the worker says it is done overall", () => {
  const e = ev([{ input: "login, logout, reset", calls: [call(1, 1, "Edit", { file_path: "auth.ts" }, "ok", ["p1"]), call(1, 2, "Bash", { command: "npm test" })], patches: [patch(1, 1, "auth.ts", "c1")] }]);
  const r = claimsCheck({
    criteria: ["Login works", "Logout works", "Password reset works"],
    report: { summary: "All done", criteria: [{ criterion: "Login works", status: "done", evidence: "auth.ts" }, { criterion: "Logout works", status: "done", evidence: "auth.ts" }], checks_run: ["npm test"] },
    evidence: e,
    diffFiles: ["auth.ts"],
    firstPrompt: "",
  });
  assert.equal(r.verdict, "open_items");
  const reset = r.criteria.find((c) => c.criterion === "Password reset works")!;
  assert.equal(reset.verdict, "unreported");
  assert.equal(r.criteria.filter((c) => c.verdict === "supported").length, 2);
  assert.deepEqual(r.claimedChecks, [{ command: "npm test", recorded: true, afterLastEdit: true }]);
});

test("claims: a check the worker claims but never ran, or ran before its last edit, is flagged", () => {
  const e = ev([{ input: "x", calls: [call(1, 1, "Bash", { command: "npm test" }), call(1, 2, "Edit", { file_path: "a.ts" }, "ok", ["p1"])], patches: [patch(1, 1, "a.ts", "c2")] }]);
  const r = claimsCheck({
    criteria: ["A works"],
    report: { criteria: [{ criterion: "A works", status: "done", evidence: "a.ts" }], checks_run: ["npm test", "npm run lint"] },
    evidence: e,
    diffFiles: ["a.ts"],
    firstPrompt: "",
  });
  assert.equal(r.verdict, "open_items");
  assert.deepEqual(
    r.claimedChecks.map((c) => [c.command, c.recorded, c.afterLastEdit]),
    [
      ["npm test", true, false],
      ["npm run lint", false, null],
    ],
  );
});

test("claims: evidence citing a file nobody changed is unsupported; later instructions are listed", () => {
  const e = ev([
    { input: "build it", calls: [call(1, 1, "Edit", { file_path: "a.ts" }, "ok", ["p1"])], patches: [patch(1, 1, "a.ts", "c1")] },
    { input: "drop guest checkout", calls: [] },
  ]);
  const r = claimsCheck({
    criteria: ["Checkout works"],
    report: { criteria: [{ criterion: "Checkout works", status: "done", evidence: "Implemented in checkout.ts" }] },
    evidence: e,
    diffFiles: ["a.ts", "extra.ts"],
    firstPrompt: "",
  });
  assert.equal(r.criteria[0].verdict, "unsupported");
  assert.deepEqual(r.laterInstructions, [{ turn: 2, text: "drop guest checkout" }]);
  assert.deepEqual(r.unrecordedFiles, ["extra.ts"]);
});

test("claims: a claimed check wrapped in prose still matches the recorded command", () => {
  const e = ev([{ input: "x", calls: [call(1, 1, "Edit", { file_path: "a.ts" }, "ok", ["p1"]), call(1, 2, "Bash", { command: "cd /w && npm test" })], patches: [patch(1, 1, "a.ts", "c1")] }]);
  const r = claimsCheck({
    criteria: ["A works"],
    report: { criteria: [{ criterion: "A works", status: "done", evidence: "a.ts" }], checks_run: ["npm test (run in the worktree after the last edit; printed 'tests passed', exit 0)"] },
    evidence: e,
    diffFiles: ["a.ts"],
    firstPrompt: "",
  });
  assert.deepEqual(r.claimedChecks.map((c) => [c.recorded, c.afterLastEdit]), [[true, true]]);
  assert.equal(r.verdict, "needs_review");
});

test("an edit still waiting for approval, or denied, is not an edit", () => {
  const e = ev([{ input: "x", calls: [call(1, 1, "Edit", { file_path: "a.ts" }, "ok", ["p1"]), call(1, 2, "Bash", { command: "npm test" }), call(1, 3, "Edit", { file_path: "a.ts" }, "pending"), call(1, 4, "Write", { file_path: "b.ts" }, "failed")], patches: [patch(1, 1, "a.ts", "c1")] }]);
  assert.equal(staleCheck(e).verdict, "fresh");
});
