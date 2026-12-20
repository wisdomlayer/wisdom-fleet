// The egress proxy for sandboxes on an allowlist (sandboxNetwork = allowlist).
//
// Allowlisted sandboxes sit on an internal network with no route out. This proxy is the only
// container on both that network and the runtime's default one. It lets through:
//   - HTTPS (CONNECT) to the hosts in FLEET_ALLOW, on port 443 ("*.example.com" covers subdomains)
//   - plain HTTP to the fleet daemon only (FLEET_ALLOW_HTTP, host:port): the fleet's hook and bridge
// and refuses everything else with 403, logging "DENY host:port" (fleet sandbox status shows them).
// It reads no traffic: HTTPS stays encrypted end to end.

import http from "node:http";
import net from "node:net";

/** True when `host` is on the allowlist: an exact name, or `*.example.com` for its subdomains. */
export function hostAllowed(host: string, allow: string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return allow.some((a) => (a.startsWith("*.") ? h.endsWith(a.slice(1)) && h.length > a.length - 1 : h === a));
}

/** host and port from a CONNECT target ("example.com:443", "[::1]:443"). */
export function splitTarget(target: string, defaultPort: number): { host: string; port: number } {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(target) ?? /^([^:]+)(?::(\d+))?$/.exec(target);
  return { host: (m?.[1] ?? target).toLowerCase(), port: Number(m?.[2] ?? defaultPort) };
}

export function createEgressProxy(o: { allow: string[]; allowHttp: string[]; log?: (line: string) => void }): http.Server {
  const log = o.log ?? ((l: string) => console.log(l));
  const plain = new Set(o.allowHttp.map((x) => x.toLowerCase()));
  const server = http.createServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "");
    } catch {
      res.writeHead(400).end("absolute URL expected");
      return;
    }
    const port = Number(url.port || 80);
    const key = `${url.hostname.toLowerCase()}:${port}`;
    if (url.protocol !== "http:" || !plain.has(key)) {
      log(`DENY ${key}`);
      res.writeHead(403, { "content-type": "text/plain" }).end(`blocked by the fleet's sandbox allowlist: ${key}\n`);
      return;
    }
    const headers = { ...req.headers };
    delete headers["proxy-connection"];
    delete headers["proxy-authorization"];
    const up = http.request({ host: url.hostname, port, method: req.method, path: `${url.pathname}${url.search}`, headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on("error", () => {
      if (!res.headersSent) res.writeHead(502).end();
      else res.end();
    });
    req.on("error", () => up.destroy());
    res.on("error", () => up.destroy());
    req.pipe(up);
  });
  server.on("connect", (req, client: net.Socket, head: Buffer) => {
    // A client that hangs up (ECONNRESET) must never take the proxy down with it.
    client.on("error", () => client.destroy());
    const { host, port } = splitTarget(req.url ?? "", 443);
    const ok = (port === 443 && hostAllowed(host, o.allow)) || plain.has(`${host}:${port}`);
    if (!ok) {
      log(`DENY ${host}:${port}`);
      client.end("HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nblocked by the fleet's sandbox allowlist\n");
      return;
    }
    let open = false;
    const up = net.connect(port, host, () => {
      open = true;
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) up.write(head);
      up.pipe(client);
      client.pipe(up);
    });
    up.on("error", () => (open ? client.destroy() : client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n")));
    client.on("close", () => up.destroy());
  });
  server.on("clientError", (_e, socket) => socket.destroy());
  // Long-polls (a worker waiting for the lead's answer) must not time out here.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;
  return server;
}

if (import.meta.main) {
  const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const port = Number(process.env.FLEET_PROXY_PORT ?? 3128);
  const server = createEgressProxy({ allow: list(process.env.FLEET_ALLOW).map((h) => h.toLowerCase()), allowHttp: list(process.env.FLEET_ALLOW_HTTP) });
  server.listen(port, "0.0.0.0", () => console.log(`egress proxy on :${port}; allowed: ${process.env.FLEET_ALLOW}`));
}
