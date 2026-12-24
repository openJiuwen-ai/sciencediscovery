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

import type { EvidenceIdentifierType } from "./connectors.js";
import type { ExecutionLanguage, KernelMode, SandboxKind } from "./environment.js";
import type { ModelUsageStatus } from "./model-usage.js";
import type { EffectiveRuntimeSettings, ReviewerFeedbackPolicy, ReviewerSpecialistLevel } from "./runtime-settings.js";
import type { SandboxNetworkMode } from "./sandbox-network.js";

export interface CasObjectRef {
  hash: string;
  size: number;
}

export interface ExecutionRun {
  /** Immutable file tree in the API's local VersionStore. Historical runs may omit it. */
  workspaceSnapshot?: import("./environment.js").ScientificExecutionResult["workspaceSnapshot"];
  /** Canonical immutable shell context/result digest; rejects conflicting recovery commits. */
  resultDigest?: string;
  /** Historical runs recorded the accelerator device used, if any. */
  accelerator?: Record<string, unknown> | null;
  /** Historical runs may still record direct-v2 / systemd modes from older runners. */
  cgroupMode: "none" | "direct-v2" | "systemd-system" | "systemd-user" | "unavailable";
  /** Effective CPU cores bound for this execution; absent when unrestricted or historical. */
  assignedCpuCores?: number;
  /** Effective CPU affinity list recorded for this execution; absent when unrestricted or historical. */
  cpuAffinity?: string;
  code: CasObjectRef;
  createdFiles: string[];
  /** Historical runs created before managed environments may contain null. */
  environmentRevisionId: string | null;
  exitCode: number | null;
  finishedAt: string;
  id: string;
  kernelId: string;
  /** Historical runs created before persistent kernels may contain null. */
  kernelMode: KernelMode | null;
  /** Historical runs created before multi-language execution may contain null. */
  language: ExecutionLanguage | null;
  modifiedFiles: string[];
  /** Sandbox network mode of this run; historical rows always carry `"none"`. */
  networkPolicy: SandboxNetworkMode | "host";
  /**
   * The runner downgraded this run's network policy to `none` before launch
   * because the sandbox kind cannot enforce the snapshotted policy; see
   * `ScientificExecutionResult.networkPolicyDowngraded`.
   */
  networkPolicyDowngraded?: boolean;
  /** Sandbox network policy revision, when the run had a policy snapshot. */
  networkAccessRevision?: string;
  permissionEpochId: string;
  /**
   * Alias of the remote machine this execution ran on. Absent means it ran on
   * the machine hosting ScienceDiscovery, which stays the default even for a
   * Session that is allowed to use remote machines.
   */
  remoteHostAlias?: string;
  /** Stable selected Runner ID; absent on historical runs. */
  runnerId?: string;
  /**
   * CAS reference to the canonical JSON snapshot (sorted keys) of the effective
   * process environment the runner reported for this execution. `null` when the
   * runner failed before reporting one; absent on historical runs recorded
   * before environment provenance landed.
   */
  envSnapshot?: CasObjectRef | null;
  /** Historical runs recorded the compute resource profile they ran under. */
  resourceProfile?: Record<string, unknown>;
  runnerVersion: string;
  sandbox: SandboxKind | "none" | "unavailable";
  directAuthorization?: import("./environment.js").DirectExecutionAuthorization;
  sessionId: string;
  startedAt: string;
  /**
   * `cancelled` records a Runner execution that was interrupted mid-flight
   * because the agent run it belonged to was aborted — a user Stop or a run
   * timeout — rather than because the execution itself failed.
   *
   * `unconfirmed` records an execution whose outcome was never observed: the
   * Runner accepted the command but the status read was lost, so no committed
   * result proves how the command ended. It is neither a success nor a
   * failure. A later reconciliation may append the real outcome for the same
   * Execution ID; readers resolve the latest settled row for that ID.
   */
  status: "cancelled" | "failed" | "succeeded" | "unconfirmed";
  stderr: CasObjectRef;
  stdout: CasObjectRef;
  tool: "run_python" | "run_r" | "run_shell" | "run_direct_shell";
  /** Agent tool-call identifier that initiated this execution, when available. */
  toolCallId?: string;
  toolVersion: string;
  turnId: string;
  /**
   * Working directory the runner reported: `/workspace/subdir` where the
   * sandbox mounts the workspace there, and the workspace's host path under
   * Seatbelt, which mounts nothing (#2071). Historical runs recorded the
   * placeholder `workspace`; `unavailable` marks runs that failed before
   * execution.
   */
  workingDirectory: string;
}

