// A headless worker's output, made readable.
//
// Each worker attempt has one stream file (seats/<attempt>/stream.ndjson): before each turn the
// fleet writes a marker line ({"type":"fleet.turn",…}), then the harness's own JSON events follow:
//   Claude Code  claude -p --output-format stream-json   system/init, assistant, user, result
//   Codex        codex exec --json                       thread.started, item.*, turn.completed|failed
//   Pi           pi -p --mode json                       session, message_end, tool_execution_*, agent_end
// The board shows the formatted lines; the fleet reads a turn's outcome from them.

import type { HarnessId } from "./db.ts";

export type OutLine = { kind: "turn" | "text" | "tool" | "result" | "error" | "info"; text: string };

const clip = (s: string, n = 400) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").trim();

function toolSummary(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const pick = i.command ?? i.cmd ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.question ?? i.description ?? "";
  const s = typeof pick === "string" ? pick : Array.isArray(pick) ? pick.join(" ") : JSON.stringify(pick);
  return `${name}${s ? ` ${clip(oneLine(s), 160)}` : ""}`;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c: { type?: string; text?: string }) => (c?.type === "text" ? c.text ?? "" : "")).join("\n");
}

function claudeLines(e: Record<string, any>): OutLine[] {
  if (e.type === "system" && e.subtype === "init") return [{ kind: "info", text: `session ${String(e.session_id ?? "").slice(0, 8)} · ${e.model ?? ""}` }];
  if (e.type === "system" && e.subtype === "permission_denied") return [{ kind: "error", text: `permission denied: ${e.tool_name ?? "a tool"}` }];
  if (e.type === "assistant") {
    const out: OutLine[] = [];
    for (const c of e.message?.content ?? []) {
      if (c?.type === "text" && c.text?.trim()) out.push({ kind: "text", text: c.text.trim() });
      else if (c?.type === "tool_use") out.push({ kind: "tool", text: `→ ${toolSummary(c.name, c.input)}` });
    }
    return out;
  }
  if (e.type === "user") {
    const out: OutLine[] = [];
    for (const c of e.message?.content ?? []) {
      if (c?.type !== "tool_result") continue;
      // Content that is not text (a tool reference from ToolSearch, an image) has no words to show.
      const t = oneLine(textOf(c.content) || (typeof c.content === "string" ? c.content : "")) || "(done)";
      out.push(c.is_error ? { kind: "error", text: `  ✗ ${clip(t, 300)}` } : { kind: "info", text: `  ✓ ${clip(t, 160)}` });
    }
    return out;
  }
  if (e.type === "result") {
    const cost = typeof e.total_cost_usd === "number" ? ` · $${e.total_cost_usd.toFixed(4)}` : "";
    if (e.is_error || e.subtype !== "success") return [{ kind: "error", text: `turn failed: ${clip(oneLine(e.result ?? e.subtype ?? "error"), 300)}${cost}` }];
    return [{ kind: "result", text: `turn finished${cost}` }];
  }
  return [];
}

