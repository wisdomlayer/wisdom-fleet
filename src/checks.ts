// Evidence checks: compare what a worker says with what Wisdom recorded.
//
// 1. Stale checks ("the tests passed before the last edit"): find the last recorded test or
//    check command and the last recorded edit; an edit after the last passing check means the
//    pass does not cover the code under review.
// 2. Claims vs evidence ("the worker says done with part of the task missing"): line up each
//    acceptance criterion with the worker's report, the recorded edits, the checks it claims
//    to have run, and any later instruction from the developer. The fleet never marks a
//    criterion as met: it shows what supports each claim and what is missing, and a person decides.
//
// Missing evidence alone never proves a worker skipped a step: recording gaps are shown.

import { MEMORY_FILE, POLICIES_FILE } from "./knowledge.ts";
import type { EvidenceCall, EvidencePatch, SessionEvidence } from "./wisdom.ts";

export const DEFAULT_CHECK_PATTERN =
  /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|check|lint|typecheck|build)\b|vitest|jest|pytest|mocha|tsc\b|eslint|cargo\s+(?:test|check|clippy)|go\s+(?:test|vet)|node\s+--test|dotnet\s+test|mvn\s+\S*\s*test|gradlew?\s+\S*\s*test|rspec|phpunit|make\s+(?:test|check))/i;

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell", "shell", "exec_command", "local_shell"]);

export type Position = { turn: number; call: string; order: number };

function commandOf(c: EvidenceCall): string {
  const i = c.input ?? {};
  const cmd = i.command ?? i.cmd ?? i.script;
  return typeof cmd === "string" ? cmd : Array.isArray(cmd) ? cmd.join(" ") : "";
}

function filesOf(c: EvidenceCall, patches: EvidencePatch[]): string[] {
  const own = patches.filter((p) => p.turn === c.turn && c.patches.includes(p.id)).map((p) => p.file);
  if (own.length) return own;
  const fp = c.input?.file_path ?? c.input?.notebook_path ?? c.input?.path ?? (EDIT_TOOLS.has(c.tool) ? c.target : null);
  return typeof fp === "string" ? [fp] : [];
}

export function isCheckCall(c: EvidenceCall, pattern: RegExp, configured?: string | null): boolean {
  if (!SHELL_TOOLS.has(c.tool)) return false;
  const cmd = commandOf(c);
  if (!cmd) return false;
  if (configured && cmd.includes(configured)) return true;
  return pattern.test(cmd);
}

const isFleetFile = (f: string) => [POLICIES_FILE, MEMORY_FILE].includes(f.replaceAll("\\", "/"));

/** The fleet wrote its policies or memory while this call ran (remember, or another agent's): not this worker's edit. */
function fleetWrote(c: EvidenceCall, patches: EvidencePatch[]): boolean {
  const files = EDIT_TOOLS.has(c.tool) ? [] : filesOf(c, patches);
  return files.length > 0 && files.every(isFleetFile);
}

/** An edit that happened: an observed patch, or an edit tool that finished ok (not pending, denied or failed). */
export function isEditCall(c: EvidenceCall): boolean {
  return c.patches.length > 0 || (EDIT_TOOLS.has(c.tool) && c.status === "ok");
}

export type StaleVerdict = "fresh" | "stale" | "failing" | "no_checks" | "no_edits" | "not_recorded";

export type StaleResult = {
  verdict: StaleVerdict;
  summary: string;
  lastCheck: { position: Position; command: string; status: string } | null;
  lastEdit: { position: Position; files: string[] } | null;
  editsAfterCheck: { position: Position; tool: string; files: string[] }[];
  outsideCalls: string[]; // files changed while no tool ran
  gaps: string[];
};

function ordered(ev: SessionEvidence): { call: EvidenceCall; pos: Position }[] {
  const out: { call: EvidenceCall; pos: Position }[] = [];
  let order = 0;
  for (const t of ev.turns) for (const c of t.calls) out.push({ call: c, pos: { turn: t.n, call: c.id, order: order++ } });
  return out;
}