export interface PromptContentRef extends CasObjectRef {
  messageId?: string;
  role: "assistant" | "system" | "user";
}

export interface PromptSkillRef {
  hash: string;
  id: string;
  /** Legacy manifests created before managed skills omit this field. */
  revision?: number;
  version: string;
}

export interface PromptSkillLibraryRef {
  contentHash: string;
  libraryId: string;
  versionId: string;
}

export interface PromptManifest {
  costUsd: number | null;
  createdAt: string;
  endpointHost: string;
  finishedAt: string;
  id: string;
  inputs: PromptContentRef[];
  model: string;
  modelProfileId: string;
  modelProfileName: string;
  inputTokens: number | null;
  outputTokens: number | null;
  provider: "openai-compatible";
  redactionStatus: "not-applied" | "not-required";
  response?: CasObjectRef;
  runtimeSettings: EffectiveRuntimeSettings;
  sessionId: string;
  /** Version-pinned skill libraries used to assemble this prompt. */
  skillLibraryRefs?: PromptSkillLibraryRef[];
  skillRefs: PromptSkillRef[];
  specialistRef?: { id: string; name: string };
  status: "failed" | "succeeded";
  systemPrompt: CasObjectRef & { version: string };
  totalTokens: number | null;
  turnId: string;
  usageStatus: ModelUsageStatus;
}

/** @deprecated Persisted compatibility for the removed Integrity/Semantic Reviewer. */
export interface ReviewFinding {
  code: string;
  evidenceRefs: string[];
  id: string;
  message: string;
  severity: "critical" | "warning";
  status: "open";
}

/** @deprecated Persisted compatibility for the removed Integrity/Semantic Reviewer. */
export interface ReviewRun {
  createdAt: string;
  findings: ReviewFinding[];
  finishedAt: string;
  id: string;
  kind: "integrity" | "semantic";
  modelProfileId?: string;
  promptManifestId?: string;
  sessionId: string;
  status: "failed" | "passed" | "warnings";
  turnId: string;
  trigger?: "automatic" | "manual";
}

export interface ArtifactReviewFinding {
  code: string;
  evidenceRefs: string[];
  id: string;
  message: string;
  severity: "critical" | "warning";
  status: "open";
}

/** Evidence strength required before Reviewer Specialist may make a source-level conclusion. */
export type EvidenceLevel = "E0" | "E1" | "E2" | "E3" | "E4";

/** A source-level conclusion. Strong conclusions must name issued EvidenceLocator ids. */
export type EvidenceAssessment = "SUPPORTED" | "PARTIALLY_SUPPORTED" | "CONTRADICTED" | "INCONCLUSIVE";

/** A bounded claim cut from one immutable Artifact version. */
export interface ReviewClaim {
  artifactVersionId: string;
  citationKeys: string[];
  id: string;
  kind: "citation" | "computation";
  requiredEvidenceLevel: EvidenceLevel;
  text: string;
}

/** Immutable, content-addressed source material used by a Reviewer assessment. */
export interface SourceSnapshot {
  availability: "available" | "denied" | "parse_failed" | "unavailable";
  evidenceLevel: EvidenceLevel;
  id: string;
  retrievedAt: string;
  snapshot: { hash: string; size: number };
  sourceId: string;
  sourceType: "abstract" | "artifact" | "code" | "dataset" | "execution" | "paper_metadata" | "paper_fulltext" | "supplement" | "table";
}

/** A bounded, stable position inside a locked source snapshot. */
export interface EvidenceLocator {
  excerpt: string;
  excerptHash: string;
  id: string;
  locator: {
    column?: string;
    executionId?: string;
    field?: string;
    line?: number;
    outputPath?: string;
    page?: number;
    paragraph?: number;
    row?: string;
    section?: string;
    table?: string;
  };
  snapshotId: string;
}

/** Persisted result of one claim checked against issued snapshots and locators. */
export interface SourceAssessment {
  assessment: EvidenceAssessment;
  claimId: string;
  locatorIds: string[];
  policyVersion: string;
  rationale: string;
}

