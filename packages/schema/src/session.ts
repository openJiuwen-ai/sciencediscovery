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

import type {
  ArtifactAnnotation,
  ArtifactOrigin,
  ScientificArtifact,
  ScientificArtifactKind,
  ScientificArtifactVersion,
} from "./artifact-provenance.js";
import type { ConnectorId } from "./connectors.js";
import type { EvolveRun } from "./evolution.js";
import type { ExecutionOutcome, ManagedExecution } from "./execution.js";
import type { ModelRunInfo, ModelThinkingEffort, ModelThinkingMode } from "./model-usage.js";
import type { IdeaTreePhase, IdeaTreeRunSettingsSnapshot } from "./idea-tree.js";
import type { PermissionAction, PermissionRequest } from "./permission.js";
import type { ApprovalMode, PlanSnapshot } from "./plan.js";
import type { ArtifactReviewRun, PromptSkillLibraryRef, ReviewerSkipReason } from "./provenance.js";
import type { RemoteJob } from "./remote-job.js";
import type { EffectiveRuntimeSettings, EnabledSkillLibrary, IdeaTreeSettingsOverride, ReviewerSpecialistLevel, RuntimeSettingsOverrides, SessionReviewerSpecialistSettings, SkillSelectionMode, TimeoutKind } from "./runtime-settings.js";
import type { Subagent, SubagentStep, SubagentUsage } from "./subagent.js";

export const SESSION_TITLE_MAX_CHARACTERS = 24;
export const UNTITLED_SESSION_TITLE = "Untitled session";

export function fallbackSessionTitle(createdAt = new Date().toISOString()): string {
  const match = createdAt.match(/^\d{4}-(\d{2}-\d{2})T(\d{2}:\d{2})/);
  return match ? `Session ${match[1]} ${match[2]}` : UNTITLED_SESSION_TITLE;
}

export function createLocalSessionTitle(
  message: string,
  createdAt?: string,
  maxCharacters = SESSION_TITLE_MAX_CHARACTERS,
): string {
  const normalized = message.replace(/\s+/gu, " ").trim();
  if (!normalized) return fallbackSessionTitle(createdAt);
  const characters = Array.from(normalized);
  if (characters.length <= maxCharacters) return normalized;
  // A prefix is not a summary. Keep a neutral provisional title until the
  // background model can produce a complete phrase; never store UI ellipses.
  return fallbackSessionTitle(createdAt);
}

/**
 * Whether a Session still carries the provisional name its first message
 * earned: the untouched sentinel, or the neutral timestamp placeholder that a
 * long first message stores until background naming replaces it.
 */
export function isProvisionalSessionTitle(title: string, createdAt: string): boolean {
  return title === UNTITLED_SESSION_TITLE || title === fallbackSessionTitle(createdAt);
}

/** Persisted separately from archive state; archive/restore never unlocks evidence. */
export interface ScientificMemorySummary {
  kind: "summary";
  nodeCount: number;
  relationshipCount: number;
  nodeTypes: Array<{ label: string; count: number; examples: string[] }>;
  relationshipTypes: Array<{ type: string; count: number }>;
}

export interface ResearchSnapshot {
  operationId: string;
  packageChecksum: string;
  role: "imported_snapshot" | "research_copy";
  state: "importing" | "ready" | "failed";
  sessionIds: string[];
  createdAt: string;
  sourceSnapshotSessionId?: string;
  /** Server-owned immutable package relative to the data directory. */
  storagePath?: string;
  snapshotChecksum?: string;
  continuationAvailable?: boolean;
  /**
   * The package declared an immutable payload it did not carry (a version or CAS
   * object). The copy stays continuable, but it is not whole: results produced on
   * it are not reproducible (#1532).
   */
  continuationDowngraded?: boolean;
  /** The declared omissions that make the copy degraded, verbatim. */
  missingImmutableEvidence?: string[];
  /** Original package scope; copying does not recover omitted history. */
  exportLevel?: "necessary" | "complete";
  historyLimited?: boolean;
  omissions?: string[];
  /** Compact, non-restorable view when a package includes memory summary only. */
  scientificMemorySummary?: ScientificMemorySummary;
}

export interface ResearchContinuationOperation {
  id: string;
  sourceSessionId: string;
  sourceMessageId?: string;
  state: "copying" | "ready" | "failed";
  createdAt: string;
  sessionIds?: string[];
  entrySessionId?: string;
  error?: string;
}

export function isEvidenceSessionReadOnly(session: Pick<Session, "researchSnapshot"> | undefined): boolean {
  const snapshot = session?.researchSnapshot;
  return Boolean(snapshot && (snapshot.role === "imported_snapshot" || snapshot.state !== "ready"));
}

/** Pre-dispatch Runner failure handling; absent preserves immediate failure results. */
export type RunnerRecoveryPolicy = "ask" | "fail";

/**
 * The one unfinished run a Session row shows in the sidebar.
 *
 * A Session can hold several active runs (a running turn plus messages queued
 * behind it). The list route picks one by `blocked > running > queued`, so the
 * row never stacks more than one indicator. Terminal runs are never included:
 * the field is what the row draws, not a run history.
 */
export interface SessionActiveRun {
  id: string;
  status: Extract<SessionRunStatus, "blocked" | "queued" | "running">;
}

export interface Session {
  researchSnapshot?: ResearchSnapshot;
  /** The highest-priority unfinished run, for the sidebar's own row. */
  activeRun?: SessionActiveRun;
  /** Background-task counts for the sidebar row; absent when zero. */
  background?: { active: number; blocked: number; paused: number };
  /** Server-owned branch boundary; points to the immediate source, never a live link. */
  conversationBranch?: {
    sourceSessionId: string;
    sourceMessageId: string;
    inheritedMessageId: string;
    createdAt: string;
    omissions: string[];
  };
  approvalMode: ApprovalMode;
  /** Separate, opt-in authorization for reviewed low-risk Session configuration. */
  autoApplyLowRiskConfiguration?: boolean;
  archivedAt?: string;
  createdAt: string;
  /** Compatibility mirror of the effective enabledConnectorIds. */
  enabledConnectorIds: ConnectorId[];
  /** Compatibility mirror of the effective enabledSkillIds. */
  enabledSkillIds: string[];
  id: string;
  /** Compatibility mirror of the effective modelId. */
  modelId?: string;
  /** Compatibility mirror of the effective conversation thinking effort. */
  thinkingEffort?: ModelThinkingEffort;
  /** Compatibility mirror of the effective conversation thinking mode. */
  thinkingMode?: ModelThinkingMode;
  permissionEpochId: string;
  projectId: string;
  /** @deprecated Legacy Semantic Review catalog compatibility; no runtime reviewer consumes it. */
  reviewModelId?: string;
  /** @deprecated Legacy Semantic Review catalog compatibility. */
  reviewCriteria: string[];
  /** @deprecated Legacy Semantic Review catalog compatibility. */
  reviewMode: "auto" | "manual";
  /**
   * Independent Session selection from the global remote catalog. Absent means the
   * Session inherits the Project list; an empty array means this Session may not
   * use any remote machine. Legacy selections implicitly include local execution.
   */
  remoteRunnerHostIds?: string[];
  runnerIds?: string[];
  runnerRecovery?: RunnerRecoveryPolicy;
  /** Enables automatic Reviewer Specialist tasks for this Session only. */
  reviewerAutomaticReviewEnabled: boolean;
  /** Quick is the default; Deep adds semantic verification for this Session. */
  reviewerSpecialistLevel: ReviewerSpecialistLevel;
  /** @deprecated Legacy Semantic Review catalog compatibility; no runtime reviewer consumes it. */
  semanticReviewEnabled: boolean;
  settingsOverrides: RuntimeSettingsOverrides;
  specialistId?: string;
  title: string;
  updatedAt: string;
}

