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
import { containsDeniedDirectoryMountRoot, epochDirectoryMounts, isDeniedDirectoryMountRoot,
  isReservedSandboxMountPath, MAX_PATH,
  type DirectoryAccessPermissionResult, type PermissionDirectoryMount, type PermissionEpoch,
  type PermissionAuthorizationSource } from "@sciencediscovery/schema";
import type { AgentPermissionRuntime } from "@sciencediscovery/governance";
import type { SessionStore } from "../store.js";

const RETRY = "No code was executed by this decision. Pass directory_authorization_id in a NEW run_shell call on the same Runner, Agent and run. Never replay a running or unknown execution. Until approved, the host path stays invisible to the sandbox; report reads as blocked.";

/**
 * D1 host-directory consent, isomorphic to sandbox-network-consent: an
 * in-conversation card ("directory" action, read-only only) mints a one-use
 * ticket whose consumption snapshots the authorized mounts onto a derived
 * Permission Epoch, which the Runner re-validates before binding.
 */

/**
 * Characters that can change how a card reads without changing the string it
 * grants. The card interpolates the path verbatim into one sentence, so any of
 * these lets a model break out of that sentence: C0/DEL, the C1 block (which
 * some terminals render as control sequences), the Unicode line and paragraph
 * separators (U+2028/U+2029, which many renderers treat as a line break even
 * though they are not \n), and the bidi overrides/isolates that can visually
 * reorder the rest of the line. `\p{Cf}` would cover the bidi marks as a class,
 * but it is listed out so the intent survives a regex-literate reader.
 */
const CARD_SPOOFING_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/;

/** The reason a path cannot be shown on a card, or undefined when it can. */
function cardSpoofingProblem(path: string): string | undefined {
  return CARD_SPOOFING_CHARACTERS.test(path) ? "control characters in path" : undefined;
}

/**
 * Normalize one consent path. The API does not canonicalize with realpath —
 * the Runner re-validates everything before binding — but rejects early what
 * can never pass: non-absolute, relative segments, sensitive roots, and
 * sandbox-reserved mount paths. The denied-root trees and reserved roots are
 * shared with the Runner through the schema package, so a card can never
 * promise a path the Runner would always refuse.
 */
function normalizeConsentPath(raw: string): { path?: string; error?: string } {
  const value = raw.trim();
  if (!value) return { error: "empty path" };
  const spoofing = cardSpoofingProblem(value);
  if (spoofing) return { error: spoofing };
  if (!value.startsWith("/")) return { error: "not an absolute host path" };
  // Collapse duplicate separators and trailing slashes without resolving symlinks.
  const collapsed = value.replace(/\/+/g, "/").replace(/\/$/, "") || "/";
  // The permission description truncates every path at MAX_PATH (1024), but the
  // ticket and the Runner use the full string — a longer path would make the card
  // name a truncated path while a different full path is mounted.
  if (collapsed.length > MAX_PATH) {
    return { error: `path longer than ${MAX_PATH} characters` };
  }
  if (collapsed.split("/").some((segment) => segment === "." || segment === "..")) {
    return { error: "relative segments (., ..) are not allowed" };
  }
  if (isDeniedDirectoryMountRoot(collapsed)) {
    return { error: `sensitive root ${collapsed}` };
  }
  if (containsDeniedDirectoryMountRoot(collapsed)) {
    // The other direction: a parent of a denied tree re-exposes it. The API
    // does not canonicalize, so this catches only the literal ancestors; the
    // Runner repeats the check on the realpath before binding.
    return { error: `${collapsed} contains a sensitive root (authorize the specific data directory)` };
  }
  if (isReservedSandboxMountPath(collapsed)) {
    // The sandbox already owns these paths and everything under them; a card
    // promising them would be refused at the Runner before any bind.
    return { error: `sandbox-reserved mount path ${collapsed}` };
  }
  if (collapsed === "/home" || collapsed === "/Users") {
    return { error: `too broad: ${collapsed} (authorize the specific data directory)` };
  }
  return { path: collapsed };
}

/** Owned by one binding, never the shared root permission cell or Session epoch. */
export function createDirectoryConsent(options: {
  sessionId: string; agentId: string; executionId: string; rootRunId?: string;
  store: SessionStore; permission: AgentPermissionRuntime;
  assertRunner(runnerId: string): void;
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
      // Length is checked in normalizeConsentPath so every refusal names its own
      // reason (the card limit is lower than PATH_MAX, see MAX_PATH).
      if (typeof raw !== "string") { blockedPaths.push({ path: String(raw).slice(0, 100), reason: "not a string" }); continue; }
      const normalized = normalizeConsentPath(raw);
      if (normalized.error || !normalized.path) { blockedPaths.push({ path: raw.slice(0, 100), reason: normalized.error ?? "unrecognized path" }); continue; }
      if (!paths.includes(normalized.path)) paths.push(normalized.path);
    }
    if (!paths.length) {
      return { state: "blocked", paths: [], blockedPaths,
        instruction: `Host directory access remains blocked: ${blockedPaths.map((entry) => `${entry.path} (${entry.reason})`).join("; ")}. Declare exact absolute data directories, not sensitive or broad roots.` };
    }
    // `purpose` and `runnerId` are interpolated into the card's sentence too,
    // so they need the same guard as the paths: a line separator here lets a
    // model append a sentence that reads as part of the approved scope, and a
    // bidi override reorders the scope around a clean path. The check runs on
    // the raw values, before the whitespace collapse below, because `\s`
    // matches U+2028/U+2029: folding them into spaces would silently accept a
    // separator rather than refuse a purpose the card cannot state faithfully.
    const rawPurpose = (input.purpose ?? "").trim();
    if (CARD_SPOOFING_CHARACTERS.test(rawPurpose)) throw new Error("Directory purpose must not contain control characters");
    if (CARD_SPOOFING_CHARACTERS.test(runnerId)) throw new Error("Runner id must not contain control characters");
    const purpose = rawPurpose.replace(/\s+/g, " ");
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
    // No always_allow timeline event here, unlike sandbox-network-consent:
    // store.requestPermission never auto-approves a directory action (it is
    // excluded the way direct_code is), so every grant has a visible card and
    // the card's own record is the audit trail. The unreachable branch is
    // omitted rather than kept as a malformed network-event lookalike.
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
