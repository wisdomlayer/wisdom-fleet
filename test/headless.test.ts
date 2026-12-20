import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { makeRepo, tmpDir } from "./helpers.ts";
import { claude } from "../src/harness/claude.ts";
import { codex } from "../src/harness/codex.ts";
import { pi } from "../src/harness/pi.ts";
import type { SeatPlan } from "../src/harness/types.ts";
import { formatLine, formatStream, lastTurn } from "../src/stream.ts";
import { createEgressProxy, hostAllowed, splitTarget } from "../src/egress-proxy.ts";
import * as box from "../src/sandbox.ts";

const SETTINGS: Record<string, string> = { claudeBin: "claude-not-installed", codexBin: "codex-not-installed", piBin: "pi-not-installed", codexSandbox: "workspace-write" };

function plan(over: Partial<SeatPlan> = {}): SeatPlan {
  return {
    attemptId: "a1", role: "worker", cwd: path.join(tmpDir("wt"), "t1-1"), repo: makeRepo({ "a.txt": "a\n" }), seatDir: tmpDir("seat"),
    sessionId: "11111111-2222-3333-4444-555555555555", resume: false, firstPrompt: null,
    instructions: "You are a fleet worker.", fleetEnv: { FLEET_URL: "http://127.0.0.1:1", FLEET_ATTEMPT: "a1", FLEET_TOKEN: "tok" },
    model: "", setting: (k) => SETTINGS[k] ?? "", sandbox: null, headless: true, prompt: "Do the task", ...over,
  };
}

// ---------------------------------------------------------------- headless command lines

test("Claude Code headless: print mode with JSON events, the prompt on stdin, and no questions to a person", () => {
  const l = claude.prepare(plan());
  for (const f of ["-p", "--verbose"]) assert.ok(l.args.includes(f), f);
  assert.equal(l.args[l.args.indexOf("--output-format") + 1], "stream-json");
  assert.equal(l.args[l.args.indexOf("--session-id") + 1], "11111111-2222-3333-4444-555555555555");
  assert.equal(l.stdin, "Do the task");
  assert.ok(!l.args.includes("Do the task"), "the prompt is never an argument");
  assert.ok(l.args.slice(l.args.indexOf("--disallowedTools") + 1).includes("AskUserQuestion"));
  const resumed = claude.prepare(plan({ resume: true }));
  assert.equal(resumed.args[resumed.args.indexOf("--resume") + 1], "11111111-2222-3333-4444-555555555555");
});

test("Codex headless: exec --json reads the prompt from stdin; resume names the thread; no approvals", () => {
  const first = codex.prepare(plan({ sessionId: null }));
  const i = first.args.indexOf("exec");
  assert.ok(i >= 0);
  assert.ok(first.args.includes("--json"));
  assert.equal(first.args.at(-1), "-");
  assert.equal(first.stdin, "Do the task");
  assert.ok(!first.promptInArgs);
  assert.ok(first.args.includes('approval_policy="never"'));
  assert.ok(first.args.includes("--dangerously-bypass-hook-trust"));
  assert.ok(!first.args.includes("-s") && !first.args.includes("-a"), "exec resume rejects -s and -a");

  const again = codex.prepare(plan({ sessionId: "019a-thread", resume: true }));
  const j = again.args.indexOf("exec");
  assert.equal(again.args[j + 1], "resume");
  assert.deepEqual(again.args.slice(-2), ["019a-thread", "-"]);
});

test("Pi headless: print mode with JSON events and the prompt on stdin", () => {
  const l = pi.prepare(plan());
  assert.ok(l.args.includes("-p"));
  assert.equal(l.args[l.args.indexOf("--mode") + 1], "json");
  assert.equal(l.stdin, "Do the task");
});

// ---------------------------------------------------------------- the output stream

const MARK = (n: number) => JSON.stringify({ type: "fleet.turn", n, at: "2026-12-20T10:00:00.000Z", from: "lead", prompt: `prompt ${n}` });