/**
 * Reference kind for composer/Markdown-chip links. `artifact` / `session` /
 * `skill` are explicit composer mentions. `workspace_file` is a file attached
 * to a user turn from its Session workspace.
 * `evidence` / `artifact` / `sourcefile` / `dbrecord` are the memory-graph chip
 * kinds that let a final report's prose cite graph nodes — `declare_claim`'s
 * chip_map produces these (a Paper is never cited directly: the report cites an
 * Evidence node that was extracted from it; an uploaded non-PDF data file is
 * cited as a SourceFile; a database record this session retrieved via db_search
 * is cited as a DbRecord). The alias → node-id map is persisted on the report
 * Artifact version's `references` so the chips survive reloads.
 * `local_path` is a local file or folder the user picked as read-only context;
 * it names an absolute host path and is never copied into the Session workspace.
 */
export type ComposerReferenceKind = "artifact" | "session" | "skill" | "workspace_file" | "local_path" | "evidence" | "sourcefile" | "dbrecord";

export const MAX_MESSAGE_ATTACHMENTS = 20;
/** The admission ceiling for context references on one message (attachments
 *  are counted separately). Local-path context shares this bound with the
 *  composer's other non-attachment references. */
export const MAX_CONTEXT_REFERENCES = 16;

export interface ComposerReference {
  createdInSessionTitle?: string;
  id: string;
  kind: ComposerReferenceKind;
  label: string;
  origin?: ArtifactOrigin;
  path?: string;
  /** For `local_path` references: whether the selected path is a single file
   *  or a directory. Absent on references written before the field existed. */
  pathKind?: "file" | "directory";
  projectId?: string;
  /** For evidence/sourcefile/dbrecord memory chips, the Session that owns the
   *  cited node. A report may cite a node created in another Session of the
   *  same project; the citation card reads it from this Session instead of the
   *  report's. Absent on chip references persisted before it was recorded. */
  sessionId?: string;
  /** For artifact chips, pins the exact version cited by the claim. */
  version?: number;
}

/** One retained record behind a runtime wake, in the shape the UI presents:
 * what finished and how, never the model-facing text about it. `sourceId` is
 * the Execution or timer id the activity panel can be pointed at. */
export interface RuntimeNoticeRecord {
  agentId: string;
  kind: "execution" | "timer" | "background";
  /** Reminder text the owner wrote for itself; timers only; for background
   *  tasks the terminal notice the platform wrote. */
  message?: string;
  /** How the run ended, when it is not what `state` alone says: a command that
   * exited non-zero is a completed execution whose work failed. Executions
   * only; absent on records written before the field existed. */
  outcome?: ExecutionOutcome;
  runnerId?: string;
  sourceId: string;
  /** Outcome recorded when the notice was delivered; executions only. */
  state?: ManagedExecution["state"];
}

/** Runtime-originated records delivered with a turn: completed background
 * Executions and fired timers. `prompt` is model-facing text and is never the
 * user-visible message body; the counts and `records` let the UI summarize
 * it without parsing that text. `records` is absent on notices persisted
 * before it existed. */
export interface RuntimeNotice {
  executions: number;
  prompt: string;
  records?: RuntimeNoticeRecord[];
  /** Set when this wake follows a genuinely interrupted run: that run's id.
   *  Deliberately distinct from EvolveRun.resumedFromRunId, which means an
   *  evolve run continuing another evolve run. */
  wakeAfterRunId?: string;
  /** 1-based attempt number in the wake chain; the interrupted run is attempt 1. */
  wakeAttempt?: number;
  timers: number;
  /** Terminal notices from background tasks delivered with this turn. */
  backgrounds?: number;
}

/** How the application started a turn on its own, when nobody typed it.
 *
 *  `auto_continue` and `auto_resume` are the evolve continuations: the client
 *  carried a `--no-confirm` design past an automatic checkpoint card, or past
 *  a turn that ended with no card at all. A request may declare one of these —
 *  it never names a stored `kind` itself — and the server records the turn as
 *  `auto_continue_notice`, so the transcript, the exports and the Session's
 *  own research goal can tell it from something a person wrote. */
export type ClientTurnOrigin = "auto_continue" | "auto_resume";

