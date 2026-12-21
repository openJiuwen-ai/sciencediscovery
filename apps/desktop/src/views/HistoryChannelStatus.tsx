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
 * that has not been verified is never labelled as passed.
 */

import { useCallback, useEffect, useState } from "react";

import type { ApiClient } from "../api/client.js";
import {
  readResearchHistoryStatus,
  type HistoryChannelState,
  type ResearchHistoryStatus,
} from "../api/research-history.js";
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

  const read = useCallback(async (): Promise<void> => {
    try {
      setStatus(await readResearchHistoryStatus(client, sessionId));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [client, sessionId]);

  useEffect(() => {
    void read();
  }, [read]);

  if (!status && !failed) return null;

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
    </section>
  );
}
