// The fleet's MCP bridge: a stdio MCP server that every seat's harness starts (Claude Code via
// --mcp-config, Codex via -c mcp_servers.fleet, Pi via the fleet extension). Hand-written JSON-RPC.
//
// A worker gets ask_human (a question that waits in the inbox while other agents keep running),
// read_intent and read_session (earlier sessions), remember (a fact for later workers; the fleet adds
// its source) and report (a structured claim the
// fleet checks against Wisdom's evidence). The lead gets the
// tools to run the fleet (tools.ts); its calls are carried out by the daemon.
// Permission prompts do not come through here: the harness's PermissionRequest hook carries them.
//
// Environment (set by the daemon when it launches the seat):
//   FLEET_URL      daemon base URL, e.g. http://127.0.0.1:7480
//   FLEET_TOKEN    this seat's own token: it proves which attempt is calling
//   FLEET_ATTEMPT  the attempt this seat belongs to
//   FLEET_ROLE     worker or lead

import { createInterface } from "node:readline";
import { toolsFor } from "./tools.ts";

const URL_BASE = process.env.FLEET_URL ?? "";
const TOKEN = process.env.FLEET_TOKEN ?? "";
const ATTEMPT = process.env.FLEET_ATTEMPT ?? "";
const ROLE = process.env.FLEET_ROLE ?? "worker";

type Json = Record<string, unknown>;

export const TOOLS = toolsFor(ROLE);

async function post(path: string, body: Json): Promise<Json> {
  const res = await fetch(`${URL_BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, "x-fleet-attempt": ATTEMPT },
    body: JSON.stringify({ attempt: ATTEMPT, ...body }),
  });
  if (!res.ok) throw new Error(`fleet daemon ${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as Json;
}

/** Open an interaction and wait (long-poll) until it is resolved. */
async function waitForHuman(kind: string, payload: Json): Promise<Json> {
  const opened = await post("/internal/interactions", { kind, payload });
  const id = opened.id as string;
  for (;;) {
    try {
      const r = await post(`/internal/interactions/${id}/wait`, {});
      if (r.state === "resolved") return (r.resolution ?? {}) as Json;
      if (r.state === "cancelled") return { cancelled: true };
    } catch {
      // Daemon restarting: keep waiting. The interaction is durable on its side.
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

export async function callTool(name: string, args: Json): Promise<string> {
  if (name === "ask_human") {
    const res = await waitForHuman("question", { question: args.question, options: args.options ?? [] });
    if (res.cancelled) return "The question was cancelled. Continue with your best judgment and say so in your report.";
    const by = res.by === "lead" ? " (answered by the fleet's lead)" : "";
    return `${String(res.answer ?? "")}${by}`;
  }
  if (name === "report" && ROLE !== "lead") {
    await post("/internal/reports", { report: args });
    return "Report received. Stop here; the fleet will review it.";
  }
  if (name === "remember" && ROLE !== "lead") {
    const r = await post("/internal/memory", { fact: args.fact });
    return String(r.text ?? "");
  }
  if ((name === "read_intent" || name === "read_session") && ROLE !== "lead") {
    const r = await post("/internal/worker", { tool: name, args });
    return String(r.text ?? "");
  }
  if (ROLE === "lead" && TOOLS.some((t) => t.name === name)) {
    const r = await post("/internal/lead", { tool: name, args });
    return String(r.text ?? "");
  }
  throw new Error(`unknown tool ${name}`);
}

function send(msg: Json) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handle(msg: Json) {
  const id = msg.id as number | string | undefined;
  const method = msg.method as string;
  if (id === undefined) return; // notification
  try {
    if (method === "initialize") {
      const params = (msg.params ?? {}) as Json;
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "fleet", version: "0.2.0" },
        },
      });
    } else if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    } else if (method === "tools/call") {
      const params = (msg.params ?? {}) as Json;
      const text = await callTool(params.name as string, (params.arguments ?? {}) as Json);
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
    } else if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} });
    } else {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
    }
  } catch (err) {
    send({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: String(err instanceof Error ? err.message : err) }] } });
  }
}

if (import.meta.main) {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg: Json;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    void handle(msg);
  });
}
