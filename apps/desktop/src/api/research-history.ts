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

const historyPath = (sessionId: string) =>
  `/api/sessions/${encodeURIComponent(sessionId)}/research-history`;

export function readResearchHistoryStatus(client: ApiClient, sessionId: string): Promise<ResearchHistoryStatus> {
  return client.request<ResearchHistoryStatus>(historyPath(sessionId));
}
