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

import { createHash } from "node:crypto";
import { epochDirectoryMounts,
  type DirectoryAccessPermissionResult, type PermissionDirectoryMount, type PermissionEpoch,
  type PermissionAuthorizationSource, type RunStreamEvent } from "@sciencediscovery/schema";
import type { AgentPermissionRuntime } from "@sciencediscovery/governance";
import type { SessionStore } from "../store.js";
import { runLog } from "../logging.js";

const RETRY = "No code was executed by this decision. Pass directory_authorization_id in a NEW run_shell call on the same Runner, Agent and run. Never replay a running or unknown execution. Until approved, the host path stays invisible to the sandbox; report reads as blocked.";

/**
 * D1 host-directory consent, isomorphic to sandbox-network-consent: an
 * in-conversation card ("directory" action, read-only only) mints a one-use
 * ticket whose consumption snapshots the authorized mounts onto a derived
 * Permission Epoch, which the Runner re-validates before binding.
 */

/** Paths that can never be consented, mirrored from the Runner's blacklist. */
const DENIED_ROOTS = new Set(["/", "/bin", "/boot", "/dev", "/etc", "/lib", "/lib32", "/lib64", "/libx32", "/proc", "/root", "/run", "/sbin", "/sys", "/usr", "/var"]);
const DENIED_PREFIXES = ["/proc/sys", "/run/secrets", "/run/shm", "/var/run"];

/**
 * Normalize one consent path. The API does not canonicalize with realpath —
 * the Runner re-validates everything before binding — but rejects early what
 * can never pass: non-absolute, relative segments, sensitive roots. Keep this
 * list synchronized with the Runner's DENIED_DIRECTORY_MOUNT_ROOTS.
 */
function normalizeConsentPath(raw: string): { path?: string; error?: string } {
  const value = raw.trim();
  if (!value) return { error: "empty path" };
  if (value.includes("\0")) return { error: "NUL byte in path" };
  if (!value.startsWith("/")) return { error: "not an absolute host path" };
  // Collapse duplicate separators and trailing slashes without resolving symlinks.
  const collapsed = value.replace(/\/+/g, "/").replace(/\/$/, "") || "/";
  if (collapsed.split("/").some((segment) => segment === "." || segment === "..")) {
    return { error: "relative segments (., ..) are not allowed" };
  }
  if (DENIED_ROOTS.has(collapsed) || DENIED_PREFIXES.some((prefix) => collapsed === prefix || collapsed.startsWith(`${prefix}/`))) {
    return { error: `sensitive root ${collapsed}` };
  }
  if (collapsed === "/home" || collapsed === "/Users" || collapsed === "/tmp") {
    return { error: `too broad: ${collapsed} (authorize the specific data directory)` };
  }
  return { path: collapsed };
}

