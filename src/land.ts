// Integration and local merge. Two branches that each pass can break each other with no
// git conflict, so the fleet combines the chosen attempts on a separate candidate branch,
// runs the check on that exact commit, and fast-forwards the target only to the commit that
// was tested, and only if the target has not moved since.

import { execFile } from "node:child_process";
import path from "node:path";
import { shortId, type Candidate } from "./db.ts";
import { MEMORY_FILE, POLICIES_FILE } from "./knowledge.ts";
import type { Fleet } from "./fleet.ts";
import * as g from "./git.ts";
import { containerName, forgetLogins, removeContainer, runtimeFrom } from "./sandbox.ts";

const LIVE = ["starting", "idle", "working"];

/** The lead works in the main checkout: landing or cleaning it up would commit to, or delete, the developer's own folder. */
function refuseLead(fleet: Fleet, taskId: string) {
  if (fleet.db.getTask(taskId)?.role === "lead") throw new Error("the lead has no work to land or clean up: it runs in your main checkout");
}

export type LandPreview = {
  attempts: { attempt: string; task: string; title: string; branch: string; uncommitted: string[]; commits: number }[];
  target: string;
  targetHead: string;
};

export async function previewLand(fleet: Fleet, ids: string[], target?: string): Promise<LandPreview> {
  const attempts = ids.map((id) => fleet.resolveAttempt(id));
  for (const a of attempts) refuseLead(fleet, a.task_id);
  const firstTask = fleet.db.getTask(attempts[0].task_id)!;
  const tgt = target ?? firstTask.base_ref;
  const targetHead = await g.resolveCommit(fleet.repo, tgt);
  const rows = [];
  for (const a of attempts) {
    const t = fleet.db.getTask(a.task_id)!;
    rows.push({
      attempt: a.id,
      task: t.id,
      title: t.title,
      branch: a.branch,
      uncommitted: (await g.statusEntries(a.worktree)).map((s) => `${s.status} ${s.path}`),
      commits: (await g.commitsAhead(fleet.repo, t.base_commit, a.branch)).length,
    });
  }
  return { attempts: rows, target: tgt, targetHead };
}

function runShell(command: string, cwd: string, timeoutMs: number): Promise<{ code: number; output: string; ms: number }> {
  const start = Date.now();
  return new Promise((resolve) =>
    execFile(command, { cwd, shell: true, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true, encoding: "utf8" }, (e, so, se) => {
      const code = e ? (typeof (e as { code?: unknown }).code === "number" ? Number((e as { code: number }).code) : 1) : 0;
      resolve({ code, output: `${so}${se ? `\n${se}` : ""}`, ms: Date.now() - start });
    }),
  );
}

/**
 * Builds a candidate: commits each attempt's work in its own worktree, merges the attempt
 * branches onto the target's current head in a separate worktree, then runs the check.
 * The attempts' branches and the target are never modified here.
 */