export function staleCheck(ev: SessionEvidence, opts: { pattern?: RegExp; checkCommand?: string | null } = {}): StaleResult {
  const pattern = opts.pattern ?? DEFAULT_CHECK_PATTERN;
  const base = { lastCheck: null, lastEdit: null, editsAfterCheck: [], outsideCalls: [], gaps: ev.gaps };
  if (!ev.found) return { ...base, verdict: "not_recorded", summary: `Wisdom has no recording of this session${ev.error ? ` (${ev.error})` : ""}.` };

  const patches = ev.turns.flatMap((t) => t.patches);
  const calls = ordered(ev);
  const outsideCalls = patches.filter((p) => !p.during && !isFleetFile(p.file)).map((p) => `t${p.turn} ${p.file}`);

  const checks = calls.filter((x) => isCheckCall(x.call, pattern, opts.checkCommand));
  const edits = calls.filter((x) => isEditCall(x.call) && !fleetWrote(x.call, patches) && !isCheckCall(x.call, pattern, opts.checkCommand));
  const lastEditX = edits.at(-1);
  const lastEdit = lastEditX ? { position: lastEditX.pos, files: filesOf(lastEditX.call, patches) } : null;

  if (checks.length === 0) {
    return {
      ...base,
      outsideCalls,
      lastEdit,
      verdict: edits.length ? "no_checks" : "no_edits",
      summary: edits.length ? "The worker edited files but no test or check command was recorded." : "No edits and no checks were recorded.",
    };
  }
  const lastCheckX = checks.at(-1)!;
  const lastCheck = { position: lastCheckX.pos, command: commandOf(lastCheckX.call), status: lastCheckX.call.status };
  const lastPassing = [...checks].reverse().find((x) => x.call.status === "ok");
  const ref = lastPassing ?? lastCheckX;
  const editsAfterCheck = edits
    .filter((x) => x.pos.order > ref.pos.order)
    .map((x) => ({ position: x.pos, tool: x.call.tool, files: filesOf(x.call, patches) }));

  let verdict: StaleVerdict;
  let summary: string;
  if (lastCheckX.call.status !== "ok" && (!lastPassing || editsAfterCheck.length > 0)) {
    verdict = "failing";
    summary = `The last recorded check (t${lastCheck.position.turn}/${lastCheck.position.call}) did not pass${editsAfterCheck.length ? ", and files changed after the last passing one" : ""}.`;
  } else if (editsAfterCheck.length > 0) {
    verdict = "stale";
    const files = [...new Set(editsAfterCheck.flatMap((e) => e.files))];
    summary = `${editsAfterCheck.length} edit(s) came after the last passing check (t${ref.pos.turn}/${ref.pos.call})${files.length ? `: ${files.slice(0, 6).join(", ")}` : ""}. That pass does not cover them: rerun.`;
  } else if (lastCheckX.call.status !== "ok") {
    verdict = "failing";
    summary = `The last recorded check (t${lastCheck.position.turn}/${lastCheck.position.call}) did not pass.`;
  } else {
    verdict = "fresh";
    summary = `The last recorded check (t${ref.pos.turn}/${ref.pos.call}) passed after the last recorded edit.`;
  }
  if (outsideCalls.length) summary += ` ${outsideCalls.length} change(s) were observed while no tool ran.`;
  return { verdict, summary, lastCheck, lastEdit, editsAfterCheck, outsideCalls, gaps: ev.gaps };
}

export type ReportCriterion = { criterion: string; status: "done" | "partial" | "not_done"; evidence?: string };
export type WorkerReport = { summary?: string; criteria?: ReportCriterion[]; checks_run?: string[] };

export type CriterionVerdict = "supported" | "open" | "unsupported" | "unreported";

export type ClaimsResult = {
  verdict: "no_report" | "open_items" | "needs_review";
  summary: string;
  criteria: {
    criterion: string;
    claim: ReportCriterion["status"] | "unreported";
    workerEvidence: string;
    verdict: CriterionVerdict;
    note: string;
  }[];
  claimedChecks: { command: string; recorded: boolean; afterLastEdit: boolean | null }[];
  laterInstructions: { turn: number; text: string }[];
  unrecordedFiles: string[]; // in the diff but never observed by Wisdom
};

/** Same file, allowing one side to be absolute or deeper: compares whole path segments. */
export function samePath(a: string, b: string): boolean {
  const x = a.replaceAll("\\", "/").toLowerCase();
  const y = b.replaceAll("\\", "/").toLowerCase();
  return x === y || x.endsWith("/" + y) || y.endsWith("/" + x);
}

function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Best-effort match of a report line to a task criterion. */
function matchCriterion(criterion: string, items: ReportCriterion[]): ReportCriterion | undefined {
  const c = norm(criterion);
  const exact = items.find((i) => norm(i.criterion) === c);
  if (exact) return exact;
  const words = new Set(c.split(" ").filter((w) => w.length > 2));
  let best: { item: ReportCriterion; score: number } | undefined;
  for (const item of items) {
    const iw = norm(item.criterion).split(" ").filter((w) => w.length > 2);
    if (!iw.length || !words.size) continue;
    const overlap = iw.filter((w) => words.has(w)).length / Math.max(words.size, iw.length);
    if (overlap >= 0.5 && (!best || overlap > best.score)) best = { item, score: overlap };
  }
  return best?.item;
}

