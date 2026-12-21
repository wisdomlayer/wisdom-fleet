// Container sandboxes (Docker or Podman) for workers.
//
// A worker in a sandbox runs its harness headless, inside a container that sees only:
//   /workspace     its worktree (read-write)
//   /repo.git      the repo's .git (read-write, so it can commit), with config, hooks and info
//                  read-only, so the agent cannot plant a hook or a config entry that git on the
//                  host would later run
//   /home/agent    a private home for this attempt (seatDir/home): the harness's settings,
//                  sessions and memory live here and survive a resume
//   /fleet/src     the fleet's own hook and MCP bridge (read-only)
// Your home folder, SSH keys, other repos and logins stay outside. Inside, the harness runs
// without permission prompts: the container is the boundary.
//
// The container is started once per attempt and kept running (`sleep infinity`); each turn runs
// `docker exec -i <container> claude -p ...` (or codex exec, pi -p), and so does the setup
// command. Hooks and the bridge reach the daemon through the runtime's host alias, or through the
// egress proxy when the network is an allowlist. The repo's own hooks (Wisdom's recording) cannot
// run inside: they name host paths. The daemon runs them on the host instead (`relayHostHooks`),
// with container paths translated. Network and limits come from the settings sandboxNetwork,
// sandboxAllow, sandboxCpus, sandboxMemory and sandboxPids.

import fs from "node:fs";
import path from "node:path";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { SRC_DIR } from "./paths.ts";
import type { HarnessId } from "./db.ts";
import { home, hooksFrom } from "./harness/util.ts";
export { hostAllowed } from "./egress-proxy.ts";

export type Runtime = "docker" | "podman";

export const IN = {
  workspace: "/workspace",
  gitDir: "/repo.git",
  home: "/home/agent",
  src: "/fleet/src",
  seat: "/fleet/seat",
} as const;

export const DEFAULT_IMAGE = "wisdom-fleet-sandbox:latest";
export const DOCKERFILE_DIR = path.join(SRC_DIR, "..", "sandbox");

/** Where things are as an agent in a sandbox sees them; adapters use these in arguments and config. */
export type SandboxTarget = {
  runtime: Runtime;
  /** Host folder mounted as the agent's home. */
  hostHome: string;
  /** Copy the developer's harness logins into the private home (off: only keys from sandbox.env). */
  shareLogins: boolean;
};

export function runtimeFrom(setting: string): Runtime | null {
  return setting === "docker" || setting === "podman" ? setting : null;
}

export function hostAlias(rt: Runtime): string {
  return rt === "podman" ? "host.containers.internal" : "host.docker.internal";
}

export function containerName(attemptId: string): string {
  return `fleet-${attemptId}`.toLowerCase();
}

/** A seat path as the agent sees it (seatDir is mounted at /fleet/seat). */
export function inSeat(file: string, seatDir: string): string {
  return path.posix.join(IN.seat, path.relative(seatDir, file).replaceAll("\\", "/"));
}

type RunResult = { code: number; out: string; err: string };

function run(cmd: string, args: string[], opts: { timeout?: number; input?: string } = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: opts.timeout ?? 60_000, windowsHide: true, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }, (e, out, err) =>
      resolve({ code: e ? Number((e as { code?: number }).code ?? 1) || 1 : 0, out: String(out ?? ""), err: String(err ?? (e ? String(e) : "")) }),
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

/** The runtime's server version, or null when it is not installed or not running. */
export async function runtimeVersion(rt: Runtime): Promise<string | null> {
  const r = await run(rt, ["version", "--format", "{{.Server.Version}}"], { timeout: 20_000 });
  return r.code === 0 && r.out.trim() ? r.out.trim() : null;
}

export async function imageExists(rt: Runtime, image: string): Promise<boolean> {
  return (await run(rt, ["image", "inspect", image], { timeout: 20_000 })).code === 0;
}

