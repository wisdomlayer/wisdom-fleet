// The harnesses the fleet can run, by id.

import type { HarnessId } from "../db.ts";
import { HARNESSES } from "../db.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { pi } from "./pi.ts";
import type { HarnessAdapter } from "./types.ts";

export const ADAPTERS: Record<HarnessId, HarnessAdapter> = { claude, codex, pi };

export function adapterFor(id: string): HarnessAdapter {
  const a = ADAPTERS[id as HarnessId];
  if (!a) throw new Error(`unknown harness "${id}": use one of ${HARNESSES.join(", ")}`);
  return a;
}

export function isHarness(id: unknown): id is HarnessId {
  return typeof id === "string" && (HARNESSES as string[]).includes(id);
}
