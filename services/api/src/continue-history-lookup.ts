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
 * Shared continue-history lookup for GET and POST /continue.
 * Per-channel called flags follow this query's adapter searches, including
 * when the final readability check throws after dispatch.
 */

import type { CasStore } from "@sciencediscovery/cas";

import type { ContinueHistoryLookup, ContinueHistoryRetrieval } from "./evolution/round-continue.js";
import { researchScopeId } from "./research-cases.js";
import { ensureNativeHistoryEvidence, nativeHistoryVerified } from "./research-history-native.js";
import {
  queryResearchHistory,
  type HistoryChannel,
  type HistoryChannelAdapter,
  type HistoryMappingStore,
} from "./research-history-query.js";
import type { SessionStore } from "./store.js";

const CHANNELS: HistoryChannel[] = ["sequence", "structure"];

type ContinueHistoryMappings = HistoryMappingStore & {
  load(): Promise<unknown>;
  generation(scopeId: string): number;
};

function historySource(
  adapters: Partial<Record<HistoryChannel, HistoryChannelAdapter>> | undefined,
  calls: Record<HistoryChannel, number>,
): ContinueHistoryRetrieval["source"] {
  if (calls.sequence === 0 && calls.structure === 0) return "none";
  const calledNative = (calls.sequence > 0 && Boolean(adapters?.sequence?.native))
    || (calls.structure > 0 && Boolean(adapters?.structure?.native));
  const calledSynthetic = (calls.sequence > 0 && !adapters?.sequence?.native)
    || (calls.structure > 0 && !adapters?.structure?.native);
  if (calledNative && calledSynthetic) return "mixed-adapter";
  return calledNative ? "native-adapter" : "synthetic-adapter";
}

export async function lookupContinueHistory(input: {
  store: SessionStore;
  cas: CasStore;
  sessionId: string;
  object: { versionId: string; locator?: string };
  historyAdapters?: Partial<Record<HistoryChannel, HistoryChannelAdapter>>;
  historyMappings: ContinueHistoryMappings;
}): Promise<Omit<ContinueHistoryRetrieval, "enabled">> {
  const started = Date.now();
  const calls = { sequence: 0, structure: 0 };
  const wrap = (channel: HistoryChannel) => {
    const adapter = input.historyAdapters?.[channel];
    if (!adapter) return undefined;
    return {
      timeoutMs: adapter.timeoutMs,
      native: adapter.native,
      search: async (query: Parameters<HistoryChannelAdapter["search"]>[0]) => {
        calls[channel] += 1;
        return adapter.search(query);
      },
    };
  };
  try {
    const scopeId = researchScopeId(input.store, input.sessionId);
    if (!scopeId) throw new Error("Session has no research scope");
    await input.historyMappings.load();
    await ensureNativeHistoryEvidence(input.historyAdapters);
    const sequence = wrap("sequence");
    const structure = wrap("structure");
    const found = await queryResearchHistory(input.store, input.cas, input.sessionId, {
      object: input.object,
      channels: CHANNELS,
    }, {
      mappings: input.historyMappings,
      generation: input.historyMappings.generation(scopeId),
      adapters: {
        ...(sequence ? { sequence } : {}),
        ...(structure ? { structure } : {}),
      },
    });
    return {
      called: true,
      elapsedMs: Date.now() - started,
      nativeVerified: nativeHistoryVerified(input.historyAdapters),
      source: historySource(input.historyAdapters, calls),
      channels: found.channels.map((channel) => ({
        channel: channel.channel,
        called: calls[channel.channel] > 0,
        callCount: calls[channel.channel],
        status: channel.status,
        ...(channel.reason ? { reason: channel.reason } : {}),
        hits: channel.hits.length,
      })),
      hits: found.hits.map((hit) => ({
        caseId: hit.caseId,
        citations: hit.citations.map((citation) => ({
          name: citation.name,
          version: citation.version,
          sha256: citation.sha256,
          versionId: citation.versionId,
        })),
        channels: hit.channels.map((channel) => ({
          channel: channel.channel,
          basis: channel.basis,
        })),
      })),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "history query unavailable";
    return {
      called: true,
      elapsedMs: Date.now() - started,
      nativeVerified: nativeHistoryVerified(input.historyAdapters),
      source: historySource(input.historyAdapters, calls),
      reason,
      channels: CHANNELS.map((channel) => ({
        channel,
        called: calls[channel] > 0,
        callCount: calls[channel],
        status: input.historyAdapters?.[channel] ? "unavailable" : "closed",
        reason,
        hits: 0,
      })),
      hits: [],
    };
  }
}

export function continueHistoryLookup(input: {
  store: SessionStore;
  cas: CasStore;
  historyAdapters?: Partial<Record<HistoryChannel, HistoryChannelAdapter>>;
  historyMappings: ContinueHistoryMappings;
}): ContinueHistoryLookup {
  return ({ sessionId, object }) => lookupContinueHistory({ ...input, sessionId, object });
}
