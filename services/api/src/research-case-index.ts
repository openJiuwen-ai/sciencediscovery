// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * The switchable index behind research-case recall (T04).
 *
 * Recall has two independent paths. Keyword scoring runs inside `recallCases`
 * against the case records themselves and needs nothing from this module, so it
 * keeps working whatever happens here. This module adds a second, optional path:
 * a per-scope index that can answer "which cases mention this" without reading
 * every record, and whose absence is a degradation rather than an outage.
 *
 * Three rules follow from that, and the whole design is shaped by them:
 *
 * 1. **The index is derived data.** Every entry can be rebuilt from the cases.
 *    Deleting an index never deletes a case, and a case saved while the backend
 *    is down is still saved, exported and restorable.
 * 2. **State is per (scope, case), never global.** Two copies of one import hold
 *    the same `caseId` in different scopes, and one may be ready while the other
 *    is failing. T09 reads this state by that pair.
 * 3. **Nothing here decides access.** An entry says a case may exist; the caller
 *    still resolves the evidence through the store, which re-checks the scope.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { apiLog } from "./logging.js";
import { registerCaseClock, ScopeLife } from "./research-scope-life.js";

/** A case index status is per scope and case; see the table in the docs. */
export type CaseIndexState = "pending" | "building" | "ready" | "failed";

export type CaseIndexEntry = {
  scopeId: string;
  caseId: string;
  /** The digest from `evidenceSignature`: comparison only, never a key. */
  evidenceSignature: string;
  state: CaseIndexState;
  /** Normalized text the term index was built from, kept for debugging a hit. */
  text?: string;
  /** Artifact id of the publication that wrote this entry. Absent on older files. */
  sourceId?: string;
  /** Why the last build failed; cleared by a successful one. */
  error?: string;
  updatedAt: string;
};

/** What a recall asks for. Every field is already scope-resolved by the caller. */
export type CaseIndexCandidate = {
  scopeId: string;
  caseId: string;
  /** The searchable text of the case record, as the keyword path would build it. */
  text: string;
  evidenceSignature: string;
  /** Artifact id of the publication being indexed. */
  sourceId?: string;
};

export type CaseIndexQuery = {
  scopeId: string;
  terms: readonly string[];
  limit: number;
};

/** One hit: the identity plus the terms it matched, so a caller can rank and explain. */
export type CaseIndexHit = { caseId: string; matches: string[] };

export type CaseIndexStats = {
  /** False when the operator switched the index off, or it could not start. */
  enabled: boolean;
  /**
   * True when the index is off by configuration rather than broken.
   *
   * The two look the same in `unavailable` but call for opposite responses: a
   * deployment that never turned the index on must see nothing at all, while a
   * broken index must offer a retry.
   */
  configuredOff?: boolean;
  /** Counts across every scope, for the status surface T09 builds. */
  states: Record<CaseIndexState, number>;
  scopes: number;
  /** Why the index is unavailable, when it is. */
  unavailable?: string;
};

/** One retrieval backend's availability, for the status surface (T16). */
export type RecallBackendStatus = {
  /** `keyword` is always available; the others may not be. */
  name: "keyword" | "index" | "semantic";
  enabled: boolean;
  /** Why this backend is not contributing, when it is not. */
  unavailable?: string;
  /** The model behind a semantic backend, so a reader knows what is compared. */
  model?: string;
};

/**
 * Every backend recall may consult, and whether it is actually contributing.
 *
 * Reported together because the answer to "why did this search miss" is usually
 * "one of the three was not running", and a reader can only act on that if all
 * three are named rather than just the one that failed last.
 */
export async function recallBackends(index: CaseIndexService | undefined,
  semantic?: { model: string; available(): string | undefined }): Promise<RecallBackendStatus[]> {
  const statuses: RecallBackendStatus[] = [{ name: "keyword", enabled: true }];
  const indexStats = await index?.stats();
  statuses.push({ name: "index", enabled: Boolean(index?.enabled),
    ...(indexStats?.unavailable ? { unavailable: indexStats.unavailable } : {}) });
  // A semantic channel that is configured but failing is reported with its reason:
  // "not configured" and "configured but unreachable" lead to different actions.
  const semanticProblem = semantic?.available();
  statuses.push({ name: "semantic", enabled: Boolean(semantic),
    ...(semanticProblem ? { unavailable: semanticProblem } : {}),
    ...(semantic ? { model: semantic.model } : {}) });
  return statuses;
}
/** One scope's status, as the status surface reports it. */
export type CaseIndexScopeStatus = {
  scopeId: string;
  /** True when the index is off by configuration; the surface then shows nothing. */
  configuredOff?: boolean;
  /** `ready` entries answer recall; the rest do not, and are the retry queue. */
  counts: Record<CaseIndexState, number>;
  entries: Array<{ caseId: string; state: CaseIndexState; error?: string; updatedAt: string }>;
  /** Present when the backend itself could not be reached for this scope. */
  unavailable?: string;
};

