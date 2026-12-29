// The daemon's HTTP surface. Listens on 127.0.0.1 only.
//
//   /api/*       operator routes for the CLI and the web UI. Writes need the header
//                `x-fleet-client: 1` (a cross-site page cannot send it without a CORS
//                preflight, which this server never grants) and a local Origin if one is sent.
//   /internal/*  routes the seats call (hooks, MCP bridge). Each seat has its own token
//                (Fleet.seatToken), sent with its attempt id: a seat can act only as itself,
//                and only the lead's seat can use the lead's tools.
//   /            the web UI.

import http from "node:http";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PKG_DIR } from "./paths.ts";
import { SeatConnection } from "./seats.ts";
import { formatStream } from "./stream.ts";
import * as box from "./sandbox.ts";
import { parseBudget } from "./budget.ts";
import { forgetPurged, sessionsView } from "./sessions.ts";
import type { Fleet } from "./fleet.ts";
import { approveCandidate, buildCandidate, previewCleanup, previewLand, removeTask } from "./land.ts";
import type { WorkerReport } from "./checks.ts";
import { ADAPTERS } from "./harness/index.ts";
import { leadTool } from "./lead.ts";

type Req = http.IncomingMessage;
type Res = http.ServerResponse;

const STATIC: Record<string, { file: string; type: string }> = {
  "/": { file: path.join(PKG_DIR, "ui", "index.html"), type: "text/html; charset=utf-8" },
  "/app.js": { file: path.join(PKG_DIR, "ui", "app.js"), type: "text/javascript; charset=utf-8" },
  "/app.css": { file: path.join(PKG_DIR, "ui", "app.css"), type: "text/css; charset=utf-8" },
  "/vendor/xterm.js": { file: path.join(PKG_DIR, "node_modules", "@xterm", "xterm", "lib", "xterm.js"), type: "text/javascript; charset=utf-8" },
  "/vendor/xterm.css": { file: path.join(PKG_DIR, "node_modules", "@xterm", "xterm", "css", "xterm.css"), type: "text/css; charset=utf-8" },
  "/vendor/addon-fit.js": { file: path.join(PKG_DIR, "node_modules", "@xterm", "addon-fit", "lib", "addon-fit.js"), type: "text/javascript; charset=utf-8" },
};

function send(res: Res, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(text);
}

async function readJson(req: Req): Promise<Record<string, unknown>> {
  let s = "";
  for await (const c of req) {
    s += c;
    if (s.length > 4 * 1024 * 1024) throw new Error("body too large");
  }
  return s ? (JSON.parse(s) as Record<string, unknown>) : {};
}

function localOrigin(req: Req): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return (u.hostname === "127.0.0.1" || u.hostname === "localhost") && u.host === req.headers.host;
  } catch {
    return false;
  }
}

type Handler = (req: Req, res: Res, m: RegExpMatchArray, body: Record<string, unknown>, seat: string) => Promise<unknown> | unknown;

