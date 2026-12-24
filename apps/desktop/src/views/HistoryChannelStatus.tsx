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
import { historyQueryArtifacts } from "./history-query-artifacts.js";
import { requestSessionCitationRecheck } from "./session-citation-recheck.js";

interface Props {
  client: ApiClient;
  sessionId: string;
}

/** Retry while the API is still starting after a process restart. */
async function readUntilReady<T>(load: () => Promise<T>, isCurrent: () => boolean): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (!isCurrent()) throw new Error("history channel request expired");
    try {
      return await load();
    } catch (error) {
      last = error;
      if (!isCurrent()) throw error;
      const status = typeof error === "object" && error && "status" in error
        ? Number((error as { status: unknown }).status)
        : 0;
      if (status !== 503) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (!isCurrent()) throw error;
    }
  }
  throw last instanceof Error ? last : new Error("history channel did not become ready");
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
  // A changed client can present the same session ID. Until its own list
  // arrives, no version request may use the previous selection.
  const [listing, setListing] = useState<Props & { items: ScientificArtifact[] }>();
  const ownsList = listing?.client === client && listing.sessionId === sessionId;
  const artifacts = ownsList ? listing.items : [];
  const [versions, setVersions] = useState<ScientificArtifactVersion[]>([]);
  const [selectedId, setArtifactId] = useState("");
  const artifactId = ownsList ? selectedId : "";
  const [versionId, setVersionId] = useState("");
  const [versionsReady, setVersionsReady] = useState(false);
  const [query, setQuery] = useState<ResearchHistoryQuery | undefined>();
  const [queryFailed, setQueryFailed] = useState(false);
  const [querying, setQuerying] = useState(false);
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
    querySeq.current += 1;
    setQuery(undefined);
    setQueryFailed(false);
    setQuerying(false);
  }, []);

  const read = useCallback(async (): Promise<void> => {
    const seq = ++statusSeq.current;
    const current = (): boolean => seq === statusSeq.current && liveSession.current === sessionId;
    try {
      const next = await readUntilReady(() => readResearchHistoryStatus(client, sessionId), current);
      if (!current()) return;
      setStatus(next);
      setFailed(false);
    } catch {
      if (seq !== statusSeq.current || liveSession.current !== sessionId) return;
      setFailed(true);
    }
  }, [client, sessionId]);

  const loadArtifacts = useCallback(async (): Promise<void> => {
    const seq = ++artifactSeq.current;
    const current = (): boolean => seq === artifactSeq.current && liveSession.current === sessionId;
    try {
      const next = historyQueryArtifacts(await readUntilReady(() => listArtifacts(client, sessionId), current));
      if (!current()) return;
      setListing({ client, sessionId, items: next });
      const first = next[0];
      setArtifactId(first?.id ?? "");
    } catch {
      if (seq !== artifactSeq.current || liveSession.current !== sessionId) return;
      setListing(undefined);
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
    setFailed(false);
    setQuery(undefined);
    setQueryFailed(false);
    setQuerying(false);
    setVersions([]);
    setArtifactId("");
    setVersionId("");
    setVersionsReady(false);
    void read();
    void loadArtifacts();
    return () => {
      statusSeq.current += 1;
      artifactSeq.current += 1;
      versionSeq.current += 1;
      querySeq.current += 1;
    };
  }, [loadArtifacts, read, sessionId]);

  useEffect(() => {
    clearQuery();
    setVersions([]);
    setVersionId("");
    setVersionsReady(false);
    if (!artifactId) return;
    const seq = ++versionSeq.current;
    const requestedArtifact = artifactId;
    void listArtifactVersions(client, sessionId, artifactId).then((next) => {
      if (seq !== versionSeq.current || liveSession.current !== sessionId || liveArtifact.current !== requestedArtifact) {
        return;
      }
      const owned = next.filter((version) => version.artifactId === requestedArtifact);
      setVersions(owned);
      setVersionId(owned[owned.length - 1]?.id ?? "");
      setVersionsReady(owned.length > 0);
    }).catch(() => {
      if (seq !== versionSeq.current || liveSession.current !== sessionId || liveArtifact.current !== requestedArtifact) {
        return;
      }
      setVersions([]);
      setVersionId("");
      setVersionsReady(false);
      clearQuery();
    });
  }, [artifactId, clearQuery, client, sessionId]);

  const runQuery = useCallback(async (): Promise<void> => {
    const selected = versions.find((version) => version.id === versionId);
    if (!versionsReady || !versionId || !selected || selected.artifactId !== artifactId) return;
    const seq = ++querySeq.current;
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
      });
      if (seq !== querySeq.current
        || liveSession.current !== requestedSession
        || liveArtifact.current !== requestedArtifact
        || liveVersion.current !== requestedVersion) {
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
  }, [artifactId, client, sessionId, versionId, versions, versionsReady]);

  if (!status && !failed) return null;

  const hits: HistoryVerifiedHit[] = query?.hits ?? [];
  const elapsedMs = historyElapsedMs(query?.elapsedMs);
  const rejected = query?.channels.reduce((sum, channel) => sum + channel.rejected, 0) ?? 0;

  return (
    <section className="history-channel-status" aria-live="polite">
      <div className="history-channel-heading">
        <span>{TEXT.researchHistory.title}</span>
        {status ? <span className="history-channel-scope">{TEXT.researchHistory.scope(status.scopeId)}</span> : null}
      </div>
      <p className="history-channel-line is-degraded">
        {failed ? TEXT.researchHistory.readFailed : TEXT.researchHistory.nativeUnverified}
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
        onClick={() => {
          clearQuery();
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
        {artifacts.length === 0 ? (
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
                  setVersionsReady(false);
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
              disabled={!versionsReady || !versionId || querying}
              onClick={() => void runQuery()}
              type="button"
            >
              {querying ? TEXT.researchHistory.querying : TEXT.researchHistory.query}
            </button>
          </div>
        )}
        {queryFailed ? (
          <p className="history-channel-line is-degraded">{TEXT.researchHistory.queryFailed}</p>
        ) : null}
        {queryFailed ? (
          <button className="history-channel-retry" disabled={!versionsReady || !versionId || querying} onClick={() => void runQuery()} type="button">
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