export interface ChatMessage {
  /** Durable conversational-configuration card; independent of task runs. */
  configurationRequestId?: string;
  annotations?: ArtifactAnnotation[];
  content: string;
  createdAt: string;
  id: string;
  /** The answer was cut short by the reader pressing Stop, and what reached the
   *  transcript is the part that had been written.
   *
   *  It is a state, not a category, which is why it is a field beside `kind`
   *  rather than another `kind`: the message is still an ordinary assistant
   *  message, it simply did not get to finish. The model reads it as history —
   *  that is the whole point, so the next turn continues from where this one
   *  stopped instead of starting over — and the transcript marks it so a reader
   *  can tell a finished answer from a stopped one. */
  interrupted?: boolean;
  /** `auto_continue_notice` is a turn the client sent to carry an unattended
   *  evolve design forward. It holds the instruction the model reads, but it is
   *  not something a person typed, so the transcript draws it as a client
   *  notice rather than as the reader's own message. */
  kind?: "message" | "review_notice" | "reviewer_checkpoint" | "timeout_notice" | "wake_notice" | "configuration_notice" | "auto_continue_notice" | "steer";
  /** The run this steer was injected into. Set only on `kind: "steer"`, so a
   *  reload can place the message in the turn it guided rather than at the end
   *  of the conversation. */
  runId?: string;
  /** `rejected` means the turn ended before a model request carried this
   *  steer. It stays in the transcript as the record of the attempt, but the
   *  next run's prompt skips it: the client queues the same words, and
   *  replaying both would give the model the instruction twice. Absent means
   *  delivered (or still in flight). */
  steerStatus?: "rejected";
  modelId?: string;
  modelName?: string;
  /** Canonical provider transcript for this assistant turn. It is replayed to
   * the configured model but is not used as the user-visible message body. */
  modelContext?: Array<Record<string, unknown>>;
  references?: ComposerReference[];
  /** Runtime records that rode along with this turn. The model input re-attaches
   * `prompt`; the transcript keeps it out of `content` so a runtime wake is
   * never rendered as something the user typed. */
  runtimeNotice?: RuntimeNotice;
  reviewerCheckpoint?: {
    error?: string;
    /** Persisted live progress for the current Reviewer Specialist stage. */
    progress?: {
      artifactLogicalName: string;
      artifactCompleted?: number;
      artifactTotal?: number;
      completed: number;
      failed: number;
      phase?: "quick" | "preparing" | "computation" | "citation";
      queued: number;
      running?: string;
      total: number;
    };
    skipReason?: ReviewerSkipReason;
    status: "completed" | "failed" | "running" | "skipped";
    toolCallId: string;
  };
  role: "assistant" | "user";
  timeout?: {
    kind: TimeoutKind;
    reason: string;
    timeoutMs: number;
  };
}

export interface SessionDetail extends Session {
  messages: ChatMessage[];
  /** True while the Session has stopped its queue: the Stop gate is closed
   *  and at least one untouched waiting row remains held in the queue.
   *
   *  Internal state only (#2622). No surface renders it as a badge, hint or
   *  button — the queue rows stay exactly as they were — and the Web client
   *  ignores it. The desktop reads it to avoid following a held row after a
   *  stop and to make the row's 立即发送 a direct send while the queue is held. */
  queuePaused?: boolean;
}

export interface WorkspaceFile {
  modifiedAt: string;
  path: string;
  previewKind?: ScientificArtifactKind;
  provenance?: WorkspaceFileProvenanceSummary;
  size: number;
}

export type WorkspaceFileOrigin =
  | "agent"
  | "mcp-download"
  | "remote-compute"
  | "subagent"
  | "system"
  | "tool"
  | "unknown"
  | "upload";

export type WorkspaceFileOriginMeta = Record<string, boolean | number | string | null>;

export interface WorkspaceFileProvenanceSummary {
  fileId: string;
  origin: WorkspaceFileOrigin;
  recordedAt: string;
  revisionId: string;
}

/** Stable logical identity of one file while it remains in a Session workspace. */
export interface WorkspaceFileRecord {
  createdAt: string;
  currentRevisionId: string;
  deletedAt?: string;
  id: string;
  path: string;
  projectId: string;
  sessionId: string;
  /** Snapshot used when the source Session is later deleted. */
  sessionTitle: string;
  updatedAt: string;
}

/** Immutable attribution for one observed content state of a Workspace file. */
export interface WorkspaceFileRevision {
  publicationSequence?: number;
  artifactVersionIds: string[];
  contentHash?: string;
  createdAt: string;
  executionRunId?: string;
  fileId: string;
  id: string;
  modifiedAt: string;
  origin: WorkspaceFileOrigin;
  originMeta?: WorkspaceFileOriginMeta;
  parentRevisionId?: string;
  path: string;
  projectId: string;
  runId?: string;
  sessionId: string;
  size: number;
  subagentId?: string;
  toolCallId?: string;
  toolName?: string;
}

export interface WorkspaceFileRevisionInput {
  /** Trusted local Runner receipt. Not a user-supplied ordering number. */
  publicationVersion?: { pool: "agent-state"; digest: `sha256:${string}`; size: number; mediaType: string };
  artifactVersionId?: string;
  contentHash?: string;
  executionRunId?: string;
  mode: "link" | "observe" | "write";
  modifiedAt: string;
  origin: WorkspaceFileOrigin;
  originMeta?: WorkspaceFileOriginMeta;
  parentRevisionId?: string;
  path: string;
  runId?: string;
  size: number;
  subagentId?: string;
  toolCallId?: string;
  toolName?: string;
}

export interface WorkspaceFileSourceSession {
  deleted: boolean;
  id: string;
  title: string;
}

export interface WorkspaceFileLineageEntry {
  fileId: string;
  origin: WorkspaceFileOrigin;
  path: string;
  revisionId: string;
  session: WorkspaceFileSourceSession;
}

export interface WorkspaceFileArtifactLink {
  artifactId: string;
  name: string;
  version: number;
  versionId: string;
}

export interface WorkspaceFileProvenance {
  artifacts: WorkspaceFileArtifactLink[];
  currentRevision: WorkspaceFileRevision;
  file: WorkspaceFileRecord;
  lineage: WorkspaceFileLineageEntry[];
  revisions: WorkspaceFileRevision[];
  sourceSession: WorkspaceFileSourceSession;
}

export type WorkbenchSearchResultKind = "artifact" | "project" | "session";

/** Why an artifact's body was not searched, in the words the searchability
 *  predicate uses: `binary` — its type is not text; `not_text` — neither the type
 *  nor the extension says it is; `too_large` — text, but over the ceiling. */
export type ArtifactContentUnsearchableReason = "binary" | "not_text" | "too_large";

export interface WorkbenchSearchResult {
  /** A one-line English description; the fields below carry its parts for a client that shows them in its own language. */
  detail: string;
  id: string;
  kind: WorkbenchSearchResultKind;
  label: string;
  path?: string;
  projectId: string;
  sessionId?: string;
  projectName?: string;
  /** For an artifact: the title of the Session that created it, absent when that Session was deleted. */
  sessionTitle?: string;
  /** For a Session matched by its message text: the newest matching line, clipped
   *  around the needle and including ellipses when it was cut. The scan and its
   *  per-Session caps run from the newest turn backwards, so this is the line a
   *  reader is most likely to remember writing. Both clients render it under the
   *  label; `detail` alone is their Project line. */
  snippet?: string;
  /** For an artifact found by its **name** when the query could not read its
   *  body: why. Set only when the body is genuinely unsearchable, so a client
   *  can say "content not searchable (binary file)" rather than leave the reader
   *  wondering why a row that matched has no matching line. Absent when the body
   *  was searched, when it is searchable text and the name is what matched, and
   *  on every row that is not an artifact. */
  contentUnsearchable?: ArtifactContentUnsearchableReason;
  archived?: boolean;
  origin?: ArtifactOrigin;
  /** When this row last changed, so a client can order a group newest first:
   *  a Session's own stamp, an artifact's, or — for a Project — the stamp of
   *  the newest Session inside it. The route promises no order of its own. */
  updatedAt?: string;
}

