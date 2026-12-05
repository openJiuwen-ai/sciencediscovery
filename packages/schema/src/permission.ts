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

/**
 * A host directory this epoch authorizes mounting read-only into the sandbox.
 * D1 (2026-12-02): only read-only is expressible — a writable host mount would
 * bypass workspace attribution/quota/provenance and is deliberately not part
 * of the schema (host writes go through request_direct_execution instead).
 */
export interface PermissionDirectoryMount {
  /** Canonical host path (realpath-resolved, absolute, no ".." segments). */
  path: string;
}

/**
 * Host roots a read-only directory mount may never target (D1). Defined once
 * here because both enforcement layers — the API consent gate that rejects
 * early for a visible reason and the Runner that re-validates before binding
 * as the final guard — must refuse exactly the same trees. The list is
 * deliberately short and concrete: broad patterns would silently reject
 * legitimate data roots like /data or /mnt on lab servers. Each entry denies
 * the root itself and every directory under it, because a mount of /etc/ssh
 * or /root/.ssh is the credential read the root refusal exists to stop.
 */
export const DENIED_DIRECTORY_MOUNT_ROOTS = ["/", "/bin", "/boot", "/dev", "/etc", "/lib", "/lib32", "/lib64", "/libx32", "/proc", "/root", "/run", "/sbin", "/sys", "/usr", "/var"];

/**
 * macOS-only trees under the same refusal. `/private` backs the canonical
 * identity and state roots after realpath resolves the system symlinks
 * (/etc → /private/etc, /var → /private/var), so it is denied as a whole:
 * a consent for `/private` itself would otherwise reach through it into the
 * subtrees the explicit roots protect. `/System/Volumes/Data` is the data
 * volume the host exposes; user paths like /Users/... keep their plain form
 * through firmlinks, but anything arriving under the volume's own mount name
 * is inside the system's private state tree.
 */
export const DENIED_DIRECTORY_MOUNT_ROOT_ALIASES = ["/private", "/System/Volumes/Data"];

/**
 * Whether a canonicalized host path lies inside a tree directory consent may
 * never grant: one of the denied roots, or under any macOS alias tree. Both
 * layers call this, so their answers cannot drift apart.
 */
export function isDeniedDirectoryMountRoot(path: string): boolean {
  const isUnder = (root: string) => path === root || path.startsWith(`${root}/`);
  return DENIED_DIRECTORY_MOUNT_ROOTS.some(isUnder) || DENIED_DIRECTORY_MOUNT_ROOT_ALIASES.some(isUnder);
}

/**
 * Sandbox path roots the execution's launch already owns (/workspace is the
 * read-write workspace, /skills the mounted skill trees, /tmp the sandbox's
 * own tmpfs, ...). A directory bind at any of these — or anywhere under them —
 * would shadow a subtree the sandbox depends on, so neither layer may accept
 * such a mount path. The API consent gate rejects these early, before a card
 * can promise a path the Runner would always refuse; the Runner re-validates
 * as the final guard before the bind.
 */
export const RESERVED_SANDBOX_MOUNT_ROOTS = ["/dev", "/proc", "/skills", "/skill-extensions", "/tmp", "/usr", "/workspace"];

/**
 * Whether a proposed mount path collides with a sandbox-owned root or lies
 * anywhere under one. Shared by both layers for the same reason as the
 * denied-root predicate above.
 */
export function isReservedSandboxMountPath(path: string): boolean {
  const isUnder = (root: string) => path === root || path.startsWith(`${root}/`);
  return RESERVED_SANDBOX_MOUNT_ROOTS.some(isUnder);
}

export interface PermissionEpoch {
  createdAt: string;
  /**
   * Host directories this epoch additionally mounts read-only into the
   * sandbox. Absent on epochs created before D1 — read it through
   * {@link epochDirectoryMounts} so those degrade to "no extra mounts".
   */
  directoryMounts?: PermissionDirectoryMount[];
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

/** The epoch's host-directory mounts, falling back to none for old epochs. */
export function epochDirectoryMounts(epoch: Pick<PermissionEpoch, "directoryMounts">): PermissionDirectoryMount[] {
  return Array.isArray(epoch.directoryMounts) ? epoch.directoryMounts : [];
}

export type PermissionAction = "sandbox_network" | "direct_code" | "artifact_download" | "code" | "connector" | "directory" | "host" | "remote_job";

/**
 * Actions that must always be settled by an explicit user decision, never by
 * a blanket mode or a routing backend that answers for the user. The three
 * code paths that authorize without a card — `requestPermission`'s
 * always_allow branch, `setApprovalMode("always_allow")` resolving pending
 * requests, and the JiuwenSwarm router — all read this set, so a new
 * never-auto-approve action is added once and cannot be honoured by two of
 * the three.
 *
 * `direct_code` runs arbitrary commands on the host outside the sandbox;
 * `directory` exposes host data the sandbox otherwise cannot see, which is
 * the one invariant the whole grant exists to protect (every host-directory
 * grant has a card, even under Full access).
 */
export const NEVER_AUTO_APPROVE_ACTIONS: readonly PermissionAction[] = ["direct_code", "directory"];

/** True when the action must be answered by an explicit user decision. */
export function neverAutoApproves(action: unknown): boolean {
  return typeof action === "string" && (NEVER_AUTO_APPROVE_ACTIONS as readonly string[]).includes(action);
}

export type PermissionGrantScope = "once" | "conversation" | "project" | "global" | "session";

export type PermissionDecision = "allow_matching" | "allow_once" | "deny";

export type PermissionAuthorizationSource =
  | "always_allow"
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
  state: "allowed" | "cancelled" | "denied" | "pending";
  summary: string;
  toolCallId?: string;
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
