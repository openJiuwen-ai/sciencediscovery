// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * Semantic recall over a text-embedding service (T11–T13).
 *
 * Three pieces, deliberately separable:
 *
 * 1. `EmbeddingClient` — the only thing that talks to the model. It owns the
 *    deadline and returns nothing on failure, because every caller has a
 *    keyword path behind it.
 * 2. `SemanticCaseIndex` — vectors per scope, on disk, keyed the same way the
 *    term index is. A vector is only comparable with one from the same model, so
 *    the model name is stored beside it and a mismatch invalidates the file
 *    rather than mixing incomparable numbers.
 * 3. `SemanticRecall` — the `CaseRecallAugmenter` that ties them together and
 *    answers with scores, which is what recall uses to decide whether a
 *    semantic-only candidate is strong enough to show.
 *
 * None of this decides what a case is. Identity, scope and evidence stay with
 * the case records; this layer only answers "which cases look similar".
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { apiLog } from "./logging.js";
import type { CaseRecallAugmenter } from "./research-cases.js";
import { registerCaseClock, ScopeLife } from "./research-scope-life.js";

/** What the embedding service must answer. Kept minimal so any BGE server fits. */
export interface EmbeddingBackend {
  /** The model these vectors belong to; a stored vector from another is unusable. */
  readonly model: string;
  embed(texts: readonly string[]): Promise<number[][]>;
}

/**
 * An HTTP embedding backend, shaped after the common `/embed` contract.
 *
 * The request and response are deliberately plain — `{"texts": [...]}` in,
 * `{"embeddings": [[...]]}` out — so the sidecar can be any small server around
 * a BGE model. Anything more elaborate would tie recall to one implementation.
 */
export class HttpEmbeddingBackend implements EmbeddingBackend {
  readonly model: string;
  readonly #url: string;
  readonly #token?: string;
  readonly #timeoutMs: number;

  constructor(options: { url: string; model: string; timeoutMs: number; internalToken?: string }) {
    this.#url = options.url.replace(/\/$/, "");
    this.model = options.model;
    this.#timeoutMs = options.timeoutMs;
    this.#token = options.internalToken;
  }