export interface WorkbenchSearchResponse {
  hasMore: boolean;
  limit: number;
  offset: number;
  results: WorkbenchSearchResult[];
  total: number;
}

export interface ToolTrace {
  /** Structured tool arguments as issued by the model. */
  args?: Record<string, unknown>;
  /** Full structured tool result details, when the tool provides them. */
  details?: unknown;
  id: string;
  /** Serialized tool arguments; carried by tool.started and kept by the timeline. */
  input?: string;
  /** Only set by pre-stream records that were truncated at emission. */
  inputTruncated?: boolean;
  name: string;
  /** Inline result text; only present on pre-stream records. New records reference a stream. */
  output?: string;
  /** Total characters of the tool result stored in the referenced stream. */
  outputChars?: number;
  /** Child stream holding the full tool output, e.g. "tool-<toolCallId>". */
  outputStream?: string;
  outputTruncated?: boolean;
  /** Bounded final-result evidence retained in the main stream for collapsed replay. */
  preview?: string;
  /** Actual returned literature records for this result, never provider total hits. */
  paperCount?: number;
  status: "completed" | "failed" | "running";
  summary?: string;
}

export type SessionRunStatus =
  | "queued"
  | "running"
  | "blocked"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

/** Why a run is parked in `blocked`, and which pending request resolves it.
 *  Older records predate the field and omit it. Cleared on every terminal
 *  status: a finished run must not claim to still be waiting. */
export type SessionRunBlockedReason =
  | { kind: "permission"; requestId: string }
  | { kind: "configuration"; requestId: string };

/**
 * What a run was last waiting on when it ended (#1765).
 *
 * `blockedReason` cannot answer this: it is cleared the moment the run stops
 * being parked, so a turn that ended *because* an authorization went unanswered
 * left no trace of which question it was. This field is the terminal record of
 * that wait, separate from the live `blocked` state so the two never disagree
 * about whether the run is still waiting.
 *
 * Only written when a wait is what ended the run, at the moment the run reaches
 * a terminal status. Absent everywhere else, and absent on records written
 * before it existed.
 */
export interface SessionRunEndedOn {
  kind: "permission";
  /** The request the run was waiting on. */
  requestId: string;
  action: PermissionAction;
  resource: string;
  /** How the wait ended. `expired` is a question nobody answered; `cancelled`
   *  is a wait the run's own teardown cut short. Only `expired` is written
   *  today: an aborted wait leaves the request `cancelled` and the run ends
   *  through its ordinary cancellation exit, which is already legible from the
   *  run's own status. The `cancelled` member stays for records written by
   *  versions that did attribute it, so an old record still reads correctly. */
  outcome: "cancelled" | "expired";
  /** The wait limit in force, in ms; 0 was unbounded. Absent when the request
   *  predates the field. */
  waitTimeoutMs?: number;
}

/**
 * What the runtime actually saw when it resolved the Skill workflow profiles
 * for a run (#2803). Recorded so a missing or skipped profile declaration is
 * visible on the run instead of silently changing the requested workflow.
 */
export interface SessionRunWorkflowDiagnostics {
  /** Total profiles declared across the resolved workflow-capable Skills. */
  profilesAvailable: number;
  /** Skills that declared valid profiles, with the profile ids they offer. */
  workflowSkills: Array<{ skillId: string; profiles: string[] }>;
  /** Resolved Skills whose package declares no metadata.execution_profiles. */
  missingProfiles: string[];
  /** Resolved Skills with malformed profiles that were skipped as unrequested. */
  invalidProfiles: string[];
  /** Skills requested explicitly by `/` references or recalled from Skill Libraries. */
  requestedSkillIds: string[];
}

/**
 * #3170: how one run's main Agent calls the model. An RL training gateway
 * needs to tell the Agent's own reasoning apart from auxiliary model calls
 * (a session title, a context-compaction summary), and must never be handed
 * a second answer for a request it already answered. Both are per-run, so a
 * bounded rollout and a normal run can share one Session.
 */
export interface RunModelCallPolicy {
  /** Skip auxiliary model calls: the session keeps its provisional title and
   *  context compaction prunes instead of summarizing. The Agent's own turns
   *  are unaffected. */
  disableAuxiliaryCalls?: boolean;
  /** Automatic resends per model request after a connection error, 429 or
   *  5xx, from 0 to {@link MAX_RUN_MODEL_RETRIES}. `0` fails fast instead of
   *  resending, which is what a rollout wants when its gateway cannot
   *  deduplicate by request id. Absent: the environment default applies. */
  modelRequestRetries?: number;
}

/** Upper bound for {@link RunModelCallPolicy.modelRequestRetries}. */
export const MAX_RUN_MODEL_RETRIES = 5;

