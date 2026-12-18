// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { resolve } from "node:path";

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
 * `blocked` is a case a deletion removed. A commit that already read it must not
 * put it back, and `accept` does not clear the block: only the save that has
 * re-checked the case and its evidence may call `unblock`. A rebuild keeps the
 * block for any id it did not just publish.
 *
 * `revision` counts changes to the case set inside a live scope. A new save does
 * not change the generation — the scope is still that scope — and neither does
 * deleting one case. A scan pins the revision it started with and must not
 * publish if a case arrived or disappeared while it read.
 */

export class ScopeLife {
  readonly #generation = new Map<string, number>();
  readonly #retired = new Set<string>();
  readonly #accepted = new Map<string, Set<string>>();
  /** Case ids a deletion invalidated. A stale save must not clear these. */
  readonly #blocked = new Map<string, Set<string>>();
  /** Artifact id of the publication that currently owns each case id. */
  readonly #sources = new Map<string, Map<string, string>>();
  /** Claims made by a save, rebuild, or catalog adopt in this process. Disk restore is not one. */
  readonly #confirmed = new Map<string, Set<string>>();
  readonly #revision = new Map<string, number>();

  generation(scopeId: string): number {
    return this.#generation.get(scopeId) ?? 1;
  }

  /** How many times this scope's case set has changed. Starts at 0. */
  revision(scopeId: string): number {
    return this.#revision.get(scopeId) ?? 0;
  }

  /**
   * The case set changed: a case was saved, or one case (or its evidence) left.
   *
   * Called by that change, not by a scan. The scan's captured revision then no
   * longer matches, and its full replace is discarded. Deleting one case does
   * not retire the scope.
   */
  touch(scopeId: string): number {
    const next = this.revision(scopeId) + 1;
    this.#revision.set(scopeId, next);
    return next;
  }

  /** One case is no longer valid. Other cases in the scope stay accepted. */
  unaccept(scopeId: string, caseId: string): void {
    this.#accepted.get(scopeId)?.delete(caseId);
    const blocked = this.#blocked.get(scopeId) ?? new Set<string>();
    blocked.add(caseId);
    this.#blocked.set(scopeId, blocked);
  }

  /**
   * This case may be written again.
   *
   * Only a save that has re-read the case and its evidence calls this. A task
   * that started before the deletion must not: `accept` refuses a blocked id.
   */
  unblock(scopeId: string, caseId: string): void {
    this.#blocked.get(scopeId)?.delete(caseId);
  }

  isBlocked(scopeId: string, caseId: string): boolean {
    return this.#blocked.get(scopeId)?.has(caseId) ?? false;
  }

  /**
   * This publication now owns the case id.
   *
   * A later delete of a different artifact must not clear the claim. The case id
   * stays the content hash; the artifact id is what tells two saves apart.
   */
  claim(scopeId: string, caseId: string, sourceId: string): void {
    const sources = this.#sources.get(scopeId) ?? new Map<string, string>();
    sources.set(caseId, sourceId);
    this.#sources.set(scopeId, sources);
    const confirmed = this.#confirmed.get(scopeId) ?? new Set<string>();
    confirmed.add(caseId);
    this.#confirmed.set(scopeId, confirmed);
  }

  /**
   * Remember a source read from disk without treating it as a live publication.
   *
   * A later delete may drop that row even when the restored source differs from
   * the artifact being deleted. A save that already claimed the id keeps its claim.
   */
  restore(scopeId: string, caseId: string, sourceId: string): void {
    if (this.source(scopeId, caseId)) return;
    const sources = this.#sources.get(scopeId) ?? new Map<string, string>();
    sources.set(caseId, sourceId);
    this.#sources.set(scopeId, sources);
  }

  confirmed(scopeId: string, caseId: string): boolean {
    return this.#confirmed.get(scopeId)?.has(caseId) ?? false;
  }

  /** Drop the claim only when it still names this publication. */
  release(scopeId: string, caseId: string, sourceId: string): void {
    const sources = this.#sources.get(scopeId);
    if (sources?.get(caseId) === sourceId) {
      sources.delete(caseId);
      this.#confirmed.get(scopeId)?.delete(caseId);
    }
  }

  source(scopeId: string, caseId: string): string | undefined {
    return this.#sources.get(scopeId)?.get(caseId);
  }

  /** True when no publication has claimed the id, or this one still owns it. */
  owns(scopeId: string, caseId: string, sourceId: string): boolean {
    const current = this.source(scopeId, caseId);
    return current === undefined || current === sourceId;
  }

  /**
   * What a queued deletion may do with the row it finds.
   *
   * `adopt` retargets a leftover row to the publication that replaced it.
   * `keep` means a newer publication has already written its own row.
   * `drop` removes a row that no publication still owns, even when the stored
   * source is an older save than the artifact being deleted.
   */
  disposition(scopeId: string, caseId: string, expected: string | undefined, stored: string | undefined,
    adopt: string | undefined): "keep" | "drop" | "adopt" {
    const claimed = this.source(scopeId, caseId);
    if (adopt) {
      // A publication newer than both the deleted save and the one we were told
      // to adopt has already claimed the id. Retargeting would steal that claim.
      if (claimed && claimed !== adopt && claimed !== expected && this.confirmed(scopeId, caseId)) return "keep";
      return "adopt";
    }
    // A claim restored from disk is not enough: the catalog may already have
    // deleted that publication. Keep only when this process confirmed a newer
    // save and the row already belongs to it.
    if (claimed && expected && claimed !== expected && stored === claimed && this.confirmed(scopeId, caseId)) {
      return "keep";
    }
    return "drop";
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
    this.#blocked.delete(scopeId);
    this.#sources.delete(scopeId);
    this.#confirmed.delete(scopeId);
    return next;
  }