export interface ArtifactReviewRun {
  artifactContentHash: string;
  artifactId: string;
  artifactLogicalName: string;
  artifactVersionId: string;
  checkpointId: string;
  /** Checks completed by this run. Older persisted MVP reviews omit it. */
  checks?: Array<"structure" | "citation" | "computation" | "completeness">;
  /**
   * Checks this run did NOT perform, each with the reason, so a partial review
   * cannot read as a complete one.
   *
   * A Quick review parses citation format and links provenance; it never reads
   * a source to decide whether a claim is supported. Without this field the
   * record said only "citation: passed" and "No findings", which readers and
   * the main Agent alike took as "the claims were checked" (#669). Declaring the
   * gap is the difference between a format pass and a claim-fidelity pass.
   */
  notChecked?: Array<{
    check: "claim_support" | "citation_identity" | "computation";
    reason: string;
  }>;
  createdAt: string;
  /**
   * Deterministic delivery-completeness verdict for the task this report
   * belongs to. `unconfirmed` means no authoritative deliverable requirement
   * was available, so the review must never be presented as an overall pass.
   */
  completeness?: ArtifactReviewCompleteness;
  /**
   * Requirement set the completeness verdict was computed against. It lets a
   * reused review tell "the same set, re-derived from live Artifacts" from "the
   * Brief changed since", so a changed set is re-decided instead of freezing the
   * verdict it once produced.
   */
  deliverableFingerprint?: string;
  decision: "ACCEPT_AND_PROCEED" | "REVISE_AND_RETRY" | "SKIPPED";
  finishedAt: string;
  findings: ArtifactReviewFinding[];
  id: string;
  /** Version-pinned graph references checked for this Artifact review. */
  provenanceRefs?: string[];
  /** Previous identical completed review reused without running checks again. */
  reusedFromReviewId?: string;
  /** Stable Deep input fingerprint used to avoid repeating an identical semantic review. */
  reviewFingerprint?: string;
  reviewerSpecialistVersion: string;
  /** Review capability used for this run. `smart` is retained for historical records. */
  reviewLevel?: "quick" | "smart" | "deep";
  /** Whether the Deep semantic stage completed or safely degraded to Quick. */
  smartStatus?: "completed" | "inconclusive";
  /** Safe, user-visible reason for an inconclusive Deep semantic stage. */
  smartDetail?: {
    code: "SMART_CITATION_INCONCLUSIVE" | "SMART_COMPUTATION_INCONCLUSIVE" | "SMART_SEMANTIC_INCONCLUSIVE" | "SMART_AGENT_OUTPUT_INVALID" | "SMART_EXECUTION_FAILED";
    message: string;
  };
  /** Smart-only findings retained separately so semantic conclusions can be safely reused. */
  smartFindings?: ArtifactReviewFinding[];
  /** Source-level Deep review records. Strong assessments always reference issued locators. */
  sourceAssessments?: Array<{
    assessment: SourceAssessment;
    claim: ReviewClaim;
    locators: EvidenceLocator[];
    snapshots: SourceSnapshot[];
  }>;
  /** Deep Citation runs each identifiable paper as a separately retryable task. */
  citationTasks?: Array<{
    attempts: number;
    findings: ArtifactReviewFinding[];
    key: string;
    label: string;
    message?: string;
    status: "completed" | "failed" | "inconclusive" | "reused";
  }>;
  sessionId: string;
  /** Computed on read (never persisted): a newer Artifact version exists than the reviewed one. */
  stale?: boolean;
  /** Computed on read (never persisted): id of that newer version, when one exists. */
  staleSinceVersionId?: string;
  status: "completed" | "failed";
  toolCallId?: string;
}

/** One task-required deliverable and whether the Session actually holds it. */
export interface ArtifactReviewDeliverable {
  /** Logical name of the matched Artifact, when one was found. */
  artifactLogicalName?: string;
  /** Version that satisfied the requirement, when one did. */
  artifactVersionId?: string;
  /** Requirement as declared by the task, e.g. `output/cl3/predictions.npy`. */
  path: string;
  state: "present" | "missing" | "empty";
}

/**
 * Delivery completeness of the task behind a report. It answers only
 * "is the required file there and non-empty", never "is the science right".
 */