export interface SessionRun {
  /** Host-validated, request-scoped workflow stages, retained across continuations. */
  workflowSelection?: { skillId: string; skillHash: string; profiles: string[] };
  /** #3170: the per-run model-call policy this run was created with, frozen at
   *  creation so a settings change cannot alter a run already queued. */
  modelCallPolicy?: RunModelCallPolicy;
  /** Snapshot of available, missing, invalid and requested workflow profiles. */
  workflowDiagnostics?: SessionRunWorkflowDiagnostics;
  /** Trusted notification context, never accepted from SendMessageRequest. */
  notificationDelivery?: {
    sessionId: string; agentId: string; epoch: number; agentEpoch: number;
    notifications: Array<{ id: string; sessionId: string; agentId: string; kind: "execution" | "timer" | "background"; sourceId: string; message: string; createdAt: number; readAt?: number }>;
  };
  automaticWake?: boolean;
  /** The interrupted run this automatic wake follows. Absent for every other run. */
  wakeAfterRunId?: string;
  /** 1-based attempt number in a wake chain; the interrupted run is attempt 1. */
  wakeAttempt?: number;
  /** Server-created continuation after a conversational configuration request. */
  configurationContinuation?: { requestId: string; sourceRunId: string; connectorName: string };
  /** Durable model/tool boundary for resuming this same run after a configuration decision. */
  configurationCheckpoint?: {
    requestId: string;
    /** Legacy inline checkpoint. New checkpoints use the immutable CAS record. */
    history?: Array<Record<string, unknown>>;
    historyRef?: { pool: "agent-state"; digest: `sha256:${string}`; size: number; mediaType: string };
    stopGeneration: number;
    committedAt: string;
  };
  /** True only while this run is durably parked for its configuration decision. */
  configurationWait?: boolean;
  configurationResume?: { requestId: string; decision: "apply" | "dismiss"; connectorName: string };
  configurationNoticeMessageId?: string;
  /** Set at each transition into `blocked`, cleared when the run resumes or
   *  reaches a terminal status. Absent on records written before it existed. */
  blockedReason?: SessionRunBlockedReason;
  /** The authorization wait that ended this run, when one did (#1765).
   *
   *  Written at the same moment the run reaches a terminal status, and only
   *  when an unanswered authorization is what stopped it. A run that waited on
   *  a question and then carried on — because the question was answered, or
   *  because something else stopped it later — does not carry this: the field
   *  states why the run ended, not that a wait happened somewhere inside it. */
  endedOn?: SessionRunEndedOn;
  /** The client's own automatic continuation that queued this run, when nobody
   *  typed the turn. The scheduler rebuilds the request it executes from this
   *  record, so without it the origin would be lost between queueing and the
   *  write that marks the message; the transcript also reads it to know that
   *  the question it leads with is not the reader's own. */
  clientOrigin?: ClientTurnOrigin;
  annotationIds: string[];
  assistantMessageId?: string;
  /** The run whose turn boundary read this run's message, once one has.
   *
   *  A delivered run is still `queued` — that is how the scheduler finds the run
   *  it is meant to execute when nothing else answered the message. But a message
   *  the running answer took in at its next turn boundary is already being
   *  answered by that run, so starting this one would hand the model the same
   *  sentence a second time and produce a second answer to it. This names the
   *  run that owns the answer, so the scheduler leaves this run alone.
   *
   *  Written when the boundary pulls the message, not when the message is
   *  written: a message that is written but never pulled still has to be
   *  answered, and the scheduler is what does that. */
  consumedByRunId?: string;
  /** The id the message this press becomes will be written under.
   *
   *  Decided when the press is claimed, in the same mutation that spends the
   *  request, so the two writes that follow — writing the row, then naming it —
   *  can be done in either order and survive a failure between them. A message
   *  already written under this id is this run's question whatever became of the
   *  naming write, so the next reader finds it instead of appending a second
   *  copy. Absent until a press is claimed. */
  deliveryMessageId?: string;
  createdAt: string;
  error?: string;
  finishedAt?: string;
  id: string;
  /** One-run inference endpoint override (Issue #3167): lives and dies with
   *  this run, never written back to Session settings or the model catalog. */
  inferenceOverride?: InferenceOverride;
  prompt: string;
  queueOrder: number;
  references: ComposerReference[];
  retryOfRunId?: string;
  sessionId: string;
  settingsSnapshot: EffectiveRuntimeSettings & IdeaTreeRunSettingsSnapshot & {
    /** Frozen when queued; absent only for legacy persisted runs. Global Reviewer enablement remains a live gate. */
    sessionReviewer?: SessionReviewerSpecialistSettings;
  };
  /** Version-pinned skill libraries declared as prompt sources for this run. */
  skillLibraryRefs?: PromptSkillLibraryRef[];
  /** Interface locale that requested this run, retained across queueing. */
  uiLocale?: "zh-CN" | "en";
  startedAt?: string;
  /** Set when the reader pressed ↑ on this queued run: the message is meant to
   *  enter the conversation at the running answer's next turn boundary rather
   *  than wait for the head of the queue.
   *
   *  It is a request, not a status: the run stays `queued` until it is actually
   *  handed over, so withdrawing is only clearing this field and the run is
   *  exactly where it was — `queueOrder` is never touched by either move. The
   *  timestamp is what tells an in-flight hand-off apart from a request that
   *  arrived after the delivery already happened.
   *
   *  Persisted rather than kept in memory so a restart between the press and
   *  the boundary does not silently drop the request. */
  sendNowRequestedAt?: string;
  /** Set when this run was queued by a Host scheduled task delivery. */
  scheduleDelivery?: { scheduleId: string; scheduleTitle: string; dueAt: string };
  /** Set when the Session's queue is held (Stop closed the wake gate and
   *  waiting rows remain) and this run was sent while it was: a new message
   *  typed during the hold, or a waiting row whose 立即发送 was pressed.
   *
   *  The run is sent directly — it starts on its own and does not wait for the
   *  held queue, and it does not reopen the gate: the old waiting rows stay
   *  held after it ends. Absent on every ordinary run. Persisted in the run
   *  record (no migration: absent means false). */
  directSend?: boolean;
  /** Per-run main-Agent limits frozen at enqueue time (#3168). Absent on runs
   *  without them, which therefore behave exactly as before. */
  agentLimits?: RunAgentLimits;
  status: SessionRunStatus;
  userMessageId?: string;
  webForceRefresh?: boolean;
}

/** Producer identity and immutable evidence; createdAt on the envelope is storage time. */
export interface AgentEventEvidence {
  agentId: string;
  agentRunId: string;
  requestExecutionId: string;
  recordedAt: string;
  endedAt?: string;
  turn: number;
  responseId?: string;
  contextRef?: { pool: "agent-state"; digest: `sha256:${string}`; size: number; mediaType: string };
  stateRef?: { pool: "agent-state"; digest: `sha256:${string}`; size: number; mediaType: string };
}

/** Counts at the model-client boundary; UTF-8 bytes are not provider tokens. */
export interface ModelInputMetrics {
  requestId: string;
  responseId?: string;
  toolsSchemaBytes: number;
  systemPromptBytes: number;
  deferredToolCount: number;
  /**
   * Deferred tools this run already handed to the model inside a rejection.
   * They can execute without ever appearing in `tools`, so a reader that only
   * compares `visibleToolCount` with the calls it saw would under-account for
   * what the model actually knew. Add this to `visibleToolCount` to recover the
   * set the model could act on.
   */
  disclosedToolCount: number;
  selectedSkillCount: number;
  visibleToolCount: number;
}

export interface SkillFallbackObservation {
  skillId: string;
  stage: "available" | "used";
  reason: "import-failed" | "missing-import-result" | "compatibility-reader";
  toolName?: "read_skill" | "read_skill_resource";
}

export type ModelBudgetTokenSource = "env" | "model-config" | "model-policy" | "default";

export interface ModelBudgetSources {
  modelContextTokens: ModelBudgetTokenSource;
  outputReserveTokens: ModelBudgetTokenSource;
  windowTokens?: "env";
}

