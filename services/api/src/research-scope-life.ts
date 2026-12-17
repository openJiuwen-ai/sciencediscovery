// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * Per-index lifetime of one research scope.
 *
 * A task reads `generation()` when it starts and must still see that same
 * generation, not retired, before it commits. Deleting the scope advances the
 * generation, so the old task loses. A later save calls `reopen()` — that is
 * the only way back — which advances the generation again and clears retirement.
 * The clock lives on the index instance, not in a process-wide map: two tests
 * can both use `project:p1` against different data directories without retiring
 * each other.
 *
 * `accepted` is the set of case ids a vector commit may still create. A rebuild
 * replaces it. An embedding that started earlier and is no longer in the set is
 * dropped, even though the scope itself is still alive.
 *
 * `revision` counts changes to the case set inside a live scope. A new save does
 * not change the generation — the scope is still that scope — so a scan pins the
 * revision it started with and must not publish if a case arrived while it read.
 */

export class ScopeLife {
  readonly #generation = new Map<string, number>();
  readonly #retired = new Set<string>();
  readonly #accepted = new Map<string, Set<string>>();
  readonly #revision = new Map<string, number>();

  generation(scopeId: string): number {
    return this.#generation.get(scopeId) ?? 1;
  }

  /** How many times this scope's case set has changed. Starts at 0. */
  revision(scopeId: string): number {
    return this.#revision.get(scopeId) ?? 0;
  }

  /**
   * A case was saved into this scope.
   *
   * Called by the save, not by a scan. The scan's captured revision then no
   * longer matches, and its full replace is discarded.
   */
  touch(scopeId: string): number {
    const next = this.revision(scopeId) + 1;
    this.#revision.set(scopeId, next);
    return next;
  }

  /** True when `generation` is the live one and the scope has not been retired. */
  current(scopeId: string, generation: number): boolean {
    return !this.#retired.has(scopeId) && this.generation(scopeId) === generation;
  }

  /**
   * Open a retired scope for a new save.
   *
   * A task that is already running must not call this: it would treat itself as
   * the legitimate successor of the deletion it is racing.
   */
  reopen(scopeId: string): number {
    if (!this.#retired.has(scopeId)) return this.generation(scopeId);
    const next = this.generation(scopeId) + 1;
    this.#generation.set(scopeId, next);
    this.#retired.delete(scopeId);
    this.#accepted.set(scopeId, new Set());
    return next;
  }

  /** Bump once. A second retire while the scope stays retired does not bump again. */
  retire(scopeId: string): number {
    if (this.#retired.has(scopeId)) return this.generation(scopeId);
    const next = this.generation(scopeId) + 1;
    this.#generation.set(scopeId, next);
    this.#retired.add(scopeId);
    this.#accepted.set(scopeId, new Set());
    return next;
  }

  accept(scopeId: string, generation: number, caseId: string): boolean {
    if (!this.current(scopeId, generation)) return false;
    const accepted = this.#accepted.get(scopeId) ?? new Set<string>();
    accepted.add(caseId);
    this.#accepted.set(scopeId, accepted);
    return true;
  }

  /** The authoritative case set from a finished rebuild. */
  replace(scopeId: string, generation: number, caseIds: readonly string[]): boolean {
    if (!this.current(scopeId, generation)) return false;
    this.#accepted.set(scopeId, new Set(caseIds));
    return true;
  }

  /** Ids accepted so far. A caller snapshots this before a slow read. */
  snapshot(scopeId: string): Set<string> {
    return new Set(this.#accepted.get(scopeId) ?? []);
  }

  /**
   * Drop ids that a scan proved are gone, and only those that were already
   * accepted when the scan started. A case saved while the scan was running is
   * not in `captured`, so it stays.
   */
  rejectCaptured(scopeId: string, generation: number, keep: ReadonlySet<string>, captured: ReadonlySet<string>): boolean {
    if (!this.current(scopeId, generation)) return false;
    const accepted = this.#accepted.get(scopeId);
    if (!accepted) return true;
    for (const caseId of captured) {
      if (!keep.has(caseId)) accepted.delete(caseId);
    }
    return true;
  }

  /**
   * Whether a vector for this case may still be written.
   *
   * No statement yet means no rebuild has narrowed the scope, so a direct write
   * is allowed. An empty set is a statement: the rebuild found nothing.
   */
  allows(scopeId: string, generation: number, caseId: string): boolean {
    if (!this.current(scopeId, generation)) return false;
    const accepted = this.#accepted.get(scopeId);
    if (!accepted) return true;
    return accepted.has(caseId);
  }
}
