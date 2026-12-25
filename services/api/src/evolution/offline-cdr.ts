import type { EvolveGoal } from "@sciencediscovery/schema";

export const OFFLINE_CDR = "cdr_offline";

export function offlineCdrGoal(): EvolveGoal {
  const statement = "CDR 离线试跑 · 两轮固定样例";
  return {
    algorithm: "cdr", engine: OFFLINE_CDR, statement, schemaVersion: 2,
    baselineProgramCas: "", modelId: "", frozen: [],
    target: { kind: "program", entrypoint: "fixture", programId: OFFLINE_CDR },
    budget: { workers: 2, expansions: 4, candidateTimeoutSeconds: 15, maxSeconds: 60,
      maxCostCents: 0, maxTokens: 0, maxTokensPerCall: 1 },
    scorecard: { schemaVersion: 1, hash: "cdr-offline-v1", aggregate: "weighted_sum",
      criteria: [], constraints: [], solvedThreshold: 1, confirmedAt: new Date().toISOString(),
      confirmedBy: "offline-fixture", derivedFrom: { draftRunId: OFFLINE_CDR, statement } },
  };
}
