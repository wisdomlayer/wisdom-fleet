import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { makeFleet, makeRepo, sh, tmpDir } from "./helpers.ts";
import { claude } from "../src/harness/claude.ts";
import { codex, hookFlags } from "../src/harness/codex.ts";
import { pi } from "../src/harness/pi.ts";
import { toToml } from "../src/harness/util.ts";
import type { SeatPlan } from "../src/harness/types.ts";
import { createServer } from "../src/server.ts";
import { LEAD_TASK } from "../src/fleet.ts";

const SETTINGS: Record<string, string> = { claudeBin: "claude-not-installed", codexBin: "codex-not-installed", piBin: "pi-not-installed", permissionMode: "acceptEdits", codexSandbox: "workspace-write" };

function plan(over: Partial<SeatPlan> = {}): SeatPlan {
  const repo = makeRepo({ "a.txt": "a\n", ".claude/settings.local.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "wisdom-stop" }] }] }, model: "x" }), ".codex/hooks.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "wisdom-codex" }] }] } }) });
  return {
    attemptId: "a1", role: "worker", cwd: path.join(tmpDir("wt"), "t1-1"), repo, seatDir: tmpDir("seat"),
    sessionId: "11111111-2222-3333-4444-555555555555", resume: false, firstPrompt: null,
    instructions: "You are a fleet worker.", fleetEnv: { FLEET_URL: "http://127.0.0.1:1", FLEET_ATTEMPT: "a1", FLEET_TOKEN: "tok" },
    model: "", setting: (k) => SETTINGS[k] ?? "", sandbox: null, ...over,
  };
}

const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test("toToml writes inline TOML that Codex reads (strings as JSON strings)", () => {
  assert.equal(toToml('say "hi"\nnow'), '"say \\"hi\\"\\nnow"');
  assert.equal(toToml([{ type: "command", timeout: 30 }]), '[{type="command",timeout=30}]');
  assert.equal(toToml({ "FLEET-URL": "x", "a.b": 1 }), '{FLEET-URL="x","a.b"=1}');
});

test("Claude Code: a worker's settings merge the repo's local hooks with the fleet's; the lead cannot edit", () => {
  const p = plan();
  const l = claude.prepare(p);
  assert.equal(after(l.args, "--session-id"), p.sessionId);
  assert.equal(after(l.args, "--permission-mode"), "acceptEdits");
  assert.equal(after(l.args, "--append-system-prompt"), p.instructions);
  const settings = JSON.parse(fs.readFileSync(after(l.args, "--settings"), "utf8"));
  assert.equal(settings.model, "x", "the developer's local settings travel with the worker");
  assert.equal(settings.hooks.Stop.length, 2, "Wisdom's Stop hook first, then the fleet's");
  assert.equal(settings.hooks.Stop[0].hooks[0].command, "wisdom-stop");
  const mcp = JSON.parse(fs.readFileSync(after(l.args, "--mcp-config"), "utf8"));
  assert.equal(mcp.mcpServers.fleet.env.FLEET_ATTEMPT, "a1");
  assert.ok(l.args.includes("mcp__fleet__report"));

  const lead = claude.prepare(plan({ role: "lead", resume: true }));
  assert.equal(after(lead.args, "--resume"), "11111111-2222-3333-4444-555555555555");
  const denied = lead.args.slice(lead.args.indexOf("--disallowedTools") + 1);
  for (const t of ["Edit", "Write"]) assert.ok(denied.includes(t), `lead must not have ${t}`);
});

test("Codex: hooks and MCP go in -c flags, the first prompt goes last, resume names the session", () => {
  const p = plan({ sessionId: null, firstPrompt: "Do the task", model: "gpt-5.5" });
  const l = codex.prepare(p);
  assert.equal(l.promptInArgs, true);
  assert.equal(l.args.at(-1), "Do the task");
  assert.ok(l.args.includes("check_for_update_on_startup=false"));
  assert.equal(after(l.args, "-m"), "gpt-5.5");
  assert.equal(after(l.args, "-s"), "workspace-write");
  assert.ok(l.args.some((a) => a.startsWith("mcp_servers.fleet.env=") && a.includes('FLEET_ATTEMPT="a1"')));
  assert.ok(!l.args.includes("--dangerously-bypass-hook-trust"));
  const stop = hookFlags(p.repo, true).find((a) => a.startsWith("hooks.Stop="))!;
  assert.ok(stop.indexOf("wisdom-codex") < stop.indexOf("hook.ts"), "the repo's own hook runs before the fleet's");
  assert.ok(!hookFlags(p.repo, false).find((a) => a.startsWith("hooks.Stop="))!.includes("wisdom-codex"), "in the main checkout Codex reads the repo's hooks itself");

  const r = codex.prepare(plan({ sessionId: "019a-codex", resume: true }));
  assert.equal(r.args[0], "resume");
  assert.equal(r.args.at(-1), "019a-codex");
});