export type CaseIndexRetryResult = {
  scopeId: string;
  /** How many failed or pending entries the retry moved. */
  attempted: number;
  ready: number;
  failed: number;
  /** Set when the retry could not run at all (index off, backend unreachable). */
  unavailable?: string;
};

/**
 * The index contract. A backend may be the on-disk term index below, or a remote
 * service; callers only ever see this shape, which is what lets the Protea
 * adapter arrive later without touching recall.
 */
export interface CaseIndexBackend {
  put(entries: readonly CaseIndexCandidate[], generation?: number, revision?: number): Promise<void>;
  remove(scopeId: string, caseIds?: readonly string[], sources?: Readonly<Record<string, string>>): Promise<void>;
  search(query: CaseIndexQuery): Promise<CaseIndexHit[]>;
  state(scopeId: string, caseId: string): Promise<CaseIndexState | undefined>;
  states(scopeId: string): Promise<Array<{ caseId: string; state: CaseIndexState }>>;
  stats(): Promise<CaseIndexStats>;
  rebuild(entries: readonly CaseIndexCandidate[], generation?: number, revision?: number): Promise<void>;
  /** Delete the scope file without retiring it. An empty rebuild uses this. */
  drop(scopeId: string, generation?: number, revision?: number): Promise<void>;
  /** Generation a new task must capture before it does slow work. */
  generation(scopeId: string): number;
  /** Whether `generation` may still commit for this scope. */
  current(scopeId: string, generation: number): boolean;
  /** Reopen a retired scope. Only the start of a new save may call this. */
  reopen(scopeId: string): number;
  /** Content revision a scan must capture before it reads. */
  revision(scopeId: string): number;
  /** A save advanced the case set. Scans that already started must not publish. */
  touch(scopeId: string): number;
  /** A verified save may commit this case again. A stale task must not call this. */
  unblock(scopeId: string, caseId: string): void;
  /** Record which publication currently owns this case id. */
  claim(scopeId: string, caseId: string, sourceId: string): void;
  /** Everything a status surface needs about one scope, including failures. */
  scopeStatus(scopeId: string): Promise<CaseIndexScopeStatus>;
  /** Record a state transition for one entry, used by the build and its retry. */
  mark(scopeId: string, caseId: string, state: CaseIndexState, error?: string): Promise<void>;
}

const STATE_FILE = "case-index.json";

/** Live term indexes, keyed by data directory, so startup reconcile can find them. */
const termIndexes = new Map<string, WeakRef<FileCaseIndex>>();

export function termIndexFor(directory: string): FileCaseIndex | undefined {
  const found = termIndexes.get(resolve(directory))?.deref();
  if (!found) termIndexes.delete(resolve(directory));
  return found;
}

function scopeFileName(scopeId: string): string {
  // The scope id already carries a prefix and an opaque id; hashing it keeps a
  // project or operation name with path characters off the filesystem entirely.
  return createHash("sha256").update(scopeId).digest("hex").slice(0, 32);
}

/**
 * An on-disk term index: one file per scope, rewritten atomically.
 *
 * The data set is small by design — a project's cases, not its artifacts — so a
 * whole-file rewrite avoids a dependency and keeps rebuilds trivially correct.
 * If measurements later show a bottleneck, this is the class to replace, not the
 * recall path above it.
 */
export class FileCaseIndex implements CaseIndexBackend {
  readonly #root: string;
  readonly #entries = new Map<string, Map<string, CaseIndexEntry>>();
  readonly #life = new ScopeLife();
  readonly #loadFailed = new Set<string>();
  /** One in-flight file read per scope. Readers and writers share it. */
  readonly #loads = new Map<string, Promise<Map<string, CaseIndexEntry>>>();

  constructor(root: string) {
    this.#root = resolve(root, "case-index");
    // A later reader of the same directory must not replace the writer reconcile uses.
    if (!termIndexes.get(resolve(root))?.deref()) termIndexes.set(resolve(root), new WeakRef(this));
    registerCaseClock(this, root, this.#life, (scopeId, caseIds, sources, adopt) =>
      this.remove(scopeId, caseIds, sources, adopt));
  }

  generation(scopeId: string): number {
    return this.#life.generation(scopeId);
  }

  current(scopeId: string, generation: number): boolean {
    return this.#life.current(scopeId, generation);
  }

  reopen(scopeId: string): number {
    return this.#life.reopen(scopeId);
  }

  revision(scopeId: string): number {
    return this.#life.revision(scopeId);
  }

  isBlocked(scopeId: string, caseId: string): boolean {
    return this.#life.isBlocked(scopeId, caseId);
  }

  touch(scopeId: string): number {
    return this.#life.touch(scopeId);
  }

  unblock(scopeId: string, caseId: string): void {
    this.#life.unblock(scopeId, caseId);
  }