export function createServer(fleet: Fleet, _token: string, onShutdown?: () => void): http.Server {
  const routes: { method: string; re: RegExp; fn: Handler }[] = [];
  const route = (method: string, pattern: string, fn: Handler) => routes.push({ method, re: new RegExp(`^${pattern}$`), fn });
  let harnessCache: { at: number; value: unknown } | null = null;

  // ---------------------------------------------------------- operator API
  route("GET", "/api/state", () => fleet.board());
  // Tasks come from the lead: the developer talks to the lead, and the lead creates workers.
  route("POST", "/api/tasks", () => {
    throw Object.assign(new Error("tasks are created by the lead: tell it what you want done (fleet ask …, or the lead on the board)"), { status: 403 });
  });
  route("GET", "/api/harnesses", async () => {
    // Asking each harness for its version takes a moment (and must not block hooks): async, cached for a minute.
    if (!harnessCache || Date.now() - harnessCache.at > 60_000) {
      const setting = (k: string) => fleet.setting(k);
      const value = await Promise.all(
        Object.values(ADAPTERS).map(async (a) => {
          const cmd = a.command(setting);
          const version = await new Promise<string | null>((resolve) =>
            execFile(cmd.command, [...cmd.args, "--version"], { timeout: 20_000, windowsHide: true, encoding: "utf8" }, (e, out) => resolve(e ? null : String(out).trim().split(/\r?\n/)[0])),
          );
          return { id: a.id, label: a.label, version };
        }),
      );
      harnessCache = { at: Date.now(), value };
    }
    return harnessCache.value;
  });
  route("GET", "/api/lead", () => fleet.board().lead);
  route("POST", "/api/lead/start", (_q, _s, _m, b) =>
    fleet.startLead({ harness: b.harness ? String(b.harness) : undefined, model: b.model !== undefined ? String(b.model) : undefined, goal: b.goal ? String(b.goal) : undefined, fresh: !!b.fresh }),
  );
  route("POST", "/api/lead/stop", () => fleet.stop("lead"));
  route("POST", "/api/lead/message", (_q, _s, _m, b) => fleet.sendMessage("lead", String(b.text ?? "")));
  route("GET", "/api/attempts/([\\w-]+)/persona", (_q, _s, m) => fleet.persona(m[1]));
  route("GET", "/api/tasks/([\\w-]+)/persona", (_q, _s, m) => fleet.persona(m[1]));
  route("GET", "/api/blobs/([a-f0-9]{64})", (_q, _s, m) => {
    if (!fleet.blobVisible(m[1])) throw new Error("no such recorded file");
    return { text: fleet.personas.read(m[1]) };
  });
  route("GET", "/api/tasks/([\\w-]+)", (_q, _s, m) => {
    const t = fleet.getTask(m[1]);
    const attempts = fleet.db.attemptsFor(t.id).map((a) => ({ ...a, seat_token: undefined }));
    const a = t.current_attempt ? fleet.db.getAttempt(t.current_attempt) : undefined;
    return {
      task: t,
      attempts,
      open: a ? fleet.db.openInteractions(a.id) : [],
      messages: a ? fleet.db.messagesFor(a.id) : [],
      report: a ? fleet.db.latestReport(a.id) ?? null : null,
      checks: a ? fleet.db.latestChecks(a.id) : [],
      events: a ? fleet.db.eventsFor(a.id, 80) : [],
    };
  });
  route("POST", "/api/tasks/([\\w-]+)/start", (_q, _s, m) => fleet.start(m[1]));
  route("POST", "/api/tasks/([\\w-]+)/stop", (_q, _s, m) => fleet.stop(m[1]));
  route("POST", "/api/tasks/([\\w-]+)/resume", (_q, _s, m) => fleet.resume(m[1]));
  route("POST", "/api/tasks/([\\w-]+)/retry", (_q, _s, m, b) => fleet.retry(fleet.getTask(m[1]).id, { fresh: !!b.fresh }));
  route("POST", "/api/tasks/([\\w-]+)/message", (_q, _s, m, b) => fleet.sendMessage(m[1], String(b.text ?? "")));
  route("POST", "/api/tasks/([\\w-]+)/verify", (_q, _s, m) => fleet.verify(m[1]));
  route("GET", "/api/tasks/([\\w-]+)/diff", (_q, _s, m) => fleet.diff(m[1]));
  route("POST", "/api/tasks/([\\w-]+)/archive", (_q, _s, m) => {
    const t = fleet.getTask(m[1]);
    if (t.role === "lead") throw new Error("stop the lead instead");
    fleet.db.updateTask(t.id, { status: "archived" });
    fleet.emit("change", "archived");
    return fleet.db.getTask(t.id);
  });
  route("GET", "/api/tasks/([\\w-]+)/cleanup", (_q, _s, m) => previewCleanup(fleet, m[1]));
  route("POST", "/api/tasks/([\\w-]+)/remove", (_q, _s, m, b) => removeTask(fleet, m[1], { force: !!b.force }));
  route("POST", "/api/interactions/([\\w-]+)/answer", (_q, _s, m, b) => fleet.answer(m[1], b));
  route("POST", "/api/attempts/([\\w-]+)/input", (_q, _s, m, b) => {
    fleet.typeRaw(m[1], String(b.data ?? ""));
    return { ok: true };
  });
  route("POST", "/api/attempts/([\\w-]+)/resize", (_q, _s, m, b) => {
    fleet.resize(m[1], Number(b.cols) || 120, Number(b.rows) || 36);
    return { ok: true };
  });
  route("POST", "/api/land/preview", (_q, _s, _m, b) => previewLand(fleet, (b.tasks as string[]) ?? [], b.target ? String(b.target) : undefined));
  route("POST", "/api/land", (_q, _s, _m, b) =>
    buildCandidate(fleet, (b.tasks as string[]) ?? [], { target: b.target ? String(b.target) : undefined, check: b.check === undefined ? undefined : b.check ? String(b.check) : null }),
  );
  route("POST", "/api/candidates/([\\w-]+)/approve", (_q, _s, m, b) => approveCandidate(fleet, m[1], { allowUnchecked: !!b.allowUnchecked }));
  route("POST", "/api/shutdown", () => {
    // Stops the daemon only. Seats are separate processes and keep running.
    setTimeout(() => onShutdown?.(), 100);
    return { ok: true };
  });
  route("GET", "/api/intents", () => ({ text: fleet.intents.index() }));
  route("GET", "/api/intents/([\\w-]+)", async (_q, _s, m) => ({ text: await fleet.intents.read(m[1]) }));
  route("POST", "/api/intents/([\\w-]+)", async (_q, _s, m) => {
    await fleet.intents.write(fleet.intents.attempt(m[1]));
    return { text: await fleet.intents.read(m[1]) };
  });
  route("GET", "/api/sessions", () => sessionsView(fleet));
  route("POST", "/api/sessions/purged", async (_q, _s, _m, b) => ({ gone: await forgetPurged(fleet, ((b.sessions as unknown[]) ?? []).map(String)) }));
  route("GET", "/api/settings", () => fleet.board().settings);
  route("POST", "/api/settings", (_q, _s, _m, b) => {
    // Check the sandbox's network and limits before saving: a bad value would only fail at the next launch.
    const current = fleet.board().settings as Record<string, string>;
    const next = (k: string) => (k in b ? String(b[k]) : current[k] ?? "");
    try {
      if ("sandboxNetwork" in b) box.networkFrom(next("sandboxNetwork"), next("sandboxAllow"));
      if ("intentAfterHours" in b && !/^\d*(\.\d+)?$/.test(String(b.intentAfterHours).trim())) throw new Error("intentAfterHours is a number of hours, or 0 to turn intents off");
      for (const k of ["workerBudget", "leadBudget"]) if (k in b) parseBudget(b[k]);
      box.resourcesFrom((k) => (k in b ? String(b[k]) : "")); // only the limits being changed
    } catch (e) {
      throw Object.assign(e as Error, { status: 400 });
    }
    for (const [k, v] of Object.entries(b)) {
      if (k === "internalToken") continue;
      fleet.db.setSetting(k, String(v));
    }
    fleet.emit("change", "settings");
    void fleet.schedule();
    return fleet.board().settings;
  });

  // ---------------------------------------------------------- internal (seats)
  // `seat` is the authenticated attempt: whatever a body claims, a seat acts only as itself.
  route("POST", "/internal/hooks", async (_q, _s, _m, b, seat) => {
    const event = (b.event ?? {}) as Record<string, unknown>;
    await fleet.relayHook(seat, event); // sandboxed seats: the repo's own hooks run here, on the host
    return fleet.onHook(seat, event);
  });
  route("POST", "/internal/interactions", (_q, _s, _m, b, seat) => {
    const i = fleet.openFromBridge(seat, "question", (b.payload ?? {}) as Record<string, unknown>);
    return { id: i.id };
  });
  route("POST", "/internal/interactions/([\\w-]+)/wait", async (_q, _s, m, _b, seat) => {
    const own = fleet.db.getInteraction(m[1]);
    if (!own || own.attempt_id !== seat) return { state: "cancelled" };
    const i = await fleet.waitFor(m[1], 25_000);
    return i ? { state: i.state, resolution: i.resolution } : { state: "cancelled" };
  });
  route("POST", "/internal/reports", (_q, _s, _m, b, seat) => {
    if (fleet.db.getTask(fleet.db.getAttempt(seat)!.task_id)?.role === "lead") throw new Error("the lead does not report; it tells the developer");
    fleet.onReport(seat, (b.report ?? {}) as WorkerReport);
    return { ok: true };
  });
  route("POST", "/internal/memory", async (_q, _s, _m, b, seat) => ({ text: await fleet.remember(seat, String(b.fact ?? "")) }));
  route("POST", "/internal/worker", async (_q, _s, _m, b, seat) => ({ text: await fleet.intents.workerTool(seat, String(b.tool ?? ""), (b.args ?? {}) as Record<string, unknown>) }));
  route("POST", "/internal/lead", async (_q, _s, _m, b, seat) => {
    const a = fleet.db.getAttempt(seat)!;
    if (fleet.db.getTask(a.task_id)?.role !== "lead" || fleet.db.getTask(a.task_id)?.current_attempt !== seat) throw Object.assign(new Error("only the fleet's current lead can use the lead's tools"), { status: 403 });
    fleet.log(seat, "lead.tool", { tool: b.tool });
    return { text: await leadTool(fleet, seat, String(b.tool ?? ""), (b.args ?? {}) as Record<string, unknown>) };
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const p = url.pathname;
    try {
      if (req.method === "GET" && p === "/healthz") return send(res, 200, { ok: true, repo: fleet.repo, pid: process.pid });

      if (req.method === "GET" && STATIC[p]) {
        const s = STATIC[p];
        if (!fs.existsSync(s.file)) return send(res, 404, { error: "not built" });
        res.writeHead(200, { "content-type": s.type, "cache-control": "no-store" });
        return fs.createReadStream(s.file).pipe(res);
      }

      let seat = "";
      if (p.startsWith("/internal/")) {
        seat = String(req.headers["x-fleet-attempt"] ?? "");
        const bearer = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
        if (!fleet.verifySeat(seat, bearer) || !fleet.db.getAttempt(seat)) return send(res, 401, { error: "unauthorized" });
      } else if (p.startsWith("/api/") && req.method !== "GET") {
        if (req.headers["x-fleet-client"] !== "1" || !localOrigin(req)) return send(res, 403, { error: "forbidden: missing x-fleet-client header or non-local origin" });
      } else if (p.startsWith("/api/") && !localOrigin(req)) {
        return send(res, 403, { error: "forbidden" });
      }

      // Server-sent events: board changes.
      if (req.method === "GET" && p === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        res.write("retry: 2000\n\n");
        let timer: NodeJS.Timeout | null = null;
        const onChange = (reason: string) => {
          if (timer) return;
          timer = setTimeout(() => {
            timer = null;
            res.write(`event: change\ndata: ${JSON.stringify({ reason })}\n\n`);
          }, 150);
        };
        const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
        fleet.on("change", onChange);
        req.on("close", () => {
          fleet.off("change", onChange);
          clearInterval(ping);
          if (timer) clearTimeout(timer);
        });
        return;
      }

      // Server-sent events: a headless worker's output, as readable lines (history, then new lines).
      const outp = p.match(/^\/api\/attempts\/([\w-]+)\/output$/);
      if (req.method === "GET" && outp) {
        const a = fleet.db.getAttempt(outp[1]);
        if (!a) return send(res, 404, { error: "no such attempt" });
        const file = fleet.streamFile(a.id);
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        res.write("retry: 2000\n\n");
        let pos = 0;
        let partial = "";
        try {
          const size = fs.statSync(file).size;
          pos = Math.max(0, size - 2 * 1024 * 1024);
        } catch {
          /* no turn yet */
        }
        let skipFirst = pos > 0; // started mid-file: drop the cut line
        const pump = () => {
          let size = 0;
          try {
            size = fs.statSync(file).size;
          } catch {
            return;
          }
          if (size < pos) pos = 0; // rotated
          if (size === pos) return;
          const fd = fs.openSync(file, "r");
          const buf = Buffer.alloc(size - pos);
          fs.readSync(fd, buf, 0, buf.length, pos);
          fs.closeSync(fd);
          pos = size;
          const text = partial + buf.toString("utf8");
          const lines = text.split("\n");
          partial = lines.pop() ?? "";
          if (skipFirst) {
            lines.shift();
            skipFirst = false;
          }
          for (const l of formatStream(a.harness, lines.join("\n"))) res.write(`event: line\ndata: ${JSON.stringify(l)}\n\n`);
        };
        pump();
        const timer = setInterval(pump, 500);
        const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
        req.on("close", () => {
          clearInterval(timer);
          clearInterval(ping);
        });
        return;
      }

      // Server-sent events: one seat's terminal (scrollback, then live output).
      const term = p.match(/^\/api\/attempts\/([\w-]+)\/terminal$/);
      if (req.method === "GET" && term) {
        const a = fleet.db.getAttempt(term[1]);
        if (!a?.seat_port || !a.seat_token) return send(res, 404, { error: "no terminal for this attempt" });
        let conn: SeatConnection;
        try {
          conn = await SeatConnection.connect(a.seat_port, a.seat_token);
        } catch {
          const logFile = path.join(fleet.paths.seats, a.id, "terminal.log");
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
          if (fs.existsSync(logFile)) {
            const buf = fs.readFileSync(logFile);
            res.write(`event: out\ndata: ${buf.subarray(Math.max(0, buf.length - 512 * 1024)).toString("base64")}\n\n`);
          }
          res.write(`event: exit\ndata: {"code":${a.exit_code ?? "null"}}\n\n`);
          return res.end();
        }
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        conn.on("data", (d: string) => res.write(`event: out\ndata: ${Buffer.from(d, "utf8").toString("base64")}\n\n`));
        conn.on("exit", (code: number) => res.write(`event: exit\ndata: {"code":${code}}\n\n`));
        conn.on("close", () => res.end());
        req.on("close", () => conn.close());
        return;
      }

      const body = req.method === "POST" ? await readJson(req) : {};
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = p.match(r.re);
        if (!m) continue;
        if (seat && body.attempt !== undefined && String(body.attempt) !== seat) return send(res, 403, { error: "a seat can act only as its own attempt" });
        const out = await r.fn(req, res, m, body, seat);
        return send(res, 200, out ?? { ok: true });
      }
      send(res, 404, { error: `no route ${req.method} ${p}` });
    } catch (e) {
      if (!res.headersSent) send(res, Number((e as { status?: number })?.status) || 400, { error: e instanceof Error ? e.message : String(e) });
      else res.end();
    }
  });
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  return server;
}