test("Pi: exact session id, the fleet extension, and no edit tools for the lead", () => {
  const p = plan({ role: "lead" });
  const l = pi.prepare(p);
  assert.equal(after(l.args, "--session-id"), "11111111-2222-3333-4444-555555555555");
  assert.match(after(l.args, "-e"), /pi-extension\.ts$/);
  assert.equal(after(l.args, "--exclude-tools"), "edit,write");
  assert.equal(l.env.FLEET_REPO, p.repo);
  assert.ok(!pi.prepare(plan()).args.includes("--exclude-tools"), "workers keep their edit tools");
  assert.ok(l.env.FLEET_BRIDGE.endsWith("bridge.ts"));
});

async function listen(fleet: ReturnType<typeof makeFleet>) {
  const server = createServer(fleet, "t");
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (p: string, attempt: string, token: string, body: unknown) =>
    fetch(url + p, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-fleet-attempt": attempt }, body: JSON.stringify(body) });
  return { server, post };
}

function seat(fleet: ReturnType<typeof makeFleet>, id: string, taskId: string, role: "worker" | "lead") {
  if (!fleet.db.getTask(taskId)) {
    fleet.db.insertTask({ id: taskId, title: taskId, prompt: "p", criteria: [], base_ref: "main", base_commit: sh(fleet.repo, "rev-parse", "HEAD"), status: "active", harness: "claude", role, model: null, created_by: "developer" });
  }
  fleet.db.insertAttempt({ id, task_id: taskId, n: 1, worktree: fleet.repo, branch: "main", session_id: crypto.randomUUID(), state: "idle", harness: "claude" });
  fleet.db.updateTask(taskId, { current_attempt: id });
}

test("a seat acts only as itself, and only the lead may use lead tools", async () => {
  const fleet = makeFleet(makeRepo({ "a.txt": "a\n" }));
  seat(fleet, "a-w1", "t-w1", "worker");
  seat(fleet, "a-w2", "t-w2", "worker");
  seat(fleet, "a-lead", LEAD_TASK, "lead");
  const { server, post } = await listen(fleet);
  try {
    const hook = { hook_event_name: "Stop" };
    assert.equal((await post("/internal/hooks", "a-w1", "wrong", hook)).status, 401);
    assert.equal((await post("/internal/hooks", "a-w1", fleet.seatToken("a-w2"), hook)).status, 401, "another seat's token");
    assert.equal((await post("/internal/hooks", "a-w1", fleet.seatToken("a-w1"), { ...hook, attempt: "a-w2" })).status, 403, "speaking for another seat");
    assert.equal((await post("/internal/hooks", "a-w1", fleet.seatToken("a-w1"), hook)).status, 200);
    assert.equal((await post("/internal/lead", "a-w1", fleet.seatToken("a-w1"), { tool: "fleet_status", args: {} })).status, 403, "a worker cannot use lead tools");
    const r = await post("/internal/lead", "a-lead", fleet.seatToken("a-lead"), { tool: "fleet_status", args: {} });
    assert.equal(r.status, 200);
    assert.match((await r.json()).text, /t-w1/);
    const own = await post("/internal/lead", "a-lead", fleet.seatToken("a-lead"), { tool: "control_task", args: { task: LEAD_TASK, action: "stop" } });
    assert.match(JSON.stringify(await own.json()), /lead|own/i, "the lead cannot control its own task");

    // The developer's side of the API: work goes through the lead, never straight to a worker.
    const dev = (p: string, body: unknown) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${p}`, { method: "POST", headers: { "content-type": "application/json", "x-fleet-client": "1" }, body: JSON.stringify(body) });
    assert.equal((await dev("/api/tasks", { prompt: "do it" })).status, 403, "tasks are created by the lead");
    assert.equal((await dev("/api/tasks/t-w1/message", { text: "hi" })).status, 403, "no messages to a worker");
    assert.equal((await dev("/api/attempts/a-w1/input", { data: "y" })).status, 403, "no keystrokes to a worker");
  } finally {
    server.close();
  }
});

test("the lead hears about workers' questions and missing reports, coalesced into one pending notice", async () => {
  const fleet = makeFleet(makeRepo({ "a.txt": "a\n" }));
  seat(fleet, "a-w1", "t-w1", "worker");
  seat(fleet, "a-lead", LEAD_TASK, "lead");
  fleet.onHook("a-w1", { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "rm -rf x" }, tool_use_id: "u1" });
  fleet.onHook("a-w1", { hook_event_name: "Stop" });
  const pending = fleet.db.messagesFor("a-lead").filter((m) => m.state === "pending");
  assert.equal(pending.length, 1, "notices are coalesced while the lead has not read them");
  assert.equal(pending[0].source, "fleet");
  assert.match(pending[0].text, /t-w1/);
  assert.match(pending[0].text, /permission|Bash/i);

  fleet.db.updateMessage(pending[0].id, "accepted");
  fleet.onHook("a-w1", { hook_event_name: "Stop", error: "OpenAI API error (401): expired key" });
  assert.match(fleet.db.getAttempt("a-w1")!.last_activity ?? "", /turn failed: OpenAI API error/);
  assert.match(fleet.db.messagesFor("a-lead").find((m) => m.state === "pending")!.text, /stopped on an error from its harness: OpenAI/);

  fleet.db.updateAttempt("a-lead", { state: "exited" });
  fleet.onHook("a-w1", { hook_event_name: "Stop" });
  assert.equal(fleet.db.messagesFor("a-lead").filter((m) => m.state === "pending").length, 1, "no notices pile up for a lead that is not running");
});
