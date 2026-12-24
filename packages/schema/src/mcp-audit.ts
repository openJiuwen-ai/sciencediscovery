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

import type { CasObjectRef } from "./provenance.js";
import type { JsonValue } from "./mcp-result.js";
import type { McpRetryPolicy, McpSourceId, McpToolId } from "./mcp-source.js";
import type { ResolvedProxy } from "./proxy.js";

export type McpAttemptStatus =
  | "rate-limited"
  | "semantic-error"
  | "server-error"
  | "succeeded"
  | "timeout"
  | "transport-error";

/** The typed cause a failed `tools/call` reported (or that the client derived
 * from a decorated marker). It is what lets retry/attribution decisions read
 * fields instead of parsing the error sentence (#1774). */
export interface McpFailureEnvelope {
  /** False for every failure. `isError` stays true on the wire; this marks the
   * payload as a failure so it can never be mistaken for a result. */
  ok: false;
  version?: number;
  /** Coarse origin of the failure: a provider HTTP status or a transport fault. */
  kind: string;
  /** Finer discriminator when the producer supplies one (timeout, refused, ...). */
  failureKind?: string;
  statusCode?: number;
  /** Sanitized origin only (scheme://host[:port]); never a path/query/userinfo. */
  endpoint?: string;
  failureScope?: "endpoint" | "request" | "unknown";
  retryAfterMs?: number;
  exception?: string;
  phase?: string;
  /** HTTP method the failed request used, when the producer knows it. */
  method?: string;
  /** Present only for a timeout; other failures must not carry it. Records the
   * budget that actually limited the call in seconds: the configured per-call
   * ceiling, or the smaller remaining invocation deadline when the deadline was
   * tighter or a retry narrowed it. */
  budgetS?: number;
  toolId?: string;
  message?: string;
  records: JsonValue[];
  untrusted: true;
}

export interface McpAttempt {
  /** Provider-owned, sanitized HTTP failure metadata; never request URLs/headers. */
  upstream?: { endpoint: string; statusCode: number; failureScope: "endpoint" | "request" | "unknown" };
  attempt: number;
  durationMs: number;
  errorCode?: string;
  /** Typed failure facts when the failed response carried them. */
  failure?: McpFailureEnvelope;
  errorMessage?: string;
  finishedAt: string;
  retryAfterMs?: number;
  startedAt: string;
  status: McpAttemptStatus;
}

export type McpErrorCode =
  | "CANCELLED"
  | "INVALID_INPUT"
  | "LICENSE_BLOCKED"
  | "NORMALIZATION_FAILED"
  | "NOT_FOUND"
  | "PERMISSION_DENIED"
  | "RATE_LIMITED"
  | "RATE_LIMIT_QUEUE_FULL"
  | "RATE_LIMIT_QUEUE_TIMEOUT"
  | "RESPONSE_TOO_LARGE"
  | "SOURCE_COOLDOWN"
  | "SOURCE_DISABLED"
  | "TIMEOUT"
  | "UNAUTHORIZED"
  | "UPSTREAM_UNAVAILABLE";

export interface McpError {
  code: McpErrorCode;
  message: string;
  retryAfterMs?: number;
  retryable: boolean;
  upstreamCode?: string;
  sourceHealth?: { decision: "cooldown" | "probe-in-flight"; endpoint?: string; statusCode: number; retryAt: string };
  fallbackSourceIds?: string[];
  guidance?: string;
}

export interface McpInvocation {
  adapterVersion: string;
  attempts: McpAttempt[];
  attribution: string;
  cache: {
    hit: boolean;
    key: string;
    scope: string;
  };
  error?: McpError;
  finishedAt: string;
  id: string;
  license: string;
  mcpCatalogRevision?: string;
  mcpServerId?: string;
  mcpToolName?: string;
  normalizedResult?: CasObjectRef;
  /** Owning model-level tool call (e.g., `run_shell`) for nested PTC calls. */
  parentToolCallId?: string;
  permissionAuthorizationId?: string;
  /** @deprecated Legacy audit reference retained for persisted invocations. */
  permissionGrantId?: string;
  projectId: string;
  /** Per-execution PTC bridge identifier when invoked from `run_shell`. */
  ptcExecutionId?: string;
  /** Time spent waiting for a rate-limit slot before the upstream call started. */
  queueWaitMs?: number;
  rawResponse?: CasObjectRef;
  request: CasObjectRef;
  resultCount: number;
  sessionId: string;
  sourceId: McpSourceId;
  sourceVersion?: string;
  startedAt: string;
  status: "cancelled" | "failed" | "succeeded";
  toolCallId: string;
  toolId: McpToolId;
  transport: "mcp";
  turnId: string;
}

export interface McpInvokeRequest {
  arguments: JsonValue;
  context: {
    parentToolCallId?: string;
    projectId: string;
    ptcExecutionId?: string;
    sessionId: string;
    toolCallId: string;
    turnId: string;
  };
  execution: {
    maxResponseBytes?: number;
    retryPolicy: McpRetryPolicy;
    timeoutMs: number;
  };
  /** Resolved outbound proxy for the target server (per-server policy). */
  proxy?: ResolvedProxy;
  requestId: string;
  serverId: string;
  toolName: string;
}

export interface McpInvokeResponse {
  attempts: McpAttempt[];
  content: Array<
    | { text: string; type: "text" }
    | { type: "json"; value: JsonValue }
    | { mimeType?: string; type: "resource"; uri: string }
  >;
  durationMs: number;
  isError: boolean;
  requestId: string;
  serverId: string;
  structuredContent?: JsonValue;
  toolName: string;
}
