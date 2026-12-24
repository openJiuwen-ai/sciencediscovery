// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type { ComposerReference } from "@sciencediscovery/schema";

interface ReferenceEntry {
  turnId: string;
  /** Set once a successful publication binds the reservation to the artifact. */
  artifactId?: string;
  reference: ComposerReference;
}

interface ClaimEntry {
  turnId: string;
  artifactId?: string;
  claimId: string;
  /** Aliases the claim cited when it was declared; used to drop stale replay
   *  when a revision removes the alias from the body. */
  aliases?: string[];
}

/** Run-local, execution-scoped reference reservations for publication. */
export class ReportReferenceBuffer {
  private references: ReferenceEntry[] = [];
  private claims: ClaimEntry[] = [];

  addReference(turnId: string, reference: ComposerReference): void {
    // Only pending entries are deduplicated. Re-declaring the same reference
    // after a publication must create a fresh reservation for the next
    // artifact instead of collapsing into the earlier artifact's bound entry.
    if (this.references.some(entry => entry.turnId === turnId && entry.artifactId === undefined
      && entry.reference.id === reference.id
      && entry.reference.version === reference.version && entry.reference.label === reference.label
      && entry.reference.kind === reference.kind && entry.reference.sessionId === reference.sessionId)) return;
    this.references.push({ turnId, reference: structuredClone(reference) });
  }

  addClaim(turnId: string, claimId: string, aliases?: readonly string[]): void {
    const labels = aliases?.length
      ? [...new Set(aliases.map(alias => alias.toLowerCase()))]
      : undefined;
    // A claim re-declared for a later artifact in the same turn needs its own
    // pending reservation; only an already-pending claim is a duplicate.
    const pending = this.claims.find(entry => entry.turnId === turnId && entry.artifactId === undefined && entry.claimId === claimId);
    if (pending) {
      if (labels) pending.aliases = labels;
      return;
    }
    this.claims.push({ turnId, claimId, ...(labels ? { aliases: labels } : {}) });
  }

  /**
   * Pending reservations belong to the artifact being published, or to no
   * artifact yet. Published reservations are replayed only for revisions of
   * the same artifact: passing no artifact (a new report or `new_artifact`)
   * exposes only unbound entries and cannot inherit another report's sources.
   * When a revision's body aliases are supplied, replayed entries whose alias
   * is no longer named by the revised body are omitted; pending entries remain
   * part of the publication being recorded.
   */
  snapshot(turnId?: string, artifactId?: string, bodyAliases?: ReadonlySet<string>) {
    const aliases = bodyAliases
      ? new Set([...bodyAliases].map(alias => alias.toLowerCase()))
      : undefined;
    const matching = (entry: { turnId: string; artifactId?: string }): boolean => (turnId === undefined || entry.turnId === turnId)
      && (entry.artifactId === undefined || (artifactId !== undefined && entry.artifactId === artifactId));
    const selectedRefs = this.references.filter(entry => matching(entry)
      && (aliases === undefined || entry.artifactId === undefined || aliases.has(entry.reference.label.toLowerCase())));
    const selectedClaims = this.claims.filter(entry => matching(entry)
      && (aliases === undefined || entry.artifactId === undefined
        || entry.aliases === undefined || entry.aliases.some(alias => aliases.has(alias))));
    const refEntries = new Set(selectedRefs);
    const claimEntries = new Set(selectedClaims);
    return {
      references: structuredClone(selectedRefs.map(entry => entry.reference)),
      claimIds: selectedClaims.map(entry => entry.claimId),
      /**
       * Bind a successful publication's pending reservations to its artifact so
       * later revisions can replay them. Without an artifact id, fall back to
       * consuming them; failed publications never call commit.
       */
      commit: (publishedArtifactId?: string) => {
        if (!publishedArtifactId) {
          this.references = this.references.filter(entry => !refEntries.has(entry));
          this.claims = this.claims.filter(entry => !claimEntries.has(entry));
          return;
        }
        for (const entry of refEntries) {
          if (entry.artifactId === undefined) entry.artifactId = publishedArtifactId;
        }
        for (const entry of claimEntries) {
          if (entry.artifactId === undefined) entry.artifactId = publishedArtifactId;
        }
      },
    };
  }
}