/** Owned by one binding, never the shared root permission cell or Session epoch. */
export function createDirectoryConsent(options: {
  sessionId: string; agentId: string; executionId: string; rootRunId?: string;
  store: SessionStore; permission: AgentPermissionRuntime;
  assertRunner(runnerId: string): void;
  /** Store a record on the owning run's timeline so it survives a reload. */
  publishRunEvent?: (event: RunStreamEvent) => Promise<unknown> | unknown;
}) {
  const tickets = new Map<string, { runnerId: string; mounts: PermissionDirectoryMount[]; grantId?: string }>();
  const active = async (runnerId: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    options.store.assertSessionWritable(options.sessionId);
    options.assertRunner(runnerId);
    if (!options.rootRunId) throw new Error("Directory consent requires an owning run");
    const run = await options.store.getSessionRun(options.sessionId, options.rootRunId);
    if (!run || !["running", "blocked"].includes(run.status)) throw new Error("Directory consent ended with its run");
  };
  const request = async (input: { paths: string[]; purpose: string; runnerId?: string }, signal?: AbortSignal, toolCallId?: string,
  ): Promise<DirectoryAccessPermissionResult> => {
    const runnerId = input.runnerId?.trim() || "local";
    await active(runnerId, signal);
    if (!Array.isArray(input.paths) || !input.paths.length || input.paths.length > 8) {
      throw new Error("Declare 1-8 exact host directory paths");
    }
    const paths: string[] = [];
    const blockedPaths: Array<{ path: string; reason: string }> = [];
    for (const raw of input.paths) {
      if (typeof raw !== "string" || raw.length > 4096) { blockedPaths.push({ path: String(raw).slice(0, 100), reason: "path too long or not a string" }); continue; }
      const normalized = normalizeConsentPath(raw);
      if (normalized.error || !normalized.path) { blockedPaths.push({ path: raw.slice(0, 100), reason: normalized.error ?? "unrecognized path" }); continue; }
      if (!paths.includes(normalized.path)) paths.push(normalized.path);
    }
    if (!paths.length) {
      return { state: "blocked", paths: [], blockedPaths,
        instruction: `Host directory access remains blocked: ${blockedPaths.map((entry) => `${entry.path} (${entry.reason})`).join("; ")}. Declare exact absolute data directories, not sensitive or broad roots.` };
    }
    const purpose = input.purpose.trim().replace(/\s+/g, " ");
    if (!purpose || purpose.length > 100) throw new Error("Directory purpose must be 1–100 characters");
    const resource = "sandbox-directory:" + createHash("sha256").update(JSON.stringify({ session: options.sessionId,
      agent: options.agentId, run: options.executionId, root: options.rootRunId, runnerId, paths })).digest("hex");
    let authorization;
    try {
      authorization = await options.permission.requirePrivilege({ action: "directory", executionId: options.executionId,
        resource, signal, toolCallId,
        summary: `Read-only host directories on ${runnerId} for this Agent run: ${paths.join(", ")}. Purpose: ${purpose}.`,
        description: { kind: "directory", mode: "read-only", paths, purpose, runnerId } });
    } catch (error) {
      signal?.throwIfAborted();
      // A denial/dismissal is a visible result, not a successful retrieval.
      return { state: "blocked", paths,
        ...(blockedPaths.length ? { blockedPaths } : {}),
        instruction: `Host directory access remains blocked: ${error instanceof Error ? error.message : "permission unavailable"}. Reads of these paths stay unavailable; disclose the blocker.` };
    }
    await active(runnerId, signal);
    if (authorization.action !== "directory" || authorization.outcome !== "allowed" || authorization.resource !== resource) {
      throw new Error("Directory authorization scope mismatch");
    }
    if (tickets.size >= 64) throw new Error("Too many unused directory approvals; consume existing tokens first");
    tickets.set(authorization.id, { runnerId, mounts: paths.map((path) => ({ path })), grantId: authorization.permissionGrantId });
    // Full access settled this without a card, so the timeline is the only
    // place the person can read what was opened. A failure to record it must
    // not revoke a decision that is already persisted.
    if (authorization.source === "always_allow") {
      try {
        await options.publishRunEvent?.({
          agentId: options.agentId,
          authorizationId: authorization.id,
          executionId: options.executionId,
          paths,
          purpose,
          runId: options.rootRunId!,
          runnerId,
          source: "always_allow",
          type: "permission.auto_authorized",
        } as unknown as RunStreamEvent);
      } catch (error) {
        runLog.warn("directory_auto_authorization_publish_failed", {
          authorizationId: authorization.id,
          errorMessage: error instanceof Error ? error.message : String(error),
          sessionId: options.sessionId,
        });
      }
    }
    return { state: "allowed", paths,
      ...(blockedPaths.length ? { blockedPaths } : {}),
      authorizationId: authorization.id, instruction: RETRY };
  };
  return {
    request,
    async consume(id: string | undefined, runnerId: string, signal?: AbortSignal): Promise<PermissionEpoch> {
      const epoch = options.permission.getEpoch();
      if (!id) return epoch;
      await active(runnerId, signal);
      const ticket = tickets.get(id);
      if (!ticket || ticket.runnerId !== runnerId) {
        throw new Error("Unknown, consumed or foreign directory authorization");
      }
      if (ticket.grantId && options.store.getPermissionGrant(ticket.grantId)?.state !== "active") {
        throw new Error("Directory grant was revoked");
      }
      tickets.delete(id); // Consume before dispatch, including uncertain transport outcomes.
      // The base epoch keeps its standing snapshot; the ticket's mounts are
      // unioned in, exactly once, on this derived epoch.
      const base = epochDirectoryMounts(epoch);
      const merged = [...base, ...ticket.mounts]
        .filter((mount, index, all) => all.findIndex((other) => other.path === mount.path) === index);
      return { ...epoch, id: `${epoch.id}:directory:${id}`, directoryMounts: merged };
    },
  };
}