/**
 * Per-turn context-budget evidence: the effective window/reserve and their
 * source, the assembler's input estimate, and the provider-billed input so
 * estimate error is measurable from the persisted run record.
 */
export interface ModelUsageContextBudget {
  actualInputTokens: number;
  deviationRatio: number;
  deviationTokens: number;
  estimatedInputTokens: number;
  maxInputTokens: number;
  modelContextTokens: number;
  outputReserveTokens: number;
  sources: ModelBudgetSources;
  windowTokens?: number;
}

export type RunStreamEvent = { evidence?: AgentEventEvidence } & (
  | { type: "model.input"; agentId: string; metrics: ModelInputMetrics }
  | { type: "skill.fallback"; agentId: string; fallback: SkillFallbackObservation }
  | { type: "mcp.readiness"; summary: string; agentId?: string }
  /** Evidence with no chat equivalent. Bodies remain in immutable CAS objects. */
  | { type: "agent.record"; name: "context.captured" | "state.committed" | "model.completed" | "context_recovery" | "preamble_continuation";
      payloadRef?: { pool: "agent-state"; digest: `sha256:${string}`; size: number; mediaType: string } }
  /**
   * A tool-using turn stopped on a preamble and was continued once (#1583).
   * The transcript draws one line for it; `stalled` means the continuation also
   * stopped on a preamble and no further invocation followed.
   */
  | { type: "turn.continued"; stalled?: boolean }
  /**
   * One model turn's provider-reported usage, persisted as it arrives.
   *
   * The run's usage ledger holds one row per invocation with the invocation's
   * totals (#1109); without this record a reviewer could not recompute that row
   * from the record directory, and this channel used to be consumed and dropped
   * before it was ever written.
   */
  | { type: "model.usage"; turn: number; usage: {
      cacheReadTokens?: number | null;
      cacheWriteTokens?: number | null;
      inputTokens: number;
      outputTokens: number;
      reasoningTokens?: number | null;
      totalTokens: number;
    }; contextBudget?: ModelUsageContextBudget }
  /**
   * The run's effective no-progress bound, frozen when it started (#1630).
   *
   * This is the same value the executor arms its idle deadline with, so a
   * client can say how much of the server's real budget is left without
   * inventing an ETA. `0` means the bound is disabled; absent means the record
   * predates the field and the bound is unknown.
   */
  | { idleTimeoutMs?: number; model: ModelRunInfo; runId: string; settings: EffectiveRuntimeSettings; steerSupported?: boolean; type: "run.started" }
  /**
   * The server paused (`paused: true`) or resumed the run's no-progress idle
   * deadline for a wait outside the run (#1630): an approval, a subagent, a
   * runner or MCP readiness wait, a live configuration wait, a token renewal,
   * or internal maintenance that must not count as a stall. The transcript
   * hides its quiet-time note while paused so a paused budget is never shown
   * as overdue.
   */
  | { paused: boolean; type: "run.idle_deadline" }
  /** A user message injected into the running turn. It is persisted before the
   *  event, so a reload reads the message even if this frame is lost. */
  | { message: ChatMessage; type: "run.steered" }
  /** The model request actually carried the steer. */
  | { messageId: string; type: "run.steer.applied" }
  /** The run ended before the steer reached a model request; the client may
   *  queue the same text as a normal next turn. */
  | { content: string; messageId: string; reason: "run_ended" | "not_deliverable"; type: "run.steer.rejected" }
  | { session: Session; type: "session.updated" }
  /**
   * The Session's approval policy was switched while this run's timeline was the
   * one being written. Recorded only for a real change, so a replay reads back
   * when the policy moved and in which direction; the tool calls after it are
   * judged by `approvalMode`.
   */
  | {
      approvalMode: ApprovalMode;
      permissionEpochId: string;
      previousApprovalMode: ApprovalMode;
      type: "session.approval_mode.changed";
    }
  | { run: SessionRun; type: "run.queued" }
  | { reason?: string; run: SessionRun; status: SessionRunStatus; type: "run.status" }
  /** The workspace listing at the moment of cancellation, in the same shape
   *  `run.completed` carries. A run stopped before the model's `declare_artifact`
   *  call leaves its files in the workspace with no artifact version, so the
   *  reader needs the list to decide what to publish. Absent on records written
   *  before the field existed, and when the listing itself could not be read. */
  | { files?: WorkspaceFile[]; reason?: string; runId: string; type: "run.cancelled";
      /** The last model-turn text produced before the cancel, if any (#3171). */
      finalReply?: RunFinalReply | null;
      stopReason?: Extract<RunStopReason, "cancelled">; }
  | { droppedEvents: number; type: "run.history.truncated" }
  | { phase: "thinking"; turn: number; type: "agent.phase" }
  | { delta: string; responseId?: string; turn: number; type: "assistant.thinking.delta" }
  | { content: string; responseId?: string; truncated?: boolean; turn: number; type: "assistant.thinking.snapshot" }
  | { delta: string; responseId?: string; type: "assistant.delta" }
  | { content: string; responseId?: string; truncated?: boolean; type: "assistant.snapshot" }
  /**
   * One actual model invoke attempt begins. Its text/thinking deltas and the
   * matching assistant.response.settled carry the same `responseId`, so the
   * timeline can keep one Markdown container even when audit events (e.g. an
   * approval-policy switch) interleave. Old records predate the identity and
   * omit it entirely.
   */
  | { responseId: string; turn: number; type: "assistant.response.started" }
  /**
   * The model invoke attempt settled (completed, failed, or was aborted).
   * Terminal for that response only; the run may continue with a new identity.
   */
  | { responseId: string; turn: number; type: "assistant.response.settled" }
  | { nodeId?: string; phase: IdeaTreePhase; treeId?: string; type: "idea_tree.phase" }
  | { trace: ToolTrace; type: "tool.started" }
  | { trace: ToolTrace; type: "tool.completed" }
  | { chunk: string; toolCallId: string; type: "tool.output"; progress?: boolean }
  /**
   * A deferred tool's schema was handed to the model as part of a rejection,
   * without the tool ever appearing in the request's `tools` array.
   *
   * Recorded separately from `tool.completed` because it is a disclosure, not
   * an execution: the audit question is "what did the model know when it made
   * this call", and folding it into the failed call's payload makes that
   * unanswerable once the transcript is replayed.
   */
  | { agentId: string; schemaBytes: number; toolCallId: string; toolName: string; type: "tool.schema_disclosed" }
  | { changedPaths: string[]; files: WorkspaceFile[]; type: "workspace.changed" }
  | { artifact: ScientificArtifact; type: "artifact.upserted"; version?: ScientificArtifactVersion }
  | { plan: PlanSnapshot; type: "plan.updated" }
  | { subagent: Subagent; type: "subagent.updated" }
  | { step: SubagentStep; subagentId: string; type: "subagent.step" }
  | { subagentId: string; type: "subagent.usage"; usage: SubagentUsage }
  | { job: RemoteJob; type: "remote_job.proposed" }
  /** An evolution search the agent designed and started from inside the
   *  conversation. The card renders in the transcript where it was asked
   *  for, so the search sits next to the sentence that motivated it. */
  | { run: EvolveRun; type: "evolve_run.created" }
  | { researchId: string; type: "idea_research.created" }
  | { request: PermissionRequest; type: "permission.required" }
  | { request: PermissionRequest; type: "permission.resolved" }
  /**
   * An approval mode auto-approved an action for one execution without showing
   * a card. Always Allow publishes sandbox egress this way; Auto publishes the
   * read-only decision it made, with its reason. Publishing the authorization
   * itself keeps those grants readable in the transcript after a reload; it
   * never changes the approval policy. Auto's `command` carries the examined
   * command or tool arguments after the same credential redaction the card
   * uses, so it may still contain non-credential arguments.
   */
  | {
      /** The action, when the source distinguishes more than sandbox egress. */
      action?: PermissionAction;
      /** Auto only: the command or tool arguments the policy examined, so the
       *  transcript can name what was let through, not just why. */
      command?: string;
      /** The Agent that asked: "main" or "subagent:<id>". */
      agentId: string;
      authorizationId: string;
      executionId: string;
      /** Sandbox egress only: the hosts the execution was allowed to reach. */
      hosts?: string[];
      purpose?: string;
      /** Auto only: the policy's one-sentence reason. */
      reason?: string;
      resource?: string;
      /** The owning run, repeated here so the record is self-describing. */
      runId: string;
      runnerId?: string;
      /** The grant only widens the one execution that consumes it. */
      scope: "execution";
      source: "always_allow" | "auto";
      type: "permission.auto_authorized";
    }
  | { review: ArtifactReviewRun; type: "artifact_review.completed" }
  /**
   * A persisted Reviewer Specialist card changed while a main-agent tool call
   * is still in progress.  This lets the conversation render the same live
   * card used by a manual review rather than a generic tool-call placeholder.
   */
  | { message: ChatMessage; type: "reviewer_checkpoint.updated" }
  | RunCompletedEvent
  | RunCancelledEvent
  | RunFailedEvent);

