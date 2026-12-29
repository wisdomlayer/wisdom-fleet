// The factory: a repo's `.fleet/factory.yaml`, declaring the lead and the personas workers take.
//
// A persona is a role the lead picks when it creates a task: its harness and model, its guidance
// (instructions added to the worker's own), skills, default acceptance criteria, and how many may
// run at once. Every agent also gets the factory's culture. The lead sees the roster; a worker sees
// only its own persona. The file is read again whenever it is needed, so edits apply to the next
// task, the next turn, or the next lead start.

import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { isHarness } from "./harness/index.ts";
import { HARNESSES, type HarnessId } from "./db.ts";
import { parseBudget } from "./budget.ts";

export const FACTORY_FILE = path.join(".fleet", "factory.yaml");

export type Persona = {
  id: string;
  summary: string;
  harness?: HarnessId;
  model?: string;
  /** The guidance, assembled from the guidance files and the inline instructions, in that order. */
  guidance: string;
  guidanceFiles: string[];
  /** Absolute paths of skill folders (each holds a SKILL.md). */
  skills: string[];
  criteria: string[];
  max?: number;
  /** Context budget in tokens (budget.ts); 0 is none, undefined the setting. */
  budget?: number;
};

export type Factory = {
  file: string;
  name: string;
  culture: string;
  cultureFile?: string;
  lead: { harness?: HarnessId; model?: string; guidance: string; budget?: number };
  personas: Persona[];
  defaultPersona?: string;
};

const ID = /^[a-z][a-z0-9-]{0,39}$/;
const TOP = new Set(["version", "name", "culture", "lead", "personas", "default_persona"]);
const PERSONA = new Set(["summary", "harness", "model", "guidance", "instructions", "skills", "criteria", "max", "budget"]);
const LEAD = new Set(["harness", "model", "guidance", "instructions", "budget"]);

export class FactoryError extends Error {}

function strings(v: unknown, where: string): string[] {
  if (v === undefined || v === null) return [];
  const list = Array.isArray(v) ? v : [v];
  for (const s of list) if (typeof s !== "string" || !s.trim()) throw new FactoryError(`${where}: expected text or a list of text`);
  return (list as string[]).map((s) => s.trim());
}

function text(v: unknown, where: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new FactoryError(`${where}: expected text`);
  return v.trim() || undefined;
}

function unknownKeys(obj: Record<string, unknown>, allowed: Set<string>, where: string) {
  const bad = Object.keys(obj).filter((k) => !allowed.has(k));
  if (bad.length) throw new FactoryError(`${where}: unknown field${bad.length > 1 ? "s" : ""} ${bad.join(", ")} (allowed: ${[...allowed].join(", ")})`);
}

