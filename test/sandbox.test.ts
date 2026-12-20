import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeRepo, sh, tmpDir } from "./helpers.ts";
import * as box from "../src/sandbox.ts";
import { claude } from "../src/harness/claude.ts";
import { codex } from "../src/harness/codex.ts";
import { pi } from "../src/harness/pi.ts";
import type { SeatPlan } from "../src/harness/types.ts";

function repoWithWorktree() {
  const repo = makeRepo({
    "a.txt": "a\n",
    ".claude/settings.local.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "wisdom-stop" }] }] } }),
    ".codex/hooks.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "wisdom-codex" }] }] } }),
  });
  const wt = path.join(tmpDir("wt"), "t1-1");
  sh(repo, "worktree", "add", "-q", "-b", "fleet/t1-1", wt);
  return { repo, wt };
}

function plan(repo: string, wt: string, over: Partial<SeatPlan> = {}): SeatPlan {
  const seat = tmpDir("seat");
  return {
    attemptId: "a1", role: "worker", cwd: wt, repo, seatDir: path.join(seat, "agent"), sessionId: "11111111-2222-3333-4444-555555555555",
    resume: false, firstPrompt: null, instructions: "work", fleetEnv: { FLEET_URL: "http://host.docker.internal:7480", FLEET_ATTEMPT: "a1", FLEET_TOKEN: "t" },
    model: "", setting: () => "", sandbox: { runtime: "docker", hostHome: path.join(seat, "home"), shareLogins: false }, ...over,
  };
}

const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test("container paths in a hook payload become host paths; other strings stay", () => {
  const map: [string, string][] = [[box.IN.workspace, "C:\\w\\t1"], [box.IN.home, "C:\\seat\\home"]];
  const out = box.toHostPaths(
    { cwd: "/workspace", transcript_path: "/home/agent/.claude/projects/-workspace/s.jsonl", tool_input: { file_path: "/workspace/src/a.ts", command: "cat /workspace/a" }, other: "/workspaces" },
    map,
  ) as any;
  assert.equal(out.cwd, "C:\\w\\t1");
  assert.equal(out.transcript_path, path.join("C:\\seat\\home", ".claude", "projects", "-workspace", "s.jsonl"));
  assert.equal(out.tool_input.file_path, path.join("C:\\w\\t1", "src", "a.ts"));
  assert.equal(out.tool_input.command, "cat /workspace/a", "commands are not rewritten");
  assert.equal(out.other, "/workspaces", "only whole path prefixes match");
});

test("mounts keep git's config, hooks and the worktree's links read-only; git env points at the worktree's git dir", () => {
  const { repo, wt } = repoWithWorktree();
  const mounts = box.mountsFor({ worktree: wt, repo, hostHome: "H", seatDir: "S" });
  const at = (t: string) => mounts.find((m) => m.target === t);
  assert.equal(at("/workspace")?.readonly, undefined);
  assert.equal(at("/repo.git")?.readonly, undefined, "the agent can commit");
  assert.equal(at("/repo.git/config")?.readonly, true);
  assert.equal(at("/repo.git/hooks")?.readonly, true);
  assert.equal(at("/repo.git/worktrees/t1-1/commondir")?.readonly, true);
  assert.equal(at("/fleet/src")?.readonly, true);
  const env = box.gitEnv(wt);
  assert.equal(env.GIT_DIR, "/repo.git/worktrees/t1-1");
  assert.equal(env.GIT_WORK_TREE, "/workspace");
  const keys = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => env[`GIT_CONFIG_KEY_${i}`]);
  assert.ok(keys.includes("safe.directory") && keys.includes("core.filemode"));
});

test("a private home starts trusted and without first-run screens; logins are copied only when shared", () => {
  const h = tmpDir("home");
  box.seedHome("claude", h, false);
  const cj = JSON.parse(fs.readFileSync(path.join(h, ".claude", ".claude.json"), "utf8"));
  assert.equal(cj.hasCompletedOnboarding, true);
  assert.equal(cj.projects["/workspace"].hasTrustDialogAccepted, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(h, ".claude", "settings.json"), "utf8")).skipDangerousModePermissionPrompt, true);
  assert.ok(!fs.existsSync(path.join(h, ".claude", ".credentials.json")));
  box.seedHome("codex", h, false);
  assert.match(fs.readFileSync(path.join(h, ".codex", "config.toml"), "utf8"), /\[projects\."\/workspace"\]\s+trust_level = "trusted"/);
  assert.ok(!fs.existsSync(path.join(h, ".codex", "auth.json")));
  assert.deepEqual(box.homeEnv("pi"), { HOME: "/home/agent", PI_CODING_AGENT_DIR: "/home/agent/.pi/agent" });
});