export function claimsCheck(input: {
  criteria: string[];
  report: WorkerReport | null;
  evidence: SessionEvidence;
  diffFiles: string[];
  firstPrompt: string;
  pattern?: RegExp;
  checkCommand?: string | null;
}): ClaimsResult {
  const { evidence: ev, report } = input;
  const pattern = input.pattern ?? DEFAULT_CHECK_PATTERN;
  const calls = ordered(ev);
  const patches = ev.turns.flatMap((t) => t.patches);
  const edits = calls.filter((x) => isEditCall(x.call) && !fleetWrote(x.call, patches) && !isCheckCall(x.call, pattern, input.checkCommand));
  const lastEditOrder = edits.at(-1)?.pos.order ?? -1;
  const editedFiles = new Set(edits.flatMap((x) => filesOf(x.call, patches)).map((f) => f.replaceAll("\\", "/")));

  // Later instructions: every turn input after the first one, in the recorded order.
  const laterInstructions = ev.turns
    .slice(1)
    .map((t) => ({ turn: t.n, text: t.input }))
    .filter((t) => t.text && !/^<task-notification>/.test(t.text));

  const items = report?.criteria ?? [];
  const criteria = input.criteria.map((criterion) => {
    const item = matchCriterion(criterion, items);
    if (!item) {
      return { criterion, claim: "unreported" as const, workerEvidence: "", verdict: "unreported" as CriterionVerdict, note: report ? "The report does not mention this criterion." : "No report yet." };
    }
    if (item.status !== "done") {
      return { criterion, claim: item.status, workerEvidence: item.evidence ?? "", verdict: "open" as CriterionVerdict, note: `The worker says ${item.status.replace("_", " ")}.` };
    }
    if (edits.length === 0 && input.diffFiles.length === 0) {
      return { criterion, claim: item.status, workerEvidence: item.evidence ?? "", verdict: "unsupported" as CriterionVerdict, note: "Claimed done, but no edit was recorded and the diff is empty." };
    }
    const mentioned = (item.evidence ?? "").match(/[\w./\\-]+\.[a-z0-9]{1,6}\b/gi) ?? [];
    const missing = mentioned.filter((m) => {
      const f = m.replaceAll("\\", "/");
      return ![...editedFiles, ...input.diffFiles].some((e) => samePath(e, f));
    });
    if (missing.length) {
      return { criterion, claim: item.status, workerEvidence: item.evidence ?? "", verdict: "unsupported" as CriterionVerdict, note: `Cites ${missing.join(", ")}, which the recording and diff do not show changed. Check by hand.` };
    }
    return { criterion, claim: item.status, workerEvidence: item.evidence ?? "", verdict: "supported" as CriterionVerdict, note: "Claimed done, with recorded edits. A person still judges whether it meets the criterion." };
  });

  // Report items that match no criterion are surfaced too (scope the worker added on its own).
  for (const item of items) {
    if (!input.criteria.some((c) => matchCriterion(c, [item]))) {
      criteria.push({ criterion: `(extra) ${item.criterion}`, claim: item.status, workerEvidence: item.evidence ?? "", verdict: item.status === "done" ? "supported" : "open", note: "Not one of the task's criteria." });
    }
  }

  const claimedChecks = (report?.checks_run ?? []).map((command) => {
    // Workers often wrap the command in prose: "npm test (run after the last edit; exit 0)".
    const wants = [command, command.split(/\s[(:;—–-]\s?|\s\(|[(;]/)[0]].map(norm).filter((w) => w.length >= 3);
    const hit = [...calls].reverse().find((x) => {
      if (!SHELL_TOOLS.has(x.call.tool)) return false;
      const rec = norm(commandOf(x.call));
      return rec.length >= 3 && wants.some((w) => rec.includes(w) || w.includes(rec));
    });
    return { command, recorded: !!hit, afterLastEdit: hit ? hit.pos.order > lastEditOrder : null };
  });

  const observed = new Set(patches.map((p) => p.file.replaceAll("\\", "/")));
  const unrecordedFiles = ev.found ? input.diffFiles.filter((f) => ![...observed].some((o) => samePath(o, f))) : [];

  const open = criteria.filter((c) => c.verdict !== "supported");
  const fakeChecks = claimedChecks.filter((c) => !c.recorded || c.afterLastEdit === false);
  let verdict: ClaimsResult["verdict"];
  let summary: string;
  if (!report) {
    verdict = "no_report";
    summary = "The worker has not reported. Nothing is claimed yet.";
  } else if (open.length || fakeChecks.length) {
    verdict = "open_items";
    const parts = [];
    if (open.length) parts.push(`${open.length} of ${criteria.length} criteria are not supported by the evidence`);
    if (fakeChecks.length) parts.push(`${fakeChecks.length} claimed check(s) were not recorded or ran before the last edit`);
    summary = parts.join("; ") + ".";
  } else {
    verdict = "needs_review";
    summary = `All ${criteria.length} criteria are claimed done with recorded edits. Review the diff to confirm.`;
  }
  if (laterInstructions.length) summary += ` ${laterInstructions.length} later instruction(s) from the developer: check they were followed.`;
  if (unrecordedFiles.length) summary += ` ${unrecordedFiles.length} changed file(s) were not observed by Wisdom.`;
  return { verdict, summary, criteria, claimedChecks, laterInstructions, unrecordedFiles };
}
