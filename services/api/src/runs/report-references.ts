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
}

/** Run-local, execution-scoped reference reservations for publication. */
export class ReportReferenceBuffer {
  private references: ReferenceEntry[] = [];
  private claims: ClaimEntry[] = [];

  addReference(turnId: string, reference: ComposerReference): void {
    if (this.references.some(entry => entry.turnId === turnId && entry.reference.id === reference.id
      && entry.reference.version === reference.version && entry.reference.label === reference.label
      && entry.reference.kind === reference.kind && entry.reference.sessionId === reference.sessionId)) return;
    this.references.push({ turnId, reference: structuredClone(reference) });
  }

  addClaim(turnId: string, claimId: string): void {
    if (!this.claims.some(entry => entry.turnId === turnId && entry.claimId === claimId)) this.claims.push({ turnId, claimId });
  }

  /**
   * Pending reservations belong to the artifact being published, or to no
   * artifact yet. Published reservations are replayed only for revisions of
   * the same artifact: passing no artifact (a new report or `new_artifact`)
   * exposes only unbound entries and cannot inherit another report's sources.
   */
  snapshot(turnId?: string, artifactId?: string) {
    const matching = (entry: { turnId: string; artifactId?: string }): boolean => (turnId === undefined || entry.turnId === turnId)
      && (entry.artifactId === undefined || (artifactId !== undefined && entry.artifactId === artifactId));
    const selectedRefs = this.references.filter(matching);
    const selectedClaims = this.claims.filter(matching);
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