/** Builds the sandbox image. A repo can bring its own Dockerfile at .fleet/Dockerfile (build it FROM the fleet's image). */
export function buildImage(rt: Runtime, image: string, contextDir: string, onLine: (line: string) => void): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(rt, ["build", "-t", image, contextDir], { windowsHide: true });
    const feed = (b: Buffer) => b.toString().split(/\r?\n/).filter(Boolean).forEach(onLine);
    child.stdout.on("data", feed);
    child.stderr.on("data", feed);
    child.on("error", (e) => {
      onLine(String(e));
      resolve(1);
    });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

type Mount = { host: string; target: string; readonly?: boolean };

/** The worktree's own git folder inside the repo's .git (`.git/worktrees/<name>`), from the worktree's .git file. */
export function worktreeGitName(worktree: string): string | null {
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(worktree, ".git"), "utf8"));
    return m ? path.basename(m[1].trim()) : null;
  } catch {
    return null;
  }
}

export function mountsFor(o: { worktree: string; repo: string; hostHome: string; seatDir: string }): Mount[] {
  const gitDir = path.join(o.repo, ".git");
  const mounts: Mount[] = [
    { host: o.worktree, target: IN.workspace },
    { host: gitDir, target: IN.gitDir },
    { host: o.hostHome, target: IN.home },
    { host: SRC_DIR, target: IN.src, readonly: true },
    { host: o.seatDir, target: IN.seat, readonly: true },
  ];
  // What decides which programs git runs stays read-only (Sandcastle does the same).
  for (const rel of ["config", "hooks", "info"]) {
    const p = path.join(gitDir, rel);
    if (fs.existsSync(p)) mounts.push({ host: p, target: `${IN.gitDir}/${rel}`, readonly: true });
  }
  const name = worktreeGitName(o.worktree);
  if (name) {
    for (const rel of ["commondir", "gitdir", "config.worktree"]) {
      const p = path.join(gitDir, "worktrees", name, rel);
      if (fs.existsSync(p)) mounts.push({ host: p, target: `${IN.gitDir}/worktrees/${name}/${rel}`, readonly: true });
    }
  }
  return mounts;
}

async function containerState(rt: Runtime, name: string): Promise<"running" | "stopped" | "missing"> {
  const r = await run(rt, ["container", "inspect", "--format", "{{.State.Running}}", name], { timeout: 20_000 });
  if (r.code !== 0) return "missing";
  return r.out.trim() === "true" ? "running" : "stopped";
}

// ------------------------------------------------------------------ network and resources

/**
 * What a sandbox can reach:
 *   open       the runtime's default network: anything (the default)
 *   allowlist  an internal network with no route out, plus one egress proxy that lets through
 *              only the model APIs and the hosts you add (sandboxAllow); everything else is refused
 *   named      a network you made yourself (fleet config sandboxNetwork <name>)
 */
export type NetworkMode = { kind: "open" } | { kind: "allowlist"; hosts: string[] } | { kind: "named"; name: string };
export type Resources = { cpus?: string; memory?: string; pids?: string };

export const EGRESS_NETWORK = "wisdom-fleet-egress";
export const PROXY_NAME = "wisdom-fleet-proxy";
export const PROXY_ALIAS = "fleet-proxy";
export const PROXY_PORT = 3128;
/** The harnesses' model APIs and sign-in services. Anything else must be added with sandboxAllow. */
export const DEFAULT_ALLOW = [
  "api.anthropic.com", "*.anthropic.com", "claude.ai", "*.claude.ai", "*.claude.com",
  "api.openai.com", "*.openai.com", "chatgpt.com", "*.chatgpt.com",
  "generativelanguage.googleapis.com", "openrouter.ai",
];

export function networkFrom(setting: string, allow: string): NetworkMode {
  const v = setting.trim();
  if (!v || v === "open") return { kind: "open" };
  if (v === "allowlist") return { kind: "allowlist", hosts: [...DEFAULT_ALLOW, ...allow.split(/[\s,]+/).map((h) => h.trim().toLowerCase()).filter(Boolean)] };
  if (v === "none") throw new Error('sandboxNetwork "none" would cut the agent off from its model: use "allowlist" to let through only the model APIs');
  if (!/^[a-zA-Z0-9][\w.-]*$/.test(v)) throw new Error(`sandboxNetwork must be open, allowlist or a network name, not "${v}"`);
  return { kind: "named", name: v };
}

