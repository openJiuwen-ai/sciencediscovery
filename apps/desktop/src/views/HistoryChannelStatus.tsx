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
 * uncitable.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import type { ApiClient } from "../api/client.js";
import {
  mergeHistoryHits,
  queryResearchHistory,
  readResearchHistoryStatus,
  type HistoryChannelState,
  type HistoryVerifiedHit,
  type ResearchHistoryQuery,
  type ResearchHistoryStatus,
} from "../api/research-history.js";
import { listArtifacts, listArtifactVersions } from "../api/sessions.js";
import type { ScientificArtifact, ScientificArtifactVersion } from "../api/types.js";
import { TEXT } from "../text.js";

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

export function HistoryChannelStatus({ client, sessionId }: Props) {
  const [status, setStatus] = useState<ResearchHistoryStatus | undefined>();
  const [failed, setFailed] = useState(false);
  const [artifacts, setArtifacts] = useState<ScientificArtifact[]>([]);
  const [versions, setVersions] = useState<ScientificArtifactVersion[]>([]);
  const [artifactId, setArtifactId] = useState("");
  const [versionId, setVersionId] = useState("");
  const [query, setQuery] = useState<ResearchHistoryQuery | undefined>();
  const [queryFailed, setQueryFailed] = useState(false);
  const [querying, setQuerying] = useState(false);
  const requestSeq = useRef(0);
  const liveSession = useRef(sessionId);
  liveSession.current = sessionId;

  const read = useCallback(async (): Promise<void> => {
    const seq = ++requestSeq.current;
    try {
      const next = await readResearchHistoryStatus(client, sessionId);
      if (seq !== requestSeq.current || liveSession.current !== sessionId) return;
      setStatus(next);
      setFailed(false);
    } catch {
      if (seq !== requestSeq.current || liveSession.current !== sessionId) return;
      setFailed(true);
    }
  }, [client, sessionId]);

  const loadArtifacts = useCallback(async (): Promise<void> => {
    const seq = requestSeq.current;
    try {
      const next = await listArtifacts(client, sessionId);
      if (seq !== requestSeq.current || liveSession.current !== sessionId) return;
      setArtifacts(next);
      const first = next[0];
      setArtifactId(first?.id ?? "");
    } catch {
      if (seq !== requestSeq.current || liveSession.current !== sessionId) return;
      setArtifacts([]);
      setArtifactId("");
    }
  }, [client, sessionId]);

  useEffect(() => {
    requestSeq.current += 1;
    setStatus(undefined);
    setFailed(false);
    setQuery(undefined);
    setQueryFailed(false);
    setQuerying(false);
    setVersions([]);
    setVersionId("");
    void read();
    void loadArtifacts();
  }, [loadArtifacts, read, sessionId]);

  useEffect(() => {
    if (!artifactId) {
      setVersions([]);
      setVersionId("");
      return;
    }
    const seq = requestSeq.current;
    void listArtifactVersions(client, sessionId, artifactId).then((next) => {
      if (seq !== requestSeq.current || liveSession.current !== sessionId) return;
      setVersions(next);
      setVersionId(next[next.length - 1]?.id ?? "");
    }).catch(() => {
      if (seq !== requestSeq.current || liveSession.current !== sessionId) return;
      setVersions([]);
      setVersionId("");
    });
  }, [artifactId, client, sessionId]);

  const runQuery = useCallback(async (): Promise<void> => {
    if (!versionId) return;
    const seq = ++requestSeq.current;
    setQuerying(true);
    try {
      const next = await queryResearchHistory(client, sessionId, {
        object: { versionId },
        channels: ["sequence", "structure"],
      });
      if (seq !== requestSeq.current || liveSession.current !== sessionId) return;
      setQuery({ ...next, hits: mergeHistoryHits(next.hits) });
      setQueryFailed(false);
    } catch {
      if (seq !== requestSeq.current || liveSession.current !== sessionId) return;
      setQueryFailed(true);
    } finally {
      if (seq === requestSeq.current && liveSession.current === sessionId) setQuerying(false);
    }
  }, [client, sessionId, versionId]);

  if (!status && !failed) return null;

  const hits: HistoryVerifiedHit[] = query?.hits ?? [];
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
      <button className="history-channel-retry" onClick={() => void read()} type="button">
        {TEXT.researchHistory.retry}
      </button>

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
                onChange={(event) => setArtifactId(event.target.value)}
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
                onChange={(event) => setVersionId(event.target.value)}
                value={versionId}
              >
                {versions.map((version) => (
                  <option key={version.id} value={version.id}>{String(version.version)}</option>
                ))}
              </select>
            </label>
            <button
              className="history-channel-retry"
              disabled={!versionId || querying}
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
          <button className="history-channel-retry" onClick={() => void runQuery()} type="button">
            {TEXT.researchHistory.queryRetry}
          </button>
        ) : null}
        {query ? (
          <>
            <ul className="history-channel-list">
              {query.channels.map((channel) => (
                <li key={channel.channel} className={channel.status === "unavailable" || channel.status === "closed" ? "is-down" : undefined}>
                  {historyChannelLabel(channel)}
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