test("in a sandbox each harness runs without prompts, with container paths, and without the repo's host hooks", () => {
  const { repo, wt } = repoWithWorktree();
  const p = plan(repo, wt);
  const c = claude.prepare(p);
  assert.equal(c.command, "claude");
  assert.ok(c.args.includes("--dangerously-skip-permissions"));
  assert.equal(after(c.args, "--settings"), "/fleet/seat/settings.json");
  assert.equal(after(c.args, "--mcp-config"), "/fleet/seat/mcp.json");
  assert.equal(c.env.CLAUDE_CONFIG_DIR, "/home/agent/.claude");
  const settings = JSON.parse(fs.readFileSync(path.join(p.seatDir, "settings.json"), "utf8"));
  assert.equal(settings.hooks.Stop.length, 1, "Wisdom's host hook is relayed, not run inside");
  assert.equal(settings.hooks.Stop[0].hooks[0].command, "node /fleet/src/hook.ts");
  const mcp = JSON.parse(fs.readFileSync(path.join(p.seatDir, "mcp.json"), "utf8"));
  assert.deepEqual([mcp.mcpServers.fleet.command, mcp.mcpServers.fleet.args[0]], ["node", "/fleet/src/bridge.ts"]);

  const x = codex.prepare(plan(repo, wt, { sessionId: null, firstPrompt: "go" }));
  assert.equal(x.command, "codex");
  assert.ok(x.args.includes("--dangerously-bypass-approvals-and-sandbox"));
  assert.ok(!x.args.includes("-s") && !x.args.includes("-a"));
  assert.ok(!x.args.some((a) => a.includes("wisdom-codex")), "the repo's Codex hooks are relayed");
  assert.ok(x.args.some((a) => a.startsWith("hooks.Stop=") && a.includes("node /fleet/src/hook.ts")));
  assert.equal(x.env.CODEX_HOME, "/home/agent/.codex");

  const y = pi.prepare(plan(repo, wt));
  assert.equal(y.command, "pi");
  assert.equal(after(y.args, "-e"), "/fleet/src/harness/pi-extension.ts");
  assert.equal(y.env.FLEET_BRIDGE, "/fleet/src/bridge.ts");
  assert.equal(y.env.FLEET_WISDOM_PI_EXTENSION, undefined);
});

test("the repo's own hooks run on the host with translated paths, honouring matchers", async () => {
  const out = path.join(tmpDir("relay"), "got.json");
  const script = path.join(path.dirname(out), "rec.js");
  fs.writeFileSync(script, `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>require("fs").appendFileSync(${JSON.stringify(out)}, s+"\\n"))`);
  const repo = makeRepo({
    "a.txt": "a\n",
    ".claude/settings.local.json": JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Edit|Write", hooks: [{ type: "command", command: `node "${script}"` }] },
          { matcher: "Bash", hooks: [{ type: "command", command: `node -e "process.exit(1)"` }] },
        ],
      },
    }),
  });
  const ran = await box.relayHostHooks({
    harness: "claude", repo, cwd: repo,
    event: { hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: "/workspace/x.ts" }, cwd: "/workspace" },
    map: [[box.IN.workspace, "C:\\wt"]],
  });
  assert.equal(ran, 1, "only the matching hook runs");
  const got = JSON.parse(fs.readFileSync(out, "utf8").trim());
  assert.equal(got.tool_input.file_path, path.join("C:\\wt", "x.ts"));
  assert.equal(got.cwd, "C:\\wt");
  assert.equal(await box.relayHostHooks({ harness: "pi", repo, cwd: repo, event: { hook_event_name: "PreToolUse" }, map: [] }), 0);
});

test("sandbox.env: values, quotes, comments, and empty values taken from the daemon's environment", () => {
  const dir = tmpDir("fh");
  process.env.FLEET_TEST_FROM_ENV = "from-env";
  fs.writeFileSync(path.join(dir, "sandbox.env"), ['# keys', 'A=1', 'B="two words"', "FLEET_TEST_FROM_ENV=", "MISSING_EVERYWHERE=", "not a line"].join("\n"));
  assert.deepEqual(box.sandboxSecrets(dir), { A: "1", B: "two words", FLEET_TEST_FROM_ENV: "from-env" });
  const f = path.join(dir, "exec.env");
  box.writeEnvFile(f, { K: "v", BAD: "a\nb" });
  assert.equal(fs.readFileSync(f, "utf8"), "K=v\n", "multi-line values never reach an env file");
});

test("removing a task deletes the logins copied into its private home, and nothing else", () => {
  const h = tmpDir("home");
  const put = (...p: string[]) => {
    fs.mkdirSync(path.join(h, ...p.slice(0, -1)), { recursive: true });
    fs.writeFileSync(path.join(h, ...p), "x");
  };
  put(".claude", ".credentials.json");
  put(".codex", "auth.json");
  put(".pi", "agent", "auth.json");
  put(".claude", "projects", "s.jsonl");
  assert.equal(box.forgetLogins(h).length, 3);
  assert.ok(!fs.existsSync(path.join(h, ".codex", "auth.json")));
  assert.ok(fs.existsSync(path.join(h, ".claude", "projects", "s.jsonl")), "the session transcript stays");
  assert.deepEqual(box.forgetLogins(h), []);
});