/** Limits for each sandbox: CPUs (e.g. 2 or 1.5), memory (e.g. 4g, 512m; no swap beyond it), processes (e.g. 512). Blank: no limit. */
export function resourcesFrom(get: (k: string) => string): Resources {
  const out: Resources = {};
  const cpus = get("sandboxCpus").trim();
  const memory = get("sandboxMemory").trim();
  const pids = get("sandboxPids").trim();
  if (cpus) {
    if (!/^\d+(\.\d+)?$/.test(cpus) || Number(cpus) <= 0) throw new Error(`sandboxCpus must be a number of CPUs like 2 or 1.5, not "${cpus}"`);
    out.cpus = cpus;
  }
  if (memory) {
    if (!/^\d+(\.\d+)?[bkmg]?$/i.test(memory)) throw new Error(`sandboxMemory must be like 4g or 512m, not "${memory}"`);
    out.memory = memory.toLowerCase();
  }
  if (pids) {
    if (!/^\d+$/.test(pids) || Number(pids) < 16) throw new Error(`sandboxPids must be a whole number of at least 16, not "${pids}"`);
    out.pids = pids;
  }
  return out;
}

export function resourceFlags(r: Resources): string[] {
  return [
    ...(r.cpus ? ["--cpus", r.cpus] : []),
    ...(r.memory ? ["--memory", r.memory, "--memory-swap", r.memory] : []),
    ...(r.pids ? ["--pids-limit", r.pids] : []),
  ];
}

/** Environment for an allowlisted sandbox: every client goes through the egress proxy. */
export function proxyEnv(): Record<string, string> {
  const url = `http://${PROXY_ALIAS}:${PROXY_PORT}`;
  return {
    HTTPS_PROXY: url, HTTP_PROXY: url, https_proxy: url, http_proxy: url,
    NO_PROXY: "localhost,127.0.0.1", no_proxy: "localhost,127.0.0.1",
    NODE_USE_ENV_PROXY: "1", // Node's fetch (the fleet's hook and bridge, Pi) honours the proxy variables only with this
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
}

function hashOf(v: unknown): string {
  return createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);
}

async function labelOf(rt: Runtime, name: string, label: string): Promise<string | null> {
  const r = await run(rt, ["container", "inspect", "--format", `{{index .Config.Labels "${label}"}}`, name], { timeout: 20_000 });
  return r.code === 0 ? r.out.trim() : null;
}

/**
 * The allowlist's network and proxy, shared by every sandbox of this runtime. The proxy is
 * recreated when the allowlist or the daemon's address changes. `daemon` is host:port as the
 * sandboxes reach the fleet daemon: the only plain-HTTP target the proxy forwards.
 */
