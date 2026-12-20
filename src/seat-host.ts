// A seat host: the fleet's stand-in for tmux. One detached process per agent seat.
// It owns a pseudo-terminal (ConPTY on Windows, via node-pty) running an unmodified,
// interactive `claude`, keeps scrollback, and serves the terminal over a local TCP
// socket guarded by a token. Because it is detached from the daemon, the agent keeps
// running when the daemon restarts; the daemon reconnects with the port and token
// written to the seat's info file.
//
// Wire protocol: newline-delimited JSON.
//   client → host: {t:"hello",token}  {t:"in",d:string}  {t:"resize",cols,rows}  {t:"kill"}
//   host → client: {t:"out",d:base64}  {t:"exit",code}   (scrollback is replayed after hello)

import fs from "node:fs";
import net from "node:net";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";

export type SeatConfig = {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
  infoFile: string;
  logFile: string;
};

export type SeatInfo = {
  port: number;
  token: string;
  pid: number;
  childPid: number;
  startedAt: string;
  exited?: { code: number; at: string };
};

const SCROLLBACK_BYTES = 512 * 1024;
const LOG_ROTATE_BYTES = 8 * 1024 * 1024;

type Pty = {
  pid: number;
  onData(cb: (d: string) => void): void;
  onExit(cb: (e: { exitCode: number }) => void): void;
  write(d: string): void;
  resize(c: number, r: number): void;
  kill(): void;
};

function main(cfgPath: string) {
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as SeatConfig;
  const require = createRequire(import.meta.url);
  const pty = require("node-pty") as { spawn(cmd: string, args: string[], o: Record<string, unknown>): Pty };

  const term = pty.spawn(cfg.command, cfg.args, {
    name: "xterm-256color",
    cols: cfg.cols,
    rows: cfg.rows,
    cwd: cfg.cwd,
    env: { ...process.env, ...cfg.env },
  });

  let scrollback = Buffer.alloc(0);
  let logSize = fs.existsSync(cfg.logFile) ? fs.statSync(cfg.logFile).size : 0;
  const clients = new Set<net.Socket>();
  const token = randomBytes(16).toString("hex");
  let exited: SeatInfo["exited"];

  const broadcast = (msg: object) => {
    const line = JSON.stringify(msg) + "\n";
    for (const c of clients) c.write(line);
  };

  term.onData((d) => {
    const buf = Buffer.from(d, "utf8");
    scrollback = Buffer.concat([scrollback, buf]);
    if (scrollback.length > SCROLLBACK_BYTES) scrollback = scrollback.subarray(scrollback.length - SCROLLBACK_BYTES);
    try {
      if (logSize > LOG_ROTATE_BYTES) {
        fs.renameSync(cfg.logFile, cfg.logFile + ".1");
        logSize = 0;
      }
      fs.appendFileSync(cfg.logFile, buf);
      logSize += buf.length;
    } catch {
      /* logging is best effort */
    }
    broadcast({ t: "out", d: buf.toString("base64") });
  });

  const server = net.createServer((sock) => {
    sock.setNoDelay(true);
    let authed = false;
    let pending = "";
    sock.on("data", (chunk) => {
      pending += chunk.toString("utf8");
      let i: number;
      while ((i = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, i);
        pending = pending.slice(i + 1);
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (!authed) {
          if (msg.t === "hello" && msg.token === token) {
            authed = true;
            clients.add(sock);
            if (scrollback.length) sock.write(JSON.stringify({ t: "out", d: scrollback.toString("base64") }) + "\n");
            if (exited) sock.write(JSON.stringify({ t: "exit", code: exited.code }) + "\n");
          } else {
            sock.destroy();
          }
          continue;
        }
        if (msg.t === "in" && typeof msg.d === "string" && !exited) term.write(msg.d);
        else if (msg.t === "resize" && !exited) term.resize(Math.max(20, Number(msg.cols) || 120), Math.max(5, Number(msg.rows) || 35));
        else if (msg.t === "kill" && !exited) term.kill();
      }
    });
    sock.on("close", () => clients.delete(sock));
    sock.on("error", () => clients.delete(sock));
  });

  server.listen(0, "127.0.0.1", () => {
    const addr = server.address() as net.AddressInfo;
    const info: SeatInfo = { port: addr.port, token, pid: process.pid, childPid: term.pid, startedAt: new Date().toISOString() };
    fs.writeFileSync(cfg.infoFile, JSON.stringify(info, null, 2));
  });

  term.onExit(({ exitCode }) => {
    exited = { code: exitCode, at: new Date().toISOString() };
    try {
      const info = JSON.parse(fs.readFileSync(cfg.infoFile, "utf8")) as SeatInfo;
      fs.writeFileSync(cfg.infoFile, JSON.stringify({ ...info, exited }, null, 2));
    } catch {
      /* ignore */
    }
    broadcast({ t: "exit", code: exitCode });
    // Linger briefly so a connected daemon receives the exit, then go.
    setTimeout(() => {
      for (const c of clients) c.end();
      server.close();
      process.exit(0);
    }, 1500);
  });
}

if (import.meta.main) {
  const cfgPath = process.argv[2];
  if (!cfgPath) {
    console.error("usage: seat-host <config.json>");
    process.exit(2);
  }
  main(cfgPath);
}
