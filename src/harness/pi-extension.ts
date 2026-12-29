// The fleet's Pi extension. Pi loads it with `-e` in every Pi seat (see pi.ts).
//
// It does three things:
//   1. Relays Pi's lifecycle events to the fleet daemon in the shape of Claude Code's hooks
//      (SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop, SessionEnd), so the fleet
//      treats every harness alike.
//   2. Registers the fleet's MCP bridge (ask_human, remember and report for a worker, the fleet tools for
//      the lead), exposed directly to the model and allowed to wait a day for an answer.
//   3. For a worktree seat, loads Wisdom's own Pi extension as if Pi had started in the main
//      checkout: Wisdom finds its data folder from the working folder, and a worktree is outside it.
//
// It never stops Pi: a daemon that cannot be reached loses the event, nothing else.

import { pathToFileURL } from "node:url";

type Ctx = { cwd: string; sessionManager: { getSessionId(): string } };
type PiApi = {
  on(event: string, handler: (event: any, ctx: Ctx) => unknown): unknown;
  registerMcpServer(name: string, config: Record<string, unknown>): void;
};

const URL_BASE = process.env.FLEET_URL ?? "";
const TOKEN = process.env.FLEET_TOKEN ?? "";
const ATTEMPT = process.env.FLEET_ATTEMPT ?? "";

async function post(event: Record<string, unknown>) {
  try {
    await fetch(`${URL_BASE}/internal/hooks`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, "x-fleet-attempt": ATTEMPT },
      body: JSON.stringify({ attempt: ATTEMPT, event }),
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    /* the daemon may be restarting: Pi goes on */
  }
}

export default async function fleetExtension(pi: PiApi) {
  if (!URL_BASE || !ATTEMPT) return;

  const wisdom = process.env.FLEET_WISDOM_PI_EXTENSION;
  const repo = process.env.FLEET_REPO;
  if (wisdom && repo) {
    try {
      const mod = await import(pathToFileURL(wisdom).href);
      const here = process.cwd();
      process.chdir(repo); // Wisdom's factory looks for .wisdom/ from the working folder, synchronously
      try {
        mod.default(pi);
      } finally {
        process.chdir(here);
      }
    } catch {
      /* Wisdom not loadable: the session runs unrecorded, as it would without the fleet */
    }
  }

  pi.registerMcpServer("fleet", {
    command: process.env.FLEET_NODE ?? process.execPath,
    args: [process.env.FLEET_BRIDGE ?? ""],
    env: {
      FLEET_URL: URL_BASE,
      FLEET_TOKEN: TOKEN,
      FLEET_ATTEMPT: ATTEMPT,
      FLEET_ROLE: process.env.FLEET_ROLE ?? "worker",
      FLEET_HARNESS: "pi",
    },
    exposure: "direct",
    timeout: 86_400,
    description: "Wisdom Fleet: the fleet this agent works in (ask the developer, report results, coordinate workers).",
  });

  let session = "";
  let context = 0; // tokens of the last model call: the session's context size
  pi.on("session_start", async (event, ctx) => {
    session = ctx.sessionManager.getSessionId();
    await post({ hook_event_name: "SessionStart", session_id: session, source: event?.reason ?? "startup", cwd: ctx.cwd });
  });
  pi.on("input", async (event) => {
    await post({ hook_event_name: "UserPromptSubmit", session_id: session, prompt: String(event?.text ?? "") });
    return { action: "continue" };
  });
  pi.on("tool_call", async (event) => {
    if (event?.parentToolCallId) return; // nested calls are part of their parent
    void post({ hook_event_name: "PreToolUse", session_id: session, tool_name: event?.toolName, tool_input: event?.input ?? {}, tool_use_id: event?.toolCallId });
  });
  pi.on("tool_result", async (event) => {
    if (event?.parentToolCallId) return;
    void post({ hook_event_name: event?.isError ? "PostToolUseFailure" : "PostToolUse", session_id: session, tool_name: event?.toolName, tool_input: event?.input ?? {}, tool_use_id: event?.toolCallId, context_tokens: context });
  });
  // A run can end on a provider error (expired key, rate limit) that Pi shows only in its terminal.
  // Keep the last assistant message's text and error, and send them with Stop, as Codex does.
  let lastText = "";
  let lastError = "";
  pi.on("agent_start", async () => {
    lastText = "";
    lastError = "";
  });
  pi.on("message_end", async (event) => {
    const m = event?.message as { role?: string; content?: unknown; stopReason?: string; errorMessage?: string; usage?: { totalTokens?: number } } | undefined;
    if (m?.role !== "assistant") return;
    if (m.usage?.totalTokens) context = m.usage.totalTokens;
    const text = Array.isArray(m.content) ? m.content.filter((c: { type?: string }) => c?.type === "text").map((c: { text?: string }) => c.text ?? "").join("\n").trim() : "";
    if (text) lastText = text;
    lastError = m.stopReason === "error" ? String(m.errorMessage ?? "the model call failed") : "";
  });
  pi.on("agent_settled", async (event) => {
    await post({
      hook_event_name: "Stop", session_id: session, context_tokens: context,
      ...(lastText ? { last_assistant_message: lastText } : {}),
      ...(lastError ? { error: lastError } : {}),
      ...(event?.aborted ? { aborted: true } : {}),
    });
  });
  pi.on("session_shutdown", async () => {
    await post({ hook_event_name: "SessionEnd", session_id: session });
  });
}