export async function ensureEgress(rt: Runtime, o: { image: string; hosts: string[]; daemon: string }): Promise<void> {
  if ((await run(rt, ["network", "inspect", EGRESS_NETWORK], { timeout: 20_000 })).code !== 0) {
    const r = await run(rt, ["network", "create", "--internal", "--label", "wisdom-fleet=egress", EGRESS_NETWORK]);
    if (r.code !== 0) throw new Error(`${rt} could not create the network ${EGRESS_NETWORK}: ${r.err.trim().slice(0, 400)}`);
  }
  // The proxy runs the fleet's own source: a new version of it replaces the running proxy.
  const code = fs.readFileSync(path.join(SRC_DIR, "egress-proxy.ts"), "utf8");
  const want = hashOf({ hosts: o.hosts, daemon: o.daemon, image: o.image, code });
  const state = await containerState(rt, PROXY_NAME);
  if (state !== "missing" && (await labelOf(rt, PROXY_NAME, "wisdom-fleet.proxy")) !== want) await removeContainer(rt, PROXY_NAME);
  const now = await containerState(rt, PROXY_NAME);
  if (now === "running") return;
  if (now === "stopped") {
    const r = await run(rt, ["start", PROXY_NAME]);
    if (r.code === 0) return;
    await removeContainer(rt, PROXY_NAME);
  }
  const args = ["run", "-d", "--name", PROXY_NAME, "--init", "--label", `wisdom-fleet.proxy=${want}`, "--restart", "unless-stopped"];
  if (rt === "docker") args.push("--add-host", "host.docker.internal:host-gateway");
  args.push("--mount", `type=bind,source=${SRC_DIR},target=${IN.src},readonly`);
  args.push("-e", `FLEET_ALLOW=${o.hosts.join(",")}`, "-e", `FLEET_ALLOW_HTTP=${o.daemon}`, "-e", `FLEET_PROXY_PORT=${PROXY_PORT}`);
  args.push(o.image, "node", `${IN.src}/egress-proxy.ts`);
  const r = await run(rt, args, { timeout: 120_000 });
  if (r.code !== 0) throw new Error(`${rt} could not start the egress proxy: ${r.err.trim().slice(0, 600)}`);
  const c = await run(rt, ["network", "connect", "--alias", PROXY_ALIAS, EGRESS_NETWORK, PROXY_NAME]);
  if (c.code !== 0) throw new Error(`${rt} could not attach the egress proxy to ${EGRESS_NETWORK}: ${c.err.trim().slice(0, 400)}`);
}

/**
 * Installs a persona's skills in a private home, where each harness finds them by itself:
 * ~/.claude/skills for Claude Code, ~/.agents/skills for Codex and Pi. Replaced each time, so an
 * edited skill reaches the next turn. Returns the names installed.
 */
export function installSkills(hostHome: string, dirs: string[]): string[] {
  const names: string[] = [];
  for (const root of [path.join(hostHome, ".claude", "skills"), path.join(hostHome, ".agents", "skills")]) {
    for (const dir of dirs) {
      const name = path.basename(dir);
      const to = path.join(root, name);
      fs.rmSync(to, { recursive: true, force: true });
      fs.mkdirSync(root, { recursive: true });
      fs.cpSync(dir, to, { recursive: true });
      if (!names.includes(name)) names.push(name);
    }
  }
  return names;
}

/** Login files that seedHome copies into a private home when logins are shared. */
const COPIED_LOGINS = [[".claude", ".credentials.json"], [".codex", "auth.json"], [".pi", "agent", "auth.json"]];

/** Deletes the copied logins from a private home (when its task is removed); keeps everything else. */
export function forgetLogins(hostHome: string): string[] {
  const gone: string[] = [];
  for (const parts of COPIED_LOGINS) {
    const f = path.join(hostHome, ...parts);
    if (fs.existsSync(f)) {
      fs.rmSync(f, { force: true });
      gone.push(f);
    }
  }
  return gone;
}

/** The proxy's recent refusals: "DENY host:port" lines, newest last. */
export async function recentDenials(rt: Runtime, n = 20): Promise<string[]> {
  const r = await run(rt, ["logs", "--tail", "400", PROXY_NAME], { timeout: 20_000 });
  if (r.code !== 0) return [];
  return `${r.out}\n${r.err}`.split(/\r?\n/).filter((l) => l.startsWith("DENY ")).slice(-n);
}

export type ContainerSpec = {
  name: string;
  image: string;
  mounts: Mount[];
  labels: Record<string, string>;
  network?: NetworkMode;
  resources?: Resources;
  /** Set on the container itself, so every exec (setup, each turn) has it. Not for secrets. */
  env?: Record<string, string>;
};

