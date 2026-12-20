// The fleet's window onto Wisdom: runs the `wisdom` CLI (glance, open) and parses its
// plain-text answers into typed evidence. Wisdom stays the source of truth; the fleet never
// writes to its ledger.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type EvidenceCall = {
  turn: number;
  id: string; // c3
  seq: number; // 3
  tool: string;
  target: string | null; // the file or thing a call named in its header, if any
  status: string; // ok, failed, pending, ...
  input: Record<string, unknown> | null;
  patches: string[]; // p1, p2
};

export type EvidencePatch = {
  turn: number;
  id: string; // p1
  file: string;
  worktree: string | null; // the linked worktree the path is relative to, if any
  kind: string; // modify, create, delete, ...
  during: string | null; // c4, or null when observed outside any call
  stat: string;
};

export type EvidenceTurn = {
  n: number;
  input: string;
  calls: EvidenceCall[];
  patches: EvidencePatch[];
};

export type SessionEvidence = {
  found: boolean;
  sessionId: string;
  status: string | null; // recording, closed
  turns: EvidenceTurn[];
  gaps: string[]; // "not recorded" lines
  error?: string;
};

let cachedCli: { cmd: string; prefix: string[] } | null = null;

/** Finds the Wisdom CLI's JavaScript entry so it runs under node without a shell. */
export function resolveWisdomCli(): { cmd: string; prefix: string[] } {
  if (cachedCli) return cachedCli;
  const explicit = process.env.FLEET_WISDOM_CLI ?? process.env.WISDOM_CLI_PATH;
  if (explicit && fs.existsSync(explicit)) return (cachedCli = { cmd: process.execPath, prefix: [explicit] });
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of ["wisdom.cmd", "wisdom"]) {
      if (!fs.existsSync(path.join(dir, name))) continue;
      for (const candidate of [
        path.join(dir, "node_modules", "@wisdomlayer", "wisdom", "dist", "src", "bin.js"),
        path.join(dir, "..", "lib", "node_modules", "@wisdomlayer", "wisdom", "dist", "src", "bin.js"),
      ]) {
        if (fs.existsSync(candidate)) return (cachedCli = { cmd: process.execPath, prefix: [candidate] });
      }
    }
  }
  return (cachedCli = { cmd: "wisdom", prefix: [] });
}