export async function buildCandidate(fleet: Fleet, ids: string[], opts: { target?: string; check?: string | null } = {}): Promise<Candidate> {
  if (!ids.length) throw new Error("choose at least one attempt to land");
  const attempts = ids.map((id) => fleet.resolveAttempt(id));
  for (const a of attempts) {
    refuseLead(fleet, a.task_id);
    if (path.resolve(a.worktree).toLowerCase() === path.resolve(fleet.repo).toLowerCase()) throw new Error(`attempt ${a.id} runs in the main checkout; only worktree attempts can land`);
    if (LIVE.includes(a.state) && a.state !== "idle") throw new Error(`attempt ${a.id} is still working; wait for it to finish or stop it`);
    if (fleet.db.openInteractions(a.id).length) throw new Error(`attempt ${a.id} is waiting for you; answer it first`);
  }
  const firstTask = fleet.db.getTask(attempts[0].task_id)!;
  const target = opts.target ?? firstTask.base_ref;
  const base = await g.resolveCommit(fleet.repo, target);

  // 1. Commit each attempt's uncommitted work on its own branch.
  for (const a of attempts) {
    const t = fleet.db.getTask(a.task_id)!;
    await g.commitAll(a.worktree, `${t.title}\n\nWisdom Fleet task ${t.id}, attempt ${a.n}.\nWisdom session: ${fleet.chain(a).map((x) => x.session_id).join(", ")}`);
  }

  // 2. Combine on a candidate branch in its own worktree.
  const id = shortId("c");
  const branch = `fleet/candidate-${id}`;
  const worktree = path.join(fleet.paths.candidates, id);
  const check = opts.check === undefined ? fleet.setting("checkCommand") || null : opts.check;
  fleet.db.insertCandidate({ id, attempt_ids: attempts.map((a) => a.id), target, base_commit: base, branch, worktree, check_command: check });
  await g.createWorktree(fleet.repo, worktree, branch, base);
  for (const a of attempts) {
    const t = fleet.db.getTask(a.task_id)!;
    const r = await g.git(worktree, ["-c", "user.name=Wisdom Fleet", "-c", "user.email=fleet@localhost", "merge", "--no-ff", "--no-edit", "-m", `Land ${t.title} (${t.id})`, a.branch], { allowFail: true });
    if (r.code !== 0) {
      const conflicts = (await g.out(worktree, ["diff", "--name-only", "--diff-filter=U"]).catch(() => "")).split(/\r?\n/).filter(Boolean);
      await g.git(worktree, ["merge", "--abort"], { allowFail: true });
      fleet.db.updateCandidate(id, { state: "conflict", detail: `${t.id} (${a.branch}) conflicts with the earlier changes in: ${conflicts.join(", ") || r.stderr.trim()}` });
      return fleet.db.getCandidate(id)!;
    }
  }
  const commit = await g.out(worktree, ["rev-parse", "HEAD"]);
  fleet.db.updateCandidate(id, { commit });

  // 3. Check the exact combined commit.
  if (!check) {
    fleet.db.updateCandidate(id, { state: "unchecked", detail: "No check command is configured. Review by hand, or set one with: fleet config checkCommand \"npm test\"" });
    return fleet.db.getCandidate(id)!;
  }
  fleet.db.updateCandidate(id, { state: "checking" });
  const setup = fleet.setting("setupCommand");
  if (setup) {
    const s = await runShell(setup, worktree, 15 * 60_000);
    if (s.code !== 0) {
      fleet.db.updateCandidate(id, { state: "failed", check: { command: setup, phase: "setup", code: s.code, output: s.output.slice(-20_000), revision: commit, ms: s.ms }, detail: "The setup command failed." });
      return fleet.db.getCandidate(id)!;
    }
  }
  const res = await runShell(check, worktree, 30 * 60_000);
  const changedDuringCheck = (await g.statusEntries(worktree)).filter((s) => s.status !== "??").map((s) => `${s.status} ${s.path}`);
  const passed = res.code === 0;
  fleet.db.updateCandidate(id, {
    state: passed ? "passed" : "failed",
    check: { command: check, code: res.code, output: res.output.slice(-20_000), revision: commit, ms: res.ms, changedDuringCheck },
    detail: passed
      ? `The check passed on ${commit.slice(0, 12)}${changedDuringCheck.length ? `, but it modified tracked files: ${changedDuringCheck.join(", ")}` : ""}.`
      : `The check failed (exit ${res.code}) on the combined commit ${commit.slice(0, 12)}.`,
  });
  return fleet.db.getCandidate(id)!;
}

/**
 * Lands a candidate: fast-forwards the target to exactly the tested commit, only if the
 * target still points where the candidate was built from and its checkout is clean.
 */