/** The flags `run` gets for a spec (without name, labels and image). */
export function runFlags(rt: Runtime, spec: ContainerSpec): string[] {
  const args = ["--init", "-w", IN.workspace];
  const net = spec.network ?? { kind: "open" };
  if (net.kind === "allowlist") args.push("--network", EGRESS_NETWORK);
  else if (net.kind === "named") args.push("--network", net.name);
  if (rt === "docker" && net.kind !== "allowlist") args.push("--add-host", "host.docker.internal:host-gateway");
  args.push(...resourceFlags(spec.resources ?? {}));
  for (const [k, v] of Object.entries(spec.env ?? {})) args.push("-e", `${k}=${v}`);
  for (const m of spec.mounts) args.push("--mount", `type=bind,source=${m.host},target=${m.target}${m.readonly ? ",readonly" : ""}`);
  return args;
}

/**
 * Starts the attempt's container, creating it the first time. Idempotent. A container whose
 * image, mounts, network, limits or environment no longer match the settings is replaced
 * (between turns: nothing runs in it, and everything it keeps is in its mounts).
 */
export async function ensureContainer(rt: Runtime, spec: ContainerSpec): Promise<void> {
  const flags = runFlags(rt, spec);
  const want = hashOf({ image: spec.image, flags });
  let state = await containerState(rt, spec.name);
  if (state !== "missing" && (await labelOf(rt, spec.name, "wisdom-fleet.config")) !== want) {
    await removeContainer(rt, spec.name);
    state = "missing";
  }
  if (state === "running") return;
  if (state === "stopped") {
    const r = await run(rt, ["start", spec.name]);
    if (r.code !== 0) throw new Error(`${rt} could not start ${spec.name}: ${r.err.trim().slice(0, 400)}`);
    return;
  }
  const args = ["run", "-d", "--name", spec.name, "--label", `wisdom-fleet.config=${want}`];
  for (const [k, v] of Object.entries(spec.labels)) args.push("--label", `${k}=${v}`);
  args.push(...flags, spec.image, "sleep", "infinity");
  const r = await run(rt, args, { timeout: 120_000 });
  if (r.code !== 0) throw new Error(`${rt} could not create the sandbox: ${r.err.trim().slice(0, 600)}`);
}

export async function stopContainer(rt: Runtime, name: string): Promise<void> {
  await run(rt, ["stop", "-t", "3", name], { timeout: 30_000 });
}

export async function removeContainer(rt: Runtime, name: string): Promise<void> {
  await run(rt, ["rm", "-f", name], { timeout: 30_000 });
}

