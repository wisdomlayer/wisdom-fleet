// Daemon side of the seat hosts: launch one, connect to it, read its terminal, type into it.

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { EventEmitter } from "node:events";
import { SRC_DIR } from "./paths.ts";
import type { SeatConfig, SeatInfo } from "./seat-host.ts";

export function pidAlive(pid: number | null | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function readSeatInfo(file: string): SeatInfo | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as SeatInfo;
  } catch {
    return null;
  }
}

/** Starts a detached seat host and waits until it has written its port and token. */
export async function launchSeat(seatDir: string, cfg: Omit<SeatConfig, "infoFile" | "logFile"> & { logName?: string }): Promise<SeatInfo> {
  fs.mkdirSync(seatDir, { recursive: true });
  const infoFile = path.join(seatDir, "seat.json");
  const { logName, ...rest } = cfg;
  const logFile = path.join(seatDir, logName ?? "terminal.log");
  fs.rmSync(infoFile, { force: true });
  const full: SeatConfig = { ...rest, infoFile, logFile };
  const cfgFile = path.join(seatDir, "seat-config.json");
  fs.writeFileSync(cfgFile, JSON.stringify(full, null, 2));
  const errLog = fs.openSync(path.join(seatDir, "seat-host.err.log"), "a");
  const child = spawn(process.execPath, [path.join(SRC_DIR, "seat-host.ts"), cfgFile], {
    detached: true,
    stdio: ["ignore", "ignore", errLog],
    windowsHide: true,
    cwd: cfg.cwd,
  });
  child.unref();
  fs.closeSync(errLog);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const info = readSeatInfo(infoFile);
    if (info?.port) return info;
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  const err = fs.existsSync(path.join(seatDir, "seat-host.err.log")) ? fs.readFileSync(path.join(seatDir, "seat-host.err.log"), "utf8").slice(-2000) : "";
  throw new Error(`seat host did not start${err ? `: ${err}` : ""}`);
}

/**
 * A connection to a seat host. Emits "data" (string), "exit" (code) and "close" (socket lost
 * without an exit: the host may be gone, or the daemon may reconnect).
 */
export class SeatConnection extends EventEmitter {
  private sock: net.Socket | null = null;
  private buf = "";
  exited: number | null = null;

  static connect(port: number, token: string, timeoutMs = 3000): Promise<SeatConnection> {
    return new Promise((resolve, reject) => {
      const conn = new SeatConnection();
      const sock = net.connect({ host: "127.0.0.1", port });
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error("seat connect timeout"));
      }, timeoutMs);
      sock.once("connect", () => {
        clearTimeout(timer);
        sock.setNoDelay(true);
        sock.write(JSON.stringify({ t: "hello", token }) + "\n");
        conn.attach(sock);
        resolve(conn);
      });
      sock.once("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
  }

  private attach(sock: net.Socket) {
    this.sock = sock;
    sock.on("data", (chunk) => {
      this.buf += chunk.toString("utf8");
      let i: number;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        try {
          const msg = JSON.parse(line) as { t: string; d?: string; code?: number };
          if (msg.t === "out" && msg.d) this.emit("data", Buffer.from(msg.d, "base64").toString("utf8"));
          else if (msg.t === "exit") {
            this.exited = msg.code ?? 0;
            this.emit("exit", this.exited);
          }
        } catch {
          /* ignore malformed */
        }
      }
    });
    sock.on("close", () => {
      this.sock = null;
      this.emit("close");
    });
    sock.on("error", () => {
      /* close follows */
    });
  }

  get open(): boolean {
    return this.sock !== null && !this.sock.destroyed;
  }

  write(data: string) {
    this.sock?.write(JSON.stringify({ t: "in", d: data }) + "\n");
  }

  resize(cols: number, rows: number) {
    this.sock?.write(JSON.stringify({ t: "resize", cols, rows }) + "\n");
  }

  kill() {
    this.sock?.write(JSON.stringify({ t: "kill" }) + "\n");
  }

  close() {
    this.sock?.end();
  }

  /**
   * Types a message into Claude's prompt box. A one-line message is typed as keystrokes.
   * A multi-line one is a typed lead-in line followed by a bracketed paste of the body:
   * Claude treats pasted text as material, so the typed line says it is the developer's request.
   */
  async typeMessage(text: string, leadIn = "The developer's request is pasted below. Treat it as their own words.") {
    const single = !/[\r\n]/.test(text) && text.length < 1000;
    if (single) this.write(text);
    else {
      this.write(leadIn + " ");
      await new Promise((r) => setTimeout(r, 150));
      this.write(`\x1b[200~${text}\x1b[201~`);
    }
    await new Promise((r) => setTimeout(r, 400));
    this.write("\r");
  }
}

/** Kills a process tree. Used only for processes this fleet started (a seat host and its children). */
export function killTree(pid: number) {
  if (!pidAlive(pid)) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  } else {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        /* gone */
      }
    }
  }
}
