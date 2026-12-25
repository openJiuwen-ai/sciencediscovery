// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * Continue a synthetic stub run from its last committed round.
 *
 * Production engines and snapshot runs stay read-only and say why. Retries
 * reuse the request id. An accepted child closes submission for this round.
 * The submit lock is taken before the request id is generated, so a second
 * click cannot start another continue while that identity is still pending.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { EvolveRun } from "@sciencediscovery/schema";

import type { ApiClient } from "../../api/client.js";
import {
  continueEvolveRun,
  getEvolveContinuePlan,
  getEvolveContinueReceipt,
  type EvolveContinuePlan,
  type EvolveContinueResult,
} from "../../api/evolve.js";
import { historyCallCount, historyElapsedMs, queryResearchHistory, type ResearchHistoryQuery } from "../../api/research-history.js";
import { listArtifacts, listArtifactVersions } from "../../api/sessions.js";
import type { ScientificArtifact, ScientificArtifactVersion } from "../../api/types.js";
import { TEXT } from "../../text.js";
import { historyQueryArtifacts } from "../history-query-artifacts.js";
import { requestSessionCitationRecheck, subscribeSessionCitationRecheck } from "../session-citation-recheck.js";

interface Props {
  client: ApiClient;
  onError: (message: string) => void;
  onRunChanged: () => void;
  run: EvolveRun;
}