export interface ArtifactReviewCompleteness {
  required: ArtifactReviewDeliverable[];
  /**
   * `brief` is the reviewed run's own declaration; `session-fallback` means that
   * run declared nothing and the Session's live declarations were used instead;
   * `none` means nothing was declared at all. Only `brief` is authoritative
   * enough to re-derive a reused verdict — a fallback describes other runs.
   */
  source: "brief" | "session-fallback" | "none";
  /**
   * Which declarations were enforced: `run` when the Briefs of the reviewed
   * run(s) were found, `session` when none of them declared anything and the
   * Session's live declarations were used instead. Recorded so a Session-wide
   * fallback stays observable instead of looking like a scoped check.
   */
  scope?: "run" | "session";
  status: "complete" | "incomplete" | "unconfirmed";
}

/**
 * A review that recorded no delivery verdict never checked delivery, so it must
 * not be presented as a delivery pass. A structure-only review is the one
 * exception: it only parses the file and claims nothing about delivery.
 *
 * The Reviewer feedback and the Reviewer panel both answer "was delivery
 * verified" through this one function: two independent readings of the same
 * record are how a card can say "passed" while the main-Agent record says the
 * scope was limited.
 */
export function reviewUnverifiedDelivery(
  review: Pick<ArtifactReviewRun, "checks" | "completeness">,
): boolean {
  if (review.completeness) return review.completeness.status !== "complete";
  return !isStructureOnlyReview(review);
}

/**
 * True when the review itself declared a check it did not perform.
 *
 * The Reviewer panel's verdict, its counters and the main-Agent record all have
 * to agree about the same review; this is the one predicate they read, so a
 * gap-bearing review cannot be labelled "passed" on the card while the record
 * says `SCOPE_LIMITED` (#669 review F3).
 */
export function reviewDeclaredGap(
  review: Pick<ArtifactReviewRun, "notChecked">,
): boolean {
  return (review.notChecked?.length ?? 0) > 0;
}

/** A review that only parsed the file: no citation, computation or delivery claim. */
export function isStructureOnlyReview(review: Pick<ArtifactReviewRun, "checks">): boolean {
  const checks = review.checks ?? [];
  return checks.length > 0 && checks.every((check) => check === "structure");
}

export interface ReviewCheckpoint {
  candidateArtifactVersionIds: string[];
  createdAt: string;
  finishedAt?: string;
  id: string;
  kind: "explicit";
  parentRunId?: string;
  reason: string;
  reviewedArtifactVersionIds: string[];
  sessionId: string;
  skippedArtifactVersionIds: string[];
  startedAt?: string;
  status: "cancelled" | "completed" | "failed" | "queued" | "running";
  toolCallId?: string;
}

export interface ReviewCheckpointRequest {
  artifactVersionIds?: string[];
  reason: string;
}

export interface ReviewCheckpointResult {
  checkpoint: ReviewCheckpoint;
  reviews: ArtifactReviewRun[];
}

/** A capability opt-out is not an executed review or a replaced artifact. */
export type ReviewerSkipReason = "specialist_disabled" | "automatic_review_disabled";

/** A durable, independently cancellable Reviewer Specialist work item. */
export interface ReviewerAuditTask {
  /** Exact artifact producing root Run. Automatic reviews use its frozen preferences; no timestamp inference. */
  sourceRunId?: string;
  artifactVersionIds: string[];
  /** The visible checkpoint card associated with this work item. Automatic
   * batches publish it only when the quiet window closes. */
  checkpointMessageId: string;
  checkpointPublishedAt?: string;
  createdAt: string;
  errorSummary?: string;
  /** Legacy task metadata; new tasks always use the read-only record policy. */
  feedbackPolicy: ReviewerFeedbackPolicy;
  finishedAt?: string;
  id: string;
  inputFingerprint: string;
  /** A cooldown can delay Deep automatic audits without blocking artifact delivery. */
  notBefore?: string;
  origin: "artifact_registered" | "manual";
  reviewIds?: string[];
  reviewLevel: ReviewerSpecialistLevel;
  sessionId: string;
  startedAt?: string;
  skipReason?: ReviewerSkipReason;
  status: "cancelled" | "completed" | "failed" | "queued" | "running" | "skipped" | "superseded";
  supersededBy?: string;
  toolCallId: string;
}

/** Whether completed review feedback reached the lead Agent's model input. */
export type ReviewFeedbackDeliveryStatus = "deferred" | "dropped" | "injected";

/**
 * Persistent delivery decision for one completed review batch. Every batch ends
 * with one of these records so a ready record that never reached a model has an
 * explicit, inspectable reason.
 */