export function runWisdom(cwd: string, args: string[], timeoutMs = 60_000): Promise<{ code: number; stdout: string; stderr: string }> {
  const cli = resolveWisdomCli();
  return new Promise((resolve) => {
    execFile(
      cli.cmd,
      [...cli.prefix, ...args],
      { cwd, maxBuffer: 128 * 1024 * 1024, timeout: timeoutMs, windowsHide: true, encoding: "utf8" },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === "number" ? Number((err as { code: number }).code) : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

const FOOTER = /^(complete|limited)\b.*$/m;

/** Reads a whole Wisdom answer, following `limited · … continue: {...}` pages at a fixed version. */
export async function readWhole(cwd: string, args: string[]): Promise<{ ok: boolean; text: string; error?: string }> {
  let text = "";
  let from: number | null = null;
  let at: string | null = null;
  for (let page = 0; page < 200; page++) {
    const extra: string[] = [];
    if (from !== null) extra.push("--from", String(from));
    if (at !== null) extra.push("--at", at);
    const r = await runWisdom(cwd, [...args, ...extra]);
    const outText = r.stdout.replace(/\r\n/g, "\n");
    const lines = outText.trimEnd().split("\n");
    const last = lines[lines.length - 1] ?? "";
    if (!FOOTER.test(last)) {
      return { ok: false, text, error: (r.stderr || outText).trim().slice(0, 2000) || `wisdom exited ${r.code}` };
    }
    // Drop the header line on continuation pages? Wisdom repeats nothing; keep body only.
    text += lines.slice(0, -1).join("\n") + "\n";
    if (last.startsWith("complete")) return { ok: true, text };
    const m = last.match(/continue:\s*(\{.*\})/);
    if (!m) return { ok: true, text };
    try {
      const cont = JSON.parse(m[1]) as { from?: number; at?: string | number };
      if (cont.from === undefined) return { ok: true, text };
      from = Number(cont.from);
      at = cont.at !== undefined ? String(cont.at) : at;
    } catch {
      return { ok: true, text };
    }
  }
  return { ok: true, text };
}

// ---------------------------------------------------------------- parsing

/** Joins `⤷` continuation pieces back onto the line they continue. */
function unsplit(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (line.startsWith("⤷ ") && out.length) out[out.length - 1] += line.slice(2);
    else out.push(line);
  }
  return out;
}

export type GlanceSummary = {
  sessionId: string | null;
  status: string | null;
  turnNumbers: number[];
  turnInputs: Map<number, string>;
  gaps: string[];
};

export function parseGlance(text: string): GlanceSummary {
  const lines = unsplit(text);
  const head = lines[0] ?? "";
  const m = head.match(/^session (\S+) · [^·]+ · (\w+)/);
  const turnNumbers: number[] = [];
  const turnInputs = new Map<number, string>();
  const gaps: string[] = [];
  let current: number | null = null;
  let collecting = false;
  let buf: string[] = [];
  const flush = () => {
    if (current !== null) turnInputs.set(current, buf.join("\n").trim());
    buf = [];
  };
  for (const line of lines) {
    if (line.startsWith("not recorded")) gaps.push(line.replace(/^not recorded\s+/, ""));
    const t = line.match(/^t(\d+)\s+in(?: \(([^)]*)\))?\s*(.*)$/);
    if (t) {
      flush();
      current = Number(t[1]);
      turnNumbers.push(current);
      buf = t[3] ? [t[3]] : [];
      collecting = true;
      continue;
    }
    if (collecting) {
      if (/^\s{4}out\s/.test(line) || /^\s{4}\d+ tool call|^\s{4}no tool calls/.test(line)) {
        collecting = false;
        continue;
      }
      if (/^\s{8}/.test(line)) buf.push(line.slice(8));
    }
  }
  flush();
  return { sessionId: m?.[1] ?? null, status: m?.[2] ?? null, turnNumbers, turnInputs, gaps };
}

// "c4  Bash · ok · 7.1 s · → p1", or with a target: "c2  Edit C:/w/math.js · ok · 49 ms · → p1"
const CALL_RE = /^c(\d+)\s+(\S+)(?: ([^·]+?))? · ([^·]+?)(?: · ([^·→]+?))?(?: · → (.+))?$/;
const PATCH_RE = /^p(\d+)\s+(.+?) · (\w+)(?: · (.*?))?$/;

export function parseTurn(text: string, turn: number): EvidenceTurn {
  const lines = unsplit(text);
  const calls: EvidenceCall[] = [];
  const patches: EvidencePatch[] = [];
  let input = "";
  let mode: "none" | "in" | "callInput" = "none";
  let inputBuf: string[] = [];
  let current: EvidenceCall | null = null;

  const closeInput = () => {
    if (current && mode === "callInput") {
      try {
        current.input = JSON.parse(inputBuf.join("\n"));
      } catch {
        current.input = { raw: inputBuf.join("\n") };
      }
    }
    inputBuf = [];
  };

  for (const line of lines) {
    if (/^\S/.test(line)) {
      // a top-level line ends any block
      if (mode === "callInput") closeInput();
      if (mode === "in") input = inputBuf.join("\n").trim();
      mode = "none";
      inputBuf = [];
      const c = line.match(CALL_RE);
      if (c) {
        current = {
          turn,
          id: `c${c[1]}`,
          seq: Number(c[1]),
          tool: c[2],
          target: c[3]?.trim() || null,
          status: c[4].trim(),
          input: null,
          patches: (c[6] ?? "").split(/[,\s]+/).filter((p) => /^p\d+$/.test(p)),
        };
        calls.push(current);
        continue;
      }
      const p = line.match(PATCH_RE);
      if (p) {
        const rest = p[4] ?? "";
        const during = rest.match(/observed during (c\d+)/);
        // "math.js in worktree t1-1 (branch fleet/t1-1)": the path is relative to that linked worktree.
        const wt = p[2].match(/^(.+?) in worktree (\S+)(?: \(branch ([^)]+)\))?$/);
        patches.push({ turn, id: `p${p[1]}`, file: (wt ? wt[1] : p[2]).trim(), worktree: wt ? wt[2] : null, kind: p[3], during: during ? during[1] : null, stat: rest });
        current = null;
        continue;
      }
      if (line === "in") {
        mode = "in";
        continue;
      }
      current = null;
      continue;
    }
    if (mode === "in") {
      inputBuf.push(line.replace(/^ {4}/, ""));
      continue;
    }
    if (current && /^ {4}input\s*$/.test(line)) {
      mode = "callInput";
      inputBuf = [];
      continue;
    }
    const inline = current ? line.match(/^ {4}input\s{2,}(\S.*)$/) : null;
    if (current && inline) {
      mode = "callInput";
      inputBuf = [inline[1]];
      closeInput();
      mode = "none";
      continue;
    }
    if (current && /^ {4}output\s*$/.test(line)) {
      if (mode === "callInput") closeInput();
      mode = "none";
      continue;
    }
    if (mode === "callInput") inputBuf.push(line.replace(/^ {8}/, ""));
  }
  if (mode === "callInput") closeInput();
  if (mode === "in") input = inputBuf.join("\n").trim();
  return { n: turn, input, calls, patches };
}

/** Reads a session's evidence from Wisdom: every turn, its calls and observed patches. */
export async function sessionEvidence(repo: string, sessionId: string): Promise<SessionEvidence> {
  const g = await readWhole(repo, ["glance", sessionId]);
  if (!g.ok) return { found: false, sessionId, status: null, turns: [], gaps: [], error: g.error };
  const summary = parseGlance(g.text);
  const turns: EvidenceTurn[] = [];
  for (const n of summary.turnNumbers) {
    const t = await readWhole(repo, ["open", `t${n}`, "--capture", sessionId]);
    if (!t.ok) {
      turns.push({ n, input: summary.turnInputs.get(n) ?? "", calls: [], patches: [] });
      summary.gaps.push(`t${n} could not be opened: ${t.error ?? "unknown"}`);
      continue;
    }
    const parsed = parseTurn(t.text, n);
    if (!parsed.input) parsed.input = summary.turnInputs.get(n) ?? "";
    turns.push(parsed);
  }
  return { found: true, sessionId, status: summary.status, turns, gaps: summary.gaps };
}
