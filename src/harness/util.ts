// Small helpers shared by the harness adapters.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The first match on PATH, trying Windows' runnable extensions in order. */
export function onPath(name: string): string | null {
  const exts = process.platform === "win32" && !path.extname(name) ? [".exe", ".cmd", ".bat", ".com", ""] : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const f = path.join(dir.replace(/^"(.*)"$/, "$1"), name + ext);
      try {
        if (fs.statSync(f).isFile()) return f;
      } catch {
        /* next */
      }
    }
  }
  return null;
}

/**
 * How to start a program in a pseudo-terminal. On Windows a `.cmd` shim cannot be started
 * directly without a shell, so the program it names is started instead (an `.exe`, or a
 * script with this Node).
 */
export function runnable(nameOrPath: string): { command: string; args: string[] } {
  const file = /[\\/]/.test(nameOrPath) ? path.resolve(nameOrPath) : onPath(nameOrPath);
  if (!file) return { command: nameOrPath, args: [] };
  const ext = path.extname(file).toLowerCase();
  if ([".js", ".mjs", ".cjs"].includes(ext)) return { command: process.execPath, args: [file] };
  if ([".cmd", ".bat"].includes(ext)) {
    const dir = path.dirname(file);
    const targets = [...fs.readFileSync(file, "utf8").matchAll(/"([^"]+)"/g)]
      .map((m) => m[1].replace(/^%~?dp0%?[\\/]?/i, dir + path.sep))
      .filter((v) => !v.includes("%"))
      .map((v) => path.resolve(dir, v))
      .filter((v) => fs.existsSync(v) && fs.statSync(v).isFile());
    const target = targets.at(-1);
    if (target) return [".exe", ".com"].includes(path.extname(target).toLowerCase()) ? { command: target, args: [] } : { command: process.execPath, args: [target] };
  }
  return { command: file, args: [] };
}

export function versionOf(cmd: { command: string; args: string[] }): string | null {
  try {
    return execFileSync(cmd.command, [...cmd.args, "--version"], { encoding: "utf8", windowsHide: true, timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] }).trim().split(/\r?\n/)[0];
  } catch {
    return null;
  }
}

/** The worktree root that contains `cwd`, or `cwd` itself outside git. */
export function gitTop(cwd: string): string {
  try {
    return path.resolve(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch {
    return path.resolve(cwd);
  }
}

export function home(): string {
  return os.homedir();
}

export function readJson(file: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** One value as an inline TOML value: JSON strings are valid TOML basic strings. */
export function toToml(v: unknown): string {
  if (v === null || v === undefined) return '""';
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `[${v.map(toToml).join(",")}]`;
  if (typeof v === "object") {
    const key = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));
    return `{${Object.entries(v as Record<string, unknown>).map(([k, x]) => `${key(k)}=${toToml(x)}`).join(",")}}`;
  }
  return JSON.stringify(String(v));
}

/** Claude-style hooks map ({ Event: [ { matcher?, hooks: [ {type, command, timeout?} ] } ] }) from a settings file. */
export function hooksFrom(file: string): Record<string, unknown[]> {
  const j = readJson(file);
  const h = j?.hooks;
  return h && typeof h === "object" && !Array.isArray(h) ? (h as Record<string, unknown[]>) : {};
}

/** Claude Code's folder name for a project path: every character that is not a letter or digit becomes "-". */
/** Claude Code's project folder name for a working folder. `resolve: false` for a path inside a container (/workspace). */
export function claudeProjectDir(p: string, resolve = true): string {
  return (resolve ? path.resolve(p) : p).replace(/[^a-zA-Z0-9]/g, "-");
}

/** A child of `dir` whose name matches `name` ignoring case (Claude's project folders differ in drive-letter case). */
export function childIgnoringCase(dir: string, name: string): string | null {
  try {
    const hit = fs.readdirSync(dir).find((n) => n.toLowerCase() === name.toLowerCase());
    return hit ? path.join(dir, hit) : null;
  } catch {
    return null;
  }
}
