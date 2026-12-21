// Git operations the fleet needs: worktrees per attempt, diffs, commits, a combined
// candidate branch, and a guarded fast-forward. Every call goes through `git` itself.

import { execFile } from "node:child_process";
import fs from "node:fs";

export type GitResult = { code: number; stdout: string; stderr: string };

export function git(cwd: string, args: string[], opts: { allowFail?: boolean; input?: string } = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      ["-c", "core.quotepath=off", ...args],
      { cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true, encoding: "utf8" },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? Number((err as { code: number }).code) : 1) : 0;
        const res = { code, stdout: String(stdout), stderr: String(stderr) };
        if (code !== 0 && !opts.allowFail) reject(new Error(`git ${args.join(" ")} failed (${code}): ${res.stderr.trim() || res.stdout.trim()}`));
        else resolve(res);
      },
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

export async function out(cwd: string, args: string[]): Promise<string> {
  return (await git(cwd, args)).stdout.trim();
}

export async function repoRoot(cwd: string): Promise<string> {
  return out(cwd, ["rev-parse", "--show-toplevel"]);
}

export async function currentBranch(repo: string): Promise<string> {
  return out(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

export async function resolveCommit(repo: string, ref: string): Promise<string> {
  return out(repo, ["rev-parse", "--verify", `${ref}^{commit}`]);
}

export async function createWorktree(repo: string, dir: string, branch: string, base: string) {
  await git(repo, ["worktree", "add", "-b", branch, dir, base]);
}

export async function worktreeExists(dir: string): Promise<boolean> {
  return fs.existsSync(dir) && (await git(dir, ["rev-parse", "--is-inside-work-tree"], { allowFail: true })).code === 0;
}

export type FileStatus = { path: string; status: string };

/** Tracked changes and untracked files (not ignored ones). */
export async function statusEntries(dir: string): Promise<FileStatus[]> {
  // Not out(): trimming would eat the leading space of " M path" and shift the first path by one.
  const r = await git(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { allowFail: true });
  const items = (r.code === 0 ? r.stdout : "").split("\0").filter(Boolean);
  const res: FileStatus[] = [];
  for (let i = 0; i < items.length; i++) {
    const s = items[i];
    const status = s.slice(0, 2);
    res.push({ path: s.slice(3), status: status.trim() || status });
    if (status[0] === "R" || status[0] === "C") i++; // skip the rename source
  }
  return res;
}

export async function ignoredFiles(dir: string): Promise<string[]> {
  const r = await git(dir, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory"], { allowFail: true });
  return r.stdout.split(/\r?\n/).filter(Boolean);
}

/**
 * Everything in the worktree compared with `base`: committed, staged, unstaged and new files.
 * Uses a temporary index so the attempt's own index is untouched.
 */
export async function fullDiff(dir: string, base: string): Promise<{ patch: string; files: { path: string; added: number; removed: number }[] }> {
  const gitDir = await out(dir, ["rev-parse", "--absolute-git-dir"]);
  const tmpIndex = `${gitDir}/fleet-diff-index-${process.pid}`;
  const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
  const run = (args: string[]) =>
    new Promise<string>((resolve, reject) =>
      execFile("git", ["-c", "core.quotepath=off", ...args], { cwd: dir, env, maxBuffer: 64 * 1024 * 1024, windowsHide: true, encoding: "utf8" }, (e, so, se) =>
        e ? reject(new Error(String(se) || String(e))) : resolve(String(so)),
      ),
    );
  try {
    await run(["read-tree", "HEAD"]);
    await run(["add", "-A"]);
    const patch = await run(["diff", "--cached", "--no-color", base]);
    const numstat = await run(["diff", "--cached", "--numstat", base]);
    const files = numstat
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => {
        const [a, r, ...p] = l.split("\t");
        return { path: p.join("\t"), added: Number(a) || 0, removed: Number(r) || 0 };
      });
    return { patch, files };
  } finally {
    fs.rmSync(tmpIndex, { force: true });
  }
}

export async function commitAll(dir: string, message: string): Promise<string | null> {
  const st = await statusEntries(dir);
  if (st.length === 0) return null;
  await git(dir, ["add", "-A"]);
  await git(dir, ["-c", "user.name=Wisdom Fleet", "-c", "user.email=fleet@localhost", "commit", "-q", "--no-verify", "-m", message], {});
  return out(dir, ["rev-parse", "HEAD"]);
}

/** Commits on `branch` that are not on `base`. */
export async function commitsAhead(repo: string, base: string, branch: string): Promise<string[]> {
  const r = await out(repo, ["rev-list", "--reverse", `${base}..${branch}`]).catch(() => "");
  return r.split(/\r?\n/).filter(Boolean);
}

export async function isAncestor(repo: string, a: string, b: string): Promise<boolean> {
  return (await git(repo, ["merge-base", "--is-ancestor", a, b], { allowFail: true })).code === 0;
}

export async function removeWorktree(repo: string, dir: string) {
  await git(repo, ["worktree", "remove", "--force", dir], { allowFail: true });
  await git(repo, ["worktree", "prune"], { allowFail: true });
}

export async function deleteBranch(repo: string, branch: string, force = false) {
  await git(repo, ["branch", force ? "-D" : "-d", branch], { allowFail: !force });
}

/** The worktree (if any) that has `branch` checked out. */
export async function worktreeForBranch(repo: string, branch: string): Promise<string | null> {
  const r = await out(repo, ["worktree", "list", "--porcelain"]);
  let path: string | null = null;
  for (const line of r.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) path = line.slice(9);
    else if (line === `branch refs/heads/${branch}`) return path;
  }
  return null;
}
