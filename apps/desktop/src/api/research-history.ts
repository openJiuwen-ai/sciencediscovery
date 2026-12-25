// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * Sequence and structure history status for one Session.
 *
 * The server chooses the research scope. Native MMseqs2 and Foldseek stay
 * unverified until those channels are measured; this reader never treats a
 * closed or unavailable channel as a successful native lookup.
 */

import type { ApiClient } from "./client.js";

export type HistoryChannelName = "sequence" | "structure";
export type HistoryChannelStatus = "closed" | "unavailable" | "empty" | "hits";

export interface HistoryChannelState {
  channel: HistoryChannelName;
  status: HistoryChannelStatus;
  reason?: string;
}

export interface ResearchHistoryStatus {
  scopeId: string;
  generation: number;
  nativeVerified: boolean;
  channels: HistoryChannelState[];
}

export interface HistoryCitation {
  caseId: string;
  versionId: string;
  artifactId: string;
  name: string;
  version: number;
  sha256: string;
}

export interface HistoryChannelHit {
  channel: HistoryChannelName;
  externalId: string;
  objectId: string;
  subObjectId?: string;
  generation: number;
  basis: { metric: string; value: number; unit: string };
  sourceId: string;
}

export interface HistoryVerifiedHit {
  caseId: string;
  citations: HistoryCitation[];
  channels: HistoryChannelHit[];
}

export interface HistoryChannelQueryResult {
  channel: HistoryChannelName;
  status: HistoryChannelStatus;
  reason?: string;
  hits: HistoryVerifiedHit[];
  rejected: number;
  /** Present on current query responses. Older payloads may omit it. */
  called?: boolean;
  /** Actual invocations for this channel in the current HTTP request. */
  callCount?: number;
}

export interface ResearchHistoryQuery {
  scopeId: string;
  object: { versionId: string; locator?: string };
  elapsedMs?: number;
  channels: HistoryChannelQueryResult[];
  hits: HistoryVerifiedHit[];
  nativeVerified: boolean;
}

/** Older replies may omit either field. Never infer a count from a flag. */
export function historyCallCount({ callCount, called }: { callCount?: unknown; called?: unknown }): number | undefined {
  if (typeof callCount !== "number" || !Number.isSafeInteger(callCount) || callCount < 0) return undefined;
  if (called !== undefined && called !== (callCount > 0)) return undefined;
  return callCount;
}

export function historyElapsedMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

const historyPath = (sessionId: string) =>
  `/api/sessions/${encodeURIComponent(sessionId)}/research-history`;

export function readResearchHistoryStatus(client: ApiClient, sessionId: string, signal?: AbortSignal): Promise<ResearchHistoryStatus> {
  return client.request<ResearchHistoryStatus>(historyPath(sessionId), signal ? { signal } : undefined);
}

export function queryResearchHistory(
  client: ApiClient,
  sessionId: string,
  input: { object: { versionId: string }; channels: HistoryChannelName[]; limit?: number },
  signal?: AbortSignal,
): Promise<ResearchHistoryQuery> {
  return client.request<ResearchHistoryQuery>(`${historyPath(sessionId)}/query`, {
    ...(signal ? { signal } : {}),
    body: JSON.stringify(input),
    method: "POST",
  });
}

/** Same case from two channels is one row. Scores stay per channel. */
export function mergeHistoryHits(hits: HistoryVerifiedHit[]): HistoryVerifiedHit[] {
  const merged = new Map<string, HistoryVerifiedHit>();
  for (const hit of hits) {
    const current = merged.get(hit.caseId);
    if (!current) {
      merged.set(hit.caseId, {
        caseId: hit.caseId,
        citations: [...hit.citations],
        channels: [...hit.channels],
      });
      continue;
    }
    for (const citation of hit.citations) {
      if (!current.citations.some((item) => item.versionId === citation.versionId && item.sha256 === citation.sha256)) {
        current.citations.push(citation);
      }
    }
    for (const channel of hit.channels) {
      if (!current.channels.some((item) => item.channel === channel.channel && item.externalId === channel.externalId)) {
        current.channels.push(channel);
      }
    }
  }
  return [...merged.values()];
}