function codexLines(e: Record<string, any>): OutLine[] {
  if (e.type === "thread.started") return [{ kind: "info", text: `session ${String(e.thread_id ?? "").slice(0, 8)}` }];
  if (e.type === "turn.completed") return [{ kind: "result", text: "turn finished" }];
  if (e.type === "turn.failed") return [{ kind: "error", text: `turn failed: ${clip(oneLine(e.error?.message ?? "error"), 300)}` }];
  if (e.type === "error") return [{ kind: "error", text: clip(oneLine(e.message), 300) }];
  if (e.type !== "item.completed" && e.type !== "item.started") return [];
  const it = e.item ?? {};
  const done = e.type === "item.completed";
  switch (it.type) {
    case "agent_message":
      return done && it.text ? [{ kind: "text", text: String(it.text).trim() }] : [];
    case "command_execution":
      if (!done) return [{ kind: "tool", text: `→ ${clip(oneLine(it.command), 200)}` }];
      return [it.exit_code ? { kind: "error", text: `  ✗ exit ${it.exit_code}: ${clip(oneLine(it.aggregated_output), 300)}` } : { kind: "info", text: `  ✓ ${clip(oneLine(it.aggregated_output), 160)}` }];
    case "file_change":
      return done ? [{ kind: "tool", text: `→ edit ${(it.changes ?? []).map((c: { path?: string; kind?: string }) => `${c.kind ?? ""} ${c.path ?? ""}`.trim()).join(", ")}` }] : [];
    case "mcp_tool_call":
      return done ? [{ kind: "tool", text: `→ ${it.server ?? "mcp"}.${it.tool ?? ""}${it.status === "failed" ? " (failed)" : ""}` }] : [];
    case "web_search":
      return done ? [{ kind: "tool", text: `→ web search ${clip(oneLine(it.query), 160)}` }] : [];
    case "error":
      // Codex reports its own warnings (a bypass flag, missing model metadata) as error items.
      return done ? [{ kind: "info", text: `note: ${clip(oneLine(it.message), 200)}` }] : [];
    default:
      return [];
  }
}

function piLines(e: Record<string, any>): OutLine[] {
  if (e.type === "session") return [{ kind: "info", text: `session ${String(e.id ?? "").slice(0, 8)}` }];
  if (e.type === "tool_execution_start") return [{ kind: "tool", text: `→ ${toolSummary(e.toolName ?? "tool", e.args)}` }];
  if (e.type === "tool_execution_end") {
    const t = oneLine(textOf(e.result?.content) || (typeof e.result === "string" ? e.result : ""));
    return [e.isError ? { kind: "error", text: `  ✗ ${clip(t, 300)}` } : { kind: "info", text: `  ✓ ${clip(t, 160)}` }];
  }
  if (e.type === "message_end" && e.message?.role === "assistant") {
    const out: OutLine[] = [];
    const t = textOf(e.message.content).trim();
    if (t) out.push({ kind: "text", text: t });
    if (e.message.stopReason === "error") out.push({ kind: "error", text: `turn failed: ${clip(oneLine(e.message.errorMessage ?? "the model call failed"), 300)}` });
    return out;
  }
  if (e.type === "agent_end") return [{ kind: "result", text: "turn finished" }];
  return [];
}

/** Readable lines for one line of a stream file. Lines that are not JSON are shown as they are. */
export function formatLine(harness: HarnessId, raw: string): OutLine[] {
  const line = raw.trim();
  if (!line) return [];
  let e: Record<string, any>;
  try {
    e = JSON.parse(line);
  } catch {
    return [{ kind: "info", text: clip(line, 400) }];
  }
  if (e?.type === "fleet.turn") return [{ kind: "turn", text: `── turn ${e.n} · ${e.from ?? ""} · ${String(e.at ?? "").slice(11, 19)} ──\n${clip(String(e.prompt ?? ""), 1200)}` }];
  if (harness === "claude") return claudeLines(e);
  if (harness === "codex") return codexLines(e);
  return piLines(e);
}

export function formatStream(harness: HarnessId, text: string): OutLine[] {
  return text.split("\n").flatMap((l) => formatLine(harness, l));
}

/**
 * How the last turn in a stream ended: the harness's final error, if any, and its last words.
 * `finished` is true when the harness reported the end of its turn.
 */
export function lastTurn(harness: HarnessId, text: string): { finished: boolean; error: string | null; lastText: string | null } {
  const start = text.lastIndexOf('{"type":"fleet.turn"');
  const lines = formatStream(harness, start >= 0 ? text.slice(start) : text);
  let error: string | null = null;
  let lastText: string | null = null;
  let finished = false;
  for (const l of lines) {
    if (l.kind === "text") lastText = l.text;
    if (l.kind === "result") finished = true;
    if (l.kind === "error" && l.text.startsWith("turn failed: ")) {
      error = l.text.slice("turn failed: ".length);
      finished = true;
    }
  }
  return { finished, error, lastText };
}