test("stream: each harness's events become readable lines, and a turn marker heads each turn", () => {
  assert.equal(formatLine("claude", MARK(1))[0].kind, "turn");
  assert.match(formatLine("claude", MARK(1))[0].text, /turn 1 · lead[\s\S]*prompt 1/);
  const claudeOut = formatStream("claude", [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Reading" }, { type: "tool_use", name: "Bash", input: { command: "npm test" } }] } }),
    JSON.stringify({ type: "system", subtype: "permission_denied", tool_name: "Bash" }),
    JSON.stringify({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.01 }),
  ].join("\n"));
  assert.deepEqual(claudeOut.map((l) => l.kind), ["text", "tool", "error", "result"]);
  assert.match(claudeOut[1].text, /npm test/);

  const codexOut = formatStream("codex", [
    JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "ls" } }),
    JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "ls", exit_code: 2, aggregated_output: "nope" } }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Done." } }),
    JSON.stringify({ type: "turn.completed" }),
  ].join("\n"));
  assert.deepEqual(codexOut.map((l) => l.kind), ["tool", "error", "text", "result"]);

  const piOut = formatStream("pi", JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "401 key expired" } }));
  assert.equal(piOut[0].kind, "error");
  assert.equal(formatLine("pi", "not json at all")[0].text, "not json at all");
});

test("lastTurn reads only the last turn: finished, failed, or cut off", () => {
  const ok = [MARK(1), JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "boom" }), MARK(2), JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "All done" }] } }), JSON.stringify({ type: "result", subtype: "success", is_error: false })].join("\n");
  assert.deepEqual(lastTurn("claude", ok), { finished: true, error: null, lastText: "All done" });
  const failed = [MARK(1), JSON.stringify({ type: "turn.failed", error: { message: "rate limited" } })].join("\n");
  assert.deepEqual(lastTurn("codex", failed), { finished: true, error: "rate limited", lastText: null });
  const cut = [MARK(1), JSON.stringify({ type: "result", subtype: "success", is_error: false }), MARK(2)].join("\n");
  assert.equal(lastTurn("claude", cut).finished, false, "a finished earlier turn does not count for the last one");
});

// ---------------------------------------------------------------- network and resources

test("allowlist hosts: exact names and *. for subdomains only; targets split with their port", () => {
  assert.ok(hostAllowed("api.anthropic.com", ["api.anthropic.com"]));
  assert.ok(hostAllowed("API.Anthropic.com", ["api.anthropic.com"]));
  assert.ok(hostAllowed("registry.npmjs.org", ["*.npmjs.org"]));
  assert.ok(!hostAllowed("npmjs.org.evil.com", ["*.npmjs.org"]));
  assert.ok(!hostAllowed("evilanthropic.com", ["*.anthropic.com"]));
  assert.ok(!hostAllowed("example.com", box.DEFAULT_ALLOW));
  assert.deepEqual(splitTarget("example.com:443", 80), { host: "example.com", port: 443 });
  assert.deepEqual(splitTarget("example.com", 443), { host: "example.com", port: 443 });
});

test("the egress proxy tunnels only to allowed hosts on 443, forwards plain HTTP only to the daemon, and logs denials", async () => {
  const target = http.createServer((_req, res) => res.end("daemon ok"));
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  const daemon = `127.0.0.1:${(target.address() as AddressInfo).port}`;
  const denied: string[] = [];
  const proxy = createEgressProxy({ allow: ["api.anthropic.com"], allowHttp: [daemon], log: (l) => denied.push(l) });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  const port = (proxy.address() as AddressInfo).port;

  const connect = (to: string) =>
    new Promise<string>((resolve, reject) => {
      const s = net.connect(port, "127.0.0.1", () => s.write(`CONNECT ${to} HTTP/1.1\r\nHost: ${to}\r\n\r\n`));
      s.once("data", (d) => {
        resolve(d.toString().split("\r\n")[0]);
        s.destroy();
      });
      s.once("error", reject);
    });
  const get = (url: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const u = new URL(url);
      http.get({ host: "127.0.0.1", port, path: url, headers: { host: u.host } }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode!, body }));
      }).on("error", reject);
    });

  try {
    assert.match(await connect("example.com:443"), / 403 /);
    assert.match(await connect("api.anthropic.com:22"), / 403 /, "allowed hosts only on 443");
    assert.equal((await get(`http://${daemon}/x`)).body, "daemon ok");
    assert.equal((await get("http://example.com/")).status, 403);
    assert.ok(denied.some((l) => l === "DENY example.com:443"), denied.join("; "));
    assert.ok(denied.some((l) => l.startsWith("DENY example.com:80")), denied.join("; "));

    // Clients that hang up hard (TCP reset) mid-request must not take the proxy down.
    for (const to of ["example.com:443", daemon]) {
      await new Promise<void>((resolve) => {
        // Reset after the proxy has answered (403, or the tunnel opening), as a dropped client does.
        const s = net.connect(port, "127.0.0.1", () => s.write(`CONNECT ${to} HTTP/1.1\r\nHost: ${to}\r\n\r\n`));
        s.once("data", () => {
          s.resetAndDestroy();
          resolve();
        });
        s.on("error", () => resolve());
      });
    }
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await get(`http://${daemon}/x`)).body, "daemon ok", "still serving after resets");
  } finally {
    proxy.close();
    target.close();
  }
});

