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

import type { ConfigurationCapabilityId, ConfigurationValues, SkillLibrary } from "@sciencediscovery/schema";
import { INHERITABLE_CONFIGURATION_FIELDS } from "./configuration/inherit-fields.js";
import { canonical as canonicalConfiguration, ConfigurationError } from "./configuration/validation.js";
import { filterEnabledMcpSources } from "@sciencediscovery/mcp-sources";
import type { ConfigurationLiveActivation, ConfigurationSnapshot } from "./configuration/types.js";
import { normalizeSpecialistAllowedTools, normalizeSpecialistRuntime } from "./specialist-runtime/config.js";
import type { ConfigurationScope, ConfigurationValues as ScopedConfigurationValues } from "@sciencediscovery/schema";
import { DEFAULT_MODEL_API_VARIANT, DEFAULT_MODEL_DISCOVERY, effectiveRunnerIds, isEvidenceSessionReadOnly, neverAutoApproves, normalizePermissionDescription, refusesMatchingGrant, specialistCapabilityAccess } from "@sciencediscovery/schema";
import { AsyncLocalStorage } from "node:async_hooks";
import { AUTO_APPROVAL_GRANT_CANNOT_ANSWER, decideAutoApproval, ExecutionBlocks, type AutoApprovalPlatform } from "@sciencediscovery/governance";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { appendFile, mkdir, open, readFile, readdir, realpath, rm, stat, truncate, writeFile } from "node:fs/promises";
import { createReadStream, readFileSync, realpathSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { mergePluginSettings } from "@sciencediscovery/plugin-sdk";
import { replaceFile } from "./atomic-file.js";
import { readJsonArray } from "./transient-read.js";
import { installedPlugins } from "./plugins/catalog.js";
import { externalWorkspaceStatus, resolveExternalWorkspaceRoot, type ExternalWorkspaceStatus } from "./store/external-workspace.js";
import { apiLog } from "./logging.js";
import { PluginControl } from "./plugins/control.js";
import { canonicalize, markExternalWorkspaceRoot, resetExternalWorkspaceCoordination, unmarkExternalWorkspaceRoot, type AgentStateRef, VersionStore, RefStore, workspaceHeadName, withWorkspaceMutation, withWorkspaceAdmission, withWorkspaceRetirement, checkpointRetiredWorkspace, WorkspaceRetirementBusyError, WorkspaceRetirementConflictError } from "@sciencediscovery/cas";
import { dirname, isAbsolute, posix, relative, resolve, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AgentNotifications } from "./agent-notifications.js";
import { ScheduleService } from "./schedule/service.js";
import { ShellExecutions } from "./shell-executions.js";
import { WorkspaceTransfers } from "./workspace-transfers.js";
import type { ConnectorConfigurationRequest } from "@sciencediscovery/schema";

import { ConfigurationRepository } from "./configuration/repository.js";
import { ConfigurationCredentialBridge } from "./configuration/credential-bridge.js";
import { configurationDecisionReady } from "./configuration/interaction-wait.js";
import { nativeConfigurationChoiceRecord, nativeRunOverlay } from "./configuration/native-choices.js";

// Explicitly reviewed public, read-only source. New connectors are never auto-authorized by default.
export function isAutoApplicableConnector(connectorId: string): boolean {
  return connectorId === "pubmed";
}

import type {
  ChatMessage,
  ArtifactReviewRun,
  ReviewerAuditTask,
  ReviewFeedback,
  ReviewFeedbackDelivery,
  ArtifactAnnotation,
  ArtifactDerivation,
  ArtifactOrigin,
  ArtifactOriginMeta,
  ArtifactExtractionJob,
  ArtifactJob,
  ArtifactPlan,
  CasObjectRef,
  Claim,
  ComposerReference,
  CreateRemoteJobRequest,
  CreateArtifactAnnotationRequest,
  CreateSpecialistRequest,
  DecideRemoteJobRequest,
  Subagent,
  SubagentInput,
  UpdateSubagentBriefRequest,
  ConnectorId,
  CreateModelProfileRequest,
  DeletionImpact,
  Environment,
  EnvironmentRevision,
  EnvironmentSourceSettings,
  EffectiveRuntimeSettings,
  ExecutionRun,
  EvidenceLink,
  EvidenceItem,
  CreateProxyServerRequest,
  IdeaTreeSettings,
  IdeaTreeSettingsDetails,
  IdeaTreeSettingsOverride,
  McpProxyPolicies,
  MemoryGraphSettings,
  MemoryGraphSettingsDetails,
  McpInvocation,
  ModelApiProtocol,
  ModelConnectivityTestRecord,
  ModelEndpointFacts,
  ModelFactOverrides,
  ModelUsageAnalyticsFilters,
  ModelUsageAnalyticsSummary,
  ModelInvocationUsage,
  ModelRunInfo,
  ModelProfile,
  ModelProvider,
  ModelThinkingEffort,
  ModelThinkingMode,
  CreateModelProviderRequest,
  UpdateModelProviderRequest,
  PaperAcquisition,
  PaperVisionRun,
  PermissionAction,
  PermissionAuthorization,
  PermissionAuthorizationSource,
  PermissionDecision,
  PermissionDescription,
  PermissionDirectoryMount,
  PermissionEpoch,
  PermissionGrant,
  PermissionGrantScope,
  PermissionRequest,
  PromptManifest,
  Project,
  ProxyDefaultPolicy,
  ProxyPolicy,
  ProxyServer,
  ProxySettingsDetails,
  ResolvedProxy,
  RemoteHostCapabilities,
  RemoteHostConnectionKind,
  RemoteHostEndpoint,
  RemoteHostTarget,
  RemoteJob,
  RemoteWorkspaceSyncRecord,
  ReviewRun,
  SessionReviewerSpecialistSettings,
  ReviewerSpecialistLevel,
  ReviewerSpecialistSettings,
  ResolvedRuntimeSettings,
  RuntimeSettingsDetails,
  RuntimeSettingsField,
  RuntimeSettingsOverrides,
  RuntimeSettingsSource,
  Session,
  SessionActiveRun,
  SessionDetail,
  SessionRun,
  SessionThinkingControls,
  SessionRunEvent,
  SessionRunStatus,
  IdeaTreeRunSettingsSnapshot,
  SessionUsageSummary,
  GlobalModelUsageSummary,
  ScientificArtifact,
  ScientificArtifactKind,
  ScientificArtifactVersion,
  SessionArtifactOutput,
  SessionListState,
  SkillDeletionImpact,
  SkillSelectionMode,
  SandboxNetworkAccess,
  SandboxNetworkSettings,
  GithubAccessSettings,
  UpdateGithubAccessSettingsResult,
  Specialist,
  SystemQuotaSettings,
  SystemTimeoutSettings,
  TimeoutKind,
  UpdateIdeaTreeSettingsRequest,
  UpdateMcpProxyPoliciesRequest,
  UpdateMemoryGraphSettingsRequest,
  UpdateEnvironmentSourceSettingsRequest,
  UpdateModelProfileRequest,
  UpdateProjectRequest,
  UpdateProxyServerRequest,
  UpdateProxySettingsRequest,
  UpdateSessionRequest,
  UpdateSpecialistRequest,
  UpdateWebSettingsRequest,
  WebSettingsDetails,
  WorkspaceFile,
  WorkspaceFileProvenance,
  WorkspaceFileProvenanceSummary,
  WorkspaceFileRecord,
  WorkspaceFileRevision,
  WorkspaceFileRevisionInput,
  ResolvedModelPricing,
} from "@sciencediscovery/schema";
import {
  LOCAL_RUNNER_ID,
  INBOX_PROJECT_KIND,
  INBOX_PROJECT_NAME,
  DEFAULT_ENABLED_CONNECTOR_IDS,
  DEFAULT_SANDBOX_NETWORK_SETTINGS,
  DEFAULT_SKILL_SELECTION_MODE,
  DEFAULT_SYSTEM_QUOTA_SETTINGS,
  DEFAULT_REVIEWER_SPECIALIST_LEVEL,
  DEFAULT_REVIEWER_FEEDBACK_POLICY,
  DEFAULT_REVIEWER_SPECIALIST_SETTINGS,
  DEFAULT_SESSION_REVIEWER_SPECIALIST_SETTINGS,
  DEFAULT_SYSTEM_TIMEOUT_SETTINGS,
  DEFAULT_MEMORY_GRAPH_SETTINGS,
  DEFAULT_WEB_SETTINGS,
  WEB_KEY_PROVIDERS,
  type WebKeyProvider,
  REVIEWER_SPECIALIST_LEVELS,
  REVIEWER_FEEDBACK_POLICIES,
  SKILL_SELECTION_FIELDS,
  epochDirectoryMounts,
  epochSandboxNetworkAccess,
  UNTITLED_SESSION_TITLE,
  createLocalSessionTitle,
} from "@sciencediscovery/schema";
import {
  DEFAULT_SUBAGENT_MAX_TURNS,
  DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
} from "@sciencediscovery/orchestration";

import { SCIENTIFIC_ARTIFACT_KIND_SET, resolveScientificArtifactKind } from "@sciencediscovery/schema";
import {
  constrainCatalogThinking,
  getModelProviderPreset,
  lookupModelCatalog,
  MODEL_API_VARIANTS,
  modelThinkingControls,
  resolveModelFacts,
} from "@sciencediscovery/schema";
import {
  DEFAULT_ENVIRONMENT_REVISION_ID,
  defaultEnvironmentRevision,
  defaultShellEnvironmentRevision,
  isSystemEnvironmentRevisionId,
} from "@sciencediscovery/executor";
import { toolOutputStoreRoot } from "@sciencediscovery/tools";
import { normalizeWorkspaceRelativePath } from "@sciencediscovery/workspace";
import { summarizeGlobalModelUsage, summarizeModelUsage, summarizeModelUsageAnalytics, usageDialectOf } from "./model-usage.js";
import { normalizeEnvironmentSourceSettings } from "./environment-sources.js";
import { BUNDLED_SKILL_IDS } from "@sciencediscovery/specialist";
import { BUILTIN_SPECIALISTS } from "@sciencediscovery/specialist";
import { normalizeSubagentBrief } from "./subagent-brief.js";
import {
  emptyCatalog,
  ENVIRONMENT_PROXY_SERVER_ID,
  environmentProxyServer,
  hasOwn,
  isRecord,
  type Catalog,
} from "./store/catalog.js";
import { proxyEnvironmentDetails, resolveProxyEnvironment, resolveProxyPolicy, type ProxyRegistryView } from "@sciencediscovery/data-source";
import {
  cleanLabel,
  createPermissionEpoch,
  parsePermissionAuthorization,
  permissionMatcherResource,
  directCommandClass,
} from "@sciencediscovery/governance";
import {
  normalizeSandboxNetworkSettings,
  resolveSandboxNetworkSettings,
  sandboxNetworkAccess,
} from "./store/sandbox-network.js";
import { normalizeGithubAccessUpdate } from "./store/github-access.js";
import {
  decryptModelApiToken,
  decryptSecretValue,
  encryptModelApiToken,
  encryptSecretValue,
  modelSecretKey,
  normalizeApiToken,
  normalizeModelConnectivityTestRecord,
  normalizeModelConnectivityTimeoutMs,
  normalizeModelEndpointFacts,
  normalizeModelFactOverrides,
  validateLiveModel,
} from "./store/secrets.js";
import {
  normalizePersistedRemoteHost,
  normalizePersistedSessionRemoteRunners,
  normalizeRemoteHostEndpoint,
  normalizeSshPort,
  remoteRunnerUnusableReason,
  type RemoteHostSecretKind,
} from "./store/remote-hosts.js";
import { openSshPublicKey } from "@sciencediscovery/executor";
import { planStandaloneProfileMigration, providerSecretKey, validateLiveProvider } from "./store/providers.js";
import {
  knownConnectorIdSet,
  normalizeIdeaTreeSettings,
  normalizeMcpProxyPolicies,
  normalizeMemoryGraphSettings,
  normalizeNpuDeviceSelections,
  normalizeProxyDefaultPolicy,
  normalizeProxyPolicy,
  normalizeProxyUrl,
  normalizeQuotaSettings,
  normalizeRuntimeSettings,
  normalizeTimeoutSettings,
  normalizeWebSettings,
  PROXY_SERVER_KINDS,
  resolveIdeaTreeSettings,
  resolveQuotaSettings,
  RUNTIME_SETTINGS_FIELDS,
  withoutIdeaTreeOverride,
  withoutSkillSelection,
} from "./store/settings.js";
import {
  normalizePersistedSubagent,
  normalizeSubagentInputPaths,
  normalizeSubagentInputSources,
  normalizeSubagentAnalysisFields,
} from "./store/subagents.js";
import {
  assertValidStreamId,
  MAIN_RUN_STREAM,
  parseStreamLine,
  type RunStreamLine,
} from "./store/run-streams.js";

export { MAIN_RUN_STREAM } from "./store/run-streams.js";

/** Bytes examined when repairing a torn stream tail; a partial record is the
 *  last line, so a window this size is far larger than any single event. */
const TORN_TAIL_SCAN_BYTES = 8 * 1024 * 1024;
const NEWLINE_BYTE = 0x0a;

/** How long shutdown waits for in-flight array writes before it says it gave up.
 *  Far longer than a write takes, far shorter than a person's patience with a
 *  hung quit. */
const WRITE_DRAIN_TIMEOUT_MS = 10_000;

/** Said in front of an answer the reader stopped mid-sentence, in the history
 *  the model reads.
 *
 *  Without it the model treats a half-written paragraph as a finished one and
 *  keeps building on whatever it had guessed at that point. With it, the draft
 *  is still usable — the model can literally continue the sentence — but the
 *  guesses in it are marked as guesses.
 *
 *  It is deliberately not part of the stored message: the transcript draws
 *  `ChatMessage.content` verbatim, and the reader would see (and copy, and
 *  export) an English sentence about the model in front of the answer they
 *  stopped — including in a Chinese UI. The note is added where the model input
 *  is assembled instead, so it reaches the model and only the model. */
export const INTERRUPTED_DRAFT_NOTE = "The user stopped this answer partway through. Below is the part that had been written, kept so you can continue from where it stopped. Treat anything in it as unverified: it was not checked before the answer was cut off.";

const SESSION_DATA_CATEGORIES = [
  "messages",
  "execution records",
  "provenance and reviews",
  "connector and evidence records",
  "configuration proposals",
  "paper records",
  "workspace files",
] as const;

interface StagedDeletion {
  entries: Array<{ source: string; staged: string }>;
  root: string;
  sessionIds: string[];
  scopes: string[];
  projectId?: string;
  committed?: boolean;
}

type MoveStorageKind = "session" | "idea-research" | "idea-trees";

/** One rename in a Session move. A crash between the rename and the catalog
 *  flip is resolved by reading which Project the catalog names for the
 *  Session: committed means finish into `target`, otherwise restore `source`. */
interface StagedMoveEntry {
  kind: MoveStorageKind;
  source: string;
  staged: string;
  target: string;
}

interface StagedMove {
  entries: StagedMoveEntry[];
  fromProjectId: string;
  root: string;
  sessionId: string;
  toProjectId: string;
}

export interface MoveSessionResult {
  movedArtifactIds: string[];
  session: Session;
}

/** Post-commit side effects for a moved Session; mirrors are idempotent. */
export interface MoveCommittedEvent {
  artifactIds: string[];
  fromProjectId: string;
  sessionId: string;
  toProjectId: string;
}

/**
 * A Project starts with every installed skill on.
 *
 * The three keys are written explicitly rather than left to the global
 * default, so the Project carries the choice it was made with and a later
 * change to 全局 › 技能 does not silently move it. `all` with no libraries
 * mounted is "everything installed", which is what a user who has not
 * curated anything means by not having curated anything.
 */
function withDefaultProjectSkillSettings(input: RuntimeSettingsOverrides): RuntimeSettingsOverrides {
  if (
    hasOwn(input, "enabledSkillIds")
    || hasOwn(input, "enabledSkillLibraries")
    || hasOwn(input, "skillSelectionMode")
  ) {
    return input;
  }
  return {
    ...input,
    enabledSkillIds: [],
    enabledSkillLibraries: [],
    skillSelectionMode: "all",
  };
}

/** How two Project names are compared: the whitespace `cleanLabel` collapses
 *  is collapsed here too, and case is ignored, because the sidebar cannot
 *  tell "Notes" from "notes" apart any better than the user can. */
function projectNameKey(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

function normalizeProjectDescription(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value !== "string") throw new SessionStoreHttpError("Project description must be a string", 400);
  const description = value.trim();
  if (description.length > 2_000) throw new SessionStoreHttpError("Project description must be at most 2000 characters", 400);
  return description;
}

function requiredLabel(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`${field} is required`);
  const cleaned = cleanLabel(value, "");
  if (!cleaned) throw new Error(`${field} is required`);
  return cleaned;
}

function requiredText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string") throw new Error(`${field} is required`);
  const cleaned = value.trim();
  if (!cleaned) throw new Error(`${field} is required`);
  if (cleaned.length > maxLength) throw new Error(`${field} must be 1-${maxLength} characters`);
  return cleaned;
}

function remotePath(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`${field} is required`);
  const path = value.trim();
  if (!path.startsWith("/") || path.includes("\0") || path.includes("\n") || path.length > 2_000) {
    throw new Error(`${field} must be an absolute remote POSIX path of at most 2000 characters`);
  }
  return path;
}

function isReviewerSpecialistLevel(value: unknown): value is ReviewerSpecialistLevel {
  return typeof value === "string"
    && (REVIEWER_SPECIALIST_LEVELS as readonly string[]).includes(value);
}

function isReviewerFeedbackPolicy(value: unknown): value is import("@sciencediscovery/schema").ReviewerFeedbackPolicy {
  return typeof value === "string"
    && (REVIEWER_FEEDBACK_POLICIES as readonly string[]).includes(value);
}

const WORKSPACE_FILE_ORIGINS = new Set<WorkspaceFileRevision["origin"]>([
  "agent",
  "mcp-download",
  "remote-compute",
  "subagent",
  "system",
  "tool",
  "unknown",
  "upload",
]);

function savedWorkspaceFileRecord(value: unknown): WorkspaceFileRecord | undefined {
  if (!isRecord(value)) return undefined;
  const required = ["createdAt", "currentRevisionId", "id", "path", "projectId", "sessionId", "sessionTitle", "updatedAt"];
  if (required.some((field) => typeof value[field] !== "string" || !value[field])) return undefined;
  if (Number.isNaN(Date.parse(value.createdAt as string)) || Number.isNaN(Date.parse(value.updatedAt as string))) return undefined;
  return {
    createdAt: value.createdAt as string,
    currentRevisionId: value.currentRevisionId as string,
    ...(typeof value.deletedAt === "string" && value.deletedAt ? { deletedAt: value.deletedAt } : {}),
    id: value.id as string,
    path: value.path as string,
    projectId: value.projectId as string,
    sessionId: value.sessionId as string,
    sessionTitle: value.sessionTitle as string,
    updatedAt: value.updatedAt as string,
  };
}

/** Union two persisted collections by id, with `preferred` winning a collision.
 *  Used when a catalog row arrives from a build that predates the side tables:
 *  its inline collections and the rows it never saw are both part of the
 *  catalog, and the row it wrote last is the newer statement about a shared id. */
function mergePersistedRows<T extends { id: string }>(stored: readonly T[], preferred: readonly T[]): T[] {
  const merged = new Map(stored.map((row) => [row.id, row]));
  for (const row of preferred) merged.set(row.id, row);
  return [...merged.values()];
}

/**
 * The error an append raises when the run it belongs to is not in the index.
 *
 * The message stays `Run not found` because readers and tests match on it; the
 * `code` is what separates "the run is gone" from "the index could not be read"
 * in the record of a lost event, and what a caller can branch on without
 * parsing prose (#2127).
 */
function runNotFoundForEvent(sessionId: string, runId: string): Error {
  return Object.assign(new Error("Run not found"), {
    code: "RUN_NOT_FOUND_FOR_EVENT",
    runId,
    sessionId,
  });
}

function savedWorkspaceFileRevision(value: unknown): WorkspaceFileRevision | undefined {
  if (!isRecord(value) || !WORKSPACE_FILE_ORIGINS.has(value.origin as WorkspaceFileRevision["origin"])) return undefined;
  const required = ["createdAt", "fileId", "id", "modifiedAt", "path", "projectId", "sessionId"];
  if (required.some((field) => typeof value[field] !== "string" || !value[field])) return undefined;
  if (Number.isNaN(Date.parse(value.createdAt as string)) || Number.isNaN(Date.parse(value.modifiedAt as string))) return undefined;
  if (typeof value.size !== "number" || !Number.isFinite(value.size) || value.size < 0) return undefined;
  const optionalString = (field: string): Record<string, string> =>
    typeof value[field] === "string" && value[field] ? { [field]: value[field] as string } : {};
  const originMeta = isRecord(value.originMeta)
    ? Object.fromEntries(Object.entries(value.originMeta).filter((entry): entry is [string, boolean | number | string | null] => {
        const item = entry[1];
        return item === null || typeof item === "boolean" || typeof item === "number" || typeof item === "string";
      }))
    : undefined;
  return {
    artifactVersionIds: Array.isArray(value.artifactVersionIds)
      ? [...new Set(value.artifactVersionIds.filter((id): id is string => typeof id === "string" && Boolean(id)))]
      : [],
    ...(typeof value.contentHash === "string" && /^[a-f0-9]{64}$/.test(value.contentHash)
      ? { contentHash: value.contentHash }
      : {}),
    createdAt: value.createdAt as string,
    ...optionalString("executionRunId"),
    fileId: value.fileId as string,
    id: value.id as string,
    modifiedAt: value.modifiedAt as string,
    origin: value.origin as WorkspaceFileRevision["origin"],
    ...(originMeta && Object.keys(originMeta).length ? { originMeta } : {}),
    ...optionalString("parentRevisionId"),
    path: value.path as string,
    projectId: value.projectId as string,
    ...optionalString("runId"),
    sessionId: value.sessionId as string,
    size: value.size,
    ...optionalString("subagentId"),
    ...optionalString("toolCallId"),
    ...optionalString("toolName"),
  } as WorkspaceFileRevision;
}

/** Keep rows inserted on the live catalog while a cloned snapshot is restored. */
function retainAddedById<T extends { id: string }>(restored: T[], live: T[]): T[] {
  const ids = new Set(restored.map((item) => item.id));
  const added = live.filter((item) => !ids.has(item.id));
  return added.length ? [...restored, ...added] : restored;
}

/** The catalog fields that stay in the `catalog_state` row.
 *
 *  File provenance and subagent history were once part of that row, and they
 *  were what made every save cost a second: 71k file records, 73k revisions
 *  and 19 MB of subagent steps all rode along with a settings change. They are
 *  rows of their own now (`workspace_files`, `workspace_file_revisions`,
 *  `subagents`), and this projection is what the catalog write serializes. */
type PersistedCatalog = Omit<Catalog, "subagents" | "workspaceFileRecords" | "workspaceFileRevisions">;

/** The in-memory state a failed catalog write has to put back. The three large
 *  collections are kept by reference: the mutating callbacks replace those
 *  arrays (filter/map) or append to them, so restoring the array is enough and
 *  avoids a deep clone of 90 MB on every delete. */
interface CatalogRollback {
  /** Deletions staged by the mutating callback; restored with the catalog so a
   *  failed delete is not replayed by the next flush. */
  deletedSubagents: string[];
  deletedWorkspaceFiles: string[];
  deletedWorkspaceRevisions: string[];
  pendingSubagents: Array<[string, Subagent]>;
  pendingWorkspaceFiles: Array<[string, WorkspaceFileRecord]>;
  pendingWorkspaceRevisions: Array<[string, WorkspaceFileRevision]>;
  persisted: PersistedCatalog;
  subagents: Subagent[];
  workspaceFileRecords: WorkspaceFileRecord[];
  workspaceFileRevisions: WorkspaceFileRevision[];
}

/** Lookup tables over the file provenance arrays.
 *
 *  `reconcileWorkspaceFiles` used to search the 71k-record array once per
 *  scanned file, which is 2.6 seconds for a 500-file workspace — and it runs on
 *  every panel refresh. Built in one pass and dropped on the next mutation. */
interface WorkspaceProvenanceIndex {
  liveByPath: Map<string, WorkspaceFileRecord>;
  liveBySession: Map<string, WorkspaceFileRecord[]>;
  recordsById: Map<string, WorkspaceFileRecord>;
  revisionsById: Map<string, WorkspaceFileRevision>;
  revisionsByFile: Map<string, WorkspaceFileRevision[]>;
}

function workspaceFilePathKey(sessionId: string, path: string): string {
  return `${sessionId}\0${path}`;
}

function buildWorkspaceProvenanceIndex(
  records: readonly WorkspaceFileRecord[],
  revisions: readonly WorkspaceFileRevision[],
): WorkspaceProvenanceIndex {
  const index: WorkspaceProvenanceIndex = {
    liveByPath: new Map(),
    liveBySession: new Map(),
    recordsById: new Map(),
    revisionsById: new Map(),
    revisionsByFile: new Map(),
  };
  for (const record of records) {
    index.recordsById.set(record.id, record);
    if (record.deletedAt) continue;
    index.liveByPath.set(workspaceFilePathKey(record.sessionId, record.path), record);
    const session = index.liveBySession.get(record.sessionId);
    if (session) session.push(record);
    else index.liveBySession.set(record.sessionId, [record]);
  }
  for (const revision of revisions) {
    index.revisionsById.set(revision.id, revision);
    const file = index.revisionsByFile.get(revision.fileId);
    if (file) file.push(revision);
    else index.revisionsByFile.set(revision.fileId, [revision]);
  }
  return index;
}

/**
 * #1300: version numbers are per-Artifact, and both writers used to trust a
 * single number (`artifact.currentVersion + 1`, or an imported package's own
 * numbering), so a catalog written by an older build or edited by hand could
 * hold two versions of one Artifact under the same number and "v3" became
 * ambiguous in the UI, in by-number lookups and in citations. Normalise on
 * load: keep the first number in (createdAt, id) order, move each later
 * collision above the Artifact's highest number, and lift `currentVersion` to
 * the highest number that actually exists. Groups whose numbers are already
 * unique are left untouched, and a field that is not a safe integer is treated
 * as missing so a hand-edited catalog still loads. Returns whether anything
 * changed.
 */
function normalizeArtifactVersionNumbers(
  artifacts: Map<string, ScientificArtifact>,
  versions: readonly ScientificArtifactVersion[],
): boolean {
  const usableVersionNumber = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0;
  const byArtifactId = new Map<string, ScientificArtifactVersion[]>();
  for (const version of versions) {
    const values = byArtifactId.get(version.artifactId) ?? [];
    values.push(version);
    byArtifactId.set(version.artifactId, values);
  }
  let changed = false;
  // A pointer that is not a whole number cannot be compared or incremented, and
  // it would otherwise survive every load and turn the next allocation into NaN.
  for (const artifact of artifacts.values()) {
    if (Number.isSafeInteger(artifact.currentVersion) && artifact.currentVersion >= 0) continue;
    artifact.currentVersion = 0;
    changed = true;
  }
  for (const [artifactId, entries] of byArtifactId) {
    const numbers = entries.map((entry) => entry.version);
    const taken = new Set<number>();
    let highest = 0;
    for (const number of numbers) {
      if (!usableVersionNumber(number)) continue;
      taken.add(number);
      highest = Math.max(highest, number);
    }
    const artifact = artifacts.get(artifactId);
    const assigned = new Set(taken);
    if (assigned.size === numbers.length) {
      if (artifact && highest > artifact.currentVersion) {
        artifact.currentVersion = highest;
        changed = true;
      }
      continue;
    }
    let next = highest + 1;
    const ordered = entries.toSorted((left, right) => String(left.createdAt ?? "").localeCompare(String(right.createdAt ?? ""))
      || String(left.id ?? "").localeCompare(String(right.id ?? "")));
    const seen = new Set<number>();
    for (const entry of ordered) {
      const number = entry.version;
      if (usableVersionNumber(number) && !seen.has(number)) {
        seen.add(number);
        continue;
      }
      while (Number.isSafeInteger(next) && (seen.has(next) || taken.has(next))) next += 1;
      if (!Number.isSafeInteger(next)) throw new Error("Artifact version safe integer range exhausted");
      entry.version = next;
      seen.add(next);
      assigned.add(next);
      changed = true;
    }
    const repairedHighest = Math.max(0, ...assigned);
    if (artifact && repairedHighest > artifact.currentVersion) {
      artifact.currentVersion = repairedHighest;
      changed = true;
    }
  }
  return changed;
}

/** An unfinished run's priority when a Session has more than one. A parked
 *  authorization is the most actionable state, so it wins over an executing
 *  turn, which wins over a message still waiting in the queue. */
const ACTIVE_SESSION_RUN_PRIORITY = { blocked: 3, running: 2, queued: 1 } as const;

/** The single unfinished run a sidebar row should show, if the Session has one. */
export function selectSessionActiveRun(runs: readonly SessionRun[]): SessionActiveRun | undefined {
  let selected: SessionActiveRun | undefined;
  for (const run of runs) {
    if (run.status !== "blocked" && run.status !== "running" && run.status !== "queued") continue;
    if (selected === undefined
      || ACTIVE_SESSION_RUN_PRIORITY[run.status] > ACTIVE_SESSION_RUN_PRIORITY[selected.status]) {
      selected = { id: run.id, status: run.status };
    }
  }
  return selected;
}

export class SessionStoreHttpError extends Error {
  constructor(message: string, readonly statusCode: 400 | 404 | 409 | 503, readonly code?: string) {
    super(message);
    this.name = "SessionStoreHttpError";
  }
}

type SessionDeletionErrorCode =
  | "SESSION_DELETION_FENCE_HELD"
  | "SESSION_DELETION_WORKSPACE_BUSY"
  | "SESSION_DELETION_FILES_BUSY"
  | "SESSION_DELETION_JOURNAL_FAILED"
  | "SESSION_DELETION_PATHS_FAILED"
  | "SESSION_DELETION_CATALOG_FAILED"
  | "SESSION_DELETION_FAILED";

const SESSION_DELETION_ERRORS: Record<SessionDeletionErrorCode, { status: 409 | 503; message: string }> = {
  SESSION_DELETION_FENCE_HELD: {
    status: 409,
    message: "Another deletion is still holding this Session's workspace. Wait a moment and try again; if it still fails, restart the app so the leftover deletion can be recovered.",
  },
  SESSION_DELETION_WORKSPACE_BUSY: {
    status: 409,
    message: "The workspace is busy with another operation that has not finished. Stop running tasks and try again; if it still fails, restart the app.",
  },
  SESSION_DELETION_FILES_BUSY: {
    status: 409,
    message: "Some files of this Session are still in use, so it could not be deleted. Close anything using those files (or stop the running task), wait a few seconds, then try again.",
  },
  SESSION_DELETION_JOURNAL_FAILED: {
    status: 503,
    message: "Could not write the deletion record for this Session. Check that the disk has free space and the data folder is writable, then try again.",
  },
  SESSION_DELETION_PATHS_FAILED: {
    status: 503,
    message: "Could not read the Session's data before deleting it. Try again; if it still fails, restart the app.",
  },
  SESSION_DELETION_CATALOG_FAILED: {
    status: 503,
    message: "Could not update the Session record for the deletion. Try deleting again; if it still fails, restart the app.",
  },
  SESSION_DELETION_FAILED: {
    status: 503,
    message: "The Session could not be deleted because an unexpected step failed. Try again; if it still fails, restart the app.",
  },
};

function errorDetail(error: unknown, maxLength = 200): string {
  const message = (error instanceof Error ? error.message : String(error ?? "Unknown error"))
    .replace(/[\r\n\t]+/g, " ").trim();
  return message.length > maxLength ? `${message.slice(0, maxLength)}…` : message;
}

function sessionDeletionError(code: SessionDeletionErrorCode, detail?: string): SessionStoreHttpError {
  const spec = SESSION_DELETION_ERRORS[code];
  const suffix = detail ? ` (${detail})` : "";
  return new SessionStoreHttpError(`${spec.message}${suffix}`, spec.status, code);
}

function isTransientFileBusy(error: unknown): boolean {
  return ["EPERM", "EBUSY", "EACCES"].includes((error as NodeJS.ErrnoException)?.code ?? "");
}

function isSqliteBusy(error: unknown): boolean {
  const candidate = error as { errcode?: number; message?: string };
  return [5, 6].includes(candidate?.errcode ?? -1) || /SQLITE_BUSY|database is locked/i.test(candidate?.message ?? "");
}

/** True when `child` is strictly inside `parent` on this platform. */
function isStrictlyInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function isWithinDirectory(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export class SessionEvidenceLockedError extends SessionStoreHttpError {
  readonly code = "SESSION_EVIDENCE_LOCKED";
  constructor() { super("导入证据快照为只读，请创建新会话继续研究。", 409); }
}

/**
 * A decision arrived for a permission request whose wait already ran out
 * (#1765). Answered with 409 rather than silently ignored: the retained card
 * makes such a click reachable, so the refusal has to be a stated fact, not a
 * no-op the client would retry.
 */
export class PermissionRequestExpiredError extends SessionStoreHttpError {
  readonly code = "PERMISSION_REQUEST_EXPIRED";
  constructor(requestId: string) {
    super(`Permission request ${requestId} expired before it was answered; the run it belonged to has ended.`, 409);
  }
}

/**
 * Identity of an Artifact's logical workspace path on the desktop targets.
 *
 * Windows and macOS compare workspace paths case-insensitively, and macOS also
 * treats canonically equivalent Unicode as the same file. Artifact names are
 * stored with their original spelling, so two catalog rows can otherwise alias
 * one physical path. Lower-then-upper folding is locale-independent, folds the
 * cases plain `toLowerCase()` misses (Greek final sigma `ς`/`σ`, Turkish
 * dotless i `ı`/`i`, German sharp s `ß`/`ẞ`/`SS`), and is idempotent: the folded
 * result folds to itself. NFC keeps canonically equivalent spellings equal
 * before and after folding. This intentionally uses the case fold as a
 * conservative conflict test, not only pure letter case: `ß` and `ss` (and
 * similar case-fold expansions) are refused too because macOS may alias them.
 */
export function artifactNameKey(name: string): string {
  return name.normalize("NFC").toLowerCase().toUpperCase().normalize("NFC");
}

/**
 * Whether a run's message has already been handed to the running answer.
 *
 * A run the reader pressed ↑ on has three distinct shapes while its status
 * still reads `queued`, because the press never moved it and the delivery
 * only writes its message:
 *
 * - waiting for a slot: unmarked and no message written yet;
 * - pressed, not yet handed over: carrying `sendNowRequestedAt`;
 * - handed over: carrying `userMessageId` — the running answer wrote its
 *   message, and this run has not started. Its work as a queue row is over;
 *   what is left is the scheduler answering the sentence once, which it does
 *   by reading that same status.
 *
 * The first two are queue rows and the third is not, so "is this session
 * busy", "may this be deleted", "is there anything left to reorder" all have
 * to ask this rather than read the status. The scheduler is the deliberate
 * exception: it takes every `queued` run, including a delivered one, because
 * that is what answers a message handed over after the answer it was pressed
 * on had already finished.
 *
 * `status === "queued"` is part of the answer because `userMessageId` is not
 * the delivery's own mark: every ordinary run is given one when it starts, to
 * name the question it is answering. Read on its own, that field would call
 * every running and blocked run delivered, and the callers that ask this in
 * order to refuse a workspace change, an export or a reviewer audit while work
 * is in flight would let all three through. A run that has started is not a
 * queue row in any of its three shapes — it is work in flight.
 */
export function isDeliveredRun(run: SessionRun): boolean {
  return run.status === "queued" && run.userMessageId !== undefined;
}

/**
 * Whether a run is still a row in the queue, waiting for its turn.
 *
 * `status === "queued"` alone answers a different question — see
 * `isDeliveredRun` for the three shapes a queued run can have. This is the
 * one the queue card draws from.
 */
export function isAwaitingQueueSlot(run: SessionRun): boolean {
  return run.status === "queued" && run.sendNowRequestedAt === undefined && run.userMessageId === undefined;
}

/**
 * Whether a run whose message was handed over has already had it read.
 *
 * A delivered run stays `queued` so the scheduler can answer a message that
 * nothing else took — a hand-off that arrived after the answer it was pressed
 * on had already finished, or one this backend's boundary never reached. Once a
 * running answer's turn boundary has pulled the message, that run owns the
 * answer to it, and starting this one would ask the model the same sentence
 * again. This is what the scheduler reads to leave such a run alone.
 *
 * It is deliberately not a status: the run never began, so there is no
 * execution for `completed` or `interrupted` to describe. What ending it does
 * is close the wire its own queued submit holds open, which is closed on a
 * terminal event — a run that merely stopped being scheduled would leave that
 * connection open for as long as the process lives, and every reader that asks
 * "is this Session still busy" would answer yes for ever. So
 * `markSessionRunConsumed` moves it to `cancelled` with a `finishedAt`, and
 * this predicate is what the scheduler reads rather than the status.
 */
export function isConsumedRun(run: SessionRun): boolean {
  return run.consumedByRunId !== undefined;
}

/**
 * Whether the scheduler still has a run of this session to execute.
 *
 * `status === "queued"` alone also names a delivered run whose message a
 * running answer has already read; starting that one would answer its sentence
 * a second time. Everything else the scheduler takes — an untouched queue row,
 * a pressed row whose boundary never came, a delivered row nothing read — is
 * still work it owns.
 */
export function isSchedulableRun(run: SessionRun): boolean {
  return run.status === "queued" && !isConsumedRun(run);
}

/**
 * Whether the scheduler may start this queued run right now (#2622).
 *
 * `isSchedulableRun` says the run is still work the scheduler owns; this one
 * adds the Session's wake gate. After a Stop the gate stays closed and the
 * waiting rows stay in the queue: they are not started until the reader sends
 * something. Four kinds of queued run are still runnable regardless of the
 * gate:
 *
 * - system rows (`configurationContinuation`, `configurationResume`,
 *   `automaticWake`): they carry their own checks in the drain loop, which
 *   still read the gate where each of them needs to;
 * - `directSend` rows: a message sent while the queue was held, or a waiting
 *   row whose 立即发送 was pressed — sent directly, on its own, without
 *   reopening the gate;
 * - delivered rows (`sendNowRequestedAt`, `deliveryMessageId` or
 *   `userMessageId` set): a pressed or already written message is a message
 *   the reader sent — it is answered once and never withdrawn by Stop.
 *
 * An untouched waiting row runs only while the gate is open (`canWake`).
 */
export function isRunnableQueuedRun(run: SessionRun, canWake: boolean): boolean {
  if (!isSchedulableRun(run)) return false;
  if (run.configurationContinuation || run.configurationResume || run.automaticWake) return true;
  if (run.directSend === true) return true;
  if (run.sendNowRequestedAt !== undefined || run.deliveryMessageId !== undefined || run.userMessageId !== undefined) return true;
  return canWake;
}

export class SessionStore {
  private readonly researchRestoration = new AsyncLocalStorage<string>();
  /** Every unfinished run per Session, maintained as runs are written. The
   *  project listing selects one of them without opening a session-runs file per
   *  row; the map is built once when the store loads and every run mutation
   *  keeps it current. Several runs per Session are possible: a turn that is
   *  executing can have more messages queued behind it. */
  private activeRunIndex = new Map<string, Map<string, SessionActiveRun["status"]>>();
  private activeRunIndexReady = false;

  /** Only the server's restoration service holds this capability. */
  withResearchRestoration<T>(operationId: string, restore: () => Promise<T>): Promise<T> {
    return this.researchRestoration.run(operationId, restore);
  }

  async setResearchSnapshots(entries: Array<{ sessionId: string; snapshot: NonNullable<Session["researchSnapshot"]>; conversationBranch?: Session["conversationBranch"] }>): Promise<void> {
    for (const entry of entries) {
      const session = this.getSession(entry.sessionId);
      if (!session) throw new SessionStoreHttpError("Session not found", 404);
      if (entry.conversationBranch) {
        if (!this.isResearchRestoring(session.id)) throw new Error("Restoration capability required");
        session.conversationBranch = structuredClone(entry.conversationBranch);
      }
      session.researchSnapshot = structuredClone(entry.snapshot);
      if (entry.snapshot.role === "imported_snapshot" || entry.snapshot.state !== "ready") this.notifications.stop(session.id);
    }
    await this.saveCatalog();
  }

  isResearchRestoring(sessionId: string): boolean {
    const operationId = this.researchRestoration.getStore();
    return Boolean(operationId && this.getSession(sessionId)?.researchSnapshot?.operationId === operationId);
  }

  async clearResearchSnapshot(sessionId: string, operationId: string): Promise<void> {
    if (!this.isResearchRestoring(sessionId)) throw new Error("Restoration capability required");
    const session = this.getSession(sessionId)!;
    if (session.researchSnapshot?.operationId !== operationId) throw new Error("Snapshot operation mismatch");
    delete session.researchSnapshot;
    await this.saveCatalog();
  }

  /** Server restoration/recovery only; incomplete copies stay out of public lists. */
  researchSessions(projectId: string): Session[] {
    return this.catalog.sessions.filter((session) => session.projectId === projectId);
  }

  researchOperationSessions(operationId: string): Session[] {
    return this.catalog.sessions.filter((session) => session.researchSnapshot?.operationId === operationId);
  }
  readonly executionBlocks = new ExecutionBlocks<ConfigurationLiveActivation>();
  readonly dataDir: string;
  // Ephemeral provenance: after a restart, stale rename requests fail closed.
  // Weak keys avoid retaining deleted sessions solely for title tracking.
  private readonly refinedSessionTitles = new WeakMap<Session, { previous: string; title: string }>();
  // Catalog mutations replace Subagent objects. Cache by object identity so an
  // unchanged record is serialized once, without retaining superseded revisions.
  private readonly subagentAuthorityRefs = new WeakMap<Subagent, Promise<AgentStateRef>>();

  /** File publishers share the Runner's cross-process admission and commit boundary. */
  async mutateWorkspace<T>(root: string, kind: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return withWorkspaceMutation(new VersionStore(this.dataDir), root, operation, { kind }, signal);
  }
  private readonly arrayMutationQueues = new Map<string, Promise<void>>();
  /** Messages a withdrawal took back, by session and message id.
   *
   *  The boundary's pull is synchronous and drains a list the collector has
   *  already written, so it cannot re-read the run to ask whether the reader
   *  took the press back in the meantime. This set is what it reads instead,
   *  and what the collector's own writes re-check: a withdrawal records the id
   *  in the same mutation that clears the press, and from then on that message
   *  is not written, not named, and not handed to a boundary.
   *
   *  Keyed by the message the press would become rather than by the run, so a
   *  fresh press on the same row gets a new id and is deliverable while a
   *  collector still mid-write for the withdrawn one is refused.
   *
   *  Never pruned, deliberately: a stale write can land after any prune point,
   *  and refusing it is worth two short strings per withdrawn press — a
   *  withdrawal is a deliberate human action, not a loop. */
  private readonly withdrawnDeliveredMessages = new Set<string>();
  /** Messages a boundary has already handed to the model.
   *
   *  Recorded synchronously by the pull, because the store write that ends the
   *  run it belongs to is asynchronous: a withdrawal landing between the two
   *  would otherwise take back a sentence the model has already read. Checking
   *  and recording in one synchronous call is what makes the boundary the exact
   *  point after which a press can no longer be withdrawn. */
  private readonly handedOverDeliveredMessages = new Set<string>();
  private readonly streamAppendQueues = new Map<string, Promise<void>>();
  private readonly streamTailSequences = new Map<string, number>();
  private readonly subagentMutationQueues = new Map<string, Promise<void>>();
  private readonly workspaceFileMutationQueues = new Map<string, Promise<void>>();
  private catalog: Catalog = emptyCatalog();
  private database?: DatabaseSync;
  private pluginControl?: PluginControl;
  get plugins(): PluginControl {
    if (!this.pluginControl) throw new Error("Plugin control is not initialized");
    return this.pluginControl;
  }
  private notificationStore?: AgentNotifications;
  private scheduleStore?: ScheduleService;
  private shellExecutionStore?: ShellExecutions;
  private transferStore?: WorkspaceTransfers;
  private loaded = false;
  private saveQueue = Promise.resolve();
  private readonly moveListeners = new Set<(event: MoveCommittedEvent) => void>();
  private readonly pendingMoveEvents: MoveCommittedEvent[] = [];
  private readonly movingSessions = new Set<string>();

  /** Subscribe to committed moves (normal and startup recovery). Returns an
   *  unsubscribe function. Events that arrived before the first listener are
   *  replayed when it subscribes. */
  addMoveListener(listener: (event: MoveCommittedEvent) => void): () => void {
    this.moveListeners.add(listener);
    for (const event of this.pendingMoveEvents.splice(0)) {
      try { listener(event); } catch (error) { console.warn("Could not deliver pending move side effect:", error); }
    }
    return () => { this.moveListeners.delete(listener); };
  }

  private notifyMoveCommitted(event: MoveCommittedEvent): void {
    if (this.moveListeners.size === 0) {
      this.pendingMoveEvents.push(event);
      return;
    }
    for (const listener of this.moveListeners) {
      try { listener(event); } catch (error) { console.warn("Could not deliver move side effect:", error); }
    }
  }
  /** Physical reclamation outlives the request that asked for it; deletes queue
   *  here so two large Workspaces are never hashed at the same time. */
  private deletionWork: Promise<void> = Promise.resolve();
  /** Test seam: fail/observe the retrying rename used by the deletion journal
   *  and staging moves. Production is the real `replaceFile`. */
  moveFile = replaceFile;
  /** Test seam: bound on waiting for Concurrent Workspace locks during deletion. */
  deletionLockTimeoutMs = 30_000;
  /** Side-table rows whose in-memory value has not reached disk yet. They are
   *  written by `saveCatalog` in the same transaction as the catalog row, so a
   *  reader never sees a catalog naming a file whose row is missing. */
  private readonly pendingWorkspaceFiles = new Map<string, WorkspaceFileRecord>();
  private readonly pendingWorkspaceRevisions = new Map<string, WorkspaceFileRevision>();
  private readonly pendingSubagents = new Map<string, Subagent>();
  private readonly deletedWorkspaceFiles = new Set<string>();
  private readonly deletedWorkspaceRevisions = new Set<string>();
  private readonly deletedSubagents = new Set<string>();
  /** Rebuilt on demand after a mutation; see `WorkspaceProvenanceIndex`. */
  private workspaceProvenanceCache?: WorkspaceProvenanceIndex;
  private settingsMutationQueue: Promise<void> = Promise.resolve();
  private secretKey?: Buffer;
  /** [W34-①] Shared in-flight key resolution (telemetry fires once). */
  private secretKeyResolution?: Promise<Buffer>;
  /** [W34-①] `Date.now()` when `load()` began — the anchor for the
   * model_secret_key_resolved telemetry's bootMs field. */
  private loadStartedAtMs?: number;
  private skillIds = new Set<string>(BUNDLED_SKILL_IDS);
  private connectorIds = knownConnectorIdSet();
  // A shared JiuwenSwarm catalog cannot enforce a Project/Session Skill selection.
  // The HTTP composition root sets this false for server deployments.
  private skillSelectionAvailable = true;

  private readonly initialTimeoutSettings: SystemTimeoutSettings;
  private readonly initialQuotaSettings: SystemQuotaSettings;
  /**
   * Neo4j password read from `.env` (SCIENCE_AGENT_MEMORY_GRAPH_NEO4J_PASSWORD).
   * Used once on first catalog load to seed the encrypted `memory_graph_secret`
   * table; subsequent loads ignore it — the runtime reads the store. Backward
   * compat for users who had the password in their `.env` before the frontend
   * settings became the sole entry point.
   */
  private readonly initialNeo4jPassword?: string;
  /** Whether a data directory with no memory-graph settings yet starts with the graph on (see ServerConfig). */
  private readonly memoryGraphAvailable: boolean;
  /**
   * Base URL of the managed HUAWEI account credits gateway (`.../accounts/v1`).
   * Its provider credential is the signed-in account's access token, which the
   * client rotates; a per-model copy shadows that rotation, so managed models
   * always read the provider's token.
   */
  private readonly managedCreditsBaseUrl?: string;

  constructor(
    dataDir: string,
    initialTimeoutSettings: SystemTimeoutSettings = DEFAULT_SYSTEM_TIMEOUT_SETTINGS,
    initialQuotaSettings: SystemQuotaSettings = DEFAULT_SYSTEM_QUOTA_SETTINGS,
    initialNeo4jPassword?: string,
    memoryGraphAvailable = true,
    accountsBaseUrl?: string,
  ) {
    this.dataDir = resolve(dataDir);
    this.initialTimeoutSettings = initialTimeoutSettings;
    this.initialQuotaSettings = initialQuotaSettings;
    this.initialNeo4jPassword = initialNeo4jPassword?.trim() || undefined;
    this.memoryGraphAvailable = memoryGraphAvailable;
    const accounts = accountsBaseUrl?.trim().replace(/\/+$/, "");
    this.managedCreditsBaseUrl = accounts ? `${accounts}/v1` : undefined;
  }

  /** True for the provider that stands for the signed-in HUAWEI account. */
  private isManagedCreditsProvider(provider: ModelProvider | undefined): provider is ModelProvider {
    if (!this.managedCreditsBaseUrl || !provider) return false;
    return provider.baseUrl.trim().replace(/\/+$/, "") === this.managedCreditsBaseUrl;
  }

  /** Idea Tree researches whose completion must reach the Agent even if the
   *  client that started them restarted before the engine finished. */
  recordIdeaBackgroundTarget(sessionId: string, researchId: string): void {
    if (this.movingSessions.has(sessionId)) {
      throw new SessionStoreHttpError("The Session is being moved; retry when the move completes", 409, "SESSION_MOVE_IN_PROGRESS");
    }
    if (!this.database) return;
    this.database.prepare("INSERT OR IGNORE INTO idea_background_targets(session, research) VALUES (?, ?)").run(sessionId, researchId);
  }

  isIdeaBackgroundTarget(sessionId: string, researchId: string): boolean {
    if (!this.database) return false;
    return Boolean(this.database.prepare("SELECT 1 FROM idea_background_targets WHERE session = ? AND research = ?").get(sessionId, researchId));
  }

  clearIdeaBackgroundTarget(sessionId: string, researchId: string): void {
    if (!this.database) return;
    this.database.prepare("DELETE FROM idea_background_targets WHERE session = ? AND research = ?").run(sessionId, researchId);
  }

  clearIdeaBackgroundTargetsForSession(sessionId: string): void {
    if (!this.database) return;
    this.database.prepare("DELETE FROM idea_background_targets WHERE session = ?").run(sessionId);
  }

  listIdeaBackgroundTargets(): Array<{ sessionId: string; researchId: string }> {
    if (!this.database) return [];
    return (this.database.prepare("SELECT session, research FROM idea_background_targets ORDER BY session, research").all() as Array<{ session: string; research: string }>)
      .map((row) => ({ sessionId: String(row.session), researchId: String(row.research) }));
  }

  get notifications(): AgentNotifications {
    if (!this.notificationStore) throw new Error("Notification storage is not initialized");
    return this.notificationStore;
  }

  get shellExecutions(): ShellExecutions {
    if (!this.shellExecutionStore) throw new Error("Shell Execution storage is not initialized");
    return this.shellExecutionStore;
  }

  get schedules(): ScheduleService {
    if (!this.scheduleStore) throw new Error("Schedule storage is not initialized");
    return this.scheduleStore;
  }

  get transfers(): WorkspaceTransfers {
    if (!this.transferStore) throw new Error("Transfer storage is not initialized");
    return this.transferStore;
  }

  private normalizeReviewCriteria(values: string[] | undefined): string[] {
    if (values === undefined) return [];
    if (!Array.isArray(values) || values.length > 20) throw new Error("Review criteria must contain at most 20 items");
    return [...new Set(values.map((value) => {
      if (typeof value !== "string") throw new Error("Review criteria must be strings");
      const criterion = value.trim().replace(/\s+/g, " ");
      if (!criterion || criterion.length > 500) throw new Error("Each review criterion must contain 1-500 characters");
      return criterion;
    }))];
  }

  private get catalogPath(): string {
    return resolve(this.dataDir, "catalog.json");
  }

  private get catalogDatabasePath(): string {
    return resolve(this.dataDir, "catalog.sqlite");
  }

  private get modelSecretKeyPath(): string {
    return resolve(this.dataDir, "model-secrets.key");
  }

  private async loadOrCreateSecretKey(): Promise<Buffer> {
    // [W31-①] shared process-wide memo: the DPAPI unwrap (a powershell.exe
    // child on Windows) runs once per data dir per process even when store
    // and custom-servers both load — CustomMcpServers resolves through the
    // same `modelSecretKey()` helper in store/secrets.ts.
    return modelSecretKey(this.modelSecretKeyPath);
  }

  /**
   * [W34-①] Resolve the model-secret key on demand instead of during load().
   *
   * The DPAPI unwrap spawns a powershell.exe child that costs ~5s inside the
   * startup CPU-contention window (the 14th package's session_store dark
   * segment, measured 5371ms on a data dir with one model_secrets row).
   * W33 already removed the tax for ciphertext-free data dirs; this removes
   * it for data dirs WITH ciphertext too — the key resolves only when a
   * caller actually touches a secrets surface (http secret routes call
   * ensureSecretKey before dispatch; write paths call it before their first
   * encrypt; the ready+10s background prewarm from W33 keeps the common case
   * warm). Idempotent: concurrent callers share one in-flight resolution.
   */
  async ensureSecretKey(): Promise<void> {
    if (this.secretKey) return;
    // [W34-①] Resolution-time telemetry: the 14th package paid this tax
    // INSIDE session_store during boot (5371ms, every launch for returning
    // users); W34 moves it to the first secrets-surface touch. The boot-time
    // mark in startup-diagnostics is what a package acceptance run greps to
    // prove the tax actually left the startup path — without this line the
    // session_store component's durationMs is indistinguishable between
    // "lazy worked" and "lazy silently regressed".
    // The in-flight promise is shared across concurrent callers (the 15th
    // package's acceptance run logged one line per waiter); the telemetry
    // fires inside the memoized promise exactly once, from whichever caller
    // won the race.
    if (!this.secretKeyResolution) {
      const startedAt = Date.now();
      const bootAnchor = this.loadStartedAtMs ?? startedAt;
      this.secretKeyResolution = this.loadOrCreateSecretKey().then((key) => {
        apiLog.info("model_secret_key_resolved", {
          durationMs: Date.now() - startedAt,
          trigger: new Error("resolution trigger").stack?.split("\n").slice(2, 5).join(" <- ") ?? "unknown",
          bootMs: Date.now() - bootAnchor,
        });
        return key;
      });
      // [F6] A rejected resolution must not stay memoized: the underlying
      // process-wide memo (modelSecretKey) deliberately does not cache
      // rejections so a transient failure (a killed powershell child, a
      // locked key file) retries on the next call — this layer used to
      // re-cache it anyway, turning one failure into a permanently dead
      // credential surface until restart. Clear the slot on rejection and
      // let the next ensureSecretKey() start a fresh resolution.
      this.secretKeyResolution.catch(() => { this.secretKeyResolution = undefined; });
    }
    this.secretKey = await this.secretKeyResolution;
  }

  private encryptModelApiToken(modelId: string, apiToken: string): string {
    if (!this.secretKey) throw new Error("Model credential storage is not initialized");
    return encryptModelApiToken(this.secretKey, modelId, apiToken);
  }

  private decryptModelApiToken(modelId: string, encrypted: string): string {
    if (!this.secretKey) throw new Error("Model credential storage is not initialized");
    return decryptModelApiToken(this.secretKey, modelId, encrypted);
  }

  private setModelApiToken(modelId: string, apiToken: string | undefined): void {
    if (!this.database) throw new Error("Catalog database is not initialized");
    if (!apiToken) {
      this.database.prepare("DELETE FROM model_secrets WHERE model_id = ?").run(modelId);
      return;
    }
    const encrypted = this.encryptModelApiToken(modelId, apiToken);
    this.database.prepare("INSERT INTO model_secrets (model_id, encrypted_token) VALUES (?, ?) ON CONFLICT(model_id) DO UPDATE SET encrypted_token = excluded.encrypted_token")
      .run(modelId, encrypted);
  }

  /** Per-run inference credential (Issue #3167). Stored encrypted under the
   *  store secret key and scoped to the run, never on the run record, so run
   *  reads and package exports carry no secret. The credential dies with the
   *  run's record when the session's runs are cleared. */
  private encryptRunInferenceToken(runId: string, apiToken: string): string {
    if (!this.database) throw new Error("Catalog database is not initialized");
    if (!this.secretKey) throw new Error("Model credential storage is not initialized");
    return encryptSecretValue(this.secretKey, `run-inference:${runId}`, apiToken);
  }

  /** Write a run-scoped credential (used when the run record is already stored,
   *  e.g. a token rotation). Durable only after this returns. */
  setRunInferenceToken(runId: string, apiToken: string): void {
    const encrypted = this.encryptRunInferenceToken(runId, apiToken);
    this.database!.prepare("INSERT INTO run_inference_secrets (run_id, encrypted_token) VALUES (?, ?) ON CONFLICT(run_id) DO UPDATE SET encrypted_token = excluded.encrypted_token")
      .run(runId, encrypted);
  }

  /** Read the per-run inference credential back for the run that owns it. */
  getRunInferenceToken(runId: string): string | undefined {
    if (!this.database || !this.secretKey) return undefined;
    const row = this.database.prepare("SELECT encrypted_token FROM run_inference_secrets WHERE run_id = ?")
      .get(runId) as { encrypted_token: string } | undefined;
    return row ? decryptSecretValue(this.secretKey, `run-inference:${runId}`, row.encrypted_token) : undefined;
  }

  /** Drop a run's stored credential (used when the run is pruned). */
  deleteRunInferenceToken(runId: string): void {
    this.database?.prepare("DELETE FROM run_inference_secrets WHERE run_id = ?").run(runId);
  }

  /** Drop every per-run credential belonging to a Session's runs, when the
   *  Session (or its Project) is deleted; the runs file is retired with it. */
  private purgeRunInferenceTokens(sessionId: string): void {
    if (!this.database) return;
    // Deletion is already past its catalog commit; a missing or unreadable
    // runs file simply means there is no run credential to drop.
    let ids: string[] = [];
    try {
      const parsed = JSON.parse(readFileSync(this.sessionRunsPath(sessionId), "utf8")) as unknown;
      if (Array.isArray(parsed)) ids = parsed.map((run) => (run as { id?: string }).id).filter((id): id is string => typeof id === "string");
    } catch {
      return;
    }
    for (const runId of ids) this.deleteRunInferenceToken(runId);
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    // [W34-①] Boot-time anchor for the model_secret_key_resolved telemetry:
    // how long after store-load began the key actually resolved. Negative or
    // small values = resolved during load (regression, the 14th package's
    // 5371ms in-session_store shape); large values = lazy resolution working
    // (http route / write path / ready+10s prewarm).
    this.loadStartedAtMs = Date.now();
    await mkdir(this.dataDir, { recursive: true });
    this.database = new DatabaseSync(this.catalogDatabasePath);
    this.database.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS catalog_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS specialist_runtime_secrets (
        session_id TEXT PRIMARY KEY,
        encrypted_value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS model_secrets (
        model_id TEXT PRIMARY KEY,
        encrypted_token TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS run_inference_secrets (
        run_id TEXT PRIMARY KEY,
        encrypted_token TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS idea_background_targets (
        session TEXT NOT NULL,
        research TEXT NOT NULL,
        PRIMARY KEY(session, research)
      );
      CREATE TABLE IF NOT EXISTS web_provider_secrets (
        provider TEXT PRIMARY KEY,
        encrypted_token TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS web_proxy_secret (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        encrypted_url TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS github_sandbox_secret (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        encrypted_token TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS proxy_server_secrets (
        server_id TEXT PRIMARY KEY,
        encrypted_url TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_graph_secret (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        encrypted_password TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS remote_host_secrets (
        host_id TEXT PRIMARY KEY,
        encrypted_token TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS remote_host_credentials (
        host_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        encrypted_value TEXT NOT NULL,
        PRIMARY KEY (host_id, kind)
      );
      CREATE TABLE IF NOT EXISTS permission_authorizations (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        execution_id TEXT,
        created_at TEXT NOT NULL,
        record_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS permission_authorizations_session_created
        ON permission_authorizations(session_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS permission_authorizations_execution
        ON permission_authorizations(execution_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS connector_configuration_requests (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        state TEXT NOT NULL,
        record_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS connector_configuration_requests_session
        ON connector_configuration_requests(session_id);
      -- The three large collections live in their own rows. They used to ride
      -- inside catalog_state, which is rewritten whole on every mutation.
      CREATE TABLE IF NOT EXISTS workspace_files (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        deleted_at TEXT,
        record_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS workspace_files_session ON workspace_files(session_id);
      CREATE INDEX IF NOT EXISTS workspace_files_project ON workspace_files(project_id);
      CREATE TABLE IF NOT EXISTS workspace_file_revisions (
        id TEXT PRIMARY KEY,
        file_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        revision_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS workspace_file_revisions_file ON workspace_file_revisions(file_id);
      CREATE INDEX IF NOT EXISTS workspace_file_revisions_session ON workspace_file_revisions(session_id);
      CREATE INDEX IF NOT EXISTS workspace_file_revisions_project ON workspace_file_revisions(project_id);
      CREATE TABLE IF NOT EXISTS subagents (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        subagent_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS subagents_session ON subagents(session_id);
    `);
    if (!(this.database.prepare("PRAGMA table_info(connector_configuration_requests)").all() as Array<{ name: string }>).some(column => column.name === "next_check_at"))
      this.database.exec("ALTER TABLE connector_configuration_requests ADD COLUMN next_check_at TEXT");
    this.database.exec("CREATE INDEX IF NOT EXISTS connector_configuration_requests_due ON connector_configuration_requests(state, COALESCE(next_check_at,json_extract(record_json,'$.autoApplyAt')),id)");
    this.pluginControl = new PluginControl(this.database, this, (value) => this.normalizeSettings(value));
    this.notificationStore = new AgentNotifications(this.database, (sessionId) => {
      const session = this.getSession(sessionId);
      return !session || Boolean(session.archivedAt) || isEvidenceSessionReadOnly(session);
    });
    this.scheduleStore = new ScheduleService(this.database);
    this.scheduleStore.setSessionStatus((sessionId) => {
      const session = this.getSession(sessionId);
      if (!session) return "missing";
      return session.archivedAt ? "archived" : "active";
    });
    this.transferStore = new WorkspaceTransfers(this.database, new VersionStore(this.dataDir));
    this.shellExecutionStore = new ShellExecutions(this.database, new VersionStore(this.dataDir), this.notificationStore);
    // [W34-①] Fully lazy key resolution. W33-1 kept the DPAPI unwrap for
    // data dirs WITH ciphertext rows (hasAnySecret gate) — measured 5371ms
    // inside session_store on the 14th package's real-user first start
    // (data dir with one model_secrets row), i.e. every returning user paid
    // the tax on every launch. Now the key resolves ONLY when a caller
    // actually touches a secrets surface:
    //   - remote-host token migration below (runs when legacy rows exist);
    //   - the legacy web-proxy import below (runs when a legacy row exists);
    //   - http secret routes (http/index.ts dispatcher calls
    //     store.ensureSecretKey() before the secret-route chain);
    //   - write paths (they await ensureSecretKey() before first encrypt);
    //   - the ready+10s background prewarm (W33) keeps the common case warm
    //     so an interactive read usually finds the key already resolved.
    // The process-wide memo from [W31-①] still dedupes
    // the powershell spawn across all these callers.
    if (this.initialNeo4jPassword) {
      // Rare opt-in env seed: the neo4j row is written during load (see
      // seedInitialNeo4jPassword below), so the key must exist up front.
      // This path never happens for normal users.
      await this.ensureSecretKey();
    }
    // Otherwise the key resolves on first use: remote-host token migration
    // and the legacy web-proxy import below each probe their own row
    // counts and resolve on demand; http secret routes and write paths call
    // ensureSecretKey() before touching ciphertext; the ready+10s prewarm
    // (W33) keeps the common case warm.
    await this.migrateRemoteHostTokens();
    const modelIdsWithSecrets = new Set((this.database.prepare("SELECT model_id FROM model_secrets").all() as Array<{ model_id: string }>).map((row) => row.model_id));
    const row = this.database.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string } | undefined;
    let saved: Partial<Catalog> & { delegationTracks?: Subagent[] } = {};
    let importedLegacyCatalog = false;
    if (row) saved = JSON.parse(row.json) as Partial<Catalog> & { delegationTracks?: Subagent[] };
    else {
      try {
        saved = JSON.parse(await readFile(this.catalogPath, "utf8")) as Partial<Catalog> & { delegationTracks?: Subagent[] };
        importedLegacyCatalog = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }

    // --- Proxy registry: load, or import the legacy single web proxy fields ---
    const serverIdsWithUrls = new Set(
      (this.database.prepare("SELECT server_id FROM proxy_server_secrets").all() as Array<{ server_id: string }>)
        .map((row) => row.server_id),
    );
    // The web settings dropped proxyMode/proxyUrl in favour of proxyPolicy;
    // strip the legacy key so normalizeWebSettings does not reject it, and
    // remember the mode for the one-time import below.
    let legacyWebProxyMode: string | undefined;
    let savedWebInput: unknown = saved.webSettings;
    if (isRecord(savedWebInput) && hasOwn(savedWebInput, "proxyMode")) {
      const { proxyMode, ...rest } = savedWebInput;
      legacyWebProxyMode = typeof proxyMode === "string" ? proxyMode : undefined;
      savedWebInput = rest;
    }
    let proxyServers: ProxyServer[];
    let proxyDefaultPolicy: ProxyDefaultPolicy;
    let mcpProxyPolicies: McpProxyPolicies;
    let migratedWebProxyPolicy: ProxyPolicy | undefined;
    let migratedProxySettings = false;
    if (Array.isArray(saved.proxyServers)) {
      proxyServers = saved.proxyServers
        .filter((server) => isRecord(server) && typeof server.id === "string"
          && PROXY_SERVER_KINDS.has(server.kind as ProxyServer["kind"]))
        .map((server) => ({
          createdAt: server.createdAt,
          hasUrl: serverIdsWithUrls.has(server.id),
          id: server.id,
          kind: server.kind,
          name: server.name,
          updatedAt: server.updatedAt,
        }));
      try {
        proxyDefaultPolicy = normalizeProxyDefaultPolicy(saved.proxyDefaultPolicy);
      } catch {
        proxyDefaultPolicy = "none";
      }
      try {
        mcpProxyPolicies = normalizeMcpProxyPolicies(saved.mcpProxyPolicies ?? {});
      } catch {
        mcpProxyPolicies = {};
      }
    } else {
      // One-time import of the pre-registry web proxy configuration. The
      // global default stays "environment variables" (the historical
      // behaviour of every non-web outbound path); the legacy web mode is
      // expressed as the web module's own policy so web behaviour is
      // reproduced exactly.
      proxyServers = [environmentProxyServer()];
      proxyDefaultPolicy = `proxy:${ENVIRONMENT_PROXY_SERVER_ID}`;
      mcpProxyPolicies = {};
      const legacyProxyRow = this.database.prepare("SELECT encrypted_url FROM web_proxy_secret WHERE id = 1")
        .get() as { encrypted_url: string } | undefined;
      if (legacyWebProxyMode === "custom" && legacyProxyRow) {
        // [W34-①] A legacy encrypted proxy row only exists on data dirs from
        // pre-proxy-registry builds — resolve the key on demand for this
        // one-time import instead of during every load.
        await this.ensureSecretKey();
        const importedId = randomUUID();
        const legacyUrl = this.decryptModelApiToken("web:proxy", legacyProxyRow.encrypted_url);
        this.database.prepare(
          "INSERT INTO proxy_server_secrets (server_id, encrypted_url) VALUES (?, ?) ON CONFLICT(server_id) DO UPDATE SET encrypted_url = excluded.encrypted_url",
        ).run(importedId, this.encryptModelApiToken(`proxy:${importedId}`, legacyUrl));
        const importedAt = new Date().toISOString();
        proxyServers.push({
          createdAt: importedAt,
          hasUrl: true,
          id: importedId,
          kind: "custom_url",
          name: "Imported web proxy",
          updatedAt: importedAt,
        });
        migratedWebProxyPolicy = `proxy:${importedId}`;
      } else if (legacyWebProxyMode === "direct") {
        migratedWebProxyPolicy = "none";
      }
      if (legacyProxyRow) this.database.prepare("DELETE FROM web_proxy_secret WHERE id = 1").run();
      migratedProxySettings = true;
    }
    const proxyServerIds = new Set(proxyServers.map((server) => server.id));
    if (proxyDefaultPolicy.startsWith("proxy:") && !proxyServerIds.has(proxyDefaultPolicy.slice("proxy:".length))) {
      proxyDefaultPolicy = "none";
    }
    const normalizeSavedProxyPolicy = (value: unknown): ProxyPolicy => {
      try {
        const policy = normalizeProxyPolicy(value ?? "inherit", "proxyPolicy");
        const serverId = policy.startsWith("proxy:") ? policy.slice("proxy:".length) : undefined;
        return serverId && !proxyServerIds.has(serverId) ? "inherit" : policy;
      } catch {
        return "inherit";
      }
    };

    const savedProviders = Array.isArray(saved.providers) ? saved.providers : [];
    const providers = savedProviders.map((provider) => ({
      ...validateLiveProvider(provider),
      createdAt: provider.createdAt,
      hasApiToken: modelIdsWithSecrets.has(providerSecretKey(provider.id)),
      id: provider.id,
      proxyPolicy: normalizeSavedProxyPolicy(provider.proxyPolicy),
      tokenOptional: provider.tokenOptional === true,
      updatedAt: provider.updatedAt,
    }));
    const providerIds = new Set(providers.map((provider) => provider.id));
    const providerHasToken = new Map(providers.map((provider) => [provider.id, provider.hasApiToken]));

    const savedModels = Array.isArray(saved.models) ? saved.models : [];
    const models = savedModels
      .filter((model) => {
        const legacy = model as ModelProfile & { builtin?: boolean; demoMode?: boolean };
        return legacy.id !== "builtin-demo" && legacy.demoMode !== true && legacy.model !== "deterministic-demo";
      })
      .map((model) => {
        const lastConnectivityTest = normalizeModelConnectivityTestRecord(model.lastConnectivityTest);
        const endpointFacts = normalizeModelEndpointFacts(model.endpointFacts);
        return {
          ...validateLiveModel(model),
          createdAt: model.createdAt,
          ...(endpointFacts !== undefined ? { endpointFacts } : {}),
          hasApiToken: modelIdsWithSecrets.has(model.id)
            || (typeof model.providerId === "string" && providerHasToken.get(model.providerId) === true),
          id: model.id,
          // `validateLiveModel` is the save whitelist, so state it does not own
          // has to be carried over explicitly or a restart loses it.
          ...(lastConnectivityTest !== undefined ? { lastConnectivityTest } : {}),
          // A profile whose provider disappeared keeps working standalone: its
          // connection fields were always stored on the profile itself.
          ...(typeof model.providerId === "string" && providerIds.has(model.providerId)
            ? { providerId: model.providerId }
            : {}),
          proxyPolicy: normalizeSavedProxyPolicy(model.proxyPolicy),
          updatedAt: model.updatedAt,
        };
      });

    // Profiles that predate the provider registry own their connection fields
    // and used to be edited through a separate "standalone" surface. Group
    // them by connection so every one of them is reachable through the
    // provider list, without touching profile ids or endpoints.
    const standaloneMigration = planStandaloneProfileMigration(models, {
      newProviderId: () => randomUUID(),
      now: new Date().toISOString(),
    });
    for (const provider of standaloneMigration.providers) providers.push(provider);
    for (const model of models) {
      const providerId = standaloneMigration.assignments.get(model.id);
      if (providerId) model.providerId = providerId;
    }

    const migratedProviders = JSON.stringify(providers) !== JSON.stringify(savedProviders);
    const migratedModels = JSON.stringify(models) !== JSON.stringify(savedModels);
    const modelIds = new Set(models.map((model) => model.id));
    const defaultGlobalSettings = emptyCatalog(this.initialTimeoutSettings, this.initialQuotaSettings).globalSettings;
    const normalizedGlobalSettings = saved.globalSettings === undefined
      ? undefined
      : withoutIdeaTreeOverride(withoutSkillSelection(normalizeRuntimeSettings(saved.globalSettings, modelIds, this.skillIds, false, this.connectorIds)));
    const globalSettings = normalizedGlobalSettings === undefined
      ? defaultGlobalSettings
      : normalizedGlobalSettings;
    // One-time backward-compat migration: "web" (web_search / web_fetch) was an
    // unconditional base tool before this version. On first load of a persisted
    // catalog that has not yet been migrated, seed "web" into global
    // enabledConnectorIds so existing deployments keep web access by default.
    // The webConnectorMigrated flag ensures the seed runs exactly once; a user
    // who later removes "web" at the global layer will not have it re-added.
    const webConnectorMigrated = saved.webConnectorMigrated === true;
    if (!webConnectorMigrated
      && Array.isArray(globalSettings.enabledConnectorIds)
      && !globalSettings.enabledConnectorIds.includes("web")) {
      globalSettings.enabledConnectorIds = [...globalSettings.enabledConnectorIds, "web"];
    }
    const memoryGraphSettings = normalizeMemoryGraphSettings(saved.memoryGraphSettings);
    // Seeded once, for a directory that has no setting yet: where no sidecar runs, the graph starts off.
    if (saved.memoryGraphSettings === undefined && !this.memoryGraphAvailable) memoryGraphSettings.enabled = false;
    // Per-Runner NPU selections. Unknown shapes are dropped rather than
    // trusted: a malformed entry would otherwise reach a sandbox launch.
    const npuDeviceSelections = normalizeNpuDeviceSelections(saved.npuDeviceSelections);
    const migratedMemoryGraphSettings = JSON.stringify(memoryGraphSettings) !== JSON.stringify(saved.memoryGraphSettings ?? null);
    const ideaTreeSettings = resolveIdeaTreeSettings(saved.ideaTreeSettings);
    const migratedIdeaTreeSettings = JSON.stringify(ideaTreeSettings) !== JSON.stringify(saved.ideaTreeSettings ?? null);
    // One-time backward-compat seed: if no password is stored yet but `.env`
    // still carries SCIENCE_AGENT_MEMORY_GRAPH_NEO4J_PASSWORD (pre-frontend-
    // toggle users), seed the encrypted store from it. Subsequent loads ignore
    // the env value — the runtime reads the store, set via System Settings.
    if (this.initialNeo4jPassword && !this.database!.prepare("SELECT 1 FROM memory_graph_secret WHERE id = 1").get()) {
      this.database!.prepare(
        "INSERT INTO memory_graph_secret (id, encrypted_password) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET encrypted_password = excluded.encrypted_password",
      ).run(this.encryptModelApiToken("memory-graph:neo4j", this.initialNeo4jPassword));
    }
    // Upgrade path: catalogs written before the `backend` setting carry no such
    // key. Someone who already saved a Neo4j password was using Neo4j, so keep
    // them there instead of silently switching to the (empty) local store.
    const savedGraphSettings = saved.memoryGraphSettings;
    const hadBackendSetting = isRecord(savedGraphSettings) && savedGraphSettings.backend !== undefined;
    if (!hadBackendSetting && this.database!.prepare("SELECT 1 FROM memory_graph_secret WHERE id = 1").get()) {
      memoryGraphSettings.backend = "neo4j";
    }
    const projects = (Array.isArray(saved.projects) ? saved.projects : []).map((project) => {
      // Upgrade path: records written before external workspaces existed carry
      // no `workspaceKind` at all. They are managed Projects and must keep the
      // exact workspace they had; only a record that actually names an external
      // root is treated as external. The field is written to the catalog only
      // for an external Project: absence already means managed, and a research
      // package embeds this record, so a redundant `"managed"` would change the
      // package's bytes. Dropping a stored `"managed"` also cleans it up on the
      // next save.
      const { externalRoot: savedExternalRoot, workspaceKind: savedWorkspaceKind, ...rest } = project as typeof project & { externalRoot?: unknown };
      const external = savedWorkspaceKind === "external"
        && typeof savedExternalRoot === "string" && savedExternalRoot.trim() !== "";
      return {
        ...rest,
        ...(external
          ? { externalRoot: savedExternalRoot as string, workspaceKind: "external" as const }
          : {}),
        remoteRunnerHostIds: Array.isArray(rest.remoteRunnerHostIds)
          ? rest.remoteRunnerHostIds.filter((id): id is string => typeof id === "string")
          : [],
        settingsOverrides: normalizeRuntimeSettings(rest.settingsOverrides, modelIds, this.skillIds, false, this.connectorIds),
      };
    });
    // Keep the cross-process registry in step with the catalog: workspace
    // versioning and coordination read it without opening the catalog.
    // A missing, renamed or unmounted folder is a normal user action: it must
    // not keep the catalog from loading. The registry is a best-effort cache for
    // versioning/coordination; status and execution re-check the live folder.
    await Promise.all(projects
      .filter((project) => project.workspaceKind === "external" && project.externalRoot)
      .map((project) => markExternalWorkspaceRoot(this.dataDir, project.externalRoot!).catch(() => undefined)));
    const migratedHierarchicalSettings = saved.globalSettings === undefined
      || JSON.stringify(globalSettings) !== JSON.stringify(saved.globalSettings)
      || JSON.stringify(projects) !== JSON.stringify(saved.projects ?? [])
      || !webConnectorMigrated;
    const environments = Array.isArray(saved.environments) ? saved.environments : [];
    const defaultExternalEnvironmentId = typeof saved.defaultExternalEnvironmentId === "string"
      && environments.some((environment) => environment.id === saved.defaultExternalEnvironmentId
        && environment.kind === "external" && environment.status === "ready")
      ? saved.defaultExternalEnvironmentId
      : undefined;
    const savedEnvironmentRevisions = Array.isArray(saved.environmentRevisions) && saved.environmentRevisions.length
      ? saved.environmentRevisions
      : [defaultEnvironmentRevision(), defaultShellEnvironmentRevision()];
    const environmentRevisions = savedEnvironmentRevisions.map((revision) => {
      if (revision.id === DEFAULT_ENVIRONMENT_REVISION_ID) {
        return { ...defaultEnvironmentRevision(), ...revision, snapshot: defaultEnvironmentRevision().snapshot };
      }
      if (revision.id === defaultShellEnvironmentRevision().id) {
        return { ...defaultShellEnvironmentRevision(), ...revision, snapshot: defaultShellEnvironmentRevision().snapshot };
      }
      const legacy = revision as EnvironmentRevision & { snapshot?: EnvironmentRevision["snapshot"] };
      return {
        channels: legacy.channels ?? [],
        createdAt: legacy.createdAt,
        environmentId: legacy.environmentId ?? "legacy-unknown",
        id: legacy.id,
        language: legacy.language,
        languageVersion: legacy.languageVersion,
        ...(legacy.localWheels?.length ? { localWheels: legacy.localWheels } : {}),
        packages: legacy.packages ?? [],
        packageSpecHash: legacy.packageSpecHash,
        platform: legacy.platform ?? "unknown",
        provisioner: legacy.provisioner ?? "legacy",
        runnerVersion: legacy.runnerVersion,
        snapshot: legacy.snapshot ?? { hash: legacy.packageSpecHash, size: 0 },
      };
    });
    if (!environmentRevisions.some((revision) => revision.id === DEFAULT_ENVIRONMENT_REVISION_ID)) {
      environmentRevisions.push(defaultEnvironmentRevision());
    }
    if (!environmentRevisions.some((revision) => revision.id === defaultShellEnvironmentRevision().id)) {
      environmentRevisions.push(defaultShellEnvironmentRevision());
    }
    const migratedEnvironmentRevisions = JSON.stringify(environmentRevisions) !== JSON.stringify(savedEnvironmentRevisions);
    const permissionEpochs = Array.isArray(saved.permissionEpochs) ? [...saved.permissionEpochs] : [];
    const savedPermissionGrants = Array.isArray(saved.permissionGrants) ? saved.permissionGrants : [];
    const permissionGrants = savedPermissionGrants
      .map((grant) => ({ ...grant, state: grant.state === "revoked" ? "revoked" as const : "active" as const }));
    const migratedPermissionGrants = JSON.stringify(permissionGrants) !== JSON.stringify(savedPermissionGrants);
    const permissionRequests = Array.isArray(saved.permissionRequests) ? saved.permissionRequests : [];
    const savedArtifacts = Array.isArray(saved.artifacts) ? saved.artifacts : [];
    const savedArtifactVersions = Array.isArray(saved.artifactVersions) ? saved.artifactVersions : [];
    const artifactAnnotations = Array.isArray(saved.artifactAnnotations) ? saved.artifactAnnotations : [];
    const savedSpecialists = Array.isArray(saved.specialists) ? saved.specialists : [];
    // Merge built-in specialists: user specialists from the saved catalog are
    // kept as-is; built-ins are re-seeded from the pinned definitions so their
    // instructions/description/name/connectorIds/enabledSkillIds stay
    // authoritative. Only the user's persisted `enabled` toggle is carried over
    // (every other field is overwritten by the pinned definition on each load,
    // so pinned upgrades always propagate).
    const specialists = [
      ...savedSpecialists.filter((specialist) => !specialist.builtIn).map(specialist => ({
        ...specialist,
        capabilityAccess: specialistCapabilityAccess(specialist),
        allowedTools: normalizeSpecialistAllowedTools(specialist.allowedTools),
        runtime: normalizeSpecialistRuntime(specialist.runtime),
      })),
      ...BUILTIN_SPECIALISTS.map((builtin) => {
        const existing = savedSpecialists.find((candidate) => candidate.id === builtin.id);
        return existing?.builtIn
          ? { ...structuredClone(builtin), ...(typeof existing.enabled === "boolean" ? { enabled: existing.enabled } : {}) }
          : { ...structuredClone(builtin) };
      }),
    ];
    const migratedSpecialists = JSON.stringify(specialists) !== JSON.stringify(savedSpecialists);
    const specialistIds = new Set(specialists.map((specialist) => specialist.id));
    // A catalog written by a newer build keeps these three collections in rows
    // of their own; the JSON only carries the flag saying so. An older one still
    // has them inline — and after a downgrade it also arrives without the flag,
    // while the tables still hold what the newer build wrote. Both views are
    // read, and merged instead of one replacing the other.
    const sideTablesSeeded = saved.sideTablesSeeded === true;
    const rawStoredSubagents = this.readSubagentsTable();
    // Rows are normalized on every load, not just when they arrive from the
    // legacy JSON: a `running` row means a previous API died mid-task, and this
    // is where that becomes the placeholder a continuation may replace.
    const storedSubagents = rawStoredSubagents?.flatMap((subagent) => {
      const normalized = normalizePersistedSubagent(subagent);
      return normalized ? [normalized] : [];
    });
    const savedSubagents = Array.isArray(saved.subagents)
      ? saved.subagents
      : Array.isArray(saved.delegationTracks) ? saved.delegationTracks : [];
    const jsonSubagents = savedSubagents.flatMap((subagent) => {
      const normalized = normalizePersistedSubagent(subagent);
      return normalized ? [normalized] : [];
    });
    const subagents = storedSubagents === undefined
      ? jsonSubagents
      : sideTablesSeeded ? storedSubagents : mergePersistedRows(storedSubagents, jsonSubagents);
    const migratedSubagents = storedSubagents === undefined
      && (!Array.isArray(saved.subagents) || JSON.stringify(subagents) !== JSON.stringify(savedSubagents));
    const recoveredStoredSubagents = rawStoredSubagents !== undefined
      && JSON.stringify(storedSubagents) !== JSON.stringify(rawStoredSubagents);
    const savedRemoteHosts = Array.isArray(saved.remoteHosts) ? saved.remoteHosts : [];
    const remoteHosts = savedRemoteHosts.map(normalizePersistedRemoteHost);
    const migratedRemoteHosts = JSON.stringify(remoteHosts) !== JSON.stringify(savedRemoteHosts);
    const remoteJobs = Array.isArray(saved.remoteJobs) ? saved.remoteJobs : [];
    const remoteWorkspaceSyncs = Array.isArray(saved.remoteWorkspaceSyncs) ? saved.remoteWorkspaceSyncs : [];
    const timeoutSettings = saved.timeoutSettings === undefined
      ? structuredClone(this.initialTimeoutSettings)
      : normalizeTimeoutSettings(saved.timeoutSettings);
    const migratedQuotaSettings = saved.quotaSettings !== undefined
      && isRecord(saved.quotaSettings)
      && (saved.quotaSettings.uploadMaxFileBytes === undefined
        || saved.quotaSettings.uploadMaxRequestBytes === undefined);
    const quotaSettings = saved.quotaSettings === undefined
      ? structuredClone(this.initialQuotaSettings)
      : resolveQuotaSettings(saved.quotaSettings, this.initialQuotaSettings);
    const sandboxNetworkSettings = resolveSandboxNetworkSettings(
      saved.sandboxNetworkSettings,
      DEFAULT_SANDBOX_NETWORK_SETTINGS,
    );
    const webSettings = savedWebInput === undefined
      ? structuredClone(DEFAULT_WEB_SETTINGS)
      : normalizeWebSettings(savedWebInput);
    webSettings.proxyPolicy = migratedWebProxyPolicy ?? normalizeSavedProxyPolicy(webSettings.proxyPolicy);
    const environmentSourceSettings = normalizeEnvironmentSourceSettings(saved.environmentSourceSettings, false);
    const migratedEnvironmentSourceSettings = JSON.stringify(environmentSourceSettings)
      !== JSON.stringify(saved.environmentSourceSettings ?? null);
    const epochIds = new Set(permissionEpochs.map((epoch) => epoch.id));
    let migratedEpoch = false;
    let migratedSessionSettings = false;
    const savedSessions = Array.isArray(saved.sessions) ? saved.sessions : [];
    const sessions = savedSessions.map((session) => {
      let permissionEpochId = session.permissionEpochId;
      if (!permissionEpochId || !epochIds.has(permissionEpochId)) {
        const epoch = createPermissionEpoch(
          session.id,
          "Migrated from pre-M1 session",
          undefined,
          undefined,
          sandboxNetworkAccess(sandboxNetworkSettings),
        );
        permissionEpochs.push(epoch);
        epochIds.add(epoch.id);
        permissionEpochId = epoch.id;
        migratedEpoch = true;
      }
      if (!Array.isArray(session.enabledConnectorIds)
        || !Array.isArray(session.enabledSkillIds)
        || session.semanticReviewEnabled === undefined) migratedSessionSettings = true;
      // Legacy catalogs stored the session choice in compatibility fields.
      const modelId = session.modelId;
      const reviewModelId = session.reviewModelId;
      const enabledConnectorIds = Array.isArray(session.enabledConnectorIds)
        ? session.enabledConnectorIds.filter((id): id is ConnectorId => this.connectorIds.has(id))
        : [];
      // Compatibility mirror only; syncSessionCompatibility recomputes it after load.
      const enabledSkillIds = Array.isArray(session.enabledSkillIds)
        ? session.enabledSkillIds.filter((id): id is string => this.skillIds.has(id))
        : [];
      const semanticReviewEnabled = session.semanticReviewEnabled ?? true;
      const reviewerAutomaticReviewEnabled = typeof session.reviewerAutomaticReviewEnabled === "boolean"
        ? session.reviewerAutomaticReviewEnabled
        : DEFAULT_SESSION_REVIEWER_SPECIALIST_SETTINGS.automaticReviewEnabled;
      const reviewerSpecialistLevel = isReviewerSpecialistLevel(session.reviewerSpecialistLevel)
        ? session.reviewerSpecialistLevel
        : DEFAULT_REVIEWER_SPECIALIST_LEVEL;
      const reviewCriteria = Array.isArray(session.reviewCriteria)
        ? session.reviewCriteria.filter((criterion): criterion is string => typeof criterion === "string").slice(0, 20)
        : [];
      const reviewMode = session.reviewMode === "manual" ? "manual" as const : "auto" as const;
      const settingsOverrides = isRecord(session.settingsOverrides)
        ? normalizeRuntimeSettings(session.settingsOverrides, modelIds, this.skillIds, false, this.connectorIds,
          { allowExternalEnvironment: true })
        : {
            enabledConnectorIds,
            ...(modelId && modelIds.has(modelId) ? { modelId } : {}),
            ...(reviewModelId && modelIds.has(reviewModelId) ? { reviewModelId } : {}),
            semanticReviewEnabled,
          };
      // Persisted session overrides keep their explicit model references even
      // when the profile is gone, so the choice still blocks inherited fallbacks.
      if (isRecord(session.settingsOverrides)) {
        for (const field of ["modelId", "reviewModelId"] as const) {
          const raw = session.settingsOverrides[field];
          if (typeof raw === "string" && !modelIds.has(raw)) {
            settingsOverrides[field] = raw;
          }
        }
      } else {
        if (typeof modelId === "string") settingsOverrides.modelId = modelId;
        if (typeof reviewModelId === "string") settingsOverrides.reviewModelId = reviewModelId;
      }
      const savedApproval = session as Omit<Session, "approvalMode"> & {
        approvalMode?: Session["approvalMode"] | "never_ask";
      };
      return {
        approvalMode: savedApproval.approvalMode === "always_allow"
          || savedApproval.approvalMode === "never_ask"
          ? "always_allow" as const
          : savedApproval.approvalMode === "auto"
            ? "auto" as const
            : "ask_for_dangerous" as const,
        autoApplyLowRiskConfiguration: session.autoApplyLowRiskConfiguration === true,
        ...(session.runnerRecovery === "ask" || session.runnerRecovery === "fail" ? { runnerRecovery: session.runnerRecovery } : {}),
        ...(session.archivedAt ? { archivedAt: session.archivedAt } : {}),
        ...(session.researchSnapshot ? { researchSnapshot: structuredClone(session.researchSnapshot) } : {}),
        ...(session.conversationBranch ? { conversationBranch: structuredClone(session.conversationBranch) } : {}),
        createdAt: session.createdAt,
        enabledConnectorIds,
        enabledSkillIds,
        id: session.id,
        modelId,
        permissionEpochId,
        projectId: session.projectId,
        reviewModelId,
        reviewCriteria,
        reviewMode,
        ...normalizePersistedSessionRemoteRunners(session),
        reviewerAutomaticReviewEnabled,
        reviewerSpecialistLevel,
        semanticReviewEnabled,
        settingsOverrides,
        ...(session.specialistId && specialistIds.has(session.specialistId) ? { specialistId: session.specialistId } : { specialistId: undefined }),
        title: session.title,
        updatedAt: session.updatedAt,
      } as Session;
    });
    const sessionsById = new Map(sessions.map((session) => [session.id, session]));
    const projectIds = new Set(projects.map((project) => project.id));
    const savedWorkspaceFileRecords = Array.isArray(saved.workspaceFileRecords) ? saved.workspaceFileRecords : [];
    const normalizedWorkspaceFileRecords = savedWorkspaceFileRecords
      .flatMap((value) => savedWorkspaceFileRecord(value) ?? [])
      .filter((record) => projectIds.has(record.projectId)
        && (!sessionsById.has(record.sessionId) || sessionsById.get(record.sessionId)?.projectId === record.projectId));
    const workspaceFileProjects = new Map(normalizedWorkspaceFileRecords.map((record) => [record.id, record.projectId]));
    const savedWorkspaceFileRevisions = Array.isArray(saved.workspaceFileRevisions) ? saved.workspaceFileRevisions : [];
    const normalizedWorkspaceFileRevisions = savedWorkspaceFileRevisions
      .flatMap((value) => savedWorkspaceFileRevision(value) ?? [])
      .filter((revision) => workspaceFileProjects.get(revision.fileId) === revision.projectId);
    const workspaceFileRevisionIds = new Set(normalizedWorkspaceFileRevisions.map((revision) => revision.id));
    const jsonWorkspaceFileRecords = normalizedWorkspaceFileRecords
      .filter((record) => workspaceFileRevisionIds.has(record.currentRevisionId));
    const retainedWorkspaceFileRecordIds = new Set(jsonWorkspaceFileRecords.map((record) => record.id));
    const jsonWorkspaceFileRevisions = normalizedWorkspaceFileRevisions
      .filter((revision) => retainedWorkspaceFileRecordIds.has(revision.fileId));
    const storedWorkspaceProvenance = this.readWorkspaceProvenanceTables();
    const workspaceFileRecords = storedWorkspaceProvenance === undefined
      ? jsonWorkspaceFileRecords
      : sideTablesSeeded
        ? storedWorkspaceProvenance.records
        : mergePersistedRows(storedWorkspaceProvenance.records, jsonWorkspaceFileRecords);
    const workspaceFileRevisions = storedWorkspaceProvenance === undefined
      ? jsonWorkspaceFileRevisions
      : sideTablesSeeded
        ? storedWorkspaceProvenance.revisions
        : mergePersistedRows(storedWorkspaceProvenance.revisions, jsonWorkspaceFileRevisions);
    const migratedWorkspaceFileProvenance = storedWorkspaceProvenance === undefined
      && (!Array.isArray(saved.workspaceFileRecords)
        || !Array.isArray(saved.workspaceFileRevisions)
        || JSON.stringify(jsonWorkspaceFileRecords) !== JSON.stringify(savedWorkspaceFileRecords)
        || JSON.stringify(jsonWorkspaceFileRevisions) !== JSON.stringify(savedWorkspaceFileRevisions));
    const savedVersionsByArtifactId = new Map<string, ScientificArtifactVersion[]>();
    for (const version of savedArtifactVersions) {
      const values = savedVersionsByArtifactId.get(version.artifactId) ?? [];
      values.push(version);
      savedVersionsByArtifactId.set(version.artifactId, values);
    }
    const usedArtifactNames = new Set<string>();
    const artifacts = savedArtifacts.flatMap((savedArtifact) => {
      const legacy = savedArtifact as Partial<ScientificArtifact> & Pick<ScientificArtifact, "createdAt" | "currentVersion" | "id" | "kind" | "logicalName" | "sessionId" | "updatedAt">;
      const createdInSessionId = legacy.createdInSessionId ?? legacy.sessionId;
      const session = sessionsById.get(createdInSessionId);
      const projectId = legacy.projectId ?? session?.projectId;
      if (!projectId) return [];
      const deletedAt = typeof legacy.deletedAt === "string" && legacy.deletedAt ? legacy.deletedAt : undefined;
      const baseName = (legacy.name ?? legacy.logicalName).trim();
      let name = baseName;
      // Artifact identity is per Session: two Sessions in one Project may each
      // publish `report.md` (new_artifact), and moving a Session into a Project
      // that already has that name must not rename it on the next load.
      let key = `${projectId}\0${createdInSessionId}\0${name}`;
      if (!deletedAt) {
        if (usedArtifactNames.has(key)) {
          name = `${baseName} (s-${createdInSessionId.slice(0, 8)})`;
          key = `${projectId}\0${createdInSessionId}\0${name}`;
          if (usedArtifactNames.has(key)) name = `${name}-${legacy.id.slice(0, 8)}`;
        }
        usedArtifactNames.add(`${projectId}\0${createdInSessionId}\0${name}`);
      }
      const firstVersion = savedVersionsByArtifactId.get(legacy.id)?.toSorted((left, right) => left.version - right.version)[0];
      const origin: ArtifactOrigin = legacy.origin
        ?? (firstVersion?.executionRunIds?.length ? "legacy_auto" : "user_upload");
      return [{
        createdAt: legacy.createdAt,
        createdInProjectId: legacy.createdInProjectId ?? projectId,
        createdInSessionId,
        createdInSessionTitle: legacy.createdInSessionTitle ?? session?.title ?? "Deleted Session",
        currentVersion: legacy.currentVersion,
        ...(deletedAt ? { deletedAt } : {}),
        ...(legacy.description ? { description: legacy.description } : {}),
        id: legacy.id,
        // `.json` entries recorded before JSON had its own kind are stored as
        // "dataset"; upgrade them on load so preview routing, the kind icon and
        // the "kind cannot change across versions" guard all agree.
        kind: resolveScientificArtifactKind(legacy.kind, name),
        logicalName: name,
        name,
        origin,
        ...(legacy.originMeta ? { originMeta: structuredClone(legacy.originMeta) } : {}),
        projectId,
        sessionId: createdInSessionId,
        ...(legacy.title ? { title: legacy.title } : {}),
        updatedAt: legacy.updatedAt,
      } satisfies ScientificArtifact];
    });
    const artifactsById = new Map(artifacts.map((artifact) => [artifact.id, artifact]));
    const artifactVersions = savedArtifactVersions.flatMap((savedVersion) => {
      const artifact = artifactsById.get(savedVersion.artifactId);
      if (!artifact) return [];
      return [{
        ...savedVersion,
        projectId: savedVersion.projectId ?? artifact.projectId,
        ...(savedVersion.sourcePath ? { sourcePath: savedVersion.sourcePath } : { sourcePath: artifact.logicalName }),
      } satisfies ScientificArtifactVersion];
    });
    const normalizedArtifactVersionNumbers = normalizeArtifactVersionNumbers(artifactsById, artifactVersions);
    const migratedArtifactCatalog = normalizedArtifactVersionNumbers
      || JSON.stringify(artifacts) !== JSON.stringify(savedArtifacts)
      || JSON.stringify(artifactVersions) !== JSON.stringify(savedArtifactVersions);
    const savedReviewerSpecialistLevel: unknown = saved.reviewerSpecialistLevel;
    const reviewerSpecialistLevel = savedReviewerSpecialistLevel === "smart"
      ? "deep"
      : isReviewerSpecialistLevel(savedReviewerSpecialistLevel)
        ? savedReviewerSpecialistLevel
        : DEFAULT_REVIEWER_SPECIALIST_LEVEL;
    const migratedReviewerSpecialistLevel = saved.reviewerSpecialistLevel !== reviewerSpecialistLevel;
    const savedReviewerFeedbackPolicy: unknown = saved.reviewerSpecialistFeedbackPolicy;
    const reviewerSpecialistFeedbackPolicy = isReviewerFeedbackPolicy(savedReviewerFeedbackPolicy)
      ? savedReviewerFeedbackPolicy
      : DEFAULT_REVIEWER_FEEDBACK_POLICY;
    const migratedReviewerFeedbackPolicy = saved.reviewerSpecialistFeedbackPolicy !== reviewerSpecialistFeedbackPolicy;
    // #323/#413: Reviewer capability defaults on. Missing field → on. A persisted
    // false without the one-time migration flag is the pre-#353 product default
    // and is lifted once; later explicit opt-outs set the flag and stay off.
    let reviewerSpecialistEnabled = saved.reviewerSpecialistEnabled
      ?? DEFAULT_REVIEWER_SPECIALIST_SETTINGS.enabled;
    let reviewerSpecialistDefaultOnMigrated = saved.reviewerSpecialistDefaultOnMigrated === true;
    let migratedReviewerSpecialistDefaultOn = false;
    if (!reviewerSpecialistDefaultOnMigrated) {
      if (reviewerSpecialistEnabled === false) {
        reviewerSpecialistEnabled = DEFAULT_REVIEWER_SPECIALIST_SETTINGS.enabled;
      }
      reviewerSpecialistDefaultOnMigrated = true;
      migratedReviewerSpecialistDefaultOn = true;
    }
    this.catalog = {
      artifactAnnotations,
      artifactVersions,
      artifacts,
      subagents,
      environments,
      environmentRevisions,
      environmentSourceSettings,
      ...(defaultExternalEnvironmentId ? { defaultExternalEnvironmentId } : {}),
      globalSettings,
      ideaTreeSettings,
      mcpProxyPolicies,
      memoryGraphSettings,
      npuDeviceSelections,
      models,
      permissionEpochs,
      permissionGrants,
      permissionRequests,
      projects,
      providers,
      proxyDefaultPolicy,
      ...(typeof saved.proxyNoProxy === "string" ? { proxyNoProxy: saved.proxyNoProxy } : {}),
      proxyServers,
      quotaSettings,
      sandboxNetworkSettings,
      reviewerSpecialistEnabled,
      reviewerSpecialistFeedbackPolicy,
      reviewerSpecialistLevel,
      reviewerSpecialistDefaultOnMigrated,
      remoteHosts,
      remoteJobs,
      remoteWorkspaceSyncs,
      sessions,
      specialists,
      timeoutSettings,
      webSettings,
      workspaceFileRecords,
      workspaceFileRevisions,
      sideTablesSeeded: true,
      webConnectorMigrated: true,
    };
    // Move an older catalog's inline collections into their tables once, before
    // the catalog row is rewritten without them. No flag can also mean a build
    // from before these tables wrote the row after a downgrade: it does not
    // preserve the flag, and its arrays are its whole view of the data. Both
    // views were merged above, so the rows this build already held and the
    // older one never saw stay in the catalog; here they are written back
    // (`INSERT OR REPLACE`, never a delete).
    if (!sideTablesSeeded) {
      const retained = this.countSideTableRows();
      if (retained > 0) console.warn(`catalog_side_tables_seeded_again: ${retained} rows kept from a newer build`);
      this.seedSideTables(subagents, workspaceFileRecords, workspaceFileRevisions);
    }
    if (recoveredStoredSubagents) {
      const rawById = new Map(rawStoredSubagents.map((subagent) => [subagent.id, subagent]));
      for (const subagent of subagents) {
        if (JSON.stringify(rawById.get(subagent.id)) !== JSON.stringify(subagent)) this.stageSubagent(subagent);
      }
    }
    for (const session of sessions) this.syncSessionCompatibility(session);
    const migratedSessionOverrides = JSON.stringify(sessions) !== JSON.stringify(savedSessions);
    if (sideTablesSeeded === false
      || !Array.isArray(saved.models)
      || !Array.isArray(saved.providers)
      || migratedProviders
      || !Array.isArray(saved.artifacts)
      || !Array.isArray(saved.artifactVersions)
      || !Array.isArray(saved.artifactAnnotations)
      || !Array.isArray(saved.environments)
      || !Array.isArray(saved.environmentRevisions)
      || !Array.isArray(saved.permissionEpochs)
      || !Array.isArray(saved.permissionGrants)
      || !Array.isArray(saved.permissionRequests)
      || !Array.isArray(saved.remoteHosts)
      || !Array.isArray(saved.remoteJobs)
      || !Array.isArray(saved.remoteWorkspaceSyncs)
      || !Array.isArray(saved.specialists)
      || saved.timeoutSettings === undefined
      || saved.quotaSettings === undefined
      || saved.sandboxNetworkSettings === undefined
      || migratedQuotaSettings
      || saved.webSettings === undefined
      || migratedEnvironmentSourceSettings
      || migratedProxySettings
      || migratedModels
      || migratedHierarchicalSettings
      || migratedMemoryGraphSettings
      || migratedIdeaTreeSettings
      || migratedEnvironmentRevisions
      || migratedEpoch
      || migratedSessionSettings
      || migratedSessionOverrides
      || migratedSubagents
      || recoveredStoredSubagents
      || migratedPermissionGrants
      || migratedReviewerSpecialistLevel
      || migratedReviewerFeedbackPolicy
      || migratedReviewerSpecialistDefaultOn
      || migratedSpecialists
      || migratedArtifactCatalog
      || migratedWorkspaceFileProvenance
      || migratedRemoteHosts
      || importedLegacyCatalog
    ) {
      await this.saveCatalog();
    }
    await this.recoverTrashOperations();
    await this.recoverMoveOperations();
    await this.rebuildActiveRunIndex();
    this.loaded = true;
  }

  close(): void {
    this.shellExecutionStore?.close();
    this.executionBlocks.close();
    this.database?.close();
    this.database = undefined;
    this.secretKey = undefined;
    // Rows staged against the closed connection can never be flushed; keeping
    // them would smear one database's writes into the next `load`.
    this.clearPendingSideTables();
    this.dropWorkspaceProvenanceCache();
    this.loaded = false;
  }

  /**
   * Persist the catalog. `mutate` runs in the same synchronous turn as the
   * sqlite write, so a reader cannot observe a session that has been removed
   * from memory but not committed. A failed write restores the pre-mutate
   * catalog, including rows added while this save waited for the queue.
   */
  private async saveCatalog(mutate?: () => void, inTransaction?: (database: DatabaseSync) => void): Promise<void> {
    const apply = () => {
      const previous = mutate || inTransaction ? this.snapshotCatalogForRollback() : undefined;
      try {
        mutate?.();
        const database = this.database;
        if (!database) throw new Error("Catalog database is not initialized");
        // One transaction for the catalog row and the side-table rows staged
        // since the last save: a reader must never observe a catalog that names
        // a file whose row is not there yet.
        database.exec("BEGIN IMMEDIATE");
        try {
          inTransaction?.(database);
          database.prepare("INSERT INTO catalog_state (id, json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json")
            .run(JSON.stringify(this.persistedCatalog()));
          this.flushSideTables(database);
          database.exec("COMMIT");
        } catch (error) {
          database.exec("ROLLBACK");
          throw error;
        }
        this.clearPendingSideTables();
      } catch (error) {
        if (previous) this.restoreCatalog(previous);
        throw error;
      }
    };
    // A rejected save must not drop every later write. `run` still rejects for this caller.
    const run = this.saveQueue.then(apply, apply);
    this.saveQueue = run.then(() => undefined, () => undefined);
    await run;
  }





  private cleanupConfigurationSession(sessionId: string): void {
    if (!this.database) return;
    const exists = (table: string) => Boolean(this.database!.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
    if (exists("configuration_requests_v2")) {
      const requestIds = this.database.prepare("SELECT id FROM configuration_requests_v2 WHERE session_id=?").all(sessionId) as Array<{ id: string }>;
      if (exists("configuration_native_activation_v2")) for (const item of requestIds)
        this.database.prepare("DELETE FROM configuration_native_activation_v2 WHERE request_id=?").run(item.id);
      new ConfigurationRepository(this.database).deleteSession(sessionId);
    }
    if (exists("configuration_native_overlays_v3")) this.database.prepare("DELETE FROM configuration_native_overlays_v3 WHERE session_id=?").run(sessionId);
    if (exists("configuration_native_runs_v3")) this.database.prepare("DELETE FROM configuration_native_runs_v3 WHERE session_id=?").run(sessionId);
    if (exists("configuration_credential_drafts")) new ConfigurationCredentialBridge(this.database, this.configurationSecretCipher()).clearSession(sessionId);
    if (exists("configuration_endpoint_consents")) this.database.prepare("DELETE FROM configuration_endpoint_consents WHERE session_id=?").run(sessionId);
  }





  async appendConfigurationRequestNotice(sessionId: string, requestId: string): Promise<void> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    await this.mutateArray<ChatMessage, void>(this.messagesPath(sessionId), messages => {
      const id = "configuration:" + requestId;
      const previous = messages.find(message => message.id === id);
      if (previous) { previous.configurationRequestId = requestId; return; }
      messages.push({ id, role: "user", kind: "configuration_notice", content: "", configurationRequestId: requestId,
        createdAt: new Date().toISOString() });
    });
  }










  /** What the catalog row holds: everything but the three collections that are
   *  rows of their own. Building this projection is cheap — it copies the
   *  catalog's own keys, not the arrays. */
  private persistedCatalog(): PersistedCatalog {
    const { subagents: _subagents, workspaceFileRecords: _records, workspaceFileRevisions: _revisions, ...persisted } = this.catalog;
    return persisted;
  }

  private snapshotCatalogForRollback(): CatalogRollback {
    return {
      deletedSubagents: [...this.deletedSubagents],
      deletedWorkspaceFiles: [...this.deletedWorkspaceFiles],
      deletedWorkspaceRevisions: [...this.deletedWorkspaceRevisions],
      pendingSubagents: [...this.pendingSubagents.entries()],
      pendingWorkspaceFiles: [...this.pendingWorkspaceFiles.entries()],
      pendingWorkspaceRevisions: [...this.pendingWorkspaceRevisions.entries()],
      persisted: structuredClone(this.persistedCatalog()),
      subagents: [...this.catalog.subagents],
      workspaceFileRecords: [...this.catalog.workspaceFileRecords],
      workspaceFileRevisions: [...this.catalog.workspaceFileRevisions],
    };
  }

  private restoreCatalog(snapshot: CatalogRollback): void {
    this.catalog = {
      ...snapshot.persisted,
      subagents: snapshot.subagents,
      workspaceFileRecords: snapshot.workspaceFileRecords,
      workspaceFileRevisions: snapshot.workspaceFileRevisions,
    };
    // A rolled-back delete must not leave its rows queued for the next flush,
    // which would remove them from disk while they are back in memory.
    this.deletedSubagents.clear();
    for (const id of snapshot.deletedSubagents) this.deletedSubagents.add(id);
    this.deletedWorkspaceFiles.clear();
    for (const id of snapshot.deletedWorkspaceFiles) this.deletedWorkspaceFiles.add(id);
    this.deletedWorkspaceRevisions.clear();
    for (const id of snapshot.deletedWorkspaceRevisions) this.deletedWorkspaceRevisions.add(id);
    // Rows staged by the failed mutation must not be flushed by the next save:
    // the catalog arrays are back on the old values, and the side-table upserts
    // must be back to whatever was already pending before this transaction.
    this.pendingSubagents.clear();
    for (const [id, value] of snapshot.pendingSubagents) this.pendingSubagents.set(id, value);
    this.pendingWorkspaceFiles.clear();
    for (const [id, value] of snapshot.pendingWorkspaceFiles) this.pendingWorkspaceFiles.set(id, value);
    this.pendingWorkspaceRevisions.clear();
    for (const [id, value] of snapshot.pendingWorkspaceRevisions) this.pendingWorkspaceRevisions.set(id, value);
    this.dropWorkspaceProvenanceCache();
  }

  /** Write the side-table rows staged since the last save. Called inside the
   *  catalog transaction; `clearPendingSideTables` runs only once it commits. */
  private flushSideTables(database: DatabaseSync): void {
    const upsertFile = database.prepare(`
      INSERT INTO workspace_files (id, session_id, project_id, deleted_at, record_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        session_id = excluded.session_id,
        project_id = excluded.project_id,
        deleted_at = excluded.deleted_at,
        record_json = excluded.record_json
    `);
    for (const record of this.pendingWorkspaceFiles.values()) {
      upsertFile.run(record.id, record.sessionId, record.projectId, record.deletedAt ?? null, JSON.stringify(record));
    }
    for (const id of this.deletedWorkspaceFiles) database.prepare("DELETE FROM workspace_files WHERE id = ?").run(id);

    const upsertRevision = database.prepare(`
      INSERT INTO workspace_file_revisions (id, file_id, session_id, project_id, revision_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        file_id = excluded.file_id,
        session_id = excluded.session_id,
        project_id = excluded.project_id,
        revision_json = excluded.revision_json
    `);
    for (const revision of this.pendingWorkspaceRevisions.values()) {
      upsertRevision.run(revision.id, revision.fileId, revision.sessionId, revision.projectId, JSON.stringify(revision));
    }
    for (const id of this.deletedWorkspaceRevisions) database.prepare("DELETE FROM workspace_file_revisions WHERE id = ?").run(id);

    const upsertSubagent = database.prepare(`
      INSERT INTO subagents (id, session_id, subagent_json)
      VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        session_id = excluded.session_id,
        subagent_json = excluded.subagent_json
    `);
    for (const subagent of this.pendingSubagents.values()) {
      upsertSubagent.run(subagent.id, subagent.sessionId, JSON.stringify(subagent));
    }
    for (const id of this.deletedSubagents) database.prepare("DELETE FROM subagents WHERE id = ?").run(id);
  }

  private clearPendingSideTables(): void {
    this.pendingWorkspaceFiles.clear();
    this.pendingWorkspaceRevisions.clear();
    this.pendingSubagents.clear();
    this.deletedWorkspaceFiles.clear();
    this.deletedWorkspaceRevisions.clear();
    this.deletedSubagents.clear();
  }

  private stageWorkspaceFile(record: WorkspaceFileRecord): void {
    this.deletedWorkspaceFiles.delete(record.id);
    this.pendingWorkspaceFiles.set(record.id, record);
    this.dropWorkspaceProvenanceCache();
  }

  private stageWorkspaceRevision(revision: WorkspaceFileRevision): void {
    this.deletedWorkspaceRevisions.delete(revision.id);
    this.pendingWorkspaceRevisions.set(revision.id, revision);
    this.dropWorkspaceProvenanceCache();
  }

  private stageSubagent(subagent: Subagent): void {
    this.deletedSubagents.delete(subagent.id);
    this.pendingSubagents.set(subagent.id, subagent);
  }

  /** Stage a Session's subagent rows for deletion, and drop the copies staged
   *  for it — otherwise the flush would put them back. Workspace file provenance
   *  deliberately outlives the Session (its records keep the title so lineage
   *  stays readable), so only the subagents go. Callers remove the same
   *  subagents from `catalog.subagents`; the deletes reach disk inside the same
   *  transaction as that catalog write. */
  private forgetSessionSubagents(sessionId: string): void {
    for (const subagent of this.catalog.subagents) {
      if (subagent.sessionId !== sessionId) continue;
      this.pendingSubagents.delete(subagent.id);
      this.deletedSubagents.add(subagent.id);
    }
  }

  private forgetProjectSideRows(projectId: string, sessionIds: readonly string[]): void {
    const sessionIdSet = new Set(sessionIds);
    for (const record of this.catalog.workspaceFileRecords) {
      if (record.projectId !== projectId) continue;
      this.pendingWorkspaceFiles.delete(record.id);
      this.deletedWorkspaceFiles.add(record.id);
    }
    for (const revision of this.catalog.workspaceFileRevisions) {
      if (revision.projectId !== projectId) continue;
      this.pendingWorkspaceRevisions.delete(revision.id);
      this.deletedWorkspaceRevisions.add(revision.id);
    }
    for (const subagent of this.catalog.subagents) {
      if (!sessionIdSet.has(subagent.sessionId)) continue;
      this.pendingSubagents.delete(subagent.id);
      this.deletedSubagents.add(subagent.id);
    }
    this.dropWorkspaceProvenanceCache();
  }

  private readSubagentsTable(): Subagent[] | undefined {
    const database = this.database;
    if (!database) return undefined;
    const rows = database.prepare("SELECT subagent_json FROM subagents").all() as Array<{ subagent_json: string }>;
    return rows.map((row) => JSON.parse(row.subagent_json) as Subagent);
  }

  private readWorkspaceProvenanceTables(): { records: WorkspaceFileRecord[]; revisions: WorkspaceFileRevision[] } | undefined {
    const database = this.database;
    if (!database) return undefined;
    const records = (database.prepare("SELECT record_json FROM workspace_files").all() as Array<{ record_json: string }>)
      .map((row) => JSON.parse(row.record_json) as WorkspaceFileRecord);
    const revisions = (database.prepare("SELECT revision_json FROM workspace_file_revisions").all() as Array<{ revision_json: string }>)
      .map((row) => JSON.parse(row.revision_json) as WorkspaceFileRevision);
    return { records, revisions };
  }

  /** How much this build already holds outside the catalog row, so a row that
   *  arrives without the flag can say whether it is a first migration or a
   *  downgrade. */
  private countSideTableRows(): number {
    if (!this.database) return 0;
    const database = this.database;
    return (["workspace_files", "workspace_file_revisions", "subagents"] as const).reduce((total, table) =>
      total + Number((database.prepare(`SELECT count(*) AS total FROM ${table}`).get() as { total: number }).total), 0);
  }

  /** Move an older catalog's inline collections into their tables. Runs once,
   *  during `load`, inside a transaction so 140k rows do not cost 140k fsyncs. */
  private seedSideTables(
    subagents: readonly Subagent[],
    records: readonly WorkspaceFileRecord[],
    revisions: readonly WorkspaceFileRevision[],
  ): void {
    const database = this.database;
    if (!database) throw new Error("Catalog database is not initialized");
    database.exec("BEGIN IMMEDIATE");
    try {
      const insertFile = database.prepare("INSERT OR REPLACE INTO workspace_files (id, session_id, project_id, deleted_at, record_json) VALUES (?, ?, ?, ?, ?)");
      for (const record of records) {
        insertFile.run(record.id, record.sessionId, record.projectId, record.deletedAt ?? null, JSON.stringify(record));
      }
      const insertRevision = database.prepare("INSERT OR REPLACE INTO workspace_file_revisions (id, file_id, session_id, project_id, revision_json) VALUES (?, ?, ?, ?, ?)");
      for (const revision of revisions) {
        insertRevision.run(revision.id, revision.fileId, revision.sessionId, revision.projectId, JSON.stringify(revision));
      }
      const insertSubagent = database.prepare("INSERT OR REPLACE INTO subagents (id, session_id, subagent_json) VALUES (?, ?, ?)");
      for (const subagent of subagents) insertSubagent.run(subagent.id, subagent.sessionId, JSON.stringify(subagent));
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }

  private dropWorkspaceProvenanceCache(): void {
    this.workspaceProvenanceCache = undefined;
  }

  /** Read-only lookups over file provenance, rebuilt after each mutation. */
  private workspaceProvenance(): WorkspaceProvenanceIndex {
    this.workspaceProvenanceCache ??= buildWorkspaceProvenanceIndex(
      this.catalog.workspaceFileRecords,
      this.catalog.workspaceFileRevisions,
    );
    return this.workspaceProvenanceCache;
  }

  private async withSubagentMutation<T>(subagentId: string, mutation: () => Promise<T>): Promise<T> {
    const previous = this.subagentMutationQueues.get(subagentId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolveRelease) => {
      release = resolveRelease;
    });
    const queued = previous.then(() => next, () => next);
    this.subagentMutationQueues.set(subagentId, queued);
    try {
      await previous.catch(() => {});
      return await mutation();
    } finally {
      release();
      if (this.subagentMutationQueues.get(subagentId) === queued) {
        this.subagentMutationQueues.delete(subagentId);
      }
    }
  }

  private async withWorkspaceFileMutation<T>(sessionId: string, mutation: () => Promise<T>): Promise<T> {
    if (this.movingSessions.has(sessionId)) {
      throw new SessionStoreHttpError("The Session is being moved; retry when the move completes", 409, "SESSION_MOVE_IN_PROGRESS");
    }
    const previous = this.workspaceFileMutationQueues.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolveRelease) => {
      release = resolveRelease;
    });
    const queued = previous.then(() => next, () => next);
    this.workspaceFileMutationQueues.set(sessionId, queued);
    try {
      await previous.catch(() => {});
      if (this.movingSessions.has(sessionId)) {
        throw new SessionStoreHttpError("The Session is being moved; retry when the move completes", 409, "SESSION_MOVE_IN_PROGRESS");
      }
      return await mutation();
    } finally {
      release();
      if (this.workspaceFileMutationQueues.get(sessionId) === queued) {
        this.workspaceFileMutationQueues.delete(sessionId);
      }
    }
  }

  private async saveCatalogWithAuthorizations<T extends { authorizations: PermissionAuthorization[] }>(mutation: () => T): Promise<T> {
    let result!: T;
    this.saveQueue = this.saveQueue.catch(() => {}).then(() => {
      const database = this.database;
      if (!database) throw new Error("Catalog database is not initialized");
      // Permission decisions update catalog state and authorization rows as one
      // synchronous queued operation. Roll back memory too if SQLite refuses it.
      const previous = this.snapshotCatalogForRollback();
      try {
        result = mutation();
        const records = structuredClone(result.authorizations);
        database.exec("BEGIN IMMEDIATE");
        database.prepare(
          "INSERT INTO catalog_state (id, json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json",
        ).run(JSON.stringify(this.persistedCatalog()));
        const insert = database.prepare(`
          INSERT INTO permission_authorizations
            (id, session_id, project_id, execution_id, created_at, record_json)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        for (const authorization of records) {
          insert.run(authorization.id, authorization.sessionId, authorization.projectId,
            authorization.executionId ?? null, authorization.createdAt, JSON.stringify(authorization));
        }
        this.flushSideTables(database);
        database.exec("COMMIT");
        this.clearPendingSideTables();
      } catch (error) {
        if (database.isTransaction) database.exec("ROLLBACK");
        this.restoreCatalog(previous);
        throw error;
      }
    });
    await this.saveQueue;
    return result;
  }

  private async appendPermissionAuthorizations(authorizations: PermissionAuthorization[]): Promise<void> {
    const records = structuredClone(authorizations);
    this.saveQueue = this.saveQueue.catch(() => {}).then(() => {
      if (!this.database) throw new Error("Catalog database is not initialized");
      const insert = this.database.prepare(`
        INSERT INTO permission_authorizations
          (id, session_id, project_id, execution_id, created_at, record_json)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const authorization of records) {
        insert.run(
          authorization.id,
          authorization.sessionId,
          authorization.projectId,
          authorization.executionId ?? null,
          authorization.createdAt,
          JSON.stringify(authorization),
        );
      }
    });
    await this.saveQueue;
  }

  private messagesPath(sessionId: string): string {
    return resolve(this.dataDir, "messages", `${sessionId}.json`);
  }

  private executionRunsPath(sessionId: string): string {
    return resolve(this.dataDir, "execution-runs", `${sessionId}.json`);
  }

  private sessionRunsPath(sessionId: string): string {
    return resolve(this.dataDir, "session-runs", `${sessionId}.json`);
  }

  /** Pre-stream layout: one JSON array per run. Read-only since the JSONL streams landed. */
  private sessionRunEventsPath(sessionId: string, runId: string): string {
    return resolve(this.dataDir, "run-events", sessionId, `${runId}.json`);
  }

  private runStreamDir(sessionId: string, runId: string): string {
    return resolve(this.dataDir, "run-events", sessionId, runId);
  }

  private runStreamPath(sessionId: string, runId: string, streamId: string): string {
    return resolve(this.runStreamDir(sessionId, runId), `${streamId}.jsonl`);
  }

  private artifactDerivationsPath(sessionId: string): string {
    return resolve(this.dataDir, "artifact-derivations", `${sessionId}.json`);
  }

  private artifactPlansPath(sessionId: string): string {
    return resolve(this.dataDir, "artifact-plans", `${sessionId}.json`);
  }

  private artifactJobsPath(sessionId: string): string {
    return resolve(this.dataDir, "artifact-jobs", `${sessionId}.json`);
  }

  private artifactExtractionJobsPath(sessionId: string): string {
    return resolve(this.dataDir, "artifact-extraction-jobs", `${sessionId}.json`);
  }

  private promptManifestsPath(sessionId: string): string {
    return resolve(this.dataDir, "prompt-manifests", `${sessionId}.json`);
  }

  private modelUsagePath(sessionId: string): string {
    return resolve(this.dataDir, "model-usage", `${sessionId}.json`);
  }

  private reviewsPath(sessionId: string): string {
    return resolve(this.dataDir, "reviews", `${sessionId}.json`);
  }

  private artifactReviewsPath(sessionId: string): string {
    return resolve(this.dataDir, "artifact-reviews", `${sessionId}.json`);
  }

  private reviewerAuditTasksPath(sessionId: string): string {
    return resolve(this.dataDir, "reviewer-audit-tasks", `${sessionId}.json`);
  }

  private reviewFeedbackPath(sessionId: string): string {
    return resolve(this.dataDir, "review-feedback", `${sessionId}.json`);
  }

  private paperAcquisitionsPath(sessionId: string): string {
    return resolve(this.dataDir, "paper-acquisitions", `${sessionId}.json`);
  }

  private paperVisionRunsPath(sessionId: string): string {
    return resolve(this.dataDir, "paper-vision-runs", `${sessionId}.json`);
  }

  private claimsPath(sessionId: string): string {
    return resolve(this.dataDir, "claims", `${sessionId}.json`);
  }

  private evidenceLinksPath(sessionId: string): string {
    return resolve(this.dataDir, "evidence-links", `${sessionId}.json`);
  }

  private evidenceItemsPath(sessionId: string): string {
    return resolve(this.dataDir, "evidence-items", `${sessionId}.json`);
  }

  private mcpInvocationsPath(sessionId: string): string {
    return resolve(this.dataDir, "mcp-invocations", `${sessionId}.json`);
  }

  private knownSessionDataPaths(session: Session): string[] {
    return [
      this.messagesPath(session.id),
      this.executionRunsPath(session.id),
      this.sessionRunsPath(session.id),
      resolve(this.dataDir, "run-events", session.id),
      resolve(this.dataDir, "research-trajectories", `${encodeURIComponent(session.id)}.json`),
      this.artifactDerivationsPath(session.id),
      this.artifactPlansPath(session.id),
      this.artifactJobsPath(session.id),
      this.artifactExtractionJobsPath(session.id),
      this.promptManifestsPath(session.id),
      this.modelUsagePath(session.id),
      this.reviewsPath(session.id),
      this.artifactReviewsPath(session.id),
      this.reviewerAuditTasksPath(session.id),
      this.reviewFeedbackPath(session.id),
      this.paperAcquisitionsPath(session.id),
      this.paperVisionRunsPath(session.id),
      this.claimsPath(session.id),
      this.evidenceLinksPath(session.id),
      this.evidenceItemsPath(session.id),
      this.mcpInvocationsPath(session.id),
      toolOutputStoreRoot(this.dataDir, session.id),
      resolve(this.dataDir, "projects", session.projectId, "sessions", session.id),
    ];
  }

  sessionDataPaths(sessionId: string): string[] {
    const session = this.getSession(sessionId);
    if (!session) throw new Error("Session not found");
    return this.knownSessionDataPaths(session);
  }

  private async pathExists(path: string): Promise<boolean> {
    try {
      await stat(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  private async rollbackStagedDeletion(operation: StagedDeletion): Promise<void> {
    for (const entry of operation.entries.toReversed()) {
      if (!await this.pathExists(entry.staged)) continue;
      if (await this.pathExists(entry.source)) {
        throw new Error(`Cannot restore staged data because ${entry.source} already exists`);
      }
      await mkdir(dirname(entry.source), { recursive: true });
      await this.moveFile(entry.staged, entry.source);
    }
  }

  private async deletionWorkspaceRoots(scopes: string[]): Promise<string[]> {
    const roots: string[] = [];
    for (const session of this.catalog.sessions) {
      // An external Project's workspace is the user's own folder. It is never
      // staged, checkpointed or reclaimed here, whatever the deletion scope is:
      // removing a Project removes records, never the files the user chose.
      // Its subagent workspaces still live in the data directory and must be
      // retired like any other Session's.
      const external = this.getProject(session.projectId)?.workspaceKind === "external";
      const root = this.workspacePath(session.id);
      const inScope = (path: string): boolean => scopes.some((scope) => isWithinDirectory(scope, path));
      if (!external && inScope(root) && await this.pathExists(root)) roots.push(root);
      const children = resolve(this.sessionDataDir(session), "agent-workspaces");
      if (inScope(children) && await this.pathExists(children)) {
        for (const child of await readdir(children, { withFileTypes: true })) {
          if (child.isDirectory()) roots.push(resolve(children, child.name));
        }
      }
    }
    return roots;
  }

  private deletionJournalError(error: unknown): SessionStoreHttpError {
    if (error instanceof SessionStoreHttpError) return error;
    return isTransientFileBusy(error)
      ? sessionDeletionError("SESSION_DELETION_FILES_BUSY", errorDetail(error))
      : sessionDeletionError("SESSION_DELETION_JOURNAL_FAILED", errorDetail(error));
  }

  private deletionPathsError(error: unknown): SessionStoreHttpError {
    if (error instanceof SessionStoreHttpError) return error;
    return isTransientFileBusy(error)
      ? sessionDeletionError("SESSION_DELETION_FILES_BUSY", errorDetail(error))
      : sessionDeletionError("SESSION_DELETION_PATHS_FAILED", errorDetail(error));
  }

  private deletionBoundaryError(error: unknown): SessionStoreHttpError {
    if (error instanceof SessionStoreHttpError) return error;
    if (error instanceof WorkspaceRetirementConflictError) return sessionDeletionError("SESSION_DELETION_FENCE_HELD");
    if (error instanceof WorkspaceRetirementBusyError || isSqliteBusy(error)) {
      return sessionDeletionError("SESSION_DELETION_WORKSPACE_BUSY");
    }
    if (isTransientFileBusy(error)) return sessionDeletionError("SESSION_DELETION_FILES_BUSY", errorDetail(error));
    if (error instanceof AggregateError) {
      return new SessionStoreHttpError(
        "The Session could not be deleted and its files could not be restored. Restart the app so recovery can restore or finish the deletion on startup, then try again.",
        503,
        "SESSION_DELETION_FAILED",
      );
    }
    return sessionDeletionError("SESSION_DELETION_FAILED", errorDetail(error));
  }

  /** A trash operation manifest is usable only when every path it claims stays
   *  inside the data directory / its own staging root. A fence whose owner has
   *  no such manifest can never be recovered and is safe to take over. */
  private trashOperation(root: string, parsed: unknown): StagedDeletion | undefined {
    if (!parsed || typeof parsed !== "object") return undefined;
    const candidate = parsed as Partial<StagedDeletion>;
    if (!Array.isArray(candidate.entries) || !Array.isArray(candidate.sessionIds)
      || !candidate.sessionIds.every((id) => typeof id === "string")) return undefined;
    const entries: Array<{ source: string; staged: string }> = [];
    for (const entry of candidate.entries) {
      if (!entry || typeof entry.source !== "string" || typeof entry.staged !== "string") return undefined;
      if (!isStrictlyInside(this.dataDir, entry.source) || !isStrictlyInside(root, entry.staged)) return undefined;
      entries.push({ source: entry.source, staged: entry.staged });
    }
    const scopes = candidate.scopes ?? entries.map((entry) => entry.source);
    if (!Array.isArray(scopes)
      || !scopes.every((scope) => typeof scope === "string" && isStrictlyInside(this.dataDir, scope))) return undefined;
    return {
      entries,
      root,
      sessionIds: candidate.sessionIds,
      scopes,
      ...(typeof candidate.projectId === "string" ? { projectId: candidate.projectId } : {}),
      ...(candidate.committed === true ? { committed: true } : {}),
    };
  }

  private async isDanglingDeletionOwner(owner: string): Promise<boolean> {
    const trashRoot = resolve(this.dataDir, ".trash");
    const resolvedOwner = resolve(owner);
    if (!isStrictlyInside(trashRoot, resolvedOwner)) return false;
    let manifest: string;
    try {
      manifest = await readFile(resolve(resolvedOwner, "operation.json"), "utf8");
    } catch (error) {
      // Only a confirmed-missing journal proves the owner dead. Any other
      // filesystem error (EACCES, EPERM, EBUSY, EISDIR, …) may be transient on
      // a live owner that is replacing the journal, so the fence must stay.
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    try {
      return this.trashOperation(resolvedOwner, JSON.parse(manifest)) === undefined;
    } catch {
      return true;
    }
  }

  private async withDeletionBoundary<T>(paths: () => string[], sessionIds: () => string[], scopes: string[],
    action: (operation: StagedDeletion, roots: string[]) => Promise<T>, projectId?: string): Promise<T> {
    const root = resolve(this.dataDir, ".trash", randomUUID());
    const operation: StagedDeletion = { entries: [], root, sessionIds: sessionIds(), scopes, projectId };
    let restored = false;
    let actionEntered = false;
    let journalDirCreated = false;
    try {
      // The recovery journal must exist before admission closes, including a crash
      // before the first rename. Coordination itself lives outside these paths.
      try {
        await mkdir(root, { recursive: true });
        journalDirCreated = true;
        await writeFile(resolve(root, "operation.json"), `${JSON.stringify(operation, null, 2)}\n`, "utf8");
      } catch (error) {
        throw this.deletionJournalError(error);
      }
      try {
        const versions = new VersionStore(this.dataDir);
        return await withWorkspaceRetirement(versions, scopes, root, async (roots, reopen) => {
          actionEntered = true;
          try {
            // Creation admitted before the fence must finish before enumerating
            // Session roots and catalog IDs; otherwise a new Session is orphaned.
            let distinct: string[];
            try {
              distinct = [...new Set(paths())];
            } catch (error) {
              throw this.deletionPathsError(error);
            }
            operation.sessionIds = sessionIds();
            for (const source of distinct.filter((path) => !distinct.some((parent) => parent !== path && isWithinDirectory(parent, path)))) {
              if (!await this.pathExists(source)) continue;
              const relativePath = relative(this.dataDir, source);
              if (!relativePath || relativePath.startsWith("..")) throw new Error("Deletion path escaped the data directory");
              operation.entries.push({ source, staged: resolve(root, "data", relativePath) });
            }
            try {
              await writeFile(resolve(root, "operation.next.json"), `${JSON.stringify(operation, null, 2)}\n`, "utf8");
              await this.moveFile(resolve(root, "operation.next.json"), resolve(root, "operation.json"));
            } catch (error) {
              throw this.deletionJournalError(error);
            }
            // The final Workspace snapshot and the move into `.trash` are not part
            // of the request: they run behind the fence this retirement installs,
            // which keeps the data unreachable for as long as they take.
            return await action(operation, roots);
          } catch (error) {
            if (operation.committed) throw error;
            try { await this.rollbackStagedDeletion(operation); }
            catch (rollbackError) { throw new AggregateError([error, rollbackError], "Deletion and rollback both failed"); }
            restored = true;
            reopen();
            throw error;
          }
        }, () => this.deletionWorkspaceRoots(scopes), {
          isDanglingOwner: (owner) => this.isDanglingDeletionOwner(owner),
          lockTimeoutMs: this.deletionLockTimeoutMs,
        });
      } catch (error) {
        throw this.deletionBoundaryError(error);
      }
    } finally {
      // A request that failed before it could commit or stage anything must not
      // leave a journal behind; a committed/interrupted deletion keeps it for
      // startup recovery.
      if (journalDirCreated && (restored || !actionEntered)) await this.finishStagedDeletion(operation);
    }
  }

  /** Rename into the journal's staging area. A source that is already gone was
   *  reclaimed by an earlier attempt, so the operation converges instead of
   *  failing on its own history. */
  private async stageDeletion(operation: StagedDeletion): Promise<void> {
    for (const entry of operation.entries) {
      if (!await this.pathExists(entry.source)) continue;
      await mkdir(dirname(entry.staged), { recursive: true });
      await this.moveFile(entry.source, entry.staged);
    }
  }

  /** Record the last tree, then move the data aside and destroy it.
   *
   *  This runs after the catalog commit, so the request that asked for the
   *  deletion has already returned. The fence installed by the retirement is
   *  permanent (state `retired`, released only by a rollback), so no writer is
   *  admitted while this runs — which is why the snapshot may commit without
   *  taking the Workspace lease a second time. A failure leaves the journal in
   *  `.trash`, and recovery finishes the same operation at the next start. */
  private retireDeletedData(operation: StagedDeletion, roots: string[]): void {
    this.deletionWork = this.deletionWork.then(async () => {
      try {
        const versions = new VersionStore(this.dataDir);
        for (const workspace of roots) {
          if (await this.pathExists(workspace)) await checkpointRetiredWorkspace(versions, workspace, "pre-deletion");
        }
        await this.stageDeletion(operation);
        await this.finishStagedDeletion(operation);
      } catch (error) {
        console.warn(`Could not reclaim deleted data ${operation.root}; recovery will retry it:`, error);
      }
    });
  }

  /** Resolves once every deletion queued so far has been reclaimed physically. */
  async whenDeletionsSettle(): Promise<void> {
    await this.deletionWork;
  }

  /** Resolves once every in-flight array write (session-runs, messages, artifact
   *  plans, …) and every append-only stream write has finished. `closeApiServer`
   *  awaits this immediately before closing the store so that a caller removing
   *  the data directory right after cannot race a write-temp-then-rename that is
   *  still between its two steps.
   *
   *  Bounded: a run that was never cancelled can keep writing status, and a
   *  shutdown must not hang on it. The wait is capped and reports the writes it
   *  abandoned, so a shutdown never claims a cleanliness it did not get. */
  async whenWritesSettle(timeoutMs = WRITE_DRAIN_TIMEOUT_MS): Promise<boolean> {
    const drained = (async () => {
      // Both sets shrink as their writes finish, so re-reading them each pass
      // terminates once the writers stop.
      while (this.arrayWrites.size > 0 || this.streamAppendQueues.size > 0) {
        await Promise.all([...this.arrayWrites, ...this.streamAppendQueues.values()]);
      }
      return true;
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Not unref'd: the race's other arm is a promise the event loop does not
    // hold, so an unref'd timer would let the process exit mid-shutdown instead
    // of reaching this bound. It is cleared as soon as the race settles.
    const timedOut = new Promise<false>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout(false), timeoutMs);
    });
    // Cleared on every exit path: the timer is not unref'd (see above), so one
    // left armed by a throw would keep the process alive for the whole bound.
    let settled: boolean;
    try {
      settled = await Promise.race([drained, timedOut]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!settled) {
      const abandoned = this.arrayWrites.size + this.streamAppendQueues.size;
      console.warn(`Store shutdown stopped waiting for ${abandoned} in-flight write(s) after ${timeoutMs}ms`);
    }
    return settled;
  }

  private async finishStagedDeletion(operation: StagedDeletion): Promise<void> {
    try {
      await rm(operation.root, { force: true, recursive: true });
    } catch (error) {
      console.warn(`Could not clean deletion staging directory ${operation.root}:`, error);
    }
  }

  private async recoverTrashOperations(): Promise<void> {
    const trashRoot = resolve(this.dataDir, ".trash");
    let directories;
    try {
      directories = await readdir(trashRoot, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const directory of directories.filter((entry) => entry.isDirectory())) {
      const root = resolve(trashRoot, directory.name);
      try {
        const parsed = JSON.parse(await readFile(resolve(root, "operation.json"), "utf8"));
        const operation = this.trashOperation(root, parsed);
        if (!operation) throw new Error("Invalid deletion operation manifest");
        const scopes = operation.scopes;
        await withWorkspaceRetirement(new VersionStore(this.dataDir), scopes, root, async (roots, reopen) => {
          const catalogStillReferencesData = operation.sessionIds.some((id) => Boolean(this.getSession(id)))
            || Boolean(operation.projectId && this.getProject(operation.projectId));
          if (catalogStillReferencesData) { await this.rollbackStagedDeletion(operation); reopen(); }
          else {
            // The operation was cut short between the catalog commit and the
            // move; finish it here so the data is neither reachable nor orphaned.
            const versions = new VersionStore(this.dataDir);
            for (const workspace of roots) {
              if (await this.pathExists(workspace)) await checkpointRetiredWorkspace(versions, workspace, "pre-deletion");
            }
            await this.stageDeletion(operation);
            await this.finishStagedDeletion(operation);
          }
        }, () => this.deletionWorkspaceRoots(scopes));
        await this.finishStagedDeletion(operation);
      } catch (error) {
        console.warn(`Could not recover deletion staging directory ${root}:`, error);
      }
    }
  }

  /** Move journal validation: every path must stay inside the data directory
   *  and every staging path inside its own `.moves/<id>` root. */
  private moveOperation(root: string, parsed: unknown): StagedMove | undefined {
    if (!parsed || typeof parsed !== "object") return undefined;
    const candidate = parsed as Partial<StagedMove>;
    if (typeof candidate.sessionId !== "string" || typeof candidate.fromProjectId !== "string"
      || typeof candidate.toProjectId !== "string" || !Array.isArray(candidate.entries)) return undefined;
    const entries: StagedMoveEntry[] = [];
    for (const entry of candidate.entries) {
      if (!entry || !["session", "idea-research", "idea-trees"].includes(String(entry.kind))
        || typeof entry.source !== "string" || typeof entry.staged !== "string" || typeof entry.target !== "string") return undefined;
      if (!isStrictlyInside(this.dataDir, entry.source) || !isStrictlyInside(this.dataDir, entry.target)
        || !isStrictlyInside(root, entry.staged)) return undefined;
      entries.push({ kind: entry.kind as MoveStorageKind, source: entry.source, staged: entry.staged, target: entry.target });
    }
    return { entries, fromProjectId: candidate.fromProjectId, root, sessionId: candidate.sessionId, toProjectId: candidate.toProjectId };
  }

  /** Finish a committed move: place staged trees at their target paths and
   *  repoint Idea Tree research documents at the new Project. Idempotent, so
   *  recovery can retry it after a crash. */
  private async finishMoveOperation(operation: StagedMove): Promise<void> {
    for (const entry of operation.entries) {
      if (await this.pathExists(entry.staged)) {
        if (await this.pathExists(entry.target)) {
          throw new Error(`Cannot finish moving Session data because ${entry.target} already exists`);
        }
        await mkdir(dirname(entry.target), { recursive: true });
        await this.moveFile(entry.staged, entry.target);
      }
    }
    for (const entry of operation.entries) {
      if (entry.kind === "idea-research" && await this.pathExists(entry.target)) {
        await this.rewriteIdeaResearchProject(entry.target, operation.toProjectId);
      }
    }
    await rm(operation.root, { force: true, recursive: true });
  }

  /** Undo an uncommitted move: put every staged tree back where it came from. */
  private async restoreMoveOperation(operation: StagedMove): Promise<void> {
    for (const entry of operation.entries.toReversed()) {
      if (!await this.pathExists(entry.staged)) continue;
      if (await this.pathExists(entry.source)) {
        throw new Error(`Cannot restore moved Session data because ${entry.source} already exists`);
      }
      await mkdir(dirname(entry.source), { recursive: true });
      await this.moveFile(entry.staged, entry.source);
    }
    await rm(operation.root, { force: true, recursive: true });
  }

  private async ideaResearchDocuments(directory: string): Promise<Array<{ name: string; state: Record<string, unknown> }>> {
    let names: string[];
    try {
      names = (await readdir(directory, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
        .map((entry) => entry.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const documents: Array<{ name: string; state: Record<string, unknown> }> = [];
    for (const name of names) {
      let state: unknown;
      try { state = JSON.parse(await readFile(resolve(directory, name), "utf8")); }
      catch (error) {
        throw new Error(`Cannot read Idea Tree research document ${name}: ${errorDetail(error)}`);
      }
      if (!isRecord(state)) throw new Error(`Idea Tree research document ${name} is not an object`);
      documents.push({ name, state });
    }
    return documents;
  }

  private async assertIdeaResearchReadable(directory: string): Promise<void> {
    try {
      await this.ideaResearchDocuments(directory);
    } catch (error) {
      throw new SessionStoreHttpError(
        `The Session's Idea Tree research data could not be read; repair it before moving the Session. (${errorDetail(error)})`,
        409,
        "SESSION_MOVE_UNREADABLE_RESEARCH",
      );
    }
  }

  /** Idea Tree research documents carry `projectId` inside each JSON; its
   *  `list` projection also mirrors it. Each rewrite is temp-write + fsync +
   *  rename, matching the research store, and its summary is removed because
   *  the old size/mtime marker no longer names the replaced document. */
  private async rewriteIdeaResearchProject(directory: string, projectId: string): Promise<void> {
    for (const { name, state } of await this.ideaResearchDocuments(directory)) {
      if (state.projectId === projectId) continue;
      const file = resolve(directory, name);
      const temporary = resolve(directory, `.research-${randomUUID()}.tmp`);
      try {
        const handle = await open(temporary, "w");
        try {
          await handle.writeFile(JSON.stringify({ ...state, projectId }), "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        await this.moveFile(temporary, file);
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined);
        throw error;
      }
      await rm(resolve(directory, ".summaries", name), { force: true });
    }
  }

  /** Finish or roll back moves that a crash left in `.moves`. The catalog is
   *  the commit point: its Session row names the destination Project only
   *  after the same SQLite transaction rewrote the artifacts, versions and
   *  provenance rows. */
  private async recoverMoveOperations(): Promise<void> {
    const movesRoot = resolve(this.dataDir, ".moves");
    let directories;
    try {
      directories = await readdir(movesRoot, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const directory of directories.filter((entry) => entry.isDirectory())) {
      const root = resolve(movesRoot, directory.name);
      try {
        const operation = this.moveOperation(root, JSON.parse(await readFile(resolve(root, "operation.json"), "utf8")));
        if (!operation) throw new Error("Invalid move operation manifest");
        const sourceSessionDir = resolve(this.dataDir, "projects", operation.fromProjectId, "sessions", operation.sessionId);
        const targetSessionDir = resolve(this.dataDir, "projects", operation.toProjectId, "sessions", operation.sessionId);
        await withWorkspaceRetirement(
          new VersionStore(this.dataDir),
          [sourceSessionDir, targetSessionDir],
          root,
          async (_roots, reopen) => {
            const session = this.getSession(operation.sessionId);
            if (session && session.projectId === operation.toProjectId) {
              await this.finishMoveOperation(operation);
              this.dropWorkspaceProvenanceCache();
              this.notifyMoveCommitted({
                artifactIds: this.catalog.artifacts
                  .filter((artifact) => artifact.projectId === operation.toProjectId && artifact.createdInSessionId === operation.sessionId)
                  .map((artifact) => artifact.id),
                fromProjectId: operation.fromProjectId,
                sessionId: operation.sessionId,
                toProjectId: operation.toProjectId,
              });
            } else if (!session) {
              await rm(root, { force: true, recursive: true });
            } else if (session.projectId === operation.fromProjectId) {
              await this.restoreMoveOperation(operation);
            } else {
              throw new Error(`Session ${operation.sessionId} is in an unexpected Project`);
            }
            reopen();
          },
          () => this.moveWorkspaceRoots(operation.sessionId, operation.fromProjectId),
          {
            isDanglingOwner: (owner) => this.isDanglingMoveOwner(owner),
            lockTimeoutMs: this.deletionLockTimeoutMs,
          },
        );
      } catch (error) {
        console.warn(`Could not recover move staging directory ${root}:`, error);
      }
    }
  }

  /** Workspace roots the move fence must lock: the Session workspace and any
   *  subagent child workspaces under its source directory. */
  private async moveWorkspaceRoots(sessionId: string, projectId: string): Promise<string[]> {
    const sessionDir = resolve(this.dataDir, "projects", projectId, "sessions", sessionId);
    const roots: string[] = [];
    const workspace = resolve(sessionDir, "workspace");
    if (await this.pathExists(workspace)) roots.push(workspace);
    const children = resolve(sessionDir, "agent-workspaces");
    if (await this.pathExists(children)) {
      for (const child of await readdir(children, { withFileTypes: true })) {
        if (child.isDirectory()) roots.push(resolve(children, child.name));
      }
    }
    return roots;
  }

  /** A fence owned by a move journal is dead once that journal is gone or
   *  unreadable; only then may another operation take it over. */
  private async isDanglingMoveOwner(owner: string): Promise<boolean> {
    const movesRoot = resolve(this.dataDir, ".moves");
    if (!isStrictlyInside(movesRoot, owner)) return false;
    let manifest: string;
    try {
      manifest = await readFile(resolve(owner, "operation.json"), "utf8");
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    try {
      return this.moveOperation(owner, JSON.parse(manifest)) === undefined;
    } catch {
      return true;
    }
  }

  /** Re-run the active-work guards under the workspace fence and session lock;
   *  catches a run or metadata write admitted between the first check and the
   *  directory rename. */
  private async assertMoveStillAdmitted(sessionId: string, sourceProjectId: string): Promise<void> {
    const current = this.assertSessionWritable(sessionId);
    if (current.projectId !== sourceProjectId) throw new Error("Session changed while the move was running");
    const pendingRuns = this.arrayMutationQueues.get(this.sessionRunsPath(sessionId));
    if (pendingRuns) await pendingRuns.catch(() => undefined);
    const pendingWorkspaceFiles = this.workspaceFileMutationQueues.get(sessionId);
    if (pendingWorkspaceFiles) await pendingWorkspaceFiles.catch(() => undefined);
    const runs = await this.listSessionRuns(sessionId);
    if (runs.some((run) => run.status === "running" || run.status === "blocked" || run.status === "queued")) {
      throw new SessionStoreHttpError("Cannot move a Session during an active run", 409, "SESSION_MOVE_ACTIVE_RUN");
    }
    if (this.listIdeaBackgroundTargets().some((targetResearch) => targetResearch.sessionId === sessionId)) {
      throw new SessionStoreHttpError(
        "Cannot move a Session while its Idea Tree research is running",
        409,
        "SESSION_MOVE_ACTIVE_RESEARCH",
      );
    }
    const jobs = await this.listArtifactJobs(sessionId).catch(() => [] as ArtifactJob[]);
    if (jobs.some((job) => ["queued", "retrying", "running", "verifying"].includes(job.state))) {
      throw new SessionStoreHttpError(
        "Cannot move a Session while an Artifact download is in progress",
        409,
        "SESSION_MOVE_ACTIVE_ARTIFACT_JOB",
      );
    }
  }

  private moveBoundaryError(error: unknown): SessionStoreHttpError {
    if (error instanceof SessionStoreHttpError) return error;
    if (error instanceof WorkspaceRetirementConflictError || error instanceof WorkspaceRetirementBusyError || isSqliteBusy(error)) {
      return new SessionStoreHttpError(
        "The Session workspace is busy with another operation that has not finished. Stop running tasks and try again; if it still fails, restart the app.",
        409,
        "SESSION_MOVE_WORKSPACE_BUSY",
      );
    }
    if (isTransientFileBusy(error)) {
      return new SessionStoreHttpError(
        `Some files of this Session are in use, so it could not be moved. Close anything using those files (or stop the running task), wait a few seconds, then try again. (${errorDetail(error)})`,
        409,
        "SESSION_MOVE_FILES_BUSY",
      );
    }
    if (error instanceof AggregateError) {
      return new SessionStoreHttpError(
        "The Session could not be moved and its files could not be restored. Restart the app so recovery can restore or finish the move on startup, then try again.",
        503,
        "SESSION_MOVE_ROLLBACK_FAILED",
      );
    }
    return new SessionStoreHttpError(`The Session could not be moved. (${errorDetail(error)})`, 503, "SESSION_MOVE_FAILED");
  }

  /** The permission_authorizations table stores both a project_id column and
   *  the full authorization JSON; both must name the Session's new Project. */
  private updateSessionPermissionAuthorizations(database: DatabaseSync, sessionId: string, projectId: string): void {
    const rows = database.prepare("SELECT id, record_json FROM permission_authorizations WHERE session_id = ?")
      .all(sessionId) as Array<{ id: string; record_json: string }>;
    for (const row of rows) {
      let recordJson = row.record_json;
      try {
        const record = JSON.parse(row.record_json) as { projectId?: string };
        record.projectId = projectId;
        recordJson = JSON.stringify(record);
      } catch { /* Keep the original JSON when it is unreadable. */ }
      database.prepare("UPDATE permission_authorizations SET project_id = ?, record_json = ? WHERE id = ?")
        .run(projectId, recordJson, row.id);
    }
  }

  /** Keep configuration request views attached to the Session's new Project.
   *  Session/global-scope requests follow the Session by projectId. A
   *  project-scoped request that targeted the old Project cannot be rewritten
   *  to the target without changing the user's decision, so an editable or
   *  in-flight one is retired as cancelled (its scope and projectId stay the
   *  old Project); terminal history stays untouched too. */
  private updateSessionConfigurationProject(
    database: DatabaseSync,
    sessionId: string,
    fromProjectId: string,
    projectId: string,
    now: string,
  ): void {
    const tables = new Set((database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>)
      .map((row) => row.name));
    if (tables.has("configuration_requests_v2")) {
      const repo = new ConfigurationRepository(database);
      const liveStates = new Set(["collecting_input", "awaiting_confirmation", "needs_fix", "validating", "applying", "stale", "failed"]);
      for (const record of repo.list(sessionId)) {
        const view = record.view;
        const projectScopedOld = view.scope.kind === "project" && view.scope.id === fromProjectId;
        if (projectScopedOld) {
          if (!liveStates.has(view.state)) continue;
          const version = view.stateVersion;
          view.projectId = fromProjectId;
          view.state = "cancelled";
          view.stateVersion++;
          view.updatedAt = now;
          view.activation = { ...view.activation, state: "suppressed" };
          view.resumption = { ...view.resumption, state: "suppressed" };
          delete view.autoApplyAt;
          view.error = {
            code: "SESSION_PROJECT_CHANGED",
            message: "The Session moved to another Project; this proposal targeted the previous Project.",
            retryable: false,
          };
          repo.save(record, version);
          for (const item of repo.listOutbox({ sessionId })) {
            if (item.requestId === view.id && ["pending", "claimed"].includes(item.state)) {
              repo.updateOutbox({ ...item, state: "suppressed", updatedAt: now }, item.state);
            }
          }
          continue;
        }
        if (view.projectId === projectId) continue;
        const version = view.stateVersion;
        view.projectId = projectId;
        view.stateVersion++;
        view.updatedAt = now;
        repo.save(record, version);
      }
      if (tables.has("configuration_revisions_v2")) {
        const rows = database.prepare("SELECT request_id, revision, record_json FROM configuration_revisions_v2 WHERE request_id IN (SELECT id FROM configuration_requests_v2 WHERE session_id = ?)")
          .all(sessionId) as Array<{ request_id: string; revision: number; record_json: string }>;
        for (const row of rows) {
          try {
            const record = JSON.parse(row.record_json) as { view?: { projectId?: string; scope?: { kind?: string; id?: string } } };
            if (!record.view || record.view.projectId === projectId) continue;
            if (record.view.scope?.kind === "project" && record.view.scope.id === fromProjectId) continue;
            record.view.projectId = projectId;
            database.prepare("UPDATE configuration_revisions_v2 SET record_json = ? WHERE request_id = ? AND revision = ?")
              .run(JSON.stringify(record), row.request_id, row.revision);
          } catch { /* An unreadable revision stays as persisted. */ }
        }
      }
    }
    if (tables.has("connector_configuration_requests")) {
      const rows = database.prepare("SELECT id, record_json FROM connector_configuration_requests WHERE session_id = ?")
        .all(sessionId) as Array<{ id: string; record_json: string }>;
      for (const row of rows) {
        try {
          const record = JSON.parse(row.record_json) as { projectId?: string };
          if (record.projectId === projectId) continue;
          record.projectId = projectId;
          database.prepare("UPDATE connector_configuration_requests SET record_json = ? WHERE id = ? AND session_id = ?")
            .run(JSON.stringify(record), row.id, sessionId);
        } catch { /* An unreadable row stays as persisted. */ }
      }
    }
  }

  /**
   * Move a Session (and the data that belongs to it) to another Project.
   *
   * The catalog commit is one transaction: the Session row, its Artifacts and
   * versions, workspace-file provenance, Session permission rows, configuration
   * views and schedules all flip together. The workspace and Idea Tree trees
   * sit in staging under `.moves` around that commit and are finished after it,
   * with the journal resolving either crash point on the next start.
   */
  async moveSession(
    sessionId: string,
    toProjectIdInput: string,
    options: { beforeStage?: () => Promise<void> } = {},
  ): Promise<MoveSessionResult> {
    return this.withSettingsMutation(async () => {
      if (this.movingSessions.has(sessionId)) {
        throw new SessionStoreHttpError("The Session is already being moved; wait for the current move to finish", 409, "SESSION_MOVE_IN_PROGRESS");
      }
      this.movingSessions.add(sessionId);
      try {
        return await this.moveSessionLocked(sessionId, toProjectIdInput, options);
      } finally {
        this.movingSessions.delete(sessionId);
      }
    });
  }

  private async moveSessionLocked(
    sessionId: string,
    toProjectIdInput: string,
    options: { beforeStage?: () => Promise<void> } = {},
  ): Promise<MoveSessionResult> {
    const session = this.assertSessionWritable(sessionId);
      const toProjectId = typeof toProjectIdInput === "string" ? toProjectIdInput.trim() : "";
      if (!toProjectId) throw new SessionStoreHttpError("projectId is required", 400);
      const target = this.getProject(toProjectId);
      if (!target) throw new SessionStoreHttpError("Project not found", 404);
      const source = this.getProject(session.projectId);
      if (!source) throw new SessionStoreHttpError("Project not found", 404);
      if (target.id === source.id) {
        throw new SessionStoreHttpError("The Session is already in this Project", 409, "SESSION_MOVE_SAME_PROJECT");
      }
      if (source.workspaceKind === "external" || target.workspaceKind === "external") {
        throw new SessionStoreHttpError(
          "Sessions in a Project with an external workspace folder cannot be moved yet",
          409,
          "SESSION_MOVE_EXTERNAL_PROJECT",
        );
      }
      const activeRuns = await this.listSessionRuns(session.id);
      if (activeRuns.some((run) => run.status === "running" || run.status === "blocked" || run.status === "queued")) {
        throw new SessionStoreHttpError("Cannot move a Session during an active run", 409, "SESSION_MOVE_ACTIVE_RUN");
      }
      if (this.listIdeaBackgroundTargets().some((targetResearch) => targetResearch.sessionId === session.id)) {
        throw new SessionStoreHttpError(
          "Cannot move a Session while its Idea Tree research is running",
          409,
          "SESSION_MOVE_ACTIVE_RESEARCH",
        );
      }
      const artifactJobs = await this.listArtifactJobs(session.id).catch(() => [] as ArtifactJob[]);
      if (artifactJobs.some((job) => ["queued", "retrying", "running", "verifying"].includes(job.state))) {
        throw new SessionStoreHttpError(
          "Cannot move a Session while an Artifact download is in progress",
          409,
          "SESSION_MOVE_ACTIVE_ARTIFACT_JOB",
        );
      }

      const movedArtifacts = this.catalog.artifacts.filter((artifact) =>
        artifact.projectId === source.id && artifact.createdInSessionId === session.id);
      const movedArtifactIds = new Set(movedArtifacts.map((artifact) => artifact.id));
      const movedVersionIds = new Set(this.catalog.artifactVersions
        .filter((version) => movedArtifactIds.has(version.artifactId))
        .map((version) => version.id));
      const blockingSessions = new Set<string>();
      for (const version of this.catalog.artifactVersions) {
        if (version.projectId === source.id && version.sessionId !== session.id && movedArtifactIds.has(version.artifactId)) {
          blockingSessions.add(version.sessionId);
        }
      }
      for (const revision of this.catalog.workspaceFileRevisions) {
        if (revision.projectId === source.id && revision.sessionId !== session.id
          && revision.artifactVersionIds.some((id) => movedVersionIds.has(id))) {
          blockingSessions.add(revision.sessionId);
        }
      }
      if (blockingSessions.size > 0) {
        const names = [...blockingSessions]
          .map((id) => this.getSession(id)?.title ?? id)
          .toSorted()
          .join(", ");
        throw new SessionStoreHttpError(
          `Cannot move this Session because other Sessions in the source Project share its Artifacts (${names}). Resolve those references first.`,
          409,
          "SESSION_MOVE_SHARED_ARTIFACTS",
        );
      }
      const foreignArtifacts = new Set<string>();
      const foreignSessions = new Set<string>();
      const versionsById = new Map(this.catalog.artifactVersions.map((version) => [version.id, version]));
      const revisionsById = new Map(this.catalog.workspaceFileRevisions.map((revision) => [revision.id, revision]));
      for (const revision of this.catalog.workspaceFileRevisions) {
        if (revision.projectId !== source.id || revision.sessionId !== session.id) continue;
        for (const versionId of revision.artifactVersionIds) {
          const version = versionsById.get(versionId);
          if (version && version.projectId === source.id && !movedArtifactIds.has(version.artifactId)) {
            foreignArtifacts.add(version.artifactId);
          }
        }
        const parent = revision.parentRevisionId ? revisionsById.get(revision.parentRevisionId) : undefined;
        if (parent && parent.projectId === source.id && parent.sessionId !== session.id) {
          foreignSessions.add(parent.sessionId);
        }
      }
      if (foreignArtifacts.size > 0 || foreignSessions.size > 0) {
        const names = [...foreignSessions]
          .map((id) => this.getSession(id)?.title ?? id)
          .toSorted()
          .concat([...foreignArtifacts].map((id) => this.catalog.artifacts.find((artifact) => artifact.id === id)?.name ?? id))
          .join(", ");
        throw new SessionStoreHttpError(
          `This Session's workspace files reference Artifacts or files created in another Session (${names}). Republish those files before moving the Session.`,
          409,
          "SESSION_MOVE_FOREIGN_ARTIFACTS",
        );
      }

      const moveRoot = resolve(this.dataDir, ".moves", randomUUID());
      const stageSource = (kind: MoveStorageKind, sourcePath: string, targetPath: string): StagedMoveEntry => ({
        kind,
        source: sourcePath,
        staged: resolve(moveRoot, "data", relative(this.dataDir, sourcePath)),
        target: targetPath,
      });
      const candidates: StagedMoveEntry[] = [
        stageSource("session",
          resolve(this.dataDir, "projects", source.id, "sessions", session.id),
          resolve(this.dataDir, "projects", target.id, "sessions", session.id)),
        stageSource("idea-research",
          resolve(this.dataDir, "idea-research", source.id, session.id),
          resolve(this.dataDir, "idea-research", target.id, session.id)),
        stageSource("idea-trees",
          resolve(this.dataDir, "idea-trees", source.id, session.id),
          resolve(this.dataDir, "idea-trees", target.id, session.id)),
      ];
      const entries: StagedMoveEntry[] = [];
      for (const candidate of candidates) {
        if (await this.pathExists(candidate.source)) entries.push(candidate);
      }
      for (const entry of entries) {
        if (entry.kind === "idea-research") await this.assertIdeaResearchReadable(entry.source);
      }
      const operation: StagedMove = {
        entries,
        fromProjectId: source.id,
        root: moveRoot,
        sessionId: session.id,
        toProjectId: target.id,
      };
      try {
        await mkdir(moveRoot, { recursive: true });
        await writeFile(resolve(moveRoot, "operation.json"), `${JSON.stringify(operation, null, 2)}\n`, "utf8");
      } catch (error) {
        await rm(moveRoot, { force: true, recursive: true }).catch(() => undefined);
        throw new SessionStoreHttpError(
          `Could not write the move record for this Session. Check that the disk has free space and the data folder is writable, then try again. (${errorDetail(error)})`,
          503,
          "SESSION_MOVE_JOURNAL_FAILED",
        );
      }

      const sourceSessionDir = resolve(this.dataDir, "projects", source.id, "sessions", session.id);
      const targetSessionDir = resolve(this.dataDir, "projects", target.id, "sessions", session.id);
      let result: MoveSessionResult;
      try {
        result = await withWorkspaceRetirement(
          new VersionStore(this.dataDir),
          [sourceSessionDir, targetSessionDir],
          moveRoot,
          async (_roots, reopen) => {
            let committed = false;
            let movedArtifactIdsResult: string[] = [];
            const committedAt = new Date().toISOString();
            try {
              await this.assertMoveStillAdmitted(session.id, source.id);
              await options.beforeStage?.();
              for (const entry of entries) {
                await mkdir(dirname(entry.staged), { recursive: true });
                await this.moveFile(entry.source, entry.staged);
              }
              await this.saveCatalog(
                () => {
                  const current = this.getSession(session.id);
                  if (!current || current.projectId !== source.id) throw new Error("Session changed while the move was running");
                  const now = new Date().toISOString();
                  const artifacts = this.catalog.artifacts.filter((artifact) =>
                    artifact.projectId === source.id && artifact.createdInSessionId === current.id);
                  const artifactIds = new Set(artifacts.map((artifact) => artifact.id));
                  movedArtifactIdsResult = [...artifactIds];
                  for (const artifact of artifacts) {
                    artifact.createdInProjectId ??= source.id;
                    artifact.projectId = target.id;
                  }
                  for (const version of this.catalog.artifactVersions) {
                    if (artifactIds.has(version.artifactId)) version.projectId = target.id;
                  }
                  // Copy-on-write: the rollback snapshot holds the original row
                  // objects, so replace the session's rows instead of mutating them.
                  this.catalog.workspaceFileRecords = this.catalog.workspaceFileRecords.map((record) =>
                    record.sessionId === current.id ? { ...record, projectId: target.id } : record);
                  for (const record of this.catalog.workspaceFileRecords) {
                    if (record.sessionId === current.id) this.stageWorkspaceFile(record);
                  }
                  this.catalog.workspaceFileRevisions = this.catalog.workspaceFileRevisions.map((revision) =>
                    revision.sessionId === current.id ? { ...revision, projectId: target.id } : revision);
                  for (const revision of this.catalog.workspaceFileRevisions) {
                    if (revision.sessionId === current.id) this.stageWorkspaceRevision(revision);
                  }
                  for (const request of this.catalog.permissionRequests) {
                    if (request.sessionId === current.id) request.projectId = target.id;
                  }
                  for (const grant of this.catalog.permissionGrants) {
                    if (grant.sessionId === current.id) grant.projectId = target.id;
                  }
                  current.projectId = target.id;
                  current.updatedAt = now;
                  this.syncSessionCompatibility(current);
                },
                (database) => {
                  this.updateSessionPermissionAuthorizations(database, session.id, target.id);
                  this.updateSessionConfigurationProject(database, session.id, source.id, target.id, committedAt);
                  this.scheduleStore?.reassignSessionProject(session.id, target.id);
                },
              );
              committed = true;
              this.notifyMoveCommitted({
                artifactIds: [...movedArtifactIdsResult],
                fromProjectId: source.id,
                sessionId: session.id,
                toProjectId: target.id,
              });
              await this.finishMoveOperation(operation);
              this.dropWorkspaceProvenanceCache();
              this.pluginControl?.changed(source.id, session.id);
              this.pluginControl?.changed(target.id, session.id);
              reopen();
              return { movedArtifactIds: movedArtifactIdsResult, session: structuredClone(this.getSession(session.id)!) };
            } catch (error) {
              if (committed) {
                // The catalog already names the target Project. Keep the journal
                // and the workspace fence until startup recovery finishes the renames.
                throw new SessionStoreHttpError(
                  `The Session was moved, but its files could not be placed yet. Restart the app so recovery can finish the move. (${errorDetail(error)})`,
                  503,
                  "SESSION_MOVE_RECOVERY_PENDING",
                );
              }
              try {
                await this.restoreMoveOperation(operation);
              } catch (rollbackError) {
                throw new SessionStoreHttpError(
                  `The Session could not be moved and its files could not be restored. Restart the app so recovery can restore the Session, then try again. (${errorDetail(rollbackError)})`,
                  503,
                  "SESSION_MOVE_ROLLBACK_FAILED",
                );
              }
              reopen();
              if (error instanceof SessionStoreHttpError) throw error;
              throw new SessionStoreHttpError(`The Session could not be moved. (${errorDetail(error)})`, 503, "SESSION_MOVE_FAILED");
            }
          },
          () => this.moveWorkspaceRoots(session.id, source.id),
          {
            isDanglingOwner: (owner) => this.isDanglingMoveOwner(owner),
            lockTimeoutMs: this.deletionLockTimeoutMs,
          },
        );
      } catch (error) {
        throw this.moveBoundaryError(error);
      }
      return result;
    }

  private async readArray<T>(path: string): Promise<T[]> {
    // The retry (and the rule that only `ENOENT` means "empty") lives in
    // `readJsonArray`, next to the reasoning for which errnos are transient
    // (#2127). Every array this store owns reads through here.
    return await readJsonArray<T>(path);
  }

  /** Every array write in flight, registered where the write happens rather than
   *  at the caller: `writeArray` is reached both through `mutateArray` and
   *  directly by ~20 sites (messages, artifact plans, prompt manifests, claims,
   *  evidence, …), so a queue keyed on the mutating caller would cover only a
   *  minority of the writes that race teardown. */
  private readonly arrayWrites = new Set<Promise<void>>();

  private async writeArray(path: string, values: unknown[]): Promise<void> {
    const work = this.writeArrayFile(path, values);
    // The set holds an error-swallowing barrier, not `work` itself: the drain
    // races it against a timeout, and a rejection inside that race would skip
    // the timer cleanup and the abandoned-write report below. The failure still
    // reaches this method's caller through `await work`.
    const barrier = work.then(() => undefined, () => undefined);
    this.arrayWrites.add(barrier);
    try {
      await work;
    } finally {
      this.arrayWrites.delete(barrier);
    }
  }

  private async writeArrayFile(path: string, values: unknown[]): Promise<void> {
    const directory = dirname(path);
    const temporaryPath = resolve(directory, `.state-${process.pid}-${randomUUID()}.tmp`);
    await mkdir(directory, { recursive: true });
    try {
      await writeFile(temporaryPath, `${JSON.stringify(values, null, 2)}\n`, "utf8");
      // The same replacement runs for every array this store owns, on the same
      // machine a scanner is watching; see `replaceFile` for why Windows needs
      // the retry.
      await replaceFile(temporaryPath, path);
    } finally {
      // The cleanup must not replace the failure that brought us here: when a
      // scanner holds the freshly written file, the rename is refused and so is
      // deleting it, and that bare EPERM would hide the errno and the syscall of
      // the step that actually failed. The leftover file is inert — every array
      // read goes to its exact path and nothing enumerates this directory.
      await rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  }

  private async mutateArray<T, R>(
    path: string,
    operation: (values: T[]) => R | Promise<R>,
  ): Promise<R> {
    const previous = this.arrayMutationQueues.get(path) ?? Promise.resolve();
    const mutation = previous.then(async () => {
      const values = await this.readArray<T>(path);
      const result = await operation(values);
      await this.writeArray(path, values);
      return result;
    });
    const barrier = mutation.then(() => undefined, () => undefined);
    this.arrayMutationQueues.set(path, barrier);
    try {
      return await mutation;
    } finally {
      if (this.arrayMutationQueues.get(path) === barrier) this.arrayMutationQueues.delete(path);
    }
  }

  private normalizeSettings(value: unknown): RuntimeSettingsOverrides {
    return normalizeRuntimeSettings(value, new Set(this.catalog.models.map((model) => model.id)), this.skillIds, true, this.connectorIds);
  }

  setCustomConnectorIds(ids: Iterable<string>): void {
    this.connectorIds = new Set([...knownConnectorIdSet(), ...ids]);
  }

  async removeCustomConnectorReferences(id: string): Promise<void> {
    if (!/^custom-[a-f0-9]{12}$/.test(id)) throw new Error("Not a custom MCP connector");
    for (const settings of [this.catalog.globalSettings, ...this.catalog.projects.map((item) => item.settingsOverrides), ...this.catalog.sessions.map((item) => item.settingsOverrides)]) {
      if (settings.enabledConnectorIds) settings.enabledConnectorIds = settings.enabledConnectorIds.filter((value) => value !== id);
    }
    for (const specialist of this.catalog.specialists) specialist.connectorIds = specialist.connectorIds.filter((value) => value !== id);
    this.syncSessionCompatibilityForProject();
    await this.saveCatalog();
  }

  setAvailableSkillIds(ids: Iterable<string>): void {
    this.skillIds = new Set(ids);
    // In `all` mode the effective set is the catalog itself, so installing or
    // deleting a skill changes every Session mirror.
    this.syncSessionCompatibilityForProject();
  }

  /**
   * Only Project and Session layers whitelist skills, and only while their
   * resolved mode is `selected` — an `all`-mode layer runs on the live catalog,
   * so a stored list there is inert and must not block deletion.
   */
  getSkillDeletionImpact(skillId: string): SkillDeletionImpact {
    const references: SkillDeletionImpact["references"] = [];
    for (const project of this.catalog.projects) {
      if (!project.settingsOverrides.enabledSkillIds?.includes(skillId)) continue;
      const mode = this.resolveSettingsLayers(this.projectSettingsLayers(project)).effective.skillSelectionMode;
      if (mode === "selected") references.push({ id: project.id, label: project.name, scope: "project" });
    }
    for (const session of this.catalog.sessions) {
      if (!session.settingsOverrides.enabledSkillIds?.includes(skillId)) continue;
      const mode = this.resolveRuntimeSettings(session.id).effective.skillSelectionMode;
      if (mode === "selected") references.push({ id: session.id, label: session.title, scope: "session" });
    }
    return { references, skillId };
  }

  private resolveSettingsLayers(
    layers: Array<{ overrides: RuntimeSettingsOverrides; source: Exclude<RuntimeSettingsSource, "unset"> }>,
  ): ResolvedRuntimeSettings {
    // Built-in defaults, each replaced whole by the first layer that sets the field. Clearing every
    // override (for example PUT /api/settings {}) therefore leaves Web access on, not every connector off.
    const effective: ResolvedRuntimeSettings["effective"] = {
      enabledConnectorIds: [...DEFAULT_ENABLED_CONNECTOR_IDS],
      enabledSkillLibraries: [],
      enabledSkillIds: [],
      semanticReviewEnabled: true,
      skillSelectionMode: DEFAULT_SKILL_SELECTION_MODE,
    };
    const sources = Object.fromEntries(
      RUNTIME_SETTINGS_FIELDS.map((field) => [field, "unset"]),
    ) as Record<RuntimeSettingsField, RuntimeSettingsSource>;

    for (const { overrides, source } of layers) {
      for (const field of RUNTIME_SETTINGS_FIELDS) {
        // Skill selection is a Project/Session concern; the Global layer never contributes.
        if (source === "global" && SKILL_SELECTION_FIELDS.includes(field)) continue;
        if (!hasOwn(overrides, field)) continue;
        const value = overrides[field];
        if (value === undefined) continue;
        // Model references that no longer resolve to an installed profile are
        // recorded at the layer that set them, with an empty effective value.
        // This makes an explicit but invalid choice block inheritance instead of
        // silently falling back to a lower layer.
        if ((field === "modelId" || field === "reviewModelId") && typeof value === "string" && !this.getModel(value)) {
          delete effective[field];
          sources[field] = source;
          continue;
        }
        if (field === "plugins") effective.plugins = mergePluginSettings(effective.plugins, value as RuntimeSettingsOverrides["plugins"]);
        else if (field === "enabledConnectorIds") effective.enabledConnectorIds = [...value as ConnectorId[]];
        else if (field === "enabledSkillLibraries") effective.enabledSkillLibraries = structuredClone(value) as EffectiveRuntimeSettings["enabledSkillLibraries"];
        else if (field === "enabledSkillIds") effective.enabledSkillIds = [...value as string[]];
        else if (field === "defaultApprovalMode") effective.defaultApprovalMode = value as Session["approvalMode"];
        else if (field === "externalEnvironmentId") effective.externalEnvironmentId = value as string | null;
        else if (field === "semanticReviewEnabled") effective.semanticReviewEnabled = value as boolean;
        else if (field === "skillSelectionMode") effective.skillSelectionMode = value as SkillSelectionMode;
        else if (field === "ideaTreeOverride") effective.ideaTreeOverride = { ...effective.ideaTreeOverride, ...value as IdeaTreeSettingsOverride };
        else if (field === "thinkingMode") effective.thinkingMode = value as ModelThinkingMode;
        else if (field === "thinkingEffort" || field === "reviewThinkingEffort") effective[field] = value as ModelThinkingEffort;
        else effective[field] = value as string;
        sources[field] = source;
      }
    }

    // Explicit `all` means the whole installed catalog; `selected` intersects
    // the stored whitelist with what is still installed.
    if (effective.skillSelectionMode === "all") {
      effective.enabledSkillIds = [...this.skillIds];
      sources.enabledSkillIds = sources.skillSelectionMode;
    } else {
      effective.enabledSkillIds = effective.enabledSkillIds.filter((id) => this.skillIds.has(id));
    }
    return { effective, sources };
  }

  private projectSettingsLayers(project: Project) {
    return [
      { overrides: this.catalog.globalSettings, source: "global" as const },
      { overrides: project.settingsOverrides, source: "project" as const },
    ];
  }

  private syncSessionCompatibility(session: Session): void {
    const { effective } = this.resolveRuntimeSettings(session.id);
    session.enabledConnectorIds = [...effective.enabledConnectorIds];
    session.enabledSkillIds = [...effective.enabledSkillIds];
    session.semanticReviewEnabled = effective.semanticReviewEnabled;
    session.thinkingEffort = effective.thinkingEffort;
    session.thinkingMode = effective.thinkingMode;
    // Compatibility mirrors always reflect the resolved effective model,
    // including when no model is selected. Runs snapshot the effective settings
    // at queue time, so historical model references are preserved there.
    session.modelId = effective.modelId;
    session.reviewModelId = effective.reviewModelId;
  }

  private syncSessionCompatibilityForProject(projectId?: string): void {
    for (const session of this.catalog.sessions) {
      if (!projectId || session.projectId === projectId) this.syncSessionCompatibility(session);
    }
  }

  private configurationSkillLibrarySource: () => SkillLibrary[] = () => [];

  setConfigurationSkillLibrarySource(source: () => SkillLibrary[]): void { this.configurationSkillLibrarySource = source; }

  setSkillSelectionAvailable(available: boolean): void {
    this.skillSelectionAvailable = available;
  }

  /** Read-only catalog facts for scoped discovery, without collecting unrelated secrets or version hashes. */
  configurationSkillResources(): { ids: string[]; libraries: SkillLibrary[]; selectionAvailable: boolean } {
    return { ids: [...this.skillIds].sort(), libraries: structuredClone(this.configurationSkillLibrarySource()), selectionAvailable: this.skillSelectionAvailable };
  }

  /** Installed connector ids, so a Specialist's list can narrow but never grant one. */
  configurationConnectorResources(): { ids: string[] } {
    return { ids: [...this.connectorIds].sort() };
  }

  private configurationMcpHeaderCredentialSource?: (target: string) => import("./configuration/mcp-header-credential-adapter.js").McpHeaderCredentialSnapshot;
  setConfigurationMcpHeaderCredentialSource(source: (target: string) => import("./configuration/mcp-header-credential-adapter.js").McpHeaderCredentialSnapshot): void { this.configurationMcpHeaderCredentialSource = source; }
  configurationMcpHeaderCredential(target: string) { return this.configurationMcpHeaderCredentialSource?.(target) ?? { items: [], current: undefined, header: undefined, version: undefined, target: "", destination: undefined }; }
  private configurationMcpDeletionSource?: (id: string) => import("./configuration/mcp-delete-adapter.js").McpDeletionSnapshot;
  setConfigurationMcpDeletionSource(source: (id: string) => import("./configuration/mcp-delete-adapter.js").McpDeletionSnapshot): void { this.configurationMcpDeletionSource = source; }
  configurationMcpDeletion(id: string) { return this.configurationMcpDeletionSource?.(id) ?? { items: [], current: undefined, version: undefined }; }

  private configurationMcpEnvironmentRemovalSource?: (target: string) => import("./configuration/mcp-env-removal-adapter.js").McpEnvironmentRemovalSnapshot;
  setConfigurationMcpEnvironmentRemovalSource(source: (target: string) => import("./configuration/mcp-env-removal-adapter.js").McpEnvironmentRemovalSnapshot): void { this.configurationMcpEnvironmentRemovalSource = source; }
  configurationMcpEnvironmentRemoval(target: string) { return this.configurationMcpEnvironmentRemovalSource?.(target) ?? { items: [], current: undefined, variable: undefined, caseSensitive: process.platform !== "win32", version: undefined }; }

  private configurationMcpHeaderRemovalSource?: (target: string) => import("./configuration/mcp-header-removal-adapter.js").McpHeaderRemovalSnapshot;
  setConfigurationMcpHeaderRemovalSource(source: (target: string) => import("./configuration/mcp-header-removal-adapter.js").McpHeaderRemovalSnapshot): void { this.configurationMcpHeaderRemovalSource = source; }
  configurationMcpHeaderRemoval(target: string) { return this.configurationMcpHeaderRemovalSource?.(target) ?? { items: [], current: undefined, header: undefined, version: undefined }; }
  private configurationMcpAvailabilitySource?: (id: string) => import("./configuration/mcp-availability-adapter.js").McpAvailabilitySnapshot;
  setConfigurationMcpAvailabilitySource(source: (id: string) => import("./configuration/mcp-availability-adapter.js").McpAvailabilitySnapshot): void { this.configurationMcpAvailabilitySource = source; }
  configurationMcpAvailability(id: string) { return this.configurationMcpAvailabilitySource?.(id) ?? { items: [], current: undefined, version: undefined }; }

  private configurationMcpTimeoutSource?: (id: string) => import("./configuration/mcp-timeout-adapter.js").McpTimeoutSnapshot;
  setConfigurationMcpTimeoutSource(source: (id: string) => import("./configuration/mcp-timeout-adapter.js").McpTimeoutSnapshot): void { this.configurationMcpTimeoutSource = source; }
  configurationMcpTimeout(id: string) { return this.configurationMcpTimeoutSource?.(id) ?? { items: [], current: undefined, version: undefined }; }

  private configurationMcpMetadataSource?: (id: string) => import("./configuration/mcp-metadata-adapter.js").McpMetadataSnapshot;
  setConfigurationMcpMetadataSource(source: (id: string) => import("./configuration/mcp-metadata-adapter.js").McpMetadataSnapshot): void { this.configurationMcpMetadataSource = source; }
  configurationMcpMetadata(id: string) { return this.configurationMcpMetadataSource?.(id) ?? { items: [], current: undefined, version: undefined }; }
  private configurationMcpProxySource: () => Array<{ id: string; name: string; connectorIds: string[] }> = () => [];

  setConfigurationMcpProxySource(source: () => Array<{ id: string; name: string; connectorIds: string[] }>): void {
    this.configurationMcpProxySource = source;
  }

  /** Only safe catalog facts: never resolve/decrypt proxy URLs or MCP credentials. */
  configurationMcpProxySettings() {
    return { defaultPolicy: this.catalog.proxyDefaultPolicy,
      services: this.configurationMcpProxySource().map(service => ({ ...structuredClone(service), proxyPolicy: this.mcpProxyPolicy(service.id) })).sort((a,b) => a.id.localeCompare(b.id)),
      servers: this.catalog.proxyServers.map(server => ({ id: server.id, name: server.name, kind: server.kind })) };
  }

  applyMcpProxyConfigurationSync(serverId: string, proxyPolicy: ProxyPolicy): void {
    if (!this.getConfigurationDatabase().isTransaction) throw new Error("MCP proxy configuration requires the shared transaction");
    if (!this.configurationMcpProxySource().some(service => service.id === serverId)) throw new Error("The selected MCP server is no longer registered");
    this.applyMcpProxyPoliciesSync({ policies: { ...this.catalog.mcpProxyPolicies, [serverId]: proxyPolicy } });
  }

  private configurationConnectorRevisionSource?: (ids?: readonly string[]) => string;

  setConfigurationConnectorRevisionSource(source: (ids?: readonly string[]) => string): void {
    this.configurationConnectorRevisionSource = source;
  }

  /** DEV-CFG-02: share the catalog connection with requests, receipts and outbox. */
  getConfigurationDatabase(): DatabaseSync {
    if (!this.database) throw new Error("Catalog database is not initialized");
    return this.database;
  }

  /** No awaits or network calls inside the SQLite boundary. Domain and audit roll back together. */
  async runConfigurationTransaction<T>(sessionId: string, action: () => T): Promise<T> {
    // [W34-①] A configuration transaction may write ciphertext
    // (setModelApiToken / setProviderApiToken run inside the synchronous
    // action, where an await is forbidden), so the key must be resolved
    // BEFORE the transaction opens. hasAnySecret-style probing cannot see
    // the token the request itself is about to store, so resolve
    // unconditionally — memoized, zero cost after the first call.
    await this.ensureSecretKey();
    return this.withSettingsMutation(async () => {
      await this.saveQueue;
      const session = this.assertSessionWritable(sessionId);
      const database = this.getConfigurationDatabase();
      const previous = this.snapshotCatalogForRollback();
      const secretRows = () => this.getConfigurationDatabase().prepare("SELECT model_id,encrypted_token FROM model_secrets ORDER BY model_id").all() as Array<{ model_id: string; encrypted_token: string }>;
      const previousSecrets = secretRows();
      const pluginRevisions = (secrets: typeof previousSecrets) => new Map(this.catalog.sessions.map(item => {
        const settings = this.getSessionSettings(item.id).effective;
        const modelIds = [settings.modelId, settings.reviewModelId].filter((id): id is string => Boolean(id));
        return [item.id, canonicalConfiguration([settings, modelIds.map(id => {
          const model = this.getModel(id);
          return [model, this.getProvider(model?.providerId), secrets.filter(row => row.model_id === id || model?.providerId && row.model_id === providerSecretKey(model.providerId))];
        })])];
      }));
      database.exec("BEGIN IMMEDIATE");
      let result: T;
      try {
        result = action();
        if (result && typeof (result as { then?: unknown }).then === "function") {
          throw new Error("Configuration transactions must be synchronous");
        }
        database.prepare("INSERT INTO catalog_state(id,json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json")
          .run(JSON.stringify(this.persistedCatalog()));
        this.flushSideTables(database);
        database.exec("COMMIT");
        this.clearPendingSideTables();
      } catch (error) {
        database.exec("ROLLBACK");
        this.restoreCatalog(previous);
        throw error;
      }
      const afterSecrets = secretRows();
      if (canonicalConfiguration(previous.persisted) !== canonicalConfiguration(this.persistedCatalog()) || canonicalConfiguration(previousSecrets) !== canonicalConfiguration(afterSecrets)) {
        const committed = this.catalog;
        let beforePlugins: Map<string, string>;
        try {
          this.catalog = {
            ...previous.persisted,
            subagents: previous.subagents,
            workspaceFileRecords: previous.workspaceFileRecords,
            workspaceFileRevisions: previous.workspaceFileRevisions,
          };
          beforePlugins = pluginRevisions(previousSecrets);
        } finally { this.catalog = committed; }
        for (const [affectedId, revision] of pluginRevisions(afterSecrets)) {
          if (beforePlugins.get(affectedId) !== revision) {
            const affected = this.getSession(affectedId);
            if (affected) this.pluginControl?.changed(affected.projectId, affected.id);
          }
        }
      }
      // Global/Project plugin edits also notify Project-only UI hosts after commit.
      if (canonicalConfiguration(previous.persisted.globalSettings.plugins) !== canonicalConfiguration(this.catalog.globalSettings.plugins)) {
        this.pluginControl?.changed();
      } else {
        for (const project of this.catalog.projects) {
          const before = previous.persisted.projects.find(item => item.id === project.id);
          if (before && canonicalConfiguration(before.settingsOverrides.plugins) !== canonicalConfiguration(project.settingsOverrides.plugins)) {
            this.pluginControl?.changed(project.id);
          }
        }
      }
      return result;
    });
  }

  configurationSnapshot(sessionId: string, capabilityId: ConfigurationCapabilityId, target: string): ConfigurationSnapshot {
    const session = this.assertSessionWritable(sessionId);
    const settings = this.getSessionSettings(sessionId);
    const project = this.getProject(session.projectId)!;
    const model = this.getModel(target);
    const provider = this.getProvider(["provider.connection", "provider.credential", "provider.remove_credential"].includes(capabilityId) ? target : model?.providerId);
    const version = (value: unknown) => createHash("sha256").update(canonicalConfiguration(value)).digest("hex");
    // Ciphertext generations, never plaintext token hashes, invalidate old approvals.
    const secretRows = this.getConfigurationDatabase().prepare("SELECT model_id,encrypted_token FROM model_secrets ORDER BY model_id").all();
    // A probe result is diagnostic state, not a configuration change: recording
    // one must not invalidate an approval the reader is about to give.
    const modelsForVersion = this.catalog.models.map(({ lastConnectivityTest: _result, ...profile }) => profile);
    const resourceVersions = {
      settings: version([this.catalog.globalSettings, project.settingsOverrides, session.settingsOverrides]),
      models: version([modelsForVersion, this.catalog.providers]), credentials: version(secretRows),
      connectors: version([...this.connectorIds].sort()), connectorCatalog: this.configurationConnectorRevisionSource?.() ?? "not_attached",
      policies: version([this.catalog.mcpProxyPolicies, this.catalog.proxyDefaultPolicy, this.catalog.proxyServers, this.catalog.proxyNoProxy]),
      autoConfigurationPolicy: version(session.autoApplyLowRiskConfiguration === true),
      skills: version([[...this.skillIds].sort(), this.configurationSkillLibrarySource()]),
      reviewer: version([this.getSessionReviewerSpecialistSettings(sessionId), this.catalog.reviewerSpecialistEnabled]),
    };
    const timeoutSettings = this.getTimeoutSettings();
    const quotaSettings = this.getQuotaSettings();
    const ideaTreeSettings = this.getIdeaTreeSettings();
    const mcpMetadata = capabilityId === "mcp.header_credential" ? this.configurationMcpHeaderCredential(target) : capabilityId === "mcp.metadata" ? this.configurationMcpMetadata(target) : capabilityId === "mcp.timeout" ? this.configurationMcpTimeout(target) : capabilityId === "mcp.remove_header" ? this.configurationMcpHeaderRemoval(target) : capabilityId === "mcp.remove_env" ? this.configurationMcpEnvironmentRemoval(target) : capabilityId === "mcp.availability" ? this.configurationMcpAvailability(target) : capabilityId === "mcp.delete" ? this.configurationMcpDeletion(target) : undefined;
    let systemVersions: Record<string, string> | undefined;
    if (mcpMetadata) systemVersions = { mcpMetadata: mcpMetadata.version ?? version([target, null]) };
    if (capabilityId === "timeouts.configure") systemVersions = { timeouts: version(timeoutSettings) };
    else if (capabilityId === "quotas.configure") systemVersions = { quotas: version(quotaSettings) };
    else if (capabilityId === "idea_tree.configure") systemVersions = { ideaTree: version(ideaTreeSettings) };
    else if (capabilityId === "environment.sources") systemVersions = { environmentSources: version(this.catalog.environmentSourceSettings) };
    if (capabilityId === "runner.assign") systemVersions = {
      runnerSelection: version([project.runnerIds, project.remoteRunnerHostIds, session.runnerIds, session.remoteRunnerHostIds]),
      registeredRunners: version([this.catalog.remoteHosts, this.getConfigurationDatabase().prepare("SELECT host_id, kind, encrypted_value FROM remote_host_credentials ORDER BY host_id, kind").all()]),
    };
    else if (capabilityId === "reviewer.enable") systemVersions = { globalReviewer: version([this.getReviewerSpecialistSettings(), this.catalog.reviewerSpecialistDefaultOnMigrated]) };
    if (capabilityId === "plugin.json_viewer") {
      const json = this.configurationJsonViewerSettings(sessionId);
      systemVersions = { jsonViewer: version([json.modes, installedPlugins.find(plugin => plugin.id === "artifact-json")]) };
    }
    if (capabilityId === "memory.enable") systemVersions = { memoryGraph: version(this.catalog.memoryGraphSettings) };
    if (["provider.connection", "provider.credential", "provider.remove_credential"].includes(capabilityId)) {
      const children = this.catalog.models.filter(model => model.providerId === target);
      const keys = new Set([providerSecretKey(target), ...children.map(model => model.id)]);
      systemVersions = { providerConnection: version([provider ?? null, children, this.providerDiscoveryRevision(target) ?? null,
        secretRows.filter(row => keys.has(String(row.model_id)))]) };
    }
    if (capabilityId === "model.api_identity") systemVersions = { modelApiIdentity: version([model ?? null, provider ?? null,
      secretRows.filter(row => row.model_id === target || model?.providerId && row.model_id === providerSecretKey(model.providerId))]) };
    if (capabilityId === "proxy.resources") systemVersions = {
      proxyCatalog: version(this.configurationProxyResources()),
      proxyCredentials: version(this.getConfigurationDatabase().prepare("SELECT server_id,encrypted_url FROM proxy_server_secrets ORDER BY server_id").all()),
      proxyReferences: version([this.catalog.proxyDefaultPolicy, this.catalog.webSettings.proxyPolicy,
        this.catalog.sandboxNetworkSettings.egressProxyPolicy, this.catalog.models.map(item => [item.id, item.proxyPolicy]),
        this.catalog.providers.map(item => [item.id, item.proxyPolicy]), this.catalog.mcpProxyPolicies]),
    };
    if (capabilityId === "proxy.provider") {
      const selected = this.getProvider(target), children = this.catalog.models.filter(model => model.providerId === target);
      const credentialIds = new Set([providerSecretKey(target), ...children.map(model => model.id)]);
      systemVersions = { providerProxy: version([selected, children, secretRows.filter(row => credentialIds.has(String(row.model_id))),
        this.catalog.proxyDefaultPolicy, this.catalog.proxyServers,
        this.getConfigurationDatabase().prepare("SELECT server_id,encrypted_url FROM proxy_server_secrets ORDER BY server_id").all()]) };
    }
    if (capabilityId === "proxy.mcp") {
      const selected = this.configurationMcpProxySettings().services.find(service => service.id === target);
      systemVersions = { mcpProxy: version([selected, selected ? this.configurationConnectorRevisionSource?.(selected.connectorIds) ?? "not_attached" : "unavailable",
        this.catalog.proxyDefaultPolicy, this.catalog.proxyServers,
        this.getConfigurationDatabase().prepare("SELECT server_id,encrypted_url FROM proxy_server_secrets ORDER BY server_id").all()]) };
    }
    const webCredentialVersion = () => version(this.getConfigurationDatabase().prepare("SELECT provider, encrypted_token FROM web_provider_secrets ORDER BY provider").all());
    const webProxyVersion = () => version([this.catalog.proxyDefaultPolicy, this.catalog.proxyServers, this.catalog.proxyNoProxy,
      this.getConfigurationDatabase().prepare("SELECT server_id, encrypted_url FROM proxy_server_secrets ORDER BY server_id").all()]);
    if (capabilityId === "web.credential") systemVersions = {
      webSettings: version(this.catalog.webSettings),
      webCredentials: webCredentialVersion(),
      webProxy: webProxyVersion(),
    };
    if (capabilityId === "web.configure") systemVersions = {
      web: version(this.catalog.webSettings),
      webCredentials: webCredentialVersion(),
      webProxy: webProxyVersion(),
    };
    return {
      projectId: session.projectId, stopGeneration: this.notifications.generation(sessionId), writable: true,
      // A connector grant does not alter a model, credential, Skill or Reviewer.
      // Binding those unrelated records made a harmless standalone-model to
      // Provider grouping migration invalidate an already committed run overlay.
      resourceVersions: systemVersions ?? (capabilityId === "connector.enable" ? {
        settings: resourceVersions.settings, connectors: resourceVersions.connectors,
        connectorCatalog: resourceVersions.connectorCatalog, policies: resourceVersions.policies,
        autoConfigurationPolicy: resourceVersions.autoConfigurationPolicy,
      } : resourceVersions),
      data: {
        ...(mcpMetadata ? { mcpMetadata } : {}),
        capabilityId, target, sessionId, effective: structuredClone(settings.effective), overrides: structuredClone(session.settingsOverrides),
        globalOverrides: structuredClone(this.catalog.globalSettings), models: structuredClone(this.catalog.models),
        model: model ? structuredClone(model) : undefined, provider: provider ? structuredClone(provider) : undefined,
        tokenOptional: model ? this.modelAllowsMissingToken(model) : false,
        ...(["provider.connection", "provider.credential", "provider.remove_credential"].includes(capabilityId) ? { providerConnection: this.configurationProviderConnectionSource(target), providers: structuredClone(this.listProviders()) } : {}),
        installedConnectorIds: [...this.connectorIds], inheritedConnectorIds: [...this.getProjectSettings(project.id).effective.enabledConnectorIds],
        sources: structuredClone(settings.sources),
        projectOverrides: structuredClone(project.settingsOverrides),
        projectEffective: structuredClone(this.getProjectSettings(project.id).effective),
        installedSkillIds: [...this.skillIds].sort(),
        skillLibraries: structuredClone(this.configurationSkillLibrarySource()),
        skillSelectionAvailable: this.skillSelectionAvailable,
        effectiveModel: structuredClone(this.getModel(settings.effective.modelId)),
        sessionReviewer: this.getSessionReviewerSpecialistSettings(sessionId),
        reviewerGloballyEnabled: this.catalog.reviewerSpecialistEnabled,
        timeoutSettings, quotaSettings, ideaTreeSettings,
        ...(capabilityId === "environment.sources" ? { environmentSourceSettings: this.getEnvironmentSourceSettings() } : {}),
        ...(capabilityId === "runner.assign" ? { runnerSelection: this.configurationRunnerSelection(sessionId), runnerResources: this.configurationRunnerResources() } : {}),
        ...(capabilityId === "memory.enable" ? { memoryGraph: this.configurationMemoryGraph() } : {}),
        ...(capabilityId === "proxy.resources" ? { proxyResources: this.configurationProxyResources() } : {}),
        ...(capabilityId === "proxy.provider" ? { providerProxySettings: this.configurationProviderProxySettings() } : {}),
        ...(capabilityId === "proxy.mcp" ? { mcpProxySettings: this.configurationMcpProxySettings() } : {}),
        ...(capabilityId === "web.credential" ? { webProviders: this.getWebSettings().providers } : {}),
        ...(capabilityId === "web.configure" ? { webSettings: this.getWebSettings(), webProxyPolicies: this.configurationWebProxyPolicies() } : {}),

        ...(capabilityId === "reviewer.enable" ? { globalReviewer: this.getReviewerSpecialistSettings() } : {}),
        ...(capabilityId === "plugin.json_viewer" ? { jsonViewerSettings: this.configurationJsonViewerSettings(sessionId) } : {}),
      },
    };
  }

  configurationSecretCipher(): { encrypt(id: string, secret: string): string; decrypt(id: string, ciphertext: string): string } {
    return {
      encrypt: (id, secret) => this.encryptModelApiToken(id, secret),
      decrypt: (id, ciphertext) => this.decryptModelApiToken(id, ciphertext),
    };
  }

  getGlobalSettings(): RuntimeSettingsDetails {
    return {
      overrides: structuredClone(this.catalog.globalSettings),
      ...this.resolveSettingsLayers([
        { overrides: this.catalog.globalSettings, source: "global" },
      ]),
    };
  }

  /** The policy new Permission Epochs snapshot. */
  private currentSandboxNetworkAccess(): SandboxNetworkAccess {
    return sandboxNetworkAccess(this.catalog.sandboxNetworkSettings);
  }

  getSandboxNetworkSettings(): SandboxNetworkSettings {
    return structuredClone(this.catalog.sandboxNetworkSettings);
  }

  /**
   * Save the sandbox network policy and rotate the Permission Epoch of every
   * writable Session whose snapshot no longer matches. Rotation is what makes
   * the change take effect: the epoch id is part of the runner's persistent
   * kernel and shell reuse key, so sessions started under the old policy can
   * never serve an execution granted under the new one.
   */
  async replaceSandboxNetworkSettings(value: unknown): Promise<{
    rotatedSessionIds: string[];
    settings: SandboxNetworkSettings;
  }> {
    const settings = normalizeSandboxNetworkSettings(value);
    // Same guard the other policy surfaces use: reject a dangling reference at
    // save time rather than letting every later execution fail closed on it.
    this.assertProxyPolicyKnown(settings.egressProxyPolicy, "egressProxyPolicy");
    this.catalog.sandboxNetworkSettings = settings;
    const access = this.currentSandboxNetworkAccess();
    const rotatedSessionIds: string[] = [];
    for (const session of this.catalog.sessions) {
      if (session.archivedAt) continue;
      const current = this.getPermissionEpoch(session.permissionEpochId);
      if (current && epochSandboxNetworkAccess(current).revision === access.revision) continue;
      const epoch = createPermissionEpoch(
        session.id,
        "Sandbox network access policy changed",
        "Sandbox network access policy changed; persistent kernel and shell memory was lost",
        current?.executeGrantScope,
        access,
        epochDirectoryMounts(current ?? {}),
      );
      this.catalog.permissionEpochs.push(epoch);
      session.permissionEpochId = epoch.id;
      session.updatedAt = epoch.createdAt;
      rotatedSessionIds.push(session.id);
    }
    await this.saveCatalog();
    return { rotatedSessionIds, settings: this.getSandboxNetworkSettings() };
  }

  configurationInheritanceCandidate(sessionId: string, scope: ConfigurationScope, fields: readonly string[]) {
    const session = this.assertSessionWritable(sessionId), project = this.getProject(session.projectId)!;
    if (scope.kind === "global" || scope.kind === "project" && scope.id !== project.id || scope.kind === "session" && scope.id !== sessionId) throw new Error("Unsupported inherited settings scope");
    if (fields.some(field => !(INHERITABLE_CONFIGURATION_FIELDS as readonly string[]).includes(field))) throw new Error("Unsupported inherited setting");
    const current = scope.kind === "project" ? project.settingsOverrides : session.settingsOverrides;
    const next = structuredClone(current);
    for (const field of INHERITABLE_CONFIGURATION_FIELDS) {
      if (fields.includes(field)) delete next[field];
    }
    // Only remove requested overrides. Keep unrelated stored values, including
    // stale references that resolution already ignores.
    const layers: Array<{ overrides: RuntimeSettingsOverrides; source: "global" | "project" | "session" }> = [
      { overrides: this.catalog.globalSettings, source: "global" },
      { overrides: scope.kind === "project" ? next : project.settingsOverrides, source: "project" },
    ];
    if (scope.kind === "session") layers.push({ overrides: next, source: "session" });
    const resolved = this.resolveSettingsLayers(layers);
    return { before: structuredClone(current), next, effective: resolved.effective, sources: resolved.sources };
  }

  applyConfigurationInheritanceSync(sessionId: string, scope: ConfigurationScope, fields: readonly string[]): void {
    if (!this.getConfigurationDatabase().isTransaction) throw new Error("Inheritance configuration requires the shared transaction");
    const candidate = this.configurationInheritanceCandidate(sessionId, scope, fields), session = this.assertSessionWritable(sessionId);
    if (scope.kind === "project") {
      const project = this.getProject(scope.id);
      if (!project) throw new Error("Project not found");
      project.settingsOverrides = candidate.next;
      this.syncSessionCompatibilityForProject(scope.id);
    } else {
      session.settingsOverrides = candidate.next;
      this.syncSessionCompatibility(session);
    }
    session.updatedAt = new Date().toISOString();
  }

  /** Mutate the in-memory catalog inside the configuration transaction. The commit writes catalog_state. */
  applySystemConfigurationSync(capabilityId: ConfigurationCapabilityId, values: ScopedConfigurationValues): void {
    if (!this.getConfigurationDatabase().isTransaction) throw new Error("Configuration domain writes require the shared transaction");
    if (capabilityId === "timeouts.configure") this.catalog.timeoutSettings = normalizeTimeoutSettings({ ...this.getTimeoutSettings(), ...values });
    else if (capabilityId === "quotas.configure") this.catalog.quotaSettings = normalizeQuotaSettings({ ...this.getQuotaSettings(), ...values });
    else if (capabilityId === "idea_tree.configure") this.catalog.ideaTreeSettings = normalizeIdeaTreeSettings(values as Parameters<typeof normalizeIdeaTreeSettings>[0], this.getIdeaTreeSettings());
    else if (capabilityId === "environment.sources") this.catalog.environmentSourceSettings = normalizeEnvironmentSourceSettings({ ...this.getEnvironmentSourceSettings(), ...values });
    else throw new Error("Unsupported system configuration");
  }

  /** The same formal runtime settings and reviewer state as the settings pages, in the shared audit transaction. */
  applyP1ConfigurationSync(sessionId: string, capabilityId: ConfigurationCapabilityId, values: ScopedConfigurationValues, scope: ConfigurationScope): void {
    if (!this.getConfigurationDatabase().isTransaction) throw new Error("Configuration domain writes require the shared transaction");
    const session = this.assertSessionWritable(sessionId);
    const project = this.getProject(session.projectId)!;
    if (scope.kind === "global" || scope.kind === "project" && (capabilityId !== "skill.select" || scope.id !== project.id)
      || scope.kind === "session" && scope.id !== sessionId) throw new Error("Unsupported P1 scope");
    const current = scope.kind === "project" ? project.settingsOverrides : session.settingsOverrides;
    const patch: RuntimeSettingsOverrides = {};
    if (capabilityId === "skill.select") {
      if (values.skillSelectionMode !== undefined) patch.skillSelectionMode = values.skillSelectionMode as SkillSelectionMode;
      if (values.enabledSkillIds !== undefined) patch.enabledSkillIds = [...values.enabledSkillIds as string[]];
      if (values.enabledSkillLibraryIds !== undefined) {
        const libraries = this.configurationSkillLibrarySource();
        const effectiveLibraries = (scope.kind === "project" ? this.getProjectSettings(project.id) : this.getSessionSettings(sessionId)).effective.enabledSkillLibraries;
        patch.enabledSkillLibraries = (values.enabledSkillLibraryIds as string[]).map(id => {
          const library = libraries.find(item => item.id === id);
          if (!library?.headVersionId) throw new Error("SKILL_LIBRARY_UNAVAILABLE");
          // Pin exactly the approved head. Preserve other selected library properties.
          const previous = effectiveLibraries.find(item => item.libraryId === id);
          return previous ?? { libraryId: id, versionId: library.headVersionId };
        });
      }
    } else if (capabilityId === "thinking.configure") {
      const effective = this.getSessionSettings(sessionId).effective;
      const model = this.getModel(effective.modelId);
      if (!model) throw new Error("MODEL_NOT_SELECTED");
      const constrained = constrainCatalogThinking(model.model, values.thinkingMode as ModelThinkingMode | undefined,
        values.thinkingEffort as ModelThinkingEffort | undefined, model.facts);
      if (values.thinkingMode !== undefined) {
        if (constrained.mode !== values.thinkingMode) throw new Error("THINKING_MODE_UNSUPPORTED");
        patch.thinkingMode = constrained.mode;
      }
      if (values.thinkingEffort !== undefined) {
        if (constrained.effort !== values.thinkingEffort) throw new Error("THINKING_EFFORT_UNSUPPORTED");
        patch.thinkingEffort = constrained.effort;
      }
    } else if (capabilityId === "review.configure") {
      if (values.reviewModelId !== undefined) patch.reviewModelId = String(values.reviewModelId);
      if (values.semanticReviewEnabled !== undefined) patch.semanticReviewEnabled = values.semanticReviewEnabled as boolean;
      const reviewer = this.getSessionReviewerSpecialistSettings(sessionId);
      this.applySessionReviewerSpecialistSettingsSync(sessionId, {
        automaticReviewEnabled: values.automaticReviewEnabled ?? reviewer.automaticReviewEnabled,
        level: values.level ?? reviewer.level,
      });
    } else throw new Error("Unsupported P1 capability");
    const next = scope.kind === "session"
      ? this.normalizeSessionOverrides({ ...current, ...patch }, current)
      : this.normalizeSettings({ ...current, ...patch });
    if (scope.kind === "project") { project.settingsOverrides = next; this.syncSessionCompatibilityForProject(project.id); }
    else { session.settingsOverrides = next; this.syncSessionCompatibility(session); }
    session.updatedAt = new Date().toISOString();
  }

  private applySessionReviewerSpecialistSettingsSync(sessionId: string, value: unknown): void {
    if (!isRecord(value) || typeof value.automaticReviewEnabled !== "boolean") {
      throw new Error("Reviewer Specialist automatic review must be a boolean");
    }
    if (!isReviewerSpecialistLevel(value.level)) {
      throw new Error("Reviewer Specialist level must be quick or deep");
    }
    const session = this.assertSessionWritable(sessionId);
    session.reviewerAutomaticReviewEnabled = value.automaticReviewEnabled;
    session.reviewerSpecialistLevel = value.level;
    session.updatedAt = new Date().toISOString();
  }

  getTimeoutSettings(): SystemTimeoutSettings {
    return structuredClone(this.catalog.timeoutSettings);
  }

  getQuotaSettings(): SystemQuotaSettings {
    return structuredClone(this.catalog.quotaSettings);
  }

  getEnvironmentSourceSettings(): EnvironmentSourceSettings {
    return structuredClone(this.catalog.environmentSourceSettings);
  }

  getDefaultExternalEnvironmentId(): string | undefined {
    return this.catalog.defaultExternalEnvironmentId;
  }

  async setDefaultExternalEnvironmentId(environmentId: string | undefined): Promise<string | undefined> {
    if (environmentId) {
      const environment = this.catalog.environments.find((candidate) => candidate.id === environmentId);
      if (!environment || environment.kind !== "external") {
        throw new Error("Default environment must be an external environment");
      }
      if (environment.status !== undefined && environment.status !== "ready") {
        throw new Error(`Environment ${environmentId} is ${environment.status}`);
      }
    }
    this.catalog.defaultExternalEnvironmentId = environmentId;
    await this.saveCatalog();
    return environmentId;
  }

  async updateEnvironmentSourceSettings(
    input: UpdateEnvironmentSourceSettingsRequest,
  ): Promise<EnvironmentSourceSettings> {
    const next = normalizeEnvironmentSourceSettings({
      ...this.catalog.environmentSourceSettings,
      ...input,
    });
    this.catalog.environmentSourceSettings = next;
    await this.saveCatalog();
    return this.getEnvironmentSourceSettings();
  }

  getReviewerSpecialistSettings(): ReviewerSpecialistSettings {
    return {
      enabled: this.catalog.reviewerSpecialistEnabled,
      feedbackPolicy: this.catalog.reviewerSpecialistFeedbackPolicy,
    };
  }

  applyReviewerParticipationSync(enabled: boolean): void {
    if (!this.getConfigurationDatabase().isTransaction) throw new Error("Reviewer configuration requires the shared transaction");
    this.applyReviewerSpecialistSettingsSync({ enabled });
  }

  private applyReviewerSpecialistSettingsSync(value: unknown): void {
    if (!isRecord(value) || typeof value.enabled !== "boolean") {
      throw new Error("Reviewer Specialist enabled must be a boolean");
    }
    if (value.feedbackPolicy !== undefined) {
      if (!isReviewerFeedbackPolicy(value.feedbackPolicy)) {
        throw new Error("Reviewer Specialist feedback policy must be record, explain, suggest, or repair");
      }
      // Legacy persisted values stay readable, but new completed reviews are
      // always read-only `record`. Reject any attempt to change the field so
      // the stored metadata cannot advertise a behavior the runtime no longer has.
      if (value.feedbackPolicy !== this.catalog.reviewerSpecialistFeedbackPolicy) {
        throw new Error("Reviewer Specialist feedback policy is read-only; completed reviews always use record and the field cannot be changed");
      }
    }
    this.catalog.reviewerSpecialistEnabled = value.enabled;
    // Record that the user (or API) chose a value so the default-on migration
    // will not override an intentional opt-out on the next load.
    this.catalog.reviewerSpecialistDefaultOnMigrated = true;
  }

  async updateReviewerSpecialistSettings(value: unknown): Promise<ReviewerSpecialistSettings> {
    this.applyReviewerSpecialistSettingsSync(value);
    await this.saveCatalog();
    return this.getReviewerSpecialistSettings();
  }

  getSessionReviewerSpecialistSettings(sessionId: string): SessionReviewerSpecialistSettings {
    const session = this.getSession(sessionId);
    if (!session) throw new Error("Session not found");
    return {
      automaticReviewEnabled: session.reviewerAutomaticReviewEnabled,
      level: session.reviewerSpecialistLevel,
    };
  }

  async updateSessionReviewerSpecialistSettings(
    sessionId: string,
    value: unknown,
  ): Promise<SessionReviewerSpecialistSettings> {
    this.applySessionReviewerSpecialistSettingsSync(sessionId, value);
    await this.saveCatalog();
    return this.getSessionReviewerSpecialistSettings(sessionId);
  }



  getWebSettings(): WebSettingsDetails {
    if (!this.database) throw new Error("Catalog database is not initialized");
    const configured = new Set(
      (this.database.prepare("SELECT provider FROM web_provider_secrets").all() as Array<{ provider: string }>)
        .map((row) => row.provider),
    );
    return {
      ...structuredClone(this.catalog.webSettings),
      providers: WEB_KEY_PROVIDERS.map((provider) => ({
        hasApiKey: configured.has(provider),
        provider,
      })),
    };
  }

  getWebProviderApiKey(provider: WebKeyProvider): string | undefined {
    if (!this.database) return undefined;
    const row = this.database.prepare("SELECT encrypted_token FROM web_provider_secrets WHERE provider = ?")
      .get(provider) as { encrypted_token: string } | undefined;
    return row ? this.decryptModelApiToken(`web:${provider}`, row.encrypted_token) : undefined;
  }

  /** Uses the formal Web settings/key writer in the shared audit transaction. */
  applyWebCredentialConfigurationSync(provider: WebKeyProvider, value: string | null): void {
    if (!this.getConfigurationDatabase().isTransaction) throw new Error("Web credential configuration requires the shared transaction");
    if (!WEB_KEY_PROVIDERS.includes(provider)) throw new Error("Unknown Web provider");
    this.applyWebSettingsSync({ providerApiKeys: { [provider]: value } });
  }

  configurationWebProxyPolicies(): string[] {
    return ["inherit", "none", ...this.catalog.proxyServers.map(server => `proxy:${server.id}`)];
  }

  /** Non-credential Web edits use the same formal normalizer and shared audit transaction. */
  applyWebConfigurationSync(input: Omit<UpdateWebSettingsRequest, "providerApiKeys">): void {
    if (!this.getConfigurationDatabase().isTransaction) throw new Error("Configuration domain writes require the shared transaction");
    this.applyWebSettingsSync(input);
  }

  private applyWebSettingsSync(input: UpdateWebSettingsRequest): void {
    const { providerApiKeys, ...settingsInput } = input;
    const nextSettings = normalizeWebSettings({ ...this.catalog.webSettings, ...settingsInput });
    this.assertProxyPolicyKnown(nextSettings.proxyPolicy, "proxyPolicy");
    const normalizedApiKeys = new Map<WebKeyProvider, string | null>();
    if (providerApiKeys) {
      for (const provider of WEB_KEY_PROVIDERS) {
        if (!(provider in providerApiKeys)) continue;
        const value = providerApiKeys[provider];
        normalizedApiKeys.set(provider, value === null ? null : normalizeApiToken(value) ?? null);
      }
    }
    if (normalizedApiKeys.size && !this.database) throw new Error("Catalog database is not initialized");
    this.catalog.webSettings = nextSettings;
    for (const [provider, value] of normalizedApiKeys) {
      if (value === null) {
        this.database!.prepare("DELETE FROM web_provider_secrets WHERE provider = ?").run(provider);
      } else {
        const encrypted = this.encryptModelApiToken(`web:${provider}`, value);
        this.database!.prepare(
          "INSERT INTO web_provider_secrets (provider, encrypted_token) VALUES (?, ?) ON CONFLICT(provider) DO UPDATE SET encrypted_token = excluded.encrypted_token",
        ).run(provider, encrypted);
      }
    }
  }

  async updateWebSettings(input: UpdateWebSettingsRequest): Promise<WebSettingsDetails> {
    await this.ensureSecretKey(); // [W34-①] applyWebSettingsSync may write provider ciphertext
    this.applyWebSettingsSync(input);
    await this.saveCatalog();
    return this.getWebSettings();
  }

  // --- GitHub access for sandboxed shell commands (Issue #2460) ---

  private static readonly GITHUB_SANDBOX_SECRET_CONTEXT = "github:sandbox-readonly";

  getGithubAccessSettings(): GithubAccessSettings {
    if (!this.database) throw new Error("Catalog database is not initialized");
    const row = this.database.prepare("SELECT updated_at FROM github_sandbox_secret WHERE id = 1")
      .get() as { updated_at: string } | undefined;
    return row ? { tokenConfigured: true, updatedAt: row.updated_at } : { tokenConfigured: false };
  }

  /**
   * Store, replace or remove the repository-scoped read-only GitHub token.
   *
   * Only `token` is accepted. The value is encrypted with the same master key
   * and AES-256-GCM helper as the other stored credentials, under a dedicated
   * authenticated context so a ciphertext copied from another table cannot
   * decrypt here. `changed` is false when the submitted token equals the one
   * already stored, so a repeated save does not tear down persistent shells.
   */
  async updateGithubAccessSettings(value: unknown): Promise<UpdateGithubAccessSettingsResult> {
    if (!this.database) throw new Error("Catalog database is not initialized");
    const next = normalizeGithubAccessUpdate(value);
    // Decide removal by whether a row exists, not by the decrypted value: an
    // unreadable stored ciphertext (for example a data directory copied from
    // another machine) must not block replacing or removing it.
    const hasStoredRow = this.getGithubAccessSettings().tokenConfigured;
    const current = await this.getGithubSandboxToken().catch(() => undefined);
    if (next === null && !hasStoredRow) {
      return { ...this.getGithubAccessSettings(), changed: false };
    }
    if (next !== null && current === next) {
      return { ...this.getGithubAccessSettings(), changed: false };
    }
    if (next === null) {
      this.database.prepare("DELETE FROM github_sandbox_secret WHERE id = 1").run();
    } else {
      await this.ensureSecretKey();
      const encrypted = encryptSecretValue(this.secretKey!, SessionStore.GITHUB_SANDBOX_SECRET_CONTEXT, next);
      this.database.prepare(
        "INSERT INTO github_sandbox_secret (id, encrypted_token, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET encrypted_token = excluded.encrypted_token, updated_at = excluded.updated_at",
      ).run(encrypted, new Date().toISOString());
    }
    return { ...this.getGithubAccessSettings(), changed: true };
  }

  /**
   * The decrypted read-only GitHub token for local Runner shell execution
   * assembly. Never expose this through an HTTP route. Returns undefined when
   * no token is stored or the stored ciphertext cannot be decrypted (for
   * example a data directory copied from another machine): a broken credential
   * must not fail every shell execution, it only means `gh` has no token.
   */
  async getGithubSandboxToken(): Promise<string | undefined> {
    if (!this.database) return undefined;
    const row = this.database.prepare("SELECT encrypted_token FROM github_sandbox_secret WHERE id = 1")
      .get() as { encrypted_token: string } | undefined;
    if (!row) return undefined;
    // Resolve the master key only when a stored token actually exists, so a
    // data dir with no GitHub token keeps the [W34-①] lazy key behaviour.
    await this.ensureSecretKey();
    try {
      return decryptSecretValue(this.secretKey!, SessionStore.GITHUB_SANDBOX_SECRET_CONTEXT, row.encrypted_token);
    } catch (error) {
      apiLog.warn("github_sandbox_token_unreadable", { errorMessage: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }

  // --- Global proxy registry (the configuration side of the network base) ---

  private getProxyServer(serverId: string): ProxyServer | undefined {
    return this.catalog.proxyServers.find((server) => server.id === serverId);
  }

  /** Reject policies that point at a proxy server missing from the registry. */
  private assertProxyPolicyKnown(policy: ProxyPolicy, field: string): void {
    if (!policy.startsWith("proxy:")) return;
    const serverId = policy.slice("proxy:".length);
    if (!this.getProxyServer(serverId)) {
      throw new SessionStoreHttpError(`${field} references an unknown proxy server`, 400);
    }
  }

  private proxyRegistryView(): ProxyRegistryView {
    return {
      defaultPolicy: this.catalog.proxyDefaultPolicy,
      getServerKind: (serverId) => this.getProxyServer(serverId)?.kind,
      getServerUrl: (serverId) => this.getProxyServerUrl(serverId),
    };
  }

  /** Resolve a module policy (undefined behaves like "inherit") into the
   *  transport-agnostic instruction consumed by outbound callers. */
  resolveProxy(policy?: ProxyPolicy): ResolvedProxy {
    const resolved = resolveProxyPolicy(policy, this.proxyRegistryView());
    return this.catalog.proxyNoProxy !== undefined ? { ...resolved, noProxy: this.catalog.proxyNoProxy } : resolved;
  }

  /** An outbound request can be the first consumer of the saved proxy after startup. */
  async resolveDefaultProxy(): Promise<ResolvedProxy> {
    const policy = this.catalog.proxyDefaultPolicy;
    if (policy.startsWith("proxy:") && this.getProxyServer(policy.slice("proxy:".length))?.kind === "custom_url") {
      await this.ensureSecretKey();
    }
    return this.resolveProxy("inherit");
  }

  /**
   * The outbound route the egress gateway should use for one execution, taken
   * from the policy that execution's Permission Epoch snapshotted rather than
   * from the current settings — the epoch is what was granted.
   *
   * Returns `undefined` for a sandbox with no network, so an unrelated proxy
   * misconfiguration cannot fail an execution that never dials out. Both
   * `domain-allowlist` and `open` route through the gateway, so both carry an
   * outbound route. The result is resolved per execution and never written into
   * the epoch: a custom proxy URL is stored encrypted and must not reach the
   * persisted catalog.
   */
  resolveSandboxEgressProxy(epoch: PermissionEpoch): ResolvedProxy | undefined {
    const access = epochSandboxNetworkAccess(epoch);
    if (access.mode === "none") return undefined;
    return this.resolveProxy(access.egressProxyPolicy);
  }

  /** Construct the authenticated settings projection without ever attaching a
   *  decrypted URL to the persisted catalog object. */
  private proxyServerSettingsView(
    server: ProxyServer,
    environment?: ProxyServer["environment"],
  ): ProxyServer {
    const view: ProxyServer = {
      createdAt: server.createdAt,
      hasUrl: server.hasUrl,
      id: server.id,
      kind: server.kind,
      name: server.name,
      updatedAt: server.updatedAt,
    };
    if (server.kind === "custom_url") {
      const url = this.getProxyServerUrl(server.id);
      if (url) view.url = url;
    }
    if (server.kind === "environment" && environment) view.environment = environment;
    return view;
  }

  getProxySettings(): ProxySettingsDetails {
    const environment = proxyEnvironmentDetails(resolveProxyEnvironment());
    return {
      defaultPolicy: this.catalog.proxyDefaultPolicy,
      ...(this.catalog.proxyNoProxy !== undefined ? { noProxy: this.catalog.proxyNoProxy } : {}),
      servers: this.catalog.proxyServers
        .map((server) => this.proxyServerSettingsView(server, environment))
        .toSorted((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id)),
    };
  }

  /** Decrypt the stored URL of a custom_url entry (server-internal only). */
  getProxyServerUrl(serverId: string): string | undefined {
    if (!this.database) return undefined;
    const row = this.database.prepare("SELECT encrypted_url FROM proxy_server_secrets WHERE server_id = ?")
      .get(serverId) as { encrypted_url: string } | undefined;
    return row ? this.decryptModelApiToken(`proxy:${serverId}`, row.encrypted_url) : undefined;
  }

  async updateProxySettings(input: UpdateProxySettingsRequest): Promise<ProxySettingsDetails> {
    const defaultPolicy = normalizeProxyDefaultPolicy(isRecord(input) ? input.defaultPolicy : undefined);
    this.assertProxyPolicyKnown(defaultPolicy, "defaultPolicy");
    const noProxyInput = isRecord(input) ? input.noProxy : undefined;
    if (noProxyInput !== undefined) {
      if (typeof noProxyInput !== "string" || noProxyInput.length > 4000 || /[\r\n]/.test(noProxyInput)) throw new Error("Invalid proxy bypass list");
      // An emptied field stores nothing rather than "", so the process's own
      // NO_PROXY applies again instead of being overridden by an empty list.
      const noProxy = noProxyInput.trim();
      if (noProxy) this.catalog.proxyNoProxy = noProxy;
      else delete this.catalog.proxyNoProxy;
    }
    this.catalog.proxyDefaultPolicy = defaultPolicy;
    await this.saveCatalog();
    return this.getProxySettings();
  }

  /** Metadata only: never reads proxy environment values or decrypts a URL. */
  configurationProxyResources(): ProxyServer[] {
    return this.catalog.proxyServers.map(({ id, name, kind, hasUrl, createdAt, updatedAt }) => ({ id, name, kind, hasUrl, createdAt, updatedAt }));
  }

  renameProxyResourceConfigurationSync(serverId: string, name: string): void {
    if (!this.getConfigurationDatabase().isTransaction) throw new Error("Proxy configuration requires the shared transaction");
    this.updateProxyServerSync(serverId, { name });
  }

  private createProxyServerSync(input: CreateProxyServerRequest): ProxyServer {
    if (!PROXY_SERVER_KINDS.has(input.kind)) {
      throw new Error("Proxy server kind must be custom_url, environment, or system");
    }
    const name = requiredLabel(input.name, "Proxy server name");
    if (this.catalog.proxyServers.length >= 50) throw new Error("At most 50 proxy servers can be configured");
    if (!this.database) throw new Error("Catalog database is not initialized");
    const id = randomUUID();
    let hasUrl = false;
    if (input.kind === "custom_url") {
      if (typeof input.url !== "string") throw new Error("A custom_url proxy server must include a proxy URL");
      const url = normalizeProxyUrl(input.url);
      this.database.prepare(
        "INSERT INTO proxy_server_secrets (server_id, encrypted_url) VALUES (?, ?) ON CONFLICT(server_id) DO UPDATE SET encrypted_url = excluded.encrypted_url",
      ).run(id, this.encryptModelApiToken(`proxy:${id}`, url));
      hasUrl = true;
    } else if (input.url !== undefined) {
      // "must" keeps this a classified client error (400) instead of a
      // generic 500 when any other API client sends a url with the kind.
      throw new Error("A proxy URL is only valid for custom_url proxy servers; other kinds must not send one");
    }
    const now = new Date().toISOString();
    const server: ProxyServer = { createdAt: now, hasUrl, id, kind: input.kind, name, updatedAt: now };
    this.catalog.proxyServers.push(server);
    return server;
  }

  async createProxyServer(input: CreateProxyServerRequest): Promise<ProxyServer> {
    await this.ensureSecretKey(); // [W34-①] createProxyServerSync may write proxy ciphertext
    const server = this.createProxyServerSync(input);
    await this.saveCatalog();
    return this.proxyServerSettingsView(server);
  }

  private updateProxyServerSync(serverId: string, input: UpdateProxyServerRequest): ProxyServer {
    const server = this.getProxyServer(serverId);
    if (!server) throw new Error("Proxy server not found");
    // Validate the complete request before mutating catalog state so a mixed
    // valid/invalid update cannot partially rename an in-memory record.
    const nextName = input.name === undefined ? server.name : requiredLabel(input.name, "Proxy server name");
    const nextKind = input.kind ?? server.kind;
    if (!PROXY_SERVER_KINDS.has(nextKind)) {
      throw new Error("Proxy server kind must be custom_url, environment, or system");
    }
    if (nextKind === "custom_url" && server.kind !== "custom_url" && input.url === undefined) {
      throw new Error("Changing to custom_url must provide a proxy URL");
    }
    const nextUrl = input.url === undefined ? undefined : normalizeProxyUrl(input.url);
    if (input.url !== undefined) {
      if (nextKind !== "custom_url") throw new Error("A proxy URL is only valid for custom_url proxy servers; other kinds must not send one");
      if (!this.database) throw new Error("Catalog database is not initialized");
      this.database.prepare(
        "INSERT INTO proxy_server_secrets (server_id, encrypted_url) VALUES (?, ?) ON CONFLICT(server_id) DO UPDATE SET encrypted_url = excluded.encrypted_url",
      ).run(serverId, this.encryptModelApiToken(`proxy:${serverId}`, nextUrl!));
      server.hasUrl = true;
    }
    if (server.kind === "custom_url" && nextKind !== "custom_url") {
      this.database?.prepare("DELETE FROM proxy_server_secrets WHERE server_id = ?").run(serverId);
      server.hasUrl = false;
    }
    server.name = nextName;
    server.kind = nextKind;
    server.updatedAt = new Date().toISOString();
    return server;
  }

  async updateProxyServer(serverId: string, input: UpdateProxyServerRequest): Promise<ProxyServer> {
    await this.ensureSecretKey(); // [W34-①] updateProxyServerSync may write proxy ciphertext
    const server = this.updateProxyServerSync(serverId, input);
    await this.saveCatalog();
    return this.proxyServerSettingsView(server);
  }

  private deleteProxyServerSync(serverId: string): void {
    const server = this.getProxyServer(serverId);
    if (!server) throw new Error("Proxy server not found");
    const policy: ProxyPolicy = `proxy:${serverId}`;
    const references: string[] = [];
    if (this.catalog.proxyDefaultPolicy === policy) references.push("the global default proxy");
    if (this.catalog.webSettings.proxyPolicy === policy) references.push("web settings");
    if (this.catalog.sandboxNetworkSettings.egressProxyPolicy === policy) {
      references.push("sandbox network access");
    }
    for (const model of this.catalog.models) {
      if (model.proxyPolicy === policy) references.push(`model "${model.name}"`);
    }
    for (const provider of this.catalog.providers) {
      if (provider.proxyPolicy === policy) references.push(`provider "${provider.name}"`);
    }
    for (const [mcpServerId, mcpPolicy] of Object.entries(this.catalog.mcpProxyPolicies)) {
      if (mcpPolicy === policy) references.push(`MCP server "${mcpServerId}"`);
    }
    if (references.length) {
      throw new ConfigurationError("PROXY_RESOURCE_IN_USE", `Proxy server is referenced by ${references.join(", ")} and cannot be deleted`, 409);
    }
    this.database?.prepare("DELETE FROM proxy_server_secrets WHERE server_id = ?").run(serverId);
    this.catalog.proxyServers = this.catalog.proxyServers.filter((entry) => entry.id !== serverId);
  }

  async deleteProxyServer(serverId: string): Promise<void> {
    this.deleteProxyServerSync(serverId);
    await this.saveCatalog();
  }

  getMcpProxyPolicies(): McpProxyPolicies {
    return structuredClone(this.catalog.mcpProxyPolicies);
  }

  /** Effective policy for one MCP server; unlisted servers inherit. */
  mcpProxyPolicy(serverId: string): ProxyPolicy {
    return this.catalog.mcpProxyPolicies[serverId] ?? "inherit";
  }

  private applyMcpProxyPoliciesSync(input: UpdateMcpProxyPoliciesRequest): McpProxyPolicies {
    const policies = normalizeMcpProxyPolicies(isRecord(input) ? input.policies : undefined);
    for (const [serverId, policy] of Object.entries(policies)) {
      this.assertProxyPolicyKnown(policy, `policies.${serverId}`);
    }
    this.catalog.mcpProxyPolicies = policies;
    return this.getMcpProxyPolicies();
  }

  async updateMcpProxyPolicies(input: UpdateMcpProxyPoliciesRequest): Promise<McpProxyPolicies> {
    const policies = this.applyMcpProxyPoliciesSync(input);
    await this.saveCatalog();
    return policies;
  }

  async replaceTimeoutSettings(value: unknown): Promise<SystemTimeoutSettings> {
    this.catalog.timeoutSettings = normalizeTimeoutSettings(value);
    await this.saveCatalog();
    return this.getTimeoutSettings();
  }

  async replaceQuotaSettings(value: unknown): Promise<SystemQuotaSettings> {
    this.catalog.quotaSettings = normalizeQuotaSettings(value);
    await this.saveCatalog();
    return this.getQuotaSettings();
  }

  /** Memory-graph settings without the live sidecar health — the HTTP layer
   *  merges `memoryGraphStatus` (it owns the client). The password is never
   *  returned; only whether one is stored. */
  getMemoryGraphSettings(): Omit<MemoryGraphSettingsDetails, "memoryGraphStatus"> {
    return {
      ...structuredClone(this.catalog.memoryGraphSettings),
      hasNeo4jPassword: Boolean(this.database?.prepare("SELECT 1 FROM memory_graph_secret WHERE id = 1").get()),
    };
  }

  /** Decrypt the stored Neo4j password (undefined when none is stored). Used
   *  by the HTTP layer to push to the sidecar on startup, on password PUT,
   *  and for the GET-time self-heal re-push. */
  getMemoryGraphNeo4jPassword(): string | undefined {
    if (!this.database) return undefined;
    const row = this.database.prepare("SELECT encrypted_password FROM memory_graph_secret WHERE id = 1")
      .get() as { encrypted_password: string } | undefined;
    return row ? this.decryptModelApiToken("memory-graph:neo4j", row.encrypted_password) : undefined;
  }

  /** Only the local gate is exposed to conversational configuration; never project a destination or decrypt a credential. */
  configurationMemoryGraph(): { enabled: boolean; backend: "local" | "neo4j" } {
    const { enabled, backend } = this.catalog.memoryGraphSettings;
    return { enabled, backend };
  }

  applyMemoryGraphParticipationSync(enabled: boolean): void {
    if (!this.getConfigurationDatabase().isTransaction) throw new Error("Memory configuration requires the shared transaction");
    if (typeof enabled !== "boolean") throw new Error("Memory enabled must be a boolean");
    if (this.catalog.memoryGraphSettings.backend !== "local") throw new Error("Conversational memory configuration supports only the local backend");
    this.catalog.memoryGraphSettings = { ...this.catalog.memoryGraphSettings, enabled };
  }

  async updateMemoryGraphSettings(input: UpdateMemoryGraphSettingsRequest): Promise<Omit<MemoryGraphSettingsDetails, "memoryGraphStatus">> {
    await this.ensureSecretKey(); // [W34-①] the neo4j password write below encrypts with the key
    const { neo4jPassword, ...settingsInput } = input;
    // 2B: fields are independent — only the keys present in the payload move.
    // Overlay provided fields on the current settings, then normalize. The
    // normalizer receives the full payload (minus the write-only password) so
    // it can reject unknown keys; known-but-absent fields fall back to the
    // current stored value via normalizeMemoryGraphSettings's own defaults.
    const merged: Record<string, unknown> = { ...this.catalog.memoryGraphSettings };
    for (const [key, value] of Object.entries(settingsInput)) {
      if (hasOwn(settingsInput, key)) merged[key] = value;
    }
    const next = normalizeMemoryGraphSettings(merged);
    if (neo4jPassword !== undefined) {
      if (!this.database) throw new Error("Catalog database is not initialized");
      if (neo4jPassword === null) {
        this.database!.prepare("DELETE FROM memory_graph_secret WHERE id = 1").run();
      } else {
        const trimmed = neo4jPassword.trim();
        if (!trimmed) throw new Error("The Neo4j password cannot be empty");
        if (trimmed.length > 16_384) throw new Error("The Neo4j password is too long");
        const encrypted = this.encryptModelApiToken("memory-graph:neo4j", trimmed);
        this.database!.prepare(
          "INSERT INTO memory_graph_secret (id, encrypted_password) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET encrypted_password = excluded.encrypted_password",
        ).run(encrypted);
      }
    }
    this.catalog.memoryGraphSettings = next;
    await this.saveCatalog();
    return this.getMemoryGraphSettings();
  }

  /** The Idea Tree parameters a Session runs with: the global settings with
   *  that Session's own overrides applied field by field. No override means the
   *  global value unchanged, which is what every Session had before this. A
   *  research created in this Session reads this — see `createIdeaResearchClient`. */
  resolveIdeaTreeSettings(sessionId: string): IdeaTreeSettings {
    const override = this.resolveRuntimeSettings(sessionId).effective.ideaTreeOverride;
    const global = this.getIdeaTreeSettings();
    return override ? { ...global, ...structuredClone(override) } : global;
  }

  /** Idea Tree system settings: the deployment-wide values. Persisted in the
   *  catalog JSON (the settings table) and filled from `DEFAULT_IDEA_TREE_SETTINGS`
   *  for any missing field. A Session may override them; `resolveIdeaTreeSettings`
   *  is what a research reads. */
  getIdeaTreeSettings(): IdeaTreeSettings {
    return structuredClone(this.catalog.ideaTreeSettings);
  }

  /** Idea Tree settings as returned to the UI. Currently identical to the
   *  stored settings (no live status to merge, unlike the memory-graph
   *  view), but exposed as `IdeaTreeSettingsDetails` so the HTTP layer can
   *  return the documented view shape without the store leaking its internal
   *  type. */
  getIdeaTreeSettingsDetails(): IdeaTreeSettingsDetails {
    return structuredClone(this.catalog.ideaTreeSettings);
  }

  /** Persist an Idea Tree settings update. Each field is independent — only
   *  the keys present in the payload move. The normalizer validates numeric
   *  ranges and rejects template-owned fields. */
  async updateIdeaTreeSettings(input: UpdateIdeaTreeSettingsRequest): Promise<IdeaTreeSettings> {
    const next = normalizeIdeaTreeSettings(input, this.catalog.ideaTreeSettings);
    this.catalog.ideaTreeSettings = next;
    await this.saveCatalog();
    return this.getIdeaTreeSettings();
  }

  getProjectSettings(projectId: string): RuntimeSettingsDetails {
    const project = this.getProject(projectId);
    if (!project) throw new Error("Project not found");
    return {
      overrides: structuredClone(project.settingsOverrides),
      ...((project.settingsOverrides.plugins || this.catalog.globalSettings.plugins) ?
        { inheritedPlugins: structuredClone(this.catalog.globalSettings.plugins ?? {}) } : {}),
      ...this.resolveSettingsLayers(this.projectSettingsLayers(project)),
    };
  }

  getSessionSettings(sessionId: string): RuntimeSettingsDetails {
    const session = this.getSession(sessionId);
    if (!session) throw new Error("Session not found");
    const project = this.getProject(session.projectId);
    if (!project) throw new Error("Project not found");
    return {
      overrides: structuredClone(session.settingsOverrides),
      ...((session.settingsOverrides.plugins || project.settingsOverrides.plugins || this.catalog.globalSettings.plugins) ?
        { inheritedPlugins: mergePluginSettings(this.catalog.globalSettings.plugins, project.settingsOverrides.plugins) } : {}),
      ...this.resolveRuntimeSettings(sessionId),
    };
  }

  /** What the Session's next Run can be asked to think at: the controls of its effective model. */
  getSessionThinkingControls(sessionId: string): SessionThinkingControls {
    const model = this.getModel(this.resolveRuntimeSettings(sessionId).effective.modelId);
    const { efforts, modes, supported } = modelThinkingControls(model, this.listProviders());
    return { efforts, modes, supported, ...(model ? { modelId: model.id, modelName: model.name } : {}) };
  }

  resolveRuntimeSettings(sessionId: string): ResolvedRuntimeSettings {
    const session = this.getSession(sessionId);
    if (!session) throw new Error("Session not found");
    const project = this.getProject(session.projectId);
    if (!project) throw new Error("Project not found");
    return this.resolveSettingsLayers([
      ...this.projectSettingsLayers(project),
      { overrides: session.settingsOverrides, source: "session" },
    ]);
  }

  /** Serialize inherited settings before reading or mutating the shared catalog. */
  private withSettingsMutation<T>(mutate: () => Promise<T>): Promise<T> {
    // [W34-①] Every settings-surface mutation may write ciphertext
    // (setModelApiToken / setProviderApiToken / provider web keys / proxy
    // URLs run inside the synchronous mutate body, where an await is
    // forbidden). Resolve the key BEFORE the mutation enters the queue —
    // memoized, so this is free after the first call. Direct callers that
    // already await ensureSecretKey() hit the memo here.
    const result = this.settingsMutationQueue
      .then(() => this.ensureSecretKey())
      .then(mutate);
    // A rejected CAS or validation must not prevent subsequent settings writes.
    this.settingsMutationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  listConnectorConfigurationRequests(sessionId: string): ConnectorConfigurationRequest[] {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    if (!this.database) throw new Error("Catalog database is not initialized");
    const rows = this.database.prepare("SELECT record_json FROM connector_configuration_requests WHERE session_id = ? ORDER BY rowid DESC")
      .all(sessionId) as Array<{ record_json: string }>;
    return rows.map((row) => JSON.parse(row.record_json) as ConnectorConfigurationRequest);
  }

  getConnectorConfigurationRequest(sessionId: string, requestId: string): ConnectorConfigurationRequest | undefined {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    if (!this.database) throw new Error("Catalog database is not initialized");
    const row = this.database.prepare("SELECT record_json FROM connector_configuration_requests WHERE id = ? AND session_id = ?")
      .get(requestId, sessionId) as { record_json: string } | undefined;
    return row ? JSON.parse(row.record_json) as ConnectorConfigurationRequest : undefined;
  }

  /** V2 uses the existing request solely to bind the Native checkpoint and scheduler. */
  resolveConnectorConfigurationCompanionSync(sessionId: string, requestId: string, state: "applied" | "dismissed" | "stale", source: "user" | "auto" = "user"): void {
    const database = this.getConfigurationDatabase();
    if (!database.isTransaction) throw new Error("Configuration companion changes require a transaction");
    const request = this.getConnectorConfigurationRequest(sessionId, requestId);
    if (!request || request.state === state) return;
    if (request.state !== "awaiting_confirmation") throw new Error("Configuration companion already resolved");
    request.state = state; request.decisionSource = source; request.updatedAt = new Date().toISOString();
    delete request.autoApplyAt;
    database.prepare("UPDATE connector_configuration_requests SET state=?,record_json=? WHERE id=? AND session_id=?")
      .run(state, JSON.stringify(request), requestId, sessionId);
  }

  withdrawConnectorAutoApply(sessionId: string, requestId: string): void {
    const request = this.getConnectorConfigurationRequest(sessionId, requestId);
    if (!request || request.state !== "awaiting_confirmation" || !request.autoApplyAt || !this.database) return;
    delete request.autoApplyAt;
    request.updatedAt = new Date().toISOString();
    this.database.prepare("UPDATE connector_configuration_requests SET record_json = ? WHERE id = ? AND state = 'awaiting_confirmation'")
      .run(JSON.stringify(request), request.id);
  }

  listDueConnectorConfigurationRequests(nowIso: string, limit = 100): ConnectorConfigurationRequest[] {
    if (!this.database) return [];
    return (this.database.prepare("SELECT record_json FROM connector_configuration_requests WHERE state='awaiting_confirmation' AND json_extract(record_json,'$.autoApplyAt') IS NOT NULL AND COALESCE(next_check_at,json_extract(record_json,'$.autoApplyAt'))<=? ORDER BY COALESCE(next_check_at,json_extract(record_json,'$.autoApplyAt')),id LIMIT ?")
      .all(nowIso, Math.max(1, Math.min(limit, 100))) as Array<{ record_json: string }>).map(row => JSON.parse(row.record_json) as ConnectorConfigurationRequest);
  }

  deferConnectorConfigurationAutoApply(requestId: string, nextCheckAtIso: string): void {
    this.database?.prepare("UPDATE connector_configuration_requests SET next_check_at=? WHERE id=? AND state='awaiting_confirmation'").run(nextCheckAtIso, requestId);
  }

  invalidateConnectorConfigurationRequestsForStop(sessionId: string, runId?: string): void {
    if (!this.database || !this.getSession(sessionId)) return;
    for (const request of this.listConnectorConfigurationRequests(sessionId)) {
      if (request.state !== "awaiting_confirmation" || request.runId.startsWith("user-request:")) continue;
      if (runId && request.runId !== runId) continue;
      request.state = "stale";
      delete request.autoApplyAt;
      request.updatedAt = new Date().toISOString();
      this.database.prepare("UPDATE connector_configuration_requests SET state = ?, record_json = ? WHERE id = ? AND state = 'awaiting_confirmation'")
        .run(request.state, JSON.stringify(request), request.id);
    }
  }

  proposeConnectorConfiguration(input: {
    sessionId: string; runId: string; connectorId: string; connectorName: string; reason: string;
    /** Trusted v3 framework: its needKey guard decides whether a resolved need may be evaluated again. */
    configurationProtocolVersion?: 3;
  }): ConnectorConfigurationRequest {
    const session = this.assertSessionWritable(input.sessionId);
    if (!this.database) throw new Error("Catalog database is not initialized");
    if (!this.connectorIds.has(input.connectorId)) throw new Error("Connector is not installed");
    const currentIds = this.getSessionSettings(session.id).effective.enabledConnectorIds;
    if (currentIds.includes(input.connectorId)) throw new Error("Connector is already enabled in this Session");
    const pending = this.database.prepare("SELECT record_json FROM connector_configuration_requests WHERE session_id = ? AND connector_id = ? AND state = 'awaiting_confirmation' ORDER BY rowid DESC LIMIT 1")
      .get(session.id, input.connectorId) as { record_json: string } | undefined;
    if (pending) {
      const proposal = JSON.parse(pending.record_json) as ConnectorConfigurationRequest;
      if (JSON.stringify(proposal.baselineConnectorIds) === JSON.stringify(currentIds)
        && (input.configurationProtocolVersion !== 3 || proposal.runId === input.runId)
        && (proposal.stopGeneration === undefined || proposal.stopGeneration === this.notifications.generation(session.id))) return proposal;
    }
    if (!input.runId.startsWith("user-request:")) {
      const other = this.database.prepare("SELECT id FROM connector_configuration_requests WHERE session_id = ? AND run_id = ? AND state = 'awaiting_confirmation' AND connector_id <> ? LIMIT 1")
        .get(session.id, input.runId, input.connectorId);
      if (other) throw new Error("A connector configuration request is already pending for this run");
    }
    const existing = this.database.prepare("SELECT record_json FROM connector_configuration_requests WHERE session_id = ? AND run_id = ? AND connector_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(session.id, input.runId, input.connectorId) as { record_json: string } | undefined;
    if (existing) {
      const prior = JSON.parse(existing.record_json) as ConnectorConfigurationRequest;
      if (input.configurationProtocolVersion !== 3 || prior.state === "awaiting_confirmation") return prior;
    }
    const now = new Date().toISOString();
    const proposal: ConnectorConfigurationRequest = {
      id: randomUUID(), sessionId: session.id, projectId: session.projectId, runId: input.runId,
      connectorId: input.connectorId, connectorName: input.connectorName.slice(0, 100),
      reason: input.reason.trim().slice(0, 500), baselineConnectorIds: [...currentIds],
      state: "awaiting_confirmation", createdAt: now, updatedAt: now,
      stopGeneration: this.notifications.generation(session.id),
      ...(session.autoApplyLowRiskConfiguration && isAutoApplicableConnector(input.connectorId)
        ? { autoApplyAt: new Date(Date.now() + 30_000).toISOString() } : {}),
    };
    this.database.prepare("INSERT INTO connector_configuration_requests(id,session_id,run_id,connector_id,state,record_json) VALUES(?,?,?,?,?,?)")
      .run(proposal.id, proposal.sessionId, proposal.runId, proposal.connectorId, proposal.state, JSON.stringify(proposal));
    return proposal;
  }

  async decideConnectorConfiguration(input: {
    sessionId: string; requestId: string; decision: "apply" | "dismiss";
    source?: "user" | "auto"; assertReady?: (connectorId: string) => void;
  }): Promise<ConnectorConfigurationRequest> {
    return this.withSettingsMutation(async () => {
      await this.saveQueue;
      const session = this.assertSessionWritable(input.sessionId);
      if (!this.database) throw new Error("Catalog database is not initialized");
      const row = this.database.prepare("SELECT record_json FROM connector_configuration_requests WHERE id = ? AND session_id = ?")
        .get(input.requestId, session.id) as { record_json: string } | undefined;
      if (!row) throw new Error("Connector configuration request not found");
      const proposal = JSON.parse(row.record_json) as ConnectorConfigurationRequest;
      if (proposal.state !== "awaiting_confirmation") return proposal;
      if (!proposal.runId.startsWith("user-request:")) {
        const source = await this.getSessionRun(session.id, proposal.runId);
        if (!source || (!(["completed", "interrupted"].includes(source.status))
          && !(source.status === "blocked" && source.configurationWait && source.configurationCheckpoint?.requestId === proposal.id))
          || !this.notifications.canWake(session.id)
          || (proposal.stopGeneration !== undefined && proposal.stopGeneration !== this.notifications.generation(session.id))) {
          throw new SessionStoreHttpError("The source task was stopped or is not ready for configuration", 409);
        }
      }
      if (input.source === "auto" && (input.decision !== "apply"
        || !session.autoApplyLowRiskConfiguration || !isAutoApplicableConnector(proposal.connectorId)
        || !proposal.autoApplyAt || Date.parse(proposal.autoApplyAt) > Date.now())) {
        throw new SessionStoreHttpError("Automatic configuration is not authorized or not due", 409);
      }
      const previousCatalog = structuredClone(this.catalog);
      const effective = this.getSessionSettings(session.id).effective.enabledConnectorIds;
      if (input.decision === "apply") {
        if (!this.connectorIds.has(proposal.connectorId)) throw new SessionStoreHttpError("Connector is no longer installed", 409);
        input.assertReady?.(proposal.connectorId);
        if (JSON.stringify(effective) !== JSON.stringify(proposal.baselineConnectorIds)) {
          proposal.state = "stale";
        } else {
          // Add to the latest effective set so inherited entries are preserved.
          session.settingsOverrides = this.normalizeSessionOverrides({
            ...session.settingsOverrides,
            enabledConnectorIds: [...effective, proposal.connectorId],
          }, session.settingsOverrides);
          this.syncSessionCompatibility(session);
          proposal.state = "applied";
        }
      } else {
        proposal.state = "dismissed";
      }
      proposal.updatedAt = new Date().toISOString();
      proposal.decisionSource = input.source ?? "user";
      if (proposal.state === "applied") session.updatedAt = proposal.updatedAt;
      this.database.exec("BEGIN IMMEDIATE");
      try {
        if (proposal.state === "applied") {
          this.database.prepare("INSERT INTO catalog_state(id,json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json")
            .run(JSON.stringify(this.persistedCatalog()));
        }
        this.database.prepare("UPDATE connector_configuration_requests SET state = ?, record_json = ? WHERE id = ?")
          .run(proposal.state, JSON.stringify(proposal), proposal.id);
        this.database.exec("COMMIT");
      } catch (error) {
        this.database.exec("ROLLBACK");
        this.catalog = previousCatalog;
        throw error;
      }
      if (proposal.state === "applied") this.pluginControl?.changed(session.projectId, session.id);
      return proposal;
    });
  }

  /** One durable decision handoff for every registered capability. */
  async ensureConfigurationContinuationRun(input: { sessionId: string; requestId: string }): Promise<SessionRun | undefined> {
    this.assertSessionWritable(input.sessionId);
    if (this.movingSessions.has(input.sessionId)) {
      throw new SessionStoreHttpError("The Session is being moved; retry when the move completes", 409, "SESSION_MOVE_IN_PROGRESS");
    }
    const record = nativeConfigurationChoiceRecord(this, input.sessionId, input.requestId);
    if (!record) return this.ensureConnectorContinuationRun(input); // historical protocol only
    if (!record.view.runId || !configurationDecisionReady(record)) return undefined;
    const runId = record.view.runId;
    const resumed = await this.mutateArray<SessionRun, SessionRun>(this.sessionRunsPath(input.sessionId), runs => {
      if (this.movingSessions.has(input.sessionId)) {
        throw new SessionStoreHttpError("The Session is being moved; retry when the move completes", 409, "SESSION_MOVE_IN_PROGRESS");
      }
      const current = nativeConfigurationChoiceRecord(this, input.sessionId, input.requestId);
      const source = runs.find(run => run.id === runId);
      if (!current || !configurationDecisionReady(current) || current.view.runId !== runId
        || !source || source.configurationCheckpoint?.requestId !== input.requestId)
        throw new Error("Configuration checkpoint or decision is unavailable");
      if (!this.notifications.canWake(input.sessionId) || current.stopGeneration !== this.notifications.generation(input.sessionId)
        || source.configurationCheckpoint.stopGeneration !== current.stopGeneration)
        throw new Error("Session was stopped before task continuation");
      if (source.status !== "blocked" || !source.configurationWait) return structuredClone(source);
      source.status = "queued";
      source.configurationWait = false;
      source.blockedReason = undefined;
      source.configurationResume = { requestId: input.requestId, decision: current.view.state === "applied" ? "apply" : "dismiss",
        connectorName: current.view.capabilityId === "connector.enable" ? String(current.input.connectorId) : current.view.capabilityId };
      source.configurationNoticeMessageId = `configuration:${input.requestId}`;
      return structuredClone(source);
    });
    // This native path writes the run array directly, so it has to feed the
    // index itself: blocked → queued is a live status change the sidebar reads.
    this.indexActiveRun(input.sessionId, resumed);
    return resumed;
  }

  /** The request ID gives the continuation a stable identity across retries and restarts. */
  async ensureConnectorContinuationRun(input: {
    sessionId: string; requestId: string;
  }): Promise<SessionRun | undefined> {
    if (this.movingSessions.has(input.sessionId)) {
      throw new SessionStoreHttpError("The Session is being moved; retry when the move completes", 409, "SESSION_MOVE_IN_PROGRESS");
    }
    if (nativeConfigurationChoiceRecord(this, input.sessionId, input.requestId)) return this.ensureConfigurationContinuationRun(input);
    this.assertSessionWritable(input.sessionId);
    const proposal = this.getConnectorConfigurationRequest(input.sessionId, input.requestId);
    if (!proposal || (proposal.state !== "applied" && proposal.state !== "dismissed")
      || proposal.runId.startsWith("user-request:")) return undefined;
    if (!this.notifications.canWake(input.sessionId)
      || (proposal.stopGeneration !== undefined && proposal.stopGeneration !== this.notifications.generation(input.sessionId))) {
      throw new Error("Session was stopped before task continuation");
    }
    const choice = nativeConfigurationChoiceRecord(this, input.sessionId, proposal.id);
    // A durable saved decision must never bypass the activation phase, including
    // callers recovering legacy companions during API startup.
    if (choice && (choice.view.runId !== proposal.runId || choice.view.state !== proposal.state
      || proposal.state === "applied" && choice.view.activation.state !== "active")) return undefined;
    const overlay = choice?.view.choiceReceipt?.kind === "run_overlay" ? nativeRunOverlay(this, input.sessionId, proposal.runId, proposal.id) : undefined;
    if (proposal.state === "applied" && !overlay && !this.getSessionSettings(input.sessionId).effective.enabledConnectorIds.includes(proposal.connectorId)) {
      throw new Error("Approved connector is no longer enabled");
    }
    const paused = await this.getSessionRun(input.sessionId, proposal.runId);
    if (paused?.configurationCheckpoint?.requestId === proposal.id) {
      const resumed = await this.mutateArray<SessionRun, SessionRun>(this.sessionRunsPath(input.sessionId), (runs) => {
        if (this.movingSessions.has(input.sessionId)) {
          throw new SessionStoreHttpError("The Session is being moved; retry when the move completes", 409, "SESSION_MOVE_IN_PROGRESS");
        }
        const source = runs.find((candidate) => candidate.id === proposal.runId);
        if (!source || source.configurationCheckpoint?.requestId !== proposal.id) throw new Error("Configuration checkpoint is unavailable");
        if (source.status !== "blocked" || !source.configurationWait) return structuredClone(source);
        if (source.configurationCheckpoint.stopGeneration !== this.notifications.generation(input.sessionId)) {
          throw new Error("Session was stopped before task continuation");
        }
        source.status = "queued";
        source.configurationWait = false;
        source.blockedReason = undefined;
        source.configurationResume = { requestId: proposal.id,
          decision: proposal.state === "applied" ? "apply" : "dismiss", connectorName: proposal.connectorName };
        if (proposal.state === "applied" && choice?.view.protocolVersion !== 3) source.settingsSnapshot.enabledConnectorIds =
          [...new Set([...source.settingsSnapshot.enabledConnectorIds, proposal.connectorId])];
        return structuredClone(source);
      });
      this.indexActiveRun(input.sessionId, resumed);
      if (proposal.continuationRunId !== resumed.id && this.database) {
        proposal.continuationRunId = resumed.id;
        proposal.updatedAt = new Date().toISOString();
        this.database.prepare("UPDATE connector_configuration_requests SET record_json = ? WHERE id = ?")
          .run(JSON.stringify(proposal), proposal.id);
      }
      const noticeId = `configuration:${proposal.id}`;
      await this.mutateArray<ChatMessage, ChatMessage>(this.messagesPath(input.sessionId), (messages) => {
        const existing = messages.find((message) => message.id === noticeId);
        if (existing) return structuredClone(existing);
        const notice: ChatMessage = {
          id: noticeId, role: "user", kind: "configuration_notice", content: "",
          createdAt: proposal.updatedAt,
        };
        messages.push(notice);
        return structuredClone(notice);
      });
      return resumed.configurationNoticeMessageId === noticeId ? resumed
        : this.updateSessionRun(input.sessionId, resumed.id, { configurationNoticeMessageId: noticeId });
    }
    if (proposal.state !== "applied") return undefined;
    const continuationId = `configuration-${proposal.id}`;
    const run = await this.mutateArray<SessionRun, SessionRun>(this.sessionRunsPath(input.sessionId), (runs) => {
      if (this.movingSessions.has(input.sessionId)) {
        throw new SessionStoreHttpError("The Session is being moved; retry when the move completes", 409, "SESSION_MOVE_IN_PROGRESS");
      }
      const existing = runs.find((candidate) => candidate.id === continuationId);
      if (existing) return structuredClone(existing);
      if (!this.notifications.canWake(input.sessionId)
        || (proposal.stopGeneration !== undefined && proposal.stopGeneration !== this.notifications.generation(input.sessionId))) {
        throw new Error("Session was stopped before task continuation");
      }
      const source = runs.find((candidate) => candidate.id === proposal.runId);
      if (!source || !["completed", "interrupted"].includes(source.status)) {
        throw new Error("Source run has not reached a safe continuation boundary");
      }
      const next: SessionRun = {
        annotationIds: [],
        configurationContinuation: {
          requestId: proposal.id, sourceRunId: source.id, connectorName: proposal.connectorName,
        },
        createdAt: new Date().toISOString(),
        id: continuationId,
        prompt: source.prompt,
        queueOrder: runs.reduce((max, candidate) => Math.max(max, candidate.queueOrder), 0) + 1,
        references: [],
        sessionId: input.sessionId,
        settingsSnapshot: {
          ...structuredClone(source.settingsSnapshot),
          enabledConnectorIds: [...new Set([...source.settingsSnapshot.enabledConnectorIds, proposal.connectorId])],
        },
        ...(source.skillLibraryRefs?.length ? { skillLibraryRefs: structuredClone(source.skillLibraryRefs) } : {}),
        ...(source.uiLocale ? { uiLocale: source.uiLocale } : {}),
        // #3170: the continuation is the same rollout as its source, so it keeps
        // the retry budget and auxiliary-calls verdict the caller pinned.
        ...(source.modelCallPolicy ? { modelCallPolicy: structuredClone(source.modelCallPolicy) } : {}),
        status: "queued",
      };
      runs.push(next);
      return structuredClone(next);
    });
    this.indexActiveRun(input.sessionId, run);
    if (proposal.continuationRunId !== run.id && this.database) {
      proposal.continuationRunId = run.id;
      proposal.updatedAt = new Date().toISOString();
      this.database.prepare("UPDATE connector_configuration_requests SET record_json = ? WHERE id = ? AND state = 'applied'")
        .run(JSON.stringify(proposal), proposal.id);
    }
    return run;
  }

  private replaceRuntimeOverridesSync(scope: ConfigurationScope, value: unknown): void {
    let normalized: RuntimeSettingsOverrides;
    if (scope.kind === "session") {
      // The generic settings route and the plugin bridge are not the
      // environment switch: preserve the stored pin instead of accepting an
      // arbitrary id without catalog validation or a kernel teardown.
      const session = this.assertSessionWritable(scope.id);
      const incoming = isRecord(value) ? { ...value } : value;
      if (isRecord(incoming)) {
        delete incoming.externalEnvironmentId;
        const pinned = session.settingsOverrides.externalEnvironmentId;
        if (pinned === null || typeof pinned === "string") incoming.externalEnvironmentId = pinned;
      }
      normalized = this.normalizeSessionOverrides(incoming, session.settingsOverrides);
    } else {
      normalized = this.normalizeSettings(value);
    }
    if (scope.kind === "global") {
      this.catalog.globalSettings = withoutIdeaTreeOverride(withoutSkillSelection(normalized));
      this.syncSessionCompatibilityForProject();
    } else if (scope.kind === "project") {
      const project = this.getProject(scope.id);
      if (!project) throw new Error("Project not found");
      project.settingsOverrides = withoutIdeaTreeOverride(normalized);
      this.syncSessionCompatibilityForProject(project.id);
    } else {
      const session = this.assertSessionWritable(scope.id);
      if (normalized.defaultApprovalMode !== undefined) throw new SessionStoreHttpError("Approval defaults are only supported at Global and Project scope", 400);
      session.settingsOverrides = normalized;
      session.updatedAt = new Date().toISOString();
      this.syncSessionCompatibility(session);
    }
  }

  configurationJsonViewerSettings(sessionId: string) {
    const session = this.assertSessionWritable(sessionId), project = this.getProject(session.projectId)!;
    const mode = (settings: RuntimeSettingsOverrides) => settings.plugins?.["artifact-json"]?.enabled === undefined ? "inherit" : settings.plugins["artifact-json"]!.enabled ? "enabled" : "disabled";
    return { installed: installedPlugins.some(plugin => plugin.id === "artifact-json"),
      modes: { global: mode(this.catalog.globalSettings), project: mode(project.settingsOverrides), session: mode(session.settingsOverrides) },
      inherited: { global: true, project: this.getGlobalSettings().effective.plugins?.["artifact-json"]?.enabled !== false,
        session: this.getProjectSettings(project.id).effective.plugins?.["artifact-json"]?.enabled !== false } };
  }

  applyJsonViewerConfigurationSync(sessionId: string, mode: "enabled" | "disabled" | "inherit", scope: ConfigurationScope): void {
    if (!this.getConfigurationDatabase().isTransaction) throw new Error("Plugin configuration requires the shared transaction");
    const session = this.assertSessionWritable(sessionId), project = this.getProject(session.projectId)!;
    if (scope.kind === "project" && scope.id !== project.id || scope.kind === "session" && scope.id !== sessionId) throw new Error("Plugin scope does not belong to this session");
    if (!this.configurationJsonViewerSettings(sessionId).installed || !["enabled", "disabled", "inherit"].includes(mode)) throw new Error("Unsupported JSON viewer configuration");
    const current = scope.kind === "global" ? this.catalog.globalSettings : scope.kind === "project" ? project.settingsOverrides : session.settingsOverrides;
    const plugins = structuredClone(current.plugins ?? {}), entry = { ...plugins["artifact-json"] };
    if (mode === "inherit") delete entry.enabled; else entry.enabled = mode === "enabled";
    if (Object.keys(entry).length) plugins["artifact-json"] = entry;
    else delete plugins["artifact-json"];
    const next: RuntimeSettingsOverrides = { ...current, plugins };
    if (!Object.keys(plugins).length) delete next.plugins;
    this.replaceRuntimeOverridesSync(scope, next);
  }

  async replaceGlobalSettings(value: unknown): Promise<RuntimeSettingsDetails> {
    return this.withSettingsMutation(async () => {
      this.replaceRuntimeOverridesSync({ kind: "global" }, value);
      await this.saveCatalog();
      this.pluginControl?.changed();
      return this.getGlobalSettings();
    });
  }

  /** Remove a model default only when this caller still owns that slot. */
  async clearGlobalModelIfCurrent(modelId: string): Promise<{ cleared: boolean }> {
    return this.withSettingsMutation(async () => {
      if (this.catalog.globalSettings.modelId !== modelId) return { cleared: false };
      const { modelId: _removed, ...remaining } = this.catalog.globalSettings;
      this.catalog.globalSettings = remaining;
      this.syncSessionCompatibilityForProject();
      await this.saveCatalog();
      this.pluginControl?.changed();
      return { cleared: true };
    });
  }

  async replaceProjectSettings(projectId: string, value: unknown, assertCurrent?: () => void): Promise<RuntimeSettingsDetails> {
    return this.withSettingsMutation(async () => {
      assertCurrent?.();
      const project = this.getProject(projectId);
      if (!project) throw new Error("Project not found");
      this.replaceRuntimeOverridesSync({ kind: "project", id: projectId }, value);
      await this.saveCatalog();
      this.pluginControl?.changed(projectId);
      return this.getProjectSettings(projectId);
    });
  }

  /** ApplyPort: compare, mutate and persist the candidate receipt in one SQLite transaction. */
  async commitPluginSettings(projectId: string, value: unknown, assertCurrent: () => void, receipt: () => void): Promise<void> {
    return this.withSettingsMutation(async () => {
      const normalized = this.normalizeSettings(value);
      await this.saveQueue;
      assertCurrent();
      const project = this.getProject(projectId);
      if (!project || !this.database) throw new Error("Project or catalog unavailable");
      const previous = this.snapshotCatalogForRollback();
      this.database.exec("BEGIN IMMEDIATE");
      try {
        project.settingsOverrides = normalized;
        this.syncSessionCompatibilityForProject(projectId);
        this.database.prepare("INSERT INTO catalog_state(id,json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json")
          .run(JSON.stringify(this.persistedCatalog()));
        this.flushSideTables(this.database);
        receipt();
        this.database.exec("COMMIT");
        this.clearPendingSideTables();
      } catch (error) {
        this.database.exec("ROLLBACK");
        const live = this.catalog;
        this.restoreCatalog(previous);
        // The snapshot predates anything inserted while the transaction ran.
        // Put those rows back; the failed settings edit itself stays rolled back.
        this.catalog.sessions = retainAddedById(previous.persisted.sessions, live.sessions);
        this.catalog.subagents = retainAddedById(previous.subagents, live.subagents);
        this.catalog.projects = retainAddedById(previous.persisted.projects, live.projects);
        this.catalog.permissionEpochs = retainAddedById(previous.persisted.permissionEpochs, live.permissionEpochs);
        throw error;
      }
      this.pluginControl?.changed(projectId);
    });
  }

  /** Keep an existing unavailable choice while validating every new field value. */
  /** Session settings are the only layer that may carry an environment pin. */
  private normalizeSessionSettings(value: unknown): RuntimeSettingsOverrides {
    return normalizeRuntimeSettings(value, new Set(this.catalog.models.map((model) => model.id)),
      this.skillIds, true, this.connectorIds, { allowExternalEnvironment: true });
  }

  private normalizeSessionOverrides(value: unknown, previous: RuntimeSettingsOverrides): RuntimeSettingsOverrides {
    if (!isRecord(value)) return this.normalizeSessionSettings(value);
    const input = { ...value };
    const unavailable: RuntimeSettingsOverrides = {};
    for (const field of ["modelId", "reviewModelId"] as const) {
      const id = input[field];
      if (typeof id === "string" && id === previous[field] && !this.getModel(id)) {
        unavailable[field] = id;
        delete input[field];
      }
    }
    return { ...this.normalizeSessionSettings(input), ...unavailable };
  }

  async replaceSessionSettings(sessionId: string, value: unknown, assertCurrent?: () => void): Promise<RuntimeSettingsDetails> {
    return this.withSettingsMutation(async () => {
      assertCurrent?.();
      const session = this.assertSessionWritable(sessionId);
      this.replaceRuntimeOverridesSync({ kind: "session", id: sessionId }, value);
      await this.saveCatalog();
      this.pluginControl?.changed(session.projectId, sessionId);
      return this.getSessionSettings(sessionId);
    });
  }

  async setSessionEnvironment(
    sessionId: string,
    selection: import("@sciencediscovery/schema").SessionEnvironmentSelection,
  ): Promise<RuntimeSettingsDetails> {
    return this.withSettingsMutation(async () => {
      const session = this.assertSessionWritable(sessionId);
      if (selection.mode === "external") {
        const environment = this.catalog.environments.find((candidate) => candidate.id === selection.environmentId);
        if (!environment || environment.kind !== "external") throw new Error("Selected environment is not an external environment");
        if (environment.status !== undefined && environment.status !== "ready") throw new Error(`Environment ${environment.id} is ${environment.status}`);
      }
      const input: RuntimeSettingsOverrides = { ...session.settingsOverrides };
      if (selection.mode === "inherit") delete input.externalEnvironmentId;
      else input.externalEnvironmentId = selection.mode === "managed" ? null : selection.environmentId;
      const normalized = this.normalizeSessionOverrides(input, session.settingsOverrides);
      if (normalized.externalEnvironmentId === session.settingsOverrides.externalEnvironmentId) {
        return this.getSessionSettings(sessionId);
      }
      session.settingsOverrides = normalized;
      session.updatedAt = new Date().toISOString();
      await this.saveCatalog();
      return this.getSessionSettings(sessionId);
    });
  }

  listProjects(): Project[] {
    return this.catalog.projects.toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  /** Runtime proof deliberately excludes unrelated settings, catalogs and model defaults. */
  configurationRuntimeVersions(connectorIds: readonly string[], plugins?: RuntimeSettingsOverrides["plugins"], sessionId?: string): Record<string, string> {
    const ids = [...new Set(connectorIds)].sort();
    const hash = (value: unknown) => createHash("sha256").update(canonicalConfiguration(value)).digest("hex");
    return { connectors: hash(ids.map(id => [id, this.connectorIds.has(id)])),
      connectorCatalog: this.configurationConnectorRevisionSource?.(ids) ?? "not_attached",
      policies: hash(ids.map(id => [id, this.mcpProxyPolicy(id), this.resolveProxy(this.mcpProxyPolicy(id))])),
      plugins: hash([filterEnabledMcpSources(ids, plugins), sessionId ? filterEnabledMcpSources(ids, this.getSessionSettings(sessionId).effective.plugins) : null]) };
  }

  /** Finite domain operations, callable only from the configuration transaction. */
  applyConfigurationDomainSync(sessionId: string, capabilityId: ConfigurationCapabilityId, values: ConfigurationValues, apiToken?: string): { modelId?: string } {
    const database = this.getConfigurationDatabase();
    if (!database.isTransaction) throw new Error("Configuration domain writes require the shared transaction");
    const session = this.assertSessionWritable(sessionId);
    if (capabilityId === "connector.enable") {
      const connectorId = String(values.connectorId);
      const current = this.getSessionSettings(sessionId).effective.enabledConnectorIds;
      const restored = values.restoreInheritance === true ? this.getProjectSettings(session.projectId).effective.enabledConnectorIds
        : typeof values.restoreConnectorIds === "string" ? JSON.parse(values.restoreConnectorIds) as string[] : [...new Set([...current, connectorId])];
      if (!Array.isArray(restored) || restored.length > 200 || restored.some(id => typeof id !== "string" || !id || id.length > 100)) throw new Error("Invalid connector restoration");
      for (const id of restored) {
        if (!current.includes(id) && !this.connectorIds.has(id)) throw new Error("Connector is not installed");
      }
      if (values.restoreInheritance === true) delete session.settingsOverrides.enabledConnectorIds;
      else if (typeof values.restoreConnectorIds === "string") {
        session.settingsOverrides.enabledConnectorIds = JSON.parse(values.restoreConnectorIds) as string[];
      } else session.settingsOverrides.enabledConnectorIds = [...new Set([...current, connectorId])];
    } else if (capabilityId === "model.select") {
      if (values.restoreInheritance === true) delete session.settingsOverrides.modelId;
      else {
        const modelId = String(values.modelId);
        if (!this.getModel(modelId)) throw new Error("Model is no longer available");
        session.settingsOverrides.modelId = modelId;
      }
    } else if (capabilityId === "model.connect") {
      const normalized = validateLiveProvider({ name: String(values.name), baseUrl: String(values.baseUrl),
        apiProtocol: values.apiProtocol as ModelProvider["apiProtocol"], apiVariant: values.apiVariant as ModelProvider["apiVariant"] });
      const now = new Date().toISOString();
      const existingProvider = this.catalog.providers.find(item => item.baseUrl.replace(/\/+$/, "") === normalized.baseUrl.replace(/\/+$/, "")
        && item.apiProtocol === normalized.apiProtocol && item.apiVariant === normalized.apiVariant);
      const provider: ModelProvider = existingProvider ?? { ...normalized, id: randomUUID(), hasApiToken: Boolean(apiToken),
        tokenOptional: values.tokenOptional === true, proxyPolicy: "inherit", createdAt: now, updatedAt: now };
      const validated = validateLiveModel({ name: provider.name, model: String(values.model), baseUrl: provider.baseUrl,
        apiProtocol: provider.apiProtocol, apiVariant: provider.apiVariant });
      const profile: ModelProfile = { ...validated, id: randomUUID(), providerId: provider.id,
        hasApiToken: Boolean(apiToken), proxyPolicy: "inherit", createdAt: now, updatedAt: now };
      const first = this.catalog.models.length === 0;
      if (apiToken) {
        // A managed credits provider's credential is the rotating account
        // token; a model-level copy would stop following the rotation.
        if (this.isManagedCreditsProvider(existingProvider)) this.applyProviderCredentialSync(provider, apiToken);
        else if (existingProvider) this.setModelApiToken(profile.id, apiToken);
        else this.setProviderApiToken(provider.id, apiToken);
      }
      if (!existingProvider) this.catalog.providers.push(provider);
      this.catalog.models.push(profile);
      if (first) {
        this.catalog.globalSettings = this.normalizeSettings({ ...this.catalog.globalSettings, modelId: profile.id });
        this.syncSessionCompatibilityForProject();
      } else session.settingsOverrides.modelId = profile.id;
      session.updatedAt = now;
      this.syncSessionCompatibility(session);
      return { modelId: profile.id };
    } else if (capabilityId === "model.repair_credential") {
      const profile = this.getModel(String(values.modelId));
      if (!profile || !apiToken) throw new Error("Model and replacement credential are required");
      const provider = this.getProvider(profile.providerId);
      if (this.isManagedCreditsProvider(provider)) {
        // The account token is the provider's credential and is rotated by the
        // client; writing it on the profile would shadow that rotation.
        this.applyProviderCredentialSync(provider, apiToken);
        return { modelId: profile.id };
      }
      // An isolated profile override avoids modifying a shared provider's other models.
      this.setModelApiToken(profile.id, apiToken);
      profile.hasApiToken = true;
      profile.updatedAt = new Date().toISOString();
      return { modelId: profile.id };
    } else throw new Error("Unsupported configuration capability");
    session.updatedAt = new Date().toISOString();
    session.settingsOverrides = this.normalizeSessionOverrides(session.settingsOverrides, session.settingsOverrides);
    this.syncSessionCompatibility(session);
    return typeof values.modelId === "string" ? { modelId: values.modelId } : {};
  }



  listModels(): ModelProfile[] {
    return this.catalog.models.toSorted((left, right) => left.name.localeCompare(right.name));
  }

  getModel(modelId?: string): ModelProfile | undefined {
    if (!modelId) return undefined;
    return this.catalog.models.find((model) => model.id === modelId);
  }

  /** True when this model authenticates with the signed-in account's rotating
   *  access token, so waiting for the client to write a renewal is worthwhile. */
  isManagedCreditsModel(modelId?: string): boolean {
    const providerId = modelId ? this.getModel(modelId)?.providerId : undefined;
    return this.isManagedCreditsProvider(providerId ? this.getProvider(providerId) : undefined);
  }

  getModelApiToken(modelId?: string): string | undefined {
    if (!modelId || !this.database) return undefined;
    const providerId = this.getModel(modelId)?.providerId;
    const provider = providerId ? this.getProvider(providerId) : undefined;
    // The managed credits provider's token is the account's short-lived
    // access token. A per-model copy would never follow the client's rotation
    // and would fail with 401 forever, so the provider is authoritative.
    if (this.isManagedCreditsProvider(provider)) return this.getProviderApiToken(provider.id);
    const row = this.database.prepare("SELECT encrypted_token FROM model_secrets WHERE model_id = ?").get(modelId) as { encrypted_token: string } | undefined;
    if (row) return this.decryptModelApiToken(modelId, row.encrypted_token);
    // Provider-backed profiles without a token of their own use the
    // provider's shared token.
    return providerId ? this.getProviderApiToken(providerId) : undefined;
  }

  getProviderApiToken(providerId?: string): string | undefined {
    if (!providerId || !this.database) return undefined;
    const key = providerSecretKey(providerId);
    const row = this.database.prepare("SELECT encrypted_token FROM model_secrets WHERE model_id = ?").get(key) as { encrypted_token: string } | undefined;
    return row ? this.decryptModelApiToken(key, row.encrypted_token) : undefined;
  }



  /**
   * Whether a run may start without any saved token.
   *
   * There is no separate "this endpoint needs no token" switch: saving a
   * provider with an empty token is that statement, which is what local
   * endpoints (Ollama), gateways that authenticate by network position, and
   * test stubs rely on. A standalone profile with no provider still needs its
   * own token, because nothing else vouches for the endpoint.
   */
  modelAllowsMissingToken(profile: ModelProfile): boolean {
    const provider = this.getProvider(profile.providerId);
    if (!provider) return false;
    return provider.tokenOptional || !provider.hasApiToken;
  }

  /** Validate an optional model proxy policy (default inherit) against the
   *  registry before it is stored. */
  private normalizeModelProxyPolicy(value: ProxyPolicy | undefined): ProxyPolicy {
    const policy = normalizeProxyPolicy(value ?? "inherit", "proxyPolicy");
    this.assertProxyPolicyKnown(policy, "proxyPolicy");
    return policy;
  }

  async createModel(input: CreateModelProfileRequest): Promise<ModelProfile> {
    await this.ensureSecretKey(); // [W34-①] an apiToken in the payload writes ciphertext
    const normalized = validateLiveModel(input);
    const now = new Date().toISOString();
    const profile: ModelProfile = {
      ...normalized,
      createdAt: now,
      hasApiToken: false,
      id: randomUUID(),
      proxyPolicy: this.normalizeModelProxyPolicy(input.proxyPolicy),
      updatedAt: now,
    };
    const apiToken = normalizeApiToken(input.apiToken);
    if (apiToken) {
      this.setModelApiToken(profile.id, apiToken);
      profile.hasApiToken = true;
    }
    this.catalog.models.push(profile);
    this.defaultGlobalTaskModel(profile);
    await this.saveCatalog();
    return profile;
  }

  /** Adding a model should make the app usable without a second, separate
   * "select it as the task model" step: while no global task model is chosen,
   * the model being configured becomes the global default. An explicit choice
   * (existing `modelId` override) is never overwritten. */
  private defaultGlobalTaskModel(profile: ModelProfile): void {
    if (!this.catalog.globalSettings.modelId) {
      this.catalog.globalSettings.modelId = profile.id;
      this.syncSessionCompatibilityForProject();
    }
  }

  private normalizeConnectionUpdateToken(value: string | null | undefined): string | undefined {
    try { return normalizeApiToken(value); }
    catch { throw new SessionStoreHttpError("A provided LLM API token must be a non-empty string of at most 16384 characters", 400); }
  }

  private applyModelMetadataSync(profile: ModelProfile, metadata: Pick<ModelProfile, "name" | "vision" | "thinkingMode" | "thinkingEffort" | "facts">, clearFacts: boolean): void {
    Object.assign(profile, { name: metadata.name, vision: metadata.vision, thinkingMode: metadata.thinkingMode, thinkingEffort: metadata.thinkingEffort, updatedAt: new Date().toISOString() });
    if (clearFacts) delete profile.facts;
    else if (metadata.facts) profile.facts = structuredClone(metadata.facts);
  }

  configurationModelApiIdentityCandidate(profile: ModelProfile, values: ConfigurationValues) {
    return validateLiveModel({ ...structuredClone(profile), model: values.apiModel === undefined ? profile.model : String(values.apiModel),
      apiVariant: values.apiVariant === undefined ? profile.apiVariant : values.apiVariant as ModelProfile["apiVariant"] });
  }

  private applyModelApiIdentitySync(profile: ModelProfile, candidate: Pick<ModelProfile, "model" | "apiVariant" | "thinkingMode" | "thinkingEffort">): void {
    // Endpoint-listed limits belong to the model that reported them. Switching
    // the model id is a different catalog entry even on the same endpoint.
    if (candidate.model !== profile.model) delete profile.endpointFacts;
    Object.assign(profile, { model: candidate.model, apiVariant: candidate.apiVariant, thinkingMode: candidate.thinkingMode,
      thinkingEffort: candidate.thinkingEffort, updatedAt: new Date().toISOString() });
  }

  applyModelApiIdentityConfigurationSync(modelId: string, values: ConfigurationValues): void {
    if (!this.getConfigurationDatabase().isTransaction) throw new Error("Model API identity writes require the shared transaction");
    const profile = this.getModel(modelId);
    if (!profile) throw new Error("Model not found");
    this.applyModelApiIdentitySync(profile, this.configurationModelApiIdentityCandidate(profile, values));
  }

  async updateModel(modelId: string, input: UpdateModelProfileRequest): Promise<ModelProfile> {
    await this.ensureSecretKey(); // [W34-①] an apiToken in the payload writes ciphertext
    const profile = this.getModel(modelId);
    if (!profile) throw new Error("Model not found");
    const normalized = validateLiveModel(input);
    const provider = this.getProvider(profile.providerId);
    if (provider && (normalized.baseUrl !== provider.baseUrl || normalized.apiProtocol !== provider.apiProtocol)) {
      throw new Error("The base URL and API protocol of a provider model cannot be changed here; edit the provider instead");
    }
    // Validate the complete candidate before touching the live connection object.
    const proxyPolicy = input.proxyPolicy === undefined ? profile.proxyPolicy : this.normalizeModelProxyPolicy(input.proxyPolicy);
    const apiToken = this.normalizeConnectionUpdateToken(input.apiToken);
    const previousModel = profile.model;
    const { name, vision, thinkingMode, thinkingEffort, facts, ...connection } = normalized;
    Object.assign(profile, connection);
    this.applyModelMetadataSync(profile, { name, vision, thinkingMode, thinkingEffort, facts }, input.facts === null);
    this.applyModelApiIdentitySync(profile, normalized);
    // Object.assign copied the new model id before identity sync could compare
    // it, so clear listing facts for a model switch here as well.
    if (normalized.model !== previousModel) delete profile.endpointFacts;
    if (input.proxyPolicy !== undefined) {
      profile.proxyPolicy = proxyPolicy;
    }
    if (input.apiToken === null) {
      // A managed credits model has no per-model credential to remove; its
      // provider credential belongs to the signed-in account.
      if (!this.isManagedCreditsProvider(provider)) this.setModelApiToken(modelId, undefined);
      profile.hasApiToken = provider?.hasApiToken === true;
    } else if (input.apiToken !== undefined) {
      if (this.isManagedCreditsProvider(provider)) {
        // The account token rotates; keep the only writable copy at the
        // provider so every model of it follows the rotation.
        this.applyProviderCredentialSync(provider, apiToken);
      } else {
        this.setModelApiToken(modelId, apiToken);
        profile.hasApiToken = true;
      }
    }
    await this.saveCatalog();
    return profile;
  }

  /**
   * Keep the last connectivity probe on the profile.
   *
   * Deliberately not an `updateModel` call: that path bumps `updatedAt`, and
   * the settings page that just ran the probe still holds that revision — the
   * next click would answer 409 "the destination changed". A probe result is
   * diagnostic state, not a connection edit, so the revision stays put. The
   * write still goes through `saveCatalog`, so its rollback snapshot covers it.
   */
  async recordModelConnectivityTest(modelId: string, record: ModelConnectivityTestRecord): Promise<void> {
    await this.saveCatalog(() => {
      const profile = this.getModel(modelId);
      if (profile) profile.lastConnectivityTest = structuredClone(record);
    });
  }

  /** Forget the last probe without running another one (「忽略这次结果」). */
  async clearModelConnectivityTest(modelId: string): Promise<void> {
    await this.saveCatalog(() => {
      const profile = this.getModel(modelId);
      if (profile) delete profile.lastConnectivityTest;
    });
  }

  async deleteModel(modelId: string, replacementModelId?: string | null): Promise<void> {
    return this.withSettingsMutation(async () => {
      await this.saveQueue;
      if (!this.getModel(modelId)) throw new Error("Model not found");
      this.removeModelResources([modelId], replacementModelId);
    });
  }

  /** Catalog, defaults, compatibility mirrors and encrypted secrets commit together. */
  private removeModelResources(modelIds: string[], replacementModelId?: string | null, providerId?: string): void {
    this.validateReplacementModelId(modelIds, replacementModelId);
    const replacesDefault = modelIds.includes(this.catalog.globalSettings.modelId ?? "");
    const database = this.getConfigurationDatabase();
    const previous = this.snapshotCatalogForRollback();
    database.exec("BEGIN IMMEDIATE");
    try {
      for (const id of modelIds) {
        this.clearRuntimeModelReferences(id);
        this.setModelApiToken(id, undefined);
      }
      this.catalog.models = this.catalog.models.filter(model => !modelIds.includes(model.id));
      if (providerId) {
        this.setProviderApiToken(providerId, undefined);
        this.catalog.providers = this.catalog.providers.filter(provider => provider.id !== providerId);
      }
      // A stale confirmation must never overwrite another window's new default.
      if (replacesDefault && replacementModelId) this.catalog.globalSettings.modelId = replacementModelId;
      this.syncSessionCompatibilityForProject();
      database.prepare("INSERT INTO catalog_state(id,json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json")
        .run(JSON.stringify(this.persistedCatalog()));
      this.flushSideTables(database);
      database.exec("COMMIT");
      this.clearPendingSideTables();
    } catch (error) {
      database.exec("ROLLBACK");
      this.restoreCatalog(previous);
      throw error;
    }
  }

  /** Validate that a replacement model id is a string that exists and is not one
   *  of the models being deleted. `null` is an explicit "leave unset" sentinel. */
  private validateReplacementModelId(deletedModelIds: string[], replacementModelId?: string | null): void {
    if (replacementModelId === undefined || replacementModelId === null) return;
    if (typeof replacementModelId !== "string") throw new SessionStoreHttpError("replacementModelId must be a string or null", 400);
    if (deletedModelIds.includes(replacementModelId)) throw new SessionStoreHttpError("Replacement cannot be a deleted model", 400);
    if (!this.getModel(replacementModelId)) throw new SessionStoreHttpError("Replacement model not found", 400);
  }

  /** Clear defaults while retaining explicit session overrides as unavailable choices. */
  private clearRuntimeModelReferences(modelId: string): void {
    if (this.catalog.globalSettings.modelId === modelId) delete this.catalog.globalSettings.modelId;
    if (this.catalog.globalSettings.reviewModelId === modelId) delete this.catalog.globalSettings.reviewModelId;
    for (const project of this.catalog.projects) {
      if (project.settingsOverrides.modelId === modelId) delete project.settingsOverrides.modelId;
      if (project.settingsOverrides.reviewModelId === modelId) delete project.settingsOverrides.reviewModelId;
    }
  }

  listProviders(): ModelProvider[] {
    return this.catalog.providers.toSorted((left, right) => left.name.localeCompare(right.name));
  }

  getProvider(providerId?: string): ModelProvider | undefined {
    if (!providerId) return undefined;
    return this.catalog.providers.find((provider) => provider.id === providerId);
  }

  /** Internal discovery-cache identity. Credential generations are ciphertext, never plaintext key hashes. */
  providerDiscoveryRevision(providerId: string): string | undefined {
    const provider = this.getProvider(providerId);
    if (!provider) return undefined;
    const database = this.getConfigurationDatabase();
    const policy = provider.proxyPolicy === "inherit" ? this.catalog.proxyDefaultPolicy : provider.proxyPolicy;
    const proxyId = policy.startsWith("proxy:") ? policy.slice(6) : undefined;
    return createHash("sha256").update(canonicalConfiguration([
      provider, database.prepare("SELECT encrypted_token FROM model_secrets WHERE model_id=?").get(providerSecretKey(providerId)) ?? null,
      policy, proxyId ? this.catalog.proxyServers.find(server => server.id === proxyId) ?? null : null,
      proxyId ? database.prepare("SELECT encrypted_url FROM proxy_server_secrets WHERE server_id=?").get(proxyId) ?? null : null,
    ])).digest("hex");
  }

  private setProviderApiToken(providerId: string, apiToken: string | undefined): void {
    this.setModelApiToken(providerSecretKey(providerId), apiToken);
  }

  private profileHasOwnToken(modelId: string): boolean {
    if (!this.database) return false;
    return Boolean(this.database.prepare("SELECT 1 FROM model_secrets WHERE model_id = ?").get(modelId));
  }

  /** Mirror provider connection changes onto its profiles. The API variant is
   *  only reset when the protocol family changed, so a per-model variant
   *  choice under the same protocol survives provider edits. */
  private syncProviderModels(provider: ModelProvider, previousProtocol: ModelProfile["apiProtocol"]): void {
    for (const profile of this.catalog.models) {
      if (profile.providerId !== provider.id) continue;
      // Endpoint-listed limits describe the endpoint that reported them. A
      // different base URL or protocol is a different endpoint, so its old
      // listing facts must not silently constrain (or widen) the new one.
      if (profile.baseUrl !== provider.baseUrl || profile.apiProtocol !== provider.apiProtocol) {
        delete profile.endpointFacts;
      }
      profile.baseUrl = provider.baseUrl;
      profile.apiProtocol = provider.apiProtocol;
      if (provider.apiProtocol !== previousProtocol) profile.apiVariant = provider.apiVariant;
      profile.proxyPolicy = provider.proxyPolicy;
      profile.hasApiToken = this.profileHasOwnToken(profile.id) || provider.hasApiToken;
      profile.updatedAt = provider.updatedAt;
    }
  }

  async createProvider(input: CreateModelProviderRequest): Promise<ModelProvider> {
    await this.ensureSecretKey(); // [W34-①] an apiToken in the payload writes ciphertext
    const normalized = validateLiveProvider(input);
    const preset = input.presetId === undefined ? undefined : getModelProviderPreset(input.presetId);
    const now = new Date().toISOString();
    const provider: ModelProvider = {
      ...normalized,
      createdAt: now,
      hasApiToken: false,
      id: randomUUID(),
      proxyPolicy: this.normalizeModelProxyPolicy(input.proxyPolicy),
      tokenOptional: input.tokenOptional ?? preset?.tokenOptional ?? false,
      updatedAt: now,
    };
    const apiToken = normalizeApiToken(input.apiToken);
    if (apiToken) {
      this.setProviderApiToken(provider.id, apiToken);
      provider.hasApiToken = true;
    }
    this.catalog.providers.push(provider);
    await this.saveCatalog();
    return provider;
  }

  configurationProviderConnectionSource(providerId: string) {
    const provider = this.getProvider(providerId);
    return { provider: provider ? structuredClone(provider) : undefined,
      children: this.catalog.models.filter(model => model.providerId === providerId).map(model => structuredClone(model)) };
  }

  private normalizeProviderConnection(provider: ModelProvider, input: UpdateModelProviderRequest) {
    return validateLiveProvider({ apiProtocol: input.apiProtocol ?? provider.apiProtocol,
      apiVariant: input.apiVariant ?? (input.apiProtocol !== undefined && input.apiProtocol !== provider.apiProtocol ? undefined : provider.apiVariant),
      baseUrl: input.baseUrl ?? provider.baseUrl, modelDiscovery: input.modelDiscovery ?? provider.modelDiscovery,
      name: input.name ?? provider.name, presetId: provider.presetId });
  }

  configurationProviderConnectionCandidate(provider: ModelProvider, values: ConfigurationValues) {
    const input = { ...values } as UpdateModelProviderRequest;
    if (input.apiProtocol !== undefined && input.apiProtocol !== provider.apiProtocol) {
      input.apiVariant ??= DEFAULT_MODEL_API_VARIANT[input.apiProtocol];
      input.modelDiscovery ??= DEFAULT_MODEL_DISCOVERY[input.apiProtocol];
    }
    return this.normalizeProviderConnection(provider, input);
  }

  private applyProviderConnectionSync(provider: ModelProvider, connection: ReturnType<SessionStore["normalizeProviderConnection"]>): void {
    Object.assign(provider, connection, { updatedAt: new Date().toISOString() });
  }

  applyProviderConnectionConfigurationSync(providerId: string, values: ConfigurationValues): void {
    if (!this.getConfigurationDatabase().isTransaction) throw new Error("Provider connection writes require the shared transaction");
    const provider = this.getProvider(providerId);
    if (!provider) throw new Error("Provider not found");
    const previousProtocol = provider.apiProtocol;
    this.applyProviderConnectionSync(provider, this.configurationProviderConnectionCandidate(provider, values));
    this.syncProviderModels(provider, previousProtocol);
  }

  /** Shared by formal settings and the transactional conversational credential adapter. */
  private applyProviderCredentialSync(provider: ModelProvider, apiToken: string | undefined): void {
    this.setProviderApiToken(provider.id, apiToken);
    provider.hasApiToken = Boolean(apiToken);
    provider.updatedAt = new Date().toISOString();
    // A managed credits provider's rotation is the only credential write that
    // can succeed: a model-level copy would keep the previous account token.
    // Remove any copy left by an older repair/connect flow.
    const managed: boolean = this.isManagedCreditsProvider(provider as ModelProvider | undefined);
    for (const profile of this.catalog.models) if (profile.providerId === provider.id) {
      if (managed) this.setModelApiToken(profile.id, undefined);
      profile.hasApiToken = managed ? provider.hasApiToken : (this.profileHasOwnToken(profile.id) || provider.hasApiToken);
      profile.updatedAt = provider.updatedAt;
    }
  }

  applyProviderCredentialConfigurationSync(providerId: string, apiToken: string): void {
    if (!this.getConfigurationDatabase().isTransaction) throw new Error("Provider credential writes require the shared transaction");
    const provider = this.getProvider(providerId);
    if (!provider) throw new Error("Provider not found");
    const normalized = this.normalizeConnectionUpdateToken(apiToken);
    if (!normalized) throw new Error("A replacement credential is required");
    this.applyProviderCredentialSync(provider, normalized);
  }

  removeProviderCredentialConfigurationSync(providerId: string): void {
    if (!this.getConfigurationDatabase().isTransaction) throw new Error("Provider credential writes require the shared transaction");
    const provider = this.getProvider(providerId);
    if (!provider) throw new Error("Provider not found");
    this.applyProviderCredentialSync(provider, undefined);
  }

  private applyProviderUpdateSync(providerId: string, input: UpdateModelProviderRequest): ModelProvider {
    const provider = this.getProvider(providerId);
    if (!provider) throw new Error("Provider not found");
    const previousProtocol = provider.apiProtocol;
    const normalized = this.normalizeProviderConnection(provider, input);
    // Validate the complete candidate before touching the live connection object.
    const proxyPolicy = input.proxyPolicy === undefined ? provider.proxyPolicy : this.normalizeModelProxyPolicy(input.proxyPolicy);
    const apiToken = this.normalizeConnectionUpdateToken(input.apiToken);
    this.applyProviderConnectionSync(provider, normalized);
    if (input.tokenOptional !== undefined) provider.tokenOptional = input.tokenOptional === true;
    if (input.proxyPolicy !== undefined) {
      provider.proxyPolicy = proxyPolicy;
    }
    if (input.apiToken !== undefined) this.applyProviderCredentialSync(provider, apiToken);
    this.syncProviderModels(provider, previousProtocol);
    return provider;
  }

  async updateProvider(providerId: string, input: UpdateModelProviderRequest): Promise<ModelProvider> {
    await this.ensureSecretKey(); // [W34-①] an apiToken in the payload writes ciphertext via applyProviderCredentialSync
    const provider = this.applyProviderUpdateSync(providerId, input);
    await this.saveCatalog();
    return provider;
  }

  applyProviderProxyConfigurationSync(providerId: string, proxyPolicy: ProxyPolicy): void {
    if (!this.getConfigurationDatabase().isTransaction) throw new Error("Provider proxy configuration requires the shared transaction");
    this.applyProviderUpdateSync(providerId, { proxyPolicy });
  }

  configurationProviderProxySettings() {
    return { defaultPolicy: this.catalog.proxyDefaultPolicy,
      providers: this.listProviders().map(provider => ({ id: provider.id, name: provider.name, proxyPolicy: provider.proxyPolicy,
        modelCount: this.catalog.models.filter(model => model.providerId === provider.id).length })),
      servers: this.catalog.proxyServers.map(server => ({ id: server.id, name: server.name, kind: server.kind })) };
  }

  async deleteProvider(providerId: string, replacementModelId?: string | null): Promise<void> {
    return this.withSettingsMutation(async () => {
      await this.saveQueue;
      if (!this.getProvider(providerId)) throw new Error("Provider not found");
      const children = this.catalog.models.filter(model => model.providerId === providerId);
      this.removeModelResources(children.map(model => model.id), replacementModelId, providerId);
    });
  }

  /** Ensure a profile backs the given provider/model pair so the rest of the
   *  product (runs, usage, review model) keeps operating on profile ids. */
  async materializeProviderModel(
    providerId: string,
    modelId: string,
    options: {
      connectivityTimeoutMs?: number;
      endpointFacts?: ModelEndpointFacts;
      facts?: ModelFactOverrides;
      label?: string;
      setGlobalDefault?: boolean;
      vision?: boolean;
    } = {},
  ): Promise<ModelProfile> {
    const provider = this.getProvider(providerId);
    if (!provider) throw new Error("Provider not found");
    const model = modelId.trim();
    if (!model) throw new Error("Model ID is required");
    if (model.length > 512) throw new Error("Model ID is too long");
    const catalog = lookupModelCatalog(model, provider.presetId);
    // Adding a model never states a thinking default. A new profile starts at
    // whatever the model's own contract says, which for almost every model is
    // `auto` — the mode that omits the control field entirely. Per-model
    // defaults are an edit, made in the model editor, not part of adding.
    const requestedFacts = normalizeModelFactOverrides(options.facts);
    const { effort: defaultEffort, mode: defaultMode } = constrainCatalogThinking(
      model,
      undefined,
      undefined,
      requestedFacts,
    );
    const apiVariant = catalog?.apiVariant && MODEL_API_VARIANTS[provider.apiProtocol].includes(catalog.apiVariant)
      ? catalog.apiVariant
      : provider.apiVariant;
    const existing = this.catalog.models.find((profile) => profile.providerId === providerId && profile.model === model);
    if (existing) {
      // Adding the same model twice stays idempotent, but a field the caller
      // states explicitly is an instruction, not a duplicate: apply it and
      // leave everything else as saved.
      const facts = requestedFacts ?? existing.facts;
      const constrained = constrainCatalogThinking(
        model,
        existing.thinkingMode,
        existing.thinkingEffort,
        facts,
      );
      const name = options.label === undefined
        ? existing.name
        : cleanLabel(`${provider.name} · ${options.label}`, model);
      const vision = options.vision ?? existing.vision;
      const endpointFacts = options.endpointFacts === undefined
        ? existing.endpointFacts
        : normalizeModelEndpointFacts(options.endpointFacts);
      const connectivityTimeoutMs = options.connectivityTimeoutMs === undefined
        ? existing.connectivityTimeoutMs
        : normalizeModelConnectivityTimeoutMs(options.connectivityTimeoutMs) ?? existing.connectivityTimeoutMs;
      if (existing.apiVariant !== apiVariant
        || existing.thinkingMode !== constrained.mode
        || existing.thinkingEffort !== constrained.effort
        || existing.name !== name
        || existing.vision !== vision
        || existing.connectivityTimeoutMs !== connectivityTimeoutMs
        || JSON.stringify(existing.endpointFacts) !== JSON.stringify(endpointFacts)
        || JSON.stringify(existing.facts) !== JSON.stringify(facts)) {
        Object.assign(existing, {
          apiVariant,
          ...(connectivityTimeoutMs !== undefined ? { connectivityTimeoutMs } : {}),
          ...(facts ? { facts } : {}),
          name,
          thinkingEffort: constrained.effort,
          thinkingMode: constrained.mode,
          updatedAt: new Date().toISOString(),
          vision,
        });
        if (endpointFacts) existing.endpointFacts = structuredClone(endpointFacts);
        else delete existing.endpointFacts;
        await this.saveCatalog();
      }
      return existing;
    }
    const now = new Date().toISOString();
    const facts = requestedFacts;
    const endpointFacts = normalizeModelEndpointFacts(options.endpointFacts);
    const connectivityTimeoutMs = normalizeModelConnectivityTimeoutMs(options.connectivityTimeoutMs);
    const profile: ModelProfile = {
      apiProtocol: provider.apiProtocol,
      apiVariant,
      baseUrl: provider.baseUrl,
      ...(connectivityTimeoutMs !== undefined ? { connectivityTimeoutMs } : {}),
      createdAt: now,
      ...(endpointFacts ? { endpointFacts } : {}),
      ...(facts ? { facts } : {}),
      hasApiToken: provider.hasApiToken,
      id: randomUUID(),
      model,
      name: cleanLabel(`${provider.name} · ${options.label ?? model}`, model),
      providerId,
      proxyPolicy: provider.proxyPolicy,
      thinkingEffort: defaultEffort,
      thinkingMode: defaultMode,
      updatedAt: now,
      vision: options.vision === true,
    };
    this.catalog.models.push(profile);
    if (options.setGlobalDefault !== false) this.defaultGlobalTaskModel(profile);
    await this.saveCatalog();
    return profile;
  }

  async createProject(
    name: string,
    input: RuntimeSettingsOverrides = {},
    remoteRunnerHostIds?: string[],
    runnerIds?: string[],
    description?: string,
    externalRoot?: string,
  ): Promise<Project> {
    // An external folder is validated here, not by the caller: the renderer
    // only supplies a candidate from the native dialog, and a direct API call
    // must meet the same rules.
    const resolvedExternalRoot = externalRoot === undefined
      ? undefined
      : await resolveExternalWorkspaceRoot(externalRoot, this.dataDir);
    if (resolvedExternalRoot && runnerIds?.some((id) => id !== "local")) {
      throw new SessionStoreHttpError("An external workspace Project can only run on the local Runner", 400);
    }
    if (resolvedExternalRoot) await markExternalWorkspaceRoot(this.dataDir, resolvedExternalRoot);
    // Two Projects with one name are two rows the sidebar cannot tell apart,
    // and the user's only handle on a Project is the word they typed. The
    // queue is the same one settings writes use, so two creates racing on the
    // same name cannot both pass the check.
    return this.withSettingsMutation(async () => {
      const project = this.buildProject(name, input, remoteRunnerHostIds, runnerIds, description,
        undefined, resolvedExternalRoot === undefined ? undefined : { externalRoot: resolvedExternalRoot });
      this.assertProjectNameFree(project.name);
      this.catalog.projects.push(project);
      await this.saveCatalog();
      return project;
    });
  }

  /** Throws when another Project already answers to `name`. */
  private assertProjectNameFree(name: string, exceptId?: string): void {
    const wanted = projectNameKey(name);
    const clash = this.catalog.projects.find(
      (project) => project.id !== exceptId && projectNameKey(project.name) === wanted,
    );
    if (clash) {
      throw new SessionStoreHttpError(`A Project named "${clash.name}" already exists`, 409);
    }
  }

  /**
   * The single Project that holds standalone conversations.
   *
   * It is a real Project — settings, runner allowlist, workspace directory —
   * so everything that keys on `projectId` keeps working, but it is server
   * owned: `kind` is set here and never by a request, it is left out of
   * `GET /api/projects`, it cannot be renamed and it cannot be deleted.
   *
   * Idempotent, and serialized on the settings queue so two first calls in one
   * process cannot create two. `kind` is part of the record before the first
   * write, so a concurrent reader never sees a kind-less Project that would
   * list like a user's.
   */
  async ensureInboxProject(): Promise<Project> {
    return this.withSettingsMutation(async () => {
      const existing = this.catalog.projects
        .filter((project) => project.kind === INBOX_PROJECT_KIND)
        .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt))[0];
      if (existing) return existing;
      const project = this.buildProject(INBOX_PROJECT_NAME, {}, undefined, undefined, undefined, INBOX_PROJECT_KIND);
      // Pushed inside the write, so a failed save cannot leave a Project that
      // every later call returns but the next process start has never heard of.
      await this.saveCatalog(() => this.catalog.projects.push(project));
      return project;
    });
  }

  /**
   * The Projects a client may list. `listProjects` still returns every Project,
   * including the inbox: recovery, runtime status, runner binding and usage all
   * have to see it.
   */
  listUserProjects(): Project[] {
    return this.listProjects().filter((project) => project.kind !== INBOX_PROJECT_KIND);
  }

  /** The shared record builder: one place that applies every default a Project
   *  needs, so the inbox cannot be a partial object. */
  private buildProject(
    name: string,
    input: RuntimeSettingsOverrides,
    remoteRunnerHostIds: string[] | undefined,
    runnerIds?: string[],
    description?: string,
    kind?: Project["kind"],
    external?: { externalRoot: string },
  ): Project {
    const settingsOverrides = withoutIdeaTreeOverride(this.normalizeSettings(withDefaultProjectSkillSettings(input)));
    const legacyHosts = runnerIds === undefined && remoteRunnerHostIds !== undefined
      ? this.validateProjectRemoteRunnerHosts(remoteRunnerHostIds) : undefined;
    // Omission follows the live catalog; an explicitly supplied empty legacy list keeps local only.
    // An external root is a host path of this machine, so such a Project is
    // pinned to the local Runner instead of inheriting every registered one.
    const allowedRunners = external ? ["local"]
      : runnerIds !== undefined ? this.validateRunnerIds(runnerIds)
      : legacyHosts?.length === 0 ? ["local"] : undefined;
    const allowedHosts = external ? [] : allowedRunners?.filter(id => id !== "local") ?? legacyHosts ?? [];
    const trimmedDescription = normalizeProjectDescription(description);
    return {
      createdAt: new Date().toISOString(),
      ...(trimmedDescription ? { description: trimmedDescription } : {}),
      ...(external ? { externalRoot: external.externalRoot } : {}),
      id: randomUUID(),
      ...(kind ? { kind } : {}),
      name: cleanLabel(name, "Untitled project"),
      remoteRunnerHostIds: allowedHosts,
      ...(allowedRunners ? { runnerIds: allowedRunners } : {}),
      settingsOverrides,
      ...(external ? { workspaceKind: "external" as const } : {}),
    };
  }

  async updateProject(projectId: string, changes: UpdateProjectRequest): Promise<Project> {
    const project = this.getProject(projectId);
    if (!project) throw new Error("Project not found");
    // The inbox's name is a server label, not a user's. Its runner allowlist
    // and settings stay writable: 设置 › 远程 configures whichever Project the
    // open Session belongs to, and that can be the inbox.
    if (project.kind === INBOX_PROJECT_KIND && (changes.name !== undefined || changes.description !== undefined)) {
      throw new SessionStoreHttpError("The recent-sessions Project cannot be renamed or described", 409);
    }
    const name = changes.name === undefined ? undefined : requiredLabel(changes.name, "Project name");
    const description = normalizeProjectDescription(changes.description);
    // Validate the full request before changing Runner admission in memory.
    // A rejected rename must not leave an allocation for a later save to persist.
    if (name !== undefined) this.assertProjectNameFree(name, project.id);
    this.applyProjectRunnerSelection(project, changes);
    if (name !== undefined) {
      project.name = name;
    }
    if (changes.description !== undefined) {
      if (description) project.description = description;
      else delete project.description;
    }
    await this.saveCatalog();
    return project;
  }

  private applyProjectRunnerSelection(project: Project, changes: Pick<UpdateProjectRequest, "runnerIds" | "remoteRunnerHostIds">): void {
    if (changes.runnerIds !== undefined) {
      const ids = this.validateRunnerIds(changes.runnerIds);
      project.runnerIds = ids;
      project.remoteRunnerHostIds = ids.filter((id) => id !== "local");
    } else if (changes.remoteRunnerHostIds !== undefined) {
      const ids = this.validateProjectRemoteRunnerHosts(changes.remoteRunnerHostIds);
      project.runnerIds = ["local", ...ids];
      project.remoteRunnerHostIds = ids;
    }
  }

  private validateProjectRemoteRunnerHosts(hostIds: string[]): string[] {
    if (!Array.isArray(hostIds)) throw new Error("Project remote runner allowlist must be an array");
    const normalized = [...new Set(hostIds.map((id) => id.trim()).filter(Boolean))];
    for (const hostId of normalized) {
      const host = this.getRemoteHost(hostId);
      if (!host) throw new Error(`Remote host not found: ${hostId}`);
      const unusable = remoteRunnerUnusableReason(host);
      if (unusable) throw new Error(`Remote runner host ${host.alias} cannot run Sessions: ${unusable}`);
    }
    return normalized;
  }

  private validateRunnerIds(ids: string[]): string[] {
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) throw new Error("Runner selection must be an array of IDs");
    const selected = [...new Set(ids.map((id) => id.trim()))];
    if (selected.some((id) => !id)) throw new Error("Runner IDs must not be empty");
    this.validateProjectRemoteRunnerHosts(selected.filter((id) => id !== "local"));
    return selected;
  }

  private registeredRunnerIds(): string[] {
    return ["local", ...this.catalog.remoteHosts.map(host => host.id)];
  }

  effectiveRunnerIds(sessionId: string): string[] {
    const session = this.getSession(sessionId);
    const project = session && this.getProject(session.projectId);
    return project && session ? effectiveRunnerIds(project, session, this.registeredRunnerIds()) : [];
  }

  /** Selection discovery deliberately avoids the credential-decrypting host description API. */
  configurationRunnerResources(): Array<{ id: string; name: string; available: boolean }> {
    const tokenIds = new Set((this.getConfigurationDatabase().prepare("SELECT host_id FROM remote_host_credentials WHERE kind = 'token'").all() as Array<{ host_id: string }>).map(row => row.host_id));
    return [{ id: "local", name: "Built-in local Runner", available: true }, ...this.catalog.remoteHosts.map(host => ({
      id: host.id, name: (host.runnerName ?? host.id).slice(0, 180), available: !remoteRunnerUnusableReason({ ...host, hasToken: tokenIds.has(host.id) }),
    }))];
  }

  configurationRunnerSelection(sessionId: string) {
    const session = this.assertSessionWritable(sessionId);
    const project = this.getProject(session.projectId)!;
    const inherited = session.runnerIds === undefined && session.remoteRunnerHostIds === undefined;
    return { projectRunnerIds: effectiveRunnerIds(project, undefined, this.registeredRunnerIds()).sort(), selectionMode: inherited ? "inherit" as const : "selected" as const,
      runnerIds: inherited ? [] : this.effectiveRunnerIds(sessionId).sort(), effectiveRunnerIds: this.effectiveRunnerIds(sessionId).sort() };
  }

  applyRunnerConfigurationSync(sessionId: string, scope: ConfigurationScope, selectionMode: "inherit" | "selected", runnerIds: string[]): void {
    if (!this.getConfigurationDatabase().isTransaction) throw new Error("Configuration domain writes require the shared transaction");
    const session = this.assertSessionWritable(sessionId);
    if (scope.kind === "project" && scope.id === session.projectId && selectionMode === "selected") {
      this.applyProjectRunnerSelection(this.getProject(session.projectId)!, { runnerIds });
    } else if (scope.kind === "session" && scope.id === session.id) {
      const patch = this.sessionRunnerSelectionPatch(session.projectId, { runnerIds: selectionMode === "inherit" ? null : runnerIds });
      this.applySessionRunnerSelection(session, patch);
      session.updatedAt = new Date().toISOString();
    } else throw new Error("Unsupported Runner configuration scope");
  }

  private sessionRunnerSelectionPatch(projectId: string, changes: Pick<UpdateSessionRequest, "runnerIds" | "remoteRunnerHostIds">): Pick<Session, "runnerIds" | "remoteRunnerHostIds"> {
    const { runnerIds, remoteRunnerHostIds } = changes;
    if (runnerIds === null) return { runnerIds: undefined, remoteRunnerHostIds: undefined };
    if (runnerIds !== undefined) {
      const ids = this.validateRunnerIds(runnerIds);
      return { runnerIds: ids, remoteRunnerHostIds: ids.filter(id => id !== "local") };
    }
    if (remoteRunnerHostIds !== undefined) {
      const hosts = remoteRunnerHostIds === null ? undefined : this.validateSessionRemoteRunnerHosts(projectId, remoteRunnerHostIds);
      return { runnerIds: undefined, remoteRunnerHostIds: hosts };
    }
    return {};
  }

  private applySessionRunnerSelection(session: Session, patch: Pick<Session, "runnerIds" | "remoteRunnerHostIds">): void {
    for (const name of ["runnerIds", "remoteRunnerHostIds"] as const) if (hasOwn(patch, name)) {
      if (patch[name] === undefined) delete session[name];
      else session[name] = patch[name];
    }
  }

  assertSessionAllowsRunner(sessionId: string, runnerId: string): void {
    this.assertSessionWritable(sessionId);
    if (!this.effectiveRunnerIds(sessionId).includes(runnerId)) {
      throw new Error(`Runner ${runnerId} is not allowed by this Session; select an allowed runner_id`);
    }
    if (runnerId !== "local") this.assertSessionAllowsRemoteRunner(sessionId, runnerId);
  }

  /**
   * Session overrides select from the global usable catalog independently of
   * Project defaults. The same host existence/capability checks still apply.
   */
  private validateSessionRemoteRunnerHosts(projectId: string, hostIds: string[]): string[] {
    if (!Array.isArray(hostIds)) throw new Error("Session remote runner allowlist must be an array");
    const project = this.getProject(projectId);
    if (!project) throw new Error("Project not found");
    return this.validateProjectRemoteRunnerHosts(hostIds);
  }

  /**
   * The machines this Session may use right now: its own override when it has
   * one, otherwise the Project defaults, filtered by current host usability.
   * The local entry is handled separately by assertSessionAllowsRunner.
   */
  effectiveRemoteRunnerHosts(sessionId: string): RemoteHostTarget[] {
    const session = this.getSession(sessionId);
    if (!session) return [];
    const project = this.getProject(session.projectId);
    if (!project) return [];
    const selected = this.effectiveRunnerIds(sessionId);
    return selected
      .flatMap((hostId) => {
        const host = this.getRemoteHost(hostId);
        return host && !remoteRunnerUnusableReason(host) ? [host] : [];
      });
  }

  /** The host, when this Session is allowed to use it; throws with the reason otherwise. */
  assertSessionAllowsRemoteRunner(sessionId: string, hostId: string): RemoteHostTarget {
    const host = this.effectiveRemoteRunnerHosts(sessionId).find((candidate) => candidate.id === hostId);
    if (host) return host;
    const known = this.getRemoteHost(hostId);
    const unusable = known ? remoteRunnerUnusableReason(known) : undefined;
    throw new Error(unusable
      ? `Remote runner host ${known!.alias} cannot run this Session: ${unusable}`
      : `Remote runner host ${known?.alias ?? hostId} is not allowed by this Session`);
  }

  getProject(projectId: string): Project | undefined {
    return this.catalog.projects.find((project) => project.id === projectId);
  }

  /** Fail with a sentence a person can act on when an external folder is gone.
   *  It never recreates the directory: that would hide a moved folder behind a
   *  fresh empty workspace. */
  async assertExternalWorkspaceReady(project: Project): Promise<void> {
    if (project.workspaceKind !== "external") return;
    const status = await externalWorkspaceStatus(project.externalRoot, this.dataDir);
    if (status.exists && status.writable) return;
    const reason = status.reason ?? `The external folder for ${project.name} is unavailable`;
    throw new SessionStoreHttpError(`${reason}. Choose the folder again for this Project.`, 409, "EXTERNAL_WORKSPACE_MISSING");
  }

  /** Where the Project's workspace is, and whether it is usable right now. */
  async projectWorkspaceStatus(projectId: string): Promise<{
    workspaceKind: "managed" | "external";
  } & ExternalWorkspaceStatus> {
    const project = this.getProject(projectId);
    if (!project) throw new Error("Project not found");
    if (project.workspaceKind !== "external") {
      return { exists: true, workspaceKind: "managed", writable: true };
    }
    return { workspaceKind: "external", ...(await externalWorkspaceStatus(project.externalRoot, this.dataDir)) };
  }

  /** A Project may not change its workspace folder while a run is bound to it. */
  async assertProjectWorkspaceChangeAllowed(projectId: string): Promise<void> {
    const project = this.getProject(projectId);
    if (!project) throw new Error("Project not found");
    for (const session of this.listSessions(projectId, "all")) {
      const active = (await this.listSessionRuns(session.id))
        .some((run) => (run.status === "queued" || run.status === "running" || run.status === "blocked")
          && !isDeliveredRun(run));
      if (active) {
        throw new SessionStoreHttpError(
          `Project ${project.name} is running. Wait for its runs to finish or stop them before choosing another folder.`,
          409,
          "PROJECT_BUSY",
        );
      }
    }
  }

  /** Point an external Project at another folder. The workspace kind is never
   *  changed here: a managed Project keeps its data-directory workspace. */
  async updateProjectExternalRoot(projectId: string, externalRoot: unknown): Promise<Project> {
    const project = this.getProject(projectId);
    if (!project) throw new Error("Project not found");
    if (project.kind === INBOX_PROJECT_KIND) {
      throw new SessionStoreHttpError("The recent-sessions Project cannot be re-pointed", 409);
    }
    if (project.workspaceKind !== "external") {
      throw new SessionStoreHttpError("Only an external Project's folder can be reassigned", 409);
    }
    const resolved = await resolveExternalWorkspaceRoot(externalRoot, this.dataDir);
    const holder = this.catalog.projects.find((candidate) => candidate.id !== projectId
      && candidate.workspaceKind === "external" && candidate.externalRoot === resolved);
    if (holder) {
      throw new SessionStoreHttpError(`The folder is already the workspace of Project ${holder.name}`, 409);
    }
    await this.assertProjectWorkspaceChangeAllowed(projectId);
    const previousRoot = project.externalRoot;
    await markExternalWorkspaceRoot(this.dataDir, resolved);
    // A newly assigned folder starts without coordination state from an older
    // use of the same path; the caller has already checked no other Project
    // holds it.
    await resetExternalWorkspaceCoordination(this.dataDir, resolved);
    return this.withSettingsMutation(async () => {
      project.externalRoot = resolved;
      await this.saveCatalog();
      if (previousRoot && previousRoot !== resolved) await unmarkExternalWorkspaceRoot(this.dataDir, previousRoot).catch(() => undefined);
      return project;
    });
  }

  listSessions(projectId: string, state: SessionListState = "active"): Session[] {
    return this.catalog.sessions
      .filter((session) => session.projectId === projectId
        && !(session.researchSnapshot?.role === "research_copy" && session.researchSnapshot.state !== "ready")
        && (state === "all" || (state === "archived" ? Boolean(session.archivedAt) : !session.archivedAt)))
      .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async createSession(
    projectId: string,
    title: string,
    input: RuntimeSettingsOverrides | string = {},
    governance: {
      approvalMode?: "always_allow" | "ask_for_dangerous" | "auto";
      autoApplyLowRiskConfiguration?: boolean;
      runnerRecovery?: Session["runnerRecovery"];
      reviewCriteria?: string[];
      reviewMode?: "auto" | "manual";
      remoteRunnerHostIds?: string[];
      runnerIds?: string[];
      specialistId?: string;
    } = {},
    options: {
      allowUnconfiguredModel?: boolean;
      /** A new interactive session can only bind an enabled Specialist. */
      requireEnabledSpecialist?: boolean;
      /** Choose a saved model for a new interactive session when no default is set. */
      selectFallbackModel?: boolean;
      researchSnapshot?: Session["researchSnapshot"];
      restorationSessionId?: string;
    } = {},
  ): Promise<Session> {
    // [F5] createSession reads getModelApiToken synchronously below (the
    // "task model must have a saved API token" check) — on a data dir with
    // ciphertext whose key has not resolved yet (fresh store, no prior
    // secret-surface touch) that read throws "Model credential storage is
    // not initialized" instead of answering. POST /api/projects/:id/sessions
    // matches no secret-surface prefix, so resolve where the read happens.
    await this.ensureSecretKey();
    const project = this.getProject(projectId);
    if (!project) throw new Error("Project not found");
    const settingsOverrides = this.normalizeSettings(typeof input === "string"
      ? { modelId: input, reviewModelId: input }
      : input);
    if (settingsOverrides.defaultApprovalMode !== undefined) throw new SessionStoreHttpError("Approval defaults are only supported at Global and Project scope", 400);
    let resolved = this.resolveSettingsLayers([
      ...this.projectSettingsLayers(project),
      { overrides: settingsOverrides, source: "session" },
    ]);
    if (options.selectFallbackModel && resolved.effective.modelId === undefined
      && settingsOverrides.modelId === undefined) {
      const fallback = this.listModels()[0];
      if (fallback) {
        // Persist only this new session's fallback. Global/Project defaults and
        // existing sessions (including deleted explicit choices) stay intact.
        settingsOverrides.modelId = fallback.id;
        resolved = this.resolveSettingsLayers([
          ...this.projectSettingsLayers(project),
          { overrides: settingsOverrides, source: "session" },
        ]);
      }
    }
    const selectedModel = this.getModel(resolved.effective.modelId);
    if (!selectedModel && !options.allowUnconfiguredModel) {
      throw new SessionStoreHttpError("A task model is required", 400, "SESSION_MODEL_UNAVAILABLE");
    }
    if (selectedModel && !this.getModelApiToken(selectedModel.id)
      && !this.modelAllowsMissingToken(selectedModel) && !options.allowUnconfiguredModel) {
      throw new Error("The task model must have a saved API token");
    }
    const now = new Date().toISOString();
    if (governance.specialistId) {
      const specialist = this.getSpecialist(governance.specialistId);
      if (!specialist) throw new SessionStoreHttpError("Specialist not found", 404, "SPECIALIST_NOT_FOUND");
      if (options.requireEnabledSpecialist && specialist.enabled === false) {
        throw new SessionStoreHttpError("Specialist is disabled", 409, "SPECIALIST_DISABLED");
      }
    }
    if (governance.runnerRecovery !== undefined && governance.runnerRecovery !== "ask" && governance.runnerRecovery !== "fail") {
      throw new SessionStoreHttpError("Invalid Runner recovery policy", 400);
    }
    const runnerIds = governance.runnerIds === undefined ? undefined : this.validateRunnerIds(governance.runnerIds);
    const remoteRunnerHostIds = runnerIds ? runnerIds.filter((id) => id !== "local")
      : governance.remoteRunnerHostIds === undefined ? undefined : this.validateSessionRemoteRunnerHosts(projectId, governance.remoteRunnerHostIds);
    if (project.workspaceKind === "external") {
      // A Session cannot leave the local machine for an external Project, and
      // an explicit remote selection must say so rather than dispatch a run
      // that would look for the user's folder on another host.
      if ((runnerIds && runnerIds.some((id) => id !== "local")) || remoteRunnerHostIds?.length) {
        throw new SessionStoreHttpError("An external workspace Session can only run on the local Runner", 409);
      }
      // The folder is the workspace: creating a Session must not look like it
      // succeeded and then silently rebuild an empty one elsewhere.
      await this.assertExternalWorkspaceReady(project);
    }
    if (options.restorationSessionId && !this.researchRestoration.getStore()) throw new Error("Restoration capability required");
    const sessionId = options.restorationSessionId ?? randomUUID();
    if (this.getSession(sessionId)) throw new Error("Duplicate session id");
    const permissionEpoch = createPermissionEpoch(
      sessionId,
      `Session created; approval mode from ${governance.approvalMode !== undefined ? "explicit Session choice" : resolved.sources.defaultApprovalMode === "unset" ? "built-in Ask" : `${resolved.sources.defaultApprovalMode} default`}`,
      undefined,
      undefined,
      this.currentSandboxNetworkAccess(),
    );
    const session: Session = {
      ...(options.researchSnapshot ? { researchSnapshot: structuredClone(options.researchSnapshot) } : {}),
      approvalMode: governance.approvalMode ?? resolved.effective.defaultApprovalMode ?? "ask_for_dangerous",
      autoApplyLowRiskConfiguration: governance.autoApplyLowRiskConfiguration === true,
      ...(governance.runnerRecovery !== undefined ? { runnerRecovery: governance.runnerRecovery } : {}),
      createdAt: now,
      enabledConnectorIds: [...resolved.effective.enabledConnectorIds],
      enabledSkillIds: [...resolved.effective.enabledSkillIds],
      id: sessionId,
      modelId: resolved.effective.modelId,
      permissionEpochId: permissionEpoch.id,
      projectId,
      reviewModelId: resolved.effective.reviewModelId,
      reviewCriteria: this.normalizeReviewCriteria(governance.reviewCriteria),
      reviewMode: governance.reviewMode === "manual" ? "manual" : "auto",
      ...(remoteRunnerHostIds ? { remoteRunnerHostIds } : {}),
      ...(runnerIds ? { runnerIds } : {}),
      reviewerAutomaticReviewEnabled: DEFAULT_SESSION_REVIEWER_SPECIALIST_SETTINGS.automaticReviewEnabled,
      reviewerSpecialistLevel: DEFAULT_SESSION_REVIEWER_SPECIALIST_SETTINGS.level,
      semanticReviewEnabled: resolved.effective.semanticReviewEnabled,
      settingsOverrides,
      ...(governance.specialistId ? { specialistId: governance.specialistId } : {}),
      title: cleanLabel(title, UNTITLED_SESSION_TITLE),
      updatedAt: now,
    };
    const sessionDataDir = resolve(this.dataDir, "projects", projectId, "sessions", session.id);
    return withWorkspaceAdmission(new VersionStore(this.dataDir), sessionDataDir, async () => {
    await mkdir(resolve(this.dataDir, "messages"), { recursive: true });
    await this.writeArray(this.messagesPath(session.id), []);
    await mkdir(resolve(this.dataDir, "session-runs"), { recursive: true });
    // Through writeArray, not a bare writeFile: everything that lands in this
    // directory has to be visible to whenWritesSettle, and "[]\n" is exactly
    // what writeArray produces for an empty array.
    await this.writeArray(this.sessionRunsPath(session.id), []);
    this.activeRunIndex.delete(session.id);
    await mkdir(sessionDataDir, { recursive: true });
    // An external Project's Session workspace is the user's folder, which is
    // never created, copied or re-pointed here; a managed one keeps its own
    // directory exactly as before.
    if (project.workspaceKind !== "external") await mkdir(resolve(sessionDataDir, "workspace"), { recursive: true });
    this.catalog.permissionEpochs.push(permissionEpoch);
    this.catalog.sessions.push(session);
    await this.saveCatalog();
    return session;
    });
  }

  getSession(sessionId: string): Session | undefined {
    return this.catalog.sessions.find((session) => session.id === sessionId);
  }

  /** Session-scoped Codex credential uses the platform encrypted secret channel. */
  codexApiKey(sessionId: string): string | undefined { return this.runtimeApiKey(sessionId, "codex"); }

  runtimeApiKey(sessionId: string, kind: "codex" | "claude-code" | "acp"): string | undefined {
    const secretId = kind === "codex" ? sessionId : `${kind}:${sessionId}`;
    const row = this.database?.prepare("SELECT encrypted_value FROM specialist_runtime_secrets WHERE session_id = ?")
      .get(secretId) as { encrypted_value: string } | undefined;
    return row && this.secretKey ? decryptSecretValue(this.secretKey, `${kind}:${sessionId}`, row.encrypted_value) : undefined;
  }

  configureCodex(subagentId: string, inputId: string, apiKey: string, fallback?: boolean): void {
    return this.configureRuntime(subagentId, inputId, apiKey, fallback);
  }

  configureRuntime(subagentId: string, inputId: string, apiKey: string, fallback?: boolean): void {
    const child = this.catalog.subagents.find(candidate => candidate.id === subagentId);
    if (!child || child.status !== "running" || child.runtimeInput?.state !== "pending" || child.runtimeInput.id !== inputId) {
      throw new SessionStoreHttpError("Codex configuration request is no longer pending", 409);
    }
    this.assertSessionWritable(child.sessionId);
    const kind = child.runtimeInput!.runtime;
    const secretId = kind === "codex" ? child.sessionId : `${kind}:${child.sessionId}`;
    if (fallback !== undefined && typeof fallback !== "boolean") throw new SessionStoreHttpError("Invalid Codex fallback option", 400);
    const key = typeof apiKey === "string" ? apiKey.trim() : "";
    if (!key || key.length > 16384) throw new SessionStoreHttpError("Codex API key must be 1-16384 characters", 400);
    if (!this.database || !this.secretKey) throw new Error("Secret storage is unavailable");
    this.database.prepare("INSERT INTO specialist_runtime_secrets (session_id, encrypted_value) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET encrypted_value = excluded.encrypted_value")
      .run(secretId, encryptSecretValue(this.secretKey, `${kind}:${child.sessionId}`, key));
    if (fallback !== undefined) child.runtimeOptions = { kind, ...this.getSpecialist(child.specialistId)?.runtime, ...child.runtimeOptions, fallback } as NonNullable<Subagent["runtimeOptions"]>;
    child.runtimeInput.state = "configured";
  }

  listSpecialists(): Specialist[] {
    return structuredClone(this.catalog.specialists).toSorted((left, right) => left.name.localeCompare(right.name));
  }

  getSpecialist(specialistId?: string): Specialist | undefined {
    if (!specialistId) return undefined;
    const specialist = this.catalog.specialists.find((candidate) => candidate.id === specialistId);
    return specialist ? structuredClone(specialist) : undefined;
  }

  private normalizeSpecialistInput(input: CreateSpecialistRequest | UpdateSpecialistRequest): Omit<Specialist, "createdAt" | "id" | "updatedAt"> {
    const name = requiredLabel(input.name, "Specialist name");
    const description = requiredText(input.description, "Specialist description", 500);
    const instructions = input.instructions?.trim();
    if (!instructions || instructions.length > 20_000) throw new Error("Specialist instructions must be 1-20000 characters");
    const enabledSkillIds = [...new Set(input.enabledSkillIds ?? [])];
    const unavailableSkills = enabledSkillIds.filter((id) => !this.skillIds.has(id));
    if (unavailableSkills.length) throw new Error(`Specialist skills are unavailable: ${unavailableSkills.join(", ")}`);
    const connectorIds = [...new Set(input.connectorIds ?? [])];
    const unavailableConnectors = connectorIds.filter((id) => !this.connectorIds.has(id));
    if (unavailableConnectors.length) throw new Error(`Specialist connectors are unavailable: ${unavailableConnectors.join(", ")}`);
    if (input.capabilityAccess !== undefined && input.capabilityAccess !== "all" && input.capabilityAccess !== "specific") {
      throw new Error("Specialist capabilityAccess must be all or specific");
    }
    const capabilityAccess = specialistCapabilityAccess({ capabilityAccess: input.capabilityAccess, connectorIds, enabledSkillIds });
    const examples = input.promptExamples === undefined ? [] : input.promptExamples;
    if (!Array.isArray(examples) || examples.length > 10
      || examples.some((value) => typeof value !== "string" || value.trim() === "" || value.trim().length > 1000)) {
      throw new Error("Specialist prompt examples must contain at most 10 nonempty strings of 1-1000 characters");
    }
    const allowedTools = normalizeSpecialistAllowedTools(input.allowedTools);
    const runtime = normalizeSpecialistRuntime(input.runtime);
    if (allowedTools !== undefined && runtime && runtime.kind !== "native") {
      throw new Error("Specialist allowedTools requires native runtime");
    }
    return { allowedTools, capabilityAccess, connectorIds, description, enabledSkillIds, instructions, name,
      ...(input.promptExamples === undefined ? {} : { promptExamples: examples.map((value) => value.trim()) }),
      runtime };
  }

  async createSpecialist(input: CreateSpecialistRequest): Promise<Specialist> {
    const normalized = this.normalizeSpecialistInput(input);
    if (this.catalog.specialists.some((specialist) => specialist.name.toLocaleLowerCase() === normalized.name.toLocaleLowerCase())) {
      throw new Error("Specialist name already exists");
    }
    const now = new Date().toISOString();
    const specialist: Specialist = { ...normalized, createdAt: now, id: randomUUID(), updatedAt: now };
    this.catalog.specialists.push(specialist);
    await this.saveCatalog();
    return structuredClone(specialist);
  }

  async updateSpecialist(specialistId: string, input: UpdateSpecialistRequest): Promise<Specialist> {
    const specialist = this.catalog.specialists.find((candidate) => candidate.id === specialistId);
    if (!specialist) throw new Error("Specialist not found");
    const touchedCoreField = "name" in input || "description" in input || "instructions" in input
      || "connectorIds" in input || "enabledSkillIds" in input || "capabilityAccess" in input || "runtime" in input || "promptExamples" in input || "allowedTools" in input;
    if (specialist.builtIn) {
      // Built-in specialists are read-only except for the on/off `enabled` toggle.
      if (touchedCoreField) {
        throw new Error("Built-in specialists are read-only; only their enabled flag can be toggled");
      }
      if (input.enabled === undefined) {
        return structuredClone(specialist);
      }
      if (typeof input.enabled !== "boolean") throw new Error("enabled must be a boolean");
      specialist.enabled = input.enabled;
      specialist.updatedAt = new Date().toISOString();
      await this.saveCatalog();
      return structuredClone(specialist);
    }
    if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw new Error("enabled must be a boolean");
    // A flag-only patch must remain usable after an installed skill is removed.
    // Core edits still validate the complete resulting configuration below.
    if (!touchedCoreField) {
      if (input.enabled === undefined) return structuredClone(specialist);
      specialist.enabled = input.enabled;
      specialist.updatedAt = new Date().toISOString();
      await this.saveCatalog();
      return structuredClone(specialist);
    }
    const normalized = this.normalizeSpecialistInput({ ...specialist, ...input });
    if (this.catalog.specialists.some((candidate) => candidate.id !== specialistId
      && candidate.name.toLocaleLowerCase() === normalized.name.toLocaleLowerCase())) {
      throw new Error("Specialist name already exists");
    }
    Object.assign(specialist, normalized, { updatedAt: new Date().toISOString() });
    if (input.enabled !== undefined) specialist.enabled = input.enabled;
    await this.saveCatalog();
    return structuredClone(specialist);
  }

  async deleteSpecialist(specialistId: string): Promise<void> {
    const specialist = this.catalog.specialists.find((candidate) => candidate.id === specialistId);
    if (!specialist) throw new Error("Specialist not found");
    if (specialist.builtIn) throw new Error("Built-in specialists cannot be deleted");
    if (this.catalog.sessions.some((session) => session.specialistId === specialistId)
      || this.catalog.subagents.some((subagent) => subagent.specialistId === specialistId)) {
      throw new Error("Specialist is referenced by a Session or subagent and cannot be deleted");
    }
    this.catalog.specialists = this.catalog.specialists.filter((candidate) => candidate.id !== specialistId);
    await this.saveCatalog();
  }

  listSubagents(sessionId: string): Subagent[] {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return structuredClone(this.catalog.subagents.filter((subagent) => subagent.sessionId === sessionId))
      .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  /** Workflow admission reads lifecycle fields, never copies full trajectories. */
  listSubagentStates(sessionId: string, parentTurnIds: ReadonlySet<string>) {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    const tasks = this.catalog.subagents.filter(task => task.sessionId === sessionId && parentTurnIds.has(task.parentTurnId));
    const bundles = new Map(tasks.flatMap(task => task.handoff?.analysisBundle
      ? [[task.id, task.handoff.analysisBundle] as const] : []));
    const delivery = (task: Subagent) => {
      if (task.handoff?.analysisBundle) return { digest: task.handoff.analysisBundle.digest };
      for (const receipt of task.handoff?.sourceSnapshots ?? []) {
        const bundle = bundles.get(receipt.subagentId);
        if (!bundle || receipt.snapshot.digest !== bundle.digest || !bundle.paths.every(path => receipt.paths.includes(path))) continue;
        const result = task.structuredResult;
        const disposition = task.resultValidation?.status === "passed" && result && typeof result === "object"
          && "disposition" in result && typeof result.disposition === "string" ? result.disposition : undefined;
        return { implementationId: receipt.subagentId, digest: bundle.digest, evaluationId: receipt.snapshotFromTaskId, disposition };
      }
      return undefined;
    };
    return tasks
      .map(task => ({ id: task.id, delivery: delivery(task), createdAt: task.createdAt, parentTurnId: task.parentTurnId,
        specialistId: task.specialistId, input: { specialistId: task.input.specialistId, analysisPhase: task.input.analysisPhase, planTaskId: task.input.planTaskId, planReviewTaskId: task.input.planReviewTaskId },
        status: task.status, turnCount: task.turnCount,
        ...(task.resultValidation ? { resultValidation: { status: task.resultValidation.status } } : {}),
      })).toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  /** One child of a Session, with its steps.
   *
   * The panel shows one child at a time, so a reader opening a record should
   * not pay for copying every sibling's text. Deliberately not implemented as
   * `listSubagents(...).find(...)`: that clones the whole roster before
   * choosing from it, which is the cost this method exists to avoid. */
  getSubagent(sessionId: string, subagentId: string): Subagent | undefined {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    const child = this.catalog.subagents.find(
      (subagent) => subagent.sessionId === sessionId && subagent.id === subagentId,
    );
    return child === undefined ? undefined : structuredClone(child);
  }

  /** Immutable audit references; filter before copying or serializing trajectories. */
  async captureSubagentAuthorities(sessionId: string, subagentId?: string) {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    const records = this.catalog.subagents.filter((child) => child.sessionId === sessionId
      && (subagentId === undefined || child.id === subagentId))
      .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
    if (subagentId !== undefined && records.length !== 1) throw new Error("Subagent not found in Session");
    const versions = new VersionStore(this.dataDir);
    return Promise.all(records.map(async (child) => {
      let record = this.subagentAuthorityRefs.get(child);
      if (!record) {
        record = versions.putRecord("SubagentAuthority", JSON.parse(JSON.stringify(child)));
        this.subagentAuthorityRefs.set(child, record);
        void record.catch(() => this.subagentAuthorityRefs.delete(child));
      }
      return { id: child.id, parentTurnId: child.parentTurnId, status: child.status, record: await record };
    }));
  }

  async createSubagent(
    sessionId: string,
    parentTurnId: string,
    input: SubagentInput,
    execution: {
      maxTurns?: number;
      /** The bound the engine enforces, which is lower than `maxTurns` when the
       *  configured budget is above the engine ceiling (#1106). */
      effectiveMaxTurns?: number;
      model?: ModelRunInfo;
      specialistConfigHash?: string;
      timeoutSeconds?: number;
    } = {},
  ): Promise<Subagent> {
    this.assertSessionWritable(sessionId);
    const description = requiredLabel(input.description, "Subagent description");
    const prompt = input.prompt?.trim();
    if (!prompt || prompt.length > 20_000) throw new Error("Subagent prompt is required and must not exceed 20,000 characters");
    const specialistId = input.specialistId?.trim();
    const validSpecialistId = specialistId && this.getSpecialist(specialistId) ? specialistId : undefined;
    const brief = normalizeSubagentBrief(input.brief, input.brief ? { version: 1 } : {});
    const inputPaths = normalizeSubagentInputPaths(input.inputPaths);
    const inputSources = normalizeSubagentInputSources(input.inputSources);
    const analysisFields = normalizeSubagentAnalysisFields(input);
    const now = new Date().toISOString();
    const normalizedInput = structuredClone(input);
    delete normalizedInput.specialistId;
    delete normalizedInput.inputSources;
    const subagent: Subagent = {
      createdAt: now,
      id: randomUUID(),
      input: {
        ...normalizedInput,
        ...analysisFields,
        ...(brief ? { brief } : {}),
        description,
        ...(inputPaths ? { inputPaths } : {}),
        ...(inputSources?.length ? { inputSources } : {}),
        prompt,
        ...(validSpecialistId ? { specialistId: validSpecialistId } : {}),
        subagentType: input.subagentType?.trim() || "general-purpose",
      },
      maxTurns: execution.maxTurns ?? input.maxTurns ?? DEFAULT_SUBAGENT_MAX_TURNS,
      ...(execution.effectiveMaxTurns !== undefined ? { effectiveMaxTurns: execution.effectiveMaxTurns } : {}),
      ...(execution.model ? { model: structuredClone(execution.model) } : {}),
      parentTurnId,
      sessionId,
      ...(execution.specialistConfigHash ? { specialistConfigHash: execution.specialistConfigHash } : {}),
      ...(validSpecialistId ? { specialistId: validSpecialistId } : {}),
      status: "running",
      steps: [{
        content: [
          `Subagent type: ${input.subagentType?.trim() || "general-purpose"}`,
          `Task: ${description}`,
          ...(brief ? [`Brief v${brief.version ?? 1}`, `Goal: ${brief.goal}`] : []),
        ].join("\n"),
        createdAt: now,
        id: randomUUID(),
        kind: "system",
        status: "completed",
      }],
      timeoutSeconds: execution.timeoutSeconds ?? input.timeoutSeconds ?? DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
      turnCount: 0,
    };
    this.catalog.subagents.push(subagent);
    this.stageSubagent(subagent);
    await this.saveCatalog();
    return structuredClone(subagent);
  }

  async updateSubagent(subagent: Subagent): Promise<Subagent> {
    const index = this.catalog.subagents.findIndex((candidate) => candidate.id === subagent.id);
    if (index < 0) throw new Error("Subagent not found");
    this.catalog.subagents[index] = structuredClone(subagent);
    // One row, not the whole catalog: a step arrives on every model turn, and
    // rewriting every session's record with it made a single step cost a second.
    this.stageSubagent(this.catalog.subagents[index]!);
    await this.saveCatalog();
    return structuredClone(subagent);
  }

  /**
   * Put children a Session already ran into the catalog.
   *
   * A Session that arrives as a recording — the seeded sample is one — replays
   * the run it has on disk, and a run stream keeps its `subagent.updated`
   * snapshots without their steps. The catalog is the one place a finished
   * child's execution is readable, and only a live child writes it, so a
   * Session restored from a recording has to bring its rows along or every
   * child opens on nothing. A row that is already here is left alone.
   */
  async restoreSubagents(subagents: Subagent[]): Promise<void> {
    let added = false;
    for (const subagent of subagents) {
      if (this.catalog.subagents.some((candidate) => candidate.id === subagent.id)) continue;
      const restored = structuredClone(subagent);
      this.catalog.subagents.push(restored);
      this.stageSubagent(restored);
      added = true;
    }
    if (added) await this.saveCatalog();
  }

  /** Archive data only: imported tasks never acquire runnable context or handoffs. */
  async restoreHistoricalSubagent(subagent: Subagent): Promise<void> {
    this.assertSessionWritable(subagent.sessionId);
    const { contextRef: _context, handoff: _handoff, runtimeInput: _input, runtimeOptions: _options, runtimeSessionId: _runtime, ...snapshot } = subagent;
    const restored = structuredClone({ ...snapshot,
      status: snapshot.status === "running" ? "cancelled" : snapshot.status,
      interruptedByRestart: false,
    });
    this.catalog.subagents.push(restored);
    this.stageSubagent(restored);
    await this.saveCatalog();
  }

  async updateSubagentBrief(
    sessionId: string,
    subagentId: string,
    input: UpdateSubagentBriefRequest,
  ): Promise<Subagent> {
    this.assertSessionWritable(sessionId);
    const subagent = this.catalog.subagents.find(
      (candidate) => candidate.id === subagentId && candidate.sessionId === sessionId,
    );
    if (!subagent) throw new SessionStoreHttpError("Subagent not found", 404);
    if (subagent.status === "running") {
      throw new SessionStoreHttpError("Subagent is running; brief cannot be updated until it finishes", 409);
    }
    if (subagent.status === "cancelled" || subagent.status === "timed_out") {
      throw new SessionStoreHttpError(`Subagent is ${subagent.status}; brief cannot be updated`, 409);
    }
    return await this.withSubagentMutation(subagent.id, async () => {
      const latest = this.catalog.subagents.find(
        (candidate) => candidate.id === subagentId && candidate.sessionId === sessionId,
      );
      if (!latest) throw new SessionStoreHttpError("Subagent not found", 404);
      if (latest.status === "running") {
        throw new SessionStoreHttpError("Subagent is running; brief cannot be updated until it finishes", 409);
      }
      if (latest.status === "cancelled" || latest.status === "timed_out") {
        throw new SessionStoreHttpError(`Subagent is ${latest.status}; brief cannot be updated`, 409);
      }
      const previousVersion = latest.input.brief?.version ?? 0;
      const brief = normalizeSubagentBrief(input.brief, { version: previousVersion + 1 });
      if (!brief) throw new SessionStoreHttpError("Subagent brief is required", 400);
      const now = new Date().toISOString();
      const updated: Subagent = {
        ...latest,
        input: { ...latest.input, brief },
        steps: [...latest.steps, {
          content: `Brief updated to v${brief.version}: ${brief.goal}`,
          createdAt: now,
          id: randomUUID(),
          kind: "system",
          status: "completed",
        }],
      };
      const index = this.catalog.subagents.findIndex((candidate) => candidate.id === updated.id);
      this.catalog.subagents[index] = structuredClone(updated);
      this.stageSubagent(this.catalog.subagents[index]!);
      await this.saveCatalog();
      return structuredClone(updated);
    });
  }

  async reconcileWorkspaceFiles(
    sessionId: string,
    files: Array<Pick<WorkspaceFile, "modifiedAt" | "path" | "size">>,
    baseline?: ReadonlyMap<string, string>,
    options: { scanComplete?: boolean; onMutation?: () => void } = {},
  ): Promise<Map<string, WorkspaceFileProvenanceSummary>> {
    if (isEvidenceSessionReadOnly(this.getSession(sessionId)) && !this.isResearchRestoring(sessionId)) {
      const summaries = new Map<string, WorkspaceFileProvenanceSummary>();
      for (const file of files) {
        const source = this.getWorkspaceFileProvenance(sessionId, file.path);
        if (source) summaries.set(file.path, {
          revisionId: source.currentRevision.id, fileId: source.file.id,
          origin: source.currentRevision.origin, recordedAt: source.currentRevision.createdAt,
        });
      }
      return summaries;
    }
    const workspaceRoot = this.workspacePath(sessionId);
    const reconciliationBaseline = baseline ?? this.snapshotWorkspaceFileRevisions(sessionId);
    const normalizedFiles = files.map((file) => ({
      modifiedAt: file.modifiedAt,
      path: normalizeWorkspaceRelativePath(workspaceRoot, file.path),
      size: file.size,
    }));
    return await this.withWorkspaceFileMutation(sessionId, async () => {
      const session = this.getSession(sessionId);
      if (!session) throw new Error("Session not found");
      const scannedPaths = new Set(normalizedFiles.map((file) => file.path));
      const now = new Date().toISOString();
      let changed = false;
      // One pass to index, rather than one search of the 71k-record array per
      // scanned file: a 500-file workspace used to spend ~2.6s here and this
      // runs on every panel refresh.
      const index = buildWorkspaceProvenanceIndex(
        this.catalog.workspaceFileRecords,
        this.catalog.workspaceFileRevisions,
      );

      if (options.scanComplete !== false) {
        for (const record of index.liveBySession.get(sessionId) ?? []) {
          if (reconciliationBaseline.get(record.path) === record.currentRevisionId
            && !scannedPaths.has(record.path)) {
            record.deletedAt = now;
            record.updatedAt = now;
            this.stageWorkspaceFile(record);
            changed = true;
          }
        }
      }

      const summaries = new Map<string, WorkspaceFileProvenanceSummary>();
      for (const file of normalizedFiles) {
        const key = workspaceFilePathKey(sessionId, file.path);
        let record = index.liveByPath.get(key);
        let revision = record ? index.revisionsById.get(record.currentRevisionId) : undefined;
        if (!record || !revision) {
          const fileId = randomUUID();
          revision = {
            artifactVersionIds: [],
            createdAt: now,
            fileId,
            id: randomUUID(),
            modifiedAt: file.modifiedAt,
            origin: "unknown",
            path: file.path,
            projectId: session.projectId,
            sessionId,
            size: file.size,
          };
          record = {
            createdAt: now,
            currentRevisionId: revision.id,
            id: fileId,
            path: file.path,
            projectId: session.projectId,
            sessionId,
            sessionTitle: session.title,
            updatedAt: now,
          };
          this.catalog.workspaceFileRevisions.push(revision);
          this.catalog.workspaceFileRecords.push(record);
          index.liveByPath.set(key, record);
          index.recordsById.set(record.id, record);
          index.revisionsById.set(revision.id, revision);
          index.revisionsByFile.set(revision.fileId, [...(index.revisionsByFile.get(revision.fileId) ?? []), revision]);
          this.stageWorkspaceFile(record);
          this.stageWorkspaceRevision(revision);
          changed = true;
        } else if (reconciliationBaseline.get(file.path) === revision.id
          && (revision.modifiedAt !== file.modifiedAt || revision.size !== file.size)) {
          revision = {
            artifactVersionIds: [],
            createdAt: now,
            fileId: record.id,
            id: randomUUID(),
            modifiedAt: file.modifiedAt,
            origin: "unknown",
            path: file.path,
            projectId: session.projectId,
            sessionId,
            size: file.size,
          };
          this.catalog.workspaceFileRevisions.push(revision);
          index.revisionsById.set(revision.id, revision);
          index.revisionsByFile.set(revision.fileId, [...(index.revisionsByFile.get(revision.fileId) ?? []), revision]);
          record.currentRevisionId = revision.id;
          record.sessionTitle = session.title;
          record.updatedAt = now;
          this.stageWorkspaceFile(record);
          this.stageWorkspaceRevision(revision);
          changed = true;
        }
        summaries.set(file.path, {
          fileId: record.id,
          origin: revision.origin,
          recordedAt: revision.createdAt,
          revisionId: revision.id,
        });
      }
      if (changed) {
        await this.saveCatalog();
        // A preview must know whether its own scan moved the evidence revision,
        // so it can avoid a second whole-tree walk for a write it just caused.
        options.onMutation?.();
      }
      return summaries;
    });
  }

  snapshotWorkspaceFileRevisions(sessionId: string): Map<string, string> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return new Map((this.workspaceProvenance().liveBySession.get(sessionId) ?? [])
      .map((record) => [record.path, record.currentRevisionId]));
  }

  async recordWorkspaceFileRevision(
    sessionId: string,
    input: WorkspaceFileRevisionInput,
  ): Promise<WorkspaceFileRevision> {
    return (await this.recordWorkspaceFileRevisions(sessionId, [input]))[0]!;
  }

  async recordWorkspaceFileRevisions(
    sessionId: string,
    inputs: WorkspaceFileRevisionInput[],
  ): Promise<WorkspaceFileRevision[]> {
    this.assertSessionWritable(sessionId);
    const workspaceRoot = this.workspacePath(sessionId);
    const prepared = inputs.map((input) => {
      const path = normalizeWorkspaceRelativePath(workspaceRoot, input.path);
      if (!Number.isSafeInteger(input.size) || input.size < 0) throw new Error("Workspace file size is invalid");
      if (!input.modifiedAt || Number.isNaN(Date.parse(input.modifiedAt))) {
        throw new Error("Workspace file modification time is invalid");
      }
      if (input.contentHash && !/^[a-f0-9]{64}$/.test(input.contentHash)) {
        throw new Error("Workspace file content hash is invalid");
      }
      return { input, path };
    });
    if (!prepared.length) return [];
    return await this.withWorkspaceFileMutation(sessionId, async () => {
      const session = this.getSession(sessionId);
      if (!session) throw new Error("Session not found");
      // A tool that writes a batch of files used to search both arrays once per
      // file; the index is built once here and kept current as rows are added.
      const index = buildWorkspaceProvenanceIndex(
        this.catalog.workspaceFileRecords,
        this.catalog.workspaceFileRevisions,
      );
      for (const { input } of prepared) {
        const parentRevision = input.parentRevisionId ? index.revisionsById.get(input.parentRevisionId) : undefined;
        if (input.parentRevisionId && parentRevision?.projectId !== session.projectId) {
          throw new Error("Workspace file parent revision must belong to the same Project");
        }
        if (input.artifactVersionId && !this.catalog.artifactVersions.some((candidate) =>
          candidate.id === input.artifactVersionId && candidate.projectId === session.projectId)) {
          throw new Error("Workspace file Artifact version must belong to the same Project");
        }
      }
      let catalogChanged = false;
      const revisions: WorkspaceFileRevision[] = [];
      // Resolve order inside the same metadata barrier as the pointer update.
      // An unreceipted writer observes the current head (and wins ties), so a
      // prior execution cannot overwrite its projection while it commits.
      const refs = await RefStore.open(new VersionStore(this.dataDir));
      const publicationSequences = new Map<WorkspaceFileRevisionInput, number>();
      try {
        for (const { input, path } of prepared) {
          const root = await realpath(this.workspaceLocation(sessionId, path).root);
          const sequence = refs.publicationSequence(workspaceHeadName(root), input.publicationVersion);
          if (input.publicationVersion && sequence === undefined) throw new Error("Workspace publication receipt is not rooted in this Workspace");
          publicationSequences.set(input, sequence ?? 0);
        }
      } finally { refs.close(); }
      for (const { input, path } of prepared) {
        // Finalization can be retried after a later writer has already advanced
        // this path. Reuse the original execution revision without moving the
        // current pointer backwards or minting another output revision.
        const prior = input.mode === "write" && input.executionRunId
          ? this.catalog.workspaceFileRevisions.find((candidate) => candidate.sessionId === sessionId
            && candidate.path === path && candidate.executionRunId === input.executionRunId)
          : undefined;
        if (prior) {
          if (prior.contentHash !== input.contentHash || prior.size !== input.size
            || prior.origin !== input.origin || prior.runId !== input.runId
            || prior.toolCallId !== input.toolCallId || prior.toolName !== input.toolName
            || prior.subagentId !== input.subagentId) {
            throw new Error("EXECUTION_RESULT_CONFLICT: Workspace execution output changed");
          }
          // A prior save may have failed after mutating the in-memory catalog.
          // Reflush it before acknowledging an idempotent recovery commit.
          catalogChanged = true;
          revisions.push(structuredClone(prior));
          continue;
        }
        const parent = input.parentRevisionId
          ? index.revisionsById.get(input.parentRevisionId)
          : undefined;
        const key = workspaceFilePathKey(sessionId, path);
        let record = index.liveByPath.get(key);
        const current = record ? index.revisionsById.get(record.currentRevisionId) : undefined;
        const sameObservedState = current
          && current.size === input.size
          && current.modifiedAt === input.modifiedAt
          && (!input.contentHash || !current.contentHash || current.contentHash === input.contentHash);

        if (current && input.mode === "observe" && sameObservedState) {
          revisions.push(structuredClone(current));
          continue;
        }
        if (current && input.mode === "link" && sameObservedState) {
          let revised = false;
          if (input.contentHash && !current.contentHash) {
            current.contentHash = input.contentHash;
            revised = true;
          }
          if (input.artifactVersionId && !current.artifactVersionIds.includes(input.artifactVersionId)) {
            current.artifactVersionIds.push(input.artifactVersionId);
            revised = true;
          }
          if (revised) {
            catalogChanged = true;
            this.stageWorkspaceRevision(current);
          }
          revisions.push(structuredClone(current));
          continue;
        }

        const now = new Date().toISOString();
        const fileId = record?.id ?? randomUUID();
        const contentHash = input.contentHash ?? parent?.contentHash;
        const revision: WorkspaceFileRevision = {
          publicationSequence: publicationSequences.get(input)!,
          artifactVersionIds: input.artifactVersionId ? [input.artifactVersionId] : [],
          ...(contentHash ? { contentHash } : {}),
          createdAt: now,
          ...(input.executionRunId ? { executionRunId: input.executionRunId } : {}),
          fileId,
          id: randomUUID(),
          modifiedAt: input.modifiedAt,
          origin: input.origin,
          ...(input.originMeta ? { originMeta: structuredClone(input.originMeta) } : {}),
          ...(parent ? { parentRevisionId: parent.id } : {}),
          path,
          projectId: session.projectId,
          ...(input.runId ? { runId: input.runId } : {}),
          sessionId,
          size: input.size,
          ...(input.subagentId ? { subagentId: input.subagentId } : {}),
          ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
          ...(input.toolName ? { toolName: input.toolName } : {}),
        };
        this.catalog.workspaceFileRevisions.push(revision);
        index.revisionsById.set(revision.id, revision);
        index.revisionsByFile.set(revision.fileId, [...(index.revisionsByFile.get(revision.fileId) ?? []), revision]);
        this.stageWorkspaceRevision(revision);
        if (!record) {
          record = {
            createdAt: now,
            currentRevisionId: revision.id,
            id: fileId,
            path,
            projectId: session.projectId,
            sessionId,
            sessionTitle: session.title,
            updatedAt: now,
          };
          this.catalog.workspaceFileRecords.push(record);
          index.liveByPath.set(key, record);
          index.recordsById.set(record.id, record);
          this.stageWorkspaceFile(record);
        } else if (!input.publicationVersion || !current || (publicationSequences.get(input)! > (current.publicationSequence ?? -1))) {
          record.currentRevisionId = revision.id;
          record.sessionTitle = session.title;
          record.updatedAt = now;
          this.stageWorkspaceFile(record);
        }
        catalogChanged = true;
        revisions.push(structuredClone(revision));
      }
      if (catalogChanged) await this.saveCatalog();
      return revisions;
    });
  }

  /** Restore archive metadata after all artifact versions and sessions exist. */
  async restoreWorkspaceFileProvenance(sessionId: string, snapshots: WorkspaceFileProvenance[]): Promise<void> {
    const session = this.assertSessionWritable(sessionId);
    await this.withWorkspaceFileMutation(sessionId, async () => {
      for (const snapshot of snapshots) {
        const file = snapshot.file;
        const path = normalizeWorkspaceRelativePath(this.workspacePath(sessionId), file.path);
        const revisions = [...snapshot.revisions.filter((row) => row.id !== snapshot.currentRevision.id), snapshot.currentRevision];
        if (file.sessionId !== sessionId || file.projectId !== session.projectId || file.path !== path
          || !savedWorkspaceFileRecord(file) || revisions.some((row) => !savedWorkspaceFileRevision(row))
          || file.currentRevisionId !== snapshot.currentRevision.id
          || revisions.some((row) => row.sessionId !== sessionId || row.projectId !== session.projectId || row.fileId !== file.id || row.path !== path
            || row.artifactVersionIds.some((id) => !this.catalog.artifactVersions.some((version) => version.id === id && version.projectId === session.projectId)))) {
          throw new Error("Invalid imported workspace provenance");
        }
        const previous = this.catalog.workspaceFileRecords.filter((row) => row.sessionId === sessionId && row.path === path);
        const previousIds = new Set(previous.map((row) => row.id));
        for (const row of previous) {
          this.pendingWorkspaceFiles.delete(row.id);
          this.deletedWorkspaceFiles.add(row.id);
        }
        for (const row of this.catalog.workspaceFileRevisions) {
          if (!previousIds.has(row.fileId)) continue;
          this.pendingWorkspaceRevisions.delete(row.id);
          this.deletedWorkspaceRevisions.add(row.id);
        }
        this.catalog.workspaceFileRecords = this.catalog.workspaceFileRecords.filter((row) => !previousIds.has(row.id));
        this.catalog.workspaceFileRevisions = this.catalog.workspaceFileRevisions.filter((row) => !previousIds.has(row.fileId));
        const restoredFile = structuredClone({ ...file, sessionTitle: session.title });
        const restoredRevisions = structuredClone(revisions);
        this.catalog.workspaceFileRecords.push(restoredFile);
        this.catalog.workspaceFileRevisions.push(...restoredRevisions);
        this.stageWorkspaceFile(restoredFile);
        for (const revision of restoredRevisions) this.stageWorkspaceRevision(revision);
      }
      await this.saveCatalog();
    });
  }

  getWorkspaceFileProvenance(sessionId: string, pathInput: string): WorkspaceFileProvenance | undefined {
    const session = this.getSession(sessionId);
    if (!session) return undefined;
    const path = normalizeWorkspaceRelativePath(this.workspacePath(sessionId), pathInput);
    const index = this.workspaceProvenance();
    const file = index.liveByPath.get(workspaceFilePathKey(sessionId, path));
    if (!file) return undefined;
    const currentRevision = index.revisionsById.get(file.currentRevisionId);
    if (!currentRevision || currentRevision.fileId !== file.id) return undefined;
    const revisions = (index.revisionsByFile.get(file.id) ?? [])
      .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
    const sourceSessionFor = (record: WorkspaceFileRecord) => {
      const liveSession = this.catalog.sessions.find((candidate) => candidate.id === record.sessionId);
      return {
        deleted: !liveSession,
        id: record.sessionId,
        title: liveSession?.title ?? record.sessionTitle,
      };
    };
    const lineage: WorkspaceFileProvenance["lineage"] = [];
    const visited = new Set<string>();
    let parentRevisionId = currentRevision.parentRevisionId;
    while (parentRevisionId && lineage.length < 20 && !visited.has(parentRevisionId)) {
      visited.add(parentRevisionId);
      const parentRevision = index.revisionsById.get(parentRevisionId);
      if (!parentRevision || parentRevision.projectId !== session.projectId) break;
      const parentFile = index.recordsById.get(parentRevision.fileId);
      if (!parentFile) break;
      lineage.push({
        fileId: parentFile.id,
        origin: parentRevision.origin,
        path: parentRevision.path,
        revisionId: parentRevision.id,
        session: sourceSessionFor(parentFile),
      });
      parentRevisionId = parentRevision.parentRevisionId;
    }
    const artifacts = currentRevision.artifactVersionIds.flatMap((versionId) => {
      const version = this.catalog.artifactVersions.find((candidate) =>
        candidate.id === versionId && candidate.projectId === session.projectId);
      if (!version) return [];
      const artifact = this.catalog.artifacts.find((candidate) => candidate.id === version.artifactId);
      if (!artifact) return [];
      return [{ artifactId: artifact.id, name: artifact.name, version: version.version, versionId }];
    });
    return structuredClone({
      artifacts,
      currentRevision,
      file,
      lineage,
      revisions,
      sourceSession: sourceSessionFor(file),
    });
  }

  listArtifacts(sessionId: string): ScientificArtifact[] {
    const session = this.getSession(sessionId);
    if (!session) throw new Error("Session not found");
    const produced = new Set(this.catalog.artifactVersions.filter((version) => version.sessionId === sessionId).map((version) => version.artifactId));
    return this.listProjectArtifacts(session.projectId).filter((artifact) => artifact.createdInSessionId === sessionId || produced.has(artifact.id));
  }

  /**
   * Every version of every Artifact visible in this Session's catalog.
   *
   * Returns the same `{ artifact, version }` pairs a client previously built by
   * calling `listArtifacts` and then `listArtifactVersions` once per Artifact,
   * avoiding the N×M request fan-out when listing many Sessions.
   */
  listSessionArtifactDirectory(sessionId: string): SessionArtifactOutput[] {
    const session = this.getSession(sessionId);
    if (!session) throw new SessionStoreHttpError("Session not found", 404);
    const artifactsById = new Map(this.listArtifacts(sessionId).map((artifact) => [artifact.id, artifact]));
    const outputs = this.catalog.artifactVersions.flatMap((version) => {
      const artifact = artifactsById.get(version.artifactId);
      return artifact ? [{ artifact, version } satisfies SessionArtifactOutput] : [];
    });
    return structuredClone(outputs).toSorted((left, right) =>
      left.version.createdAt.localeCompare(right.version.createdAt)
      || left.version.version - right.version.version,
    );
  }

  /**
   * Declared Artifact versions that this Session's agent or subagents produced.
   *
   * The project-level Artifact catalog intentionally represents the latest
   * logical product, while a conversation needs the exact version generated in
   * one Session. `turnId` is required because older or user-uploaded versions
   * cannot be safely attached to a chat Run.
   */
  listSessionArtifactOutputs(sessionId: string): SessionArtifactOutput[] {
    const session = this.getSession(sessionId);
    if (!session) throw new SessionStoreHttpError("Session not found", 404);
    const artifactsById = new Map(this.catalog.artifacts
      .filter((artifact) => artifact.projectId === session.projectId && !artifact.deletedAt)
      .map((artifact) => [artifact.id, artifact]));
    const outputs = this.catalog.artifactVersions.flatMap((version) => {
      if (version.projectId !== session.projectId || version.sessionId !== sessionId || !version.turnId) return [];
      const artifact = artifactsById.get(version.artifactId);
      return artifact ? [{ artifact, version } satisfies SessionArtifactOutput] : [];
    });
    return structuredClone(outputs).toSorted((left, right) =>
      left.version.createdAt.localeCompare(right.version.createdAt)
      || left.version.version - right.version.version,
    );
  }

  listProjectArtifacts(projectId: string): ScientificArtifact[] {
    if (!this.getProject(projectId)) throw new Error("Project not found");
    return structuredClone(this.catalog.artifacts.filter((artifact) => artifact.projectId === projectId && !artifact.deletedAt
      && (!this.getSession(artifact.createdInSessionId)?.researchSnapshot
        || this.getSession(artifact.createdInSessionId)?.researchSnapshot?.state === "ready"
        || this.isResearchRestoring(artifact.createdInSessionId))))
      .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  getArtifact(sessionId: string, artifactId: string): ScientificArtifact | undefined {
    const session = this.getSession(sessionId);
    if (!session) return undefined;
    return this.getProjectArtifact(session.projectId, artifactId);
  }

  getProjectArtifact(projectId: string, artifactId: string): ScientificArtifact | undefined {
    const artifact = this.catalog.artifacts.find((candidate) => candidate.id === artifactId && candidate.projectId === projectId);
    return artifact ? structuredClone(artifact) : undefined;
  }

  async deleteArtifact(projectId: string, artifactId: string): Promise<ScientificArtifact> {
    if (!this.getProject(projectId)) throw new SessionStoreHttpError("Project not found", 404);
    const artifact = this.catalog.artifacts.find((candidate) => candidate.id === artifactId && candidate.projectId === projectId);
    if (!artifact) throw new SessionStoreHttpError("Artifact not found", 404);
    this.assertSessionWritable(artifact.createdInSessionId);
    if (artifact.deletedAt) return structuredClone(artifact);
    const now = new Date().toISOString();
    artifact.deletedAt = now;
    artifact.updatedAt = now;
    await this.saveCatalog();
    return structuredClone(artifact);
  }

  /**
   * Refuse a name that would create a second Artifact aliasing one physical
   * workspace path. Exact same-name publishing is allowed: it appends to the
   * existing chain. Callers that write a file first (upload/user-file routes)
   * use this before the write so a refusal cannot overwrite existing bytes.
   */
  assertArtifactNameAvailable(sessionId: string, logicalName: string): void {
    const session = this.getSession(sessionId);
    if (!session) throw new SessionStoreHttpError("Session not found", 404);
    // createArtifactVersion trims before it stores the name. Do the same here:
    // a trailing space (which Windows ignores on disk) must not slip past the
    // route's preflight and only fail after the file was written.
    const name = logicalName.trim();
    if (!name) throw new SessionStoreHttpError("Artifact name must not be empty", 400, "ARTIFACT_NAME_INVALID");
    const collision = this.artifactNameCollision(sessionId, session.projectId, name);
    if (!collision) return;
    const current = this.catalog.artifactVersions.find((version) =>
      version.artifactId === collision.id && version.projectId === session.projectId && version.version === collision.currentVersion)
      ?? this.catalog.artifactVersions
        .filter((version) => version.artifactId === collision.id && version.projectId === session.projectId)
        .reduce<ScientificArtifactVersion | undefined>((newest, version) =>
          !newest || version.version > newest.version ? version : newest, undefined);
    const continueAdvice = current
      ? `To continue that existing Artifact deliberately (only when this work is a revision of it), pass artifact_id=${JSON.stringify(collision.id)} and base_version_id=${JSON.stringify(current.id)} (the base makes a stale write fail instead of overwriting).`
      : `To continue that existing Artifact deliberately (only when this work is a revision of it), pass its artifact_id=${JSON.stringify(collision.id)}.`;
    throw new SessionStoreHttpError(
      `ARTIFACT_NAME_COLLISION: ${JSON.stringify(name)} and existing Artifact ${collision.id} (${JSON.stringify(collision.name)}) name the same path on a case-insensitive filesystem. `
      + `Use the existing spelling ${JSON.stringify(collision.name)} to publish a new version, or rename this file so the two names no longer collide. ${continueAdvice}`,
      409,
      "ARTIFACT_NAME_COLLISION",
    );
  }

  private artifactNameCollision(sessionId: string, projectId: string, logicalName: string): ScientificArtifact | undefined {
    const key = artifactNameKey(logicalName);
    return this.catalog.artifacts.find((candidate) =>
      candidate.projectId === projectId && !candidate.deletedAt
      && candidate.name !== logicalName
      && artifactNameKey(candidate.name) === key
      && this.artifactSharesResearchScope(sessionId, candidate.createdInSessionId));
  }

  getArtifactByName(sessionId: string, name: string): ScientificArtifact | undefined {
    const session = this.getSession(sessionId);
    if (!session) return undefined;
    const key = artifactNameKey(name);
    // Names written before the case-insensitive identity guard can still differ
    // only by case. Resolve them by their shared key so the Artifact stays
    // readable, but prefer the exact spelling requested (this Session first,
    // then the shared scope) over this Session's case-only row: a caller asking
    // for REPORT.md must not receive our report.md when another row spells it
    // exactly.
    const candidates = this.catalog.artifacts.filter((candidate) => candidate.projectId === session.projectId
      && artifactNameKey(candidate.name) === key && !candidate.deletedAt);
    const artifact = candidates.find((candidate) => candidate.name === name && candidate.createdInSessionId === sessionId)
      ?? candidates.find((candidate) => candidate.name === name && this.artifactSharesResearchScope(sessionId, candidate.createdInSessionId))
      ?? candidates.find((candidate) => candidate.createdInSessionId === sessionId)
      ?? candidates.find((candidate) => this.artifactSharesResearchScope(sessionId, candidate.createdInSessionId));
    return artifact ? structuredClone(artifact) : undefined;
  }

  private artifactSharesResearchScope(sessionId: string, ownerId: string): boolean {
    const source = this.getSession(sessionId)?.researchSnapshot;
    const owner = this.getSession(ownerId)?.researchSnapshot;
    return !source && !owner || Boolean(source && owner && source.operationId === owner.operationId);
  }

  listArtifactVersions(sessionId: string, artifactId: string): ScientificArtifactVersion[] {
    const session = this.getSession(sessionId);
    if (!session) throw new SessionStoreHttpError("Session not found", 404);
    return this.listProjectArtifactVersions(session.projectId, artifactId);
  }

  listProjectArtifactVersions(projectId: string, artifactId: string): ScientificArtifactVersion[] {
    if (!this.getProjectArtifact(projectId, artifactId)) throw new SessionStoreHttpError("Artifact not found", 404);
    return structuredClone(this.catalog.artifactVersions.filter((version) => version.artifactId === artifactId))
      .toSorted((left, right) => left.version - right.version);
  }

  getArtifactVersion(sessionId: string, versionId: string): ScientificArtifactVersion | undefined {
    const session = this.getSession(sessionId);
    if (!session) return undefined;
    return this.getProjectArtifactVersion(session.projectId, versionId);
  }

  getProjectArtifactVersion(projectId: string, versionId: string): ScientificArtifactVersion | undefined {
    const version = this.catalog.artifactVersions.find((candidate) => candidate.id === versionId && candidate.projectId === projectId);
    return version ? structuredClone(version) : undefined;
  }

  /** The newest version of a report-style artifact (markdown/latex/report)
   * in a session. Used to back-fill chip references after declare_claim runs,
   * because the report file is written (and its version created) BEFORE
   * declare_claim produces the chip_map — see the provenance recorder. */
  latestReportVersion(sessionId: string): { artifactId: string; versionId: string } | undefined {
    const reportKinds = new Set(["markdown", "latex", "report"]);
    const session = this.getSession(sessionId);
    if (!session) return undefined;
    const reportArtifacts = this.catalog.artifacts
      .filter((artifact) => artifact.projectId === session.projectId && !artifact.deletedAt && reportKinds.has(artifact.kind))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    for (const artifact of reportArtifacts) {
      const versions = this.catalog.artifactVersions
        .filter((version) => version.artifactId === artifact.id && version.sessionId === sessionId)
        .sort((left, right) => right.version - left.version);
      const latest = versions[0];
      if (latest) return { artifactId: artifact.id, versionId: latest.id };
    }
    return undefined;
  }

  /** Back-fill chip references onto a report version after declare_claim
   * produced its chip_map. Idempotent: callers skip when references already
   * set. Persists immediately so chips survive reloads. */
  updateArtifactVersionReferences(sessionId: string, versionId: string, references: ComposerReference[]): void {
    const version = this.catalog.artifactVersions
      .find((candidate) => candidate.id === versionId && candidate.sessionId === sessionId);
    if (!version) return;
    version.references = structuredClone(references);
    void this.saveCatalog();
  }

  /** Non-destructive snapshot of the chip references on the newest report
   * version (markdown/latex/report). Returns the cloned list so a caller can
   * copy them onto the assistant message that carries the same report prose —
   * the message is what the conversation transcript renders when a run has no
   * replayable timeline (failed run, empty assistantMessageId), and without
   * these references its [alias] tokens would render as plain text. Empty
   * when the session has no report version or the version carries no chips. */
  latestReportReferences(sessionId: string): ComposerReference[] {
    const latest = this.latestReportVersion(sessionId);
    if (!latest) return [];
    const version = this.getArtifactVersion(sessionId, latest.versionId);
    return structuredClone(version?.references ?? []);
  }

  /** Mark a steer that no model request carried. It remains in the
   *  transcript, but the next run's prompt must not replay it: the client
   *  queues the same words, and both copies would reach the model. */
  async markSteerRejected(sessionId: string, messageId: string): Promise<void> {
    await this.mutateArray<ChatMessage, void>(this.messagesPath(sessionId), messages => {
      const message = messages.find((candidate) => candidate.id === messageId);
      if (message?.kind === "steer" && message.steerStatus === undefined) message.steerStatus = "rejected";
    });
  }

  /** Back-fill chip references onto an assistant message so the conversation
   * transcript renders [alias] tokens as clickable chips the same way the
   * report Artifact preview does. Persists immediately so chips survive
   * reloads. No-op when the message is gone or already carries references. */
  async updateMessageReferences(sessionId: string, messageId: string, references: ComposerReference[]): Promise<void> {
    if (!references.length) return;
    await this.mutateArray<ChatMessage, void>(this.messagesPath(sessionId), messages => {
      const message = messages.find((candidate) => candidate.id === messageId);
      if (!message || message.references?.length) return;
      message.references = structuredClone(references);
    });
  }

  /**
   * #1660/#1300: the newest stored version by number. `artifact.currentVersion`
   * may lag behind the versions on disk, so it is never the parent of a
   * continuation.
   */
  private newestArtifactVersion(projectId: string, artifactId: string): ScientificArtifactVersion | undefined {
    return this.catalog.artifactVersions.reduce<ScientificArtifactVersion | undefined>(
      (newest, candidate) => (candidate.artifactId === artifactId && candidate.projectId === projectId
        && (!newest || candidate.version > newest.version)) ? candidate : newest,
      undefined,
    );
  }

  /**
   * #1300: allocation never trusts `artifact.currentVersion`, which can lag
   * behind the versions on disk, and it never hands out a number that is already
   * stored for this Artifact.
   */
  private nextArtifactVersionNumber(artifact: ScientificArtifact): number {
    const pointer = Number.isSafeInteger(artifact.currentVersion) && artifact.currentVersion > 0 ? artifact.currentVersion : 0;
    let highest = 0;
    const taken = new Set<number>();
    for (const version of this.catalog.artifactVersions) {
      if (version.artifactId !== artifact.id) continue;
      if (typeof version.version === "number" && Number.isSafeInteger(version.version) && version.version > 0) {
        taken.add(version.version);
        highest = Math.max(highest, version.version);
      }
    }
    let next = Math.max(highest, pointer) + 1;
    while (taken.has(next)) next += 1;
    return next;
  }

  async createArtifactVersion(input: {
    artifactId?: string;
    baseVersionId?: string;
    publicationId?: string;
    content: CasObjectRef;
    description?: string;
    executionRunIds?: string[];
    inputArtifactVersionIds?: string[];
    kind: ScientificArtifactKind;
    logicalName: string;
    mediaType: string;
    origin?: ArtifactOrigin;
    originMeta?: ArtifactOriginMeta;
    /** Chip references for a report version (alias → graph node). Persisted on
     * the version so chips survive reloads; absent on non-report versions. */
    references?: ComposerReference[];
    sessionId: string;
    sourcePath?: string;
    title?: string;
    turnId?: string;
    /** Importers can preserve same-named products as independent Session artifacts. */
    forceNewArtifact?: boolean;
    /** Caller explicitly wants a new version number even when the bytes match
     * the newest version (for example an annotation-only republish). Without
     * it, an explicit publish of an unchanged body is a no-op (#1317). */
    forceNewVersion?: boolean;
    /** Server restoration only; preallocated identities resolve forward references. */
    restorationIds?: { artifactId: string; versionId: string };
  }): Promise<{ artifact: ScientificArtifact; version: ScientificArtifactVersion }> {
    this.assertSessionWritable(input.sessionId);
    if (input.restorationIds && !this.isResearchRestoring(input.sessionId)) throw new Error("Restoration capability required");
    const session = this.getSession(input.sessionId)!;
    const projectId = session.projectId;
    const logicalName = input.logicalName?.trim();
    if (!logicalName || logicalName.startsWith("/") || logicalName.includes("\0") || logicalName.includes("\n")
      || logicalName.split("/").some((part) => !part || part === "." || part === "..") || logicalName.length > 2_000) {
      throw new Error("Artifact logical name must be a safe relative workspace path");
    }
    const allowedKinds = SCIENTIFIC_ARTIFACT_KIND_SET;
    if (!allowedKinds.has(input.kind)) throw new Error("Unsupported scientific artifact kind");
    if (!/^[a-f0-9]{64}$/.test(input.content.hash) || !Number.isSafeInteger(input.content.size) || input.content.size < 0) {
      throw new Error("Artifact content reference is invalid");
    }
    if (!!input.artifactId !== !!input.baseVersionId) throw new Error("artifactId and baseVersionId are required together");
    const explicit = input.artifactId ? this.catalog.artifacts.find(a =>
      a.id === input.artifactId && a.projectId === projectId && !a.deletedAt) : undefined;
    if (input.artifactId && !explicit) throw new Error("Artifact not found in this Project");
    if (explicit && !this.artifactSharesResearchScope(input.sessionId, explicit.createdInSessionId)) throw new SessionStoreHttpError("请在当前研究会话中创建独立产物，不能改写另一个研究副本。", 409);
    if (explicit && isEvidenceSessionReadOnly(this.getSession(explicit.createdInSessionId)) && !this.isResearchRestoring(explicit.createdInSessionId)) throw new SessionEvidenceLockedError();
    const base = input.baseVersionId ? this.catalog.artifactVersions.find(v =>
      v.id === input.baseVersionId && v.artifactId === explicit?.id && v.projectId === projectId) : undefined;
    if (input.baseVersionId && !base) throw new Error("Artifact base version not found");
    if (explicit && input.publicationId) {
      const prior = this.catalog.artifactVersions.find(v => v.artifactId === explicit.id &&
        v.sessionId === input.sessionId && v.publicationId === input.publicationId);
      if (prior) {
        if (prior.baseVersionId !== input.baseVersionId || prior.content.hash !== input.content.hash || prior.content.size !== input.content.size)
          throw new Error("ARTIFACT_PUBLICATION_CONFLICT: retry changed the published content or base version");
        await this.saveCatalog();
        return { artifact: structuredClone(explicit), version: structuredClone(prior) };
      }
    }
    // No await between this compare and catalog mutation: one SessionStore owns
    // the catalog; saveCatalog serializes its durable SQLite transactions.
    if (explicit && base?.version !== explicit.currentVersion)
      throw new Error("ARTIFACT_VERSION_CONFLICT: Artifact changed since the base version; local file preserved");
    const dependencies = [...new Set([...(input.inputArtifactVersionIds ?? []), ...(base ? [base.id] : [])])];
    if (dependencies.some((id) => !this.catalog.artifactVersions.some((version) => version.id === id && version.projectId === projectId))) {
      throw new Error("Artifact dependency must reference a version in the same Project");
    }
    const now = new Date().toISOString();
    const implicitCandidates = explicit || input.forceNewArtifact ? [] : this.catalog.artifacts.filter((candidate) =>
      candidate.projectId === projectId && candidate.name === logicalName && !candidate.deletedAt
      && this.artifactSharesResearchScope(input.sessionId, candidate.createdInSessionId)
      && (!isEvidenceSessionReadOnly(this.getSession(candidate.createdInSessionId)) || this.isResearchRestoring(candidate.createdInSessionId)));
    // Prefer the Artifact this Session already created, as getArtifactByName
    // does. Without that order, new_artifact=true could publish a Session's own
    // product and the next path-only declaration in the same Session would still
    // resolve to the other Session's older same-named Artifact and be refused.
    const implicit = implicitCandidates.find((candidate) => candidate.createdInSessionId === input.sessionId)
      ?? implicitCandidates[0];
    // A path-only agent declaration used to join any same-named Artifact in the
    // Project, whichever Session had created it: a fresh conversation's first
    // product silently became v4 of another conversation's chain, and the
    // owning Session's product changed underneath it. The chain stays
    // Project-level, but the join is now a decision: continue deliberately with
    // the resolved artifact_id plus its current version as base_version_id (so
    // CAS applies), or ask for a separate Artifact. Without this gate the tool
    // error could not be answered at all, because artifact_id and
    // base_version_id must be supplied together. Uploads (and other explicit
    // non-agent origins) keep their documented Project-chain behaviour: the
    // user chose that file, and the upload surface has its own conflict policy.
    if ((input.origin ?? "llm_declared") === "llm_declared"
      && implicit && implicit.createdInSessionId !== input.sessionId) {
      // The current version record may be missing from the catalog; fall back to
      // the newest stored version so the suggested base_version_id is never an
      // empty string (the tool schema requires at least one character).
      const current = this.catalog.artifactVersions.find((version) =>
        version.artifactId === implicit.id && version.projectId === projectId && version.version === implicit.currentVersion)
        ?? this.catalog.artifactVersions
          .filter((version) => version.artifactId === implicit.id && version.projectId === projectId)
          .reduce<ScientificArtifactVersion | undefined>((newest, version) =>
            !newest || version.version > newest.version ? version : newest, undefined);
      const continueAdvice = current
        ? `If you are deliberately revising that Artifact, call declare_artifact with path plus artifact_id=${JSON.stringify(implicit.id)} and base_version_id=${JSON.stringify(current.id)} `
          + `(the base makes a stale write fail instead of overwriting). `
        : `If you are deliberately revising that Artifact, call declare_artifact with path plus artifact_id=${JSON.stringify(implicit.id)}. `;
      throw new SessionStoreHttpError(
        `ARTIFACT_SESSION_CONFLICT: ${JSON.stringify(implicit.name)} resolves to Artifact ${implicit.id}, created in a different Session `
        + `(${JSON.stringify(implicit.createdInSessionTitle)}, ${implicit.createdInSessionId}), now at v${implicit.currentVersion}. `
        + `These documents come from different Sessions and may not be the same work or share the same sources; `
        + `appending here would silently continue that Session's version chain. `
        + `To publish this work as a new Artifact, call declare_artifact with path and new_artifact=true. `
        + continueAdvice,
        409,
        "ARTIFACT_SESSION_CONFLICT",
      );
    }
    let artifact = explicit ?? implicit;
    // A new Artifact may not differ from an existing one only by case (or
    // canonical Unicode spelling): on Windows/macOS both names resolve to one
    // workspace file, so materialize_artifact would write them to the same path
    // and one catalog row would hide the other. This check runs outside
    // implicitCandidates on purpose: `forceNewArtifact` deliberately skips that
    // exact-name lookup, and research-package restore uses it too. The same
    // assertion is used by upload routes before they write a file.
    if (!artifact) this.assertArtifactNameAvailable(input.sessionId, logicalName);
    if (artifact && artifact.kind !== input.kind) throw new Error("Artifact kind cannot change across versions");
    if (artifact?.origin === "server_generated" && (input.origin ?? "llm_declared") !== "server_generated") {
      throw new Error("Server-generated Artifacts accept new versions only from a server-generated writer");
    }
    // #1317: an explicit publish of an unchanged body is normal — the model
    // re-declares a document after a verification pass that changed nothing —
    // and appending a version makes the picker show two identical numbers while
    // bumping currentVersion/updatedAt for no content change. Return the newest
    // version instead; `forceNewVersion` is the caller's explicit opt-out. The
    // kind and origin guards above still run, and description/title are left
    // untouched because this is a no-op.
    // #1660: the comparison runs against the resolved Artifact (`explicit ??
    // implicit`), not only an explicitly named one. `declare_artifact` passes no
    // artifact_id, so a path-only re-declaration in the Artifact's own Session
    // used to append a byte-identical version with no parent. Uploads keep their
    // documented behaviour: an explicit upload still gets the #1317 no-op, a
    // path-only upload is not compared (a user uploading a file means it).
    if (artifact && !input.forceNewVersion && (explicit || (input.origin ?? "llm_declared") === "llm_declared")) {
      const latest = this.newestArtifactVersion(projectId, artifact.id);
      if (latest && latest.content.hash === input.content.hash
        && latest.content.size === input.content.size && latest.mediaType === input.mediaType) {
        return { artifact: structuredClone(artifact), version: structuredClone(latest) };
      }
    }
    // #1660: a path-only declaration that continues an existing chain records
    // the newest stored version as its parent, so the version is not a new
    // first version (`currentVersion` may lag, per #1300). Deliberately NOT an
    // input dependency: the run did not read that version, and branch copies
    // derive their `input` (read) edges from inputArtifactVersionIds, so folding
    // the parent in there would fabricate a read the run never performed.
    const continuationBase = base ?? (explicit || !artifact ? undefined : this.newestArtifactVersion(projectId, artifact.id));
    if (!artifact) {
      artifact = {
        createdAt: now,
        createdInProjectId: projectId,
        createdInSessionId: input.sessionId,
        createdInSessionTitle: session.title,
        currentVersion: 0,
        ...(input.description?.trim() ? { description: input.description.trim() } : {}),
        id: input.restorationIds?.artifactId ?? randomUUID(),
        kind: input.kind,
        logicalName,
        name: logicalName,
        origin: input.origin ?? "llm_declared",
        ...(input.originMeta ? { originMeta: structuredClone(input.originMeta) } : {}),
        projectId,
        sessionId: input.sessionId,
        ...(input.title?.trim() ? { title: input.title.trim() } : {}),
        updatedAt: now,
      };
      this.catalog.artifacts.push(artifact);
    } else {
      if (input.description?.trim()) artifact.description = input.description.trim();
      if (input.title?.trim()) artifact.title = input.title.trim();
    }
    // #1660: the parent this version continues — an explicit base, or the
    // newest stored version of a path-only continuation — also supplies the chip
    // references when the caller sends none, exactly as an explicit revision
    // inherits its base's chips. Without it, a path-only re-declaration that
    // recorded a parent would still lose the references of the version it
    // replaced.
    const referenceSource = base ?? continuationBase;
    const version: ScientificArtifactVersion = {
      ...(base ? { baseVersionId: base.id, ...(input.publicationId ? { publicationId: input.publicationId } : {}) }
        : continuationBase ? { baseVersionId: continuationBase.id } : {}),
      artifactId: artifact.id,
      content: structuredClone(input.content),
      createdAt: now,
      executionRunIds: [...new Set(input.executionRunIds ?? [])],
      id: input.restorationIds?.versionId ?? randomUUID(),
      inputArtifactVersionIds: dependencies,
      mediaType: input.mediaType,
      projectId,
      ...((input.references ?? referenceSource?.references)?.length
        ? { references: structuredClone(input.references ?? referenceSource!.references!) } : {}),
      sessionId: input.sessionId,
      ...(input.sourcePath ? { sourcePath: input.sourcePath } : {}),
      ...(input.turnId ? { turnId: input.turnId } : {}),
      version: this.nextArtifactVersionNumber(artifact),
    };
    artifact.currentVersion = version.version;
    artifact.updatedAt = now;
    this.catalog.artifactVersions.push(version);
    await this.saveCatalog();
    return { artifact: structuredClone(artifact), version: structuredClone(version) };
  }

  listArtifactAnnotations(sessionId: string, versionId?: string): ArtifactAnnotation[] {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return structuredClone(this.catalog.artifactAnnotations.filter((annotation) => annotation.sessionId === sessionId
      && (!versionId || annotation.artifactVersionId === versionId)));
  }

  async restoreArtifactAnnotations(sessionId: string, annotations: ArtifactAnnotation[]): Promise<void> {
    this.assertSessionWritable(sessionId);
    if (!this.isResearchRestoring(sessionId)) throw new Error("Restoration capability required");
    if (annotations.some((annotation) => annotation.sessionId !== sessionId
      || !this.getArtifactVersion(sessionId, annotation.artifactVersionId))) throw new Error("Invalid imported annotation");
    await this.saveCatalog(() => { this.catalog.artifactAnnotations.push(...structuredClone(annotations)); });
  }

  /** Resolve imported lineage after every version has been allocated. */
  async restoreArtifactVersionLineage(sessionId: string, versionId: string, inputArtifactVersionIds: string[], createdAt: string, originalVersion?: number, originalBaseVersionId?: string): Promise<void> {
    this.assertSessionWritable(sessionId);
    const projectId = this.getSession(sessionId)!.projectId;
    const version = this.catalog.artifactVersions.find((item) => item.id === versionId && item.projectId === projectId);
    if (!version) throw new Error("Artifact version not found");
    if (inputArtifactVersionIds.some((id) => !this.catalog.artifactVersions.some((item) => item.id === id && item.projectId === projectId))) throw new Error("Imported dependency not found");
    version.inputArtifactVersionIds = [...new Set(inputArtifactVersionIds)];
    version.baseVersionId = originalBaseVersionId;
    version.createdAt = createdAt;
    if (originalVersion !== undefined && Number.isSafeInteger(originalVersion) && originalVersion > 0) {
      // #1300: a package exported from a catalog that already held duplicate
      // numbers would otherwise re-create them here, and the by-number lookup
      // would then materialise the wrong bytes.
      // A package's own numbers are preserved: the import integrity check
      // compares them one by one. `restoreArtifactMetadata` then rejects a
      // package that gives one Artifact the same number twice (#1300).
      version.version = originalVersion;
      const artifact = this.catalog.artifacts.find((item) => item.id === version.artifactId)!;
      artifact.currentVersion = Math.max(...this.catalog.artifactVersions.filter((item) => item.artifactId === artifact.id).map((item) => item.version));
    }
    await this.saveCatalog();
  }

  async restoreArtifactMetadata(sessionId: string, artifactId: string, source: ScientificArtifact): Promise<void> {
    this.assertSessionWritable(sessionId);
    if (!this.isResearchRestoring(sessionId)) throw new Error("Restoration capability required");
    const artifact = this.catalog.artifacts.find((item) => item.id === artifactId);
    if (!artifact) throw new Error("Artifact not found");
    artifact.createdAt = source.createdAt;
    artifact.updatedAt = source.updatedAt;
    artifact.createdInSessionId = sessionId;
    artifact.sessionId = sessionId;
    artifact.createdInSessionTitle = source.createdInSessionTitle ?? this.getSession(sessionId)!.title;
    await this.saveCatalog();
  }

  /** Compensation only for unpublished copies created by this operation. Shared CAS stays intact. */
  async discardResearchCopies(operationId: string): Promise<void> {
    const sessions = this.researchOperationSessions(operationId);
    if (sessions.some((session) => session.researchSnapshot?.role !== "research_copy" || session.researchSnapshot.state === "ready")) throw new Error("Cannot discard published research");
    const sessionIds = new Set(sessions.map((session) => session.id));
    const artifactIds = new Set(this.catalog.artifacts.filter((artifact) => sessionIds.has(artifact.createdInSessionId)).map((artifact) => artifact.id));
    const fileIds = new Set(this.catalog.workspaceFileRecords.filter((file) => sessionIds.has(file.sessionId)).map((file) => file.id));
    await this.saveCatalog(() => {
      for (const file of this.catalog.workspaceFileRecords) {
        if (!fileIds.has(file.id)) continue;
        this.pendingWorkspaceFiles.delete(file.id);
        this.deletedWorkspaceFiles.add(file.id);
      }
      for (const revision of this.catalog.workspaceFileRevisions) {
        if (!fileIds.has(revision.fileId)) continue;
        this.pendingWorkspaceRevisions.delete(revision.id);
        this.deletedWorkspaceRevisions.add(revision.id);
      }
      this.dropWorkspaceProvenanceCache();
      this.catalog.artifacts = this.catalog.artifacts.filter((artifact) => !artifactIds.has(artifact.id));
      this.catalog.artifactVersions = this.catalog.artifactVersions.filter((version) => !artifactIds.has(version.artifactId));
      this.catalog.artifactAnnotations = this.catalog.artifactAnnotations.filter((annotation) => !sessionIds.has(annotation.sessionId));
      this.catalog.workspaceFileRecords = this.catalog.workspaceFileRecords.filter((file) => !fileIds.has(file.id));
      this.catalog.workspaceFileRevisions = this.catalog.workspaceFileRevisions.filter((revision) => !fileIds.has(revision.fileId));
    });
    for (const session of sessions) await this.deleteSession(session.id, session.id);
  }

  async createArtifactAnnotation(
    sessionId: string,
    versionId: string,
    input: CreateArtifactAnnotationRequest,
  ): Promise<ArtifactAnnotation> {
    this.assertSessionWritable(sessionId);
    const version = this.getArtifactVersion(sessionId, versionId);
    if (!version) throw new Error("Artifact version not found");
    const artifact = this.getArtifact(sessionId, version.artifactId);
    if (!artifact || (artifact.kind !== "figure" && artifact.kind !== "html")) {
      throw new Error("Annotations are supported for figure and HTML artifacts");
    }
    const note = input.note?.trim();
    if (!note || note.length > 2_000) throw new Error("Annotation note must be 1-2000 characters");
    for (const [name, value] of Object.entries({ height: input.height, width: input.width, x: input.x, y: input.y })) {
      if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 1)) throw new Error(`Annotation ${name} must be between 0 and 1`);
    }
    if ((input.width ?? 0) + input.x > 1 || (input.height ?? 0) + input.y > 1) throw new Error("Annotation region must stay inside the artifact");
    const annotation: ArtifactAnnotation = {
      artifactLogicalName: artifact.logicalName,
      artifactVersionId: version.id,
      createdAt: new Date().toISOString(),
      ...(input.height !== undefined ? { height: input.height } : {}),
      id: randomUUID(),
      note,
      sessionId,
      status: "pending",
      ...(input.width !== undefined ? { width: input.width } : {}),
      x: input.x,
      y: input.y,
    };
    this.catalog.artifactAnnotations.push(annotation);
    await this.saveCatalog();
    return structuredClone(annotation);
  }

  async attachArtifactAnnotations(sessionId: string, annotationIds: string[], messageId: string): Promise<ArtifactAnnotation[]> {
    if (annotationIds.length > 16) throw new Error("A message can attach at most 16 artifact annotations");
    const uniqueIds = [...new Set(annotationIds)];
    const annotations = uniqueIds.map((id) => this.catalog.artifactAnnotations.find((annotation) => annotation.id === id
      && annotation.sessionId === sessionId));
    if (annotations.some((annotation) => !annotation || annotation.status !== "pending")) {
      throw new Error("Artifact annotation is unavailable or already attached");
    }
    for (const annotation of annotations as ArtifactAnnotation[]) {
      annotation.attachedMessageId = messageId;
      annotation.status = "attached";
    }
    await this.saveCatalog();
    return structuredClone(annotations as ArtifactAnnotation[]);
  }

  /**
   * Return annotations that were attached to a rejected message back to
   * `pending`, clearing `attachedMessageId`, so the message that replaces it
   * (a requeued row's fresh user message) can attach them again. Only
   * annotations still attached to that exact message are released, and the
   * rejected transcript message keeps its copy so the notice stays consistent.
   */
  async releaseArtifactAnnotations(sessionId: string, annotationIds: string[], messageId: string): Promise<void> {
    if (annotationIds.length === 0) return;
    const uniqueIds = new Set(annotationIds);
    let changed = false;
    for (const annotation of this.catalog.artifactAnnotations) {
      if (annotation.sessionId !== sessionId || !uniqueIds.has(annotation.id)) continue;
      if (annotation.status !== "attached" || annotation.attachedMessageId !== messageId) continue;
      delete annotation.attachedMessageId;
      annotation.status = "pending";
      changed = true;
    }
    if (changed) await this.saveCatalog();
  }

  /** Which secrets exist for a machine; the values themselves never leave the API. */
  private describeRemoteHostSecrets(host: RemoteHostTarget): RemoteHostTarget {
    const privateKey = this.remoteHostSecret(host.id, "privateKey");
    // Only the public half is ever described: it is what the user has to install
    // on the remote machine, and it is safe to show.
    const publicKey = privateKey ? openSshPublicKey(privateKey, `sciencediscovery@${host.alias}`) : undefined;
    return {
      ...host,
      hasPassword: this.remoteHostSecret(host.id, "password") !== undefined,
      hasPrivateKey: privateKey !== undefined,
      hasToken: this.remoteHostSecret(host.id, "token") !== undefined,
      ...(publicKey ? { publicKey } : {}),
      ...(host.trustedHostKey
        ? {
          hostKey: {
            algorithm: host.trustedHostKey.algorithm,
            fingerprint: host.trustedHostKey.fingerprint,
            trusted: true,
          },
        }
        : {}),
    };
  }

  listRemoteHosts(): RemoteHostTarget[] {
    return structuredClone(this.catalog.remoteHosts)
      .map((host) => this.describeRemoteHostSecrets(host))
      .toSorted((left, right) => left.alias.localeCompare(right.alias));
  }

  getRemoteHost(hostId: string): RemoteHostTarget | undefined {
    const host = this.catalog.remoteHosts.find((candidate) => candidate.id === hostId);
    return host ? this.describeRemoteHostSecrets(structuredClone(host)) : undefined;
  }

  /**
   * Everything needed to reach an SSH machine: where it is, who to log in as,
   * the secret that proves it, and the key the user accepted. Assembled here so
   * probing, deployment and the runner tunnel cannot drift apart.
   */
  remoteHostSshAccess(hostId: string): {
    credentials: { passphrase?: string; password?: string; privateKey?: string; username: string };
    destination: string;
    port?: number;
    trustedHostKey?: { algorithm: string; fingerprint: string };
  } {
    const host = this.getRemoteHost(hostId);
    if (!host) throw new Error("Remote host not found");
    if (host.connectionKind !== "ssh") throw new Error(`${host.alias} is a self-deployed runner, not an SSH machine`);
    const passphrase = this.remoteHostSecret(hostId, "passphrase");
    const password = this.remoteHostSecret(hostId, "password");
    const privateKey = this.remoteHostSecret(hostId, "privateKey");
    return {
      credentials: {
        ...(passphrase ? { passphrase } : {}),
        ...(password ? { password } : {}),
        ...(privateKey ? { privateKey } : {}),
        username: host.username ?? "",
      },
      // The name the user typed is the record's identity; what it resolves to
      // is only different when an `ssh_config` entry named a different HostName.
      destination: host.hostName ?? host.alias,
      ...(host.port === undefined ? {} : { port: host.port }),
      ...(host.trustedHostKey
        ? { trustedHostKey: { algorithm: host.trustedHostKey.algorithm, fingerprint: host.trustedHostKey.fingerprint } }
        : {}),
    };
  }

  /**
   * Store key material for a machine: either a key file this host could read or
   * a pair the product generated. The material only ever arrives from the API
   * process itself — it is never accepted from a browser.
   */
  async setRemoteHostPrivateKey(hostId: string, privateKey: string | null): Promise<RemoteHostTarget> {
    await this.ensureSecretKey(); // [W34-①] setRemoteHostSecret encrypts with the key
    const host = this.catalog.remoteHosts.find((candidate) => candidate.id === hostId);
    if (!host) throw new Error("Remote host not found");
    this.setRemoteHostSecret(hostId, "privateKey", privateKey);
    host.updatedAt = new Date().toISOString();
    await this.saveCatalog();
    return this.describeRemoteHostSecrets(structuredClone(host));
  }

  /** Record the key a user accepted for a machine, replacing any earlier one. */
  async trustRemoteHostKey(hostId: string, key: { algorithm: string; fingerprint: string }): Promise<RemoteHostTarget> {
    const host = this.catalog.remoteHosts.find((candidate) => candidate.id === hostId);
    if (!host) throw new Error("Remote host not found");
    const algorithm = key.algorithm?.trim();
    const fingerprint = key.fingerprint?.trim();
    if (!algorithm || !/^[A-Za-z0-9@.-]{1,80}$/.test(algorithm)) throw new Error("The host key algorithm is invalid");
    if (!fingerprint || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) throw new Error("The host key fingerprint is invalid");
    host.trustedHostKey = { algorithm, fingerprint, trustedAt: new Date().toISOString() };
    host.updatedAt = new Date().toISOString();
    await this.saveCatalog();
    return this.describeRemoteHostSecrets(structuredClone(host));
  }

  async registerRemoteHost(input: {
    id?: string;
    runnerName?: string;
    description?: string;
    alias: string;
    capabilities?: RemoteHostCapabilities;
    connectionKind?: RemoteHostConnectionKind;
    endpoint?: RemoteHostEndpoint;
    error?: string;
    /** SSH port; undefined preserves an existing value, null clears it. */
    port?: number | null;
    runnerCommand?: string;
    /** Connection token of a self-deployed runner; `undefined` keeps the stored one. */
    token?: string;
    /** SSH login user; `undefined` keeps the stored one. */
    username?: string;
    /** Address to connect to when it differs from the name the user typed. */
    hostName?: string;
    /** SSH secrets; `undefined` keeps what is stored, `null` forgets it. */
    password?: string | null;
    privateKey?: string | null;
    passphrase?: string | null;
    trustHostKey?: { algorithm: string; fingerprint: string };
  }): Promise<RemoteHostTarget> {
    await this.ensureSecretKey(); // [W34-①] token/password/privateKey fields below write ciphertext
    if (input.id === "local") throw new Error("Runner ID local is reserved for the built-in Runner");
    const alias = input.alias.trim();
    if (!/^[A-Za-z0-9._-]{1,255}$/.test(alias)) {
      throw new Error("A machine name must be an alias, hostname, or IP address using only letters, numbers, dots, underscores, and hyphens");
    }
    const port = input.connectionKind === "direct" ? undefined : normalizeSshPort(input.port);
    const runnerCommand = (input.runnerCommand ?? "sciencediscovery-runner").trim();
    if (!/^(?:[A-Za-z0-9._-]+|\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+)$/.test(runnerCommand)) {
      throw new Error("Invalid remote runner executable");
    }
    const connectionKind = input.connectionKind ?? "ssh";
    const endpoint = connectionKind === "direct" ? normalizeRemoteHostEndpoint(input.endpoint) : undefined;
    const now = new Date().toISOString();
    const existing = input.id
      ? this.catalog.remoteHosts.find((host) => host.id === input.id)
      : input.runnerName === undefined ? this.catalog.remoteHosts.find((host) => host.alias === alias) : undefined;
    if (input.id && !existing) throw new Error("Runner not found");
    const runnerName = input.runnerName?.trim();
    if (runnerName !== undefined && (!runnerName || runnerName.length > 120)) throw new Error("Runner name must contain 1-120 characters");
    if (input.description !== undefined && (typeof input.description !== "string" || input.description.length > 2000)) throw new Error("Runner description must contain at most 2000 characters");
    if (existing && existing.connectionKind !== connectionKind) {
      throw new Error(`A ${existing.connectionKind === "ssh" ? "SSH" : "self-deployed"} runner named ${alias} already exists`);
    }
    const host: RemoteHostTarget = existing ?? {
      alias,
      connectionKind,
      createdAt: now,
      id: randomUUID(),
      runnerCommand,
      status: "error",
      updatedAt: now,
    };
    host.updatedAt = now;
    if (!existing && runnerName) host.workspaceNamespace = host.id;
    if (runnerName !== undefined) host.runnerName = runnerName;
    if (input.description !== undefined) host.description = input.description.trim();
    host.runnerCommand = runnerCommand;
    if (endpoint) host.endpoint = endpoint;
    if (input.port !== undefined || connectionKind === "direct") {
      if (port === undefined) delete host.port;
      else host.port = port;
    }
    if (input.capabilities) {
      host.capabilities = structuredClone(input.capabilities);
      host.status = "ready";
      delete host.error;
    } else {
      host.status = "error";
      host.error = input.error?.slice(0, 2_000) || "SSH probe failed";
    }
    if (connectionKind === "ssh" && input.hostName !== undefined) {
      const hostName = input.hostName.trim();
      if (hostName) host.hostName = hostName;
      else delete host.hostName;
    }
    if (connectionKind === "ssh" && input.username !== undefined) {
      const username = input.username.trim();
      if (username && !/^[A-Za-z0-9._@-]{1,64}$/.test(username)) throw new Error("The SSH user name contains unsupported characters");
      if (username) host.username = username;
      else delete host.username;
    }
    if (!existing) this.catalog.remoteHosts.push(host);
    if (input.token !== undefined) this.setRemoteHostSecret(host.id, "token", input.token);
    if (input.password !== undefined) this.setRemoteHostSecret(host.id, "password", input.password);
    if (input.privateKey !== undefined) this.setRemoteHostSecret(host.id, "privateKey", input.privateKey);
    if (input.passphrase !== undefined) this.setRemoteHostSecret(host.id, "passphrase", input.passphrase);
    if (input.trustHostKey) {
      host.trustedHostKey = {
        algorithm: input.trustHostKey.algorithm,
        fingerprint: input.trustHostKey.fingerprint,
        trustedAt: now,
      };
    }
    await this.saveCatalog();
    return this.describeRemoteHostSecrets(structuredClone(host));
  }

  /** Which NPU cards a Runner may hand to its sandboxes; empty when it uses none. */
  npuDeviceSelection(runnerId: string): number[] {
    return [...this.catalog.npuDeviceSelections[runnerId] ?? []];
  }

  /** Every Runner's NPU selection, for the settings surface. */
  npuDeviceSelections(): Record<string, number[]> {
    return structuredClone(this.catalog.npuDeviceSelections);
  }

  /**
   * Record which NPU cards one Runner may hand to sandboxes. The caller has
   * already checked them against that Runner's probe; storing host indices
   * rather than a count keeps the mapping meaningful as cards come and go.
   * Keyed by Runner id so the local Runner, which has no machine record, is
   * stored exactly like a remote one.
   */
  async setNpuDeviceSelection(runnerId: string, devices: readonly number[]): Promise<number[]> {
    const id = runnerId.trim();
    if (!id) throw new Error("A Runner id is required to record an NPU selection");
    if (id !== LOCAL_RUNNER_ID && !this.catalog.remoteHosts.some((host) => host.id === id)) {
      throw new Error("Runner not found");
    }
    if (devices.some((index) => !Number.isSafeInteger(index) || index < 0 || index >= 1024)) {
      throw new Error("An NPU card must be identified by its non-negative host index");
    }
    const selected = [...new Set(devices)].sort((left, right) => left - right);
    if (selected.length === 0) delete this.catalog.npuDeviceSelections[id];
    else this.catalog.npuDeviceSelections[id] = selected;
    await this.saveCatalog();
    return selected;
  }

  /**
   * A stored secret of a remote machine: the runner token of a self-deployed
   * runner, or the password, private key or passphrase used to log into an SSH
   * machine. They stay encrypted beside the model credentials and are never
   * written to the catalog JSON or returned over HTTP; only the outbound
   * connection reads them back.
   */
  remoteHostSecret(hostId: string, kind: RemoteHostSecretKind): string | undefined {
    if (!this.database || !this.secretKey) return undefined;
    const row = this.database.prepare("SELECT encrypted_value FROM remote_host_credentials WHERE host_id = ? AND kind = ?")
      .get(hostId, kind) as { encrypted_value: string } | undefined;
    if (!row) return undefined;
    try {
      return decryptSecretValue(this.secretKey, `remote-host:${hostId}:${kind}`, row.encrypted_value);
    } catch {
      // A row this key cannot open is unusable; reporting it as absent lets the
      // user re-enter the secret instead of breaking every host listing.
      return undefined;
    }
  }

  /** Back-compatible name for the self-deployed runner's connection token. */
  remoteHostToken(hostId: string): string | undefined {
    return this.remoteHostSecret(hostId, "token");
  }

  /**
   * Runner tokens lived one-per-host before SSH passwords and keys needed rows
   * of their own. Each is re-encrypted under its new context so a machine's
   * secrets all live in one table under one rule, rather than leaving a row
   * that would fail to decrypt.
   */
  /**
   * [W34-①] Migrate legacy remote_host_secrets rows into
   * remote_host_credentials. Now async: it resolves the DPAPI key only when
   * legacy rows actually exist (previously it silently no-op'd when
   * secretKey was unresolved — a lazy-resolution regression risk), so a
   * data dir without legacy rows pays zero key-resolution cost during load.
   */
  private async migrateRemoteHostTokens(): Promise<void> {
    if (!this.database) return;
    const rows = this.database.prepare("SELECT host_id, encrypted_token FROM remote_host_secrets")
      .all() as Array<{ encrypted_token: string; host_id: string }>;
    if (!rows.length) return;
    // Legacy rows exist — the key is genuinely needed for this migration.
    await this.ensureSecretKey();
    if (!this.secretKey) return;
    for (const row of rows) {
      let token: string;
      try {
        token = decryptSecretValue(this.secretKey, `remote-host:${row.host_id}`, row.encrypted_token);
      } catch {
        // An unreadable row cannot be used anyway; dropping it lets the user
        // re-enter the token instead of failing every later host read.
        this.database.prepare("DELETE FROM remote_host_secrets WHERE host_id = ?").run(row.host_id);
        continue;
      }
      // Storage faults must propagate before deleting the recoverable old row.
      // Retrying an interrupted migration upserts the same new credential.
      this.setRemoteHostSecret(row.host_id, "token", token);
      this.database.prepare("DELETE FROM remote_host_secrets WHERE host_id = ?").run(row.host_id);
    }
  }

  private setRemoteHostSecret(hostId: string, kind: RemoteHostSecretKind, value: string | null): void {
    if (!this.database || !this.secretKey) throw new Error("Remote host credential storage is not initialized");
    // Key material is stored byte for byte: an OpenSSH key ends in a newline
    // and trimming it would hand the SSH client something it may not parse.
    const normalized = value === null ? ""
      : kind === "privateKey" ? (value.trim() ? value : "")
      : kind === "token" ? value.trim() : value;
    if (!normalized) {
      this.database.prepare("DELETE FROM remote_host_credentials WHERE host_id = ? AND kind = ?").run(hostId, kind);
      return;
    }
    if (normalized.length > 32_768) throw new Error(`The stored ${kind} is too long`);
    this.database.prepare(
      "INSERT INTO remote_host_credentials (host_id, kind, encrypted_value) VALUES (?, ?, ?)"
      + " ON CONFLICT(host_id, kind) DO UPDATE SET encrypted_value = excluded.encrypted_value",
    ).run(hostId, kind, encryptSecretValue(this.secretKey, `remote-host:${hostId}:${kind}`, normalized));
  }

  async deleteRemoteHost(hostId: string): Promise<void> {
    if (!this.catalog.remoteHosts.some((host) => host.id === hostId)) throw new Error("Remote host not found");
    if (this.catalog.remoteJobs.some((job) => job.card.targetId === hostId)) {
      throw new Error("Remote host is referenced by a job and cannot be deleted");
    }
    if (this.catalog.projects.some((project) => project.remoteRunnerHostIds.includes(hostId))) {
      throw new Error("Remote host is allowed by a Project and cannot be deleted");
    }
    if (this.catalog.sessions.some((session) => session.remoteRunnerHostIds?.includes(hostId))) {
      throw new Error("Remote host is selected by a Session and cannot be deleted");
    }
    this.catalog.remoteHosts = this.catalog.remoteHosts.filter((host) => host.id !== hostId);
    this.database?.prepare("DELETE FROM remote_host_credentials WHERE host_id = ?").run(hostId);
    await this.saveCatalog();
  }

  listRemoteWorkspaceSyncs(sessionId: string): RemoteWorkspaceSyncRecord[] {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return structuredClone(this.catalog.remoteWorkspaceSyncs.filter((record) => record.sessionId === sessionId))
      .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  async appendRemoteWorkspaceSync(record: RemoteWorkspaceSyncRecord): Promise<void> {
    this.assertSessionWritable(record.sessionId);
    this.assertSessionAllowsRemoteRunner(record.sessionId, record.hostId);
    this.catalog.remoteWorkspaceSyncs.push(structuredClone(record));
    await this.saveCatalog();
  }

  listRemoteJobs(sessionId: string): RemoteJob[] {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return structuredClone(this.catalog.remoteJobs.filter((job) => job.sessionId === sessionId))
      .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  getRemoteJob(sessionId: string, jobId: string): RemoteJob | undefined {
    const job = this.catalog.remoteJobs.find((candidate) => candidate.id === jobId && candidate.sessionId === sessionId);
    return job ? structuredClone(job) : undefined;
  }

  async createRemoteJob(
    sessionId: string,
    input: CreateRemoteJobRequest,
    context: { executionId?: string; toolCallId?: string } = {},
  ): Promise<RemoteJob> {
    const session = this.assertSessionWritable(sessionId);
    const host = this.getRemoteHost(input.hostId);
    if (!host || host.status !== "ready" || !host.capabilities) throw new Error("Remote host is not ready");
    if (input.mode !== "ssh" && input.mode !== "slurm") throw new Error("Remote job mode must be ssh or slurm");
    if (input.mode === "slurm" && !host.capabilities.slurm) throw new Error("Remote host is not SLURM-capable");
    const command = input.command?.trim();
    if (!command || command.length > 50_000 || command.includes("\0")) throw new Error("Remote command must be 1-50000 characters");
    const resources = input.resources;
    if (!resources
      || !Number.isSafeInteger(resources.cpus) || resources.cpus < 1 || resources.cpus > 1_024
      || !Number.isSafeInteger(resources.gpus) || resources.gpus < 0 || resources.gpus > 64
      || !Number.isSafeInteger(resources.memoryMb) || resources.memoryMb < 64 || resources.memoryMb > 16 * 1024 * 1024
      || !Number.isSafeInteger(resources.walltimeMinutes) || resources.walltimeMinutes < 1 || resources.walltimeMinutes > 7 * 24 * 60) {
      throw new Error("Remote resource specification is outside supported bounds");
    }
    if (resources.partition && !/^[A-Za-z0-9._-]{1,80}$/.test(resources.partition)) {
      throw new Error("SLURM partition contains unsupported characters");
    }
    const inputPaths = [...new Set((input.inputPaths ?? []).map((path) => remotePath(path, "Remote input path")))];
    if (inputPaths.length > 50) throw new Error("Remote jobs support at most 50 input paths");
    const outputs = (input.outputs ?? []).map((output) => ({
      disposition: output.disposition,
      path: remotePath(output.path, "Remote output path"),
    }));
    if (outputs.length > 20 || outputs.some((output) => output.disposition !== "pull" && output.disposition !== "remote")) {
      throw new Error("Remote jobs support at most 20 outputs with pull or remote disposition");
    }
    const now = new Date().toISOString();
    const id = randomUUID();
    const permission = await this.requestPermission(
      sessionId,
      "remote_job",
      `remote_job:${host.id}:${input.mode}:${id}`,
      `Run ${input.mode.toUpperCase()} job on ${host.alias}: ${command.slice(0, 180)}`,
      {
        ...context,
        description: { command: command.slice(0, 180), hostAlias: host.alias, kind: "remote-job", mode: input.mode },
      },
    );
    const autoAccepted = permission.allowed;
    const job: RemoteJob = {
      ...(autoAccepted ? { approvedAt: now } : {}),
      card: {
        command,
        inputPaths,
        mode: input.mode,
        outputs,
        remoteWorkingDirectory: remotePath(input.remoteWorkingDirectory, "Remote working directory"),
        resources: structuredClone(resources),
        targetAlias: host.alias,
        targetId: host.id,
      },
      createdAt: now,
      id,
      outputRecords: outputs.map((output) => ({ ...output, status: "pending" })),
      ...(permission.allowed
        ? { permissionAuthorizationId: permission.authorization.id }
        : { permissionRequestId: permission.request.id }),
      scriptReference: `pending:${id}`,
      sessionId,
      state: autoAccepted ? "approved" : "awaiting_approval",
      updatedAt: now,
      version: 1,
    };
    this.catalog.remoteJobs.push(job);
    await this.saveCatalog();
    return structuredClone(job);
  }

  async decideRemoteJob(
    sessionId: string,
    jobId: string,
    input: DecideRemoteJobRequest,
    memoryLostReason?: string,
  ): Promise<RemoteJob> {
    this.assertSessionWritable(sessionId);
    const job = this.catalog.remoteJobs.find((candidate) => candidate.id === jobId && candidate.sessionId === sessionId);
    if (!job) throw new Error("Remote job not found");
    if (job.state !== "awaiting_approval") throw new Error("Remote job is not awaiting approval");
    if (job.version !== input.expectedVersion) throw new Error("Remote job version changed; refresh before deciding");
    const permissionRequest = job.permissionRequestId
      ? this.catalog.permissionRequests.find((request) => request.id === job.permissionRequestId)
      : this.catalog.permissionRequests.find((request) =>
          request.action === "remote_job" && request.resource === job.id);
    if (permissionRequest?.state === "pending") {
      const permission = await this.decidePermissionRequest(
        permissionRequest.id,
        input.decision,
        memoryLostReason,
      );
      job.permissionAuthorizationId = permission.authorization.id;
    } else if (permissionRequest?.permissionAuthorizationId) {
      job.permissionAuthorizationId = permissionRequest.permissionAuthorizationId;
    }
    const allowed = input.decision !== "deny";
    job.state = allowed ? "approved" : "denied";
    if (allowed) job.approvedAt = new Date().toISOString();
    else job.finishedAt = new Date().toISOString();
    job.updatedAt = new Date().toISOString();
    job.version += 1;
    await this.saveCatalog();
    return structuredClone(job);
  }

  async applyRemoteJobPermissionDecision(permissionRequestId: string): Promise<RemoteJob | undefined> {
    const request = this.getPermissionRequest(permissionRequestId);
    if (!request || request.action !== "remote_job") return undefined;
    const job = this.catalog.remoteJobs.find((candidate) =>
      candidate.permissionRequestId === permissionRequestId || candidate.id === request.resource);
    if (!job || job.state !== "awaiting_approval") return job ? structuredClone(job) : undefined;
    job.permissionAuthorizationId = request.permissionAuthorizationId;
    job.state = request.state === "allowed" ? "approved" : "denied";
    const now = new Date().toISOString();
    if (request.state === "allowed") job.approvedAt = now;
    else job.finishedAt = now;
    job.updatedAt = now;
    job.version += 1;
    await this.saveCatalog();
    return structuredClone(job);
  }

  async updateRemoteJob(job: RemoteJob): Promise<RemoteJob> {
    const index = this.catalog.remoteJobs.findIndex((candidate) => candidate.id === job.id && candidate.sessionId === job.sessionId);
    if (index < 0) throw new Error("Remote job not found");
    if (JSON.stringify(this.catalog.remoteJobs[index]!.card) !== JSON.stringify(job.card)) {
      throw new Error("Remote job approval card is immutable");
    }
    this.catalog.remoteJobs[index] = structuredClone(job);
    await this.saveCatalog();
    return structuredClone(job);
  }

  assertSessionWritable(sessionId: string): Session {
    const session = this.getSession(sessionId);
    if (!session) throw new Error("Session not found");
    if (isEvidenceSessionReadOnly(session) && !this.isResearchRestoring(sessionId)) throw new SessionEvidenceLockedError();
    // Typed like the evidence refusal beside it: both are the Session's own
    // write policy, so every caller answers 409 instead of a generic 500.
    if (session.archivedAt) throw new SessionStoreHttpError("Session is archived and read-only", 409);
    return session;
  }

  async archiveSession(sessionId: string): Promise<Session> {
    const session = this.getSession(sessionId);
    if (!session) throw new Error("Session not found");
    // Close the wake gate before yielding to catalog persistence. Restore does not reopen it.
    this.notifications.stop(sessionId);
    this.schedules.pauseSession(sessionId, "session_archived");
    this.clearIdeaBackgroundTargetsForSession(sessionId);
    if (!session.archivedAt) {
      session.archivedAt = new Date().toISOString();
      session.updatedAt = session.archivedAt;
      await this.saveCatalog();
    }
    return session;
  }

  async restoreSession(sessionId: string): Promise<Session> {
    const session = this.getSession(sessionId);
    if (!session) throw new Error("Session not found");
    if (session.archivedAt) {
      delete session.archivedAt;
      session.updatedAt = new Date().toISOString();
      await this.saveCatalog();
    }
    return session;
  }

  getSessionDeletionImpact(sessionId: string): DeletionImpact {
    const session = this.getSession(sessionId);
    if (!session) throw new Error("Session not found");
    return {
      activeSessionCount: session.archivedAt ? 0 : 1,
      archivedSessionCount: session.archivedAt ? 1 : 0,
      dataCategories: [...SESSION_DATA_CATEGORIES],
      sessionIds: [session.id],
      targetId: session.id,
      targetType: "session",
      totalSessionCount: 1,
    };
  }

  getProjectDeletionImpact(projectId: string): DeletionImpact {
    const project = this.getProject(projectId);
    if (!project) throw new Error("Project not found");
    if (project.kind === INBOX_PROJECT_KIND) throw new SessionStoreHttpError("The recent-sessions Project cannot be deleted", 409);
    const sessions = this.listSessions(projectId, "all");
    return {
      activeSessionCount: sessions.filter((session) => !session.archivedAt).length,
      archivedSessionCount: sessions.filter((session) => Boolean(session.archivedAt)).length,
      dataCategories: [...SESSION_DATA_CATEGORIES],
      sessionIds: sessions.map((session) => session.id),
      targetId: project.id,
      targetType: "project",
      totalSessionCount: sessions.length,
    };
  }

  async deleteSession(sessionId: string, confirmationId: string): Promise<void> {
    const session = this.getSession(sessionId);
    if (!session) return;
    if (confirmationId !== session.id) throw new Error("Session deletion confirmation does not match the target");
    return this.withDeletionBoundary(() => this.knownSessionDataPaths(session), () => [session.id],
      [resolve(this.dataDir, "projects", session.projectId, "sessions", session.id)], async (operation, roots) => {
    try {
      // Unpublish only inside the catalog write. Until that callback runs, the
      // open Session page can still read the session it is showing.
      await this.saveCatalog(() => {
        const current = this.getSession(session.id);
        if (!current) return;
        const remoteJobIds = new Set(this.catalog.remoteJobs.filter((job) => job.sessionId === current.id).map((job) => job.id));
        this.catalog.sessions = this.catalog.sessions.filter((item) => item.id !== current.id);
        this.catalog.permissionEpochs = this.catalog.permissionEpochs.filter((epoch) => epoch.sessionId !== current.id);
        this.catalog.permissionRequests = this.catalog.permissionRequests.filter((request) => request.sessionId !== current.id);
        this.catalog.permissionGrants = this.catalog.permissionGrants.filter((grant) => grant.sessionId !== current.id
          && !(grant.action === "remote_job" && remoteJobIds.has(grant.resource)));
        this.forgetSessionSubagents(current.id);
        this.catalog.subagents = this.catalog.subagents.filter((subagent) => subagent.sessionId !== current.id);
        this.catalog.remoteJobs = this.catalog.remoteJobs.filter((job) => job.sessionId !== current.id);
        // Provenance rows outlive the Session; freeze the title onto them so
        // lineage can still name where a file came from.
        this.catalog.workspaceFileRecords = this.catalog.workspaceFileRecords.map((record) => {
          if (record.sessionId !== current.id) return record;
          const renamed = { ...record, sessionTitle: current.title };
          this.stageWorkspaceFile(renamed);
          return renamed;
        });
        this.catalog.remoteWorkspaceSyncs = this.catalog.remoteWorkspaceSyncs.filter((record) => record.sessionId !== current.id);
      });
      operation.committed = true;
    } catch (error) {
      throw error instanceof SessionStoreHttpError ? error : sessionDeletionError("SESSION_DELETION_CATALOG_FAILED", errorDetail(error));
    }
    this.database?.prepare("DELETE FROM permission_authorizations WHERE session_id = ?").run(session.id);
    this.purgeRunInferenceTokens(session.id);
    this.database?.prepare("DELETE FROM specialist_runtime_secrets WHERE session_id IN (?, ?, ?)").run(session.id, `claude-code:${session.id}`, `acp:${session.id}`);
    this.database?.prepare("DELETE FROM connector_configuration_requests WHERE session_id = ?").run(session.id);
    this.cleanupConfigurationSession(session.id);
    this.activeRunIndex.delete(session.id);
    this.notifications.deleteSession(session.id);
    this.schedules.deleteSession(session.id);
    this.database!.prepare("DELETE FROM idea_background_targets WHERE session = ?").run(session.id);
    this.retireDeletedData(operation, roots);
    });
  }

  async deleteProject(projectId: string, confirmationId: string): Promise<void> {
    const project = this.getProject(projectId);
    if (!project) throw new Error("Project not found");
    if (project.kind === INBOX_PROJECT_KIND) throw new SessionStoreHttpError("The recent-sessions Project cannot be deleted", 409);
    if (confirmationId !== project.id) throw new Error("Project deletion confirmation does not match the target");
    let sessions: Session[] = [];
    return this.withDeletionBoundary(() => {
      sessions = this.researchSessions(projectId);
      return [...sessions.flatMap((session) => this.knownSessionDataPaths(session)), resolve(this.dataDir, "projects", projectId)];
    }, () => sessions.map((session) => session.id),
      [resolve(this.dataDir, "projects", projectId)], async (operation, roots) => {
    try {
      await this.saveCatalog(() => {
        if (!this.getProject(projectId)) throw new Error("Project not found");
        // Include a Session inserted while this delete waited: it belongs to
        // the project that is about to disappear.
        sessions = this.researchSessions(projectId);
        const sessionIds = new Set(sessions.map((session) => session.id));
        const remoteJobIds = new Set(this.catalog.remoteJobs.filter((job) => sessionIds.has(job.sessionId)).map((job) => job.id));
        const projectArtifactIds = new Set(this.catalog.artifacts.filter((artifact) => artifact.projectId === projectId).map((artifact) => artifact.id));
        const projectArtifactVersionIds = new Set(this.catalog.artifactVersions
          .filter((version) => projectArtifactIds.has(version.artifactId))
          .map((version) => version.id));
        this.catalog.projects = this.catalog.projects.filter((item) => item.id !== projectId);
        this.catalog.sessions = this.catalog.sessions.filter((session) => !sessionIds.has(session.id));
        this.catalog.permissionEpochs = this.catalog.permissionEpochs.filter((epoch) => !sessionIds.has(epoch.sessionId));
        this.catalog.permissionRequests = this.catalog.permissionRequests.filter((request) => request.projectId !== projectId
          && (!request.sessionId || !sessionIds.has(request.sessionId)));
        this.catalog.permissionGrants = this.catalog.permissionGrants.filter((grant) => grant.projectId !== projectId
          && (!grant.sessionId || !sessionIds.has(grant.sessionId))
          && !(grant.action === "remote_job" && remoteJobIds.has(grant.resource)));
        this.forgetProjectSideRows(projectId, [...sessionIds]);
        this.catalog.subagents = this.catalog.subagents.filter((subagent) => !sessionIds.has(subagent.sessionId));
        this.catalog.remoteJobs = this.catalog.remoteJobs.filter((job) => !sessionIds.has(job.sessionId));
        this.catalog.remoteWorkspaceSyncs = this.catalog.remoteWorkspaceSyncs.filter((record) => !sessionIds.has(record.sessionId));
        this.catalog.artifacts = this.catalog.artifacts.filter((artifact) => artifact.projectId !== projectId);
        this.catalog.artifactVersions = this.catalog.artifactVersions.filter((version) => !projectArtifactIds.has(version.artifactId));
        this.catalog.artifactAnnotations = this.catalog.artifactAnnotations.filter((annotation) => !projectArtifactVersionIds.has(annotation.artifactVersionId));
        this.catalog.workspaceFileRecords = this.catalog.workspaceFileRecords.filter((record) => record.projectId !== projectId);
        this.catalog.workspaceFileRevisions = this.catalog.workspaceFileRevisions.filter((revision) => revision.projectId !== projectId);
      });
      operation.committed = true;
    } catch (error) {
      throw error instanceof SessionStoreHttpError ? error : sessionDeletionError("SESSION_DELETION_CATALOG_FAILED", errorDetail(error));
    }
    this.database?.prepare("DELETE FROM permission_authorizations WHERE project_id = ?").run(projectId);
    for (const session of sessions) {
      this.purgeRunInferenceTokens(session.id);
      this.database?.prepare("DELETE FROM specialist_runtime_secrets WHERE session_id IN (?, ?, ?)").run(session.id, `claude-code:${session.id}`, `acp:${session.id}`);
      this.database?.prepare("DELETE FROM connector_configuration_requests WHERE session_id = ?").run(session.id);
      this.cleanupConfigurationSession(session.id);
      this.notifications.deleteSession(session.id);
      this.schedules.deleteSession(session.id);
      this.database!.prepare("DELETE FROM idea_background_targets WHERE session = ?").run(session.id);
      this.activeRunIndex.delete(session.id);
    }
    this.retireDeletedData(operation, roots);
    }, projectId);
  }

  async updateSession(
    sessionId: string,
    changes: UpdateSessionRequest,
  ): Promise<Session> {
    return this.withSettingsMutation(async () => {
      const session = this.assertSessionWritable(sessionId);
      const { approvalMode, autoApplyLowRiskConfiguration, runnerRecovery, remoteRunnerHostIds, runnerIds, reviewCriteria, reviewMode, specialistId, title, ...settingsChanges } = changes;
      const nextTitle = hasOwn(changes, "title") ? requiredLabel(title, "Session title") : session.title;
      const nextSettings = this.normalizeSessionOverrides({ ...session.settingsOverrides, ...settingsChanges }, session.settingsOverrides);
      if (nextSettings.defaultApprovalMode !== undefined) throw new SessionStoreHttpError("Approval defaults are only supported at Global and Project scope", 400);
      const nextModel = this.getModel(nextSettings.modelId);
      if (nextModel && (nextSettings.thinkingMode !== undefined || nextSettings.thinkingEffort !== undefined)) {
        const constrained = constrainCatalogThinking(
          nextModel.model,
          nextSettings.thinkingMode,
          nextSettings.thinkingEffort,
          nextModel.facts,
        );
        if (nextSettings.thinkingMode !== undefined) nextSettings.thinkingMode = constrained.mode;
        if (nextSettings.thinkingEffort !== undefined) nextSettings.thinkingEffort = constrained.effort;
      }
      if (approvalMode !== undefined) throw new Error("Use setApprovalMode to change approval policy");
      if (autoApplyLowRiskConfiguration !== undefined && typeof autoApplyLowRiskConfiguration !== "boolean") {
        throw new Error("Invalid automatic configuration policy");
      }
      if (runnerRecovery !== undefined && runnerRecovery !== "ask" && runnerRecovery !== "fail") {
        throw new SessionStoreHttpError("Invalid Runner recovery policy", 400);
      }
      if (reviewMode !== undefined && reviewMode !== "auto" && reviewMode !== "manual") throw new Error("Invalid review mode");
      if (specialistId) {
        const specialist = this.getSpecialist(specialistId);
        if (!specialist) throw new SessionStoreHttpError("Specialist not found", 404, "SPECIALIST_NOT_FOUND");
        if (specialistId !== session.specialistId && specialist.enabled === false) {
          throw new SessionStoreHttpError("Specialist is disabled", 409, "SPECIALIST_DISABLED");
        }
      }
      const runnerSelection = this.sessionRunnerSelectionPatch(session.projectId, { runnerIds, remoteRunnerHostIds });
      session.settingsOverrides = nextSettings;
      if (hasOwn(changes, "title")) this.refinedSessionTitles.delete(session);
      session.title = nextTitle;
      if (autoApplyLowRiskConfiguration !== undefined) {
        session.autoApplyLowRiskConfiguration = autoApplyLowRiskConfiguration;
        if (!autoApplyLowRiskConfiguration && this.database) {
          const pending = this.listConnectorConfigurationRequests(sessionId).filter((request) =>
            request.state === "awaiting_confirmation" && request.autoApplyAt);
          for (const request of pending) {
            delete request.autoApplyAt;
            this.database.prepare("UPDATE connector_configuration_requests SET record_json = ? WHERE id = ?")
              .run(JSON.stringify(request), request.id);
          }
        }
      }
      if (runnerRecovery !== undefined) session.runnerRecovery = runnerRecovery;
      if (reviewMode) session.reviewMode = reviewMode;
      if (reviewCriteria !== undefined) session.reviewCriteria = this.normalizeReviewCriteria(reviewCriteria);
      if (specialistId === null) delete session.specialistId;
      else if (specialistId !== undefined) session.specialistId = specialistId;
      // `null` drops the override so the Session follows the Project again; an
      // empty runnerIds array disables all Runner execution for this Session.
      this.applySessionRunnerSelection(session, runnerSelection);
      session.updatedAt = new Date().toISOString();
      this.syncSessionCompatibility(session);
      await this.saveCatalog();
      if (Object.keys(settingsChanges).length > 0) this.pluginControl?.changed(session.projectId, sessionId);
      return session;
    });
  }

  async compareAndSetSessionTitle(
    sessionId: string,
    expectedTitle: string,
    nextTitle: string,
    source?: "refinement" | "user_request",
  ): Promise<Session | undefined> {
    const session = this.assertSessionWritable(sessionId);
    const refinement = this.refinedSessionTitles.get(session);
    const replacesRefinement = source === "user_request"
      && refinement?.previous === expectedTitle && refinement.title === session.title;
    if (session.title !== expectedTitle && !replacesRefinement) return undefined;
    const normalizedTitle = nextTitle.trim().replace(/\s+/gu, " ");
    if (!normalizedTitle) throw new Error("Session title is required");
    if (source === "refinement") {
      this.refinedSessionTitles.set(session, { previous: expectedTitle, title: normalizedTitle });
    } else {
      this.refinedSessionTitles.delete(session);
    }
    session.title = normalizedTitle;
    session.updatedAt = new Date().toISOString();
    await this.saveCatalog();
    return structuredClone(session);
  }

  getPermissionEpoch(epochId: string): PermissionEpoch | undefined {
    return this.catalog.permissionEpochs.find((epoch) => epoch.id === epochId);
  }

  getSessionPermissionEpoch(sessionId: string): PermissionEpoch | undefined {
    const session = this.getSession(sessionId);
    return session ? this.getPermissionEpoch(session.permissionEpochId) : undefined;
  }

  listPermissionEpochs(sessionId: string): PermissionEpoch[] {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return structuredClone(this.catalog.permissionEpochs.filter((epoch) => epoch.sessionId === sessionId));
  }

  async rotatePermissionEpoch(
    sessionId: string,
    reason: string,
    memoryLostReason?: string,
    executeGrantScope?: PermissionGrantScope,
  ): Promise<PermissionEpoch> {
    const session = this.assertSessionWritable(sessionId);
    const current = this.getPermissionEpoch(session.permissionEpochId);
    const epoch = createPermissionEpoch(
      sessionId,
      reason,
      memoryLostReason,
      executeGrantScope,
      this.currentSandboxNetworkAccess(),
      epochDirectoryMounts(current ?? {}),
    );
    this.catalog.permissionEpochs.push(epoch);
    session.permissionEpochId = epoch.id;
    session.updatedAt = epoch.createdAt;
    await this.saveCatalog();
    return epoch;
  }

  /**
   * Add read-only host context mounts to the Session's current Permission
   * Epoch without losing the mounts already granted there. Returns the
   * existing epoch unchanged when every mount is already present, otherwise a
   * fresh epoch that keeps the current execute scope and network snapshot (so
   * the standing sandbox mounts survive a permission rotation). Mounts only
   * ever widen through this method, never silently replace the set; later
   * epoch rotations preserve them for the lifetime of the Session.
   */
  async extendSessionPermissionEpoch(
    sessionId: string,
    additions: readonly PermissionDirectoryMount[],
    reason: string,
  ): Promise<PermissionEpoch> {
    const session = this.assertSessionWritable(sessionId);
    const current = this.getPermissionEpoch(session.permissionEpochId);
    if (!current) throw new Error("Permission Epoch not found");
    const existing = epochDirectoryMounts(current);
    const kindOf = (mount: PermissionDirectoryMount): "directory" | "file" => (mount.kind === "file" ? "file" : "directory");
    // `/ctx/proj` and `/ctx/proj/` are the same folder; a trailing slash must
    // not buy a second bind or escape the file-under-folder pruning below.
    const normalizePath = (kind: "directory" | "file", path: string): string =>
      kind === "directory" ? path.replace(/\/+$/, "") || "/" : path;
    const keyOf = (mount: PermissionDirectoryMount): string => `${kindOf(mount)}:${normalizePath(kindOf(mount), mount.path)}`;
    const merged = existing.map((mount) => ({
      ...mount,
      path: normalizePath(kindOf(mount), mount.path),
    }));
    const known = new Set(merged.map(keyOf));
    for (const addition of additions) {
      const trimmed = addition.path?.trim();
      if (!trimmed) throw new Error("Local context mount path is malformed");
      const kind = kindOf(addition);
      const path = normalizePath(kind, trimmed);
      const mount: PermissionDirectoryMount = kind === "file" ? { kind: "file", path } : { kind: "directory", path };
      const key = keyOf(mount);
      if (known.has(key)) continue;
      if (merged.length >= 16) throw new Error("A Session can mount at most 16 local context items");
      known.add(key);
      merged.push(mount);
    }
    // A file inside an authorized folder needs no separate mount: the folder
    // bind already exposes it read-only, and two binds for the same path
    // would make the persistent-sandbox mount identity depend on redundancy.
    const folders = merged.filter((mount) => kindOf(mount) === "directory").map((mount) => mount.path.replace(/\/$/, ""));
    const pruned = merged.filter((mount) => kindOf(mount) !== "file"
      || !folders.some((folder) => mount.path === folder || mount.path.startsWith(`${folder}/`)));
    const unchanged = pruned.length === existing.length && pruned.every((mount, index) => keyOf(mount) === keyOf(existing[index]!));
    if (unchanged) return structuredClone(current);
    const epoch = createPermissionEpoch(
      sessionId,
      reason,
      undefined,
      current.executeGrantScope,
      epochSandboxNetworkAccess(current),
      pruned,
    );
    this.catalog.permissionEpochs.push(epoch);
    session.permissionEpochId = epoch.id;
    session.updatedAt = epoch.createdAt;
    await this.saveCatalog();
    return structuredClone(epoch);
  }

  listPermissionRequests(sessionId?: string): PermissionRequest[] {
    const session = sessionId ? this.getSession(sessionId) : undefined;
    if (sessionId && !session) throw new Error("Session not found");
    return structuredClone(this.catalog.permissionRequests.filter((request) => !session
      || request.sessionId === session.id
      || (request.projectId === session.projectId && request.sessionId === undefined)))
      .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  listPermissionGrants(): PermissionGrant[] {
    return structuredClone(this.catalog.permissionGrants.filter((grant) => grant.state === "active"))
      .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  getPermissionGrant(grantId: string): PermissionGrant | undefined {
    const grant = this.catalog.permissionGrants.find((candidate) => candidate.id === grantId);
    return grant ? structuredClone(grant) : undefined;
  }

  getPermissionRequest(requestId: string): PermissionRequest | undefined {
    const request = this.catalog.permissionRequests.find((candidate) => candidate.id === requestId);
    return request ? structuredClone(request) : undefined;
  }

  listPermissionAuthorizations(
    sessionId: string,
    filters: { executionId?: string } = {},
  ): PermissionAuthorization[] {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    if (!this.database) throw new Error("Catalog database is not initialized");
    const rows = filters.executionId
      ? this.database.prepare(`
          SELECT record_json FROM permission_authorizations
          WHERE session_id = ? AND execution_id = ?
          ORDER BY created_at DESC
        `).all(sessionId, filters.executionId)
      : this.database.prepare(`
          SELECT record_json FROM permission_authorizations
          WHERE session_id = ?
          ORDER BY created_at DESC
        `).all(sessionId);
    return rows.map((row) =>
      parsePermissionAuthorization((row as { record_json: string }).record_json));
  }

  getPermissionAuthorization(authorizationId: string): PermissionAuthorization | undefined {
    if (!this.database) throw new Error("Catalog database is not initialized");
    const row = this.database.prepare(
      "SELECT record_json FROM permission_authorizations WHERE id = ?",
    ).get(authorizationId) as { record_json: string } | undefined;
    return row ? parsePermissionAuthorization(row.record_json) : undefined;
  }

  async ensureLegacyPermissionAuthorization(
    sessionId: string,
    action: PermissionAction,
    resource: string,
    permissionGrantId: string,
  ): Promise<PermissionAuthorization> {
    const existing = this.listPermissionAuthorizations(sessionId)
      .find((authorization) =>
        authorization.action === action
        && authorization.resource === resource
        && authorization.permissionGrantId === permissionGrantId);
    if (existing) return existing;
    const session = this.assertSessionWritable(sessionId);
    const authorization = this.createPermissionAuthorization({
      action,
      outcome: "allowed",
      permissionEpochId: session.permissionEpochId,
      permissionGrantId,
      resource,
      session,
      source: "legacy_grant",
    });
    await this.appendPermissionAuthorizations([authorization]);
    return structuredClone(authorization);
  }

  private createPermissionAuthorization(input: {
    action: PermissionAction;
    description?: PermissionDescription;
    executionId?: string;
    outcome: "allowed" | "denied";
    permissionEpochId: string;
    permissionGrantId?: string;
    permissionRequestId?: string;
    reason?: string;
    resource: string;
    session: Session;
    source: PermissionAuthorizationSource;
    toolCallId?: string;
  }): PermissionAuthorization {
    const description = normalizePermissionDescription(input.description);
    return {
      action: input.action,
      approvalMode: input.session.approvalMode,
      createdAt: new Date().toISOString(),
      ...(description ? { description } : {}),
      ...(input.executionId ? { executionId: input.executionId } : {}),
      id: randomUUID(),
      outcome: input.outcome,
      permissionEpochId: input.permissionEpochId,
      ...(input.permissionGrantId ? { permissionGrantId: input.permissionGrantId } : {}),
      ...(input.permissionRequestId ? { permissionRequestId: input.permissionRequestId } : {}),
      projectId: input.session.projectId,
      ...(input.reason ? { reason: input.reason } : {}),
      resource: input.resource,
      sessionId: input.session.id,
      source: input.source,
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
    };
  }

  /**
   * The Auto preset's deterministic decision for one action. Remote shell and
   * Python calls ask without a decision: the policy's platform and workspace
   * are the API host's, not the remote Runner's.
   */
  private autoApprovalDecision(
    session: Session,
    action: PermissionAction,
    resource: string,
    description: PermissionDescription | undefined,
  ) {
    const platform: AutoApprovalPlatform | undefined = process.platform === "linux" ? "linux"
      : process.platform === "darwin" ? "darwin"
        : process.platform === "win32" ? "win32"
          : undefined;
    if (!platform) return undefined;
    if ((description?.kind === "shell" || description?.kind === "python") && description.remoteHostAlias) return undefined;
    const subagentId = description?.kind === "shell" || description?.kind === "python" ? description.subagentId : undefined;
    const workspaceRoot = subagentId ? this.agentWorkspacePath(session.id, subagentId) : this.workspacePath(session.id);
    const api = platform === "win32" ? win32 : posix;
    const rawCwd = description?.kind === "shell" || description?.kind === "python" ? description.cwd : undefined;
    const cwd = rawCwd
      ? api.normalize(api.isAbsolute(rawCwd) ? rawCwd : api.resolve(workspaceRoot, rawCwd))
      : workspaceRoot;
    return decideAutoApproval({
      action,
      ...(description ? { description } : {}),
      cwd,
      homeDir: homedir(),
      isDirectory: (candidate) => {
        try {
          // The policy hands over the operand as written; relative names are
          // relative to the command's cwd, not to the API process.
          const absolute = api.isAbsolute(candidate) ? candidate : api.resolve(cwd, candidate);
          return statSync(absolute).isDirectory();
        } catch {
          return undefined;
        }
      },
      platform,
      resolveRealPath: (candidate) => {
        try {
          return realpathSync(candidate);
        } catch {
          return undefined;
        }
      },
      resource,
      workspaceRoot,
    });
  }

  /**
   * The JiuwenSwarm backend: its permission engine already decided about the tool call (and asked the user when its
   * policy says so), so the privileged action is allowed here and recorded as JiuwenSwarm's decision.
   *
   * JiuwenSwarm's own ask (`chat.ask_user_question`, mapped by `requestApproval` in runs/index.ts through the usual
   * `requestPermission`/mode-switch/decide machinery) already recorded an authorization for this same tool call
   * before the call was ever allowed to reach this bridge-side check — this function used to always mint a second
   * one regardless, so every JiuwenSwarm-gated call double-booked one decision as two authorization rows (caught by
   * server.test.ts's exact-count assertions once a run made more than one gated call). Reuse that first record by
   * `toolCallId` instead of creating a redundant one; a call whose tool was never asked about (not in
   * `JIUWENSWARM_ASK_TOOLS`, so JiuwenSwarm allowed it without a question) has no such record and still gets one
   * created here, as before.
   */
  async authorizeByJiuwenSwarm(
    sessionId: string,
    action: PermissionAction,
    resourceValue: string,
    context: { executionId?: string; toolCallId?: string } = {},
  ): Promise<{ allowed: true; authorization: PermissionAuthorization }> {
    const session = this.assertSessionWritable(sessionId);
    if (context.toolCallId) {
      const already = this.listPermissionAuthorizations(sessionId)
        .find((candidate) => candidate.toolCallId === context.toolCallId);
      if (already) return { allowed: true, authorization: already };
    }
    const authorization = this.createPermissionAuthorization({
      action,
      ...context,
      outcome: "allowed",
      permissionEpochId: session.permissionEpochId,
      resource: resourceValue.trim().slice(0, 500),
      session,
      source: "jiuwenswarm",
    });
    await this.appendPermissionAuthorizations([authorization]);
    return { allowed: true, authorization: structuredClone(authorization) };
  }

  async requestPermission(
    sessionId: string,
    action: PermissionAction,
    resourceValue: string,
    summaryValue: string,
    context: { description?: PermissionDescription; executionId?: string; toolCallId?: string; waitTimeoutMs?: number } = {},
  ): Promise<
    { allowed: true; authorization: PermissionAuthorization }
    | { allowed: false; request: PermissionRequest }
  > {
    const session = this.assertSessionWritable(sessionId);
    if (!new Set<PermissionAction>(["sandbox_network", "direct_code", "artifact_download", "code", "connector", "directory", "host", "remote_job"]).has(action)) {
      throw new Error("Unsupported permission action");
    }
    const resource = resourceValue.trim().slice(0, 500);
    const summary = action === "direct_code" ? summaryValue.trim() : summaryValue.trim().replace(/\s+/g, " ").slice(0, action === "sandbox_network" ? 6000 : 500);
    if (!resource || !summary) throw new Error("Permission resource and summary are required");
    if (!context.executionId && !refusesMatchingGrant(action)) {
      // Reusing a card answered before the run started is for requests whose
      // answer can be spent on the next call. A directory grant cannot: it is
      // bound to the paths its card named and to a one-use ticket, so a second
      // call would inherit an authorization for a path list nobody re-approved.
      // The directory flow passes an executionId anyway; this is the belt to
      // that brace, not the whole defence.
      const approvedPreflight = this.catalog.permissionRequests.findLast((request) =>
        request.sessionId === session.id
        && request.action === action
        && request.resource === resource
        && request.state === "allowed"
        && !request.executionId
        && !request.grantId
        && !request.authorizationConsumedAt
        && Boolean(request.permissionAuthorizationId));
      if (approvedPreflight?.permissionAuthorizationId) {
        const authorization = this.getPermissionAuthorization(approvedPreflight.permissionAuthorizationId);
        if (authorization?.outcome === "allowed") {
          approvedPreflight.authorizationConsumedAt = new Date().toISOString();
          await this.saveCatalog();
          return { allowed: true, authorization };
        }
      }
    }
    // Always Allow means what it says: a command that runs on the host is
    // authorized here like any other action instead of asking forever (#2136).
    // A host-directory grant exposes host data to a model-driven caller, so it
    // stays card-only: always a card, never auto-approved. (#2136 removed the
    // earlier direct_code exemption; directory is the only remaining one.)
    if (session.approvalMode === "always_allow" && !neverAutoApproves(action)) {
      const authorization = this.createPermissionAuthorization({
        action,
        ...context,
        outcome: "allowed",
        permissionEpochId: session.permissionEpochId,
        resource,
        session,
        source: "always_allow",
      });
      await this.appendPermissionAuthorizations([authorization]);
      return { allowed: true, authorization: structuredClone(authorization) };
    }
    // A directory grant ignores every standing grant, including a one-use one.
    // Each authorization is bound to the paths its card named, so a grant —
    // from a stale client that still offered "allow matching", or from an
    // older catalog — must not stand in for the user's decision now. Its
    // one-use flow is the consent ticket, not a grant. `direct_code` keeps
    // honouring its grants: that is the existing product behaviour.
    const matcherResource = permissionMatcherResource(action, resource);
    // The Auto preset decides before any grant: a read-only action is allowed
    // with an audit record, an uncertain one falls through to the usual grant
    // or card, and a high-risk match forces a card even when a grant exists.
    const autoDecision = session.approvalMode === "auto"
      ? this.autoApprovalDecision(session, action, resource, context.description)
      : undefined;
    if (autoDecision?.outcome === "allow") {
      const authorization = this.createPermissionAuthorization({
        action,
        ...context,
        outcome: "allowed",
        permissionEpochId: session.permissionEpochId,
        reason: autoDecision.reason,
        resource,
        session,
        source: "auto",
      });
      await this.appendPermissionAuthorizations([authorization]);
      return { allowed: true, authorization: structuredClone(authorization) };
    }
    // A direct-host consent names the command's class, so a grant for
    // `gh issue` answers a different `gh issue …` line without a second card —
    // but only on the same Runner, target, account, workspace and cwd the grant was
    // made for, which the class key carries.
    const directClass = context.description?.kind === "direct-host"
      ? directCommandClass(context.description.command, context.description)
      : undefined;
    const matchesResource = (candidate: string) => candidate === matcherResource
      || candidate === resource
      || (directClass !== undefined && candidate === directClass);
    const standing = this.catalog.permissionGrants.find((grant) => grant.action === action
      && matchesResource(grant.resource)
      && grant.state === "active"
      && grant.scope !== "once"
      && (grant.scope === "global"
        || (grant.scope === "project" && grant.projectId === session.projectId)
        || ((grant.scope === "conversation" || grant.scope === "session") && grant.sessionId === session.id)));
    // A grant answers the class of operation the reader approved, not the
    // concrete target. A high-risk command and every target/path decision Auto
    // could not prove safe must ask again even when a grant exists.
    // A directory grant ignores every standing grant and every one-use grant:
    // refusesMatchingGrant(action) short-circuits the lookup before the Auto
    // rule below is consulted, so a blanket mode, a stale grant or a one-use
    // grant left in an older catalog can never stand in for the card.
    const grant = refusesMatchingGrant(action)
      ? undefined
      : autoDecision && AUTO_APPROVAL_GRANT_CANNOT_ANSWER.has(autoDecision.rule)
      ? undefined
      : standing ?? this.catalog.permissionGrants.find((candidate) => candidate.action === action
      && matchesResource(candidate.resource)
      && candidate.state === "active"
      && candidate.scope === "once"
      && candidate.sessionId === session.id
      && (candidate.usesRemaining ?? 0) > 0);
    if (grant) {
      const authorize = (currentSession: Session) => this.createPermissionAuthorization({
        action, ...context, outcome: "allowed", permissionEpochId: currentSession.permissionEpochId,
        permissionGrantId: grant.id, resource, session: currentSession, source: "existing_grant",
      });
      if (grant.scope === "once") {
        const result = await this.saveCatalogWithAuthorizations(() => {
          const current = this.catalog.permissionGrants.find((candidate) => candidate.id === grant.id);
          if (!current || current.state !== "active" || (current.usesRemaining ?? 0) < 1) {
            throw new SessionStoreHttpError("Permission grant changed; retry authorization", 409);
          }
          this.catalog.permissionGrants = this.catalog.permissionGrants.filter((candidate) => candidate.id !== grant.id);
          const authorization = authorize(this.assertSessionWritable(sessionId));
          return { authorizations: [authorization], authorization };
        });
        return { allowed: true, authorization: structuredClone(result.authorization) };
      }
      const authorization = authorize(this.assertSessionWritable(sessionId));
      await this.appendPermissionAuthorizations([authorization]);
      return { allowed: true, authorization: structuredClone(authorization) };
    }
    const description = normalizePermissionDescription(context.description);
    const request: PermissionRequest = {
      action,
      createdAt: new Date().toISOString(),
      ...(description ? { description } : {}),
      ...(context.executionId ? { executionId: context.executionId } : {}),
      id: randomUUID(),
      projectId: session.projectId,
      resource,
      sessionId: session.id,
      state: "pending",
      summary,
      ...(context.toolCallId ? { toolCallId: context.toolCallId } : {}),
      // The limit this run waits under, so the card can state it. Only a
      // caller that knows the run's snapshot supplies it; an absent value
      // means "not recorded", not "unlimited".
      ...(context.waitTimeoutMs === undefined ? {} : { waitTimeoutMs: context.waitTimeoutMs }),
    };
    this.catalog.permissionRequests.push(request);
    await this.saveCatalog();
    return { allowed: false, request: structuredClone(request) };
  }

  async decidePermissionRequest(
    requestId: string,
    decision: PermissionDecision,
    memoryLostReason?: string,
  ): Promise<{
    authorization: PermissionAuthorization;
    authorizations: PermissionAuthorization[];
    grant?: PermissionGrant;
    permissionEpoch: PermissionEpoch;
    request: PermissionRequest;
    resolvedRequests: PermissionRequest[];
  }> {
    return await this.saveCatalogWithAuthorizations(() => {
      const request = this.catalog.permissionRequests.find((candidate) => candidate.id === requestId);
      if (!request) throw new Error("Permission request not found");
      // An expired question stays on screen as evidence, so a decision can still
      // arrive for it — from a stale window, a retried click, or a client that
      // rendered before the wait ran out. It must not grant anything: the run it
      // belonged to is gone, and `allow_matching` would write a session-wide
      // grant from a card the user only thought they were answering (#1765).
      if (request.state === "expired") throw new PermissionRequestExpiredError(requestId);
      if (request.state !== "pending") throw new Error("Permission request was already decided");
      if (!new Set<PermissionDecision>(["allow_once", "allow_matching", "deny"]).has(decision)) {
        throw new Error("Invalid permission decision");
      }
      if (!request.sessionId) throw new Error("Permission decisions require a Session");
      const session = this.assertSessionWritable(request.sessionId);
      const decidedAt = new Date().toISOString();
      const allowed = decision !== "deny";
      let grant: PermissionGrant | undefined;
      if (decision === "allow_matching") {
        // A matching grant is a blanket approval. `directory` cannot have one:
        // every directory authorization is bound to the exact paths in its card
        // and to a one-use ticket, so a standing grant would answer "which
        // paths" for requests the user never saw a card for. The UI hides the
        // answer, but the HTTP endpoint accepts it from any client, so the
        // refusal belongs here rather than in a renderer. `direct_code` keeps
        // the button: pressing it is a real decision, and that is the existing
        // product behaviour.
        if (refusesMatchingGrant(request.action)) {
          throw new Error(`A ${request.action} permission cannot be allowed for matching requests; use allow_once or deny`);
        }
        grant = {
          action: request.action,
          createdAt: decidedAt,
          id: randomUUID(),
          resource: request.description?.kind === "direct-host"
            ? directCommandClass(request.description.command, request.description)
            : permissionMatcherResource(request.action, request.resource),
          scope: "session",
          sessionId: request.sessionId,
          state: "active",
        };
        this.catalog.permissionGrants.push(grant);
      }
      const resolvedRequests = decision === "allow_matching"
        ? this.catalog.permissionRequests.filter((candidate) =>
            candidate.state === "pending"
            && candidate.sessionId === session.id
            && candidate.action === request.action
            && (permissionMatcherResource(candidate.action, candidate.resource) === grant!.resource
              || (candidate.description?.kind === "direct-host"
                && directCommandClass(candidate.description.command, candidate.description) === grant!.resource)))
        : [request];
      const permissionEpoch = createPermissionEpoch(
        session.id,
        decision === "allow_matching" && resolvedRequests.length > 1
          ? `${resolvedRequests.length} matching ${request.action} permissions allowed`
          : `${request.action} permission ${allowed ? "allowed" : "denied"}`,
        memoryLostReason,
        grant?.scope,
        this.currentSandboxNetworkAccess(),
        epochDirectoryMounts(this.getPermissionEpoch(session.permissionEpochId) ?? {}),
      );
      this.catalog.permissionEpochs.push(permissionEpoch);
      session.permissionEpochId = permissionEpoch.id;
      session.updatedAt = permissionEpoch.createdAt;
      const authorizations = resolvedRequests.map((resolvedRequest) => {
        resolvedRequest.decidedAt = decidedAt;
        resolvedRequest.decision = allowed ? "allowed" : "denied";
        resolvedRequest.state = allowed ? "allowed" : "denied";
        resolvedRequest.decisionEpochId = permissionEpoch.id;
        if (grant) resolvedRequest.grantId = grant.id;
        const authorization = this.createPermissionAuthorization({
          action: resolvedRequest.action,
          ...(resolvedRequest.description ? { description: resolvedRequest.description } : {}),
          ...(resolvedRequest.executionId ? { executionId: resolvedRequest.executionId } : {}),
          outcome: allowed ? "allowed" : "denied",
          permissionEpochId: permissionEpoch.id,
          ...(grant ? { permissionGrantId: grant.id } : {}),
          permissionRequestId: resolvedRequest.id,
          resource: resolvedRequest.resource,
          session,
          source: decision === "deny"
            ? "user_deny"
            : decision === "allow_matching" && resolvedRequest.id !== request.id
              ? "existing_grant"
              : decision === "allow_matching"
                ? "user_grant"
                : "user_once",
          ...(resolvedRequest.toolCallId ? { toolCallId: resolvedRequest.toolCallId } : {}),
        });
        resolvedRequest.permissionAuthorizationId = authorization.id;
        return authorization;
      });
      const authorization = authorizations.find((candidate) => candidate.permissionRequestId === request.id);
      if (!authorization) throw new Error("Permission decision did not authorize the selected request");
      return {
        authorization: structuredClone(authorization),
        authorizations: structuredClone(authorizations),
        ...(grant ? { grant: structuredClone(grant) } : {}),
        permissionEpoch: structuredClone(permissionEpoch),
        request: structuredClone(request),
        resolvedRequests: structuredClone(resolvedRequests),
      };
    });
  }

  async cancelPendingPermissionRequest(requestId: string): Promise<PermissionRequest | undefined> {
    const request = this.catalog.permissionRequests.find((candidate) => candidate.id === requestId);
    if (!request || request.state !== "pending") return undefined;
    request.state = "cancelled";
    request.decidedAt = new Date().toISOString();
    await this.saveCatalog();
    return structuredClone(request);
  }

  async cancelPendingPermissionRequests(executionId: string): Promise<PermissionRequest[]> {
    const cancelled = this.catalog.permissionRequests.filter((request) =>
      request.executionId === executionId && request.state === "pending");
    if (!cancelled.length) return [];
    const now = new Date().toISOString();
    for (const request of cancelled) {
      request.state = "cancelled";
      request.decidedAt = now;
    }
    await this.saveCatalog();
    return structuredClone(cancelled);
  }

  /**
   * Retire one question nobody answered before its wait ran out (#1765).
   *
   * Deliberately not `cancelPendingPermissionRequest`: that state says the run
   * ended underneath the request, and it is what a user's own stop produces.
   * An expired request must stay distinguishable from both a refusal and a
   * cancellation, because the card survives the run and the transcript is the
   * only record that the question was ever asked.
   *
   * The request is not answerable afterwards; `decidePermissionRequest`
   * refuses it, so the retained card is evidence, never a live button.
   */
  async expirePendingPermissionRequest(requestId: string): Promise<PermissionRequest | undefined> {
    const request = this.catalog.permissionRequests.find((candidate) => candidate.id === requestId);
    if (!request || request.state !== "pending") return undefined;
    request.state = "expired";
    request.decidedAt = new Date().toISOString();
    await this.saveCatalog();
    return structuredClone(request);
  }

  async setApprovalMode(
    sessionId: string,
    approvalMode: Session["approvalMode"],
    memoryLostReason?: string,
  ): Promise<{
    authorizations: PermissionAuthorization[];
    permissionEpoch: PermissionEpoch;
    resolvedPendingRequests: PermissionRequest[];
    session: Session;
  }> {
    const session = this.assertSessionWritable(sessionId);
    if (approvalMode !== "always_allow" && approvalMode !== "ask_for_dangerous" && approvalMode !== "auto") {
      throw new Error("Invalid approval mode");
    }
    if (session.approvalMode === approvalMode) {
      const permissionEpoch = this.getSessionPermissionEpoch(sessionId);
      if (!permissionEpoch) throw new Error("Permission Epoch not found");
      return {
        authorizations: [],
        permissionEpoch: structuredClone(permissionEpoch),
        resolvedPendingRequests: [],
        session: structuredClone(session),
      };
    }
    return await this.saveCatalogWithAuthorizations(() => {
      const session = this.assertSessionWritable(sessionId);
      const permissionEpoch = createPermissionEpoch(
        session.id,
        `Approval mode changed to ${approvalMode}`,
        memoryLostReason,
        undefined,
        this.currentSandboxNetworkAccess(),
        epochDirectoryMounts(this.getPermissionEpoch(session.permissionEpochId) ?? {}),
      );
      session.approvalMode = approvalMode;
      session.permissionEpochId = permissionEpoch.id;
      session.updatedAt = permissionEpoch.createdAt;
      this.catalog.permissionEpochs.push(permissionEpoch);
      // Auto does not settle pending cards: whether each one would be allowed
      // depends on its command and paths, and leaving the question is safer than
      // guessing on the reader's behalf. Only Always Allow settles them all.
      const resolvedPendingRequests = approvalMode === "always_allow"
        ? this.catalog.permissionRequests.filter((request) =>
            request.sessionId === session.id && request.state === "pending" && !neverAutoApproves(request.action))
        : [];
      const authorizations = resolvedPendingRequests.map((request) => {
        request.decidedAt = permissionEpoch.createdAt;
        request.decision = "allowed";
        request.decisionEpochId = permissionEpoch.id;
        request.state = "allowed";
        const authorization = this.createPermissionAuthorization({
          action: request.action,
          ...(request.description ? { description: request.description } : {}),
          ...(request.executionId ? { executionId: request.executionId } : {}),
          outcome: "allowed",
          permissionEpochId: permissionEpoch.id,
          permissionRequestId: request.id,
          resource: request.resource,
          session,
          source: "always_allow",
          ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
        });
        request.permissionAuthorizationId = authorization.id;
        return authorization;
      });
      return {
        authorizations: structuredClone(authorizations),
        permissionEpoch: structuredClone(permissionEpoch),
        resolvedPendingRequests: structuredClone(resolvedPendingRequests),
        session: structuredClone(session),
      };
    });
  }

  async revokePermissionGrant(grantId: string, memoryLostReason?: string): Promise<PermissionGrant> {
    const grant = this.catalog.permissionGrants.find((candidate) => candidate.id === grantId);
    if (!grant) throw new Error("Permission grant not found");
    if (grant.state === "revoked") return structuredClone(grant);
    grant.state = "revoked";
    grant.revokedAt = new Date().toISOString();
    if (grant.sessionId) {
      const session = this.assertSessionWritable(grant.sessionId);
      const permissionEpoch = createPermissionEpoch(
        session.id,
        "Permission grant revoked",
        memoryLostReason,
        undefined,
        this.currentSandboxNetworkAccess(),
        epochDirectoryMounts(this.getPermissionEpoch(session.permissionEpochId) ?? {}),
      );
      this.catalog.permissionEpochs.push(permissionEpoch);
      session.permissionEpochId = permissionEpoch.id;
      session.updatedAt = permissionEpoch.createdAt;
    }
    await this.saveCatalog();
    return structuredClone(grant);
  }

  listEnvironmentRevisions(): EnvironmentRevision[] {
    return [...this.catalog.environmentRevisions];
  }

  listEnvironments(): Environment[] {
    return [...this.catalog.environments];
  }

  /** Drop Session pins naming environments that left the local catalog. */
  private clearSessionEnvironmentPins(environmentIds: ReadonlySet<string>): void {
    for (const session of this.catalog.sessions) {
      const pinned = session.settingsOverrides?.externalEnvironmentId;
      if (typeof pinned !== "string" || !environmentIds.has(pinned)) continue;
      const input: RuntimeSettingsOverrides = { ...session.settingsOverrides };
      delete input.externalEnvironmentId;
      const normalized = this.normalizeSessionOverrides(input, session.settingsOverrides);
      session.settingsOverrides = normalized;
      session.updatedAt = new Date().toISOString();
    }
  }

  async replaceScientificEnvironmentCatalog(
    environments: Environment[],
    revisions: EnvironmentRevision[],
    runnerId = "local",
  ): Promise<void> {
    // Remote execution imports immutable audit revisions, not the local
    // environment picker. Refreshing either Runner must retain past run refs.
    const previousExternalIds = new Set(this.catalog.environments
      .filter((environment) => environment.kind === "external")
      .map((environment) => environment.id));
    if (runnerId === "local") this.catalog.environments = structuredClone(environments);
    if (this.catalog.defaultExternalEnvironmentId
      && !this.catalog.environments.some((environment) => environment.id === this.catalog.defaultExternalEnvironmentId
        && environment.kind === "external")) {
      delete this.catalog.defaultExternalEnvironmentId;
    }
    if (runnerId === "local") {
      // A Session pinned to an environment that no longer exists would fail
      // every execution until someone reset the row by hand.
      const current = new Set(this.catalog.environments.map((environment) => environment.id));
      const removed = new Set([...previousExternalIds].filter((id) => !current.has(id)));
      if (removed.size) this.clearSessionEnvironmentPins(removed);
    }
    const systemRevisions = this.catalog.environmentRevisions
      .filter((revision) => isSystemEnvironmentRevisionId(revision.id));
    if (!systemRevisions.some((revision) => revision.id === DEFAULT_ENVIRONMENT_REVISION_ID)) {
      systemRevisions.push(defaultEnvironmentRevision());
    }
    if (!systemRevisions.some((revision) => revision.id === defaultShellEnvironmentRevision().id)) {
      systemRevisions.push(defaultShellEnvironmentRevision());
    }
    const retained = new Map(this.catalog.environmentRevisions.map((revision) => [revision.id, revision]));
    for (const revision of [...systemRevisions, ...structuredClone(revisions)]) retained.set(revision.id, revision);
    this.catalog.environmentRevisions = [...retained.values()];
    await this.saveCatalog();
  }

  async getSessionDetail(sessionId: string): Promise<SessionDetail | undefined> {
    const session = this.getSession(sessionId);
    if (!session) return undefined;
    const runs = await this.listSessionRuns(sessionId);
    // The gate lives in the catalog database and is unreadable once the store
    // is closed: a detail read after close (test teardown, shutdown) still
    // succeeds with no held queue instead of throwing "database is not open".
    const queuePaused = this.database !== undefined
      && !session.archivedAt && !this.notifications.canWake(sessionId) && runs.some(isAwaitingQueueSlot);
    return {
      ...session,
      messages: await this.readMessages(sessionId),
      queuePaused,
    };
  }

  async readMessages(sessionId: string): Promise<ChatMessage[]> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    try {
      return JSON.parse(await readFile(this.messagesPath(sessionId), "utf8")) as ChatMessage[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  /** Restore an immutable transcript from a validated research package. */
  async restoreMessages(sessionId: string, messages: ChatMessage[]): Promise<ChatMessage[]> {
    const session = this.assertSessionWritable(sessionId);
    await mkdir(resolve(this.dataDir, "messages"), { recursive: true });
    const result = await this.mutateArray<ChatMessage, ChatMessage[]>(this.messagesPath(sessionId), (existing) => {
      const existingIds = new Set(existing.map((message) => message.id));
      const incomingIds = new Set<string>();
      for (const message of messages) {
        if (!message.id || incomingIds.has(message.id)) throw new Error("Research package contains duplicate message ids");
        incomingIds.add(message.id);
      }
      existing.push(...messages.filter((message) => !existingIds.has(message.id)).map((message) => structuredClone(message)));
      return structuredClone(existing);
    });
    const latest = result.toSorted((left, right) => left.createdAt.localeCompare(right.createdAt)).at(-1);
    if (latest) {
      session.updatedAt = session.updatedAt > latest.createdAt ? session.updatedAt : latest.createdAt;
      await this.saveCatalog();
    }
    return result;
  }

  async listSessionRuns(sessionId: string): Promise<SessionRun[]> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return (await this.readArray<SessionRun>(this.sessionRunsPath(sessionId)))
      .toSorted((left, right) => left.queueOrder - right.queueOrder || left.createdAt.localeCompare(right.createdAt));
  }

  /** Keep the active-run index in step with one run write.
   *
   * Each Session keeps every unfinished run, not only the highest-priority one: a
   * terminal event for that winner must reveal the queued run behind it, not
   * erase the Session's indicator until the next list read. */
  private indexActiveRun(sessionId: string, run: Pick<SessionRun, "id" | "status">): void {
    const runs = this.activeRunIndex.get(sessionId) ?? new Map<string, SessionActiveRun["status"]>();
    if (run.status !== "blocked" && run.status !== "running" && run.status !== "queued") {
      runs.delete(run.id);
      if (runs.size === 0) this.activeRunIndex.delete(sessionId);
      else this.activeRunIndex.set(sessionId, runs);
      return;
    }
    runs.set(run.id, run.status);
    this.activeRunIndex.set(sessionId, runs);
  }

  /** Build the active-run index once, from every Session's runs file.
   *
   * Runs are stored one JSON file per Session, so there is no table or single
   * file to join. Paying that scan once at load keeps the sidebar's listing from
   * opening N files on every refresh; `indexActiveRun` keeps the result true as
   * runs are created, change status, or are deleted. */
  private async rebuildActiveRunIndex(): Promise<void> {
    const index = new Map<string, Map<string, SessionActiveRun["status"]>>();
    for (const session of this.catalog.sessions) {
      // One unreadable run history must not keep the whole service from
      // starting; that Session simply shows no indicator until it is repaired.
      const runs = await this.readArray<SessionRun>(this.sessionRunsPath(session.id)).catch(() => [] as SessionRun[]);
      const active = new Map<string, SessionActiveRun["status"]>();
      for (const run of runs) {
        if (run.status === "blocked" || run.status === "running" || run.status === "queued") {
          active.set(run.id, run.status);
        }
      }
      if (active.size > 0) index.set(session.id, active);
    }
    this.activeRunIndex = index;
    this.activeRunIndexReady = true;
  }

  /**
   * Every Session's one unfinished run, for the sidebar's project listing.
   *
   * A map lookup per row, not a run read: the index is built once at load and
   * maintained by every run mutation. A Session can hold a running turn with
   * more messages queued behind it; the stored runs are reduced here to the
   * highest-priority one (`blocked > running > queued`), matching the one
   * indicator its row can draw.
   */
  async listActiveSessionRuns(sessionIds: readonly string[]): Promise<Map<string, SessionActiveRun>> {
    if (!this.activeRunIndexReady) await this.rebuildActiveRunIndex();
    const active = new Map<string, SessionActiveRun>();
    for (const sessionId of sessionIds) {
      const runs = this.activeRunIndex.get(sessionId);
      if (runs === undefined) continue;
      let selected: SessionActiveRun | undefined;
      for (const [runId, status] of runs) {
        if (selected === undefined
          || ACTIVE_SESSION_RUN_PRIORITY[status] > ACTIVE_SESSION_RUN_PRIORITY[selected.status]) {
          selected = { id: runId, status };
        }
      }
      if (selected !== undefined) active.set(sessionId, selected);
    }
    return active;
  }

  async getSessionRun(sessionId: string, runId: string): Promise<SessionRun | undefined> {
    return (await this.listSessionRuns(sessionId)).find((run) => run.id === runId);
  }

  /** Import historical runs atomically as terminal records, never briefly queue them. */
  async restoreSessionRun(sessionId: string, imported: SessionRun): Promise<SessionRun> {
    this.assertSessionWritable(sessionId);
    if (["queued", "running", "blocked"].includes(imported.status)) {
      throw new Error("Imported runs must have a terminal status");
    }
    const run = await this.mutateArray<SessionRun, SessionRun>(this.sessionRunsPath(sessionId), (runs) => {
      const run = { ...structuredClone(imported), sessionId, notificationDelivery: undefined };
      if (runs.some((item) => item.id === run.id)) throw new Error("Duplicate imported run id");
      if (!this.isResearchRestoring(sessionId)) run.queueOrder = runs.reduce((max, item) => Math.max(max, item.queueOrder), 0) + 1;
      runs.push(run);
      return structuredClone(run);
    });
    this.indexActiveRun(sessionId, run);
    return run;
  }

  async createSessionRun(input: {
    notificationDelivery?: SessionRun["notificationDelivery"];
    scheduleDelivery?: SessionRun["scheduleDelivery"];
    automaticWake?: boolean;
    wakeAfterRunId?: string;
    wakeAttempt?: number;
    annotationIds?: string[];
    clientOrigin?: SessionRun["clientOrigin"];
    directSend?: boolean;
    inferenceOverride?: SessionRun["inferenceOverride"];
    /** Issue #3167: the per-run credential for this run. It is encrypted and
     *  stored in the same transaction as the run record, so a persisted run
     *  whose `hasApiToken` is true always has its matching secret — a crash or
     *  failure can never leave a schedulable run without it. */
    inferenceApiToken?: string;
    prompt: string;
    references?: ComposerReference[];
    retryOfRunId?: string;
    sessionId: string;
    settingsSnapshot: SessionRun["settingsSnapshot"];
    skillLibraryRefs?: SessionRun["skillLibraryRefs"];
    workflowDiagnostics?: SessionRun["workflowDiagnostics"];
    uiLocale?: SessionRun["uiLocale"];
    webForceRefresh?: boolean;
    /** #3170: frozen on the run at creation; a later settings change cannot alter a queued run. */
    modelCallPolicy?: SessionRun["modelCallPolicy"];
  }): Promise<SessionRun> {
    this.assertSessionWritable(input.sessionId);
    if (this.movingSessions.has(input.sessionId)) {
      throw new SessionStoreHttpError("The Session is being moved; retry when the move completes", 409, "SESSION_MOVE_IN_PROGRESS");
    }
    const prompt = input.prompt.trim();
    if (!prompt) throw new Error("Message content is required");
    // Issue #3167: encrypt the per-run credential BEFORE the run record becomes
    // durable, and commit both in the same database transaction inside the
    // write barrier below. A failed or interrupted enqueue therefore either
    // leaves both or neither; it can never leave a run that says
    // `hasApiToken: true` with no stored secret to send to its endpoint.
    const runId = randomUUID();
    const runInferenceEncrypted = input.inferenceApiToken !== undefined
      ? this.encryptRunInferenceToken(runId, input.inferenceApiToken)
      : undefined;
    // The whole read-modify-write must stay inside mutateArray: concurrent
    // writers to the same session-runs file would otherwise overwrite each
    // other with stale snapshots (lost update). queueOrder is derived from the
    // latest array inside the barrier for the same reason.
    const run = await this.mutateArray<SessionRun, SessionRun>(this.sessionRunsPath(input.sessionId), (runs) => {
      if (this.movingSessions.has(input.sessionId)) {
        throw new SessionStoreHttpError("The Session is being moved; retry when the move completes", 409, "SESSION_MOVE_IN_PROGRESS");
      }
      if (runInferenceEncrypted !== undefined) {
        this.database!.exec("BEGIN IMMEDIATE");
        try {
          this.database!.prepare("INSERT INTO run_inference_secrets (run_id, encrypted_token) VALUES (?, ?) ON CONFLICT(run_id) DO UPDATE SET encrypted_token = excluded.encrypted_token")
            .run(runId, runInferenceEncrypted);
          this.database!.exec("COMMIT");
        } catch (error) {
          this.database!.exec("ROLLBACK");
          throw error;
        }
      }
      const run: SessionRun = {
        ...(input.notificationDelivery ? { notificationDelivery: structuredClone(input.notificationDelivery) } : {}),
        ...(input.scheduleDelivery ? { scheduleDelivery: structuredClone(input.scheduleDelivery) } : {}),
        ...(input.automaticWake ? { automaticWake: true } : {}),
        ...(input.wakeAfterRunId ? { wakeAfterRunId: input.wakeAfterRunId } : {}),
        ...(input.wakeAttempt !== undefined ? { wakeAttempt: input.wakeAttempt } : {}),
        ...(input.clientOrigin ? { clientOrigin: input.clientOrigin } : {}),
        ...(input.modelCallPolicy ? { modelCallPolicy: structuredClone(input.modelCallPolicy) } : {}),
        ...(input.directSend ? { directSend: true } : {}),
        ...(input.inferenceOverride ? { inferenceOverride: structuredClone(input.inferenceOverride) } : {}),
        annotationIds: [...new Set(input.annotationIds ?? [])],
        createdAt: new Date().toISOString(),
        id: runId,
        prompt,
        queueOrder: runs.reduce((max, candidate) => Math.max(max, candidate.queueOrder), 0) + 1,
        references: structuredClone(input.references ?? []),
        ...(input.retryOfRunId ? { retryOfRunId: input.retryOfRunId } : {}),
        sessionId: input.sessionId,
        settingsSnapshot: {
          ...structuredClone(input.settingsSnapshot),
          ideaTreeEnabled: input.settingsSnapshot.ideaTreeEnabled === true,
          sessionReviewer: structuredClone(input.settingsSnapshot.sessionReviewer ?? this.getSessionReviewerSpecialistSettings(input.sessionId)),
        },
        ...(input.skillLibraryRefs?.length ? { skillLibraryRefs: structuredClone(input.skillLibraryRefs) } : {}),
        ...(input.workflowDiagnostics ? { workflowDiagnostics: structuredClone(input.workflowDiagnostics) } : {}),
        ...(input.uiLocale ? { uiLocale: input.uiLocale } : {}),
        ...(input.webForceRefresh ? { webForceRefresh: true } : {}),
        status: "queued",
      };
      runs.push(run);
      return structuredClone(run);
    });
    this.indexActiveRun(input.sessionId, run);
    return run;
  }

  /** Rewrite the queue order of the still-queued runs from the caller's list.
   *  Only runs still waiting for a slot may be reordered — a run the scheduler
   *  already took (running/blocked/terminal) keeps its place in history, and so
   *  does one whose message has already been handed over: the card does not
   *  draw it, so a list that had to name it would be a refusal the reader could
   *  do nothing about. The whole read-modify-write sits inside the same barrier
   *  that assigns queueOrder on insert, so a concurrent enqueue cannot
   *  interleave and lose either write. The caller passes the complete ordering
   *  of the waiting runs; ids not in the list and foreign ids are refused
   *  rather than guessed at. */
  async reorderSessionRunQueue(sessionId: string, orderedRunIds: string[]): Promise<SessionRun[]> {
    if (!this.getSession(sessionId)) throw new SessionStoreHttpError("Session not found", 404);
    return await this.mutateArray<SessionRun, SessionRun[]>(this.sessionRunsPath(sessionId), (runs) => {
      const queued = runs.filter(isAwaitingQueueSlot);
      const ordered = new Set(orderedRunIds);
      if (queued.length !== orderedRunIds.length || queued.some((run) => !ordered.has(run.id))) {
        // The refusal the queue card's drag expects: the list raced the
        // scheduler and no longer names the queue. A typed conflict, so the
        // route's outer handler answers it alone — every other failure an
        // ENOSPC, a corrupt array read — reaches the outer classification
        // as it does for the neighbouring runs routes instead of being
        // laundered into a 409.
        throw new SessionStoreHttpError("Order list must name every queued run and only queued runs", 409);
      }
      // The rewrite redistributes the queue's own order values: the dragged
      // list says which id takes which slot, and the values themselves stay
      // the ones the queue already held. `queueOrder` is global — the
      // scheduler takes the first queued run in list order and the list is
      // sorted by it — so renumbering from 1 here could collide with a run
      // the scheduler already took (it keeps its order), and uniqueness is
      // the invariant the assignment path and the UI both lean on.
      const values = queued.map((run) => run.queueOrder).toSorted((left, right) => left - right);
      const nextOrder = new Map(orderedRunIds.map((id, index) => [id, values[index]!]));
      for (const run of runs) {
        const order = nextOrder.get(run.id);
        if (order !== undefined) run.queueOrder = order;
      }
      return structuredClone(queued.toSorted((left, right) => left.queueOrder - right.queueOrder));
    });
  }

  /** Send one waiting row directly while the Session's queue is held (#2622).
   *
   *  Called by the internal send-now route behind the desktop row's 立即发送
   *  while the queue is stopped. Only an untouched waiting row is marked
   *  (`directSend: true`): the scheduler then starts it on its own even though
   *  the gate is closed, and the rest of the queue stays held. Nothing about
   *  the run's place changes — no reorder, no status change, and the gate is
   *  left closed. Every other shape (already sent, already pressed, already
   *  running) is returned as it stands, so a second press is a no-op. */
  async markSessionRunDirectSend(sessionId: string, runId: string): Promise<SessionRun> {
    if (!this.getSession(sessionId)) throw new SessionStoreHttpError("Session not found", 404);
    return await this.mutateArray<SessionRun, SessionRun>(this.sessionRunsPath(sessionId), (runs) => {
      const run = runs.find((entry) => entry.id === runId);
      if (!run) throw new SessionStoreHttpError("Run not found", 404);
      if (!isAwaitingQueueSlot(run)) return structuredClone(run);
      run.directSend = true;
      return structuredClone(run);
    });
  }

  /** Fail a still-queued run before execution with a recorded reason.
   *
   *  Used when dispatch can no longer perform the turn (for example the evolve
   *  runtime is not ready). The caller persists the question first under a
   *  deterministic/claimed id, then this single atomic queued->failed
   *  transition makes the failed record and its `userMessageId` observable
   *  together: `userMessageId` is the matching anchor when the message exists
   *  and removed when persistence failed, so no reader can observe a failed
   *  row pointing at a missing message. Returns undefined when the run already
   *  left the queue (cancel/start), letting the caller clean up its just-written
   *  message/annotations. */
  async failQueuedSessionRun(
    sessionId: string,
    runId: string,
    error: string,
    userMessageId?: string,
  ): Promise<SessionRun | undefined> {
    if (!this.getSession(sessionId)) throw new SessionStoreHttpError("Session not found", 404);
    const failed = await this.mutateArray<SessionRun, SessionRun | undefined>(this.sessionRunsPath(sessionId), (runs) => {
      const index = runs.findIndex((entry) => entry.id === runId);
      if (index < 0) throw new SessionStoreHttpError("Run not found", 404);
      const run = runs[index]!;
      if (run.status !== "queued") return undefined;
      delete run.sendNowRequestedAt;
      delete run.deliveryMessageId;
      if (userMessageId === undefined) delete run.userMessageId;
      else run.userMessageId = userMessageId;
      run.error = error;
      run.finishedAt = new Date().toISOString();
      run.status = "failed";
      return structuredClone(run);
    });
    if (failed !== undefined) this.indexActiveRun(sessionId, failed);
    return failed;
  }

  /** Remove a queued user message written by a refusal path that lost its
   *  queue race (the run was cancelled or started before the transition), so
   *  no orphan transcript row remains behind. */
  async removeQueuedFailureMessage(sessionId: string, messageId: string): Promise<boolean> {
    if (!this.getSession(sessionId)) throw new SessionStoreHttpError("Session not found", 404);
    return await this.mutateArray<ChatMessage, boolean>(this.messagesPath(sessionId), (messages) => {
      const index = messages.findIndex((message) => message.id === messageId && message.role === "user");
      if (index < 0) return false;
      messages.splice(index, 1);
      return true;
    });
  }

  /** The queue row's ↑ key. Marks a still-queued run as wanted now.
   *
   *  Nothing about the run's place changes: `status` stays `queued` and
   *  `queueOrder` is untouched, because the message has not entered the
   *  conversation yet — it is only asking to. The running answer reads this at
   *  its next turn boundary and hands the message over there.
   *
   *  Refused for a run the scheduler already took, and for one that is not in
   *  the queue at all: a press that arrives after delivery has nothing left to
   *  bring forward. */
  async requestSessionRunDelivery(sessionId: string, runId: string): Promise<SessionRun> {
    if (!this.getSession(sessionId)) throw new SessionStoreHttpError("Session not found", 404);
    return await this.mutateArray<SessionRun, SessionRun>(this.sessionRunsPath(sessionId), (runs) => {
      const run = runs.find((entry) => entry.id === runId);
      if (!run) throw new SessionStoreHttpError("Run not found", 404);
      if (run.status !== "queued") {
        // Not a conflict the reader can act on by retrying: the message either
        // already went in or the turn is already running, and either way the
        // press has been answered. The route turns this into the run as it is.
        return structuredClone(run);
      }
      run.sendNowRequestedAt ??= new Date().toISOString();
      return structuredClone(run);
    });
  }

  /** The waiting line's 撤回 key. Clears the request and leaves the run where
   *  it was, which is exactly where it stayed all along — the delivery is what
   *  moves a message, and it never happened.
   *
   *  A press is answerable right up to the boundary that would read it, so this
   *  takes the press back in every shape it can be in when it is still
   *  `queued`: merely marked, already claimed by a collector whose write has
   *  not landed, and already written into the transcript but not yet read. The
   *  collector polls every 250 ms and writes long before the next boundary, so
   *  refusing the last two would leave a reader who withdrew a sentence
   *  watching it get answered anyway — and the answer would claim the press was
   *  unchanged.
   *
   *  A written message is therefore removed again, and its id recorded as
   *  withdrawn: a collector mid-write for that id, or a boundary about to pull
   *  it, both check that record and leave the sentence alone. The row goes back
   *  to exactly what it was — `queued`, its own `queueOrder`, nothing written —
   *  and can be pressed again, which decides a new message id.
   *
   *  Refused once the message has been handed over: a run a boundary read is no
   *  longer `queued`, and there is nothing to take back. */
  async withdrawSessionRunDelivery(sessionId: string, runId: string): Promise<SessionRun> {
    if (!this.getSession(sessionId)) throw new SessionStoreHttpError("Session not found", 404);
    const withdrawn = await this.mutateArray<SessionRun, { messageId?: string; run: SessionRun } | undefined>(
      this.sessionRunsPath(sessionId), (runs) => {
      const run = runs.find((entry) => entry.id === runId);
      if (!run) throw new SessionStoreHttpError("Run not found", 404);
      // A boundary already read this message: the sentence is being answered
      // and the run has ended. Nothing to take back.
      if (run.status !== "queued" || run.consumedByRunId !== undefined) return undefined;
      // Never asked and nothing written: nothing to take back either.
      if (run.sendNowRequestedAt === undefined && run.deliveryMessageId === undefined
        && run.userMessageId === undefined) return undefined;
      const messageId = run.userMessageId ?? run.deliveryMessageId;
      // A boundary has already handed this message to the model, and the write
      // that ends the run is still in flight: the sentence is being answered.
      if (messageId !== undefined && this.handedOverDeliveredMessages.has(`${sessionId}\n${messageId}`)) {
        return undefined;
      }
      delete run.sendNowRequestedAt;
      delete run.deliveryMessageId;
      delete run.userMessageId;
      // Recorded inside this mutation, not after it. The boundary's pull is
      // synchronous, so it either ran before this point — and the check above
      // refuses — or runs after it, and finds the id here. A record written
      // after the mutation returned would leave a window in which the pull
      // hands the model a sentence the reader has already taken back.
      if (messageId !== undefined) this.withdrawnDeliveredMessages.add(`${sessionId}\n${messageId}`);
      return { messageId, run: structuredClone(run) };
    });
    if (!withdrawn) return structuredClone((await this.getSessionRun(sessionId, runId))!);
    if (withdrawn.messageId !== undefined) await this.removeDeliveredMessage(sessionId, withdrawn.messageId);
    return withdrawn.run;
  }

  /** Whether a withdrawal took this message back, so nothing may write, name or
   *  hand it over. Read synchronously by the boundary's pull, which cannot
   *  wait for a store read. */
  isDeliveredMessageWithdrawn(sessionId: string, messageId: string): boolean {
    return this.withdrawnDeliveredMessages.has(`${sessionId}\n${messageId}`);
  }

  /** Decide, in one synchronous step, whether a boundary may hand this message
   *  to the model — and record that it did.
   *
   *  The boundary is the point after which a press can no longer be withdrawn,
   *  and it has to be decided here rather than read back from a later store
   *  write: the pull is synchronous, the write that ends the run is not, and a
   *  withdrawal landing between the two would otherwise take back a sentence
   *  the model had already read. A message already handed over is refused
   *  rather than handed over twice, which also makes a boundary that pulls the
   *  same delivery twice a no-op instead of a second copy.
   *
   *  Returns `false` when the message is withdrawn or was already handed over. */
  takeDeliveredMessageForBoundary(sessionId: string, messageId: string): boolean {
    const key = `${sessionId}\n${messageId}`;
    if (this.withdrawnDeliveredMessages.has(key)) return false;
    if (this.handedOverDeliveredMessages.has(key)) return false;
    this.handedOverDeliveredMessages.add(key);
    return true;
  }

  /** Take a message a withdrawal took back out of the transcript. */
  private async removeDeliveredMessage(sessionId: string, messageId: string): Promise<void> {
    await this.mutateArray<ChatMessage, void>(this.messagesPath(sessionId), (messages) => {
      const index = messages.findIndex((message) => message.id === messageId);
      if (index >= 0) messages.splice(index, 1);
    });
  }

  /** Every still-queued run of this session that asked to go in now, oldest
   *  request first. The runtime hands these over at its next turn boundary, in
   *  the order they were pressed — a single boundary with two waiting messages
   *  must keep the order the reader pressed them in.
   *
   *  A claimed press whose message was never named is listed too. The claim
   *  spends the request, so without this the row would never be looked at again
   *  and the reader's sentence would be lost to a failure between the claim and
   *  the write. Its id is already decided, so picking it up again writes the
   *  message under that id rather than appending a second copy. */
  async listSessionRunsAwaitingDelivery(sessionId: string): Promise<SessionRun[]> {
    const runs = await this.listSessionRuns(sessionId);
    return runs
      .filter((run) => run.status === "queued" && run.userMessageId === undefined
        && (run.sendNowRequestedAt !== undefined || run.deliveryMessageId !== undefined))
      .toSorted((left, right) => (left.sendNowRequestedAt ?? "").localeCompare(right.sendNowRequestedAt ?? ""));
  }

  /** Claim one press for delivery, so a second collector cannot write the same
   *  sentence a second time.
   *
   *  Writing the message and naming it on the run are two store writes, and a
   *  crash or a failure between them used to leave the press marked and the
   *  message unnamed — which the next poll reads as a press still waiting, and
   *  answers by appending a second copy of the same prompt. Claiming first
   *  closes that: the mark is spent inside the same mutation that checks it,
   *  so whoever claims the press is the only caller that will write its message.
   *
   *  The message's id is decided here too, and written onto the run in this same
   *  mutation. That is what makes the two writes safe to do in either order, and
   *  what makes a crash between them recoverable: a message written under this
   *  id is already this run's question whatever became of the second write, so
   *  the next reader finds it instead of writing it again. `userMessageId` is
   *  deliberately left unset — it means "the message is named", and the caller
   *  says that only once the row is in the transcript.
   *
   *  The check and the spend are one mutation on purpose. A `DELETE .../deliver`
   *  that lands while a message write is in flight has already cleared the mark,
   *  so this returns `undefined` and the withdrawn press is not delivered; a run
   *  the scheduler has already started is not `queued` any more and is left
   *  alone rather than having its `userMessageId` overwritten.
   *
   *  Returns `undefined` when the press is gone or the run is no longer a queue
   *  row; the caller writes no message in that case. */
  async claimSessionRunDelivery(sessionId: string, runId: string): Promise<SessionRun | undefined> {
    if (!this.getSession(sessionId)) throw new SessionStoreHttpError("Session not found", 404);
    return await this.mutateArray<SessionRun, SessionRun | undefined>(this.sessionRunsPath(sessionId), (runs) => {
      const run = runs.find((entry) => entry.id === runId);
      if (!run) throw new SessionStoreHttpError("Run not found", 404);
      // Already delivered: a retry after a successful write, or a second
      // collector reading the same listing. Nothing left to claim.
      if (run.userMessageId !== undefined) return undefined;
      // Withdrawn, or started by the scheduler: this press is no longer ours.
      if (run.status !== "queued") return undefined;
      // Already claimed by a collector whose write failed. The press is spent
      // but the sentence is not delivered, so this is a retry rather than a new
      // claim — it reuses the id already decided and goes on to write.
      if (run.deliveryMessageId !== undefined) {
        // A withdrawal took that press back between the claim and this retry:
        // the id it decided is withdrawn, so writing it would deliver a
        // sentence the reader took back.
        if (this.isDeliveredMessageWithdrawn(sessionId, run.deliveryMessageId)) return undefined;
        return structuredClone(run);
      }
      if (run.sendNowRequestedAt === undefined) return undefined;
      delete run.sendNowRequestedAt;
      // Kept across retries: a second claim of the same press is refused by the
      // conditions above, and a collector that finds a claimed run with no
      // message yet reuses this id rather than deciding a new one.
      run.deliveryMessageId ??= randomUUID();
      return structuredClone(run);
    });
  }

  /** Take a delivered run out of the queue: the message it was waiting to
   *  become already exists (`userMessageId`), so the row's job is done.
   *
   *  `queueOrder` is left exactly as it was — the remaining rows keep their
   *  values, so nothing about the queue's order shifts under the reader. The
   *  status is left alone too, and it has to be: the run has not started yet,
   *  so `queued` is still the truth, and the scheduler finds the run it is
   *  meant to execute by exactly that status. What says the message is no
   *  longer waiting is `userMessageId`, not a status change — the card draws
   *  what is waiting, which is neither marked nor written.
   *
   *  Naming a message on a run that already has one changes nothing: a second
   *  write of the same delivery must not be able to move the name.
   *
   *  This method spends the press itself rather than leaving that to whoever
   *  called it, and it does so on the already-named path too.
   *  `sendNowRequestedAt` is half of the waiting list's condition, so a run that
   *  is named but still marked would be listed as waiting for ever — nothing
   *  could clear it, since the claim that would have cleared it refuses a run
   *  that is already named. Any caller that names a message without going
   *  through `claimSessionRunDelivery` therefore still leaves the row out of
   *  the scan. */
  async markSessionRunDelivered(sessionId: string, runId: string, userMessageId: string): Promise<SessionRun> {
    if (!this.getSession(sessionId)) throw new SessionStoreHttpError("Session not found", 404);
    return await this.mutateArray<SessionRun, SessionRun>(this.sessionRunsPath(sessionId), (runs) => {
      const run = runs.find((entry) => entry.id === runId);
      if (!run) throw new SessionStoreHttpError("Run not found", 404);
      // A withdrawal landed between the write and this naming: the row is back
      // to waiting with nothing written, and naming a message on it would hand
      // the reader a sentence they took back. Checked before anything is spent,
      // because the mark this would clear may belong to a *fresh* press the
      // reader made after withdrawing — a stale naming must not be able to
      // consume a press it never claimed.
      if (this.isDeliveredMessageWithdrawn(sessionId, userMessageId)) return structuredClone(run);
      // Spent either way: the message exists, so the press has nothing left to
      // ask for and the row must not come back in the next scan.
      delete run.sendNowRequestedAt;
      if (run.userMessageId !== undefined) return structuredClone(run);
      run.userMessageId = userMessageId;
      return structuredClone(run);
    });
  }

  /** End a run whose message a running answer read at its turn boundary.
   *
   *  Called from the pull itself, so the record exists by the time that answer
   *  can finish — the scheduler only looks for its next run after the current
   *  one has ended, and a mark written later could let it start a run that was
   *  already answered. Naming the consuming run rather than a bare flag is what
   *  makes the record readable: it says which answer owns the sentence.
   *
   *  The status moves to a terminal one, and that is the point rather than a
   *  side effect. A run whose sentence is already being answered has nothing
   *  left to do, and `queued` is a claim that something still does: the SSE a
   *  queued submit holds open is closed on a terminal event and would never
   *  close, and everything that asks "is this Session still busy" by reading
   *  the status — notification delivery, branching, the runtime panel, the
   *  queue card — would answer yes forever. `cancelled` is the honest terminal
   *  status: this run never began (`startedAt` stays empty), so there is no
   *  execution for `completed` or `interrupted` to describe.
   *
   *  Writing it twice is a no-op, so a boundary that pulls the same delivery
   *  twice cannot turn into a refusal. */
  async markSessionRunConsumed(sessionId: string, runId: string, consumedByRunId: string): Promise<SessionRun> {
    if (!this.getSession(sessionId)) throw new SessionStoreHttpError("Session not found", 404);
    const consumed = await this.mutateArray<SessionRun, SessionRun>(this.sessionRunsPath(sessionId), (runs) => {
      const run = runs.find((entry) => entry.id === runId);
      if (!run) throw new SessionStoreHttpError("Run not found", 404);
      if (run.consumedByRunId !== undefined) return structuredClone(run);
      // Only a row still waiting for its turn can be consumed by the running
      // answer. A row the scheduler already started must never be overwritten
      // to `cancelled` by a late boundary write.
      if (run.status !== "queued") return structuredClone(run);
      run.consumedByRunId = consumedByRunId;
      run.status = "cancelled";
      run.finishedAt = new Date().toISOString();
      return structuredClone(run);
    });
    // This writes the run array directly, so it has to feed the index itself:
    // ending the run is a live status change the sidebar's Session indicator
    // reads, and a terminal run left in the index shows a busy Session that is
    // not busy.
    this.indexActiveRun(sessionId, consumed);
    return consumed;
  }

  /** Atomically claim a still-queued row for steering into a specific running
   *  turn. The claim happens before the steer is written, and sets the message
   *  id the steer will carry in the same mutation: the scheduler then sees a
   *  consumed row (not work it may start), while teardown can still identify
   *  the row by its message id if the steer is rejected before a model request
   *  carries it. Returns `undefined` when the row is no longer an untouched
   *  queue row; the caller must then leave whatever now owns it alone. */
  async claimSessionRunForSteerDelivery(
    sessionId: string,
    runId: string,
    consumedByRunId: string,
    messageId: string,
  ): Promise<SessionRun | undefined> {
    if (!this.getSession(sessionId)) throw new SessionStoreHttpError("Session not found", 404);
    const claimed = await this.mutateArray<SessionRun, SessionRun | undefined>(this.sessionRunsPath(sessionId), (runs) => {
      const run = runs.find((entry) => entry.id === runId);
      if (!run) throw new SessionStoreHttpError("Run not found", 404);
      if (run.status !== "queued" || run.userMessageId !== undefined
        || run.deliveryMessageId !== undefined || run.consumedByRunId !== undefined) return undefined;
      delete run.sendNowRequestedAt;
      delete run.deliveryMessageId;
      run.consumedByRunId = consumedByRunId;
      run.finishedAt = new Date().toISOString();
      run.status = "cancelled";
      run.userMessageId = messageId;
      return structuredClone(run);
    });
    if (claimed !== undefined) this.indexActiveRun(sessionId, claimed);
    return claimed;
  }

  /** Release a steer-delivery claim when the steer itself was refused before
   *  it reached the running turn. The row goes back to a fresh queue row: the
   *  rejected steer message stays in the transcript as the record of the
   *  attempt, so the next execution must write its own ordinary user message.
   *  Only the exact claim this call wrote is released; a row a teardown has
   *  already requeued or a scheduler has started is left untouched. */
  async releaseSessionRunSteerDeliveryClaim(
    sessionId: string,
    runId: string,
    consumedByRunId: string,
    messageId: string,
  ): Promise<SessionRun | undefined> {
    if (!this.getSession(sessionId)) throw new SessionStoreHttpError("Session not found", 404);
    const released = await this.mutateArray<SessionRun, SessionRun | undefined>(this.sessionRunsPath(sessionId), (runs) => {
      const run = runs.find((entry) => entry.id === runId);
      if (!run) throw new SessionStoreHttpError("Run not found", 404);
      if (run.status !== "cancelled" || run.consumedByRunId !== consumedByRunId
        || run.userMessageId !== messageId) return undefined;
      delete run.consumedByRunId;
      delete run.deliveryMessageId;
      delete run.finishedAt;
      delete run.sendNowRequestedAt;
      delete run.userMessageId;
      run.status = "queued";
      return structuredClone(run);
    });
    if (released !== undefined) this.indexActiveRun(sessionId, released);
    return released;
  }

  async updateSessionRun(
    sessionId: string,
    runId: string,
    changes: Partial<Omit<SessionRun, "id" | "queueOrder" | "sessionId">>,
  ): Promise<SessionRun> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    const run = await this.mutateArray<SessionRun, SessionRun>(this.sessionRunsPath(sessionId), (runs) => {
      if (this.movingSessions.has(sessionId)
        && (changes.status === "running" || changes.status === "blocked" || changes.status === "queued")) {
        throw new SessionStoreHttpError("The Session is being moved; retry when the move completes", 409, "SESSION_MOVE_IN_PROGRESS");
      }
      const index = runs.findIndex((run) => run.id === runId);
      if (index < 0) throw new Error("Run not found");
      const next = { ...runs[index]!, ...structuredClone(changes) };
      runs[index] = next;
      return structuredClone(next);
    });
    this.indexActiveRun(sessionId, run);
    return run;
  }

  async updateSessionRunStatus(
    sessionId: string,
    runId: string,
    status: SessionRunStatus,
    details: Partial<Pick<SessionRun, "assistantMessageId" | "blockedReason" | "endedOn" | "error" | "finishedAt" | "startedAt" | "userMessageId">> = {},
  ): Promise<SessionRun> {
    return await this.updateSessionRun(sessionId, runId, { ...details, status });
  }

  async updateSessionRunStatusIfCurrent(
    sessionId: string,
    runId: string,
    expectedStatus: SessionRunStatus,
    status: SessionRunStatus,
    details: Partial<Pick<SessionRun, "assistantMessageId" | "blockedReason" | "endedOn" | "error" | "finishedAt" | "startedAt" | "userMessageId">> = {},
  ): Promise<SessionRun | undefined> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    const run = await this.mutateArray<SessionRun, SessionRun | undefined>(this.sessionRunsPath(sessionId), (runs) => {
      if (this.movingSessions.has(sessionId)
        && (status === "running" || status === "blocked" || status === "queued")) return undefined;
      const index = runs.findIndex((run) => run.id === runId);
      if (index < 0) throw new Error("Run not found");
      if (runs[index]!.status !== expectedStatus) return undefined;
      const next = { ...runs[index]!, ...structuredClone(details), status };
      runs[index] = next;
      return structuredClone(next);
    });
    if (run !== undefined) this.indexActiveRun(sessionId, run);
    return run;
  }

  async listSessionRunEvents(sessionId: string, runId: string, after = 0): Promise<SessionRunEvent[]> {
    return await this.listRunStreamEvents(sessionId, runId, MAIN_RUN_STREAM, after);
  }

  async listRunStreamEvents(
    sessionId: string,
    runId: string,
    streamId: string,
    after = 0,
  ): Promise<SessionRunEvent[]> {
    return await this.readRunStreamEvents(sessionId, runId, streamId, (record) => record.sequence > after);
  }

  /**
   * One event type out of a run stream, without materialising the rest.
   *
   * The plan panel asks for `plan.updated` on every state query
   * (`plugins/control.ts`), and reading the whole stream first made a panel
   * refresh cost every delta of the run — the same allocation the cursor read
   * above was fixed for (#1011). The envelope is identical to
   * `listRunStreamEvents`, so a caller can swap between them.
   */
  async listRunStreamEventsOfType(
    sessionId: string,
    runId: string,
    streamId: string,
    type: SessionRunEvent["event"]["type"],
  ): Promise<SessionRunEvent[]> {
    return await this.readRunStreamEvents(sessionId, runId, streamId, (record) => record.event.type === type);
  }

  /**
   * The two readers above share the same two-source walk and envelope, only the
   * per-record predicate differs. Keeping it in one place means a third reader
   * adds a predicate instead of a copy of the read-and-sort body.
   */
  private async readRunStreamEvents(
    sessionId: string,
    runId: string,
    streamId: string,
    keep: (record: { sequence: number; event: SessionRunEvent["event"] }) => boolean,
  ): Promise<SessionRunEvent[]> {
    const run = await this.getSessionRun(sessionId, runId);
    if (!run) throw new Error("Run not found");
    assertValidStreamId(streamId);
    const records: SessionRunEvent[] = [];
    if (streamId === MAIN_RUN_STREAM) {
      // Apply the predicate while copying. Collecting first and filtering after
      // made every cursor read cost the whole history twice: once as the stored
      // array and once as the filtered copy (#1011).
      for (const record of await this.readArray<SessionRunEvent>(this.sessionRunEventsPath(sessionId, runId))) {
        if (keep(record)) records.push(record);
      }
    }
    // The stream is ordered by sequence, so a line the predicate drops is
    // discarded before its record is built: retention is the requested tail,
    // not the file.
    for await (const line of this.streamLines(this.runStreamPath(sessionId, runId, streamId))) {
      if (!keep(line)) continue;
      records.push({ createdAt: line.createdAt, event: line.event, runId, sequence: line.sequence, sessionId });
    }
    return records.toSorted((left, right) => left.sequence - right.sequence);
  }

  async appendSessionRunEvent(
    sessionId: string,
    runId: string,
    event: SessionRunEvent["event"],
  ): Promise<SessionRunEvent> {
    return await this.appendRunStreamEvent(sessionId, runId, MAIN_RUN_STREAM, event);
  }

  async exportRunStreams(sessionId: string, runId: string): Promise<Array<{ streamId: string; events: SessionRunEvent[] }>> {
    const names = await readdir(this.runStreamDir(sessionId, runId)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const streams = new Set([MAIN_RUN_STREAM, ...names.filter((name) => name.endsWith(".jsonl")).map((name) => name.slice(0, -6))]);
    // One stream at a time. The package still needs every event of every stream,
    // so the result is the same size either way; reading them concurrently just
    // multiplied the transient parse copies while the archive is being built
    // (#1011).
    const exported: Array<{ streamId: string; events: SessionRunEvent[] }> = [];
    for (const streamId of streams) {
      exported.push({ streamId, events: await this.listRunStreamEvents(sessionId, runId, streamId) });
    }
    return exported;
  }

  /**
   * How many events `exportRunStreams` would return, without materialising them.
   *
   * The `necessary` package profile drops its run streams and only keeps the count
   * for the receipt (#1365). Reading every event into arrays first made a small
   * package pay for the whole run history twice; this walks the same streams and
   * counts their records one line at a time, so the count stays exact while the
   * events themselves never accumulate.
   */
  async countRunStreamEvents(sessionId: string, runId: string, excludeStreamIds?: ReadonlySet<string>): Promise<number> {
    const names = await readdir(this.runStreamDir(sessionId, runId)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const streams = new Set([MAIN_RUN_STREAM, ...names.filter((name) => name.endsWith(".jsonl")).map((name) => name.slice(0, -6))]);
    let count = 0;
    for (const streamId of streams) {
      if (excludeStreamIds?.has(streamId)) continue;
      if (streamId === MAIN_RUN_STREAM) count += (await this.readArray<SessionRunEvent>(this.sessionRunEventsPath(sessionId, runId))).length;
      for await (const _record of this.streamLines(this.runStreamPath(sessionId, runId, streamId))) count++;
    }
    return count;
  }

  /** Restore archived observations without publishing live events or replaying work. */
  async restoreRunStream(sessionId: string, runId: string, streamId: string, events: SessionRunEvent[]): Promise<void> {
    this.assertSessionWritable(sessionId);
    if (!await this.getSessionRun(sessionId, runId)) throw new Error("Run not found");
    assertValidStreamId(streamId);
    let last = 0;
    for (const record of events) {
      if (!Number.isSafeInteger(record.sequence) || record.sequence <= last || !Number.isFinite(Date.parse(record.createdAt))) throw new Error("Invalid archived run stream");
      last = record.sequence;
    }
    await mkdir(this.runStreamDir(sessionId, runId), { recursive: true });
    await writeFile(this.runStreamPath(sessionId, runId, streamId), events.map(({ createdAt, sequence, event }) => JSON.stringify({ createdAt, sequence, event })).join("\n") + (events.length ? "\n" : ""), { flag: "wx" });
  }

  async appendRunStreamEvent(
    sessionId: string,
    runId: string,
    streamId: string,
    event: SessionRunEvent["event"],
  ): Promise<SessionRunEvent> {
    this.assertSessionWritable(sessionId);
    // One more read before failing: an index observed as briefly absent — a
    // rename in flight on a mount that does not rename atomically — is exactly
    // the transient the append should survive. A genuinely deleted run fails
    // the second read too, and then the error says which of the two it was.
    let run = await this.getSessionRun(sessionId, runId);
    if (!run) run = await this.getSessionRun(sessionId, runId);
    if (!run) throw runNotFoundForEvent(sessionId, runId);
    assertValidStreamId(streamId);
    const path = this.runStreamPath(sessionId, runId, streamId);
    const previous = this.streamAppendQueues.get(path) ?? Promise.resolve();
    const append = previous.then(async () => {
      let last = this.streamTailSequences.get(path);
      if (last === undefined) {
        await mkdir(this.runStreamDir(sessionId, runId), { recursive: true });
        last = await this.recoverStreamTail(sessionId, runId, streamId);
      }
      const sequence = last + 1;
      const createdAt = new Date().toISOString();
      // The persisted line omits sessionId/runId: both are implied by the file
      // path, and the envelope repeats for every streamed delta.
      await appendFile(path, `${JSON.stringify({ createdAt, event, sequence })}\n`, "utf8");
      this.streamTailSequences.set(path, sequence);
      return {
        createdAt,
        event: structuredClone(event),
        runId,
        sequence,
        sessionId,
      } satisfies SessionRunEvent;
    });
    const barrier = append.then(() => undefined, () => undefined);
    this.streamAppendQueues.set(path, barrier);
    try {
      return await append;
    } finally {
      if (this.streamAppendQueues.get(path) === barrier) this.streamAppendQueues.delete(path);
    }
  }

  /**
   * First append to a stream in this process: repair a torn tail left by a
   * crash mid-write, then resume the sequence counter. The main stream also
   * continues past a pre-stream `<runId>.json` array so recovery events for
   * legacy runs keep monotonic sequences.
   */
  private async recoverStreamTail(sessionId: string, runId: string, streamId: string): Promise<number> {
    const path = this.runStreamPath(sessionId, runId, streamId);
    let last = 0;
    // A run's stream can reach hundreds of MB. Reading it whole to find the
    // tail allocated the file twice (one string plus the split array) and
    // could exhaust the heap before the process served a single request, so
    // the torn tail is repaired from a bounded window and the sequence high
    // water mark is computed by streaming one line at a time.
    await this.repairTornStreamTail(path);
    for await (const record of this.streamLines(path)) {
      last = Math.max(last, record.sequence);
    }
    if (streamId === MAIN_RUN_STREAM) {
      for (const record of await this.readArray<SessionRunEvent>(this.sessionRunEventsPath(sessionId, runId))) {
        last = Math.max(last, record.sequence);
      }
    }
    return last;
  }

  /**
   * Yield the stream's records one line at a time. Only a single line is held
   * besides the caller's own accumulation, so a large file no longer needs a
   * whole second copy of itself on the heap just to be parsed.
   */
  private async *streamLines(path: string): AsyncGenerator<RunStreamLine> {
    let handle;
    try {
      handle = await open(path, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    try {
      const reader = createInterface({
        crlfDelay: Infinity,
        input: handle.createReadStream({ autoClose: false, encoding: "utf8" }),
      });
      for await (const line of reader) {
        const record = parseStreamLine(line);
        if (record) yield record;
      }
    } finally {
      await handle.close();
    }
  }

  /**
   * Drop a partial line left by a crash mid-write. Only the file's tail is
   * examined: a torn record is by definition the last one, so scanning the
   * final window is enough and keeps the cost independent of file size.
   */
  private async repairTornStreamTail(path: string): Promise<void> {
    let size: number;
    try {
      ({ size } = await stat(path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (size === 0) return;
    const windowSize = Math.min(size, TORN_TAIL_SCAN_BYTES);
    const buffer = Buffer.alloc(windowSize);
    const handle = await open(path, "r");
    try {
      await handle.read(buffer, 0, windowSize, size - windowSize);
    } finally {
      await handle.close();
    }
    if (buffer[windowSize - 1] === NEWLINE_BYTE) return;
    const lastNewline = buffer.lastIndexOf(NEWLINE_BYTE);
    if (lastNewline < 0) {
      // No record boundary in the window: only safe to clear when the window
      // covered the whole file, otherwise leave the bytes for a human.
      if (windowSize === size) await truncate(path, 0);
      return;
    }
    await truncate(path, size - (windowSize - 1 - lastNewline));
  }

  async listExecutionRuns(sessionId: string): Promise<ExecutionRun[]> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return await this.readArray<ExecutionRun>(this.executionRunsPath(sessionId));
  }

  async appendExecutionRun(run: ExecutionRun): Promise<void> {
    this.assertSessionWritable(run.sessionId);
    await this.mutateArray<ExecutionRun, void>(this.executionRunsPath(run.sessionId), (runs) => {
      const existing = runs.findLast((candidate) => candidate.id === run.id && candidate.status !== "unconfirmed")
        ?? runs.findLast((candidate) => candidate.id === run.id);
      if (existing) {
        if (canonicalize(JSON.parse(JSON.stringify(existing))) === canonicalize(JSON.parse(JSON.stringify(run)))) return;
        // Observation history is append-only. Only the same authorized command
        // may advance from an unconfirmed observation to a settled outcome.
        const identity = ["sessionId", "turnId", "tool", "toolCallId", "runnerId", "permissionEpochId"] as const;
        if (existing.status !== "unconfirmed" || run.status === "unconfirmed"
          || existing.code.hash !== run.code.hash
          || identity.some(key => existing[key] !== run[key])) {
          throw Object.assign(new Error("EXECUTION_RESULT_CONFLICT: execution already has different provenance"),
            { code: "EXECUTION_RESULT_CONFLICT" });
        }
      }
      runs.push(run);
    });
  }

  async listArtifactDerivations(sessionId: string): Promise<ArtifactDerivation[]> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return await this.readArray<ArtifactDerivation>(this.artifactDerivationsPath(sessionId));
  }

  async appendArtifactPlan(plan: ArtifactPlan): Promise<void> {
    this.assertSessionWritable(plan.sessionId);
    const values = await this.listArtifactPlans(plan.sessionId);
    values.push(plan);
    await this.writeArray(this.artifactPlansPath(plan.sessionId), values);
  }

  async listArtifactPlans(sessionId: string): Promise<ArtifactPlan[]> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return await this.readArray<ArtifactPlan>(this.artifactPlansPath(sessionId));
  }

  async replaceArtifactPlan(plan: ArtifactPlan): Promise<void> {
    this.assertSessionWritable(plan.sessionId);
    const values = await this.listArtifactPlans(plan.sessionId);
    const index = values.findIndex((candidate) => candidate.id === plan.id);
    if (index < 0) throw new Error("Artifact plan not found");
    values[index] = plan;
    await this.writeArray(this.artifactPlansPath(plan.sessionId), values);
  }

  async appendArtifactJob(job: ArtifactJob): Promise<void> {
    this.assertSessionWritable(job.sessionId);
    if (this.movingSessions.has(job.sessionId)) {
      throw new SessionStoreHttpError("The Session is being moved; retry when the move completes", 409, "SESSION_MOVE_IN_PROGRESS");
    }
    await this.mutateArray<ArtifactJob, void>(this.artifactJobsPath(job.sessionId), (values) => {
      if (this.movingSessions.has(job.sessionId)) {
        throw new SessionStoreHttpError("The Session is being moved; retry when the move completes", 409, "SESSION_MOVE_IN_PROGRESS");
      }
      values.push(job);
    });
  }

  async listArtifactJobs(sessionId: string): Promise<ArtifactJob[]> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return await this.readArray<ArtifactJob>(this.artifactJobsPath(sessionId));
  }

  async replaceArtifactJob(job: ArtifactJob): Promise<void> {
    this.assertSessionWritable(job.sessionId);
    if (this.movingSessions.has(job.sessionId)) {
      throw new SessionStoreHttpError("The Session is being moved; retry when the move completes", 409, "SESSION_MOVE_IN_PROGRESS");
    }
    await this.mutateArray<ArtifactJob, void>(this.artifactJobsPath(job.sessionId), (values) => {
      if (this.movingSessions.has(job.sessionId)) {
        throw new SessionStoreHttpError("The Session is being moved; retry when the move completes", 409, "SESSION_MOVE_IN_PROGRESS");
      }
      const index = values.findIndex((candidate) => candidate.id === job.id);
      if (index < 0) throw new Error("Artifact job not found");
      values[index] = job;
    });
  }

  async appendArtifactExtractionJob(job: ArtifactExtractionJob): Promise<void> {
    this.assertSessionWritable(job.sessionId);
    const values = await this.listArtifactExtractionJobs(job.sessionId);
    values.push(job);
    await this.writeArray(this.artifactExtractionJobsPath(job.sessionId), values);
  }

  async listArtifactExtractionJobs(sessionId: string): Promise<ArtifactExtractionJob[]> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return await this.readArray<ArtifactExtractionJob>(this.artifactExtractionJobsPath(sessionId));
  }

  async replaceArtifactExtractionJob(job: ArtifactExtractionJob): Promise<void> {
    this.assertSessionWritable(job.sessionId);
    const values = await this.listArtifactExtractionJobs(job.sessionId);
    const index = values.findIndex((candidate) => candidate.id === job.id);
    if (index < 0) throw new Error("Artifact extraction job not found");
    values[index] = job;
    await this.writeArray(this.artifactExtractionJobsPath(job.sessionId), values);
  }

  async appendArtifactDerivations(sessionId: string, additions: ArtifactDerivation[]): Promise<void> {
    this.assertSessionWritable(sessionId);
    await this.mutateArray<ArtifactDerivation, void>(this.artifactDerivationsPath(sessionId), (derivations) => {
      for (const addition of additions) {
        const existing = derivations.find((candidate) => candidate.id === addition.id);
        if (existing) {
          if (canonicalize(JSON.parse(JSON.stringify(existing))) !== canonicalize(JSON.parse(JSON.stringify(addition)))) {
            throw new Error("EXECUTION_RESULT_CONFLICT: output derivation already has different content");
          }
          continue;
        }
        derivations.push(addition);
      }
    });
  }

  async listPromptManifests(sessionId: string): Promise<PromptManifest[]> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return await this.readArray<PromptManifest>(this.promptManifestsPath(sessionId));
  }

  async appendPromptManifest(manifest: PromptManifest): Promise<void> {
    this.assertSessionWritable(manifest.sessionId);
    const manifests = await this.listPromptManifests(manifest.sessionId);
    manifests.push(manifest);
    await this.writeArray(this.promptManifestsPath(manifest.sessionId), manifests);
  }

  private normalizeModelInvocationUsage(usage: ModelInvocationUsage): ModelInvocationUsage {
    const session = this.getSession(usage.sessionId);
    return {
      ...usage,
      cacheReadTokens: usage.cacheReadTokens ?? null,
      cacheWriteTokens: usage.cacheWriteTokens ?? null,
      reasoningTokens: usage.reasoningTokens ?? null,
      outcome: usage.outcome ?? "completed",
      ...(usage.projectId || session?.projectId ? { projectId: usage.projectId ?? session?.projectId } : {}),
    };
  }

  async listModelInvocationUsage(sessionId: string): Promise<ModelInvocationUsage[]> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    const records = await this.readArray<ModelInvocationUsage>(this.modelUsagePath(sessionId));
    return records.map((usage) => this.normalizeModelInvocationUsage(usage));
  }

  async appendModelInvocationUsage(usage: ModelInvocationUsage): Promise<void> {
    this.assertSessionWritable(usage.sessionId);
    await this.mutateArray<ModelInvocationUsage, void>(
      this.modelUsagePath(usage.sessionId),
      (records) => {
        this.assertSessionWritable(usage.sessionId);
        if (records.some((record) =>
          record.sessionId === usage.sessionId
          && record.invocationId === usage.invocationId
          && record.invocationKind === usage.invocationKind
          && record.attemptIndex === usage.attemptIndex)) {
          // Absorbing an intentional replay is correct, but doing it silently made
          // a writer that keyed distinct calls the same way look like correct
          // idempotency: an Evolve run recorded one row for 73 calls and nothing
          // anywhere said so (#1132). The key is named so the caller can be found.
          console.warn(`model_usage_append_deduplicated: ${usage.invocationKind} ${usage.invocationId} attempt ${usage.attemptIndex} in session ${usage.sessionId}`);
          return;
        }
        records.push(this.normalizeModelInvocationUsage(usage));
      },
    );
  }

  async getSessionUsageSummary(sessionId: string): Promise<SessionUsageSummary> {
    return summarizeModelUsage(sessionId, await this.listModelInvocationUsage(sessionId));
  }

  async listAllModelInvocationUsage(): Promise<ModelInvocationUsage[]> {
    const records: ModelInvocationUsage[] = [];
    for (const session of this.catalog.sessions) {
      records.push(...await this.listModelInvocationUsage(session.id));
    }
    return records.toSorted((left, right) => left.startedAt.localeCompare(right.startedAt) || left.id.localeCompare(right.id));
  }

  async getGlobalModelUsageSummary(): Promise<GlobalModelUsageSummary> {
    const projectNameById = new Map(this.catalog.projects.map((project) => [project.id, project.name]));
    const projectIdBySessionId = new Map(this.catalog.sessions.map((session) => [session.id, session.projectId]));
    const sessionTitleById = new Map(this.catalog.sessions.map((session) => [session.id, session.title]));
    return summarizeGlobalModelUsage(await this.listAllModelInvocationUsage(), {
      projectIdBySessionId,
      projectNameById,
      sessionTitleById,
    });
  }

  private modelUsagePricingByProfileId(): Map<string, ResolvedModelPricing> {
    const pricingByModelProfileId = new Map<string, ResolvedModelPricing>();
    for (const model of this.catalog.models) {
      const provider = this.getProvider(model.providerId);
      const catalog = lookupModelCatalog(model.model, provider?.presetId);
      const pricing = resolveModelFacts({ catalog, user: model.facts }).pricing;
      if (pricing) pricingByModelProfileId.set(model.id, pricing);
    }
    return pricingByModelProfileId;
  }

  /** Dialect per profile, because recorded counts are shaped by it and cost depends on that shape. */
  private modelUsageProtocolByProfileId(): Map<string, ModelApiProtocol> {
    const protocolByModelProfileId = new Map<string, ModelApiProtocol>();
    for (const model of this.catalog.models) protocolByModelProfileId.set(model.id, usageDialectOf(model));
    return protocolByModelProfileId;
  }

  async getModelUsageAnalyticsSummary(filters: ModelUsageAnalyticsFilters = {}): Promise<ModelUsageAnalyticsSummary> {
    const projectNameById = new Map(this.catalog.projects.map((project) => [project.id, project.name]));
    const projectIdBySessionId = new Map(this.catalog.sessions.map((session) => [session.id, session.projectId]));
    const sessionTitleById = new Map(this.catalog.sessions.map((session) => [session.id, session.title]));
    return summarizeModelUsageAnalytics(await this.listAllModelInvocationUsage(), {
      pricingByModelProfileId: this.modelUsagePricingByProfileId(),
      projectIdBySessionId,
      projectNameById,
      protocolByModelProfileId: this.modelUsageProtocolByProfileId(),
      sessionTitleById,
    }, filters);
  }

  async listReviews(sessionId: string): Promise<ReviewRun[]> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return await this.readArray<ReviewRun>(this.reviewsPath(sessionId));
  }

  async listArtifactReviews(sessionId: string, artifactVersionId?: string): Promise<ArtifactReviewRun[]> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    const reviews = await this.readArray<ArtifactReviewRun>(this.artifactReviewsPath(sessionId));
    return reviews.filter((review) => !artifactVersionId || review.artifactVersionId === artifactVersionId);
  }

  async appendArtifactReview(review: ArtifactReviewRun): Promise<void> {
    this.assertSessionWritable(review.sessionId);
    await this.mutateArray<ArtifactReviewRun, void>(this.artifactReviewsPath(review.sessionId), (reviews) => {
      if (reviews.some((candidate) => candidate.id === review.id)) {
        throw new Error(`Artifact review already exists: ${review.id}`);
      }
      reviews.push(structuredClone(review));
    });
  }

  async listReviewerAuditTasks(sessionId: string): Promise<ReviewerAuditTask[]> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return await this.readArray<ReviewerAuditTask>(this.reviewerAuditTasksPath(sessionId));
  }

  async createReviewerAuditTask(task: ReviewerAuditTask): Promise<ReviewerAuditTask> {
    this.assertSessionWritable(task.sessionId);
    return await this.mutateArray<ReviewerAuditTask, ReviewerAuditTask>(
      this.reviewerAuditTasksPath(task.sessionId),
      (tasks) => {
        this.assertSessionWritable(task.sessionId);
        const existing = tasks.find((candidate) => candidate.id === task.id
          || (!this.isResearchRestoring(task.sessionId) && candidate.inputFingerprint === task.inputFingerprint
            && candidate.origin === task.origin
            && candidate.status !== "cancelled"
            && candidate.status !== "failed"
            && candidate.status !== "superseded"
            && candidate.status !== "skipped"));
        if (existing) return structuredClone(existing);
        tasks.push(structuredClone(task));
        return structuredClone(task);
      },
    );
  }

  async updateReviewerAuditTask(
    sessionId: string,
    taskId: string,
    update: Partial<Pick<ReviewerAuditTask,
      "artifactVersionIds" | "checkpointPublishedAt" | "errorSummary" | "finishedAt" | "inputFingerprint"
      | "notBefore" | "reviewIds" | "skipReason" | "startedAt" | "status" | "supersededBy">>,
  ): Promise<ReviewerAuditTask> {
    this.assertSessionWritable(sessionId);
    return await this.mutateArray<ReviewerAuditTask, ReviewerAuditTask>(
      this.reviewerAuditTasksPath(sessionId),
      (tasks) => {
        const task = tasks.find((candidate) => candidate.id === taskId);
        if (!task) throw new Error("Reviewer audit task not found");
        // A skipped task has no execution result; late callbacks cannot replace
        // its reason or turn it into completed/failed work.
        if (task.status === "skipped") return structuredClone(task);
        // Admission/skip publication can yield while Stop or another worker
        // settles the task. Neither transition may overwrite that outcome.
        if (["cancelled", "completed", "failed", "superseded"].includes(task.status)
          && (update.status === "running" || update.status === "skipped")) return structuredClone(task);
        Object.assign(task, structuredClone(update));
        return structuredClone(task);
      },
    );
  }

  async listReviewFeedback(sessionId: string): Promise<ReviewFeedback[]> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return await this.readArray<ReviewFeedback>(this.reviewFeedbackPath(sessionId));
  }

  async appendReviewFeedback(feedback: ReviewFeedback): Promise<ReviewFeedback> {
    this.assertSessionWritable(feedback.sessionId);
    return await this.mutateArray<ReviewFeedback, ReviewFeedback>(this.reviewFeedbackPath(feedback.sessionId), (items) => {
      const existing = items.find((candidate) => candidate.id === feedback.id
        || (!this.isResearchRestoring(feedback.sessionId) && candidate.feedbackFingerprint === feedback.feedbackFingerprint));
      if (existing) return structuredClone(existing);
      items.push(structuredClone(feedback));
      return structuredClone(feedback);
    });
  }

  async consumeReviewFeedback(
    sessionId: string,
    feedbackId: string,
    delivery?: ReviewFeedbackDelivery,
  ): Promise<ReviewFeedback | undefined> {
    this.assertSessionWritable(sessionId);
    return await this.mutateArray<ReviewFeedback, ReviewFeedback | undefined>(this.reviewFeedbackPath(sessionId), (items) => {
      const feedback = items.find((candidate) => candidate.id === feedbackId && candidate.status === "ready");
      if (!feedback) return undefined;
      feedback.status = "consumed";
      feedback.consumedAt = new Date().toISOString();
      if (delivery) feedback.delivery = structuredClone(delivery);
      return structuredClone(feedback);
    });
  }

  /** Persistent delivery decision for a completed review batch, including
   *  batches that stay ready because no model input carried them yet. */
  async recordReviewFeedbackDelivery(
    sessionId: string,
    feedbackId: string,
    delivery: ReviewFeedbackDelivery,
  ): Promise<ReviewFeedback | undefined> {
    this.assertSessionWritable(sessionId);
    return await this.mutateArray<ReviewFeedback, ReviewFeedback | undefined>(this.reviewFeedbackPath(sessionId), (items) => {
      const feedback = items.find((candidate) => candidate.id === feedbackId);
      if (!feedback) return undefined;
      feedback.delivery = structuredClone(delivery);
      return structuredClone(feedback);
    });
  }

  async appendMcpInvocation(invocation: McpInvocation): Promise<void> {
    this.assertSessionWritable(invocation.sessionId);
    await this.mutateArray<McpInvocation, void>(
      this.mcpInvocationsPath(invocation.sessionId),
      (values) => {
        this.assertSessionWritable(invocation.sessionId);
        values.push(structuredClone(invocation));
      },
    );
  }

  async listMcpInvocations(sessionId: string): Promise<McpInvocation[]> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return await this.readArray<McpInvocation>(this.mcpInvocationsPath(sessionId));
  }

  async appendPaperAcquisition(acquisition: PaperAcquisition): Promise<void> {
    this.assertSessionWritable(acquisition.sessionId);
    await this.mutateArray<PaperAcquisition, void>(
      this.paperAcquisitionsPath(acquisition.sessionId),
      (values) => {
        this.assertSessionWritable(acquisition.sessionId);
        values.push(structuredClone(acquisition));
      },
    );
  }

  async listPaperAcquisitions(sessionId: string): Promise<PaperAcquisition[]> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return await this.readArray<PaperAcquisition>(this.paperAcquisitionsPath(sessionId));
  }

  async appendPaperVisionRun(run: PaperVisionRun): Promise<void> {
    this.assertSessionWritable(run.sessionId);
    await this.mutateArray<PaperVisionRun, void>(
      this.paperVisionRunsPath(run.sessionId),
      (values) => {
        this.assertSessionWritable(run.sessionId);
        values.push(structuredClone(run));
      },
    );
  }

  async listPaperVisionRuns(sessionId: string): Promise<PaperVisionRun[]> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return await this.readArray<PaperVisionRun>(this.paperVisionRunsPath(sessionId));
  }

  async appendEvidence(sessionId: string, claims: Claim[], links: EvidenceLink[]): Promise<void> {
    this.assertSessionWritable(sessionId);
    const existingClaims = await this.listClaims(sessionId);
    const existingLinks = await this.listEvidenceLinks(sessionId);
    await this.writeArray(this.claimsPath(sessionId), [...existingClaims, ...claims]);
    await this.writeArray(this.evidenceLinksPath(sessionId), [...existingLinks, ...links]);
  }

  async listClaims(sessionId: string): Promise<Claim[]> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return await this.readArray<Claim>(this.claimsPath(sessionId));
  }

  async listEvidenceLinks(sessionId: string): Promise<EvidenceLink[]> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return await this.readArray<EvidenceLink>(this.evidenceLinksPath(sessionId));
  }

  async appendEvidenceItems(sessionId: string, additions: EvidenceItem[]): Promise<void> {
    this.assertSessionWritable(sessionId);
    const values = await this.listEvidenceItems(sessionId);
    values.push(...additions);
    await this.writeArray(this.evidenceItemsPath(sessionId), values);
  }

  async listEvidenceItems(sessionId: string): Promise<EvidenceItem[]> {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    return await this.readArray<EvidenceItem>(this.evidenceItemsPath(sessionId));
  }

  async appendReview(review: ReviewRun): Promise<void> {
    this.assertSessionWritable(review.sessionId);
    const reviews = await this.listReviews(review.sessionId);
    reviews.push(review);
    await this.writeArray(this.reviewsPath(review.sessionId), reviews);
  }

  /** Record the part of an answer that had been written when the reader pressed
   *  Stop.
   *
   *  The text was already on screen (the event stream carries every delta), but
   *  it was never in `messages` — so the reader could see it and the model could
   *  not, and the next turn answered as if the stopped one had never happened.
   *  This writes it into the history the model actually reads, marked
   *  `interrupted` so the transcript still shows it as unfinished.
   *
   *  `content` is the answer text alone. The note that tells the model this
   *  paragraph is a draft rather than a conclusion is not part of it: the
   *  transcript draws this field verbatim, so a note stored here would be read,
   *  copied and exported as though the model had written it. It is added where
   *  the model input is assembled (`messagePromptContent`), which is the only
   *  place that needs it.
   *
   *  Empty text writes nothing: a run stopped before it produced any answer has
   *  no draft to keep, and an empty message would only be a row the transcript
   *  has to explain. */
  async appendInterruptedDraft(
    sessionId: string,
    content: string,
    model?: Pick<ModelProfile, "id" | "name">,
    modelContext?: ChatMessage["modelContext"],
  ): Promise<ChatMessage | undefined> {
    if (!content.trim()) return undefined;
    const message = await this.appendMessage(
      sessionId,
      "assistant",
      content,
      model,
      undefined,
      undefined,
      "message",
      modelContext,
    );
    return await this.updateMessageFlag(sessionId, message.id, { interrupted: true });
  }

  /** Set or clear one boolean marker on an already-stored message. Kept
   *  separate from `appendMessage`, whose parameter list is already long enough
   *  that another positional flag would be unreadable at the call site. */
  private async updateMessageFlag(
    sessionId: string,
    messageId: string,
    flag: Pick<ChatMessage, "interrupted">,
  ): Promise<ChatMessage> {
    return await this.mutateArray<ChatMessage, ChatMessage>(this.messagesPath(sessionId), (messages) => {
      const message = messages.find((entry) => entry.id === messageId);
      if (!message) throw new SessionStoreHttpError("Message not found", 404);
      Object.assign(message, structuredClone(flag));
      return structuredClone(message);
    });
  }

  async appendMessage(
    sessionId: string,
    role: ChatMessage["role"],
    content: string,
    model?: Pick<ModelProfile, "id" | "name">,
    references?: ComposerReference[],
    annotationIds?: string[],
    kind: ChatMessage["kind"] = "message",
    modelContext?: ChatMessage["modelContext"],
    runtimeNotice?: ChatMessage["runtimeNotice"],
    runId?: string,
    messageId?: string,
  ): Promise<ChatMessage> {
    const session = this.assertSessionWritable(sessionId);
    // A caller that names the message id (queued delivery/steer/failure
    // recovery) may retry after a partial write. An existing row with that id
    // is the same message: return it instead of appending a duplicate.
    if (messageId !== undefined) {
      const existing = (await this.readMessages(sessionId)).find((entry) => entry.id === messageId);
      if (existing) return existing;
    }
    const message: ChatMessage = {
      content,
      createdAt: new Date().toISOString(),
      id: messageId ?? randomUUID(),
      kind,
      ...(model ? { modelId: model.id, modelName: model.name } : {}),
      ...(modelContext?.length ? { modelContext: structuredClone(modelContext) } : {}),
      ...(references?.length ? { references: structuredClone(references) } : {}),
      role,
      ...(runtimeNotice ? { runtimeNotice: structuredClone(runtimeNotice) } : {}),
      ...(runId ? { runId } : {}),
    };
    if (role === "user" && annotationIds?.length) {
      try {
        message.annotations = await this.attachArtifactAnnotations(sessionId, annotationIds, message.id);
      } catch (error) {
        // A concurrent writer may have won the same id and attached the
        // annotations; return that row rather than failing the retry.
        if (messageId !== undefined) {
          const existing = (await this.readMessages(sessionId)).find((entry) => entry.id === messageId);
          if (existing) return existing;
        }
        throw error;
      }
    }
    const written = await this.mutateArray<ChatMessage, { appended: boolean; message: ChatMessage }>(
      this.messagesPath(sessionId),
      (messages) => {
        if (messageId !== undefined) {
          const existing = messages.find((entry) => entry.id === messageId);
          if (existing) return { appended: false, message: structuredClone(existing) };
        }
        messages.push(message);
        return { appended: true, message: structuredClone(message) };
      },
    );
    // Another writer with the same id won the array write: its row is the
    // message, and this call has no new catalog update to make.
    if (!written.appended) return written.message;
    // The first message names the Session. A run names it as it is queued, but
    // a message can also arrive without a run — an Idea Tree research started
    // from the composer is one — and an unnamed Session that holds messages is
    // a conversation no surface lists. The title is what every consumer reads
    // to tell a draft from a conversation, so the rule lives at the write that
    // creates one.
    // A notice the runtime woke on its own is not what the user typed, and the
    // service names a Session from the prompt it was given; the run path has
    // already done that by the time this message is stored.
    if (role === "user" && content.trim() !== "" && session.title === UNTITLED_SESSION_TITLE) {
      session.title = createLocalSessionTitle(content, session.createdAt);
    }
    session.updatedAt = message.createdAt;
    await this.saveCatalog();
    return written.message;
  }

  /** Append the message a claimed press becomes, under the id the claim decided.
   *
   *  Idempotent by id: a retry after a partial failure finds the row already
   *  there and returns it rather than writing the same sentence a second time.
   *  This is what makes the collector safe to retry — the claim spent the
   *  request, so nothing else will deliver this press, and without this a
   *  failure between the claim and the write would drop the reader's sentence
   *  for good.
   *
   *  Returns `undefined` when a withdrawal took this id back: nothing is
   *  written, and the caller is told there is no message. */
  async appendDeliveredMessage(
    sessionId: string,
    messageId: string,
    content: string,
    references?: ComposerReference[],
  ): Promise<ChatMessage | undefined> {
    const session = this.assertSessionWritable(sessionId);
    // A withdrawal took this press back after the claim decided this id: the
    // collector is mid-write for a sentence the reader no longer wants, so
    // nothing is written and the caller is told there is no message.
    if (this.isDeliveredMessageWithdrawn(sessionId, messageId)) return undefined;
    const message: ChatMessage = {
      content,
      createdAt: new Date().toISOString(),
      id: messageId,
      kind: "message",
      ...(references?.length ? { references: structuredClone(references) } : {}),
      role: "user",
    };
    const written = await this.mutateArray<ChatMessage, { appended: boolean; message: ChatMessage } | undefined>(
      this.messagesPath(sessionId),
      (messages) => {
        // The withdrawal is re-checked here, inside the array write, rather
        // than only at the top. A withdrawal that lands while this write is in
        // flight records the id in its own mutation and then looks for the row
        // to remove it; when that removal runs first it finds nothing, and
        // without this check the row would be pushed afterwards — leaving a
        // sentence the reader took back in the transcript for the next run to
        // answer. The array write is the only place that decides what the
        // transcript ends up holding, so it is the only place worth checking.
        if (this.isDeliveredMessageWithdrawn(sessionId, messageId)) return undefined;
        // Idempotent by id: two collectors can reach this point with the same
        // id, and the array write is the only place that decides which of them
        // appends.
        const existing = messages.find((entry) => entry.id === messageId);
        if (existing) return { appended: false, message: structuredClone(existing) };
        messages.push(message);
        return { appended: true, message: structuredClone(message) };
      },
    );
    // Withdrawn: nothing was written, and the caller is told there is no message.
    if (written === undefined) return undefined;
    // A retry that found the row already there has nothing new to record, so
    // the catalog is left as the write that created it left it.
    if (!written.appended) return written.message;
    if (content.trim() !== "" && session.title === UNTITLED_SESSION_TITLE) {
      session.title = createLocalSessionTitle(content, session.createdAt);
    }
    session.updatedAt = message.createdAt;
    await this.saveCatalog();
    return written.message;
  }

  async appendReviewerCheckpointMessage(
    sessionId: string,
    messageId: string,
    toolCallId: string,
  ): Promise<ChatMessage> {
    const session = this.assertSessionWritable(sessionId);
    const message = await this.mutateArray<ChatMessage, ChatMessage>(this.messagesPath(sessionId), messages => {
      const existing = messages.find((message) => message.id === messageId);
      if (existing) {
        if (existing.kind !== "reviewer_checkpoint" || existing.reviewerCheckpoint?.toolCallId !== toolCallId) {
          throw new Error("Reviewer checkpoint message id is already in use");
        }
        return structuredClone(existing);
      }
      const message: ChatMessage = {
        content: "Reviewer Specialist review",
        createdAt: new Date().toISOString(),
        id: messageId,
        kind: "reviewer_checkpoint",
        reviewerCheckpoint: { status: "running", toolCallId },
        role: "assistant",
      };
      messages.push(message);
      return structuredClone(message);
    });
    session.updatedAt = message.createdAt;
    await this.saveCatalog();
    return structuredClone(message);
  }

  async updateReviewerCheckpointMessage(
    sessionId: string,
    messageId: string,
    update: {
      content: string;
      error?: string;
      skipReason?: NonNullable<ChatMessage["reviewerCheckpoint"]>["skipReason"];
      status: NonNullable<ChatMessage["reviewerCheckpoint"]>["status"];
    },
  ): Promise<ChatMessage> {
    this.assertSessionWritable(sessionId);
    return await this.mutateArray<ChatMessage, ChatMessage>(this.messagesPath(sessionId), messages => {
      const message = messages.find((candidate) => candidate.id === messageId);
      if (!message || message.kind !== "reviewer_checkpoint" || !message.reviewerCheckpoint) {
        throw new Error("Reviewer checkpoint message not found");
      }
      // A cancellation may be persisted by a different API process after this
      // worker has started. Never let a late progress/completion update revive a
      // checkpoint that has already reached a terminal state.
      if (message.reviewerCheckpoint.status !== "running") return structuredClone(message);
      message.reviewerCheckpoint = {
        ...message.reviewerCheckpoint,
        status: update.status,
        ...(update.error ? { error: update.error } : {}),
        ...(update.skipReason ? { skipReason: update.skipReason } : {}),
      };
      message.content = update.content;
      return structuredClone(message);
    });
  }

  /** Persist a small reviewer queue snapshot while the checkpoint is running. */
  async updateReviewerCheckpointProgress(
    sessionId: string,
    messageId: string,
    progress: NonNullable<ChatMessage["reviewerCheckpoint"]>["progress"],
  ): Promise<ChatMessage> {
    this.assertSessionWritable(sessionId);
    return await this.mutateArray<ChatMessage, ChatMessage>(this.messagesPath(sessionId), messages => {
      const message = messages.find((candidate) => candidate.id === messageId);
      if (!message || message.kind !== "reviewer_checkpoint" || !message.reviewerCheckpoint) {
        throw new Error("Reviewer checkpoint message not found");
      }
      if (message.reviewerCheckpoint.status !== "running") return structuredClone(message);
      message.reviewerCheckpoint = { ...message.reviewerCheckpoint, ...(progress ? { progress } : {}) };
      return structuredClone(message);
    });
  }

  /** Remove a transient automatic-audit shell before it reaches the lead Agent. */
  async deleteReviewerCheckpointMessage(sessionId: string, messageId: string): Promise<void> {
    this.assertSessionWritable(sessionId);
    return await this.mutateArray<ChatMessage, void>(this.messagesPath(sessionId), messages => {
      const index = messages.findIndex((message) => message.id === messageId);
      if (index < 0) return;
      if (messages[index]!.kind !== "reviewer_checkpoint") {
        throw new Error("Reviewer checkpoint message id is already in use");
      }
      messages.splice(index, 1);
    });
  }

  async appendTimeoutMessage(
    sessionId: string,
    content: string,
    timeout: { kind: TimeoutKind; reason: string; timeoutMs: number },
    model?: Pick<ModelProfile, "id" | "name">,
  ): Promise<ChatMessage> {
    const message = await this.appendMessage(
      sessionId,
      "assistant",
      content,
      model,
      undefined,
      undefined,
      "timeout_notice",
    );
    return await this.mutateArray<ChatMessage, ChatMessage>(this.messagesPath(sessionId), messages => {
      const stored = messages.find((candidate) => candidate.id === message.id);
      if (!stored) throw new Error("Timeout message disappeared before metadata persistence");
      stored.timeout = structuredClone(timeout);
      return structuredClone(stored);
    });
  }

  /** The data-directory half of a Session's storage. Subagent workspaces and
   *  bookkeeping stay here for every Project kind, including external ones, so
   *  deleting a Session never reaches into the user's folder through them. */
  private sessionDataDir(session: Pick<Session, "id" | "projectId">): string {
    return resolve(this.dataDir, "projects", session.projectId, "sessions", session.id);
  }

  workspacePath(sessionId: string): string {
    const session = this.getSession(sessionId);
    if (!session) throw new Error("Session not found");
    const project = this.getProject(session.projectId);
    if (project?.workspaceKind === "external") {
      if (!project.externalRoot) {
        throw new SessionStoreHttpError("This Project's external folder is missing. Choose the folder again before running.", 409, "EXTERNAL_WORKSPACE_MISSING");
      }
      // Stored as the real path at creation, so a renamed or replaced folder is
      // never silently followed to a different target.
      return project.externalRoot;
    }
    return resolve(this.sessionDataDir(session), "workspace");
  }

  /** The external root of the Session's Project, or `undefined` for a managed
   *  Project. The runner needs it to authorize (and exempt from quota) the
   *  user's own directory. */
  externalRootForSession(sessionId: string): string | undefined {
    const session = this.getSession(sessionId);
    const project = session && this.getProject(session.projectId);
    return project?.workspaceKind === "external" ? project.externalRoot : undefined;
  }

  /** Stable Agent-instance × Runner identity. Paths are never used as an authorization grant. */
  workspaceIdentity(sessionId: string, agentId = "main", runnerId = "local") {
    if (!this.getSession(sessionId)) throw new Error("Session not found");
    if (!/^[A-Za-z0-9_:.-]{1,160}$/.test(agentId) || !/^[A-Za-z0-9_:.-]{1,160}$/.test(runnerId)) throw new Error("Invalid Workspace owner");
    return { id: `ws_${createHash("sha256").update(JSON.stringify([sessionId, agentId, runnerId])).digest("hex")}`,
      sessionId, agentId, runnerId };
  }

  agentWorkspacePath(sessionId: string, subagentId: string): string {
    const session = this.getSession(sessionId);
    if (!session) throw new Error("Session not found");
    const identity = this.workspaceIdentity(sessionId, `subagent:${subagentId}`);
    // Deliberately a sibling of the managed workspace inside the data dir, not
    // a sibling of workspacePath(): for an external Project that would create
    // the subagent's private tree next to the user's chosen folder.
    return resolve(this.sessionDataDir(session), "agent-workspaces", identity.id);
  }

  async createAgentWorkspace(sessionId: string, subagentId: string): Promise<void> {
    const root = this.agentWorkspacePath(sessionId, subagentId);
    await withWorkspaceAdmission(new VersionStore(this.dataDir), root, async () => {
      this.assertSessionWritable(sessionId);
      await mkdir(root, { recursive: true });
    });
  }

  /** Resolve persisted logical audit paths without mounting child Workspaces inside the parent. */
  workspaceLocation(sessionId: string, logicalPath: string): { root: string; path: string } {
    const main = this.workspacePath(sessionId);
    for (const child of this.listSubagents(sessionId)) {
      const handoff = child.handoff;
      if (!handoff?.workspaceId) continue;
      const expected = this.workspaceIdentity(sessionId, `subagent:${child.id}`);
      if (handoff.workspaceId !== expected.id) throw new Error("Stored Workspace identity does not match its Agent");
      const prefix = `${handoff.privateWorkspacePath}/`;
      if (logicalPath.startsWith(prefix)) return { root: this.agentWorkspacePath(sessionId, child.id), path: logicalPath.slice(prefix.length) };
    }
    return { root: main, path: logicalPath };
  }

  /** Content-addressed root for one selected Skill set, shared by every run that selects it. */
  skillPackagesPath(sessionId: string, packageSetHash: string): string {
    const session = this.getSession(sessionId);
    if (!session) throw new Error("Session not found");
    if (!/^[0-9a-f]{64}$/.test(packageSetHash)) {
      throw new Error("Skill package set hash is unsafe for a Skill snapshot path");
    }
    return resolve(
      this.dataDir,
      "projects",
      session.projectId,
      "sessions",
      session.id,
      "skill-snapshots",
      packageSetHash,
    );
  }
}
