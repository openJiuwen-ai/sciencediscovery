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

import type { PermissionDescription } from "./permission-description.js";
import type { ApprovalMode } from "./plan.js";
import { NO_SANDBOX_NETWORK_ACCESS, type SandboxNetworkAccess, type SandboxNetworkMode } from "./sandbox-network.js";

export interface PermissionMount {
  mode: "read-only" | "read-write";
  source: "workspace";
}

export interface PermissionEpoch {
  createdAt: string;
  executeGrantScope?: "conversation" | "global" | "once" | "project" | "session";
  environmentRevisionId: string;
  id: string;
  mounts: PermissionMount[];
  memoryLostReason?: string;
  /**
   * Effective sandbox network mode for this epoch. Kept as the mode alone so
   * epochs and provenance rows recorded before sandbox network access existed
   * (always `"none"`) stay valid; the full policy lives in `networkAccess`.
   */
  networkPolicy: SandboxNetworkMode;
  /**
   * Immutable snapshot of the sandbox network access policy this epoch grants.
   * Absent on epochs created before the policy existed — read it through
   * `epochSandboxNetworkAccess` so those degrade to "no network".
   */
  networkAccess?: SandboxNetworkAccess;
  reason: string;
  secretRefs: string[];
  sessionId: string;
}

/** The epoch's policy snapshot, falling back to "no network" for old epochs. */
export function epochSandboxNetworkAccess(epoch: Pick<PermissionEpoch, "networkAccess" | "networkPolicy">): SandboxNetworkAccess {
  if (epoch.networkAccess && epoch.networkAccess.mode === epoch.networkPolicy) return epoch.networkAccess;
  return NO_SANDBOX_NETWORK_ACCESS;
}

export type PermissionAction = "sandbox_network" | "direct_code" | "artifact_download" | "code" | "connector" | "directory" | "host" | "remote_job";

export type PermissionGrantScope = "once" | "conversation" | "project" | "global" | "session";

export type PermissionDecision = "allow_matching" | "allow_once" | "deny";

export type PermissionAuthorizationSource =
  | "always_allow"
  | "auto"
  | "existing_grant"
  | "legacy_grant"
  | "user_deny"
  | "user_grant"
  | "user_once"
  // With the JiuwenSwarm backend its permission engine decides; what it let through is recorded with this source.
  | "jiuwenswarm";

export interface PermissionRequest {
  action: PermissionAction;
  authorizationConsumedAt?: string;
  createdAt: string;
  decidedAt?: string;
  decision?: "allowed" | "denied";
  decisionEpochId?: string;
  /**
   * The request as fields the client can put into its own language. Absent on
   * requests recorded before this existed; `summary` is then the description.
   */
  description?: PermissionDescription;
  executionId?: string;
  grantId?: string;
  id: string;
  permissionAuthorizationId?: string;
  projectId?: string;
  resource: string;
  sessionId?: string;
  /**
   * `expired` is a question nobody answered in time (#1765). It is not `denied`:
   * the user never said no, and recording it as a refusal would make a missed
   * card read as a decision. `cancelled` keeps its own meaning — the run ended
   * underneath the request — so the two no longer share one state.
   */
  state: "allowed" | "cancelled" | "denied" | "expired" | "pending";
  summary: string;
  toolCallId?: string;
  /**
   * The permission-wait limit this request was created under, in ms; 0 means the
   * wait was unbounded. Taken from the run's own settings snapshot, not read
   * back from the current settings: settings activate on the next run, so a
   * card rendered from today's value would state a limit this run never had.
   *
   * A per-call bound an external executor owns (Hyperbot's own pause) narrows
   * this value to the sooner of the two (#2516), so the card states the limit
   * the wait actually has.
   *
   * Absent means the limit was not recorded — **not** that the wait is
   * unlimited. Only the requests an agent run blocks on are filled in, at the
   * two call sites in `services/api/src/runs/index.ts`. The other creation
   * sites (`POST /api/sessions/:id/permission-requests`, the remote-job gate in
   * `store.ts`, artifact downloads via the governed download manager) do not
   * wait inside the request: they return the request and let the caller come
   * back with a decision, so `permissionWaitTimeoutMs` never governs them and
   * there is no limit to state. A reader must not read silence as "unlimited".
   */
  waitTimeoutMs?: number;
}

export interface PermissionGrant {
  action: PermissionAction;
  createdAt: string;
  id: string;
  projectId?: string;
  resource: string;
  revokedAt?: string;
  scope: PermissionGrantScope;
  sessionId?: string;
  state: "active" | "revoked";
  usesRemaining?: number;
}

export interface PermissionAuthorization {
  action: PermissionAction;
  approvalMode: ApprovalMode;
  createdAt: string;
  /**
   * The same structured fields the card would have shown, kept on the
   * authorization itself so an audit read can name what was granted (for
   * example the exact sandbox network hosts) without a permission request to
   * join. Absent on records written before this field existed.
   */
  description?: PermissionDescription;
  executionId?: string;
  id: string;
  outcome: "allowed" | "denied";
  permissionEpochId: string;
  permissionGrantId?: string;
  permissionRequestId?: string;
  projectId: string;
  /**
   * Why Auto decided this without a card. Written only for `source: "auto"`;
   * absent on every user decision and on records before Auto existed.
   */
  reason?: string;
  resource: string;
  sessionId: string;
  source: PermissionAuthorizationSource;
  toolCallId?: string;
}