function gitConfig(key: string): string {
  try {
    return execFileSync("git", ["config", "--get", key], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

/** Git inside the container: the worktree's own git dir, the host's line-ending setting, and the developer's identity. */
export function gitEnv(worktree: string): Record<string, string> {
  const name = worktreeGitName(worktree);
  const env: Record<string, string> = {};
  if (name) {
    env.GIT_DIR = `${IN.gitDir}/worktrees/${name}`;
    env.GIT_WORK_TREE = IN.workspace;
  }
  const cfg: [string, string][] = [
    ["safe.directory", "*"], // the bind mount's owner is not the container user
    ["core.filemode", "false"], // files from a Windows host look executable
  ];
  const autocrlf = gitConfig("core.autocrlf");
  if (autocrlf) cfg.push(["core.autocrlf", autocrlf]); // otherwise every CRLF file on a Windows host looks modified
  env.GIT_CONFIG_COUNT = String(cfg.length);
  cfg.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  const user = gitConfig("user.name");
  const email = gitConfig("user.email");
  if (user) env.GIT_AUTHOR_NAME = env.GIT_COMMITTER_NAME = user;
  if (email) env.GIT_AUTHOR_EMAIL = env.GIT_COMMITTER_EMAIL = email;
  return env;
}

/** Keys the developer lets into sandboxes: ~/.wisdom-fleet/sandbox.env (KEY=VALUE lines). Never inside the repo. */
export function sandboxSecrets(fleetHome: string): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (const line of fs.readFileSync(path.join(fleetHome, "sandbox.env"), "utf8").split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (!m || line.trim().startsWith("#")) continue;
      const v = m[2].replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
      out[m[1]] = v || process.env[m[1]] || ""; // an empty value takes the daemon's own environment
      if (!out[m[1]]) delete out[m[1]];
    }
  } catch {
    /* no file */
  }
  return out;
}

/** An env file for `exec --env-file`: values stay out of the process list. One line per key, no newlines. */
export function writeEnvFile(file: string, env: Record<string, string>) {
  const lines = Object.entries(env)
    .filter(([, v]) => v !== undefined && !/[\r\n]/.test(v))
    .map(([k, v]) => `${k}=${v}`);
  fs.writeFileSync(file, lines.join("\n") + "\n", { mode: 0o600 });
}

/** `exec` in the attempt's container. tty: an interactive terminal; otherwise stdin only (a headless turn). */
export function execArgs(o: { name: string; envFile: string; command: string; args: string[]; tty?: boolean }): string[] {
  return ["exec", o.tty === false ? "-i" : "-it", "-w", IN.workspace, "--env-file", o.envFile, o.name, o.command, ...o.args];
}

/** Runs a shell command in the attempt's container (the setup command), as the agent would. */
export async function execShell(rt: Runtime, o: { name: string; envFile: string; command: string; timeoutMs: number }): Promise<{ code: number; out: string }> {
  const r = await run(rt, ["exec", "-w", IN.workspace, "--env-file", o.envFile, o.name, "sh", "-lc", o.command], { timeout: o.timeoutMs });
  return { code: r.code, out: `${r.out}${r.err}` };
}

// ------------------------------------------------------------------ private homes

function mergeJsonFile(file: string, patch: (cur: Record<string, unknown>) => Record<string, unknown>) {
  let cur: Record<string, unknown> = {};
  try {
    cur = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    /* new */
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(patch(cur), null, 2));
}

function copyOnce(from: string, to: string) {
  if (fs.existsSync(to) || !fs.existsSync(from)) return false;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  return true;
}

/** The harness's config folder in the private home, and the env var that points the harness at it. */
export function homeEnv(harness: HarnessId): Record<string, string> {
  if (harness === "claude") return { HOME: IN.home, CLAUDE_CONFIG_DIR: `${IN.home}/.claude` };
  if (harness === "codex") return { HOME: IN.home, CODEX_HOME: `${IN.home}/.codex` };
  return { HOME: IN.home, PI_CODING_AGENT_DIR: `${IN.home}/.pi/agent` };
}

/** Host paths of the same folders, for persona tracking. */
export function hostHomeEnv(harness: HarnessId, hostHome: string): Record<string, string> {
  const e = homeEnv(harness);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(e)) out[k] = path.join(hostHome, path.posix.relative(IN.home, v));
  return out;
}

/**
 * Prepares the private home so the harness starts without a first-run screen: onboarding done,
 * /workspace trusted, no confirmation for running without prompts. Logins are copied only when
 * the developer turned shareLogins on.
 */