test("network and limit settings are validated; none is refused because the agent needs its model", () => {
  assert.deepEqual(box.networkFrom("", ""), { kind: "open" });
  const al = box.networkFrom("allowlist", "github.com, *.npmjs.org");
  assert.equal(al.kind, "allowlist");
  assert.ok(al.kind === "allowlist" && al.hosts.includes("github.com") && al.hosts.includes("*.npmjs.org") && al.hosts.includes("api.anthropic.com"));
  assert.deepEqual(box.networkFrom("my-net", ""), { kind: "named", name: "my-net" });
  assert.throws(() => box.networkFrom("none", ""), /allowlist/);
  assert.throws(() => box.networkFrom("bad name;rm", ""), /network name/);

  const s: Record<string, string> = { sandboxCpus: "1.5", sandboxMemory: "4g", sandboxPids: "512" };
  assert.deepEqual(box.resourcesFrom((k) => s[k] ?? ""), { cpus: "1.5", memory: "4g", pids: "512" });
  assert.deepEqual(box.resourcesFrom(() => ""), {});
  assert.throws(() => box.resourcesFrom((k) => (k === "sandboxCpus" ? "lots" : "")), /sandboxCpus/);
  assert.throws(() => box.resourcesFrom((k) => (k === "sandboxMemory" ? "4 gigs" : "")), /sandboxMemory/);
  assert.throws(() => box.resourcesFrom((k) => (k === "sandboxPids" ? "4" : "")), /sandboxPids/);
});

test("container flags: limits, the egress network without a host route, and the proxy environment", () => {
  const spec = { name: "c", image: "i", mounts: [], labels: {} };
  const open = box.runFlags("docker", { ...spec, resources: { cpus: "2", memory: "4g", pids: "256" } });
  assert.ok(open.includes("host.docker.internal:host-gateway"));
  assert.equal(open[open.indexOf("--cpus") + 1], "2");
  assert.equal(open[open.indexOf("--memory") + 1], "4g");
  assert.equal(open[open.indexOf("--memory-swap") + 1], "4g", "no swap beyond the memory limit");
  assert.equal(open[open.indexOf("--pids-limit") + 1], "256");
  assert.ok(!open.includes("--network"));

  const locked = box.runFlags("docker", { ...spec, network: { kind: "allowlist", hosts: ["api.anthropic.com"] }, env: box.proxyEnv() });
  assert.equal(locked[locked.indexOf("--network") + 1], box.EGRESS_NETWORK);
  assert.ok(!locked.includes("host.docker.internal:host-gateway"), "on the internal network only the proxy reaches out");
  assert.ok(locked.includes(`HTTPS_PROXY=http://${box.PROXY_ALIAS}:${box.PROXY_PORT}`));
  assert.ok(locked.includes("NODE_USE_ENV_PROXY=1"));

  const named = box.runFlags("podman", { ...spec, network: { kind: "named", name: "lab" } });
  assert.equal(named[named.indexOf("--network") + 1], "lab");
});