/**
 * Every stable failure class, as a value so a test can require that each one has
 * a message in both locales. A new class reaches the UI only after its wording
 * lands, which is what keeps a blank failure card from shipping.
 */
export const RUN_FAILURE_CODES = [
  "SESSION_MODEL_UNAVAILABLE",
  "content-policy",
  "context-window-exceeded",
  "invalid-tool-call",
  "model-credential-missing",
  "hyperbot-unconfigured",
  "rate-limited",
  "semantic-error",
  "server-error",
  // Named for the stream stopping, not for the run being "interrupted": a run
  // status already uses that word for a run the reader or a restart stopped,
  // and one surface cannot carry both meanings. Do not fold these back into
  // `stream-interrupted`.
  "stream-dropped",
  "stream-unreadable",
  "timeout",
  "transport-error",
  "unauthorized",
  // The main Agent spent its per-run model-turn budget (#3168). Shares the
  // stop-reason vocabulary with #3171; the subagent twin is `turn_capped`.
  "turn-limit",
] as const;

/**
 * Stable failure classes for a run. The classification accompanies the original
 * error text rather than replacing it, so callers can branch on a code while
 * the user still sees what the provider actually said.
 */
export type RunFailureCode = (typeof RUN_FAILURE_CODES)[number];

/**
 * Every reason a run can stop, as a value so consumers can validate an
 * incoming `stopReason` without hard-coding the list.
 */
export const RUN_STOP_REASONS = [
  "completed",
  "no_answer",
  "token_truncated",
  "turn_limit",
  "failure",
  "timeout",
  "cancelled",
] as const;

/**
 * Why a run stopped, for a consumer that must branch on the outcome without
 * reading a human-readable message. `errorCode` says *which* error a failure
 * was; `stopReason` says *what kind of end* the run had, so a scorer can tell
 * "the model answered" from "the model never answered" from "the run broke".
 */
export type RunStopReason = (typeof RUN_STOP_REASONS)[number];

/**
 * The main agent's final reply: the text of its last model turn only. Earlier
 * turns are intermediate ("suggest A, call a tool, choose B" reports B), tool
 * output and thinking never enter it, and the system notice written when the
 * model produced no text is not a reply. `turn` is the turn that produced it.
 */
export interface RunFinalReply {
  text: string;
  turn: number;
}

export interface RunCompletedEvent {
  /** The accumulated assistant text, kept for display; may mix turns. */
  files: WorkspaceFile[];
  message: ChatMessage;
  /** Absent when the last model turn produced no text. */
  finalReply?: RunFinalReply | null;
  stopReason?: Extract<RunStopReason, "completed" | "no_answer" | "token_truncated">;
  type: "run.completed";
}

export interface RunCancelledEvent {
  files?: WorkspaceFile[];
  /** The last model-turn text produced before the cancel, if any. */
  finalReply?: RunFinalReply | null;
  reason: string;
  stopReason?: Extract<RunStopReason, "cancelled">;
  type: "run.cancelled";
}

export interface RunFailedEvent {
  error: string;
  errorCode: RunFailureCode;
  files?: WorkspaceFile[];
  /** The last model-turn text produced before the failure, if any. */
  finalReply?: RunFinalReply | null;
  /**
   * `turn_limit` when the agent ran out of turns, `token_truncated` when the
   * model was cut off by its output limit and could not recover; every other
   * failure is `failure`.
   */
  stopReason?: Extract<RunStopReason, "failure" | "turn_limit" | "token_truncated">;
  type: "run.failed";
}

export interface SessionRunEvent {
  createdAt: string;
  event: RunStreamEvent;
  runId: string;
  sequence: number;
  sessionId: string;
}

export interface CreateSessionRequest {
  /** Compatibility shortcut for settingsOverrides.modelId. */
  modelId?: string;
  approvalMode?: ApprovalMode;
  autoApplyLowRiskConfiguration?: boolean;
  reviewCriteria?: string[];
  reviewMode?: "auto" | "manual";
  remoteRunnerHostIds?: string[];
  runnerIds?: string[];
  runnerRecovery?: RunnerRecoveryPolicy;
  settingsOverrides?: RuntimeSettingsOverrides;
  specialistId?: string;
  title?: string;
}

