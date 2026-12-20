import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Db } from "../src/db.ts";
import { Fleet } from "../src/fleet.ts";
import { ensureDirs, repoPaths } from "../src/paths.ts";

export function tmpDir(name: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `fleet-${name}-`));
}

export function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" }).trim();
}

export function makeRepo(files: Record<string, string>): string {
  const repo = tmpDir("repo");
  sh(repo, "init", "-q", "-b", "main");
  sh(repo, "config", "core.autocrlf", "false");
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), c);
  }
  sh(repo, "add", "-A");
  sh(repo, "commit", "-qm", "init");
  return repo;
}

/** A Fleet over a temp repo, with its state under a temp FLEET_HOME. No seats are launched. */
export function makeFleet(repo: string): Fleet {
  process.env.FLEET_HOME = tmpDir("home");
  const paths = repoPaths(repo);
  ensureDirs(paths);
  return new Fleet({ db: new Db(paths.db), paths, url: "http://127.0.0.1:1", token: "t" });
}
