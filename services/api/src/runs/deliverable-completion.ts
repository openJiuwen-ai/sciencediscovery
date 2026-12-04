// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type { Subagent, WorkspaceFileRevision } from "@sciencediscovery/schema";
import { declaredDeliverablePaths } from "../reviewer-specialist/required-deliverables.js";

/**
 * One declared deliverable and the identities allowed to satisfy it.
 *
 * A child-owned requirement is normally satisfied only by that child's own
 * declaration. At parent aggregation the parent Run is added as a second owner:
 * an explicit transfer or regeneration of the same path is a delivered file,
 * while another child's output is not.
 */
export interface DeliverableRequirement {
  path: string;
  owners: readonly DeliverableOwner[];
}

export interface DeliverableOwner {
  runId: string;
  /** Present for a subagent execution; absent for the parent Run. */
  subagentId?: string;
}

export interface DeliverableCompletionStore {
  listWorkspaceFileRevisions(sessionId: string): WorkspaceFileRevision[];
  /** The published artifact bytes, not the workspace stat, decide empty/present. */
  getArtifactVersion(sessionId: string, versionId: string): { content: { size: number } } | undefined;
}

export interface DeliverableCompletionEntry {
  path: string;
  state: "missing" | "empty" | "present";
}

export interface DeliverableCompletion {
  complete: boolean;
  required: DeliverableCompletionEntry[];
}

/** A cancelled, failed or timed-out child no longer binds the run's delivery. */
const DEAD_SUBAGENT_STATUSES: ReadonlySet<Subagent["status"]> = new Set(["cancelled", "failed", "timed_out"]);

/**
 * Requirements a child's Brief declares. At child completion only that child's
 * own declaration counts. At parent aggregation the parent Run is a second
 * owner: an explicit transfer or regeneration of the same path is delivery,
 * while a sibling child's same-named output is not.
 */
export function childDeliverableRequirements(
  subagent: Subagent,
  parentRunId: string,
  allowParentTransfer: boolean,
): DeliverableRequirement[] {
  if (DEAD_SUBAGENT_STATUSES.has(subagent.status)) return [];
  const childOwner = { runId: subagent.id, subagentId: subagent.id };
  return declaredDeliverablePaths([subagent]).map((path) => ({
    path,
    owners: allowParentTransfer ? [childOwner, { runId: parentRunId }] : [childOwner],
  }));
}

/**
 * The run's active requirements. A child that was cancelled, failed or timed
 * out is dropped: its task no longer governs completion, so a legitimate
 * cancellation or replanning does not demand an abandoned deliverable forever.
 * A replaced Brief is read from its current value only.
 */
export function runDeliverableRequirements(
  subagents: readonly Subagent[],
  runId: string,
): DeliverableRequirement[] {
  return subagents
    .filter((subagent) => subagent.parentTurnId === runId && !DEAD_SUBAGENT_STATUSES.has(subagent.status))
    .flatMap((subagent) => childDeliverableRequirements(subagent, runId, true));
}

function normalizePath(value: string): string {
  return value.trim().replace(/\\/gu, "/").replace(/^\.\//u, "").replace(/^\/+/u, "").replace(/\/+$/u, "");
}

/**
 * The workspace-relative path a revision recorded for one owner.
 *
 * A child writes under its private `subagents/<id>/` prefix. Only that exact
 * child's prefix is removed: a sibling's same-named file must not satisfy this
 * requirement. A parent-owned revision has no private prefix.
 */
function ownerRelativePath(revision: WorkspaceFileRevision, owner: DeliverableOwner): string | undefined {
  if (revision.runId !== owner.runId) return undefined;
  if (revision.subagentId !== owner.subagentId) return undefined;
  const path = normalizePath(revision.path);
  if (!owner.subagentId) return path;
  const prefix = `subagents/${owner.subagentId}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : undefined;
}

function latestDeclaration(
  revisions: readonly WorkspaceFileRevision[],
  owners: readonly DeliverableOwner[],
  requiredPath: string,
): WorkspaceFileRevision | undefined {
  const matching = revisions.filter((revision) => {
    // A plain execution write has no artifact version; only a declaration
    // proves the file was published as this run's deliverable.
    if (!revision.artifactVersionIds.length) return false;
    return owners.some((owner) => ownerRelativePath(revision, owner) === requiredPath);
  });
  return matching.toSorted((left, right) => left.createdAt.localeCompare(right.createdAt)).at(-1);
}

/**
 * Deterministic completion check for explicitly declared deliverable paths.
 *
 * It deliberately does not use `evaluateDeliverableCompleteness`: that check
 * answers "does this Session hold this path anywhere", which lets an old run or
 * a sibling child satisfy a requirement it never produced, and excludes a
 * version this Session explicitly revised from an artifact created elsewhere.
 * Here the identity is the recorded declaration (run/subagent + exact path).
 */
export function evaluateDeliverableCompletion(
  store: DeliverableCompletionStore,
  sessionId: string,
  requirements: readonly DeliverableRequirement[],
): DeliverableCompletion {
  const normalized = requirements.map((requirement) => ({
    path: normalizePath(requirement.path),
    owners: requirement.owners,
  })).filter((requirement) => requirement.path.length > 0);
  if (!normalized.length) return { complete: true, required: [] };
  const revisions = store.listWorkspaceFileRevisions(sessionId);
  const required = normalized.map((requirement) => {
    const latest = latestDeclaration(revisions, requirement.owners, requirement.path);
    if (!latest) return { path: requirement.path, state: "missing" as const };
    const publishedVersionId = latest.artifactVersionIds.at(-1);
    const published = publishedVersionId ? store.getArtifactVersion(sessionId, publishedVersionId) : undefined;
    // A workspace stat taken after CAS publication can describe a later file
    // state. The published artifact version is the identity that was declared.
    const size = published?.content.size ?? latest.size;
    return { path: requirement.path, state: size > 0 ? "present" as const : "empty" as const };
  });
  return { complete: required.every((entry) => entry.state === "present"), required };
}