/** `POST /api/sessions/<id>/move` body: the Project the Session moves to. */
export interface MoveSessionRequest {
  projectId: string;
}

export interface UpdateSessionRequest {
  approvalMode?: ApprovalMode;
  autoApplyLowRiskConfiguration?: boolean;
  enabledConnectorIds?: ConnectorId[];
  enabledSkillLibraries?: EnabledSkillLibrary[];
  enabledSkillIds?: string[];
  /** Idea Tree parameters overridden for this Session only; the fields left out
   *  keep the global value. `null` clears the override, so the Session inherits
   *  the global settings again. */
  ideaTreeOverride?: IdeaTreeSettingsOverride | null;
  modelId?: string;
  reviewCriteria?: string[];
  reviewMode?: "auto" | "manual";
  /** Set to null to drop the override and inherit the Project's allowed machines. */
  remoteRunnerHostIds?: string[] | null;
  runnerIds?: string[] | null;
  runnerRecovery?: RunnerRecoveryPolicy;
  reviewModelId?: string;
  reviewThinkingEffort?: ModelThinkingEffort;
  semanticReviewEnabled?: boolean;
  skillSelectionMode?: SkillSelectionMode;
  specialistId?: string | null;
  thinkingEffort?: ModelThinkingEffort;
  thinkingMode?: ModelThinkingMode;
  title?: string;
}

/**
 * The thinking choices the Session's effective model accepts — the same ones
 * the composer offers — so a client can refuse a value the model would not
 * honor instead of letting it be narrowed silently.
 */
export interface SessionThinkingControls {
  efforts: ModelThinkingEffort[];
  /** Absent when the Session resolves to no model. */
  modelId?: string;
  modelName?: string;
  modes: ModelThinkingMode[];
  supported: boolean;
}

/** Per-run inference endpoint override (Issue #3167). Scoped to the one Run
 *  that carries it: it never writes Session settings, the model catalog, or the
 *  global default, so concurrent rollouts can each target their own gateway
 *  path (for example `/sessions/A/v1` and `/sessions/B/v1`).
 *
 *  A credential supplied with the run is NOT part of this record: it is stored
 *  encrypted through the store secret key in `run_inference_secrets` and is
 *  readable only by the run that owns it. `hasApiToken` says whether one is
 *  stored; the token itself never appears in run reads or exports. */
export interface InferenceOverride {
  /** Full inference base URL for this run; its path is preserved on every
   *  model call (`endpointRoot` only trims a trailing endpoint suffix). */
  baseUrl: string;
  /** Model name sent to the endpoint; defaults to the session model's name. */
  model?: string;
  /** Whether a per-run credential is stored (encrypted) for this run. */
  hasApiToken?: boolean;
}

/** The override a caller sends on `POST /api/sessions/:id/runs`: the record
 *  half plus the credential. The credential is written encrypted to the store
 *  secret channel and never stored on the run record, so run reads and package
 *  exports carry no secret. */
export interface InferenceOverrideRequest extends InferenceOverride {
  /** Credential for this run; when present it replaces the stored model token. */
  apiToken?: string;
}

/**
 * Per-run limits that govern the main Agent for one run only (#3168).
 *
 * A caller (RL training / evaluation) can bound the model budget, restrict the
 * tools the main agent may use, disable subagents and forbid waiting on human
 * input, without persisting anything on the Session: a later run that omits
 * `agentLimits` keeps its default behavior. Every field is optional; an absent
 * field changes nothing.
 */
export interface RunAgentLimits {
  /** Exact tool names the main Agent may call. Absent = unrestricted; `[]` = no tools. */
  allowedToolNames?: string[];
  /** Stop waiting on any human input: approvals/privilege prompts are auto-denied, not paused on. */
  disableHumanInput?: boolean;
  /** Forbid spawning subagents (denies `task`, `list_specialists`, `propose_remote_job`). */
  disableSubagents?: boolean;
  /** Maximum model turns for the main Agent (1..MODEL_TURN_CEILING). Absent = default bound. */
  maxModelTurns?: number;
}

/** The highest `maxModelTurns` the native loop can honor (mirrors `MODEL_TURN_CEILING`). */
export const MAX_RUN_MODEL_TURNS = 128;

export interface SendMessageRequest {
  annotationIds?: string[];
  /** Per-run limits for the main Agent (#3168). Absent keeps default behavior. */
  agentLimits?: RunAgentLimits;
  /** Set only by the application, never by a person typing: the turn the client
   *  sent on its own, and which ending sent it. See `ClientTurnOrigin`. */
  clientOrigin?: ClientTurnOrigin;
  content: string;
  /** #3170: per-run model-call policy for the run this message creates. */
  modelCallPolicy?: RunModelCallPolicy;
  /** One-run inference endpoint override (Issue #3167); absent keeps the
   *  session model's endpoint and credentials. */
  inferenceOverride?: InferenceOverrideRequest;
  references?: ComposerReference[];
  /** Version-pinned skill libraries the application used to assemble this prompt. */
  skillLibraryRefs?: PromptSkillLibraryRef[];
  /** Interface locale of the client that sent this message; sets the report
   *  language when the request does not explicitly ask for one. */
  uiLocale?: "zh-CN" | "en";
  webForceRefresh?: boolean;
}

export interface CreateSkillEvolutionRunRequest {
  targetLibraryId?: string;
}

/** Stop also disables automatic wakeups when no foreground run is active. */

export interface CancelRunResult {
  cancelled: boolean;
  runId?: string;
  sessionId: string;
}

export interface UploadFileRequest {
  content: string;
  path: string;
}

export type WorkspaceConflictPolicy = "reject" | "overwrite" | "rename";

export interface WorkspaceUploadItemResult {
  error?: string;
  hash?: string;
  originalName: string;
  path?: string;
  /** Byte size of the uploaded content; absent on failed entries. */
  size?: number;
  status: "created" | "overwritten" | "renamed" | "failed";
}

export interface WorkspaceUploadResult {
  errors: Array<{ error: string; name: string }>;
  files: WorkspaceFile[];
  uploaded: WorkspaceUploadItemResult[];
}

export interface WorkspaceCapabilities {
  maxFileBytes: number;
  maxRequestBytes: number;
  maxWorkspaceBytes: number;
}

export interface ApiError {
  code?: string;
  details?: Record<string, unknown>;
  error: string;
}