function localReason(run: EvolveRun): string | undefined {
  if (run.origin === "snapshot") return TEXT.evolve.continueRound.snapshot;
  if (run.goal.engine !== "stub") return TEXT.evolve.continueRound.production;
  return undefined;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Stable continue identity for one parent run and committed round.
 *  Short legal concatenations stay readable. Longer identities hash so the
 *  request id cannot grow past the server limit across chained continues. */
export async function continueRequestId(runId: string, engineRound: number, commitId: string): Promise<string> {
  const legacy = `desktop-${runId}-${commitId}`;
  if (legacy.length <= 128 && REQUEST_ID_PATTERN.test(legacy)) return legacy;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${runId}\n${engineRound}\n${commitId}`),
  );
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `desktop-${hex}`;
}

function roundIdentity(plan: EvolveContinuePlan | undefined): string | undefined {
  if (!plan?.lastRound) return undefined;
  return `${plan.lastRound.engineRound}\n${plan.lastRound.commitId}`;
}

function receiptHasCitations(receipt: EvolveContinueResult | undefined): boolean {
  return Boolean(receipt?.retrieval?.hits.some((hit) => hit.citations.length > 0));
}

function channelSummary(channel: { channel: string; called?: unknown; callCount?: number; status: string }, hits: number): string {
  const text = TEXT.evolve.continueRound;
  const name = channel.channel === "sequence" ? TEXT.researchHistory.sequence : TEXT.researchHistory.structure;
  const label = typeof channel.called === "boolean"
    ? text.channelCalled(name, channel.called ? text.calledYes : text.calledNo, channel.status, hits)
    : text.channelStatus(name, channel.status, hits);
  const count = historyCallCount(channel);
  return count === undefined ? label : `${label} · ${text.channelCallCount(count)}`;
}

function receiptIdentityMatches(
  receipt: EvolveContinueResult | undefined,
  expected: { parentRunId: string; childRunId: string; sessionId: string; requestId?: string },
): boolean {
  if (!receipt?.childRun?.id || !receipt.parentRunId) return false;
  if (receipt.parentRunId !== expected.parentRunId) return false;
  if (receipt.childRun.id !== expected.childRunId) return false;
  if (receipt.childRun.sessionId && receipt.childRun.sessionId !== expected.sessionId) return false;
  if (receipt.childRun.resumedFromRunId && receipt.childRun.resumedFromRunId !== expected.parentRunId) return false;
  return true;
}

function receiptRequestMatches(
  receipt: EvolveContinueResult | undefined,
  expectedRequestId: string | undefined,
): boolean {
  if (!expectedRequestId) return true;
  return Boolean(receipt?.requestId) && receipt!.requestId === expectedRequestId;
}

function receiptIdentityComplete(
  receipt: EvolveContinueResult | undefined,
  expected: { parentRunId: string; childRunId: string; sessionId: string; requestId?: string },
): boolean {
  if (!receiptIdentityMatches(receipt, expected)) return false;
  if (receipt!.childRun.sessionId !== expected.sessionId) return false;
  if (!receiptRequestMatches(receipt, expected.requestId)) return false;
  return true;
}

function withoutCitations(receipt: EvolveContinueResult): EvolveContinueResult {
  if (!receipt.retrieval) return receipt;
  return {
    ...receipt,
    retrieval: {
      ...receipt.retrieval,
      hits: [],
      channels: receipt.retrieval.channels.map((channel) => ({ ...channel, hits: 0 })),
    },
  };
}

export function EvolveContinuePanel({ client, onError, onRunChanged, run }: Props) {
  const [plan, setPlan] = useState<EvolveContinuePlan | undefined>();
  const [result, setResult] = useState<EvolveContinueResult | undefined>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [planFailed, setPlanFailed] = useState(false);
  const [historyStatsStale, setHistoryStatsStale] = useState(false);
  const [reload, setReload] = useState(0);
  const [retrievalEnabled, setRetrievalEnabled] = useState(false);
  const [artifacts, setArtifacts] = useState<ScientificArtifact[]>([]);
  const [versions, setVersions] = useState<ScientificArtifactVersion[]>([]);
  const [artifactId, setArtifactId] = useState("");
  const [versionId, setVersionId] = useState("");
  const [preview, setPreview] = useState<ResearchHistoryQuery | undefined>();
  const [previewFailed, setPreviewFailed] = useState(false);
  const requestId = useRef<string | undefined>(undefined);
  const previewSeq = useRef(0);
  const submitSeq = useRef(0);
  const submitLock = useRef<number | undefined>(undefined);
  const receiptEpoch = useRef(0);
  const postedChildId = useRef<string | undefined>(undefined);
  const postedRequestId = useRef<string | undefined>(undefined);
  const mounted = useRef(true);
  const liveSession = useRef(run.sessionId);
  const liveRun = useRef(run.id);
  const liveArtifact = useRef(artifactId);
  const liveVersion = useRef(versionId);
  liveSession.current = run.sessionId;
  liveRun.current = run.id;
  liveArtifact.current = artifactId;
  liveVersion.current = versionId;
  const livePlanScope = useRef(plan?.researchScopeId);
  const liveRunScope = useRef(run.researchScopeId);
  livePlanScope.current = plan?.researchScopeId;
  liveRunScope.current = run.researchScopeId;
  const planEpoch = useRef(0);
  const shownRun = useRef(run.id);
  const shownSession = useRef(run.sessionId);
  const shownRound = useRef<string | undefined>(undefined);
  const onErrorRef = useRef(onError);
  const onRunChangedRef = useRef(onRunChanged);
  onErrorRef.current = onError;
  onRunChangedRef.current = onRunChanged;
  const blocked = localReason(run);

  const clearPreview = useCallback((): void => {
    previewSeq.current += 1;
    setPreview(undefined);
    setPreviewFailed(false);
  }, []);

  // The same round may have a new owner after a plan refresh.
  // Keep the independent history card separate from these plan controls.
  const previewAvailable = !blocked && !planFailed && Boolean(plan?.canContinue && plan.lastRound);
  useLayoutEffect(() => {
    clearPreview();
    if (!previewAvailable) setRetrievalEnabled(false);
  }, [clearPreview, plan?.researchScopeId, previewAvailable, run.researchScopeId]);

  const previewIsCurrent = (
    seq: number,
    sessionId: string,
    runId: string,
    round: string | undefined,
    artifact: string,
    version: string,
    planScope: string | null | undefined,
    runScope: string | undefined,
  ): boolean => seq === previewSeq.current
    && liveSession.current === sessionId
    && liveRun.current === runId
    && shownRound.current === round
    && liveArtifact.current === artifact
    && liveVersion.current === version
    && livePlanScope.current === planScope
    && liveRunScope.current === runScope;

  const submitIsCurrent = (
    seq: number,
    sessionId: string,
    runId: string,
    round: string | undefined,
  ): boolean => mounted.current
    && seq === submitSeq.current
    && liveSession.current === sessionId
    && liveRun.current === runId
    && shownRound.current === round;

  const invalidateSubmit = (): void => {
    submitSeq.current += 1;
    submitLock.current = undefined;
    setBusy(false);
  };

  const clearStaleCitations = useCallback((): void => {
    clearPreview();
    setHistoryStatsStale(true);
    setResult((current) => {
      if (!current?.retrieval) return current;
      return {
        ...current,
        retrieval: {
          ...current.retrieval,
          hits: [],
          channels: current.retrieval.channels.map((channel) => ({ ...channel, hits: 0 })),
        },
      };
    });
  }, [clearPreview]);

  useEffect(() => subscribeSessionCitationRecheck((sessionId) => {
    if (sessionId !== liveSession.current || !mounted.current) return;
    receiptEpoch.current += 1;
    clearStaleCitations();
    setReload((value) => value + 1);
  }), [clearStaleCitations]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      previewSeq.current += 1;
      submitSeq.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!retrievalEnabled || blocked || typeof client.request !== "function") {
      setArtifacts([]);
      setVersions([]);
      setArtifactId("");
      setVersionId("");
      clearPreview();
      return;
    }
    let cancelled = false;
    void listArtifacts(client, run.sessionId).then((listed) => {
      if (cancelled) return;
      const next = historyQueryArtifacts(listed);
      setArtifacts(next);
      setArtifactId(next[0]?.id ?? "");
    }).catch(() => {
      if (!cancelled) setArtifacts([]);
    });
    return () => { cancelled = true; };
  }, [blocked, clearPreview, client, retrievalEnabled, run.sessionId]);

  useEffect(() => {
    setVersions([]);
    setVersionId("");
    clearPreview();
    if (!retrievalEnabled || !artifactId) return;
    let cancelled = false;
    const requestedArtifact = artifactId;
    void listArtifactVersions(client, run.sessionId, artifactId).then((next) => {
      if (cancelled || liveArtifact.current !== requestedArtifact) return;
      const owned = next.filter((version) => version.artifactId === requestedArtifact);
      setVersions(owned);
      setVersionId(owned[owned.length - 1]?.id ?? "");
    }).catch(() => {
      if (cancelled || liveArtifact.current !== requestedArtifact) return;
      setVersions([]);
      setVersionId("");
    });
    return () => { cancelled = true; };
  }, [artifactId, clearPreview, client, retrievalEnabled, run.sessionId]);

  useEffect(() => {
    const epoch = ++planEpoch.current;
    if (shownRun.current !== run.id || shownSession.current !== run.sessionId) {
      shownRun.current = run.id;
      shownSession.current = run.sessionId;
      shownRound.current = undefined;
      requestId.current = undefined;
      postedChildId.current = undefined;
      postedRequestId.current = undefined;
      receiptEpoch.current += 1;
      setPlan(undefined);
      setResult(undefined);
      setHistoryStatsStale(false);
      setFailed(false);
      setPlanFailed(false);
      clearPreview();
      invalidateSubmit();
    }
    if (blocked || typeof client.request !== "function") {
      setRefreshing(false);
      invalidateSubmit();
      return;
    }
    // A progress update must not submit the plan from the previous read.
    setRefreshing(true);
    setPlanFailed(false);
    let cancelled = false;
    void getEvolveContinuePlan(client, run.id).then(async (next) => {
      if (cancelled || epoch !== planEpoch.current) return;
      const nextRound = roundIdentity(next);
      if (shownRound.current !== nextRound) {
        requestId.current = undefined;
        setFailed(false);
        if (shownRound.current !== undefined) {
          postedChildId.current = undefined;
          postedRequestId.current = undefined;
          receiptEpoch.current += 1;
          setResult(undefined);
          setHistoryStatsStale(false);
          clearPreview();
          invalidateSubmit();
        }
      }
      shownRound.current = nextRound;
      setPlan(next);
      setPlanFailed(false);
      setRefreshing(false);
      if (!run.resumedFromRunId && !postedChildId.current) return;
      const readEpoch = receiptEpoch.current;
      const receiptTarget = postedChildId.current ?? run.id;
      const expected = postedChildId.current
        ? {
          parentRunId: run.id,
          childRunId: postedChildId.current,
          sessionId: run.sessionId,
          requestId: postedRequestId.current ?? requestId.current,
        }
        : {
          parentRunId: run.resumedFromRunId!,
          childRunId: run.id,
          sessionId: run.sessionId,
        };
      try {
        const receipt = await getEvolveContinueReceipt(client, receiptTarget);
        if (cancelled || epoch !== planEpoch.current || readEpoch !== receiptEpoch.current) return;
        if (!receiptIdentityComplete(receipt, expected)) {
          if (receiptIdentityMatches(receipt, expected) && !receiptHasCitations(receipt) && receiptRequestMatches(receipt, expected.requestId)) {
            setHistoryStatsStale(false);
            setResult(receipt);
            return;
          }
          if (!postedChildId.current) {
            setResult(undefined);
            setHistoryStatsStale(false);
            clearPreview();
            return;
          }
          clearStaleCitations();
          return;
        }
        setHistoryStatsStale(false);
        setResult(receipt);
      } catch {
        if (cancelled || epoch !== planEpoch.current || readEpoch !== receiptEpoch.current) return;
        clearStaleCitations();
      }
    }).catch((reason: unknown) => {
      if (cancelled || epoch !== planEpoch.current) return;
      setRefreshing(false);
      setPlanFailed(true);
      clearStaleCitations();
      onErrorRef.current(reason instanceof Error ? reason.message : String(reason));
    });
    return () => { cancelled = true; };
  }, [blocked, clearPreview, clearStaleCitations, client, reload, run.id, run.lastSeq, run.sessionId, run.status]);

  const previewEvidence = useCallback(async (): Promise<void> => {
    if (!previewAvailable || refreshing || !retrievalEnabled || !versionId || !versions.some((version) => version.id === versionId && version.artifactId === artifactId)) {
      return;
    }
    const seq = ++previewSeq.current;
    const requestedSession = run.sessionId;
    const requestedRun = run.id;
    const requestedRound = shownRound.current;
    const requestedArtifact = artifactId;
    const requestedVersion = versionId;
    const requestedPlanScope = plan?.researchScopeId;
    const requestedRunScope = run.researchScopeId;
    setPreview(undefined);
    setPreviewFailed(false);
    try {
      const next = await queryResearchHistory(client, run.sessionId, {
        object: { versionId },
        channels: ["sequence", "structure"],
      });
      if (!previewIsCurrent(seq, requestedSession, requestedRun, requestedRound, requestedArtifact, requestedVersion, requestedPlanScope, requestedRunScope)) {
        return;
      }
      // Bind the preview to the queried version and the known plan/task scope.
      // Hits may still cite another historical version.
      if (next?.object?.versionId !== requestedVersion
        || typeof next.scopeId !== "string" || !next.scopeId.trim()
        || (plan?.researchScopeId != null && next.scopeId !== plan.researchScopeId)
        || (run.researchScopeId != null && next.scopeId !== run.researchScopeId)) {
        setPreviewFailed(true);
        return;
      }
      setPreview(next);
    } catch (reason: unknown) {
      if (!previewIsCurrent(seq, requestedSession, requestedRun, requestedRound, requestedArtifact, requestedVersion, requestedPlanScope, requestedRunScope)) {
        return;
      }
      setPreviewFailed(true);
      onErrorRef.current(reason instanceof Error ? reason.message : String(reason));
    }
  }, [artifactId, client, plan?.researchScopeId, previewAvailable, refreshing, retrievalEnabled, run.id, run.researchScopeId, run.sessionId, versionId, versions]);

  const submit = useCallback(async (): Promise<void> => {
    // Only a successful POST sets this ref. Reading a parent's receipt on a
    // resumed run must not prevent that run from submitting its own round.
    if (postedChildId.current) return;
    if (submitLock.current !== undefined || busy || refreshing || planFailed || !plan?.canContinue || !plan.lastRound) return;
    const seq = submitSeq.current;
    const round = roundIdentity(plan);
    if (!submitIsCurrent(seq, run.sessionId, run.id, round)) return;
    submitLock.current = seq;
    setBusy(true);
    const requestedSession = run.sessionId;
    const requestedRun = run.id;
    const engineRound = plan.lastRound.engineRound;
    const commitId = plan.lastRound.commitId;
    const items = plan.nextItems ?? plan.lastRound.items;
    const retrievalObject = retrievalEnabled && versionId && versions.some((version) => version.id === versionId && version.artifactId === artifactId)
      ? { versionId }
      : undefined;
    try {
      if (!requestId.current) {
        let generated: string;
        try {
          generated = await continueRequestId(requestedRun, engineRound, commitId);
        } catch (reason: unknown) {
          if (!submitIsCurrent(seq, requestedSession, requestedRun, round)) return;
          setFailed(true);
          onErrorRef.current(reason instanceof Error ? reason.message : String(reason));
          return;
        }
        if (!submitIsCurrent(seq, requestedSession, requestedRun, round)) return;
        if (!requestId.current) requestId.current = generated;
      }
      if (!submitIsCurrent(seq, requestedSession, requestedRun, round) || !requestId.current) return;
      const startedReceiptEpoch = receiptEpoch.current;
      const next = await continueEvolveRun(client, requestedRun, {
        requestId: requestId.current,
        sessionId: requestedSession,
        engineRound,
        commitId,
        items,
        retrievalEnabled,
        ...(retrievalObject ? { retrievalObject } : {}),
      });
      if (!submitIsCurrent(seq, requestedSession, requestedRun, round)) return;
      const expected = {
        parentRunId: requestedRun,
        childRunId: next.childRun?.id ?? "",
        sessionId: requestedSession,
        requestId: requestId.current,
      };
      if (!receiptIdentityMatches(next, expected) || next.childRun.id === requestedRun
        || (next.requestId !== undefined && next.requestId !== expected.requestId)
        || (next.parentEngineRound !== undefined && next.parentEngineRound !== engineRound)
        || (next.parentCommitId !== undefined && next.parentCommitId !== commitId)) {
        setFailed(true);
        onErrorRef.current(TEXT.evolve.continueRound.failed);
        return;
      }
      postedChildId.current = next.childRun.id;
      postedRequestId.current = requestId.current;
      const recheckedDuringSubmit = receiptEpoch.current !== startedReceiptEpoch;
      receiptEpoch.current += 1;
      const accepted =
        receiptIdentityComplete(next, expected) || (!receiptHasCitations(next) && receiptRequestMatches(next, expected.requestId))
          ? next
          : withoutCitations(next);
      // A recheck that started before the child id existed cannot trust the
      // POST body. Keep the legal child and execution facts, hide citations,
      // then re-read the child receipt. POST stats stay unverified until that
      // child GET succeeds, including when the POST identity is incomplete.
      const statsUnverified = recheckedDuringSubmit || accepted !== next;
      setHistoryStatsStale(statsUnverified);
      setResult(recheckedDuringSubmit ? withoutCitations(accepted) : accepted);
      // A continue receipt re-verifies evidence. Drop the earlier preview and
      // any in-flight preview so only the receipt rows remain on screen.
      clearPreview();
      setFailed(false);
      onRunChangedRef.current();
      if (!recheckedDuringSubmit) return;
      const readEpoch = receiptEpoch.current;
      try {
        const receipt = await getEvolveContinueReceipt(client, next.childRun.id);
        if (!submitIsCurrent(seq, requestedSession, requestedRun, round) || readEpoch !== receiptEpoch.current) return;
        if (!receiptIdentityComplete(receipt, expected)) {
          if (receiptIdentityMatches(receipt, expected) && !receiptHasCitations(receipt) && receiptRequestMatches(receipt, expected.requestId)) {
            setHistoryStatsStale(false);
            setResult(receipt);
            return;
          }
          clearStaleCitations();
          return;
        }
        setHistoryStatsStale(false);
        setResult(receipt);
      } catch {
        if (!submitIsCurrent(seq, requestedSession, requestedRun, round) || readEpoch !== receiptEpoch.current) return;
        clearStaleCitations();
      }
    } catch (reason: unknown) {
      if (!submitIsCurrent(seq, requestedSession, requestedRun, round)) return;
      setFailed(true);
      onErrorRef.current(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (submitLock.current === seq) {
        submitLock.current = undefined;
        if (submitIsCurrent(seq, requestedSession, requestedRun, round)) setBusy(false);
      }
    }
  }, [artifactId, busy, clearPreview, client, plan, planFailed, refreshing, retrievalEnabled, run.id, run.sessionId, versionId, versions]);

  const reason = blocked
    ?? (plan && !plan.canContinue ? (plan.reason ?? TEXT.evolve.continueRound.noRound) : undefined);
  const alreadyContinued = result?.parentRunId === run.id;
  const previewElapsedMs = historyElapsedMs(preview?.elapsedMs);
  const receiptElapsedMs = historyElapsedMs(result?.retrieval?.elapsedMs);
  const receiptStatsCurrent = !historyStatsStale;

  return (
    <section className="evolve-section evolve-continue">
      <h3 className="evolve-section-title">{TEXT.evolve.continueRound.title}</h3>
      <p className="evolve-continue-hint">{TEXT.evolve.continueRound.hint}</p>
      {run.resumedFromRunId ? <p>{TEXT.evolve.continueRound.parent(run.resumedFromRunId)}</p> : null}
      {reason ? <p className="evolve-continue-reason">{reason}</p> : null}
      {!reason && plan?.canContinue && plan.lastRound ? (
        <p className="evolve-continue-hint">{TEXT.evolve.continueRound.nextSource(
          plan.lastRound.items.map((item) => item.itemId).join(", ") || TEXT.evolve.continueRound.none,
          (plan.nextItems ?? []).filter((item) =>
            !plan.lastRound!.items.some((prior) => prior.itemId === item.itemId),
          ).map((item) => item.itemId).join(", ") || TEXT.evolve.continueRound.none,
        )}</p>
      ) : null}
      {planFailed ? (
        <>
          <p className="evolve-continue-reason">{TEXT.evolve.continueRound.readFailed}</p>
          <button className="evolve-continue-button" onClick={() => setReload((value) => value + 1)} type="button">
            {TEXT.evolve.continueRound.reload}
          </button>
        </>
      ) : null}
      {previewAvailable ? (
        <label className="evolve-continue-hint">
          <input
            checked={retrievalEnabled}
            disabled={refreshing}
            onChange={(event) => {
              setRetrievalEnabled(event.target.checked);
              if (!event.target.checked) clearPreview();
            }}
            type="checkbox"
          />
          {TEXT.evolve.continueRound.retrieval}
        </label>
      ) : null}
      {previewAvailable && retrievalEnabled && artifacts.length ? (
        <label className="evolve-continue-hint">
          {TEXT.evolve.continueRound.retrievalObject}
          <select value={artifactId} onChange={(event) => {
            if (event.target.value === artifactId) return;
            setVersions([]);
            setVersionId("");
            clearPreview();
            setArtifactId(event.target.value);
          }}>
            {artifacts.map((artifact) => (
              <option key={artifact.id} value={artifact.id}>{artifact.logicalName ?? artifact.id}</option>
            ))}
          </select>
          <select value={versionId} onChange={(event) => {
            clearPreview();
            setVersionId(event.target.value);
          }}>
            {versions.map((version) => (
              <option key={version.id} value={version.id}>{version.id}</option>
            ))}
          </select>
        </label>
      ) : null}
      {previewAvailable && retrievalEnabled && versionId ? (
        <button className="evolve-continue-button" disabled={refreshing} onClick={() => void previewEvidence()} type="button">
          {TEXT.evolve.continueRound.preview}
        </button>
      ) : null}
      {previewFailed ? <p className="evolve-continue-reason">{TEXT.evolve.continueRound.previewFailed}</p> : null}
      {preview ? (
        <div className="evolve-continue-preview">
          <p>{preview.nativeVerified ? TEXT.evolve.continueRound.retrievalNativeVerified : TEXT.evolve.continueRound.retrievalNative}</p>
          {previewElapsedMs !== undefined ? <p>{TEXT.evolve.continueRound.retrievalElapsed(previewElapsedMs)}</p> : null}
          {preview.channels.map((channel) => (
            <p key={channel.channel}>
              {channelSummary(channel, channel.hits.length)}
              {channel.reason ? ` ${channel.reason}` : ""}
            </p>
          ))}
          {preview.hits.map((hit) => (
            <p className="evolve-continue-id" key={hit.caseId}>
              {hit.caseId}
              {hit.channels.map((channel) => ` ${channel.basis.metric} ${channel.basis.value} ${channel.basis.unit}`).join("")}
              {hit.citations.map((citation) => ` ${citation.name} ${citation.version} ${citation.sha256}`).join("")}
            </p>
          ))}
        </div>
      ) : null}
      {!refreshing && !planFailed && !reason && plan?.canContinue ? (
        <button
          className="evolve-continue-button"
          disabled={busy || alreadyContinued}
          onClick={() => void submit()}
          type="button"
        >
          {busy ? TEXT.evolve.continueRound.continuing : TEXT.evolve.continueRound.continue}
        </button>
      ) : null}
      {!refreshing && !planFailed && failed && !alreadyContinued ? (
        <>
          <p className="evolve-continue-reason">{TEXT.evolve.continueRound.failed}</p>
          <button className="evolve-continue-button" disabled={busy} onClick={() => void submit()} type="button">
            {TEXT.evolve.continueRound.retry}
          </button>
        </>
      ) : null}
      <button
        className="evolve-continue-button"
        onClick={() => requestSessionCitationRecheck(run.sessionId)}
        type="button"
      >
        {TEXT.evolve.continueRound.recheckCitations}
      </button>
      {result ? (
        <div className="evolve-continue-result">
          <p>{TEXT.evolve.continueRound.parent(result.parentRunId)}</p>
          <p>{TEXT.evolve.continueRound.child(result.childRun.id)}</p>
          <p>{TEXT.evolve.continueRound.reused(result.reused.join(", ") || TEXT.evolve.continueRound.none)}</p>
          <p>{TEXT.evolve.continueRound.recomputed(result.recomputed.join(", ") || TEXT.evolve.continueRound.none)}</p>
          {result.retrieval ? (
            <div className="evolve-continue-retrieval">
              <p>{result.retrieval.nativeVerified ? TEXT.evolve.continueRound.retrievalNativeVerified : TEXT.evolve.continueRound.retrievalNative}</p>
              {receiptStatsCurrent && result.retrieval.enabled === false ? <p>{TEXT.evolve.continueRound.retrievalOff}</p> : null}
              {receiptStatsCurrent && receiptElapsedMs !== undefined ? (
                <p>{TEXT.evolve.continueRound.retrievalElapsed(receiptElapsedMs)}</p>
              ) : null}
              {receiptStatsCurrent && result.retrieval.reason ? <p>{result.retrieval.reason}</p> : null}
              {receiptStatsCurrent ? result.retrieval.channels.map((channel) => (
                <p key={channel.channel}>
                  {channelSummary(channel, channel.hits)}
                  {channel.reason ? ` ${channel.reason}` : ""}
                </p>
              )) : null}
              {receiptStatsCurrent ? result.retrieval.hits.map((hit) => (
                <p className="evolve-continue-id" key={hit.caseId}>
                  {hit.caseId}
                  {hit.channels.map((channel) => ` ${channel.basis.metric} ${channel.basis.value} ${channel.basis.unit}`).join("")}
                  {hit.citations.map((citation) => ` ${citation.name} ${citation.version} ${citation.sha256}`).join("")}
                </p>
              )) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