  async embed(texts: readonly string[]): Promise<number[][]> {
    if (!texts.length) return [];
    const response = await fetch(`${this.#url}/embed`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(this.#token ? { "x-internal-token": this.#token } : {}) },
      body: JSON.stringify({ texts, model: this.model }),
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    if (!response.ok) throw new Error(`embedding service answered ${response.status}`);
    const body: unknown = await response.json();
    const embeddings = (body as { embeddings?: unknown })?.embeddings;
    if (!Array.isArray(embeddings) || embeddings.length !== texts.length) {
      throw new Error("embedding service returned the wrong number of vectors");
    }
    for (const vector of embeddings) {
      if (!Array.isArray(vector) || !vector.length || vector.some((value) => typeof value !== "number" || !Number.isFinite(value))) {
        throw new Error("embedding service returned a malformed vector");
      }
    }
    return embeddings as number[][];
  }
}

/** One stored vector. The text is kept so a rebuild never needs the model again. */
type StoredVector = { caseId: string; text: string; vector: number[]; updatedAt: string; sourceId?: string };

type ScopeFile = { model: string; vectors: StoredVector[] };

function scopeFileName(scopeId: string): string {
  return createHash("sha256").update(scopeId).digest("hex").slice(0, 32);
}

/** Cosine similarity, which is what BGE vectors are trained to be compared with. */
export function cosineSimilarity(left: readonly number[], right: readonly number[]): number {
  if (left.length !== right.length || !left.length) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!;
    const b = right[index]!;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (!leftNorm || !rightNorm) return 0;
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

/**
 * Vectors for one scope's cases, persisted beside the term index.
 *
 * Kept separate from the term index because the two fail differently: a term
 * index is cheap to rebuild from text already on disk, while a vector index needs
 * the model — so the text is stored with each vector and a rebuild can be done
 * when the service is back, without touching the cases.
 */
export class SemanticCaseIndex {
  readonly #root: string;
  readonly #scopes = new Map<string, Map<string, StoredVector>>();
  /** Each scope's in-flight file read, so concurrent first calls share one. */
  readonly #loads = new Map<string, Promise<Map<string, StoredVector>>>();
  readonly #loadFailed = new Set<string>();
  /** Vectors from another model: unusable for search, still removable. */
  readonly #foreign = new Map<string, { model: string; vectors: StoredVector[] }>();
  readonly #model: string;
  readonly #life = new ScopeLife();

  constructor(dataDir: string, model: string) {
    this.#root = resolve(dataDir, "case-vectors");
    this.#model = model;
    registerCaseClock(this, dataDir, this.#life, async (scopeId, caseIds, sources, adopt) => {
      await this.remove(scopeId, caseIds, undefined, sources, adopt);
    });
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

  touch(scopeId: string): number {
    return this.#life.touch(scopeId);
  }

  accept(scopeId: string, generation: number, caseId: string): boolean {
    return this.#life.accept(scopeId, generation, caseId);
  }

  unblock(scopeId: string, caseId: string): void {
    this.#life.unblock(scopeId, caseId);
  }

  claim(scopeId: string, caseId: string, sourceId: string): void {
    this.#life.claim(scopeId, caseId, sourceId);
  }

  source(scopeId: string, caseId: string): string | undefined {
    return this.#life.source(scopeId, caseId);
  }

  replaceAccepted(scopeId: string, generation: number, caseIds: readonly string[]): boolean {
    return this.#life.replace(scopeId, generation, caseIds);
  }

  snapshotAccepted(scopeId: string): Set<string> {
    return this.#life.snapshot(scopeId);
  }

  rejectCaptured(scopeId: string, generation: number, keep: ReadonlySet<string>, captured: ReadonlySet<string>): boolean {
    return this.#life.rejectCaptured(scopeId, generation, keep, captured);
  }

  allows(scopeId: string, generation: number, caseId: string): boolean {
    return this.#life.allows(scopeId, generation, caseId);
  }

  /** Store vectors for cases, replacing any previous vector for the same case. */
  async put(scopeId: string, entries: readonly { caseId: string; text: string; vector: number[]; sourceId?: string }[],
    generation?: number): Promise<void> {
    // A passed generation was captured when the embedding started. Reopening here
    // would let that result recreate a scope the deletion already removed.
    const stamp = generation ?? this.#life.reopen(scopeId);
    if (!this.#life.current(scopeId, stamp) || !entries.length) return;
    const now = new Date().toISOString();
    try {
      await this.#enqueue(scopeId, async () => {
        if (!this.#life.current(scopeId, stamp)) return;
        const scope = await this.#ready(scopeId);
        if (!this.#life.current(scopeId, stamp)) return;
        let wrote = false;
        for (const entry of entries) {
          // A deletion of this case, or of evidence it cites, blocks the id. The
          // model may already have answered; that result still must not land.
          if (this.#life.isBlocked(scopeId, entry.caseId)) continue;
          if (entry.sourceId && !this.#life.owns(scopeId, entry.caseId, entry.sourceId)) continue;
          scope.set(entry.caseId, { caseId: entry.caseId, text: entry.text, vector: entry.vector, updatedAt: now,
            ...(entry.sourceId ? { sourceId: entry.sourceId } : {}) });
          wrote = true;
        }
        if (wrote) {
          await this.#persist(scopeId);
          this.#foreign.delete(scopeId);
        }
      });
    } catch (error) {
      apiLog.warn("case_vectors_write_failed", { error: (error as Error).message });
      throw error;
    }
  }

  async remove(scopeId: string, caseIds?: readonly string[], revision?: number,
    sources?: Readonly<Record<string, string>>, adopt?: Readonly<Record<string, string>>): Promise<boolean> {
    if (!caseIds) {
      // Retired first, so a commit already queued behind this one refuses to write.
      this.#life.retire(scopeId);
      this.#scopes.delete(scopeId);
      this.#foreign.delete(scopeId);
      this.#loads.delete(scopeId);
      this.#loadFailed.delete(scopeId);
      await this.#enqueue(scopeId, async () => {
        if (!this.#life.current(scopeId, this.#life.generation(scopeId))) {
          this.#scopes.delete(scopeId);
          this.#foreign.delete(scopeId);
        }
        await rm(resolve(this.#root, `${scopeFileName(scopeId)}.json`), { force: true });
      });
      return true;
    }
    const generation = this.#life.generation(scopeId);
    if (!this.#life.current(scopeId, generation)) return false;
    if (revision !== undefined && this.#life.revision(scopeId) !== revision) return false;
    await this.#ready(scopeId);
    return this.#enqueue(scopeId, async () => {
      // The ids and the delete share this queue item with a vector commit. A case
      // saved after the scan captured `revision` must keep the vector it just wrote.
      // A leftover vector whose source is an older save is removed when no live
      // publication remains, and retargeted when a replacement is already in the catalog.
      if (!this.#life.current(scopeId, generation)) return false;
      if (revision !== undefined && this.#life.revision(scopeId) !== revision) return false;
      const foreign = this.#foreign.get(scopeId);
      if (foreign) {
        const next = foreign.vectors.filter((entry) => {
          const action = this.#life.disposition(scopeId, entry.caseId, sources?.[entry.caseId], entry.sourceId,
            adopt?.[entry.caseId]);
          return !caseIds.includes(entry.caseId) || action === "keep";
        }).map((entry) => {
          if (!caseIds.includes(entry.caseId)) return entry;
          const sourceId = adopt?.[entry.caseId];
          return sourceId && entry.sourceId !== sourceId ? { ...entry, sourceId } : entry;
        });
        if (next.length === foreign.vectors.length
          && next.every((entry, index) => entry === foreign.vectors[index])) return true;
        if (!next.length) {
          await rm(resolve(this.#root, `${scopeFileName(scopeId)}.json`), { force: true });
          this.#foreign.delete(scopeId);
        } else {
          await this.#persistForeign(scopeId, foreign.model, next);
          this.#foreign.set(scopeId, { model: foreign.model, vectors: next });
        }
        return true;
      }
      const scope = this.#scopes.get(scopeId);
      if (!scope) return false;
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
      if (changed) {
        await this.#persist(scopeId, next);
        if (!this.#life.current(scopeId, generation)) return true;
        this.#scopes.set(scopeId, next);
      }
      return true;
    });
  }

  /** Cases still stored for a scope, so a caller can re-embed what is missing. */
  async known(scopeId: string): Promise<Array<{ caseId: string; text: string; sourceId?: string }>> {
    return [...(await this.#ready(scopeId)).values()].map(({ caseId, text, sourceId }) => ({ caseId, text,
      ...(sourceId ? { sourceId } : {}) }));
  }

  /**
   * Records a cleanup pass may remove, including a file from another model.
   *
   * Search and `known` stay empty after a model change: those vectors are not
   * comparable. Reconcile still has to see the leftover ids, or an empty scope
   * never writes a new file and the old one remains.
   */
  async listed(scopeId: string): Promise<Array<{ caseId: string; text: string; sourceId?: string }>> {
    await this.#ready(scopeId);
    const foreign = this.#foreign.get(scopeId);
    if (foreign) {
      return foreign.vectors.map(({ caseId, text, sourceId }) => ({ caseId, text,
        ...(sourceId ? { sourceId } : {}) }));
    }
    return this.known(scopeId);
  }

  /** Rank a query vector against a scope's stored vectors. */
  async search(scopeId: string, vector: readonly number[], limit: number): Promise<Array<{ caseId: string; score: number }>> {
    const scope = await this.#ready(scopeId);
    return [...scope.values()]
      .map((entry) => ({ caseId: entry.caseId, score: cosineSimilarity(vector, entry.vector) }))
      .sort((left, right) => right.score - left.score || left.caseId.localeCompare(right.caseId))
      .slice(0, limit);
  }

  async #ready(scopeId: string): Promise<Map<string, StoredVector>> {
    // A scope is only usable once its file has been read. Two first queries and a
    // write can arrive together; they share one load, and none of them may see
    // the empty map that used to be published before the file was in.
    for (let attempt = 0; attempt < 2; attempt++) {
      const published = this.#scopes.get(scopeId);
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
        return this.#scopes.get(scopeId) ?? loaded;
      } catch (error) {
        if (this.#loads.get(scopeId) === pending) this.#loads.delete(scopeId);
        if (attempt === 1) throw error;
      }
    }
    throw new Error(`case vectors load failed for ${scopeId}`);
  }

  async #readScope(scopeId: string): Promise<Map<string, StoredVector>> {
    const generation = this.#life.generation(scopeId);
    const loaded = new Map<string, StoredVector>();
    try {
      await this.#load(scopeId, loaded);
    } catch (error) {
      this.#loadFailed.add(scopeId);
      throw error;
    }
    if (!this.#life.current(scopeId, generation)) return loaded;
    const published = this.#scopes.get(scopeId);
    if (published) return published;
    this.#scopes.set(scopeId, loaded);
    this.#loadFailed.delete(scopeId);
    return loaded;
  }

  async #load(scopeId: string, into: Map<string, StoredVector>): Promise<void> {
    try {
      const raw = await readFile(resolve(this.#root, `${scopeFileName(scopeId)}.json`), "utf8");
      const parsed = JSON.parse(raw) as ScopeFile;
      // A file from another model holds numbers that are not comparable with this
      // one's. Search ignores them; deletion still has to see the records.
      if (parsed?.model !== this.#model || !Array.isArray(parsed.vectors)) {
        if (parsed?.model && parsed.model !== this.#model && Array.isArray(parsed.vectors)) {
          apiLog.warn("case_vectors_model_mismatch", { scopeId, stored: parsed.model, configured: this.#model });
          this.#foreign.set(scopeId, { model: parsed.model, vectors: parsed.vectors });
        }
        return;
      }
      this.#foreign.delete(scopeId);
      for (const entry of parsed.vectors) {
        if (typeof entry?.caseId === "string" && Array.isArray(entry.vector) && !into.has(entry.caseId)) {
          into.set(entry.caseId, entry);
          // Disk records the last writer, not a publication the catalog still
          // considers live. Restore the source for comparison, but do not confirm it.
          if (typeof entry.sourceId === "string") this.#life.restore(scopeId, entry.caseId, entry.sourceId);
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || error instanceof SyntaxError) {
        if (error instanceof SyntaxError) {
          apiLog.warn("case_vectors_load_failed", { scopeId, error: (error as Error).message });
        }
        return;
      }
      apiLog.warn("case_vectors_load_failed", { scopeId, error: (error as Error).message });
      throw error;
    }
  }

  /** One serial queue per scope, covering commits and removals together. */
  readonly #queues = new Map<string, Promise<void>>();

  #enqueue<T>(scopeId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(scopeId) ?? Promise.resolve();
    const next = previous.then(work, work);
    this.#queues.set(scopeId, next.then(() => undefined, () => undefined));
    return next;
  }

  async #persist(scopeId: string, scope = this.#scopes.get(scopeId)): Promise<void> {
    if (!scope) return;
    await mkdir(this.#root, { recursive: true });
    const payload: ScopeFile = { model: this.#model, vectors: [...scope.values()] };
    const target = resolve(this.#root, `${scopeFileName(scopeId)}.json`);
    const temporary = `${target}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(payload));
    await rename(temporary, target);
  }

  async #persistForeign(scopeId: string, model: string, vectors: readonly StoredVector[]): Promise<void> {
    await mkdir(this.#root, { recursive: true });
    const payload: ScopeFile = { model, vectors: [...vectors] };
    const target = resolve(this.#root, `${scopeFileName(scopeId)}.json`);
    const temporary = `${target}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(payload));
    await rename(temporary, target);
  }
}

/**
 * The semantic channel recall consults, or nothing when it cannot answer.
 *
 * Every method swallows its failure: recall treats "no candidates" and "channel
 * down" the same way, and the difference is reported by the deadline in
 * `recallCases`, not by an exception here.
 */
export class SemanticRecall implements CaseRecallAugmenter {
  readonly #backend: EmbeddingBackend;
  readonly #index: SemanticCaseIndex;
  /** The last failure, cleared by any success, so the status surface can explain. */
  #unavailable?: string;

  constructor(backend: EmbeddingBackend, index: SemanticCaseIndex) {
    this.#backend = backend;
    this.#index = index;
  }

  generation(scopeId: string): number {
    return this.#index.generation(scopeId);
  }

  current(scopeId: string, generation: number): boolean {
    return this.#index.current(scopeId, generation);
  }

  /** A new save reopens a retired scope. An embedding already in flight must not. */
  reopen(scopeId: string): number {
    return this.#index.reopen(scopeId);
  }

  revision(scopeId: string): number {
    return this.#index.revision(scopeId);
  }

  /** A save advanced the case set. An embedding already in flight must not. */
  touch(scopeId: string): number {
    return this.#index.touch(scopeId);
  }

  accept(scopeId: string, generation: number, caseId: string): boolean {
    return this.#index.accept(scopeId, generation, caseId);
  }

  /** A verified re-save may embed this case again. A stale task must not call this. */
  unblock(scopeId: string, caseId: string): void {
    this.#index.unblock(scopeId, caseId);
  }

  claim(scopeId: string, caseId: string, sourceId: string): void {
    this.#index.claim(scopeId, caseId, sourceId);
  }

  source(scopeId: string, caseId: string): string | undefined {
    return this.#index.source(scopeId, caseId);
  }

  replaceAccepted(scopeId: string, generation: number, caseIds: readonly string[]): boolean {
    return this.#index.replaceAccepted(scopeId, generation, caseIds);
  }

  snapshotAccepted(scopeId: string): Set<string> {
    return this.#index.snapshotAccepted(scopeId);
  }

  rejectCaptured(scopeId: string, generation: number, keep: ReadonlySet<string>, captured: ReadonlySet<string>): boolean {
    return this.#index.rejectCaptured(scopeId, generation, keep, captured);
  }

  allows(scopeId: string, generation: number, caseId: string): boolean {
    return this.#index.allows(scopeId, generation, caseId);
  }

  get model(): string {
    return this.#backend.model;
  }

  /** Why the channel cannot answer, if it cannot; undefined when it can. */
  available(): string | undefined {
    return this.#unavailable;
  }

  /**
   * Embed and store a case's searchable text.
   *
   * `generation` is the one captured when the work was queued. Omitting it means
   * this call itself is a new write and may reopen a retired scope.
   */
  async remember(scopeId: string, entries: readonly { caseId: string; text: string; sourceId?: string }[], generation?: number): Promise<void> {
    if (!entries.length) return;
    const stamp = generation ?? this.#index.reopen(scopeId);
    if (!this.#index.current(scopeId, stamp)) return;
    // A queued task already accepted its case. Accepting again after an empty
    // rebuild would put that case back into the set the rebuild just cleared.
    if (generation === undefined) {
      for (const entry of entries) this.#index.accept(scopeId, stamp, entry.caseId);
    }
    if (!entries.some((entry) => this.#index.allows(scopeId, stamp, entry.caseId))) return;
    try {
      const vectors = await this.#backend.embed(entries.map((entry) => entry.text));
      // The model call can outlive the scope, and a rebuild can empty the case
      // set while it runs. Either one must win over this result.
      if (!this.#index.current(scopeId, stamp)) return;
      const live = entries.flatMap((entry, index) => this.#index.allows(scopeId, stamp, entry.caseId)
        ? [{ ...entry, vector: vectors[index]! }] : []);
      if (!live.length) return;
      await this.#index.put(scopeId, live, stamp);
      this.#unavailable = undefined;
    } catch (error) {
      // Recorded rather than only thrown: the caller logs it and moves on, and the
      // status surface needs the reason long after this call returned.
      if (this.#index.current(scopeId, stamp)) {
        this.#unavailable = error instanceof Error ? error.message : String(error);
      }
      throw error;
    }
  }

  async forget(scopeId: string, caseIds?: readonly string[], revision?: number,
    sources?: Readonly<Record<string, string>>, adopt?: Readonly<Record<string, string>>): Promise<boolean> {
    return await this.#index.remove(scopeId, caseIds, revision, sources, adopt);
  }

  /** Cases this scope already has vectors for, so a rebuild can skip them. */
  async known(scopeId: string): Promise<Array<{ caseId: string; text: string; sourceId?: string }>> {
    return await this.#index.known(scopeId);
  }

  /** Ids a cleanup pass may remove, including leftovers from another model. */
  async listed(scopeId: string): Promise<Array<{ caseId: string; text: string; sourceId?: string }>> {
    return await this.#index.listed(scopeId);
  }

  async search(query: { scopeId: string; text: string; limit: number }): Promise<Array<{ caseId: string; score: number }>> {
    try {
      const [vector] = await this.#backend.embed([query.text]);
      if (!vector) return [];
      const found = await this.#index.search(query.scopeId, vector, query.limit);
      this.#unavailable = undefined;
      return found;
    } catch (error) {
      this.#unavailable = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }
}

