// What shapes an agent's decisions, recorded per launch.
//
// Every harness builds its behaviour from files it reads before and during a session:
// instruction files (CLAUDE.md, AGENTS.md), memory it writes for itself, skills, settings with
// hooks and permissions, MCP servers, subagent definitions, plus what the fleet itself adds at
// launch (its instructions, model, flags). Each harness adapter names those sources
// (`sources()`); this module reads them, hashes every file, keeps a redacted copy of each text
// file in the fleet's own folder, and compares snapshots, so the board can say what an agent
// was working from and what changed while it ran (a memory it wrote, a skill someone edited).
//
// Credentials are never read: login files are skipped by name, and secret-looking values in
// JSON and TOML settings are replaced before a copy is kept. Copies stay on this machine.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type PersonaKind =
  | "launch" // what the fleet passes at launch: its instructions, model, flags
  | "instructions" // CLAUDE.md, AGENTS.md, SYSTEM.md, rules
  | "memory" // what the agent wrote for itself to read later
  | "skills"
  | "agents" // subagent definitions
  | "commands" // slash commands and prompt templates
  | "settings" // settings files: permissions, hooks, model defaults
  | "hooks"
  | "mcp"
  | "extensions"
  | "plugins"
  | "rules"; // execution policy (Codex rules)

export type PersonaScope = "fleet" | "managed" | "user" | "project" | "local" | "plugin" | "bundled";

/** A place a harness reads from, as an adapter names it. */
export type SourceSpec = {
  kind: PersonaKind;
  scope: PersonaScope;
  label: string;
  /** A file, or a folder when `dir` is set. */
  path?: string;
  dir?: boolean;
  /** Content the fleet itself supplies (its instructions, the launch flags). */
  text?: string;
  /** Leave the item out when the path does not exist (ancestor folders, optional files). */
  optional?: boolean;
  /** Reduce a file to the part that matters before it is hashed and kept (~/.claude.json's MCP servers). */
  pick?: (raw: string) => string;
  note?: string;
};

export type PersonaItem = {
  kind: PersonaKind;
  scope: PersonaScope;
  label: string;
  path: string | null;
  /** For a file inside a folder source: its path relative to that folder. */
  file?: string;
  exists: boolean;
  bytes?: number;
  mtime?: string;
  /** sha256 of the file as it is on disk (or of the picked part): what changes are measured by. */
  hash?: string;
  /** sha256 of the redacted copy kept in the fleet's blob folder. */
  blob?: string;
  redacted?: boolean;
  binary?: boolean;
  truncated?: boolean;
  note?: string;
};

export type PersonaChange = { change: "added" | "removed" | "modified"; item: PersonaItem; before?: PersonaItem };

const KEEP_BYTES = 256 * 1024; // larger text files are hashed but not copied
const HASH_BYTES = 16 * 1024 * 1024; // larger files are identified by size and time
const DIR_FILES = 1500;
const DIR_DEPTH = 6;
const SKIP_DIRS = new Set(["node_modules", ".git", "__pycache__", "cache", ".cache", "tmp", ".tmp", "dist", "build", ".trash"]); // .trash: deleted skills
const NEVER_READ = /^(auth\.json|\.credentials\.json|credentials\.json|.*\.pem|.*\.key|\.env(\..*)?|.*-wal|.*-shm|.*\.lock)$/i;
const SECRET_KEY = /(token|secret|password|passwd|api[-_]?key|apikey|authorization|bearer|cookie|credential|private[-_]?key|client[-_]?secret)/i;
const SECRET_CONTAINER = /^(env|headers|http_headers|env_http_headers)$/i;
const TEXT_EXT = /\.(md|mdx|txt|json|jsonc|toml|ya?ml|rules|ts|js|mjs|cjs|py|sh|ps1|cmd|bat)$/i;

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/** Replaces secret-looking values in parsed JSON. Objects named env or headers lose all their values. */
export function redactJson(value: unknown, inSecretContainer = false): unknown {
  if (Array.isArray(value)) return value.map((v) => redactJson(v, inSecretContainer));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (inSecretContainer || SECRET_KEY.test(k)) out[k] = typeof v === "object" && v !== null ? redactJson(v, true) : "<redacted>";
      else out[k] = redactJson(v, SECRET_CONTAINER.test(k));
    }
    return out;
  }
  return inSecretContainer ? "<redacted>" : value;
}

