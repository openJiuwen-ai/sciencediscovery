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

import { ErrorDiagnosticActions, ErrorDiagnosticClient } from "./ErrorDiagnosticActions.js";
import { FeedbackDialog } from "./FeedbackDialog.js";
import { openFeedback } from "./feedback-open.js";
import { commitsOnEnter } from "./ime-enter.js";
import { appendEvolveDirection, evolveCommandTask, isEvidenceSessionReadOnly, readEvolveAlgorithm, withEvolveAlgorithm, type EvolveAlgorithm, type EvolveDirectionInput } from "@sciencediscovery/schema";
import { DirectionDialog } from "./evolve/DirectionDialog.js";
import { ContinueResearchButton } from "./research-package/ContinueResearchButton.js";
import { ResearchContinuationContext, ResearchContinuationStatus, useResearchContinuationTasks } from "./research-package/ResearchContinuationTasks.js";
import { markResearchCopyCreated, ResearchCopyNotice } from "./research-package/ResearchCopyNotice.js";
import { RuntimeConfigClient } from "./CodexConfigCard.js";
import { Fragment, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import { useMcpReadiness } from "./composer/useMcpReadiness.js";
import { ExecutionBlockCards } from "./ExecutionReadiness.js";
import { ComputeNotice, ComputeStatus, useComputeReadiness } from "./ComputeReadiness.js";

import {
  readRenamedStorageItem,
  TOKEN_STORAGE_KEY,
  WORKSPACE_COLLAPSED_STORAGE_KEY,
  WORKSPACE_WIDTH_STORAGE_KEY,
} from "./browser-storage.js";

import type {
  ArtifactDerivation,
  ArtifactJob,
  ArtifactPlan,
  EvolveRun,
  ArtifactAnnotation,
  ArtifactReviewRun,
  ChatMessage,
  Claim,
  ComposerReference,
  ConnectorId,
  ConnectorManifest,
  ConnectorConfigurationRequest,
  ConfigurationRequestView,
  CreateProxyServerRequest,
  DeletionImpact,
  ExecutionRun,
  EvidenceLink,
  McpProxyPolicies,
  McpInvocation,
  McpSourceManifest,
  ModelProfile,
  ModelProvider,
  ModelProviderPreset,
  ModelApiProtocol,
  ModelApiVariant,
  ModelThinkingEffort,
  ModelThinkingMode,
  ModelUsageAnalyticsFilters,
  ModelUsageBucket,
  MemoryGraphNodeLabel,
  PermissionEpoch,
  PermissionGrant,
  PermissionDecision,
  PermissionRequest,
  PromptManifest,
  Project,
  ProxyPolicy,
  ProxyServer,
  ProxySettingsDetails,
  RemoteHostTarget,
  RemoteJob,
  ReviewerAuditTask,
  ReviewerSpecialistLevel,
  ReviewerSpecialistSettings,
  RuntimeSettingsDetails,
  RuntimeSettingsOverrides,
  SkillLibrary,
  RunStreamEvent,
  SessionRun,
  ToolTrace,
  Session,
  SessionArtifactOutput,
  SessionDetail,
  SessionListState,
  SessionRunEvent,
  SessionUsageSummary,
  ScientificArtifact,
  ScientificArtifactKind,
  GlobalModelUsageSummary,
  ModelUsageAnalyticsSummary,
  Subagent,
  SkillDescriptor,
  Specialist,
  SandboxNetworkSettings,
  SystemQuotaSettings,
  SystemTimeoutSettings,
  UpdateSessionRequest,
  UpdateProxyServerRequest,
  UpdateWebSettingsRequest,
  MemoryGraphSettingsDetails,
  UpdateMemoryGraphSettingsRequest,
  IdeaTreeSettingsDetails,
  UpdateIdeaTreeSettingsRequest,
  WebSettingsDetails,
  WorkspaceCapabilities,
  WorkspaceFile,
  WorkspaceFileProvenance,
  WorkbenchSearchResult,
} from "@sciencediscovery/schema";
import type { ModelCatalogDetails } from "@sciencediscovery/schema";
import { constrainCatalogThinking, setModelCatalogSnapshot, effectiveRunnerIds } from "@sciencediscovery/schema";
import { specialistCapabilityAccess } from "@sciencediscovery/schema";
import { DEFAULT_MODEL_API_VARIANT, MODEL_API_VARIANTS } from "@sciencediscovery/schema";
import {
  classifyScientificArtifact,
  createLocalSessionTitle,
  resolveScientificArtifactKind,
  UNTITLED_SESSION_TITLE,
} from "@sciencediscovery/schema";

import { ApiClient, ApiRequestError, isAbortError, isLegacyUnavailableError } from "./api.js";
import { ensureCreditsModel, refreshCreditsSessionBeforeSend } from "./auth/credits-model.js";
import {
  isCreditsModel,
  isGatewayCredentialRejected,
  recoverRejectedCreditsCredential,
  type CredentialRecoveryOutcome,
} from "./auth/rejected-credential.js";
import { sessionDisplayTitle } from "./session-title.js";
import { replaceDefaultModelOverride } from "./default-model-override.js";
import { settleLoads, startupLoads, systemSettingsLoads, workspaceCapabilitiesFromQuota } from "./settings-loads.js";
import { isAuthFailure } from "./api/auth.js";
import { classifySessionPollMiss } from "./api/session-miss.js";
import { TrajectoryViewer } from "@sciencediscovery/trajectory/web";
import { createSessionActivity } from "./run-stream/session-activity.js";
import { artifactsForSession, groupArtifactsBySession, upsertArtifactSession } from "./artifact-session-groups.js";
import { mergePermissionRequestSnapshot } from "./permission-state.js";
import {
  clampWorkspaceWidth,
  DEFAULT_WORKSPACE_WIDTH,
  fallbackSidebarWidth,
  MIN_WORKSPACE_WIDTH,
  workspaceMaxWidth,
} from "./workspaceWidth.js";
import {
  ArchiveIcon,
  BrandIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CodeFileIcon,
  DownloadIcon,
  EditIcon,
  FeedbackIcon,
  FileIcon,
  ImageIcon,
  InfoIcon,
  MarkdownIcon,
  MenuIcon,
  NotebookIcon,
  PanelRightIcon,
  ProjectIcon,
  ReportIcon,
  SearchIcon,
  SendIcon,
  SessionIcon,
  SettingsIcon,
  SparkleIcon,
  StopIcon,
  StructureIcon,
  TableIcon,
  TargetIcon,
  UploadIcon,
} from "./icons.js";
import { CopyButton } from "./CopyButton.js";
import { ProjectDescriptionEditor } from "./ProjectDescriptionEditor.js";
import { ConversationBranchBoundary, ForkMessageButton, messageAnchorId } from "./session/ConversationBranch.js";
import { findMarkdownFigureArtifact, KIND_TO_LABEL, MarkdownRenderer } from "./Markdown.js";
import {
  DeletionDialog,
  inlineRenameInputColumns,
  InlineRenameInput,
  normalizedInlineRename,
  ProjectOverflowMenu,
  ProjectCreationDialog,
  selectAfterRemoval,
  SessionFilterMenu,
  SessionOverflowMenu,
  SidebarPanelResizer,
  SidebarSectionHeader,
} from "./session/ManagementControls.js";
import {
  collectTimelineSubagentIds,
  reduceRunTimeline,
  reduceSubagentSnapshots,
  RunTimeline,
  setTimelineEntryExpanded,
  type RunTimelineEntry,
} from "./timeline/RunTimeline.js";
import { globalSettingsDraft, ScopedSettingsEditor } from "./ScopedSettingsEditor.js";
import { PluginWebHost } from "./plugins/host.js";
import { ResearchPackageDialogs, type ResearchPackageDialogTarget } from "./research-package/ResearchPackageActions.js";
import { ResearchSnapshotComposer } from "./research-package/ResearchSnapshotComposer.js";
import { ResearchPackageExportMonitor } from "./research-package/ResearchPackageExportTasks.js";
import type { PluginComposition } from "./api/plugins.js";
import { duplicateModelProfileId } from "./modelLabels.js";
import { ArtifactLifecycleControls, ArtifactLifecycleProvider } from "./ArtifactLifecycleControls.js";
import { SkillManager } from "./SkillManager.js";
import { RunnerEnvironmentSettings } from "./RunnerEnvironmentSettings.js";
import { OrchestrationPanel, SpecialistManager, SubagentCards } from "./Orchestration.js";
import { SubagentConversation } from "./SubagentConversation.js";
import { WakeNotice, type ActivityRecordTarget } from "./WakeNotice.js";
import {
  QuotaSettingsEditor,
  RuntimeStatusPanel,
  SandboxNetworkSettingsEditor,
  TimeoutSettingsEditor,
} from "./RuntimeControls.js";
import { ProjectRemoteSettings, RemoteHostManager, RemoteJobsPanel, SessionRemoteSettings } from "./RemoteCompute.js";
import { AgentActivityPanel, type ActivityFocus } from "./AgentActivityPanel.js";
import { RunUsageInline, UsagePage, type UsageAnalyticsUiFilters } from "./UsagePage.js";
import { LoginPage, markSessionExpiredForLogin } from "./LoginPage.js";
import { AccountApiError, fetchAccountMe, revokeAccountSession } from "./auth/account.js";
import { clearSession, readSession, saveSession, sessionRefreshDelayMs, type UserSession } from "./auth/session.js";
import { ensureFreshAccountSession } from "./auth/session-refresh.js";
import { formatCompactTokenValue, usageInOutLabel } from "./usageFormat.js";
import { ArtifactModal } from "./ScientificArtifacts.js";
import { SourcePreview } from "./SourcePreview.js";
import { readPreviewText } from "./source-preview.js";
import { WorkspaceFileProvenanceModal } from "./WorkspaceFileProvenanceModal.js";
import { WorkspaceFilePreviewModal } from "./WorkspaceFilePreviewModal.js";
import {
  artifactArchiveBlob,
  artifactArchiveLimitError,
  createArtifactArchive,
  downloadBlob,
  normalizeArtifactArchivePath,
} from "./artifact-download.js";
import {
  buildArtifactTree,
  buildWorkspaceFileTree,
  pathTreeCount,
  pathTreeLeaves,
  type ArtifactTreeEntry,
  type PathTreeDirectory,
  type PathTreeEntry,
  type PathTreeLeaf,
  type WorkspaceFileTreeEntry,
} from "./artifactTree.js";
import { createWebSettingsDraft, WebSettingsEditor, webSettingsRequest, type WebSettingsDraft } from "./WebSettingsEditor.js";
import { ProxyPolicySelect, ProxySettingsEditor, type ProxyFormDraft, type ProxySectionState } from "./ProxySettingsEditor.js";
import { McpServerSettings } from "./McpServerSettings.js";
import { ProviderModelSettings, type ProviderModelSettingsHandle } from "./ProviderModelSettings.js";

import { ConversationalConnectorCard } from "./configuration/ConversationalConnectorCard.js";
import { ConversationalConnectorReceipt } from "./configuration/ConversationalConnectorReceipt.js";
import { connectorConfigurationPresentation, genericConfigurationPresentation, isConfigurationProposalTrace, mergeConfigurationRequests, shouldPollConfigurationRequest } from "./configuration/presentation.js";
import { ConfigurationRequestCard, isConfigurationRequestView } from "./configuration/ConfigurationRequestCard.js";
import { modelThinkingControls, modelVariantThinkingControls, normalizeSessionThinking } from "./modelThinking.js";
import { createMemoryGraphSettingsDraft, MemoryGraphSettingsEditor, memoryGraphSettingsRequest, type MemoryGraphSettingsDraft } from "./MemoryGraphSettingsEditor.js";
import { createIdeaTreeSettingsDraft, IdeaTreeSettingsEditor, ideaTreeSettingsRequest, type IdeaTreeSettingsDraft } from "./IdeaTreeSettingsEditor.js";
import { EvidenceModal } from "./EvidenceModal.js";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { GovernedDownloadCards } from "./GovernedDownloadCards.js";
import { MessageTime } from "./MessageTime.js";
import { isMemoryGraphVisible, MemoryGraphView, useMemorySubgraph } from "./MemoryGraphView.js";
import { EvolveSetup, useEvolveStatus } from "./evolve/EvolveSetup.js";
import { EvolveAlgorithmPicker } from "./evolve/EvolveAlgorithmPicker.js";
import { EvolvePanel } from "./evolve/EvolvePanel.js";
import { useEvolveRunPolling } from "./evolve/useEvolveRunPolling.js";
import { EvolveRunCard } from "./evolve/EvolveRunCard.js";
// The full-screen explorer is heavy (d3-force + the artifacts panel) and only
// opened on demand, so it is split out of the main bundle. Lazy-imported at the
// App layer so the right-rail card can open it directly (previously the only
// entries were the per-product modals).
const MemoryGraphExplorer = lazy(() => import("./MemoryGraphExplorer.js").then((m) => ({ default: m.MemoryGraphExplorer })));
// The interactive CSV viewer carries Plotly; it loads only when a table opens.
const CsvArtifactWindow = lazy(() => import("./csv-artifact/CsvArtifactWindow.js"));
import type { CsvViewerSource } from "./csv-artifact/types.js";
import { opensInCsvViewer } from "./csvArtifact.js";
import { IdeaTreeView } from "./IdeaTreeView.js";
import { announceAttachedRun, armIdeaResearchCard, asksForIdeaResearch } from "./ideaResearchNotice.js";
import { ReviewerControlCard } from "./ReviewerControlCard.js";
import { automaticReviewComposerState } from "./automatic-review-composer.js";
import { ConnectorPicker } from "./composer/ConnectorPicker.js";
import { ApprovalModeToggle } from "./composer/ApprovalModeToggle.js";
import { ReviewerPanel } from "./ReviewerPanel.js";
import { ToastViewport, useToasts } from "./Toasts.js";
import { watchLocalAccessToken } from "./local-access-token.js";
import { createAuthTokenPromptGate, shouldShowTokenRejected } from "./auth-token-prompt.js";
import { InlineErrorAlert, updateInlineErrors } from "./InlineErrorAlert.js";
import { createSettingsErrorRouter } from "./settings-error-routing.js";
import { isPrimaryViewChange, parseViewState, serializeViewState, type ViewState } from "./view-url.js";
import { PermissionCards, PermissionGrantManager } from "./Permissions.js";
import { translateActive, useLocale, type MessageKey } from "./i18n/index.js";
import { formatRunFailure } from "./run-failure.js";
import {
  artifactOriginLabel,
  ComposerCommandChips,
  ComposerReferenceChips,
  ComposerReferenceMenu,
  composerInsertionCaret,
  composerReferenceToken,
  composerSkillSuggestions,
  GLOBAL_SEARCH_DEBOUNCE_MS,
  getComposerTrigger,
  GlobalSearchDialog,
  insertComposerCommand,
  insertComposerReference,
  removeSkillAuthoringCommand,
  selectedSkillAuthoringCommands,
  SKILL_AUTHORING_COMMANDS,
  type ComposerCommandSuggestion,
  type ComposerSuggestion,
} from "./composer/WorkbenchNavigation.js";

import {
  buildCreateSessionRequest,
  ComposerNoModelNotice,
  ComposerRunButton,
  resolveComposerRunAction,
  shouldShowModelConfigurationCard,
  type ComposerRunAction,
} from "./composer/model.js";
import { ModelPicker } from "./composer/ModelPicker.js";
import {
  isActiveRunStatus,
  isSessionRunning,
  isTerminalRunStatus,
  queuedCancelToast,
  requestRunStop,
  routeRunStreamEvent,
  runsRequiringEventReplay,
  shouldApplySessionScopedUpdate,
} from "./run-stream/model.js";
import {
  buildConversationBlocks,
  followSessionTitleRefinement,
  forgetSession,
  messageForSessionTitle,
  sortSessionRuns,
} from "./session/model.js";
import {
  collectLatestRunPlans,
  collectRunChangedPaths,
  groupRunActivity,
  setActivityCardExpanded,
  type ActivityCardExpansion,
  type GovernedDownloadCandidate,
  type RunPlanSnapshot,
  type RunActivityGroup,
} from "./session/run-activity.js";
import { ProcessRecord, WorkspaceFolder } from "./ProcessRecord.js";
import { ConversationArtifactList } from "./session/ConversationArtifactList.js";
import { anchorArtifactOutputs, groupArtifactOutputsByRun } from "./session/run-artifacts.js";
import {
  clearSessionTimeline,
  collectTimelinePermissionRequestIds,
  EMPTY_TIMELINE,
  hydrateSessionRunTimeline,
  hydrateTimelineSubagents,
  hydrateTerminalRunTimelines,
  reconcilePermissionTimeline,
  reconcileSessionTimelinePermissions,
  recordSessionTimelineEvent,
  selectSessionReplayRun,
  type SessionRunTimeline,
  type SessionRunTimelines,
} from "./timeline/model.js";

const SELF_EVOLUTION_LIBRARY_ID = "project-skills";
const BUILT_IN_SKILL_LIBRARY_ID = "built-in-skills";
const SKILL_EVOLUTION_PROMPT_MARKER = "[Skill self-evolution M1.6]";
const EMPTY_STRING_ARRAY: readonly string[] = [];

function subagentsByRootRun(runs: readonly SessionRun[], subagents: readonly Subagent[]): Map<string, Subagent[]> {
  const runIds = new Set(runs.map((run) => run.id));
  const subagentsById = new Map(subagents.map((subagent) => [subagent.id, subagent]));
  const grouped = new Map<string, Subagent[]>();
  for (const subagent of subagents) {
    const visited = new Set<string>();
    let parentId: string | undefined = subagent.parentTurnId;
    while (parentId && !runIds.has(parentId) && !visited.has(parentId)) {
      visited.add(parentId);
      parentId = subagentsById.get(parentId)?.parentTurnId;
    }
    if (!parentId || !runIds.has(parentId)) continue;
    grouped.set(parentId, [...(grouped.get(parentId) ?? []), subagent]);
  }
  return grouped;
}

function findTimelineSubagent(entries: readonly RunTimelineEntry[], subagentId: string): Subagent | undefined {
  for (const entry of entries) {
    if (entry.type !== "subagents") continue;
    const subagent = entry.subagents.find((candidate) => candidate.id === subagentId);
    if (subagent) return subagent;
  }
  return undefined;
}

export function canSummarizeRunAsSkill(run: SessionRun | undefined): run is SessionRun {
  if (!run) return false;
  const prompt = run.prompt.trimStart().toLocaleLowerCase();
  const isSkillAuthoringRun = ["/skill-creator", "/distill-session"].some((command) =>
    prompt === command || prompt.startsWith(`${command} `));
  return (run.status === "completed" || run.status === "failed" || run.status === "interrupted")
    && !run.prompt.includes(SKILL_EVOLUTION_PROMPT_MARKER)
    && !isSkillAuthoringRun;
}

export function isSkillEvolutionRun(run: Pick<SessionRun, "prompt">): boolean {
  return run.prompt.startsWith(SKILL_EVOLUTION_PROMPT_MARKER);
}

export function selectSessionMainReplayRun(runs: readonly SessionRun[]): SessionRun | undefined {
  return selectSessionReplayRun(runs.filter((run) => !isSkillEvolutionRun(run)));
}

export function latestSkillSourceRun(runs: readonly SessionRun[], sessionId: string): SessionRun | undefined {
  return selectSessionReplayRun(runs.filter((run) => run.sessionId === sessionId && canSummarizeRunAsSkill(run)));
}

export function skillSummaryRun(runs: readonly SessionRun[], source: SessionRun): SessionRun | undefined {
  // This exact field is emitted by buildSkillEvolutionPrompt, not by user prose.
  return selectSessionReplayRun(runs.filter((run) => run.sessionId === source.sessionId
    && run.prompt.startsWith(SKILL_EVOLUTION_PROMPT_MARKER)
    && run.prompt.split("\n").includes(`- source_run_id: ${source.id}`)));
}

export function artifactTreeIconKind(
  artifact: Pick<ScientificArtifact, "kind" | "name">,
): ScientificArtifactKind {
  if (artifact.kind === "other") return classifyScientificArtifact(artifact.name) ?? "other";
  return resolveScientificArtifactKind(artifact.kind, artifact.name);
}

export function workspaceFileTreeIconKind(
  file: Pick<WorkspaceFile, "previewKind">,
): ScientificArtifactKind {
  return file.previewKind ?? "other";
}

/**
 * An automatic review owns a checkpoint message that is created after the
 * Artifact stream event. Merge it into the local transcript rather than only
 * updating a card that was already present when polling began.
 */
export function mergeReviewerCheckpointMessages(
  currentMessages: readonly ChatMessage[],
  remoteMessages: readonly ChatMessage[],
): ChatMessage[] {
  const remoteCheckpoints = remoteMessages.filter((message) => message.kind === "reviewer_checkpoint");
  const remoteById = new Map(remoteCheckpoints.map((message) => [message.id, message]));
  const currentIds = new Set(currentMessages.map((message) => message.id));
  return [
    ...currentMessages.map((message) => message.kind === "reviewer_checkpoint"
      ? remoteById.get(message.id) ?? message
      : message),
    ...remoteCheckpoints.filter((message) => !currentIds.has(message.id)),
  ];
}

export function hasAutomaticReviewerTaskForArtifactVersions(
  tasks: readonly Pick<ReviewerAuditTask, "artifactVersionIds" | "origin">[],
  artifactVersionIds: readonly string[],
): boolean {
  if (!artifactVersionIds.length) return false;
  const watched = new Set(artifactVersionIds);
  return tasks.some((task) => task.origin === "artifact_registered"
    && task.artifactVersionIds.some((versionId) => watched.has(versionId)));
}

function TreeFileIcon({ kind }: { kind: ScientificArtifactKind }): ReactNode {
  const props = { className: `artifact-tree-node-icon artifact-tree-node-icon-${kind}`, size: 14 };

  switch (kind) {
    case "dataset": return <TableIcon {...props} />;
    case "figure": return <ImageIcon {...props} />;
    case "markdown": return <MarkdownIcon {...props} />;
    case "report": return <ReportIcon {...props} />;
    case "notebook": return <NotebookIcon {...props} />;
    case "structure": return <StructureIcon {...props} />;
    case "html":
    case "json":
    case "latex": return <CodeFileIcon {...props} />;
    default: return <FileIcon {...props} />;
  }
}

function CompactPathTreeList<TLeaf extends PathTreeLeaf>({
  renderDirectoryControl,
  entries,
  renderLeaf,
}: {
  renderDirectoryControl?: (entry: PathTreeDirectory<TLeaf>) => ReactNode;
  entries: readonly PathTreeEntry<TLeaf>[];
  renderLeaf: (leaf: TLeaf) => ReactNode;
}): ReactNode {
  const { t } = useLocale();
  return <div className={renderDirectoryControl ? "artifact-tree selection-mode" : "artifact-tree"}>
    {entries.map((entry) => entry.kind === "directory" ? <details className="artifact-tree-directory" key={`directory:${entry.path}`}>
      <summary aria-label={t("app.folderAria", { path: entry.path })} className={renderDirectoryControl ? "selection-mode" : undefined}>
        <ChevronRightIcon className="artifact-tree-chevron" size={14} />
        {renderDirectoryControl?.(entry)}
        <ProjectIcon className="artifact-tree-node-icon artifact-tree-folder-icon" size={14} />
        <span className="artifact-tree-label">{entry.name}</span>
        <span className="artifact-tree-meta">{pathTreeCount(entry.children)}</span>
      </summary>
      <CompactPathTreeList entries={entry.children} renderDirectoryControl={renderDirectoryControl} renderLeaf={renderLeaf} />
    </details> : <Fragment key={`leaf:${entry.path}`}>{renderLeaf(entry)}</Fragment>)}
  </div>;
}

export function ArtifactTreeList({
  entries,
  lifecycleActions = false,
  onOpen,
  onSelectionChange,
  selectedArtifactIds,
}: {
  entries: readonly ArtifactTreeEntry[];
  lifecycleActions?: boolean | ((artifact: ScientificArtifact) => boolean);
  onOpen: (artifact: ScientificArtifact) => void;
  onSelectionChange?: (artifacts: readonly ScientificArtifact[], selected: boolean) => void;
  selectedArtifactIds?: ReadonlySet<string>;
}): ReactNode {
  const { t } = useLocale();
  const selection = selectedArtifactIds && onSelectionChange
    ? { change: onSelectionChange, ids: selectedArtifactIds }
    : undefined;
  return <CompactPathTreeList
    entries={entries}
    renderDirectoryControl={selection ? (entry) => {
      const artifacts = pathTreeLeaves(entry.children).map((leaf) => leaf.artifact);
      const selectedCount = artifacts.filter((artifact) => selection.ids.has(artifact.id)).length;
      const allSelected = selectedCount === artifacts.length;
      const checked = allSelected ? true : selectedCount ? "mixed" as const : false;
      return <button
        aria-checked={checked}
        aria-label={allSelected ? t("app.deselectFolderAria", { path: entry.path }) : t("app.selectFolderAria", { path: entry.path })}
        className="artifact-tree-selection-control"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          selection.change(artifacts, !allSelected);
        }}
        role="checkbox"
        type="button"
      ><span aria-hidden="true">{allSelected ? "✓" : selectedCount ? "−" : ""}</span></button>;
    } : undefined}
    renderLeaf={(entry) => selection ? <button
      aria-checked={selection.ids.has(entry.artifact.id)}
      aria-label={selection.ids.has(entry.artifact.id) ? t("app.deselectItemAria", { name: entry.artifact.name }) : t("app.selectItemAria", { name: entry.artifact.name })}
      className={selection.ids.has(entry.artifact.id) ? "artifact-tree-file selection-mode selected" : "artifact-tree-file selection-mode"}
      onClick={() => selection.change([entry.artifact], !selection.ids.has(entry.artifact.id))}
      role="checkbox"
      title={entry.artifact.name}
      type="button"
    >
      <span aria-hidden="true" className="artifact-tree-selection-control"><span>{selection.ids.has(entry.artifact.id) ? "✓" : ""}</span></span>
      <TreeFileIcon kind={artifactTreeIconKind(entry.artifact)} />
      <span className="artifact-tree-label">{entry.name}</span>
    </button> : (typeof lifecycleActions === "function" ? lifecycleActions(entry.artifact) : lifecycleActions) ? <div className="artifact-tree-file-row">
      <button
        aria-label={t("app.openItemAria", { name: entry.artifact.name })}
        className="artifact-tree-file"
        onClick={() => onOpen(entry.artifact)}
        title={entry.artifact.name}
        type="button"
      >
        <span className="artifact-tree-spacer" aria-hidden="true" />
        <TreeFileIcon kind={artifactTreeIconKind(entry.artifact)} />
        <span className="artifact-tree-label">{entry.name}</span>
      </button>
      <ArtifactLifecycleControls artifact={entry.artifact} />
    </div> : <button
      aria-label={t("app.openItemAria", { name: entry.artifact.name })}
      className="artifact-tree-file"
      onClick={() => onOpen(entry.artifact)}
      title={entry.artifact.name}
      type="button"
    >
        <span className="artifact-tree-spacer" aria-hidden="true" />
        <TreeFileIcon kind={artifactTreeIconKind(entry.artifact)} />
        <span className="artifact-tree-label">{entry.name}</span>
      </button>}
  />;
}

export function WorkspaceFileTreeList({
  entries,
  onOpen,
  onShowProvenance,
  onSelectionChange,
  selectedPaths,
}: {
  entries: readonly WorkspaceFileTreeEntry[];
  onOpen: (file: WorkspaceFile) => void;
  onShowProvenance?: (file: WorkspaceFile) => void;
  onSelectionChange?: (files: readonly WorkspaceFile[], selected: boolean) => void;
  selectedPaths?: ReadonlySet<string>;
}): ReactNode {
  const { t } = useLocale();
  const selection = selectedPaths && onSelectionChange
    ? { change: onSelectionChange, paths: selectedPaths }
    : undefined;
  return <CompactPathTreeList
    entries={entries}
    renderDirectoryControl={selection ? (entry) => {
      const files = pathTreeLeaves(entry.children).map((leaf) => leaf.file);
      const selectedCount = files.filter((file) => selection.paths.has(file.path)).length;
      const allSelected = selectedCount === files.length;
      const checked = allSelected ? true : selectedCount ? "mixed" as const : false;
      return <button
        aria-checked={checked}
        aria-label={allSelected ? t("app.deselectFolderAria", { path: entry.path }) : t("app.selectFolderAria", { path: entry.path })}
        className="artifact-tree-selection-control"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          selection.change(files, !allSelected);
        }}
        role="checkbox"
        type="button"
      ><span aria-hidden="true">{allSelected ? "✓" : selectedCount ? "−" : ""}</span></button>;
    } : undefined}
    renderLeaf={(entry) => selection ? <button
      aria-checked={selection.paths.has(entry.file.path)}
      aria-label={selection.paths.has(entry.file.path) ? t("app.deselectItemAria", { name: entry.file.path }) : t("app.selectItemAria", { name: entry.file.path })}
      className={selection.paths.has(entry.file.path)
        ? "artifact-tree-file workspace-file-tree-leaf selection-mode selected"
        : "artifact-tree-file workspace-file-tree-leaf selection-mode"}
      onClick={() => selection.change([entry.file], !selection.paths.has(entry.file.path))}
      role="checkbox"
      title={entry.file.path}
      type="button"
    >
      <span aria-hidden="true" className="artifact-tree-selection-control"><span>{selection.paths.has(entry.file.path) ? "✓" : ""}</span></span>
      <TreeFileIcon kind={workspaceFileTreeIconKind(entry.file)} />
      <span className="artifact-tree-label">{entry.name}</span>
    </button> : onShowProvenance ? <div className="workspace-file-tree-row">
      <button
        aria-label={t("app.openItemAria", { name: entry.file.path })}
        className="artifact-tree-file workspace-file-tree-leaf"
        onClick={() => onOpen(entry.file)}
        title={entry.file.path}
        type="button"
      >
        <span className="artifact-tree-spacer" aria-hidden="true" />
        <TreeFileIcon kind={workspaceFileTreeIconKind(entry.file)} />
        <span className="artifact-tree-label">{entry.name}</span>
      </button>
      <button
        aria-label={t("workspaceProvenance.open", { name: entry.file.path })}
        className="workspace-file-provenance-action"
        onClick={() => onShowProvenance(entry.file)}
        title={t("workspaceProvenance.open", { name: entry.file.path })}
        type="button"
      ><InfoIcon size={14} /></button>
    </div> : <button
      aria-label={t("app.openItemAria", { name: entry.file.path })}
      className="artifact-tree-file workspace-file-tree-leaf"
      onClick={() => onOpen(entry.file)}
      title={entry.file.path}
      type="button"
    >
      <span className="artifact-tree-spacer" aria-hidden="true" />
      <TreeFileIcon kind={workspaceFileTreeIconKind(entry.file)} />
      <span className="artifact-tree-label">{entry.name}</span>
    </button>}
  />;
}

function preserveEqualSnapshot<T>(current: T, next: T): T {
  return JSON.stringify(current) === JSON.stringify(next) ? current : next;
}

interface ResourceTarget {
  id: string;
  kind: "project" | "session";
  label: string;
}

interface InlineRenameTarget extends ResourceTarget {
  location: "sidebar" | "main";
  revision: number;
}

export interface VersionedSessionSummary {
  revision: number;
  summary: Session;
}

export function permissionRequestFromConflict(reason: unknown): PermissionRequest | undefined {
  if (!(reason instanceof ApiRequestError) || reason.code !== "PERMISSION_ALREADY_RESOLVED") return undefined;
  const request = reason.details?.request;
  if (!request || typeof request !== "object") return undefined;
  const candidate = request as Partial<PermissionRequest>;
  if (typeof candidate.id !== "string"
    || typeof candidate.resource !== "string"
    || typeof candidate.summary !== "string"
    || !new Set(["allowed", "cancelled", "denied", "pending"]).has(candidate.state ?? "")) return undefined;
  return request as PermissionRequest;
}

export function resourceLabelWithDraft(
  target: { id: string; kind: "project" | "session" } | undefined,
  draft: string,
  kind: "project" | "session",
  id: string,
  fallback: string,
): string {
  return target?.kind === kind && target.id === id ? draft : fallback;
}

function resourceTargetKey(target: Pick<ResourceTarget, "id" | "kind">): string {
  return `${target.kind}:${target.id}`;
}

export function sessionSummaryFrom(value: Session | SessionDetail): Session {
  const { messages: _messages, ...summary } = value as SessionDetail;
  return summary;
}

export function mergeSessionDetailWithSummary(detail: SessionDetail, summary: Session): SessionDetail {
  return { ...summary, messages: detail.messages };
}

export function mergeRefreshedSessionDetail(
  detail: SessionDetail,
  refreshRevision: number,
  latest: VersionedSessionSummary | undefined,
): SessionDetail {
  if (!latest
    || latest.revision <= refreshRevision
    || latest.summary.id !== detail.id
    || latest.summary.updatedAt < detail.updatedAt) return detail;
  return mergeSessionDetailWithSummary(detail, latest.summary);
}

export type SystemSettingsGroup =
  | `runner:${string}`
  | "runner-add"
  | "connection"
  | "environments"
  | "global"
  | "idea-tree"
  | "language"
  | "memory-graph"
  | "models"
  | "mcp"
  | "permissions"
  | "proxies"
  | "quotas"
  | "remote"
  | "sandbox-network"
  | "runtime"
  | "skills"
  | "specialists"
  | "timeouts"
  | "web";

export const SYSTEM_SETTINGS_GROUPS: Array<{
  id: SystemSettingsGroup;
}> = [
  { id: "global" },
  { id: "language" },
  { id: "timeouts" },
  { id: "quotas" },
  { id: "sandbox-network" },
  { id: "runtime" },
  { id: "models" },
  { id: "mcp" },
  { id: "proxies" },
  { id: "web" },
  { id: "memory-graph" },
  { id: "idea-tree" },
  { id: "environments" },
  { id: "skills" },
  { id: "specialists" },
  { id: "permissions" },
  { id: "remote" },
  { id: "connection" },
];

function isSystemSettingsGroup(value: string | undefined): value is SystemSettingsGroup {
  return value === "runner-add" || Boolean(value?.startsWith("runner:") && value.length > 7) || SYSTEM_SETTINGS_GROUPS.some((group) => group.id === value);
}

function proxyMcpServers(sources: McpSourceManifest[]): Array<{ id: string; label: string }> {
  const labels = new Map<string, string[]>();
  for (const source of sources) {
    const id = source.transport.mcpServerId;
    const current = labels.get(id) ?? [];
    current.push(source.displayName);
    labels.set(id, current);
  }
  return [...labels.entries()]
    .map(([id, names]) => ({ id, label: `${id} · ${names.toSorted().join(", ")}` }))
    .toSorted((left, right) => left.id.localeCompare(right.id));
}

/** Look up a scoped-settings target in the loaded lists, for URL hydration. */
function findResourceTarget(
  kind: "project" | "session",
  id: string,
  projects: Project[],
  sessions: Session[],
): ResourceTarget | undefined {
  if (kind === "project") {
    const project = projects.find((item) => item.id === id);
    return project ? { id: project.id, kind, label: project.name } : undefined;
  }
  const session = sessions.find((item) => item.id === id);
  return session ? { id: session.id, kind, label: session.title } : undefined;
}

/**
 * Groups the "Runners" category reaches instead of listing them by label: the
 * category renders one entry per registered Runner (`runner:<id>`) and these
 * are the panes those entries and the `+` button open.
 */
export const RUNNER_SETTINGS_GROUPS = ["remote", "environments", "runner-add"] as const;

const SETTINGS_CATEGORIES = [
  { id: "general", groups: ["global", "language"] },
  { id: "runners", groups: [] },
  { id: "capabilities", groups: ["models", "mcp", "web", "memory-graph", "idea-tree", "skills", "specialists"] },
  { id: "access", groups: ["proxies", "sandbox-network", "permissions", "connection"] },
  { id: "resources", groups: ["timeouts", "quotas", "runtime"] },
] as const;

export function SystemSettingsLayout({ activeGroup, children, onSelect, runners = [] }: {
  activeGroup: SystemSettingsGroup;
  children: ReactNode;
  onSelect: (group: SystemSettingsGroup) => void;
  runners?: RemoteHostTarget[];
}) {
  const { t } = useLocale();
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [navigationOpen, setNavigationOpen] = useState(false);
  const runnerGroup = activeGroup.startsWith("runner:")
    || (RUNNER_SETTINGS_GROUPS as readonly string[]).includes(activeGroup);
  useEffect(() => {
    const category = SETTINGS_CATEGORIES.find((item) => item.id === "runners" ? runnerGroup : (item.groups as readonly string[]).includes(activeGroup));
    if (category) setCollapsed((current) => ({ ...current, [category.id]: false }));
    setNavigationOpen(false);
  }, [activeGroup]);
  const select = (group: SystemSettingsGroup) => { onSelect(group); setNavigationOpen(false); };
  const selectedRunnerId = activeGroup.startsWith("runner:") ? activeGroup.slice(7) : "local";
  const selectedLabel = runnerGroup
    ? activeGroup === "runner-add" ? t("runnerCatalog.addRunner") : selectedRunnerId === "local" ? t("remote.localRunner") : runners.find((runner) => runner.id === selectedRunnerId)?.runnerName ?? runners.find((runner) => runner.id === selectedRunnerId)?.alias ?? selectedRunnerId
    : t(`settings.groups.${activeGroup}.label` as MessageKey);
  return <div className="system-config-layout">
    <button className="settings-navigation-toggle secondary-button" type="button" aria-expanded={navigationOpen} aria-controls="settings-tree" onClick={() => setNavigationOpen(!navigationOpen)}>
      <span>{t("settings.tree.browse")}</span><strong>{selectedLabel}</strong>
    </button>
    <nav id="settings-tree" aria-label={t("settings.groups")} className={`settings-group-nav${navigationOpen ? " navigation-open" : ""}`}>
      {SETTINGS_CATEGORIES.map((category) => <section className="settings-tree-category" key={category.id}>
        <div className="settings-tree-heading">
          <button type="button" aria-expanded={!collapsed[category.id]} aria-controls={`settings-category-${category.id}`} onClick={() => setCollapsed((current) => ({ ...current, [category.id]: !current[category.id] }))}>
            <span aria-hidden="true">{collapsed[category.id] ? "▸" : "▾"}</span><strong>{t(`settings.tree.${category.id}`)}</strong>
          </button>
          {category.id === "runners" ? <button className="settings-tree-add" type="button" aria-label={t("runnerCatalog.addRunner")} title={t("runnerCatalog.addRunner")} aria-current={activeGroup === "runner-add" ? "page" : undefined} onClick={() => select("runner-add")}>+</button> : null}
        </div>
        <ul id={`settings-category-${category.id}`} hidden={collapsed[category.id]}>
          {category.id === "runners" ? runners.map((runner) => <li key={runner.id}><button type="button" title={runner.id} aria-current={runnerGroup && activeGroup !== "runner-add" && runner.id === selectedRunnerId ? "page" : undefined} className={runnerGroup && activeGroup !== "runner-add" && runner.id === selectedRunnerId ? "active" : ""} onClick={() => select(`runner:${runner.id}`)}>
            <strong>{runner.id === "local" ? t("remote.localRunner") : runner.runnerName ?? runner.alias}</strong>
          </button></li>) : category.groups.map((group) => <li key={group}><button aria-current={activeGroup === group ? "page" : undefined} className={activeGroup === group ? "active" : ""} onClick={() => select(group)} type="button" title={t(`settings.groups.${group}.description` as MessageKey)}>
            <strong>{t(`settings.groups.${group}.label` as MessageKey)}</strong>
          </button></li>)}
        </ul>
      </section>)}
    </nav>
    <div className="settings-group-detail" key={activeGroup}>{children}</div>
  </div>;
}

export function SystemSettingsFooter({
  busy,
  onCancel,
  onSave,
  onSaveAndClose,
}: {
  busy: boolean;
  onCancel: () => void;
  onSave: () => void;
  onSaveAndClose: () => void;
}) {
  const { t } = useLocale();
  return <div className="system-config-footer">
    <button className="secondary-button" disabled={busy} onClick={onCancel} type="button">{t("settings.cancelAndClose")}</button>
    <button className="secondary-button" disabled={busy} onClick={onSave} type="button">{busy ? t("common.saving") : t("common.save")}</button>
    <button className="primary-button" disabled={busy} onClick={onSaveAndClose} type="button">{busy ? t("common.saving") : t("settings.saveAndClose")}</button>
  </div>;
}

export function remoteCredentialDraftSaveError(editing: boolean): string | undefined {
  return editing
    ? translateActive("app.remoteCredentialDraftError")
    : undefined;
}

/**
 * Stage one proxy entry update. Only custom_url entries carry a URL: a kind
 * switch away from it must drop the stored value, because the server rejects
 * a url on non-custom_url kinds and the edit form keeps the prefilled URL in
 * a hidden input, so no UI path clears it. saveProxyDraft builds the PUT body
 * from this record, so dropping the field here keeps the kind switch savable
 * (it used to 500).
 */
export function stagedProxyServer<
  Server extends { kind: string; url?: string },
  Input extends { kind?: string; name?: string; url?: string },
>(server: Server, input: Input): Server {
  const merged = { ...server, ...input };
  const kind = input.kind ?? server.kind;
  return kind === "custom_url" ? merged : { ...merged, url: undefined };
}

/**
 * Stage the deletion of a proxy entry by repointing every reference source the
 * server checks (global default, MCP policies, the Web policy, the sandbox
 * egress policy, and every model/provider proxy policy). saveProxyDraft
 * persists the new entries, default policy, MCP and Web writes *before* the
 * deletions, so leaving any reference aimed at the deleted entry would make
 * the server reject the delete after those parts had already been committed.
 * The Web draft is created from the persisted settings when the Web section
 * was never opened in this dialog: the persisted policy is a reference too.
 */
export function stageProxyDeletion<
  ProxySettingsDraft extends { defaultPolicy: string; servers: ReadonlyArray<{ id: string }> },
  WebDraft extends { values: { proxyPolicy: string } },
  SandboxSettings extends { egressProxyPolicy: string },
>(removedPolicy: string, sources: {
  proxyDraft: ProxySettingsDraft | undefined;
  fallbackProxySettings: ProxySettingsDraft;
  mcpPolicies: Record<string, string>;
  webDraft: WebDraft | undefined;
  persistedWebProxyPolicy: string | undefined;
  createWebDraft: () => WebDraft;
  sandboxSettings: SandboxSettings | undefined;
  models: ReadonlyArray<{ proxyPolicy: string }>;
  providers: ReadonlyArray<{ proxyPolicy: string }>;
}): {
  proxyDraft: ProxySettingsDraft;
  mcpPolicies: Record<string, string>;
  webDraft: WebDraft | undefined;
  sandboxSettings: SandboxSettings | undefined;
  models: ReadonlyArray<{ proxyPolicy: string }>;
  providers: ReadonlyArray<{ proxyPolicy: string }>;
  /** Snapshot of the model/provider entries whose policy pointed at the
   * removed proxy before staging reset them. saveProxyDraft drives the
   * server-side updateModel/updateProvider resets from this snapshot,
   * because the already-rewritten state arrays can no longer match the
   * removed policy id. */
  repointedReferences: {
    models: ReadonlyArray<{ proxyPolicy: string }>;
    providers: ReadonlyArray<{ proxyPolicy: string }>;
  };
} {
  const serverId = removedPolicy.slice("proxy:".length);
  const currentDraft = sources.proxyDraft ?? sources.fallbackProxySettings;
  const proxyDraft: ProxySettingsDraft = {
    ...currentDraft,
    defaultPolicy: currentDraft.defaultPolicy === removedPolicy ? "none" as never : currentDraft.defaultPolicy,
    servers: currentDraft.servers.filter(item => item.id !== serverId),
  };
  const mcpPolicies: Record<string, string> = {};
  for (const [id, policy] of Object.entries(sources.mcpPolicies)) if (policy !== removedPolicy) mcpPolicies[id] = policy;
  const webBase = sources.webDraft
    ?? (sources.persistedWebProxyPolicy === removedPolicy ? sources.createWebDraft() : undefined);
  const webDraft = webBase && webBase.values.proxyPolicy === removedPolicy
    ? { ...webBase, values: { ...webBase.values, proxyPolicy: "inherit" as never } }
    : sources.webDraft;
  const sandboxSettings = sources.sandboxSettings && sources.sandboxSettings.egressProxyPolicy === removedPolicy
    ? { ...sources.sandboxSettings, egressProxyPolicy: "inherit" as never }
    : sources.sandboxSettings;
  return {
    proxyDraft,
    mcpPolicies,
    webDraft,
    sandboxSettings,
    models: sources.models.map(model => model.proxyPolicy === removedPolicy ? { ...model, proxyPolicy: "inherit" as string } : model),
    providers: sources.providers.map(provider => provider.proxyPolicy === removedPolicy ? { ...provider, proxyPolicy: "inherit" as string } : provider),
    repointedReferences: {
      models: sources.models.filter(model => model.proxyPolicy === removedPolicy),
      providers: sources.providers.filter(provider => provider.proxyPolicy === removedPolicy),
    },
  };
}

function measureWorkspaceMaxWidth(): number {
  if (typeof window === "undefined") return DEFAULT_WORKSPACE_WIDTH;
  const sidebar = typeof document === "undefined"
    ? undefined
    : document.querySelector<HTMLElement>(".sidebar") ?? undefined;
  // Below the 1024px breakpoint the sidebar is a fixed off-canvas drawer and
  // no longer takes layout width, so it must not shrink the workspace budget.
  const sidebarWidth = sidebar === undefined
    ? fallbackSidebarWidth(window.innerWidth)
    : getComputedStyle(sidebar).position === "fixed"
      ? 0
      : sidebar.getBoundingClientRect().width;
  return workspaceMaxWidth(window.innerWidth, sidebarWidth);
}



function formatByteLimit(bytes: number): string {
  if (bytes === 0) return translateActive("app.unlimited");
  if (bytes >= 1_073_741_824 && bytes % 1_073_741_824 === 0) return `${bytes / 1_073_741_824} GiB`;
  if (bytes >= 1_048_576 && bytes % 1_048_576 === 0) return `${bytes / 1_048_576} MiB`;
  if (bytes >= 1_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${bytes} B`;
}

function previewMarkdownFile(files: WorkspaceFile[]): WorkspaceFile | undefined {
  return files.find((file) => file.path.endsWith("_evidence_brief.md"))
    ?? files.find((file) => file.path.endsWith("_report.md"))
    ?? files.find((file) => (
      file.previewKind === "markdown" || file.path.endsWith(".md") || file.path.endsWith(".markdown")
    ) && !file.path.includes("/"));
}

function SessionUsageChip({
  breakdown,
  sessionTokens,
}: {
  breakdown: string;
  sessionTokens: number | null | undefined;
}) {
  const { t } = useLocale();
  const hasReportedTokens = sessionTokens !== null && sessionTokens !== undefined;
  const tokenCount = formatCompactTokenValue(sessionTokens);
  return (
    <div
      className={hasReportedTokens ? "session-usage-chip" : "session-usage-chip muted"}
      aria-label={t("usage.aria")}
      title={hasReportedTokens
        ? breakdown
          ? t("app.sessionUsageTokensBreakdown", { breakdown, count: tokenCount })
          : t("app.sessionUsageTokens", { count: tokenCount })
        : t("app.noReportedUsage")}
    >
      <span>{t("app.usage")}</span>
      <strong>{tokenCount}</strong>
      {breakdown ? <small className="session-usage-chip-breakdown">{breakdown}</small> : null}
    </div>
  );
}

export function QueuedRunsPanel({
  cancellingRunIds = new Set<string>(),
  onCancel,
  runs,
}: {
  cancellingRunIds?: ReadonlySet<string>;
  onCancel?: (run: SessionRun) => void;
  runs: SessionRun[];
}) {
  const { t } = useLocale();
  if (!runs.length) return null;
  return (
    <section aria-label={t("app.queuedRuns")} className="queued-runs-panel">
      <div><strong>{t("app.queued")}</strong><span>{runs.length}</span></div>
      <ul>
        {runs.map((run) => {
          const cancelling = cancellingRunIds.has(run.id);
          return (
            <li key={run.id}>
              <p title={run.prompt}>{run.prompt}</p>
              {onCancel ? <button
                aria-label={t("app.cancelQueuedRun")}
                disabled={cancelling}
                onClick={() => onCancel(run)}
                title={t("app.cancelQueuedRun")}
                type="button"
              >
                <CloseIcon size={14} />
              </button> : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Files the result preview knows how to render; also the set bucketed per run. */
export function isArtifactPreviewFile(file: WorkspaceFile): boolean {
  return file.path === "analysis_chart.svg"
    || file.path === "analysis_summary.csv"
    || file.previewKind === "markdown"
    || file.path.endsWith(".md")
    || file.path.endsWith(".markdown");
}



function SkeletonRows({ className, count }: { className: string; count: number }) {
  return <div aria-hidden="true" className={className}>{Array.from({ length: count }, (_, index) => <span className="skeleton" key={index} />)}</div>;
}

export async function runSessionCreationOnce<T>({
  create,
  fallbackError,
  isInFlight,
  onCreated,
  onError,
  setInFlight,
  setPending,
}: {
  create: () => Promise<T>;
  fallbackError: string;
  isInFlight: () => boolean;
  onCreated: (created: T) => Promise<void> | void;
  onError: (reason: string | Error) => void;
  setInFlight: (value: boolean) => void;
  setPending: (value: boolean) => void;
}): Promise<boolean> {
  if (isInFlight()) return false;
  setInFlight(true);
  setPending(true);
  try {
    await onCreated(await create());
  } catch (reason) {
    onError(reason instanceof Error ? reason : fallbackError);
  } finally {
    setInFlight(false);
    setPending(false);
  }
  return true;
}

function usageAnalyticsFilters(filters: UsageAnalyticsUiFilters = {}): ModelUsageAnalyticsFilters {
  return {
    ...filters,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

function shouldRefreshUsageForEvent(workspaceView: "session" | "usage", event: RunStreamEvent): boolean {
  return workspaceView === "usage" && event.type === "run.status" && isTerminalRunStatus(event.status);
}

export function App({ initialToken }: { initialToken?: string } = {}) {
  const { locale, setLocale, t } = useLocale();
  const [token, setToken] = useState(() => initialToken ?? readRenamedStorageItem(localStorage, TOKEN_STORAGE_KEY) ?? "");
  const [models, setModels] = useState<ModelProfile[]>([]);
  const [startupLoaded, setStartupLoaded] = useState(false);
  const [modelProviders, setModelProviders] = useState<ModelProvider[]>([]);
  const [modelProviderPresets, setModelProviderPresets] = useState<ModelProviderPreset[]>([]);
  // The catalog lives in a process-wide registry so the synchronous lookups in
  // the model form keep working. This state exists to show its age and to make
  // React re-render the affected controls after a refresh replaces it.
  const [modelCatalog, setModelCatalog] = useState<ModelCatalogDetails>();
  const applyModelCatalog = useCallback((details: ModelCatalogDetails) => {
    setModelCatalogSnapshot(details.snapshot);
    setModelCatalog(details);
  }, []);
  const [connectors, setConnectors] = useState<ConnectorManifest[]>([]);
  const [skills, setSkills] = useState<SkillDescriptor[]>([]);
  const [skillLibraries, setSkillLibraries] = useState<SkillLibrary[]>([]);

  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  // The URL is parsed once at mount: it seeds the initial view and queues the
  // Project/Session selection until the lists arrive (see the load effects).
  const [initialView] = useState(() => parseViewState(window.location.pathname, window.location.search));
  const [trajectorySession, setTrajectorySession] = useState<{ id: string; title: string } | undefined>(() => initialView.trajectory && initialView.sessionId ? { id: initialView.sessionId, title: "" } : undefined);
  const [sessionListState, setSessionListState] = useState<SessionListState>(() => initialView.sessionFilter ?? "active");
  const [activeProjectId, setActiveProjectId] = useState<string>();
  const [activeSessionId, setActiveSessionId] = useState<string>();
  const [session, setSession] = useState<SessionDetail>();
  const [artifacts, setArtifacts] = useState<ScientificArtifact[]>([]);
  const [artifactOutputs, setArtifactOutputs] = useState<SessionArtifactOutput[]>([]);
  const [artifactSessions, setArtifactSessions] = useState<Session[]>([]);
  const [artifactSessionCatalogProjectId, setArtifactSessionCatalogProjectId] = useState<string>();
  const [files, setFiles] = useState<WorkspaceFile[]>([]);
  const [workspaceFileProvenanceTarget, setWorkspaceFileProvenanceTarget] = useState<{
    error?: string;
    file: WorkspaceFile;
    provenance?: WorkspaceFileProvenance;
    sessionId: string;
  }>();
  const [workspaceCapabilities, setWorkspaceCapabilities] = useState<WorkspaceCapabilities>();
  const [, setPermissionEpoch] = useState<PermissionEpoch>();
  const [permissionGrants, setPermissionGrants] = useState<PermissionGrant[]>([]);
  const [permissionRequests, setPermissionRequests] = useState<PermissionRequest[]>([]);
  // The governed-download poll needs to know which permissions the UI already
  // holds. A ref, not the array as a dependency: depending on it would restart
  // that poll on every permission change.
  const permissionRequestIdsRef = useRef<ReadonlySet<string>>(new Set());
  permissionRequestIdsRef.current = new Set(permissionRequests.map((request) => request.id));
  const [executionRuns, setExecutionRuns] = useState<ExecutionRun[]>([]);
  const [derivations, setDerivations] = useState<ArtifactDerivation[]>([]);
  const [promptManifests, setPromptManifests] = useState<PromptManifest[]>([]);
  const [artifactReviews, setArtifactReviews] = useState<ArtifactReviewRun[]>([]);
  const [reviewerAuditTasks, setReviewerAuditTasks] = useState<ReviewerAuditTask[]>([]);
  // Artifact registration intentionally does not wait for automatic review
  // scheduling. Keep watching a newly declared report briefly so its queued
  // background task can turn on the normal reviewer poll without a reload.
  const [reviewerTaskDiscoveryVersions, setReviewerTaskDiscoveryVersions] = useState<Record<string, string[]>>({});
  const [downloadCandidates, setDownloadCandidates] = useState<GovernedDownloadCandidate[]>([]);
  const [downloadJobs, setDownloadJobs] = useState<ArtifactJob[]>([]);
  const [downloadPlans, setDownloadPlans] = useState<ArtifactPlan[]>([]);
  const [reviewerSpecialistSettings, setReviewerSpecialistSettings] = useState<ReviewerSpecialistSettings>();
  const [reviewerSessionSettingsBusy, setReviewerSessionSettingsBusy] = useState(false);
  /** Manual Reviewer activity is isolated per Session, matching the API queue. */
  const [manualReviewerBusyBySession, setManualReviewerBusyBySession] = useState<Record<string, true>>({});
  /** Cancelling a review is independent from stopping the main Agent run. */
  const [stoppingReviewerSessionIds, setStoppingReviewerSessionIds] = useState<ReadonlySet<string>>(() => new Set());
  const [plans, setPlans] = useState<RunPlanSnapshot[]>([]);
  const [subagents, setSubagents] = useState<Subagent[]>([]);
  const [openSubagentId, setOpenSubagentId] = useState<string>();
  const [activityFocus, setActivityFocus] = useState<ActivityFocus>();
  const [remoteJobs, setRemoteJobs] = useState<RemoteJob[]>([]);
  const [settingsRunners, setSettingsRunners] = useState<RemoteHostTarget[]>([]);
  const [remoteHosts, setRemoteHosts] = useState<RemoteHostTarget[]>([]);
  const [specialists, setSpecialists] = useState<Specialist[]>([]);
  const [mcpInvocations, setMcpInvocations] = useState<McpInvocation[]>([]);
  const [claims, setClaims] = useState<Claim[]>([]);
  const [evidenceLinks, setEvidenceLinks] = useState<EvidenceLink[]>([]);
  const [sessionUsage, setSessionUsage] = useState<SessionUsageSummary>();
  const [globalUsage, setGlobalUsage] = useState<GlobalModelUsageSummary>();
  const [usageAnalytics, setUsageAnalytics] = useState<ModelUsageAnalyticsSummary>();
  const [usageFilters, setUsageFilters] = useState<UsageAnalyticsUiFilters>({});
  const [workspaceView, setWorkspaceView] = useState<"session" | "usage">(() => initialView.view === "usage" ? "usage" : "session");
  // Sign-in is a full-screen takeover, not a main-area view: it owns the whole
  // window and must not be rewritten by the URL sync below.
  const [loginRoute, setLoginRoute] = useState(() => initialView.view === "login");
  // The signed-in account, mirrored from storage so the sidebar can show who is
  // signed in and offer a way out; undefined when browsing without an account.
  const [accountSession, setAccountSession] = useState<UserSession | undefined>(() => readSession());
  // The access token is short-lived while refresh tokens last for weeks. Refresh
  // a little before expiry so in-flight model calls never observe an expired
  // bearer token, and refuse only when the server says the session itself ended.
  useEffect(() => {
    if (!accountSession) return;
    let cancelled = false;
    let timerId: number | undefined;

    const schedule = (delay: number) => {
      if (cancelled) return;
      timerId = window.setTimeout(() => {
        void ensureFreshAccountSession(accountSession).then((next) => {
          if (!cancelled && next && next.accessToken !== accountSession.accessToken) {
            setAccountSession(next);
          }
        }).catch((error: unknown) => {
          if (!cancelled && error instanceof AccountApiError && error.denied) {
            clearSession();
            markSessionExpiredForLogin();
            setAccountSession(undefined);
            window.location.assign("/login");
          }
        }).finally(() => {
          // On a network failure, back off briefly instead of retrying with a
          // zero delay against an unavailable service.
          schedule(Math.max(sessionRefreshDelayMs(accountSession), 30_000));
        });
      }, delay);
    };

    schedule(sessionRefreshDelayMs(accountSession));
    return () => {
      cancelled = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [accountSession]);
  // A suspended or background tab does not run the refresh timer, so the first
  // request after the machine wakes can carry a token that expired while it was
  // idle. Refresh as soon as the page is usable again instead of waiting for
  // the timer (the desktop shell already does this).
  useEffect(() => {
    if (!accountSession) return;
    const refreshNow = () => {
      void ensureFreshAccountSession(accountSession).then((next) => {
        if (next && next.accessToken !== accountSession.accessToken) setAccountSession(next);
      }).catch(() => undefined);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") refreshNow();
    };
    window.addEventListener("focus", refreshNow);
    window.addEventListener("online", refreshNow);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", refreshNow);
      window.removeEventListener("online", refreshNow);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [accountSession]);
  // `/evolve-design` runs for the active session, plus which one the panel shows. The
  // card is the only persistent handle a search has (the command never creates
  // a chat run), so the list is kept even when the panel is closed.
  const [evolveRuns, setEvolveRuns] = useState<EvolveRun[]>([]);
  const [openEvolveRunId, setOpenEvolveRunId] = useState<string>();
  /** The sentence a `/evolve-design` command carried, while its wizard is open. */
  const [evolveRefreshKey, setEvolveRefreshKey] = useState(0);
  // The right-rail MemoryGraphView card opens the full-screen explorer directly
  // (previously the explorer was only reachable from a product's "View chain"
  // button). The snapshot is shared via useMemorySubgraph so the explorer never
  // re-fetches what the card already polled.
  const [memoryExplorerOpen, setMemoryExplorerOpen] = useState(false);
  // A graph node a report chip asked to open; MemoryGraphExplorer picks it
  // up as `initialNodeId` on mount (and reacts to changes while open via an
  // effect — see MemoryGraphExplorer). Set by handleChipClick (paper /
  // sourcefile chips). The label is carried for symmetry / future callers
  // that might want to scope the focus by label, but the explorer reads the
  // id directly when focusing a node.
  const [pendingMemoryNode, setPendingMemoryNode] = useState<{ label: MemoryGraphNodeLabel; id: string } | undefined>();
  // An Evidence chip asked to open its detail modal (shows the evidence + its
  // source Paper). Set by handleChipClick (evidence chips).
  const [evidenceDetailId, setEvidenceDetailId] = useState<string | undefined>();
  // Chip references resolved from the session's latest report artifact
  // version, so [evidence1]/[artifact1] tokens in RunTimeline report messages render as
  // clickable chips. Refreshed when files change (a report lands).
  const [reportReferences, setReportReferences] = useState<ComposerReference[] | undefined>();
  const [cancellingQueuedRunIds, setCancellingQueuedRunIds] = useState<ReadonlySet<string>>(() => new Set());
  const [skillEvolutionSourceRunIds, setSkillEvolutionSourceRunIds] = useState<ReadonlySet<string>>(() => new Set());
  // Timelines are buffered per Session so a run that keeps streaming while the
  // user is elsewhere still has its steps to show when they switch back.
  const [runTimelines, setRunTimelines] = useState<SessionRunTimelines>({});
  // refreshSession awaits network data; read disclosure choices at application
  // time, including clicks made while that refresh was in flight.
  const runTimelinesRef = useRef(runTimelines);
  runTimelinesRef.current = runTimelines;
  // Activity card expansion lives here, not inside the cards: a card group
  // moves between a conversation block and the tail of the flow as runs start
  // and finish, and component-local state would reset on every such move.
  const [activityCardExpansion, setActivityCardExpansion] = useState<ActivityCardExpansion>({});
  // Workspace paths each run reported as changed (from persisted
  // `workspace.changed` events plus the live stream), used to attribute
  // result-preview files to every run that touched them.
  const [runChangedPaths, setRunChangedPaths] = useState<Readonly<Record<string, Record<string, string[]>>>>({});
  const [replayTimelines, setReplayTimelines] = useState<Readonly<Record<string, Record<string, SessionRunTimeline>>>>({});
  const [timelineMessageIds, setTimelineMessageIds] = useState<Readonly<Record<string, string>>>({});
  const [sessionRuns, setSessionRuns] = useState<SessionRun[]>([]);
  const [message, setMessage] = useState("");
  const latestMessageRef = useRef(message);
  latestMessageRef.current = message;
  const configurationPreflightPendingRef = useRef(false);
  const pendingModelSelection = useRef<{ sessionId: string; content: string } | undefined>(undefined);
  const [modelPickerRequest, setModelPickerRequest] = useState(0);
  const modelSelectionEpoch = useRef(0);
  const modelSelectionQueue = useRef(Promise.resolve());
  const [connectorConfigurationRequests, setConnectorConfigurationRequests] = useState<ConnectorConfigurationRequest[]>([]);
  const [configurationRequests, setConfigurationRequests] = useState<ConfigurationRequestView[]>([]);
  const [configurationReceipt, setConfigurationReceipt] = useState<{
    sessionId: string;
    modelName: string;
    globalDefault: boolean;
    continuation: "not_requested" | "submitting" | "submitted" | "failed" | "waiting_configuration";
  }>();
  const scheduledConfigurationSubmission = useRef<string | undefined>(undefined);
  const pendingConfigurationContinuation = useRef<{ sessionId: string; modelId: string; content: string } | undefined>(undefined);
  const [evolvePickerDismissed, setEvolvePickerDismissed] = useState(false);
  const [evolveSubmission, setEvolveSubmission] = useState<{ sessionId: string; message: string }>();
  const [evolveRetry, setEvolveRetry] = useState<{ sessionId: string; message: string; algorithm: EvolveAlgorithm; direction?: EvolveDirectionInput }>();
  const evolveTask = evolveSubmission ? evolveCommandTask(evolveSubmission.message) : "";

  function selectEvolveAlgorithm(algorithm: "puct" | "openevolve"): void {
    setMessage(withEvolveAlgorithm(message, algorithm));
    setEvolvePickerDismissed(false);
    requestAnimationFrame(() => composerTextarea.current?.focus());
  }
  const [composerReferences, setComposerReferences] = useState<ComposerReference[]>([]);
  const [pendingAnnotations, setPendingAnnotations] = useState<ArtifactAnnotation[]>([]);
  const [workbenchIndex, setWorkbenchIndex] = useState<WorkbenchSearchResult[]>([]);
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
  const [globalSearchQuery, setGlobalSearchQuery] = useState("");
  const [globalSearchResults, setGlobalSearchResults] = useState<WorkbenchSearchResult[]>([]);
  const [globalSearchHasMore, setGlobalSearchHasMore] = useState(false);
  const [globalSearchTotal, setGlobalSearchTotal] = useState(0);
  const [globalSearchLoading, setGlobalSearchLoading] = useState(false);
  const [showConfig, setShowConfig] = useState(() => !token || initialView.settingsKind === "system");
  const [systemSettingsGroup, setSystemSettingsGroup] = useState<SystemSettingsGroup>(() => !token ? "connection" : isSystemSettingsGroup(initialView.settingsGroup) ? initialView.settingsGroup : "global");
  const [skillWorkspaceLaunch, setSkillWorkspaceLaunch] = useState<{ requestId: number; skillId?: string }>();
  const skillWorkspaceLaunchRevision = useRef(0);
  const [globalSettings, setGlobalSettings] = useState<RuntimeSettingsDetails>();
  const [timeoutSettings, setTimeoutSettings] = useState<SystemTimeoutSettings>();
  const [quotaSettings, setQuotaSettings] = useState<SystemQuotaSettings>();
  const [sandboxNetworkSettings, setSandboxNetworkSettings] = useState<SandboxNetworkSettings>();
  const [proxySettings, setProxySettings] = useState<ProxySettingsDetails>();
  const [proxySettingsEdit, setProxySettingsEdit] = useState<ProxySettingsDetails>();
  const [mcpProxyPoliciesEdit, setMcpProxyPoliciesEdit] = useState<McpProxyPolicies>();
  const [proxyFormEdit, setProxyFormEdit] = useState<ProxyFormDraft>();
  const [proxyEditorRevision, setProxyEditorRevision] = useState(0);
  // The editor's disclosure sections ("Advanced: saved proxies", "Module proxy
  // policies") are owned here so they survive the editor remount that closes
  // its local form state after a save: `proxyEditorRevision` is bumped by both
  // clearSystemSettingsDrafts() and saveProxyDraft(), and an uncontrolled
  // `<details>` would come back collapsed, hiding the entry just saved.
  const [proxySectionState, setProxySectionState] = useState<ProxySectionState>({ advanced: false, modules: false });
  // Model/provider policies that pointed at a proxy entry staged for deletion
  // (already reset to inherit in the models/providers state). Kept as the
  // pre-rewrite snapshot so saveProxyDraft can drive the server-side
  // updateModel/updateProvider resets before the delete call.
  const [proxyDeletionReferences, setProxyDeletionReferences] = useState<{
    models: ModelProfile[];
    providers: ModelProvider[];
  }>();
  const [mcpProxyPolicies, setMcpProxyPolicies] = useState<McpProxyPolicies>({});
  const [webSettings, setWebSettings] = useState<WebSettingsDetails>();
  const [memoryGraphSettings, setMemoryGraphSettings] = useState<MemoryGraphSettingsDetails>();
  const [ideaTreeSettings, setIdeaTreeSettings] = useState<IdeaTreeSettingsDetails>();
  // Configuration editors write only to these dialog-scoped drafts. They are
  // deliberately owned here so changing the left-hand section cannot unmount
  // and lose a draft, or accidentally persist it.
  const [globalSettingsEdit, setGlobalSettingsEdit] = useState<RuntimeSettingsOverrides>();
  const [timeoutSettingsEdit, setTimeoutSettingsEdit] = useState<SystemTimeoutSettings>();
  const [quotaSettingsEdit, setQuotaSettingsEdit] = useState<SystemQuotaSettings>();
  const [sandboxNetworkSettingsEdit, setSandboxNetworkSettingsEdit] = useState<SandboxNetworkSettings>();
  const [webSettingsEdit, setWebSettingsEdit] = useState<WebSettingsDraft>();
  const [memoryGraphSettingsEdit, setMemoryGraphSettingsEdit] = useState<MemoryGraphSettingsDraft>();
  const [ideaTreeSettingsEdit, setIdeaTreeSettingsEdit] = useState<IdeaTreeSettingsDraft>();
  const [localeEdit, setLocaleEdit] = useState<"en" | "zh-CN">();
  const [tokenEdit, setTokenEdit] = useState<string>();
  // Set when the server rejected the current token, so the Connection panel can
  // say why it opened instead of looking like an ordinary settings visit.
  const [tokenRejected, setTokenRejected] = useState(false);
  const [systemSettingsSaving, setSystemSettingsSaving] = useState(false);
  const [remoteCredentialDraftOpen, setRemoteCredentialDraftOpen] = useState(false);
  const [providerDraftDirty, setProviderDraftDirty] = useState(false);
  const [projectSettings, setProjectSettings] = useState<RuntimeSettingsDetails>();
  const [settingsTarget, setSettingsTarget] = useState<ResourceTarget>();
  const [scopedSettings, setScopedSettings] = useState<RuntimeSettingsDetails>();
  const [scopedSettingsRevision, setScopedSettingsRevision] = useState<string>();
  const [renameTarget, setRenameTarget] = useState<InlineRenameTarget>();
  const [renameDraft, setRenameDraft] = useState("");
  const [renameSavingKeys, setRenameSavingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [deletionTarget, setDeletionTarget] = useState<ResourceTarget>();
  const [deletionImpact, setDeletionImpact] = useState<DeletionImpact>();
  const [deletionConfirmation, setDeletionConfirmation] = useState("");
  const [lifecycleBusy, setLifecycleBusy] = useState(false);
  const [openProjectMenuId, setOpenProjectMenuId] = useState<string>();
  const [openSessionMenuId, setOpenSessionMenuId] = useState<string>();
  const [researchPackageDialog, setResearchPackageDialog] = useState<ResearchPackageDialogTarget>();
  const [researchPackageImportAllowed, setResearchPackageImportAllowed] = useState(false);
  const [sessionFilterOpen, setSessionFilterOpen] = useState(false);
  const [projectsExpanded, setProjectsExpanded] = useState(true);
  const [sessionsExpanded, setSessionsExpanded] = useState(true);
  const [sidebarSplit, setSidebarSplit] = useState(36);
  const [sidebarResizing, setSidebarResizing] = useState(false);
  const [sidebarDrawerOpen, setSidebarDrawerOpen] = useState(false);
  const sidebarDrawerToggleRef = useRef<HTMLButtonElement>(null);
  const sidebarDrawerCloseRef = useRef<HTMLButtonElement>(null);
  const [projectCreationOpen, setProjectCreationOpen] = useState(false);
  const [sessionCreationPending, setSessionCreationPending] = useState(false);
  const [workspaceDocument, setWorkspaceDocument] = useState<{ content: string; path: string; file: Blob; markdown: boolean }>();
  const [workspacePreview, setWorkspacePreview] = useState<{ sessionId: string; path: string; openedFromSessionId?: string }>();
  const workspaceOpenController = useRef<AbortController | undefined>(undefined);
  const closeWorkspacePreview = useCallback(() => setWorkspacePreview(undefined), []);
  const [workspaceTable, setWorkspaceTable] = useState<{
    content: string;
    fileName: string;
    source: Extract<CsvViewerSource, { kind: "workspace" }>;
  }>();
  // Stable so the viewer's open/close effect (body scroll lock, initial focus)
  // does not re-run on every App render while a run streams.
  const closeWorkspaceTable = useCallback(() => setWorkspaceTable(undefined), []);
  const [artifactModalName, setArtifactModalName] = useState<string | undefined>(() => initialView.artifact);
  // The version a chip pinned (the one its claim cited) so the ArtifactModal
  // opens that version instead of the drifted-latest. Cleared on navigation.
  const [artifactModalVersion, setArtifactModalVersion] = useState<number>();
  // The Session the opened artifact actually belongs to. The workspace artifact
  // list is project-scoped (listProjectArtifacts), so a clicked artifact may
  // live in a different Session than activeSessionId. Memory-graph reads filter
  // by Session, so this is forwarded to ArtifactModal as artifactSessionId to
  // pin graph queries to the artifact's own Session. Absent → fall back to
  // activeSessionId (URL/shared-link and chip-in-current-session paths).
  const [artifactModalSessionId, setArtifactModalSessionId] = useState<string | undefined>();
  // Run state is per Session: the server already isolates runs by Session, and a
  // single global flag left every Session unusable whenever one stream hung.
  const [runningSessionIds, setRunningSessionIds] = useState<ReadonlySet<string>>(() => new Set());
  const [stoppingSessionIds, setStoppingSessionIds] = useState<ReadonlySet<string>>(() => new Set());
  const runAbortControllers = useRef(new Map<string, AbortController>());
  const skillEvolutionRunAbortControllers = useRef(new Map<string, AbortController>());
  const providerSettingsRef = useRef<ProviderModelSettingsHandle>(null);
  const thinkingNormalizationInFlight = useRef<string | undefined>(undefined);
  const [error, setErrorState] = useState<string>();
  const [systemSettingsErrors, setSystemSettingsErrors] = useState<string[]>([]);
  const [scopedSettingsErrors, setScopedSettingsErrors] = useState<string[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const [isFollowingOutput, setIsFollowingOutput] = useState(true);
  const [workspaceCollapsed, setWorkspaceCollapsed] = useState(() => initialView.workspaceOpen !== undefined
    ? !initialView.workspaceOpen
    : readRenamedStorageItem(localStorage, WORKSPACE_COLLAPSED_STORAGE_KEY) === "1");
  const [showPhysicalFiles, setShowPhysicalFiles] = useState(false);
  const [artifactSelectionMode, setArtifactSelectionMode] = useState(false);
  const [selectedArtifactIds, setSelectedArtifactIds] = useState<ReadonlySet<string>>(() => new Set());
  const [artifactArchiveBusy, setArtifactArchiveBusy] = useState(false);
  const [workspaceFileSelectionMode, setWorkspaceFileSelectionMode] = useState(false);
  const [selectedWorkspaceFilePaths, setSelectedWorkspaceFilePaths] = useState<ReadonlySet<string>>(() => new Set());
  const [workspaceResizing, setWorkspaceResizing] = useState(false);
  const [workspaceMaxWidth, setWorkspaceMaxWidth] = useState(() => measureWorkspaceMaxWidth());
  const [workspaceWidth, setWorkspaceWidth] = useState(() => {
    const stored = Number(readRenamedStorageItem(localStorage, WORKSPACE_WIDTH_STORAGE_KEY));
    const maxWidth = measureWorkspaceMaxWidth();
    return clampWorkspaceWidth(stored > 0 ? stored : DEFAULT_WORKSPACE_WIDTH, maxWidth);
  });
  const messagesViewport = useRef<HTMLDivElement>(null);
  const branchReturnTarget = useRef<{ sessionId: string; messageId: string } | undefined>(undefined);
  const composerTextarea = useRef<HTMLTextAreaElement>(null);
  const focusComposerSessionId = useRef<string | undefined>(undefined);
  const workspacePanel = useRef<HTMLElement>(null);
  const sessionActivity = useRef(createSessionActivity());
  const sessionRunSnapshots = useRef(new Map<string, SessionRun[]>());
  const activeSessionIdRef = useRef<string | undefined>(undefined);
  const workspaceViewRef = useRef(workspaceView);
  // Latest render values for callbacks that outlive the render that created
  // them (run streams and recovery promises), so they read the session and
  // model the reader is actually looking at.
  const accountSessionRef = useRef(accountSession);
  accountSessionRef.current = accountSession;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const modelsRef = useRef(models);
  modelsRef.current = models;
  const modelProvidersRef = useRef(modelProviders);
  modelProvidersRef.current = modelProviders;
  const latestSessionSummaries = useRef(new Map<string, VersionedSessionSummary>());
  const renameRevision = useRef(0);
  const renameSavesInFlight = useRef(new Set<string>());
  const sessionCreationInFlight = useRef(false);
  const globalSearchRequestId = useRef(0);
  const activeProjectIdRef = useRef<string | undefined>(undefined);
  const sessionListStateRef = useRef(sessionListState);
  sessionListStateRef.current = sessionListState;
  // Project/Session requested by the URL but not yet validated against the
  // loaded lists; consumed by the list-load effects below.
  const pendingSelectionRef = useRef<{ projectId?: string; sessionId?: string } | null>(
    initialView.projectId || initialView.sessionId
      ? { projectId: initialView.projectId, sessionId: initialView.sessionId }
      : null,
  );
  // Scoped settings requested by the URL, resolved once the lists are in.
  const pendingSettingsRef = useRef<{ id?: string; kind: "project" | "session" } | null>(
    initialView.settingsKind === "project" || initialView.settingsKind === "session"
      ? { id: initialView.settingsTargetId, kind: initialView.settingsKind }
      : null,
  );
  // Set while a popstate-driven state application is in flight, so the URL
  // sync normalizes with replaceState instead of pushing a new entry.
  const applyingUrlRef = useRef(false);
  // The last App-side ViewState written or applied, for push/replace decisions.
  const lastViewRef = useRef<ViewState | null>(null);
  // Bumped by the popstate handler so the URL-sync effect re-runs (and
  // normalizes the address bar) even when back/forward changed no state.
  const [urlEpoch, setUrlEpoch] = useState(0);
  // Survives token changes and re-renders, so the "one dialog per rejected
  // token" rule holds across the whole session rather than per client instance.
  const authPromptGate = useRef(createAuthTokenPromptGate());
  const activeTokenRef = useRef(token);
  activeTokenRef.current = token;
  useEffect(() => watchLocalAccessToken(window, (nextToken) => {
    activeTokenRef.current = nextToken;
    setToken(nextToken);
  }), []);
  const promptForToken = useCallback(() => {
    if (activeTokenRef.current !== token) return; // Ignore a late verdict on the previous credential.
    // A cold start has no credential yet, so its parallel 401 responses are
    // only the reason the connection panel is open. They must not clear a
    // rejection that was just recorded while validating a replacement token.
    // Once a token is active, every 401 keeps the recovery notice visible.
    if (shouldShowTokenRejected(token)) setTokenRejected(true);
    if (!authPromptGate.current.shouldPrompt(token)) return;
    setSystemSettingsGroup("connection");
    setShowConfig(true);
  }, [token]);
  const client = useMemo(() => new ApiClient(token, promptForToken), [promptForToken, token]);
  const computeReadiness = useComputeReadiness(client);
  const mcpReadiness = useMcpReadiness(client);
  const mcpSources = mcpReadiness.sources;

  const { status: evolveStatus, setStatus: setEvolveStatus } = useEvolveStatus(client);
  const evolveReady = evolveStatus.state === "ready";
  const evolveCommandBlocked = /^(?:\/evolve-design|\/idea-tree(?:-team)?)(?:\s|$)/.test(message) && !evolveReady;
  const showEvolveAlgorithmPicker =
    evolveReady && /^\/evolve-design(?:\s|$)/.test(message) && !message.includes("--algorithm") && !evolvePickerDismissed;
  // With the JiuwenSwarm backend its language follows the UI's: on load, and whenever the user switches.
  useEffect(() => {
    if (webSettings?.backend !== "jiuwenswarm") return;
    void client.setJiuwenSwarmLanguage(locale).catch(() => undefined);
  }, [client, locale, webSettings?.backend]);
  const listSkillDrafts = useCallback(() => client.listSkillReviewDrafts(), [client]);

  // Derived rather than stored: the panel must show the *current* record, so a
  // status that changed while it was open (a budget gate, a stop) is reflected
  // without the panel holding its own stale copy.
  const openEvolveRun = evolveRuns.find((run) => run.id === openEvolveRunId);

  useEvolveRunPolling(client, activeSessionId, evolveReady, evolveRefreshKey, setEvolveRuns);
  // The session-bar badge needs the catalog whenever a Session is open, not
  // only when one is pinned to a remote host.
  useEffect(() => {
    if (!activeProjectId) {
      setRemoteHosts([]);
      return;
    }
    let cancelled = false;
    void client.listRemoteHosts()
      .then((hosts) => { if (!cancelled) setRemoteHosts(hosts); })
      .catch(() => { if (!cancelled) setRemoteHosts([]); });
    return () => { cancelled = true; };
  }, [client, activeProjectId]);
  const loadMarkdownImage = useCallback(async (path: string, signal: AbortSignal): Promise<Blob> => {
    const sessionId = session?.id;
    if (!sessionId) throw new Error(translateActive("error.noActiveSessionForImage"));
    try {
      return await client.readFile(sessionId, path, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      const artifact = findMarkdownFigureArtifact(artifacts, path, sessionId);
      if (!artifact) throw error;
      const versions = await client.listArtifactVersions(sessionId, artifact.id);
      if (signal.aborted) throw new DOMException("Image load aborted", "AbortError");
      const latest = [...versions].sort((left, right) => right.version - left.version)[0];
      if (!latest) throw error;
      return await client.readArtifactVersion(sessionId, latest.id, signal);
    }
  }, [artifacts, client, session?.id]);
  const openMarkdownImageArtifacts = useCallback(() => {
    setSidebarDrawerOpen(false);
    setWorkspaceView("session");
    setWorkspaceCollapsed(false);
    window.requestAnimationFrame(() => {
      const panel = workspacePanel.current;
      for (const selector of ['[data-folder="files"]', ".artifact-catalog-section"]) {
        const section = panel?.querySelector<HTMLDetailsElement>(selector);
        if (section) section.open = true;
      }
      panel?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }, []);
  const { dismiss: dismissToast, push: pushToast, toasts } = useToasts();
  const reportSystemSettingsError = useCallback((reason?: string | Error) => {
    if (isAuthFailure(reason)) return; // Connection owns authentication feedback.
    const message = reason instanceof Error ? reason.message : reason;
    setSystemSettingsErrors((current) => updateInlineErrors(current, message));
  }, []);
  const reportScopedSettingsError = useCallback((reason?: string | Error) => {
    if (isAuthFailure(reason)) return;
    const message = reason instanceof Error ? reason.message : reason;
    setScopedSettingsErrors((current) => updateInlineErrors(current, message));
  }, []);
  const settingsErrorRouter = useMemo(() => createSettingsErrorRouter({
    scoped: reportScopedSettingsError,
    system: reportSystemSettingsError,
  }), [reportScopedSettingsError, reportSystemSettingsError]);
  /** Everything the composer and Session-scoped controls read: is *this* Session busy. */
  const isRunning = Boolean(activeSessionId && runningSessionIds.has(activeSessionId));
  /** Persisted Reviewer checkpoints survive a browser refresh; do not rely only on local request state. */
  const reviewerCheckpointRunning = Boolean(session?.messages.some((message) =>
    message.kind === "reviewer_checkpoint" && message.reviewerCheckpoint?.status === "running"));
  /** Queued work must keep polling, but is not yet a cancellable review. */
  const reviewerAuditPending = reviewerAuditTasks.some((task) => task.status === "queued" || task.status === "running");
  const reviewerAuditRunning = reviewerAuditTasks.some((task) => task.status === "running");
  const reviewerTaskDiscoveryVersionIds = session?.id
    ? reviewerTaskDiscoveryVersions[session.id] ?? EMPTY_STRING_ARRAY
    : EMPTY_STRING_ARRAY;
  const reviewerTaskDiscoveryPending = reviewerTaskDiscoveryVersionIds.length > 0;
  /**
   * The timeline and folded-in message of the Session whose messages are on
   * screen, so the two always describe the same Session.
   */
  const activeRunTimeline = session?.id ? runTimelines[session.id] : undefined;
  const runTimeline = activeRunTimeline?.entries ?? EMPTY_TIMELINE;
  const timelineMessageId = session?.id ? timelineMessageIds[session.id] : undefined;

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  useEffect(() => {
    pendingModelSelection.current = undefined;
    scheduledConfigurationSubmission.current = undefined;
  }, [activeSessionId]);

  useEffect(() => {
    workspaceViewRef.current = workspaceView;
  }, [workspaceView]);

  useEffect(() => {
    setOpenSubagentId(undefined);
  }, [activeProjectId, activeSessionId, workspaceView]);

  useEffect(() => {
    if (!session || focusComposerSessionId.current !== session.id) return;
    focusComposerSessionId.current = undefined;
    composerTextarea.current?.focus();
  }, [session?.id]);

  useEffect(() => {
    activeProjectIdRef.current = activeProjectId;
  }, [activeProjectId]);

  useEffect(() => {
    void client.getWorkspaceCapabilities()
      .then(setWorkspaceCapabilities)
      .catch(() => setWorkspaceCapabilities({
        maxFileBytes: 1_073_741_824,
        maxRequestBytes: 10_737_418_240,
        maxWorkspaceBytes: 10_737_418_240,
      }));
  }, [client]);

  // Opening System settings starts a dialog-owned refresh. Failures from this
  // operation stay in the dialog instead of being inferred from whichever
  // overlay happens to be open when an unrelated background request fails.
  useEffect(() => {
    if (!showConfig) return;
    let active = true;
    // Each read settles on its own. One settings endpoint failing must not
    // discard the provider presets, models, global defaults, or any other panel that loaded.
    const whenActive = <T,>(apply: (value: T) => void) => (value: T) => {
      if (active) apply(value);
    };
    void settleLoads(systemSettingsLoads(client, {
      providers: whenActive((registry) => {
        setModelProviders(registry.providers);
        setModelProviderPresets(registry.presets);
      }),
      models: whenActive(setModels),
      connectors: whenActive(setConnectors),
      skills: whenActive(setSkills),
      skillLibraries: whenActive(setSkillLibraries),
      globalSettings: whenActive(setGlobalSettings),
      timeouts: whenActive(setTimeoutSettings),
      quotas: whenActive((quotas) => {
        setQuotaSettings(quotas);
        setWorkspaceCapabilities(workspaceCapabilitiesFromQuota(quotas));
      }),
      sandboxNetwork: whenActive(setSandboxNetworkSettings),
      web: whenActive(setWebSettings),
      memoryGraph: whenActive(setMemoryGraphSettings),
      ideaTree: whenActive(setIdeaTreeSettings),
    }), (reason) => {
      if (active) reportSystemSettingsError(reason);
    });
    return () => { active = false; };
  }, [client, reportSystemSettingsError, showConfig]);

  useEffect(() => {
    let active = true;
    void client.getReviewerSpecialistSettings()
      .then((settings) => { if (active) setReviewerSpecialistSettings(settings); })
      .catch((reason: Error) => { if (active) setError(reason); });
    return () => { active = false; };
  }, [client, showConfig]);

  useEffect(() => {
    const controllers = runAbortControllers.current;
    const skillControllers = skillEvolutionRunAbortControllers.current;
    return () => {
      for (const controller of controllers.values()) controller.abort();
      for (const controller of skillControllers.values()) controller.abort();
    };
  }, []);

  function setSessionActivity(sessionId: string, active: boolean): void {
    sessionActivity.current.setRunActivity(sessionId, active);
    setRunningSessionIds(sessionActivity.current.runningSessionIds());
  }

  function syncSessionRunActivity(sessionId: string, runs: SessionRun[]): SessionRun[] {
    const sorted = sortSessionRuns(runs);
    sessionRunSnapshots.current.set(sessionId, sorted);
    setSessionActivity(sessionId, sorted.some((run) => isActiveRunStatus(run.status)));
    return sorted;
  }

  function upsertSessionRunSnapshot(sessionId: string, run: SessionRun): SessionRun[] {
    const current = sessionRunSnapshots.current.get(sessionId) ?? [];
    const next = sortSessionRuns(current.some((item) => item.id === run.id)
      ? current.map((item) => item.id === run.id ? run : item)
      : [...current, run]);
    sessionRunSnapshots.current.set(sessionId, next);
    setSessionActivity(sessionId, next.some((item) => isActiveRunStatus(item.status)));
    return next;
  }


  // Preserve the typed error until routing: a local 401 belongs only to the
  // Connection prompt. Network faults and other HTTP errors still get a toast.
  // `t` is a dependency so a locale switch re-binds the toast title instead of
  // replaying the previous language on the next failure.
  const setError = useCallback((reason?: string | Error) => {
    if (isAuthFailure(reason)) return;
    const message = reason instanceof Error ? reason.message : reason;
    setErrorState(message);
    if (message) pushToast("error", t("error.request"), message);
  }, [pushToast, t]);

  const refreshUsageData = useCallback(async (): Promise<void> => {
    const filters = usageAnalyticsFilters(usageFilters);
    const [usage, analytics] = await Promise.all([
      client.getGlobalModelUsage(),
      client.getModelUsageAnalytics(filters),
    ]);
    setGlobalUsage(usage);
    setUsageAnalytics(analytics);
    setError(undefined);
  }, [client, setError, usageFilters]);

  // The artifact named by the URL (or an old shared link) no longer exists:
  // tell the user, close the modal and let the URL sync drop the stale key.
  // That is URL normalization, not a navigation, so it must not push a
  // history entry.
  const closeMissingArtifact = useCallback((logicalName: string) => {
    applyingUrlRef.current = true;
    setArtifactModalName(undefined);
    setArtifactModalVersion(undefined);
    setArtifactModalSessionId(undefined);
    pushToast("info", t("error.artifactNotFound"), t("error.artifactUnavailableInSession", { name: logicalName }));
  }, [pushToast]);

  // Long-lived panels keep these in effect dependencies, so they must not be
  // re-created on every render of this component.
  const reportError = useCallback((reason: string | Error) => setError(reason || undefined), [setError]);

  // One polled snapshot shared by the right-rail card and the full-screen
  // explorer (lifted from MemoryGraphView so opening the explorer doesn't
  // re-fetch what the card already has). The refreshKey mirrors the one the
  // card used before the lift so the poll resumes on the same triggers.
  const memoryRefreshKey = `exec:${executionRuns.length}:msg:${session?.messages.length ?? 0}:plans:${plans.length}:mg:${memoryGraphSettings ? `${memoryGraphSettings.enabled ? 1 : 0}:${memoryGraphSettings.memoryGraphStatus}` : "none"}`;
  const { subgraph: memorySubgraph, health: memoryHealth } = useMemorySubgraph(client, session?.id, memoryRefreshKey, reportError, isRunning);

  // Fetch the approvals that manual downloads are waiting on. It merges rather
  // than replaces, so a plan noticed by the poll cannot drop unrelated
  // approvals, and the Session guard still keeps another Session's state out.
  const reconcilePendingDownloadApprovals = useCallback(async (sessionId: string, requestIds: readonly string[]): Promise<void> => {
    if (!requestIds.length) return;
    const wanted = new Set(requestIds);
    const snapshots = (await client.listPermissionRequests(sessionId)).filter((request) => wanted.has(request.id));
    if (snapshots.length) reconcilePermissionSnapshots(sessionId, snapshots);
  }, [client]);

  const refreshGovernedDownloads = useCallback(async (sessionId: string): Promise<void> => {
    const [candidates, jobs, plans, invocations] = await Promise.all([
      client.listMcpArtifactCandidates(sessionId),
      client.listMcpArtifactJobs(sessionId),
      client.listMcpArtifactPlans(sessionId),
      client.listMcpInvocations(sessionId),
    ]);
    // A plan can wait on a permission the UI has never seen: the request is
    // created when a download is prepared, which for a manual click happens
    // outside any Agent event stream. Without this the card would keep showing
    // an approval nobody can act on until the Session is reloaded.
    const undecided = plans.filter((plan) => plan.state === "awaiting_approval"
      && plan.permissionRequestId
      && !permissionRequestIdsRef.current.has(plan.permissionRequestId));
    if (undecided.length) await reconcilePendingDownloadApprovals(sessionId, undecided.map((plan) => plan.permissionRequestId));
    if (!shouldApplySessionScopedUpdate(sessionId, activeSessionIdRef.current)) return;
    // Polling keeps long downloads current after the Agent turn finishes. Keep
    // object identity when nothing changed so a quiet poll neither rerenders
    // the timeline nor pulls a following message viewport to the bottom.
    setDownloadCandidates((current) => preserveEqualSnapshot(current, candidates));
    setDownloadJobs((current) => preserveEqualSnapshot(current, jobs));
    setDownloadPlans((current) => preserveEqualSnapshot(current, plans));
    setMcpInvocations((current) => preserveEqualSnapshot(current, invocations));
  }, [client, reconcilePendingDownloadApprovals]);

  useEffect(() => {
    setDownloadCandidates([]);
    setDownloadJobs([]);
    setDownloadPlans([]);
    if (!activeSessionId) return;
    let active = true;
    const refresh = () => refreshGovernedDownloads(activeSessionId).catch((reason: Error) => {
      if (!active) return;
      void classifySessionPollMiss(client, activeSessionId, reason).then((miss) => {
        if (!active || miss.kind === "stale") return;
        if (miss.kind === "gone" || miss.kind === "other") reportError(new Error(miss.message));
        else reportError(reason);
      });
    });
    void refresh();
    const timer = window.setInterval(() => void refresh(), 2_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [activeSessionId, client, refreshGovernedDownloads, reportError]);
  const addPendingAnnotation = useCallback((annotation: ArtifactAnnotation) => {
    setPendingAnnotations((current) => [...current.filter((item) => item.id !== annotation.id), annotation]);
  }, []);

  useEffect(() => {
    localStorage.setItem(TOKEN_STORAGE_KEY, token);
    // A new token deserves a fresh verdict; the next 401 (if any) re-arms both
    // the rejection notice and the automatic prompt.
    setTokenRejected(false);
  }, [token]);

  useEffect(() => {
    localStorage.setItem(WORKSPACE_COLLAPSED_STORAGE_KEY, workspaceCollapsed ? "1" : "0");
  }, [workspaceCollapsed]);

  useEffect(() => {
    localStorage.setItem(WORKSPACE_WIDTH_STORAGE_KEY, String(workspaceWidth));
  }, [workspaceWidth]);

  useEffect(() => { setShowPhysicalFiles(false); }, [activeSessionId]);

  useEffect(() => {
    setArtifactSelectionMode(false);
    setSelectedArtifactIds(new Set());
  }, [activeProjectId, activeSessionId]);

  useEffect(() => {
    setWorkspaceFileSelectionMode(false);
    setSelectedWorkspaceFilePaths(new Set());
    setWorkspaceFileProvenanceTarget(undefined);
  }, [activeSessionId]);

  useEffect(() => {
    const updateWorkspaceBounds = () => {
      const maxWidth = measureWorkspaceMaxWidth();
      setWorkspaceMaxWidth(maxWidth);
      setWorkspaceWidth((current) => clampWorkspaceWidth(current, maxWidth));
    };
    updateWorkspaceBounds();
    window.addEventListener("resize", updateWorkspaceBounds);
    const sidebar = document.querySelector<HTMLElement>(".sidebar");
    const sidebarObserver = typeof ResizeObserver === "undefined"
      ? undefined
      : new ResizeObserver(updateWorkspaceBounds);
    if (sidebar) sidebarObserver?.observe(sidebar);
    return () => {
      window.removeEventListener("resize", updateWorkspaceBounds);
      sidebarObserver?.disconnect();
    };
  }, []);

  // Below the 1024px breakpoint the sidebar leaves the grid and becomes an
  // off-canvas drawer (see responsive.css). Keep the drawer's state in
  // lockstep with that media query so a widened viewport cannot leave an
  // invisible drawer marked open.
  useEffect(() => {
    const media = window.matchMedia("(max-width: 1024px)");
    const closeWhenWide = () => { if (!media.matches) setSidebarDrawerOpen(false); };
    media.addEventListener("change", closeWhenWide);
    return () => media.removeEventListener("change", closeWhenWide);
  }, []);

  useEffect(() => {
    if (!sidebarDrawerOpen) return;
    sidebarDrawerCloseRef.current?.focus();
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setSidebarDrawerOpen(false);
      sidebarDrawerToggleRef.current?.focus();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [sidebarDrawerOpen]);

  // Picking a destination closes the drawer, whether the navigation came from
  // the drawer itself, the address bar, or the Usage page. Section
  // expand/collapse and the in-drawer menus are not destinations.
  useEffect(() => {
    setSidebarDrawerOpen(false);
  }, [activeProjectId, activeSessionId, workspaceView]);

  // Main view → URL: the address bar is a shareable, reload-safe projection of
  // where the user is. The path carries the resource identity (Project /
  // Session / Usage / settings layer), the query carries overlay and filter
  // state (filter, panel, artifact). Crossing to another main view pushes a
  // history entry; in-view refinements (settings group, list filter, panel)
  // and popstate-driven normalization replace it. `urlEpoch` is bumped by the
  // popstate handler so this effect re-runs — and normalizes the URL — even
  // when the navigation changed no state at all.
  useEffect(() => {
    if (loginRoute) return;
    if (!projectsLoaded || !sessionsLoaded) return;
    const view: ViewState = {
      artifact: artifactModalName,
      trajectory: trajectorySession && trajectorySession.id === activeSessionId ? true : undefined,
      projectId: activeProjectId,
      sessionFilter: sessionListState,
      sessionId: activeSessionId,
      settingsGroup: showConfig ? systemSettingsGroup : undefined,
      settingsKind: showConfig ? "system" : settingsTarget?.kind,
      settingsTargetId: showConfig ? undefined : settingsTarget?.id,
      view: workspaceView === "usage" ? "usage" : undefined,
      workspaceOpen: !workspaceCollapsed,
    };
    const { pathname, search } = serializeViewState(view);
    const next = `${pathname}${search}`;
    const current = `${window.location.pathname}${window.location.search}`;
    if (next === current) {
      lastViewRef.current = view;
      applyingUrlRef.current = false;
      return;
    }
    const fromUrl = applyingUrlRef.current;
    applyingUrlRef.current = false;
    // Compare App-side views, not parsed URLs: the path cannot represent
    // every field combination (e.g. Session + open settings share no path),
    // so parsing the previous URL back would invent phantom field changes.
    const previous = lastViewRef.current;
    lastViewRef.current = view;
    const replace = fromUrl || previous === null || !isPrimaryViewChange(previous, view);
    const url = `${next}${window.location.hash}`;
    if (replace) window.history.replaceState(null, "", url);
    else window.history.pushState(null, "", url);
  }, [activeProjectId, activeSessionId, artifactModalName, trajectorySession, projectsLoaded, sessionListState, sessionsLoaded, settingsTarget, showConfig, systemSettingsGroup, urlEpoch, workspaceCollapsed, workspaceView, loginRoute]);

  // Leaving a Session closes its inline trajectory view: switching back must
  // not silently reopen it and rewrite the path. The activeSessionId guard
  // keeps deep links working — it is only known once the lists have loaded.
  useEffect(() => {
    if (activeSessionId && trajectorySession && trajectorySession.id !== activeSessionId) setTrajectorySession(undefined);
  }, [activeSessionId, trajectorySession]);

  // URL → main view: browser back/forward re-applies the encoded view. Invalid
  // ids degrade to the loaded lists' defaults instead of a blank screen.
  useEffect(() => {
    const handlePopState = () => {
      const view = parseViewState(window.location.pathname, window.location.search);
      applyingUrlRef.current = true;
      // A pending scoped-settings target belongs to the entry it was parsed
      // from; never let an older one be resolved by this navigation's reloads.
      pendingSettingsRef.current = null;
      if (view.workspaceOpen !== undefined) setWorkspaceCollapsed(!view.workspaceOpen);
      setArtifactModalName(view.artifact);
      setTrajectorySession(view.trajectory && view.sessionId ? { id: view.sessionId, title: "" } : undefined);
      setArtifactModalVersion(undefined);
      setArtifactModalSessionId(undefined);
      if (view.settingsKind === "system") openSystemSettings();
      else cancelSystemSettings();
      setWorkspaceView(view.view === "usage" ? "usage" : "session");
      setLoginRoute(view.view === "login");
      const projectId = view.projectId && projects.some((project) => project.id === view.projectId)
        ? view.projectId
        : projects[0]?.id;
      const nextFilter = view.sessionFilter ?? "active";
      // The on-screen Session list only matches the URL when neither the
      // Project nor the filter changes; otherwise the reload reconciles.
      const listWillReload = projectId !== activeProjectIdRef.current || nextFilter !== sessionListState;
      if (view.settingsKind === "system") {
        if (isSystemSettingsGroup(view.settingsGroup)) setSystemSettingsGroup(view.settingsGroup);
        setSettingsTarget(undefined);
      } else if (view.settingsKind === "project" || view.settingsKind === "session") {
        const kind = view.settingsKind;
        const id = view.settingsTargetId ?? (kind === "project" ? activeProjectIdRef.current : activeSessionIdRef.current);
        const target = id ? findResourceTarget(kind, id, projects, sessions) : undefined;
        if (target) {
          // A found target opens right away; the dialog talks to the API by
          // id, so an imminent list reload does not invalidate it.
          void openScopedSettings(target);
        } else {
          setSettingsTarget(undefined);
          // Only queue the resolution when this navigation actually reloads
          // the list that could contain the target (Session kind only — the
          // Project list is already fully loaded, so a miss there is final).
          pendingSettingsRef.current = kind === "session" && listWillReload && id ? { id, kind } : null;
        }
      } else {
        setSettingsTarget(undefined);
      }
      setActiveProjectId(projectId);
      setSessionListState(nextFilter);
      if (!view.sessionId) {
        setActiveSessionId(undefined);
      } else if (!listWillReload) {
        // The Session list on screen matches the URL's Project, so validate now.
        setActiveSessionId(sessions.some((item) => item.id === view.sessionId) ? view.sessionId : sessions[0]?.id);
      } else {
        // The new Project/filter Session list is still loading; the list-load
        // reconciliation keeps this id when it exists and falls back otherwise.
        setActiveSessionId(view.sessionId);
      }
      // Force the URL-sync effect to re-run even if every set above was a
      // no-op, so the address bar is normalized and applyingUrlRef resets.
      setUrlEpoch((epoch) => epoch + 1);
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [projects, sessionListState, sessions]);

  useEffect(() => {
    const handleGlobalSearchShortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLocaleLowerCase() === "k") {
        event.preventDefault();
        void openGlobalSearch();
      }
      if (event.key === "Escape") setGlobalSearchOpen(false);
    };
    window.addEventListener("keydown", handleGlobalSearchShortcut);
    return () => window.removeEventListener("keydown", handleGlobalSearchShortcut);
  }, [client]);

  useEffect(() => {
    if (!openProjectMenuId && !openSessionMenuId && !sessionFilterOpen) return;
    const closeOnPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest(".resource-menu, .session-filter")) return;
      setOpenProjectMenuId(undefined);
      setOpenSessionMenuId(undefined);
      setSessionFilterOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpenProjectMenuId(undefined);
      setOpenSessionMenuId(undefined);
      setSessionFilterOpen(false);
    };
    document.addEventListener("pointerdown", closeOnPointerDown);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnPointerDown);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [openProjectMenuId, openSessionMenuId, sessionFilterOpen]);

  useEffect(() => {
    setError(undefined);
    const reportStartupError = (reason: Error) => {
      // A cold start directly into System settings is an explicit settings
      // load operation, so its failure belongs to that dialog. Other startup
      // failures remain global even if a dialog opens later.
      if (initialView.settingsKind === "system") reportSystemSettingsError(reason);
      else setError(reason);
    };
    void settleLoads(startupLoads(client, {
      providers: (registry) => {
        setModelProviders(registry.providers);
        setModelProviderPresets(registry.presets);
      },
      projects: (projectItems) => {
        setProjects(projectItems);
        // A Project named by the URL wins over the "first item" default.
        const pending = pendingSelectionRef.current;
        const pendingProjectId = pending?.projectId && projectItems.some((item) => item.id === pending.projectId) ? pending.projectId : undefined;
        if (pending?.projectId && !pendingProjectId) pendingSelectionRef.current = null; // URL Project is gone: drop its Session preference too
        const nextProjectId = projectItems.some((item) => item.id === activeProjectIdRef.current) ? activeProjectIdRef.current : pendingProjectId ?? projectItems[0]?.id;
        setActiveProjectId(nextProjectId);
        // Project-scoped settings named by the URL open against this fresh list;
        // a target that is not in it degrades to "dialog closed".
        const pendingSettings = pendingSettingsRef.current;
        if (pendingSettings?.kind === "project") {
          pendingSettingsRef.current = null;
          const target = findResourceTarget("project", pendingSettings.id ?? nextProjectId ?? "", projectItems, []);
          if (target) void openScopedSettings(target);
        }
      },
      models: setModels,
      catalog: applyModelCatalog,
      connectors: setConnectors,
      skills: setSkills,
      skillLibraries: setSkillLibraries,
      globalSettings: setGlobalSettings,
      timeouts: setTimeoutSettings,
      quotas: (quotas) => {
        setQuotaSettings(quotas);
        setWorkspaceCapabilities(workspaceCapabilitiesFromQuota(quotas));
      },
      sandboxNetwork: setSandboxNetworkSettings,
      proxies: setProxySettings,
      mcpPolicies: (details) => setMcpProxyPolicies(details.policies),
      mcpSources: mcpReadiness.applyListing,
      web: setWebSettings,
      memoryGraph: setMemoryGraphSettings,
      ideaTree: setIdeaTreeSettings,
      // The project sidebar and the address bar wait on this flag. It follows
      // the project request alone, so a hung settings read cannot keep the
      // sidebar on its skeleton after the project list has already arrived.
      onProjectsSettled: () => setProjectsLoaded(true),
    }), reportStartupError).then(() => setStartupLoaded(true));
  }, [client, initialView.settingsKind, reportSystemSettingsError]);

  // A signed-in account always has a model: the account's credit gateway is
  // registered on its behalf, so chat works without visiting the registry.
  //
  // A gateway 401 is the one failure that can be healed here: the account
  // session still has a refresh token, and only the rejected token itself says
  // whether the local clock can be trusted. One forced refresh and one retry
  // are attempted per rejected token; if the retry still fails, the same
  // visible failure stays instead of retrying behind the user's back.
  const creditsModelToken = useRef<string | undefined>(undefined);
  /** Tokens whose one forced refresh has already been spent. */
  const recoveredCreditsTokens = useRef<ReadonlySet<string>>(new Set());
  /** One provider write/listing per token, shared by every recovery caller.
   *  `outcome` keeps the write's own rejection for callers that need the error
   *  (the startup sync's gateway-401 recovery), while `promise` stays boolean. */
  const creditsSync = useRef<{
    token: string;
    promise: Promise<boolean>;
    outcome: Promise<ModelProfile[] | undefined>;
  } | undefined>(undefined);

  /**
   * Write the token into the credits provider and read the gateway's models.
   *
   * The provider write is what makes the retry go through the API with the new
   * token; the listing is the request that failed. Resolves false when either
   * step failed, so the caller keeps the original failure visible.
   */
  const syncCreditsModel = useCallback((session: UserSession, onError?: (reason: unknown) => void): Promise<boolean> => {
    const token = session.accessToken;
    if (creditsSync.current?.token === token) {
      const existing = creditsSync.current;
      // A caller that arrived while this write is in flight still needs its
      // rejection; the promise alone only reports the boolean result.
      if (onError) void existing.outcome.catch(onError);
      return existing.promise;
    }
    // Provider writes run one at a time. Deduping by token alone would let a
    // rotation start a second update while the first is still in flight, and
    // the older request could finish last, leaving the provider with the token
    // the run no longer holds.
    const previous = creditsSync.current?.promise ?? Promise.resolve(false);
    const outcome = previous
      .catch(() => false)
      .then(() => ensureCreditsModel(client, session));
    const entry: { token: string; promise: Promise<boolean>; outcome: Promise<ModelProfile[] | undefined> } = {
      token,
      promise: Promise.resolve(false),
      outcome,
    };
    const promise = outcome
      .then((next) => {
        creditsModelToken.current = token;
        if (next) setModels(next);
        return true;
      })
      .catch((reason: unknown) => {
        // Leave the token unset so the next send or effect can try again.
        if (creditsSync.current === entry) creditsSync.current = undefined;
        onError?.(reason);
        return false;
      });
    entry.promise = promise;
    creditsSync.current = entry;
    return promise;
  }, [client]);

  /**
   * Turn a token the account gateway refused into a renewed session and a
   * provider write.
   *
   * The shared session store matches the rejected token before refreshing, so
   * two entry points that saw the same rejection produce one refresh rather
   * than replaying a single-use refresh token twice. A refused refresh means
   * only signing in again can recover, so the stored session is dropped and the
   * sign-in page is offered.
   */
  const recoverRejectedCredential = useCallback(async (
    rejectedAccessToken: string,
  ): Promise<CredentialRecoveryOutcome> => {
    const current = accountSessionRef.current;
    if (!current) return "unavailable";
    const before = current.refreshToken;
    const result = await recoverRejectedCreditsCredential({
      current,
      rejectedAccessToken,
      ensureFreshSession: ensureFreshAccountSession,
      syncProvider: syncCreditsModel,
    });
    if (result.outcome === "denied") {
      clearSession();
      // The sign-in page is a full document load, so carry the reason there
      // instead of relying on an in-memory toast the reload would discard.
      markSessionExpiredForLogin();
      setAccountSession(undefined);
      window.location.assign("/login");
    } else if (result.session && accountSessionRef.current?.refreshToken === before) {
      if (result.outcome === "unavailable") {
        // The recovery already spent its one retry on this renewed token: the
        // provider write and gateway listing inside `syncProvider` failed. Mark
        // it as attempted before storing the session, otherwise the sync effect
        // re-runs on the new token and starts another forced refresh forever.
        recoveredCreditsTokens.current = new Set([...recoveredCreditsTokens.current, result.session.accessToken]);
        creditsModelToken.current = result.session.accessToken;
      }
      // A refresh that outlived a sign-out must not sign the user back in.
      setAccountSession(result.session);
    }
    return result.outcome;
  }, [syncCreditsModel]);

  const reportCredentialRecovery = useCallback((outcome: CredentialRecoveryOutcome) => {
    if (outcome === "refreshed") pushToast("info", t("account.sessionRefreshed"));
    else if (outcome === "denied") pushToast("error", t("error.request"), t("account.sessionExpired"));
  }, [pushToast, t]);

  /** The 设置 › 模型 refresh entry point: the list is retried by
   *  `ProviderModelSettings`, so a refresh success needs no toast of its own. */
  const recoverRejectedCredentialForModels = useCallback(async (): Promise<CredentialRecoveryOutcome> => {
    const rejectedAccessToken = accountSessionRef.current?.accessToken;
    if (!rejectedAccessToken) return "unavailable";
    const outcome = await recoverRejectedCredential(rejectedAccessToken);
    if (outcome === "denied") reportCredentialRecovery(outcome);
    return outcome;
  }, [recoverRejectedCredential, reportCredentialRecovery]);

  useEffect(() => {
    if (!startupLoaded || !accountSession) return;
    const rejectedToken = accountSession.accessToken;
    if (creditsModelToken.current === rejectedToken) return;
    let cancelled = false;
    // Route this write through the same queue as every other provider write, so
    // a session rotation cannot let an older update finish last and reinstall
    // the previous token. The error is still surfaced for gateway-401 recovery.
    void syncCreditsModel(accountSession, (reason) => {
      if (cancelled || !isGatewayCredentialRejected(reason)) return;
      if (recoveredCreditsTokens.current.has(rejectedToken)) return;
      recoveredCreditsTokens.current = new Set([...recoveredCreditsTokens.current, rejectedToken]);
      void recoverRejectedCredential(rejectedToken)
        .then((outcome) => {
          if (!cancelled) reportCredentialRecovery(outcome);
        })
        .catch(() => undefined);
    });
    return () => {
      cancelled = true;
    };
  }, [accountSession, recoverRejectedCredential, reportCredentialRecovery, startupLoaded, syncCreditsModel]);

  useEffect(() => {
    void client.searchWorkbench().then((response) => setWorkbenchIndex(response.results)).catch((reason: Error) => setError(reason));
    void client.listSpecialists().then(setSpecialists).catch((reason: Error) => setError(reason));
    void client.listPermissionGrants().then(setPermissionGrants).catch((reason: Error) => setError(reason));
  }, [client]);

  useEffect(() => {
    if (!globalSearchOpen) return;
    const requestId = ++globalSearchRequestId.current;
    setGlobalSearchLoading(true);
    setGlobalSearchResults([]);
    setGlobalSearchHasMore(false);
    setGlobalSearchTotal(0);
    const timeoutId = window.setTimeout(() => {
      void client.searchWorkbench(globalSearchQuery).then((response) => {
        if (globalSearchRequestId.current !== requestId) return;
        setGlobalSearchResults(response.results);
        setGlobalSearchHasMore(response.hasMore);
        setGlobalSearchTotal(response.total);
        setGlobalSearchLoading(false);
      }).catch((reason: Error) => {
        if (globalSearchRequestId.current !== requestId) return;
        setGlobalSearchLoading(false);
        setError(reason);
      });
    }, globalSearchQuery.trim() ? GLOBAL_SEARCH_DEBOUNCE_MS : 0);
    return () => {
      window.clearTimeout(timeoutId);
      if (globalSearchRequestId.current === requestId) globalSearchRequestId.current += 1;
    };
  }, [client, globalSearchOpen, globalSearchQuery]);

  useEffect(() => {
    let cancelled = false;
    if (!activeProjectId) {
      setSessions([]);
      setResearchPackageImportAllowed(false);
      setArtifacts([]);
      setArtifactOutputs([]);
      setArtifactSessions([]);
      setArtifactSessionCatalogProjectId(undefined);
      setActiveSessionId(undefined);
      setProjectSettings(undefined);
      // Only settled once the Project list has resolved (and stayed empty).
      // Marking it loaded at mount would ungate the URL sync with a stale
      // empty Session list, splitting cold-start normalization into a
      // session-less replace followed by a phantom push.
      setSessionsLoaded(projectsLoaded);
      return () => { cancelled = true; };
    }
    setSessionsLoaded(false);
    setResearchPackageImportAllowed(false);
    setArtifacts([]);
    setArtifactOutputs([]);
    setArtifactSessions([]);
    setArtifactSessionCatalogProjectId(undefined);
    void Promise.all([
      client.listSessions(activeProjectId, sessionListState),
      client.listSessions(activeProjectId, "all"),
      client.getProjectSettings(activeProjectId),
    ]).then(async ([items, allSessions, settings]) => {
      if (cancelled) return;
      setSessions(items);
      setArtifactSessions(allSessions);
      setArtifactSessionCatalogProjectId(activeProjectId);
      setProjectSettings(settings);
      // A Session named by the URL wins over the "first item" default, but
      // only once the list of the Project it was paired with has loaded.
      const pending = pendingSelectionRef.current;
      const pendingApplies = Boolean(pending && (!pending.projectId || pending.projectId === activeProjectId));
      const pendingSessionId = pendingApplies && pending?.sessionId && items.some((item) => item.id === pending.sessionId) ? pending.sessionId : undefined;
      if (pendingApplies) pendingSelectionRef.current = null;
      const nextSessionId = items.some((item) => item.id === activeSessionIdRef.current) ? activeSessionIdRef.current : pendingSessionId ?? items[0]?.id;
      setActiveSessionId(nextSessionId);
      // Session-scoped settings named by the URL open against this fresh list;
      // a target that is not in it degrades to "dialog closed".
      const pendingSettings = pendingSettingsRef.current;
      if (pendingSettings?.kind === "session") {
        pendingSettingsRef.current = null;
        const target = findResourceTarget("session", pendingSettings.id ?? nextSessionId ?? "", [], items);
        if (target) void openScopedSettings(target);
      }
      // Filtering may keep the same active Session, so its effect will not rerun.
      const scopedArtifacts = nextSessionId ? await client.listArtifacts(nextSessionId) : [];
      if (!cancelled && activeSessionIdRef.current === nextSessionId) setArtifacts(scopedArtifacts);
    }).catch((reason: Error) => {
      if (!cancelled) setError(reason);
    }).finally(() => {
      if (!cancelled) setSessionsLoaded(true);
    });
    return () => { cancelled = true; };
  }, [activeProjectId, client, projectsLoaded, sessionListState]);

  function receiveConfigurationRequests(items: Array<ConnectorConfigurationRequest | ConfigurationRequestView>) {
    setConnectorConfigurationRequests(items.filter((item): item is ConnectorConfigurationRequest => !isConfigurationRequestView(item)));
    setConfigurationRequests(current => mergeConfigurationRequests(current.filter(item => item.sessionId === activeSessionIdRef.current), items.filter(isConfigurationRequestView)));

  }
  function receiveConfigurationRequest(request: ConfigurationRequestView) {
    if (!shouldApplySessionScopedUpdate(request.sessionId, activeSessionIdRef.current)) return;
    setConfigurationRequests((items) => {
      const previous = items.find((item) => item.id === request.id);
      if (previous && (previous.revision > request.revision || (previous.revision === request.revision && previous.stateVersion > request.stateVersion))) return items;
      return [request, ...items.filter((item) => item.id !== request.id)];
    });
    if (request.state === "applied" || request.state === "dismissed") void refreshSession(request.sessionId).catch(() => undefined);
    if (request.state === "applied" && ["mcp.metadata", "mcp.timeout", "mcp.remove_header", "mcp.remove_env", "mcp.header_credential", "mcp.availability", "mcp.delete"].includes(request.capabilityId)) void client.listConnectors().then(setConnectors).catch(() => undefined);
    if (request.state === "applied" && (request.capabilityId.startsWith("model.") || ["provider.connection", "provider.credential", "provider.remove_credential"].includes(request.capabilityId))) {
      void Promise.all([client.listModels(), client.listProviders(), client.getGlobalSettings()]).then(([modelItems, registry, settings]) => {
        setModels(modelItems);
        setModelProviders(registry.providers);
        setGlobalSettings(settings);
      }).catch(() => undefined);
    }
  }
  const pendingAutoConfigurationIds = [...connectorConfigurationRequests
    .filter((request) => request.sessionId === activeSessionId && request.state === "awaiting_confirmation" && request.autoApplyAt)
    .map((request) => request.id), ...configurationRequests.filter((request) => request.sessionId === activeSessionId
      && shouldPollConfigurationRequest(request)).map((request) => request.id)].join(",");
  useEffect(() => {
    if (!activeSessionId || !pendingAutoConfigurationIds) return;
    let cancelled = false;
    let busy = false;
    const automaticIds = new Set(configurationRequests.filter((request) => request.sessionId === activeSessionId
      && request.state === "awaiting_confirmation" && request.autoApplyAt).map((request) => request.id));
    const poll = async () => {
      if (busy) return;
      busy = true;
      try {
        const { items } = await client.listConfigurationRequests(activeSessionId);
        if (cancelled || !shouldApplySessionScopedUpdate(activeSessionId, activeSessionIdRef.current)) return;
        receiveConfigurationRequests(items);
        const watched = new Set(pendingAutoConfigurationIds.split(","));
        if (items.some((item) => (!isConfigurationRequestView(item) && watched.has(item.id) && item.state !== "awaiting_confirmation")
          || (isConfigurationRequestView(item) && automaticIds.has(item.id) && (item.state !== "awaiting_confirmation" || !item.autoApplyAt)))) {
          await refreshSession(activeSessionId);
        }
      } catch { /* The next poll or normal Session refresh will reconcile the card. */ }
      finally { busy = false; }
    };
    const timer = setInterval(() => { void poll(); }, 2_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [activeSessionId, client, pendingAutoConfigurationIds]);

  async function refreshSession(sessionId = activeSessionId): Promise<void> {
    if (!sessionId) {
      setSession(undefined);
      setResearchPackageImportAllowed(false);
      setFiles([]);
      setArtifacts([]);
      setPermissionEpoch(undefined);
      setPermissionRequests([]);
      setConnectorConfigurationRequests([]);
      setConfigurationRequests([]);
      setSessionUsage(undefined);
      setSessionRuns([]);
      setArtifactOutputs([]);
      setExecutionRuns([]);
      setDerivations([]);
      setPromptManifests([]);
      setArtifactReviews([]);
      setReviewerAuditTasks([]);
      setPlans([]);
      setSubagents([]);
      setRemoteJobs([]);
      setMcpInvocations([]);
      setClaims([]);
      setEvidenceLinks([]);

      setPendingAnnotations([]);
      return;
    }
    const refreshRunSnapshot = sessionRunSnapshots.current.get(sessionId);
    const refreshSummaryRevision = latestSessionSummaries.current.get(sessionId)?.revision ?? 0;
    const [detail, workspaceFiles, epoch, permissionRequestItems, permissionGrantItems, usageSummary, sessionRunItems, executionRunItems, artifactDerivations, manifests, artifactReviewRuns, reviewerTasks, invocations, claimItems, linkItems, subagentItems, remoteJobItems, artifactOutputItems, connectorConfigurationResult, researchPackageImportEligibility, sessionArtifacts] = await Promise.all([
      client.getSession(sessionId),
      client.listFiles(sessionId),
      client.getPermissionEpoch(sessionId),
      client.listPermissionRequests(sessionId),
      client.listPermissionGrants(),
      client.getSessionUsage(sessionId),
      client.listRuns(sessionId),
      client.listExecutionRuns(sessionId),
      client.listArtifactDerivations(sessionId),
      client.listPromptManifests(sessionId),
      client.listArtifactReviews(sessionId),
      client.listReviewerAuditTasks(sessionId),
      client.listMcpInvocations(sessionId),
      client.listClaims(sessionId),
      client.listEvidenceLinks(sessionId),
      client.listSubagents(sessionId),
      client.listRemoteJobs(sessionId),
      client.listArtifactOutputs(sessionId),
      client.listConfigurationRequests(sessionId),
      client.canImportResearchPackage(sessionId).catch(() => ({ canImport: false })),
      client.listArtifacts(sessionId),
    ]);
    const activeRun = selectSessionMainReplayRun(sessionRunItems.filter((run) => isActiveRunStatus(run.status)));
    const replayEvents = activeRun ? await client.listRunEvents(sessionId, activeRun.id) : [];
    // The Idea Tree card refreshes on `idea_research.created`, but a client that
    // attaches after the research exists receives that event only in this replay,
    // and the live subscription starts *after* the last replayed sequence, so the
    // card would never hear it. Arm the card from the replay (and from an active
    // run), so a research started here or by another client is drawn instead of
    // waiting for a re-read window that was anchored at the card's mount.
    announceAttachedRun(sessionId, replayEvents, activeRun);
    const terminalRuns = sessionRunItems.filter((run) => isTerminalRunStatus(run.status));
    const terminalEvents = await Promise.all(terminalRuns.map(async (run) => {
      try {
        return [run.id, await client.listRunEvents(sessionId, run.id)] as const;
      } catch {
        return [run.id, []] as const; // legacy runs recorded before event persistence
      }
    }));
    const subagentsByRun = subagentsByRootRun(sessionRunItems, subagentItems);
    if (activeRun) {
      // A wake turn reopens a child inside a later run than the one that
      // created it. That run's replay names the child, so its lane and catalog
      // snapshot are read for this run as well; otherwise the card would show
      // the child starting for as long as the turn lasts.
      const known = new Set((subagentsByRun.get(activeRun.id) ?? []).map((subagent) => subagent.id));
      const reopened = new Set(replayEvents.flatMap((record) => record.event.type === "subagent.updated" ? [record.event.subagent.id] : []));
      const extra = subagentItems.filter((subagent) => reopened.has(subagent.id) && !known.has(subagent.id));
      if (extra.length) subagentsByRun.set(activeRun.id, [...(subagentsByRun.get(activeRun.id) ?? []), ...extra]);
    }
    const childStreamEvents = await Promise.all([...subagentsByRun].flatMap(([runId, runSubagents]) =>
      runSubagents.map(async (subagent) => {
        try {
          const records = await client.listRunStreamEvents(sessionId, runId, `subagent-${subagent.id}`);
          return [runId, records] as const;
        } catch {
          return [runId, []] as const; // subagents recorded before child streams existed
        }
      })));
    const eventsByRun = Object.fromEntries(terminalEvents);
    const childEventsByRun: Record<string, SessionRunEvent[]> = {};
    for (const [runId, records] of childStreamEvents) {
      childEventsByRun[runId] = [...(childEventsByRun[runId] ?? []), ...records];
    }
    // A run event or a newer refresh may have completed while replay/artifacts
    // were loading. Never restore its old running state or resume that old run.
    if (sessionRunSnapshots.current.get(sessionId) !== refreshRunSnapshot) return refreshSession(sessionId);
    syncSessionRunActivity(sessionId, sessionRunItems);
    if (!shouldApplySessionScopedUpdate(sessionId, activeSessionIdRef.current)) return;
    const refreshedDetail = mergeRefreshedSessionDetail(
      detail,
      refreshSummaryRevision,
      latestSessionSummaries.current.get(sessionId),
    );
    latestSessionSummaries.current.set(sessionId, {
      revision: latestSessionSummaries.current.get(sessionId)?.revision ?? 0,
      summary: sessionSummaryFrom(refreshedDetail),
    });
    setSession(refreshedDetail);
    setResearchPackageImportAllowed(researchPackageImportEligibility.canImport);
    setFiles(workspaceFiles);
    setArtifacts(sessionArtifacts);
    setPermissionEpoch(epoch);
    setPermissionRequests(permissionRequestItems);
    receiveConfigurationRequests(connectorConfigurationResult.items);
    setPermissionGrants(permissionGrantItems);
    setSessionUsage(usageSummary);
    setExecutionRuns(executionRunItems);
    setSessionRuns(sessionRunItems);
    setArtifactOutputs(artifactOutputItems);
    setDerivations(artifactDerivations);
    setPromptManifests(manifests);
    setArtifactReviews(artifactReviewRuns);
    setReviewerAuditTasks(reviewerTasks);
    setPlans([
      ...terminalEvents.flatMap(([, events]) => collectLatestRunPlans(events)),
      ...collectLatestRunPlans(replayEvents),
    ]);
    setSubagents(subagentItems);
    setRemoteJobs(remoteJobItems);
    setMcpInvocations(invocations);
    setClaims(claimItems);
    setEvidenceLinks(linkItems);

    const liveTimeline = runTimelinesRef.current[sessionId];
    setReplayTimelines((current) => {
      const hydrated = hydrateTerminalRunTimelines(current[sessionId] ?? {}, terminalRuns, eventsByRun, liveTimeline);
      for (const [runId, timeline] of Object.entries(hydrated)) {
        hydrated[runId] = hydrateTimelineSubagents(
          timeline,
          childEventsByRun[runId] ?? [],
          subagentsByRun.get(runId) ?? [],
        );
      }
      return { ...current, [sessionId]: hydrated };
    });
    const changedPathsByRun: Record<string, string[]> = {};
    for (const [runId, events] of terminalEvents) {
      changedPathsByRun[runId] = collectRunChangedPaths(events.map((record) => record.event));
    }
    if (activeRun) changedPathsByRun[activeRun.id] = collectRunChangedPaths(replayEvents.map((record) => record.event));
    setRunChangedPaths((current) => ({ ...current, [sessionId]: changedPathsByRun }));
    if (activeRun) {
      setRunTimelines((current) => {
        const hydrated = hydrateSessionRunTimeline(current, sessionId, activeRun, replayEvents);
        const timeline = hydrated[sessionId];
        if (!timeline) return hydrated;
        return {
          ...hydrated,
          [sessionId]: hydrateTimelineSubagents(
            timeline,
            childEventsByRun[activeRun.id] ?? [],
            subagentsByRun.get(activeRun.id) ?? [],
          ),
        };
      });
      if (sessionActivity.current.streamCount(sessionId) === 0) {
        resumeSessionRun(sessionId, refreshedDetail.title, activeRun, replayEvents.at(-1)?.sequence ?? 0);
      }
    } else {
      // A finished run renders in place through its terminal block; keep the
      // trailing live buffer from showing the same steps twice.
      setRunTimelines((current) => clearSessionTimeline(current, sessionId));
      setTimelineMessageIds((current) => forgetSession(current, sessionId));
    }
  }

  async function refreshArtifactOutputs(sessionId: string): Promise<void> {
    const outputs = await client.listArtifactOutputs(sessionId);
    if (shouldApplySessionScopedUpdate(sessionId, activeSessionIdRef.current)) setArtifactOutputs(outputs);
  }

  // Reviewer tasks persist independently from Agent runs. Poll only their
  // small state until terminal, so background audits never block the chat.
  useEffect(() => {
    const sessionId = session?.id;
    if (!sessionId || (!reviewerCheckpointRunning && !reviewerAuditPending && !reviewerTaskDiscoveryPending)) return;
    let active = true;
    let discoveryMisses = 0;
    const refreshReviewerCheckpoint = () => {
      void Promise.all([client.getSession(sessionId), client.listArtifactReviews(sessionId), client.listReviewerAuditTasks(sessionId)])
        .then(([detail, reviews, tasks]) => {
          if (!active || !shouldApplySessionScopedUpdate(sessionId, activeSessionIdRef.current)) return;
          setSession((current) => current?.id === sessionId
            ? { ...current, messages: mergeReviewerCheckpointMessages(current.messages, detail.messages) }
            : current);
          setArtifactReviews(reviews);
          setReviewerAuditTasks(tasks);
          if (reviewerTaskDiscoveryVersionIds.length) {
            const taskWasScheduled = hasAutomaticReviewerTaskForArtifactVersions(tasks, reviewerTaskDiscoveryVersionIds);
            discoveryMisses = taskWasScheduled ? 0 : discoveryMisses + 1;
            // Registration is intentionally asynchronous. After a few short
            // polls, leave any actual queued/running task to the normal poll;
            // otherwise stop watching a non-reviewable Artifact.
            if (taskWasScheduled || discoveryMisses >= 5) {
              setReviewerTaskDiscoveryVersions((current) => {
                if (!current[sessionId]) return current;
                const next = { ...current };
                delete next[sessionId];
                return next;
              });
            }
          }
        })
        .catch(() => undefined);
    };
    refreshReviewerCheckpoint();
    const timer = window.setInterval(refreshReviewerCheckpoint, 2_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [client, reviewerAuditPending, reviewerCheckpointRunning, reviewerTaskDiscoveryPending, reviewerTaskDiscoveryVersionIds, session?.id]);

  useEffect(() => {
    const visibleSessionId = activeSessionId;
    if (branchReturnTarget.current && branchReturnTarget.current.sessionId !== visibleSessionId) branchReturnTarget.current = undefined;
    setResearchPackageImportAllowed(false);
    setFiles([]);
    setArtifacts([]);
    // The timeline is not reset here: switching Sessions only changes which
    // buffer is rendered, so a run left streaming in the background still has
    // its steps on screen when the user returns to it.
    setIsFollowingOutput(branchReturnTarget.current?.sessionId !== visibleSessionId);
    setWorkspaceDocument(undefined);
    setWorkspaceTable(undefined);
    setWorkspacePreview(undefined);
    workspaceOpenController.current?.abort();
    void refreshSession(visibleSessionId).catch((reason: Error) => {
      if (shouldApplySessionScopedUpdate(visibleSessionId, activeSessionIdRef.current)) setError(reason);
    });
  }, [activeSessionId, client]);

  // Resolve the latest report artifact version's chip references so [evidence1]/
  // [artifact1] tokens in RunTimeline report messages render as clickable chips.
  // Re-runs when files change (a new report lands) or the active session does.
  useEffect(() => {
    if (!activeSessionId) { setReportReferences(undefined); return; }
    let active = true;
    void (async () => {
      const reportFile = previewMarkdownFile(files);
      if (!reportFile) { if (active) setReportReferences(undefined); return; }
      try {
        const artifacts = await client.listArtifacts(activeSessionId);
        // Match on originMeta.declaredPath (the file path LLM passed to
        // declare_artifact) rather than logicalName (which carries the LLM-chosen
        // display name, e.g. a Chinese title — never equals a filename). Falls
        // back to logicalName for old artifacts lacking originMeta.
        const artifact = artifacts.find((item) => item.originMeta?.declaredPath === reportFile.path
          || item.logicalName === reportFile.path);
        if (!artifact) { if (active) setReportReferences(undefined); return; }
        const versions = await client.listArtifactVersions(activeSessionId, artifact.id);
        const latest = [...versions].sort((left, right) => right.version - left.version)[0];
        if (active && latest?.references?.length) setReportReferences(latest.references);
        else if (active) setReportReferences(undefined);
      } catch {
        if (active) setReportReferences(undefined);
      }
    })();
    return () => { active = false; };
  }, [activeSessionId, client, files]);

  useEffect(() => {
    if (!workspaceDocument) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setWorkspaceDocument(undefined);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [workspaceDocument]);

  useEffect(() => {
    if (!isFollowingOutput || branchReturnTarget.current) return;
    const messageContainer = messagesViewport.current;
    messageContainer?.scrollTo({ top: messageContainer.scrollHeight });
  }, [artifactReviews, downloadCandidates, downloadJobs, downloadPlans, files, isFollowingOutput, replayTimelines, runTimeline, session?.messages]);

  useEffect(() => {
    const target = branchReturnTarget.current;
    if (!target || session?.id !== target.sessionId || activeSessionId !== target.sessionId || !replayTimelines[target.sessionId]) return;
    const anchor = document.getElementById(messageAnchorId(target.messageId));
    if (!anchor) return;
    const frame = requestAnimationFrame(() => {
      setIsFollowingOutput(false);
      anchor.scrollIntoView({ block: "center" });
      anchor.focus({ preventScroll: true });
      branchReturnTarget.current = undefined;
    });
    return () => cancelAnimationFrame(frame);
  }, [activeSessionId, replayTimelines, session]);

  useEffect(() => {
    const textarea = composerTextarea.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    // Only grow to the content here; the cap lives in CSS
    // (`max-height: min(200px, 20vh)`, lower while running) so window
    // resizes and the running-compact state apply without re-running this.
    textarea.style.height = `${textarea.scrollHeight}px`;
  }, [message]);

  // Open a report chip's referenced graph node. Evidence chips open a dedicated
  // detail modal (evidence content + the Paper it was extracted from); artifact
  // chips open the ArtifactModal directly (so an [artifact1] chip shows the
  // figure/data itself); sourcefile chips do the same — user-uploaded files
  // show up in the artifacts list with origin=user_upload, so a [sourcefile1]
  // chip resolves to that ArtifactModal just like clicking data.csv from the
  // right rail. dbrecord chips skip all of the above (no dedicated modal) and
  // fall through to the graph explorer like ``session``/``skill`` would if they
  // had a label. The final fallthrough opens the full-screen graph explorer
  // for any future kind that has a graph label but no dedicated modal.
  async function handleChipClick(reference: ComposerReference): Promise<void> {
    // Evidence chips open a dedicated detail modal (evidence content + the
    // Paper it was extracted from), not the workspace memory panel.
    if (reference.kind === "evidence") {
      setEvidenceDetailId(reference.id);
      return;
    }
    // Artifact chips open the figure/data itself: the chip carries the
    // artifact_id (UUID), so reverse-resolve it to the logicalName the
    // ArtifactModal opens by. The chip may also carry a ``version`` (the one
    // its claim cited) — pin the modal to that version instead of the latest.
    // Falls back to the memory panel if not found.
    if (reference.kind === "artifact") {
      try {
        const hit = artifacts.find((item) => item.id === reference.id)
          ?? (activeProjectId
            ? (await client.listProjectArtifacts(activeProjectId)).find((item) => item.id === reference.id)
            : undefined);
        if (hit) {
          setArtifactModalVersion(reference.version);
          // Pin the graph reads to this artifact's own Session (the artifact
          // list is project-scoped — see openArtifact for the same note).
          setArtifactModalSessionId(hit.createdInSessionId || undefined);
          setArtifactModalName(hit.name);
          return;
        }
        console.warn("[chip] artifact chip did not resolve: id=", reference.id);
      } catch (error) {
        console.warn("[chip] artifact chip listArtifacts failed: id=", reference.id,
          "activeSessionId=", activeSessionId, "error=", error);
        // fall through to the memory-panel path below.
      }
    }
    // Source-file chips open the same ArtifactModal the right-rail artifacts
    // card uses for user-uploaded files: clicking [sourcefile1] should land
    // on data.csv's preview, not jump to a graph canvas. The chip's id is
    // the graph SourceFile node id (``source_file:session:<sid>:<filename>``)
    // — its trailing segment is the basename the ArtifactModal opens by.
    // Reverse-resolve from the cached artifacts list (the workspace already
    // polled it) so the click is synchronous and the right Session is pinned.
    if (reference.kind === "sourcefile") {
      const baseName = reference.id.includes(":")
        ? reference.id.slice(reference.id.lastIndexOf(":") + 1)
        : reference.id;
      const hit = artifacts.find((item) => item.logicalName === baseName);
      if (hit) {
        setArtifactModalVersion(reference.version);
        setArtifactModalSessionId(hit.createdInSessionId || undefined);
        setArtifactModalName(hit.logicalName);
        return;
      }
      console.warn("[chip] sourcefile chip did not resolve: id=", reference.id);
      // fall through to the memory-panel path below.
    }
    const label = KIND_TO_LABEL[reference.kind];
    if (!label) return; // session/skill chips have no graph node label.
    setPendingMemoryNode({ label, id: reference.id });
    // Open the full-screen explorer and close the artifact modal so the chip
    // jump lands on a graph canvas focused on the node, not on the inline card
    // (which has no chip wiring). The explorer reads `pendingMemoryNode` as
    // its `initialNodeId` and reacts to changes while open, so re-selecting
    // a different node from a chained modal still focuses the new one.
    setMemoryExplorerOpen(true);
    setArtifactModalName(undefined);
    setArtifactModalSessionId(undefined);
  }

  function handleMessagesScroll(): void {
    const messageContainer = messagesViewport.current;
    if (!messageContainer) return;
    const distanceFromBottom = messageContainer.scrollHeight - messageContainer.scrollTop - messageContainer.clientHeight;
    const shouldFollow = distanceFromBottom < 96;
    setIsFollowingOutput((current) => current === shouldFollow ? current : shouldFollow);
  }

  function scrollToLatest(): void {
    setIsFollowingOutput(true);
    const messageContainer = messagesViewport.current;
    messageContainer?.scrollTo({ behavior: "smooth", top: messageContainer.scrollHeight });
  }

  function syncSessionSummary(updated: Session): void {
    const summary = sessionSummaryFrom(updated);
    const previousRevision = latestSessionSummaries.current.get(summary.id)?.revision ?? 0;
    latestSessionSummaries.current.set(summary.id, {
      revision: previousRevision + 1,
      summary,
    });
    setSessions((current) => current.map((item) => item.id === summary.id ? summary : item));
    if (summary.projectId === activeProjectIdRef.current) {
      setArtifactSessions((current) => upsertArtifactSession(current, summary));
    }
    setSession((current) => current?.id === summary.id ? mergeSessionDetailWithSummary(current, summary) : current);
  }

  async function createProject(name: string, description: string, settingsOverrides: RuntimeSettingsOverrides): Promise<void> {
    try {
      const { firstSession, project } = await client.createProject({ name, ...(description ? { description } : {}), settingsOverrides });
      setProjects((current) => [...current, project]);
      setSessionListState("active");
      setSessions([firstSession]);
      setArtifactSessions([firstSession]);
      setArtifactSessionCatalogProjectId(project.id);
      setArtifacts([]);
      setArtifactOutputs([]);
      setActiveProjectId(project.id);
      setActiveSessionId(firstSession.id);
      focusComposerSessionId.current = firstSession.id;
      setWorkspaceView("session");
      setProjectCreationOpen(false);
      setProjectsExpanded(false);
      setSessionsExpanded(true);
      pushToast("success", t("app.projectCreated"), project.name);
    } catch (reason) {
      setError(reason instanceof Error ? reason : t("error.createProject"));
    }
  }

  async function createSession(initialMessage?: string): Promise<void> {
    if (!activeProjectId) {
      setError(t("error.selectProject"));
      return;
    }
    const projectId = activeProjectId;
    await runSessionCreationOnce({
      create: () => client.createSession(projectId, buildCreateSessionRequest("")),
      fallbackError: t("error.createSession"),
      isInFlight: () => sessionCreationInFlight.current,
      onCreated: (created) => {
        if (activeProjectIdRef.current !== projectId) {
          pushToast("success", t("app.sessionCreated"), sessionTitle(created, [...artifactSessions, created]));
          return;
        }
        setSessions((current) => sessionListState === "archived" ? [created] : [created, ...current]);
        setArtifactSessions((current) => upsertArtifactSession(current, created));
        if (sessionListState === "archived") setSessionListState("active");
        setActiveSessionId(created.id);
        focusComposerSessionId.current = created.id;
        setWorkspaceView("session");
        if (initialMessage !== undefined) {
          setMessage(initialMessage);
          setComposerReferences([]);
        }
        pushToast("success", t("app.sessionCreated"), sessionTitle(created, [...artifactSessions, created]));
      },
      onError: setError,
      setInFlight: (value) => { sessionCreationInFlight.current = value; },
      setPending: setSessionCreationPending,
    });
  }

  function startSkillCreationFromSettings(): void {
    cancelSystemSettings();
    void createSession("/skill-creator ");
  }

  function distillCurrentSessionFromSettings(): void {
    if (!activeSessionId) return;
    cancelSystemSettings();
    setWorkspaceView("session");
    setMessage("/distill-session ");
    setComposerReferences([]);
    requestAnimationFrame(() => composerTextarea.current?.focus());
  }

  function openSkillSourceSession(sessionId: string): void {
    cancelSystemSettings();
    void openSessionFromUsage(sessionId);
  }

  function openGeneratedSkillDraftExplorer(skillId?: string): void {
    setSkillWorkspaceLaunch({
      requestId: ++skillWorkspaceLaunchRevision.current,
      ...(skillId ? { skillId } : {}),
    });
    openSystemSettings("skills");
  }

  function beginInlineRename(target: ResourceTarget, location: InlineRenameTarget["location"]): void {
    if (renameSavesInFlight.current.has(resourceTargetKey(target))) return;
    setRenameDraft(target.label);
    setRenameTarget({ ...target, location, revision: ++renameRevision.current });
  }

  async function commitInlineRename(target: InlineRenameTarget, draft: string): Promise<void> {
    const name = normalizedInlineRename(draft, target.label);
    if (!name) {
      setRenameTarget((current) => current?.revision === target.revision ? undefined : current);
      return;
    }

    const key = resourceTargetKey(target);
    if (renameSavesInFlight.current.has(key)) return;
    renameSavesInFlight.current.add(key);
    setRenameSavingKeys((current) => new Set(current).add(key));
    let saved = false;
    try {
      if (target.kind === "project") {
        const updated = await client.updateProject(target.id, { name });
        setProjects((current) => current.map((project) => project.id === updated.id ? updated : project));
      } else {
        const updated = await client.updateSession(target.id, { title: name });
        syncSessionSummary(updated);
      }
      saved = true;
      setError(undefined);
      pushToast("success", target.kind === "project" ? t("app.projectRenamed") : t("app.sessionRenamed"), name);
    } catch (reason) {
      setError(reason instanceof Error ? reason : target.kind === "project" ? t("error.renameProject") : t("error.renameSession"));
    } finally {
      renameSavesInFlight.current.delete(key);
      setRenameSavingKeys((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
      if (saved) {
        setRenameTarget((current) => current?.revision === target.revision ? undefined : current);
      }
    }
  }

  async function createProxyServer(input: CreateProxyServerRequest): Promise<void> {
    const now = new Date().toISOString();
    setProxySettingsEdit(current => {
      const base = current ?? proxySettings!;
      const server = { ...input, id: `draft-${crypto.randomUUID()}`, createdAt: now, updatedAt: now, hasUrl: Boolean(input.url) };
      return { ...base, defaultPolicy: `proxy:${server.id}`, servers: [...base.servers, server] };
    });
  }

  async function updateProxyServer(serverId: string, input: UpdateProxyServerRequest): Promise<void> {
    setProxySettingsEdit(current => {
      const base = current ?? proxySettings!;
      return { ...base, servers: base.servers.map(server => server.id === serverId ? stagedProxyServer(server, input) : server) };
    });
  }

  async function deleteProxyServer(server: ProxyServer): Promise<void> {
    if (!window.confirm(t("proxy.server.deleteConfirm", { name: server.name }))) return;
    // Repoint every reference while staging the deletion (see
    // stageProxyDeletion): the server rejects deleting a referenced entry,
    // and saveProxyDraft commits the default policy, new entries and the
    // Web/MCP writes before deleting removed ones.
    const staged = stageProxyDeletion(`proxy:${server.id}`, {
      proxyDraft: proxySettingsEdit,
      fallbackProxySettings: proxySettings!,
      mcpPolicies: mcpProxyPoliciesEdit ?? mcpProxyPolicies,
      webDraft: webSettingsEdit,
      persistedWebProxyPolicy: webSettings?.proxyPolicy,
      createWebDraft: () => createWebSettingsDraft(webSettings!),
      sandboxSettings: sandboxNetworkSettings,
      models,
      providers: modelProviders,
    });
    setProxySettingsEdit(staged.proxyDraft);
    setMcpProxyPoliciesEdit(staged.mcpPolicies as McpProxyPolicies);
    setWebSettingsEdit(staged.webDraft);
    if (staged.sandboxSettings !== undefined && staged.sandboxSettings !== sandboxNetworkSettings) {
      setSandboxNetworkSettingsEdit(staged.sandboxSettings);
    }
    setModels(staged.models as ModelProfile[]);
    setModelProviders(staged.providers as ModelProvider[]);
    setProxyDeletionReferences(current => ({
      models: [...(current?.models ?? []), ...(staged.repointedReferences.models as ModelProfile[])],
      providers: [...(current?.providers ?? []), ...(staged.repointedReferences.providers as ModelProvider[])],
    }));
  }

  async function updateDefaultProxyPolicy(defaultPolicy: Exclude<ProxyPolicy, "inherit">): Promise<void> {
    setProxySettingsEdit(current => ({ ...(current ?? proxySettings!), defaultPolicy }));
  }

  async function updateMcpProxyPolicy(serverId: string, policy: ProxyPolicy): Promise<void> {
    const policies = { ...(mcpProxyPoliciesEdit ?? mcpProxyPolicies), [serverId]: policy };
    if (policy === "inherit") delete policies[serverId];
    setMcpProxyPoliciesEdit(policies);
  }

  async function saveProxyDraft(): Promise<WebSettingsDraft | undefined> {
    let draft = proxySettingsEdit;
    let webDraft = webSettingsEdit;
    let policies = mcpProxyPoliciesEdit ?? mcpProxyPolicies;
    try {
      if (proxyFormEdit) {
        const { editingId, draft: form } = proxyFormEdit;
        if (!form.name.trim() || (form.kind === "custom_url" && !form.url.trim())) throw new Error(t("proxy.form.required"));
        const base = draft ?? proxySettings!;
        if (editingId) draft = { ...base, servers: base.servers.map(server => server.id === editingId ? stagedProxyServer(server, form) : server) };
        else {
          const id = `draft-${crypto.randomUUID()}`, now = new Date().toISOString();
          // Same kind gate as the submit path: a draft that moved away from
          // custom_url must not stage (and later POST) the typed URL.
          const staged = form.kind === "custom_url" ? { ...form } : { ...form, url: undefined };
          draft = { ...base, defaultPolicy: `proxy:${id}`, servers: [...base.servers, { ...staged, id, createdAt: now, updatedAt: now, hasUrl: form.kind === "custom_url" && Boolean(form.url) }] };
        }
        setProxySettingsEdit(draft); setProxyFormEdit(undefined); setProxyEditorRevision(value => value + 1);
      }
      if (draft) {
        for (const server of draft.servers) {
          if (!server.name.trim()) throw new Error(t("proxy.form.required"));
          if (server.kind === "custom_url") {
            let url: URL;
            try { url = new URL(server.url ?? ""); } catch { throw new Error(t("proxy.form.invalid")); }
            if (!["http:", "https:", "socks5:"].includes(url.protocol) || url.search || url.hash) throw new Error(t("proxy.form.invalid"));
          }
        }
        for (const server of [...draft.servers]) {
          if (server.id.startsWith("draft-")) {
            const saved = await client.createProxyServer(server);
            const remap = (policy: ProxyPolicy) => policy === `proxy:${server.id}` ? `proxy:${saved.id}` as const : policy;
            draft = { ...draft, defaultPolicy: remap(draft.defaultPolicy) as ProxySettingsDetails["defaultPolicy"], servers: draft.servers.map(item => item.id === server.id ? saved : item) };
            policies = Object.fromEntries(Object.entries(policies).map(([id, policy]) => [id, remap(policy)]));
            setProxySettingsEdit(draft); setMcpProxyPoliciesEdit(policies);
            if (webDraft) {
              webDraft = { ...webDraft, values: { ...webDraft.values, proxyPolicy: remap(webDraft.values.proxyPolicy) } };
              setWebSettingsEdit(webDraft);
            }
          } else {
            const previous = proxySettings?.servers.find(item => item.id === server.id);
            if (previous && (previous.name !== server.name || previous.kind !== server.kind || previous.url !== server.url)) {
              await client.updateProxyServer(server.id, { name: server.name, kind: server.kind, ...(server.url !== undefined ? { url: server.url } : {}) });
            }
          }
        }
        await client.updateProxySettings({ defaultPolicy: draft.defaultPolicy, ...(draft.noProxy !== undefined ? { noProxy: draft.noProxy } : {}) });
      }
      if (mcpProxyPoliciesEdit || draft) {
        setMcpProxyPolicies((await client.updateMcpProxyPolicies({ policies })).policies);
      }
      if (draft) {
        // Update Web references before deleting their former proxy entries.
        if (webDraft) {
          await saveWebSettings(webSettingsRequest(webDraft));
          webDraft = undefined;
          setWebSettingsEdit(undefined);
        }
        // Same ordering for the sandbox egress policy and any model/provider
        // proxy policy aimed at a deleted entry: resetting them only after the
        // deletions would leave the server rejecting the delete (partial save).
        if (sandboxNetworkSettingsEdit) await saveSandboxNetworkSettings(sandboxNetworkSettingsEdit);
        const survivingIds = new Set(draft.servers.map(item => item.id));
        const removedIds = new Set((proxySettings?.servers ?? [])
          .filter(server => !survivingIds.has(server.id))
          .map(server => `proxy:${server.id}`));
        if (removedIds.size || proxyDeletionReferences) {
          // updateModel requires the full live-model fields (the server validates
          // the whole profile), so the reset carries the model's stored values.
          // The reset list comes from the staging snapshot: the models/providers
          // state was already rewritten to inherit, so it can no longer match.
          for (const model of proxyDeletionReferences?.models ?? []) if (removedIds.has(model.proxyPolicy)) {
            await client.updateModel(model.id, {
              apiProtocol: model.apiProtocol,
              apiVariant: model.apiVariant,
              baseUrl: model.baseUrl,
              facts: model.facts ?? null,
              model: model.model,
              name: model.name,
              proxyPolicy: "inherit",
              thinkingEffort: model.thinkingEffort,
              thinkingMode: model.thinkingMode,
              vision: model.vision,
            });
          }
          for (const provider of proxyDeletionReferences?.providers ?? []) if (removedIds.has(provider.proxyPolicy)) {
            await client.updateProvider(provider.id, { proxyPolicy: "inherit" });
          }
        }
        // References are checked by the server; an in-use registry entry cannot be deleted.
        for (const server of proxySettings?.servers ?? []) if (!survivingIds.has(server.id)) await client.deleteProxyServer(server.id);
        setProxySettings(await client.getProxySettings());
      }
      setProxySettingsEdit(undefined); setMcpProxyPoliciesEdit(undefined); setProxyDeletionReferences(undefined);
      return webDraft;
    } catch (reason) {
      reportSystemSettingsError(reason instanceof Error ? reason : t("error.updateProxyDefault"));
      throw reason;
    }
  }

  function updateWebProxyPolicy(policy: ProxyPolicy): void {
    if (!webSettings) return;
    setWebSettingsEdit((current) => {
      const draft = current ?? createWebSettingsDraft(webSettings);
      return { ...draft, values: { ...draft.values, proxyPolicy: policy } };
    });
  }

  async function saveWebSettings(input: UpdateWebSettingsRequest): Promise<void> {
    reportSystemSettingsError();
    try {
      const saved = await client.updateWebSettings(input);
      setWebSettings(saved);
      pushToast("success", t("app.webSettingsUpdated"));
    } catch (reason) {
      reportSystemSettingsError(reason instanceof Error ? reason : t("error.saveWeb"));
      throw reason;
    }
  }

  async function saveMemoryGraphSettings(input: UpdateMemoryGraphSettingsRequest): Promise<void> {
    reportSystemSettingsError();
    try {
      const saved = await client.updateMemoryGraphSettings(input);
      setMemoryGraphSettings(saved);
      pushToast("success", t("app.memoryGraphSettingsUpdated"));
    } catch (reason) {
      reportSystemSettingsError(reason instanceof Error ? reason : t("error.saveMemoryGraph"));
      throw reason;
    }
  }

  async function saveIdeaTreeSettings(input: UpdateIdeaTreeSettingsRequest): Promise<void> {
    reportSystemSettingsError();
    try {
      const saved = await client.updateIdeaTreeSettings(input);
      setIdeaTreeSettings(saved);
      setIdeaTreeSettingsEdit(undefined);
      pushToast("success", t("ideaTree.saved"));
    } catch (reason) {
      reportSystemSettingsError(reason instanceof Error ? reason : t("error.saveIdeaTree"));
      throw reason;
    }
  }

  function clearSystemSettingsDrafts(): void {
    setProxySettingsEdit(undefined);
    setMcpProxyPoliciesEdit(undefined);
    setProxyFormEdit(undefined); setProxyEditorRevision(value => value + 1);
    setProxyDeletionReferences(undefined);
    setGlobalSettingsEdit(undefined);
    setTimeoutSettingsEdit(undefined);
    setQuotaSettingsEdit(undefined);
    setSandboxNetworkSettingsEdit(undefined);
    setWebSettingsEdit(undefined);
    setMemoryGraphSettingsEdit(undefined);
    setIdeaTreeSettingsEdit(undefined);
    setLocaleEdit(undefined);
    setTokenEdit(undefined);
  }

  const [modelWizardRequested, setModelWizardRequested] = useState(false);

  function openProjectCreation(): void {
    if (!projectsLoaded || !globalSettings) return;
    setProjectsExpanded(true);
    setSidebarDrawerOpen(false);
    setProjectCreationOpen(true);
  }

  function openSystemSettings(group?: SystemSettingsGroup, options?: { wizard?: boolean }): void {
    setSidebarDrawerOpen(false);
    reportSystemSettingsError();
    if (group) setSystemSettingsGroup(group);
    setModelWizardRequested(options?.wizard === true);
    setShowConfig(true);
  }

  function confirmModelRegistryDraftDiscard(): boolean {
    return !providerDraftDirty || window.confirm(t("providers.unsaved.confirm"));
  }

  function cancelSystemSettings(): void {
    if (!confirmModelRegistryDraftDiscard()) return;
    clearSystemSettingsDrafts();
    // A staged proxy deletion rewrote model/provider policies to inherit in
    // state; canceling must put the untouched server values back.
    if (proxyDeletionReferences) {
      setModels(items => items.map(model => {
        const original = proxyDeletionReferences.models.find(entry => entry.id === model.id);
        return original ? { ...model, proxyPolicy: original.proxyPolicy } : model;
      }));
      setModelProviders(items => items.map(provider => {
        const original = proxyDeletionReferences.providers.find(entry => entry.id === provider.id);
        return original ? { ...provider, proxyPolicy: original.proxyPolicy } : provider;
      }));
    }
    reportSystemSettingsError();
    setSkillWorkspaceLaunch(undefined);
    setModelWizardRequested(false);
    setShowConfig(false);
  }

  useEffect(() => {
    if (!showConfig) return;
    let disposed = false;
    void client.listRunners().then((items) => { if (!disposed) setSettingsRunners(items); })
      .catch((error: Error) => { if (!disposed) reportSystemSettingsError(error); });
    return () => { disposed = true; };
  }, [client, showConfig]);

  const selectedSettingsRunnerId = systemSettingsGroup.startsWith("runner:") ? systemSettingsGroup.slice(7) : "local";
  const selectedSettingsRunner = settingsRunners.find((item) => item.id === selectedSettingsRunnerId);
  function updateSettingsRunners(items: RemoteHostTarget[]): void {
    setSettingsRunners(items);
    setRemoteHosts(items.filter(item => item.id !== "local"));
    setSystemSettingsGroup((current) => current.startsWith("runner:") && !items.some((item) => item.id === current.slice(7)) ? "runner:local" : current);
  }

  function selectSystemSettingsGroup(group: SystemSettingsGroup): void {
    if (group !== systemSettingsGroup && systemSettingsGroup === "models") {
      if (!confirmModelRegistryDraftDiscard()) return;
    }
    setSystemSettingsGroup(group);
  }

  async function saveSystemSettings(closeAfterSave: boolean): Promise<void> {
    if (systemSettingsSaving) return;
    const remoteDraftError = remoteCredentialDraftSaveError(remoteCredentialDraftOpen);
    if (remoteDraftError) {
      reportSystemSettingsError(remoteDraftError);
      return;
    }
    reportSystemSettingsError();
    setSystemSettingsSaving(true);
    try {
      if (tokenEdit !== undefined) {
        const candidate = tokenEdit.trim();
        try {
          // Validate before persisting or closing; retrying the same wrong
          // value must still leave the user at the single recovery prompt.
          await new ApiClient(candidate).listProjects();
        } catch (reason) {
          if (isAuthFailure(reason)) {
            setTokenRejected(shouldShowTokenRejected(candidate));
            setSystemSettingsGroup("connection");
          } else {
            reportSystemSettingsError(reason instanceof Error ? reason : t("error.request"));
          }
          return;
        }
        localStorage.setItem(TOKEN_STORAGE_KEY, candidate);
        setToken(candidate);
        setTokenRejected(false);
      }
      // The footer saves every edited section retained while navigating.
      // Persist every edited section, including drafts retained while the user
      // navigated elsewhere in the dialog. A failed request keeps the dialog
      // and remaining drafts open so the user can retry.
      const webDraft = proxySettingsEdit || mcpProxyPoliciesEdit || proxyFormEdit ? await saveProxyDraft() : webSettingsEdit;
      if (globalSettingsEdit) await saveGlobalSettings(globalSettingsEdit);
      if (timeoutSettingsEdit) await saveTimeoutSettings(timeoutSettingsEdit);
      if (quotaSettingsEdit) await saveQuotaSettings(quotaSettingsEdit);
      if (sandboxNetworkSettingsEdit) await saveSandboxNetworkSettings(sandboxNetworkSettingsEdit);
      if (webDraft) await saveWebSettings(webSettingsRequest(webDraft));
      if (memoryGraphSettingsEdit) await saveMemoryGraphSettings(memoryGraphSettingsRequest(memoryGraphSettingsEdit));
      if (ideaTreeSettingsEdit) await saveIdeaTreeSettings(ideaTreeSettingsRequest(ideaTreeSettingsEdit));
      if (providerSettingsRef.current?.hasUnsavedDraft()) {
        const saved = await providerSettingsRef.current.saveDraft();
        if (!saved) return;
      }
      if (localeEdit) setLocale(localeEdit);
      clearSystemSettingsDrafts();
      if (closeAfterSave) {
        reportSystemSettingsError();
        setShowConfig(false);
      }
    } catch {
      // Individual save functions report a specific error. Keep all drafts so
      // Save can be retried without reconstructing edits from other sections.
    } finally {
      setSystemSettingsSaving(false);
    }
  }

  async function updateSessionSettings(changes: UpdateSessionRequest): Promise<void> {
    const policyOnly = Object.keys(changes).every((key) => key === "approvalMode" || key === "autoApplyLowRiskConfiguration");
    if (!activeSessionId || (isRunning && !policyOnly) || session?.archivedAt || isEvidenceSessionReadOnly(session)) return;
    try {
      const updated = await client.updateSession(activeSessionId, changes);
      syncSessionSummary(updated);
      if (changes.approvalMode !== undefined) {
        const [requests, grants, jobs] = await Promise.all([
          client.listPermissionRequests(activeSessionId),
          client.listPermissionGrants(),
          client.listRemoteJobs(activeSessionId),
        ]);
        setPermissionRequests(requests);
        setPermissionGrants(grants);
        setRemoteJobs(jobs);
      }
      setError(undefined);
    } catch (reason) {
      setError(reason instanceof Error ? reason : t("error.updateSession"));
    }
  }

  async function refreshModelState(): Promise<void> {
    const target = activeSessionIdRef.current;
    const projectId = activeProjectIdRef.current;
    const revision = (target ? latestSessionSummaries.current.get(target)?.revision : undefined) ?? 0;
    const [items, registry, settings, project, fresh] = await Promise.all([
      client.listModels(), client.listProviders(), client.getGlobalSettings(),
      projectId ? client.getProjectSettings(projectId) : Promise.resolve(undefined),
      target ? client.getSessionSettings(target) : Promise.resolve(undefined),
    ]);
    setModels(items);
    setModelProviders(registry.providers);
    setGlobalSettings(settings);
    if (projectId === activeProjectIdRef.current) setProjectSettings(project);
    if (fresh && target && target === activeSessionIdRef.current
      && revision === (latestSessionSummaries.current.get(target)?.revision ?? 0)) {
      const selection = { modelId: fresh.effective.modelId, reviewModelId: fresh.effective.reviewModelId,
        settingsOverrides: fresh.overrides, thinkingMode: fresh.effective.thinkingMode, thinkingEffort: fresh.effective.thinkingEffort };
      const latest = latestSessionSummaries.current.get(target);
      if (latest) latestSessionSummaries.current.set(target, { revision: latest.revision + 1, summary: { ...latest.summary, ...selection } });
      setSession(current => current?.id === target ? { ...current, ...selection } : current);
      setSessions(current => current.map(item => item.id === target ? { ...item, ...selection } : item));
      setArtifactSessions(current => current.map(item => item.id === target ? { ...item, ...selection } : item));
    }
  }

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible" && !isRunning) void refreshModelState().catch(() => { /* Background reads retry on the next tick. */ });
    };
    const timer = window.setInterval(refresh, 5_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [client, activeSessionId, activeProjectId, isRunning]);

  async function updateConversationModel(modelId: string): Promise<void> {
    const nextModel = models.find((model) => model.id === modelId);
    const currentMode = session?.thinkingMode ?? nextModel?.thinkingMode ?? "auto";
    const currentEffort = session?.thinkingEffort ?? nextModel?.thinkingEffort ?? "high";
    const changes: UpdateSessionRequest = {
      modelId,
      ...normalizeSessionThinking(nextModel, modelProviders, currentMode, currentEffort),
    };
    if (!activeSessionId || isRunning || session?.archivedAt) return;
    const epoch = ++modelSelectionEpoch.current;
    const target = activeSessionId;
    try {
      const write = modelSelectionQueue.current.then(() => client.updateSession(target, changes));
      modelSelectionQueue.current = write.then(() => undefined, () => undefined);
      const updated = await write;
      if (activeSessionIdRef.current !== target || epoch !== modelSelectionEpoch.current) return;
      syncSessionSummary(updated);
      const pending = pendingModelSelection.current;
      pendingModelSelection.current = undefined;
      if (pending && pending.sessionId === updated.id && activeSessionIdRef.current === updated.id
        && latestMessageRef.current.trim() === pending.content && nextModel) {
        pendingConfigurationContinuation.current = { ...pending, modelId: nextModel.id };
        setConfigurationReceipt({ sessionId: updated.id, modelName: nextModel.name, globalDefault: false, continuation: "submitting" });
      }
      setError(undefined);
    } catch (reason) { setError(reason instanceof Error ? reason : t("error.updateSession")); }
  }

  function openModelSelection(continueDraft = false): void {
    if (!session || session.archivedAt || isRunning) return;
    pendingModelSelection.current = continueDraft && message.trim() ? { sessionId: session.id, content: message.trim() } : undefined;
    if (models.length) setModelPickerRequest(current => current + 1);
    else openSystemSettings("models", { wizard: true });
  }

  async function decideConversationalConnector(request: ConnectorConfigurationRequest, decision: "apply" | "dismiss"): Promise<void> {
    if (!activeSessionId || activeSessionId !== request.sessionId || session?.archivedAt) {
      throw new Error(t("configuration.card.stale"));
    }
    await client.decideConnectorConfiguration(request.sessionId, request.id, decision);
    await refreshSession(request.sessionId);
  }

  function reconcilePermissionSnapshots(
    sessionId: string | undefined,
    snapshots: readonly PermissionRequest[],
    replaceList = false,
  ): void {
    if (!sessionId) return;
    const byId = new Map(snapshots.map((snapshot) => [snapshot.id, snapshot]));
    if (shouldApplySessionScopedUpdate(sessionId, activeSessionIdRef.current)) {
      setPermissionRequests((current) => {
        if (replaceList) return [...snapshots];
        const known = new Set(current.map((candidate) => candidate.id));
        return [
          ...current.map((candidate) => byId.get(candidate.id) ?? candidate),
          ...snapshots.filter((snapshot) => !known.has(snapshot.id)),
        ];
      });
    }
    setRunTimelines((current) => reconcileSessionTimelinePermissions(current, sessionId, snapshots));
    setReplayTimelines((current) => {
      const sessionTimelines = current[sessionId];
      if (!sessionTimelines) return current;
      let changed = false;
      const reconciled = Object.fromEntries(Object.entries(sessionTimelines).map(([runId, timeline]) => {
        const next = reconcilePermissionTimeline(timeline, snapshots);
        if (next !== timeline) changed = true;
        return [runId, next];
      }));
      return changed ? { ...current, [sessionId]: reconciled } : current;
    });
  }

  async function refreshPermissionState(sessionId: string): Promise<void> {
    const [requests, grants, epoch] = await Promise.all([
      client.listPermissionRequests(sessionId),
      client.listPermissionGrants(),
      client.getPermissionEpoch(sessionId),
    ]);
    reconcilePermissionSnapshots(sessionId, requests, true);
    if (!shouldApplySessionScopedUpdate(sessionId, activeSessionIdRef.current)) return;
    setPermissionGrants(grants);
    setPermissionEpoch(epoch);
  }

  async function decidePermission(request: PermissionRequest, decision: PermissionDecision): Promise<void> {
    try {
      const result = await client.decidePermissionRequest(request.id, { decision });
      reconcilePermissionSnapshots(request.sessionId, result.resolvedRequests);
      if (result.grant) setPermissionGrants((current) => [...current.filter((grant) => grant.id !== result.grant!.id), result.grant!]);
      if (result.permissionEpoch) setPermissionEpoch(result.permissionEpoch);
      setError(undefined);
      pushToast(
        decision === "deny" ? "info" : "success",
        decision === "allow_matching" && result.resolvedRequests.length > 1
          ? t("app.matchingPermissionsGranted", { count: result.resolvedRequests.length })
          : decision === "deny" ? t("timeline.permissionDenied") : t("timeline.permissionGranted"),
      );
    } catch (reason) {
      const conflict = permissionRequestFromConflict(reason);
      if (conflict) {
        reconcilePermissionSnapshots(request.sessionId, [conflict]);
        setError(undefined);
        pushToast("info", conflict.state === "allowed"
          ? t("app.permissionAlreadyGranted")
          : conflict.state === "denied"
            ? t("app.permissionAlreadyDenied")
            : t("app.permissionWasCancelled"));
        return;
      }
      if (request.sessionId) await refreshPermissionState(request.sessionId).catch(() => undefined);
      setError(reason instanceof Error ? reason : t("error.permission"));
    }
  }

  async function revokePermission(grant: PermissionGrant): Promise<void> {
    await settingsErrorRouter.run("revokePermission", async () => {
      await client.revokePermissionGrant(grant.id);
      setPermissionGrants((current) => current.filter((candidate) => candidate.id !== grant.id));
      pushToast("success", t("app.permissionGrantRevoked"));
    }, t("error.revokePermission"));
  }

  async function updateSessionReviewerSpecialistSettings(next: {
    automaticReviewEnabled: boolean;
    level: ReviewerSpecialistLevel;
  }): Promise<void> {
    const targetSessionId = activeSessionId;
    if (!targetSessionId || session?.archivedAt || isEvidenceSessionReadOnly(session)) return;
    setReviewerSessionSettingsBusy(true);
    try {
      const updated = await client.updateSessionReviewerSpecialistSettings(targetSessionId, next);
      if (shouldApplySessionScopedUpdate(targetSessionId, activeSessionIdRef.current)) {
        setSession((current) => current?.id === targetSessionId ? {
          ...current,
          reviewerAutomaticReviewEnabled: updated.automaticReviewEnabled,
          reviewerSpecialistLevel: updated.level,
        } : current);
      }
      setSessions((current) => current.map((item) => item.id === targetSessionId ? {
        ...item,
        reviewerAutomaticReviewEnabled: updated.automaticReviewEnabled,
        reviewerSpecialistLevel: updated.level,
      } : item));
      setError(undefined);
    } catch (reason) {
      setError(reason instanceof Error ? reason : t("error.updateReviewerSettings"));
    } finally {
      setReviewerSessionSettingsBusy(false);
    }
  }

  async function runManualReviewerSpecialist(): Promise<void> {
    const targetSessionId = activeSessionId;
    if (!targetSessionId
      || manualReviewerBusyBySession[targetSessionId]
      || reviewerCheckpointRunning
      || !reviewerSpecialistSettings?.enabled
      || session?.archivedAt || isEvidenceSessionReadOnly(session)) return;
    const messageId = crypto.randomUUID();
    const toolCallId = `manual-review:${messageId}`;
    const optimisticMessage: ChatMessage = {
      content: t("app.reviewerCheckpointContent"),
      createdAt: new Date().toISOString(),
      id: messageId,
      kind: "reviewer_checkpoint",
      reviewerCheckpoint: { status: "running", toolCallId },
      role: "assistant",
    };
    setSession((current) => current?.id === targetSessionId
      ? { ...current, messages: [...current.messages, optimisticMessage] }
      : current);
    setManualReviewerBusyBySession((current) => ({ ...current, [targetSessionId]: true }));
    try {
      const result = await client.runReviewerSpecialist(targetSessionId, messageId);
      if (shouldApplySessionScopedUpdate(targetSessionId, activeSessionIdRef.current)) {
        setReviewerAuditTasks((current) => [...current.filter((task) => task.id !== result.task.id), result.task]);
      }
      setError(undefined);
      pushToast("info", t("app.reviewStarted"), t("app.reviewStartedDetail"));
    } catch (reason) {
      if (isAuthFailure(reason)) {
        setSession((current) => current?.id === targetSessionId
          ? { ...current, messages: current.messages.filter((item) => item.id !== messageId) }
          : current);
        return;
      }
      const detail = reason instanceof Error ? reason.message : t("error.runReviewer");
      if (shouldApplySessionScopedUpdate(targetSessionId, activeSessionIdRef.current)) {
        setSession((current) => current?.id === targetSessionId ? {
          ...current,
          messages: current.messages.map((item) => item.id === messageId ? {
            ...item,
            content: `Reviewer Specialist feedback (internal review record)\nStatus: FAILED\nFailure: ${detail}`,
            reviewerCheckpoint: { status: "failed", toolCallId, error: detail },
          } : item),
        } : current);
      }
      setError(undefined);
      pushToast("error", t("app.reviewFailed"), detail);
    } finally {
      setManualReviewerBusyBySession((current) => {
        const { [targetSessionId]: _completed, ...remaining } = current;
        return remaining;
      });
    }
  }

  async function stopReviewerSpecialist(): Promise<void> {
    const targetSessionId = activeSessionId;
    if (!targetSessionId
      || (!reviewerCheckpointRunning && !reviewerAuditRunning)
      || stoppingReviewerSessionIds.has(targetSessionId)) return;
    setStoppingReviewerSessionIds((current) => new Set(current).add(targetSessionId));
    try {
      await client.cancelReviewerSpecialist(targetSessionId);
      setError(undefined);
      pushToast("info", t("app.reviewStopped"), t("app.reviewStoppedDetail"));
    } catch (reason) {
      if (isAuthFailure(reason)) return;
      const detail = reason instanceof Error ? reason.message : t("error.stopReviewer");
      pushToast("error", t("error.stopReview"), detail);
    } finally {
      setStoppingReviewerSessionIds((current) => {
        const next = new Set(current);
        next.delete(targetSessionId);
        return next;
      });
    }
  }

  async function decideRemoteJob(job: RemoteJob, decision: PermissionDecision): Promise<void> {
    if (!activeSessionId || session?.archivedAt || isEvidenceSessionReadOnly(session)) return;
    try {
      const updated = await client.decideRemoteJob(activeSessionId, job.id, { decision, expectedVersion: job.version });
      const jobs = await client.listRemoteJobs(activeSessionId);
      setRemoteJobs(jobs);
      if (updated.outputRecords.some((output) => output.localPath)) setFiles(await client.listFiles(activeSessionId));
      setError(updated.error);
      if (!updated.error) pushToast(decision === "deny" ? "info" : "success", decision === "deny" ? t("app.remoteJobDeclined") : t("app.remoteJobApproved"));
    } catch (reason) {
      setError(reason instanceof Error ? reason : t("error.decideRemoteJob"));
    }
  }

  async function refreshRemoteJob(job: RemoteJob): Promise<void> {
    if (!activeSessionId || isRunning || session?.archivedAt || isEvidenceSessionReadOnly(session)) return;
    try {
      const updated = await client.refreshRemoteJob(activeSessionId, job.id);
      setRemoteJobs((current) => current.map((candidate) => candidate.id === updated.id ? updated : candidate));
      if (updated.outputRecords.some((output) => output.localPath)) setFiles(await client.listFiles(activeSessionId));
      setError(updated.error);
    } catch (reason) {
      setError(reason instanceof Error ? reason : t("error.refreshRemoteJob"));
    }
  }

  const continuationTasks = useResearchContinuationTasks(client, (task, canAutoOpen) => {
    const operation = task.operation!;
    // A copy completed in the background may be opened later from the sidebar.
    // Remember it now; the notice's ten seconds start only on its first render.
    if (!operation.sourceMessageId) markResearchCopyCreated(operation.entrySessionId!);
    if (canAutoOpen() && activeSessionIdRef.current === task.sourceSessionId) {
      void openResearchContinuation(operation.sessionIds!, operation.entrySessionId!, {
        canOpen: () => canAutoOpen() && activeSessionIdRef.current === task.sourceSessionId,
        onOpened: () => continuationTasks.manager.dismiss(task.requestId),
      }).catch(reportError);
    } else {
      const projectId = activeProjectIdRef.current;
      if (projectId) void Promise.all([client.listSessions(projectId, sessionListState), client.listSessions(projectId, "all")]).then(([items, all]) => {
        if (activeProjectIdRef.current !== projectId || sessionListStateRef.current !== sessionListState) return;
        setSessions(items); setArtifactSessions(all); setArtifactSessionCatalogProjectId(projectId);
      }).catch(reportError);
    }
  }, JSON.stringify([activeProjectId, activeSessionId, workspaceView, sessionListState]));

  async function openResearchContinuation(sessionIds: string[], entrySessionId: string, automatic?: { canOpen: () => boolean; onOpened: () => void }): Promise<void> {
    const created = await client.getSession(entrySessionId);
    const [items, allItems] = await Promise.all([client.listSessions(created.projectId, "active"), client.listSessions(created.projectId, "all")]);
    if (automatic && !automatic.canOpen()) return;
    setActiveProjectId(created.projectId);
    setSessionListState("active");
    setSessions(items);
    setArtifactSessions(allItems);
    setArtifactSessionCatalogProjectId(created.projectId);
    setWorkspaceView("session");
    setOpenSubagentId(undefined);
    // Start the 10-second deadline only once the new Session actually renders.
    if (!created.conversationBranch) markResearchCopyCreated(entrySessionId);
    setActiveSessionId(entrySessionId);
    setResearchPackageDialog(undefined);
    setMessage("");
    automatic?.onOpened();
  }

  async function returnToBranchSource(): Promise<void> {
    const branch = session?.conversationBranch;
    if (!branch) return;
    let source: Awaited<ReturnType<typeof client.getSession>>;
    try { source = await client.getSession(branch.sourceSessionId); }
    catch { throw new Error(t("branch.sourceUnavailable")); }
    if (!source.messages.some((message) => message.id === branch.sourceMessageId)) throw new Error(t("branch.sourceUnavailable"));
    const [items, allItems] = await Promise.all([client.listSessions(source.projectId, source.archivedAt ? "all" : "active"), client.listSessions(source.projectId, "all")]);
    branchReturnTarget.current = { sessionId: source.id, messageId: branch.sourceMessageId };
    setIsFollowingOutput(false);
    setActiveProjectId(source.projectId);
    setSessionListState(source.archivedAt ? "all" : "active");
    setSessions(items); setArtifactSessions(allItems); setArtifactSessionCatalogProjectId(source.projectId);
    setWorkspaceView("session"); setOpenSubagentId(undefined); setMessage("");
    setActiveSessionId(source.id);
  }

  async function refreshVisibleSessions(preferredSessionId = activeSessionId): Promise<void> {
    if (!activeProjectId) return;
    const items = await client.listSessions(activeProjectId, sessionListState);
    setSessions(items);
    const nextId = items.some((item) => item.id === preferredSessionId) ? preferredSessionId : items[0]?.id;
    setActiveSessionId(nextId);
    if (nextId === activeSessionId) await refreshSession(nextId);
  }

  async function saveGlobalSettings(overrides: RuntimeSettingsOverrides): Promise<void> {
    await settingsErrorRouter.run("saveGlobalSettings", async () => {
      setGlobalSettings(await client.replaceGlobalSettings(overrides));
      if (activeProjectId) {
        setProjectSettings(await client.getProjectSettings(activeProjectId));
        await refreshVisibleSessions();
      }
      pushToast("success", t("app.globalDefaultsSaved"));
    }, t("error.saveGlobalSettings"));
  }

  async function saveTimeoutSettings(settings: SystemTimeoutSettings): Promise<void> {
    await settingsErrorRouter.run("saveTimeoutSettings", async () => {
      setTimeoutSettings(await client.replaceTimeoutSettings(settings));
      pushToast("success", t("app.timeoutSettingsSaved"));
    }, t("error.saveTimeoutSettings"));
  }

  async function saveQuotaSettings(settings: SystemQuotaSettings): Promise<void> {
    await settingsErrorRouter.run("saveQuotaSettings", async () => {
      const saved = await client.replaceQuotaSettings(settings);
      setQuotaSettings(saved);
      setWorkspaceCapabilities({
        maxFileBytes: saved.uploadMaxFileBytes,
        maxRequestBytes: saved.uploadMaxRequestBytes,
        maxWorkspaceBytes: saved.runnerMaxWorkspaceBytes,
      });
      pushToast("success", t("app.quotaSettingsSaved"));
    }, t("error.saveQuotaSettings"));
  }

  async function saveSandboxNetworkSettings(settings: SandboxNetworkSettings): Promise<void> {
    await settingsErrorRouter.run("saveSandboxNetworkSettings", async () => {
      const saved = await client.replaceSandboxNetworkSettings(settings);
      setSandboxNetworkSettings(saved);
      pushToast(
        "success",
        t("app.sandboxNetworkSaved"),
        saved.mode === "domain-allowlist"
          ? t("app.sandboxNetworkAllowlistDetail", { count: saved.allowedDomains.length })
          : saved.mode === "open"
            ? t("app.sandboxNetworkOpenDetail")
            : t("app.sandboxNetworkNoneDetail"),
      );
    }, t("error.saveSandboxNetwork"));
  }

  async function openScopedSettings(target: ResourceTarget): Promise<void> {
    setSidebarDrawerOpen(false);
    setSettingsTarget(target);
    setScopedSettings(undefined);
    setScopedSettingsRevision(undefined);
    await settingsErrorRouter.run("loadScopedSettings", async () => {
      const scope = target.kind === "project" ? {projectId:target.id} :
        {projectId:sessions.find((item) => item.id === target.id)?.projectId ?? activeProjectId!,sessionId:target.id};
      const composition = await client.getPluginComposition(scope);
      setScopedSettings(composition.settings);
      setScopedSettingsRevision(composition.revision);
    }, t("error.loadScopedSettings"));
  }

  async function saveScopedSettings(overrides: RuntimeSettingsOverrides): Promise<void> {
    if (!settingsTarget) return;
    await settingsErrorRouter.run("saveScopedSettings", async () => {
      const scope = settingsTarget.kind === "project" ? {projectId:settingsTarget.id} :
        {projectId:sessions.find((item) => item.id === settingsTarget.id)?.projectId ?? activeProjectId!,sessionId:settingsTarget.id};
      const composition = await client.pluginBridge<PluginComposition>({apiVersion:1,pluginId:"host.settings",scope,
        kind:"command",method:"replace",input:{expectedRevision:scopedSettingsRevision,overrides}});
      const updated = composition.settings;
      setScopedSettingsRevision(composition.revision);
      setScopedSettings(updated);
      if (settingsTarget.kind === "project") {
        setProjects(await client.listProjects());
        if (settingsTarget.id === activeProjectId) setProjectSettings(updated);
      }
      await refreshVisibleSessions();
      pushToast("success", settingsTarget.kind === "project" ? t("app.projectOverridesSaved") : t("app.sessionOverridesSaved"));
    }, t("error.saveScopedSettings"));
  }

  function closeScopedSettings(): void {
    reportScopedSettingsError();
    setSettingsTarget(undefined);
    setScopedSettings(undefined);
  }

  async function changeSessionArchiveState(action: "archive" | "restore", sessionId = activeSessionId): Promise<void> {
    if (!sessionId || runningSessionIds.has(sessionId)) return;
    setLifecycleBusy(true);
    try {
      const updated = action === "archive"
        ? await client.archiveSession(sessionId)
        : await client.restoreSession(sessionId);
      const items = activeProjectId ? await client.listSessions(activeProjectId, sessionListState) : [];
      setSessions(items);
      const nextSessionId = items.some((item) => item.id === activeSessionId)
        ? activeSessionId
        : items.some((item) => item.id === updated.id) ? updated.id : items[0]?.id;
      setActiveSessionId(nextSessionId);
      if (session?.id === updated.id && nextSessionId === updated.id) {
        syncSessionSummary(updated);
      }
      setError(undefined);
      pushToast("success", action === "archive" ? t("app.sessionArchivedToast") : t("app.sessionRestoredToast"));
    } catch (reason) {
      setError(reason instanceof Error ? reason : action === "archive" ? t("error.archiveSession") : t("error.restoreSession"));
    } finally {
      setLifecycleBusy(false);
    }
  }

  async function openDeletion(target: ResourceTarget): Promise<void> {
    setSidebarDrawerOpen(false);
    setDeletionTarget(target);
    setDeletionImpact(undefined);
    setDeletionConfirmation("");
    try {
      setDeletionImpact(target.kind === "project"
        ? await client.getProjectDeletionImpact(target.id)
        : await client.getSessionDeletionImpact(target.id));
    } catch (reason) {
      setDeletionTarget(undefined);
      setError(reason instanceof Error ? reason : t("error.previewDeletion"));
    }
  }

  async function confirmDeletion(): Promise<void> {
    if (!deletionTarget || deletionConfirmation !== deletionTarget.label) return;
    setLifecycleBusy(true);
    try {
      if (deletionTarget.kind === "project") {
        await client.deleteProject(deletionTarget.id);
        const remaining = projects.filter((project) => project.id !== deletionTarget.id);
        setProjects(remaining);
        const nextProjectId = selectAfterRemoval(projects, deletionTarget.id, activeProjectId);
        if (nextProjectId !== activeProjectId) setActiveSessionId(undefined);
        setActiveProjectId(nextProjectId);
      } else {
        await client.deleteSession(deletionTarget.id);
        latestSessionSummaries.current.delete(deletionTarget.id);
        const remaining = sessions.filter((item) => item.id !== deletionTarget.id);
        const nextSessionId = selectAfterRemoval(sessions, deletionTarget.id, activeSessionId);
        // A refresh begun for the deleted Session can finish after its DELETE
        // response. Update the ref immediately so that stale request cannot
        // surface its expected 404 as a deletion failure.
        activeSessionIdRef.current = nextSessionId;
        setSessions(remaining);
        setArtifactSessions((current) => current.filter((item) => item.id !== deletionTarget.id));
        setActiveSessionId(nextSessionId);
        setRunTimelines((current) => forgetSession(current, deletionTarget.id));
        setTimelineMessageIds((current) => forgetSession(current, deletionTarget.id));
      }
      setDeletionTarget(undefined);
      setDeletionImpact(undefined);
      setDeletionConfirmation("");
      setError(undefined);
      pushToast("success", deletionTarget.kind === "project" ? t("app.projectDeleted") : t("app.sessionDeleted"), deletionTarget.label);
    } catch (reason) {
      setError(reason instanceof Error ? reason : t("error.deleteResource"));
    } finally {
      setLifecycleBusy(false);
    }
  }

  function toggleConnector(connectorId: ConnectorId): void {
    if (!session) return;
    const enabledConnectorIds = session.enabledConnectorIds.includes(connectorId)
      ? session.enabledConnectorIds.filter((id) => id !== connectorId)
      : [...session.enabledConnectorIds, connectorId];
    void updateSessionSettings({ enabledConnectorIds });
  }

  async function upload(fileList: FileList | File[]): Promise<void> {
    if (!activeSessionId || session?.archivedAt || isEvidenceSessionReadOnly(session)) return;
    const filesToUpload = [...fileList];
    if (!filesToUpload.length) return;
    const maxFileBytes = workspaceCapabilities?.maxFileBytes ?? 1_073_741_824;
    const oversized = maxFileBytes > 0
      ? filesToUpload.filter((file) => file.size > maxFileBytes)
      : [];
    const accepted = maxFileBytes > 0
      ? filesToUpload.filter((file) => file.size <= maxFileBytes)
      : filesToUpload;
    for (const file of oversized) {
      pushToast("error", t("app.uploadSkipped"), t("app.uploadSkippedDetail", { limit: formatByteLimit(maxFileBytes), name: file.name }));
    }
    if (!accepted.length) return;
    const result = await client.uploadDroppedFiles(activeSessionId, accepted);
    if (!shouldApplySessionScopedUpdate(activeSessionId, activeSessionIdRef.current)) return;
    setFiles(result.files);
    if (activeProjectId) {
      const projectArtifacts = await client.listProjectArtifacts(activeProjectId);
      if (activeProjectId === activeProjectIdRef.current) setArtifacts(projectArtifacts);
    }
    for (const item of result.uploaded) {
      if (item.status === "failed") {
        pushToast("error", t("app.uploadFailed"), `${item.originalName}: ${item.error ?? t("app.unknownError")}`);
      } else {
        pushToast("success", t("app.fileUploaded"), item.path ?? item.originalName);
      }
    }
  }



  /** A SubAgent is named in the conversation by the task it was given. */
  function wakeNoticeAgentLabel(agentId: string): string {
    return subagents.find((candidate) => `subagent:${candidate.id}` === agentId)?.input.description ?? agentId;
  }

  /** Point the workspace rail at one execution or reminder record: open the
   * rail, the tasks folder and the record itself. */
  function revealActivityRecord(target: ActivityRecordTarget): void {
    setWorkspaceCollapsed(false);
    setActivityFocus({ ...target, token: Date.now() });
  }

  async function openWorkspacePath(path: string, targetSessionId = activeSessionId): Promise<void> {
    if (!targetSessionId) return;
    workspaceOpenController.current?.abort();
    setWorkspaceDocument(undefined);
    setWorkspaceTable(undefined);
    setWorkspacePreview(undefined);
    const markdown = /\.(md|markdown)$/i.test(path);
    const browserPreview = /\.(?:html?|pdb|cif|mmcif|sdf|mol|mol2|xyz)$/i.test(path);
    if (!markdown && !opensInCsvViewer(path) && !browserPreview) {
      setWorkspacePreview({ sessionId: targetSessionId, path, openedFromSessionId: activeSessionId });
      return;
    }
    const controller = new AbortController();
    workspaceOpenController.current = controller;
    try {
      const file = await client.readFile(targetSessionId, path, controller.signal);
      if (controller.signal.aborted || activeSessionIdRef.current !== activeSessionId) return;
      // Preserve the specialized table reader before trying generic UTF-8 text.
      if (opensInCsvViewer(path, file.type)) {
        const entry = targetSessionId === activeSessionId ? files.find((item) => item.path === path) : undefined;
        setWorkspaceTable({
          content: await file.text(),
          fileName: path.split("/").at(-1) || path,
          source: {
            kind: "workspace",
            modifiedAt: entry?.modifiedAt,
            openedAt: new Date().toISOString(),
            path,
            revisionId: entry?.provenance?.revisionId,
            sessionId: targetSessionId,
            size: file.size,
          },
        });
        return;
      }
      // HTML and molecular files retain their existing browser/specialized path.
      if (browserPreview) {
        const url = URL.createObjectURL(file);
        window.open(url, "_blank", "noopener,noreferrer");
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
        return;
      }
      const text = markdown ? await file.text() : await readPreviewText(file, path);
      if (controller.signal.aborted || activeSessionIdRef.current !== activeSessionId) return;
      if (text !== undefined) {
        setWorkspaceDocument({ content: text, path, file, markdown });
        return;
      }
      // Images and binary / unsupported encodings use the safe preview modal.
      setWorkspacePreview({ sessionId: targetSessionId, path, openedFromSessionId: activeSessionId });
    } catch (reason) {
      if (!controller.signal.aborted) throw reason;
    }
  }



  function updateSessionStreamCount(sessionId: string, delta: 1 | -1): void {
    let count: number;
    if (delta === 1) {
      sessionActivity.current.addStream(sessionId);
      count = sessionActivity.current.streamCount(sessionId);
    } else {
      count = sessionActivity.current.removeStream(sessionId);
    }
    setRunningSessionIds(sessionActivity.current.runningSessionIds());
    if (!count) {
      setStoppingSessionIds((current) => {
        if (!current.has(sessionId)) return current;
        const updated = new Set(current);
        updated.delete(sessionId);
        return updated;
      });
    }
  }

  function refreshAccountBalance(): void {
    const session = readSession();
    if (!session) return;
    void fetchAccountMe(session.accessToken)
      .then((me) => {
        const next = { ...session, balanceCredits: me.credit.balanceCredits };
        saveSession(next);
        setAccountSession(next);
      })
      .catch(() => undefined);
  }

  /** The credits profile a Session's run used, when one is known. */
  function creditsModelForSession(sessionId: string): ModelProfile | undefined {
    const detail = sessionRef.current?.id === sessionId ? sessionRef.current : undefined;
    const modelId = detail?.modelId ?? sessionsRef.current.find((item) => item.id === sessionId)?.modelId;
    const model = modelId ? modelsRef.current.find((item) => item.id === modelId) : undefined;
    return isCreditsModel(model, modelProvidersRef.current) ? model : undefined;
  }

  /** One forced refresh per rejected run token; the run itself is never replayed. */
  const recoveredRunFailures = useRef<ReadonlySet<string>>(new Set());
  /** Resolves the recovery outcome, or undefined when no recovery was attempted
   *  (no session, no token, or this run token already spent its one attempt). */
  function recoverRejectedRunFailure(
    sessionId: string,
    runId: string | undefined,
  ): Promise<CredentialRecoveryOutcome | undefined> {
    if (!creditsModelForSession(sessionId)) return Promise.resolve(undefined);
    const rejectedAccessToken = accountSessionRef.current?.accessToken;
    if (!rejectedAccessToken) return Promise.resolve(undefined);
    const key = `${sessionId}:${runId ?? ""}:${rejectedAccessToken}`;
    if (recoveredRunFailures.current.has(key)) return Promise.resolve(undefined);
    recoveredRunFailures.current = new Set([...recoveredRunFailures.current, key]);
    // The provider write inside the recovery is the retry: the run is not
    // replayed, because that would spend another paid turn the reader has not
    // asked for. They are told to send again instead.
    return recoverRejectedCredential(rejectedAccessToken)
      .then((outcome) => {
        reportCredentialRecovery(outcome);
        return outcome;
      })
      .catch(() => undefined);
  }

  function applySessionRunEvent(
    sessionId: string,
    sessionTitle: string | undefined,
    runId: string | undefined,
    streamEvent: RunStreamEvent,
    sequence?: number,
  ): void {
    setRunTimelines((current) => recordSessionTimelineEvent(
      current,
      sessionId,
      streamEvent,
      { ...(runId ? { runId } : {}), sequence },
    ));
    if (streamEvent.type === "run.completed") {
      setTimelineMessageIds((current) => ({ ...current, [sessionId]: streamEvent.message.id }));
    }
    if (streamEvent.type === "run.completed" || streamEvent.type === "run.failed" || streamEvent.type === "run.cancelled") {
      // Credits are held before the run and settled after it, so the balance
      // shown in the account card is stale until the run finishes.
      refreshAccountBalance();
    }
    if (streamEvent.type === "run.status" && streamEvent.status === "running") {
      setTimelineMessageIds((current) => forgetSession(current, sessionId));
    }
    if (streamEvent.type === "run.queued" || streamEvent.type === "run.status") {
      const nextRuns = upsertSessionRunSnapshot(sessionId, streamEvent.run);
      if (shouldApplySessionScopedUpdate(sessionId, activeSessionIdRef.current)) setSessionRuns(nextRuns);
    }
    if (streamEvent.type === "session.updated") {
      // Replayed evidence is historical; live session configuration and locks
      // come from the current session response, never from an archived event.
      const current = latestSessionSummaries.current.get(sessionId)?.summary;
      if (!current?.researchSnapshot || streamEvent.session.researchSnapshot?.operationId === current.researchSnapshot.operationId) syncSessionSummary(streamEvent.session);
    }
    if ((streamEvent.type === "tool.completed" && isConfigurationProposalTrace(streamEvent.trace))
      || streamEvent.type === "run.status") {
      void client.listConfigurationRequests(sessionId).then(({ items }) => {
        if (shouldApplySessionScopedUpdate(sessionId, activeSessionIdRef.current)) receiveConfigurationRequests(items);
      }).catch(() => undefined);
    }
    const creditsRunRejected = streamEvent.type === "run.failed"
      && streamEvent.errorCode === "unauthorized"
      && creditsModelForSession(sessionId) !== undefined;
    const routing = routeRunStreamEvent(streamEvent, {
      isDisplayed: shouldApplySessionScopedUpdate(sessionId, activeSessionIdRef.current),
      sessionTitle,
    });
    // A credits run rejected by the account gateway recovers its token. Only a
    // recovery that actually refreshed may hide the original failure: an
    // `unavailable` outcome (network/5xx refresh, failed provider write, no
    // session) would otherwise end in silence. A `denied` outcome is already
    // explained by `reportCredentialRecovery` (expired sign-in) and the /login
    // redirect, so showing the API-key advice as well would be wrong. Surface
    // the same notification the untouched path uses: the routing toast for a
    // background Session, the localized run-failure toast for the displayed one.
    if (routing.toast && !creditsRunRejected) pushToast(routing.toast.tone, routing.toast.title, routing.toast.detail, routing.toast.technicalDetail, { runId, sessionId });
    if (creditsRunRejected) {
      void recoverRejectedRunFailure(sessionId, runId).then((outcome) => {
        if (outcome === "refreshed" || outcome === "denied") return;
        if (routing.toast) {
          pushToast(routing.toast.tone, routing.toast.title, routing.toast.detail, routing.toast.technicalDetail, { runId, sessionId });
          return;
        }
        if (routing.updatesSessionView && streamEvent.type === "run.failed") {
          pushToast("error", t("error.request"), formatRunFailure(streamEvent.errorCode), streamEvent.error, { runId, sessionId });
        }
      }).catch(() => undefined);
    }
    if (shouldRefreshUsageForEvent(workspaceViewRef.current, streamEvent)) {
      void refreshUsageData().catch((reason: Error) => setError(reason));
    }
    if (!routing.updatesSessionView) return;
    if (streamEvent.type === "run.status" && isTerminalRunStatus(streamEvent.status)) {
      mcpReadiness.check();
      void refreshArtifactOutputs(sessionId).catch(() => undefined);
    }
    if (streamEvent.type === "artifact_review.completed") {
      setArtifactReviews((current) => [
        ...current.filter((item) => item.id !== streamEvent.review.id),
        streamEvent.review,
      ]);
    }
    if (streamEvent.type === "reviewer_checkpoint.updated") {
      setSession((current) => {
        if (!current || current.id !== sessionId) return current;
        const alreadyPresent = current.messages.some((message) => message.id === streamEvent.message.id);
        return {
          ...current,
          messages: alreadyPresent
            ? current.messages.map((message) => message.id === streamEvent.message.id ? streamEvent.message : message)
            : [...current.messages, streamEvent.message],
        };
      });
    }
    if (streamEvent.type === "permission.required" || streamEvent.type === "permission.resolved") {
      setPermissionRequests((current) => {
        const existing = current.find((item) => item.id === streamEvent.request.id);
        const request = existing
          ? mergePermissionRequestSnapshot(existing, streamEvent.request)
          : streamEvent.request;
        return [...current.filter((item) => item.id !== request.id), request];
      });
    }
    if (streamEvent.type === "plan.updated" && runId) {
      const plan = { ...streamEvent.plan, runId };
      setPlans((current) => {
        const otherPlans = current.filter((item) => item.runId !== runId || item.agentId !== plan.agentId);
        return plan.items.length ? [...otherPlans, plan] : otherPlans;
      });
    }
    if (streamEvent.type === "subagent.updated"
      || streamEvent.type === "subagent.step"
      || streamEvent.type === "subagent.usage") {
      setSubagents((current) => reduceSubagentSnapshots(current, streamEvent));
    }
    if (streamEvent.type === "idea_research.created") {
      window.dispatchEvent(new CustomEvent("idea-research-updated", {detail: {sessionId}}));
    }
    if (streamEvent.type === "evolve_run.created") {
      // Into the same list the workspace card reads, so a search the agent
      // started mid-conversation is reachable the same way as any other. It is
      // not opened for the user: they asked a question and got an answer that
      // happens to include a running search, and hijacking the screen for it
      // would interrupt the conversation they are still having.
      setEvolveRuns((current) => [
        streamEvent.run,
        ...current.filter((item) => item.id !== streamEvent.run.id),
      ]);
    }
    if (streamEvent.type === "remote_job.proposed") {
      setRemoteJobs((current) => [...current.filter((item) => item.id !== streamEvent.job.id), streamEvent.job]
        .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt)));
    }
    if (streamEvent.type === "run.completed") setFiles(streamEvent.files);
    if (streamEvent.type === "artifact.upserted") {
      setArtifacts((current) => [streamEvent.artifact, ...current.filter((item) => item.id !== streamEvent.artifact.id)]
        .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt)));
      if (streamEvent.version?.sessionId === sessionId && streamEvent.version.turnId) {
        setArtifactOutputs((current) => [
          { artifact: streamEvent.artifact, version: streamEvent.version! },
          ...current.filter((item) => item.version.id !== streamEvent.version!.id),
        ].toSorted((left, right) => left.version.createdAt.localeCompare(right.version.createdAt)
          || left.version.version - right.version.version));
      }
      if (streamEvent.artifact.origin === "llm_declared"
        && streamEvent.version
        && ["html", "latex", "markdown", "report"].includes(streamEvent.artifact.kind)) {
        const artifactVersionId = streamEvent.version.id;
        setReviewerTaskDiscoveryVersions((current) => {
          const watched = current[sessionId] ?? EMPTY_STRING_ARRAY;
          if (watched.includes(artifactVersionId)) return current;
          return { ...current, [sessionId]: [...watched, artifactVersionId] };
        });
      }
    }
    if (streamEvent.type === "workspace.changed") {
      setFiles(streamEvent.files);
      if (runId) {
        setRunChangedPaths((current) => {
          const forSession = current[sessionId] ?? {};
          const merged = new Set([...(forSession[runId] ?? []), ...streamEvent.changedPaths]);
          return { ...current, [sessionId]: { ...forSession, [runId]: [...merged] } };
        });
      }
    }
    if (streamEvent.type === "run.failed") {
      const message = formatRunFailure(streamEvent.errorCode);
      // Keep the original diagnostic in the connection chip's tooltip while
      // the notification leads with localized recovery guidance.
      setErrorState(streamEvent.error || message);
      if (!creditsRunRejected) pushToast("error", t("error.request"), message, streamEvent.error, { runId, sessionId });
    }
  }

  async function loadToolOutput(
    sessionId: string,
    runId: string | undefined,
    trace: ToolTrace,
  ): Promise<string | undefined> {
    if (!runId || !trace.outputStream) return undefined;
    const records = await client.listRunStreamEvents(sessionId, runId, trace.outputStream);
    const outputs = records.flatMap(record => record.event.type === "tool.output" ? [record.event] : []);
    const progress = outputs.filter(event => event.progress).map(event => event.chunk).join("");
    const result = outputs.filter(event => !event.progress).map(event => event.chunk).join("");
    return (progress && result ? `${progress}\n\n---\n\n${result}` : progress || result) || undefined;
  }

  function resumeSessionRun(
    sessionId: string,
    sessionTitle: string,
    run: SessionRun,
    after: number,
  ): void {
    if (sessionActivity.current.streamCount(sessionId) > 0) return;
    const controller = new AbortController();
    runAbortControllers.current.set(sessionId, controller);
    updateSessionStreamCount(sessionId, 1);
    void client.subscribeRunEvents(
      sessionId,
      run.id,
      after,
      (streamEvent, sequence) => applySessionRunEvent(
        sessionId,
        sessionTitle,
        run.id,
        streamEvent,
        sequence,
      ),
      controller.signal,
    ).then(async () => {
      if (!shouldApplySessionScopedUpdate(sessionId, activeSessionIdRef.current)) return;
      try {
        await refreshSession(sessionId);
      } catch (reason) {
        // The event stream already delivered its terminal state. A failed
        // best-effort refresh must not turn that completed run into an error.
        if (!isAbortError(reason) && !isLegacyUnavailableError(reason)
          && shouldApplySessionScopedUpdate(sessionId, activeSessionIdRef.current)) {
          setError(reason instanceof Error ? reason : t("error.resumeRunEvents"));
        }
      }
    }).catch((reason) => {
      if (!isAbortError(reason) && shouldApplySessionScopedUpdate(sessionId, activeSessionIdRef.current)) {
        setError(reason instanceof Error ? reason : t("error.resumeRunEvents"));
      }
    }).finally(() => {
      if (runAbortControllers.current.get(sessionId) === controller) {
        runAbortControllers.current.delete(sessionId);
      }
      updateSessionStreamCount(sessionId, -1);
    });
  }

  async function submitMessage(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (evolveCommandBlocked || configurationPreflightPendingRef.current) return;
    if (activeSessionId && session && !session.archivedAt && !isEvidenceSessionReadOnly(session)
        && /^\/evolve-design(?:\s|$)/u.test(message.trimStart())) {
      if (!evolveCommandTask(message)) {
        setError(locale === "zh-CN" ? "请先输入要演进的任务。" : "Enter the task you want to evolve.");
        return;
      }
      setEvolveSubmission({ sessionId: activeSessionId, message: message.trim() });
      return;
    }
    await sendComposerMessage();
  }

  async function sendComposerMessage(evolve?: { algorithm: EvolveAlgorithm; direction?: EvolveDirectionInput }): Promise<void> {
    scheduledConfigurationSubmission.current = undefined;
    if (configurationPreflightPendingRef.current) return;
    const targetSession = activeSessionId;
    try { await submitMessageWithConfigurationReceipt(evolve); }
    finally {
      setConfigurationReceipt(current => current && current.sessionId === targetSession && current.continuation === "submitting"
        ? { ...current, continuation: "failed" } : current);
    }
  }

  async function submitMessageWithConfigurationReceipt(evolve?: { algorithm: EvolveAlgorithm; direction?: EvolveDirectionInput }): Promise<void> {
    if (evolveCommandBlocked) return;
    if (!activeSessionId || !session || !message.trim() || session.archivedAt || isEvidenceSessionReadOnly(session)) return;
    if (configurationPreflightPendingRef.current) return;
    if (asksForIdeaResearch(message)) {
      // The research does not exist yet; this is the first moment the card can be
      // told to expect one. A Session that has been open for hours gets a fresh
      // window from here, which is what a mount-anchored window could not give it.
      armIdeaResearchCard(activeSessionId);
    }
    if (message.trim() === "/web-usage") {
      try {
        const usage = await client.getWebUsage();
        pushToast(
          "success",
          t("app.webUsage"),
          t("app.webUsageDetail", {
            cacheHits: usage.cacheHits,
            failures: usage.failures,
            fallbacks: usage.fallbacks,
            fetches: usage.fetches,
            searches: usage.searches,
          }),
        );
        setMessage("");
        setError(undefined);
      } catch (reason) {
        setError(reason instanceof Error ? reason : t("error.loadWebUsage"));
      }
      return;
    }
    const selectedModel = models.find((item) => item.id === session.modelId);
    if (!selectedModel) {
      openModelSelection(true);
      return;
    }
    const selectedProvider = modelProviders.find((provider) => provider.id === selectedModel.providerId);
    if (!selectedModel.hasApiToken && !selectedProvider?.tokenOptional && (selectedProvider?.hasApiToken ?? true)) {
      setError(t("error.modelTokenRequired", { model: selectedModel.name }));
      return;
    }
    const submittedSessionId = activeSessionId;
    const requestedContent = message.trim();
    configurationPreflightPendingRef.current = true;
    try {
      const preflight = await client.preflightConnectorConfiguration(submittedSessionId, requestedContent);
      if (!shouldApplySessionScopedUpdate(submittedSessionId, activeSessionIdRef.current)) return;
      if (preflight.status === "proposal") {
        setConfigurationReceipt(current => current?.sessionId === submittedSessionId && current.continuation === "submitting" ? { ...current, continuation: "waiting_configuration" } : current);
        if (isConfigurationRequestView(preflight.request)) receiveConfigurationRequest(preflight.request);
        else setConnectorConfigurationRequests((current) => [preflight.request as ConnectorConfigurationRequest, ...current.filter((item) => item.id !== preflight.request.id)]);
        setMessage((current) => current.trim() === requestedContent ? "" : current);
        setError(undefined);
        requestAnimationFrame(scrollToLatest);
        return;
      }
      if (preflight.status === "already_enabled") {
        pushToast("success", t("configuration.connector.title"), t("configuration.connector.alreadyEnabled", { name: preflight.connectorName }));
        setMessage((current) => current.trim() === requestedContent ? "" : current);
        setError(undefined);
        return;
      }
      if (preflight.status === "unavailable") {
        setError(t("configuration.connector.unavailable", { name: preflight.connectorName }));
        return;
      }
    } catch (reason) {
      if (shouldApplySessionScopedUpdate(submittedSessionId, activeSessionIdRef.current)) {
        setError(reason instanceof Error ? reason : t("error.runFailed"));
      }
      return;
    } finally {
      configurationPreflightPendingRef.current = false;
    }
    if (latestMessageRef.current.trim() !== requestedContent) return;
    // A credits send must not start on a token that is already past expiry:
    // the run would be guaranteed to die on its next model request. Refresh
    // (bounded) and write the provider first; refuse only when the token is
    // already expired and the refresh could not finish.
    //
    // The refresh can take seconds. Hold the same submission guard the preflight
    // used, and re-check the composer after it: a message typed or sent during
    // the wait must not be replaced by the content captured before it.
    configurationPreflightPendingRef.current = true;
    let credential: "ready" | "expired" | "not-credits";
    try {
      credential = await refreshCreditsSessionBeforeSend({
        session: accountSessionRef.current,
        isCredits: isCreditsModel(selectedModel, modelProviders),
        ensureFreshSession: (current) => ensureFreshAccountSession(current),
        syncProvider: (fresh) => syncCreditsModel(fresh),
      });
    } finally {
      configurationPreflightPendingRef.current = false;
    }
    if (latestMessageRef.current.trim() !== requestedContent) return;
    if (credential === "expired") {
      setError(t("account.sessionExpired"));
      return;
    }
    const taskCommand = evolve ? withEvolveAlgorithm(requestedContent, evolve.algorithm) : requestedContent;
    const content = evolve?.direction ? appendEvolveDirection(taskCommand, evolve.direction) : taskCommand;
    const autoNameFirstMessage = session.title === UNTITLED_SESSION_TITLE
      && !session.messages.some((item) => item.role === "user");
    const titleRefinementStartedAt = Date.now();
    const provisionalTitle = autoNameFirstMessage
      ? createLocalSessionTitle(messageForSessionTitle(evolve ? evolveCommandTask(taskCommand) : taskCommand), session.createdAt)
      : session.title;
    const runSessionTitle = provisionalTitle;
    const references = composerReferences.filter((reference) => content.includes(composerReferenceToken(reference)));
    const annotations = [...pendingAnnotations];
    const controller = new AbortController();
    const submittedSessionRuns = sessionRunSnapshots.current.get(submittedSessionId) ?? sessionRuns;
    const queuedBehindActiveRun = Boolean(
      runningSessionIds.has(submittedSessionId)
      || submittedSessionRuns.some((run) => run.sessionId === submittedSessionId && isActiveRunStatus(run.status)),
    );
    if (!queuedBehindActiveRun) runAbortControllers.current.set(submittedSessionId, controller);

    const savedContent = requestedContent;
    const savedReferences = composerReferences;
    const savedAnnotations = pendingAnnotations;
    const optimisticMessageId = `optimistic-${Date.now()}`;

    setEvolveRetry(undefined);
    setMessage("");
    setComposerReferences([]);
    setPendingAnnotations([]);
    setError(undefined);
    if (autoNameFirstMessage) {
      syncSessionSummary({ ...session, title: provisionalTitle, updatedAt: new Date().toISOString() });
    }
    if (!queuedBehindActiveRun) {
      // A new run starts this Session's timeline over; other Sessions keep
      // theirs, and a run queued behind an active one keeps the steps the
      // active run is still streaming.
      setRunTimelines((current) => clearSessionTimeline(current, submittedSessionId));
      setTimelineMessageIds((current) => forgetSession(current, submittedSessionId));
    }
    setIsFollowingOutput(true);
    if (!queuedBehindActiveRun) updateSessionStreamCount(submittedSessionId, 1);
    if (!queuedBehindActiveRun) {
      setSession((current) => current ? {
        ...current,
        messages: [...current.messages, {
          content,
          createdAt: new Date().toISOString(),
          id: optimisticMessageId,
          ...(references.length ? { references } : {}),
          ...(annotations.length ? { annotations } : {}),
          role: "user",
        }],
      } : current);
    }

    let streamRunId: string | undefined;
    const onRunAccepted = (runId: string) => {
      streamRunId = runId;
      if (!queuedBehindActiveRun) runAbortControllers.current.set(submittedSessionId, controller);
      setConfigurationReceipt((current) => current?.sessionId === submittedSessionId && current.continuation === "submitting"
        ? { ...current, continuation: "submitted" } : current);
    };
    try {
      await client.streamMessage(submittedSessionId, {
        annotationIds: annotations.map((annotation) => annotation.id),
        content,
        ...(references.length ? { references } : {}),
      }, (streamEvent: RunStreamEvent, sequence?: number) => {
        if (streamEvent.type === "run.queued" || streamEvent.type === "run.status") {
          streamRunId = streamEvent.run.id;
          setConfigurationReceipt((current) => current?.sessionId === submittedSessionId && current.continuation === "submitting"
            ? { ...current, continuation: "submitted" } : current);
        }
        if (streamEvent.type === "run.started") {
          runAbortControllers.current.set(submittedSessionId, controller);
          streamRunId = streamEvent.runId;
          setConfigurationReceipt((current) => current?.sessionId === submittedSessionId && current.continuation === "submitting"
            ? { ...current, continuation: "submitted" } : current);
        }
        applySessionRunEvent(submittedSessionId, runSessionTitle, streamRunId, streamEvent, sequence);
      }, controller.signal, onRunAccepted);
      if (shouldApplySessionScopedUpdate(submittedSessionId, activeSessionIdRef.current)) {
        try {
          await refreshSession(submittedSessionId);
        } catch (refreshReason) {
          // The message stream completed successfully. Keep the reply and its
          // terminal run state; a transient legacy refresh failure is not a
          // failure of the run itself.
          if (!isAbortError(refreshReason) && !isLegacyUnavailableError(refreshReason)
            && shouldApplySessionScopedUpdate(submittedSessionId, activeSessionIdRef.current)) {
            setError(refreshReason instanceof Error ? refreshReason : t("error.runFailed"));
          }
        }
      }
    } catch (reason) {
      if (!isAbortError(reason) && shouldApplySessionScopedUpdate(submittedSessionId, activeSessionIdRef.current)) {
        setConfigurationReceipt((current) => current?.sessionId === submittedSessionId && current.continuation === "submitting"
          ? { ...current, continuation: "failed" } : current);
        setError(reason instanceof Error ? reason : t("error.runFailed"));
        if (!streamRunId) {
          setMessage(savedContent);
          if (evolve) setEvolveRetry({ sessionId: submittedSessionId, message: requestedContent, ...evolve });
          setComposerReferences(savedReferences);
          setPendingAnnotations(savedAnnotations);
          setSession((current) => current ? {
            ...current,
            messages: current.messages.filter((item) => item.role !== "user" || item.id !== optimisticMessageId),
          } : current);
        }
        if (autoNameFirstMessage || streamRunId) {
          void refreshSession(submittedSessionId).catch(() => undefined);
        }
      }
    } finally {
      if (runAbortControllers.current.get(submittedSessionId) === controller) {
        runAbortControllers.current.delete(submittedSessionId);
      }
      if (!queuedBehindActiveRun) updateSessionStreamCount(submittedSessionId, -1);
      if (autoNameFirstMessage) {
        void followSessionTitleRefinement({
          loadSession: (sessionId) => client.getSession(sessionId),
          onUpdate: syncSessionSummary,
          provisionalTitle,
          sessionId: submittedSessionId,
          startedAt: titleRefinementStartedAt,
        });
      }
    }
  }

  async function cancelQueuedRun(run: SessionRun): Promise<void> {
    if (!session || run.status !== "queued" || cancellingQueuedRunIds.has(run.id)) return;
    setCancellingQueuedRunIds((current) => new Set(current).add(run.id));
    try {
      const cancelled = await client.cancelRun(run.sessionId, run.id);
      const nextRuns = upsertSessionRunSnapshot(run.sessionId, cancelled);
      if (shouldApplySessionScopedUpdate(run.sessionId, activeSessionIdRef.current)) setSessionRuns(nextRuns);
      setError(undefined);
      const toast = queuedCancelToast(cancelled.status);
      pushToast(toast.tone, toast.title, toast.detail);
      if (shouldApplySessionScopedUpdate(run.sessionId, activeSessionIdRef.current)) {
        void refreshSession(run.sessionId).catch((reason: Error) => {
          if (shouldApplySessionScopedUpdate(run.sessionId, activeSessionIdRef.current)) setError(reason);
        });
      }
    } catch (reason) {
      if (shouldApplySessionScopedUpdate(run.sessionId, activeSessionIdRef.current)) {
        setError(reason instanceof Error ? reason : t("error.cancelQueuedRun"));
      }
    } finally {
      setCancellingQueuedRunIds((current) => {
        if (!current.has(run.id)) return current;
        const next = new Set(current);
        next.delete(run.id);
        return next;
      });
    }
  }

  async function summarizeRunAsSkill(run: SessionRun): Promise<void> {
    if (!session || !canSummarizeRunAsSkill(run) || skillEvolutionSourceRunIds.has(run.id)) return;
    if (!session.modelId || !models.find((item) => item.id === session.modelId)?.hasApiToken) {
      setError(t("error.skillEvolutionModelRequired"));
      return;
    }
    const writableLibraries = skillLibraries.filter((library) => library.id !== BUILT_IN_SKILL_LIBRARY_ID);
    if (!writableLibraries.length) {
      setError(t("error.skillLibraryRequired"));
      return;
    }
    setSkillEvolutionSourceRunIds((current) => new Set(current).add(run.id));
    try {
      const queued = await client.createSkillEvolutionRun(session.id, run.id);
      const nextRuns = upsertSessionRunSnapshot(session.id, queued);
      setSessionRuns(nextRuns);
      syncSessionRunActivity(session.id, nextRuns);
      watchSkillEvolutionRun(session.id, queued.id);
      setIsFollowingOutput(true);
      setError(undefined);
      pushToast("info", t("app.skillProposalQueued"), t("app.skillProposalQueuedDetail", { id: run.id.slice(0, 8) }));
      await refreshSession(session.id);
    } catch (reason) {
      setError(reason instanceof Error ? reason : t("error.queueSkillEvolution"));
    } finally {
      setSkillEvolutionSourceRunIds((current) => {
        if (!current.has(run.id)) return current;
        const next = new Set(current);
        next.delete(run.id);
        return next;
      });
    }
  }

  function watchSkillEvolutionRun(sessionId: string, runId: string): void {
    const key = `${sessionId}:${runId}`;
    if (skillEvolutionRunAbortControllers.current.has(key)) return;
    const controller = new AbortController();
    skillEvolutionRunAbortControllers.current.set(key, controller);
    let terminalSnapshot: SessionRun | undefined;
    const reconcile = async (): Promise<void> => {
      if (!shouldApplySessionScopedUpdate(sessionId, activeSessionIdRef.current)) return;
      try {
        await refreshSession(sessionId);
        // The event stream is durable evidence and can be newer than a list
        // response served while the terminal transition is still propagating.
        // Re-apply that terminal snapshot after the best-effort refresh so a
        // stale list response cannot turn the record live again.
        if (terminalSnapshot) {
          const nextRuns = upsertSessionRunSnapshot(sessionId, terminalSnapshot);
          if (shouldApplySessionScopedUpdate(sessionId, activeSessionIdRef.current)) setSessionRuns(nextRuns);
        }
      } catch (reason) {
        if (!isAbortError(reason) && shouldApplySessionScopedUpdate(sessionId, activeSessionIdRef.current)) {
          setError(reason instanceof Error ? reason : t("error.resumeRunEvents"));
        }
      }
    };
    void client.subscribeRunEvents(
      sessionId,
      runId,
      0,
      (streamEvent) => {
        if (streamEvent.type !== "run.queued" && streamEvent.type !== "run.status") return;
        if (streamEvent.run.id !== runId) return;
        if (isTerminalRunStatus(streamEvent.run.status)) terminalSnapshot = streamEvent.run;
        const nextRuns = upsertSessionRunSnapshot(sessionId, streamEvent.run);
        if (shouldApplySessionScopedUpdate(sessionId, activeSessionIdRef.current)) setSessionRuns(nextRuns);
      },
      controller.signal,
    ).then(reconcile).catch(async (reason) => {
      if (!isAbortError(reason)) await reconcile();
    }).finally(() => {
      if (skillEvolutionRunAbortControllers.current.get(key) === controller) {
        skillEvolutionRunAbortControllers.current.delete(key);
      }
    });
  }

  async function stopRun(sessionId = activeSessionId): Promise<void> {
    const hasAgentRun = Boolean(sessionId && runningSessionIds.has(sessionId));
    if (!sessionId || !hasAgentRun || stoppingSessionIds.has(sessionId)) return;
    setStoppingSessionIds((current) => new Set(current).add(sessionId));
    // The main run stream clears this state on its terminal event. Reviewer
    // cancellation is deliberately handled by its own independent state.
    await requestRunStop({
      cancelRun: (target) => client.cancelCurrentRun(target),
      controllers: runAbortControllers.current,
      onStreamAbort: (target) => {
        void refreshSession(target).catch((reason: Error) => {
          if (shouldApplySessionScopedUpdate(target, activeSessionIdRef.current)) setError(reason);
        });
      },
      sessionId,
    });
  }

  async function openWorkspaceFile(file: WorkspaceFile): Promise<void> {
    if (!activeSessionId) return;
    // Source identity comes from this workspace-tree entry, not from preview metadata.
    try {
      await openWorkspacePath(file.path);
    } catch (reason) {
      setError(reason instanceof Error ? reason : t("error.openFile"));
    }
  }

  async function openWorkspaceFileProvenance(file: WorkspaceFile): Promise<void> {
    if (!activeSessionId) return;
    const sessionId = activeSessionId;
    setWorkspaceFileProvenanceTarget({ file, sessionId });
    try {
      const provenance = await client.getWorkspaceFileProvenance(sessionId, file.path);
      setWorkspaceFileProvenanceTarget((current) => current?.sessionId === sessionId && current.file.path === file.path
        ? { ...current, provenance }
        : current);
    } catch (reason) {
      const error = reason instanceof Error ? reason.message : t("error.loadFileProvenance");
      setWorkspaceFileProvenanceTarget((current) => current?.sessionId === sessionId && current.file.path === file.path
        ? { ...current, error }
        : current);
    }
  }

  function openArtifact(artifact: ScientificArtifact): void {
    if (!activeSessionId) {
      pushToast("info", t("app.artifactRetained"), t("app.artifactRetainedDetail"));
      return;
    }
    setArtifactModalVersion(undefined);
    // Pin the graph reads to this artifact's own Session (the artifact list is
    // project-scoped, so the artifact may live in a different Session than
    // activeSessionId — see artifactModalSessionId note above).
    setArtifactModalSessionId(artifact.createdInSessionId || undefined);
    setArtifactModalName(artifact.name);
  }

  function openArtifactVersion(artifact: ScientificArtifact, version: SessionArtifactOutput["version"]): void {
    setArtifactModalVersion(version.version);
    setArtifactModalSessionId(version.sessionId || undefined);
    setArtifactModalName(artifact.name);
  }

  async function deleteArtifact(artifact: ScientificArtifact): Promise<void> {
    if (!activeProjectId) return;
    await client.deleteProjectArtifact(activeProjectId, artifact.id);
    setArtifacts((current) => current.filter((candidate) => candidate.id !== artifact.id));
    setArtifactOutputs((current) => current.filter((candidate) => candidate.artifact.id !== artifact.id));
    setSelectedArtifactIds((current) => {
      const next = new Set(current);
      next.delete(artifact.id);
      return next;
    });
    if (artifactModalName === artifact.name) {
      setArtifactModalName(undefined);
      setArtifactModalVersion(undefined);
      setArtifactModalSessionId(undefined);
    }
    pushToast("success", t("app.artifactDeleted"), artifact.name);
  }

  function changeArtifactSelection(items: readonly ScientificArtifact[], selected: boolean): void {
    setSelectedArtifactIds((current) => {
      const next = new Set(current);
      for (const item of items) {
        if (selected) next.add(item.id);
        else next.delete(item.id);
      }
      return next;
    });
  }

  function exitArtifactSelection(): void {
    setArtifactSelectionMode(false);
    setSelectedArtifactIds(new Set());
  }

  function changeWorkspaceFileSelection(items: readonly WorkspaceFile[], selected: boolean): void {
    setSelectedWorkspaceFilePaths((current) => {
      const next = new Set(current);
      for (const item of items) {
        if (selected) next.add(item.path);
        else next.delete(item.path);
      }
      return next;
    });
  }

  function exitWorkspaceFileSelection(): void {
    setWorkspaceFileSelectionMode(false);
    setSelectedWorkspaceFilePaths(new Set());
  }

  async function downloadSelectedArtifacts(): Promise<void> {
    if (!activeProjectId || artifactArchiveBusy) return;
    const selected = sessionArtifacts.filter((artifact) => selectedArtifactIds.has(artifact.id));
    const countLimitError = artifactArchiveLimitError(selected.length, 0);
    if (!selected.length || countLimitError) {
      if (countLimitError) pushToast("error", t("artifact.archiveFailed"), countLimitError);
      return;
    }

    setArtifactArchiveBusy(true);
    try {
      const metadataResults = await Promise.allSettled(selected.map(async (artifact) => {
        const name = normalizeArtifactArchivePath(artifact.name);
        const versions = await client.listProjectArtifactVersions(activeProjectId, artifact.id);
        const version = versions.find((item) => item.version === artifact.currentVersion) ?? versions.at(-1);
        if (!version) throw new Error(translateActive("error.artifactNoVersion"));
        return { artifact, name, version };
      }));
      if (metadataResults.some((result) => result.status === "rejected" && isAuthFailure(result.reason))) return;
      const metadata = metadataResults.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
      let skipped = metadataResults.length - metadata.length;
      const archiveNames = new Set<string>();
      const uniqueMetadata = metadata.filter((item) => {
        if (archiveNames.has(item.name)) {
          skipped += 1;
          return false;
        }
        archiveNames.add(item.name);
        return true;
      });
      const sizeLimitError = artifactArchiveLimitError(
        selected.length,
        uniqueMetadata.reduce((total, item) => total + item.version.content.size, 0),
      );
      if (sizeLimitError) {
        pushToast("error", t("artifact.archiveFailed"), sizeLimitError);
        return;
      }

      const contentResults = await Promise.allSettled(uniqueMetadata.map(async ({ name, version }) => {
        const blob = await client.readProjectArtifactVersion(activeProjectId, version.id);
        return { content: new Uint8Array(await blob.arrayBuffer()), name };
      }));
      if (contentResults.some((result) => result.status === "rejected" && isAuthFailure(result.reason))) return;
      const entries = contentResults.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
      skipped += contentResults.length - entries.length;
      if (!entries.length) {
        pushToast("error", t("artifact.archiveFailed"), t("artifact.archiveSkipped", { count: skipped }));
        return;
      }
      const contentSizeLimitError = artifactArchiveLimitError(
        entries.length,
        entries.reduce((total, entry) => total + entry.content.byteLength, 0),
      );
      if (contentSizeLimitError) {
        pushToast("error", t("artifact.archiveFailed"), contentSizeLimitError);
        return;
      }

      const archive = await createArtifactArchive(entries);
      downloadBlob(artifactArchiveBlob(archive), "artifacts.zip");
      if (skipped) pushToast("info", t("artifact.archiveReady"), t("artifact.archiveSkipped", { count: skipped }));
      else pushToast("success", t("artifact.archiveReady"), t("app.selectedArtifacts", { count: entries.length }));
    } catch (reason) {
      if (!isAuthFailure(reason)) pushToast("error", t("artifact.archiveFailed"), reason instanceof Error ? reason.message : undefined);
    } finally {
      setArtifactArchiveBusy(false);
    }
  }

  function openGlobalSearch(): void {
    setSidebarDrawerOpen(false);
    setGlobalSearchOpen(true);
    setGlobalSearchQuery("");
  }

  function openUsageView(): void {
    setWorkspaceView("usage");
  }

  // Usage data follows the view: opening the Usage page from the sidebar, from
  // a URL (`/usage`) or via back/forward all load through this one effect.
  useEffect(() => {
    if (workspaceView !== "usage") return;
    let active = true;
    void refreshUsageData().catch((reason: Error) => {
      if (active) setError(reason instanceof Error ? reason : t("error.loadModelUsage"));
    });
    return () => { active = false; };
  }, [refreshUsageData, setError, workspaceView]);

  async function exportUsageAnalytics(format: "csv" | "json", displayCurrency: "CNY" | "USD"): Promise<void> {
    const blob = await client.exportModelUsageAnalytics(format, { ...usageAnalyticsFilters(usageFilters), displayCurrency });
    downloadBlob(blob, `model-usage-analytics.${format}`);
  }

  async function openSessionFromUsage(sessionId: string): Promise<void> {
    const match = workbenchIndex.find((item) => item.sessionId === sessionId)
      ?? (await client.searchWorkbench(sessionId)).results.find((item) => item.sessionId === sessionId);
    setWorkspaceView("session");
    if (!match?.projectId) {
      setActiveSessionId(sessionId);
      await refreshSession(sessionId);
      return;
    }
    setActiveProjectId(match.projectId);
    setSessionListState("all");
    try {
      const items = await client.listSessions(match.projectId, "all");
      setSessions(items);
      setActiveSessionId(sessionId);
      await refreshSession(sessionId);
    } catch (reason) {
      setError(reason instanceof Error ? reason : t("error.openSessionFromUsage"));
    }
  }

  async function navigateToSearchResult(result: WorkbenchSearchResult): Promise<void> {
    setGlobalSearchOpen(false);
    setWorkspaceView("session");
    setActiveProjectId(result.projectId);
    if (result.kind === "project") return;
    setSessionListState("all");
    try {
      const items = await client.listSessions(result.projectId, "all");
      setSessions(items);
      const targetSessionId = result.sessionId && items.some((item) => item.id === result.sessionId)
        ? result.sessionId
        : items[0]?.id;
      setActiveSessionId(targetSessionId);
      if (result.kind === "artifact" && result.path) {
        setArtifactModalVersion(undefined);
        setArtifactModalName(result.path);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason : t("error.openSearchResult"));
    }
  }

  function selectComposerSuggestion(suggestion: ComposerSuggestion): void {
    const cursor = composerTextarea.current?.selectionStart ?? message.length;
    const trigger = getComposerTrigger(message, cursor);
    if (!trigger) return;
    // Typing goes on behind what was inserted, not at the start of the box.
    const placeCaret = (position: number) => requestAnimationFrame(() => {
      const textarea = composerTextarea.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(position, position);
    });
    if (suggestion.command) {
      setMessage(insertComposerCommand(message, trigger, suggestion.command, cursor));
      placeCaret(composerInsertionCaret(trigger, suggestion.command));
      return;
    }
    setMessage(insertComposerReference(message, trigger, suggestion.reference, cursor));
    setComposerReferences((current) => current.some((reference) =>
      reference.kind === suggestion.reference.kind && reference.id === suggestion.reference.id)
      ? current
      : [...current, suggestion.reference]);
    placeCaret(composerInsertionCaret(trigger, composerReferenceToken(suggestion.reference)));
  }

  function removeComposerReference(reference: ComposerReference): void {
    const token = composerReferenceToken(reference);
    setComposerReferences((current) => current.filter((candidate) =>
      candidate.kind !== reference.kind || candidate.id !== reference.id));
    setMessage((current) => current.replace(`${token} `, "").replace(token, ""));
  }

  function removeComposerCommand(command: ComposerCommandSuggestion): void {
    setMessage((current) => removeSkillAuthoringCommand(current, command.command));
    requestAnimationFrame(() => composerTextarea.current?.focus());
  }

  const activeProject = projects.find((project) => project.id === activeProjectId);
  const selectedRunnerIds = activeProject && session ? effectiveRunnerIds(activeProject, session, ["local", ...remoteHosts.map(host => host.id)]) : [];
  const selectedRunnerNames = selectedRunnerIds.map((id) => id === "local" ? t("remote.localRunner")
    : remoteHosts.find((host) => host.id === id)?.runnerName ?? remoteHosts.find((host) => host.id === id)?.alias ?? id);
  // The Project/Session behind the scoped settings dialog, for the remote-compute sections.
  const scopedSettingsProject = settingsTarget?.kind === "project"
    ? projects.find((project) => project.id === settingsTarget.id)
    : undefined;
  const scopedSettingsSession = settingsTarget?.kind === "session"
    ? (session?.id === settingsTarget.id ? session : sessions.find((item) => item.id === settingsTarget.id))
    : undefined;
  const scopedSettingsSessionProject = scopedSettingsSession
    ? projects.find((project) => project.id === scopedSettingsSession.projectId)
    : undefined;
  const activeModel = models.find((item) => item.id === session?.modelId);
  useEffect(() => {
    const pending = pendingConfigurationContinuation.current;
    if (!pending) return;
    if (session?.id !== pending.sessionId) {
      pendingConfigurationContinuation.current = undefined;
      setConfigurationReceipt((current) => current?.sessionId === pending.sessionId
        ? { ...current, continuation: "failed" } : current);
      return;
    }
    if (session.modelId !== pending.modelId || !models.some((model) => model.id === pending.modelId)) return;
    pendingConfigurationContinuation.current = undefined;
    if (message.trim() !== pending.content) {
      setConfigurationReceipt((current) => current?.sessionId === pending.sessionId
        ? { ...current, continuation: "failed" } : current);
      return;
    }
    // Wait until React has committed the model-bound composer before using its
    // normal submit path. The draft never becomes a synthetic chat message.
    const ticket = crypto.randomUUID();
    scheduledConfigurationSubmission.current = ticket;
    requestAnimationFrame(() => {
      if (scheduledConfigurationSubmission.current !== ticket) return;
      scheduledConfigurationSubmission.current = undefined;
      if (activeSessionIdRef.current === pending.sessionId && latestMessageRef.current.trim() === pending.content)
        composerTextarea.current?.form?.requestSubmit();
      else setConfigurationReceipt(current => current?.sessionId === pending.sessionId ? { ...current, continuation: "failed" } : current);
    });
  }, [message, models, session?.id, session?.modelId]);
  const activeThinkingControls = modelThinkingControls(activeModel, modelProviders);
  const requestedThinkingMode = session?.thinkingMode ?? activeModel?.thinkingMode ?? "auto";
  const requestedThinkingEffort = session?.thinkingEffort ?? activeModel?.thinkingEffort ?? "high";
  const constrainedActiveThinking = constrainCatalogThinking(activeModel?.model ?? "", requestedThinkingMode, requestedThinkingEffort);
  const activeThinkingMode = activeThinkingControls.modes.includes(requestedThinkingMode)
    ? requestedThinkingMode
    : constrainedActiveThinking.mode;
  const activeThinkingEffort = activeThinkingControls.efforts.includes(requestedThinkingEffort)
    ? requestedThinkingEffort
    : constrainedActiveThinking.effort;
  const activeThinkingSummary = !activeModel || !activeThinkingControls.supported
    ? undefined
    : activeThinkingMode === "enabled"
      ? activeThinkingEffort
      : activeThinkingMode === "disabled"
        ? t("composer.modelPicker.thinkingOff")
        : t("settings.thinkingMode.auto");
  useEffect(() => {
    if (!session || !activeModel || isRunning || session.archivedAt || isEvidenceSessionReadOnly(session)) return;
    const changes = normalizeSessionThinking(
      activeModel,
      modelProviders,
      session.thinkingMode,
      session.thinkingEffort,
    );
    if (!Object.keys(changes).length) return;
    const key = `${session.id}:${session.modelId}:${session.thinkingMode}:${session.thinkingEffort}`;
    if (thinkingNormalizationInFlight.current === key) return;
    thinkingNormalizationInFlight.current = key;
    void client.updateSession(session.id, changes)
      .then((updated) => {
        syncSessionSummary(updated);
        setError(undefined);
      })
      .catch((reason: unknown) => setError(reason instanceof Error ? reason : t("error.updateSession")))
      .finally(() => {
        if (thinkingNormalizationInFlight.current === key) thinkingNormalizationInFlight.current = undefined;
      });
    // This effect deliberately follows persisted Session/model facts; the
    // update callbacks themselves are stable App operations, not triggers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeModel, client, isRunning, modelProviders, session?.archivedAt, session?.researchSnapshot, session?.id, session?.modelId, session?.thinkingEffort, session?.thinkingMode]);
  useEffect(() => {
    if (!showConfig) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      cancelSystemSettings();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
    // The handler must observe the Provider draft state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerDraftDirty, showConfig]);

  const sessionUsageBreakdown = sessionUsage
    ? usageInOutLabel(sessionUsage.totals)
    : "";
  const runUsageByRunId = useMemo(() => {
    const byRun = new Map<string, { bucket: ModelUsageBucket; runId: string }>();
    if (!sessionUsage) return byRun;
    for (const bucket of sessionUsage.byRun) {
      byRun.set(bucket.key, { bucket, runId: bucket.key });
    }
    return byRun;
  }, [sessionUsage]);
  const messageUsageByMessageId = useMemo(() => {
    const byMessage = new Map<string, { bucket: ModelUsageBucket; runId: string }>();
    for (const run of sessionRuns) {
      if (!run.assistantMessageId) continue;
      const usage = runUsageByRunId.get(run.id);
      if (usage) byMessage.set(run.assistantMessageId, usage);
    }
    return byMessage;
  }, [runUsageByRunId, sessionRuns]);
  const displayedMessages = session?.messages.filter((item) => item.id !== timelineMessageId) ?? [];
  const sessionReplayTimelines = (session?.id ? replayTimelines[session.id] : undefined) ?? {};
  const openSubagent = openSubagentId
    ? findTimelineSubagent(runTimeline, openSubagentId)
      ?? Object.values(sessionReplayTimelines)
        .map((timeline) => findTimelineSubagent(timeline.entries, openSubagentId))
        .find((candidate) => candidate !== undefined)
      ?? subagents.find((candidate) => candidate.id === openSubagentId)
    : undefined;
  const openSubagentSpecialistId = openSubagent?.specialistId ?? openSubagent?.input.specialistId;
  const openSubagentSpecialistName = openSubagentSpecialistId
    ? specialists.find((specialist) => specialist.id === openSubagentSpecialistId)?.name ?? openSubagentSpecialistId
    : undefined;
  const activeTimelineRunId = activeRunTimeline?.runId;
  const activeTimelineSubagentIds = collectTimelineSubagentIds(runTimeline);
  const replayTimelineSubagentIds = new Map(Object.entries(sessionReplayTimelines).map(([runId, timeline]) =>
    [runId, collectTimelineSubagentIds(timeline.entries)]));
  const latestPlannedRunId = [...sessionRuns]
    .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt))
    .findLast((run) => plans.some((plan) => plan.runId === run.id))?.id;
  const workspacePlanRunId = activeTimelineRunId ?? latestPlannedRunId;
  const workspacePlans = workspacePlanRunId
    ? plans.filter((plan) => plan.runId === workspacePlanRunId)
    : [];
  const replayedRunIds = new Set(Object.keys(sessionReplayTimelines).filter((runId) => runId !== activeTimelineRunId));
  const conversationBlocks = buildConversationBlocks(displayedMessages, sessionRuns, replayedRunIds);
  const formalReply = (message: ChatMessage) => message.role === "assistant" && (!message.kind || message.kind === "message")
    && Boolean(message.content.trim()) && !sessionRuns.some((run) => run.assistantMessageId === message.id && run.status !== "completed");
  const renderBranchBoundary = (messageId: string) => session?.conversationBranch?.inheritedMessageId === messageId
    ? <ConversationBranchBoundary key={`${session.id}:${messageId}`} branch={session.conversationBranch} onReturn={returnToBranchSource} /> : null;
  const renderReplayReplyActions = (runId: string | undefined) => {
    if (!session || !runId) return null;
    const run = sessionRuns.find((item) => item.id === runId);
    const message = session.messages.find((item) => item.id === run?.assistantMessageId);
    if (!message || !formalReply(message) || run?.status !== "completed") return null;
    return <div id={messageAnchorId(message.id)} tabIndex={-1} className="replayed-reply-actions">
      <div className="message-actions"><CopyButton getText={() => message.content} label={t("app.copyMessage")} /><ForkMessageButton key={message.id} client={client} sessionId={session.id} messageId={message.id}
        disabled={isRunning || sessionEvidenceLocked} onCreated={openResearchContinuation} /></div>
      {renderBranchBoundary(message.id)}
    </div>;
  };
  const timelinePermissionRequestIds = collectTimelinePermissionRequestIds([
    ...runTimeline,
    ...Object.values(sessionReplayTimelines).flatMap((timeline) => timeline.entries),
  ]);
  // A download awaiting approval offers that decision on its own card, so the
  // generic approvals panel would repeat it. Keep one entry point per download.
  const downloadApprovalRequestIds = new Set(downloadPlans
    .filter((plan) => plan.state === "awaiting_approval" && plan.permissionRequestId)
    .map((plan) => plan.permissionRequestId));
  const queuedRuns = sessionRuns.filter((run) => run.status === "queued");
  // Timeline activity cards (subagents, remote jobs, permission prompts, and
  // result previews) are attributed to the run that produced them and rendered right
  // after that run's conversation block instead of piling up below the whole
  // flow. Plans are projected independently into the right-hand Workspace.
  // The run currently streaming or replaying keeps its cards right after its
  // timeline, which is already the chronological end of the flow.
  const runActivityGroups = groupRunActivity(sessionRuns, {
    downloadCandidates,
    downloadJobs,
    downloadPlans,
    permissionRequests: permissionRequests.filter((request) => !timelinePermissionRequestIds.has(request.id)
      && !downloadApprovalRequestIds.has(request.id)),
    plans: [],
    previewFiles: [],
    remoteJobs,
    subagents,
  }, session?.id ? runChangedPaths[session.id] ?? {} : {}, mcpInvocations);
  const artifactOutputsByRun = groupArtifactOutputsByRun(artifactOutputs, sessionRuns, subagents);
  const displayedMessageIds = new Set(displayedMessages.map((item) => item.id));
  const activityGroupsByTimelineRun = new Map<string, RunActivityGroup[]>();
  const activityGroupsByMessage = new Map<string, RunActivityGroup[]>();
  const tailActivityGroups: RunActivityGroup[] = [];
  for (const group of runActivityGroups) {
    if (group.runId && group.runId === activeTimelineRunId) {
      tailActivityGroups.push(group);
    } else if (group.runId && replayedRunIds.has(group.runId)) {
      const anchored = activityGroupsByTimelineRun.get(group.runId) ?? [];
      anchored.push(group);
      activityGroupsByTimelineRun.set(group.runId, anchored);
    } else if (group.anchorMessageId && displayedMessageIds.has(group.anchorMessageId)) {
      const anchored = activityGroupsByMessage.get(group.anchorMessageId) ?? [];
      anchored.push(group);
      activityGroupsByMessage.set(group.anchorMessageId, anchored);
    } else {
      // Historical items without a usable anchor degrade to the tail.
      tailActivityGroups.push(group);
    }
  }
  const artifactOutputAnchors = anchorArtifactOutputs(artifactOutputsByRun, sessionRuns, {
    activeTimelineRunId,
    displayedMessageIds,
    replayedRunIds,
  });
  function renderConversationOutputs(outputs: readonly SessionArtifactOutput[] = []): ReactNode {
    return <ConversationArtifactList outputs={outputs} onOpen={openArtifactVersion} />;
  }
  const sessionEvidenceLocked = isEvidenceSessionReadOnly(session);
  const sessionArchived = Boolean(session?.archivedAt);
  const sessionReadOnly = sessionArchived || sessionEvidenceLocked;
  const sessionPending = Boolean(activeSessionId) && session?.id !== activeSessionId;
  const sessionArtifacts = artifactsForSession(artifacts, activeSessionId, artifactOutputs);
  const artifactGroups = groupArtifactsBySession({
    artifacts: sessionArtifacts,
    catalogProjectId: artifactSessionCatalogProjectId,
    deletedSessionLabel: t("app.deletedSession"),
    projectId: activeProjectId,
    sessions: artifactSessions,
  });
  const activeProjectLabel = activeProject
    ? resourceLabelWithDraft(renameTarget, renameDraft, "project", activeProject.id, activeProject.name)
    : t("app.workspace");
  // A new session is stored as UNTITLED_SESSION_TITLE until it is named. Multiple
  // such sessions receive display-only ordinals without changing that sentinel.
  const sessionTitle = (
    item: Pick<Session, "updatedAt" | "id" | "title">,
    candidates = artifactSessions,
  ) => sessionDisplayTitle(item, candidates, t("app.untitledSession"));
  const activeSessionLabel = session
    ? resourceLabelWithDraft(renameTarget, renameDraft, "session", session.id, sessionTitle(session))
    : t("app.startResearchSession");
  const mainProjectRenameTarget = activeProject
    && renameTarget?.kind === "project"
    && renameTarget.id === activeProject.id
    && renameTarget.location === "main"
    ? renameTarget
    : undefined;
  const mainSessionRenameTarget = session
    && renameTarget?.kind === "session"
    && renameTarget.id === session.id
    && renameTarget.location === "main"
    ? renameTarget
    : undefined;
  const composerRunAction = resolveComposerRunAction({
    activeSessionId,
    hasModel: Boolean(activeModel),
    message,
    modelsAvailable: models.length > 0,
    runningSessionIds,
    sessionArchived: sessionReadOnly,
    stoppingSessionIds,
  });
  const automaticReviewComposer = automaticReviewComposerState({
    reviewerSettings: reviewerSpecialistSettings,
    sessionAutomaticReviewEnabled: session?.reviewerAutomaticReviewEnabled ?? false,
  });
  const showModelConfigurationCard = configurationRequests.some(item => item.sessionId === session?.id && item.capabilityId.startsWith("model.") && !["applied", "dismissed", "cancelled", "expired"].includes(item.state));
  const { continuationByNoticeId, visibleRequests: visibleConnectorConfigurationRequests } = connectorConfigurationPresentation(
    connectorConfigurationRequests, sessionRuns, session?.messages ?? [], session?.id,
  );
  const connectorConfigurationRequestById = new Map(connectorConfigurationRequests.map((request) => [request.id, request]));
  const { byNoticeId: genericConfigurationByNoticeId, suppressedNoticeIds: suppressedConfigurationNoticeIds, visibleRequests: visibleConfigurationRequests } = genericConfigurationPresentation(
    configurationRequests, session?.messages ?? [], continuationByNoticeId, session?.id,
  );
  function renderConfigurationRequest(request: ConfigurationRequestView) {
    return <ConfigurationRequestCard
      key={request.id}
      request={request}
      onOpenModelSettings={() => openSystemSettings("models")}
      readOnly={sessionArchived}
      onStopTask={request.runId ? async () => { await client.cancelRun(request.sessionId, request.runId!); await refreshSession(request.sessionId); } : undefined}
      runActive={sessionRuns.some((run) => run.id === request.runId && run.status !== "blocked" && isActiveRunStatus(run.status))}
      onUpdate={receiveConfigurationRequest}
      onUnavailable={() => setConfigurationRequests((items) => items.filter((item) => item.id !== request.id))}
      actions={{
        consent: (input, key) => client.consentConfigurationEndpoint(request.sessionId, request.id, input, key),
        securityConsent: (input, key) => client.consentConfigurationSecurity(request.sessionId, request.id, input, key),
        preview: (input, key) => client.previewConfigurationRequest(request.sessionId, request.id, input, key),
        credential: (input, key) => client.submitConfigurationCredential(request.sessionId, request.id, input, key),
        decide: (input, key) => client.decideConfigurationRequest(request.sessionId, request.id, input, key),
        query: () => client.getConfigurationRequest(request.sessionId, request.id),
        confirmSettings: (input, key) => client.confirmConfigurationSettings(request.sessionId, request.id, input, key),
        continue: (key) => client.continueConfigurationRequest(request.sessionId, request.id, key),
        reversal: (key) => client.reverseConfigurationRequest(request.sessionId, request.id, key),
      }} />;
  }
  const composerTrigger = getComposerTrigger(message, composerTextarea.current?.selectionStart ?? message.length);
  const selectedComposerCommands = selectedSkillAuthoringCommands(message);
  const composerSuggestions: ComposerSuggestion[] = !composerTrigger ? [] : composerTrigger.symbol === "@"
    ? artifacts.map((artifact) => ({
      detail: `${artifact.kind} · ${artifactOriginLabel(artifact.origin, t)} · v${artifact.currentVersion}`,
      reference: {
        createdInSessionTitle: artifact.createdInSessionTitle,
        id: artifact.id,
        kind: "artifact",
        label: artifact.name,
        origin: artifact.origin,
        path: artifact.name,
        projectId: artifact.projectId,
        sessionId: artifact.createdInSessionId,
      },
    }))
    : composerTrigger.symbol === "#"
      ? workbenchIndex.filter((result) => result.kind === "session" && result.sessionId).map((result) => ({
        detail: result.detail,
        reference: {
          id: result.sessionId!,
          kind: "session",
          label: result.label,
          projectId: result.projectId,
          sessionId: result.sessionId,
        },
      }))
      : [
        ...SKILL_AUTHORING_COMMANDS,
        ...composerSkillSuggestions(skills, session?.enabledSkillIds)
          .filter((suggestion) => suggestion.reference?.id !== "skill-creator"),
      ];
  const sidebarResourceClass = !activeProject
    ? "sidebar-resources"
    : projectsExpanded && sessionsExpanded
      ? "sidebar-resources both-expanded"
      : projectsExpanded
        ? "sidebar-resources projects-expanded"
        : sessionsExpanded
          ? "sidebar-resources sessions-expanded"
          : "sidebar-resources both-collapsed";

  function toggleActivityCard(id: string, expanded: boolean): void {
    setActivityCardExpansion((current) => setActivityCardExpanded(current, id, expanded));
  }

  function resizeWorkspace(value: number): void {
    const maxWidth = measureWorkspaceMaxWidth();
    setWorkspaceMaxWidth(maxWidth);
    setWorkspaceWidth(clampWorkspaceWidth(value, maxWidth));
  }

  async function prepareGovernedDownload(item: GovernedDownloadCandidate): Promise<void> {
    if (!session) return;
    try {
      const created = await client.createMcpArtifactPlan(session.id, {
        candidateId: item.candidate.id,
        destination: { path: `downloads/${item.candidate.logicalName}`, type: "workspace" },
        mcpInvocationId: item.invocationId,
      });
      // The consent policy may have answered this click with a new permission.
      // No Agent event stream covers a manual click, so adopt the request the
      // response already carries instead of waiting for a poll or a reload.
      if (created.permissionRequest) reconcilePermissionSnapshots(session.id, [created.permissionRequest]);
      await refreshGovernedDownloads(session.id);
    } catch (error) {
      reportError(error instanceof Error ? error : t("error.prepareDownload"));
    }
  }

  async function actOnGovernedDownload(job: ArtifactJob, action: "cancel" | "retry"): Promise<void> {
    if (!session) return;
    try {
      if (action === "cancel") await client.cancelMcpArtifactJob(session.id, job.id);
      else await client.retryMcpArtifactJob(session.id, job.id);
      await refreshGovernedDownloads(session.id);
    } catch (error) {
      reportError(error instanceof Error ? error : action === "cancel" ? t("error.cancelArtifactJob") : t("error.retryArtifactJob"));
    }
  }

  function renderSkillEvolutionCard(sourceRun: SessionRun | undefined): ReactNode {
    if (!session || !canSummarizeRunAsSkill(sourceRun)) return null;
    const missingLibrary = !skillLibraries.some((library) => library.id !== BUILT_IN_SKILL_LIBRARY_ID);
    const summaryRun = skillSummaryRun(sessionRuns, sourceRun);
    const finished = summaryRun && isTerminalRunStatus(summaryRun.status);
    const busy = skillEvolutionSourceRunIds.has(sourceRun.id) || Boolean(summaryRun && !finished);
    if ((missingLibrary || sessionReadOnly || !session.modelId) && !busy && !summaryRun) return null;
    return <ProcessRecord key={sourceRun.id} active={!finished || busy} failed={Boolean(finished && summaryRun.status !== "completed")}
      label={summaryRun ? t("record.skillFinished", { status: summaryRun.status === "completed" ? t("subagent.status.completed") : summaryRun.status === "failed" ? t("subagent.status.failed") : summaryRun.status }) : t("app.summarizeAsSkill")}>
      <section aria-label={t("app.skillEvolutionAria")} className="skill-evolution-card" data-source-run-id={sourceRun.id}>
      <header><span><SparkleIcon size={16} /></span><div><strong>{t("app.summarizeAsSkill")}</strong><small>{t("app.skillLibraryDefault", { id: SELF_EVOLUTION_LIBRARY_ID })}</small></div></header>
      <button
        className="secondary-button"
        disabled={busy || sessionReadOnly || !session.modelId || missingLibrary}
        onClick={() => void summarizeRunAsSkill(sourceRun)}
        title={missingLibrary ? t("app.skillEvolutionNeedLibrary") : t("app.skillEvolutionQueueTooltip")}
        type="button"
      >{busy ? t("app.skillEvolutionQueuing") : t("app.createProposal")}</button>
      {finished && summaryRun.error ? <p role="alert">{summaryRun.error}</p> : null}
    </section></ProcessRecord>;
  }

  function renderRunActivityGroup(group: RunActivityGroup, timelineSubagentIds: ReadonlySet<string> = new Set()) {
    if (!session) return null;
    const failedRun = sessionRuns.find(run => run.id === group.runId && run.status === "failed");
    const footerSubagents = group.subagents.filter((subagent) => !timelineSubagentIds.has(subagent.id));
    return (
      <div className="run-activity-group" key={group.runId ?? "unattributed"}>
        {failedRun ? <ErrorDiagnosticActions title={t("error.runFailed")} detail={failedRun.error ?? ""} ids={{ runId: failedRun.id, sessionId: session.id }} /> : null}
        <SubagentCards expandedCards={activityCardExpansion} onToggleCard={toggleActivityCard} onOpenSubagent={(subagent) => setOpenSubagentId(subagent.id)} subagents={footerSubagents} />
        <PermissionCards expandedCards={activityCardExpansion} onDecision={decidePermission} onToggleCard={toggleActivityCard} requests={group.permissionRequests} />
        <RemoteJobsPanel busy={lifecycleBusy} expandedCards={activityCardExpansion} jobs={group.remoteJobs} onDecision={(job, decision) => void decideRemoteJob(job, decision)} onRefresh={(job) => void refreshRemoteJob(job)} onToggleCard={toggleActivityCard} />
        <GovernedDownloadCards
          candidates={group.downloadCandidates}
          expandedCards={activityCardExpansion}
          groupId={group.runId ?? "unattributed"}
          jobs={group.downloadJobs}
          onAction={actOnGovernedDownload}
          onDecision={decidePermission}
          onPrepare={prepareGovernedDownload}
          onToggleCard={toggleActivityCard}
          permissionRequests={permissionRequests}
          plans={group.downloadPlans}
        />

      </div>
    );
  }

  if (loginRoute) {
    return (
      <LoginPage
        onAuthenticated={() => {
          window.history.replaceState(null, "", "/");
          setAccountSession(readSession());
          setLoginRoute(false);
        }}
      />
    );
  }

  // The composer reports the sources the next run will use, so it needs the
  // bound Specialist's access mode, not only its connector list: `specific`
  // replaces the Session's selection instead of extending it.
  const boundSpecialist = session ? specialists.find((item) => item.id === session.specialistId) : undefined;

  return (
    <ErrorDiagnosticClient.Provider value={client}><RuntimeConfigClient.Provider value={client}><ResearchContinuationContext.Provider value={continuationTasks}><PluginWebHost client={client} projectId={activeProjectId} sessionId={activeSessionId}>
    <div className="app-shell">
      <button
        aria-controls="app-sidebar"
        aria-expanded={sidebarDrawerOpen}
        aria-label={t("app.openNavigation")}
        className="sidebar-drawer-toggle"
        onClick={() => setSidebarDrawerOpen(true)}
        ref={sidebarDrawerToggleRef}
        title={t("app.openNavigation")}
        type="button"
      ><MenuIcon size={18} /></button>
      {sidebarDrawerOpen ? <div className="sidebar-drawer-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setSidebarDrawerOpen(false); }} /> : null}
      <aside
        aria-label={sidebarDrawerOpen ? t("app.workbenchNavigation") : undefined}
        aria-modal={sidebarDrawerOpen ? "true" : undefined}
        className={sidebarDrawerOpen ? "sidebar drawer-open" : "sidebar"}
        id="app-sidebar"
        role={sidebarDrawerOpen ? "dialog" : undefined}
      >
        <div className="brand">
          <div className="brand-mark"><BrandIcon size={24} /></div>
          <div><strong>ScienceDiscovery</strong><span>{t("app.localRuntime")}</span></div>
          <button
            aria-label={t("app.closeNavigation")}
            className="icon-button sidebar-drawer-close"
            onClick={() => setSidebarDrawerOpen(false)}
            ref={sidebarDrawerCloseRef}
            title={t("app.closeNavigation")}
            type="button"
          ><CloseIcon size={18} /></button>
        </div>

        <div className={sidebarResourceClass} style={{ "--sidebar-split": `${sidebarSplit}%` } as CSSProperties}>
          <div className={projectsExpanded ? "sidebar-section projects" : "sidebar-section projects collapsed"}>
            <SidebarSectionHeader
              addDisabled={!projectsLoaded || !globalSettings}
              addLabel={t("sidebar.addProject")}
              count={projectsLoaded ? projects.length : undefined}
              expanded={projectsExpanded}
              label={t("sidebar.projects")}
              onAdd={openProjectCreation}
              onToggle={() => { setOpenProjectMenuId(undefined); setProjectsExpanded((current) => !current); }}
              panelId="projects-panel-content"
            />
            {projectsExpanded ? <div className="sidebar-panel-content" id="projects-panel-content">
              <div className="nav-list">
              {!projectsLoaded ? <SkeletonRows className="nav-skeleton" count={3} /> : projects.map((project) => {
                const target = { id: project.id, kind: "project" as const, label: project.name };
                const inlineTarget = renameTarget?.kind === "project"
                  && renameTarget.id === project.id
                  && renameTarget.location === "sidebar"
                  ? renameTarget
                  : undefined;
                const label = resourceLabelWithDraft(renameTarget, renameDraft, "project", project.id, project.name);
                return <div className="nav-resource" key={project.id}>
                  {inlineTarget ? <div className={project.id === activeProjectId ? "nav-item nav-item-inline-editor active" : "nav-item nav-item-inline-editor"}>
                    <span className="nav-icon"><ProjectIcon size={16} /></span>
                    <InlineRenameInput
                      ariaLabel={t("app.renameProjectAria", { name: project.name })}
                      className="nav-inline-rename"
                      disabled={renameSavingKeys.has(resourceTargetKey(inlineTarget))}
                      onChange={setRenameDraft}
                      onCommit={(value) => void commitInlineRename(inlineTarget, value)}
                      value={renameDraft}
                    />
                  </div> : <button
                    className={project.id === activeProjectId ? "nav-item active" : "nav-item"}
                    onClick={() => {
                      setOpenSubagentId(undefined);
                      // The selected Session belongs to the Project being left,
                      // so drop it before the new Project's list resolves:
                      // scope-aware consumers would otherwise pair the new
                      // Project with the old Session and be rejected.
                      if (project.id !== activeProjectId) setActiveSessionId(undefined);
                      setActiveProjectId(project.id);
                      setSidebarDrawerOpen(false);
                      setOpenProjectMenuId(undefined);
                      setOpenSessionMenuId(undefined);
                      setSessionFilterOpen(false);
                    }}
                    onDoubleClick={() => beginInlineRename(target, "sidebar")}
                    title={t("app.renameProjectHint", { name: project.name })}
                    type="button"
                  >
                    <span className="nav-icon"><ProjectIcon size={16} /></span><span title={project.name}>{label}</span>
                  </button>}
                  <ProjectOverflowMenu
                    label={label}
                    onDelete={() => { setOpenProjectMenuId(undefined); void openDeletion({ id: project.id, kind: "project", label: project.name }); }}
                    onRename={() => { setOpenProjectMenuId(undefined); beginInlineRename(target, "sidebar"); }}
                    onSettings={() => { setOpenProjectMenuId(undefined); void openScopedSettings({ id: project.id, kind: "project", label: project.name }); }}
                    onToggle={() => {
                      setOpenSessionMenuId(undefined);
                      setSessionFilterOpen(false);
                      setOpenProjectMenuId((current) => current === project.id ? undefined : project.id);
                    }}
                    open={openProjectMenuId === project.id}
                    projectId={project.id}
                  />
                </div>
              })}
              </div>
            </div> : null}
          </div>
          {activeProject ? <>
            <SidebarPanelResizer
              onChange={setSidebarSplit}
              onResizeEnd={() => setSidebarResizing(false)}
              onResizeStart={() => { setProjectsExpanded(true); setSessionsExpanded(true); setSidebarResizing(true); }}
              resizing={sidebarResizing}
              value={sidebarSplit}
            />
            <div className={sessionsExpanded ? "sidebar-section sessions" : "sidebar-section sessions collapsed"}>
              <SidebarSectionHeader
                addDisabled={sessionCreationPending}
                addLabel={t("sidebar.addSession")}
                count={sessions.length}
                expanded={sessionsExpanded}
                headerAction={<SessionFilterMenu
                  onChange={(state) => { setSessionListState(state); setSessionFilterOpen(false); setSessionsExpanded(true); }}
                  onToggle={() => {
                    setOpenProjectMenuId(undefined);
                    setOpenSessionMenuId(undefined);
                    setSessionFilterOpen((current) => !current);
                  }}
                  open={sessionFilterOpen}
                  value={sessionListState}
                />}
                label={t("sidebar.sessions")}
                onAdd={() => {
                  setSessionsExpanded(true);
                  setOpenProjectMenuId(undefined);
                  setOpenSessionMenuId(undefined);
                  setSessionFilterOpen(false);
                  void createSession();
                }}
                onToggle={() => { setOpenSessionMenuId(undefined); setSessionsExpanded((current) => !current); }}
                panelId="sessions-panel-content"
              />
              {sessionsExpanded ? <div className="sidebar-panel-content" id="sessions-panel-content">
              <div className="nav-list">
                {!sessionsLoaded ? <SkeletonRows className="nav-skeleton" count={4} /> : sessions.map((item) => {
                  const target = { id: item.id, kind: "session" as const, label: item.title };
                  const inlineTarget = renameTarget?.kind === "session"
                    && renameTarget.id === item.id
                    && renameTarget.location === "sidebar"
                    ? renameTarget
                    : undefined;
                  const label = resourceLabelWithDraft(renameTarget, renameDraft, "session", item.id, sessionTitle(item));
                  return <div className="nav-resource" key={item.id}>
                    {inlineTarget && !item.archivedAt ? <div className={item.id === activeSessionId ? "nav-item nav-item-inline-editor active" : "nav-item nav-item-inline-editor"}>
                      <span className="nav-icon"><SessionIcon size={15} /></span>
                      <InlineRenameInput
                        ariaLabel={t("app.renameSessionAria", { name: sessionTitle(item) })}
                        className="nav-inline-rename"
                        disabled={renameSavingKeys.has(resourceTargetKey(inlineTarget))}
                        onChange={setRenameDraft}
                        onCommit={(value) => void commitInlineRename(inlineTarget, value)}
                        value={renameDraft}
                      />
                    </div> : <button
                      className={item.id === activeSessionId ? "nav-item active" : "nav-item"}
                      onClick={() => { setOpenSubagentId(undefined); setWorkspaceView("session"); setActiveSessionId(item.id); setSidebarDrawerOpen(false); setOpenSessionMenuId(undefined); }}
                      onDoubleClick={() => { if (!item.archivedAt && !isEvidenceSessionReadOnly(item)) beginInlineRename(target, "sidebar"); }}
                      title={item.archivedAt ? `${sessionTitle(item)} · ${t("sidebar.archived")}` : t("app.renameSessionHint", { name: sessionTitle(item) })}
                      type="button"
                    >
                      <span className="nav-icon">{item.archivedAt ? <ArchiveIcon size={15} /> : <SessionIcon size={15} />}</span><span title={item.archivedAt ? `${sessionTitle(item)} · ${t("sidebar.archived")}` : sessionTitle(item)}>{label}{item.archivedAt ? ` · ${t("sidebar.archived")}` : ""}</span>
                    </button>}
                    <SessionOverflowMenu
                      archived={Boolean(item.archivedAt)}
                      evidenceLocked={isEvidenceSessionReadOnly(item)}
                      busy={runningSessionIds.has(item.id) || lifecycleBusy}
                      label={label}
                      onArchive={() => { setOpenSessionMenuId(undefined); void changeSessionArchiveState("archive", item.id); }}
                      onDelete={() => { setOpenSessionMenuId(undefined); void openDeletion({ id: item.id, kind: "session", label: sessionTitle(item) }); }}
                      onExportConversation={() => { setOpenSessionMenuId(undefined); if (activeProjectId) setResearchPackageDialog({ projectId: activeProjectId, sessionId: item.id, kind: "conversation" }); }}
                      onExportResearchPackage={() => { setOpenSessionMenuId(undefined); if (activeProjectId) setResearchPackageDialog({ projectId: activeProjectId, sessionId: item.id, kind: "package" }); }}
                      onImportResearchPackage={() => { setOpenSessionMenuId(undefined); if (activeProjectId) setResearchPackageDialog({ projectId: activeProjectId, sessionId: item.id, kind: "import" }); }}
                      canImportResearchPackage={item.id === activeSessionId && researchPackageImportAllowed}
                      onRename={() => { setOpenSessionMenuId(undefined); beginInlineRename(target, "sidebar"); }}
                      onRestore={() => { setOpenSessionMenuId(undefined); void changeSessionArchiveState("restore", item.id); }}
                      onSettings={() => { setOpenSessionMenuId(undefined); void openScopedSettings({ id: item.id, kind: "session", label: item.title }); }}
                      onToggle={() => {
                        setOpenProjectMenuId(undefined);
                        setSessionFilterOpen(false);
                        setOpenSessionMenuId((current) => current === item.id ? undefined : item.id);
                      }}
                      open={openSessionMenuId === item.id}
                      sessionId={item.id}
                    />
                  </div>
                })}
              </div>
              </div> : null}
            </div>
          </> : null}
        </div>

        <div className="sidebar-quick-actions" aria-label={t("app.workbenchNavigation")}>
          <button type="button" onClick={() => void openGlobalSearch()}><span><SearchIcon size={16} /></span><span>{t("app.search")}</span><kbd>Ctrl K</kbd></button>
          <button type="button" className={workspaceView === "usage" ? "active" : undefined} onClick={() => void openUsageView()}><span><SparkleIcon size={16} /></span><span>{t("app.usage")}</span></button>
          <button type="button" disabled={!activeProjectId} onClick={() => { setOpenSubagentId(undefined); openMarkdownImageArtifacts(); }}><span><FileIcon size={16} /></span><span>{t("app.files")}</span><i>{artifacts.length}</i></button>
        </div>
        <button className="settings-button" onClick={() => { if (showConfig) cancelSystemSettings(); else openSystemSettings(); }}>
          <span><SettingsIcon size={17} /></span><span>{t("app.systemConfiguration")}</span><span className="mode-chip">{models.length}</span>
        </button>
        <button className="settings-button feedback-entry" onClick={() => openFeedback()}>
          <span><FeedbackIcon size={17} /></span><span>{t("feedback.entry")}</span>
        </button>
        {accountSession ? (
          <div className="account-card">
            <span aria-hidden="true" className="account-avatar">{accountSession.displayName.slice(0, 1)}</span>
            <span className="account-identity">
              <strong>{accountSession.displayName}</strong>
              <small>{t("account.credits", { count: accountSession.balanceCredits })}</small>
            </span>
            <button
              className="account-sign-out"
              onClick={() => {
                void revokeAccountSession(accountSession.accessToken).catch(() => undefined);
                clearSession();
                setAccountSession(undefined);
                window.location.assign("/login");
              }}
              title={t("account.signOut")}
              type="button"
            >{t("account.signOut")}</button>
          </div>
        ) : null}
      </aside>

      <main className="main-area">
        <ComputeNotice readiness={computeReadiness} />
        {workspaceView === "usage" ? (
          <UsagePage
            analytics={usageAnalytics}
            filters={usageFilters}
            onExport={(format, displayCurrency) => void exportUsageAnalytics(format, displayCurrency).catch((reason: Error) => setError(reason))}
            onFiltersChange={(filters) => {
              setUsageFilters(filters);
              setUsageAnalytics(undefined);
            }}
            onOpenSession={(sessionId) => void openSessionFromUsage(sessionId)}
            summary={globalUsage}
          />
        ) : openSubagent && session && openSubagent.sessionId === session.id ? (
          <SubagentConversation
            key={openSubagent.id}
            onListSkillDrafts={listSkillDrafts}
            onOpenSkillReviews={openGeneratedSkillDraftExplorer}
            loadWorkspaceImage={loadMarkdownImage}
            onBack={() => setOpenSubagentId(undefined)}
            onChipClick={handleChipClick}
            onOpenArtifacts={() => {
              setOpenSubagentId(undefined);
              openMarkdownImageArtifacts();
            }}
            projectName={activeProjectLabel}
            references={reportReferences}
            sessionTitle={activeSessionLabel}
            specialistName={openSubagentSpecialistName}
            subagent={openSubagent}
            workspaceSessionId={session.id}
          />
        ) : (
          <>
        {sessionArchived ? <div className="archived-banner"><strong>{t("app.archivedBannerTitle")}</strong><span>{t("app.archivedBannerBody")}</span></div> : null}

        {session?.id === activeSessionId && !session?.conversationBranch && session?.researchSnapshot?.role === "research_copy" && session.researchSnapshot.state === "ready"
          ? <ResearchCopyNotice key={session.id} sessionId={session.id} /> : null}

        <div className={workspaceCollapsed ? "content-grid workspace-collapsed" : "content-grid"} style={workspaceCollapsed ? undefined : { gridTemplateColumns: `minmax(0, 1fr) ${workspaceWidth}px` }}>
          <section className="conversation">
            <div className="session-bar">
              <div className="session-bar-title">
                {mainProjectRenameTarget ? <InlineRenameInput
                  ariaLabel={t("app.renameProjectAria", { name: mainProjectRenameTarget.label })}
                  className="session-bar-project-rename"
                  disabled={renameSavingKeys.has(resourceTargetKey(mainProjectRenameTarget))}
                  onChange={setRenameDraft}
                  onCommit={(value) => void commitInlineRename(mainProjectRenameTarget, value)}
                  value={renameDraft}
                /> : activeProject ? <button
                  className="session-bar-project"
                  onDoubleClick={() => beginInlineRename({ id: activeProject.id, kind: "project", label: activeProject.name }, "main")}
                  title={t("app.renameProjectHint", { name: activeProjectLabel })}
                  type="button"
                >{activeProjectLabel}</button> : <span className="session-bar-project">{activeProjectLabel}</span>}
                {session ? <span aria-hidden="true" className="session-bar-sep">›</span> : null}
                {mainSessionRenameTarget ? <InlineRenameInput
                  ariaLabel={t("app.renameSessionAria", { name: mainSessionRenameTarget.label })}
                  className="session-bar-session-rename"
                  disabled={renameSavingKeys.has(resourceTargetKey(mainSessionRenameTarget))}
                  onChange={setRenameDraft}
                  onCommit={(value) => void commitInlineRename(mainSessionRenameTarget, value)}
                  size={inlineRenameInputColumns(renameDraft)}
                  value={renameDraft}
                /> : session ? (
                  <h1 className="session-bar-session">{!sessionReadOnly ? (
                    <button
                      className="session-bar-session-title"
                      onClick={() => {
                        beginInlineRename({ id: session.id, kind: "session", label: session.title }, "main");
                      }}
                      title={t("app.renameSessionTitle", { name: activeSessionLabel })}
                      type="button"
                    ><span>{activeSessionLabel}</span><EditIcon size={13} /></button>
                  ) : <span>{activeSessionLabel}</span>}</h1>
                ) : null}
              </div>
              <div className="session-bar-meta">
                {session && <button className="secondary-button compact-button session-trajectory-button" type="button" aria-pressed={trajectorySession?.id === session.id} onClick={() => setTrajectorySession(current => current?.id === session.id ? undefined : { id: session.id, title: sessionTitle(session) })}>{t(trajectorySession?.id === session.id ? "app.showConversation" : "app.showTrajectory")}</button>}
                {session ? <span className="session-runner-target" title={selectedRunnerIds.length
                  ? t("app.runnerSelectionTooltip", { hosts: selectedRunnerNames.join(", ") })
                  : t("app.runnerSelectionEmpty")}>
                  {t("app.runnerSelectionChip", { count: selectedRunnerIds.length })}
                </span> : null}
                {session ? (
                  <SessionUsageChip
                    breakdown={sessionUsageBreakdown}
                    sessionTokens={sessionUsage?.totals.totalTokens}
                  />
                ) : null}
                <ComputeStatus readiness={computeReadiness} error={error} />
              </div>
            </div>
            {sessionPending ? (
              <div className="messages"><SkeletonRows className="message-skeleton" count={3} /></div>
            ) : !session ? (
              <div className="empty-state">
                <div className="empty-orbit"><BrandIcon size={30} /></div>
                <span className="eyebrow">{t("empty.eyebrow")}</span>
                <h2>{t("empty.title")}</h2>
                <p>{t("empty.description")}</p>
                <ol className="empty-steps">
                  <li>
                    <button
                      aria-describedby="empty-configure-model-help"
                      aria-labelledby="empty-configure-model"
                      className="empty-step-action"
                      onClick={() => openSystemSettings("models", { wizard: true })}
                      type="button"
                    >
                      <span className="empty-step-icon"><SettingsIcon size={16} /></span>
                      <span><strong id="empty-configure-model">{t("empty.configureModel")}</strong><small id="empty-configure-model-help">{t("empty.configureModelHelp")}</small></span>
                      <ChevronRightIcon size={16} />
                    </button>
                  </li>
                  <li>
                    <button
                      aria-describedby="empty-create-project-help"
                      aria-labelledby="empty-create-project"
                      className="empty-step-action"
                      disabled={!projectsLoaded || !globalSettings}
                      onClick={openProjectCreation}
                      type="button"
                    >
                      <span className="empty-step-icon"><ProjectIcon size={16} /></span>
                      <span><strong id="empty-create-project">{t("empty.createProject")}</strong><small id="empty-create-project-help">{t("empty.createProjectHelp")}</small></span>
                      <ChevronRightIcon size={16} />
                    </button>
                  </li>
                  <li className="empty-step-info"><span className="empty-step-icon"><UploadIcon size={16} /></span><div><strong>{t("empty.dropCsv")}</strong><small>{t("empty.dropCsvHelp")}</small></div></li>
                </ol>
              </div>
            ) : trajectorySession && session.id === trajectorySession.id ? (
              <TrajectoryViewer key={trajectorySession.id} sessionId={trajectorySession.id} title={sessionTitle(session)} port={client.trajectory} locale={locale} onClose={() => {
                setTrajectorySession(undefined);
                // The trajectory replaces the message list in the document flow;
                // make sure the conversation toggle is back in view after the
                // messages remount.
                requestAnimationFrame(() => document.querySelector(".session-trajectory-button")?.scrollIntoView({ block: "nearest" }));
              }} />
            ) : (
              <>
                <div className="messages" ref={messagesViewport} onScroll={handleMessagesScroll}>
                  {session.messages.length === 0 ? (
                    <div className="session-intro">
                      <span className="eyebrow">{t("empty.sessionReady")}</span>
                      <h2>{t("empty.investigate")}</h2>
                    </div>
                  ) : null}
                  {conversationBlocks.map((block) => block.kind === "message" ? (
                    <Fragment key={block.message.id}>
                      {block.message.kind === "reviewer_checkpoint" && block.message.reviewerCheckpoint ? (
                        <ReviewerPanel
                          checkpointContent={block.message.content}
                          checkpointError={block.message.reviewerCheckpoint.error}
                          checkpointProgress={block.message.reviewerCheckpoint.progress}
                          checkpointSkipReason={block.message.reviewerCheckpoint.skipReason}
                          checkpointStatus={block.message.reviewerCheckpoint.status}
                          reviewLevel={session.reviewerSpecialistLevel}
                          reviews={artifactReviews}
                          toolCallId={block.message.reviewerCheckpoint.toolCallId}
                        />
                      ) : block.message.kind === "configuration_notice" ? (
                        suppressedConfigurationNoticeIds.has(block.message.id) ? null : genericConfigurationByNoticeId.has(block.message.id)
                          ? renderConfigurationRequest(genericConfigurationByNoticeId.get(block.message.id)!) : block.message.configurationRequestId ? null : <ConversationalConnectorReceipt
                          connectorName={continuationByNoticeId.get(block.message.id)?.connectorName}
                          request={connectorConfigurationRequestById.get(continuationByNoticeId.get(block.message.id)?.requestId ?? "")}
                        />
                      ) : block.message.kind === "wake_notice" && block.message.runtimeNotice ? (
                        <WakeNotice agentLabel={wakeNoticeAgentLabel} notice={block.message.runtimeNotice} onOpenRecord={revealActivityRecord} />
                      ) : (
                        <article id={messageAnchorId(block.message.id)} tabIndex={-1} className={`message ${block.message.role}${block.message.kind === "review_notice" ? " review-notice" : block.message.kind === "timeout_notice" ? " timeout-notice" : ""}`}>
                          <div className="avatar">{block.message.role === "user" ? t("app.roleYou") : block.message.kind === "review_notice" ? <CheckIcon size={16} /> : <BrandIcon size={19} />}</div>
                          <div><span className="message-meta"><span className="message-role">{block.message.role === "user" ? t("app.roleResearcher") : block.message.kind === "review_notice" ? t("app.roleReviewerNotice") : "ScienceDiscovery"}{block.message.modelName ? ` · ${block.message.modelName}` : ""}</span><MessageTime value={block.message.createdAt} /></span><MarkdownRenderer
                            className="message-content"
                            content={block.message.content}
                            loadWorkspaceImage={block.message.role === "assistant" ? loadMarkdownImage : undefined}
                            onChipClick={block.message.role === "assistant" ? handleChipClick : undefined}
                            onOpenArtifacts={block.message.role === "assistant" ? openMarkdownImageArtifacts : undefined}
                            references={block.message.role === "assistant" ? block.message.references : undefined}
                            workspaceSessionId={block.message.role === "assistant" ? session.id : undefined}
                          /></div>
                          <RunUsageInline run={messageUsageByMessageId.get(block.message.id)} />
                          <div className="message-actions">
                            {block.message.role === "user" || block.message.role === "assistant" && block.message.kind !== "review_notice"
                              ? <CopyButton getText={() => block.message.content} label={t(block.message.role === "user" ? "branch.copyUser" : "app.copyMessage")} /> : null}
                            {formalReply(block.message) ? <ForkMessageButton client={client} sessionId={session.id} messageId={block.message.id}
                              disabled={isRunning || sessionEvidenceLocked} onCreated={openResearchContinuation} /> : null}
                          </div>
                        </article>
                      )}
                      {block.message.kind !== "wake_notice" && block.message.kind !== "configuration_notice" && block.message.runtimeNotice
                        ? <WakeNotice agentLabel={wakeNoticeAgentLabel} notice={block.message.runtimeNotice} onOpenRecord={revealActivityRecord} />
                        : null}
                      {(activityGroupsByMessage.get(block.message.id) ?? []).map((group) => renderRunActivityGroup(group))}
                      {renderConversationOutputs(artifactOutputAnchors.byMessage.get(block.message.id))}
                      {renderBranchBoundary(block.message.id)}
                    </Fragment>
                  ) : (
                    <Fragment key={`run-${block.runId}`}>
                      <RunTimeline
                        diagnosticRunId={block.runId}
                        subagentDisclosure={{ expandedCards: activityCardExpansion, onToggleCard: toggleActivityCard }}
                        artifactReviews={artifactReviews}
                        entries={sessionReplayTimelines[block.runId]?.entries ?? EMPTY_TIMELINE}
                        ideaResearchClient={client}
                        ideaResearchSessionId={session.id}
                        footer={<>
                          <RunUsageInline run={runUsageByRunId.get(block.runId)} />
                          {(activityGroupsByTimelineRun.get(block.runId) ?? []).map((group) =>
                            renderRunActivityGroup(group, replayTimelineSubagentIds.get(block.runId)))}
                          {renderConversationOutputs(artifactOutputAnchors.byReplayTimeline.get(block.runId))}
                          {renderReplayReplyActions(block.runId)}
                        </>}
                        isRunning={false}
                        loadWorkspaceImage={loadMarkdownImage}
                        modelName={sessionReplayTimelines[block.runId]?.modelName}
                        onChipClick={handleChipClick}
                        onLoadToolOutput={(trace) => loadToolOutput(session.id, block.runId, trace)}
                        onOpenArtifacts={openMarkdownImageArtifacts}
                        onOpenSkillReviews={openGeneratedSkillDraftExplorer}
                        onListSkillDrafts={listSkillDrafts}
                        onOpenSubagent={(subagent) => setOpenSubagentId(subagent.id)}
                        references={reportReferences}
                        onToggle={(id, expanded) => setReplayTimelines((current) => {
                          const forSession = current[session.id] ?? {};
                          const timeline = forSession[block.runId];
                          if (!timeline) return current;
                          return {
                            ...current,
                            [session.id]: {
                              ...forSession,
                              [block.runId]: { ...timeline, entries: setTimelineEntryExpanded(timeline.entries, id, expanded) },
                            },
                          };
                        })}
                        reviewerLevel={session.reviewerSpecialistLevel}
                        workspaceSessionId={session.id}
                      />

                    </Fragment>
                  ))}
                  <ExecutionBlockCards key={session.id} client={client} sessionId={session.id} />
                  <RunTimeline
                    diagnosticRunId={activeTimelineRunId}
                    subagentDisclosure={{ expandedCards: activityCardExpansion, onToggleCard: toggleActivityCard }}
                    artifactReviews={artifactReviews}
                    entries={runTimeline}
                    ideaResearchClient={client}
                    ideaResearchSessionId={session.id}
                    footer={<>
                      <RunUsageInline run={activeTimelineRunId ? runUsageByRunId.get(activeTimelineRunId) : undefined} />
                      {tailActivityGroups.map((group) => renderRunActivityGroup(group, activeTimelineSubagentIds))}
                      {renderConversationOutputs(artifactOutputAnchors.activeTimeline)}
                      {!isRunning ? renderReplayReplyActions(activeTimelineRunId) : null}
                    </>}
                    isRunning={isRunning}
                    loadWorkspaceImage={loadMarkdownImage}
                    modelName={activeRunTimeline?.modelName}
                    onChipClick={handleChipClick}
                    onLoadToolOutput={(trace) => loadToolOutput(session.id, runTimelines[session.id]?.runId, trace)}
                    onOpenArtifacts={openMarkdownImageArtifacts}
                    onOpenSkillReviews={openGeneratedSkillDraftExplorer}
                    onListSkillDrafts={listSkillDrafts}
                    onPermissionDecision={decidePermission}
                    onOpenSubagent={(subagent) => setOpenSubagentId(subagent.id)}
                    references={reportReferences}
                    onToggle={(id, expanded) => setRunTimelines((current) => {
                      const timeline = current[session.id];
                      return {
                        ...current,
                        [session.id]: {
                          entries: setTimelineEntryExpanded(
                            timeline?.entries ?? EMPTY_TIMELINE,
                            id,
                            expanded,
                          ),
                          lastSequence: timeline?.lastSequence ?? 0,
                          ...(timeline?.modelName ? { modelName: timeline.modelName } : {}),
                          ...(timeline?.runId ? { runId: timeline.runId } : {}),
                        },
                      };
                    })}
                    reviewerLevel={session.reviewerSpecialistLevel}
                    workspaceSessionId={session.id}
                  />
                  {renderConversationOutputs()}
                  {renderSkillEvolutionCard(latestSkillSourceRun(sessionRuns, session.id))}
                  <QueuedRunsPanel cancellingRunIds={cancellingQueuedRunIds} onCancel={(run) => void cancelQueuedRun(run)} runs={queuedRuns} />
                  {visibleConnectorConfigurationRequests.map((connectorConfigurationRequest) => <ConversationalConnectorCard
                    key={connectorConfigurationRequest.id}
                    request={connectorConfigurationRequest}
                    runActive={sessionRuns.some((run) => run.id === connectorConfigurationRequest.runId
                      && run.status !== "blocked" && isActiveRunStatus(run.status))}
                    onDecision={(decision) => decideConversationalConnector(connectorConfigurationRequest, decision)} />)}
                  {visibleConfigurationRequests.map(renderConfigurationRequest)}
                  {configurationReceipt?.sessionId === session.id ? <div className="conversation-configuration-receipt" role="status">
                    <strong>{t(configurationReceipt.globalDefault ? "configuration.card.savedGlobal" : "configuration.card.saved")}: {configurationReceipt.modelName}</strong>
                    <span> · {t(configurationReceipt.continuation === "not_requested" ? "configuration.card.notSubmitted"
                      : configurationReceipt.continuation === "submitting" ? "configuration.card.submitting"
                        : configurationReceipt.continuation === "submitted" ? "configuration.card.submitted" : configurationReceipt.continuation === "waiting_configuration" ? "configuration.card.waitingConfiguration" : "configuration.card.continuationFailed")}</span>
                  </div> : null}
                </div>
                {!isFollowingOutput ? <div className="follow-output-dock"><button className="follow-output-button" type="button" onClick={scrollToLatest}>{t("app.latestActivity")} <ChevronDownIcon size={15} /></button></div> : null}
                <form className={isRunning ? "composer composer-compact" : "composer"} onSubmit={(event) => void submitMessage(event)}>
                  {composerTrigger ? <ComposerReferenceMenu trigger={composerTrigger} suggestions={composerSuggestions} onSelect={selectComposerSuggestion} /> : null}
                  {evolveCommandBlocked ? <EvolveSetup client={client} status={evolveStatus} onStatus={setEvolveStatus} /> : null}
                  {showEvolveAlgorithmPicker ? <EvolveAlgorithmPicker onSelect={selectEvolveAlgorithm} onDismiss={() => setEvolvePickerDismissed(true)} /> : null}
                  {evolveSubmission && evolveSubmission.sessionId === activeSessionId ? <DirectionDialog
                    chinese={locale === "zh-CN"} task={evolveTask}
                    initialAlgorithm={evolveRetry?.sessionId === activeSessionId && evolveRetry.message === evolveSubmission.message
                      ? evolveRetry.algorithm : readEvolveAlgorithm(evolveSubmission.message)}
                    value={evolveRetry?.sessionId === activeSessionId && evolveRetry.message === evolveSubmission.message
                      ? evolveRetry.direction : undefined}
                    onClose={() => setEvolveSubmission(undefined)}
                    onConfirm={(algorithm, direction) => {
                      setEvolveSubmission(undefined);
                      if (latestMessageRef.current.trim() === evolveSubmission.message) void sendComposerMessage({ algorithm, direction });
                    }}
                    onGenerate={(signal) => client.draftEvolveDirection(evolveSubmission.sessionId, evolveTask, signal)}
                  /> : null}
                  <ComposerCommandChips commands={selectedComposerCommands} onRemove={removeComposerCommand} />
                  <ComposerReferenceChips references={composerReferences} onRemove={removeComposerReference} />
                  {pendingAnnotations.length ? <div className="annotation-chips">{pendingAnnotations.map((annotation) => <button key={annotation.id} onClick={() => setPendingAnnotations((current) => current.filter((item) => item.id !== annotation.id))} title={t("app.removeAnnotation", { name: annotation.artifactLogicalName, note: annotation.note })} type="button"><TargetIcon size={12} /> {annotation.artifactLogicalName}: {annotation.note} <CloseIcon size={12} /></button>)}</div> : null}
                  {sessionEvidenceLocked ? <ResearchSnapshotComposer client={client} onCreated={openResearchContinuation} sessionId={session.id} snapshot={session.researchSnapshot} /> : <textarea ref={composerTextarea} disabled={sessionReadOnly} value={message} onChange={(event) => {
                    const value = event.target.value;
                    setMessage(value);
                    if (!value.startsWith("/evolve-design")) {
                      setEvolvePickerDismissed(false);
                      setEvolveRetry(undefined);
                      setEvolveSubmission(undefined);
                    }
                  }} onKeyDown={(event) => {
                    if (event.shiftKey || !commitsOnEnter(event)) return;
                    if (composerTrigger) return;
                    event.preventDefault();
                    if (!message.trim() || sessionReadOnly) return;
                    event.currentTarget.form?.requestSubmit();
                  }} placeholder={sessionReadOnly ? t("composer.restorePlaceholder") : artifacts.length ? t("composer.askPlaceholder") : t("composer.uploadPlaceholder")} rows={1} />}
                  {composerRunAction.noModelReason && !showModelConfigurationCard ? <ComposerNoModelNotice
                    onOpenConfiguration={openModelSelection}
                    reason={composerRunAction.noModelReason}
                    modelUnavailable={Boolean(session.settingsOverrides.modelId && !models.some(model => model.id === session.settingsOverrides.modelId))}
                  /> : null}
                  {activeThinkingControls.legacyBudget ? <div className="composer-thinking-notice" role="note">
                    {t("composer.thinkingLegacyNotice")}
                  </div> : null}
                  {automaticReviewComposer.showUnavailableNotice
                    ? <div className="composer-thinking-notice" role="status">{t("reviewer.automaticUnavailable")}</div>
                    : null}
                  <div className="composer-footer">
                    <ModelPicker
                      activeModelId={session.modelId ?? undefined}
                      openRequest={modelPickerRequest}
                      controls={activeThinkingControls}
                      disabled={isRunning || sessionReadOnly}
                      models={models}
                      onOpenSettings={() => openSystemSettings("models", { wizard: true })}
                      onSelect={(modelId) => void updateConversationModel(modelId)}
                      onThinkingChange={(update) => void updateSessionSettings(update)}
                      providers={modelProviders}
                      thinkingEffort={activeThinkingEffort}
                      thinkingMode={activeThinkingMode}
                      {...(activeThinkingSummary ? { thinkingSummary: activeThinkingSummary } : {})}
                    />
                    <span className="composer-hint" title={t("composer.keyboardHint")}>{t("composer.keyboardHint")}</span>
                    <div className="orchestration-controls">
                      <ConnectorPicker
                        connectors={connectors}
                        disabled={isRunning || sessionReadOnly}
                        enabledIds={session.enabledConnectorIds}
                        onToggle={toggleConnector}
                        specialistAccess={specialistCapabilityAccess(boundSpecialist)}
                        specialistIds={boundSpecialist?.connectorIds ?? []}
                        sourceStatuses={mcpReadiness.sourceStatuses}
                        onOpen={mcpReadiness.check}
                        onReload={mcpReadiness.reload}
                        refreshing={mcpReadiness.refreshing}
                        refreshError={mcpReadiness.error}
                      />
                      <label><span>{t("composer.specialist")}</span><select value={session.specialistId ?? ""} disabled={isRunning || sessionReadOnly} onChange={(event) => void updateSessionSettings({ specialistId: event.target.value || null })}><option value="">{t("composer.coordinator")}</option>{specialists.map((specialist) => <option key={specialist.id} value={specialist.id}>{specialist.name}</option>)}</select></label>
                    </div>
                    <ApprovalModeToggle
                      disabled={sessionReadOnly}
                      mode={session.approvalMode}
                      onChange={(approvalMode) => void updateSessionSettings({ approvalMode })}
                    />
                    <button
                      aria-checked={automaticReviewComposer.switchChecked}
                      aria-label={t("reviewer.automaticReview")}
                      className="automatic-review-toggle"
                      disabled={sessionReadOnly || reviewerSessionSettingsBusy || !automaticReviewComposer.capabilityKnown}
                      onClick={() => {
                        if (!automaticReviewComposer.capabilityKnown) return;
                        if (automaticReviewComposer.capabilityEnabled) {
                          void updateSessionReviewerSpecialistSettings({
                            automaticReviewEnabled: !session.reviewerAutomaticReviewEnabled,
                            level: session.reviewerSpecialistLevel,
                          });
                          return;
                        }
                        openSystemSettings("specialists");
                      }}
                      role="switch"
                      title={t(automaticReviewComposer.titleKey)}
                      type="button"
                    >
                      {t("reviewer.automaticReview")}: {t(automaticReviewComposer.labelOn ? "common.on" : "common.off")}
                    </button>
                    {(connectorConfigurationRequests.some(request => request.sessionId === session.id && request.state === "awaiting_confirmation")
                      || configurationRequests.some(request => request.sessionId === session.id && request.protocolVersion !== 3 && request.state === "awaiting_confirmation")) ? <label className="composer-auto-config-policy" title={t("configuration.autoPolicyDetail")}>
                      <input checked={session.autoApplyLowRiskConfiguration === true} disabled={sessionArchived}
                        onChange={(event) => void updateSessionSettings({ autoApplyLowRiskConfiguration: event.target.checked })}
                        type="checkbox" />
                      <span>{t("configuration.autoPolicy")}</span>
                    </label> : null}
                    <ComposerRunButton action={{ ...composerRunAction, runDisabled: composerRunAction.runDisabled || evolveCommandBlocked }} onStop={() => void stopRun()} />
                  </div>
                </form>
              </>
            )}
          </section>

          {workspaceCollapsed ? null : <aside className="workspace-panel" ref={workspacePanel}>
            <div
              aria-label={t("app.resizeWorkspace")}
              aria-orientation="vertical"
              aria-valuemax={workspaceMaxWidth}
              aria-valuemin={MIN_WORKSPACE_WIDTH}
              aria-valuenow={Math.round(workspaceWidth)}
              className={workspaceResizing ? "workspace-resizer resizing" : "workspace-resizer"}
              onKeyDown={(event) => {
                if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                event.preventDefault();
                if (event.key === "Home") resizeWorkspace(MIN_WORKSPACE_WIDTH);
                else if (event.key === "End") resizeWorkspace(Number.POSITIVE_INFINITY);
                else resizeWorkspace(workspaceWidth + (event.key === "ArrowLeft" ? 24 : -24));
              }}
              onPointerCancel={() => setWorkspaceResizing(false)}
              onPointerDown={(event) => {
                if (event.button !== 0) return;
                event.currentTarget.setPointerCapture(event.pointerId);
                setWorkspaceResizing(true);
                resizeWorkspace(window.innerWidth - event.clientX);
              }}
              onPointerMove={(event) => {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) resizeWorkspace(window.innerWidth - event.clientX);
              }}
              onPointerUp={(event) => {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
                setWorkspaceResizing(false);
              }}
              role="separator"
              tabIndex={0}
            />
            <div className="section-heading">
              <div><h2>{t("app.workspace")}</h2></div>
              <div className="workspace-heading-actions">

                <span className="file-count">{artifacts.length}</span>
                <button aria-label={t("app.hideWorkspace")} className="icon-button workspace-collapse-button" onClick={() => setWorkspaceCollapsed(true)} title={t("app.hideWorkspace")} type="button"><PanelRightIcon size={15} /></button>
              </div>
            </div>
<WorkspaceFolder key={`files:${activeSessionId}`} name="files" label={t("record.files")}>
            {activeSessionId && !sessionReadOnly ? (
              <label className={dragActive ? "drop-zone active" : "drop-zone"} onDragEnter={() => setDragActive(true)} onDragLeave={() => setDragActive(false)} onDragOver={(event) => event.preventDefault()} onDrop={(event) => {
                event.preventDefault();
                setDragActive(false);
                if (event.dataTransfer.files.length) {
                  void upload(event.dataTransfer.files).catch((reason: Error) => setError(reason));
                }
              }}>
                <input multiple type="file" onChange={(event) => {
                  if (event.target.files?.length) void upload(event.target.files).catch((reason: Error) => setError(reason));
                  event.target.value = "";
                }} />
                <span className="upload-icon"><UploadIcon size={19} /></span>
                <strong>{t("app.dropFiles")}</strong>
                <small>{t("app.dropHint", { size: formatByteLimit(workspaceCapabilities?.maxFileBytes ?? 1_073_741_824) })}</small>
              </label>
            ) : <p className="muted">{sessionEvidenceLocked ? t("researchPackage.readonlyWorkspace") : sessionReadOnly ? t("app.archivedWorkspace") : t("app.createSessionWorkspace")}</p>}

            {sessionArtifacts.length > 0 ? <details className="workspace-fold artifact-catalog-section">
              <summary><ChevronRightIcon className="fold-chevron" size={15} /><strong>{t("app.artifacts")}</strong><span className="fold-meta">{sessionArtifacts.length}</span></summary>
              <div className="artifact-catalog">
                {!projectsLoaded ? <SkeletonRows className="file-skeleton" count={3} /> : <ArtifactLifecycleProvider
                  onDelete={deleteArtifact}
                  onError={setError}
                  resetKey={activeProjectId ?? ""}
                >{artifactGroups.map((group) => (
                  <details className="artifact-session-group" key={group.id}>
                    <summary>
                      <span className="artifact-session-heading"><strong>{group.label}</strong><span>{group.items.length}</span></span>
                      <span className="artifact-session-actions">
                        <button
                          aria-label={artifactSelectionMode ? t("app.cancelArtifactSelection") : t("app.selectArtifacts")}
                          aria-pressed={artifactSelectionMode}
                          className="artifact-header-action"
                          disabled={!sessionArtifacts.length}
                          onClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            if (artifactSelectionMode) exitArtifactSelection();
                            else {
                              setArtifactSelectionMode(true);
                              setSelectedArtifactIds(new Set());
                            }
                          }}
                          title={artifactSelectionMode ? t("app.cancelArtifactSelection") : t("app.selectArtifacts")}
                          type="button"
                        >{artifactSelectionMode ? <CloseIcon size={14} /> : <CheckIcon size={14} />}</button>
                        <button
                          aria-label={t("app.downloadSelectedArtifacts")}
                          className="artifact-header-action"
                          disabled={!artifactSelectionMode || !selectedArtifactIds.size || artifactArchiveBusy}
                          onClick={(event) => { event.preventDefault(); event.stopPropagation(); void downloadSelectedArtifacts(); }}
                          title={artifactSelectionMode
                            ? `${t("app.downloadSelectedArtifacts")} · ${t("app.selectedArtifacts", { count: selectedArtifactIds.size })}`
                            : t("app.downloadSelectedArtifacts")}
                          type="button"
                        ><DownloadIcon size={14} /></button>
                      </span>
                    </summary>
                    <div className="file-list">
                      <ArtifactTreeList
                        entries={buildArtifactTree(group.items)}
                        lifecycleActions={(artifact) => !sessionEvidenceLocked && !isEvidenceSessionReadOnly(artifactSessions.find((item) => item.id === artifact.createdInSessionId))}
                        onOpen={openArtifact}
                        onSelectionChange={artifactSelectionMode ? changeArtifactSelection : undefined}
                        selectedArtifactIds={artifactSelectionMode ? selectedArtifactIds : undefined}
                      />
                    </div>
                  </details>
                ))}</ArtifactLifecycleProvider>}
                {activeProjectId && sessionArtifacts.length === 0 ? <p className="muted centered">{t("app.noArtifacts")}</p> : null}
              </div>
            </details> : null}

            {files.length > 0 ? <details className="workspace-fold physical-files" open={showPhysicalFiles} onToggle={(event) => { if (event.currentTarget.open !== showPhysicalFiles) setShowPhysicalFiles(event.currentTarget.open); }}>
              <summary>
                <ChevronRightIcon className="fold-chevron" size={15} />
                <strong>{t("app.physicalFiles")}</strong>
                <span className="workspace-file-heading-meta">
                  {showPhysicalFiles ? <button
                    aria-label={workspaceFileSelectionMode ? t("app.cancelWorkspaceFileSelection") : t("app.selectWorkspaceFiles")}
                    aria-pressed={workspaceFileSelectionMode}
                    className="artifact-header-action"
                    disabled={!files.length}
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      if (workspaceFileSelectionMode) exitWorkspaceFileSelection();
                      else {
                        setWorkspaceFileSelectionMode(true);
                        setSelectedWorkspaceFilePaths(new Set());
                      }
                    }}
                    title={workspaceFileSelectionMode ? t("app.cancelWorkspaceFileSelection") : t("app.selectWorkspaceFiles")}
                    type="button"
                  >{workspaceFileSelectionMode ? <CloseIcon size={14} /> : <CheckIcon size={14} />}</button> : null}
                  <span className="fold-meta">{files.length}</span>
                </span>
              </summary>
              <div className="workspace-fold-body file-list">
                {sessionPending ? <SkeletonRows className="file-skeleton" count={3} />
                  : <WorkspaceFileTreeList
                    entries={buildWorkspaceFileTree(files)}
                    onOpen={(file) => void openWorkspaceFile(file)}
                    onShowProvenance={(file) => void openWorkspaceFileProvenance(file)}
                    onSelectionChange={workspaceFileSelectionMode ? changeWorkspaceFileSelection : undefined}
                    selectedPaths={workspaceFileSelectionMode ? selectedWorkspaceFilePaths : undefined}
                  />}
                {activeSessionId && files.length === 0 ? <p className="muted centered">{t("app.noFiles")}</p> : null}
              </div>
            </details> : null}
            </WorkspaceFolder>
            <WorkspaceFolder key={`tasks:${activeSessionId}`} name="tasks" label={t("record.tasks")} reveal={activityFocus?.token}>
            <EvolveSetup client={client} status={evolveStatus} onStatus={setEvolveStatus} />
            {workspacePlans.length ? <details className="workspace-fold workspace-plan-section">
              <summary>
                <ChevronRightIcon className="fold-chevron" size={15} />
                <strong>{t("app.tasks")}</strong>
                <span className="fold-meta">{workspacePlans.length}</span>
              </summary>
              <div className="workspace-fold-body">
                <OrchestrationPanel expandedCards={activityCardExpansion} onToggleCard={toggleActivityCard} plans={workspacePlans} terminalRunIds={new Set(sessionRuns.filter((run) => isTerminalRunStatus(run.status)).map((run) => run.id))} />
              </div>
            </details> : null}

            {session && evolveReady ? <IdeaTreeView client={client} onOpenSubagent={setOpenSubagentId} onOpenArtifact={(id) => { const artifact = artifacts.find(item => item.id === id); if (artifact) setArtifactModalName(artifact.name); }} onError={reportError} refreshKey={`exec:${executionRuns.length}:msg:${session.messages.length}`} sessionId={session.id} /> : null}

            {session && evolveRuns.length ? <details className="workspace-fold"><summary><ChevronRightIcon className="fold-chevron" size={15} /><strong>{t("evolve.card.title")}</strong><span className="fold-meta">{evolveRuns.length}</span></summary><EvolveRunCard onOpenRun={setOpenEvolveRunId} runs={evolveRuns} /></details> : null}

            {session && reviewerSpecialistSettings?.enabled ? <details className="workspace-fold"><summary>{t("specialist.reviewerName")}</summary><ReviewerControlCard
              busy={Boolean(manualReviewerBusyBySession[session.id]) || reviewerCheckpointRunning || reviewerAuditRunning}
              configBusy={reviewerSessionSettingsBusy}
              disabled={sessionReadOnly}
              automaticReviewEnabled={session.reviewerAutomaticReviewEnabled}
              level={session.reviewerSpecialistLevel}
              onAutomaticReviewChange={(automaticReviewEnabled) => void updateSessionReviewerSpecialistSettings({
                automaticReviewEnabled,
                level: session.reviewerSpecialistLevel,
              })}
              onLevelChange={(level) => void updateSessionReviewerSpecialistSettings({
                automaticReviewEnabled: session.reviewerAutomaticReviewEnabled,
                level,
              })}
              onRun={() => void runManualReviewerSpecialist()}
              onStop={() => void stopReviewerSpecialist()}
              settings={reviewerSpecialistSettings}
              stopping={stoppingReviewerSessionIds.has(session.id)}
            /></details> : null}
            {activeSessionId ? <AgentActivityPanel key={activeSessionId} client={client} focus={activityFocus} sessionId={activeSessionId} /> : null}
            </WorkspaceFolder>
            {session && memoryGraphSettings?.enabled !== false && isMemoryGraphVisible(memorySubgraph, memoryHealth) ? <WorkspaceFolder key={`memory:${activeSessionId}`} name="memory" label={t("record.memory")}>
              <details className="workspace-fold"><summary>{t("settings.memoryGraph.title")}</summary><MemoryGraphView subgraph={memorySubgraph} health={memoryHealth} onOpenExplorer={() => {
                // The card is the "browse the whole graph" entry: drop any
                // focus left over from an earlier chip jump, or the explorer
                // would open fogged on that stale node instead of the spine.
                setPendingMemoryNode(undefined);
                setMemoryExplorerOpen(true);
              }} /></details>
            </WorkspaceFolder> : null}


          </aside>}
          {workspaceCollapsed ? (
            <button aria-label={t("app.showWorkspace")} className="workspace-expander" onClick={() => setWorkspaceCollapsed(false)} title={t("app.showWorkspace")} type="button">
              <PanelRightIcon size={16} /><span className="workspace-expander-count">{artifacts.length}</span>
            </button>
          ) : null}
        </div>
          </>
        )}
      <ResearchContinuationStatus tasks={continuationTasks.tasks} onDismiss={(id) => continuationTasks.manager.dismiss(id)} onRetry={(id) => { continuationTasks.manager.start(id); }} />
      </main>

      <ToastViewport onDismiss={dismissToast} toasts={toasts} />
      <ResearchPackageExportMonitor client={client} onToast={pushToast} />

      {workspaceDocument ? (
        <div className="document-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setWorkspaceDocument(undefined); }}>
          <section aria-label={t(workspaceDocument.markdown ? "app.renderedMarkdownAria" : "artifact.textFileAria", { path: workspaceDocument.path })} aria-modal="true" className="document-panel" role="dialog">
            <header className="document-header">
              <div><span className="eyebrow">{t(workspaceDocument.markdown ? "app.renderedMarkdown" : "artifact.sourceTitle")}</span><h2>{workspaceDocument.path.split("/").at(-1)}</h2><small title={workspaceDocument.path}>{workspaceDocument.path}</small></div>
              <button aria-label={t("artifact.downloadText")} className="icon-button" onClick={() => downloadBlob(workspaceDocument.file, workspaceDocument.path.split("/").at(-1) || "download")} title={t("artifact.downloadText")}><DownloadIcon size={18} /></button>
              <button aria-label={t(workspaceDocument.markdown ? "app.closeMarkdownReader" : "artifact.closeTextReader")} className="icon-button" onClick={() => setWorkspaceDocument(undefined)} title={t(workspaceDocument.markdown ? "app.closeMarkdownReader" : "artifact.closeTextReader")}><CloseIcon size={20} /></button>
            </header>
            {workspaceDocument.markdown ? <div className="document-markdown">
              <MarkdownRenderer content={workspaceDocument.content} />
              <details><summary>{t("artifact.sourceFold")}</summary><SourcePreview name={workspaceDocument.path} source={workspaceDocument.content} /></details>
            </div> : <div className="document-source"><SourcePreview name={workspaceDocument.path} mediaType={workspaceDocument.file.type} source={workspaceDocument.content} /></div>}
          </section>
        </div>
      ) : null}

      {workspaceTable ? (
        <Suspense fallback={<div className="csv-artifact-loading" role="status"><span>{t("artifact.loadingCsvWorkspace")}</span></div>}>
          <CsvArtifactWindow
            content={workspaceTable.content}
            fileName={workspaceTable.fileName}
            onClose={closeWorkspaceTable}
            source={workspaceTable.source}
          />
        </Suspense>
      ) : null}

      {artifactModalName && activeSessionId ? (
        <ArtifactModal
          onOpenEvolveRun={setOpenEvolveRunId}
          client={client}
          logicalName={artifactModalName}
          initialVersion={artifactModalVersion}
          onClose={() => {
            setArtifactModalName(undefined);
            setArtifactModalVersion(undefined);
            setArtifactModalSessionId(undefined);
          }}
          onEvolve={evolveReady ? (seed) => {
            // Into the composer, not into a form. The agent designs the run in
            // conversation — it can read this artifact, ask what "better" means
            // here, and *run* its own scoring before spending a budget — so the
            // only thing this button owes the user is a sentence pointing at
            // the thing they were looking at. Left unsent on purpose: what
            // "better" means is the one question only they can answer.
            setArtifactModalName(undefined);
            setArtifactModalVersion(undefined);
            setMessage(`/evolve-design make the artifact ${seed.label} better: `);
          } : undefined}
          onMissing={closeMissingArtifact}
          onNavigateArtifact={(name, version) => {
            // Provenance links can target an older version of the artifact
            // already open. Preserve that pin even when the name is unchanged.
            setArtifactModalVersion(version);
            setArtifactModalSessionId(undefined);
            setArtifactModalName(name);
          }}
          onChipClick={handleChipClick}
          onError={reportError}
          onPendingAnnotation={addPendingAnnotation}
          sessionId={activeSessionId}
          artifactSessionId={artifactModalSessionId}
          sessions={artifactSessions}
        />
      ) : null}

      {openEvolveRun ? (
        <EvolvePanel
          client={client}
          onClose={() => setOpenEvolveRunId(undefined)}
          onError={reportError}
          onRunChanged={() => setEvolveRefreshKey((value) => value + 1)}
          run={openEvolveRun}
        />
      ) : null}

      {workspacePreview && workspacePreview.openedFromSessionId === activeSessionId ? <WorkspaceFilePreviewModal
        key={`${workspacePreview.sessionId}:${workspacePreview.path}`}
        client={client}
        sessionId={workspacePreview.sessionId}
        path={workspacePreview.path}
        onClose={closeWorkspacePreview}
      /> : null}

      {workspaceFileProvenanceTarget && workspaceFileProvenanceTarget.sessionId === activeSessionId ? <WorkspaceFileProvenanceModal
        error={workspaceFileProvenanceTarget.error}
        file={workspaceFileProvenanceTarget.file}
        onClose={() => setWorkspaceFileProvenanceTarget(undefined)}
        provenance={workspaceFileProvenanceTarget.provenance}
      /> : null}

      {memoryExplorerOpen && session && memorySubgraph ? (
        <ErrorBoundary label="ScienceMemory" onError={(message) => { reportError(message); setMemoryExplorerOpen(false); }}>
          <Suspense fallback={null}>
            <MemoryGraphExplorer
              client={client}
              // Opened from the right-rail card, not a product modal: no entry
              // node, so the explorer lands on the full graph backbone. A chip
              // jump (a report [dbrecord1]/[evidence1]/[sourcefile1] click, or
              // the dbrecord fallthrough) sets pendingMemoryNode and the
              // explorer focuses that node — the entry node is a non-spine
              // node, so it must name it here for projectToCanvas to keep it
              // visible (otherwise the detail card has no node to render).
              {...(pendingMemoryNode ? { initialNodeId: pendingMemoryNode.id } : {})}
              onClose={() => setMemoryExplorerOpen(false)}
              onError={reportError}
              sessionId={session.id}
              subgraph={memorySubgraph}
            />
          </Suspense>
        </ErrorBoundary>
      ) : null}

      {evidenceDetailId && activeSessionId ? (
        <EvidenceModal
          onOpenEvolveRun={setOpenEvolveRunId}
          client={client}
          evidenceId={evidenceDetailId}
          onClose={() => setEvidenceDetailId(undefined)}
          // SourceFile upstream of this Evidence → open the ArtifactModal on
          // the same logicalName the right-rail card uses (mirrors the
          // sourcefile chip click flow). Pin to the SourceFile's owning
          // session so the modal reads its own artifact list, not the active
          // Session's (artifacts are project-scoped but the chain walk
          // already gave us the canonical session id from the node id).
          onOpenSourceFile={(logicalName, sessionId) => {
            setArtifactModalVersion(undefined);
            setArtifactModalSessionId(sessionId);
            setEvidenceDetailId(undefined);
            setArtifactModalName(logicalName);
          }}
          sessionId={activeSessionId}
        />
      ) : null}



      {showConfig ? (
        <div className="config-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) cancelSystemSettings(); }}>
          <section aria-label={t("app.systemConfiguration")} aria-modal="true" className="config-panel system-config-dialog" role="dialog">
            <div className="config-header"><div><span className="eyebrow">{t("app.settings")}</span><h2>{t("app.systemConfiguration")}</h2></div><button className="icon-button" onClick={cancelSystemSettings} aria-label={t("settings.cancelAndClose")} title={t("settings.cancelAndClose")}><CloseIcon size={20} /></button></div>
            {systemSettingsErrors.map((detail) => <InlineErrorAlert
              detail={detail}
              key={detail}
              onDismiss={() => setSystemSettingsErrors((current) => current.filter((item) => item !== detail))}
            />)}
            <SystemSettingsLayout activeGroup={systemSettingsGroup} onSelect={selectSystemSettingsGroup} runners={settingsRunners}>
              {systemSettingsGroup === "global" ? (
                globalSettings ? <ScopedSettingsEditor allowInheritance={false} connectors={connectors} details={globalSettings} draft={globalSettingsEdit ?? globalSettingsDraft(globalSettings)} models={models} onDraftChange={setGlobalSettingsEdit} onSave={saveGlobalSettings} scopeLabel={t("settings.global")} showActions={false} skillScope="global" skills={skills} /> : <p className="muted">{t("settings.loadingGlobal")}</p>
              ) : null}
              {systemSettingsGroup === "language" ? (
                <div className="settings-language-panel">
                  <div className="settings-detail-header"><span className="eyebrow">{t("settings.language.eyebrow")}</span><h3>{t("settings.language.title")}</h3><p>{t("settings.language.help")}</p></div>
                  <label><span>{t("settings.language.field")}</span><select aria-label={t("settings.language.field")} value={localeEdit ?? locale} onChange={(event) => setLocaleEdit(event.target.value as "en" | "zh-CN")}><option value="en">{t("settings.language.english")}</option><option value="zh-CN">{t("settings.language.chinese")}</option></select></label>
                </div>
              ) : null}
              {systemSettingsGroup === "timeouts" ? (
                timeoutSettings
                  ? <TimeoutSettingsEditor onChange={setTimeoutSettingsEdit} settings={timeoutSettingsEdit ?? timeoutSettings} />
                  : <p className="muted">{t("settings.loadingTimeouts")}</p>
              ) : null}
              {systemSettingsGroup === "quotas" ? (
                quotaSettings
                  ? <QuotaSettingsEditor onChange={setQuotaSettingsEdit} settings={quotaSettingsEdit ?? quotaSettings} />
                  : <p className="muted">{t("settings.loadingQuotas")}</p>
              ) : null}
              {systemSettingsGroup === "sandbox-network" ? (
                sandboxNetworkSettings
                  ? <SandboxNetworkSettingsEditor
                    onChange={setSandboxNetworkSettingsEdit}
                    proxySettings={proxySettings}
                    settings={sandboxNetworkSettingsEdit ?? sandboxNetworkSettings}
                  />
                  : <p className="muted">{t("settings.loadingSandboxNetwork")}</p>
              ) : null}
              {systemSettingsGroup === "runtime" ? <RuntimeStatusPanel
                client={client}
                onError={reportSystemSettingsError}
                onNotice={(message) => pushToast("success", "Runtime updated", message)}
              /> : null}
              {systemSettingsGroup === "models" ? <>
                <div className="settings-detail-header"><span className="eyebrow">{t("settings.providerConfiguration")}</span><h3>{t("settings.modelRegistry")}</h3><p>{t("settings.modelHelp")}</p></div>
                <ProviderModelSettings
                  catalog={modelCatalog}
                  client={client}
                  defaultModelId={globalSettings?.effective.modelId}
                  initialWizardOpen={modelWizardRequested}
                  models={models}
                  onCatalogChange={applyModelCatalog}
                  onDefaultModelSet={async (modelId) => {
                    // Read the stored overrides at save time. The in-memory
                    // copy is empty when that load failed or has not returned,
                    // and writing it would replace every other global override.
                    const updated = await replaceDefaultModelOverride(client, modelId);
                    setGlobalSettings(updated);
                    if (activeProjectId) {
                      setProjectSettings(await client.getProjectSettings(activeProjectId));
                      await refreshVisibleSessions();
                    }
                  }}
                  onDraftStateChange={setProviderDraftDirty}
                  onEditDefaultModel={() => selectSystemSettingsGroup("global")}
                  onError={reportSystemSettingsError}
                  onModelsChange={(items) => { setModels(items); void refreshModelState().catch(reportSystemSettingsError); }}
                  onNotice={(message, detail) => pushToast("success", message, detail)}
                  onProvidersChange={setModelProviders}
                  onRejectedCredential={recoverRejectedCredentialForModels}
                  presets={modelProviderPresets}
                  providers={modelProviders}
                  proxySettings={proxySettings}
                  ref={providerSettingsRef}
                />
              </> : null}
              {systemSettingsGroup === "mcp" ? <McpServerSettings client={client} sources={mcpSources} statuses={mcpReadiness.sourceStatuses} sessionId={activeSessionId || undefined} sessionTitle={session?.title} onChanged={async () => {
                const [items] = await Promise.all([client.listConnectors(), mcpReadiness.refresh()]);
                setConnectors(items);
              }} /> : null}
              {systemSettingsGroup === "proxies" ? (
                proxySettings
                  ? <ProxySettingsEditor
                      key={proxyEditorRevision}
                      sectionState={proxySectionState}
                      onSectionStateChange={setProxySectionState}
                      formDraft={proxyFormEdit}
                      onFormDraftChange={setProxyFormEdit}
                      mcpPolicies={mcpProxyPoliciesEdit ?? mcpProxyPolicies}
                      mcpServers={proxyMcpServers(mcpSources)}
                      onCreate={createProxyServer}
                      onDefaultPolicyChange={updateDefaultProxyPolicy}
                      onDelete={deleteProxyServer}
                      onMcpPolicyChange={updateMcpProxyPolicy}
                      onUpdate={updateProxyServer}
                      onWebProxyPolicyChange={updateWebProxyPolicy}
                      settings={proxySettingsEdit ?? proxySettings}
                      onTest={(proxy) => client.testProxy(proxy)}
                      onNoProxyChange={noProxy => setProxySettingsEdit(current => ({ ...(current ?? proxySettings), noProxy }))}
                      webProxyPolicy={(webSettingsEdit?.values ?? webSettings)?.proxyPolicy ?? "inherit"}
                    />
                   : <p className="muted">{t("settings.loadingProxies")}</p>
              ) : null}
              {systemSettingsGroup === "web" ? (
                webSettings && proxySettings
                  ? <WebSettingsEditor draft={webSettingsEdit ?? createWebSettingsDraft(webSettings)} onChange={setWebSettingsEdit} settings={webSettings} />
                  : <p className="muted">{t("settings.loadingWeb")}</p>
              ) : null}
              {systemSettingsGroup === "memory-graph" ? (
                memoryGraphSettings
                  ? <MemoryGraphSettingsEditor draft={memoryGraphSettingsEdit ?? createMemoryGraphSettingsDraft(memoryGraphSettings)} onChange={setMemoryGraphSettingsEdit} settings={memoryGraphSettings} />
                  : <p className="muted">{t("settings.loadingMemoryGraph")}</p>
              ) : null}
              {systemSettingsGroup === "idea-tree" ? (
                ideaTreeSettings
                  ? <IdeaTreeSettingsEditor
                    draft={ideaTreeSettingsEdit ?? createIdeaTreeSettingsDraft(ideaTreeSettings)}
                    onChange={setIdeaTreeSettingsEdit}
                    onSave={() => void saveIdeaTreeSettings(ideaTreeSettingsRequest(ideaTreeSettingsEdit ?? createIdeaTreeSettingsDraft(ideaTreeSettings)))}
                    saving={systemSettingsSaving}
                    settings={ideaTreeSettings}
                  />
                  : <p className="muted">{t("settings.loadingIdeaTree")}</p>
              ) : null}
              {systemSettingsGroup === "skills" ? <SkillManager
                client={client}
                onCatalogChange={setSkills}
                onDistillSession={distillCurrentSessionFromSettings}
                onError={reportSystemSettingsError}
                onOpenSession={openSkillSourceSession}
                onStartSkillCreation={startSkillCreationFromSettings}
                onWorkspaceLaunchHandled={(requestId) => setSkillWorkspaceLaunch((current) => current?.requestId === requestId ? undefined : current)}
                sessionId={activeSessionId}
                skills={skills}
                workspaceLaunch={skillWorkspaceLaunch}
              /> : null}
              {systemSettingsGroup === "specialists" ? <SpecialistManager client={client} connectors={connectors} knownSpecialists={specialists} onChanged={setSpecialists} onError={reportSystemSettingsError} skills={skills} skillsBackend={webSettings?.backend} /> : null}
              {systemSettingsGroup === "permissions" ? <PermissionGrantManager grants={permissionGrants.filter((grant) => grant.scope !== "once")} onRevoke={(grant) => void revokePermission(grant)} /> : null}
              {systemSettingsGroup === "runner-add" ? <RemoteHostManager
                client={client} addMode onHostsChange={updateSettingsRunners}
                onAdded={(id) => setSystemSettingsGroup(`runner:${id}`)} onCancelAdd={() => setSystemSettingsGroup("runner:local")}
                onCredentialEditStateChange={setRemoteCredentialDraftOpen} onError={reportSystemSettingsError}
              /> : null}
              {systemSettingsGroup.startsWith("runner:") || systemSettingsGroup === "remote" || systemSettingsGroup === "environments" ? <RunnerEnvironmentSettings
                key={selectedSettingsRunnerId} client={client} runnerId={selectedSettingsRunnerId} runner={selectedSettingsRunner} onError={reportSystemSettingsError}
                machine={<RemoteHostManager client={client} selectedRunnerId={selectedSettingsRunnerId} onHostsChange={updateSettingsRunners}
                  onCredentialEditStateChange={setRemoteCredentialDraftOpen} onError={reportSystemSettingsError} />}
              /> : null}
              {systemSettingsGroup === "connection" ? <>
                <div className="settings-detail-header"><span className="eyebrow">{t("settings.localAccess")}</span><h3>{t("settings.connection")}</h3><p>{t("settings.connectionHelp")}</p></div>
                {tokenRejected
                  ? <InlineErrorAlert detail={t("settings.tokenHelp")} title={t("settings.tokenRejectedTitle")} />
                  : <div className="config-note" role="status">{t("settings.tokenHelp")}</div>}
                <label><span>{t("settings.localToken")}</span><input autoComplete="off" autoFocus={!token || tokenRejected} type="password" value={tokenEdit ?? token} onChange={(event) => setTokenEdit(event.target.value)} /></label>
                <div className="config-note">{t("settings.tokenStorageHelp")}</div>
              </> : null}
            </SystemSettingsLayout>
            <SystemSettingsFooter
              busy={systemSettingsSaving}
              onCancel={cancelSystemSettings}
              onSave={() => void saveSystemSettings(false)}
              onSaveAndClose={() => void saveSystemSettings(true)}
            />
          </section>
        </div>
      ) : null}

      {projectCreationOpen && globalSettings ? <ProjectCreationDialog
        connectors={connectors}
        details={globalSettings}
        models={models}
        onCancel={() => setProjectCreationOpen(false)}
        onCreate={createProject}
        skillLibraries={skillLibraries}
        skills={skills}
      /> : null}
      {globalSearchOpen ? <GlobalSearchDialog
        hasMore={globalSearchHasMore}
        loading={globalSearchLoading}
        onClose={() => setGlobalSearchOpen(false)}
        onQueryChange={setGlobalSearchQuery}
        onSelect={(result) => void navigateToSearchResult(result)}
        query={globalSearchQuery}
        results={globalSearchResults}
        total={globalSearchTotal}
      /> : null}

      {settingsTarget ? (
        <div className="config-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) closeScopedSettings(); }}>
          <section aria-label={t("app.scopedSettingsAria", { kind: t(settingsTarget.kind === "project" ? "settings.project" : "settings.session") })} aria-modal="true" className="config-panel" role="dialog">
            <div className="config-header"><div><span className="eyebrow">{t("app.scopedOverrides", { kind: t(settingsTarget.kind === "project" ? "settings.project" : "settings.session") })}</span><h2>{settingsTarget.label}</h2></div><button className="icon-button" onClick={closeScopedSettings} aria-label={t("app.closeScopedSettings")} title={t("app.closeScopedSettings")}><CloseIcon size={20} /></button></div>
            {scopedSettingsProject ? <ProjectDescriptionEditor
              key={scopedSettingsProject.id}
              project={scopedSettingsProject}
              onSave={async (description) => {
                const updated = await client.updateProject(scopedSettingsProject.id, { description });
                setProjects((current) => current.map((item) => item.id === updated.id ? updated : item));
              }}
            /> : null}
            {scopedSettingsErrors.map((detail) => <InlineErrorAlert
              detail={detail}
              key={detail}
              onDismiss={() => setScopedSettingsErrors((current) => current.filter((item) => item !== detail))}
            />)}
            {scopedSettings ? <ScopedSettingsEditor
              afterFields={<>
                {scopedSettingsProject ? <ProjectRemoteSettings
                  client={client}
                  onError={reportScopedSettingsError}
                  onProjectChange={(updated) => setProjects((current) => current.map((item) => item.id === updated.id ? updated : item))}
                  project={scopedSettingsProject}
                /> : null}
                {scopedSettingsSession && scopedSettingsSessionProject ? <SessionRemoteSettings
                  client={client}
                  disabled={session?.id === settingsTarget.id && sessionReadOnly}
                  onError={reportScopedSettingsError}
                  onSessionChange={syncSessionSummary}
                  project={scopedSettingsSessionProject}
                  session={scopedSettingsSession}
                /> : null}
              </>}
              connectors={connectors}
              details={scopedSettings}
              disabled={settingsTarget.kind === "session" && session?.id === settingsTarget.id && sessionReadOnly}
              key={resourceTargetKey(settingsTarget)}
              models={models}
              onSave={saveScopedSettings}
              scopeLabel={t(settingsTarget.kind === "project" ? "settings.project" : "settings.session")}
              skillLibraries={skillLibraries}
              skillScope={settingsTarget.kind === "project" ? "project" : "session"}
              skills={skills}
              skillsBackend={webSettings?.backend}
            /> : <p className="muted">{t("app.loadingScopedSettings")}</p>}
          </section>
        </div>
      ) : null}

      {deletionTarget && deletionImpact ? <DeletionDialog
        confirmation={deletionConfirmation}
        impact={deletionImpact}
        label={deletionTarget.label}
        onCancel={() => { setDeletionTarget(undefined); setDeletionImpact(undefined); setDeletionConfirmation(""); }}
        onChangeConfirmation={setDeletionConfirmation}
        onConfirm={() => void confirmDeletion()}
      /> : null}
      <ResearchPackageDialogs
        client={client}
        key={researchPackageDialog ? `${researchPackageDialog.kind}:${researchPackageDialog.sessionId}` : "closed"}
        onClose={() => setResearchPackageDialog(undefined)}
        onExportQueued={(filename) => pushToast("info", t("researchPackage.backgroundQueued"), t("researchPackage.backgroundQueuedDetail", { filename }))}
        onContinued={openResearchContinuation}
        onImported={async (importedSessionIds) => {
          const projectId = researchPackageDialog?.projectId;
          if (!projectId) return;
          const [items, allItems] = await Promise.all([client.listSessions(projectId, sessionListState), client.listSessions(projectId, "all")]);
          if (activeProjectIdRef.current !== projectId) return;
          setSessions(items);
          setArtifactSessions(allItems);
          setArtifactSessionCatalogProjectId(projectId);
          const currentSessionId = activeSessionIdRef.current;
          // The import wrote into the session the user was already looking at
          // (the dialog imports into the current session when it can): there is
          // nothing to open, and switching away from it would hide the history
          // that was just restored into it.
          if (currentSessionId && importedSessionIds.includes(currentSessionId)) {
            await refreshSession(currentSessionId);
            return;
          }
          // A separate read-only copy was created. Open it: the import has just
          // told the user this package is a locked snapshot, and leaving the
          // previous writable session on screen is what made one import look
          // like two open sessions — with the writable one the only place to
          // type. A writable continuation is still created only on request.
          const imported = importedSessionIds.find((id) => items.some((item) => item.id === id));
          if (!imported) return;
          setWorkspaceView("session");
          setOpenSubagentId(undefined);
          setMessage("");
          setActiveSessionId(imported);
        }}
        target={researchPackageDialog}
      />

    </div>

      <FeedbackDialog />
    </PluginWebHost></ResearchContinuationContext.Provider></RuntimeConfigClient.Provider></ErrorDiagnosticClient.Provider>
  );
}


export {
  buildCreateSessionRequest,
  buildConversationBlocks,
  clearSessionTimeline,
  collectTimelinePermissionRequestIds,
  ComposerNoModelNotice,
  ComposerRunButton,
  followSessionTitleRefinement,
  forgetSession,
  hydrateSessionRunTimeline,
  hydrateTimelineSubagents,
  hydrateTerminalRunTimelines,
  isSessionRunning,
  messageForSessionTitle,
  queuedCancelToast,
  reduceRunTimeline,
  reconcilePermissionTimeline,
  reconcileSessionTimelinePermissions,
  recordSessionTimelineEvent,
  requestRunStop,
  resolveComposerRunAction,
  shouldShowModelConfigurationCard,
  routeRunStreamEvent,
  runsRequiringEventReplay,
  selectSessionReplayRun,
  shouldApplySessionScopedUpdate,
  shouldRefreshUsageForEvent,
  sortSessionRuns,
};
export type {
  ComposerRunAction,
  SessionRunTimeline,
  SessionRunTimelines,
};