  /** Bump once. A second retire while the scope stays retired does not bump again. */
  retire(scopeId: string): number {
    if (this.#retired.has(scopeId)) return this.generation(scopeId);
    const next = this.generation(scopeId) + 1;
    this.#generation.set(scopeId, next);
    this.#retired.add(scopeId);
    this.#accepted.set(scopeId, new Set());
    this.#blocked.delete(scopeId);
    this.#sources.delete(scopeId);
    this.#confirmed.delete(scopeId);
    return next;
  }

  accept(scopeId: string, generation: number, caseId: string): boolean {
    if (!this.current(scopeId, generation) || this.isBlocked(scopeId, caseId)) return false;
    const accepted = this.#accepted.get(scopeId) ?? new Set<string>();
    accepted.add(caseId);
    this.#accepted.set(scopeId, accepted);
    return true;
  }

  /** The authoritative case set from a finished rebuild. */
  replace(scopeId: string, generation: number, caseIds: readonly string[]): boolean {
    if (!this.current(scopeId, generation)) return false;
    const blocked = this.#blocked.get(scopeId);
    if (blocked) for (const caseId of caseIds) blocked.delete(caseId);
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
    if (!this.current(scopeId, generation) || this.isBlocked(scopeId, caseId)) return false;
    const accepted = this.#accepted.get(scopeId);
    if (!accepted) return true;
    return accepted.has(caseId);
  }
}

/**
 * One scope whose case set changed.
 *
 * `caseIds` names every case that is no longer valid, including a case whose
 * cited evidence was just deleted. An empty list only advances the revision.
 */
export type CaseSetChange = {
  scopeId: string;
  caseIds: readonly string[];
  /** Artifact id of the publication this deletion is allowed to remove, by case id. */
  sources?: Readonly<Record<string, string>>;
  /** A still-valid publication of the same case id. Its index must be kept or retargeted. */
  adopt?: Readonly<Record<string, string>>;
};

export type CaseClock = {
  directory: string;
  life: ScopeLife;
  forget(scopeId: string, caseIds: readonly string[], sources?: Readonly<Record<string, string>>,
    adopt?: Readonly<Record<string, string>>): Promise<void>;
};

const caseClocks = new Set<WeakRef<CaseClock>>();
/** Strong ref from the index instance to its clock, so the weak set above stays populated. */
const heldClocks = new WeakMap<object, CaseClock>();
const caseSetListeners = new Set<(changes: readonly CaseSetChange[]) => void>();

/**
 * Register `owner`'s clock. The owner is the index; while it is alive, so is the clock.
 *
 * The notification set only keeps a weak reference, so a test's index can be
 * collected with its data directory. A notification is matched on that directory:
 * two tests can both use `project:p1` against different directories.
 */
export function registerCaseClock(owner: object, directory: string, life: ScopeLife,
  forget: CaseClock["forget"]): void {
  const clock: CaseClock = { directory: resolve(directory), life, forget };
  heldClocks.set(owner, clock);
  caseClocks.add(new WeakRef(clock));
}

export function onCaseSetChanged(listener: (changes: readonly CaseSetChange[]) => void): () => void {
  caseSetListeners.add(listener);
  return () => caseSetListeners.delete(listener);
}

/**
 * A case was removed, or evidence a case cites no longer resolves.
 *
 * Every index for this data directory advances the scope's content revision and,
 * when the case itself is named, drops that one entry. The scope stays open.
 */
export async function notifyCaseSetChanged(directory: string, changes: readonly CaseSetChange[]): Promise<void> {
  if (!changes.length) return;
  const root = resolve(directory);
  const tasks: Array<Promise<void>> = [];
  for (const ref of caseClocks) {
    const clock = ref.deref();
    if (!clock) {
      caseClocks.delete(ref);
      continue;
    }
    if (clock.directory !== root) continue;
    for (const change of changes) {
      clock.life.touch(change.scopeId);
      const stale: string[] = [];
      for (const caseId of change.caseIds) {
        if (change.adopt?.[caseId]) {
          // The replacement is already in the catalog. Retarget inside the queue;
          // blocking the id here would refuse the write that publication still owes.
          stale.push(caseId);
          continue;
        }
        const expected = change.sources?.[caseId];
        const claimed = clock.life.source(change.scopeId, caseId);
        // A publication other than the one being deleted has claimed the id
        // in this process and may already have written. A source restored from
        // disk is not that publication: the catalog has already said it is gone.
        if (claimed && expected && claimed !== expected && clock.life.confirmed(change.scopeId, caseId)) {
          stale.push(caseId);
          continue;
        }
        if (expected) clock.life.release(change.scopeId, caseId, expected);
        clock.life.unaccept(change.scopeId, caseId);
        stale.push(caseId);
      }
      if (stale.length) tasks.push(clock.forget(change.scopeId, stale, change.sources, change.adopt));
    }
  }
  for (const listener of caseSetListeners) listener(changes);
  // Every backend runs. One failure must not skip another, and the caller hears
  // about it only after the rest have finished so a later retry can repair the one
  // that failed without undoing the one that succeeded.
  const settled = await Promise.allSettled(tasks);
  const failed = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failed) throw failed.reason;
}