  claim(scopeId: string, caseId: string, sourceId: string): void {
    this.#life.claim(scopeId, caseId, sourceId);
  }

  async put(entries: readonly CaseIndexCandidate[], generation?: number, revision?: number): Promise<void> {
    const now = new Date().toISOString();
    const writes: Array<Promise<void>> = [];
    for (const entry of entries) {
      // A generation passed in was captured when the task started. Reopening here
      // would let that old task resurrect a scope that has since been deleted.
      // A direct put (no generation) is itself a new write, so it may reopen.
      const stamp = generation ?? this.#life.reopen(entry.scopeId);
      if (!this.#life.current(entry.scopeId, stamp) || this.#life.isBlocked(entry.scopeId, entry.caseId)) continue;
      // A pinned revision belongs to a reconcile restoring derived rows. That
      // write is not a catalog change, so it must not advance the revision, and
      // a deletion that already moved the revision must refuse the commit.
      if (revision !== undefined && this.#life.revision(entry.scopeId) !== revision) continue;
      // Before any await: a scan queued behind this save must already see that
      // the case set changed, and must not replace the file with its old snapshot.
      if (revision === undefined) this.#life.touch(entry.scopeId);
      writes.push(this.#enqueue(entry.scopeId, async () => {
        // The deletion and this commit share the queue. A case removed while the
        // save was reading is blocked, and this write must not put that one id back.
        // Another case saved in the same scope is not blocked, so it still lands.
        if (!this.#life.current(entry.scopeId, stamp) || this.#life.isBlocked(entry.scopeId, entry.caseId)) return;
        if (revision !== undefined && this.#life.revision(entry.scopeId) !== revision) return;
        const scope = await this.#ready(entry.scopeId);
        if (!this.#life.current(entry.scopeId, stamp) || this.#life.isBlocked(entry.scopeId, entry.caseId)) return;
        if (revision !== undefined && this.#life.revision(entry.scopeId) !== revision) return;
        // A later publication of the same content hash owns the id. This write
        // belongs to the earlier one and must not replace it.
        if (entry.sourceId && !this.#life.owns(entry.scopeId, entry.caseId, entry.sourceId)) return;
        // A save lands as work to do, not as a finished entry: the caller returns
        // as soon as the case is durable, and the build below does the rest. Until
        // it finishes this case is answered by the keyword path alone.
        // Apply the change on a copy. Memory moves only after the file replace
        // succeeds, so a failed rename leaves the retry something to write again.
        const next = new Map(scope);
        next.set(entry.caseId, { scopeId: entry.scopeId, caseId: entry.caseId,
          evidenceSignature: entry.evidenceSignature, state: "pending", text: entry.text, updatedAt: now,
          ...(entry.sourceId ? { sourceId: entry.sourceId } : {}) });
        await this.#write(entry.scopeId, next);
        if (!this.#life.current(entry.scopeId, stamp) || this.#life.isBlocked(entry.scopeId, entry.caseId)) return;
        this.#entries.set(entry.scopeId, next);
      }));
    }
    await Promise.all(writes);
  }

  async mark(scopeId: string, caseId: string, state: CaseIndexState, error?: string): Promise<void> {
    const generation = this.#life.generation(scopeId);
    if (!this.#life.current(scopeId, generation) || this.#life.isBlocked(scopeId, caseId)) return;
    const scope = await this.#ready(scopeId);
    if (!this.#life.current(scopeId, generation) || this.#life.isBlocked(scopeId, caseId)) return;
    const entry = scope.get(caseId);
    if (!entry || this.#life.isBlocked(scopeId, caseId)) return;
    await this.#enqueue(scopeId, async () => {
      if (!this.#life.current(scopeId, generation) || this.#life.isBlocked(scopeId, caseId)) return;
      const current = await this.#ready(scopeId);
      const latest = current.get(caseId);
      if (!latest || this.#life.isBlocked(scopeId, caseId)) return;
      const next = new Map(current);
      next.set(caseId, { ...latest, state, updatedAt: new Date().toISOString(),
        ...(state === "failed" && error ? { error } : { error: undefined }) });
      await this.#write(scopeId, next);
      if (!this.#life.current(scopeId, generation)) return;
      this.#entries.set(scopeId, next);
    });
  }

  async scopeStatus(scopeId: string): Promise<CaseIndexScopeStatus> {
    const scope = await this.#ready(scopeId);
    const counts: Record<CaseIndexState, number> = { pending: 0, building: 0, ready: 0, failed: 0 };
    const entries = [...scope.values()]
      .map(({ caseId, state, error, updatedAt }) => ({ caseId, state, updatedAt,
        ...(error && state === "failed" ? { error } : {}) }))
      .sort((left, right) => left.caseId.localeCompare(right.caseId));
    for (const entry of entries) counts[entry.state]++;
    return { scopeId, counts, entries };
  }

  async remove(scopeId: string, caseIds?: readonly string[], sources?: Readonly<Record<string, string>>,
    adopt?: Readonly<Record<string, string>>): Promise<void> {
    if (!caseIds) {
      // Retired first, so a commit already queued behind this one refuses to write.
      this.#life.retire(scopeId);
      this.#entries.delete(scopeId);
      this.#loads.delete(scopeId);
      this.#loadFailed.delete(scopeId);
      await this.#enqueue(scopeId, async () => {
        // A single-case commit that finished after retirement must not leave its
        // copy in memory. Clear again here, unless a later save reopened the scope.
        if (!this.#life.current(scopeId, this.#life.generation(scopeId))) this.#entries.delete(scopeId);
        await rm(resolve(this.#root, `${scopeFileName(scopeId)}.json`), { force: true });
      });
      return;
    }
    const generation = this.#life.generation(scopeId);
    if (!this.#life.current(scopeId, generation)) return;
    this.#life.touch(scopeId);
    await this.#enqueue(scopeId, async () => {
      // Same queue as a save. A newer publication may have replaced the entry
      // after this delete was requested. Adopt retargets a leftover row to the
      // live publication; a row no publication still owns is removed even when
      // its stored source is an older save than the artifact being deleted.
      if (!this.#life.current(scopeId, generation)) return;
      const scope = await this.#ready(scopeId);
      if (!this.#life.current(scopeId, generation)) return;
      // Apply the change on a copy. Memory moves only after the file replace
      // succeeds, so a failed rename leaves the retry something to write again.
      const next = new Map(scope);
      let changed = false;
      for (const caseId of caseIds) {
        const entry = next.get(caseId);
        const action = this.#life.disposition(scopeId, caseId, sources?.[caseId], entry?.sourceId, adopt?.[caseId]);
        if (action === "keep") continue;
        if (action === "adopt") {
          const sourceId = adopt?.[caseId];
          if (!sourceId) continue;
          this.#life.claim(scopeId, caseId, sourceId);
          if (entry && entry.sourceId !== sourceId) {
            next.set(caseId, { ...entry, sourceId });
            changed = true;
          }
          continue;
        }
        if (entry) {
          next.delete(caseId);
          changed = true;
        }
      }
      if (!changed) return;
      await this.#write(scopeId, next);
      // The scope may have been retired while this rename was in flight. Putting
      // the copy back would resurrect cases the project deletion already dropped.
      if (!this.#life.current(scopeId, generation)) return;
      this.#entries.set(scopeId, next);
    });
  }

  /** Cases still stored for a scope, so reconcile can drop ones the catalog no longer has. */
  async known(scopeId: string): Promise<Array<{ caseId: string; sourceId?: string; state: CaseIndexState }>> {
    return [...(await this.#ready(scopeId)).values()].map(({ caseId, sourceId, state }) => ({ caseId, state,
      ...(sourceId ? { sourceId } : {}) }));
  }

  /** Remove the file but leave the scope open, so a later save can write again. */
  async drop(scopeId: string, generation?: number, revision?: number): Promise<void> {
    const stamp = generation ?? this.#life.generation(scopeId);
    if (!this.#life.current(scopeId, stamp)) return;
    if (revision !== undefined && this.#life.revision(scopeId) !== revision) return;
    await this.#enqueue(scopeId, async () => {
      // Same queue item as a save's commit. A case saved after this scan started
      // has already advanced the revision, and this empty replace must not run.
      if (!this.#life.current(scopeId, stamp)) return;
      if (revision !== undefined && this.#life.revision(scopeId) !== revision) return;
      this.#entries.set(scopeId, new Map());
      await rm(resolve(this.#root, `${scopeFileName(scopeId)}.json`), { force: true });
    });
  }

  async search(query: CaseIndexQuery): Promise<CaseIndexHit[]> {
    const scope = await this.#ready(query.scopeId);
    const terms = [...new Set(query.terms)];
    const hits: CaseIndexHit[] = [];
    for (const entry of scope.values()) {
      if (entry.state !== "ready") continue;
      const text = entry.text ?? "";
      const matches = terms.filter((term) => text.includes(term));
      // An empty query lists what the scope holds, which is what the keyword path
      // does too; a non-empty one must match at least once to be a hit.
      if (terms.length && !matches.length) continue;
      hits.push({ caseId: entry.caseId, matches });
    }
    // Same ordering rule as the keyword path: more distinct terms first, then a
    // stable identity so paging does not reshuffle equal hits.
    hits.sort((left, right) => right.matches.length - left.matches.length || left.caseId.localeCompare(right.caseId));
    return hits.slice(0, query.limit);
  }

  async state(scopeId: string, caseId: string): Promise<CaseIndexState | undefined> {
    return (await this.#ready(scopeId)).get(caseId)?.state;
  }

  async states(scopeId: string): Promise<Array<{ caseId: string; state: CaseIndexState }>> {
    return [...(await this.#ready(scopeId)).values()]
      .map(({ caseId, state }) => ({ caseId, state }))
      .sort((left, right) => left.caseId.localeCompare(right.caseId));
  }

  async stats(): Promise<CaseIndexStats> {
    const states: Record<CaseIndexState, number> = { pending: 0, building: 0, ready: 0, failed: 0 };
    // Counts what this process has loaded. A scope's file is read on first use,
    // and the rebuildable nature of the index makes an under-count harmless:
    // a rebuild reports the full picture, and no case depends on this number.
    let scopes = 0;
    for (const scopeId of this.#entries.keys()) {
      scopes++;
      for (const entry of (await this.#ready(scopeId)).values()) states[entry.state]++;
    }
    return { enabled: true, states, scopes };
  }

  async rebuild(entries: readonly CaseIndexCandidate[], generation?: number, revision?: number): Promise<void> {
    const byScope = new Map<string, CaseIndexCandidate[]>();
    for (const entry of entries) byScope.set(entry.scopeId, [...(byScope.get(entry.scopeId) ?? []), entry]);
    const now = new Date().toISOString();
    const writes: Array<Promise<void>> = [];
    for (const [scopeId, scopeEntries] of byScope) {
      // A pinned generation belongs to the task that started the rebuild. It must
      // not clear retirement: that is what let a slow rebuild republish a project
      // that had already been deleted.
      const stamp = generation ?? this.#life.generation(scopeId);
      if (!this.#life.current(scopeId, stamp)) continue;
      if (revision !== undefined && this.#life.revision(scopeId) !== revision) continue;
      writes.push(this.#enqueue(scopeId, async () => {
        // The check and the replace share this queue item with a save's commit.
        // A case saved while the scan was reading has advanced the revision, and
        // swapping the map here would drop that case from the file.
        if (!this.#life.current(scopeId, stamp)) return;
        if (revision !== undefined && this.#life.revision(scopeId) !== revision) return;
        const scope = new Map<string, CaseIndexEntry>();
        for (const entry of scopeEntries) {
          scope.set(entry.caseId, { scopeId, caseId: entry.caseId, evidenceSignature: entry.evidenceSignature,
            state: "ready", text: entry.text, updatedAt: now,
            ...(entry.sourceId ? { sourceId: entry.sourceId } : {}) });
          if (entry.sourceId) this.#life.claim(scopeId, entry.caseId, entry.sourceId);
        }
        await this.#write(scopeId, scope);
        if (!this.#life.current(scopeId, stamp)) return;
        this.#entries.set(scopeId, scope);
      }));
    }
    await Promise.all(writes);
  }

  /**
   * The scope, once its file has been read.
   *
   * A cold scope used to be handed back empty on the first read, which read as
   * "this scope holds nothing" and made a restart look like data loss. Every
   * reader and writer waits for the same load. The map is published only after
   * the file has been read, so a reload cannot hand an empty map to a write
   * that would then replace the file.
   */
  async #ready(scopeId: string): Promise<Map<string, CaseIndexEntry>> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const published = this.#entries.get(scopeId);
      if (published && !this.#loads.has(scopeId) && !this.#loadFailed.has(scopeId)) return published;
      let pending = this.#loads.get(scopeId);
      if (!pending) {
        pending = this.#readScope(scopeId);
        this.#loads.set(scopeId, pending);
      }
      try {
        const loaded = await pending;
        if (this.#loads.get(scopeId) === pending) this.#loads.delete(scopeId);
        if (this.#loads.has(scopeId) || this.#loadFailed.has(scopeId)) continue;
        return this.#entries.get(scopeId) ?? loaded;
      } catch (error) {
        if (this.#loads.get(scopeId) === pending) this.#loads.delete(scopeId);
        if (attempt === 1) throw error;
      }
    }
    throw new Error(`case index load failed for ${scopeId}`);
  }

  async #readScope(scopeId: string): Promise<Map<string, CaseIndexEntry>> {
    const generation = this.#life.generation(scopeId);
    const loaded = new Map<string, CaseIndexEntry>();
    try {
      await this.#load(scopeId, loaded);
    } catch (error) {
      this.#loadFailed.add(scopeId);
      throw error;
    }
    // A rebuild or drop may have published while this read was in flight. A
    // retired scope must not take the file back into memory.
    if (!this.#life.current(scopeId, generation)) return loaded;
    const published = this.#entries.get(scopeId);
    if (published) return published;
    this.#entries.set(scopeId, loaded);
    this.#loadFailed.delete(scopeId);
    return loaded;
  }

  async #load(scopeId: string, into: Map<string, CaseIndexEntry>): Promise<void> {
    try {
      const raw = await readFile(resolve(this.#root, `${scopeFileName(scopeId)}.json`), "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      for (const entry of parsed as CaseIndexEntry[]) {
        // A write that arrived while the file was loading wins over the file.
        if (typeof entry?.caseId === "string" && entry.scopeId === scopeId && !into.has(entry.caseId)) {
          into.set(entry.caseId, entry);
          // Disk records the last writer, not a publication the catalog still
          // considers live. Restore the source for comparison, but do not confirm it.
          if (typeof entry.sourceId === "string") this.#life.restore(scopeId, entry.caseId, entry.sourceId);
        }
      }
    } catch (error) {
      // A missing file is a scope that was never indexed. A corrupt file is also
      // treated as empty: the cases remain, and a rebuild replaces the index.
      // A read fault is different — caching an empty map would make the next
      // delete skip a file that is still on disk.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || error instanceof SyntaxError) {
        if (!(error instanceof SyntaxError)) return;
        apiLog.warn("case_index_load_failed", { scopeId, error: (error as Error).message });
        return;
      }
      apiLog.warn("case_index_load_failed", { scopeId, error: (error as Error).message });
      throw error;
    }
  }
  /**
   * One serial queue per scope, covering both commits and removals.
   *
   * A check before a write is not enough: the deletion can land between the check
   * and the `rename`, and the file then reappears for a scope that no longer
   * exists. Putting the commit and the removal in the same queue means one always
   * finishes before the other starts. The generation check inside the queue rejects
   * a task that started before that removal.
   */
  readonly #queues = new Map<string, Promise<void>>();

  #enqueue(scopeId: string, work: () => Promise<void>): Promise<void> {
    const previous = this.#queues.get(scopeId) ?? Promise.resolve();
    const next = previous.then(work, work);
    // The queue survives a failed step so the next one still runs; the caller gets
    // its own result through `next`.
    this.#queues.set(scopeId, next.catch(() => undefined));
    return next;
  }

  async #write(scopeId: string, scope = this.#entries.get(scopeId)): Promise<void> {
    if (!scope) return;
    await mkdir(this.#root, { recursive: true });
    const target = resolve(this.#root, `${scopeFileName(scopeId)}.json`);
    const temporary = `${target}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify([...scope.values()]));
    await rename(temporary, target);
  }

  #flush(stamps: ReadonlyMap<string, number>): Promise<void> {
    return Promise.all([...stamps].map(([scopeId, generation]) => this.#enqueue(scopeId, async () => {
      // Re-checked inside the queue: a removal that was enqueued before this commit
      // has already advanced the generation, and this write must not undo it.
      if (!this.#life.current(scopeId, generation)) return;
      await this.#write(scopeId);
    }))).then(() => undefined).catch((error: unknown) => {
      apiLog.warn("case_index_write_failed", { error: (error as Error).message });
      throw error;
    });
  }
}

/** An index that is switched off: every call is a no-op, every query is empty. */
export class DisabledCaseIndex implements CaseIndexBackend {
  readonly reason: string;

  constructor(reason: string) {
    this.reason = reason;
  }

  async put(): Promise<void> {}
  async remove(): Promise<void> {}
  async drop(): Promise<void> {}
  generation(): number { return 1; }
  current(): boolean { return true; }
  reopen(): number { return 1; }
  revision(): number { return 0; }
  touch(): number { return 1; }
  unblock(): void {}
  claim(): void {}
  async search(): Promise<CaseIndexHit[]> { return []; }
  async state(): Promise<CaseIndexState | undefined> { return undefined; }
  async states(): Promise<Array<{ caseId: string; state: CaseIndexState }>> { return []; }
  async scopeStatus(scopeId: string): Promise<CaseIndexScopeStatus> {
    return { scopeId, counts: { pending: 0, building: 0, ready: 0, failed: 0 }, entries: [], unavailable: this.reason };
  }
  async mark(): Promise<void> {}
  async stats(): Promise<CaseIndexStats> {
    return { enabled: false, configuredOff: true, states: { pending: 0, building: 0, ready: 0, failed: 0 }, scopes: 0,
      unavailable: this.reason };
  }
  async rebuild(): Promise<void> {}
}

/**
 * The index as recall uses it: failures never propagate into a request.
 *
 * A case must remain saveable when the index backend is down, and a recall must
 * still answer from keywords. So every call here catches, records a failure
 * state where it can, and reports the degradation through `stats()`.
 */
export class CaseIndexService {
  readonly backend: CaseIndexBackend;
  #unavailable?: string;
  /** Scopes with a build in flight, so a burst of saves does not queue twice. */
  readonly #building = new Map<string, Promise<void>>();
  /** How many entries the last build pass looked at, per scope, for `retry`. */
  readonly #attempted = new Map<string, number>();
  /** Scopes whose build was joined while more work arrived, so they run again. */
  readonly #rerun = new Set<string>();
  /** Whether a saved case should be built now or left for an explicit retry. */
  readonly #automaticBuild: boolean;

  /**
   * @param automaticBuild whether a save starts its own build. Off leaves every
   * save `pending`, which is what a test that inspects the queue wants.
   */
  constructor(backend: CaseIndexBackend, options: { automaticBuild?: boolean } = {}) {
    this.backend = backend;
    this.#automaticBuild = options.automaticBuild ?? true;
  }

  get enabled(): boolean {
    return !(this.backend instanceof DisabledCaseIndex);
  }

  /** Why recall fell back to keywords, if it did. */
  get unavailable(): string | undefined {
    return this.#unavailable ?? (this.backend instanceof DisabledCaseIndex ? this.backend.reason : undefined);
  }

  generation(scopeId: string): number {
    return this.backend.generation(scopeId);
  }

  current(scopeId: string, generation: number): boolean {
    return this.backend.current(scopeId, generation);
  }

  /** A new save reopens a retired scope. An in-flight rebuild must not call this. */
  reopen(scopeId: string): number {
    return this.backend.reopen(scopeId);
  }

  revision(scopeId: string): number {
    return this.backend.revision(scopeId);
  }

  /** A save advanced the case set. An in-flight rebuild must not call this. */
  touch(scopeId: string): number {
    return this.backend.touch(scopeId);
  }

  /** A verified re-save may index this case again. */
  unblock(scopeId: string, caseId: string): void {
    this.backend.unblock(scopeId, caseId);
  }

  claim(scopeId: string, caseId: string, sourceId: string): void {
    this.backend.claim(scopeId, caseId, sourceId);
  }

  async index(entries: readonly CaseIndexCandidate[], generation?: number): Promise<void> {
    if (!entries.length) return;
    try {
      await this.backend.put(entries, generation);
      this.#unavailable = undefined;
    } catch (error) {
      // The case is still saved; it simply never became a `pending` entry, so a
      // rebuild is what puts it in the index later.
      this.#degrade(error);
      return;
    }
    if (!this.#automaticBuild) return;
    for (const scopeId of new Set(entries.map((entry) => entry.scopeId))) {
      void this.#build(scopeId);
    }
  }

  /**
   * Finish the entries a scope has waiting.
   *
   * The work is one step: move each `pending` or `failed` entry to `building`,
   * then to `ready`. There is no computation to do because the term index is
   * derived from text the caller already supplied — the point of the state is that
   * the *result* is observable and retryable, not that the step is slow. A later
   * backend (embeddings, a remote search service) does real work here and keeps
   * the same states.
   */
  async #build(scopeId: string): Promise<void> {
    // A build already running for this scope is joined, not duplicated — but the
    // joiner's entry may have arrived after that pass read its list, so the scope is
    // marked to run again. Without the mark, a save during a build waits forever
    // for a pass that already looked and found nothing.
    const running = this.#building.get(scopeId);
    if (running) {
      this.#rerun.add(scopeId);
      return running;
    }
    // The promise stored here covers the extra pass too, so a caller that joins
    // mid-build waits for the work it caused rather than for the pass that missed
    // it. Reporting `ready` before that pass finished is what made a retry look
    // complete while an entry was still pending.
    const work = (async () => {
      // Keep going while a save registers more work. Stopping after a fixed number
      // of extra passes left the last registration pending, with nothing left to
      // pick it up. A pass that finds no new registration ends the loop, so a
      // failed entry is not retried until a later save or an explicit retry.
      do {
        this.#rerun.delete(scopeId);
        await this.#runBuild(scopeId);
      } while (this.#rerun.has(scopeId));
    })();
    this.#building.set(scopeId, work);
    try {
      await work;
    } finally {
      this.#building.delete(scopeId);
    }
  }

  async #runBuild(scopeId: string): Promise<void> {
    try {
      const status = await this.backend.scopeStatus(scopeId);
      // `building` is included: an entry left there belongs to a build that died
      // with the process, and without re-queueing it here it would stay "building"
      // forever, invisible to retry and never counted as failed.
      const waiting = status.entries.filter((entry) =>
        entry.state === "pending" || entry.state === "failed" || entry.state === "building");
      let failures = 0;
      // Accumulated across the passes a retry runs, so the count describes what was
      // looked at rather than only the last pass's — which may have had nothing left.
      this.#attempted.set(scopeId, (this.#attempted.get(scopeId) ?? 0) + waiting.length);
      for (const entry of waiting) {
        try {
          await this.backend.mark(scopeId, entry.caseId, "building");
          await this.backend.mark(scopeId, entry.caseId, "ready");
        } catch (error) {
          // The entry keeps its place in the queue with the reason attached, so
          // the status surface can explain it and a retry can try again. Other
          // entries in the scope are unaffected.
          failures++;
          const message = error instanceof Error ? error.message : String(error);
          await this.backend.mark(scopeId, entry.caseId, "failed", message).catch(() => undefined);
          this.#degrade(error);
        }
      }
      // A clean pass is evidence the backend answers again.
      if (!failures) this.#unavailable = undefined;
    } catch (error) {
      // The scope itself could not be read; leave everything as it is.
      this.#attempted.delete(scopeId);
      this.#degrade(error);
    }
  }

  /** The status of one scope, for the surface that shows progress and offers retry. */
  async scopeStatus(scopeId: string): Promise<CaseIndexScopeStatus> {
    if (!this.enabled) {
      return { scopeId, counts: { pending: 0, building: 0, ready: 0, failed: 0 }, entries: [],
        configuredOff: true, unavailable: this.unavailable };
    }
    try {
      const status = await this.backend.scopeStatus(scopeId);
      return this.#unavailable ? { ...status, unavailable: this.#unavailable } : status;
    } catch (error) {
      this.#degrade(error);
      return { scopeId, counts: { pending: 0, building: 0, ready: 0, failed: 0 }, entries: [],
        unavailable: this.#unavailable };
    }
  }

  /** Try the entries that did not become ready. Never throws. */
  async retry(scopeId: string): Promise<CaseIndexRetryResult> {
    const empty: CaseIndexRetryResult = { scopeId, attempted: 0, ready: 0, failed: 0 };
    if (!this.enabled) return { ...empty, unavailable: this.unavailable };
    // Each retry reports its own work, not the sum of every retry so far.
    this.#attempted.delete(scopeId);
    // `#build` joins a running pass and marks the scope for another one when work
    // arrived mid-pass, so a single call already guarantees the retry is not lost.
    await this.#build(scopeId);
    try {
      const status = await this.backend.scopeStatus(scopeId);
      // What the pass actually looked at, not what is left afterwards: after a
      // successful retry nothing remains, and reporting 0 attempts would tell the
      // caller the retry did nothing.
      return { scopeId, attempted: this.#attempted.get(scopeId) ?? 0,
        ready: status.counts.ready, failed: status.counts.failed,
        ...(this.#unavailable ? { unavailable: this.#unavailable } : {}) };
    } catch (error) {
      this.#degrade(error);
      return { ...empty, unavailable: this.#unavailable };
    }
  }

  async forget(scopeId: string, caseIds?: readonly string[]): Promise<void> {
    try {
      await this.backend.remove(scopeId, caseIds);
    } catch (error) {
      this.#degrade(error);
    }
  }

  /** Hits, or an empty list when the index is off or broken. Never throws. */
  async search(query: CaseIndexQuery): Promise<CaseIndexHit[] | undefined> {
    if (!this.enabled) return undefined;
    try {
      const hits = await this.backend.search(query);
      this.#unavailable = undefined;
      return hits;
    } catch (error) {
      this.#degrade(error);
      return undefined;
    }
  }

  async stats(): Promise<CaseIndexStats> {
    try {
      const stats = await this.backend.stats();
      return this.#unavailable ? { ...stats, unavailable: this.#unavailable } : stats;
    } catch (error) {
      this.#degrade(error);
      return { enabled: this.enabled, states: { pending: 0, building: 0, ready: 0, failed: 0 }, scopes: 0,
        unavailable: this.#unavailable };
    }
  }

  /** Replace a scope's entries with a freshly derived set. Never throws. */
  async rebuild(entries: readonly CaseIndexCandidate[], scopeId?: string, generation?: number,
    revision?: number): Promise<void> {
    if (!this.enabled) return;
    // An empty set is a real answer: a scope whose cases all disappeared must lose
    // its entries, or the index would keep serving cases that no longer exist. The
    // scope therefore has to be named, since there are no entries to name it.
    const target = scopeId ?? entries[0]?.scopeId;
    if (!target) return;
    const stamp = generation ?? this.generation(target);
    // A task that started before this scope was deleted must not publish, and must
    // not clear the retirement the deletion just recorded. A task that started
    // before a case was saved must not publish either: the revision check inside
    // the backend's queue is what makes that refusal atomic with the save.
    if (!this.current(target, stamp)) return;
    if (revision !== undefined && this.revision(target) !== revision) return;
    try {
      if (entries.length) await this.backend.rebuild(entries, stamp, revision);
      // Nothing left is an empty file to delete, not a retired scope: the project
      // may still exist, and the next save has to be able to write.
      else await this.backend.drop(target, stamp, revision);
      this.#unavailable = undefined;
    } catch (error) {
      this.#degrade(error);
    }
  }

  /**
   * Drop every retired scope's entries, as a deletion reports them.
   *
   * Subscribed rather than called from the delete path so that adding a derived
   * store never means editing deletion, and a backend that fails here leaves only
   * stale entries behind — which a rebuild clears and recall ignores.
   */
  async retire(scopes: readonly string[]): Promise<void> {
    if (!this.enabled) return;
    for (const scopeId of scopes) await this.forget(scopeId);
  }

  #degrade(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (this.#unavailable === message) return;
    this.#unavailable = message;
    apiLog.warn("case_index_degraded", { error: message });
  }
}

