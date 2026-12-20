import { test } from "node:test";
import assert from "node:assert/strict";
import { parseGlance, parseTurn } from "../src/wisdom.ts";

// Shapes copied from real `wisdom glance` / `wisdom open` output (Wisdom 0.12).
const TURN = `t2 · session 7e1f2a3b · version 120 · 9,000 tokens
in
    Add a reset link.
    It must expire.

thinking  redacted · 1 ms (it happened; its text was not recorded)
reply     I'll edit the handler.
c1  Edit · ok · 12 ms · → p1
    input
        {
          "file_path": "src/reset.ts",
          "old_string": "a",
          "new_string": "b"
        }
    output
        "ok"
c2  Bash · ok · 3.1 s
    input     {"command":"npm test","description":"Run tests"}
    output
        {
          "stdout": "pass 3"
        }
c3  Bash · failed · 200 ms
    input     {"command":"npx tsc --noEmit"}
    output
        {
          "stdout": "error TS2304: very long line
⤷  continued here"
        }
reply     Done.
p1  src/reset.ts · modify · +3 −1 · observed during c1
        @@ -1 +1 @@
        -a
        +b
p2  notes.md · create · +1 −0
complete · 30 lines`;

test("parseTurn reads calls, inputs, patches and the turn input", () => {
  const t = parseTurn(TURN, 2);
  assert.equal(t.input, "Add a reset link.\nIt must expire.");
  assert.deepEqual(
    t.calls.map((c) => [c.id, c.tool, c.status, c.patches.join(",")]),
    [
      ["c1", "Edit", "ok", "p1"],
      ["c2", "Bash", "ok", ""],
      ["c3", "Bash", "failed", ""],
    ],
  );
  assert.equal(t.calls[0].input?.file_path, "src/reset.ts");
  assert.equal(t.calls[1].input?.command, "npm test");
  assert.equal(t.calls[2].input?.command, "npx tsc --noEmit");
  assert.deepEqual(
    t.patches.map((p) => [p.id, p.file, p.kind, p.during]),
    [
      ["p1", "src/reset.ts", "modify", "c1"],
      ["p2", "notes.md", "create", null],
    ],
  );
});

const GLANCE = `session 7e1f2a3b-0000-0000-0000-000000000000 · claude-code 2.1.352 · closed · version 120
workspace C:\\work\\repo
not recorded  oversize-file:big.bin (seq 4)

t1  in        Build the reset flow
    out       Started.
    2 tool calls · changed src/reset.ts

t2  in
        Also: make the link expire
        after one hour.
    out       Done.
    3 tool calls · 1 failed

t3  in (harness notice)
        <task-notification>x</task-notification>
    out       ok
    no tool calls · no changes

complete · 14 lines`;

test("parseGlance lists turns, their inputs and recording gaps", () => {
  const g = parseGlance(GLANCE);
  assert.equal(g.sessionId, "7e1f2a3b-0000-0000-0000-000000000000");
  assert.equal(g.status, "closed");
  assert.deepEqual(g.turnNumbers, [1, 2, 3]);
  assert.equal(g.turnInputs.get(1), "Build the reset flow");
  assert.equal(g.turnInputs.get(2), "Also: make the link expire\nafter one hour.");
  assert.equal(g.gaps.length, 1);
});

// Real shape for an attempt in a linked worktree (Wisdom 0.12, Claude Code 2.1.352).
const WORKTREE_TURN = `t1 · session 66890450 · version 275 · 40,000 tokens
in
    <pasted_content id="844e">
    Add multiply.
    </pasted_content id="844e">
c1  Bash · ok · 228 ms
    input     {"command":"cat math.js"}
c2  Edit C:/h/worktrees/t5-1/math.js · ok · 49 ms · → p1
    input
        {"file_path":"C:/h/worktrees/t5-1/math.js","old_string":"a","new_string":"b"}
c4  Bash · ok · 818 ms
    input     {"command":"npm test"}
p1  math.js in worktree t5-1 (branch fleet/t5-1) · modify · +1 −0 · observed during c2
complete · 12 lines`;

test("parseTurn reads call targets and worktree-relative patches", () => {
  const t = parseTurn(WORKTREE_TURN, 1);
  assert.deepEqual(t.calls.map((c) => [c.id, c.tool, c.target, c.status]), [
    ["c1", "Bash", null, "ok"],
    ["c2", "Edit", "C:/h/worktrees/t5-1/math.js", "ok"],
    ["c4", "Bash", null, "ok"],
  ]);
  assert.deepEqual(t.calls[1].patches, ["p1"]);
  assert.deepEqual([t.patches[0].file, t.patches[0].worktree, t.patches[0].during], ["math.js", "t5-1", "c2"]);
});
