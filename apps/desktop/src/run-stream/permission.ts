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

import type { PermissionRequest } from "../api/types.js";
import type { PermissionEntry } from "./model.js";

/**
 * Fold a permission snapshot into the list already held, keyed by request id.
 *
 * The two events that carry these — `permission.required` and
 * `permission.resolved` — send the same `PermissionRequest`, so the merge is
 * what keeps a decision from being undone. The rule that matters: a *pending*
 * snapshot must never overwrite one that has been decided. Live delivery and
 * the replay of a reconnect can interleave in either order, and letting a stale
 * `pending` land would put the buttons back on a request the user just
 * answered.
 *
 * Among two decided snapshots the later `decidedAt` wins, so a re-decision
 * (allow-once followed by a matching grant, say) still updates.
 */
export function mergePermissionSnapshot(
  existing: PermissionRequest,
  incoming: PermissionRequest,
): PermissionRequest {
  if (existing.state !== "pending" && incoming.state === "pending") return existing;
  if (existing.state === "pending" && incoming.state !== "pending") return incoming;
  if (existing.state !== "pending" && incoming.state !== "pending") {
    return (incoming.decidedAt ?? "") >= (existing.decidedAt ?? "") ? incoming : existing;
  }
  return incoming;
}

/** Merge one snapshot into the entry list, appending a request seen for the
 *  first time. Order is arrival order, which is also the order they were
 *  asked in. */
export function mergePermission(entries: PermissionEntry[], incoming: PermissionRequest): PermissionEntry[] {
  const index = entries.findIndex((entry) => entry.request.id === incoming.id);
  if (index < 0) return [...entries, { request: incoming }];
  return entries.map((entry, position) => (
    position === index ? { request: mergePermissionSnapshot(entry.request, incoming) } : entry
  ));
}

/**
 * Correct replayed snapshots with the server's own answer.
 *
 * A request can be answered without its `permission.resolved` ever reaching
 * the event stream — artifact downloads and remote jobs decided outside a
 * run's own wait were recorded only in the catalog. Replaying such a run ends
 * on the pending snapshot, and the transcript shows an authorization card
 * whose buttons can never work. The catalog is authoritative, so its terminal
 * answer replaces the replayed one.
 *
 * Only entries the replay already holds are touched: a Session-wide answer
 * list must not grow a card in a run that never asked. An entry the catalog
 * still calls pending is left alone, and the list keeps its identity when
 * nothing changed so a settle does not redraw the transcript for it.
 */
export function reconcilePermissions(
  entries: PermissionEntry[],
  authoritative: readonly PermissionRequest[],
): PermissionEntry[] {
  if (entries.length === 0 || authoritative.length === 0) return entries;
  const byId = new Map(authoritative.map((request) => [request.id, request]));
  let changed = false;
  const reconciled = entries.map((entry) => {
    const truth = byId.get(entry.request.id);
    if (!truth || truth.state === "pending") return entry;
    const merged = mergePermissionSnapshot(entry.request, truth);
    if (merged === entry.request) return entry;
    changed = true;
    return { request: merged };
  });
  return changed ? reconciled : entries;
}

/** The requests still waiting for an answer — the only ones that may show
 *  buttons. Everything else is history. */
export function pendingPermissions(entries: PermissionEntry[]): PermissionRequest[] {
  return entries
    .map((entry) => entry.request)
    .filter((request) => request.state === "pending");
}

/**
 * The requests whose card outlives the run: still pending (nothing has happened
 * yet, so the buttons stay live) and expired (nobody answered in time, so the
 * card stays as the record of the question but its buttons are dead). A decided
 * or cancelled request is history and keeps no card.
 */
export function visiblePermissions(entries: PermissionEntry[]): PermissionRequest[] {
  return entries
    .map((entry) => entry.request)
    .filter((request) => request.state === "pending" || request.state === "expired");
}

/**
 * A key that groups the requests one "allow same type" answer would cover.
 *
 * Answering a request with `allow_matching` decides every *other* pending
 * request that shares this key, and those resolutions arrive as separate
 * events. Without grouping, the buttons on the sibling cards would stay live
 * for the moment between the click and those events landing, and a second click
 * would send a second decision for an already-decided request.
 *
 * The grouping copies the server's own: a connector or artifact-download grant
 * covers the first two colon-separated resource segments, a remote-job grant
 * the first three, and everything else only its exact resource.
 */
export function permissionMatchingKey(request: PermissionRequest): string {
  const parts = request.resource.split(":");
  const resource = request.action === "connector" || request.action === "artifact_download"
    ? parts.slice(0, 2).join(":")
    : request.action === "remote_job"
      ? parts.slice(0, 3).join(":")
      : request.resource;
  return `${request.action}:${resource}`;
}

/**
 * Each request's 1-based place in the turn, keyed by request id (#1599).
 *
 * `entries` is arrival order, which is also the order the asks were made in, so
 * the second card can say it is the second one. The derivation lives here rather
 * than in the view because a count computed inline is the kind of thing a later
 * edit can silently disable.
 */
export function permissionAskIndex(entries: PermissionEntry[]): ReadonlyMap<string, number> {
  return new Map(entries.map((entry, index) => [entry.request.id, index + 1]));
}

/**
 * The refusals this turn already made (#1599).
 *
 * Only `denied` is a refusal: a `cancelled` request ended underneath its ask and
 * an `expired` one was never answered, so neither may read as "the reader said
 * no". Every entry is kept in arrival order; the caller renders one row for the
 * turn, not one card per refusal.
 */
export function refusedPermissions(entries: PermissionEntry[]): PermissionRequest[] {
  return entries.map((entry) => entry.request).filter((request) => request.state === "denied");
}
