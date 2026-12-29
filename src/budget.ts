// Context budgets: how full a session may get before the fleet continues it in a new one.
//
// A budget is a context size: the tokens the model read and wrote in its latest call, not the total
// spent. It comes from the persona (`budget: 120k` in factory.yaml), else the settings workerBudget
// and leadBudget; 0 means none. The size is read after each tool call and at the end of each turn:
// Claude Code and Codex write it to their transcript (named in every hook event), and Pi's extension
// sends it with the event.
//
//   at the budget      the turn finishes. The session is then done: its intent is written, and its next
//                      message starts a new session with the same persona, task and worktree.
//   25% over it        a turn still running is stopped after its current tool call, and the new session
//                      continues it. After MAX_CUTS in a row without a word from the lead, it waits.
//
// fleet.ts decides when (sessionFull, cutTurn, handoff); this file holds the parts without state.

import type { Attempt, HarnessId, Message, Task } from "./db.ts";
import { shortSession } from "./knowledge.ts";

export const OVER = 1.25;
export const MAX_CUTS = 3;
/** A session that starts this close to its budget would be replaced at once, again and again: the budget is not applied. */
export const TOO_SMALL = 0.75;

/** "120k", "1.5m", 120000; blank, 0 or "off" is no budget. */
export function parseBudget(v: unknown): number {
  const s = String(v ?? "").trim().toLowerCase();
  if (!s || s === "off") return 0;
  const m = /^(\d+(?:\.\d+)?)([km]?)$/.exec(s);
  if (!m) throw new Error(`a budget is a number of tokens like 120k, or 0 for none (got "${s}")`);
  return Math.round(Number(m[1]) * (m[2] === "k" ? 1000 : m[2] === "m" ? 1_000_000 : 1));
}

export function tokensText(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

/** The context size after the last model call in the end of a transcript, or null when it shows none. */
export function contextTokens(harness: HarnessId, tail: string): number | null {
  const mark = harness === "claude" ? '"usage"' : '"token_count"';
  const lines = tail.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes(mark)) continue;
    let e: Record<string, any>;
    try {
      e = JSON.parse(lines[i]);
    } catch {
      continue; // the first line of the tail may be cut, the last one half written
    }
    let n = 0;
    if (harness === "claude") {
      if (e.type !== "assistant" || e.isSidechain) continue; // a subagent has a context of its own
      const u = e.message?.usage ?? {};
      n = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
    } else {
      const u = e.payload?.info?.last_token_usage ?? {};
      n = u.total_tokens ?? (u.input_tokens ?? 0) + (u.output_tokens ?? 0);
    }
    if (n > 0) return n;
  }
  return null;
}

const END = "End of the handover.";

/** What a new session's first input says beyond the handover: the messages that came with it. */
export function afterHandover(input: string): string {
  const i = input.indexOf(END);
  return i < 0 ? input : input.slice(i + END.length).trim();
}

type Handover = {
  from: Attempt;
  /** The intent as text, or why there is none. */
  intent: string;
  cut: boolean;
};

function intentPart(h: Handover): string {
  return `What that session did, as the fleet summarized it (a guide, not evidence):\n${h.intent}`;
}

/** The first message of a worker's new session. `told`: what the lead said to the earlier sessions, oldest first. */
export function workerHandover(h: Handover & { taskText: string; told: Message[]; reported: string | null }): string {
  const id = shortSession(h.from.session_id);
  const told = h.told.map((m) => `- ${m.text}`).join("\n");
  return [
    `You take over a task from your own earlier session ${id}, which reached its context budget${h.cut ? " in the middle of a turn and was stopped there" : ""}. You work in the same worktree, with everything it changed. Look at the state of the worktree (git status, git diff) before you change anything.`,
    `The task:\n${h.taskText}`,
    told ? `What the lead told the earlier session, oldest first:\n${told.length > 20_000 ? `…${told.slice(-20_000)}` : told}` : "",
    intentPart(h),
    h.reported ? `It had already reported: ${h.reported}` : "",
    `When you need more, open one of its turns with the fleet tool read_session (session ${id}, position such as t3); you do not need to read it whole.`,
    END,
  ].filter(Boolean).join("\n\n");
}

/** The first message of the lead's new session. `said`: the developer's last inputs, oldest first. */
export function leadHandover(h: Handover & { said: string[]; tasks: (Task & { group: string })[] }): string {
  const id = shortSession(h.from.session_id);
  return [
    `[fleet] You take over as the lead from your own earlier session ${id}, which reached its context budget. The developer's policies and the fleet's memory are in your instructions.`,
    intentPart(h),
    h.said.length ? `The developer's last messages to it, oldest first:\n${h.said.map((s) => `- ${s}`).join("\n")}` : "",
    h.tasks.length ? `Open tasks:\n${h.tasks.map((t) => `- ${t.id} (${t.title}): ${t.group}`).join("\n")}` : "There are no open tasks.",
    `Tell the developer in one line that you continue in a new session. ${h.cut ? "The earlier session was stopped in the middle of a turn: check with fleet_status what it had already done, then finish that turn's work." : "Then wait for them, or for the next notice."}`,
    END,
  ].filter(Boolean).join("\n\n");
}