export async function approveCandidate(fleet: Fleet, id: string, opts: { allowUnchecked?: boolean } = {}): Promise<Candidate> {
  const c = fleet.db.getCandidate(id);
  if (!c) throw new Error(`no candidate ${id}`);
  if (c.state === "landed") return c;
  if (!c.commit) throw new Error("this candidate has no commit (it conflicted)");
  if (c.state === "failed" || c.state === "conflict") throw new Error(`the candidate ${c.state}; fix it and build a new one`);
  if (c.state === "unchecked" && !opts.allowUnchecked) throw new Error("this candidate was not checked; pass allowUnchecked after reviewing it by hand");
  if (c.state !== "passed" && c.state !== "unchecked") throw new Error(`the candidate is ${c.state}`);
  const head = await g.resolveCommit(fleet.repo, c.target);
  if (head !== c.base_commit) {
    fleet.db.updateCandidate(id, { state: "stale", detail: `${c.target} moved from ${c.base_commit.slice(0, 12)} to ${head.slice(0, 12)} after this candidate was built. Build and check a new one.` });
    throw new Error(`${c.target} moved since the candidate was built; rebuild and recheck`);
  }
  const checkedOut = await g.worktreeForBranch(fleet.repo, c.target);
  if (checkedOut) {
    // The fleet itself adds to the policies and the memory; a landing that changes them too is refused by git below.
    const dirty = (await g.statusEntries(checkedOut)).filter((s) => s.status !== "??" && s.path !== POLICIES_FILE && s.path !== MEMORY_FILE);
    if (dirty.length) throw new Error(`${checkedOut} has uncommitted changes (${dirty.map((d) => d.path).slice(0, 5).join(", ")}); commit or stash them first`);
    await g.git(checkedOut, ["merge", "--ff-only", c.commit]);
  } else {
    await g.git(fleet.repo, ["update-ref", `refs/heads/${c.target}`, c.commit, c.base_commit]);
  }
  fleet.db.updateCandidate(id, { state: "landed", detail: `${c.target} fast-forwarded to ${c.commit.slice(0, 12)}, the commit that was checked.` });
  for (const aid of c.attempt_ids) {
    const a = fleet.db.getAttempt(aid);
    if (a) fleet.db.updateTask(a.task_id, { status: "landed" });
  }
  await g.removeWorktree(fleet.repo, c.worktree);
  fleet.emit("change", "landed");
  return fleet.db.getCandidate(id)!;
}

export type CleanupPreview = {
  task: string;
  worktree: string;
  branch: string;
  unmergedCommits: number;
  uncommitted: string[];
  ignored: string[];
  safe: boolean;
};

/** What removing a task's worktree would lose. Nothing is deleted here. */
export async function previewCleanup(fleet: Fleet, taskId: string): Promise<CleanupPreview[]> {
  const task = fleet.getTask(taskId);
  refuseLead(fleet, task.id);
  const seen = new Set<string>();
  const out: CleanupPreview[] = [];
  for (const a of fleet.db.attemptsFor(task.id)) {
    if (seen.has(a.worktree)) continue;
    seen.add(a.worktree);
    const exists = await g.worktreeExists(a.worktree);
    const target = await g.resolveCommit(fleet.repo, task.base_ref).catch(() => task.base_commit);
    const unmerged = (await g.isAncestor(fleet.repo, a.branch, target)) ? 0 : (await g.commitsAhead(fleet.repo, target, a.branch)).length;
    const uncommitted = exists ? (await g.statusEntries(a.worktree)).map((s) => `${s.status} ${s.path}`) : [];
    const ignored = exists ? await g.ignoredFiles(a.worktree) : [];
    out.push({ task: task.id, worktree: exists ? a.worktree : "", branch: a.branch, unmergedCommits: unmerged, uncommitted, ignored, safe: unmerged === 0 && uncommitted.length === 0 && ignored.length === 0 });
  }
  return out;
}

export async function removeTask(fleet: Fleet, taskId: string, opts: { force?: boolean } = {}) {
  const task = fleet.getTask(taskId);
  const preview = await previewCleanup(fleet, task.id);
  if (!opts.force && preview.some((p) => !p.safe)) return { removed: false, preview };
  for (const a of fleet.db.attemptsFor(task.id)) if (LIVE.includes(a.state)) await fleet.stop(a.id);
  await new Promise((r) => setTimeout(r, 1500));
  for (const a of fleet.db.attemptsFor(task.id)) {
    const rt = runtimeFrom(a.sandbox ?? "");
    if (rt) await removeContainer(rt, containerName(a.id)); // the sandbox and everything the agent started in it
    forgetLogins(path.join(fleet.paths.seats, a.id, "home")); // copies of your logins do not outlive the task
  }
  for (const p of preview) {
    // Only folders the fleet created under its own worktrees folder are ever removed.
    if (p.worktree && !path.relative(fleet.paths.worktrees, p.worktree).startsWith("..")) await g.removeWorktree(fleet.repo, p.worktree);
    await g.deleteBranch(fleet.repo, p.branch, true);
  }
  fleet.db.updateTask(task.id, { status: "archived" });
  fleet.emit("change", "removed");
  return { removed: true, preview };
}
