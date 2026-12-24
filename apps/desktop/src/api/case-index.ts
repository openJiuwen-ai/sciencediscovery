// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * The derived case index, as a Session page reads it.
 *
 * Every call here answers for one research scope, chosen by the server from the
 * Session it is asked about — a client never names a scope. An index that is off
 * or unreachable still answers 200 with `unavailable`, because the page has to
 * explain the degradation rather than fail over a feature recall does not need.
 */

import type { ApiClient } from "./client.js";

export type CaseIndexState = "pending" | "building" | "ready" | "failed";

export interface CaseIndexEntry {
  caseId: string;
  state: CaseIndexState;
  error?: string;
  updatedAt: string;
}

export interface CaseIndexScopeStatus {
  scopeId: string;
  counts: Record<CaseIndexState, number>;
  entries: CaseIndexEntry[];
  unavailable?: string;
  /** True when the index is off by configuration, not broken: render nothing. */
  configuredOff?: boolean;
  /** Vector work waiting for a retry, counted apart from the term index. */
  semanticPending?: number;
  /** Every retrieval backend and whether it contributed (T16). */
  backends?: RecallBackendStatus[];
}

/** One backend recall may consult; `keyword` is always available. */
export interface RecallBackendStatus {
  name: "keyword" | "index" | "semantic";
  enabled: boolean;
  unavailable?: string;
  model?: string;
}

export interface CaseIndexRetryResult {
  scopeId: string;
  attempted: number;
  ready: number;
  failed: number;
  unavailable?: string;
  /** Vector work, reported apart from the term index. */
  semantic?: { attempted: number; completed: number; failed: number };
}

const caseIndexPath = (sessionId: string) =>
  `/api/sessions/${encodeURIComponent(sessionId)}/research-cases/index`;

export function readCaseIndexStatus(client: ApiClient, sessionId: string, signal?: AbortSignal): Promise<CaseIndexScopeStatus> {
  return client.request<CaseIndexScopeStatus>(caseIndexPath(sessionId), signal ? { signal } : undefined);
}

export function retryCaseIndex(client: ApiClient, sessionId: string): Promise<CaseIndexRetryResult> {
  return client.request<CaseIndexRetryResult>(`${caseIndexPath(sessionId)}/retry`, { method: "POST" });
}

/** How much of this scope's index still needs work. */
export function caseIndexWork(status: CaseIndexScopeStatus): number {
  // Vector work counts too: a semantic channel can be the only thing failing, and
  // a scope with no term backlog would otherwise look finished and never poll.
  return status.counts.pending + status.counts.building + status.counts.failed + (status.semanticPending ?? 0);
}