export interface CreatePermissionRequest {
  action: PermissionAction;
  description?: PermissionDescription;
  executionId?: string;
  resource: string;
  summary: string;
  toolCallId?: string;
}

export interface DecidePermissionRequest {
  decision: PermissionDecision;
}

export interface PermissionDecisionResult {
  authorization: PermissionAuthorization;
  authorizations: PermissionAuthorization[];
  grant?: PermissionGrant;
  permissionEpoch?: PermissionEpoch;
  request: PermissionRequest;
  resolvedRequests: PermissionRequest[];
}

export interface RotatePermissionEpochRequest {
  reason: string;
}

/**
 * Thrown by a permission wait that ran out with nobody answering, so the run
 * has to stop rather than carry on (#1765).
 *
 * Why this needs to be a separate channel at all: a tool that throws is turned
 * into an error tool result and handed back to the model, which then keeps
 * working. That is the right default — one failed tool should not kill a turn.
 * An unanswered authorization is the exception: the action was never taken, so
 * letting the model reason around it produces a turn that looks finished while
 * the thing it was asked to do silently did not happen.
 *
 * Marked as `fatal` rather than matched by message text: the registry that
 * absorbs tool errors has no other way to tell "this tool failed" from "this
 * run cannot continue", and sniffing the sentence would bind the decision to
 * user-facing copy.
 *
 * Two wordings, one type: a wait ended by its own run-level limit keeps the
 * original timeout sentence, while an executor that ended its pause names the
 * cause instead. The second one deliberately does not say "timed out after N
 * ms" — that sentence is what the API and the desktop turn into a
 * `permission_wait` timeout notice, and an executor's close is not a timeout
 * this run's settings produced (#2516 review).
 */
export class PermissionWaitExpiredError extends Error {
  /** Read by the tool registry to rethrow instead of absorbing. */
  readonly fatal = true;
  readonly code = "PERMISSION_WAIT_EXPIRED";
  /** The request nobody answered, kept so the run's terminal record can name
   *  it: "the run stopped" is not useful without "on what". */
  constructor(
    readonly request: { action: string; id: string; resource: string; summary: string },
    readonly timeoutMs: number,
    /** The external executor's own word for ending the pause, when its limit —
     *  not the run-level one — is what ended this wait (#2516). */
    readonly closedBy?: string,
  ) {
    super(closedBy
      ? `Permission wait ended by the executor before a decision (${closedBy}): ${request.action} ${request.resource} (request ${request.id}). ${request.summary}`
      : `Permission wait timed out after ${timeoutMs} ms: ${request.action} ${request.resource} (request ${request.id}). ${request.summary}`);
    this.name = "PermissionWaitExpiredError";
  }
}

/**
 * An external executor's own bound on a permission wait (#2516).
 *
 * Hyperbot pauses its run while a ScienceDiscovery approval card is open, on its
 * own schedule and independently of `permissionWaitTimeoutMs`. The bridge hands
 * this record to the wait so the card and the wait end at whichever limit comes
 * first, and so a decision that raced the executor's close cannot execute the
 * action. Fields are mutable on purpose: the bridge marks `closedReason` when it
 * observes the executor end the paused run, and the wait reads it on its next
 * turn.
 */
export interface ExternalPermissionWait {
  /** ISO timestamp at which the executor's own pause ends. */
  expiresAt?: string;
  /** Set by the executor bridge once its pause is closed; names the cause. */
  closedReason?: string;
  /**
   * Re-read the executor at the decision boundary. Returns the cause when the
   * pause is already closed, so a late decision stays fail-closed.
   */
  checkClosed?: () => Promise<string | undefined>;
}

/**
 * The limit a permission card and its wait share: the run-level setting, and the
 * external pause when that ends sooner.
 *
 * `0` keeps its published meaning — the run-level limit is unlimited (#1765) —
 * but an external expiry still bounds the wait. A pause that is already over is
 * one millisecond, not a negative duration: the wait then retires the request as
 * `expired` on its own next turn.
 */
export function effectivePermissionWaitMs(
  runLimitMs: number,
  external?: Pick<ExternalPermissionWait, "expiresAt">,
): number {
  const expiresAt = external?.expiresAt ? Date.parse(external.expiresAt) : Number.NaN;
  if (!Number.isFinite(expiresAt)) return runLimitMs;
  const remainingMs = Math.max(1, expiresAt - Date.now());
  return runLimitMs > 0 ? Math.min(runLimitMs, remainingMs) : remainingMs;
}

/**
 * Whether a thrown value says the run cannot continue.
 *
 * Every layer that turns a thrown tool failure into data the model can read
 * back has to ask this question, and they all have to answer it the same way:
 * the registry that absorbs tool errors, and the JiuwenSwarm bridge that turns
 * a dispatch failure into a `TOOL_DISPATCH_FAILED` result. Asking it twice,
 * inline, in two files is how the second one ends up not asking at all
 * (#1765): the native loop was fixed and the default backend kept converting
 * an expired wait into a refusal, so the run finished anyway.
 *
 * A property, not the message: binding this to prose would make user-facing
 * copy part of the control flow.
 */
export const isFatalToolError = (error: unknown): error is Error & { fatal: true } =>
  error !== null && typeof error === "object" && "fatal" in error && error.fatal === true;
