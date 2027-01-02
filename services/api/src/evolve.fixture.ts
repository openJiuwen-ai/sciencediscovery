import type { EvolveGoal } from "@sciencediscovery/schema";

export function ownedEvolveGoal(): EvolveGoal {
  return { schemaVersion: 2, algorithm: "puct", engine: "stub", baselineProgramCas: "sha256:owned-baseline", frozen: [], modelId: "owned-historical-model", statement: "owned stored evolution evidence", budget: { candidateTimeoutSeconds: 60, expansions: 2, maxCostCents: 500, maxSeconds: 60, maxTokens: 200000, maxTokensPerCall: 16000, workers: 1 }, scorecard: { aggregate: "weighted_sum", confirmedAt: "2026-01-01T00:00:00Z", confirmedBy: "owned-fixture", constraints: [], criteria: [], derivedFrom: { draftRunId: "owned", statement: "owned historical search" }, hash: "sha256:owned-card", schemaVersion: 1, solvedThreshold: 0.999 }, target: { kind: "program", entrypoint: "owned.py", programId: "owned-program" } };
}