export function seedHome(harness: HarnessId, hostHome: string, shareLogins: boolean): string[] {
  const notes: string[] = [];
  fs.mkdirSync(hostHome, { recursive: true });
  if (harness === "claude") {
    const cfg = path.join(hostHome, ".claude");
    mergeJsonFile(path.join(cfg, ".claude.json"), (j) => ({
      ...j,
      hasCompletedOnboarding: true,
      projects: { ...((j.projects as object) ?? {}), [IN.workspace]: { ...(((j.projects as Record<string, object>) ?? {})[IN.workspace] ?? {}), hasTrustDialogAccepted: true } },
    }));
    mergeJsonFile(path.join(cfg, "settings.json"), (j) => ({ ...j, skipDangerousModePermissionPrompt: true }));
    if (shareLogins && copyOnce(path.join(home(), ".claude", ".credentials.json"), path.join(cfg, ".credentials.json"))) notes.push("copied your Claude Code login into the sandbox");
  } else if (harness === "codex") {
    const cfg = path.join(hostHome, ".codex");
    fs.mkdirSync(cfg, { recursive: true });
    const toml = path.join(cfg, "config.toml");
    if (!fs.existsSync(toml)) fs.writeFileSync(toml, `check_for_update_on_startup = false\n\n[projects."${IN.workspace}"]\ntrust_level = "trusted"\n`);
    if (shareLogins && copyOnce(path.join(home(), ".codex", "auth.json"), path.join(cfg, "auth.json"))) notes.push("copied your Codex login into the sandbox");
  } else {
    const cfg = path.join(hostHome, ".pi", "agent");
    fs.mkdirSync(cfg, { recursive: true });
    const settings = path.join(cfg, "settings.json");
    if (!fs.existsSync(settings)) {
      // Only the provider and model: the host's settings name host paths (extensions, packages).
      let host: Record<string, unknown> = {};
      try {
        host = JSON.parse(fs.readFileSync(path.join(home(), ".pi", "agent", "settings.json"), "utf8"));
      } catch {
        /* none */
      }
      const pick = Object.fromEntries(Object.entries(host).filter(([k]) => ["defaultProvider", "defaultModel", "defaultThinkingLevel"].includes(k)));
      fs.writeFileSync(settings, JSON.stringify(pick, null, 2));
    }
    if (shareLogins) {
      if (copyOnce(path.join(home(), ".pi", "agent", "auth.json"), path.join(cfg, "auth.json"))) notes.push("copied your Pi login into the sandbox");
      copyOnce(path.join(home(), ".pi", "agent", "models.json"), path.join(cfg, "models.json"));
    }
  }
  return notes;
}

// ------------------------------------------------------------------ host hook relay

/** Maps container paths in a hook payload to host paths, so host tools read the right files. */
export function toHostPaths(value: unknown, map: [string, string][]): unknown {
  if (typeof value === "string") {
    for (const [inside, host] of map) {
      if (value === inside) return host;
      if (value.startsWith(inside + "/")) return path.join(host, ...value.slice(inside.length + 1).split("/"));
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => toHostPaths(v, map));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toHostPaths(v, map)]));
  return value;
}

type HookEntry = { matcher?: string; hooks?: { type?: string; command?: string; timeout?: number }[] };

/** The repo's own hooks for a harness (gitignored local config: Wisdom's recording), which the fleet runs on the host for sandboxed seats. */
export function hostHooks(harness: HarnessId, repo: string): Record<string, HookEntry[]> {
  if (harness === "claude") return hooksFrom(path.join(repo, ".claude", "settings.local.json")) as Record<string, HookEntry[]>;
  if (harness === "codex") return hooksFrom(path.join(repo, ".codex", "hooks.json")) as Record<string, HookEntry[]>;
  return {};
}

function matches(matcher: string | undefined, tool: string): boolean {
  if (!matcher || matcher === "*" || !tool) return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(tool);
  } catch {
    return matcher === tool;
  }
}

/** Runs the repo's hooks for this event on the host, one after another, with the translated payload on stdin. */
export async function relayHostHooks(o: { harness: HarnessId; repo: string; cwd: string; event: Record<string, unknown>; map: [string, string][] }): Promise<number> {
  const name = String(o.event.hook_event_name ?? "");
  const entries = hostHooks(o.harness, o.repo)[name] ?? [];
  if (!entries.length) return 0;
  const payload = JSON.stringify(toHostPaths(o.event, o.map));
  const tool = String(o.event.tool_name ?? "");
  let ran = 0;
  for (const e of entries) {
    if (!matches(e.matcher, tool)) continue;
    for (const h of e.hooks ?? []) {
      if (h.type && h.type !== "command") continue;
      if (!h.command) continue;
      ran++;
      await new Promise<void>((resolve) => {
        const child = spawn(h.command!, { cwd: o.cwd, shell: true, windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
        const timer = setTimeout(() => child.kill(), Math.min(60, h.timeout ?? 30) * 1000);
        child.on("error", () => resolve());
        child.on("close", () => {
          clearTimeout(timer);
          resolve();
        });
        child.stdin.on("error", () => {});
        child.stdin.end(payload);
      });
    }
  }
  return ran;
}
