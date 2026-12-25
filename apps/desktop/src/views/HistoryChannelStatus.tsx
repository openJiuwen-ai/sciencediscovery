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
 * Sequence and structure history channels for the Session being viewed.
 *
 * A closed or unavailable channel is shown as degradation. Native retrieval
 * that has not been verified is never labelled as passed. Query hits are
 * shown only after the server has verified them; unverified hits stay
 * uncitable. Status, version lists and queries keep separate request
 * identities so one refresh cannot cancel another.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import type { ApiClient } from "../api/client.js";
import {
  historyCallCount,
  historyElapsedMs,
  mergeHistoryHits,
  queryResearchHistory,
  readResearchHistoryStatus,
  type HistoryChannelQueryResult,
  type HistoryChannelState,
  type HistoryVerifiedHit,
  type ResearchHistoryQuery,
  type ResearchHistoryStatus,
} from "../api/research-history.js";
import { listArtifacts, listArtifactVersions } from "../api/sessions.js";
import type { ScientificArtifact, ScientificArtifactVersion } from "../api/types.js";
import { TEXT } from "../text.js";
import { readMemoryMetadata } from "./memory-metadata.js";
import { historyQueryArtifacts } from "./history-query-artifacts.js";
import { requestSessionCitationRecheck } from "./session-citation-recheck.js";

interface Props {
  client: ApiClient;
  sessionId: string;
}

export function historyChannelLabel(channel: HistoryChannelState): string {
  const text = TEXT.researchHistory;
  const name = channel.channel === "sequence" ? text.sequence : text.structure;
  if (channel.status === "unavailable") return text.unavailable(name, channel.reason ?? text.unverified);
  if (channel.status === "closed") return text.closed(name, channel.reason ?? text.unverified);
  if (channel.status === "empty") return text.empty(name);
  return text.hits(name);
}

function historyQueryChannelLabel(channel: HistoryChannelQueryResult): string {
  let label = historyChannelLabel(channel);
  const text = TEXT.evolve.continueRound;
  if (typeof channel.called === "boolean") label += ` · ${channel.called ? text.calledYes : text.calledNo}`;
  const count = historyCallCount(channel);
  return count === undefined ? label : `${label} · ${text.channelCallCount(count)}`;
}

