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

import { handlePlatformCompletion } from "./platform-completion.js";
import { applyUpdate, checkForUpdate, readUpdateChannel, writeUpdateChannel } from "../update-control.js";
import { diagnosticIds, diagnosticLogPaths, errorDiagnosticSnapshot } from "./error-diagnostics.js";
import { decodePathParam } from "./path-params.js";
import { isLoopbackHost, verifyAccountAccessToken } from "./account-verification.js";
import { randomUUID } from "node:crypto";
import { createCopyRetryScope } from "./copy-retry-scope.js";
import { matchesManualModelDestination } from "./manual-model-destination.js";
import { testProxyConnectivity } from "../proxy-connectivity.js";
import { createResearchSnapshots, type ImportedPackageSource } from "../research-snapshots.js";
import { indexResearchCaseForVersion, pendingEmbeddingCount, recallCases, researchScopeId, retryEmbeddingScope, saveResearchCase, scheduleResearchCaseReconcile, verifyResearchCase } from "../research-cases.js";
import { continueHistoryLookup } from "../continue-history-lookup.js";
import { queryResearchHistory, type HistoryMapping } from "../research-history-query.js";
import { ensureNativeHistoryEvidence, nativeHistoryVerified } from "../research-history-native.js";
import type { LocalEvidence } from "../research-history-mapping.js";
import { recallBackends } from "../research-case-index.js";
import { assertResearchPackageExportCapacity, assertResearchPackageResponseExportCapacity, assertResearchPackageRestoreCapacity, assertResearchPackageUploadCapacity, measureResearchPackageCapacity, researchPackageBudgetRefusal, researchPackageUnpackBudget, restoreSizeOf, type PackageCapacity } from "../research-package-preflight.js";
import { isEvidenceSessionReadOnly, refusesMatchingGrant } from "@sciencediscovery/schema";
import { handleExecutionReadiness } from "./execution-readiness.js";
import { prepareSkillSandbox } from "../skill-sandbox.js";
import { cancelGitSkillImportJob, getGitSkillImportJob, startGitSkillImportJob } from "../skill-import-jobs.js";
import { setTimeout as delay } from "node:timers/promises";
import { filterEnabledMcpSources } from "@sciencediscovery/mcp-sources";
import { explicitConnectorEnableTarget } from "../configuration/explicit-connector.js";
import { handlePluginRequest } from "../plugins/http.js";
import { researchPackagePlugin } from "@sciencediscovery/research-package/plugin";
import { RESEARCH_PACKAGE_MAX_BYTES, RESEARCH_PACKAGE_MAX_MAX_BYTES, RESEARCH_PACKAGE_MAX_METADATA_BYTES, RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE, RESEARCH_PACKAGE_TOO_LARGE_CODE, RESEARCH_PACKAGE_TOO_LARGE_MESSAGE, createResearchPackageAsync, RESEARCH_PACKAGE_UNPACK_BUDGET_CODE, importResearchPackageStreamed, researchPackageMetadataTooLargeMessage, researchPackageUploadBytes, writeResearchPackage, type ImportedResearchPackage } from "@sciencediscovery/research-package";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { CasStore, VersionStore, withWorkspaceMutation } from "@sciencediscovery/cas";
import { sessionTrajectory, trajectoryMaxEvents } from "../trajectory.js";
import { jiuwenSwarmConfigFromEnv, jiuwenSwarmWebBackend, webSettingsBackends, type JiuwenSwarmAgentConfig } from "../agent-run/jiuwenswarm-agent.js";
import { configuredAgentExecutor } from "../agent-run/create-agent-run.js";
import { hyperbotConfigFromEnv } from "../agent-run/hyperbot-agent.js";
import { currentHyperbotConnection, isManagedHyperbotConnection, resolveHyperbotConnection, writeHyperbotConnection } from "../agent-run/hyperbot-connection.js";
import { recoverHyperbotRuns } from "../agent-run/hyperbot-run-recovery.js";
import { handleHyperbotModelGateway } from "../agent-run/hyperbot-model-gateway.js";
import { handleHyperbotSearchGateway } from "./hyperbot-search.js";
import { warmUpFirstTurn } from "../agent-run/first-turn-warmup.js";
import { importSkillsToJiuwenSwarm, listJiuwenSwarmSkills, setJiuwenSwarmLanguage, setJiuwenSwarmSkillEnabled, setJiuwenSwarmSkillsEnabled } from "../agent-run/jiuwenswarm-skills.js";
import {
  HyperbotSkillNotFoundError,
  forgetHyperbotSkillSwitch,
  hyperbotSkillsRoot,
  hyperbotSkillsStatePath,
  listHyperbotSkills,
  setHyperbotSkillEnabled as setHyperbotSkillEnabledByName,
  setHyperbotSkillSwitches,
  switchHyperbotSkills,
} from "../agent-run/hyperbot-skills.js";
import { syncWebSettingsToJiuwenSwarm } from "../agent-run/jiuwenswarm-web-settings.js";
import { drainRecordingWork } from "../agent-run/recording-wait.js";
import { dirname, join, resolve } from "node:path";
import { listSshKeyFiles } from "../ssh-key-files.js";

type ResearchPackageInspectionCacheEntry = {
  projectId: string; directory: string; packageFile: string; sizeBytes: number;
  imported: ImportedResearchPackage; expiresAt: number;
  /** An import is reading this directory: eviction must not delete it under that read. */
  pinned: number;
};
const researchPackageInspectionCache = new Map<string, ResearchPackageInspectionCacheEntry>();
const RESEARCH_PACKAGE_INSPECTION_CACHE_TTL_MS = 10 * 60_000;
// The upload carries the compressed archive. Compression never makes the bytes
// disappear, and a tiny incompressible package can be a few bytes larger than its
// tar, so the upload bound is the package cap plus 5% and a megabyte of slack.
// Deriving it here is the point: the old 256 MiB literal refused packages the
// 512 MiB exporter happily produced.
// The upload is the first bound a client meets, so it has to cover what an
// acknowledged export may produce — the hard ceiling, not the configured cap.
// The number itself comes from the package's own derivation, so it cannot drift away
// from the exporter's worst case without a unit test failing.
const RESEARCH_PACKAGE_UPLOAD_MAX_BYTES = researchPackageUploadBytes(RESEARCH_PACKAGE_MAX_MAX_BYTES);
// The inspection cache counts compressed + unpacked bytes, so it has to hold both
// views of one package: otherwise a valid inspect hands the dialog a checksum the
// import cannot reuse and the client uploads the whole archive twice.
const RESEARCH_PACKAGE_INSPECTION_CACHE_MAX_BYTES = RESEARCH_PACKAGE_UPLOAD_MAX_BYTES * 2 + 8 * 1024 * 1024;
let researchPackageInspectionCacheBytes = 0;

function inspectedResearchPackageCacheBytes(entry: ResearchPackageInspectionCacheEntry): number {
  // The compressed upload on disk and the decompressed objects behind it are both
  // kept alive until import or expiry, so count both against the process budget.
  const unpacked = entry.imported.manifest.inventory.reduce((total, item) => total + item.sizeBytes, 0);
  return entry.sizeBytes + unpacked;
}

function removeInspectedResearchPackage(key: string): void {
  const entry = researchPackageInspectionCache.get(key);
  if (!entry) return;
  researchPackageInspectionCache.delete(key);
  researchPackageInspectionCacheBytes -= inspectedResearchPackageCacheBytes(entry);
  // A pinned entry is being imported: the importer owns the directory now and deletes
  // it when the restore finishes.
  if (entry.pinned > 0) return;
  // The cache owns the upload directory; dropping the entry drops its files.
  void rm(entry.directory, { recursive: true, force: true }).catch(() => undefined);
}

/** A private directory for one upload: the compressed package plus its unpacked objects. */
async function createResearchPackageUpload(dataDir: string, purpose: string): Promise<{ directory: string; packageFile: string }> {
  const root = resolve(dataDir, "research-package-uploads");
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(resolve(root, `${purpose}-`));
  return { directory, packageFile: resolve(directory, "package.sdresearch") };
}

function cacheInspectedResearchPackage(projectId: string, checksum: string,
  upload: { directory: string; packageFile: string; sizeBytes: number }, imported: ImportedResearchPackage): boolean {
  const now = Date.now();
  for (const [key, entry] of researchPackageInspectionCache) if (entry.expiresAt <= now) removeInspectedResearchPackage(key);
  // Keep at most one large upload alive per project. The cache only bridges the
  // review and import requests made by the evidence-package dialog.
  for (const [key, entry] of researchPackageInspectionCache) if (entry.projectId === projectId && key !== checksum) removeInspectedResearchPackage(key);
  removeInspectedResearchPackage(checksum);
  const entry = { projectId, ...upload, imported, expiresAt: now + RESEARCH_PACKAGE_INSPECTION_CACHE_TTL_MS, pinned: 0 };
  const size = inspectedResearchPackageCacheBytes(entry);
  if (size > RESEARCH_PACKAGE_INSPECTION_CACHE_MAX_BYTES) return false;
  while (researchPackageInspectionCacheBytes + size > RESEARCH_PACKAGE_INSPECTION_CACHE_MAX_BYTES) {
    const oldest = researchPackageInspectionCache.keys().next().value as string | undefined;
    if (!oldest) break;
    removeInspectedResearchPackage(oldest);
  }
  researchPackageInspectionCache.set(checksum, entry);
  researchPackageInspectionCacheBytes += size;
  return true;
}

import {
  buildWorkspaceSystemPrompt,
  type CreditBackedWorkspaceOptions,
  WORKSPACE_SYSTEM_PROMPT_VERSION,
} from "@sciencediscovery/workspace";
import type { AgentConfig } from "@sciencediscovery/model";
import type { RunnerClient } from "@sciencediscovery/executor";
import { generateSshKeyPair, RunnerHttpError, SshHostKeyUntrustedError } from "@sciencediscovery/executor";
import {
  listProviderModels,
  ModelCatalogFetchError,
  ModelDiscoveryError,
  type DiscoveredModel,
} from "@sciencediscovery/model";
import {
  lookupModelCatalog,
  MODEL_PROVIDER_PRESETS,
  roleThinking,
  type CreateModelProviderRequest,
  type CreateProviderModelRequest,
  type ModelFactOverrides,
  type ModelProvider,
  type ModelProfile,
  type ProviderModelEntry,
  type ProviderModelList,
  type ProviderModelPreview,
  type RemoteModelFacts,
  type TestModelConnectionRequest,
  type UpdateModelProviderRequest,
} from "@sciencediscovery/schema";
import { createMainAgentProfile, createSubagentProfile, resolveSubagentConfig } from "@sciencediscovery/orchestration";
import { findWindowsReservedDeviceSegment, normalizeWorkspaceRelativePath, resolveWorkspaceFile } from "@sciencediscovery/workspace";
import { stopEvolveRunsForSessions } from "../evolution/deletion.js";
import { handleEvolveCompletion } from "../evolution/llm-proxy.js";
import { handleEvolveRunner } from "../evolution/runner-proxy.js";
import {
  handleContinueRun as handleEvolveContinueRun,
  handleCreateRun as handleEvolveCreateRun,
  handleGetContinuePlan as handleEvolveGetContinuePlan,
  handleGetContinueReceipt as handleEvolveGetContinueReceipt,
  handleGetCandidate as handleEvolveGetCandidate,
  handleListRuns as handleEvolveListRuns,
  handleRetryRun as handleEvolveRetryRun,
  handleRunEvents as handleEvolveRunEvents,
  handleStopRun as handleEvolveStopRun,
  importedSnapshotSessions,
} from "../evolution/routes.js";
import type {
  ArtifactCandidate,
  AnalyzePaperVisionRequest,
  CancelRunResult,
  ChatMessage,
  ConfirmSkillReviewDraftRequest,
  ComposerReference,
  MemoryGraphEdgeType,
  MemoryGraphNodeLabel,
  MemoryGraphTraceResult,
  CreateEnvironmentRequest,
  CreateGitSkillReviewDraftsRequest,
  CreateSkillDialogueDraftRequest,
  CreateArtifactAnnotationRequest,
  CreateArtifactPlanRequest,
  CreateSkillPackageRequest,
  CreateModelProfileRequest,
  CreateProjectRequest,
  CreatePermissionRequest,
  CreateProxyServerRequest,
  CreateRemoteJobRequest,
  CreateSessionRequest,
  CreateSpecialistRequest,
  DecidePermissionRequest,
  DecideRemoteJobRequest,
  PermissionDescription,
  IdeaTreeSettingsDetails,
  JsonSchema,
  Subagent,
  SubagentInput,
  UpdateSubagentBriefRequest,
  UpdateEnvironmentSourceSettingsRequest,
  UpdateIdeaTreeSettingsRequest,
  UpdateMcpProxyPoliciesRequest,
  UpdateProxyServerRequest,
  UpdateProxySettingsRequest,
  UpdateWebSettingsRequest,
  UpdateMemoryGraphSettingsRequest,
  CreateSkillEvolutionRunRequest,
  DistillSessionSkillRequest,
  Environment,
  EffectiveRuntimeSettings,
  DeleteResourceRequest,
  ImportSkillFromGitRequest,
  InspectGitSkillRepositoryRequest,
  StartGitSkillImportJobRequest,
  MergeSkillReviewDraftsRequest,
  InstallEnvironmentRequest,
  UninstallEnvironmentRequest,
  RunStreamEvent,
  RuntimeSessionRun,
  RuntimeSettingsOverrides,
  RuntimeStatus,
  SendMessageRequest,
  SessionRun,
  SessionRunStatus,
  SessionListState,
  Session,
  ScientificArtifact,
  ToolTrace,
  RotatePermissionEpochRequest,
  RunnerHealth,
  SandboxNetworkSettings,
  SystemQuotaSettings,
  SystemTimeoutSettings,
  TimeoutKind,
  ScientificEnvironmentSetup,
  SkillDeletionImpact,
  DeleteSkillFileRequest,
  RenameSkillFileRequest,
  UpdateSkillMarkdownRequest,
  UpdateSkillRequest,
  UpdateSkillFileRequest,
  UpdateModelProfileRequest,
  UpdateProjectRequest,
  UpdateSessionRequest,
  UploadFileRequest,
  WorkspaceCapabilities,
  WorkspaceUploadResult,
  WorkspaceFileProvenance,
  RegisterRemoteHostRequest,
  RemoteConnectLog,
  RemoteHostTarget,
  RemoteRunnerStatus,
  NpuRunnerSelectionsResponse,
  RemoteWorkspaceSyncRequest,
  PromptManifest,
  SubagentStep,
  UpdateSpecialistRequest,
  JiuwenSwarmSkill,
  JiuwenSwarmSkillSwitchResult,
  JiuwenSwarmSkillSwitchTarget,
} from "@sciencediscovery/schema";
import {
  BUILT_IN_SKILL_LIBRARY_ID,
  DEFAULT_WRITABLE_SKILL_LIBRARY_ID,
  LOCAL_RUNNER_ID,
  UNTITLED_SESSION_TITLE,
  resolveNpuSelection,
} from "@sciencediscovery/schema";
import {
  IdeaTreePersistenceError,
  IdeaTreeRuntimeError,
  isIdeaTreeExecutorSkill,
} from "@sciencediscovery/idea-tree";

import { isDeliveredRun, type SessionStore, SessionStoreHttpError, SessionEvidenceLockedError } from "../store.js";
import { ExternalWorkspaceError } from "../store/external-workspace.js";
import { providerBadgeLabel, type ExecutionBadge, type ExecutionCapability } from "@sciencediscovery/execution-router";
import { validateLiveProvider } from "../store/providers.js";
import { ModelSecretKeyError, modelSecretKey, normalizeApiToken, warmModelSecretKey } from "../store/secrets.js";
import { remoteWorkspaceKey, syncRemoteWorkspace } from "../remote-runner.js";
import { normalizeRemoteHostEndpoint } from "../store/remote-hosts.js";
import {
  consumeStagedKey,
  listSshConfigHosts,
  readSshConfigHost,
  readablePrivateKey,
  stageGeneratedKey,
} from "../store/ssh-config.js";
import { ideaTreeSkillDeletionReferences } from "../idea-tree/deletion-impact.js";
import { resolveExecutorCapability } from "../idea-tree/executor-capability.js";
import { CommandRefused } from "../idea-tree/research.js";
import { buildBackgroundTasks } from "../background-tasks.js";
import { handleBackgroundTaskAction, handleBackgroundTasksList } from "./background-tasks.js";
import type { EvolveRun } from "@sciencediscovery/schema";
import { resolveEnvironmentInstallRequest } from "../environment-sources.js";
import {
  inferMediaType,
  parseConflictPolicy,
  readMultipartUploads,
  uploadWorkspaceParts,
  WORKSPACE_UPLOAD_HEADERS_MALFORMED_CODE,
} from "../workspace-upload.js";
import { sandboxNetworkRevision } from "../store/sandbox-network.js";
import {
  ArtifactDashboardError,
  buildArtifactDashboard,
  buildArtifactVersionPreview,
} from "../artifact-dashboard.js";
import { MEMORY_GRAPH_UNAUTHORIZED, mgLog, type ObserveUploadFilePayload } from "@sciencediscovery/memory";
import { resolveProxyForUrl } from "@sciencediscovery/data-source";
import { draftEvolveDirection, readWorkspaceEvolveDirection, WORKSPACE_EVOLVE_START } from "../evolution/direction-draft.js";
import { apiLog, runLog } from "../logging.js";
import { createMemoryWatch } from "../memory-watch.js";
import { heapBudget } from "../heap-budget.js";
import { shortErrorMessage } from "@sciencediscovery/operational-logging";
import { createPromptManifest } from "../prompt-manifest.js";
import { ArtifactDownloadCommitInProgressError, createMcpWorkspaceTools } from "@sciencediscovery/artifact-manager";
import { createWebWorkspaceTools } from "@sciencediscovery/data-source";
import {
  BUNDLED_SKILL_IDS,
  createDialogueSkillDraft,
  createSessionSkillDraft,
  SkillCatalogError,
  type RuntimeSkillSnapshot,
} from "@sciencediscovery/specialist";
import { SkillLibraryCatalog, SkillLibraryCatalogError } from "../skill-library-catalog.js";
import { ModelCatalogStore } from "../model-catalog.js";
import { SkillHubClient } from "../skill-marketplace/hub-client.js";
import { SkillMarketplace, SkillMarketplaceError, skillMarketplaceErrorStatus } from "../skill-marketplace/service.js";
import { handleSkillLibraryRequest, skillLibraryErrorStatus } from "./skill-libraries.js";
import { handleSkillMarketplaceRequest } from "./skill-marketplace.js";
import {
  createEvidenceReferenceTracer,
  isReviewerReportCandidate,
  reviewerCheckpointPromptContent,
  runReviewerCheckpoint,
} from "@sciencediscovery/provenance";
import { createReviewAgentOptions } from "../reviewer-specialist/review-agent-executor.js";
import { ReviewerPaperEvidenceGateway } from "../reviewer-specialist/paper-evidence-gateway.js";
import { ReviewerComputationEvidenceGateway } from "../reviewer-specialist/computation-evidence-gateway.js";
import { ReviewerAuditCoordinator } from "../reviewer-specialist/audit-coordinator.js";
import { reviewCheckpointInput } from "../reviewer-specialist/required-deliverables.js";
import { annotateReviewStaleness } from "../reviewer-specialist/review-staleness.js";
import { MAX_PAPER_PDF_BYTES } from "../papers.js";
import { classifySubagentFailure } from "@sciencediscovery/specialist";
import { runMainRequestExecution, runSubagentTask } from "../agent-run/orchestrators.js";
import { createAgentPermissionRuntime } from "@sciencediscovery/governance";
import { createRequestExecutionContext } from "../agent-run/request-execution.js";
import { createWorkspaceExecutionBindings } from "../agent-run/workspace-bindings.js";

import {
  aggregateToolText,
  artifactVersionDiff,
  artifactVersionProvenance,
  listWorkspaceFiles,
  mcpConnectorManifest,
  publishWorkspaceArtifact,
  toolSummary,
  workspaceFileProvenance,
} from "../artifacts/index.js";
import { sessionExecutionRuns } from "../execution-lines.js";
import { runFileDiff } from "../run-file-diff.js";
import {
  advanceResolvedPermissionRequests,
  startApprovedRemoteJob,
  waitForPermissionDecision,
} from "../permissions/index.js";
import {
  formatSubagentExecutionPrompt,
  prepareSubagentHandoff,
  validateSubagentStructuredResult,
} from "../subagents/index.js";
import {
  messagePromptContent,
  resolveComposerReferences,
  searchWorkbench,
} from "../workbench/index.js";
import {
  appendModelUsageForManifest,
  capturedModelUsage,
  unreportedModelUsage,
} from "../model-usage/index.js";
import { modelUsageAnalyticsToCsv } from "../model-usage.js";
import { UsageExchangeRateProvider } from "../exchange-rates.js";
import { timeoutFailure, timeoutMessage } from "../timeouts/index.js";
import { isAuthorized } from "./auth.js";
import { readBytes, readBytesToFile, readJson, readJsonValue, readMultipartSkill, readOptionalJson } from "./body.js";
import { accessTokenBanner } from "./bootstrap-tokens.js";
import { loadServerConfig, repositoryRoot, type ServerConfig } from "../bootstrap/config.js";
import { isKnownClientInputError } from "./error-classification.js";
import { researchPackageRefusal } from "./research-package-refusal.js";
import { ApiStatusError } from "./api-status-error.js";
import { send, sendError, sendJson } from "./response.js";
import { handleCustomMcpRequest, handleMcpOAuthCallback } from "./custom-mcp.js";
import { ScheduleError, ScheduleTargetUnavailableError } from "../schedule/errors.js";
import type { ScheduleTimingInput } from "../schedule/timing.js";
import type { ScheduleUpdateInput } from "../schedule/service.js";
import { contentTypeForPath, serveStatic } from "./static.js";
import {
  cancelCurrentSessionRun,
  cancelSessionRun,
  stopSessionSubagent,
  createSkillEvolutionRun,
  createQueuedRun,
  createNotificationRun,
  emptyMatch,
  emptyTrace,
  ensureConfigurationContinuation,
  forgetSessionDisclosures,
  getActiveSessionRun,
  publishApprovalModeChange,
  publishResolvedPermissions,
  retireSessionSchedulers,
  scheduleSessionRuns,
  sessionHasActiveRun,
  sessionHasActiveRunExceptConfigurationWait,
  steerSessionRun,
  streamAgentRun,
  streamStoredRunEvents,
} from "../runs/index.js";
import { syncScientificEnvironmentCatalog } from "../scientific-environment-catalog.js";
import { NotificationDispatcher } from "../notification-dispatch.js";
import { manageRunnerEnvironment, runnerWorkspaceBindings, runnerTarget } from "../runner-management.js";
import { ModelConnectivityTestCoordinator, draftModelVariant, resolveModelConnectivityTimeoutMs, resolvedConnectivityEndpoint, testModelConnectivity } from "../model-connectivity.js";
import { modelDestination } from "../configuration/model-destination.js";
import { configurationConnectorReadinessReason } from "../configuration/connector-directory.js";
import { configurationFramework } from "../configuration/framework.js";
import { handleConfigurationHttp } from "../configuration/http.js";
import { prepareNativeConnectorActivation } from "../configuration/native-activation.js";
import { digest as configurationDigest } from "../configuration/validation.js";
import { seedSampleSession } from "../sample-session/index.js";
import {
  createPlatformServices,
  initializePlatformServices,
  type ApiServerDependencies,
} from "../bootstrap/platform.js";

export { aggregateToolText } from "../artifacts/index.js";
export { waitForPermissionDecision } from "../permissions/index.js";
export { prepareSubagentHandoff, MAX_SUBAGENT_HANDOFF_FILE_BYTES, MAX_SUBAGENT_HANDOFF_TOTAL_BYTES } from "../subagents/index.js";
export { loadServerConfig, type ServerConfig } from "../bootstrap/config.js";
export * from "../runs/index.js";

export type { ApiServerDependencies } from "../bootstrap/platform.js";

interface ApiServerLifecycle {
  close(): Promise<void>;
}

const HTTP_CONNECTION_DRAIN_TIMEOUT_MS = 1_000;
const apiServerLifecycles = new WeakMap<Server, ApiServerLifecycle>();

function closeHttpServer(server: Server): Promise<void> {
  return new Promise<void>((resolveClose, rejectClose) => {
    const drainTimeout = setTimeout(() => {
      apiLog.warn("http_connection_drain_timed_out", {
        timeoutMs: HTTP_CONNECTION_DRAIN_TIMEOUT_MS,
      });
      server.closeAllConnections();
    }, HTTP_CONNECTION_DRAIN_TIMEOUT_MS);
    server.close((error) => {
      clearTimeout(drainTimeout);
      if (error) rejectClose(error);
      else resolveClose();
    });
  });
}

/**
 * [W34-①] Routes whose handlers read or write encrypted credentials
 * (model tokens, provider keys, proxy URLs, memory-graph password, remote
 * host credentials, runtime subagent keys). The dispatcher resolves the
 * DPAPI model-secret key before these routes run, so the synchronous
 * decrypt/encrypt helpers never see an unresolved key. Conservative on
 * purpose: a route that only *lists* hosts or models is included when its
 * handler touches `getModelApiToken`/`remoteHostSecret`-style reads — an
 * extra route here costs nothing (the key resolution is memoized), a
 * missing one costs a 500.
 *
 * [F5] `/api/sessions` joins the list: the session-scoped synchronous
 * credential readers — configuration-requests' `model.select` verify and
 * `prepareNativeConnectorActivation` (`configuration/domain-adapters.ts`,
 * `configuration/native-activation.ts`), idea-tree research start
 * (`idea-tree/research.ts`), evolve draft, run start — all read
 * `getModelApiToken` and none matched a prefix. One prefix covers them
 * all; the per-reader `ensureSecretKey()` calls stay as belt-and-braces.
 * Consequence, stated rather than discovered: with an unreadable key,
 * session-scoped requests answer the forwarded `MODEL_SECRET_KEY_UNREADABLE`
 * diagnosis instead of a generic 500 — that is what the guard is for.
 *
 * The breadth carries a first-request cost, stated because it is a
 * boot-latency trade, not only a routing detail: the first request under
 * this prefix pays the one-time key resolution (the DPAPI unwrap, ~0.4s
 * bare / 2-5s inside the startup contention window on Windows) even when
 * the request itself reads no credential — a plain session list right
 * after boot can be the payer. It is memoized for the process lifetime,
 * and the ready+10s background prewarm usually wins the race, so the
 * interactive price is paid at most once; the alternative — enumerating
 * per-reader subroutes — is exactly the shape that let five readers drift
 * outside the list before F5.
 */
const SECRET_SURFACE_PATH_PREFIXES = [
  "/api/sessions",
  "/api/models",
  "/api/providers",
  "/api/settings",
  "/api/proxy",
  "/api/web",
  "/api/memory",
  "/api/remote-hosts",
  "/api/runners",
] as const;
const SECRET_SURFACE_SUBSTRING = "/runtime-input"; // configureCodex / configureRuntime POSTs match /api/sessions/:id/runtime-input/:kind

function secretSurfaceRoute(pathname: string): boolean {
  if (pathname.includes(SECRET_SURFACE_SUBSTRING)) return true;
  return SECRET_SURFACE_PATH_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

export function closeApiServer(server: Server): Promise<void> {
  const lifecycle = apiServerLifecycles.get(server);
  if (!lifecycle) {
    if (!server.listening) return Promise.resolve();
    return closeHttpServer(server);
  }
  return lifecycle.close();
}

function usageAnalyticsFilters(url: URL) {
  return {
    ...(url.searchParams.get("from") ? { from: url.searchParams.get("from")! } : {}),
    ...(url.searchParams.get("modelProfileId") ? { modelProfileId: url.searchParams.get("modelProfileId")! } : {}),
    ...(url.searchParams.get("projectId") ? { projectId: url.searchParams.get("projectId")! } : {}),
    ...(url.searchParams.get("timeZone") ? { timeZone: url.searchParams.get("timeZone")! } : {}),
    ...(url.searchParams.get("to") ? { to: url.searchParams.get("to")! } : {}),
  };
}

function usageDisplayCurrency(url: URL): "CNY" | "USD" | undefined {
  const value = url.searchParams.get("displayCurrency");
  return value === "CNY" || value === "USD" ? value : undefined;
}

function readEnvironmentPackages(body: unknown): string[] {
  if (typeof body !== "object" || body === null || Array.isArray(body)
    || !Array.isArray((body as { packages?: unknown }).packages)
    || (body as { packages: unknown[] }).packages.some((value) => typeof value !== "string")) {
    throw new ApiStatusError(400, "packages must be an array of strings");
  }
  return (body as { packages: string[] }).packages;
}

function extractReplacementModelId(body: unknown): string | null | undefined {
  if (body === undefined) return undefined;
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new ApiStatusError(400, "Deletion options must be an object");
  if (!("replacementModelId" in body)) return undefined;
  if (body.replacementModelId === null) return null;
  if (typeof body.replacementModelId === "string") return body.replacementModelId;
  if (body.replacementModelId === undefined) return undefined;
  throw new ApiStatusError(400, "replacementModelId must be a string or null");
}

/**
 * The Specialist routes forward plain `Error`s from the store, and the store's
 * wording is the message the settings pane shows. Only the store's own
 * rejections may be answered as client errors; anything else raised in these
 * handlers is an internal fault and must read 500. Exported for the route test.
 */
export function specialistErrorStatus(error: unknown): 400 | 404 | undefined {
  if (!(error instanceof Error)) return undefined;
  const match = SPECIALIST_REJECTIONS.find(([wording]) =>
    typeof wording === "string" ? error.message === wording : wording.test(error.message));
  return match?.[1];
}

/**
 * One entry per rejection `services/api/src/store.ts` raises for these routes,
 * by its exact wording. A wording the store does not raise is not client input:
 * `isKnownClientInputError` matches any message containing "must" or "cannot",
 * which would relabel an internal fault as 400 and hide it from the log.
 */
const SPECIALIST_REJECTIONS: ReadonlyArray<readonly [string | RegExp, 400 | 404]> = [
  ["Specialist not found", 404],
  ["Specialist name is required", 400],
  ["Specialist description is required", 400],
  ["Specialist description must be 1-500 characters", 400],
  ["Specialist instructions must be 1-20000 characters", 400],
  ["Specialist prompt examples must contain at most 10 nonempty strings of 1-1000 characters", 400],
  ["Specialist allowedTools must contain at most 128 exact tool names", 400],
  ["Specialist allowedTools requires native runtime", 400],
  ["Specialist name already exists", 400],
  [/^Specialist (?:skills|connectors) are unavailable: /, 400],
  ["Built-in specialists are read-only; only their enabled flag can be toggled", 400],
  ["Built-in specialists cannot be deleted", 400],
  ["Specialist is referenced by a Session or subagent and cannot be deleted", 400],
  ["enabled must be a boolean", 400],
];

/**
 * Answer one Specialist route, keeping the store's message and its status.
 *
 * A rejection the store did not raise is a fault. It is answered here rather
 * than rethrown, because the catch-all judges an unknown `Error` by its
 * wording: a failed `saveCatalog()` surfaces `node:sqlite`'s
 * `cannot start a transaction within a transaction` (with
 * `code: "ERR_SQLITE_ERROR"`), which would answer 400 with its raw text. Only
 * the two typed errors and the one coded store rejection the catch-all maps
 * without reading the message go through it.
 */
async function answerSpecialistRoute<T>(
  response: ServerResponse,
  request: IncomingMessage,
  path: string,
  status: number,
  work: () => Promise<T>,
): Promise<void> {
  try {
    sendJson(response, status, await work());
  } catch (error) {
    const errorStatus = specialistErrorStatus(error);
    if (errorStatus !== undefined) {
      sendError(response, errorStatus, error instanceof Error ? error.message : "Specialist request failed");
      return;
    }
    if (error instanceof ApiStatusError || error instanceof SessionStoreHttpError
      || (error as { code?: unknown } | null)?.code === "SPECIALIST_RUNTIME_INVALID") {
      throw error;
    }
    apiLog.error("unclassified_specialist_request_error", {
      errorMessage: shortErrorMessage(error),
      method: request.method ?? "UNKNOWN",
      path,
      status: 500,
    });
    sendError(response, 500, "Internal server error");
  }
}

/**
 * Import one catalog skill package into JiuwenSwarm and answer the name it lists
 * it under. The single-skill and the bulk route share this so both persist the
 * same first use.
 */
function localHistoryEvidence(store: SessionStore, sessionId: string): LocalEvidence {
  const versionIds = new Set<string>();
  const hashes = new Map<string, string>();
  for (const artifact of store.listArtifacts(sessionId)) {
    if (artifact.deletedAt) continue;
    for (const version of store.listArtifactVersions(sessionId, artifact.id)) {
      versionIds.add(version.id);
      hashes.set(version.id, version.content.hash);
    }
  }
  return { versionIds, hashes };
}

async function importJiuwenSwarmSkill(config: JiuwenSwarmAgentConfig, snapshot: RuntimeSkillSnapshot): Promise<string> {
  const tempRoot = join(tmpdir(), randomUUID());
  const packagesRoot = join(tempRoot, "packages");
  try {
    await prepareSkillSandbox(packagesRoot, join(tempRoot, "workspace"), [snapshot]);
    const imported = await importSkillsToJiuwenSwarm(config, [{ hash: snapshot.hash, id: snapshot.id }], packagesRoot);
    const name = imported.get(snapshot.id);
    if (!name) throw new Error("JiuwenSwarm did not import the skill");
    return name;
  } finally {
    await rm(tempRoot, { force: true, recursive: true });
  }
}

/**
 * The skill names the adapter accepts as one URL path segment.
 *
 * JiuwenSwarm's own `_validate_skill_name` is wider (letters of any script,
 * digits, dots, dashes, underscores and spaces) because a skill name is its
 * library directory; the adapter's management route is narrower and answers
 * anything else with HTTP 400. Kept beside `switchJiuwenSwarmSkills` because it
 * is a per-target refusal there, not a rejection of the request.
 */
const JIUWENSWARM_SWITCHABLE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Apply one on/off state to every target of a bulk switch.
 *
 * Answers one result per target, in request order, instead of one HTTP status
 * for the page: a bulk action over a list must not let a single refused skill
 * hide the ones that were switched. A target that brings its own `name` is
 * switched without any lookup, which is every row a page already lists; only a
 * `skillId` JiuwenSwarm does not have yet costs the one skills listing (shared
 * by all such targets) and, for an enable, an import. A disable of a skill that
 * was never installed is already the requested state (`skills-by-id` says the
 * same), so it is not imported just to be switched off.
 *
 * A name is checked for the form the adapter can address as one path segment
 * before it is sent, but that refusal is the row's own `ok: false`: JiuwenSwarm
 * names a skill after its library directory and accepts letters of any script
 * and spaces, so a listing can carry a name this route cannot switch without
 * every other row in the same page failing too.
 */
async function switchJiuwenSwarmSkills(options: {
  bundledSkillIds: readonly string[];
  config: JiuwenSwarmAgentConfig;
  resolveSkill: (id: string) => RuntimeSkillSnapshot;
  targets: readonly JiuwenSwarmSkillSwitchTarget[];
  enabled: boolean;
}): Promise<JiuwenSwarmSkillSwitchResult[]> {
  const { bundledSkillIds, config, enabled, resolveSkill, targets } = options;
  const results: JiuwenSwarmSkillSwitchResult[] = targets.map((target) => ({
    ...(target.name === undefined ? {} : { name: target.name }),
    ...(target.skillId === undefined ? {} : { skillId: target.skillId }),
    ok: true,
  }));
  let installed: Promise<JiuwenSwarmSkill[]> | undefined;
  const installedOnce = (): Promise<JiuwenSwarmSkill[]> => (installed ??= listJiuwenSwarmSkills(config));
  const toSwitch: Array<{ index: number; name: string }> = [];
  for (const [index, target] of targets.entries()) {
    try {
      if (target.name !== undefined && !JIUWENSWARM_SWITCHABLE_NAME.test(target.name)) {
        throw new Error("not a skill name");
      }
      const name = target.name
        ?? (await installedOnce()).find((skill) => skill.skillId === target.skillId)?.name;
      if (name !== undefined) {
        toSwitch.push({ index, name });
        continue;
      }
      if (!enabled && !bundledSkillIds.some((id) => id === target.skillId)) continue;
      toSwitch.push({ index, name: await importJiuwenSwarmSkill(config, resolveSkill(target.skillId!)) });
    } catch (error) {
      results[index] = { ...results[index]!, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  const switched = await setJiuwenSwarmSkillsEnabled(config, toSwitch.map(({ name }) => name), enabled);
  for (const [position, outcome] of switched.entries()) {
    const index = toSwitch[position]!.index;
    results[index] = outcome.error === undefined
      ? { ...results[index]!, ok: true }
      : { ...results[index]!, ok: false, error: outcome.error };
  }
  return results;
}

/** The only graph labels a person may delete one record of from the desktop
 *  citation card. Evidence is a declaration with no shared identity; Artifact
 *  version lineage and SourceFile/DbRecord citation inputs stay immutable.
 *  Keep this list in step with the sidecar's DELETABLE_NODE_TYPE_KEYS. */
const DELETABLE_MEMORY_NODE_TYPES = new Set<string>(["Evidence"]);

/** A startup component that never became available. Routes must report this as
 *  a service fault (503), not as the code of the validation that stopped the
 *  component: the caller did not send the file that failed to parse. */
class StartupUnavailableError extends Error {
  readonly code = "STARTUP_UNAVAILABLE";

  constructor(readonly reason: unknown) {
    super(reason instanceof Error ? reason.message : "Service initialization failed", { cause: reason });
    this.name = "StartupUnavailableError";
  }
}

function scheduleTimingFromBody(body: Record<string, unknown>): ScheduleTimingInput | undefined {
  if (body.timing !== undefined) {
    const timing = body.timing;
    if (!timing || typeof timing !== "object" || Array.isArray(timing)) {
      throw new ScheduleError("SCHEDULE_INVALID_TIMING", "timing must be an object with kind and its fields");
    }
    return timing as ScheduleTimingInput;
  }
  const selected = [
    body.rrule !== undefined,
    body.cron !== undefined,
    body.every_seconds !== undefined,
    body.after_seconds !== undefined,
  ].filter(Boolean).length;
  if (selected === 0) return undefined;
  if (selected > 1) throw new ScheduleError("SCHEDULE_INVALID_TIMING", "Provide exactly one of rrule, cron, every_seconds or after_seconds");
  if (body.rrule !== undefined) {
    return { kind: "rrule", rrule: body.rrule as string, ...(body.timezone !== undefined ? { timezone: body.timezone as string } : {}) };
  }
  if (body.cron !== undefined) {
    return { kind: "cron", expression: body.cron as string, timezone: body.timezone as string };
  }
  if (body.every_seconds !== undefined) return { kind: "every", seconds: body.every_seconds as number };
  return { kind: "after", seconds: body.after_seconds as number };
}

function scheduleQuery(raw: URLSearchParams): { active?: boolean; limit: number; offset: number } {
  const activeParam = raw.get("active");
  let active: boolean | undefined;
  if (activeParam !== null) {
    if (activeParam === "true" || activeParam === "1") active = true;
    else if (activeParam === "false" || activeParam === "0") active = false;
    else throw new ScheduleError("SCHEDULE_INVALID_INPUT", "active must be true or false");
  }
  const limit = raw.get("limit") === null ? 50 : Number(raw.get("limit"));
  const offset = raw.get("offset") === null ? 0 : Number(raw.get("offset"));
  return { ...(active === undefined ? {} : { active }), limit, offset };
}

function scheduleErrorAnswer(response: import("node:http").ServerResponse, error: unknown): boolean {
  if (!(error instanceof ScheduleError)) return false;
  sendError(response, error.status, error.message, error.code);
  return true;
}

export function createApiServer(config = loadServerConfig(), dependencies: ApiServerDependencies = {}): Server {
  const agentExecutor = configuredAgentExecutor(process.env, { dataDir: config.dataDir, repositoryRoot }).name;
  // The connection may come from the settings file the desktop writes. A
  // malformed file is reported through health instead of thrown: the API must
  // start so the guide can explain what to fix (#2173).
  const startupHyperbotConnection = agentExecutor === "hyperbot"
    ? resolveHyperbotConnection({ dataDir: config.dataDir, repositoryRoot })
    : undefined;
  const hyperbot = agentExecutor === "hyperbot" && !startupHyperbotConnection?.error
    ? hyperbotConfigFromEnv(startupHyperbotConnection?.env)
    : undefined;
  // Hyperbot selected but its connection settings are absent: the service still
  // starts (health 200, so the shell reaches AGENT-READY); runs fail later.
  const hyperbotUnconfigured = agentExecutor === "hyperbot" && !hyperbot;
  // The bundled Skill packages are read once from this root. Tests point it at
  // a temporary tree so a malformed built-in can be reproduced without editing
  // the checkout; production keeps the checkout it is running from.
  const bundledSkillsRoot = dependencies.repositoryRoot ?? repositoryRoot;
  const platform = createPlatformServices(config, bundledSkillsRoot, dependencies);
  const measurePackageCapacity = dependencies.measureResearchPackageCapacity ?? measureResearchPackageCapacity;
  const {
    artifactManager,
    evolutionStore,
    evolveAvailability,
    evolveCandidates,
    evolveOrchestrator,
    evolveRunTokens,
    evolveRuntimeFactory,
    ideaResearch,
    ideaTreeAuthorities,
    ideaTreeRepository,
    mcpBroker,
    mcpCatalog,
    mcpGateway,
    mcpRegistry,
    caseIndex,
    semanticRecall,
    caseRecallAugmenter,
    historyMappings,
    historyAdapters,
    memoryGraphClient,
    memoryGraphEnabled,
    memoryGraphSink,
    paperService,
    permissionDecisions,
    provenanceRecorder,
    remoteCompute,
    runnerClient,
    skillCatalog,
    store,
    webBroker,
  } = platform;
  /** How much room a package operation has. The test seam lets a case report a
   *  short volume without filling one; production measures `dataDir`'s. */
  const skillLibraryCatalog = new SkillLibraryCatalog(config.dataDir);
  /** The Skill marketplace reads the hub and keeps the last good catalog under
   *  the data directory. Its proxy policy is read per request, like every other
   *  outbound caller's, so a setting changed in between applies to the next one. */
  const skillHubBaseUrl = config.skillHubBaseUrl ?? "";
  const skillMarketplace = new SkillMarketplace({
    baseUrl: skillHubBaseUrl,
    cachePath: resolve(config.dataDir, "skill-marketplace", "catalog.json"),
    client: new SkillHubClient({ baseUrl: skillHubBaseUrl, resolveProxy: () => store.resolveProxy() }),
    installedSkills: () => skillCatalog.list(),
    installPackage: async (bytes, options) => {
      const { detail, status } = await skillCatalog.installPackage(bytes, options);
      return { skill: detail, status };
    },
  });
  const modelConnectivityTests = new ModelConnectivityTestCoordinator();
  /** Availability plus the isolation a run would actually get.
   *
   *  The desktop needs the backend before it draws the create dialog, not at
   *  the first refused run: on Windows the dialog has to collect the
   *  no-isolation confirmation exactly when the backend is `direct`, and
   *  hiding that until after a scorecard has been designed wastes the whole
   *  design pass. A probe that fails answers `null`, which only ever reads as
   *  "no backend". */
  const evolveStatusPayload = async (initialize = false) => ({
    ...await evolveAvailability.refresh(initialize),
    sandbox: await evolveOrchestrator.sandboxCapability()
      .then((capability) => capability.backend)
      .catch(() => null),
  });
  const conversationalConfiguration = () => {
    store.setConfigurationMcpProxySource(() => {
      const services = new Map<string, { id: string; names: string[]; connectorIds: string[] }>();
      for (const manifest of mcpRegistry.listManifests()) {
        const id = manifest.transport.mcpServerId;
        const service = services.get(id) ?? { id, names: [], connectorIds: [] };
        service.names.push(manifest.displayName); service.connectorIds.push(manifest.id); services.set(id, service);
      }
      return [...services.values()].map(service => ({ id: service.id, name: service.names.sort().join(", "), connectorIds: service.connectorIds.sort() }));
    });
    store.setConfigurationConnectorRevisionSource((ids?: readonly string[]) => {
      const selected = mcpRegistry.listManifests().filter(manifest => !ids || ids.includes(manifest.id));
      const servers = new Set(selected.map(manifest => manifest.transport.mcpServerId));
      const selectedTools = new Map<string, Set<string>>();
      for (const manifest of selected) {
        const names = selectedTools.get(manifest.transport.mcpServerId) ?? new Set<string>();
        for (const tool of Object.values(manifest.tools)) names.add(tool.mcpToolName ?? tool.id);
        selectedTools.set(manifest.transport.mcpServerId, names);
      }
      return configurationDigest({
      transportRevision: platform.customMcpServers.configurationRevision(ids ? [...servers] : undefined),
      manifests: selected.map(manifest => ({ id: manifest.id, version: manifest.version,
        schemaVersion: manifest.schemaVersion, transport: manifest.transport, tools: manifest.tools,
        governance: manifest.governance, prompt: manifest.prompt })).sort((a, b) => a.id.localeCompare(b.id)),
      tools: mcpCatalog.getCatalog()?.servers.filter(server => servers.has(server.id)).map(server => ({ id: server.id,
        tools: server.tools.filter(tool => selectedTools.get(server.id)?.has(tool.name)).sort((a, b) => a.name.localeCompare(b.name)) })).sort((a, b) => a.id.localeCompare(b.id)) ?? [],
    });
    });
    const swarmConfig = agentExecutor === "jiuwenswarm" ? jiuwenSwarmConfigFromEnv() : undefined;
    return configurationFramework(store, {
    executor: agentExecutor,
    nativeExecutor: agentExecutor === "native",
    webBackend: jiuwenSwarmWebBackend(swarmConfig),
    mcpMetadata: platform.customMcpServers,
    mcpTimeout: platform.customMcpServers,
    mcpHeaderRemoval: platform.customMcpServers,
    mcpEnvironmentRemoval: platform.customMcpServers,
    mcpHeaderCredential: platform.customMcpServers,
    mcpAvailability: platform.customMcpServers,
    mcpDeletion: platform.customMcpServers,
    liveToolWait: agentExecutor === "jiuwenswarm" || Boolean(hyperbot?.toolCatalog),
    connectors: () => mcpRegistry.listManifests().map(manifest => {
      const status = mcpCatalog.getStatus(manifest.id);
      return { id: manifest.id, name: mcpConnectorManifest(manifest).displayName ?? manifest.id,
        ready: status.status === "ready", readiness: status.status,
        readinessReason: configurationConnectorReadinessReason(status), sameRunSupported: manifest.id !== "web" };
    }),
    connector: (sessionId, connectorId) => {
      const manifest = mcpRegistry.listManifests().find(item => item.id === connectorId);
      if (!manifest && connectorId !== "web") return undefined;
      const settings = store.getSessionSettings(sessionId).effective;
      return { name: manifest ? mcpConnectorManifest(manifest).displayName ?? connectorId : "Web",
        ready: (connectorId === "web" || mcpCatalog.getStatus(connectorId).status === "ready")
          && filterEnabledMcpSources([connectorId], settings.plugins).includes(connectorId) };
    },
    activate: (record, receipt) => prepareNativeConnectorActivation({ store, record, receipt, registry: mcpRegistry, catalog: mcpCatalog }),
    resume: async (sessionId, requestId) => {
      if (agentExecutor !== "native") throw new Error("This executor resumes configuration through its live tool call");
      const continuation = await ensureConfigurationContinuation(store, sessionId, requestId);
      if (continuation?.status === "queued") scheduleSessionRuns(
        store, runnerClient, provenanceRecorder, mcpBroker, webBroker, mcpRegistry, mcpCatalog,
        artifactManager, paperService, remoteCompute, skillCatalog, skillLibraryCatalog,
        ideaTreeAuthorities, ideaTreeRepository(sessionId), memoryGraphSink, sessionId,
        config, memoryGraphClient, evolveRuntimeFactory,
      );
      return continuation;
    },
    });
  };
  const researchPackageProvider = researchPackagePlugin.create().contribution.provider;

  /** Best-effort kernel teardown for a Session that loses its persistent state.
   *
   *  The runner is the only owner of the kernel directory, so an unreachable
   *  `/health` means "unknown", never "no kernels": probing first turned an
   *  unreachable runner into a silently skipped teardown while the route still
   *  answered 200 (#1405). The request is therefore sent unconditionally —
   *  `teardownKernels` is idempotent per Session — and a failure is recorded
   *  with the same shape as `sandbox_network_teardown_failed`, leaving the
   *  caller free to decide how the request answers. `undefined` means the count
   *  is unknown, never that nothing was torn down. */
  const teardownSessionKernels = async (
    sessionId: string,
    reason: string,
    signal?: AbortSignal,
  ): Promise<{ count: number; reason: string } | undefined> => {
    try {
      return await runnerClient.teardownKernels(sessionId, reason, signal);
    } catch (error) {
      runLog.warn("session_kernel_teardown_failed", {
        errorMessage: shortErrorMessage(error),
        sessionId,
      });
      return undefined;
    }
  };

  // A Reviewer write failure must never keep a Session undeletable. Log it and
  // retry with backoff while the Session still exists; once the Session's
  // records are gone, only this process's timer/worker state can remain, which
  // `discardSession` drops.
  const cancelReviewerAuditForDeletion = async (sessionId: string): Promise<void> => {
    try {
      await reviewerAuditCoordinator.cancelSession(sessionId);
      return;
    } catch (error) {
      apiLog.warn("session_delete_side_cleanup_failed", {
        step: "reviewer_audit_cancel", sessionId, errorMessage: shortErrorMessage(error),
      });
    }
    const retryDelaysMs = [200, 500, 1_000];
    const attempt = (index: number): void => {
      const timer = setTimeout(() => {
        void (async () => {
          if (!store.getSession(sessionId)) {
            reviewerAuditCoordinator.discardSession(sessionId);
            apiLog.info("session_delete_side_cleanup_retry_settled", {
              step: "reviewer_audit_cancel", sessionId, attempt: index + 1, outcome: "session_removed",
            });
            return;
          }
          try {
            await reviewerAuditCoordinator.cancelSession(sessionId);
            apiLog.info("session_delete_side_cleanup_retry_settled", {
              step: "reviewer_audit_cancel", sessionId, attempt: index + 1, outcome: "cancelled",
            });
          } catch (error) {
            apiLog.warn("session_delete_side_cleanup_retry_failed", {
              step: "reviewer_audit_cancel", sessionId, attempt: index + 1, errorMessage: shortErrorMessage(error),
            });
            if (index + 1 < retryDelaysMs.length) attempt(index + 1);
            else reviewerAuditCoordinator.discardSession(sessionId);
          }
        })();
      }, retryDelaysMs[index]!);
      timer.unref();
    };
    attempt(0);
  };

  const sessionHasResearchHistory = async (sessionId: string): Promise<boolean> => {
    // A session is importable only while it is truly unused. Keep this check
    // broader than the visible transcript: background runs, artifact planning,
    // provenance, reviews, evidence, remote work and other persisted records
    // also make importing into the session unsafe because import may restore
    // data from a different research history.
    const [messages, runs] = await Promise.all([
      store.readMessages(sessionId),
      store.listSessionRuns(sessionId),
    ]);
    // Most refreshes concern an existing conversation. Its transcript or runs
    // already rule out import; avoid scanning the workspace and every other
    // history collection again while the Agent is using them.
    if (messages.length || runs.length) return true;
    const [
      workspaceFiles,
      artifacts,
      artifactOutputs,
      artifactDerivations,
      artifactPlans,
      artifactJobs,
      artifactExtractionJobs,
      promptManifests,
      artifactReviews,
      reviews,
      reviewerAuditTasks,
      reviewFeedback,
      mcpInvocations,
      paperAcquisitions,
      paperVisionRuns,
      claims,
      evidenceLinks,
      evidenceItems,
      subagents,
      remoteJobs,
      remoteWorkspaceSyncs,
      executionRuns,
    ] = await Promise.all([
      listWorkspaceFiles(store, sessionId),
      Promise.resolve(store.listArtifacts(sessionId)),
      store.listSessionArtifactOutputs(sessionId),
      store.listArtifactDerivations(sessionId),
      store.listArtifactPlans(sessionId),
      store.listArtifactJobs(sessionId),
      store.listArtifactExtractionJobs(sessionId),
      store.listPromptManifests(sessionId),
      store.listArtifactReviews(sessionId),
      store.listReviews(sessionId),
      store.listReviewerAuditTasks(sessionId),
      store.listReviewFeedback(sessionId),
      store.listMcpInvocations(sessionId),
      store.listPaperAcquisitions(sessionId),
      store.listPaperVisionRuns(sessionId),
      store.listClaims(sessionId),
      store.listEvidenceLinks(sessionId),
      store.listEvidenceItems(sessionId),
      Promise.resolve(store.listSubagents(sessionId)),
      Promise.resolve(store.listRemoteJobs(sessionId)),
      store.listRemoteWorkspaceSyncs(sessionId),
      store.listExecutionRuns(sessionId),
    ]);
    return [
      workspaceFiles,
      artifacts,
      artifactOutputs,
      artifactDerivations,
      artifactPlans,
      artifactJobs,
      artifactExtractionJobs,
      promptManifests,
      artifactReviews,
      reviews,
      reviewerAuditTasks,
      reviewFeedback,
      mcpInvocations,
      paperAcquisitions,
      paperVisionRuns,
      claims,
      evidenceLinks,
      evidenceItems,
      subagents,
      remoteJobs,
      remoteWorkspaceSyncs,
      executionRuns,
    ].some((items) => items.length > 0);
  };

  const { buildResearchPackageInput, exportPreviews, packageExports, previewResearchPackage, persistImportedResearchPackage, startContinuation, startConversationBranch, getContinuation, recoverContinuations } = createResearchSnapshots(platform, sessionHasResearchHistory);
  store.addMoveListener(({ fromProjectId, sessionId }) => {
    exportPreviews.cancel(fromProjectId, sessionId);
  });
  const reviewerAuditCoordinator = new ReviewerAuditCoordinator(store, {
    run: async (task, signal) => {
      const session = store.getSession(task.sessionId);
      if (!session) throw new Error("Session not found");
      const sourceRun = task.sourceRunId ? await store.getSessionRun(task.sessionId, task.sourceRunId) : undefined;
      if (task.sourceRunId && !sourceRun) throw new Error("The source Run is no longer available");
      if (!store.getReviewerSpecialistSettings().enabled) return { skipped: true, skipReason: "specialist_disabled" };
      const versions = task.artifactVersionIds
        .map((versionId) => store.getArtifactVersion(task.sessionId, versionId))
        .filter((version): version is NonNullable<typeof version> => {
          const artifact = version ? store.getArtifact(task.sessionId, version.artifactId) : undefined;
          return Boolean(version && artifact && version.sessionId === task.sessionId
            && isReviewerReportCandidate(artifact, version));
        });
      // An automatic task may outlive a superseded/deleted Artifact. It is a
      // normal race in an asynchronous workspace, not a Reviewer failure.
      if (!versions.length && task.origin === "artifact_registered") return { skipped: true };
      if (!versions.length) throw new Error("No report artifacts to review");
      const runnableTask = { ...task, artifactVersionIds: versions.map((version) => version.id) };
      let semanticReview: ReturnType<typeof createReviewAgentOptions> | undefined;
      if (task.reviewLevel === "deep") {
        const runtimeSettings = sourceRun?.settingsSnapshot ?? store.resolveRuntimeSettings(task.sessionId).effective;
        // Reviewer Specialist is an internal quality role of this Session,
        // not a separately configured Agent. Deep review therefore reuses
        // the Session's effective main-Agent model and credentials.
        const selectedModel = store.getModel(runtimeSettings.modelId);
        const apiToken = selectedModel ? store.getModelApiToken(selectedModel.id) : undefined;
        if (!selectedModel || !apiToken) throw new Error("The Session main Agent model is unavailable");
        const permission = {
          getEpoch: () => store.getSessionPermissionEpoch(task.sessionId)!,
          requirePrivilege: async (privilege: {
            action: "code" | "connector" | "host";
            description?: PermissionDescription;
            executionId?: string;
            resource: string;
            signal?: AbortSignal;
            summary: string;
            toolCallId?: string;
          }) => {
            const check = await store.requestPermission(task.sessionId, privilege.action, privilege.resource, privilege.summary, {
              ...(privilege.description ? { description: privilege.description } : {}),
              ...(privilege.executionId ? { executionId: privilege.executionId } : {}),
              ...(privilege.toolCallId ? { toolCallId: privilege.toolCallId } : {}),
            });
            if (!check.allowed) throw new Error("Reviewer connector access requires an existing permission grant");
            return check.authorization;
          },
        };
        const reviewerSkills = runtimeSettings.plugins?.skill?.enabled === false ? [] : skillCatalog.resolve(["citation-reviewer", "computation-reviewer", "literature-searcher"]);
        const reviewerConnectorIds = filterEnabledMcpSources(runtimeSettings.enabledConnectorIds, runtimeSettings.plugins);
        const reviewerWorkspace: CreditBackedWorkspaceOptions = {
          pluginSettings: structuredClone(runtimeSettings.plugins),
          config: {
            apiToken,
            apiProtocol: selectedModel.apiProtocol,
            apiVariant: selectedModel.apiVariant,
            baseUrl: selectedModel.baseUrl,
            dataDir: store.dataDir,
            model: selectedModel.model,
            proxy: resolveProxyForUrl(store.resolveProxy(selectedModel.proxyPolicy), selectedModel.baseUrl),
            // The review's own effort when one is set; otherwise the profile's
            // thinking, as before the setting existed.
            ...(roleThinking(selectedModel, store.listProviders(), runtimeSettings.reviewThinkingEffort)
              ?? { thinkingEffort: selectedModel.thinkingEffort, thinkingMode: selectedModel.thinkingMode }),
          },
          // The credits model authenticates with the account access token, which
          // the desktop rotates on a timer. Read it when each review subagent
          // starts so a long deep review does not fail on its first token.
          resolveModelToken: () => store.getModelApiToken(selectedModel.id),
          ...(store.isManagedCreditsModel(selectedModel.id) ? {} : { modelTokenRenewalWaitMs: 0 }),
          enabledConnectorIds: reviewerConnectorIds,
          disabledMcpSources: mcpCatalog.disabledSources(reviewerConnectorIds),
          executePython: async () => { throw new Error("Reviewer Specialist cannot execute code"); },
          executeShell: async () => { throw new Error("Reviewer Specialist cannot execute code"); },
          ...createMcpWorkspaceTools({
            artifactManager, broker: mcpBroker, catalog: mcpCatalog,
            enabledSourceIds: reviewerConnectorIds,
            emitPermissionRequest: () => undefined, paperService, pauseExternalWait: () => () => undefined,
            permission, projectId: session.projectId, registry: mcpRegistry, sessionId: task.sessionId, store,
            suppressMemoryGraphMirror: true, turnId: task.toolCallId,
          }),
          ...(reviewerConnectorIds.includes("web") ? createWebWorkspaceTools({
            broker: webBroker,
            context: { forceRefresh: false, projectId: session.projectId, sessionId: task.sessionId, turnId: task.toolCallId },
            permission,
          }) : {}),
          approvalMode: session.approvalMode,
          skills: reviewerSkills,
          workspaceRoot: store.workspacePath(task.sessionId),
        };
        semanticReview = createReviewAgentOptions({
          modelIdentity: `${selectedModel.id}:${selectedModel.model}`,
          runIdleTimeoutMs: config.gatewayIdleTimeoutMs,
          skills: reviewerSkills,
          workspace: reviewerWorkspace,
        });
        // Paper Reader may already have produced a permitted, immutable
        // full-text/table extraction. Attach it as an additional Reviewer-only
        // source; this does not download, parse, or write anything.
        const publicProbe = semanticReview.probeCitation;
        const paperEvidence = new ReviewerPaperEvidenceGateway(store);
        const computationEvidence = new ReviewerComputationEvidenceGateway(store, provenanceRecorder.cas);
        semanticReview = {
          ...semanticReview,
          probeComputation: (claim, probeSignal) => {
            if (probeSignal?.aborted) throw new DOMException("Review cancelled", "AbortError");
            return computationEvidence.resolve(task.sessionId, claim);
          },
          probeCitation: async (request, probeSignal) => {
            const materials = request.citation
              ? await paperEvidence.resolveCitation(request.sessionId, request.citation)
              : [];
            // A matching acquisition already proves the source identity through
            // its recorded identifier. Prefer it to a new external lookup:
            // Deep must remain useful when a Connector is unavailable.
            if (materials.length) return {
              materials,
              sourceId: request.citation?.key,
              sourceType: "paper_metadata" as const,
              status: "available" as const,
            };
            const publicSource = publicProbe
              ? await publicProbe(request, probeSignal)
              : { status: "unavailable" as const, message: "No governed literature source is configured." };
            return publicSource;
          },
        };
      }
      try {
        // `task.toolCallId` is a synthetic `automatic-review:<taskId>` /
        // `manual-review:<messageId>` label, never a run id. Both audit paths take
        // the reviewed run from the Artifact versions; without it the delivery gate
        // could never match a subagent's Brief and would silently pass. Each report
        // is judged against the run that produced it, because a merged batch may
        // hold versions from several runs.
        const result = await runReviewerCheckpoint({
          ...reviewCheckpointInput(store, runnableTask),
          cas: provenanceRecorder.cas,
          reason: task.origin === "manual" ? "Manual Reviewer Specialist request" : "Automatic Artifact evidence audit",
          reviewLevel: task.reviewLevel,
          sessionId: task.sessionId,
          signal,
          store,
          toolCallId: task.toolCallId,
          ...(memoryGraphEnabled() ? {
            traceEvidenceReference: createEvidenceReferenceTracer(memoryGraphClient, task.sessionId, memoryGraphEnabled),
            traceArtifactProvenance: async (reference, traceSignal) => {
              if (traceSignal?.aborted) throw new DOMException("Review cancelled", "AbortError");
              return memoryGraphClient.traceProvenance({ nodeId: reference.artifactId }, task.sessionId);
            },
          } : {}),
          onProgress: async (progress) => {
            await store.updateReviewerCheckpointProgress(task.sessionId, task.checkpointMessageId, progress);
          },
          onArtifactCompleted: async (completedReviews) => {
            await store.updateReviewerCheckpointMessage(task.sessionId, task.checkpointMessageId, {
              content: reviewerCheckpointPromptContent(completedReviews, undefined, true), status: "running",
            });
          },
          ...(semanticReview ? { semanticReview } : {}),
        });
        if (task.origin === "artifact_registered" && !result.reviews.length) return { skipped: true };
        await store.updateReviewerCheckpointMessage(task.sessionId, task.checkpointMessageId, {
          content: reviewerCheckpointPromptContent(result.reviews), status: "running",
        });
        return result.reviews;
      } catch (error) {
        const cancelled = signal.aborted || (error instanceof DOMException && error.name === "AbortError");
        const detail = cancelled ? "Review cancelled by user" : error instanceof Error ? error.message : "Reviewer Specialist failed";
        await store.updateReviewerCheckpointMessage(task.sessionId, task.checkpointMessageId, {
          content: reviewerCheckpointPromptContent([], detail), error: detail, status: "failed",
        });
        throw error;
      }
    },
  }, {
    isMainAgentBusy: async (sessionId) => (await store.listSessionRuns(sessionId))
      .some((run) => (run.status === "queued" || run.status === "running") && !isDeliveredRun(run)),
  });
  provenanceRecorder.setArtifactRegisteredHandler(async ({ mediaType, sessionId, version }) => {
    await reviewerAuditCoordinator.enqueueArtifactVersion({
      artifactVersionId: version.id, contentHash: version.content.hash, mediaType, sessionId,
    });
  });
  const modelCatalog = new ModelCatalogStore({
    bundledPath: config.modelCatalogPath,
    dataDir: config.dataDir,
    ...(dependencies.fetchModelCatalog ? { fetchCatalog: dependencies.fetchModelCatalog } : {}),
  });
  // Provider model listings are cached briefly so composer and settings reads
  // do not hammer vendor endpoints; provider edits invalidate the entry and
  // `?refresh=1` forces a live fetch.
  const providerModelListCache = new Map<string, { revision: string; fetchedAt: string; models: DiscoveredModel[] }>();
  const PROVIDER_MODEL_CACHE_TTL_MS = 5 * 60_000;
  const usageExchangeRateProvider = new UsageExchangeRateProvider({
    config: config.usageExchangeRates,
    dataDir: config.dataDir,
    fetchImpl: dependencies.fetchUsageExchangeRate,
  });
  const usageAnalyticsSummary = async (url: URL) => {
    const summary = await store.getModelUsageAnalyticsSummary(usageAnalyticsFilters(url));
    if (url.searchParams.get("includeExchangeRates") === "false") return summary;
    const exchangeRates = await usageExchangeRateProvider.rates();
    return exchangeRates.length ? { ...summary, exchangeRates } : summary;
  };
  /** Overrides saved on the profile that backs a listing row, so the row shows
   *  what the user stated instead of what the vendor last published. */
  const savedFacts = (profileId: string | undefined): ModelFactOverrides | undefined =>
    profileId ? store.getModel(profileId)?.facts : undefined;
  const providerModelEntry = (
    provider: Pick<ModelProvider, "baseUrl" | "presetId">,
    model: DiscoveredModel,
    fetchedAt: string,
    profileId: string | undefined,
  ): ProviderModelEntry => {
    const remote: RemoteModelFacts = {
      ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
      ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {}),
      ...(model.thinkingSupported !== undefined ? { thinkingSupported: model.thinkingSupported } : {}),
      ...(model.vision !== undefined ? { vision: model.vision } : {}),
      ...(model.pricing
        ? {
          pricing: {
            ...model.pricing,
            source: { retrievedAt: fetchedAt, url: provider.baseUrl },
            unit: "per-1m-tokens" as const,
          },
        }
        : {}),
    };
    const catalog = lookupModelCatalog(model.id, provider.presetId);
    const user = savedFacts(profileId);
    return {
      id: model.id,
      ...(model.displayName ? { displayName: model.displayName } : {}),
      ...(Object.keys(remote).length ? { remote } : {}),
      ...(catalog ? { catalog } : {}),
      ...(profileId ? { profileId } : {}),
      ...(user ? { user } : {}),
    };
  };
  const resolveInstalledExecutorCapability = (skillId: string) => resolveExecutorCapability({
    ideaTreeAuthorities,
    skillCatalog,
    skillId,
  });
  const patchEphemeralCallback = (server: Server) => {
    // With an ephemeral port (tests), the configured tool-callback URL cannot
    // know the real port in advance; rewrite it from the bound address.
    server.on("listening", () => {
      const address = server.address();
      if (config.port === 0 && typeof address === "object" && address) {
      }
    });
  };
  // The catalog is installed before the store loads: saved thinking values are
  // narrowed against it while model profiles are read, so a later install
  // would constrain them against an empty catalog.
  // [W33-0] Per-step timing on the ready chain: the 13th package's install
  // logs showed a ~5.09s dark segment between `service_started` and the first
  // `framework_component_*` line (12th package: 326ms for the same span),
  // with zero log lines inside — the steps below were the only candidates.
  // Each step now logs its own durationMs so the next boot pinpoints the
  // slow one. Purely observational: same order, same semantics, same errors.
  const readyStep = <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const startedAt = Date.now();
    return run().then(
      (value) => { apiLog.info("ready_step", { step: name, durationMs: Date.now() - startedAt }); return value; },
      (error) => { apiLog.info("ready_step", { step: name, durationMs: Date.now() - startedAt, failed: true }); throw error; },
    );
  };
  const ready = readyStep("model_catalog_load", () => modelCatalog.load())
    .then(() => readyStep("skill_library_load", () => skillLibraryCatalog.load()))
    .then(() => readyStep("set_configuration_skill_source", async () => { store.setConfigurationSkillLibrarySource(() => skillLibraryCatalog.list()); }))
    .then(() => readyStep("seed_built_in_skill_library", () => skillLibraryCatalog.seedBuiltInSkillLibrary(bundledSkillsRoot)))
    .then(() => readyStep("initialize_platform_services", () => initializePlatformServices(platform, config, skillLibraryCatalog)))
    .then(() => readyStep("recover_pending_verifications", () => conversationalConfiguration().service.recoverPendingVerifications()))
    .then(() => readyStep("bind_assets", async () => { store.plugins.bindAssets(async (settings) => {
      const refs = await skillLibraryCatalog.resolveEnabledRefs(settings.enabledSkillLibraries);
      const skills = skillCatalog.resolve(settings.enabledSkillIds ?? []).map(({id,hash,revision,version}) => ({id,hash,revision:revision ?? null,version}));
      return {settings:{...settings,enabledSkillLibraries:settings.enabledSkillLibraries?.map((mount) => ({
        ...mount,versionId:refs.find((ref) => ref.libraryId===mount.libraryId && (!mount.versionId || mount.versionId==="head" || ref.versionId===mount.versionId))!.versionId,
      }))},assets:{skills,libraries:refs}};
    }); }))
    .then(() => readyStep("recover_continuations", () => recoverContinuations()))
    .then(() => readyStep("reviewer_audit_resume", () => reviewerAuditCoordinator.resume()))
    .then(() => undefined)
    // Initialization is the process's own work, not something the caller sent.
    // Tag a failed component so a request that waits here answers "service
    // unavailable" instead of the client-error code of whatever stopped it
    // (a SKILL_VALIDATION used to make every route answer 400).
    .catch((error: unknown) => {
      throw new StartupUnavailableError(error);
    });

  // With the JiuwenSwarm backend its web search is configured from the web settings: pushed once the store has
  // loaded (a few tries, the adapter may still be starting) and again on every change.
  const jiuwenSwarm = jiuwenSwarmConfigFromEnv();
  /** Hyperbot's own staged skill catalog and the switch state its host extension reads. */
  const hyperbotSkillsOptions = () => {
    const catalog = skillCatalog.list();
    return {
      catalogIds: new Set(catalog.map((skill) => skill.id)),
      // Managed packages live in the catalog root; the Hyperbot extension
      // stages them from the same directory through its dynamic skill source.
      managedSkills: catalog.flatMap((skill) => (
        skill.source === "managed" && skill.loadFailure === undefined
          ? [{ id: skill.id, currentRevision: skill.currentRevision }]
          : []
      )),
      managedSkillsRoot: join(config.dataDir, "skills"),
      skillsRoot: hyperbotSkillsRoot(bundledSkillsRoot),
      statePath: hyperbotSkillsStatePath(config.dataDir),
    };
  };
  store.setSkillSelectionAvailable(!jiuwenSwarm || jiuwenSwarm.skillSelection === "desktop");
  // The Web implementation can be the product's own even when JiuwenSwarm runs the loop. The Web pages read
  // `webBackend`; `backend` stays the executor signal that skills, specialists and the UI language follow.
  const webBackends = hyperbot || hyperbotUnconfigured
    ? { backend: "hyperbot" as const, webBackend: "hyperbot" as const, hyperbotSearchGateway: hyperbot?.mode === "gateway" }
    : webSettingsBackends(jiuwenSwarm);
  // The UI's language as JiuwenSwarm's; remembered so that each page load does not rewrite JiuwenSwarm's config.
  let jiuwenSwarmLanguage: "en" | "zh" | undefined;
  const syncJiuwenSwarmWeb = async (signal?: AbortSignal) => jiuwenSwarm
    ? await syncWebSettingsToJiuwenSwarm(jiuwenSwarm, store.getWebSettings(), (provider) => store.getWebProviderApiKey(provider), signal)
    : { ok: true };
  // Up to 5 retries, 3s apart: with one JiuwenSwarm+adapter shared by every process that starts an API
  // server (scripts/with-jiuwenswarm.sh), a server that is closed well inside that 15s window — as a
  // short-lived test server is — would otherwise leave this loop running against a server that no longer
  // exists, one more concurrent caller hammering the shared adapter for no reason. Tied to the server's
  // own close event below, not a bare setTimeout chain.
  // [rc3 field fix] The flat 5x3s window races the stack's own startup: the
  // adapter answers as soon as IT is up, but JiuwenSwarm's gateway (whose
  // config.set the adapter forwards to) lands ~13s+ later on a cold start,
  // so the whole retry budget expired on HTTP 502 before the target endpoint
  // existed - the install log showed exactly five sync failures inside the
  // startup window, then silence. Widen to a two-phase ladder: fast attempts
  // first (adapter still warming), then slow ones spanning the gateway's
  // cold-start tail. Still bounded and abortable so a test server that
  // closes early kills the chain.
  const WEB_SYNC_RETRY_DELAYS_MS = [3_000, 3_000, 5_000, 10_000, 20_000];
  const jiuwenSwarmWebSyncAbort = new AbortController();
  // Boot companions that outlive a short-lived server's first request: the
  // delayed model-secret-key warm, the first MCP catalog refresh and the
  // sample-session seed. A test server can be closed well inside their delay,
  // and all three write into the data directory when they wake up (the refresh
  // connects through the MCP gateway, which logs into `logs/`; the key warm may
  // create its key file; the seed writes a sample session). Teardown aborts
  // this before it waits for them, and then joins every handle — including the
  // warm and the seed when the abort arrives after they already started — so
  // `closeApiServer()` really means "this process is done writing here" (#2365).
  const bootWorkAbort = new AbortController();
  const bootModelSecretKeyWarmDelayMs = dependencies.bootModelSecretKeyWarmDelayMs ?? 10_000;
  const bootCatalogRefreshDelayMs = dependencies.bootCatalogRefreshDelayMs ?? 2_000;
  const resolveBootModelSecretKey = dependencies.bootModelSecretKey ?? modelSecretKey;
  // [W33-1] The model-secret key is now resolved lazily ([W33-1] in
  // store.ts / custom-servers.ts: fresh installs skip the DPAPI unwrap —
  // a powershell.exe child measured ~5s inside the startup contention
  // window — until ciphertext exists). Warm it in the background once the
  // boot settles, so the first interactive credential write finds it ready
  // instead of paying the spawn on a request. Best-effort: a failure here
  // surfaces only when real usage hits the same memoized promise, and
  // short-lived test servers simply never reach the 10s delay.
  // This handle is what makes the close a drain: `bootWorkAbort` can stop a warm
  // that has not started yet, but a warm already inside `modelSecretKey()` when
  // the abort fires still writes its key file, so teardown awaits this promise.
  const bootModelSecretKeyWarm = ready.then(async () => {
    await delay(bootModelSecretKeyWarmDelayMs, undefined, { signal: bootWorkAbort.signal }).catch(() => undefined);
    // Aborted: a closing server must not start a key-file write of its own.
    if (bootWorkAbort.signal.aborted) return;
    await resolveBootModelSecretKey(resolve(config.dataDir, "model-secrets.key")).catch(() => undefined);
  }).catch(() => undefined);
  // [W37-②] Two boot-window companions now wait for `ready` instead of
  // firing inside initialize_platform_services. E1's three-arm attribution
  // (lab, r19 tree, 2026-12-01) measured initialize_platform_services at
  // 10795ms with both active, 4546ms with the MCP spawn neutered, and 104ms
  // with the seed off — the step's own code is ~100ms; everything else was
  // the two companions' cold-start IO (three sd-services.exe children under
  // Defender's first scan + the seed's DPAPI powershell.exe chain) starving
  // the remaining store work in the same window. Waiting for `ready` (plus
  // a short settle delay so the health check answers first) moves both
  // costs outside the boot contention window. Failure semantics are
  // unchanged: the same warn lines fire on failure, the seed's store writes
  // stay serialized on the settingsMutationQueue, and a mid-seed failure
  // still rolls back for the next start to retry.
  // The seed is fire-and-forget on the boot path (W37-1: awaiting it here parked
  // seconds of DPAPI resolution inside the health gate), but its handle is kept
  // so teardown can join it: a close during the seed's own writes waits for them.
  let sampleSessionSeed: Promise<unknown> | undefined;
  const catalogBootRefresh = ready.then(async () => {
    await delay(bootCatalogRefreshDelayMs, undefined, { signal: bootWorkAbort.signal }).catch(() => undefined);
    // Teardown aborts this hook and then awaits it, so a closed server neither
    // starts a catalog refresh nor opens gateway connections after the close
    // (#2365: the refresh used to connect and log into the data directory while
    // the caller was already removing it).
    if (bootWorkAbort.signal.aborted) return;
    // [W37-② regression, CFG-T31] Await the refresh before any recovery that
    // compares resource versions: the configuration outbox tick starts as
    // soon as the catalog's first refresh lands (see catalogBootRefresh below),
    // and its isCurrent gate digests the catalog snapshot — an un-refreshed
    // catalog made every crash recovery look like a connectorCatalog baseline
    // change, suppressing the activation permanently (one verdict, no retry).
    // A failed refresh resolves (not rejects) so the tick still starts and
    // recovery runs exactly as it did pre-W37-②.
    await mcpCatalog.refresh().catch((error) => {
      apiLog.warn("mcp_catalog_startup_failed", { errorMessage: shortErrorMessage(error) });
      console.warn("MCP catalog was unavailable during API startup:", error);
    });
    if (config.sampleSession) {
      // Do not start the seed after teardown aborted: it writes like the other
      // companions. A seed that had already started is joined by its handle
      // below, so the abort never loses a write that is in flight.
      if (bootWorkAbort.signal.aborted) return;
      sampleSessionSeed = seedSampleSession(store).catch((error: unknown) => {
        apiLog.warn("sample_session_failed", { reason: shortErrorMessage(error) });
      });
    }
  }).catch(() => undefined);
  const swarmWebBootSync = jiuwenSwarm ? ready.then(async () => {
    for (const retryDelay of WEB_SYNC_RETRY_DELAYS_MS) {
      if (jiuwenSwarmWebSyncAbort.signal.aborted || (await syncJiuwenSwarmWeb(jiuwenSwarmWebSyncAbort.signal)).ok) return;
      await delay(retryDelay, undefined, { signal: jiuwenSwarmWebSyncAbort.signal });
    }
  }).catch(() => undefined) : undefined;
  const hyperbotBootRecovery = hyperbot ? ready.then(() => {
    if (!bootWorkAbort.signal.aborted) return recoverHyperbotRuns(config.dataDir, hyperbot, bootWorkAbort.signal);
  }).catch(() => apiLog.warn("hyperbot_run_recovery_failed", {})) : undefined;
  // The first turn of a new process would otherwise do its one-time preparation while the
  // reader waits for an answer. It is started with the web settings sync, once the store has
  // loaded, and stops with it when the server closes. The promise is joined in teardown so a
  // warm-up that is already logging cannot write after `close()` returns.
  const firstTurnWarmupAbort = new AbortController();
  const firstTurnWarmup = ready
    .then(() => warmUpFirstTurn({ jiuwenSwarm, signal: firstTurnWarmupAbort.signal }))
    .catch(() => undefined);

  /**
   * Register or re-probe one execution machine.
   *
   * An SSH target is probed over SSH; a self-deployed runner is probed by
   * talking to it with the token the user supplied. Either way a failed probe
   * still stores the host, so the settings page can show why it is unusable
   * instead of losing what the user typed.
   */
  /**
   * An untrusted or changed host key is a question for the user, not a generic
   * failure, so it leaves the API with a code and the fingerprint the settings
   * page needs to ask it.
   */
  const hostKeyError = (error: SshHostKeyUntrustedError, hostId?: string): ApiStatusError => new ApiStatusError(
    409,
    error.message,
    error.challenge.changed ? "SSH_HOST_KEY_CHANGED" : "SSH_HOST_KEY_UNTRUSTED",
    { hostKey: { algorithm: error.challenge.algorithm, fingerprint: error.challenge.fingerprint }, ...(hostId ? { hostId } : {}) },
  );

  const registerRemoteHost = async (body: RegisterRemoteHostRequest): Promise<RemoteHostTarget> => {
    const alias = body.alias?.trim() ?? "";
    const runnerCommand = body.runnerCommand?.trim() || "sciencediscovery-runner";
    if (body.connectionKind === "direct") {
      const endpoint = normalizeRemoteHostEndpoint(body.endpoint);
      const existing = body.id ? store.getRemoteHost(body.id) : body.runnerName === undefined ? store.listRemoteHosts().find((host) => host.alias === alias) : undefined;
      const token = body.token?.trim() || (existing ? store.remoteHostToken(existing.id) : undefined);
      if (!token) throw new ApiStatusError(400, "A self-deployed runner needs the token it was started with");
      const common = { id: body.id, runnerName: body.runnerName, description: body.description, alias, connectionKind: "direct" as const, endpoint, runnerCommand, token };
      try {
        return await store.registerRemoteHost({ ...common, capabilities: await remoteCompute.probeDirect(endpoint, token) });
      } catch (error) {
        if (error instanceof ApiStatusError) throw error;
        return await store.registerRemoteHost({
          ...common,
          error: error instanceof Error ? error.message : "The runner did not answer",
        });
      }
    }
    // The machine record is written before it is probed: the credentials and the
    // key the user is about to trust have to be stored somewhere for the probe
    // to use, and a failed probe should show why rather than lose what they typed.
    // Key material never arrives from the browser: the user points at a key file
    // this host can read, or asks the product to generate a pair afterwards.
    let privateKey: string | null | undefined;
    if (body.privateKeyPath === null) privateKey = null;
    else if (body.privateKeyPath) {
      privateKey = await readablePrivateKey(body.privateKeyPath);
      if (!privateKey) {
        throw new ApiStatusError(
          400,
          `Could not read a private key at ${body.privateKeyPath}. Check the path and that ScienceDiscovery may read it, use a password, or have ScienceDiscovery generate a key for this machine.`,
        );
      }
    }
    // Typing a name that already exists in the user's ssh_config imports that
    // entry rather than making them retype it. The key material is read here and
    // stored encrypted; it never travels to the browser, and the path is not kept.
    // Destination defaults are independent of explicit login credentials.
    const imported = await readSshConfigHost(config.sshConfigPath, alias).catch(() => undefined);
    if (imported && body.password === undefined && privateKey === undefined) {
      if (imported.identityFile && !imported.identityKeyReadable) {
        throw new ApiStatusError(
          400,
          `Imported ${alias} from the SSH configuration, but its identity file ${imported.identityFile} is not readable by ScienceDiscovery. Use a password, point at a readable key file, or have ScienceDiscovery generate a key for this machine.`,
        );
      }
      if (imported.identityFile) privateKey = await readablePrivateKey(imported.identityFile);
    }
    const importedPort = imported?.port;
    const stored = await store.registerRemoteHost({
      id: body.id,
      runnerName: body.runnerName,
      description: body.description,
      alias,
      connectionKind: "ssh",
      error: "Not probed yet",
      ...(body.passphrase !== undefined ? { passphrase: body.passphrase } : {}),
      ...(body.password !== undefined ? { password: body.password } : {}),
      ...(imported?.hostName ? { hostName: imported.hostName } : {}),
      ...(body.port !== undefined ? { port: body.port } : importedPort !== undefined ? { port: importedPort } : {}),
      ...(privateKey !== undefined ? { privateKey } : {}),
      runnerCommand,
      // Launch settings the settings page saves on their own. They are copied
      // explicitly like every other field here; leaving them out made the save
      // look successful (the probe below still ran) while dropping the mounts,
      // so the next connect started the Runner without them.
      ...(body.readOnlyBinds !== undefined ? { readOnlyBinds: body.readOnlyBinds } : {}),
      ...(body.bwrapPath !== undefined ? { bwrapPath: body.bwrapPath } : {}),
      ...(body.trustHostKey ? { trustHostKey: body.trustHostKey } : {}),
      ...(body.username !== undefined
        ? { username: body.username }
        : imported?.username ? { username: imported.username } : {}),
    });
    // Consume only after durable storage. Trust retries address this host id,
    // not the one-shot staged path that is now safely encrypted in the store.
    if (body.privateKeyPath) await consumeStagedKey(config.dataDir, body.privateKeyPath);
    return await probeRegisteredSshHost(stored.id, runnerCommand, { throwOnUntrustedKey: true });
  };



  /**
   * Probe a machine that is already registered, and turn an untrusted host key
   * into something the settings page can act on instead of an opaque failure.
   */
  const probeRegisteredSshHost = async (
    hostId: string,
    runnerCommand: string,
    options: { throwOnUntrustedKey?: boolean } = {},
  ): Promise<RemoteHostTarget> => {
    const host = store.getRemoteHost(hostId)!;
    const access = store.remoteHostSshAccess(hostId);
    try {
      const capabilities = await remoteCompute.probe(access, runnerCommand);
      return await store.registerRemoteHost({
        id: host.id,
        alias: host.alias,
        capabilities,
        connectionKind: "ssh",
        runnerCommand,
      });
    } catch (error) {
      if (error instanceof SshHostKeyUntrustedError && options.throwOnUntrustedKey) {
        throw hostKeyError(error, hostId);
      }
      const failed = await store.registerRemoteHost({
        id: host.id,
        alias: host.alias,
        connectionKind: "ssh",
        error: error instanceof Error ? error.message : "SSH probe failed",
        runnerCommand,
      });
      // The presented key travels back with the record so the settings page can
      // show it and offer to trust it without a second round trip.
      return error instanceof SshHostKeyUntrustedError
        ? { ...failed, hostKey: { ...error.challenge, trusted: false } }
        : failed;
    }
  };


  // F10.6p: resolve with `fallback` if `promise` has not settled within `ms`.
  // Health answers must stay inside the caller's budget; a wedged dependency
  // reports degraded instead of parking the response.
  const settleWithin = <T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> =>
    Promise.race([promise, new Promise<T>(resolve => setTimeout(() => resolve(fallback), ms))]);

  const shellExecutionRunnerFor = (sessionId: string) => (runnerId: string) => {
    if (runnerId === "local") return runnerClient;
    store.assertSessionAllowsRemoteRunner(sessionId, runnerId);
    return remoteCompute.runnerClient(runnerId);
  };
  const backgroundRouteDeps = { store, evolutionStore, evolveOrchestrator, ideaResearch, shellExecutionRunnerFor };
  const copyRetryScopeFor = createCopyRetryScope();

  const server = createServer(async (request, response) => {
    const requestId = randomUUID();
    response.setHeader("x-request-id", requestId);
    response.once("finish", () => {
      if (response.statusCode >= 400) apiLog.warn("http_request_failed", {
        requestId, statusCode: response.statusCode,
      });
    });
    const requestPath = (request.url ?? "/").split("?", 1)[0] || "/";
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      // [W34-①] Secret-surface routes resolve the DPAPI model-secret key
      // BEFORE dispatch. The 14th package measured 5371ms when the key
      // resolved inside session_store during boot (data dir with one
      // model_secrets row); now the boot path never resolves it, so these
      // routes pay the one-time memoized cost at first interactive use
      // instead — and the ready+10s background prewarm usually wins the
      // race, making even this a no-op. Reads need the key for decryption
      // (getModelApiToken and friends throw when it is unresolved); writes
      // call ensureSecretKey themselves, but the dispatcher-side guard
      // covers synchronous writer entry points (configureCodex et al.).
      if (secretSurfaceRoute(url.pathname)) {
        // [F5] A resolution failure must not be swallowed: "the stored key
        // cannot be decrypted; it may belong to a different Windows account"
        // is a diagnosis the caller can act on, and eating it here let the
        // handler 500 with a generic message. Re-throw so the dispatcher's
        // catch logs the real cause (the unclassified branch records the
        // message) and the 500 branch below forwards the diagnosis.
        await store.ensureSecretKey();
      }
      // The desktop shell has already authenticated the person through HUAWEI
      // ID. Its local control plane still needs the internal bearer token, but
      // asking a person to copy that token is a setup step, not a security
      // boundary: only a loopback caller may read it. The presented account
      // access token is checked with the account service first — a `Bearer`
      // prefix is not proof of anything — and a Host header that is not this
      // machine is refused so a page cannot reach the route by DNS rebinding.
      if (request.method === "POST" && url.pathname === "/api/bootstrap/local-token") {
        const address = request.socket.remoteAddress ?? "";
        const loopback = address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
        if (!loopback || !isLoopbackHost(request.headers.host)) {
          sendError(response, 403, "Forbidden");
          return;
        }
        const verified = await verifyAccountAccessToken(request.headers.authorization, {
          baseUrl: config.accountsBaseUrl ?? "",
        });
        if (!verified.ok) {
          if (verified.reason === "unauthorized") sendError(response, 401, "Unauthorized");
          else sendError(response, 503, "Account verification is unavailable");
          return;
        }
        sendJson(response, 200, { token: config.authToken });
        return;
      }
      // F10.6p: /health used to gate on `await ready` like every route and then
      // wait out the runner client's 5s timeout — on a machine whose runner
      // wedged, every answer arrived after the shell wizard's shorter poll
      // timeout, so first-run never turned healthy (shell.log/api.log
      // 2026-10-19: 502 PoolTimeout at ~5030ms, wizard stuck on step 10).
      // Answer fast instead: 503 "starting" until ready, bounded component
      // checks after that — never a hung response.
      if (request.method === "GET" && (url.pathname === "/health" || url.pathname === "/api/health")) {
        // A rejected startup promise is a service state, not a request error:
        // `settleWithin` races, and an unhandled rejection would reject the race
        // and send the raw initialization error to every probe.
        const startup = await settleWithin(
          ready.then(() => "ready" as const, () => "failed" as const),
          3_000,
          "starting" as const,
        );
        if (startup !== "ready") {
          sendJson(response, 503, {
            liveness: startup === "failed" ? "unavailable" : "starting",
            service: "sciencediscovery-api",
          });
          return;
        }
        // Liveness for everyone, detail for a caller that proves it may read it:
        // the record below carries the Runner's platform, the sandbox egress
        // allowlist and the workspace quotas, which are reconnaissance for
        // anyone who can reach this port without a token.
        //
        // The two answers share no field name on purpose. `status` in the detail
        // is derived from the Runner, so a liveness body spelling it `"ok"` would
        // let every reader that gates on `status === "ok"` pass without ever
        // having read the detail — a wrong token would look like a healthy stack.
        if (!isAuthorized(request, config.authToken)) {
          sendJson(response, 200, { service: "sciencediscovery-api", liveness: "ok" });
          return;
        }
        const runner = await settleWithin(runnerClient.health().catch(() => undefined), 2_000, undefined);
        // Toggle off → disabled (the System Settings switch is off). Toggle on
        // but sidecar/Neo4j down → degraded. The client always exists now.
        const memoryGraph = store.getMemoryGraphSettings().enabled
          ? await settleWithin(memoryGraphClient.health().catch(() => "degraded"), 1_500, "degraded")
          : "disabled";
        const quotas = store.getQuotaSettings();
        const workspace: WorkspaceCapabilities = {
          maxFileBytes: quotas.uploadMaxFileBytes,
          maxRequestBytes: quotas.uploadMaxRequestBytes,
          maxWorkspaceBytes: quotas.runnerMaxWorkspaceBytes,
        };
        const sandboxNetworkSettings = store.getSandboxNetworkSettings();
        // Read the connection per request: a save from the settings page must
        // show up here without restarting the stack.
        const hyperbotConnection = agentExecutor === "hyperbot"
          ? currentHyperbotConnection({ dataDir: config.dataDir, enabled: true }).status
          : undefined;
        // Read the live connection: saving a gateway connection must enable
        // steering for the next message without a restart, and a fixed route
        // must keep the desktop from offering an action the API would reject.
        const steerSupported = agentExecutor === "jiuwenswarm"
          || (agentExecutor === "hyperbot" && (() => {
            try {
              return hyperbotConfigFromEnv(resolveHyperbotConnection({ dataDir: config.dataDir, env: process.env }).env)?.mode === "gateway";
            } catch { return false; }
          })());
        sendJson(response, 200, {
          agentExecutor,
          steerSupported,
          ...(hyperbotConnection ? {
            hyperbotConfigured: hyperbotConnection.configured,
            ...(hyperbotConnection.missing.length ? { hyperbotMissing: hyperbotConnection.missing } : {}),
            ...(hyperbotConnection.error ? { hyperbotError: hyperbotConnection.error } : {}),
          } : {}),
          // [About] The packaged shell's build identity, when it injected one.
          // Omitted entirely otherwise — a browser-started stack has no
          // payload to describe, and an empty object would claim otherwise.
          ...(config.build !== undefined ? { build: config.build } : {}),
          memoryGraph,
          milestone: "M4",
          sandboxNetwork: {
            ...sandboxNetworkSettings,
            revision: sandboxNetworkRevision(sandboxNetworkSettings),
            runner: runner?.sandboxNetwork,
          },
          runner: runner ?? { status: "unavailable" },
          service: "sciencediscovery-api",
          // `status` follows the Runner's readiness record, not the fact that a
          // Runner answered: a Runner that does not accept this token answers
          // 200 with its public body, which carries no `execution`. Reading that
          // as "ok" would tell an operator the stack is healthy while its Runner
          // was never consulted.
          status: runner?.execution && runner.execution.ready !== false ? "ok" : "degraded",
          workspace,
        });
        return;
      }
      await ready;
      if (await handleHyperbotModelGateway(request, response, url)) return;
      // Read the connection here as well as at startup: a gateway connection
      // saved from the settings page must be usable by the next message without
      // restarting the stack (#2173).
      const liveHyperbot = agentExecutor === "hyperbot"
        ? (() => {
          try {
            return hyperbotConfigFromEnv(resolveHyperbotConnection({ dataDir: config.dataDir, env: process.env }).env);
          } catch { return undefined; }
        })()
        : undefined;
      if (liveHyperbot?.mode === "gateway" && await handleHyperbotSearchGateway(request, response, url, liveHyperbot.gatewayToken, store)) return;
      // Authenticated by a run-scoped token rather than the user's, so it sits
      // ahead of the `/api/` gate. It is not open: an invalid or expired run
      // token is a 401, and the token grants this endpoint and nothing else.
      const evolveLlmMatch = url.pathname.match(
        /^\/internal\/evolve-llm\/([^/]+)\/v1\/chat\/completions$/,
      );
      if (evolveLlmMatch && request.method === "POST") {
        await handleEvolveCompletion(request, response, decodePathParam(evolveLlmMatch[1]!, "researchId"), {
          store,
          tokens: evolveRunTokens,
        });
        return;
      }
      if (url.pathname.startsWith("/internal/evolve-runner/") && await handleEvolveRunner(request, response, url, {
        grants: evolveOrchestrator.runnerGrants,
        runnerClient: (runnerId) => runnerId === "local" ? runnerClient : remoteCompute.runnerClient(runnerId),
        sessions: store,
      })) return;

      // OAuth callbacks are authorized by a single-use state and SDK PKCE verifier.
      if (await handleMcpOAuthCallback(request, response, url, platform.customMcpServers)) return;
      if (url.pathname.startsWith("/api/") && !isAuthorized(request, config.authToken)) {
        sendError(response, 401, "Unauthorized");
        return;
      }
      // [Linux About page] The single-file binary is the updater; the shared
      // About page reaches it through these authenticated local routes when
      // there is no Electron preload bridge. Channel state is the same
      // <dataDir>/update-channel file `ScienceDiscovery update` reads.
      if (url.pathname === "/api/update/channel" || url.pathname === "/api/update/check" || url.pathname === "/api/update/apply") {
        if (url.pathname === "/api/update/channel") {
          if (request.method === "GET") {
            sendJson(response, 200, { channel: await readUpdateChannel(config.dataDir) });
            return;
          }
          if (request.method === "PUT" || request.method === "POST") {
            try {
              const body = await readJson<{ channel?: unknown }>(request);
              sendJson(response, 200, { ok: true, channel: await writeUpdateChannel(config.dataDir, body.channel) });
            } catch (error) {
              sendError(response, 400, error instanceof Error ? error.message : "Invalid update channel");
            }
            return;
          }
          sendError(response, 405, "Method not allowed");
          return;
        }
        if (request.method !== "POST") {
          sendError(response, 405, "Method not allowed");
          return;
        }
        const updateOptions = {
          binaryPath: process.env.SCIENCE_DISCOVERY_UPDATE_BINARY?.trim() ?? "",
          dataDir: config.dataDir,
        };
        // A real update downloads and verifies a full package; do not let the
        // ordinary HTTP request/socket budget abort the browser's install wait.
        request.setTimeout(0);
        response.setTimeout(0);
        if (url.pathname === "/api/update/check") {
          sendJson(response, 200, await checkForUpdate(updateOptions));
          return;
        }
        sendJson(response, 200, await applyUpdate(updateOptions));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/internal/llm/default/v1/chat/completions") {
        await handlePlatformCompletion(request, response, store);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/error-diagnostics") {
        const ids = diagnosticIds(url.searchParams);
        if (!ids) { sendError(response, 400, "Invalid diagnostic correlation id"); return; }
        sendJson(response, 200, await errorDiagnosticSnapshot(
          diagnosticLogPaths(config.dataDir, apiLog.path, runLog.path), ids,
        ));
        return;
      }

      // Guard before any handler can dispatch execution, upload, or change settings.
      const scopedSession = url.pathname.match(/^\/api\/sessions\/([^/]+)(.*)$/);
      if (scopedSession && !["GET", "HEAD", "OPTIONS"].includes(request.method ?? "GET")) {
        const suffix = scopedSession[2] ?? "";
        const management = suffix === "" && request.method === "DELETE"
          || /^\/(archive|restore|research-continuations|conversation-branches)(?:\/|$)/.test(suffix)
          // History query is a read implemented as POST. An imported snapshot
          // stays write-locked, but the reader still has to verify citations.
          || /^\/research-history\/query$/.test(suffix);
        const target = decodePathParam(scopedSession[1]!, "sessionId");
        if (!management && isEvidenceSessionReadOnly(store.getSession(target))) throw new SessionEvidenceLockedError();
      }
      const branchMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/conversation-branches$/);
      if (branchMatch && request.method === "POST") {
        const body = await readJson<{ messageId: string; requestId: string }>(request);
        return sendJson(response, 202, await startConversationBranch(decodePathParam(branchMatch[1]!, "sessionId"), body.messageId, body.requestId));
      }
      const continuationMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/research-continuations(?:\/([^/]+))?$/);
      if (continuationMatch) {
        const sourceId = decodePathParam(continuationMatch[1]!, "sourceId");
        // A durable operation stays readable after its source session is gone:
        // the status route reads the operation file (and checks its source id)
        // instead of requiring the session to still exist.
        if (request.method === "GET" && continuationMatch[2]) return sendJson(response, 200, await getContinuation(sourceId, continuationMatch[2]));
        if (!store.getSession(sourceId)) return sendError(response, 404, "Session not found");
        if (request.method === "POST" && !continuationMatch[2]) {
          const body = await readJson<{ requestId: string }>(request);
          return sendJson(response, 202, await startContinuation(sourceId, body.requestId));
        }
        return sendError(response, 405, "Unsupported continuation operation");
      }
      if (url.pathname === "/api/evolve/status" && request.method === "GET") {
        return sendJson(response, 200, await evolveStatusPayload());
      }
      if (url.pathname === "/api/evolve/init" && request.method === "POST") {
        return sendJson(response, 200, await evolveStatusPayload(true));
      }
      if ((url.pathname.startsWith("/api/evolve/") || /^\/api\/sessions\/[^/]+\/idea-tree(?:\/|$)/.test(url.pathname))
          && !(request.method === "GET" && /^\/api\/evolve\/runs(?:\/[^/]+\/(?:events|candidates\/[^/]+|round|continue))?$/.test(url.pathname))
          && !(request.method === "POST" && /^\/api\/evolve\/runs\/[^/]+\/continue$/.test(url.pathname))
          && (await evolveAvailability.refresh()).state !== "ready") {
        return sendError(response, 503, "Evolve is not initialized or unavailable. Select Init Evolve or check the configured service.");
      }

      if (await handleExecutionReadiness(request, response, url, store, runnerClient, remoteCompute, () => readJson(request))) return;
      if (url.pathname === "/api/execution-provider") {
        // F5 执行路由层：角标数据源（GET）与热切换重探（POST refresh，
        // 复用 runner /execution-capability 协议，不新增 wire 格式）。
        if (request.method === "GET") {
          sendJson(response, 200, {
            capability: await platform.executionRouter.capability(),
            providers: platform.executionRouter.providers(),
          });
          return;
        }
        if (request.method === "POST") {
          const body = await readJson<{ refresh?: boolean }>(request);
          sendJson(response, 200, {
            capability: await platform.executionRouter.capability(body.refresh === true),
            providers: platform.executionRouter.providers(),
          });
          return;
        }
      }
      if (request.method === "GET" && url.pathname === "/api/projects") {
        // The inbox is a Project, not one the user made. Its id is handed out
        // by `POST /api/inbox` instead, so it never appears in a picker.
        sendJson(response, 200, store.listUserProjects());
        return;
      }
      if (await handlePluginRequest(request, response, url, store.plugins, () => readJson(request))) return;
      const conversationExportMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/conversation-export$/);
      if (conversationExportMatch && request.method === "GET") {
        const sessionId = decodePathParam(conversationExportMatch[1]!, "sessionId");
        const session = store.getSession(sessionId);
        if (!session) return sendError(response, 404, "Session not found");
        const allMessages = await store.readMessages(sessionId);
        const selectedIds = new Set(url.searchParams.getAll("messageId"));
        if (url.searchParams.get("scope") === "custom" && selectedIds.size === 0) return sendError(response, 400, "Select at least one Prompt for a custom conversation export");
        const format = url.searchParams.get("format");
        if (format !== "markdown" && format !== "pdf") return sendError(response, 400, "Unsupported conversation export format");
        // The transcript's own rows: what a person asked, and the turns the
        // client sent itself to carry an unattended evolve design forward. A
        // client continuation is not a Prompt — it is not selectable as one and
        // must not become the Session's research goal — but dropping it here
        // would leave the answer it produced attached to nothing, so it is
        // exported under its own heading instead.
        const visible = allMessages.filter((message) => !message.kind || message.kind === "message"
          || message.kind === "auto_continue_notice");
        if (url.searchParams.get("scope") === "custom" && !visible.some((message) => selectedIds.has(message.id)
          && message.role === "user" && (!message.kind || message.kind === "message"))) return sendError(response, 400, "No selected Prompt exists in this conversation");
        let messages = visible;
        if (selectedIds.size) {
          const selectedIndexes = visible.flatMap((message, index) => selectedIds.has(message.id) ? [index] : []);
          const included = new Set<number>();
          for (const start of selectedIndexes) {
            let end = start + 1;
            while (end < visible.length && visible[end]!.role !== "user") end++;
            for (let index = start; index < end; index++) included.add(index);
          }
          messages = visible.filter((_message, index) => included.has(index));
        }
        const heading = (message: ChatMessage) => message.kind === "auto_continue_notice"
          ? "Client (auto-continue)"
          : message.role === "assistant" ? "Assistant" : "User";
        const markdown = `# ${session.title}\n\n${messages.map((message) => `## ${heading(message)}\n\n_${message.createdAt}_\n\n${message.content}`).join("\n\n---\n\n")}\n`;
        if (format === "pdf") {
          const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
          const html = `<!doctype html><html><head><meta charset="utf-8"><title>${escape(session.title)}</title><style>@page{size:A4;margin:18mm}body{font:11pt/1.6 system-ui,sans-serif;color:#20252b}pre{white-space:pre-wrap;overflow-wrap:anywhere}h1,h2{break-after:avoid}article{break-inside:auto;border-bottom:1px solid #ddd;padding:12px 0}</style></head><body><h1>${escape(session.title)}</h1>${messages.map((message) => `<article><h2>${escape(heading(message))}</h2><small>${escape(message.createdAt)}</small><pre>${escape(message.content)}</pre></article>`).join("")}<script>window.addEventListener('load',()=>window.print())</script></body></html>`;
          response.writeHead(200, { "cache-control": "no-store", "content-type": "text/html; charset=utf-8", "x-content-type-options": "nosniff" });
          response.end(html);
        } else {
          response.writeHead(200, { "cache-control": "no-store", "content-disposition": `attachment; filename="${encodeURIComponent(session.title)}.md"`, "content-type": "text/markdown; charset=utf-8", "x-content-type-options": "nosniff" });
          response.end(markdown);
        }
        return;
      }
      const researchPackageExportMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/research-package\/exports(?:\/([^/]+)(?:\/(download|cancel))?)?$/);
      if (researchPackageExportMatch) {
        const projectId = decodePathParam(researchPackageExportMatch[1]!, "projectId");
        if (!store.getProject(projectId)) return sendError(response, 404, "Project not found");
        const taskId = researchPackageExportMatch[2];
        const action = researchPackageExportMatch[3];
        const isDownload = action === "download";
        const isCancel = action === "cancel";
        if (request.method === "POST" && !taskId) {
          const body = await readJson(request) as {
            sessionId?: unknown; level?: unknown; filePaths?: unknown; includeFullTrajectory?: unknown;
            includeFullMemoryGraph?: unknown; revision?: unknown; allowOverCap?: unknown;
          };
          if (body.level !== "necessary" && body.level !== "complete") return sendError(response, 400, "Invalid export level");
          if (body.sessionId !== undefined && typeof body.sessionId !== "string") return sendError(response, 400, "Invalid session id");
          if (body.sessionId && store.getSession(body.sessionId)?.projectId !== projectId) return sendError(response, 404, "Session not found");
          if (typeof body.revision !== "string" || !body.revision) return sendError(response, 400, "Missing export revision");
          if (body.filePaths !== undefined && (!Array.isArray(body.filePaths) || body.filePaths.some((path) => typeof path !== "string"))) return sendError(response, 400, "Invalid selected file paths");
          const sessionId = body.sessionId as string | undefined;
          const title = (sessionId ? store.getSession(sessionId)?.title : undefined) || store.getProject(projectId)?.name || projectId;
          const packageFileName = title.trim().replace(/[\\/:*?"<>|]/g, "_").replace(/\s+/g, " ").slice(0, 120) || "科研会话";
          const allowOverCap = body.allowOverCap === true;
          const sizeCap = allowOverCap ? RESEARCH_PACKAGE_MAX_MAX_BYTES : RESEARCH_PACKAGE_MAX_BYTES;
          // Size from metadata before the task reads anything: the preview walks the same
          // closure without loading payloads, so an over-cap selection is refused up
          // front instead of after the read it was supposed to avoid.
          const preflightStarted = performance.now();
          let sized!: Awaited<ReturnType<typeof previewResearchPackage>>;
          let preflightOk = false;
          try {
            sized = await previewResearchPackage(projectId, sessionId, body.level,
              body.filePaths ? new Set(body.filePaths as string[]) : undefined,
              body.level === "complete" && body.includeFullTrajectory === true,
              body.level === "complete" && body.includeFullMemoryGraph === true);
            // Refused before a byte is written: `records.json` over the importer's
            // metadata bound makes a package this build cannot reopen, and no cap
            // acknowledgement can make it readable (#1539).
            if ((sized.recordsBytes ?? 0) > RESEARCH_PACKAGE_MAX_METADATA_BYTES)
              return sendError(response, 413, researchPackageMetadataTooLargeMessage(sized.recordsBytes ?? 0,
                body.level === "complete" && body.includeFullTrajectory === true),
                RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE);
            if ((sized.archiveBytes ?? 0) > sizeCap)
              return sendError(response, 413, RESEARCH_PACKAGE_TOO_LARGE_MESSAGE, "RESEARCH_PACKAGE_TOO_LARGE");
            try {
              assertResearchPackageExportCapacity(await measurePackageCapacity(store.dataDir), sized.archiveBytes ?? 0);
            } catch (error) {
              return sendError(response, 507, error instanceof Error ? error.message : "Insufficient capacity",
                (error as { code?: string }).code);
            }
            preflightOk = true;
          } finally {
            apiLog.info("research-package.stage", { projectId, sessionId, level: body.level, mode: "export",
              phase: "preflight", ms: Math.round((performance.now() - preflightStarted) * 10) / 10, ok: preflightOk,
              ...(sized?.archiveBytes !== undefined ? { bytes: sized.archiveBytes } : {}) });
          }
          try {
            const task = await packageExports.start({
              projectId, sessionId, level: body.level,
              selectedFiles: body.filePaths as string[] | undefined,
              includeFullTrajectory: body.level === "complete" && body.includeFullTrajectory === true,
              includeFullMemoryGraph: body.level === "complete" && body.includeFullMemoryGraph === true,
              revision: body.revision, observedRevision: sized.revision, allowOverCap,
            }, `${packageFileName}.sdresearch`);
            return sendJson(response, 202, task);
          } catch (error) { return sendError(response, 409, error instanceof Error ? error.message : "Unable to start export"); }
        }
        if (request.method === "GET" && taskId && !isDownload) {
          const task = await packageExports.get(taskId, projectId);
          return task ? sendJson(response, 200, task) : sendError(response, 404, "Export task not found");
        }
        if (request.method === "GET" && taskId && isDownload) {
          const file = await packageExports.download(taskId, projectId);
          if (!file) return sendError(response, 404, "Completed export not found");
          const fileStat = await stat(file.path);
          response.writeHead(200, {
            "cache-control": "no-store", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
            "content-length": fileStat.size, "content-type": "application/octet-stream", "x-content-type-options": "nosniff",
          });
          const stream = createReadStream(file.path);
          stream.on("error", () => response.destroy());
          stream.pipe(response);
          return;
        }
        if (request.method === "POST" && taskId && isCancel) {
          const task = await packageExports.cancel(taskId, projectId);
          return task ? sendJson(response, 200, task) : sendError(response, 404, "Export task not found");
        }
        return sendError(response, 405, "Unsupported research package export operation");
      }
      const researchPackageMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/research-package(?:\/(inspect|import|preview))?$/);
      if (researchPackageMatch) {
        const projectId = decodePathParam(researchPackageMatch[1]!, "projectId");
        const sessionId = url.searchParams.get("sessionId") ?? undefined;
        const previewRead = request.method === "GET" && (!researchPackageMatch[2] || researchPackageMatch[2] === "preview");
        // Only the polling shape (`defaults=1`, what a mounted panel asks every
        // 3 s) ends quietly. A one-shot preview read keeps its status: there the
        // caller asked once, and a deleted scope is worth reporting.
        const previewPoll = previewRead && researchPackageMatch[2] === "preview" && url.searchParams.get("defaults") === "1";
        const packagePreviewGone = () => !store.getProject(projectId)
          || (sessionId !== undefined && sessionId !== "" && !store.getSession(sessionId));
        // A mounted panel polls the preview of the Session it is showing. When
        // that Session or Project has been deleted, the honest answer to the
        // poll is "there is nothing left to preview" — not a 404, which the
        // browser reports as a console error and which a polling client would
        // keep asking for (#1072). The panel stops on this answer. Downloads
        // keep their 404 below: asking for a package that is gone is a mistake
        // worth reporting, asking after a polled preview is not.
        if (previewPoll && packagePreviewGone()) return sendJson(response, 200, { state: "deleted" as const });
        if (!store.getProject(projectId)) return sendError(response, 404, "Project not found");
        if (previewRead) {
          const requestedLevel = url.searchParams.get("level");
          const level = requestedLevel === "complete" ? "complete" : "necessary";
          const includeFullTrajectory = url.searchParams.get("includeFullTrajectory") !== "0";
          const includeFullMemoryGraph = url.searchParams.get("includeFullMemoryGraph") !== "0";
          const selectedFiles = url.searchParams.get("customFiles") === "1" ? new Set(url.searchParams.getAll("filePath")) : undefined;
          if (selectedFiles && !sessionId) return sendError(response, 400, "File selection requires a session");
          if (researchPackageMatch[2] === "preview") {
            try {
              if (sessionId && url.searchParams.get("defaults") === "1") {
                // Register the watcher without warming: `defaults()` below is
                // this request's build, and a warm first would walk the evidence
                // revision twice for the same dialog.
                exportPreviews.watch(projectId, sessionId, false);
                return sendJson(response, 200, await exportPreviews.defaults(projectId, sessionId, true));
              }
              return sendJson(response, 200, await previewResearchPackage(projectId, sessionId, level, selectedFiles, includeFullTrajectory, includeFullMemoryGraph));
            } catch (error) {
              // The scope can disappear while a preview is being calculated —
              // teardown, or another client deleting the Project/Session. That
              // ends the poll; it is not a failure of the page still showing it.
              // An ENOENT counts only when the scope is really gone, so a
              // missing input of a live Project still surfaces as an error.
              if (previewPoll && ((error instanceof ApiStatusError && error.code === "EXPORT_PREVIEW_RESOURCE_DELETED")
                || (packagePreviewGone() && (error as NodeJS.ErrnoException).code === "ENOENT")))
                return sendJson(response, 200, { state: "deleted" as const });
              // Pending is expected while a run changes evidence. Opt-in clients can
              // wait without turning that state into a browser resource error.
              const preferAsync = [request.headers.prefer].flat().join(",").split(",").some((preference) => preference.trim().toLowerCase() === "respond-async");
              if (preferAsync && error instanceof ApiStatusError && error.code === "EXPORT_PREVIEW_PENDING") {
                response.setHeader("Preference-Applied", "respond-async");
                return sendError(response, 202, error.message, error.code, error.details);
              }
              throw error;
            }
          }
          const allowOverCap = url.searchParams.get("allowOverCap") === "1";
          const sizeCap = allowOverCap ? RESEARCH_PACKAGE_MAX_MAX_BYTES : RESEARCH_PACKAGE_MAX_BYTES;
          // Size from metadata first: the preview measures the same closure without
          // reading payloads, so the refusal costs a walk instead of the whole read.
          const preflightStarted = performance.now();
          let sized!: Awaited<ReturnType<typeof previewResearchPackage>>;
          let preflightOk = false;
          try {
            sized = await previewResearchPackage(projectId, sessionId, level, selectedFiles,
              includeFullTrajectory, includeFullMemoryGraph);
            // Refused before a byte is written: `records.json` over the importer's
            // metadata bound makes a package this build cannot reopen, and no cap
            // acknowledgement can make it readable (#1539).
            if ((sized.recordsBytes ?? 0) > RESEARCH_PACKAGE_MAX_METADATA_BYTES)
              return sendError(response, 413, researchPackageMetadataTooLargeMessage(sized.recordsBytes ?? 0,
                level === "complete" && includeFullTrajectory),
                RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE);
            if ((sized.archiveBytes ?? 0) > sizeCap)
              return sendError(response, 413, RESEARCH_PACKAGE_TOO_LARGE_MESSAGE, "RESEARCH_PACKAGE_TOO_LARGE");
            // The archive streams straight into the response: with the 5 GiB default the old
            // path held payload + tar + gzip and then copied the archive again for the body,
            // which OOMed the API on a package the cap allowed (#1211 F2).
            // This route writes the response, not a file: only its memory headroom is
            // charged, so a short data volume cannot refuse a streamed download (#1216
            // review 1).
            try {
              assertResearchPackageResponseExportCapacity(await measurePackageCapacity(store.dataDir), sized.archiveBytes ?? 0);
            } catch (error) {
              return sendError(response, 507, error instanceof Error ? error.message : "Insufficient capacity",
                (error as { code?: string }).code);
            }
            preflightOk = true;
          } finally {
            apiLog.info("research-package.stage", { projectId, sessionId, level, mode: "download",
              phase: "preflight", ms: Math.round((performance.now() - preflightStarted) * 10) / 10, ok: preflightOk,
              ...(sized?.archiveBytes !== undefined ? { bytes: sized.archiveBytes } : {}) });
          }
          const input = await buildResearchPackageInput(projectId, sessionId, level, selectedFiles, undefined, undefined,
            includeFullTrajectory, includeFullMemoryGraph, undefined, { streamObjects: true });
          // The members only exist once the records are split, and one detail that cannot
          // be split can make a member the importer refuses. Nothing is committed yet, so
          // answer 413 here instead of writing a 200 and then truncating the body (#1539).
          const oversizedMember = (input.trajectoryMembers ?? []).find((member) => member.byteLength > RESEARCH_PACKAGE_MAX_METADATA_BYTES);
          if (oversizedMember) {
            return sendError(response, 413,
              `The full trajectory has one detail of ${Math.ceil(oversizedMember.byteLength / (1024 * 1024))} MiB, larger than the ${Math.ceil(RESEARCH_PACKAGE_MAX_METADATA_BYTES / (1024 * 1024))} MiB a package member may hold, so this export cannot complete. Export again with the full trajectory turned off, or choose the necessary export level.`,
              RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE);
          }
          const packageFileName = ((sessionId ? store.getSession(sessionId)?.title : undefined) || input.source.title || projectId).trim().replace(/[\\/:*?"<>|]/g, "_").replace(/\s+/g, " ").slice(0, 120) || "科研会话";
          response.writeHead(200, {
            "cache-control": "no-store",
            "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(`${packageFileName}.sdresearch`)}`,
            "content-type": "application/octet-stream",
            "x-content-type-options": "nosniff",
          });
          const writeStarted = performance.now();
          let writeOk = false;
          try {
            await writeResearchPackage(input, response, sizeCap);
            writeOk = true;
          } catch (error) {
            // Headers are out already; a truncated body is the honest signal the client gets.
            response.destroy(error instanceof Error ? error : undefined);
          } finally {
            apiLog.info("research-package.stage", { projectId, sessionId, level, mode: "download",
              phase: "write", ms: Math.round((performance.now() - writeStarted) * 10) / 10, ok: writeOk });
          }
          return;
        }
        if (request.method === "POST" && researchPackageMatch[2] === "inspect") {
          // The archive lands on disk as it arrives and is parsed from there, so an
          // upload never becomes one resident buffer (#1152 stage 2).
          const upload = await createResearchPackageUpload(store.dataDir, "research-package-inspect");
          try {
            await readBytesToFile(request, RESEARCH_PACKAGE_UPLOAD_MAX_BYTES, "Research package", upload.packageFile);
            // Bound the unpacking by the disk the restore can hold, so a highly
            // compressible archive is refused before it fills the volume.
            const opening = await measurePackageCapacity(store.dataDir);
            // An inspect unpacks one copy and writes nothing else, so it is bounded at
            // `free / 2`; the restore's three extra copies would refuse it (#1216 review 3).
            const unpackBudget = researchPackageUnpackBudget(opening, RESEARCH_PACKAGE_MAX_MAX_BYTES, 1);
            const imported = await importResearchPackageStreamed(createReadStream(upload.packageFile), {
              objectDirectory: resolve(upload.directory, "objects"),
              maxBytes: unpackBudget,
            });
            // An inspect writes nothing after this point: the unpacked objects are the
            // ones the parser already wrote, and the upload file is the one it read.
            // Its disk was bounded by `researchPackageUnpackBudget` above, so charging
            // the restore's two remaining copies here would refuse a package that fits
            // (#1200 review 3).
            const inspection = {
              manifest: imported.manifest,
              packageChecksum: imported.receipt.packageChecksum,
              files: imported.manifest.inventory,
              recordsBytes: imported.receipt.importedRecordBytes,
              objectCount: imported.receipt.importedObjectCount,
              totalBytes: imported.manifest.inventory.reduce((sum, entry) => sum + entry.sizeBytes, 0),
              valid: true as const,
            };
            const { size } = await stat(upload.packageFile);
            if (!cacheInspectedResearchPackage(projectId, inspection.packageChecksum, { ...upload, sizeBytes: size }, imported))
              await rm(upload.directory, { recursive: true, force: true }).catch(() => undefined);
            sendJson(response, 200, inspection);
          } catch (error) {
            // The streamed parse stops at the measured free-disk budget: that is a disk
            // answer, not an internal failure. Measure before dropping the staged upload,
            // so the message compares what the package needs with the space it met.
            if ((error as { code?: string }).code === RESEARCH_PACKAGE_UNPACK_BUDGET_CODE) {
              const capacity = await measurePackageCapacity(store.dataDir);
              await rm(upload.directory, { recursive: true, force: true }).catch(() => undefined);
              const refusal = researchPackageBudgetRefusal((error as { unpackedBytes?: number }).unpackedBytes ?? 0, capacity.freeDiskBytes);
              return sendError(response, 507, refusal.message, RESEARCH_PACKAGE_UNPACK_BUDGET_CODE);
            }
            await rm(upload.directory, { recursive: true, force: true }).catch(() => undefined);
            throw error;
          }
          return;
        }
        if (request.method === "POST" && researchPackageMatch[2] === "import") {
          const checksum = url.searchParams.get("inspectionChecksum");
          const cached = checksum ? researchPackageInspectionCache.get(checksum) : undefined;
          const reusable = cached && cached.projectId === projectId && cached.expiresAt > Date.now() ? cached : undefined;
          if (cached && cached.expiresAt <= Date.now()) removeInspectedResearchPackage(checksum!);
          if (checksum && !reusable && Number(request.headers["content-length"] ?? "0") === 0) return sendError(response, 409, "Inspected package expired; upload it again");
          if (!reusable) {
            // Refuse before a long upload when the machine cannot hold the work, and
            // say what is missing rather than failing halfway through the restore.
            try {
              assertResearchPackageUploadCapacity(await measurePackageCapacity(store.dataDir),
                Number(request.headers["content-length"] ?? "0"));
            } catch (error) {
              return sendError(response, 507, error instanceof Error ? error.message : "Insufficient capacity",
                (error as { code?: string }).code);
            }
          }
          let source: ImportedPackageSource;
          let owned: string | undefined;
          let imported: ImportedResearchPackage;
          if (reusable) {
            // Pin the upload for this import: another inspect would evict the entry and
            // delete the directory the restore is still reading (#1200 review 6).
            reusable.pinned += 1;
            removeInspectedResearchPackage(checksum!);
            owned = reusable.directory;
            imported = reusable.imported;
            source = { imported, packageFile: reusable.packageFile };
          } else {
            const upload = await createResearchPackageUpload(store.dataDir, "research-package-import");
            owned = upload.directory;
            try {
              await readBytesToFile(request, RESEARCH_PACKAGE_UPLOAD_MAX_BYTES, "Research package", upload.packageFile);
              const opening = await measurePackageCapacity(store.dataDir);
              imported = await importResearchPackageStreamed(createReadStream(upload.packageFile), {
                objectDirectory: resolve(upload.directory, "objects"),
                maxBytes: researchPackageUnpackBudget(opening, RESEARCH_PACKAGE_MAX_MAX_BYTES),
              });
              source = { imported, packageFile: upload.packageFile };
            } catch (error) {
              if ((error as { code?: string }).code === RESEARCH_PACKAGE_UNPACK_BUDGET_CODE) {
                const capacity = await measurePackageCapacity(store.dataDir);
                await rm(upload.directory, { recursive: true, force: true }).catch(() => undefined);
                const refusal = researchPackageBudgetRefusal((error as { unpackedBytes?: number }).unpackedBytes ?? 0, capacity.freeDiskBytes);
                return sendError(response, 507, refusal.message, RESEARCH_PACKAGE_UNPACK_BUDGET_CODE);
              }
              await rm(upload.directory, { recursive: true, force: true }).catch(() => undefined);
              throw error;
            }
          }
          try {
            // The compressed upload says nothing about the unpacked work: check what the
            // restore will write and hold now that the archive has been parsed.
            try {
              assertResearchPackageRestoreCapacity(await measurePackageCapacity(store.dataDir),
                restoreSizeOf(imported.manifest.inventory, imported.receipt.importedRecordBytes));
            } catch (error) {
              return sendError(response, 507, error instanceof Error ? error.message : "Insufficient capacity",
                (error as { code?: string }).code);
            }
            sendJson(response, 201, await persistImportedResearchPackage(projectId, sessionId, source));
          } finally {
            // The restore has already copied the archive into its snapshot and read
            // every object it needed, so the upload is disposable now.
            if (owned) await rm(owned, { recursive: true, force: true }).catch(() => undefined);
          }
          return;
        }
        return sendError(response, 405, "Unsupported research package operation");
      }
      if (await handleCustomMcpRequest(request, response, url, platform.customMcpServers, () => readJson(request), { broker: mcpBroker, registry: mcpRegistry, store })) return;
      if (url.pathname === "/api/mcp/llm-wiki/settings") {
        if (request.method === "GET") { sendJson(response, 200, platform.customMcpServers.wikiSettings()); return; }
        if (request.method === "PUT") {
          try { sendJson(response, 200, await platform.customMcpServers.saveWikiSettings(await readJson(request))); }
          catch (error) { sendError(response, 400, error instanceof Error ? error.message : String(error)); }
          return;
        }
      }
      if (request.method === "GET" && url.pathname === "/api/mcp/sources") {
        // A source waiting for its local service is re-probed on this read:
        // starting that service changes no configuration, so the cached status
        // would otherwise stay `waiting` (LLM Wiki).
        if (mcpCatalog.listStatuses().some((status) => status.status === "waiting")) {
          await mcpCatalog.reprobeReadiness();
        }
        sendJson(response, 200, mcpRegistry.listManifests().map((manifest) => ({
          manifest,
          status: mcpCatalog.getStatus(manifest.id),
        })));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/mcp/sources/reload") {
        // [W31-④] reloadIfChanged: the shell's first-chat warmup fires this
        // right after boot, and an unconditional reload reset the connections
        // the boot refresh had just established (three stdio child processes
        // re-spawned for nothing). Real configuration changes still rebuild.
        sendJson(response, 200, {
          catalog: await mcpCatalog.reloadIfChanged(),
          sources: mcpCatalog.listStatuses(),
        });
        return;
      }
      const mcpSourceMatch = url.pathname.match(/^\/api\/mcp\/sources\/([^/]+)$/);
      if (mcpSourceMatch && request.method === "GET") {
        if (!mcpRegistry.has(mcpSourceMatch[1]!)) return sendError(response, 404, "MCP source not found");
        sendJson(response, 200, {
          manifest: mcpRegistry.get(mcpSourceMatch[1]!).manifest,
          status: mcpCatalog.getStatus(mcpSourceMatch[1]!),
        });
        return;
      }
      const mcpSourceStatusMatch = url.pathname.match(/^\/api\/mcp\/sources\/([^/]+)\/status$/);
      if (mcpSourceStatusMatch && request.method === "GET") {
        if (!mcpRegistry.has(mcpSourceStatusMatch[1]!)) return sendError(response, 404, "MCP source not found");
        sendJson(response, 200, mcpCatalog.getStatus(mcpSourceStatusMatch[1]!));
        return;
      }
      const mcpSourceToolsMatch = url.pathname.match(/^\/api\/mcp\/sources\/([^/]+)\/tools$/);
      if (mcpSourceToolsMatch && request.method === "GET") {
        if (!mcpRegistry.has(mcpSourceToolsMatch[1]!)) return sendError(response, 404, "MCP source not found");
        sendJson(response, 200, Object.values(mcpRegistry.get(mcpSourceToolsMatch[1]!).manifest.tools));
        return;
      }
      const mcpInvocationsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/mcp\/invocations$/);
      if (mcpInvocationsMatch && request.method === "GET") {
        if (!store.getSession(mcpInvocationsMatch[1]!)) return sendError(response, 404, "Session not found");
        sendJson(response, 200, await store.listMcpInvocations(mcpInvocationsMatch[1]!));
        return;
      }
      const mcpInvocationMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/mcp\/invocations\/([^/]+)$/);
      if (mcpInvocationMatch && request.method === "GET") {
        const invocation = (await store.listMcpInvocations(mcpInvocationMatch[1]!))
          .find((item) => item.id === mcpInvocationMatch[2]);
        if (!invocation) return sendError(response, 404, "MCP invocation not found");
        sendJson(response, 200, invocation);
        return;
      }
      const artifactPlansMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/mcp\/artifact-plans$/);
      if (artifactPlansMatch && request.method === "GET") {
        if (!store.getSession(artifactPlansMatch[1]!)) return sendError(response, 404, "Session not found");
        sendJson(response, 200, await store.listArtifactPlans(artifactPlansMatch[1]!));
        return;
      }
      const artifactCandidatesMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/mcp\/artifact-candidates$/);
      if (artifactCandidatesMatch && request.method === "GET") {
        const sessionId = artifactCandidatesMatch[1]!;
        if (!store.getSession(sessionId)) return sendError(response, 404, "Session not found");
        const candidates: Array<{ candidate: ArtifactCandidate; invocationId: string }> = [];
        for (const invocation of await store.listMcpInvocations(sessionId)) {
          if (invocation.status !== "succeeded" || !invocation.normalizedResult) continue;
          try {
            const result = JSON.parse(
              (await mcpBroker.cas.read(invocation.normalizedResult.hash)).toString("utf8"),
            ) as import("@sciencediscovery/schema").McpToolResult;
            for (const candidate of result.artifacts ?? []) candidates.push({ candidate, invocationId: invocation.id });
          } catch {
            // The immutable invocation remains auditable; malformed result objects are not offered for download.
          }
        }
        sendJson(response, 200, candidates);
        return;
      }
      if (artifactPlansMatch && request.method === "POST") {
        if (!store.getSession(artifactPlansMatch[1]!)) return sendError(response, 404, "Session not found");
        sendJson(response, 201, await artifactManager.prepare(
          artifactPlansMatch[1]!,
          await readJson<CreateArtifactPlanRequest>(request),
        ));
        return;
      }
      const artifactPlanMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/mcp\/artifact-plans\/([^/]+)$/);
      if (artifactPlanMatch && request.method === "GET") {
        const plan = (await store.listArtifactPlans(artifactPlanMatch[1]!))
          .find((item) => item.id === artifactPlanMatch[2]);
        if (!plan) return sendError(response, 404, "Artifact plan not found");
        sendJson(response, 200, plan);
        return;
      }
      const artifactPlanApprovalMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/mcp\/artifact-plans\/([^/]+)\/approve$/);
      if (artifactPlanApprovalMatch && request.method === "POST") {
        sendJson(response, 200, await artifactManager.approve(
          artifactPlanApprovalMatch[1]!,
          artifactPlanApprovalMatch[2]!,
        ));
        return;
      }
      const artifactJobsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/mcp\/artifact-jobs$/);
      if (artifactJobsMatch && request.method === "GET") {
        if (!store.getSession(artifactJobsMatch[1]!)) return sendError(response, 404, "Session not found");
        sendJson(response, 200, await store.listArtifactJobs(artifactJobsMatch[1]!));
        return;
      }
      const artifactJobMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/mcp\/artifact-jobs\/([^/]+)$/);
      if (artifactJobMatch && request.method === "GET") {
        const job = (await store.listArtifactJobs(artifactJobMatch[1]!))
          .find((item) => item.id === artifactJobMatch[2]);
        if (!job) return sendError(response, 404, "Artifact job not found");
        sendJson(response, 200, job);
        return;
      }
      const artifactJobActionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/mcp\/artifact-jobs\/([^/]+)\/(cancel|retry)$/);
      if (artifactJobActionMatch && request.method === "POST") {
        try {
          const job = artifactJobActionMatch[3] === "cancel"
            ? await artifactManager.cancel(artifactJobActionMatch[1]!, artifactJobActionMatch[2]!)
            : await artifactManager.retry(artifactJobActionMatch[1]!, artifactJobActionMatch[2]!);
          sendJson(response, 200, job);
        } catch (error) {
          if (!(error instanceof ArtifactDownloadCommitInProgressError)) throw error;
          sendError(response, 409, error.message, "ARTIFACT_DOWNLOAD_COMMITTING");
        }
        return;
      }
      const artifactExtractionJobsMatch = url.pathname.match(
        /^\/api\/sessions\/([^/]+)\/mcp\/artifact-extraction-jobs$/,
      );
      if (artifactExtractionJobsMatch && request.method === "GET") {
        if (!store.getSession(artifactExtractionJobsMatch[1]!)) {
          return sendError(response, 404, "Session not found");
        }
        sendJson(response, 200, await store.listArtifactExtractionJobs(artifactExtractionJobsMatch[1]!));
        return;
      }
      const artifactExtractionJobMatch = url.pathname.match(
        /^\/api\/sessions\/([^/]+)\/mcp\/artifact-extraction-jobs\/([^/]+)$/,
      );
      if (artifactExtractionJobMatch && request.method === "GET") {
        const job = (await store.listArtifactExtractionJobs(artifactExtractionJobMatch[1]!))
          .find((item) => item.id === artifactExtractionJobMatch[2]);
        if (!job) return sendError(response, 404, "Artifact extraction job not found");
        sendJson(response, 200, job);
        return;
      }
      const evidenceItemsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/evidence-items$/);
      if (evidenceItemsMatch && request.method === "GET") {
        if (!store.getSession(evidenceItemsMatch[1]!)) return sendError(response, 404, "Session not found");
        sendJson(response, 200, await store.listEvidenceItems(evidenceItemsMatch[1]!));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/search") {
        sendJson(response, 200, await searchWorkbench(store, url.searchParams.get("q") ?? "", {
          cas: provenanceRecorder.cas,
          limit: Number(url.searchParams.get("limit") ?? 250),
          offset: Number(url.searchParams.get("offset") ?? 0),
        }));
        return;
      }
      if (url.pathname === "/api/settings" && request.method === "GET") {
        sendJson(response, 200, store.getGlobalSettings());
        return;
      }
      if (url.pathname === "/api/settings" && request.method === "PUT") {
        sendJson(response, 200, await store.replaceGlobalSettings(await readJson<RuntimeSettingsOverrides>(request)));
        return;
      }
      if (url.pathname === "/api/settings/clear-model-if-current" && request.method === "POST") {
        const body = await readJson<{ modelId?: unknown }>(request);
        if (typeof body.modelId !== "string" || !body.modelId) throw new Error("modelId is required");
        sendJson(response, 200, await store.clearGlobalModelIfCurrent(body.modelId));
        return;
      }
      if (url.pathname === "/api/reviewer-specialist/settings" && request.method === "GET") {
        sendJson(response, 200, store.getReviewerSpecialistSettings());
        return;
      }
      if (url.pathname === "/api/reviewer-specialist/settings" && request.method === "PUT") {
        sendJson(response, 200, await store.updateReviewerSpecialistSettings(await readJson(request)));
        return;
      }
      if (url.pathname === "/api/timeout-settings" && request.method === "GET") {
        sendJson(response, 200, store.getTimeoutSettings());
        return;
      }
      if (url.pathname === "/api/timeout-settings" && request.method === "PUT") {
        sendJson(response, 200, await store.replaceTimeoutSettings(await readJson<SystemTimeoutSettings>(request)));
        return;
      }
      if (url.pathname === "/api/quota-settings" && request.method === "GET") {
        sendJson(response, 200, store.getQuotaSettings());
        return;
      }
      if (url.pathname === "/api/quota-settings" && request.method === "PUT") {
        sendJson(response, 200, await store.replaceQuotaSettings(await readJson<SystemQuotaSettings>(request)));
        return;
      }
      if (url.pathname === "/api/sandbox-network-settings" && request.method === "GET") {
        sendJson(response, 200, store.getSandboxNetworkSettings());
        return;
      }
      if (url.pathname === "/api/sandbox-network-settings" && request.method === "PUT") {
        const saved = await store.replaceSandboxNetworkSettings(await readJson<SandboxNetworkSettings>(request));
        // The policy is frozen into each Permission Epoch, so sessions that
        // rotated must drop the persistent kernels and shells started under
        // the previous policy. Best-effort: the runner's reuse key already
        // contains the epoch id, so a failed teardown cannot leak the old
        // policy into a later execution.
        for (const sessionId of saved.rotatedSessionIds) {
          await runnerClient
            .teardownKernels(sessionId, "Sandbox network access policy changed; persistent memory was lost")
            .catch((error: unknown) => {
              runLog.warn("sandbox_network_teardown_failed", {
                errorMessage: shortErrorMessage(error),
                sessionId,
              });
            });
        }
        sendJson(response, 200, saved.settings);
        return;
      }
      // GitHub access for sandboxed shell commands (#2460). GET only reports
      // whether a token is configured; PUT always answers the same shape and
      // never echoes the token. A changed token invalidates persistent shells
      // started under the old value: they receive GH_TOKEN once at launch, so
      // only a teardown makes the new credential (or its removal) effective.
      if (url.pathname === "/api/github-access-settings" && request.method === "GET") {
        sendJson(response, 200, store.getGithubAccessSettings());
        return;
      }
      if (url.pathname === "/api/github-access-settings" && request.method === "PUT") {
        const saved = await store.updateGithubAccessSettings(await readJson(request));
        if (saved.changed) {
          for (const project of store.listProjects()) {
            for (const session of store.listSessions(project.id, "all")) {
              if (session.archivedAt) continue;
              await runnerClient
                .teardownKernels(session.id, "GitHub access credential changed; persistent memory was lost")
                .catch((error: unknown) => {
                  runLog.warn("github_access_teardown_failed", {
                    errorMessage: shortErrorMessage(error),
                    sessionId: session.id,
                  });
                });
            }
          }
        }
        sendJson(response, 200, saved);
        return;
      }
      if (url.pathname === "/api/environment-source-settings" && request.method === "GET") {
        sendJson(response, 200, store.getEnvironmentSourceSettings());
        return;
      }
      if (url.pathname === "/api/environment-source-settings" && request.method === "PUT") {
        const body = await readJson<UpdateEnvironmentSourceSettingsRequest>(request);
        sendJson(response, 200, await store.updateEnvironmentSourceSettings(body));
        return;
      }
      if (url.pathname === "/api/proxy/settings" && request.method === "GET") {
        sendJson(response, 200, store.getProxySettings());
        return;
      }
      if (url.pathname === "/api/proxy/test" && request.method === "POST") {
        sendJson(response, 200, await testProxyConnectivity(await readJson(request)));
        return;
      }
      if (url.pathname === "/api/proxy/settings" && request.method === "PUT") {
        sendJson(response, 200, await store.updateProxySettings(await readJson<UpdateProxySettingsRequest>(request)));
        return;
      }
      if (url.pathname === "/api/proxy/servers" && request.method === "POST") {
        sendJson(response, 201, await store.createProxyServer(await readJson<CreateProxyServerRequest>(request)));
        return;
      }
      const proxyServerMatch = url.pathname.match(/^\/api\/proxy\/servers\/([^/]+)$/);
      if (proxyServerMatch && request.method === "PUT") {
        sendJson(response, 200, await store.updateProxyServer(
          decodePathParam(proxyServerMatch[1]!, "serverId"),
          await readJson<UpdateProxyServerRequest>(request),
        ));
        return;
      }
      if (proxyServerMatch && request.method === "DELETE") {
        const serverId = decodePathParam(proxyServerMatch[1]!, "serverId");
        await store.deleteProxyServer(serverId);
        sendJson(response, 200, { deleted: serverId });
        return;
      }
      if (url.pathname === "/api/mcp/proxy-policies" && request.method === "GET") {
        sendJson(response, 200, { policies: store.getMcpProxyPolicies() });
        return;
      }
      if (url.pathname === "/api/mcp/proxy-policies" && request.method === "PUT") {
        const policies = await store.updateMcpProxyPolicies(await readJson<UpdateMcpProxyPoliciesRequest>(request));
        sendJson(response, 200, { policies });
        return;
      }
      if (url.pathname === "/api/web/settings" && request.method === "GET") {
        sendJson(response, 200, { ...store.getWebSettings(), ...webBackends });
        return;
      }
      if (url.pathname === "/api/web/settings" && request.method === "PUT") {
        const updated = await store.updateWebSettings(await readJson<UpdateWebSettingsRequest>(request));
        await syncJiuwenSwarmWeb();
        sendJson(response, 200, { ...updated, ...webBackends });
        return;
      }
      // Hyperbot connection settings. The Windows and Linux packages connect to
      // an external headless Hyperbot service, and these routes are how the
      // product writes that connection into the data directory instead of
      // asking a normal installer user to set environment variables (#2173).
      // GET never returns the token or gateway token.
      if (url.pathname === "/api/hyperbot/connection" && request.method === "GET") {
        sendJson(response, 200, currentHyperbotConnection({
          dataDir: config.dataDir,
          enabled: agentExecutor === "hyperbot",
        }).status);
        return;
      }
      if (url.pathname === "/api/hyperbot/connection" && request.method === "PUT") {
        if (agentExecutor !== "hyperbot") {
          throw new ApiStatusError(409, "Hyperbot connection settings apply only when the Hyperbot backend is selected");
        }
        if (isManagedHyperbotConnection()) {
          throw new ApiStatusError(409, "The bundled Hyperbot connection is managed by the Docker container");
        }
        const body = await readJson<Record<string, unknown>>(request);
        if (body === null || typeof body !== "object" || Array.isArray(body)) {
          throw new ApiStatusError(400, "Hyperbot connection settings must be an object");
        }
        try {
          await writeHyperbotConnection({ dataDir: config.dataDir, patch: body as Parameters<typeof writeHyperbotConnection>[0]["patch"] });
        } catch (error) {
          throw new ApiStatusError(400, error instanceof Error ? error.message : String(error));
        }
        sendJson(response, 200, currentHyperbotConnection({
          dataDir: config.dataDir,
          enabled: true,
        }).status);
        return;
      }
      if (url.pathname === "/api/jiuwenswarm/language" && request.method === "PUT") {
        const body = await readJson<{ language?: unknown }>(request);
        const language = body.language === "zh-CN" || body.language === "zh" ? "zh" : body.language === "en" ? "en" : undefined;
        if (!language) throw new ApiStatusError(400, "language must be en or zh-CN");
        if (!jiuwenSwarm) {
          sendJson(response, 200, { applied: false, backend: "native", language });
          return;
        }
        if (language !== jiuwenSwarmLanguage) {
          try {
            await setJiuwenSwarmLanguage(jiuwenSwarm, language);
          } catch (error) {
            throw new ApiStatusError(502, error instanceof Error ? error.message : String(error));
          }
          jiuwenSwarmLanguage = language;
        }
        sendJson(response, 200, { applied: true, backend: "jiuwenswarm", language });
        return;
      }
      // Skills belong to the active backend: JiuwenSwarm's installed catalog,
      // or the skills Hyperbot stages from its own root. Both expose one on/off
      // switch per skill.
      if (url.pathname === "/api/jiuwenswarm/skills" && request.method === "GET") {
        if (!jiuwenSwarm) {
          if (agentExecutor === "hyperbot") {
            sendJson(response, 200, { backend: "hyperbot", skills: await listHyperbotSkills(hyperbotSkillsOptions()) });
            return;
          }
          sendJson(response, 200, { backend: "native", skills: [] });
          return;
        }
        try {
          sendJson(response, 200, { backend: "jiuwenswarm", skills: await listJiuwenSwarmSkills(jiuwenSwarm) });
        } catch (error) {
          throw new ApiStatusError(502, error instanceof Error ? error.message : String(error));
        }
        return;
      }
      // One write for a whole list (the page's "Enable all"/"Disable all"): every row a
      // page lists brings the name JiuwenSwarm knows it by, so this stays a single
      // request instead of one per skill, and only ids JiuwenSwarm does not have cost
      // the shared skills listing. `skills-batch` rather than a `/skills/state` child
      // because the by-name route below is one path segment wide and a skill may
      // itself be named `state`.
      if (url.pathname === "/api/jiuwenswarm/skills-batch" && request.method === "PUT") {
        if (!jiuwenSwarm && agentExecutor !== "hyperbot") throw new ApiStatusError(409, "Skills are switched only when JiuwenSwarm or Hyperbot is the agent backend");
        const body = await readJson<{ enabled?: unknown; targets?: unknown }>(request);
        if (typeof body.enabled !== "boolean") throw new ApiStatusError(400, "enabled must be true or false");
        if (!Array.isArray(body.targets) || body.targets.length > 1000) {
          throw new ApiStatusError(400, "targets must be an array of at most 1000 skills");
        }
        const targets = body.targets.map((raw): JiuwenSwarmSkillSwitchTarget => {
          if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
            throw new ApiStatusError(400, "each target must be an object");
          }
          const { name, skillId } = raw as { name?: unknown; skillId?: unknown };
          if (name === undefined && skillId === undefined) {
            throw new ApiStatusError(400, "a target needs a name or a skillId");
          }
          // Only the shape of the body is checked here. Whether the name can be
          // switched is a result for that target, because a listed JiuwenSwarm
          // name may carry a space or another script and must not fail the batch.
          if (name !== undefined && typeof name !== "string") {
            throw new ApiStatusError(400, "a name must be a string");
          }
          if (skillId !== undefined && (typeof skillId !== "string" || skillId === "")) {
            throw new ApiStatusError(400, "skillId must be a non-empty string");
          }
          return {
            ...(name === undefined ? {} : { name }),
            ...(skillId === undefined ? {} : { skillId }),
          };
        });
        sendJson(response, 200, {
          enabled: body.enabled,
          results: jiuwenSwarm
            ? await switchJiuwenSwarmSkills({
              bundledSkillIds: BUNDLED_SKILL_IDS,
              config: jiuwenSwarm,
              enabled: body.enabled,
              resolveSkill: (id) => {
                const snapshot = skillCatalog.resolve([id])[0];
                // `resolve` throws its own `Skill not found: <id>`, so this only
                // keeps the row's message named instead of a TypeError if a
                // catalog ever answers an empty list. The throw stays inside the
                // per-target try, which is what turns it into a result row.
                if (!snapshot) throw new Error(`Skill not found: ${id}`);
                return snapshot;
              },
              targets,
            })
            : await switchHyperbotSkills({ ...hyperbotSkillsOptions(), enabled: body.enabled, targets }),
        });
        return;
      }
      const jiuwenSwarmSkillMatch = url.pathname.match(/^\/api\/jiuwenswarm\/skills\/([^/]+)$/);
      if (jiuwenSwarmSkillMatch && request.method === "PUT") {
        if (!jiuwenSwarm && agentExecutor !== "hyperbot") throw new ApiStatusError(409, "Skills are switched only when JiuwenSwarm or Hyperbot is the agent backend");
        const body = await readJson<{ enabled?: unknown }>(request);
        if (typeof body.enabled !== "boolean") throw new ApiStatusError(400, "enabled must be true or false");
        const name = decodePathParam(jiuwenSwarmSkillMatch[1]!, "name");
        if (jiuwenSwarm) {
          try {
            await setJiuwenSwarmSkillEnabled(jiuwenSwarm, name, body.enabled);
          } catch (error) {
            throw new ApiStatusError(502, error instanceof Error ? error.message : String(error));
          }
        } else {
          try {
            await setHyperbotSkillEnabledByName({ ...hyperbotSkillsOptions(), enabled: body.enabled, name });
          } catch (error) {
            if (error instanceof HyperbotSkillNotFoundError) throw new ApiStatusError(404, error.message);
            throw error;
          }
        }
        sendJson(response, 200, { enabled: body.enabled, name });
        return;
      }
      const jiuwenSwarmSkillByIdMatch = url.pathname.match(/^\/api\/jiuwenswarm\/skills-by-id\/([^/]+)$/);
      if (jiuwenSwarmSkillByIdMatch && request.method === "PUT") {
        if (!jiuwenSwarm && agentExecutor !== "hyperbot") throw new ApiStatusError(409, "Skills are switched only when JiuwenSwarm or Hyperbot is the agent backend");
        const body = await readJson<{ enabled?: unknown }>(request);
        if (typeof body.enabled !== "boolean") throw new ApiStatusError(400, "enabled must be true or false");
        const skillId = decodePathParam(jiuwenSwarmSkillByIdMatch[1]!, "skillId");
        let snapshot: RuntimeSkillSnapshot;
        try {
          const resolved = skillCatalog.resolve([skillId])[0];
          // `resolve` drops a saved selection naming a bundled package that
          // failed to load, so it answers an empty list instead of throwing.
          // That package has no snapshot to import: answer 404 as for an id
          // that was never installed, not a TypeError the catch below would
          // report as HTTP 502.
          if (!resolved) throw new SkillCatalogError("SKILL_NOT_FOUND", `Skill not found: ${skillId}`);
          snapshot = resolved;
        } catch (error) {
          throw new ApiStatusError(404, error instanceof Error ? error.message : String(error));
        }
        if (!jiuwenSwarm) {
          const options = hyperbotSkillsOptions();
          const skills = await listHyperbotSkills(options);
          const existing = skills.find((skill) => skill.skillId === skillId);
          if (!existing) throw new ApiStatusError(404, `Skill not found: ${skillId}`);
          await setHyperbotSkillSwitches(options.statePath, [{ name: existing.name, enabled: body.enabled }]);
          sendJson(response, 200, { enabled: body.enabled, name: existing.name, skillId });
          return;
        }
        let existingName: string | undefined;
        try {
          for (const skill of await listJiuwenSwarmSkills(jiuwenSwarm)) {
            if (skill.skillId === skillId) {
              existingName = skill.name;
              break;
            }
          }
        } catch (error) {
          throw new ApiStatusError(502, error instanceof Error ? error.message : String(error));
        }
        if (existingName) {
          try {
            await setJiuwenSwarmSkillEnabled(jiuwenSwarm, existingName, body.enabled);
          } catch (error) {
            throw new ApiStatusError(502, error instanceof Error ? error.message : String(error));
          }
          sendJson(response, 200, { enabled: body.enabled, name: existingName, skillId });
          return;
        }
        // Persist a disable even before a default-enabled bundled skill is first used.
        if (!body.enabled && !BUNDLED_SKILL_IDS.some((id) => id === skillId)) {
          sendJson(response, 200, { enabled: false, name: null, skillId });
          return;
        }
        try {
          const name = await importJiuwenSwarmSkill(jiuwenSwarm, snapshot);
          await setJiuwenSwarmSkillEnabled(jiuwenSwarm, name, body.enabled);
          sendJson(response, 200, { enabled: body.enabled, name, skillId });
        } catch (error) {
          throw new ApiStatusError(502, error instanceof Error ? error.message : String(error));
        }
        return;
      }
      if (url.pathname === "/api/memory/settings" && request.method === "GET") {
        // 1C: merge the live sidecar health so the settings editor's badge
        // needs no independent polling. 3A: if a password is stored but the
        // sidecar is not healthy, best-effort re-push it once (self-heal the
        // "password saved but sidecar never received it" case — e.g. the
        // sidecar restarted after the API). Toggle off → disabled, no push.
        const details = store.getMemoryGraphSettings();
        let health = details.enabled
          ? await memoryGraphClient.health().catch(() => "degraded")
          : "disabled";
        if (details.enabled && details.backend === "neo4j") {
          // A sidecar that restarted after the API is back on its `local`
          // default and reports healthy: put it on the chosen backend again.
          const info = await memoryGraphClient.healthInfo();
          if (info.backend !== undefined && info.backend !== details.backend) {
            mgLog.info("GET /api/memory/settings: sidecar runs %s, re-pushing backend %s", info.backend, details.backend);
            await memoryGraphClient.pushBackend(details.backend).catch(() => undefined);
            health = await memoryGraphClient.health().catch(() => "degraded");
          }
        }
        if (details.enabled && details.backend === "neo4j" && details.hasNeo4jPassword && health !== "healthy") {
          const password = store.getMemoryGraphNeo4jPassword();
          if (password) {
            mgLog.info("GET /api/memory/settings: auto-repushing stored password (health=%s)", health);
            await memoryGraphClient.pushNeo4jPassword(password, { httpUri: details.neo4jHttp, user: details.neo4jUser }).catch((error: unknown) => {
              mgLog.warn("GET /api/memory/settings: auto-repush failed (non-fatal): %s",
                error instanceof Error ? error.message : String(error));
            });
            health = await memoryGraphClient.health().catch(() => "degraded");
          }
        }
        sendJson(response, 200, { ...details, memoryGraphStatus: health });
        return;
      }
      if (url.pathname === "/api/memory/settings" && request.method === "PUT") {
        const body = await readJson<UpdateMemoryGraphSettingsRequest>(request);
        const details = await store.updateMemoryGraphSettings(body);
        // 2B: storing the password does NOT flip enabled; the user toggles it
        // explicitly. Push to the sidecar when the password changed OR the
        // HTTP/user connection changed — either rebuilds the driver. The store
        // is the source of truth; send the stored http/user so the sidecar's
        // env-only http/user is overridden. Best-effort, non-fatal.
        if (body.backend !== undefined) {
          await memoryGraphClient.pushBackend(details.backend).catch((error: unknown) => {
            mgLog.warn("PUT /api/memory/settings: backend push failed (non-fatal): %s",
              error instanceof Error ? error.message : String(error));
          });
        }
        const passwordChanged = body.neo4jPassword !== undefined;
        const connectionChanged = body.neo4jHttp !== undefined || body.neo4jUser !== undefined;
        if (passwordChanged || connectionChanged) {
          // Resolve the password to push: the new value if provided (incl. null
          // = clear), else the stored one so a connection-only change rebuilds
          // the driver from the existing credential.
          const password: string | null = body.neo4jPassword !== undefined
            ? (body.neo4jPassword === null ? null : (body.neo4jPassword as string).trim() || null)
            : store.getMemoryGraphNeo4jPassword() ?? null;
          // Skip when there's nothing to push (no stored password and none set).
          if (passwordChanged || password !== null) {
            await memoryGraphClient
              .pushNeo4jPassword(password, {
                httpUri: connectionChanged ? details.neo4jHttp : undefined,
                user: connectionChanged ? details.neo4jUser : undefined,
              })
              .catch((error: unknown) => {
                mgLog.warn("PUT /api/memory/settings: credential push failed (non-fatal): %s",
                  error instanceof Error ? error.message : String(error));
              });
          }
        }
        const health = details.enabled
          ? await memoryGraphClient.health().catch(() => "degraded")
          : "disabled";
        sendJson(response, 200, { ...details, memoryGraphStatus: health });
        return;
      }
      if (url.pathname === "/api/settings/idea-tree" && request.method === "GET") {
        sendJson(response, 200, store.getIdeaTreeSettingsDetails() satisfies IdeaTreeSettingsDetails);
        return;
      }
      if (url.pathname === "/api/settings/idea-tree" && request.method === "PUT") {
        const body = await readJson<UpdateIdeaTreeSettingsRequest>(request);
        const updated = await store.updateIdeaTreeSettings(body);
        sendJson(response, 200, updated satisfies IdeaTreeSettingsDetails);
        return;
      }
      if (url.pathname === "/api/web/usage" && request.method === "GET") {
        sendJson(response, 200, webBroker.usage());
        return;
      }
      if (url.pathname === "/api/runtime-status" && request.method === "GET") {
        const runner = await runnerClient.status().catch((error: unknown) => ({
          activeExecutions: [] as [],
          error: error instanceof Error ? error.message : "Runner status is unavailable",
          kernels: [] as [],
          status: "unavailable" as const,
        }));
        const sessions: RuntimeSessionRun[] = [];
        for (const project of store.listProjects()) {
          for (const session of store.listSessions(project.id, "all")) {
            for (const run of await store.listSessionRuns(session.id)) {
              if (run.status !== "queued" && run.status !== "running" && run.status !== "blocked") continue;
              const active = getActiveSessionRun(session.id);
              sessions.push({
                lastActivityAt: active?.runId === run.id
                  ? active.lastActivityAt
                  : run.startedAt ?? run.createdAt,
                projectId: project.id,
                runId: run.id,
                sessionId: session.id,
                startedAt: run.startedAt ?? run.createdAt,
                status: run.status,
                title: session.title,
              });
            }
          }
        }
        sendJson(response, 200, {
          capturedAt: new Date().toISOString(),
          runner,
          sessions,
        } satisfies RuntimeStatus);
        return;
      }
      const legacyCancelRunMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/run\/cancel$/);
      if (legacyCancelRunMatch && request.method === "POST") {
        const sessionId = decodePathParam(legacyCancelRunMatch[1]!, "sessionId");
        await cancelCurrentSessionRun(response, store, sessionId, true, shellExecutionRunnerFor(sessionId));
        scheduleSessionRuns(store, runnerClient, provenanceRecorder, mcpBroker, webBroker, mcpRegistry, mcpCatalog,
          artifactManager, paperService, remoteCompute, skillCatalog, skillLibraryCatalog,
          ideaTreeAuthorities, ideaTreeRepository(sessionId), memoryGraphSink, sessionId,
          config, memoryGraphClient, evolveRuntimeFactory);
        return;
      }
      const teardownKernelMatch = url.pathname.match(/^\/api\/runtime-status\/kernels\/([^/]+)\/teardown$/);
      if (teardownKernelMatch && request.method === "POST") {
        const kernelId = decodePathParam(teardownKernelMatch[1]!, "kernelId");
        sendJson(response, 200, await runnerClient.teardownKernel(
          kernelId,
          "User cleared the persistent Kernel from Runtime status",
        ));
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/models") {
        // The stored limit is the model's own value; what a test waits for also
        // depends on the deployment. Report the resolved limit beside it, or a
        // client can only assume the product default and show a number the next
        // test will not use (#1750).
        sendJson(response, 200, store.listModels().map((profile) => ({
          ...profile,
          effectiveConnectivityTimeoutMs: resolveModelConnectivityTimeoutMs({ profileMs: profile.connectivityTimeoutMs }),
        })));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/runners") {
        sendJson(response, 200, await Promise.all(["local", ...store.listRemoteHosts().map((host) => host.id)]
          .map((id) => runnerTarget(store, runnerClient, remoteCompute, id, { reachability: "now" }))));
        return;
      }
      const runnerDetail = url.pathname.match(/^\/api\/runners\/([^/]+)$/);
      if (runnerDetail && request.method === "GET" && runnerDetail[1] !== "npu") {
        const id = decodePathParam(runnerDetail[1]!, "runnerId");
        if (id !== "local" && !store.getRemoteHost(id)) return sendError(response, 404, "Runner not found");
        sendJson(response, 200, await runnerTarget(store, runnerClient, remoteCompute, id, { reachability: "now" }));
        return;
      }
      if (request.method === "POST" && /^\/api\/runners\/local\/(connect|probe)$/.test(url.pathname)) {
        const target = await runnerTarget(store, runnerClient, remoteCompute, "local");
        sendJson(response, target.runnerStatus?.state === "ready" ? 200 : 503, target.runnerStatus);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/remote-hosts") {
        sendJson(response, 200, await Promise.all(store.listRemoteHosts().map(async (host) => {
          const runnerStatus = await remoteCompute.runnerStatusWithResources(host.id);
          // A connected Runner already proves the machine is up. Only ask the
          // machine itself when it is not connected, which is exactly when
          // "disconnected" would otherwise say nothing about the machine.
          const reachability = runnerStatus.state === "ready"
            ? undefined
            : remoteCompute.reachabilityNow(host);
          return { ...host, runnerStatus, ...(reachability ? { reachability } : {}) };
        })));
        return;
      }
      if (request.method === "POST" && ["/api/remote-hosts", "/api/runners"].includes(url.pathname)) {
        const body = await readJson<RegisterRemoteHostRequest>(request);
        sendJson(response, 201, await registerRemoteHost(body));
        return;
      }
      const remoteHostProbeMatch = url.pathname.match(/^\/api\/(?:remote-hosts|runners)\/([^/]+)\/probe$/);
      if (remoteHostProbeMatch && request.method === "POST") {
        const host = store.getRemoteHost(remoteHostProbeMatch[1]!);
        if (!host) return sendError(response, 404, "Remote host not found");
        sendJson(response, 200, host.connectionKind === "direct"
          ? await registerRemoteHost({
            id: host.id,
            alias: host.alias,
            connectionKind: "direct",
            ...(host.endpoint ? { endpoint: host.endpoint } : {}),
            runnerCommand: host.runnerCommand,
          })
          : await probeRegisteredSshHost(host.id, host.runnerCommand));
        return;
      }
      // Accepting a machine's key and replacing its credentials are settings
      // actions on the machine record; neither becomes a conversation card.
      const remoteHostTrustMatch = url.pathname.match(/^\/api\/remote-hosts\/([^/]+)\/trust-host-key$/);
      if (remoteHostTrustMatch && request.method === "POST") {
        const host = store.getRemoteHost(remoteHostTrustMatch[1]!);
        if (!host) return sendError(response, 404, "Remote host not found");
        if (host.connectionKind !== "ssh") return sendError(response, 409, "Only SSH machines have a host key");
        const body = await readJson<{ algorithm?: string; fingerprint?: string }>(request);
        const trusted = await store.trustRemoteHostKey(host.id, {
          algorithm: body.algorithm ?? "",
          fingerprint: body.fingerprint ?? "",
        });
        sendJson(response, 200, await probeRegisteredSshHost(trusted.id, trusted.runnerCommand));
        return;
      }
      const remoteHostCredentialsMatch = url.pathname.match(/^\/api\/remote-hosts\/([^/]+)\/credentials$/);
      if (remoteHostCredentialsMatch && request.method === "PUT") {
        const host = store.getRemoteHost(remoteHostCredentialsMatch[1]!);
        if (!host) return sendError(response, 404, "Remote host not found");
        if (host.connectionKind !== "ssh") return sendError(response, 409, "Only SSH machines have login credentials");
        const body = await readJson<{
          passphrase?: string | null;
          password?: string | null;
          privateKeyPath?: string | null;
          username?: string;
        }>(request);
        let privateKey: string | null | undefined;
        if (body.privateKeyPath === null) privateKey = null;
        else if (body.privateKeyPath) {
          privateKey = await readablePrivateKey(body.privateKeyPath);
          if (!privateKey) {
            return sendError(response, 400, `Could not read a private key at ${body.privateKeyPath}. Check the path and that ScienceDiscovery may read it, or generate a key for this machine.`);
          }
        }
        await store.registerRemoteHost({
          id: host.id,
          alias: host.alias,
          connectionKind: "ssh",
          ...(host.capabilities ? { capabilities: host.capabilities } : { error: host.error ?? "Not probed yet" }),
          ...(body.passphrase !== undefined ? { passphrase: body.passphrase } : {}),
          ...(body.password !== undefined ? { password: body.password } : {}),
          ...(privateKey !== undefined ? { privateKey } : {}),
          runnerCommand: host.runnerCommand,
          ...(body.username !== undefined ? { username: body.username } : {}),
        });
        if (body.privateKeyPath) await consumeStagedKey(config.dataDir, body.privateKeyPath);
        // The response is the result of a fresh probe with the credentials
        // just stored above. Returning the old error would make a successful
        // save look ineffective until the user manually refreshed the host.
        sendJson(response, 200, await probeRegisteredSshHost(host.id, host.runnerCommand));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/runners/npu") {
        // One place to read every Runner's cards: the local machine's inventory
        // is fetched live, remote ones ride along on their connection status.
        const local = await runnerClient.resources()
          .then((resources) => resources.npu ?? null)
          .catch(() => null);
        sendJson(response, 200, {
          local,
          selections: store.npuDeviceSelections(),
        } satisfies NpuRunnerSelectionsResponse);
        return;
      }
      const runnerNpuMatch = url.pathname.match(/^\/api\/runners\/([^/]+)\/npu-devices$/);
      if (runnerNpuMatch && request.method === "PUT") {
        const runnerId = decodePathParam(runnerNpuMatch[1]!, "runnerId");
        const body = await readJson<{ devices?: unknown }>(request);
        const devices = body.devices;
        if (!Array.isArray(devices) || devices.some((entry) => typeof entry !== "number")) {
          return sendError(response, 400, "Select NPU cards by their host index");
        }
        // Only cards being *added* are judged. A card that was usable when it
        // was ticked and has since been claimed elsewhere must still be
        // removable: judging the whole set would refuse the very request that
        // takes the unusable card out, and the operator could never get rid of
        // it. Removing needs no verdict — it grants nothing.
        const requested = [...new Set(devices as number[])].sort((left, right) => left - right);
        const previous = store.npuDeviceSelection(runnerId);
        const added = requested.filter((hostIndex) => !previous.includes(hostIndex));
        if (added.length > 0) {
          // Re-probed rather than read from a cache: a card's availability on a
          // shared machine changes by the minute, and this is the moment the
          // product promises the operator that a ticked card works.
          let inventory;
          try {
            inventory = runnerId === LOCAL_RUNNER_ID
              ? (await runnerClient.npuDevices({ refresh: true }))
              : (await remoteCompute.runnerClient(runnerId).npuDevices({ refresh: true }));
          } catch (error) {
            return sendError(response, 409, `Could not read the NPU cards of Runner ${runnerId}: ${
              error instanceof Error ? error.message : String(error)
            }`);
          }
          const resolved = resolveNpuSelection(added, inventory);
          if (resolved.rejected.length > 0) {
            return sendError(response, 409, resolved.rejected.map((entry) => entry.reason).join(" "));
          }
        }
        try {
          sendJson(response, 200, {
            devices: await store.setNpuDeviceSelection(runnerId, requested),
            runnerId,
          });
        } catch (error) {
          return sendError(response, 404, error instanceof Error ? error.message : "Runner not found");
        }
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/remote-hosts/key-files") {
        response.setHeader("Cache-Control", "no-store");
        try {
          sendJson(response, 200, await listSshKeyFiles(
            url.searchParams.get("path") || undefined, Number(url.searchParams.get("offset") ?? "0"),
          ));
        } catch (error) {
          sendError(response, 400, error instanceof Error ? error.message : "Could not browse key files");
        }
        return;
      }
      // Generate a key pair for a machine that may not be registered yet. The
      // response carries the public line the user installs on that machine and
      // a path to the private half; the material itself never reaches the
      // browser, and the staged file is removed once it is stored encrypted.
      if (request.method === "POST" && url.pathname === "/api/remote-hosts/generate-key") {
        const pair = generateSshKeyPair("sciencediscovery");
        sendJson(response, 200, {
          privateKeyPath: await stageGeneratedKey(config.dataDir, pair.privateKey),
          publicKey: pair.publicKey,
        });
        return;
      }
      // Prefill from an existing `ssh_config` entry. The product copies the
      // values into its own record; it does not connect through that file.
      if (request.method === "GET" && url.pathname === "/api/remote-hosts/ssh-config") {
        const alias = url.searchParams.get("alias");
        try {
          // Without an alias this lists what the user could import, so the
          // settings page can offer a choice instead of asking them to recall a
          // name. Neither form returns key material.
          sendJson(response, 200, alias
            ? await readSshConfigHost(config.sshConfigPath, alias)
            : await listSshConfigHosts(config.sshConfigPath));
        } catch (error) {
          return sendError(response, 400, error instanceof Error ? error.message : "Could not read the SSH configuration");
        }
        return;
      }
      const remoteHostMatch = url.pathname.match(/^\/api\/remote-hosts\/([^/]+)$/);
      if (remoteHostMatch && request.method === "DELETE") {
        await store.deleteRemoteHost(remoteHostMatch[1]!);
        await remoteCompute.disconnectRunner(remoteHostMatch[1]!);
        sendJson(response, 200, { deleted: remoteHostMatch[1] });
        return;
      }
      const remoteRunnerActionMatch = url.pathname.match(/^\/api\/(?:remote-hosts\/([^/]+)\/runner|runners\/([^/]+))\/(connect|disconnect)$/);
      if (remoteRunnerActionMatch && request.method === "POST") {
        const host = store.getRemoteHost(decodePathParam((remoteRunnerActionMatch[1] ?? remoteRunnerActionMatch[2])!, "host"));
        if (!host) return sendError(response, 404, "Remote host not found");
        if (remoteRunnerActionMatch[3] === "disconnect") {
          sendJson(response, 200, await remoteCompute.disconnectRunner(host.id));
          return;
        }
        const localVersion = (await runnerClient.health().catch(() => undefined))?.runnerVersion;
        const status: RemoteRunnerStatus = await remoteCompute.connectRunner(host, {
          ...(localVersion ? { localVersion } : {}),
          ...(host.connectionKind === "direct" ? { token: store.remoteHostToken(host.id) ?? "" } : {}),
        });
        if (status.hostKeyChallenge) {
          throw hostKeyError(new SshHostKeyUntrustedError(status.hostKeyChallenge, host.alias), host.id);
        }
        if (status.state === "ready") void store.shellExecutions.reconcilePending(host.id).catch(() => undefined);
        sendJson(response, status.state === "ready" ? 200 : 503, status);
        return;
      }
      // The connect above can take minutes while it deploys the Runner; this
      // is what the settings page polls to show the attempt's progress.
      const remoteConnectLogMatch = url.pathname.match(/^\/api\/runners\/([^/]+)\/connect-log$/)
        ?? url.pathname.match(/^\/api\/remote-hosts\/([^/]+)\/runner\/connect-log$/);
      if (remoteConnectLogMatch && request.method === "GET") {
        const hostId = decodePathParam(remoteConnectLogMatch[1]!, "hostId");
        if (hostId !== "local" && !store.getRemoteHost(hostId)) return sendError(response, 404, "Runner not found");
        sendJson(response, 200, { entries: remoteCompute.connectLog(hostId), hostId } satisfies RemoteConnectLog);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/connectors") {
        const webConnector: import("@sciencediscovery/schema").ConnectorManifest = {
          attributionTemplate: "",
          cacheTtlSeconds: 0,
          citationTemplate: "",
          codeHash: "web-builtin",
          commercialUseConstraints: "",
          dataClassification: "public",
          displayName: "Web",
          enabledByDefault: true,
          id: "web",
          inputSchemaVersion: "1",
          license: "",
          maxResponseBytes: 0,
          networkHosts: [],
          publisher: "ScienceDiscovery",
          redirectPolicy: "deny",
          requestedCapabilities: [],
          requestedSecrets: [],
          schemaVersion: "1",
          signature: null,
          termsUrl: "",
          trustLevel: "bundled",
          version: "1",
        };
        sendJson(response, 200, [...mcpRegistry.listManifests().map(mcpConnectorManifest), webConnector]);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/skills") {
        sendJson(response, 200, await Promise.all(skillCatalog.list().map(async (descriptor) => {
          if (!isIdeaTreeExecutorSkill(descriptor)) return descriptor;
          const resolved = await resolveInstalledExecutorCapability(descriptor.id);
          return { ...descriptor, ideaTreeExecutor: resolved.capability };
        })));
        return;
      }
      if (url.pathname.startsWith("/api/skill-libraries") || url.pathname.startsWith("/api/skill-library-proposals")) {
        if (await handleSkillLibraryRequest({ catalog: skillLibraryCatalog, request, response, url })) return;
      }
      if (url.pathname.startsWith("/api/skill-marketplace/")) {
        if (await handleSkillMarketplaceRequest({
          marketplace: skillMarketplace, request, response, url,
          // The same step every other import takes: a Skill the catalog did not
          // hold a moment ago becomes one a Project can select.
          onInstalled: () => store.setAvailableSkillIds(skillCatalog.ids()),
        })) return;
      }
      if (request.method === "GET" && url.pathname === "/api/skill-review-drafts") {
        sendJson(response, 200, skillCatalog.listReviewDrafts());
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/skill-review-drafts/merge") {
        sendJson(response, 200, await skillCatalog.mergeReviewDrafts(
          await readJson<MergeSkillReviewDraftsRequest>(request),
        ));
        return;
      }
      const skillReviewConfirmMatch = url.pathname.match(/^\/api\/skill-review-drafts\/([^/]+)\/confirm$/);
      if (skillReviewConfirmMatch && request.method === "POST") {
        const draftId = decodePathParam(skillReviewConfirmMatch[1]!, "draftId");
        const body = await readJson<ConfirmSkillReviewDraftRequest>(request);
        const requestedLibraryId = body.libraryId?.trim();
        const libraryId = requestedLibraryId || DEFAULT_WRITABLE_SKILL_LIBRARY_ID;
        if (libraryId === BUILT_IN_SKILL_LIBRARY_ID) {
          throw new SkillLibraryCatalogError("SKILL_LIBRARY_VALIDATION", "Built-in Skill Library is read-only");
        }
        const published = await skillCatalog.publishReviewDraft(draftId, body, async (prepared) => {
          if (!skillLibraryCatalog.get(libraryId)) {
            if (requestedLibraryId && libraryId !== DEFAULT_WRITABLE_SKILL_LIBRARY_ID) {
              throw new SkillLibraryCatalogError("SKILL_LIBRARY_NOT_FOUND", `Skill library not found: ${libraryId}`);
            }
            await skillLibraryCatalog.create({ id: libraryId, name: "Project Skills" });
          }
          return await skillLibraryCatalog.publishReviewedDraft(libraryId, draftId, prepared, body.sourceVersionId);
        });
        // The publication also installed the package into the catalog; that set is
        // what `resolveRuntimeSettings` resolves `all` mode from and what a run
        // stages, so every other catalog mutation refreshes it too.
        store.setAvailableSkillIds(skillCatalog.ids());
        sendJson(response, 201, published);
        return;
      }
      const skillReviewDraftMatch = url.pathname.match(/^\/api\/skill-review-drafts\/([^/]+)$/);
      if (skillReviewDraftMatch && request.method === "GET") {
        const draftId = decodePathParam(skillReviewDraftMatch[1]!, "draftId");
        const draft = await skillCatalog.getReviewDraft(draftId);
        if (!draft) throw new SkillCatalogError("SKILL_NOT_FOUND", `Skill review draft not found: ${draftId}`);
        sendJson(response, 200, draft);
        return;
      }
      if (skillReviewDraftMatch && request.method === "DELETE") {
        const draftId = decodePathParam(skillReviewDraftMatch[1]!, "draftId");
        await skillCatalog.discardReviewDraft(draftId);
        sendJson(response, 200, { discarded: draftId });
        return;
      }
      const codexConfigMatch = url.pathname.match(/^\/api\/subagents\/([^/]+)\/(?:codex-config|runtime-config)$/);
      if (codexConfigMatch && request.method === "POST") {
        const input = await readJson<{ inputId: string; apiKey: string; fallback?: boolean }>(request).catch(() => {
          throw new ApiStatusError(400, "Invalid Codex configuration request");
        });
        store.configureCodex(codexConfigMatch[1]!, input.inputId, input.apiKey, input.fallback);
        sendJson(response, 200, { configured: true });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/specialists") {
        sendJson(response, 200, store.listSpecialists());
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/specialists") {
        const body = await readJson<CreateSpecialistRequest>(request);
        await answerSpecialistRoute(response, request, url.pathname, 201, () => store.createSpecialist(body));
        return;
      }
      const specialistMatch = url.pathname.match(/^\/api\/specialists\/([^/]+)$/);
      if (specialistMatch && request.method === "PUT") {
        const body = await readJson<UpdateSpecialistRequest>(request);
        await answerSpecialistRoute(response, request, url.pathname, 200, () => store.updateSpecialist(specialistMatch[1]!, body));
        return;
      }
      if (specialistMatch && request.method === "DELETE") {
        await answerSpecialistRoute(response, request, url.pathname, 200, async () => {
          await store.deleteSpecialist(specialistMatch[1]!);
          return { deleted: specialistMatch[1] };
        });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/skills") {
        const detail = await skillCatalog.createPackage(await readJson<CreateSkillPackageRequest>(request));
        store.setAvailableSkillIds(skillCatalog.ids());
        sendJson(response, 201, detail);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/skills/import") {
        const upload = await readMultipartSkill(request);
        const onDuplicate = url.searchParams.get("onDuplicate");
        if (onDuplicate !== null && onDuplicate !== "rename") {
          throw new ApiStatusError(400, "onDuplicate must be rename when present");
        }
        const detail = await skillCatalog.import(
          upload.filename,
          upload.bytes,
          onDuplicate === "rename" ? { onDuplicate: "rename" } : {},
        );
        store.setAvailableSkillIds(skillCatalog.ids());
        sendJson(response, 201, detail);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/skills/import-git/jobs") {
        // The import runs in the API process, not in this request: the reader
        // may leave 设置 while the packages are installed.
        let job;
        try {
          job = startGitSkillImportJob(
            skillCatalog,
            await readJson<StartGitSkillImportJobRequest>(request),
            () => store.setAvailableSkillIds(skillCatalog.ids()),
          );
        } catch (error) {
          if (error instanceof Error && /already running/.test(error.message)) {
            throw new ApiStatusError(409, error.message);
          }
          throw error;
        }
        sendJson(response, 202, job);
        return;
      }
      const gitImportJobMatch = url.pathname.match(/^\/api\/skills\/import-git\/jobs\/([^/]+)$/);
      if (gitImportJobMatch) {
        const jobId = decodePathParam(gitImportJobMatch[1]!, "jobId");
        if (request.method === "GET") {
          const job = getGitSkillImportJob(jobId);
          if (!job) throw new ApiStatusError(404, "Git Skill import job not found");
          sendJson(response, 200, job);
          return;
        }
        if (request.method === "DELETE") {
          const job = cancelGitSkillImportJob(jobId);
          if (!job) throw new ApiStatusError(404, "Git Skill import job not found");
          sendJson(response, 202, job);
          return;
        }
      }
      if (request.method === "POST" && url.pathname === "/api/skills/import-git/inspect") {
        // The dialog's 取消 closes this request; the clone and the fetches
        // behind it stop with it rather than running to completion for a
        // reader who is no longer there.
        const stop = new AbortController();
        response.once("close", () => {
          if (!response.writableEnded) stop.abort();
        });
        try {
          sendJson(response, 200, await skillCatalog.inspectGitRepository(
            await readJson<InspectGitSkillRepositoryRequest>(request),
            { signal: stop.signal },
          ));
        } catch (error) {
          // Nobody is waiting for an answer to a request they closed.
          if ((error as { name?: unknown } | undefined)?.name === "AbortError") return;
          throw error;
        }
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/skills/import-git/review") {
        sendJson(response, 201, await skillCatalog.createGitReviewDrafts(
          await readJson<CreateGitSkillReviewDraftsRequest>(request),
        ));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/skills/import-git") {
        const detail = await skillCatalog.importFromGit(await readJson<ImportSkillFromGitRequest>(request));
        store.setAvailableSkillIds(skillCatalog.ids());
        sendJson(response, 201, detail);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/skills/drafts/dialogue") {
        sendJson(response, 200, createDialogueSkillDraft(await readJson<CreateSkillDialogueDraftRequest>(request)));
        return;
      }
      const sessionSkillDraftMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/skills\/distill$/);
      if (sessionSkillDraftMatch && request.method === "POST") {
        const sessionId = sessionSkillDraftMatch[1]!;
        const session = await store.getSessionDetail(sessionId);
        if (!session) return sendError(response, 404, "Session not found");
        sendJson(response, 200, createSessionSkillDraft({
          messages: session.messages,
          request: await readJson<DistillSessionSkillRequest>(request),
          runs: await store.listExecutionRuns(sessionId),
          sessionTitle: session.title,
        }));
        return;
      }

      const skillDeletionImpactMatch = url.pathname.match(/^\/api\/skills\/([^/]+)\/deletion-impact$/);
      if (skillDeletionImpactMatch && request.method === "GET") {
        const skillId = decodePathParam(skillDeletionImpactMatch[1]!, "skillId");
        const skill = skillCatalog.get(skillId);
        if (!skill) throw new SkillCatalogError("SKILL_NOT_FOUND", `Skill not found: ${skillId}`);
        const impact = store.getSkillDeletionImpact(skillId);
        const ideaTreeReferences = skill.ideaTreeExecutor
          ? await ideaTreeSkillDeletionReferences(store, skillId)
          : [];
        impact.references = [...new Map([...impact.references, ...ideaTreeReferences]
          .map((reference) => [`${reference.scope}:${reference.id}`, reference])).values()];
        sendJson(response, 200, impact);
        return;
      }

      const skillVersionMatch = url.pathname.match(/^\/api\/skills\/([^/]+)\/versions\/([^/]+)$/);
      if (skillVersionMatch && request.method === "GET") {
        sendJson(response, 200, await skillCatalog.getSkillVersion(
          decodePathParam(skillVersionMatch[1]!, "skillId"),
          decodePathParam(skillVersionMatch[2]!, "version"),
        ));
        return;
      }
      const skillVersionsMatch = url.pathname.match(/^\/api\/skills\/([^/]+)\/versions$/);
      if (skillVersionsMatch && request.method === "GET") {
        sendJson(response, 200, await skillCatalog.listSkillVersions(decodePathParam(skillVersionsMatch[1]!, "skillId")));
        return;
      }

      const skillFileRenameMatch = url.pathname.match(/^\/api\/skills\/([^/]+)\/files\/(.+)\/rename$/);
      if (skillFileRenameMatch && request.method === "POST") {
        sendJson(response, 200, await skillCatalog.renameFile(
          decodePathParam(skillFileRenameMatch[1]!, "skillId"),
          decodePathParam(skillFileRenameMatch[2]!, "filePath"),
          await readJson<RenameSkillFileRequest>(request),
        ));
        return;
      }

      const skillFileMatch = url.pathname.match(/^\/api\/skills\/([^/]+)\/files\/(.+)$/);
      if (skillFileMatch && request.method === "PUT") {
        sendJson(response, 200, await skillCatalog.updateFile(
          decodePathParam(skillFileMatch[1]!, "skillId"),
          decodePathParam(skillFileMatch[2]!, "filePath"),
          await readJson<UpdateSkillFileRequest>(request),
        ));
        return;
      }
      if (skillFileMatch && request.method === "DELETE") {
        sendJson(response, 200, await skillCatalog.deleteFile(
          decodePathParam(skillFileMatch[1]!, "skillId"),
          decodePathParam(skillFileMatch[2]!, "filePath"),
          await readJson<DeleteSkillFileRequest>(request),
        ));
        return;
      }

      const skillMarkdownMatch = url.pathname.match(/^\/api\/skills\/([^/]+)\/skill-md$/);
      if (skillMarkdownMatch && request.method === "GET") {
        sendJson(response, 200, skillCatalog.readSkillMarkdown(decodePathParam(skillMarkdownMatch[1]!, "skillId")));
        return;
      }
      if (skillMarkdownMatch && request.method === "PUT") {
        sendJson(response, 200, await skillCatalog.updateSkillMarkdown(
          decodePathParam(skillMarkdownMatch[1]!, "skillId"),
          await readJson<UpdateSkillMarkdownRequest>(request),
        ));
        return;
      }

      const skillResourceMatch = url.pathname.match(/^\/api\/skills\/([^/]+)\/resources\/(.+)$/);
      if (skillResourceMatch && request.method === "GET") {
        sendJson(response, 200, skillCatalog.readCurrentResource(
          decodePathParam(skillResourceMatch[1]!, "skillId"),
          decodePathParam(skillResourceMatch[2]!, "resourcePath"),
        ));
        return;
      }

      const skillPackageMatch = url.pathname.match(/^\/api\/skills\/([^/]+)\/package$/);
      if (skillPackageMatch && request.method === "GET") {
        const archive = skillCatalog.exportPackage(decodePathParam(skillPackageMatch[1]!, "skillId"));
        response.writeHead(200, {
          "cache-control": "no-store",
          "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(archive.filename)}`,
          "content-length": String(archive.bytes.byteLength),
          "content-type": "application/zip",
          "x-content-type-options": "nosniff",
        });
        response.end(archive.bytes);
        return;
      }

      const skillMatch = url.pathname.match(/^\/api\/skills\/([^/]+)$/);
      if (skillMatch && request.method === "GET") {
        const skillId = decodePathParam(skillMatch[1]!, "skillId");
        const detail = skillCatalog.get(skillId);
        if (!detail) throw new SkillCatalogError("SKILL_NOT_FOUND", `Skill not found: ${skillId}`);
        sendJson(response, 200, detail);
        return;
      }
      if (skillMatch && request.method === "PUT") {
        const skillId = decodePathParam(skillMatch[1]!, "skillId");
        sendJson(response, 200, await skillCatalog.update(skillId, await readJson<UpdateSkillRequest>(request)));
        return;
      }
      if (skillMatch && request.method === "DELETE") {
        const skillId = decodePathParam(skillMatch[1]!, "skillId");
        const skill = skillCatalog.get(skillId);
        if (!skill) throw new SkillCatalogError("SKILL_NOT_FOUND", `Skill not found: ${skillId}`);
        const impact: SkillDeletionImpact = store.getSkillDeletionImpact(skillId);
        const ideaTreeReferences = skill.ideaTreeExecutor
          ? await ideaTreeSkillDeletionReferences(store, skillId)
          : [];
        impact.references = [...new Map([...impact.references, ...ideaTreeReferences]
          .map((reference) => [`${reference.scope}:${reference.id}`, reference])).values()];
        if (impact.references.length) {
          throw new SkillCatalogError("SKILL_CONFLICT", `Skill is referenced by ${impact.references.length} runtime settings document(s)`);
        }
        await skillCatalog.delete(skillId);
        store.setAvailableSkillIds(skillCatalog.ids());
        // A deleted package id starts again at revision 1 if recreated; do not
        // let a new package inherit the old one's disabled switch.
        await forgetHyperbotSkillSwitch(hyperbotSkillsStatePath(config.dataDir), skillId);
        sendJson(response, 200, { deleted: skillId });
        return;
      }
      const runnerManagement = url.pathname.match(/^\/api\/(?:remote-hosts|runners)\/([^/]+)\/(environment-setup|environment-revisions|environments(?:\/(?:validate-external|[^/]+(?:\/(?:install|uninstall|authorization))?))?|workspaces(?:\/[^/]+(?:\/files)?)?)$/);
      if (runnerManagement) {
        const hostId = decodePathParam(runnerManagement[1]!, "hostId");
        const host = store.getRemoteHost(hostId);
        if (hostId !== "local" && !host) return sendError(response, 404, "Runner not found");
        const operation = runnerManagement[2]!;
        if (operation === "workspaces" && request.method === "GET") {
          sendJson(response, 200, await runnerWorkspaceBindings(store, hostId));
          return;
        }
        let target: RunnerClient;
        try { target = hostId === "local" ? runnerClient : remoteCompute.runnerClient(hostId); }
        catch (error) { return sendError(response, 503, error instanceof Error ? error.message : "Connect this Runner first"); }
        const workspaceFiles = operation.match(/^workspaces\/([^/]+)\/files$/);
        if (workspaceFiles && request.method === "GET") {
          const sessionId = decodePathParam(workspaceFiles[1]!, "sessionId");
          const binding = (await runnerWorkspaceBindings(store, hostId)).find((item) => item.sessionId === sessionId);
          if (!binding) return sendError(response, 404, "Workspace binding not found");
          const files = hostId === "local" ? await listWorkspaceFiles(store, sessionId)
            : await target.listRemoteWorkspaceFiles(binding.workspaceKey);
          sendJson(response, 200, { runnerId: hostId, workspaceKey: binding.workspaceKey, files });
          return;
        }
        if (operation.startsWith("workspaces/") && request.method === "DELETE") {
          const sessionId = decodePathParam(operation.slice("workspaces/".length), "sessionId");
          store.assertSessionWritable(sessionId);
          const binding = (await runnerWorkspaceBindings(store, hostId)).find((item) => item.sessionId === sessionId);
          if (!binding) return sendError(response, 404, "Workspace binding not found");
          if (await sessionHasActiveRun(store, sessionId)) return sendError(response, 409, "Cannot delete a remote workspace during an active run");
          if (hostId === "local") return sendError(response, 409, "Manage the built-in workspace through its Session; the Session owns its lifecycle");
          await target.deleteRemoteWorkspace(binding.workspaceKey);
          sendJson(response, 200, { deleted: true });
          return;
        }
        const body = request.method === "POST" || (request.method === "PUT" && operation.endsWith("/authorization"))
          ? await readJson(request) : undefined;
        const result = await manageRunnerEnvironment(target, store, operation, request.method ?? "GET", body);
        // Mirroring the built-in catalog lists the Runner's environments, which the Runner
        // refuses until its setup reaches ready. Setup queries exist to report the states
        // before that — not-configured, installing, failed — so they must not carry that
        // refusal; every other operation already needs a ready Runner to have succeeded.
        const setupState = operation === "environment-setup" ? (result as ScientificEnvironmentSetup).state : undefined;
        if (hostId === "local" && (setupState === undefined || setupState === "ready")) {
          await syncScientificEnvironmentCatalog(store, runnerClient, provenanceRecorder);
        }
        sendJson(response, request.method === "POST" ? 201 : 200, result);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/environment-revisions") {
        const health = await runnerClient.health().catch(() => undefined);
        if (health?.scientificEnvs?.available) {
          await syncScientificEnvironmentCatalog(store, runnerClient, provenanceRecorder);
        }
        sendJson(response, 200, store.listEnvironmentRevisions());
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/environment-setup") {
        sendJson(response, 200, await runnerClient.getEnvironmentSetup());
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/environment-setup") {
        const setup: ScientificEnvironmentSetup = await runnerClient.setupScientificEnvironments();
        if (setup.state === "ready") await syncScientificEnvironmentCatalog(store, runnerClient, provenanceRecorder);
        sendJson(response, 200, setup);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/environments/default") {
        sendJson(response, 200, { environmentId: store.getDefaultExternalEnvironmentId() ?? null });
        return;
      }
      if (request.method === "PUT" && url.pathname === "/api/environments/default") {
        const body = await readJsonValue<{ environmentId?: unknown }>(request);
        if (body?.environmentId !== undefined && body.environmentId !== null
          && typeof body.environmentId !== "string") {
          return sendError(response, 400, "environmentId must be a string or null");
        }
        const environmentId = typeof body?.environmentId === "string" && body.environmentId.trim()
          ? body.environmentId.trim()
          : undefined;
        if (environmentId) {
          const environment = store.listEnvironments().find((candidate) => candidate.id === environmentId);
          if (!environment || environment.kind !== "external") {
            return sendError(response, 400, "Default environment must be an external environment");
          }
          if (environment.status !== undefined && environment.status !== "ready") {
            return sendError(response, 400, `Environment ${environmentId} is ${environment.status}`);
          }
        }
        await store.setDefaultExternalEnvironmentId(environmentId);
        sendJson(response, 200, { environmentId: environmentId ?? null });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/environments") {
        const health = await runnerClient.health();
        // External environments are usable before the managed starter is ready;
        // only refuse when neither route is available.
        if (!health.scientificEnvs?.available && !health.scientificEnvs?.external?.supported) {
          return sendError(response, 503, health.scientificEnvs?.unavailableReason ?? "Scientific environments are unavailable");
        }
        await syncScientificEnvironmentCatalog(store, runnerClient, provenanceRecorder);
        sendJson(response, 200, store.listEnvironments());
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/environments/validate-external") {
        const body = await readJsonValue<{ interpreterPath?: unknown }>(request);
        if (typeof body?.interpreterPath !== "string" || !body.interpreterPath.trim()) {
          return sendError(response, 400, "interpreterPath is required");
        }
        sendJson(response, 200, await runnerClient.validateExternalEnvironment(body.interpreterPath));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/environments") {
        const body = await readJson<CreateEnvironmentRequest>(request);
        const environment = await runnerClient.createEnvironment(body);
        await syncScientificEnvironmentCatalog(store, runnerClient, provenanceRecorder);
        sendJson(response, 201, environment);
        return;
      }
      const environmentAuthorizationMatch = url.pathname.match(/^\/api\/environments\/([^/]+)\/authorization$/);
      if (environmentAuthorizationMatch && request.method === "PUT") {
        const body = await readJsonValue<{ authorized?: unknown }>(request);
        if (typeof body?.authorized !== "boolean") return sendError(response, 400, "authorized must be a boolean");
        const environmentId = decodePathParam(environmentAuthorizationMatch[1]!, "environmentId");
        sendJson(response, 200, await runnerClient.setExternalEnvironmentAuthorization(environmentId, body.authorized));
        return;
      }
      const environmentInstallMatch = url.pathname.match(/^\/api\/environments\/([^/]+)\/install$/);
      if (environmentInstallMatch && request.method === "POST") {
        const body = await readJsonValue<InstallEnvironmentRequest>(request);
        const packages = readEnvironmentPackages(body);
        const environmentId = decodePathParam(environmentInstallMatch[1]!, "environmentId");
        if (packages.some((value) => value.trim().toLowerCase().endsWith(".whl"))) {
          return sendError(
            response,
            400,
            "Local wheel paths require an Agent Session workspace; settings installs accept package name specifications only",
          );
        }
        // Browser callers have no trusted Session workspace context. Rebuild the
        // public request so an extra workspaceRoot field cannot escape into Runner.
        const revision = await runnerClient.installEnvironment(
          environmentId,
          resolveEnvironmentInstallRequest(body, store.getEnvironmentSourceSettings()),
        );
        await syncScientificEnvironmentCatalog(store, runnerClient, provenanceRecorder);
        const environment = store.listEnvironments().find((candidate) => candidate.id === environmentId);
        if (!environment) throw new Error("Installed environment disappeared from the runner catalog");
        sendJson(response, 201, { environment, revision, status: "succeeded" });
        return;
      }
      const environmentUninstallMatch = url.pathname.match(/^\/api\/environments\/([^/]+)\/uninstall$/);
      if (environmentUninstallMatch && request.method === "POST") {
        const body = await readJsonValue<UninstallEnvironmentRequest>(request);
        const packages = readEnvironmentPackages(body);
        const environmentId = decodePathParam(environmentUninstallMatch[1]!, "environmentId");
        const revision = await runnerClient.uninstallEnvironment(environmentId, { packages });
        await syncScientificEnvironmentCatalog(store, runnerClient, provenanceRecorder);
        const environment = store.listEnvironments().find((candidate) => candidate.id === environmentId);
        if (!environment) throw new Error("Updated environment disappeared from the runner catalog");
        sendJson(response, 201, { environment, revision, status: "succeeded" });
        return;
      }
      const environmentMatch = url.pathname.match(/^\/api\/environments\/([^/]+)$/);
      if (environmentMatch && request.method === "DELETE") {
        const environmentId = decodePathParam(environmentMatch[1]!, "environmentId");
        await runnerClient.deleteEnvironment(environmentId);
        if (store.getDefaultExternalEnvironmentId() === environmentId) {
          await store.setDefaultExternalEnvironmentId(undefined);
        }
        await syncScientificEnvironmentCatalog(store, runnerClient, provenanceRecorder);
        sendJson(response, 200, { deleted: environmentId });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/models") {
        const body = await readJson<CreateModelProfileRequest>(request);
        sendJson(response, 201, await store.createModel(body));
        return;
      }

      const modelConnectivityMatch = url.pathname.match(/^\/api\/models\/([^/]+)\/test$/);
      if (modelConnectivityMatch && request.method === "POST") {
        const modelId = decodePathParam(modelConnectivityMatch[1]!, "modelId");
        const savedProfile = store.getModel(modelId);
        if (!savedProfile) return sendError(response, 404, "Model not found");
        // Store edits mutate the saved object. Keep the approved revision frozen
        // for every dispatch, including later compatibility-matrix requests.
        const profile = { ...savedProfile };
        let consent: { consent?: boolean; compatibility?: boolean; connectivityTimeoutMs?: number; expectedDestination?: unknown };
        try {
          consent = await readJson<typeof consent>(request);
        } catch (error) {
          if (error instanceof Error && error.message === "Request body must be valid JSON") return sendError(response, 400, "Model checks require JSON consent. Refresh the page and confirm the model check before retrying.");
          throw error;
        }
        if (!consent || typeof consent !== "object" || Array.isArray(consent)) return sendError(response, 400, "Model checks require JSON consent");
        if (consent.consent !== true) return sendError(response, 400, "Explicit consent is required: model checks may consume paid tokens");
        if (consent.connectivityTimeoutMs !== undefined && (typeof consent.connectivityTimeoutMs !== "number" || !Number.isFinite(consent.connectivityTimeoutMs))) return sendError(response, 400, "The connectivity timeout must be a number of milliseconds");
        const frozenDestination = modelDestination(profile).endpointTarget;
        const destinationMatches = matchesManualModelDestination(profile, consent.expectedDestination);
        if (consent.expectedDestination !== undefined && !destinationMatches) return sendError(response, 409, "The model destination or revision changed. Reopen the model settings before testing again.");
        const timeoutMs = resolveModelConnectivityTimeoutMs({ requestMs: consent.connectivityTimeoutMs, profileMs: profile.connectivityTimeoutMs });
        // The limit is part of the identity of the run: the result names the
        // limit it was measured under, so two overlapping tests with different
        // limits must not share one probe and then store their own deadline
        // beside it. Requests with the same limit still coalesce.
        const tested = await modelConnectivityTests.run(`${modelId}:${profile.updatedAt}:${consent.compatibility === true}:${timeoutMs}`, () => testModelConnectivity({
          compatibility: consent.compatibility === true,
          allowMissingToken: store.modelAllowsMissingToken(profile),
          timeoutMs,

          apiToken: store.getModelApiToken(modelId),
          profile,
          beforeDispatch: () => {
            const current = store.getModel(modelId);
            if (!current || current.updatedAt !== profile.updatedAt || modelDestination(current).endpointTarget !== frozenDestination) throw new Error("MODEL_DESTINATION_CHANGED");
          },
          resolveProxy: () => resolveProxyForUrl(store.resolveProxy(profile.proxyPolicy), profile.baseUrl),
        }));
        // Keep success and failure alike, and write before answering: a returned
        // result that was never stored is the state the row would later
        // contradict. If the catalog write itself fails, the probe is already
        // paid for and is still the answer the reader waited for: warn and
        // return it, because the record is diagnostic and the next test
        // rewrites it.
        try {
          await store.recordModelConnectivityTest(modelId, {
            ...tested,
            destination: { ...resolvedConnectivityEndpoint(profile), baseUrl: profile.baseUrl },
            timeoutMs,
          });
        } catch (error) {
          apiLog.warn("model_connectivity_record_failed", { errorMessage: shortErrorMessage(error), modelId });
        }
        sendJson(response, 200, tested);
        return;
      }

      const modelTestResultMatch = url.pathname.match(/^\/api\/models\/([^/]+)\/test-result$/);
      if (modelTestResultMatch && request.method === "DELETE") {
        const modelId = decodePathParam(modelTestResultMatch[1]!, "modelId");
        if (!store.getModel(modelId)) return sendError(response, 404, "Model not found");
        await store.clearModelConnectivityTest(modelId);
        sendJson(response, 200, { cleared: true });
        return;
      }

      const modelMatch = url.pathname.match(/^\/api\/models\/([^/]+)$/);
      if (modelMatch && request.method === "PUT") {
        const body = await readJson<UpdateModelProfileRequest>(request);
        sendJson(response, 200, await store.updateModel(modelMatch[1]!, body));
        return;
      }
      if (modelMatch && request.method === "DELETE") {
        const body = await readOptionalJson<{ replacementModelId?: unknown }>(request);
        const replacementModelId = extractReplacementModelId(body);
        await store.deleteModel(modelMatch[1]!, replacementModelId);
        sendJson(response, 200, { deleted: modelMatch[1] });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/model-catalog") {
        sendJson(response, 200, modelCatalog.details);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/model-catalog/refresh") {
        try {
          // The catalog is a plain HTTPS download, so it follows the global
          // default proxy rather than any single provider's policy.
          sendJson(response, 200, await modelCatalog.refresh(await store.resolveDefaultProxy()));
        } catch (error) {
          if (error instanceof ModelCatalogFetchError) {
            // The previously installed snapshot is still in place; say what
            // failed so the user can act on it.
            throw new ApiStatusError(502, error.message);
          }
          throw error;
        }
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/providers") {
        sendJson(response, 200, { presets: MODEL_PROVIDER_PRESETS, providers: store.listProviders() });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/providers") {
        const body = await readJson<CreateModelProviderRequest>(request);
        sendJson(response, 201, await store.createProvider(body));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/providers/test-connection") {
        // 测试连接 in the add-model form and the first-run wizard probes the
        // values typed there. Build the candidate profile in memory and ask the
        // endpoint directly: unlike `POST /api/models/:id/test` this route has
        // no saved profile and never creates one, so closing the dialog (取消,
        // X, Escape, 返回上一步) cannot leave a provider or a model behind or
        // rotate the key of a provider the reader never saved.
        const body = await readJson<TestModelConnectionRequest>(request);
        if (body.consent !== true) return sendError(response, 400, "Explicit consent is required: model checks may consume paid tokens");
        // This is public API surface, so a malformed body is the caller's error,
        // not an unclassified runtime fault. Check every field the route (or the
        // validator and token normalizer it calls) reads before using it: a
        // non-string `name` used to reach `cleanLabel(...).trim()` and a
        // non-string `model` used to reach `body.model.trim()`, both answering
        // 500 for input that the save path rejects as a client error.
        const stringFields = ["apiProtocol", "apiToken", "apiVariant", "baseUrl", "modelDiscovery", "name", "presetId", "proxyPolicy"] as const;
        if (stringFields.some((field) => body[field] !== undefined && typeof body[field] !== "string")
          || (body.tokenOptional !== undefined && typeof body.tokenOptional !== "boolean")) {
          throw new ApiStatusError(400, "The draft connection fields are malformed");
        }
        if (body.connectivityTimeoutMs !== undefined && (typeof body.connectivityTimeoutMs !== "number" || !Number.isFinite(body.connectivityTimeoutMs))) {
          throw new ApiStatusError(400, "The connectivity timeout must be a number of milliseconds");
        }
        if (typeof body.model !== "string") throw new ApiStatusError(400, "The model ID must be a string");
        const model = body.model.trim();
        if (model === "") return sendError(response, 400, "Enter a model ID before testing the connection");
        // The same bound the save path enforces (`materializeProviderModel`): a
        // draft the reader could never save must not be probed.
        if (model.length > 512) throw new ApiStatusError(400, "The model ID is too long");
        let candidate: ReturnType<typeof validateLiveProvider>;
        let apiToken: ReturnType<typeof normalizeApiToken>;
        try {
          candidate = validateLiveProvider(body);
          apiToken = normalizeApiToken(body.apiToken);
        } catch (error) {
          // Everything `validateLiveProvider` rejects here is a caller field
          // (unknown preset, invalid URL or protocol, unknown discovery), as is
          // an empty or over-long token. Keep that a 400 with its reason.
          throw new ApiStatusError(400, error instanceof Error ? error.message : "The draft connection is invalid");
        }
        const proxyPolicy = body.proxyPolicy ?? "inherit";
        // A saved profile takes its wire variant from the model catalog when
        // that catalog declares one for this model (`materializeProviderModel`),
        // not from the provider/preset. Resolve the probe the same way, or a
        // passing probe could describe a different request than the profile the
        // 保存 shortcut then trusts it to verify.
        const apiVariant = draftModelVariant(candidate.apiProtocol, candidate.apiVariant, model, candidate.presetId);
        const profile: ModelProfile = {
          apiProtocol: candidate.apiProtocol,
          apiVariant,
          baseUrl: candidate.baseUrl,
          createdAt: "",
          hasApiToken: apiToken !== undefined,
          id: "draft-model-connection",
          model,
          name: candidate.name,
          proxyPolicy,
          updatedAt: "",
          vision: false,
        };
        sendJson(response, 200, await testModelConnectivity({
          ...(apiToken ? { apiToken } : {}),
          allowMissingToken: body.tokenOptional === true,
          profile,
          resolveProxy: () => resolveProxyForUrl(store.resolveProxy(proxyPolicy), candidate.baseUrl),
          timeoutMs: resolveModelConnectivityTimeoutMs({ requestMs: body.connectivityTimeoutMs }),
        }));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/providers/preview-models") {
        // The connect card lists the models of a configuration the user has
        // not saved yet, so the listing is fetched straight from the body's
        // endpoint with the body's key; nothing is persisted or cached.
        const body = await readJson<CreateModelProviderRequest>(request);
        const candidate = validateLiveProvider(body);
        const apiToken = normalizeApiToken(body.apiToken);
        try {
          const fetchedAt = new Date().toISOString();
          const models = await listProviderModels({
            ...(apiToken ? { apiToken } : {}),
            baseUrl: candidate.baseUrl,
            discovery: candidate.modelDiscovery,
            proxy: resolveProxyForUrl(store.resolveProxy(body.proxyPolicy), candidate.baseUrl),
          });
          const preview: ProviderModelPreview = {
            fetchedAt,
            models: models.map((model) => providerModelEntry(candidate, model, fetchedAt, undefined)),
            source: "remote",
          };
          sendJson(response, 200, preview);
        } catch (error) {
          if (error instanceof ModelDiscoveryError) throw new ApiStatusError(502, error.message);
          throw error;
        }
        return;
      }
      const providerMatch = url.pathname.match(/^\/api\/providers\/([^/]+)$/);
      if (providerMatch && request.method === "PUT") {
        const body = await readJson<UpdateModelProviderRequest>(request);
        providerModelListCache.delete(providerMatch[1]!);
        sendJson(response, 200, await store.updateProvider(providerMatch[1]!, body));
        return;
      }
      if (providerMatch && request.method === "DELETE") {
        const body = await readOptionalJson<{ replacementModelId?: unknown }>(request);
        const replacementModelId = extractReplacementModelId(body);
        await store.deleteProvider(providerMatch[1]!, replacementModelId);
        providerModelListCache.delete(providerMatch[1]!);
        sendJson(response, 200, { deleted: providerMatch[1] });
        return;
      }
      const providerModelsMatch = url.pathname.match(/^\/api\/providers\/([^/]+)\/models$/);
      if (providerModelsMatch && request.method === "GET") {
        const providerId = providerModelsMatch[1]!;
        const source = store.getProvider(providerId);
        const revision = store.providerDiscoveryRevision(providerId);
        if (!source || !revision) throw new ApiStatusError(404, "Provider not found");
        const provider = structuredClone(source);
        const profileFor = (modelId: string) =>
          store.listModels().find((profile) => profile.providerId === providerId && profile.model === modelId)?.id;
        const refresh = url.searchParams.get("refresh") === "1";
        let cached = providerModelListCache.get(providerId);
        if (cached?.revision !== revision) cached = undefined;
        if (refresh || !cached || Date.now() - Date.parse(cached.fetchedAt) > PROVIDER_MODEL_CACHE_TTL_MS) {
          try {
            const models = await listProviderModels({
              apiToken: store.getProviderApiToken(providerId),
              baseUrl: provider.baseUrl,
              discovery: provider.modelDiscovery,
              proxy: resolveProxyForUrl(store.resolveProxy(provider.proxyPolicy), provider.baseUrl),
            });
            if (store.providerDiscoveryRevision(providerId) !== revision) {
              throw new ApiStatusError(409, "Provider connection changed while loading models. Refresh the model list.");
            }
            cached = { revision, fetchedAt: new Date().toISOString(), models };
            providerModelListCache.set(providerId, cached);
          } catch (error) {
            if (store.providerDiscoveryRevision(providerId) !== revision) {
              throw new ApiStatusError(409, "Provider connection changed while loading models. Refresh the model list.");
            }
            if (error instanceof ModelDiscoveryError) {
              // Surface the upstream failure honestly; the UI keeps manual
              // model entry available as the fallback path.
              //
              // A rejected credential is different from every other upstream
              // failure: a client that holds a refreshable account session can
              // rotate the token, write it back to the provider and retry once.
              // The stable code is what lets it tell that case apart, exactly
              // as RUNNER_AUTH_FAILED marks a rejected service credential. The
              // preview route deliberately keeps the plain 502: it lists an
              // unsaved draft, which has no stored session to refresh.
              if (error.statusCode === 401) {
                throw new ApiStatusError(502, error.message, "PROVIDER_CREDENTIAL_REJECTED");
              }
              throw new ApiStatusError(502, error.message);
            }
            throw error;
          }
        }
        const listing: ProviderModelList = {
          fetchedAt: cached.fetchedAt,
          models: cached.models.map((model) => providerModelEntry(provider, model, cached.fetchedAt, profileFor(model.id))),
          providerId,
          source: "remote",
        };
        sendJson(response, 200, listing);
        return;
      }
      if (providerModelsMatch && request.method === "POST") {
        const providerId = providerModelsMatch[1]!;
        const provider = store.getProvider(providerId);
        if (!provider) throw new ApiStatusError(404, "Provider not found");
        const body = await readJson<Partial<CreateProviderModelRequest>>(request);
        if (body.connectivityTimeoutMs !== undefined && (typeof body.connectivityTimeoutMs !== "number" || !Number.isFinite(body.connectivityTimeoutMs))) {
          throw new ApiStatusError(400, "The connectivity timeout must be a number of milliseconds");
        }
        const modelId = body.model?.trim() ?? "";
        // Seed the profile from the best facts available: explicit request,
        // then the live listing, then the curated catalog. A model typed by
        // hand simply has no listing entry, so it lands on the same path.
        const cached = providerModelListCache.get(providerId);
        const remote = cached?.revision === store.providerDiscoveryRevision(providerId)
          ? cached?.models.find((model) => model.id === modelId) : undefined;
        const catalog = modelId ? lookupModelCatalog(modelId, provider.presetId) : undefined;
        const vision = body.vision ?? remote?.vision ?? catalog?.vision;
        const label = body.label ?? remote?.displayName ?? catalog?.label;
        sendJson(response, 201, await store.materializeProviderModel(providerId, modelId, {
          ...(body.connectivityTimeoutMs !== undefined ? { connectivityTimeoutMs: body.connectivityTimeoutMs } : {}),
          ...(body.facts !== undefined ? { facts: body.facts } : {}),
          ...(label !== undefined ? { label } : {}),
          ...(body.setGlobalDefault === false ? { setGlobalDefault: false } : {}),
          ...(vision !== undefined ? { vision } : {}),
        }));
        return;
      }
      // The one way to reach the inbox. It creates it on first call and is a
      // no-op afterwards, so a client can call it on every start; the id it
      // returns then works with `/api/projects/:id/sessions` like any other.
      if (request.method === "POST" && url.pathname === "/api/inbox") {
        sendJson(response, 200, await store.ensureInboxProject());
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/projects") {
        const body = await readJson<CreateProjectRequest>(request);
        const externalRoot = typeof body.externalRoot === "string" ? body.externalRoot.trim() : undefined;
        if (body.workspaceKind === "external" && !externalRoot) {
          throw new SessionStoreHttpError("An external workspace Project needs a folder", 400);
        }
        if (body.workspaceKind !== "external" && externalRoot) {
          throw new SessionStoreHttpError("A managed Project does not take an external folder", 400);
        }
        const project = await store.createProject(body.name ?? "", body.settingsOverrides, body.remoteRunnerHostIds, body.runnerIds, body.description,
          body.workspaceKind === "external" ? externalRoot : undefined);
        try {
          const firstSession = await store.createSession(
            project.id,
            UNTITLED_SESSION_TITLE,
            {},
            {},
            { allowUnconfiguredModel: true, selectFallbackModel: true },
          );
          sendJson(response, 201, { ...project, firstSession, project });
        } catch (error) {
          await store.deleteProject(project.id, project.id);
          throw error;
        }
        return;
      }

      const projectWorkspaceMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/workspace$/);
      if (projectWorkspaceMatch && request.method === "GET") {
        sendJson(response, 200, await store.projectWorkspaceStatus(projectWorkspaceMatch[1]!));
        return;
      }
      if (projectWorkspaceMatch && request.method === "PUT") {
        const projectId = projectWorkspaceMatch[1]!;
        const body = await readJson<{ externalRoot?: unknown }>(request);
        // A run or a live kernel is bound to the old folder. Refuse while a run
        // is active, and stop the Project's persistent kernels/shells before
        // the catalog starts naming another folder.
        await store.assertProjectWorkspaceChangeAllowed(projectId);
        const recordedFolder = await store.projectWorkspaceStatus(projectId);
        for (const session of store.listSessions(projectId, "all")) {
          try {
            await runnerClient.teardownKernels(session.id, "The external workspace folder changed; persistent kernels and shell sessions were stopped");
          } catch (error) {
            // A missing folder can be replaced even when the Runner is
            // unreachable; a healthy folder changes only after its kernels and
            // shells were actually stopped.
            if (recordedFolder.exists && recordedFolder.writable) {
              throw new SessionStoreHttpError(`Could not stop the Project's persistent kernels and shell sessions; retry when the Runner is reachable (${error instanceof Error ? error.message : String(error)})`, 409, "PROJECT_WORKSPACE_BUSY");
            }
          }
        }
        sendJson(response, 200, await store.updateProjectExternalRoot(projectId, body.externalRoot));
        return;
      }

      const projectSettingsMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/settings$/);
      if (projectSettingsMatch && request.method === "GET") {
        sendJson(response, 200, store.getProjectSettings(projectSettingsMatch[1]!));
        return;
      }
      if (projectSettingsMatch && request.method === "PUT") {
        sendJson(response, 200, await store.replaceProjectSettings(
          projectSettingsMatch[1]!,
          await readJson<RuntimeSettingsOverrides>(request),
        ));
        return;
      }

      const projectDeletionImpactMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/deletion-impact$/);
      if (projectDeletionImpactMatch && request.method === "GET") {
        sendJson(response, 200, store.getProjectDeletionImpact(projectDeletionImpactMatch[1]!));
        return;
      }

      const projectArtifactsMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/artifacts$/);
      if (projectArtifactsMatch && request.method === "GET") {
        sendJson(response, 200, store.listProjectArtifacts(projectArtifactsMatch[1]!));
        return;
      }
      const projectArtifactMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/artifacts\/([^/]+)$/);
      if (projectArtifactMatch && request.method === "DELETE") {
        await store.deleteArtifact(projectArtifactMatch[1]!, projectArtifactMatch[2]!);
        sendJson(response, 200, { deleted: projectArtifactMatch[2] });
        return;
      }
      const projectArtifactVersionsMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/artifacts\/([^/]+)\/versions$/);
      if (projectArtifactVersionsMatch && request.method === "GET") {
        sendJson(response, 200, store.listProjectArtifactVersions(
          projectArtifactVersionsMatch[1]!,
          projectArtifactVersionsMatch[2]!,
        ));
        return;
      }
      const projectArtifactContentMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/artifact-versions\/([^/]+)\/content$/);
      if (projectArtifactContentMatch && request.method === "GET") {
        const version = store.getProjectArtifactVersion(projectArtifactContentMatch[1]!, projectArtifactContentMatch[2]!);
        if (!version) return sendError(response, 404, "Artifact version not found");
        send(response, 200, version.mediaType, await provenanceRecorder.cas.read(version.content.hash));
        return;
      }

      const projectMatch = url.pathname.match(/^\/api\/projects\/([^/]+)$/);
      if (projectMatch && request.method === "PATCH") {
        sendJson(response, 200, await store.updateProject(
          projectMatch[1]!,
          await readJson<UpdateProjectRequest>(request),
        ));
        return;
      }
      if (projectMatch && request.method === "DELETE") {
        const impact = store.getProjectDeletionImpact(projectMatch[1]!);
        const ideaTreeRepositories = [];
        for (const sessionId of impact.sessionIds) {
          if ((await store.listSessionRuns(sessionId)).some((run) => run.settingsSnapshot.ideaTreeEnabled)) {
            ideaTreeRepositories.push(ideaTreeRepository(sessionId));
          }
        }
        for (const sessionId of impact.sessionIds) {
          if (await sessionHasActiveRun(store, sessionId)) {
            return sendError(response, 409, "Cannot delete a Project while one of its Sessions has an active run");
          }
        }
        const body = await readJson<DeleteResourceRequest>(request);
        // Refuse a mismatch before the sweep: stopping a search is irreversible,
        // and a delete that the store will reject must not end one.
        if ((body.confirmationId ?? "") !== projectMatch[1]!) {
          return sendError(response, 400, "Project deletion confirmation does not match the target");
        }
        // The 409 guard above only sees conversation runs. A live evolution
        // search under these Sessions would outlive the records it was started
        // for and keep spending, so stop it before anything is removed. The
        // memory-graph mirror is fire-and-forget, so records still arriving
        // from a stopping sidecar can briefly re-create nodes after cleanup;
        // that residue is known, and the spend is what this sweep ends.
        await stopEvolveRunsForSessions(evolutionStore, evolveOrchestrator, impact.sessionIds,
          "the Project was deleted; this search was stopped");
        const teardownDeadline = AbortSignal.timeout(5_000);
        await Promise.all(impact.sessionIds.map(sessionId =>
          teardownSessionKernels(sessionId, "Project was deleted; persistent memory was lost", teardownDeadline)));
        await store.deleteProject(projectMatch[1]!, body.confirmationId ?? "");
        exportPreviews.cancel(projectMatch[1]!);
        void Promise.all(impact.sessionIds.map(sid => ideaResearch.cleanup(projectMatch[1]!, sid))).catch(error => {
          console.warn("Could not clean up deleted Project research:", error);
        });
        // Idea Tree owns its lifecycle and never relies on MemoryGraph's
        // best-effort mirror cleanup to remove authoritative records.
        void Promise.all(ideaTreeRepositories.map((repository) => repository.deleteAll())).catch((error) => {
          console.warn("Could not clean up deleted Project Idea Trees:", error);
        });
        // Physically delete every node of this project in the memory graph,
        // keyed by the pre-deletion session-id snapshot (private nodes carry
        // no project_id, so the session_ids set is the complete footprint).
        // Fire-and-forget: the store deletion has already committed.
        memoryGraphSink.cleanupProject(projectMatch[1]!, impact.sessionIds);
        sendJson(response, 200, { deleted: projectMatch[1] });
        return;
      }

      const projectSessions = url.pathname.match(/^\/api\/projects\/([^/]+)\/sessions$/);
      if (projectSessions && request.method === "GET") {
        if (!store.getProject(projectSessions[1]!)) return sendError(response, 404, "Project not found");
        const state = url.searchParams.get("state") ?? "active";
        if (state !== "active" && state !== "archived" && state !== "all") {
          return sendError(response, 400, "Session state must be active, archived, or all");
        }
        const sessions = store.listSessions(projectSessions[1]!, state as SessionListState);
        // One join for the whole page: a per-row run read here would turn every
        // sidebar refresh into an N+1 against session-runs.
        const activeRuns = await store.listActiveSessionRuns(sessions.map((session) => session.id));
        // One targeted evolve read for the page. Listing the whole runs/
        // directory would parse every historical run on each sidebar refresh,
        // and one corrupt record would fail unrelated projects.
        const sessionIds = sessions.map((session) => session.id);
        const evolveRunsBySession = new Map<string, EvolveRun[]>();
        for (const run of await evolutionStore.listActiveRunsForSessions(sessionIds)) {
          const runs = evolveRunsBySession.get(run.sessionId) ?? [];
          runs.push(run);
          evolveRunsBySession.set(run.sessionId, runs);
        }
        // The summary uses batched local reads only: it must not query the Idea
        // Tree engine or read executions per owner, which would make every
        // project session listing wait on the engine or turn into an N+1.
        const executionsBySession = store.shellExecutions.backgroundBySessions(sessionIds);
        const withBackground = sessions.map((session) => {
          const activeRun = activeRuns.get(session.id);
          const { counts } = buildBackgroundTasks({
            evolveRuns: evolveRunsBySession.get(session.id) ?? [],
            executions: executionsBySession.get(session.id) ?? [],
          });
          return {
            ...(activeRun === undefined ? session : { ...session, activeRun }),
            background: { active: counts.active, blocked: counts.blocked, paused: counts.paused },
          };
        });
        sendJson(response, 200, withBackground);
        return;
      }
      if (projectSessions && request.method === "POST") {
        const body = await readJson<CreateSessionRequest>(request);
        if (body.modelId && body.settingsOverrides?.modelId && body.modelId !== body.settingsOverrides.modelId) {
          return sendError(response, 400, "modelId conflicts with settingsOverrides.modelId");
        }
        const settingsOverrides: RuntimeSettingsOverrides = {
          ...body.settingsOverrides,
          ...(body.modelId ? { modelId: body.modelId } : {}),
          ...(body.modelId && body.settingsOverrides?.reviewModelId === undefined
            ? { reviewModelId: body.modelId }
            : {}),
        };
        sendJson(response, 201, await store.createSession(
          projectSessions[1]!,
          body.title ?? UNTITLED_SESSION_TITLE,
          settingsOverrides,
          {
            approvalMode: body.approvalMode,
            autoApplyLowRiskConfiguration: body.autoApplyLowRiskConfiguration,
            runnerRecovery: body.runnerRecovery,
            reviewCriteria: body.reviewCriteria,
            reviewMode: body.reviewMode,
            remoteRunnerHostIds: body.remoteRunnerHostIds,
            runnerIds: body.runnerIds,
            specialistId: body.specialistId,
          },
          {
            allowUnconfiguredModel: body.modelId === undefined && body.settingsOverrides?.modelId === undefined,
            requireEnabledSpecialist: true,
            selectFallbackModel: true,
          },
        ));
        return;
      }

      const sessionSubagentsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/subagents$/);
      if (sessionSubagentsMatch && request.method === "GET") {
        sendJson(response, 200, store.listSubagents(sessionSubagentsMatch[1]!));
        return;
      }
      // The panel opens one child at a time. Reading the whole roster to show
      // one record moves every sibling's steps over the wire and clones them
      // first, which for a long run is several megabytes nobody asked for.
      const sessionSubagentMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/subagents\/([^/]+)$/);
      if (sessionSubagentMatch && request.method === "GET") {
        const sessionId = decodePathParam(sessionSubagentMatch[1]!, "sessionId");
        const subagentId = decodePathParam(sessionSubagentMatch[2]!, "subagentId");
        if (!store.getSession(sessionId)) return sendError(response, 404, `Session not found: ${sessionId}`);
        const child = store.getSubagent(sessionId, subagentId);
        if (child === undefined) return sendError(response, 404, `Subagent not found: ${subagentId}`);
        sendJson(response, 200, child);
        return;
      }
      const stopSubagentMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/subagents\/([^/]+)\/stop$/);
      if (stopSubagentMatch && request.method === "POST") {
        const sessionId = decodePathParam(stopSubagentMatch[1]!, "sessionId");
        const subagentId = decodePathParam(stopSubagentMatch[2]!, "subagentId");
        if (!store.getSession(sessionId)) return sendError(response, 404, `Session not found: ${sessionId}`);
        if (!await stopSessionSubagent(store, sessionId, subagentId, shellExecutionRunnerFor(sessionId))) sendError(response, 404, `Subagent not found: ${subagentId}`);
        else sendJson(response, 200, { stopped: true, sessionId, subagentId });
        return;
      }
      const sessionSubagentBriefMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/subagents\/([^/]+)\/brief$/);
      if (sessionSubagentBriefMatch && request.method === "PATCH") {
        const sessionId = sessionSubagentBriefMatch[1]!;
        const subagentId = sessionSubagentBriefMatch[2]!;
        try {
          const updated = await store.updateSubagentBrief(
            sessionId,
            subagentId,
            await readJson<UpdateSubagentBriefRequest>(request),
          );
          sendJson(response, 200, updated);
        } catch (error) {
          const message = error instanceof Error ? error.message : "Subagent brief update failed";
          const status = error instanceof SessionStoreHttpError ? error.statusCode : 400;
          sendError(response, status, message);
        }
        return;
      }
      const sessionRemoteJobsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/remote-jobs$/);
      if (sessionRemoteJobsMatch && request.method === "GET") {
        sendJson(response, 200, store.listRemoteJobs(sessionRemoteJobsMatch[1]!));
        return;
      }
      if (/^\/api\/sessions\/[^/]+\/remote-jobs(?:\/.*)?$/.test(url.pathname) && request.method !== "GET") {
        sendError(response, 410, "Independent SSH/SLURM jobs are no longer supported. Execute through a sandboxed Runner.");
        return;
      }

      // Transferring files is the model's job: the control plane exposes only
      // what the user needs to see the result and to clean the remote host up.
      const remoteWorkspaceMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/remote-workspace\/(delete|sync-records)$/);
      if (remoteWorkspaceMatch) {
        const sessionId = remoteWorkspaceMatch[1]!;
        const session = store.getSession(sessionId);
        if (!session) return sendError(response, 404, "Session not found");
        if (remoteWorkspaceMatch[2] === "sync-records" && request.method === "GET") {
          sendJson(response, 200, store.listRemoteWorkspaceSyncs(sessionId));
          return;
        }
        // A Session may be allowed several machines, each with its own remote
        // workspace, so a destructive call has to say which one it means.
        let host: RemoteHostTarget;
        try {
          host = store.assertSessionAllowsRemoteRunner(sessionId, url.searchParams.get("hostId") ?? "");
        } catch (error) {
          return sendError(response, 409, error instanceof Error ? error.message : "Remote runner is not allowed by this Session");
        }
        let selectedRunner: RunnerClient;
        try {
          selectedRunner = remoteCompute.runnerClient(host.id);
        } catch (error) {
          return sendError(response, 503, error instanceof Error ? error.message : "Remote runner is unavailable");
        }
        if (remoteWorkspaceMatch[2] === "delete" && request.method === "DELETE") {
          if (await sessionHasActiveRun(store, sessionId)) {
            return sendError(response, 409, "Cannot delete a remote workspace during an active run");
          }
          await selectedRunner.deleteRemoteWorkspace(remoteWorkspaceKey(session.projectId, session.id, host.workspaceNamespace));
          sendJson(response, 200, { deleted: true });
          return;
        }
      }

      const sessionSettingsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/settings$/);
      if (sessionSettingsMatch && request.method === "GET") {
        sendJson(response, 200, store.getSessionSettings(sessionSettingsMatch[1]!));
        return;
      }
      if (sessionSettingsMatch && request.method === "PUT") {
        sendJson(response, 200, await store.replaceSessionSettings(
          sessionSettingsMatch[1]!,
          await readJson<RuntimeSettingsOverrides>(request),
        ));
        return;
      }
      const sessionEnvironmentMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/environment$/);
      if (sessionEnvironmentMatch && request.method === "PUT") {
        const sessionId = sessionEnvironmentMatch[1]!;
        const body = await readJsonValue<{ mode?: unknown; environmentId?: unknown }>(request);
        const mode = body?.mode;
        if (mode !== "inherit" && mode !== "managed" && mode !== "external") {
          return sendError(response, 400, "mode must be inherit, managed, or external");
        }
        if (mode === "external" && (typeof body.environmentId !== "string" || !body.environmentId.trim())) {
          return sendError(response, 400, "environmentId is required for mode=external");
        }
        const selection: import("@sciencediscovery/schema").SessionEnvironmentSelection = mode === "external"
          ? { environmentId: String(body.environmentId).trim(), mode }
          : { mode };
        if (await sessionHasActiveRun(store, sessionId)) {
          return sendError(response, 409, "Cannot change the Session environment during an active run");
        }
        try {
          const previous = store.getSessionSettings(sessionId).effective.externalEnvironmentId;
          const settings = await store.setSessionEnvironment(sessionId, selection);
          // A persistent kernel belongs to the previous environment; the next
          // execution must build a new one rather than silently keep the old
          // one. Re-selecting the effective value changes nothing, so the
          // kernel keeps its memory. Teardown is best-effort after the write:
          // the selection is already stored, and a failed teardown must not
          // report the write as rejected.
          if (settings.effective.externalEnvironmentId !== previous) {
            await teardownSessionKernels(sessionId, "Environment selection changed; persistent memory was lost");
          }
          sendJson(response, 200, settings);
        } catch (error) {
          const status = error instanceof SessionStoreHttpError ? error.statusCode : 400;
          return sendError(response, status, error instanceof Error ? error.message : "Environment selection rejected");
        }
        return;
      }
      const sessionThinkingControlsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/thinking-controls$/);
      if (sessionThinkingControlsMatch && request.method === "GET") {
        if (!store.getSession(sessionThinkingControlsMatch[1]!)) return sendError(response, 404, "Session not found");
        sendJson(response, 200, store.getSessionThinkingControls(sessionThinkingControlsMatch[1]!));
        return;
      }

      const sessionReviewerSettingsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/reviewer-specialist\/settings$/);
      if (sessionReviewerSettingsMatch && request.method === "GET") {
        sendJson(response, 200, store.getSessionReviewerSpecialistSettings(sessionReviewerSettingsMatch[1]!));
        return;
      }
      if (sessionReviewerSettingsMatch && request.method === "PUT") {
        sendJson(response, 200, await store.updateSessionReviewerSpecialistSettings(
          sessionReviewerSettingsMatch[1]!,
          await readJson(request),
        ));
        return;
      }

      const sessionMoveMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/move$/);
      if (sessionMoveMatch && request.method === "POST") {
        const sessionId = decodePathParam(sessionMoveMatch[1]!, "sessionId");
        const existingSession = store.getSession(sessionId);
        if (!existingSession) return sendError(response, 404, "Session not found");
        const body = await readJson<{ projectId?: unknown }>(request);
        if (typeof body.projectId !== "string" || !body.projectId.trim()) {
          return sendError(response, 400, "projectId is required");
        }
        const targetProjectId = body.projectId.trim();
        if (!store.getProject(targetProjectId)) return sendError(response, 404, "Project not found");
        if (targetProjectId === existingSession.projectId) {
          return sendError(response, 409, "The Session is already in this Project", "SESSION_MOVE_SAME_PROJECT");
        }
        if (await sessionHasActiveRun(store, sessionId)) {
          return sendError(response, 409, "Cannot move a Session during an active run", "SESSION_MOVE_ACTIVE_RUN");
        }
        if (await packageExports.hasActiveExport(existingSession.projectId, sessionId)) {
          return sendError(response, 409, "Cannot move a Session while a research package export is running for it", "SESSION_MOVE_ACTIVE_EXPORT");
        }
        if ((await evolutionStore.listActiveRunsForSessions([sessionId])).length > 0) {
          return sendError(response, 409, "Cannot move a Session while an evolution search is running", "SESSION_MOVE_ACTIVE_EVOLUTION");
        }
        // Every guard runs inside moveSession before this hook: a refused move
        // must leave persistent kernels untouched. The hook fires only after
        // validation and the journal write, before the workspace rename.
        const moved = await store.moveSession(sessionId, targetProjectId, {
          beforeStage: async () => {
            await teardownSessionKernels(sessionId, "Session moved to another Project; persistent memory was lost");
          },
        });
        sendJson(response, 200, moved.session);
        return;
      }

      const sessionArchiveMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/(archive|restore)$/);
      if (sessionArchiveMatch && request.method === "POST") {
        if (await sessionHasActiveRun(store, sessionArchiveMatch[1]!)) {
          return sendError(response, 409, "Cannot change archive state during an active run");
        }
        const isArchive = sessionArchiveMatch[2] === "archive";
        if (isArchive) {
          await teardownSessionKernels(sessionArchiveMatch[1]!, "Session was archived; persistent memory was lost");
        }
        const sessionId = sessionArchiveMatch[1]!;
        if (!isArchive) conversationalConfiguration().cancelArchivedRequests(sessionId);
        const updated = isArchive ? await store.archiveSession(sessionId) : await store.restoreSession(sessionId);
        if (isArchive) {
          // Archiving has already committed. Configuration cleanup must not
          // turn that successful user action into a misleading HTTP 500.
          try {
            conversationalConfiguration().cancelArchivedRequests(sessionId);
          } catch (error) {
            runLog.warn("archive_configuration_cancel_failed", {
              sessionId, errorMessage: shortErrorMessage(error),
            });
          }
        }
        sendJson(response, 200, updated);
        return;
      }

      const sessionDeletionImpactMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/deletion-impact$/);
      if (sessionDeletionImpactMatch && request.method === "GET") {
        sendJson(response, 200, store.getSessionDeletionImpact(sessionDeletionImpactMatch[1]!));
        return;
      }

      const sessionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (await handleConfigurationHttp({ request, response, url, store, framework: conversationalConfiguration(),
        hasActiveRun: (sessionId, requestId) => requestId
          ? sessionHasActiveRunExceptConfigurationWait(store, sessionId, requestId)
          : sessionHasActiveRun(store, sessionId) })) return;
      const connectorConfigurationPreflightMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/configuration\/preflight$/);
      if (connectorConfigurationPreflightMatch && request.method === "POST") {
        const sessionId = connectorConfigurationPreflightMatch[1]!;
        if (!store.getSession(sessionId)) return sendError(response, 404, "Session not found");
        const body = await readJson<{ content?: unknown }>(request);
        if (!body || typeof body.content !== "string") return sendError(response, 400, "Content is required");
        const target = explicitConnectorEnableTarget(body.content, mcpRegistry.listManifests().map((manifest) => ({
          id: manifest.id, name: mcpConnectorManifest(manifest).displayName ?? manifest.id,
        })));
        if (!target) return sendJson(response, 200, { status: "not_applicable" });
        store.assertSessionWritable(sessionId);
        const settings = store.getSessionSettings(sessionId).effective;
        if (settings.enabledConnectorIds.includes(target.id)) {
          return sendJson(response, 200, { status: "already_enabled", connectorName: target.name });
        }
        if (mcpCatalog.getStatus(target.id).status !== "ready"
          || !filterEnabledMcpSources([target.id], settings.plugins).includes(target.id)) {
          return sendJson(response, 200, { status: "unavailable", connectorName: target.name });
        }
        const proposal = await conversationalConfiguration().propose(sessionId, { protocolVersion: 3,
          capabilityId: "connector.enable", values: { connectorId: target.id },
          reason: "USER_REQUESTED_CONNECTOR" });
        sendJson(response, 200, { status: "proposal", request: proposal });
        return;
      }
      const connectorConfigurationListMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/configuration-requests$/);
      if (connectorConfigurationListMatch && request.method === "GET") {
        const sessionId = connectorConfigurationListMatch[1]!;
        const proposals = store.listConnectorConfigurationRequests(sessionId);
        const items = (await Promise.all(proposals.map(async (proposal) => {
          if (proposal.state !== "awaiting_confirmation" || proposal.runId.startsWith("user-request:")) return proposal;
          const source = await store.getSessionRun(sessionId, proposal.runId);
          const ready = (source?.status === "blocked" && source.configurationWait && source.configurationCheckpoint?.requestId === proposal.id)
            || source?.status === "interrupted" || source?.status === "completed";
          return ready ? proposal : undefined;
        }))).filter((proposal): proposal is (typeof proposals)[number] => Boolean(proposal));
        sendJson(response, 200, { items });
        return;
      }
      const connectorConfigurationDecisionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/configuration-requests\/([^/]+)\/decision$/);
      if (connectorConfigurationDecisionMatch && request.method === "POST") {
        const body = await readJson<{ decision?: "apply" | "dismiss" }>(request);
        if (body.decision !== "apply" && body.decision !== "dismiss") return sendError(response, 400, "Invalid configuration decision");
        const sessionId = connectorConfigurationDecisionMatch[1]!;
        const existingRequest = store.getConnectorConfigurationRequest(sessionId, connectorConfigurationDecisionMatch[2]!);
        if (existingRequest?.state === "awaiting_confirmation"
          && await sessionHasActiveRunExceptConfigurationWait(store, sessionId, existingRequest.id)) {
          return sendError(response, 409, "Wait for the current run to finish before applying configuration");
        }
        const decided = await store.decideConnectorConfiguration({
          sessionId, requestId: connectorConfigurationDecisionMatch[2]!, decision: body.decision,
          assertReady: (connectorId) => {
            const settings = store.getSessionSettings(sessionId).effective;
            if (connectorId !== "web" && (!mcpRegistry.has(connectorId)
              || mcpCatalog.getStatus(connectorId).status !== "ready")) {
              throw new SessionStoreHttpError("Connector is not ready", 409);
            }
            if (!filterEnabledMcpSources([connectorId], settings.plugins).includes(connectorId)) {
              throw new SessionStoreHttpError("MCP is disabled for this Session", 409);
            }
          },
        });
        if ((decided.state === "applied" || decided.state === "dismissed") && !decided.runId.startsWith("user-request:")) {
          const continuation = await ensureConfigurationContinuation(store, sessionId, decided.id);
          if (continuation?.status === "queued") scheduleSessionRuns(
            store, runnerClient, provenanceRecorder, mcpBroker, webBroker, mcpRegistry, mcpCatalog,
            artifactManager, paperService, remoteCompute, skillCatalog, skillLibraryCatalog,
            ideaTreeAuthorities, ideaTreeRepository(sessionId), memoryGraphSink, sessionId,
            config, memoryGraphClient, evolveRuntimeFactory,
          );
        }
        sendJson(response, 200, store.getConnectorConfigurationRequest(sessionId, decided.id) ?? decided);
        return;
      }
      if (sessionMatch && request.method === "GET") {
        const session = await store.getSessionDetail(sessionMatch[1]!);
        if (!session) return sendError(response, 404, "Session not found");
        // Reading a session must not start an export build: warming here ran
        // five full preview profiles per read and per 3 s tick, exhausting the
        // default heap on large projects (#1085). The export dialog warms on
        // its own `defaults` request instead.
        const copyRetryScope = copyRetryScopeFor(session);
        sendJson(response, 200, copyRetryScope ? { ...session, copyRetryScope } : session);
        return;
      }
      if (sessionMatch && request.method === "PATCH") {
        const body = await readJson<UpdateSessionRequest>(request);
        const sessionId = sessionMatch[1]!;
        const existingSession = store.getSession(sessionId);
        if (!existingSession) return sendError(response, 404, "Session not found");
        if (Object.hasOwn(body as object, "projectId")) {
          return sendError(
            response,
            400,
            "Use POST /api/sessions/<id>/move to change a Session's Project",
            "SESSION_MOVE_REQUIRED",
          );
        }
        const requestedApprovalMode = body.approvalMode;
        const { approvalMode: _approvalMode, ...remaining } = body;
        const hasRemainingChanges = Object.values(remaining).some((value) => value !== undefined);
        if (requestedApprovalMode && hasRemainingChanges) {
          return sendError(response, 400, "approvalMode must be changed in a dedicated request");
        }
        // Read the mode in force before the switch: it is both the guard against
        // recording a no-op re-selection and the "from" side of the audit entry.
        const previousApprovalMode = requestedApprovalMode ? store.getSession(sessionId)?.approvalMode : undefined;
        if (requestedApprovalMode && previousApprovalMode !== requestedApprovalMode) {
          const teardown = await teardownSessionKernels(sessionId, "Approval mode changed; persistent memory was lost");
          const modeChange = await store.setApprovalMode(
            sessionId,
            requestedApprovalMode,
            teardown?.count ? teardown.reason : undefined,
          );
          // The switch settles every pending request the new policy covers;
          // each one needs its resolution on the timeline a reload reads back.
          await publishResolvedPermissions(store, sessionId, modeChange.resolvedPendingRequests);
          await advanceResolvedPermissionRequests(
            modeChange.resolvedPendingRequests,
            store,
            artifactManager,
            remoteCompute,
            provenanceRecorder,
          );
          if (previousApprovalMode) {
            await publishApprovalModeChange(store, sessionId, {
              approvalMode: modeChange.session.approvalMode,
              permissionEpochId: modeChange.permissionEpoch.id,
              previousApprovalMode,
            });
          }
        }
        sendJson(response, 200, hasRemainingChanges
          ? await store.updateSession(sessionId, remaining)
          : store.getSession(sessionId));
        return;
      }
      if (sessionMatch && request.method === "DELETE") {
        const sessionId = sessionMatch[1]!;
        const body = await readJson<DeleteResourceRequest>(request);
        // Refuse a mismatch before the sweep: stopping a search is
        // irreversible, and a delete the store will reject must not end one.
        if ((body.confirmationId ?? "") !== sessionId) {
          return sendError(response, 400, "Session deletion confirmation does not match the target");
        }
        // Deleting an already-deleted Session is a success: a retry after a
        // committed delete (or a double click) must converge instead of
        // surfacing "Session not found" as an internal error.
        if (!store.getSession(sessionId)) {
          sendJson(response, 200, { deleted: sessionId });
          return;
        }
        try {
          if (await sessionHasActiveRun(store, sessionId)) {
            return sendError(response, 409, "Cannot delete a Session during an active run");
          }
        // The 409 guard only sees conversation runs. A live evolution search
        // owned by this Session is stopped before the record it belongs to
        // disappears, or the sidecar keeps spending where nobody can see it.
        // The graph mirror is fire-and-forget, so a late record can briefly
        // re-create nodes after cleanup; that residue is known.
        try {
          await stopEvolveRunsForSessions(evolutionStore, evolveOrchestrator, [sessionId],
            "the Session was deleted; this search was stopped");
        } catch (error) {
          apiLog.warn("session_delete_side_cleanup_failed", {
            step: "evolve_stop", sessionId, errorMessage: shortErrorMessage(error),
          });
        }
        let ideaTreeState: ReturnType<typeof ideaTreeRepository> | undefined;
        try {
          const runs = await store.listSessionRuns(sessionId);
          // Older run records predate the Idea Tree setting; a missing
          // snapshot means "off", not a reason to fail the deletion.
          if (runs.some((run) => (run as { settingsSnapshot?: { ideaTreeEnabled?: boolean } } | undefined)
            ?.settingsSnapshot?.ideaTreeEnabled === true)) {
            ideaTreeState = ideaTreeRepository(sessionId);
          }
        } catch (error) {
          apiLog.warn("session_delete_side_cleanup_failed", {
            step: "idea_tree_probe", sessionId, errorMessage: shortErrorMessage(error),
          });
        }
        // Before the record disappears: once it is gone nothing can name the
        // kernels left behind, so the teardown attempt is unconditional.
        await teardownSessionKernels(sessionId, "Session was deleted; persistent memory was lost");
        // Cancel delayed and active Reviewer work while its durable task
        // records still exist. Otherwise a quiet-window timer can wake after
        // deletion and attempt to read a Session that no longer exists.
        await cancelReviewerAuditForDeletion(sessionId);
        const researchProjectId = store.getSession(sessionId)?.projectId;
        await store.deleteSession(sessionId, body.confirmationId ?? "");
        // Post-commit cleanups are best-effort: the catalog and files are
        // already gone, so a sidecar/memory failure must not turn a completed
        // delete into an error the user would retry in vain.
        const cleanup = (step: string, action: () => unknown): void => {
          try {
            const result = action();
            if (result && typeof (result as PromiseLike<unknown>).then === "function") {
              void Promise.resolve(result).catch((error) => apiLog.warn("session_delete_side_cleanup_failed", {
                step, sessionId, errorMessage: shortErrorMessage(error),
              }));
            }
          } catch (error) {
            apiLog.warn("session_delete_side_cleanup_failed", {
              step, sessionId, errorMessage: shortErrorMessage(error),
            });
          }
        };
        cleanup("disclosures", () => forgetSessionDisclosures(sessionId));
        cleanup("export_previews", () => {
          if (researchProjectId) exportPreviews.cancel(researchProjectId, sessionId);
        });
        cleanup("idea_research", () => {
          if (researchProjectId) return ideaResearch.cleanup(researchProjectId, sessionId);
        });
        cleanup("idea_tree", () => ideaTreeState?.deleteAll());
        // Soft-mark this session's Artifact versions + physically delete its
        // private nodes in the memory graph. Fire-and-forget: the store deletion
        // has already committed; a degraded/unreachable graph never blocks the
        // HTTP response (the sink swallows errors — graph is a mirror).
        cleanup("memory_graph", () => memoryGraphSink.cleanupSession(sessionId));
        sendJson(response, 200, { deleted: sessionId });
        return;
        } catch (error) {
          if (error instanceof ApiStatusError) throw error;
          if (error instanceof SessionStoreHttpError) {
            apiLog.warn("session_delete_failed", {
              sessionId, code: error.code ?? "SESSION_DELETION_FAILED",
              statusCode: error.statusCode, errorMessage: shortErrorMessage(error),
            });
            throw error;
          }
          apiLog.error("session_delete_failed", {
            sessionId, code: "SESSION_DELETION_FAILED", errorMessage: shortErrorMessage(error),
          });
          throw new ApiStatusError(
            503,
            "The Session could not be deleted because an unexpected step failed. Retry; if it still fails, restart the app and try again.",
            "SESSION_DELETION_FAILED",
          );
        }
      }

      const papersMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/papers$/);
      if (papersMatch && request.method === "GET") {
        if (!store.getSession(papersMatch[1]!)) return sendError(response, 404, "Session not found");
        sendJson(response, 200, await store.listPaperAcquisitions(papersMatch[1]!));
        return;
      }

      const paperUploadMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/papers\/upload$/);
      if (paperUploadMatch && request.method === "POST") {
        if (!store.getSession(paperUploadMatch[1]!)) return sendError(response, 404, "Session not found");
        if (request.headers["content-type"]?.split(";", 1)[0]?.trim() !== "application/pdf") {
          return sendError(response, 415, "Paper upload requires application/pdf");
        }
        const acquisition = await paperService.upload({
          bytes: await readBytes(request, MAX_PAPER_PDF_BYTES, "PDF"),
          sessionId: paperUploadMatch[1]!,
          title: url.searchParams.get("title") ?? undefined,
        });
        // Mirror the uploaded PDF as a SourceFile node + feeds edge (same path
        // as a workspace upload). Fire-and-forget; sink swallows on a degraded
        // graph. mediaType is fixed application/pdf (handler already enforced it).
        memoryGraphSink.observeUploadFile({
          sessionId: acquisition.sessionId,
          fileId: `source_file:session:${acquisition.sessionId}:${acquisition.pdfPath}`,
          name: acquisition.title || "source.pdf",
          path: acquisition.pdfPath,
          mediaType: "application/pdf",
          size: acquisition.pdf.size,
          contentHash: acquisition.pdf.hash,
          createdAt: acquisition.createdAt,
        });
        sendJson(response, 201, acquisition);
        return;
      }

      const paperVisionRunsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/papers\/vision-runs$/);
      if (paperVisionRunsMatch && request.method === "GET") {
        if (!store.getSession(paperVisionRunsMatch[1]!)) return sendError(response, 404, "Session not found");
        sendJson(response, 200, await store.listPaperVisionRuns(paperVisionRunsMatch[1]!));
        return;
      }

      const paperVisionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/papers\/([^/]+)\/vision$/);
      if (paperVisionMatch && request.method === "POST") {
        if (!store.getSession(paperVisionMatch[1]!)) return sendError(response, 404, "Session not found");
        const body = await readJson<AnalyzePaperVisionRequest>(request);
        const startedAt = new Date().toISOString();
        const run = await paperService.analyzeVision({
          modelId: body.modelId ?? "",
          paperId: paperVisionMatch[2]!,
          prompt: body.prompt,
          sessionId: paperVisionMatch[1]!,
        });
        const model = store.getModel(run.modelId);
        const session = store.getSession(run.sessionId);
        await store.appendModelInvocationUsage({
          attemptIndex: 0,
          cacheReadTokens: run.modelUsage?.cacheReadTokens ?? null,
          cacheWriteTokens: run.modelUsage?.cacheWriteTokens ?? null,
          costUsd: null,
          finishedAt: run.completedAt,
          id: randomUUID(),
          inputTokens: run.modelUsage?.inputTokens ?? null,
          invocationId: run.id,
          invocationKind: "paper-vision",
          model: model?.model ?? run.modelName,
          modelProfileId: run.modelId,
          modelProfileName: run.modelName,
          outputTokens: run.modelUsage?.outputTokens ?? null,
          reasoningTokens: run.modelUsage?.reasoningTokens ?? null,
          ...(session?.projectId ? { projectId: session.projectId } : {}),
          sessionId: run.sessionId,
          startedAt,
          totalTokens: run.modelUsage?.totalTokens ?? null,
          usageStatus: run.modelUsage ? "reported" : "provider-not-reported",
        });
        sendJson(response, 201, run);
        return;
      }

      const epochMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/permission-epoch$/);
      if (epochMatch && request.method === "GET") {
        const epoch = store.getSessionPermissionEpoch(epochMatch[1]!);
        if (!epoch) return sendError(response, 404, "Permission Epoch not found");
        sendJson(response, 200, epoch);
        return;
      }
      if (epochMatch && request.method === "POST") {
        if (await sessionHasActiveRun(store, epochMatch[1]!)) return sendError(response, 409, "Cannot rotate permissions during an active run");
        const body = await readJson<RotatePermissionEpochRequest>(request);
        const health = await runnerClient.health().catch(() => undefined);
        const teardown = health?.scientificEnvs?.available
          ? await runnerClient.teardownKernels(epochMatch[1]!, "Permission Epoch changed; persistent memory was lost")
          : undefined;
        sendJson(response, 201, await store.rotatePermissionEpoch(
          epochMatch[1]!,
          body.reason ?? "Permission policy changed",
          teardown?.count ? teardown.reason : undefined,
        ));
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/permission-requests") {
        sendJson(response, 200, store.listPermissionRequests(url.searchParams.get("sessionId") ?? undefined));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/permission-grants") {
        sendJson(response, 200, store.listPermissionGrants());
        return;
      }
      const sessionPermissionRequestMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/permission-requests$/);
      if (sessionPermissionRequestMatch && request.method === "POST") {
        const body = await readJson<CreatePermissionRequest>(request);
        sendJson(response, 201, await store.requestPermission(
          sessionPermissionRequestMatch[1]!,
          body.action,
          body.resource,
          body.summary,
          { description: body.description, executionId: body.executionId, toolCallId: body.toolCallId },
        ));
        return;
      }
      const permissionDecisionMatch = url.pathname.match(/^\/api\/permission-requests\/([^/]+)\/decision$/);
      if (permissionDecisionMatch && request.method === "POST") {
        const body = await readJson<DecidePermissionRequest>(request);
        const existingRequest = store.getPermissionRequest(permissionDecisionMatch[1]!);
        if (!existingRequest) return sendError(response, 404, "Permission request not found");
        if (existingRequest.sessionId && isEvidenceSessionReadOnly(store.getSession(existingRequest.sessionId))) throw new SessionEvidenceLockedError();
        if (!body.decision) {
          return sendError(response, 400, "Permission decision is required");
        }
        if (!new Set(["allow_once", "allow_matching", "deny"]).has(body.decision)) {
          return sendError(response, 400, "Invalid permission decision");
        }
        if (!existingRequest.sessionId) return sendError(response, 400, "Permission decisions require a Session");
        // A matching grant is a blanket approval a directory card cannot
        // honour: each directory authorization is bound to the exact paths in
        // its card, and the endpoint accepts the answer from any client — an
        // older app build still renders the button. Refused here so the caller
        // gets a 400 it can act on rather than the store's 500-grade throw.
        if (body.decision === "allow_matching" && refusesMatchingGrant(existingRequest.action)) {
          return sendError(response, 400, `A ${existingRequest.action} permission cannot be allowed for matching requests; use allow_once or deny`);
        }
        const outcome = await permissionDecisions.run(existingRequest.sessionId, async () => {
          const current = store.getPermissionRequest(permissionDecisionMatch[1]!);
          if (!current) return { kind: "not_found" as const };
          if (current.state !== "pending") return { kind: "already_resolved" as const, request: current };
          const teardown = (await runnerClient.health().catch(() => undefined))?.scientificEnvs?.available
            ? await runnerClient.teardownKernels(existingRequest.sessionId!, "Permission decision changed; persistent memory was lost")
            : undefined;
          const latest = store.getPermissionRequest(permissionDecisionMatch[1]!);
          if (!latest) return { kind: "not_found" as const };
          if (latest.state !== "pending") return { kind: "already_resolved" as const, request: latest };
          const decision = await store.decidePermissionRequest(
            permissionDecisionMatch[1]!,
            body.decision,
            teardown?.count ? teardown.reason : undefined,
          );
          return { decision, kind: "decided" as const };
        });
        if (outcome.kind === "not_found") return sendError(response, 404, "Permission request not found");
        if (outcome.kind === "already_resolved") {
          // A retry of a decision whose resolution never reached the run
          // stream (an artifact download answered before this endpoint wrote
          // one). The catalog is terminal, so this is the only chance to fill
          // the replay's missing half.
          await publishResolvedPermissions(store, existingRequest.sessionId, [outcome.request]);
          sendJson(response, 409, {
            code: "PERMISSION_ALREADY_RESOLVED",
            details: { request: outcome.request },
            error: "Permission request was already resolved",
          });
          return;
        }
        // Recorded in the catalog; the stream has to say so too. A request a
        // run is polling for resolves itself and this is a no-op duplicate
        // (publishRunEvent drops it); artifact downloads and remote jobs have
        // no poller, and a reload would otherwise replay them as pending.
        await publishResolvedPermissions(store, existingRequest.sessionId, outcome.decision.resolvedRequests);
        const advanced = await advanceResolvedPermissionRequests(
          outcome.decision.resolvedRequests,
          store,
          artifactManager,
          remoteCompute,
          provenanceRecorder,
        );
        sendJson(response, 200, {
          ...outcome.decision,
          ...(advanced.artifactApprovals.length ? { artifactApprovals: advanced.artifactApprovals } : {}),
          ...(advanced.remoteJobs.length ? { remoteJobs: advanced.remoteJobs } : {}),
        });
        return;
      }
      const permissionAuthorizationsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/permission-authorizations$/);
      if (permissionAuthorizationsMatch && request.method === "GET") {
        sendJson(response, 200, store.listPermissionAuthorizations(
          permissionAuthorizationsMatch[1]!,
          { executionId: url.searchParams.get("executionId") ?? undefined },
        ));
        return;
      }
      const permissionGrantMatch = url.pathname.match(/^\/api\/permission-grants\/([^/]+)$/);
      if (permissionGrantMatch && request.method === "DELETE") {
        const grant = store.getPermissionGrant(permissionGrantMatch[1]!);
        if (!grant) return sendError(response, 404, "Permission grant not found");
        const sessionId = grant.sessionId;
        const teardown = sessionId && (await runnerClient.health().catch(() => undefined))?.scientificEnvs?.available
          ? await runnerClient.teardownKernels(sessionId, "Permission grant revoked; persistent memory was lost")
          : undefined;
        const revoked = await store.revokePermissionGrant(
          grant.id,
          teardown?.count ? teardown.reason : undefined,
        );
        sendJson(response, 200, revoked);
        return;
      }

      const filesMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/files$/);
      if (filesMatch && request.method === "GET") {
        if (!store.getSession(filesMatch[1]!)) return sendError(response, 404, "Session not found");
        sendJson(response, 200, await listWorkspaceFiles(store, filesMatch[1]!));
        return;
      }

      // Reverse-proxy a WebPage's full body from the CAS data pool back to the
      // browser. The broker stores the body as a CAS blob and writes only its
      // SHA-256 onto the WebPage node (graph = directory; CAS = warehouse), so
      // the card needs an endpoint that turns ``extra.content_hash`` back into
      // the original blob.
      // original blob. Session-scoped on two axes: the session must exist,
      // AND the WebPage must be in that session's subgraph (filtered by the
      // sidecar's /subgraph, so a foreign-session WebPage id can never resolve).
      // 64-hex is the only accepted hash form — anything else is 404, so a
      // stray slash, a malformed id, or a non-hash field can't smuggle a path
      // traversal into the CAS read.
      const webPageContentMatch = url.pathname.match(
        /^\/api\/sessions\/([^/]+)\/web-pages\/([^/]+)\/content$/,
      );
      if (webPageContentMatch && request.method === "GET") {
        const sessionId = decodePathParam(webPageContentMatch[1]!, "sessionId");
        const webPageId = decodePathParam(webPageContentMatch[2]!, "webPageId");
        if (!store.getSession(sessionId)) return sendError(response, 404, "Session not found");
        if (!memoryGraphEnabled()) {
          // Mirror the toggle-off shape of the other /api/memory/* endpoints:
          // 404 with the same message as "WebPage absent" so the card's
          // "未抓取" branch stays the visible default until the graph is back.
          return sendError(response, 404, "WebPage not found or has no content_hash");
        }
        try {
          // Step 1: O(1) lookup of the WebPage's content_hash by node id. The
          // sidecar resolves the id against session-scoped nodes (url-only vs
          // identifier-keyed), so a foreign-session WebPage id can never
          // resolve — the same isolation the old /subgraph filter provided,
          // without serialising the whole subgraph.
          const { contentHash, reason } =
            await memoryGraphClient.getWebPageContentHash(sessionId, webPageId);
          // A reason means the graph could not answer: unreachable, busy, or
          // refusing this installation's credential. None of those mean the
          // WebPage is gone, so every reason must stay a 502 — folding an auth
          // rejection into the 404 would tell the reader their page no longer
          // exists. The client maps 401/403 to `memory_graph_unauthorized`.
          if (reason) {
            return sendError(response, 502, reason === "memory_graph_unauthorized"
              ? "memory graph rejected the internal token"
              : "memory graph unreachable");
          }
          if (typeof contentHash !== "string" || !/^[a-f0-9]{64}$/.test(contentHash)) {
            return sendError(response, 404, "WebPage not found or has no content_hash");
          }
          // Step 2: read the body from the data pool (same pool the broker /
          // recorder dataCas write into).
          const dataCas = new CasStore(store.dataDir, "data");
          // Read once and branch on the failure, never on has(): has() answers a
          // boolean, so "corrupted" and "never stored" collapse into one 404 the
          // moment has() stops throwing (#680). A missing object is a 404; a
          // corrupt one must stay the loud 500 + warn the catch below logs.
          let bytes: Buffer;
          try {
            bytes = await dataCas.read(contentHash);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
              return sendError(response, 404, "CAS blob missing for this content_hash");
            }
            throw error;
          }
          // CAS blobs are content-addressed and immutable by construction, so
          // a long-lived cache hit is safe — set the immutable header via a
          // direct writeHead so it overrides the no-store default in
          // http/response.ts#send. text/plain because the data pool stores
          // page bodies verbatim (HTML or text); the front-end stripHtml
          // helper handles HTML cleanup before rendering.
          response.writeHead(200, {
            "cache-control": "public, max-age=31536000, immutable",
            "content-length": Buffer.byteLength(bytes),
            "content-type": "text/plain; charset=utf-8",
            "x-content-type-options": "nosniff",
          });
          response.end(bytes);
          return;
        } catch (error) {
          apiLog.warn("web_page_content_failed", {
            errorMessage: shortErrorMessage(error),
            sessionId,
            webPageId,
          });
          return sendError(response, 500, "WebPage content read failed");
        }
      }

      const workspaceProvenanceMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/workspace\/provenance$/);
      if (workspaceProvenanceMatch && request.method === "GET") {
        const sessionId = workspaceProvenanceMatch[1]!;
        if (!store.getSession(sessionId)) return sendError(response, 404, "Session not found");
        sendJson(response, 200, await workspaceFileProvenance(
          store,
          sessionId,
          url.searchParams.get("path") ?? "",
        ));
        return;
      }

      // Publish one existing workspace file as an Artifact. The model does this
      // through `declare_artifact`; a cancelled or failed run never reaches that
      // call, so the reader gets an explicit route that records the version
      // under the run that wrote the file (`turnId`), which is what makes it
      // appear in artifact-outputs.
      const workspaceArtifactsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/workspace\/artifacts$/);
      if (workspaceArtifactsMatch && request.method === "POST") {
        const sessionId = workspaceArtifactsMatch[1]!;
        store.assertSessionWritable(sessionId);
        const body = await readJson<Record<string, unknown> | null>(request);
        const path = body?.path;
        const runId = body?.runId;
        if (typeof path !== "string" || typeof runId !== "string") {
          return sendError(response, 400, "path and runId are required");
        }
        sendJson(response, 201, await publishWorkspaceArtifact(store, provenanceRecorder, {
          path,
          runId,
          sessionId,
        }));
        return;
      }

      const workspaceUploadMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/workspace\/upload$/);
      if (workspaceUploadMatch && request.method === "POST") {
        const sessionId = workspaceUploadMatch[1]!;
        store.assertSessionWritable(sessionId);
        const conflict = parseConflictPolicy(url.searchParams.get("conflict"));
        const quotas = store.getQuotaSettings();
        const uploadLimits = {
          maxFileBytes: quotas.uploadMaxFileBytes,
          maxRequestBytes: quotas.uploadMaxRequestBytes,
          maxWorkspaceBytes: quotas.runnerMaxWorkspaceBytes,
        };
        // The parts are spooled to disk as they arrive, so an upload's size never
        // decides how much memory the request takes; the spool is dropped once
        // the parts are placed or refused.
        const batch = await readMultipartUploads(request, uploadLimits, store.dataDir);
        let result: WorkspaceUploadResult;
        try {
          result = await withWorkspaceMutation(new VersionStore(store.dataDir), store.workspacePath(sessionId), () => uploadWorkspaceParts({
            assertArtifactPath: (path) => store.assertArtifactNameAvailable(sessionId, path),
            conflict,
            limits: uploadLimits,
            listFiles: () => listWorkspaceFiles(store, sessionId),
            parts: batch.parts,
            registerArtifact: async (path) => {
              await provenanceRecorder.registerWorkspaceArtifact({
                origin: "user_upload",
                originMeta: { uploadedFilename: path },
                path,
                sessionId,
                workspaceRoot: store.workspacePath(sessionId),
              });
            },
            workspaceRoot: store.workspacePath(sessionId),
          }), { kind: "user-upload" });
        } finally {
          await batch.dispose();
        }
        // Mirror each uploaded file into a SourceFile node + feeds edge to the
        // session's ResearchGoal. Fire-and-forget: a degraded/unreachable graph
        // never fails the upload (the sink swallows). Only non-failed entries
        // with a path + hash carry enough to be useful.
        for (const item of result.uploaded) {
          if (item.status === "failed" || !item.path || !item.hash) continue;
          const payload: ObserveUploadFilePayload = {
            sessionId,
            fileId: `source_file:session:${sessionId}:${item.path}`,
            name: item.originalName,
            path: item.path,
            mediaType: inferMediaType(item.originalName),
            size: item.size,
            contentHash: item.hash,
            createdAt: new Date().toISOString(),
          };
          memoryGraphSink.observeUploadFile(payload);
        }
        sendJson(response, 201, result);
        return;
      }

      const trajectoryMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/trajectory(?:\/(detail|export|input-rows))?$/);
      if (trajectoryMatch && request.method === "GET") {
        const sessionId = decodePathParam(trajectoryMatch[1]!, "sessionId");
        if (!store.getSession(sessionId)) return sendError(response, 404, "Session not found");
        const controller = new AbortController();
        response.once("close", () => controller.abort());
        const view = await sessionTrajectory(store, sessionId, controller.signal);
        response.setHeader("Cache-Control", "no-store");
        if (trajectoryMatch[2] === "detail") {
          const detail = await view.detail(url.searchParams.get("id") ?? "");
          return detail ? sendJson(response, 200, detail) : sendError(response, 404, "Trajectory entry not found");
        }
        if (trajectoryMatch[2] === "input-rows") {
          // A batch of requests, deduplicated in request order. The cap keeps
          // one read bounded; the client asks for its visible window only.
          const ids = [...new Set(url.searchParams.getAll("ids")
            .flatMap((value) => value.split(","))
            .map((value) => value.trim())
            .filter((value) => value.length > 0))];
          if (ids.length === 0) return sendError(response, 400, "ids is required");
          if (ids.length > 40) return sendError(response, 400, "at most 40 ids per request");
          return sendJson(response, 200, await view.inputRows(ids));
        }
        if (trajectoryMatch[2] === "export") {
          response.writeHead(200, { "Content-Type": "application/x-ndjson", "Content-Disposition": "attachment; filename=trajectory.ndjson" });
          try {
            for await (const line of view.exportRecords()) {
              if (!response.write(line)) await new Promise<void>((resolve, reject) => {
                const close = () => { response.off("drain", drain); reject(new Error("Export disconnected")); };
                const drain = () => { response.off("close", close); resolve(); };
                response.once("drain", drain); response.once("close", close);
              });
            }
            response.end();
          } catch { response.destroy(); }
          return;
        }
        return sendJson(response, 200, view.index);
      }
      const sessionRunsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/runs$/);
      if (sessionRunsMatch && request.method === "GET") {
        if (!store.getSession(sessionRunsMatch[1]!)) return sendError(response, 404, "Session not found");
        sendJson(response, 200, await store.listSessionRuns(sessionRunsMatch[1]!));
        return;
      }
      // The queue card's drag-to-reorder endpoint: the body is the complete
      // ordering of the still-queued runs, and the store rewrites queueOrder
      // under the same barrier that assigns it on insert. Non-queued runs in
      // the list, or a list that no longer matches the queue, are refused —
      // the drag raced the scheduler, and the queue list is the truth.
      const sessionRunsOrderMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/queue-order$/);
      if (sessionRunsOrderMatch && request.method === "PUT") {
        const sessionId = decodePathParam(sessionRunsOrderMatch[1]!, "sessionId");
        store.assertSessionWritable(sessionId);
        const body = await readJson<{ orderedRunIds?: unknown }>(request);
        if (!Array.isArray(body.orderedRunIds) || body.orderedRunIds.some((id) => typeof id !== "string")) {
          return sendError(response, 400, "Body must be { orderedRunIds: string[] }.");
        }
        // No local catch (F21): the store's queue-mismatch refusal is a typed
        // `SessionStoreHttpError(409)` the outer handler answers, and every
        // other failure — an ENOSPC on the runs file, a corrupt array read —
        // reaches the outer classification it already gives the neighbouring
        // runs routes, instead of being laundered into a 409 conflict.
        sendJson(response, 200, await store.reorderSessionRunQueue(sessionId, body.orderedRunIds as string[]));
        return;
      }
      if (sessionRunsMatch && request.method === "POST") {
        const sessionId = sessionRunsMatch[1]!;
        if (!store.getSession(sessionId)) return sendError(response, 404, "Session not found");
        const run = await createQueuedRun(
          store,
          skillCatalog,
          skillLibraryCatalog,
          ideaTreeAuthorities,
          sessionId,
          await readJson<SendMessageRequest>(request),
          ideaTreeRepository(sessionId),
        );
        scheduleSessionRuns(
          store,
          runnerClient,
          provenanceRecorder,
          mcpBroker,
          webBroker,
          mcpRegistry,
          mcpCatalog,
          artifactManager,
          paperService,
          remoteCompute,
          skillCatalog,
          skillLibraryCatalog,
          ideaTreeAuthorities,
          ideaTreeRepository(sessionId),
          memoryGraphSink,
          sessionId,
          config,
          memoryGraphClient,
          evolveRuntimeFactory,
        );
        sendJson(response, 201, run);
        return;
      }

      const sessionRunMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/runs\/([^/]+)$/);
      if (sessionRunMatch && request.method === "GET") {
        const run = await store.getSessionRun(sessionRunMatch[1]!, sessionRunMatch[2]!);
        if (!run) return sendError(response, 404, "Run not found");
        sendJson(response, 200, run);
        return;
      }

      const searchGraphMatch = url.pathname.match(/^\/api\/memory\/search-graph\/([^/]+)$/);
      if (searchGraphMatch && request.method === "GET") {
        if (!memoryGraphEnabled() || !memoryGraphClient) {
          sendJson(response, 200, { cells: [], edges: [], nodes: [], reason: "memory_graph_disabled", truncated: false });
          return;
        }
        const maxNodes = Number(url.searchParams.get("maxNodes") ?? "0");
        sendJson(response, 200, await memoryGraphClient.getSearchGraph(
          decodePathParam(searchGraphMatch[1]!, "sessionId"),
          Number.isFinite(maxNodes) && maxNodes > 0 ? Math.floor(maxNodes) : undefined,
        ));
        return;
      }

      const offlineCdrMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/evolve\/offline-cdr$/);
      if (offlineCdrMatch && request.method === "POST") {
        const id = decodePathParam(offlineCdrMatch[1]!, "sessionId");
        const session = store.assertSessionWritable(id);
        if ((await evolveAvailability.refresh()).state !== "ready") return sendError(response, 503, "Evolve is unavailable.");
        const result = await evolveOrchestrator.startOfflineCdr(id, session.projectId);
        if ("refusedBecause" in result) return sendError(response, 409, result.refusedBecause);
        return sendJson(response, 201, result.run);
      }

      const evolveDraftMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/evolve\/draft$/);
      if (evolveDraftMatch && request.method === "POST") {
        const sessionId = decodePathParam(evolveDraftMatch[1]!, "sessionId");
        const session = store.assertSessionWritable(sessionId);
        const body = await readJson<{ task?: unknown }>(request);
        const task = typeof body.task === "string" ? body.task.trim() : "";
        if (!task || task.length > 8000) return sendError(response, 400, "Enter a task of 1–8000 characters.");
        const abort = new AbortController();
        response.once("close", () => abort.abort());
        const project = store.getProject(session.projectId);
        const hostId = project ? store.effectiveRunnerIds(sessionId).find((id) => id !== "local") : undefined;
        if (hostId) {
          try {
            await syncRemoteWorkspace({
              hostId,
              input: { conflict: "overwrite", direction: "pull", paths: [WORKSPACE_EVOLVE_START] },
              runnerClient: remoteCompute.runnerClient(hostId),
              sessionId,
              store,
            });
          } catch {
            // A disconnected runner does not invalidate a local packaged draft.
          }
        }
        const existing = await readWorkspaceEvolveDirection(store, sessionId);
        if (existing) return sendJson(response, 200, existing);
        // [F5] getModelApiToken below reads synchronously and throws when the
        // key has not resolved yet; this route matches no secret-surface
        // prefix, so resolve where the read happens.
        await store.ensureSecretKey();
        const model = store.getModel(store.resolveRuntimeSettings(sessionId).effective.modelId);
        const apiToken = model && store.getModelApiToken(model.id);
        if (!model || !apiToken) return sendError(response, 409, "Configure a model for this session to generate a draft.");
        const draft = await draftEvolveDirection(store, session, model, apiToken, task, abort.signal);
        if (!draft) return sendError(response, 502, "The model did not return a usable JSON draft.");
        sendJson(response, 200, draft);
        return;
      }

      if (url.pathname === "/api/evolve/runs" && request.method === "GET") {
        await handleEvolveListRuns(response, evolutionStore, url.searchParams.get("sessionId"),
          importedSnapshotSessions(store));
        return;
      }

      if (url.pathname === "/api/evolve/runs" && request.method === "POST") {
        await handleEvolveCreateRun(request, response, evolveOrchestrator, store);
        return;
      }

      const evolveRunEventsMatch = url.pathname.match(/^\/api\/evolve\/runs\/([^/]+)\/events$/);
      if (evolveRunEventsMatch && request.method === "GET") {
        const after = Number(url.searchParams.get("after") ?? request.headers["last-event-id"] ?? "0");
        if (!Number.isFinite(after) || after < 0) return sendError(response, 400, "after must be a non-negative number");
        await handleEvolveRunEvents(
          request, response, evolutionStore, evolveOrchestrator,
          decodePathParam(evolveRunEventsMatch[1]!, "runId"), Math.floor(after),
        );
        return;
      }

      const evolveCandidateMatch = url.pathname.match(
        /^\/api\/evolve\/runs\/([^/]+)\/candidates\/([^/]+)$/,
      );
      if (evolveCandidateMatch && request.method === "GET") {
        await handleEvolveGetCandidate(
          response, evolutionStore, evolveCandidates,
          decodePathParam(evolveCandidateMatch[1]!, "runId"),
          decodePathParam(evolveCandidateMatch[2]!, "candidateId"),
        );
        return;
      }

      const evolveRunStopMatch = url.pathname.match(/^\/api\/evolve\/runs\/([^/]+)\/stop$/);
      if (evolveRunStopMatch && request.method === "POST") {
        await handleEvolveStopRun(response, evolutionStore, evolveOrchestrator, decodePathParam(evolveRunStopMatch[1]!, "runId"));
        return;
      }

      const evolveRunRetryMatch = url.pathname.match(/^\/api\/evolve\/runs\/([^/]+)\/retry$/);
      if (evolveRunRetryMatch && request.method === "POST") {
        await handleEvolveRetryRun(
          response, evolutionStore, evolveOrchestrator,
          decodePathParam(evolveRunRetryMatch[1]!, "runId"), store,
        );
        return;
      }

      const evolveRunRoundMatch = url.pathname.match(/^\/api\/evolve\/runs\/([^/]+)\/round$/);
      if (evolveRunRoundMatch && request.method === "GET") {
        await handleEvolveGetContinuePlan(
          response, evolutionStore, decodePathParam(evolveRunRoundMatch[1]!, "runId"),
        );
        return;
      }

      const evolveRunContinueMatch = url.pathname.match(/^\/api\/evolve\/runs\/([^/]+)\/continue$/);
      if (evolveRunContinueMatch && request.method === "GET") {
        await handleEvolveGetContinueReceipt(
          response, evolutionStore, decodePathParam(evolveRunContinueMatch[1]!, "runId"),
          continueHistoryLookup({
            store,
            cas: provenanceRecorder.cas,
            historyAdapters,
            historyMappings,
          }),
          store,
        );
        return;
      }
      if (evolveRunContinueMatch && request.method === "POST") {
        await handleEvolveContinueRun(
          request, response, evolutionStore, evolveOrchestrator,
          decodePathParam(evolveRunContinueMatch[1]!, "runId"), store,
          {
            retrieveHistory: continueHistoryLookup({
              store,
              cas: provenanceRecorder.cas,
              historyAdapters,
              historyMappings,
            }),
          },
        );
        return;
      }

      const sessionRunSkillEvolutionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/runs\/([^/]+)\/skill-evolution$/);
      if (sessionRunSkillEvolutionMatch && request.method === "POST") {
        const sessionId = sessionRunSkillEvolutionMatch[1]!;
        const runId = sessionRunSkillEvolutionMatch[2]!;
        const run = await createSkillEvolutionRun(
          store,
          skillCatalog,
          skillLibraryCatalog,
          ideaTreeAuthorities,
          ideaTreeRepository(sessionId),
          sessionId,
          runId,
          await readJson<CreateSkillEvolutionRunRequest>(request),
        );
        scheduleSessionRuns(
          store,
          runnerClient,
          provenanceRecorder,
          mcpBroker,
          webBroker,
          mcpRegistry,
          mcpCatalog,
          artifactManager,
          paperService,
          remoteCompute,
          skillCatalog,
          skillLibraryCatalog,
          ideaTreeAuthorities,
          ideaTreeRepository(sessionId),
          memoryGraphSink,
          sessionId,
          config,
          memoryGraphClient,
          evolveRuntimeFactory,
        );
        sendJson(response, 201, run);
        return;
      }

      const sessionRunEventsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/runs\/([^/]+)\/events$/);
      if (sessionRunEventsMatch && request.method === "GET") {
        const sessionId = sessionRunEventsMatch[1]!;
        const runId = sessionRunEventsMatch[2]!;
        const after = Number(url.searchParams.get("after") ?? request.headers["last-event-id"] ?? "0");
        if (!Number.isFinite(after) || after < 0) return sendError(response, 400, "after must be a non-negative number");
        const wantsSse = /\btext\/event-stream\b/.test(request.headers.accept ?? "");
        if (wantsSse) {
          // `statusOnly` keeps the sidebar's background watchers from replaying
          // a long turn just to learn its terminal state, without adding a new
          // events endpoint or subscription channel.
          const statusOnly = url.searchParams.get("statusOnly") === "1";
          await streamStoredRunEvents(response, store, sessionId, runId, Math.floor(after), true, statusOnly);
        } else {
          if (!await store.getSessionRun(sessionId, runId)) return sendError(response, 404, "Run not found");
          sendJson(response, 200, await store.listSessionRunEvents(sessionId, runId, Math.floor(after)));
        }
        return;
      }

      const runStreamEventsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/runs\/([^/]+)\/streams\/([^/]+)\/events$/);
      if (runStreamEventsMatch && request.method === "GET") {
        const sessionId = runStreamEventsMatch[1]!;
        const runId = runStreamEventsMatch[2]!;
        const after = Number(url.searchParams.get("after") ?? "0");
        if (!Number.isFinite(after) || after < 0) return sendError(response, 400, "after must be a non-negative number");
        if (!await store.getSessionRun(sessionId, runId)) return sendError(response, 404, "Run not found");
        sendJson(response, 200, await store.listRunStreamEvents(sessionId, runId, runStreamEventsMatch[3]!, Math.floor(after)));
        return;
      }

      const sessionRunSteerMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/runs\/([^/]+)\/steer$/);
      if (sessionRunSteerMatch && request.method === "POST") {
        const body = await readJson<{ message?: unknown }>(request);
        sendJson(response, 202, {
          message: await steerSessionRun(store, sessionRunSteerMatch[1]!, sessionRunSteerMatch[2]!, body.message),
        });
        return;
      }

      // The queue row's ↑ key and the waiting line's 撤回 key, on one path.
      //
      // POST asks for the message to enter the conversation at the running
      // answer's next turn boundary. Nothing is aborted and nothing is
      // reordered: the run keeps its status and its queueOrder until it is
      // actually handed over, so a withdrawal is just the DELETE below and the
      // row is exactly where it was. Both answer with the run as it now
      // stands, which is what the press needs to know — `status` still
      // `queued` means the message is waiting, anything else means it went in.
      const sessionRunDeliverMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/runs\/([^/]+)\/deliver$/);
      if (sessionRunDeliverMatch && (request.method === "POST" || request.method === "DELETE")) {
        const sessionId = decodePathParam(sessionRunDeliverMatch[1]!, "sessionId");
        const runId = decodePathParam(sessionRunDeliverMatch[2]!, "runId");
        store.assertSessionWritable(sessionId);
        sendJson(
          response,
          200,
          request.method === "POST"
            ? await store.requestSessionRunDelivery(sessionId, runId)
            : await store.withdrawSessionRunDelivery(sessionId, runId),
        );
        return;
      }

      // Send one waiting row directly while the queue is held (#2622). Internal
      // route for the desktop row's 立即发送 during a stop: the run is marked
      // `directSend` and started on its own, while the gate stays closed and
      // the rest of the queue stays held. No reorder, no gate change; a run
      // that is not a waiting row is returned as it stands (idempotent).
      const sessionRunSendNowMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/runs\/([^/]+)\/send-now$/);
      if (sessionRunSendNowMatch && request.method === "POST") {
        const sessionId = decodePathParam(sessionRunSendNowMatch[1]!, "sessionId");
        const runId = decodePathParam(sessionRunSendNowMatch[2]!, "runId");
        if (!store.getSession(sessionId)) return sendError(response, 404, "Session not found");
        store.assertSessionWritable(sessionId);
        const run = await store.markSessionRunDirectSend(sessionId, runId);
        scheduleSessionRuns(store, runnerClient, provenanceRecorder, mcpBroker, webBroker, mcpRegistry, mcpCatalog,
          artifactManager, paperService, remoteCompute, skillCatalog, skillLibraryCatalog,
          ideaTreeAuthorities, ideaTreeRepository(sessionId), memoryGraphSink, sessionId,
          config, memoryGraphClient, evolveRuntimeFactory);
        sendJson(response, 200, run);
        return;
      }

      const sessionRunCancelMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/runs\/([^/]+)\/cancel$/);
      if (sessionRunCancelMatch && request.method === "POST") {
        const sessionId = sessionRunCancelMatch[1]!;
        const runId = sessionRunCancelMatch[2]!;
        if (runId === "current") {
          await cancelCurrentSessionRun(response, store, sessionId, false, shellExecutionRunnerFor(sessionId));
          scheduleSessionRuns(store, runnerClient, provenanceRecorder, mcpBroker, webBroker, mcpRegistry, mcpCatalog,
            artifactManager, paperService, remoteCompute, skillCatalog, skillLibraryCatalog,
            ideaTreeAuthorities, ideaTreeRepository(sessionId), memoryGraphSink, sessionId,
            config, memoryGraphClient, evolveRuntimeFactory);
          return;
        }
        await cancelSessionRun(response, store, sessionId, runId, shellExecutionRunnerFor(sessionId));
        scheduleSessionRuns(store, runnerClient, provenanceRecorder, mcpBroker, webBroker, mcpRegistry, mcpCatalog,
          artifactManager, paperService, remoteCompute, skillCatalog, skillLibraryCatalog,
          ideaTreeAuthorities, ideaTreeRepository(sessionId), memoryGraphSink, sessionId,
          config, memoryGraphClient, evolveRuntimeFactory);
        return;
      }

      const casesMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/research-cases$/);
      if (casesMatch && (request.method === "GET" || request.method === "POST")) {
        const sessionId = casesMatch[1]!;
        if (!store.getSession(sessionId)) return sendError(response, 404, "Session not found");
        if (request.method === "POST") {
          const saved = await saveResearchCase(store, provenanceRecorder.cas, sessionId, await readJson(request));
          // The case is already durable; indexing is the same follow-up the Agent
          // tool performs, so both routes leave a scope the status surface agrees
          // with. The body is the tool's shape, not the raw publication: a caller
          // needs the case identity, not the catalog rows behind it.
          await indexResearchCaseForVersion(store, provenanceRecorder.cas, caseIndex, sessionId, saved,
            semanticRecall);
          sendJson(response, 201, { caseId: saved.version.content.hash, artifactId: saved.artifact.id,
            versionId: saved.version.id });
        } else {
          const params = url.searchParams;
          // A restart has no memory of which vectors failed. The first recall of a
          // scope compares the cases on disk with the vectors for this model and
          // backfills whatever is missing. It does not delay this answer.
          scheduleResearchCaseReconcile(store, provenanceRecorder.cas, sessionId, semanticRecall);
          sendJson(response, 200, await recallCases(store, provenanceRecorder.cas, sessionId, {
            query: params.get("query") ?? "",
            ...(params.has("conditions") ? { conditions: params.get("conditions") } : {}),
            ...(params.has("limit") ? { limit: Number(params.get("limit")) } : {}),
          }, caseIndex, caseRecallAugmenter));
        }
        return;
      }

      // The index's own status and retry. Both are read-only with respect to
      // cases: a status answers what the derived index holds, and a retry only
      // moves entries between index states.
      const caseIndexMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/research-cases\/index$/)
        ?? url.pathname.match(/^\/api\/sessions\/([^/]+)\/research-cases\/index\/retry$/);
      if (caseIndexMatch) {
        const sessionId = caseIndexMatch[1]!;
        const session = store.getSession(sessionId);
        if (!session) return sendError(response, 404, "Session not found");
        const scopeId = researchScopeId(store, sessionId);
        if (!scopeId) return sendError(response, 404, "Session not found");
        if (url.pathname.endsWith("/retry")) {
          if (request.method !== "POST") return sendError(response, 405, "Method not allowed");
          // Both derived stores are retried, and reported apart: a recovered model
          // must not read as a recovered index, or the reverse.
          const index = await caseIndex.retry(scopeId);
          const semantic = await retryEmbeddingScope(semanticRecall, scopeId);
          sendJson(response, 200, { ...index, semantic });
        } else {
          if (request.method !== "GET") return sendError(response, 405, "Method not allowed");
          // Same backfill as a recall: opening the status surface is a first access
          // too, and the panel should not stay empty until somebody searches.
          scheduleResearchCaseReconcile(store, provenanceRecorder.cas, sessionId, semanticRecall);
          // The scope's own progress plus every backend that could have answered
          // it: "why did this miss" is usually one of the three not running.
          sendJson(response, 200, { ...await caseIndex.scopeStatus(scopeId),
            // Reported apart from the term index: a semantic channel can be the only
            // thing failing, and the surface needs a count to offer a retry for.
            semanticPending: pendingEmbeddingCount(scopeId),
            backends: await recallBackends(caseIndex, semanticRecall) });
        }
        return;
      }

      // Verification answers whether one recalled case is still citable, and what
      // a report would cite. It never executes the case's text.
      const verifyMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/research-cases\/([a-f0-9]{64})\/verify$/);
      if (verifyMatch && request.method === "GET") {
        const sessionId = verifyMatch[1]!;
        if (!store.getSession(sessionId)) return sendError(response, 404, "Session not found");
        sendJson(response, 200, await verifyResearchCase(store, provenanceRecorder.cas, sessionId, verifyMatch[2]!));
        return;
      }

      const historyStatusMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/research-history$/);
      if (historyStatusMatch && request.method === "GET") {
        const sessionId = historyStatusMatch[1]!;
        if (!store.getSession(sessionId)) return sendError(response, 404, "Session not found");
        const scopeId = researchScopeId(store, sessionId);
        if (!scopeId) return sendError(response, 404, "Session has no research scope");
        await historyMappings.load();
        await ensureNativeHistoryEvidence(historyAdapters);
        const sequenceReady = Boolean(historyAdapters?.sequence?.native && historyAdapters.sequence.nativeReady);
        const structureReady = Boolean(historyAdapters?.structure?.native && historyAdapters.structure.nativeReady);
        sendJson(response, 200, {
          scopeId,
          generation: historyMappings.generation(scopeId),
          nativeVerified: nativeHistoryVerified(historyAdapters),
          channels: [
            {
              channel: "sequence",
              status: sequenceReady ? "empty" : "unavailable",
              reason: sequenceReady
                ? "native MMseqs2"
                : historyAdapters?.sequence
                  ? "synthetic sequence adapter; native MMseqs2 is unverified"
                  : "native MMseqs2 is unverified",
            },
            {
              channel: "structure",
              status: structureReady ? "empty" : "unavailable",
              reason: structureReady
                ? "native Foldseek"
                : historyAdapters?.structure
                  ? "synthetic structure adapter; native Foldseek is unverified"
                  : "native Foldseek is unverified",
            },
          ],
        });
        return;
      }

      const historyQueryMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/research-history\/query$/);
      if (historyQueryMatch && request.method === "POST") {
        const sessionId = historyQueryMatch[1]!;
        if (!store.getSession(sessionId)) return sendError(response, 404, "Session not found");
        const scopeId = researchScopeId(store, sessionId);
        if (!scopeId) return sendError(response, 404, "Session has no research scope");
        await historyMappings.load();
        await ensureNativeHistoryEvidence(historyAdapters);
        const result = await queryResearchHistory(store, provenanceRecorder.cas, sessionId, await readJson(request), {
          mappings: historyMappings,
          generation: historyMappings.generation(scopeId),
          ...(historyAdapters ? { adapters: historyAdapters } : {}),
        });
        sendJson(response, 200, {
          ...result,
          nativeVerified: nativeHistoryVerified(historyAdapters),
        });
        return;
      }

      const historyImportMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/research-history\/import$/);
      if (historyImportMatch && request.method === "POST") {
        const sessionId = historyImportMatch[1]!;
        store.assertSessionWritable(sessionId);
        const scopeId = researchScopeId(store, sessionId);
        if (!scopeId) return sendError(response, 404, "Session has no research scope");
        const body = await readJson<{ mappings?: HistoryMapping[] }>(request);
        sendJson(response, 200, await historyMappings.importLocal(scopeId, body.mappings ?? [], localHistoryEvidence(store, sessionId)));
        return;
      }

      const historySaveMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/research-history\/mappings$/);
      if (historySaveMatch && request.method === "POST") {
        const sessionId = historySaveMatch[1]!;
        store.assertSessionWritable(sessionId);
        const scopeId = researchScopeId(store, sessionId);
        if (!scopeId) return sendError(response, 404, "Session has no research scope");
        const mapping = await readJson<HistoryMapping>(request);
        const local = localHistoryEvidence(store, sessionId);
        if (!local.versionIds.has(mapping.versionId) || local.hashes.get(mapping.evidenceVersionId) !== mapping.sha256) {
          return sendError(response, 409, "history mapping local evidence is missing");
        }
        await historyMappings.load();
        const currentGeneration = historyMappings.generation(scopeId);
        const currentEpoch = historyMappings.sourceEpoch(scopeId, mapping.sourceId);
        if (mapping.generation !== undefined && mapping.generation !== currentGeneration) {
          return sendError(response, 409, "late mapping generation cannot revive the current index");
        }
        if (mapping.sourceEpoch !== undefined && mapping.sourceEpoch !== currentEpoch) {
          return sendError(response, 409, "late mapping from a removed source cannot revive the current index");
        }
        sendJson(response, 200, await historyMappings.commit({
          ...mapping,
          scopeId,
          generation: currentGeneration,
          sourceEpoch: currentEpoch,
        }));
        return;
      }

      const historySourceMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/research-history\/sources\/([^/]+)$/);
      if (historySourceMatch && request.method === "DELETE") {
        const sessionId = historySourceMatch[1]!;
        store.assertSessionWritable(sessionId);
        const scopeId = researchScopeId(store, sessionId);
        if (!scopeId) return sendError(response, 404, "Session has no research scope");
        sendJson(response, 200, {
          removed: await historyMappings.removeSource(scopeId, decodeURIComponent(historySourceMatch[2]!)),
        });
        return;
      }

      const artifactsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/artifacts$/);
      if (artifactsMatch && request.method === "GET") {
        sendJson(response, 200, store.listArtifacts(artifactsMatch[1]!));
        return;
      }
      const artifactOutputsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/artifact-outputs$/);
      if (artifactOutputsMatch && request.method === "GET") {
        sendJson(response, 200, store.listSessionArtifactOutputs(artifactOutputsMatch[1]!));
        return;
      }
      const artifactDirectoryMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/artifact-directory$/);
      if (artifactDirectoryMatch && request.method === "GET") {
        sendJson(response, 200, store.listSessionArtifactDirectory(artifactDirectoryMatch[1]!));
        return;
      }
      const artifactReviewsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/artifact-reviews$/);
      if (artifactReviewsMatch && request.method === "GET") {
        const sessionId = artifactReviewsMatch[1]!;
        if (!store.getSession(sessionId)) return sendError(response, 404, "Session not found");
        const reviews = (await store.listArtifactReviews(sessionId)).filter((review) => {
          const version = store.getArtifactVersion(sessionId, review.artifactVersionId);
          const artifact = version ? store.getArtifact(sessionId, version.artifactId) : undefined;
          return Boolean(version && artifact && isReviewerReportCandidate(artifact, version));
        });
        // A review answers for one Artifact version: once a newer version exists it
        // reads as history, never as the current verdict.
        sendJson(response, 200, annotateReviewStaleness(store, sessionId, reviews));
        return;
      }
      const reviewerAuditTasksMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/reviewer-audit-tasks$/);
      if (reviewerAuditTasksMatch && request.method === "GET") {
        const sessionId = reviewerAuditTasksMatch[1]!;
        if (!store.getSession(sessionId)) return sendError(response, 404, "Session not found");
        sendJson(response, 200, await store.listReviewerAuditTasks(sessionId));
        return;
      }
      const reviewFeedbackMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/review-feedback$/);
      if (reviewFeedbackMatch && request.method === "GET") {
        const sessionId = reviewFeedbackMatch[1]!;
        if (!store.getSession(sessionId)) return sendError(response, 404, "Session not found");
        sendJson(response, 200, await store.listReviewFeedback(sessionId));
        return;
      }
      const cancelReviewerMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/reviewer-specialist\/cancel$/);
      if (cancelReviewerMatch && request.method === "POST") {
        const sessionId = cancelReviewerMatch[1]!;
        if (!store.getSession(sessionId)) return sendError(response, 404, "Session not found");
        // Automatic and manual Reviewer tasks are owned by the coordinator;
        // do not route cancellation through the main-Agent run controller.
        if (!await reviewerAuditCoordinator.cancelSession(sessionId)) {
          return sendError(response, 409, "No Reviewer Specialist review is active for this session");
        }
        sendJson(response, 200, { cancelled: true, runId: "reviewer-specialist", sessionId } satisfies CancelRunResult);
        return;
      }
      const manualReviewerMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/reviewer-specialist\/review$/);
      if (manualReviewerMatch && request.method === "POST") {
        const sessionId = manualReviewerMatch[1]!;
        if (!store.getSession(sessionId)) return sendError(response, 404, "Session not found");
        const body = await readJson<{ messageId?: string }>(request);
        const messageId = body.messageId?.trim() ?? "";
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(messageId)) {
          return sendError(response, 400, "A valid reviewer message id is required");
        }
        try {
          const task = await reviewerAuditCoordinator.enqueueManual(sessionId, messageId);
          sendJson(response, 202, { task });
        } catch (error) {
          const detail = error instanceof Error ? error.message : "Could not schedule Reviewer Specialist";
          sendError(response, detail === "Reviewer Specialist is off" ? 409 : 400, detail);
        }
        return;
      }
      const artifactVersionsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/artifacts\/([^/]+)\/versions$/);
      if (artifactVersionsMatch && request.method === "GET") {
        sendJson(response, 200, store.listArtifactVersions(artifactVersionsMatch[1]!, artifactVersionsMatch[2]!));
        return;
      }
      const artifactVersionContentMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/artifact-versions\/([^/]+)\/content$/);
      if (artifactVersionContentMatch && request.method === "GET") {
        const version = store.getArtifactVersion(artifactVersionContentMatch[1]!, artifactVersionContentMatch[2]!);
        if (!version) return sendError(response, 404, "Artifact version not found");
        send(response, 200, version.mediaType, await provenanceRecorder.cas.read(version.content.hash));
        return;
      }
      const artifactVersionProvenanceMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/artifact-versions\/([^/]+)\/provenance$/);
      if (artifactVersionProvenanceMatch && request.method === "GET") {
        // The same answer the sibling content route gives: a version id that does not
        // exist is a missing resource, not a server fault. The helper throws a plain
        // Error for it, which the catch-all cannot classify, so it would answer 500 and
        // log an unclassified_request_error for a stale link.
        if (!store.getArtifactVersion(artifactVersionProvenanceMatch[1]!, artifactVersionProvenanceMatch[2]!)) {
          return sendError(response, 404, "Artifact version not found");
        }
        sendJson(response, 200, await artifactVersionProvenance(
          store,
          provenanceRecorder,
          memoryGraphClient,
          artifactVersionProvenanceMatch[1]!,
          artifactVersionProvenanceMatch[2]!,
        ));
        return;
      }
      const artifactVersionDiffMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/artifact-versions\/([^/]+)\/diff$/);
      if (artifactVersionDiffMatch && request.method === "GET") {
        // Both ids on this route name a version: the one being described and the
        // `against` comparison base. Neither is a server fault when it does not exist,
        // and the helper's plain Error for them reaches the catch-all as a 500.
        const described = store.getArtifactVersion(artifactVersionDiffMatch[1]!, artifactVersionDiffMatch[2]!);
        if (!described) return sendError(response, 404, "Artifact version not found");
        const against = url.searchParams.get("against") ?? undefined;
        // `against` is resolved inside the described artifact's own version list, so an
        // id from another artifact, or one retention removed, is missing here as well.
        if (against && !store.listArtifactVersions(artifactVersionDiffMatch[1]!, described.artifactId)
          .some((version) => version.id === against)) {
          return sendError(response, 404, "Artifact version not found");
        }
        sendJson(response, 200, await artifactVersionDiff(
          store,
          provenanceRecorder,
          artifactVersionDiffMatch[1]!,
          artifactVersionDiffMatch[2]!,
          against,
        ));
        return;
      }
      const artifactDashboardMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/artifact-dashboard$/);
      if (artifactDashboardMatch && request.method === "GET") {
        const sid = artifactDashboardMatch[1]!;
        const session = store.getSession(sid);
        if (!session) return sendError(response, 404, "Session not found");
        sendJson(response, 200, await buildArtifactDashboard(store, sid, store.getProject(session.projectId), session));
        return;
      }
      const artifactVersionPreviewMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/artifact-versions\/([^/]+)\/preview$/);
      if (artifactVersionPreviewMatch && request.method === "GET") {
        try {
          sendJson(response, 200, await buildArtifactVersionPreview(
            store,
            provenanceRecorder,
            artifactVersionPreviewMatch[1]!,
            artifactVersionPreviewMatch[2]!,
            url.searchParams.get("maxRows") ?? undefined,
            url.searchParams.get("maxChars") ?? undefined,
            url.searchParams.get("maxCells") ?? undefined,
          ));
        } catch (error) {
          if (error instanceof ArtifactDashboardError) {
            sendError(response, error.code === "ARTIFACT_NOT_FOUND" ? 404 : 422, error.message);
            return;
          }
          throw error;
        }
        return;
      }
      const artifactAnnotationsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/artifact-versions\/([^/]+)\/annotations$/);
      if (artifactAnnotationsMatch && request.method === "GET") {
        sendJson(response, 200, store.listArtifactAnnotations(artifactAnnotationsMatch[1]!, artifactAnnotationsMatch[2]!));
        return;
      }
      const researchEventsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/idea-tree\/research\/([^/]+)\/events$/);
      if (researchEventsMatch && request.method === "GET") {
        const controller = new AbortController();
        response.once("close", () => controller.abort());
        try {
          const body = await ideaResearch.events(researchEventsMatch[1]!, researchEventsMatch[2]!, controller.signal);
          response.writeHead(200, {"Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no"});
          response.flushHeaders();
          for await (const chunk of body) response.write(chunk);
          response.end();
        } catch (error) {
          if (!controller.signal.aborted) {
            if (response.headersSent) response.destroy(error instanceof Error ? error : new Error(String(error)));
            else sendError(response, 502, error instanceof Error ? error.message : String(error));
          }
        }
        return;
      }
      const researchMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/idea-tree\/research$/);
      if (researchMatch && (request.method === "GET" || request.method === "POST")) {
        const sid = researchMatch[1]!;
        if (!store.getSession(sid)) return sendError(response, 404, "Session not found");
        const input = request.method === "POST" ? await readJson<Record<string, unknown>>(request) : {};
        const operation = request.method === "GET" ? "list" : String(input.operation ?? "create");
        if (!["list", "get", "create", "pause", "continue", "end", "defaults"].includes(operation)) return sendError(response, 400, "Unknown research operation");
        try {
          const result = await ideaResearch.command(sid, operation, input);
          if (operation === "create" && typeof input.content === "string") {
            await store.appendMessage(sid, "user", input.content);
            await store.appendMessage(sid, "assistant", `已启动研究思路树（${result.research.id}）。Python 引擎正在后台执行构思、设计、独立评估和迭代。请在研究思路树卡片查看实时进度，也可以稍后询问研究结果。`);
          }
          sendJson(response, 200, result);
        }
        catch (error) {
          // A refusal the engine answered keeps its own 4xx status. Flattening every
          // failure to 400 made the spent-round refusal indistinguishable from the
          // route's validation errors, so it also carries a stable code and the
          // numbers the client needs to explain it.
          if (error instanceof CommandRefused) {
            // The sidecar's 401/403 is about the API's internal credential, not the
            // reader's session: forwarding it as 401 would make the desktop clear
            // the user's token and sign them out. Keep the engine's other 4xx.
            if (error.status === 401 || error.status === 403) {
              sendError(response, 502, "The Evolve service rejected the API's internal credentials; check the Evolve internal token configuration.");
              return;
            }
            const { maxRounds, round } = error.details ?? {};
            if (typeof maxRounds === "number" && typeof round === "number") {
              sendError(response, error.status, error.message, "IDEA_RESEARCH_ROUND_BUDGET_SPENT", { maxRounds, round });
            } else {
              sendError(response, error.status, error.message);
            }
            return;
          }
          sendError(response, 400, error instanceof Error ? error.message : String(error));
        }
        return;
      }
      const ideaTreeGraphMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/idea-tree\/graph$/);
      if (ideaTreeGraphMatch && request.method === "GET") {
        const sessionId = ideaTreeGraphMatch[1]!;
        if (!store.getSession(sessionId)) return sendError(response, 404, "Session not found");
        const hasIdeaTreeRun = (await store.listSessionRuns(sessionId))
          .some((run) => run.settingsSnapshot.ideaTreeEnabled);
        if (!hasIdeaTreeRun) {
          sendJson(response, 200, { graph: null, hasIdeaTreeRun: false, treeIds: [] });
          return;
        }
        const repository = ideaTreeRepository(sessionId);
        const treeIds = await repository.listTreeIds();
        const requestedTreeId = url.searchParams.get("tree_id")?.trim();
        const treeId = requestedTreeId || treeIds[0];
        if (requestedTreeId && !treeIds.includes(requestedTreeId)) {
          return sendError(response, 404, "Idea Tree not found");
        }
        const graph = treeId ? await repository.readGraph(treeId) : null;
        sendJson(response, 200, { graph, hasIdeaTreeRun: true, treeIds });
        return;
      }
      const memorySubgraphMatch = url.pathname === "/api/memory/subgraph";
      if (memorySubgraphMatch && request.method === "GET") {
        const sid = url.searchParams.get("session_id") ?? "";
        mgLog.info("GET /api/memory/subgraph in: session=%s (toggle=%s)", sid, memoryGraphEnabled() ? "on" : "off");
        if (!sid || !store.getSession(sid)) {
          mgLog.info("GET /api/memory/subgraph 404: session=%s not found", sid);
          return sendError(response, 404, "Session not found");
        }
        // Reverse-proxy to the memory-graph service; on any failure return an
        // empty subgraph with a reason so the frontend degrades gracefully.
        // - memory_graph_disabled: the toggle is off → render nothing.
        // - memory_graph_unreachable: the toggle is on but the sidecar/Neo4j
        //   is down → render a degraded notice pointing at the real prerequisites.
        const subgraph = memoryGraphEnabled()
          ? await memoryGraphClient.getSubgraph(sid).catch((error: unknown) => {
              mgLog.warn("GET /api/memory/subgraph proxy error: session=%s: %s",
                sid, error instanceof Error ? error.message : String(error));
              return { nodes: [], edges: [], total: 0, truncated: false, reason: "memory_graph_unreachable" as const };
            })
          : { nodes: [], edges: [], total: 0, truncated: false, reason: "memory_graph_disabled" as const };
        sendJson(response, 200, subgraph);
        return;
      }
      // A person deleting one Evidence record from the desktop's citation
      // card. This is a write, so it cannot use the read routes' empty-payload
      // degradation: the card must know whether the record is gone. Refusals
      // are explicit HTTP statuses instead — 404 for an unknown node, 400 for
      // a non-whitelisted type, 409 when memory is off, 502 when the sidecar
      // cannot be reached. cleanup/session|project keep their bulk semantics.
      if (request.method === "POST" && url.pathname === "/api/memory/delete/node") {
        const body = await readJson<{
          node_id?: unknown;
          node_type?: unknown;
          session_id?: unknown;
        }>(request);
        if (typeof body.node_id !== "string" || !body.node_id.trim()) {
          return sendError(response, 400, "node_id must be non-empty");
        }
        if (typeof body.node_type !== "string" || !DELETABLE_MEMORY_NODE_TYPES.has(body.node_type)) {
          return sendError(response, 400, "node_type must be Evidence", "node_type_not_deletable");
        }
        if (body.session_id !== undefined
          && (typeof body.session_id !== "string" || !body.session_id.trim())) {
          return sendError(response, 400, "session_id must be a non-empty string");
        }
        if (!memoryGraphEnabled()) {
          return sendError(response, 409, "Scientific memory is not enabled", "memory_graph_disabled");
        }
        const result = await memoryGraphClient.deleteNode(
          body.node_id.trim(),
          body.node_type as MemoryGraphNodeLabel,
          body.session_id as string | undefined,
        );
        if (result.status === "not_found") {
          return sendError(response, 404, "Memory node not found", "node_not_found");
        }
        if (result.status === "rejected") {
          return sendError(response, 400, "Memory node type is not deletable", "node_type_not_deletable");
        }
        if (result.status === "degraded") {
          // A refused internal token is not a service that never answered. The
          // status stays 502 (the write did not happen) but the message and
          // code carry the real reason, matching the read routes.
          return sendError(
            response,
            502,
            result.reason === MEMORY_GRAPH_UNAUTHORIZED
              ? "memory graph rejected the internal token"
              : "memory graph unreachable",
            result.reason ?? "memory_graph_unreachable",
          );
        }
        sendJson(response, 200, result);
        return;
      }
      // --- Memory-graph cross-session read endpoints --------------------------
      // All reverse-proxy to the Python sidecar; when the feature is off
      // (toggle off) or the sidecar/Neo4j is down, each returns an empty
      // result carrying a `reason` so the frontend degrades without errors.
      if (request.method === "POST" && url.pathname === "/api/memory/query/match") {
        const body = await readJson<{ query: string; session_id?: string }>(request);
        if (typeof body.query !== "string" || !body.query.trim()) return sendError(response, 400, "query must be non-empty");
        // Frontend search box: term-AND so typing a paper's full title returns
        // just that paper (and nodes sharing its title words), not the whole
        // corpus. The agent query_graph path pins any_term (OR) separately.
        const result = memoryGraphEnabled()
          ? await memoryGraphClient.queryMatch(body.query, body.session_id, "all_terms").catch(() => emptyMatch("memory_graph_unreachable"))
          : emptyMatch("memory_graph_disabled");
        sendJson(response, 200, result);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/memory/query/by-node-type") {
        const body = await readJson<{ node_types: MemoryGraphNodeLabel[]; session_id?: string }>(request);
        if (!Array.isArray(body.node_types) || body.node_types.length === 0 || body.node_types.some((item) => typeof item !== "string" || !item.trim())) return sendError(response, 400, "node_types must be a non-empty list");
        const result = memoryGraphEnabled()
          ? await memoryGraphClient.byNodeType(body.node_types, body.session_id).catch(() => emptyMatch("memory_graph_unreachable"))
          : emptyMatch("memory_graph_disabled");
        sendJson(response, 200, result);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/memory/query/by-edge-type") {
        const body = await readJson<{ edge_types: MemoryGraphEdgeType[]; session_id?: string }>(request);
        if (!Array.isArray(body.edge_types) || body.edge_types.length === 0 || body.edge_types.some((item) => typeof item !== "string" || !item.trim())) return sendError(response, 400, "edge_types must be a non-empty list");
        const result = memoryGraphEnabled()
          ? await memoryGraphClient.byEdgeType(body.edge_types, body.session_id).catch(() => ({
              edges: [], nodes: [], total: 0, truncated: false, reason: "memory_graph_unreachable",
            }))
          : { edges: [], nodes: [], total: 0, truncated: false, reason: "memory_graph_disabled" as const };
        sendJson(response, 200, result);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/memory/query/chain") {
        const body = await readJson<{
          node_id: string;
          session_id?: string;
          version?: number;
          kind?: string;
        }>(request);
        if (!body.node_id?.trim()) return sendError(response, 400, "node_id must be non-empty");
        // ``kind`` is a button-level chain key (e.g. "viewOutput") forwarded as-is;
        // the sidecar validates it against its _BUTTON_CHAIN_HOPS table. The old
        // full/task/artifact chain_kind field is gone.
        const result = memoryGraphEnabled()
          ? await memoryGraphClient
              .getChain(body.node_id, body.session_id, body.version, body.kind)
              .catch(() => ({
                nodes: [], edges: [], total: 0, truncated: false, reason: "memory_graph_unreachable",
              }))
          : { nodes: [], edges: [], total: 0, truncated: false, reason: "memory_graph_disabled" as const };
        sendJson(response, 200, result);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/memory/query/chain-exists") {
        // Batch existence check: for each button ``kind``, whether a non-empty
        // chain is reachable from the node. The explorer hides buttons that
        // report false before the user clicks them. Same defensive shape as
        // query/chain — toggle off or sidecar down → all-false (frontend shows
        // no buttons), never a 500.
        const body = await readJson<{
          node_id: string;
          session_id?: string;
          version?: number;
          kinds: string[];
        }>(request);
        if (!body.node_id?.trim()) return sendError(response, 400, "node_id must be non-empty");
        if (!Array.isArray(body.kinds) || body.kinds.length === 0 || body.kinds.some((item) => typeof item !== "string" || !item.trim())) {
          return sendError(response, 400, "kinds must be a non-empty list");
        }
        const result = memoryGraphEnabled()
          ? await memoryGraphClient
              .chainExists(body.node_id, body.session_id, body.version, body.kinds)
              .catch(() => Object.fromEntries(body.kinds.map((k) => [k, false])))
          : Object.fromEntries(body.kinds.map((k) => [k, false]));
        sendJson(response, 200, result);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/memory/query/scope-expansion") {
        // Subagent scope expansion: returns the scope's child ToolCalls + real
        // produces/contains/next edges (the "click to expand a scope" payload).
        // Same reverse-proxy defensive shape as query/chain — toggle off or
        // sidecar down → empty subgraph with a reason, never a 500. A 404
        // (scope absent / not a subagent) surfaces as not_found so the
        // frontend can show "scope gone" rather than a blank expansion.
        const body = await readJson<{ scope_task_id: string; session_id: string }>(request);
        if (!body.scope_task_id?.trim()) return sendError(response, 400, "scope_task_id must be non-empty");
        if (!body.session_id?.trim()) return sendError(response, 400, "session_id must be non-empty");
        const result = memoryGraphEnabled()
          ? await memoryGraphClient
              .getScopeExpansion(body.scope_task_id, body.session_id)
              .catch(() => ({ nodes: [], edges: [], total: 0, truncated: false, reason: "memory_graph_unreachable" }))
          : { nodes: [], edges: [], total: 0, truncated: false, reason: "memory_graph_disabled" as const };
        sendJson(response, 200, result);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/memory/query/group-expansion") {
        // Aggregate expansion (需求3): a folded scope with >1 product of one
        // kind (Artifact/Paper) collapses into a single virtual
        // `_group:<scopeId>:<Kind>` node in the folded view; this unpacks it
        // into the real member products + one surrogate scope→member produces
        // edge each. Same defensive shape as scope-expansion — toggle off or
        // sidecar down → empty subgraph with a reason; a 404 (malformed id /
        // absent scope) surfaces as not_found.
        const body = await readJson<{ group_id: string; session_id: string }>(request);
        if (!body.group_id?.trim()) return sendError(response, 400, "group_id must be non-empty");
        if (!body.session_id?.trim()) return sendError(response, 400, "session_id must be non-empty");
        const result = memoryGraphEnabled()
          ? await memoryGraphClient
              .getGroupExpansion(body.group_id, body.session_id)
              .catch(() => ({ nodes: [], edges: [], total: 0, truncated: false, reason: "memory_graph_unreachable" }))
          : { nodes: [], edges: [], total: 0, truncated: false, reason: "memory_graph_disabled" as const };
        sendJson(response, 200, result);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/memory/trace/provenance") {
        // Reviewer authenticity trace: ordered provenance chain + broken/
        // truncated/reason. Same reverse-proxy three-step as query/chain —
        // toggle off or sidecar down → empty trace with a reason, never a 500.
        const body = await readJson<{
          node_id?: string;
          target_label?: string;
          max_hops?: number;
          session_id?: string;
        }>(request);
        if (!body.node_id?.trim()) return sendError(response, 400, "node_id must be non-empty");
        const result = memoryGraphEnabled()
          ? await memoryGraphClient.traceProvenance(
              { nodeId: body.node_id, targetLabel: body.target_label, maxHops: body.max_hops },
              body.session_id,
            ).catch(() => emptyTrace("memory_graph_unreachable"))
          : emptyTrace("memory_graph_disabled");
        sendJson(response, 200, result as MemoryGraphTraceResult);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/memory/query/artifact-provenance") {
        const artifactId = url.searchParams.get("artifact_id") ?? "";
        const version = Number(url.searchParams.get("version"));
        if (!artifactId || !Number.isFinite(version) || version < 1) {
          return sendError(response, 400, "artifact_id + version required");
        }
        const sessionId = url.searchParams.get("session_id") ?? undefined;
        // Reverse-proxy to the sidecar's provenance aggregation endpoint (graph
        // = directory: hashes / routing keys only). The Node handler turns
        // these into bodies, falling back to the legacy SessionStore endpoint
        // when the graph is off/unreachable or the version was not mirrored.
        const result = memoryGraphEnabled()
          ? await memoryGraphClient.getArtifactProvenance(artifactId, version, sessionId).catch(() => null)
          : null;
        if (!result) {
          sendJson(response, 200, { reason: "memory_graph_disabled" });
        } else {
          sendJson(response, 200, result);
        }
        return;
      }
      if (artifactAnnotationsMatch && request.method === "POST") {
        sendJson(response, 201, await store.createArtifactAnnotation(
          artifactAnnotationsMatch[1]!,
          artifactAnnotationsMatch[2]!,
          await readJson<CreateArtifactAnnotationRequest>(request),
        ));
        return;
      }

      const backgroundActionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/background-tasks\/([^/]+)\/([^/]+)\/actions\/([^/]+)$/);
      if (backgroundActionMatch && request.method === "POST") {
        await handleBackgroundTaskAction(response, backgroundRouteDeps,
          decodePathParam(backgroundActionMatch[1]!, "sessionId"),
          decodePathParam(backgroundActionMatch[2]!, "kind"),
          decodePathParam(backgroundActionMatch[3]!, "id"),
          decodePathParam(backgroundActionMatch[4]!, "action"));
        return;
      }
      const backgroundTasksMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/background-tasks$/);
      if (backgroundTasksMatch && request.method === "GET") {
        await handleBackgroundTasksList(response, backgroundRouteDeps, decodePathParam(backgroundTasksMatch[1]!, "sessionId"));
        return;
      }
      const scheduleMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/schedules(?:\/([^/]+)(?:\/(history))?)?$/);
      if (scheduleMatch) {
        const sessionId = decodePathParam(scheduleMatch[1]!, "sessionId");
        if (!store.getSession(sessionId)) return sendError(response, 404, `Session not found: ${sessionId}`);
        const scheduleId = scheduleMatch[2] === undefined ? undefined : decodePathParam(scheduleMatch[2], "id");
        const historyRoute = scheduleMatch[3] === "history";
        try {
          if (scheduleId === undefined) {
            if (request.method === "GET") {
              sendJson(response, 200, store.schedules.listSession(sessionId, scheduleQuery(url.searchParams)));
              return;
            }
            if (request.method === "POST") {
              store.assertSessionWritable(sessionId);
              const body = await readJson<Record<string, unknown>>(request);
              const timing = scheduleTimingFromBody(body);
              if (!timing) throw new ScheduleError("SCHEDULE_INVALID_TIMING", "timing is required: provide rrule, cron, every_seconds, after_seconds or timing");
              const task = store.schedules.create({ sessionId, agentId: "main" }, {
                projectId: store.getSession(sessionId)!.projectId,
                title: body.title as string,
                prompt: body.prompt as string,
                timing,
                ...(body.target !== undefined ? { target: body.target as import("../schedule/service.js").ScheduleTarget } : {}),
              });
              sendJson(response, 201, task);
              return;
            }
            return sendError(response, 405, "Unsupported schedule operation");
          }
          if (historyRoute) {
            if (request.method !== "GET") return sendError(response, 405, "Unsupported schedule operation");
            const limitParam = url.searchParams.get("limit");
            const limit = limitParam === null ? undefined : Number(limitParam);
            sendJson(response, 200, { deliveries: store.schedules.historyForSession(sessionId, scheduleId, limit) });
            return;
          }
          if (request.method === "GET") {
            sendJson(response, 200, store.schedules.getForSession(sessionId, scheduleId));
            return;
          }
          if (request.method === "PATCH") {
            store.assertSessionWritable(sessionId);
            const body = await readJson<Record<string, unknown>>(request);
            const row = store.schedules.requireSessionRow(sessionId, scheduleId);
            const owner = store.schedules.ownerOf(row);
            const expectedUpdatedAt = typeof body.expectedUpdatedAt === "string" ? body.expectedUpdatedAt : undefined;
            if (body.action !== undefined && body.action !== "update" && body.action !== "pause" && body.action !== "resume") {
              throw new ScheduleError("SCHEDULE_INVALID_INPUT", "action must be update, pause or resume");
            }
            const timing = scheduleTimingFromBody(body);
            const hasDefinition = body.title !== undefined || body.prompt !== undefined || timing !== undefined || body.target !== undefined;
            if (body.action === "pause" || (body.active === false && !hasDefinition)) {
              sendJson(response, 200, store.schedules.pause(owner, scheduleId, expectedUpdatedAt));
              return;
            }
            if (body.action === "resume" || (body.active === true && !hasDefinition)) {
              sendJson(response, 200, store.schedules.resume(owner, scheduleId, expectedUpdatedAt));
              return;
            }
            const update: ScheduleUpdateInput = {
              ...(body.title !== undefined ? { title: body.title as string } : {}),
              ...(body.prompt !== undefined ? { prompt: body.prompt as string } : {}),
              ...(timing !== undefined ? { timing } : {}),
              ...(body.target !== undefined ? { target: body.target as import("../schedule/service.js").ScheduleTarget } : {}),
              ...(body.active !== undefined ? { active: body.active as boolean } : {}),
              ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
            };
            sendJson(response, 200, store.schedules.update(owner, scheduleId, update));
            return;
          }
          if (request.method === "DELETE") {
            store.assertSessionWritable(sessionId);
            const row = store.schedules.requireSessionRow(sessionId, scheduleId);
            const owner = store.schedules.ownerOf(row);
            const body = await readOptionalJson<{ expectedUpdatedAt?: unknown }>(request).catch(() => undefined);
            const expectedUpdatedAt = url.searchParams.get("expectedUpdatedAt")
              ?? (body && typeof body === "object" && !Array.isArray(body) && typeof body.expectedUpdatedAt === "string" ? body.expectedUpdatedAt : undefined)
              ?? undefined;
            sendJson(response, 200, store.schedules.delete(owner, scheduleId, expectedUpdatedAt));
            return;
          }
          return sendError(response, 405, "Unsupported schedule operation");
        } catch (error) {
          if (scheduleErrorAnswer(response, error)) return;
          throw error;
        }
      }
      const activityMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/agent-activity(?:\/(executions|transfers|timers)\/([^/]+)\/(logs|cancel|reconcile))?$/);
      if (activityMatch) {
        const sessionId = decodePathParam(activityMatch[1]!, "sessionId");
        if (!store.getSession(sessionId)) return sendError(response, 404, `Session not found: ${sessionId}`);
        const owners = [{ sessionId, agentId: "main" }, ...store.listSubagents(sessionId).map((child) => ({ sessionId, agentId: `subagent:${child.id}` }))];
        const executions = owners.flatMap((owner) => store.shellExecutions.list(owner));
        const transfers = owners.flatMap((owner) => store.transfers.list(owner));
        const timers = owners.flatMap((owner) => store.notifications.timers(owner));
        if (!activityMatch[2] && request.method === "GET") {
          sendJson(response, 200, { executions, transfers, timers, agents: owners.map((owner) => ({ ...owner, stopped: !store.notifications.canWakeAgent(owner) })) });
          return;
        }
        const kind = activityMatch[2]; const id = decodePathParam(activityMatch[3] ?? "", "id"); const operation = activityMatch[4];
        const item = (kind === "executions" ? executions : kind === "transfers" ? transfers : timers).find((entry) => entry.id === id);
        if (!item) {
          const noun = kind === "executions" ? "Execution" : kind === "transfers" ? "Transfer" : "Timer";
          return sendError(response, 404, `${noun} not found: ${id}`);
        }
        const owner = { sessionId, agentId: item.agentId };
        const runner = shellExecutionRunnerFor(sessionId);
        if (kind === "executions" && operation === "logs" && request.method === "GET") {
          const cursor = Number(url.searchParams.get("cursor") ?? 0);
          if (!Number.isSafeInteger(cursor) || cursor < 0) return sendError(response, 400, "Invalid log cursor");
          sendJson(response, 200, await store.shellExecutions.logs(id, owner, runner, cursor)); return;
        }
        if (operation === "cancel" && request.method === "POST") {
          // Explicit management remains available even after Stop/Archive; it never starts work.
          if (kind === "executions") sendJson(response, 200, await store.shellExecutions.cancel(id, owner, runner));
          else if (kind === "transfers") sendJson(response, 200, await store.transfers.cancel(id, owner));
          else { store.notifications.cancelTimer(owner, id); sendJson(response, 200, { cancelled: true }); }
          return;
        }
        if (operation === "reconcile" && request.method === "POST") {
          // Ask the Runner for the same Execution ID and settle via wait/reconcile.
          // The command is never resubmitted.
          if (kind !== "executions") return sendError(response, 405, "Only executions can be reconciled");
          sendJson(response, 200, await store.shellExecutions.wait(id, owner, 0, undefined, runner));
          return;
        }
        return sendError(response, 405, "Unsupported activity operation");
      }
      const resumeChildMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/subagents\/([^/]+)\/resume$/);
      if (resumeChildMatch && request.method === "POST") {
        const sessionId = decodePathParam(resumeChildMatch[1]!, "sessionId"); const subagentId = decodePathParam(resumeChildMatch[2]!, "subagentId");
        if (!store.getSession(sessionId)) return sendError(response, 404, `Session not found: ${sessionId}`);
        store.assertSessionWritable(sessionId);
        if (!store.listSubagents(sessionId).some((child) => child.id === subagentId)) return sendError(response, 404, `Subagent not found: ${subagentId}`);
        store.notifications.resumeAgent({ sessionId, agentId: `subagent:${subagentId}` });
        sendJson(response, 200, { resumed: true }); return;
      }
      const executionRunsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/execution-runs$/);
      if (executionRunsMatch && request.method === "GET") {
        if (!store.getSession(executionRunsMatch[1]!)) return sendError(response, 404, "Session not found");
        const runs = await store.listExecutionRuns(executionRunsMatch[1]!);
        sendJson(response, 200, await sessionExecutionRuns(store, provenanceRecorder, runs));
        return;
      }

      const runFileDiffMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/runs\/([^/]+)\/file-diff$/);
      if (runFileDiffMatch && request.method === "GET") {
        if (!store.getSession(runFileDiffMatch[1]!)) return sendError(response, 404, "Session not found");
        const path = url.searchParams.get("path") ?? "";
        if (path === "") return sendError(response, 400, "path is required");
        const diff = await runFileDiff(store, provenanceRecorder, runFileDiffMatch[1]!, runFileDiffMatch[2]!, path);
        if (diff === undefined) return sendError(response, 404, "File change not found");
        sendJson(response, 200, diff);
        return;
      }

      const derivationsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/artifact-derivations$/);
      if (derivationsMatch && request.method === "GET") {
        if (!store.getSession(derivationsMatch[1]!)) return sendError(response, 404, "Session not found");
        sendJson(response, 200, await store.listArtifactDerivations(derivationsMatch[1]!));
        return;
      }

      const claimsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/claims$/);
      if (claimsMatch && request.method === "GET") {
        if (!store.getSession(claimsMatch[1]!)) return sendError(response, 404, "Session not found");
        sendJson(response, 200, await store.listClaims(claimsMatch[1]!));
        return;
      }

      const evidenceLinksMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/evidence-links$/);
      if (evidenceLinksMatch && request.method === "GET") {
        if (!store.getSession(evidenceLinksMatch[1]!)) return sendError(response, 404, "Session not found");
        sendJson(response, 200, await store.listEvidenceLinks(evidenceLinksMatch[1]!));
        return;
      }

      const manifestsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/prompt-manifests$/);
      if (manifestsMatch && request.method === "GET") {
        if (!store.getSession(manifestsMatch[1]!)) return sendError(response, 404, "Session not found");
        sendJson(response, 200, await store.listPromptManifests(manifestsMatch[1]!));
        return;
      }

      const usageMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/usage$/);
      if (usageMatch && request.method === "GET") {
        if (!store.getSession(usageMatch[1]!)) return sendError(response, 404, "Session not found");
        sendJson(response, 200, await store.getSessionUsageSummary(usageMatch[1]!));
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/usage/analytics") {
        sendJson(response, 200, await usageAnalyticsSummary(url));
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/usage/analytics/export") {
        const format = url.searchParams.get("format") ?? "csv";
        const summary = await usageAnalyticsSummary(url);
        if (format === "json") {
          response.writeHead(200, {
            "cache-control": "no-store",
            "content-disposition": "attachment; filename=\"model-usage-analytics.json\"",
            "content-type": "application/json; charset=utf-8",
            "x-content-type-options": "nosniff",
          });
          response.end(`${JSON.stringify(summary, null, 2)}\n`);
          return;
        }
        if (format === "csv") {
          const body = modelUsageAnalyticsToCsv(summary, { displayCurrency: usageDisplayCurrency(url) });
          response.writeHead(200, {
            "cache-control": "no-store",
            "content-disposition": "attachment; filename=\"model-usage-analytics.csv\"",
            "content-length": Buffer.byteLength(body),
            "content-type": "text/csv; charset=utf-8",
            "x-content-type-options": "nosniff",
          });
          response.end(body);
          return;
        }
        sendError(response, 400, "Usage export format must be csv or json");
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/usage/models") {
        sendJson(response, 200, await store.getGlobalModelUsageSummary());
        return;
      }

      const casMatch = url.pathname.match(/^\/api\/cas\/([a-f0-9]{64})$/);
      if (casMatch && request.method === "GET") {
        send(response, 200, "application/octet-stream", await provenanceRecorder.cas.read(casMatch[1]!));
        return;
      }
      if (filesMatch && request.method === "POST") {
        store.assertSessionWritable(filesMatch[1]!);
        const body = await readJson<UploadFileRequest>(request);
        const workspaceRoot = store.workspacePath(filesMatch[1]!);
        const target = resolveWorkspaceFile(workspaceRoot, body.path ?? "");
        // A segment named for a Windows device is not a file there: the write
        // targets the device, fails, or, for CON, goes to the console. The rule is
        // checked on every host and on both separators, so the answer does not
        // depend on which platform serves the request.
        const deviceSegment = findWindowsReservedDeviceSegment(workspaceRoot, target);
        if (deviceSegment) {
          return sendError(
            response,
            400,
            `Workspace path names the reserved Windows device "${deviceSegment}"; rename it before writing`,
          );
        }
        if (Buffer.byteLength(body.content ?? "") > 1_000_000) return sendError(response, 413, "File exceeds 1 MB");
        await withWorkspaceMutation(new VersionStore(store.dataDir), workspaceRoot, async () => {
          // This route writes the target directly (no upload allocation step),
          // so refuse a case-only Artifact name before the write as well.
          store.assertArtifactNameAvailable(filesMatch[1]!, normalizeWorkspaceRelativePath(workspaceRoot, body.path ?? ""));
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, body.content ?? "", "utf8");
          await provenanceRecorder.registerWorkspaceArtifact({
            origin: "user_upload",
            originMeta: { uploadedFilename: body.path },
            path: body.path,
            sessionId: filesMatch[1]!,
            workspaceRoot,
          });
        }, { kind: "user-file-write" });
        sendJson(response, 201, (await listWorkspaceFiles(store, filesMatch[1]!)).find((file) => file.path === body.path));
        return;
      }

      const fileMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/file$/);
      if (fileMatch && request.method === "GET") {
        if (!store.getSession(fileMatch[1]!)) return sendError(response, 404, "Session not found");
        const requestedPath = url.searchParams.get("path") ?? "";
        const target = resolveWorkspaceFile(store.workspacePath(fileMatch[1]!), requestedPath);
        if (url.searchParams.get("preview") === "true") {
          const handle = await open(target, "r");
          try {
            const info = await handle.stat();
            if (!info.isFile()) return sendError(response, 400, "Path is not a file");
            // Bound preview IO/memory independently of the full-file download.
            const limit = 256 * 1024;
            const buffer = Buffer.alloc(Math.min(info.size, limit));
            let offset = 0;
            while (offset < buffer.length) {
              const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
              if (!bytesRead) break;
              offset += bytesRead;
            }
            response.setHeader("x-workspace-file-size", String(info.size));
            response.setHeader("x-workspace-preview-truncated", String(info.size > offset));
            send(response, 200, contentTypeForPath(target), buffer.subarray(0, offset));
          } finally {
            await handle.close();
          }
          return;
        }
        send(response, 200, contentTypeForPath(target), await readFile(target));
        return;
      }

      const cancelRunMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/runs\/current\/cancel$/);
      if (cancelRunMatch && request.method === "POST") {
        const sessionId = cancelRunMatch[1]!;
        await cancelCurrentSessionRun(response, store, sessionId, false, shellExecutionRunnerFor(sessionId));
        scheduleSessionRuns(store, runnerClient, provenanceRecorder, mcpBroker, webBroker, mcpRegistry, mcpCatalog,
          artifactManager, paperService, remoteCompute, skillCatalog, skillLibraryCatalog,
          ideaTreeAuthorities, ideaTreeRepository(sessionId), memoryGraphSink, sessionId,
          config, memoryGraphClient, evolveRuntimeFactory);
        return;
      }

      const messagesMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/);
      if (messagesMatch && request.method === "POST") {
        if (!store.getSession(messagesMatch[1]!)) return sendError(response, 404, "Session not found");
        await streamAgentRun(
          request,
          response,
          store,
          runnerClient,
          provenanceRecorder,
          mcpBroker,
          webBroker,
          mcpRegistry,
          mcpCatalog,
          artifactManager,
          paperService,
          remoteCompute,
          skillCatalog,
          skillLibraryCatalog,
          ideaTreeAuthorities,
          ideaTreeRepository(messagesMatch[1]!),
          memoryGraphSink,
          messagesMatch[1]!,
          await readJson<SendMessageRequest>(request),
          config,
          memoryGraphClient,
          evolveRuntimeFactory,
        );
        return;
      }

      const packageImportEligibilityMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/research-package-import-eligibility$/);
      if (packageImportEligibilityMatch && request.method === "GET") {
        const sessionId = packageImportEligibilityMatch[1]!;
        if (!store.getSession(sessionId)) return sendError(response, 404, "Session not found");
        sendJson(response, 200, { canImport: !isEvidenceSessionReadOnly(store.getSession(sessionId)) && !(await sessionHasResearchHistory(sessionId)) });
        return;
      }

      if (url.pathname.startsWith("/api/")) {
        sendError(response, 404, "Not found");
        return;
      }
      if (request.method === "GET") {
        await serveStatic(response, config.staticDir, url.pathname);
        return;
      }
      sendError(response, 404, "Not found");
    } catch (error) {
      // A streaming response has already committed its status and headers.
      // Sending a JSON error here would reject the async HTTP listener.
      if (response.headersSent) {
        apiLog.error("request_error_after_headers", {
          errorMessage: shortErrorMessage(error),
          method: request.method ?? "UNKNOWN",
          path: requestPath,
          status: response.statusCode,
        });
        response.destroy(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const code = (error as NodeJS.ErrnoException).code;
      const message = error instanceof Error ? error.message : "Request failed";
      const skillLibraryStatus = skillLibraryErrorStatus(error);
      const skillMarketplaceFailure = error instanceof SkillMarketplaceError ? error : undefined;
      // A `.sdresearch` upload the parser refused is the caller's file: the
      // status and the sentence the dialog shows follow that file, not the
      // generic 500 an unclassified fault gets (#1540).
      const packageRefusal = researchPackageRefusal(error, requestPath);
      if (error instanceof ApiStatusError) sendError(response, error.statusCode, message, error.code, error.details);
      else if (error instanceof ExternalWorkspaceError) sendError(response, error.statusCode, message, error.code);
      else if (error instanceof StartupUnavailableError) {
        // The reason is logged for an operator; the caller gets the state, not
        // an initialization error (a validation message here used to answer 400).
        apiLog.error("request_service_unavailable", {
          errorMessage: shortErrorMessage(error.reason),
          method: request.method ?? "UNKNOWN",
          path: requestPath,
        });
        sendError(response, 503, "Service is starting or unavailable");
      }
      else if (error instanceof SessionStoreHttpError) sendError(response, error.statusCode, message, error.code);
      else if (error instanceof IdeaTreePersistenceError || error instanceof IdeaTreeRuntimeError) {
        sendError(
          response,
          error.code === "PERSISTENCE_UNAVAILABLE" ? 503 : error.code === "REVISION_CONFLICT" ? 409 : 500,
          message,
        );
      }
      // A refused Skill import answers with the facts behind the sentence, so
      // a localized surface can say what was over the cap, by how much, and
      // what to do next instead of echoing the validator's English. The prose
      // stays in `error` for callers that show the server's own text.
      else if ((error as { skillRefusal?: unknown }).skillRefusal !== undefined) {
        sendError(
          response,
          code === "PAYLOAD_TOO_LARGE" ? 413 : 400,
          message,
          "SKILL_PACKAGE_REFUSED",
          { refusal: (error as { skillRefusal: unknown }).skillRefusal },
        );
      }
      else if (code === "EVOLVE_UNAVAILABLE") sendError(response, 503, message);
      else if (code === "ENOENT") sendError(response, 404, "File not found");
      else if (code === "PAYLOAD_TOO_LARGE" || code === "QUOTA_EXCEEDED") {
        // A research package over the cap gets a stable code so both clients show
        // localized copy; the generic branches keep their existing messages.
        if ((error as { limitLabel?: string }).limitLabel === "Research package")
          sendError(response, 413, RESEARCH_PACKAGE_TOO_LARGE_MESSAGE, "RESEARCH_PACKAGE_TOO_LARGE");
        else sendError(response, 413, error instanceof Error ? error.message : "Payload too large");
      }
      else if (code === RESEARCH_PACKAGE_TOO_LARGE_CODE || message === RESEARCH_PACKAGE_TOO_LARGE_MESSAGE)
        sendError(response, 413, RESEARCH_PACKAGE_TOO_LARGE_MESSAGE, RESEARCH_PACKAGE_TOO_LARGE_CODE);
      else if (code === RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE)
        // The message already names the bound and both ways under it, so it is
        // passed through rather than replaced with a generic sentence.
        sendError(response, 413, message, RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE);
      else if (packageRefusal !== undefined)
        sendError(response, packageRefusal.status, packageRefusal.message, packageRefusal.code);
      else if (code === "CONFLICT") sendError(response, 409, message);
      else if (code === "UNSUPPORTED_MEDIA_TYPE") sendError(response, 415, message);
      else if (code === "SKILL_NOT_FOUND") sendError(response, 404, message);
      // The marketplace's own refusals carry their status and their code: the
      // client shows a different remedy for each one.
      else if (skillMarketplaceFailure) sendError(response, skillMarketplaceErrorStatus(skillMarketplaceFailure)!, message, skillMarketplaceFailure.code);
      else if (code === "SKILL_CONFLICT" || code === "SKILL_READ_ONLY") sendError(response, 409, message);
      // A package that is not the hub release it claims means the hub changed
      // what it serves under the same listing. The reader's remedy is to
      // refresh and look again, which is the conflict answer; the code lets a
      // client offer that remedy rather than reading the prose.
      else if (code === "SKILL_HUB_CONTENT_CHANGED") sendError(response, 409, message, "SKILL_HUB_CONTENT_CHANGED");
      // A package the caller handed over is wrong, whatever wording the
      // validator chose: the code is the stable signal, not its prose.
      else if (code === "SKILL_VALIDATION") sendError(response, 400, message);
      else if (skillLibraryStatus !== undefined) sendError(response, skillLibraryStatus, message);
      else if (code === "INVALID_WEB_SETTINGS") sendError(response, 400, message);
      // `normalizeSandboxNetworkSettings` tags every rejection with this code,
      // so the status follows the code rather than the prose of a message a
      // later edit could reword. Only the validation is tagged: a catalog write
      // failure in the same save keeps its 500 and the log line below.
      else if (code === "INVALID_SANDBOX_NETWORK_SETTINGS") sendError(response, 400, message);
      else if (code === "INVALID_GITHUB_ACCESS_SETTINGS") sendError(response, 400, message);
      else if (code === "INVALID_IDEA_TREE_SETTINGS") sendError(response, 400, message);
      // A refused upload name is the caller's own input, whatever the wording of
      // the guard that refused it: `sanitizeUploadFilename` tags every branch with
      // this code, so the status follows the code rather than the prose of a
      // message a later edit could reword.
      else if (code === "INVALID_UPLOAD_PATH") sendError(response, 400, message);
      // A part whose header block passes the reader's ceiling is refused by a
      // bound this server once accepted bodies past, so the caller crossing it
      // is client input: 400 with the refusal's own wording, matched by the
      // code so a wording edit cannot turn it back into a server fault.
      else if (code === WORKSPACE_UPLOAD_HEADERS_MALFORMED_CODE) sendError(response, 400, message);
      else if (/^(Project|Session|Proxy server|Provider|Model) not found(?:: .+)?$/.test(message)) sendError(response, 404, message);
      else if (/^(Execution|Transfer|Timer|Subagent) not found: .+$/.test(message)) sendError(response, 404, message);
      else if (message === "Session is archived and read-only") sendError(response, 409, message);
      else if (message.startsWith("Proxy server is referenced by ")) sendError(response, 409, message);
      else if (code === "SPECIALIST_RUNTIME_INVALID") sendError(response, 400, message);
      else if (error instanceof RunnerHttpError && (error.statusCode === 401 || error.statusCode === 403)) {
        sendError(response, 502, "Runner rejected the API server's credentials. Check the configured Runner credentials.", "RUNNER_AUTH_FAILED");
      }
      else if (error instanceof RunnerHttpError
        && [400, 404, 409].includes(error.statusCode)
        && (requestPath.endsWith("/environments/validate-external")
          || requestPath.endsWith("/authorization")
          || (request.method === "POST" && /^\/api\/environments(?:\/[^/]+\/(?:install|uninstall))?$/.test(requestPath))
          || (request.method === "POST" && /^\/api\/(?:runners|remote-hosts)\/[^/]+\/environments(?:\/[^/]+\/(?:install|uninstall))?$/.test(requestPath))
          || (request.method === "DELETE" && /^\/api\/environments\/[^/]+$/.test(requestPath))
          || (request.method === "DELETE" && /^\/api\/(?:runners|remote-hosts)\/[^/]+\/environments\/[^/]+$/.test(requestPath)))) {
        sendError(response, error.statusCode, message);
      }
      // A path segment that is not valid percent-encoding is the caller's own
      // input, not a fault here: 400 with the parameter named, and no
      // `unclassified_request_error` line describing a client mistake as a
      // server fault.
      else if (code === "MALFORMED_PATH_PARAM") sendError(response, 400, message);
      // [F5] A stored model-secret key that cannot be unwrapped (copied from
      // another account/machine) is an operator-actionable diagnosis, not an
      // internal fault to hide behind "Internal server error": forward the
      // sentence so the person on the other side can act on it. Matched by the
      // error's code, not its prose — a wording change in store/secrets.ts
      // must not silently turn this diagnosis back into a generic 500.
      else if (error instanceof ModelSecretKeyError) {
        sendError(response, 500, message, "MODEL_SECRET_KEY_UNREADABLE");
      }
      else if (isKnownClientInputError(error)) sendError(response, 400, message);
      else {
        apiLog.error("unclassified_request_error", {
          errorMessage: shortErrorMessage(error),
          method: request.method ?? "UNKNOWN",
          path: requestPath,
          status: 500,
        });
        sendError(response, 500, "Internal server error");
      }
    }
  });
  let hasListened = false;
  let hasClosed = false;
  let closePromise: Promise<void> | undefined;
  let cleanupPromise: Promise<void> | undefined;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolveClose) => { resolveClosed = resolveClose; });
  const cleanup = () => cleanupPromise ??= (async () => {
    await retireSessionSchedulers(store);
    reviewerAuditCoordinator.close();
    bootWorkAbort.abort();
    jiuwenSwarmWebSyncAbort.abort();
    // Startup may still be opening stores when a short-lived test server is
    // closed. Wait for that work to settle before closing the store; otherwise
    // its async writers can access a data directory after the caller removes it.
    await ready.catch(() => undefined);
    // Cancel the boot companions before waiting for them: the order is "cancel
    // the external waits, then drain". Aborting first is what keeps a companion
    // from starting its work while teardown is running: `catalogBootRefresh`
    // from opening gateway connections, the warm from creating a key file.
    await catalogBootRefresh;
    // Then join what the abort cannot cancel: a key resolution or a seed that
    // had already started when the abort fired. Awaiting them is what keeps
    // their writes out of the window between this close returning and the
    // caller removing the directory (#2365).
    await bootModelSecretKeyWarm;
    await sampleSessionSeed;
    await swarmWebBootSync;
    await hyperbotBootRecovery;
    await exportPreviews.close();
    await packageExports.close();
    firstTurnWarmupAbort.abort();
    // The warm-up may already be hashing or logging when the abort fires; join
    // it so its API log write lands before this close returns (#2365).
    await firstTurnWarmup;
    // Deletions answer from the catalog and reclaim files afterwards; leaving
    // them mid-flight would hand the next start a journal to finish.
    await store.whenDeletionsSettle();
    ideaResearch.close();
    await (await platform.connectorPlugins).dispose();
    remoteCompute.close();
    mcpBroker.close();
    webBroker.close();
    try {
      await platform.customMcpServers.close();
      await mcpGateway.close?.();
    } catch (error) {
      apiLog.warn("mcp_shutdown_failed", { errorMessage: shortErrorMessage(error) });
    }
  })().finally(async () => {
    // A cancelled run may already have returned its terminal event while its
    // uncancellable CAS/trajectory writes still run. Join their owner promises
    // before draining the Store queues or closing the database they use.
    await drainRecordingWork(config.dataDir);
    // Recording can enqueue graph mirrors. Stop their retry/batch timers and
    // join outstanding requests and failure logs before the directory is free.
    await memoryGraphSink.close();
    // Array writes are write-temp-then-rename, and closing the store does not
    // stop them (they never touch SQLite). Drain them last, after every other
    // teardown step above has had its chance to write, so a caller removing the
    // data directory right after cannot turn a rename still between its two
    // steps into an ENOENT.
    await store.whenWritesSettle().catch(() => false);
    store.close();
  });
  server.once("listening", () => { hasListened = true; });
  server.once("close", () => {
    hasClosed = true;
    resolveClosed();
    void cleanup();
  });
  apiServerLifecycles.set(server, {
    close: () => closePromise ??= (async () => {
      if (server.listening) {
        await closeHttpServer(server);
      } else if (hasListened && !hasClosed) {
        await closed;
      }
      await cleanup();
    })(),
  });
  // A due scheduled task creates its target Session when required (new_once on
  // first delivery, new on every delivery), then enqueues one normal model
  // turn through the same session-message path and scheduler as user messages.
  // Configured after `ready`: SessionStore opens its SQLite database in load().
  const configureScheduleDelivery = () => store.schedules.setDelivery(async (request) => {
    let targetSessionId = request.targetSessionId;
    if (request.createSession) {
      const creator = store.getSession(request.creatorSessionId);
      if (!creator) throw new ScheduleTargetUnavailableError("Creator Session was not found");
      const project = store.getProject(request.projectId) ?? store.getProject(creator.projectId);
      if (!project) throw new ScheduleTargetUnavailableError("Target Project was not found");
      if (!store.getSession(targetSessionId)) {
        try {
          // `restorationSessionId` is a research-restoration capability and is
          // rejected outside `withResearchRestoration`; a scheduled target is an
          // ordinary new Session. Use the id the store assigns and persist it
          // for `new_once` on the first delivery.
          const created = await store.createSession(project.id, request.schedule.title, structuredClone(creator.settingsOverrides), {
            approvalMode: creator.approvalMode,
            autoApplyLowRiskConfiguration: creator.autoApplyLowRiskConfiguration,
            runnerRecovery: creator.runnerRecovery,
            reviewCriteria: creator.reviewCriteria,
            reviewMode: creator.reviewMode,
            remoteRunnerHostIds: creator.remoteRunnerHostIds,
            runnerIds: creator.runnerIds,
            specialistId: creator.specialistId,
          }, {
            allowUnconfiguredModel: true,
            selectFallbackModel: true,
          });
          targetSessionId = created.id;
        } catch (error) {
          if (!store.getSession(targetSessionId)) throw error;
        }
      }
    }
    const targetSession = store.getSession(targetSessionId);
    if (!targetSession) throw new ScheduleTargetUnavailableError("Target Session was not found");
    if (targetSession.archivedAt) throw new ScheduleTargetUnavailableError("Target Session is archived");
    const run = await createQueuedRun(store, skillCatalog, skillLibraryCatalog, ideaTreeAuthorities, targetSessionId,
      { content: request.prompt }, ideaTreeRepository(targetSessionId),
      { scheduleId: request.schedule.id, scheduleTitle: request.schedule.title, dueAt: new Date(request.dueAt).toISOString() });
    scheduleSessionRuns(store, runnerClient, provenanceRecorder, mcpBroker, webBroker,
      mcpRegistry, mcpCatalog, artifactManager, paperService, remoteCompute, skillCatalog, skillLibraryCatalog,
      ideaTreeAuthorities, ideaTreeRepository(targetSessionId), memoryGraphSink, targetSessionId, config, memoryGraphClient, evolveRuntimeFactory);
    return { sessionId: targetSessionId, runId: run.id };
  });
  const dispatcher = new NotificationDispatcher(store,
    (batch) => createNotificationRun(store, skillLibraryCatalog, batch),
    (sessionId) => scheduleSessionRuns(store, runnerClient, provenanceRecorder, mcpBroker, webBroker,
      mcpRegistry, mcpCatalog, artifactManager, paperService, remoteCompute, skillCatalog, skillLibraryCatalog,
      ideaTreeAuthorities, ideaTreeRepository(sessionId), memoryGraphSink, sessionId, config, memoryGraphClient, evolveRuntimeFactory));
  let notificationTimer: ReturnType<typeof setInterval> | undefined;
  let exportPreviewTimer: ReturnType<typeof setInterval> | undefined;
  let notificationClosed = false;
  void ready.then(() => {
    if (notificationClosed) return;
    configureScheduleDelivery();
    exportPreviewTimer = setInterval(() => { void exportPreviews.tick(); }, 3_000);
    exportPreviewTimer.unref();
    notificationTimer = setInterval(() => {
      void dispatcher.tick().catch((error) => apiLog.warn("notification_dispatch_failed", { errorMessage: shortErrorMessage(error) }));
    }, 500);
    notificationTimer.unref();
  }).catch(() => undefined); // normal startup error handling owns ready failures
  server.once("close", () => { notificationClosed = true; clearInterval(notificationTimer); clearInterval(exportPreviewTimer); exportPreviews.close(); dispatcher.close(); });
  let configurationTimer: ReturnType<typeof setInterval> | undefined;
  let configurationClosed = false;
  let configurationBusy = false;
  const processConfigurationTimers = async () => {
    if (configurationClosed || configurationBusy) return;
    configurationBusy = true;
    try {
      await conversationalConfiguration().tick();
      for (const pending of store.listDueConnectorConfigurationRequests(new Date().toISOString(), 100)) {
        const session = store.getSession(pending.sessionId);
        if (!session || session.archivedAt || !session.autoApplyLowRiskConfiguration) {
          store.withdrawConnectorAutoApply(pending.sessionId, pending.id);
          continue;
        }
        if (pending.state !== "awaiting_confirmation" || !pending.autoApplyAt
          || Date.parse(pending.autoApplyAt) > Date.now() || !session.autoApplyLowRiskConfiguration) continue;
        if (await sessionHasActiveRunExceptConfigurationWait(store, session.id, pending.id)) {
          store.deferConnectorConfigurationAutoApply(pending.id, new Date(Date.now() + 5_000).toISOString());
          continue;
        }
        try {
          const framework = conversationalConfiguration();
          const generic = framework.repository.get(pending.id, session.id);
          if (generic) {
            // A V2 companion is never approved by the legacy writer: use its exact preview.
            if (generic.view.state === "awaiting_confirmation" && generic.view.autoApplyAt
              && Date.parse(generic.view.autoApplyAt) <= Date.now() && generic.view.previewDigest) {
              await framework.decide(session.id, pending.id, { decision: "apply", revision: generic.view.revision,
                previewDigest: generic.view.previewDigest }, `auto:${pending.id}:${generic.view.revision}`, "auto");
            } else if (generic.view.state === "awaiting_confirmation" && generic.view.autoApplyAt && Date.parse(generic.view.autoApplyAt) > Date.now()) {
              store.deferConnectorConfigurationAutoApply(pending.id, generic.view.autoApplyAt);
            } else {
              store.withdrawConnectorAutoApply(session.id, pending.id);
            }
            continue;
          }
          const decided = await store.decideConnectorConfiguration({
            sessionId: session.id, requestId: pending.id, decision: "apply", source: "auto",
            assertReady: (connectorId) => {
              const settings = store.getSessionSettings(session.id).effective;
              if ((connectorId !== "web" && (!mcpRegistry.has(connectorId)
                || mcpCatalog.getStatus(connectorId).status !== "ready"))
                || !filterEnabledMcpSources([connectorId], settings.plugins).includes(connectorId)) {
                throw new SessionStoreHttpError("Connector is not ready", 409);
              }
            },
          });
          if (decided.state !== "applied") continue;
          const continuation = await ensureConfigurationContinuation(store, session.id, decided.id);
          if (continuation?.status === "queued") scheduleSessionRuns(
            store, runnerClient, provenanceRecorder, mcpBroker, webBroker, mcpRegistry, mcpCatalog,
            artifactManager, paperService, remoteCompute, skillCatalog, skillLibraryCatalog,
            ideaTreeAuthorities, ideaTreeRepository(session.id), memoryGraphSink, session.id,
            config, memoryGraphClient, evolveRuntimeFactory,
          );
        } catch (error) {
          store.withdrawConnectorAutoApply(session.id, pending.id);
          apiLog.warn("configuration_auto_apply_failed", {
            requestId: pending.id, sessionId: session.id, errorMessage: shortErrorMessage(error),
          });
        }
      }
    } finally { configurationBusy = false; }
  };
  void (async () => {
    // [W37-② regression, CFG-T31] The recovery tick must not start before the
    // catalog's first refresh: settle() digests the catalog snapshot in its
    // isCurrent gate, and an empty (un-refreshed) catalog suppresses crash
    // recovery permanently. catalogBootRefresh is the same ready.then hook
    // that performs the first refresh; awaiting it delays the first tick by
    // exactly the refresh, while a failed refresh still unblocks the tick
    // (recovery then behaves as it did pre-W37-②).
    await catalogBootRefresh;
    if (configurationClosed) return;
    configurationTimer = setInterval(() => {
      void processConfigurationTimers().catch((error) => apiLog.warn("configuration_timer_failed", { errorMessage: shortErrorMessage(error) }));
    }, 1_000);
    configurationTimer.unref();
    void processConfigurationTimers().catch((error) => apiLog.warn("configuration_timer_failed", { errorMessage: shortErrorMessage(error) }));
  })().catch(() => undefined);
  server.once("close", () => { configurationClosed = true; clearInterval(configurationTimer); });
  patchEphemeralCallback(server);
  return server;
}

export async function startApiServer(config = loadServerConfig()): Promise<Server> {
  // Resolve and validate the foot-guns before the socket exists. A bad
  // `SCIENCE_AGENT_API_MAX_OLD_SPACE_MB` used to throw here, after `listen`, and
  // the entry point's catch only logs and sets `process.exitCode`: the process
  // kept the socket open, answered /api/health with 200, and never registered
  // SIGTERM handling or the memory watch (#1105 F1).
  const budget = heapBudget();
  const trajectoryEvents = trajectoryMaxEvents();
  // [W33-1] The early warmModelSecretKey() prefetch from [W31-①] is GONE:
  // measurements on the 13th package showed the powershell.exe DPAPI spawn
  // costs ~5s inside the startup CPU-contention window no matter where it
  // is issued (as a prefetch it parked the cost on ready-chain fs calls —
  // skill_library_load's mkdir queued 5012ms behind it; without it, the
  // same 5s fell on the first memo consumer). The key is now lazy
  // ([W33-1] in store.ts / custom-servers.ts: fresh installs skip it until
  // ciphertext exists) and warms in the background after the boot settles
  // (the ready.then hook above), outside the contention window entirely.
  const server = createApiServer(config);
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolveListen();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : config.port;
  apiLog.info("service_started", { host: config.host, port });
  // The budget and the sampled heap belong to the launched service, not to a
  // server created in a test: a fixture gets no 30 s timeline and no boot line
  // it did not ask for (#1063).
  const stopMemoryWatch = createMemoryWatch({ log: apiLog, budget }).start();
  server.once("close", stopMemoryWatch);
  apiLog.info("api_trajectory_budget", { maxEvents: trajectoryEvents });
  console.log(`ScienceDiscovery listening on http://${config.host}:${port}`);
  for (const line of accessTokenBanner({ ...config, port: config.publicPort ?? port })) console.log(line);
  if (config.host !== "127.0.0.1" && config.host !== "localhost" && config.host !== "::1") {
    console.warn("Warning: M0 authentication and Python execution are not safe for untrusted networks.");
  }
  return server;
}
