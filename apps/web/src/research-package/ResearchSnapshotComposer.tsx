// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import type { ResearchSnapshot } from "@sciencediscovery/schema";
import type { ApiClient } from "../api.js";
import { ContinueResearchButton } from "./ContinueResearchButton.js";
import { DegradedEvidenceNotice } from "./DegradedEvidenceNotice.js";
import { useLocale } from "../i18n/index.js";

/**
 * The composer of a read-only imported session.
 *
 * `session.researchSnapshot` is server state. A copy whose package declared
 * immutable evidence it did not carry stays continuable, but the sentence this
 * composer used to print ("… are preserved as imported") asserts the opposite
 * of that, so a degraded snapshot suppresses it and names what is missing
 * instead (#1532, web half).
 */
export function ResearchSnapshotComposer({ client, snapshot, sessionId, onCreated }: {
  client: ApiClient;
  snapshot?: ResearchSnapshot;
  sessionId: string;
  onCreated: (sessionIds: string[], entrySessionId: string) => Promise<void>;
}) {
  const { t } = useLocale();
  const degraded = snapshot?.continuationDowngraded === true;
  const missing = degraded ? snapshot?.missingImmutableEvidence ?? [] : [];
  // The failed/importing sentences say nothing about the imported content, so
  // they stay; only the ready sentence must give way to the degraded statement.
  const stateSentence = snapshot?.state === "failed" ? t("researchPackage.snapshotFailed")
    : snapshot?.state === "importing" ? t("researchPackage.snapshotImporting")
      : degraded ? undefined : t("researchPackage.snapshotReady");
  return <div className="research-snapshot-composer" aria-label={t("researchPackage.snapshotAria")}>
    <strong>{t("researchPackage.snapshotReadonly")}</strong>
    <ContinueResearchButton client={client} disabled={!snapshot?.continuationAvailable || snapshot?.state !== "ready"} key={sessionId} onCreated={onCreated} sessionId={sessionId} />
    {stateSentence ? <p>{stateSentence}</p> : null}
    <DegradedEvidenceNotice continuationAvailable={snapshot?.continuationAvailable === true} items={missing} />
    {(snapshot?.sessionIds.length ?? 0) > 1 ? <p>{t("researchPackage.snapshotRelated", { count: snapshot?.sessionIds.length ?? 0 })}</p> : null}
    {snapshot?.historyLimited ? <p>{t("researchPackage.snapshotHistoryLimited")}</p> : null}
    {snapshot?.state === "ready" && !snapshot.continuationAvailable ? <p>{t("researchPackage.snapshotNoContinuation")}</p> : null}
  </div>;
}
