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
type StoredVector = { caseId: string; text: string; vector: number[]; updatedAt: string };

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
  readonly #loads = new Map<string, Promise<void>>();
  readonly #model: string;

  constructor(dataDir: string, model: string) {
    this.#root = resolve(dataDir, "case-vectors");
    this.#model = model;
  }

  /** Store vectors for cases, replacing any previous vector for the same case. */
  async put(scopeId: string, entries: readonly { caseId: string; text: string; vector: number[] }[]): Promise<void> {
    // A live write revives the scope: its file was removed by a deletion that has
    // already run, and this is new data for a scope that exists again.
    this.#retired.delete(scopeId);
    const scope = await this.#ready(scopeId);
    const now = new Date().toISOString();
    for (const entry of entries) {
      scope.set(entry.caseId, { caseId: entry.caseId, text: entry.text, vector: entry.vector, updatedAt: now });
    }
    await this.#flush([scopeId]);
  }

  async remove(scopeId: string, caseIds?: readonly string[]): Promise<void> {
    if (!caseIds) {
      // Retired first, so a commit already queued behind this one refuses to write.
      this.#retired.add(scopeId);
      this.#scopes.delete(scopeId);
      await this.#enqueue(scopeId, async () => {
        await rm(resolve(this.#root, `${scopeFileName(scopeId)}.json`), { force: true });
      });
      return;
    }
    const scope = await this.#ready(scopeId);
    for (const caseId of caseIds) scope.delete(caseId);
    await this.#flush([scopeId]);
  }

  /** Cases still stored for a scope, so a caller can re-embed what is missing. */
  async known(scopeId: string): Promise<Array<{ caseId: string; text: string }>> {
    return [...(await this.#ready(scopeId)).values()].map(({ caseId, text }) => ({ caseId, text }));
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
    const existing = this.#scopes.get(scopeId);
    if (existing) {
      // A scope is only usable once its file has been read. Two first queries can
      // arrive together; without waiting, the second would read the empty map the
      // first one is still filling and answer "nothing found".
      await this.#loads.get(scopeId);
      return existing;
    }
    const loaded = new Map<string, StoredVector>();
    this.#scopes.set(scopeId, loaded);
    const load = this.#load(scopeId, loaded);
    this.#loads.set(scopeId, load);
    await load;
    return loaded;
  }

  async #load(scopeId: string, into: Map<string, StoredVector>): Promise<void> {
    try {
      const raw = await readFile(resolve(this.#root, `${scopeFileName(scopeId)}.json`), "utf8");
      const parsed = JSON.parse(raw) as ScopeFile;
      // A file from another model holds numbers that are not comparable with this
      // one's. Treating it as empty is the only safe reading; a rebuild refills it.
      if (parsed?.model !== this.#model || !Array.isArray(parsed.vectors)) {
        if (parsed?.model && parsed.model !== this.#model) {
          apiLog.warn("case_vectors_model_mismatch", { scopeId, stored: parsed.model, configured: this.#model });
        }
        return;
      }
      for (const entry of parsed.vectors) {
        if (typeof entry?.caseId === "string" && Array.isArray(entry.vector) && !into.has(entry.caseId)) {
          into.set(entry.caseId, entry);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        apiLog.warn("case_vectors_load_failed", { scopeId, error: (error as Error).message });
      }
    }
  }

  /** One serial queue per scope, covering commits and removals together. */
  readonly #queues = new Map<string, Promise<void>>();
  /** Scopes whose file must not be written again; cleared by a later write. */
  readonly #retired = new Set<string>();

  #enqueue(scopeId: string, work: () => Promise<void>): Promise<void> {
    const previous = this.#queues.get(scopeId) ?? Promise.resolve();
    const next = previous.then(work, work);
    this.#queues.set(scopeId, next.catch(() => undefined));
    return next;
  }

  #flush(scopeIds: readonly string[]): Promise<void> {
    // A check before the write is not enough: a deletion can land between it and the
    // `rename`. Committing and removing through the same per-scope queue means one
    // finishes before the other starts, and the removal retires the scope first.
    return Promise.all(scopeIds.map((scopeId) => this.#enqueue(scopeId, async () => {
      if (this.#retired.has(scopeId)) return;
      const scope = this.#scopes.get(scopeId);
      if (!scope) return;
      await mkdir(this.#root, { recursive: true });
      const payload: ScopeFile = { model: this.#model, vectors: [...scope.values()] };
      const target = resolve(this.#root, `${scopeFileName(scopeId)}.json`);
      const temporary = `${target}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify(payload));
      await rename(temporary, target);
    }))).then(() => undefined).catch((error: unknown) => {
      apiLog.warn("case_vectors_write_failed", { error: (error as Error).message });
      throw error;
    });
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
  /** Scopes whose data was deleted; a late write for one is refused. */
  readonly #retired = new Set<string>();

  constructor(backend: EmbeddingBackend, index: SemanticCaseIndex) {
    this.#backend = backend;
    this.#index = index;
  }

  get model(): string {
    return this.#backend.model;
  }

  /** Why the channel cannot answer, if it cannot; undefined when it can. */
  available(): string | undefined {
    return this.#unavailable;
  }

  /** Embed and store a case's searchable text. */
  async remember(scopeId: string, entries: readonly { caseId: string; text: string }[]): Promise<void> {
    if (!entries.length) return;
    try {
      const vectors = await this.#backend.embed(entries.map((entry) => entry.text));
      // The model call can outlive the scope: a deletion that arrived while it was
      // running must win, or the index would come back for something that is gone.
      if (this.#retired.has(scopeId)) return;
      await this.#index.put(scopeId, entries.map((entry, index) => ({ ...entry, vector: vectors[index]! })));
      this.#unavailable = undefined;
    } catch (error) {
      // Recorded rather than only thrown: the caller logs it and moves on, and the
      // status surface needs the reason long after this call returned.
      this.#unavailable = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  async forget(scopeId: string, caseIds?: readonly string[]): Promise<void> {
    // Recorded before the removal so a write already in flight sees it.
    if (!caseIds) this.#retired.add(scopeId);
    await this.#index.remove(scopeId, caseIds);
  }

  /** Cases this scope already has vectors for, so a rebuild can skip them. */
  async known(scopeId: string): Promise<Array<{ caseId: string; text: string }>> {
    return await this.#index.known(scopeId);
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

