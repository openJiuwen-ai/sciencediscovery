// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type { ComposerReference } from "@sciencediscovery/schema";

/** Run-local, execution-scoped reference reservations for publication. */
export class ReportReferenceBuffer {
  private references: Array<{ turnId: string; reference: ComposerReference }> = [];
  private claims: Array<{ turnId: string; claimId: string }> = [];

  addReference(turnId: string, reference: ComposerReference): void {
    if (this.references.some(entry => entry.turnId === turnId && entry.reference.id === reference.id
      && entry.reference.version === reference.version && entry.reference.label === reference.label
      && entry.reference.kind === reference.kind && entry.reference.sessionId === reference.sessionId)) return;
    this.references.push({ turnId, reference: structuredClone(reference) });
  }

  addClaim(turnId: string, claimId: string): void {
    if (!this.claims.some(entry => entry.turnId === turnId && entry.claimId === claimId)) this.claims.push({ turnId, claimId });
  }

  snapshot(turnId?: string) {
    const matching = (entry: { turnId: string }): boolean => turnId === undefined || entry.turnId === turnId;
    const selectedRefs = this.references.filter(matching);
    const selectedClaims = this.claims.filter(matching);
    return {
      references: structuredClone(selectedRefs.map(entry => entry.reference)),
      claimIds: selectedClaims.map(entry => entry.claimId),
      commit: () => {
        // A successful publication consumes nothing. Alias reservations are
        // execution-scoped: a revised report published in the same turn (v2
        // after v1) must still resolve the aliases its claim calls booked,
        // otherwise the second declare_artifact reports every alias as
        // unresolved. Failed publications never commit at all.
      },
    };
  }
}
