// The fleet's hook, for the harnesses that run command hooks (Claude Code, and Codex through
// -c hooks.* session flags). The harness runs it for each lifecycle event of a seat and it
// relays the event to the fleet daemon. (Pi has no command hooks: its extension relays instead.)
//
// It never breaks the agent: if the daemon is unreachable it exits 0.
// PermissionRequest is the one event that waits: the request goes to the "Needs you" inbox and
// the hook returns the decision. If the developer chooses to answer in the terminal (or the
// daemon is down), the hook returns no decision and the harness shows its own prompt.
// Codex expects JSON on stdout from every hook, so for Codex it always prints an object.

const URL_BASE = process.env.FLEET_URL ?? "";
const TOKEN = process.env.FLEET_TOKEN ?? "";
const ATTEMPT = process.env.FLEET_ATTEMPT ?? "";
const HARNESS = process.env.FLEET_HARNESS ?? "claude";

async function readStdin(): Promise<string> {
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

async function post(path: string, body: unknown, timeoutMs: number): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`${URL_BASE}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, "x-fleet-attempt": ATTEMPT },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function permissionOutput(resolution: Record<string, unknown>): string | null {
  if (resolution.allow === true) {
    return JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
  }
  if (resolution.allow === false) {
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: String(resolution.message ?? "The developer denied this in the fleet inbox.") },
      },
    });
  }
  return null; // answer in the terminal
}

async function main(): Promise<string | null> {
  if (!URL_BASE || !ATTEMPT) return null;
  const raw = await readStdin();
  let event: Record<string, unknown> = {};
  try {
    event = JSON.parse(raw || "{}");
  } catch {
    return null;
  }
  const name = String(event.hook_event_name ?? "");
  // The fleet's own tools (report, remember, …) are how the agent works here: nobody has to allow them.
  if (name === "PermissionRequest" && String(event.tool_name ?? "").startsWith("mcp__fleet__")) return permissionOutput({ allow: true });
  const opened = await post("/internal/hooks", { attempt: ATTEMPT, event }, name === "PermissionRequest" ? 5000 : 2500);
  if (name !== "PermissionRequest" || !opened?.interaction) return null;

  const id = String(opened.interaction);
  let failures = 0;
  for (;;) {
    const r = await post(`/internal/interactions/${id}/wait`, { attempt: ATTEMPT }, 35_000);
    if (!r) {
      if (++failures > 30) return null; // daemon gone for a while: let the terminal prompt take over
      await new Promise((res) => setTimeout(res, 2000));
      continue;
    }
    failures = 0;
    if (r.state === "resolved") return permissionOutput((r.resolution ?? {}) as Record<string, unknown>);
    if (r.state === "cancelled") return null;
  }
}

if (import.meta.main) {
  const finish = (out: string | null) => {
    if (out) process.stdout.write(out);
    else if (HARNESS === "codex") process.stdout.write("{}");
    process.exit(0);
  };
  main().then(finish, () => finish(null));
}