/** Whether a path is inside the repository, after following links (and on another drive it never is). */
function inside(repo: string, abs: string): boolean {
  const real = (p: string) => (fs.existsSync(p) ? fs.realpathSync(p) : p);
  const rel = path.relative(real(repo), real(abs));
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** A file named in the factory: relative to `.fleet/`, and never outside the repository. */
function readFileIn(repo: string, base: string, rel: string, where: string): { abs: string; text: string } {
  const abs = path.resolve(base, rel);
  if (!inside(repo, abs)) throw new FactoryError(`${where}: ${rel} is outside the repository`);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new FactoryError(`${where}: file ${rel} not found (paths are relative to .fleet/)`);
  return { abs, text: fs.readFileSync(abs, "utf8").trim() };
}

function harnessOf(v: unknown, where: string): HarnessId | undefined {
  const h = text(v, where);
  if (h === undefined) return undefined;
  if (!isHarness(h)) throw new FactoryError(`${where}: unknown harness "${h}" (use ${HARNESSES.join(", ")})`);
  return h;
}

function budgetOf(v: unknown, where: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  try {
    return parseBudget(v);
  } catch (e) {
    throw new FactoryError(`${where}: ${(e as Error).message}`);
  }
}

function guidanceOf(repo: string, base: string, o: Record<string, unknown>, where: string): { guidance: string; files: string[] } {
  const parts: string[] = [];
  const files: string[] = [];
  for (const rel of strings(o.guidance, `${where}.guidance`)) {
    const f = readFileIn(repo, base, rel, `${where}.guidance`);
    files.push(f.abs);
    if (f.text) parts.push(f.text);
  }
  const inline = text(o.instructions, `${where}.instructions`);
  if (inline) parts.push(inline);
  return { guidance: parts.join("\n\n"), files };
}

/** Parses and checks a factory. Throws FactoryError with the field that is wrong. */
export function parseFactory(repo: string, source: string, file = path.join(repo, FACTORY_FILE)): Factory {
  let doc: unknown;
  try {
    doc = parseYaml(source);
  } catch (e) {
    throw new FactoryError(`${FACTORY_FILE} is not valid YAML: ${(e as Error).message.split("\n")[0]}`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new FactoryError(`${FACTORY_FILE} must be a mapping (name, lead, personas, ...)`);
  const d = doc as Record<string, unknown>;
  unknownKeys(d, TOP, FACTORY_FILE);
  if (d.version !== undefined && d.version !== 1 && d.version !== "1") throw new FactoryError(`version ${String(d.version)} is not supported (use 1)`);
  const base = path.dirname(file);

  let culture = "";
  let cultureFile: string | undefined;
  const c = text(d.culture, "culture");
  if (c) {
    // A path to a file, or the culture written out (anything with a line break or not ending in .md/.txt).
    if (!/\n/.test(c) && /\.(md|txt)$/i.test(c)) {
      const f = readFileIn(repo, base, c, "culture");
      culture = f.text;
      cultureFile = f.abs;
    } else culture = c;
  }

  const leadIn = (d.lead ?? {}) as Record<string, unknown>;
  if (typeof leadIn !== "object" || Array.isArray(leadIn)) throw new FactoryError("lead: expected a mapping");
  unknownKeys(leadIn, LEAD, "lead");
  const lead = { harness: harnessOf(leadIn.harness, "lead.harness"), model: text(leadIn.model, "lead.model"), guidance: guidanceOf(repo, base, leadIn, "lead").guidance, budget: budgetOf(leadIn.budget, "lead.budget") };

  const personasIn = d.personas ?? {};
  if (typeof personasIn !== "object" || Array.isArray(personasIn)) throw new FactoryError("personas: expected a mapping of persona ids (implementer: {...}, reviewer: {...})");
  const personas: Persona[] = [];
  for (const [id, raw] of Object.entries(personasIn as Record<string, unknown>)) {
    const where = `personas.${id}`;
    if (!ID.test(id)) throw new FactoryError(`${where}: a persona id is lowercase letters, digits and dashes, starting with a letter`);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new FactoryError(`${where}: expected a mapping`);
    const p = raw as Record<string, unknown>;
    unknownKeys(p, PERSONA, where);
    const summary = text(p.summary, `${where}.summary`);
    if (!summary) throw new FactoryError(`${where}.summary: say in one line what this persona is for (the lead picks by it)`);
    const g = guidanceOf(repo, base, p, where);
    const skills = strings(p.skills, `${where}.skills`).map((rel) => {
      const abs = path.resolve(base, rel);
      if (!inside(repo, abs)) throw new FactoryError(`${where}.skills: ${rel} is outside the repository`);
      if (!fs.existsSync(path.join(abs, "SKILL.md"))) throw new FactoryError(`${where}.skills: ${rel} has no SKILL.md`);
      return abs;
    });
    let max: number | undefined;
    if (p.max !== undefined) {
      max = Number(p.max);
      if (!Number.isInteger(max) || max < 1) throw new FactoryError(`${where}.max: a whole number of workers, 1 or more`);
    }
    personas.push({
      id, summary, harness: harnessOf(p.harness, `${where}.harness`), model: text(p.model, `${where}.model`),
      guidance: g.guidance, guidanceFiles: g.files, skills, criteria: strings(p.criteria, `${where}.criteria`), max, budget: budgetOf(p.budget, `${where}.budget`),
    });
  }
  const defaultPersona = text(d.default_persona, "default_persona");
  if (defaultPersona && !personas.some((p) => p.id === defaultPersona)) throw new FactoryError(`default_persona: no persona named "${defaultPersona}"`);
  return { file, name: text(d.name, "name") ?? path.basename(repo), culture, cultureFile, lead, personas, defaultPersona };
}

/** The repo's factory, or null when it has none. A broken factory throws: it is never silently ignored. */
export function loadFactory(repo: string): Factory | null {
  const file = path.join(repo, FACTORY_FILE);
  if (!fs.existsSync(file)) return null;
  return parseFactory(repo, fs.readFileSync(file, "utf8"), file);
}

export function personaOf(f: Factory | null, id: string | null | undefined): Persona | undefined {
  return id ? f?.personas.find((p) => p.id === id) : undefined;
}

/** The roster, as the lead reads it. */
export function rosterText(f: Factory): string {
  const lines = [`Personas in this factory (${f.name}). Give every task the persona that fits it (create_task persona):`];
  for (const p of f.personas) {
    const bits = [p.harness ?? "default harness", p.model, p.max ? `at most ${p.max} at once` : "", p.skills.length ? `skills: ${p.skills.map((s) => path.basename(s)).join(", ")}` : ""].filter(Boolean);
    lines.push(`- ${p.id}${p.id === f.defaultPersona ? " (default)" : ""}: ${p.summary} [${bits.join(" · ")}]`);
    if (p.criteria.length) lines.push(`    always checked: ${p.criteria.join("; ")}`);
  }
  return lines.join("\n");
}

export const STARTER = `# Wisdom Fleet factory: who the lead can put to work, and how each persona works.
# Paths are relative to this .fleet/ folder. Edits apply to the next task, turn or lead start.
version: 1
name: my-factory

# Read by every agent, the lead included.
culture: culture.md

lead:
  harness: claude
  # model: claude-opus-5-5
  instructions: |
    Split work so that two workers never change the same files at once.
    Before you prepare a landing, give each change to a reviewer. The reviewer cannot see
    another worker's worktree: put the diff (worker_diff) and the criteria in its task.

default_persona: implementer

personas:
  implementer:
    summary: Implements one coherent change, with tests
    harness: claude
    guidance: personas/implementer.md
    criteria:
      - The project's tests pass after the last edit
    max: 2
    # budget: 120k   (context size at which its work continues in a new session)

  tester:
    summary: Writes and fixes tests for a given change; changes no product code
    harness: codex
    instructions: |
      Change only test files. If the code under test is wrong, say so in your report
      instead of fixing it.

  reviewer:
    summary: Reviews another task's diff and reports problems; changes nothing
    harness: claude
    instructions: |
      You review. Do not edit files. Your worktree holds the code before the change; the
      diff is in your task. Report each problem with its file and line, and call a
      criterion done only when you checked it.
    max: 1
`;

export const STARTER_CULTURE = `# How we work here

- Small, focused changes. One outcome per task.
- Follow the existing style of the code around you.
- Run the tests after your last edit, and say exactly what you ran.
`;

export const STARTER_IMPLEMENTER = `You implement. Read the code around the change first, keep the change as small as the task
allows, and add or update tests for what you change.
`;