export interface ReviewFeedbackDelivery {
  decidedAt: string;
  reason:
    | "live_run_waiting_for_turn_boundary"
    | "policy"
    | "run_ended_before_consumption"
    | "run_not_live"
    | "run_ended_before_injection"
    | "run_start"
    | "run_suspended"
    | "turn_boundary";
  runId?: string;
  status: ReviewFeedbackDeliveryStatus;
}

/**
 * Structured review output handed to the lead Agent. Every finding is persisted
 * (per-field bounded); the prompt renderer caps the visible list and reports
 * the omitted counts explicitly.
 */
export interface ReviewFeedback {
  artifactVersionIds: string[];
  consumedAt?: string;
  createdAt: string;
  /** Final/most recent delivery decision; absent only on legacy rows. */
  delivery?: ReviewFeedbackDelivery;
  feedbackFingerprint: string;
  id: string;
  /** Legacy metadata; newly completed reviews are always read-only. */
  policy: ReviewerFeedbackPolicy;
  reviewIds: string[];
  /** Complete location-preserving findings in critical-first order; display capping happens at render time. */
  findings: Array<Pick<ArtifactReviewFinding, "code" | "evidenceRefs" | "message" | "severity">>;
  sessionId: string;
  status: "consumed" | "dismissed" | "ready";
  summary: {
    critical: number;
    inconclusive: number;
    warning: number;
  };
  taskId: string;
}

export interface Claim {
  id: string;
  reviewRunId: string;
  sessionId: string;
  text: string;
  turnId: string;
}

export interface EvidenceLink {
  claimId: string;
  /** New global evidence reference. Optional until the evidence store migration lands. */
  evidenceItemId?: string;
  /** How the material relates to the claim. Legacy links implicitly support. */
  relation?: import("./evidence.js").EvidenceRelation;
  createdAt?: string;
  /** Legacy connector-only provenance fields remain readable during migration. */
  connectorInvocationId?: string;
  evidenceIdentifier?: string;
  evidenceType?: EvidenceIdentifierType;
  id: string;
}

/** How one file's lines changed in one execution. Computed when asked for, from
 *  the content the execution's workspace revision and its predecessor hold. */
export interface ExecutionFileLines {
  /** Lines in the later content that the earlier one did not have. */
  added: number;
  /** Lines in the earlier content that the later one does not have. */
  deleted: number;
  /** One side is not text; no line count describes the change. */
  binary?: true;
}

/** One execution record as the read route answers it: the stored record plus
 *  the line counts of the files it wrote, keyed by each file's workspace path. */
export interface SessionExecutionRun extends ExecutionRun {
  /** Whether each path the execution wrote is still in the Session workspace,
   *  from its live provenance record. A path omitted here is unknown (an older
   *  server), not absent. */
  existingFiles?: Record<string, boolean>;
  lineChanges?: Record<string, ExecutionFileLines>;
  /** The run's net change to each file it wrote, over the same span the file
   *  comparison opens. A run that writes a file twice shows one change here. */
  runLineChanges?: Record<string, ExecutionFileLines>;
}

/** One hunk of a file's line comparison, in the shape a unified diff reads. */
export interface FileDiffHunk {
  /** The old file's first line shown here; 0 when the hunk only adds lines at the start. */
  oldStart: number;
  /** Lines taken from the old file, context included. */
  oldLines: number;
  /** The new file's first line shown here; 0 when the hunk only removes lines at the start. */
  newStart: number;
  /** Lines taken from the new file, context included. */
  newLines: number;
  /** Each line begins with " " (unchanged), "-" (removed) or "+" (added). */
  lines: string[];
}

/**
 * One run's comparison of a workspace file with the content it held before the
 * run's first write.
 *
 * `binary`, `oversized` and `unavailable` carry no hunks: the first two are
 * files no line comparison describes or that the reader will not hold, and the
 * last is a file whose earlier content exists but cannot be read. `coarse` means
 * the texts were too different or too large to line up, so only the counts are
 * meaningful.
 */
export interface SessionFileDiff {
  added: number;
  /** Whether the file existed before the run's first write; false when the run
   *  created it, so every line is added. */
  before: boolean;
  coarse?: true;
  deleted: number;
  hunks?: FileDiffHunk[];
  kind: "binary" | "oversized" | "text" | "unavailable";
  path: string;
}