export function HistoryChannelStatus({ client, sessionId }: Props) {
  const [status, setStatus] = useState<ResearchHistoryStatus | undefined>();
  const [failed, setFailed] = useState(false);
  const [checking, setChecking] = useState(false);
  const activeRecheck = useRef<(() => Promise<void>) | null>(null);
  // A changed client can present the same session ID. Until its own list
  // arrives, no version request may use the previous selection.
  const [listing, setListing] = useState<Props & { items: ScientificArtifact[]; failed?: boolean }>();
  const ownsList = listing?.client === client && listing.sessionId === sessionId;
  const artifacts = ownsList ? listing.items : [];
  const [versions, setVersions] = useState<ScientificArtifactVersion[]>([]);
  const [selectedId, setArtifactId] = useState("");
  const artifactId = ownsList ? selectedId : "";
  const [versionId, setVersionId] = useState("");
  const [versionState, setVersionState] = useState<"loading" | "ready" | "failed">("loading");
  const [versionAttempt, setVersionAttempt] = useState(0);
  const versionsReady = versionState === "ready" && versions.length > 0;
  const retryLoad = useRef<(() => void) | null>(null);
  const [query, setQuery] = useState<ResearchHistoryQuery | undefined>();
  const [queryFailed, setQueryFailed] = useState(false);
  const [querying, setQuerying] = useState(false);
  // Only the currently committed selection can start a read. Clear the
  // callback synchronously so a second click cannot dispatch before React
  // disables the button, or after the card is gone.
  const activeQuery = useRef<(() => Promise<void>) | null>(null);
  // A client can ignore AbortSignal, so keep checking request identities.
  const statusRead = useRef<AbortController | null>(null);
  const fileRead = useRef<AbortController | null>(null);
  const versionRead = useRef<AbortController | null>(null);
  const queryRead = useRef<AbortController | null>(null);
  const statusSeq = useRef(0);
  const artifactSeq = useRef(0);
  const versionSeq = useRef(0);
  const querySeq = useRef(0);
  const liveSession = useRef(sessionId);
  const liveArtifact = useRef(artifactId);
  const liveVersion = useRef(versionId);
  liveSession.current = sessionId;
  liveArtifact.current = artifactId;
  liveVersion.current = versionId;

  const clearQuery = useCallback((): void => {
    activeQuery.current = null;
    querySeq.current += 1;
    queryRead.current?.abort();
    setQuery(undefined);
    setQueryFailed(false);
    setQuerying(false);
  }, []);

  const read = useCallback(async (): Promise<void> => {
    const seq = ++statusSeq.current;
    statusRead.current?.abort();
    const controller = new AbortController();
    statusRead.current = controller;
    const current = (): boolean => seq === statusSeq.current && liveSession.current === sessionId && !controller.signal.aborted;
    try {
      const next = await readMemoryMetadata(controller.signal,
        signal => readResearchHistoryStatus(client, sessionId, signal), { retryStartup: true });
      if (!current()) return;
      setStatus(next);
      setFailed(false);
    } catch {
      if (!current()) return;
      setStatus(undefined);
      setFailed(true);
    } finally {
      if (current()) setChecking(false);
    }
  }, [client, sessionId]);

  const loadArtifacts = useCallback(async (): Promise<void> => {
    const seq = ++artifactSeq.current;
    fileRead.current?.abort();
    const controller = new AbortController();
    fileRead.current = controller;
    const current = (): boolean => seq === artifactSeq.current && liveSession.current === sessionId && !controller.signal.aborted;
    try {
      const next = historyQueryArtifacts(await readMemoryMetadata(controller.signal,
        signal => listArtifacts(client, sessionId, signal), { retryStartup: true }));
      if (!current()) return;
      setListing({ client, sessionId, items: next });
      const first = next[0];
      setArtifactId(first?.id ?? "");
    } catch {
      if (!current()) return;
      setListing({ client, sessionId, items: [], failed: true });
      setArtifactId("");
    }
  }, [client, sessionId]);

  useLayoutEffect(() => {
    statusSeq.current += 1;
    artifactSeq.current += 1;
    versionSeq.current += 1;
    querySeq.current += 1;
    setStatus(undefined);
    setListing(undefined);
    setChecking(false);
    setFailed(false);
    setQuery(undefined);
    setQueryFailed(false);
    setQuerying(false);
    setVersions([]);
    setArtifactId("");
    setVersionId("");
    setVersionState("loading");
    void read();
    void loadArtifacts();
    return () => {
      statusSeq.current += 1;
      artifactSeq.current += 1;
      versionSeq.current += 1;
      querySeq.current += 1;
      statusRead.current?.abort();
      fileRead.current?.abort();
      versionRead.current?.abort();
      queryRead.current?.abort();
    };
  }, [loadArtifacts, read, sessionId]);

  useEffect(() => {
    // A new list can contain the same file with different versions.
    clearQuery();
    setVersions([]);
    setVersionId("");
    setVersionState("loading");
    if (!artifactId) return;
    const seq = ++versionSeq.current;
    const requestedArtifact = artifactId;
    const controller = new AbortController();
    versionRead.current = controller;
    void readMemoryMetadata(controller.signal, signal =>
      listArtifactVersions(client, sessionId, artifactId, signal)).then((next) => {
      if (controller.signal.aborted || seq !== versionSeq.current || liveSession.current !== sessionId || liveArtifact.current !== requestedArtifact) {
        return;
      }
      const owned = next.filter((version) => version.artifactId === requestedArtifact && version.id);
      if (next.length && !owned.length) throw new Error("No version belongs to this file");
      setVersions(owned);
      setVersionId(owned[owned.length - 1]?.id ?? "");
      setVersionState("ready");
    }).catch(() => {
      if (controller.signal.aborted || seq !== versionSeq.current || liveSession.current !== sessionId || liveArtifact.current !== requestedArtifact) {
        return;
      }
      setVersions([]);
      setVersionId("");
      setVersionState("failed");
      clearQuery();
    });
    return () => controller.abort();
  }, [artifactId, clearQuery, client, listing, sessionId, versionAttempt]);

  const listFailed = ownsList && (listing.failed || (Boolean(artifactId) && versionState === "failed"));
  // A local list retry must not revoke a receipt or run a history query.
  const retryListing = useCallback(function retry(): void {
    if (retryLoad.current !== retry) return;
    retryLoad.current = null;
    if (listing?.failed) {
      setListing(undefined);
      void loadArtifacts();
    } else if (artifactId) {
      setVersionState("loading");
      setVersionAttempt(n => n + 1);
    }
  }, [artifactId, listing, loadArtifacts, versionAttempt]);

  const canQuery = Boolean(status?.scopeId) && !checking && !failed && versionsReady && Boolean(versionId);
  const runQuery = useCallback(async function submit(): Promise<void> {
    if (activeQuery.current !== submit || !status?.scopeId) return;
    const selected = versions.find((version) => version.id === versionId);
    if (!versionsReady || !versionId || !selected || selected.artifactId !== artifactId) return;
    activeQuery.current = null;
    const seq = ++querySeq.current;
    const controller = new AbortController();
    queryRead.current = controller;
    const requestedSession = sessionId;
    const requestedArtifact = artifactId;
    const requestedVersion = versionId;
    setQuery(undefined);
    setQueryFailed(false);
    setQuerying(true);
    try {
      const next = await queryResearchHistory(client, sessionId, {
        object: { versionId },
        channels: ["sequence", "structure"],
      }, controller.signal);
      if (seq !== querySeq.current
        || liveSession.current !== requestedSession
        || liveArtifact.current !== requestedArtifact
        || liveVersion.current !== requestedVersion) {
        return;
      }
      // Bind the response to the query object. A returned hit may itself
      // refer to another file, so its citations are not the query identity.
      if (next.scopeId !== status.scopeId || next.object?.versionId !== requestedVersion) {
        setQueryFailed(true);
        return;
      }
      setQuery({ ...next, hits: mergeHistoryHits(next.hits) });
      setQueryFailed(false);
    } catch {
      if (seq !== querySeq.current
        || liveSession.current !== requestedSession
        || liveArtifact.current !== requestedArtifact
        || liveVersion.current !== requestedVersion) {
        return;
      }
      setQuery(undefined);
      setQueryFailed(true);
    } finally {
      if (seq === querySeq.current && liveSession.current === requestedSession) setQuerying(false);
    }
  }, [artifactId, client, sessionId, status, versionId, versions, versionsReady]);

  useLayoutEffect(() => {
    retryLoad.current = listFailed && !checking ? retryListing : null;
    activeQuery.current = canQuery && !querying ? runQuery : null;
    activeRecheck.current = !checking && (status || failed) ? read : null;
    return () => {
      activeQuery.current = null;
      activeRecheck.current = null;
      retryLoad.current = null;
    };
  });

  if (!status && !failed) return null;

  const hits: HistoryVerifiedHit[] = query?.hits ?? [];
  const elapsedMs = historyElapsedMs(query?.elapsedMs);
  const rejected = query?.channels.reduce((sum, channel) => sum + channel.rejected, 0) ?? 0;

  return (
    <section className="history-channel-status" aria-live="polite" aria-busy={checking}>
      <div className="history-channel-heading">
        <span>{TEXT.researchHistory.title}</span>
        {status ? <span className="history-channel-scope">{TEXT.researchHistory.scope(status.scopeId)}</span> : null}
      </div>
      <p className={failed || !status?.nativeVerified ? "history-channel-line is-degraded" : "history-channel-line"}>
        {failed
          ? TEXT.researchHistory.readFailed
          : status?.nativeVerified
            ? TEXT.researchHistory.nativeVerified
            : TEXT.researchHistory.nativeUnverified}
      </p>
      {status ? (
        <ul className="history-channel-list">
          {status.channels.map((channel) => (
            <li key={channel.channel} className={channel.status === "unavailable" || channel.status === "closed" ? "is-down" : undefined}>
              {historyChannelLabel(channel)}
            </li>
          ))}
        </ul>
      ) : null}
      <button
        className="history-channel-retry"
        disabled={checking}
        onClick={() => {
          if (activeRecheck.current !== read) return;
          activeRecheck.current = null;
          retryLoad.current = null;
          setChecking(true);
          clearQuery();
          // Invalidate both the displayed choice and any earlier version
          // response before requesting a fresh list for this session.
          versionSeq.current += 1;
          versionRead.current?.abort();
          setListing(undefined);
          setVersionState("loading");
          setVersionId("");
          setVersions([]);
          requestSessionCitationRecheck(sessionId);
          void read();
          void loadArtifacts();
        }}
        type="button"
      >
        {TEXT.researchHistory.retry}
      </button>
      <p className="history-channel-line">{TEXT.researchHistory.retryHint}</p>

      <div className="history-query">
        <div className="history-channel-heading">
          <span>{TEXT.researchHistory.queryTitle}</span>
        </div>
        <p className="history-channel-line is-degraded">{TEXT.researchHistory.queryHint}</p>
        {!ownsList ? (
          <p className="history-channel-line">{TEXT.researchHistory.loadingArtifacts}</p>
        ) : listing.failed ? (
          <p className="history-channel-line is-degraded">{TEXT.researchHistory.artifactsFailed}</p>
        ) : artifacts.length === 0 ? (
          <p className="history-channel-line">{TEXT.researchHistory.noArtifact}</p>
        ) : (
          <div className="history-query-controls">
            <label>
              {TEXT.researchHistory.artifact}
              <select
                onChange={(event) => {
                  if (event.target.value === artifactId) return;
                  clearQuery();
                  setVersions([]);
                  setVersionId("");
                  setVersionState("loading");
                  setArtifactId(event.target.value);
                }}
                value={artifactId}
              >
                {artifacts.map((artifact) => (
                  <option key={artifact.id} value={artifact.id}>{artifact.name}</option>
                ))}
              </select>
            </label>
            <label>
              {TEXT.researchHistory.version}
              <select
                disabled={!versionsReady}
                onChange={(event) => {
                  clearQuery();
                  setVersionId(event.target.value);
                }}
                value={versionId}
              >
                {versions.map((version) => (
                  <option key={version.id} value={version.id}>{String(version.version)}</option>
                ))}
              </select>
            </label>
            <button
              className="history-channel-retry"
              disabled={!canQuery || querying}
              onClick={() => void runQuery()}
              type="button"
            >
              {querying ? TEXT.researchHistory.querying : TEXT.researchHistory.query}
            </button>
          </div>
        )}
        {artifactId && !versionsReady ? (
          <p className={versionState === "failed" ? "history-channel-line is-degraded" : "history-channel-line"}>
            {versionState === "failed" ? TEXT.researchHistory.versionsFailed
              : versionState === "loading" ? TEXT.researchHistory.loadingVersions : TEXT.researchHistory.noVersions}
          </p>
        ) : null}
        {listFailed ? (
          <button className="history-channel-retry" disabled={checking} onClick={retryListing} type="button">
            {TEXT.researchHistory.retryLoading}
          </button>
        ) : null}
        {queryFailed ? (
          <p className="history-channel-line is-degraded">{TEXT.researchHistory.queryFailed}</p>
        ) : null}
        {queryFailed ? (
          <button className="history-channel-retry" disabled={!canQuery || querying} onClick={() => void runQuery()} type="button">
            {TEXT.researchHistory.queryRetry}
          </button>
        ) : null}
        {query ? (
          <>
            {elapsedMs !== undefined ? (
              <p className="history-channel-line">{TEXT.evolve.continueRound.retrievalElapsed(elapsedMs)}</p>
            ) : null}
            <ul className="history-channel-list">
              {query.channels.map((channel) => (
                <li key={channel.channel} className={channel.status === "unavailable" || channel.status === "closed" ? "is-down" : undefined}>
                  {historyQueryChannelLabel(channel)}
                </li>
              ))}
            </ul>
            {rejected > 0 ? (
              <p className="history-channel-line">{TEXT.researchHistory.rejected(rejected)}</p>
            ) : null}
            {hits.length === 0 ? (
              <p className="history-channel-line">{TEXT.researchHistory.noHits}</p>
            ) : (
              <ul className="history-hit-list">
                {hits.map((hit) => (
                  <li key={hit.caseId}>
                    <div className="history-hit-case">{hit.caseId}</div>
                    {hit.citations.map((citation) => (
                      <div key={`${citation.versionId}:${citation.sha256}`} className="history-hit-citation">
                        {TEXT.researchHistory.citation(citation.name, citation.version, citation.sha256)}
                      </div>
                    ))}
                    {hit.channels.map((channel) => (
                      <div key={`${channel.channel}:${channel.externalId}`} className="history-hit-basis">
                        {TEXT.researchHistory.channelBasis(
                          channel.channel === "sequence" ? TEXT.researchHistory.sequence : TEXT.researchHistory.structure,
                          channel.basis.metric,
                          channel.basis.value,
                          channel.basis.unit,
                        )}
                      </div>
                    ))}
                  </li>
                ))}
              </ul>
            )}
            <p className="history-channel-line">{TEXT.researchHistory.notCitable}</p>
          </>
        ) : null}
      </div>
    </section>
  );
}
