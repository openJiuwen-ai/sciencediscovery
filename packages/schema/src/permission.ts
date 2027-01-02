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
 * A host directory or file this epoch authorizes mounting read-only into the
 * sandbox. D1 (2026-12-02): only read-only is expressible — a writable host
 * mount would bypass workspace attribution/quota/provenance and is deliberately
 * not part of the schema (host writes go through request_direct_execution
 * instead). `kind` defaults to "directory" so epochs written before file
 * context mounts still read as directories.
 */
export interface PermissionDirectoryMount {
  /** Mount a single file read-only, or a whole directory. */
  kind?: "directory" | "file";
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
 * Whether a canonicalized host path *contains* a denied tree — the other
 * direction of {@link isDeniedDirectoryMountRoot}. Mounting an ancestor of a
 * protected root re-exposes everything under it: a consent for `/System`
 * reaches `/System/Volumes/Data`, and a symlink whose realpath is the parent
 * of a denied root binds that root's contents into the sandbox. The API does
 * not canonicalize, so the card can name such a path without ever naming the
 * protected tree the Runner would then bind.
 *
 * `/` is excluded: it is already denied itself, and treating it as an
 * ancestor would make every path in the list match through it.
 */
export function containsDeniedDirectoryMountRoot(path: string): boolean {
  if (path === "/") return false;
  return [...DENIED_DIRECTORY_MOUNT_ROOTS, ...DENIED_DIRECTORY_MOUNT_ROOT_ALIASES]
    .some((root) => root.startsWith(`${path}/`));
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

/**
 * Credential locations under a user's home directory that a read-only
 * context mount must never expose. The home directory itself and its ancestors
 * are refused too (see {@link homeContextPathDenial}), while the rest of the
 * home tree stays selectable because desktop users keep their documents in it.
 * Paths are relative to the home directory and POSIX-only; Windows runs
 * without a sandbox boundary and never reaches the Runner guard. Agent-initiated
 * directory grants keep D1's stricter refusal of the whole service account
 * home; this list applies only to paths the user explicitly picked in the
 * desktop dialog.
 */
export const DENIED_HOME_CONTEXT_SUBTREES = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".config/gcloud",
  ".config/gh",
  ".netrc",
  ".git-credentials",
  ".npmrc",
  ".pypirc",
  "Library/Keychains",
];

function normalizeMountPath(path: string): string {
  return path.replace(/\/+/g, "/").replace(/\/$/, "") || "/";
}

/**
 * Why a canonicalized POSIX path may not be granted as read-only context
 * through the user's home directory, or `undefined` when it is allowed.
 * Refuses the home directory itself, any ancestor of it, and the credential
 * subtrees listed in {@link DENIED_HOME_CONTEXT_SUBTREES}. An ancestor of a
 * credential subtree (for example `~/.config` or `~/Library`) is refused too:
 * binding it would expose the credential path nested inside it. The home
 * argument is explicit so this stays a pure function shared by the API and
 * Runner without either layer importing the other, and callers pass
 * `os.homedir()`.
 */
export function homeContextPathDenial(home: string, path: string): string | undefined {
  if (typeof home !== "string" || !home.startsWith("/") || home === "/") return undefined;
  const homePath = normalizeMountPath(home);
  const target = normalizeMountPath(path);
  if (!target.startsWith("/")) return undefined;
  if (target === homePath) return "the user's home directory itself";
  if (target !== "/" && homePath.startsWith(`${target}/`)) return "an ancestor of the user's home directory";
  if (target.startsWith(`${homePath}/`)) {
    const relative = target.slice(homePath.length + 1);
    for (const denied of DENIED_HOME_CONTEXT_SUBTREES) {
      if (relative === denied || relative.startsWith(`${denied}/`)) return `the credential location ~/${denied}`;
      if (denied.startsWith(`${relative}/`)) return `an ancestor of the credential location ~/${denied}`;
    }
  }
  return undefined;
}

export interface PermissionEpoch {
  createdAt: string;
  /**
   * Host files/folders this epoch additionally mounts read-only into the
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
 * `directory` exposes host data the sandbox otherwise cannot see, which is
 * the one invariant the whole grant exists to protect (every host-directory
 * grant has a card, even under Full access). `direct_code` is deliberately NOT
 * in this set: #2136 made Full access cover host commands like any other
 * action, and its test pins that, so a directory grant stays the only action
 * that is never auto-approved.
 */
export const NEVER_AUTO_APPROVE_ACTIONS: readonly PermissionAction[] = ["directory"];

/** True when the action must be answered by an explicit user decision. */
export function neverAutoApproves(action: unknown): boolean {
  return typeof action === "string" && (NEVER_AUTO_APPROVE_ACTIONS as readonly string[]).includes(action);
}

/**
 * Actions whose grant is per-request by construction, so not even an explicit
 * "allow matching" answer may create a standing grant for them. A subset of
 * {@link NEVER_AUTO_APPROVE_ACTIONS}: the difference matters because
 * `direct_code` keeps that button — the user pressing it is a real decision
 * about a scope the deployment lets them repeat, and the tests pin it.
 *
 * `directory` is the whole subset. Each grant is bound to the exact paths in
 * its card and to a one-use ticket, so a standing grant would have to answer
 * "which paths" for requests whose paths the user never saw; the promise the
 * card makes is about those paths. It also keeps the invariant honest: every
 * host-directory read has a card, and a matching grant is precisely the thing
 * that would let a later read skip one.
 */
export const NO_MATCHING_GRANT_ACTIONS: readonly PermissionAction[] = ["directory"];

/** True when the action may not be granted for matching requests. */
export function refusesMatchingGrant(action: unknown): boolean {
  return typeof action === "string" && (NO_MATCHING_GRANT_ACTIONS as readonly string[]).includes(action);
}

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