/** Line-based redaction for TOML: secret-looking keys, and every value inside an [*.env] or [*.headers] table. */
export function redactToml(text: string): string {
  let table = "";
  return text
    .split(/\r?\n/)
    .map((line) => {
      const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*$/.exec(line);
      if (header) {
        table = header[1];
        return line;
      }
      const kv = /^(\s*([A-Za-z0-9_."'-]+)\s*=\s*)(.*)$/.exec(line);
      if (!kv) return line;
      const key = kv[2];
      const lastTable = table.split(".").at(-1)?.replace(/["']/g, "") ?? "";
      if (SECRET_KEY.test(key) || SECRET_CONTAINER.test(lastTable) || /(^|\.)(env|headers|http_headers)\s*$/i.test(key)) return `${kv[1]}"<redacted>"`;
      if (/=\s*\{/.test(line) && /(env|headers)\s*=/.test(line)) return `${kv[1]}"<redacted>"`;
      return line;
    })
    .join("\n");
}

/** A redacted text copy of a settings-like file, by its extension. Instruction and memory files are kept as they are. */
export function redactText(file: string, text: string): { text: string; redacted: boolean } {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".json" || ext === ".jsonc") {
    try {
      const out = JSON.stringify(redactJson(JSON.parse(text)), null, 2);
      return { text: out, redacted: out !== JSON.stringify(JSON.parse(text), null, 2) };
    } catch {
      return { text, redacted: false };
    }
  }
  if (ext === ".toml") {
    const out = redactToml(text);
    return { text: out, redacted: out !== text };
  }
  return { text, redacted: false };
}

function isBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

export class PersonaStore {
  readonly blobDir: string;

  constructor(blobDir: string) {
    this.blobDir = blobDir;
    fs.mkdirSync(blobDir, { recursive: true });
  }

  /** Keeps a copy by its own hash and returns that hash. */
  keep(text: string): string {
    const h = sha256(text);
    const file = path.join(this.blobDir, h);
    if (!fs.existsSync(file)) fs.writeFileSync(file, text);
    return h;
  }

  read(hash: string): string | null {
    if (!/^[a-f0-9]{64}$/.test(hash)) return null;
    const file = path.join(this.blobDir, hash);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  }

  private fileItem(spec: SourceSpec, abs: string, rel?: string): PersonaItem {
    const base: PersonaItem = { kind: spec.kind, scope: spec.scope, label: spec.label, path: spec.path ?? null, ...(rel ? { file: rel } : {}), exists: true, ...(spec.note ? { note: spec.note } : {}) };
    let st: fs.Stats;
    try {
      st = fs.statSync(abs);
    } catch {
      return { ...base, exists: false };
    }
    base.bytes = st.size;
    base.mtime = st.mtime.toISOString();
    if (NEVER_READ.test(path.basename(abs))) return { ...base, note: "not read: may hold credentials", hash: `size:${st.size}:${st.mtimeMs}` };
    if (st.size > HASH_BYTES) return { ...base, hash: `size:${st.size}:${st.mtimeMs}`, truncated: true };
    let buf = fs.readFileSync(abs);
    if (spec.pick && !rel) {
      try {
        buf = Buffer.from(spec.pick(buf.toString("utf8")), "utf8");
        base.bytes = buf.length;
      } catch (e) {
        return { ...base, note: `could not read: ${String(e).slice(0, 120)}`, hash: sha256(buf) };
      }
    }
    base.hash = sha256(buf);
    if (isBinary(buf) || (!TEXT_EXT.test(abs) && rel && !/^[^.]+$/.test(path.basename(abs)))) return { ...base, binary: isBinary(buf) || undefined };
    if (buf.length > KEEP_BYTES) return { ...base, truncated: true };
    const { text, redacted } = redactText(abs, buf.toString("utf8"));
    return { ...base, blob: this.keep(text), ...(redacted ? { redacted: true } : {}) };
  }

  private walk(dir: string, depth: number, out: string[]) {
    if (out.length >= DIR_FILES || depth > DIR_DEPTH) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (out.length >= DIR_FILES) return;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) this.walk(abs, depth + 1, out);
      } else if (e.isFile()) out.push(abs);
    }
  }

  /** Reads every source. Missing optional sources are left out; other missing ones are listed as absent. */
  scan(specs: SourceSpec[]): PersonaItem[] {
    const items: PersonaItem[] = [];
    const seen = new Set<string>();
    for (const spec of specs) {
      if (spec.text !== undefined) {
        items.push({ kind: spec.kind, scope: spec.scope, label: spec.label, path: null, exists: true, bytes: Buffer.byteLength(spec.text), hash: sha256(spec.text), blob: this.keep(spec.text), ...(spec.note ? { note: spec.note } : {}) });
        continue;
      }
      if (!spec.path) continue;
      const abs = path.resolve(spec.path);
      const key = `${spec.kind}|${process.platform === "win32" ? abs.toLowerCase() : abs}|${spec.pick ? spec.label : ""}`;
      if (seen.has(key)) continue; // AGENTS.md and AGENTS.MD are one file on Windows
      seen.add(key);
      if (!fs.existsSync(abs)) {
        if (!spec.optional) items.push({ kind: spec.kind, scope: spec.scope, label: spec.label, path: spec.path, exists: false, ...(spec.note ? { note: spec.note } : {}) });
        continue;
      }
      if (spec.dir) {
        const files: string[] = [];
        this.walk(abs, 0, files);
        if (!files.length) {
          items.push({ kind: spec.kind, scope: spec.scope, label: spec.label, path: spec.path, exists: true, note: "empty folder" });
          continue;
        }
        for (const f of files) items.push(this.fileItem(spec, f, path.relative(abs, f).replaceAll("\\", "/")));
        if (files.length >= DIR_FILES) items.push({ kind: spec.kind, scope: spec.scope, label: spec.label, path: spec.path, exists: true, note: `only the first ${DIR_FILES} files are tracked` });
      } else {
        items.push(this.fileItem(spec, abs));
      }
    }
    return items;
  }
}

export function itemKey(i: PersonaItem): string {
  const p = (i.path ?? "").replaceAll("\\", "/");
  return `${i.kind}|${i.scope}|${i.label}|${process.platform === "win32" ? p.toLowerCase() : p}|${i.file ?? ""}`;
}

/** What differs between two snapshots: files that appeared, disappeared or changed. */
export function diffPersona(before: PersonaItem[], after: PersonaItem[]): PersonaChange[] {
  const b = new Map(before.map((i) => [itemKey(i), i]));
  const a = new Map(after.map((i) => [itemKey(i), i]));
  const out: PersonaChange[] = [];
  for (const [k, item] of a) {
    const prev = b.get(k);
    if (!prev || (!prev.exists && item.exists)) {
      if (item.exists) out.push({ change: "added", item });
    } else if (prev.exists && !item.exists) out.push({ change: "removed", item: prev });
    else if (prev.hash !== item.hash) out.push({ change: "modified", item, before: prev });
  }
  for (const [k, item] of b) if (!a.has(k) && item.exists) out.push({ change: "removed", item });
  return out;
}

/** A short count per kind, for the board and the lead. */
export function summarizePersona(items: PersonaItem[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const i of items) if (i.exists && !i.note?.startsWith("empty")) out[i.kind] = (out[i.kind] ?? 0) + 1;
  return out;
}

/** Folders from `from` up to the filesystem root, nearest first. */
export function ancestors(from: string): string[] {
  const out: string[] = [];
  for (let d = path.resolve(from); ; d = path.dirname(d)) {
    out.push(d);
    if (path.dirname(d) === d) return out;
  }
}

/** Folders from `top` down to `cwd`, outermost first (both included). Only `cwd` when it is not inside `top`. */
export function between(top: string, cwd: string): string[] {
  const rel = path.relative(top, cwd);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return [path.resolve(cwd)];
  const out = [path.resolve(top)];
  let d = path.resolve(top);
  for (const part of rel.split(/[\\/]/).filter(Boolean)) {
    d = path.join(d, part);
    out.push(d);
  }
  return out;
}
