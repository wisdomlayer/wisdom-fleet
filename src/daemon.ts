// The fleet daemon: one per repository. Holds the coordinator and the HTTP server.
// Seats (the agents) run in their own detached seat hosts and outlive a daemon restart.

import fs from "node:fs";
import net from "node:net";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { Db } from "./db.ts";
import { Fleet } from "./fleet.ts";
import { ensureDirs, repoPaths, SRC_DIR, type RepoPaths } from "./paths.ts";
import { createServer } from "./server.ts";
import { pidAlive } from "./seats.ts";

export type DaemonInfo = { pid: number; port: number; url: string; repo: string; startedAt: string };

export function readDaemonInfo(p: RepoPaths): DaemonInfo | null {
  try {
    const info = JSON.parse(fs.readFileSync(p.daemonInfo, "utf8")) as DaemonInfo;
    return pidAlive(info.pid) ? info : null;
  } catch {
    return null;
  }
}

function freePort(preferred: number): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => {
      const s2 = net.createServer();
      s2.listen(0, "127.0.0.1", () => {
        const port = (s2.address() as net.AddressInfo).port;
        s2.close(() => resolve(port));
      });
    });
    s.listen(preferred, "127.0.0.1", () => s.close(() => resolve(preferred)));
  });
}

/** Runs the daemon in this process. */
export async function runDaemon(repo: string, preferredPort: number) {
  const paths = repoPaths(repo);
  ensureDirs(paths);
  const existing = readDaemonInfo(paths);
  if (existing && existing.pid !== process.pid) throw new Error(`a fleet daemon is already running for this repo at ${existing.url} (pid ${existing.pid})`);
  const db = new Db(paths.db);
  let token = db.getSetting("internalToken");
  if (!token) {
    token = randomBytes(24).toString("hex");
    db.setSetting("internalToken", token);
  }
  const port = await freePort(preferredPort);
  const url = `http://127.0.0.1:${port}`;
  const fleet = new Fleet({ db, paths, url, token });
  let shutdown = () => {};
  const server = createServer(fleet, token, () => shutdown());
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const info: DaemonInfo = { pid: process.pid, port, url, repo: paths.repo, startedAt: new Date().toISOString() };
  fs.writeFileSync(paths.daemonInfo, JSON.stringify(info, null, 2));
  console.log(`[fleet] daemon for ${paths.repo} listening on ${url}`);
  await fleet.recover();
  shutdown = () => {
    // Seats keep running; the next daemon reattaches to them.
    try {
      const cur = JSON.parse(fs.readFileSync(paths.daemonInfo, "utf8")) as DaemonInfo;
      if (cur.pid === process.pid) fs.rmSync(paths.daemonInfo, { force: true });
    } catch {
      /* ignore */
    }
    server.close();
    db.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  return { fleet, server, info };
}

/** Starts the daemon as a detached background process and waits until it answers. */
export async function startDetached(repo: string, port: number): Promise<DaemonInfo> {
  const paths = repoPaths(repo);
  ensureDirs(paths);
  const running = readDaemonInfo(paths);
  if (running) return running;
  const log = fs.openSync(paths.daemonLog, "a");
  const child = spawn(process.execPath, [path.join(SRC_DIR, "cli.ts"), "daemon", "run", "--port", String(port)], {
    cwd: paths.repo,
    detached: true,
    stdio: ["ignore", log, log],
    windowsHide: true,
  });
  child.unref();
  fs.closeSync(log);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const info = readDaemonInfo(paths);
    if (info) {
      try {
        const r = await fetch(`${info.url}/healthz`);
        if (r.ok) return info;
      } catch {
        /* not yet */
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`the daemon did not start; see ${paths.daemonLog}`);
}
