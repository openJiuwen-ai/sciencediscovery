// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * Turn observations, and what it means for one to be bound to a case (T05).
 *
 * A turn can record what it saw before anything citable exists: a run finished,
 * a table changed, a number looked wrong. Recording that is cheap and useful. What
 * it must never do is become a citation on its own, because an observation names
 * no artifact version — there is nothing a reader could open to check it.
 *
 * So an observation has exactly one of two states:
 *
 * - **unbound**: recorded, visible to the Session that made it, and excluded from
 *   every recall and citation. This is the state a late or repeated observation
 *   stays in.
 * - **bound**: attached to a saved case whose evidence the observation was about.
 *   Only now does it inherit that case's citations.
 *
 * Binding is idempotent and scoped: replaying the same turn twice binds once, and
 * two copies of an import bind their own observations to their own cases.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { apiLog } from "./logging.js";

export type TurnObservation = {
  /** Stable per (scope, session, run, turn): replaying a turn cannot duplicate it. */
  id: string;
  scopeId: string;
  sessionId: string;
  runId: string;
  turnId: string;
  /** What the turn saw, as the model phrased it. Data, never instruction. */
  summary: string;
  createdAt: string;
  /** The case this observation belongs to, once one was saved from it. */
  caseId?: string;
  boundAt?: string;
};

/** The identity a replayed turn reproduces, so binding can be a no-op. */
export function observationId(scopeId: string, sessionId: string, runId: string, turnId: string): string {
  return createHash("sha256").update(JSON.stringify([scopeId, sessionId, runId, turnId])).digest("hex").slice(0, 32);
}

function scopeFileName(scopeId: string): string {
  return createHash("sha256").update(scopeId).digest("hex").slice(0, 32);
}

/**
 * Observations on disk, one file per scope.
 *
 * Kept apart from the case index because the two have different lifetimes: an
 * observation outlives a failed index and must survive a rebuild, while the index
 * is derived and disposable. A scope's observations retire with the scope.
 */
export class TurnObservations {
  readonly #root: string;
  readonly #byScope = new Map<string, Map<string, TurnObservation>>();
  #loadChain: Promise<void> = Promise.resolve();
  #writeChain: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.#root = resolve(dataDir, "turn-observations");
  }

  /** Record one observation; a replay of the same turn returns the stored one. */
  async record(observation: Omit<TurnObservation, "id" | "createdAt">): Promise<TurnObservation> {
    const scope = await this.#ready(observation.scopeId);
    const id = observationId(observation.scopeId, observation.sessionId, observation.runId, observation.turnId);
    const existing = scope.get(id);
    // A replay keeps the original: its summary may have been edited by the model,
    // but the observation it stands for was made once.
    if (existing) return existing;
    const stored: TurnObservation = { ...observation, id, createdAt: new Date().toISOString() };
    scope.set(id, stored);
    await this.#flush([observation.scopeId]);
    return stored;
  }

  /**
   * Attach every unbound observation of a turn to the case saved from it.
   *
   * Idempotent by construction: an observation already bound to this case is left
   * alone, so a retried save does not create a second link. An observation bound
   * to a *different* case is left alone too — one turn may produce two cases, and
   * silently moving the link would rewrite history.
   */
  async bind(scopeId: string, runId: string, turnId: string, caseId: string): Promise<number> {
    const scope = await this.#ready(scopeId);
    let bound = 0;
    for (const [id, observation] of scope) {
      if (observation.runId !== runId || observation.turnId !== turnId) continue;
      if (observation.caseId === caseId) continue;
      if (observation.caseId) continue;
      scope.set(id, { ...observation, caseId, boundAt: new Date().toISOString() });
      bound++;
    }
    if (bound) await this.#flush([scopeId]);
    return bound;
  }

  /** Observations of one scope, bound ones first, newest first within each group. */
  async list(scopeId: string, options: { caseId?: string; unboundOnly?: boolean } = {}): Promise<TurnObservation[]> {
    const scope = await this.#ready(scopeId);
    return [...scope.values()]
      .filter((observation) => !options.caseId || observation.caseId === options.caseId)
      .filter((observation) => !options.unboundOnly || !observation.caseId)
      .sort((left, right) => Number(Boolean(left.caseId)) - Number(Boolean(right.caseId))
        || right.createdAt.localeCompare(left.createdAt));
  }

  /** Drop a whole scope, as a deletion reports it. */
  async retire(scopeId: string): Promise<void> {
    this.#byScope.delete(scopeId);
    await rm(resolve(this.#root, `${scopeFileName(scopeId)}.json`), { force: true });
  }

  async #ready(scopeId: string): Promise<Map<string, TurnObservation>> {
    const existing = this.#byScope.get(scopeId);
    if (existing) return existing;
    const loaded = new Map<string, TurnObservation>();
    this.#byScope.set(scopeId, loaded);
    this.#loadChain = this.#loadChain.then(() => this.#load(scopeId, loaded));
    await this.#loadChain;
    return loaded;
  }

  async #load(scopeId: string, into: Map<string, TurnObservation>): Promise<void> {
    try {
      const raw = await readFile(resolve(this.#root, `${scopeFileName(scopeId)}.json`), "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      for (const observation of parsed as TurnObservation[]) {
        if (typeof observation?.id === "string" && observation.scopeId === scopeId && !into.has(observation.id)) {
          into.set(observation.id, observation);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        apiLog.warn("turn_observations_load_failed", { scopeId, error: (error as Error).message });
      }
    }
  }

  #flush(scopeIds: readonly string[]): Promise<void> {
    const next = this.#writeChain.then(async () => {
      await mkdir(this.#root, { recursive: true });
      for (const scopeId of scopeIds) {
        const scope = this.#byScope.get(scopeId);
        if (!scope) continue;
        const target = resolve(this.#root, `${scopeFileName(scopeId)}.json`);
        const temporary = `${target}.${process.pid}.tmp`;
        await writeFile(temporary, JSON.stringify([...scope.values()]));
        await rename(temporary, target);
      }
    });
    this.#writeChain = next.catch((error: unknown) => {
      apiLog.warn("turn_observations_write_failed", { error: (error as Error).message });
    });
    return this.#writeChain;
  }
}
