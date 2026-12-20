// Where the fleet keeps its state. Nothing goes inside the developer's repo:
// the database, worktrees and seat logs live under ~/.wisdom-fleet/<repo-key>/.

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PKG_DIR = path.dirname(SRC_DIR);

export function fleetHome(): string {
  return process.env.FLEET_HOME ?? path.join(os.homedir(), ".wisdom-fleet");
}

/** A stable, readable key for a repo: its folder name plus a short hash of its full path. */
export function repoKey(repo: string): string {
  const abs = path.resolve(repo).replaceAll("\\", "/").toLowerCase();
  const hash = createHash("sha256").update(abs).digest("hex").slice(0, 8);
  const name = path.basename(abs).replace(/[^a-z0-9._-]/g, "-") || "repo";
  return `${name}-${hash}`;
}

export type RepoPaths = {
  repo: string;
  root: string;
  db: string;
  daemonInfo: string;
  daemonLog: string;
  worktrees: string;
  seats: string;
  candidates: string;
  /** Redacted copies of the files that shape agents' decisions, by content hash (persona.ts). */
  blobs: string;
};

export function repoPaths(repo: string): RepoPaths {
  const root = path.join(fleetHome(), repoKey(repo));
  return {
    repo: path.resolve(repo),
    root,
    db: path.join(root, "fleet.sqlite"),
    daemonInfo: path.join(root, "daemon.json"),
    daemonLog: path.join(root, "daemon.log"),
    worktrees: path.join(root, "worktrees"),
    seats: path.join(root, "seats"),
    candidates: path.join(root, "candidates"),
    blobs: path.join(root, "blobs"),
  };
}

export function ensureDirs(p: RepoPaths) {
  for (const d of [p.root, p.worktrees, p.seats, p.candidates, p.blobs]) fs.mkdirSync(d, { recursive: true });
}

/** Forward slashes: safe inside hook commands on Windows (Git Bash and cmd both accept them). */
export function fwd(p: string): string {
  return p.replaceAll("\\", "/");
}
