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

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DesktopConfigurationRequest } from "../api/configuration.js";

import { artifactName } from "./artifact-labels.js";
import { mergeArtifactOutputs, retainedArtifactOutputs } from "./artifact-groups.js";
import {
  MAX_ATTACHMENTS,
  failUpload,
  mergeUpload,
  takeWithinLimit,
  type Attachment,
} from "./attachments.js";
import {
  LOCAL_CONTEXT_REFERENCE_LIMIT,
  localContextBridge,
  mergeLocalReferences,
  revealLocalContext,
} from "./local-context.js";
import { type ChatTiming, startChatTiming, timeRunEvent } from "./chat-timing.js";
import { resolveCatalog, resolveConnection } from "./bootstrap.js";
import { documentPayload } from "./document-payload.js";
import { changedFiles } from "./file-changes.js";
import { changesPanel, createPanelRefresh, type PanelRefresh } from "./panel-refresh.js";
import { fileName } from "./paths.js";
import { byRecency, reusableDraft, resumeOnBoot, withConversation } from "./session-order.js";
import { moveDraft, removeDraft } from "./draft-store.js";
import { searchWorkbench } from "../api/workbench.js";
import { forgetProject, membershipAfterRead } from "./session-filter.js";
import {
  artifactHitPlan, isSearchable, pendingArtifactHit, SEARCH_DEBOUNCE_MS, withoutArchivedHits, type PendingArtifact,
} from "./session-search.js";

import { listedSession, sessionReadOnly } from "./session-read-only.js";
import { sessionTitle } from "./session-title.js";
import { pushToast } from "./toast-stack.js";
import { formatByteLimit, splitBySize } from "./upload.js";
import {
  closeTab as closeTabIn,
  initialTabState,
  patchVersion,
  placeDocument,
  type DocumentRequest,
  type PreviewSlot,
  type TabState,
} from "./preview-tabs.js";
import { ApiClient, ApiRequestError, isAbortError, isAuthFailure } from "../api/client.js";
import { getHealth, getSettings, listModels, listProviders, setGlobalModel } from "../api/models.js";
import {
  cancelCurrentRun,
  cancelRun,
  createProject as createProjectRequest,
  createSession,
  deleteProject as deleteProjectRequest,
  archiveSession as archiveSessionRequest,
  deleteSession,
  ensureInbox,
  getProjectWorkspace,
  getSession,
  getWorkspaceUploadLimit,
  listArtifactOutputs,
  listExecutionRuns,
  listProjects,
  listSessionArtifactDirectory,
  listRuns,
  listSessions,
  listWorkspaceFiles,
  moveSession as moveSessionRequest,
  publishWorkspaceArtifact as publishWorkspaceArtifactRequest,
  reorderSessionRunQueue,
  readArtifactVersion,
  readRunFileDiff,
  readWorkspaceFile,
  restoreSession as restoreSessionRequest,
  type DocumentBytes,
  renameProject as renameProjectRequest,
  updateProjectWorkspace,
  updateSession,
  uploadWorkspaceFiles,
  deliverQueuedRun,
  sendQueuedRunNow as sendQueuedRunNowRequest,
  isAwaitingQueueSlot,
} from "../api/sessions.js";
import { decidePermissionRequest, listPermissionRequests } from "../api/permissions.js";
import {
  cancelReview,
  getReviewerSettings,
  getSessionReviewerSettings,
  listArtifactReviews,
  listReviewerAuditTasks,
  requestReview,
  updateSessionReviewerSettings,
} from "../api/reviewer.js";
import { listRunEvents, streamMessage, subscribeRunEvents, type RunEventHandler } from "../api/stream.js";
import type {
  ApprovalMode,
  ArtifactReviewRun,
  ChatMessage,
  ComposerReference,
  ClientTurnOrigin,
  ExecutionRun,
  ModelProfile,
  ModelProvider,
  ModelProviderPreset,
  ReviewerAuditTask,
  ReviewerSpecialistLevel,
  RuntimeSettingsDetails,
  PermissionDecision,
  Project,
  Session,
  SessionActiveRun,
  SessionArtifactOutput,
  SessionDetail,
  SessionRun,
  SessionRunStatus,
  SessionReviewerSpecialistSettings,
  WorkbenchSearchResponse,
  WorkbenchSearchResult,
  WorkspaceFile,
} from "../api/types.js";
import { closeRunStream, isLiveProgressEvent, reduceRunStream } from "../run-stream/reducer.js";
import { emptyRunStream, isLiveProgressAge, isTerminalRunStatus, type RunStreamState } from "../run-stream/model.js";
import { modelForNewConversation, readRememberedModel, writeRememberedModel } from "./session-model-memory.js";
import { readRememberedProject, resolveRememberedProject, writeRememberedProject } from "./last-project-memory.js";
import type { ReadableStorage } from "../state/storage.js";
import { pendingPermissions, reconcilePermissions } from "../run-stream/permission.js";
import { foldRunRecords, replayRun, type RunReplay } from "../run-stream/replay.js";
import { getLanguage, TEXT } from "../text.js";
import {
  MAX_WORKSPACE_IMAGE_BYTES,
  settleWorkspaceRead,
  workspaceFileFingerprint,
  type WorkspaceMedia,
} from "./workspace-media.js";
import { projectFolderBridge } from "./shell-bridge.js";
import { inheritForSession, newSessionRequest } from "./approval-mode-preference.js";
import { mergeListedRuns, mergeRunSnapshot } from "./session-runs.js";

/** A run in one of these states has not finished. `blocked` counts: the model
 *  is waiting on a permission decision, so the turn is still open. */
const ACTIVE_RUN_STATUSES: readonly SessionRunStatus[] = ["blocked", "queued", "running"];

export type BootState = "auth" | "loading" | "offline" | "ready" | "setup";
export type Connection = "degraded" | "offline" | "online";

export interface Toast {
  id: number;
  message: string;
  tone: "error" | "info";
  /** One command the notice can run — 打开所在位置 after a save. It lives on
   *  the notice itself, so it is gone when the row is. */
  action?: { label: string; onSelect: () => void };
  /** How many identical consecutive messages this row stands for (#1828). */
  count: number;
}

/** Names the consequence rather than asking "are you sure?". */
export interface ConfirmRequest {
  accept: string;
  body: string;
  /** The button that keeps things as they are. Defaults to 取消; a question
   *  whose "no" is *not* abandoning work names it (继续编辑). */
  dismiss?: string;
  /** Pass "" to omit the context chip above the title. */
  eyebrow?: string;
  modelReplacement?: { label: string; emptyLabel: string; models: ModelProfile[] };
  onAccept: (replacementModelId?: string) => void | Promise<void>;
  /** When set, the accept button stays disabled until the reader types exactly
   *  this text. For an action that destroys a whole Project in one press, the
   *  reader has to name what they are destroying (#1775). */
  requireTypedName?: string;
  title: string;
  /** Leads the body with a warning triangle instead of a bare sentence. */
  warning?: boolean;
  /** "plain" draws the confirmation as one decision — title, consequence, two
   *  answers, no chip, no ×, no rules, a 400px panel over a scrim that only
   *  dims. It is opt-in because the shared shell serves every irreversible
   *  action, and only the 开放网络 question is drawn that way (#2427). */
  variant?: "plain";
}

/** The composer's optimistic echo of the message being sent. It is replaced by
 *  the server's persisted copy at the post-run refresh, so the timeline shows
 *  the question while it is still streaming.
 *
 *  `kind` is set only for a turn the client sent on its own: the echo is then
 *  drawn the way the server will store it (a client notice, not the reader's
 *  bubble). Without it the live transcript would still impersonate the reader
 *  for the length of the turn, even though the stored row is marked. */
export interface PendingMessage {
  content: string;
  kind?: ChatMessage["kind"];
  /** Local path references sent with this message, kept on the optimistic echo
   *  so its chips remain visible until the server's persisted copy arrives. */
  references?: ComposerReference[];
}

/** A queued row the reader pressed "send now" on, echoed until the running
 *  answer takes it in.
 *
 *  These are kept apart from `PendingMessage` and they are a list, because the
 *  two kinds of echo live by different rules. An ordinary send is one message
 *  whose own turn will persist it, so its echo belongs to that turn's settle
 *  and dies with it. A press belongs to a *different* run — the one already
 *  streaming — and is resolved by that run's delivery frame, not by any settle;
 *  and several presses can be waiting at once, since each is made while the
 *  answer above it is still going. Putting them in one slot meant a press
 *  deleted the question being answered; one list for both meant a settle could
 *  not tell which entry was its own.
 *
 *  The echo is a plain user bubble with nothing under it. It exists so the
 *  sentence never leaves the screen between the press and the moment the
 *  server's own row reaches the transcript, and it leaves the instant that row
 *  arrives — there is no state to draw in between, so there is no field for
 *  one. */
export interface PendingDelivery {
  /** The queued run this echo stands for: what tells its row apart from a
   *  message the server has already written. */
  runId: string;
  /** The reader's words, as the queued row showed them. */
  content: string;
  /** Context references carried by the queued run's snapshot, so the pressed
   *  row keeps its local_path chips while it waits. */
  references?: ComposerReference[];
}

export type { PreviewSlot, TabState } from "./preview-tabs.js";

export interface WorkspaceState {
  /** The Project the open Session belongs to, or the inbox while no Session is
   *  open. Settings read this to know which Project they are editing. */
  activeProject?: Project;
  /** The project new sessions land in. */
  activeProjectId?: string;
  /** Its name, which the composer and the Session bar show. The inbox is titled
   *  with the interface's own word for it, never with the stored name. */
  activeProjectName?: string;
  /** The files in the composer, oldest first. Cleared when the open Session
   *  changes, and emptied of what it sent by a send. */
  attachments: Attachment[];
  /** Local read-only path references held for the next user message. Cleared
   *  on a Session change and consumed by a normal send; never copied into the
   *  Session workspace. */
  contextReferences: ComposerReference[];
  connection: Connection;
  confirm: ConfirmRequest | undefined;
  defaultModelId?: string;
  /** The mode a conversation created now would run under (project/global default). */
  defaultApprovalMode?: ApprovalMode;
  detail?: SessionDetail;
  /** Counts the drafts started since the app opened. Two consecutive drafts
   *  share no Session id, so this is what tells them apart. */
  draftEpoch: number;
  /** The Project standalone conversations live in. It is a Project like any
   *  other — settings, runner allowlist, workspace — that the server keeps out
   *  of `GET /api/projects` and hands out through `POST /api/inbox`. */
  inboxProject?: Project;
  /** Every finished run of the open session, rebuilt from its events, oldest
   *  first. The transcript renders each in the place of the answer it wrote —
   *  the persisted transcript has no thinking, so a run that is not replayed
   *  shows a bare answer with none of the work that produced it behind it. */
  replays: RunReplay[];
  loadingSession: boolean;
  /** True while a research copy is open but its destination GET has not
   *  confirmed ownership. Writes must wait; a failed read keeps this set. */
  copyWriteBlocked: boolean;
  models: ModelProfile[];
  /** Whether one or more Session artifact catalog reads are still in flight. */
  artifactsLoading: boolean;
  outputs: SessionArtifactOutput[];
  /** The open session's recorded executions. Each one says which workspace
   *  files it created or modified, which is how a turn lists what it wrote
   *  when the model declared no artifact for it. */
  executionRuns: ExecutionRun[];
  panelFiles: WorkspaceFile[];
  pendingMessage?: PendingMessage;
  /** Every row pressed ↑ whose message has not reached the model yet, in the
   *  order the presses were made. A list because several can wait at once. */
  pendingDeliveries: PendingDelivery[];
  /** What the model form needs to build a provider: the server's presets
   *  (which carry the protocol and variant) and the saved providers (which it
   *  updates instead of duplicating). */
  presets: ModelProviderPreset[];
  /** The Projects the user made, oldest first. The inbox is not here. */
  projects: Project[];
  providers: ModelProvider[];
  /** The inbox's Sessions, newest first — the sidebar's 会话 section. */
  recent: Session[];
  /** Every review of the open session's report-shaped versions, oldest first.
   *  The conversation joins these to checkpoint messages by `toolCallId`. */
  reviews: ArtifactReviewRun[];
  /** The open session's Reviewer preferences, once read. */
  reviewerSettings?: SessionReviewerSpecialistSettings;
  /** The durable review queue. It is what says a review is running at all:
   *  an automatic review never writes into the session's run stream. */
  reviewerTasks: ReviewerAuditTask[];
  /** The system-wide Reviewer switch. `false` means no Session can review,
   *  whatever its own preference says; `undefined` means it has not been read. */
  reviewerEnabled?: boolean;
  /** The run that is streaming right now, or the one that was still going when
   *  the session was opened. Finished runs are not here — they are in
   *  `replays`, which is what puts each of them back in its own place. */
  run: RunStreamState;
  running: boolean;
  /** The open session's queued runs, in `queueOrder`. A message sent while a
   *  run is going is one of these: the server queues it rather than refusing,
   *  and executes it when the active run ends. Terminal entries leave the list
   *  — the run that took the queue slot is followed as the new active run. */
  queuedRuns: SessionRun[];
  /** Every run of the open session, as the server lists them. The transcript
   *  reads the records to place a sentence a running answer took in at its
   *  turn boundary: `consumedByRunId` says which answer owns it, and stored
   *  order cannot. Kept whole rather than filtered to what the queue needs,
   *  because the listing is one read either way and a finished run's record is
   *  exactly the one the placement asks for. */
  runRecords: SessionRun[];
  selectedModelId?: string;
  sessionId?: string;
  /** The query the search field holds, and what `GET /api/search` answered. */
  searchQuery: string;
  searchResults?: WorkbenchSearchResponse;
  searchError?: string;
  /** Every Project's Sessions, keyed by Project id and including the inbox.
   *  The sidebar reads a Project's list from here; `recent` is the inbox's
   *  slice of it. */
  sessionsByProject: Record<string, Session[]>;
  /** The one unfinished run each Session shows on its own sidebar row, keyed
   *  by Session id. Populated from the list route and kept current by the run
   *  event stream, so a background turn keeps its indicator when another
   *  conversation is open. */
  sessionRuns: Record<string, SessionActiveRun | undefined>;
  tabs: TabState;
  toasts: Toast[];
  /** The per-file upload ceiling `/api/health` reported, in bytes. `undefined`
   *  while it is unknown, which is not the same as no limit. */
  uploadLimit?: number;
  /** The Hyperbot connection state `/api/health` reported. Present only on the
   *  Hyperbot backend: `configured === false` is what opens the setup guide. */
  hyperbot?: { configured: boolean; error?: string; missing: string[] };
  /** True while a batch of files is being sent, so the composer can say so and
   *  a second drop cannot start a second upload. */
  uploading: boolean;
}

/** A ready copy can lose its destination after the list refresh. The final
 *  detail, including a same-row retry, must still belong to this receipt. */
export interface CopyOpenGuard {
  sourceId: string;
  matches: (detail: Session) => boolean;
}

export interface WorkspaceActions {
  /** Returns true when the close emptied the panel, which collapses it. */
  closeTab: (tabId: string) => boolean;
  /** Opens the confirmation dialog. Exposed so a settings row can route its own
   *  destructive action through the same dialog instead of growing a second one. */
  confirmAction: (request: ConfirmRequest) => void;
  /** Take every card out of the composer. The tray's 清空附件. */
  clearAttachments: () => void;
  /** Add local read-only path references from the Add context menu. */
  addContextReferences: (references: ComposerReference[]) => void;
  /** Remove one local read-only path reference from the composer. */
  removeContextReference: (id: string) => void;
  /** Reveal a local reference in the system file manager, reporting a missing
   *  or unauthorized path rather than failing silently. */
  revealContextReference: (reference: ComposerReference) => Promise<void>;
  /** Answer one authorization request raised by the running turn. */
  decidePermission: (requestId: string, decision: PermissionDecision) => Promise<void>;
  /** Reversible: moves the Session to 设置 → 会话管理 and makes it read-only
   *  there, so it does not ask first. */
  archiveSession: (session: Session) => Promise<void>;
  /** `onSettled` runs after the delete and the list refresh it causes, so a
   *  pane that opened its own listing can redraw without guessing when. */
  deleteSession: (session: Session, onSettled?: () => void) => void;
  /** The inverse; nothing is destroyed, so it does not ask. The Session an
   *  archived page holds is the detail, which carries the id the request needs,
   *  so the action asks for nothing more than that. */
  restoreSession: (session: Pick<Session, "id">) => Promise<void>;
  /** The sidebar's search field: debounced `GET /api/search`. */
  search: (query: string) => void;
  /** Ask the route for the page after the hits already on screen. */
  searchMore: () => void;
  /** That page is in flight. */
  searchMoreBusy: boolean;
  /** Open what a result names. */
  openSearchResult: (result: WorkbenchSearchResult) => void;
  /** The same gate for a Project: accepting removes it with every Session it
   *  holds, and the open conversation if it was one of them. */
  deleteProject: (project: Project) => void;
  dismissConfirm: () => void;
  dismissToast: (id: number) => void;
  finishSetup: () => void;
  /** Make a Project from a name alone and open the Session the server creates
   *  with it — the sidebar's 新建项目. `externalRoot` makes the new Project's
   *  workspace the chosen local folder. */
  createProject: (name: string, externalRoot?: string) => Promise<void>;
  /** Reveal an external Project's folder; when it is gone, say so and offer to
   *  point the Project at another folder instead of opening nothing. */
  openProjectFolder: (project: Project) => Promise<void>;
  /** Choose another folder for an external Project. */
  reassignProjectFolder: (project: Project) => Promise<void>;
  /** Whether an external Project's folder is usable right now; `undefined`
   *  when the status cannot be read. */
  projectWorkspaceStatus: (project: Project) => Promise<{ exists: boolean; writable: boolean } | undefined>;
  /** Start a Session in `projectId`, or in the inbox when it is omitted. The
   *  Session is written at click time, as the button has always done. */
  newSession: (projectId?: string) => void;
  /** Point the next conversation at `projectId`, or at the inbox (`undefined`),
   *  without writing anything: the welcome page's project picker. The Session
   *  is created by the first message, as it would be from an untouched draft. */
  selectProject: (projectId?: string) => void;
  openArtifact: (output: SessionArtifactOutput) => Promise<void>;
  /** The authenticated media a preview's own Session can read. The panel's
   *  artifact list reaches every Session's output, so a document opened from
   *  another Session must read its images with that Session's listing and
   *  client. `undefined` until that listing has been read. */
  workspaceMediaFor: (sessionId?: string) => WorkspaceMedia | undefined;
  /** Open a workspace file by path. The listing's other fields are not needed:
   *  a turn's file list names a path and nothing else. */
  openFile: (file: Pick<WorkspaceFile, "path">) => Promise<void>;
  /** Open what one run did to a file, as a line comparison. */
  openFileDiff: (runId: string, file: Pick<WorkspaceFile, "path">) => Promise<void>;
  /** Put another version of the artifact an open tab is showing on screen. The
   *  tab itself stays where it is — see `selectArtifactVersion`. */
  selectArtifactVersion: (tabId: string, output: SessionArtifactOutput) => Promise<void>;
  selectPanelTab: (tabId: string) => void;
  /** `projectId` is the Project the row came from: naming it lets the app file
   *  later writes under it before the Session read comes back. */
  openSession: (sessionId: string, projectId?: string, copy?: CopyOpenGuard) => Promise<void>;
  /** Quietly re-read the open Session's transcript and runs (used while a
   *  scheduled task may deliver new turns into it). */
  refreshOpenSession: () => Promise<void>;
  /** Publish one workspace file a stopped run's notice listed as an Artifact.
   *  `runId` is that notice's run; the service records the version under the
   *  file's recorded producer when it names a Session run. */
  publishWorkspaceArtifact: (path: string, runId: string) => Promise<void>;
  renameProject: (project: Project, name: string) => Promise<void>;
  renameSession: (session: Session, title: string) => Promise<void>;
  /** Re-read the model catalog after the wizard or settings changed it. */
  refreshCatalog: () => Promise<void>;
  /** Keep upload preflight in step with the quota response confirmed by the service. */
  applyQuotaSettings: (settings: import("../api/types.js").SystemQuotaSettings) => void;
  /** Reconcile a saved card and follow its server-created continuation. */
  refreshConfiguration: (request: DesktopConfigurationRequest) => void;
  /** File a Session into another Project (including 会话). The lists, the
   *  open detail and the artifact/workspace panels follow the new Project. */
  moveSession: (session: Session, projectId: string) => Promise<void>;
  /** Re-read session rows after research import, continuation or branching. */
  refreshSessions: (verify?: (visible: readonly Session[] | undefined) => Promise<void>) => Promise<void>;
  /** Take one card out of the composer. The file stays in the workspace: the
   *  upload has already happened, and this is the tray, not the workspace. */
  removeAttachment: (id: string) => void;
  /** Send one failed card again, keeping its place in the tray. */
  retryAttachment: (id: string) => void;
  /** Clear the view back to an empty draft, writing nothing. Used by 新增会话
   *  before it creates, by a deletion that removed the open Session, and by the
   *  first-run guide, which is about the welcome page and puts the conversation
   *  it interrupted back through `openSession` when it ends. */
  startDraft: () => void;
  retryBoot: () => void;
  /** Turn the open session's automatic review on or off. The server accepts
   *  this on its own, like the approval mode. */
  setAutomaticReview: (enabled: boolean) => Promise<void>;
  /** Choose how much the open session's reviews check. */
  setReviewLevel: (level: ReviewerSpecialistLevel) => Promise<void>;
  /** Ask for the session's artifacts to be reviewed again. The review itself
   *  lands later, through the queue, on a new checkpoint card. */
  reviewCheckpoint: () => Promise<void>;
  /** Review the open session's current artifacts now, without waiting for a
   *  new version to arrive. */
  runReview: () => Promise<void>;
  /** Ask the coordinator to stop whatever it is running for this session. */
  stopReview: () => Promise<void>;
  selectModel: (modelId: string) => Promise<void>;
  /** Send one message and stream the run it starts. `timing` is the turn's
   *  timing when the caller started it at the press; a caller that passes none
   *  gets its own, and the records then differ only in where the clock
   *  begins. */
  send: (content: string, clientOrigin?: ClientTurnOrigin, timing?: ChatTiming) => Promise<void>;
  /** Reads the live copy-write gate, including the tick before React paints it. */
  copyWritesBlocked: () => boolean;
  /** Cancel one queued run of the open session. The server refuses it once
   *  the run has started, so the answer's status decides the notice: a
   *  cancelled queue slot is quiet, anything else tells the reader to use
   *  停止 instead. */
  /** The recall's own answer: `cancelled` is the only status that took the
   *  run back (the pencil seeds the composer only then), `running`/`blocked`
   *  or a terminal status means the scheduler won the race, and `undefined`
   *  means the request never reached an answer. */
  cancelQueuedRun: (runId: string, options?: { silent?: boolean }) => Promise<SessionRunStatus | undefined>;
  /** Put a recalled queue sentence back through the send path — but only
   *  while a live run still exists to queue behind. `false` means no live
   *  run is left and nothing was sent; the caller keeps the sentence (F36). */
  recallQueuedMessage: (content: string) => boolean;
  /** Rewrite the queue order from the queue card's drag. The server refuses a
   *  list that no longer matches the still-queued runs (the drag raced the
   *  scheduler); on refusal the queue is re-read so the card snaps back to the
   *  server's truth instead of keeping an order that was never written. */
  reorderQueue: (orderedRunIds: string[]) => Promise<void>;
  /** The queue row's ↑ key: put this message into the conversation now. The
   *  reader's words go up as an ordinary bubble in the same frame, the row
   *  leaves the queue, and the system picks the moment to hand it over. A
   *  refused press takes the bubble back and restores the row. */
  sendQueuedRunNow: (runId: string) => Promise<void>;
  /** Set how the open session handles approvals. The server accepts this on its
   *  own, so the composer's permission picker does not have to resend anything
   *  else about the session. */
  setApprovalMode: (mode: ApprovalMode) => Promise<void>;
  /** Bind an expert to the open session, or clear it with `undefined`. Like the
   *  permission mode, the choice lives on the session, so there is nothing to
   *  write before one exists. */
  selectSpecialist: (specialistId?: string) => Promise<void>;
  /** Change the global default from 设置 › 模型. Distinct from `selectModel`,
   *  which points the *open* session at a profile without touching the default
   *  that future sessions inherit. */
  setDefaultModel: (modelId: string) => Promise<void>;
  stop: () => Promise<void>;
  toast: (message: string, tone?: Toast["tone"], action?: Toast["action"]) => void;
  /** Put files in the open session's workspace, opening a session first if the
   *  app has none. Resolves true when at least one file was written — the
   *  caller uses that to show where it went rather than opening the workspace
   *  over an upload that never happened. */
  uploadFiles: (files: File[]) => Promise<boolean>;
}

export interface WorkspaceHandle {
  actions: WorkspaceActions;
  boot: BootState;
  state: WorkspaceState;
}

function isActiveRun(status: SessionRunStatus): boolean {
  return ACTIVE_RUN_STATUSES.includes(status);
}

function errorMessage(reason: unknown): string {
  if (reason instanceof Error && reason.message.trim() !== "") return reason.message;
  return TEXT.errors.generic;
}

/** How many Sessions' transcripts and replays stay in memory for an instant
 *  switch back. Beyond this the least recently viewed is dropped. */
const SESSION_CACHE_LIMIT = 8;

/** Remember one per-Session value under a size cap. Map keeps insertion order,
 *  so rewriting a key moves it to the end and the first key is the coldest. */
function rememberBounded<T>(cache: Map<string, T>, key: string, value: T): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > SESSION_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) return;
    cache.delete(oldest);
  }
}

/** A rebuilt set of run replays, stamped with the session epoch it was read in
 *  so a batch that outlived its session cannot be committed. */
interface ReplayBatch {
  epoch: number;
  replays: RunReplay[];
}

/** The browser storage when this app runs with one; a test or a restricted host may not. */
function modelStorage(): ReadableStorage | undefined {
  return (globalThis as { localStorage?: ReadableStorage }).localStorage;
}

/**
 * All of this app's state, in one place.
 *
 * A state library would be the usual answer, but there is one screen and one
 * subscriber, so a hook is the whole requirement — and it keeps the ordering
 * rules (bootstrap before sessions, run before refresh) in one file rather
 * than spread across reducers.
 *
 * Two server behaviours shape the run handling:
 *  - The `POST /messages` response closes when the run reaches a terminal
 *    status, so the end of the response body IS the end of the run.
 *  - A client disconnect cancels nothing. Only an explicit cancel route stops
 *    a run, which is why leaving a session mid-run is refused rather than
 *    silently abandoned.
 */
/** Append a page of hits, keeping the first occurrence of an id: the route
 *  pages over a list that is re-sorted per request, so a row updated between
 *  two calls can arrive twice. */
function mergeSearchHits(
  existing: WorkbenchSearchResult[],
  incoming: WorkbenchSearchResult[],
): WorkbenchSearchResult[] {
  const seen = new Set(existing.map((hit) => hit.id));
  const merged = [...existing];
  for (const hit of incoming) {
    if (seen.has(hit.id)) continue;
    seen.add(hit.id);
    merged.push(hit);
  }
  return merged;
}

export function useWorkspace(client: ApiClient, onAuthRejected: () => void): WorkspaceHandle {
  const [boot, setBoot] = useState<BootState>("loading");
  const [attempt, setAttempt] = useState(0);
  const [connection, setConnection] = useState<Connection>("online");
  const [hyperbot, setHyperbot] = useState<WorkspaceState["hyperbot"]>();
  const [activeProjectId, setActiveProjectId] = useState<string>();
  const [projects, setProjects] = useState<Project[]>([]);
  const [inboxProject, setInboxProject] = useState<Project>();
  const [sessionsByProject, setSessionsByProject] = useState<Record<string, Session[]>>({});
  // The listing is unfiltered now — archived Sessions are read for membership
  // and the sidebar draws the active subset — so there is no three-way state to
  // keep here any more.

  /** The query the field holds, the answer it produced and why it failed. */
  const [searchQuery, setSearchQuery] = useState("");
  const [searchAnswer, setSearchResults] = useState<WorkbenchSearchResponse>();
  const [searchError, setSearchError] = useState<string>();
  /** The next page of the same query is on its way. */
  const [searchMoreBusy, setSearchMoreBusy] = useState(false);
  /** Ids of the Sessions the last listing read as archived, for the search
   *  rules. Kept as state rather than a ref: a listing that lands after the
   *  answer has to re-run the filter, not leave archived hits on screen. */
  const [archivedIds, setArchivedIds] = useState<ReadonlySet<string>>(new Set());
  const searchTicket = useRef(0);
  /** The query `searchAnswer` belongs to, so an append cannot mix two answers. */
  const searchAnswerQuery = useRef("");
  /** The route's own cursor: offset + rows it returned, which a dedupe does not move. */
  const searchCursor = useRef(0);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** A search hit for an artifact, waiting for the panel to list it. */
  const pendingArtifact = useRef<PendingArtifact | undefined>(undefined);
  /** The Session the reader was on when that hit was clicked. The wait ends if
   *  they leave it; it does not require them to enter the hit's Session. */
  const pendingArtifactSession = useRef<string | undefined>(undefined);
  /**
   * Bumped by every artifact hit.
   *
   * A hit for the Session that is already open changes neither `sessionId` nor
   * `outputs`, so an effect keyed on those alone would never run for it and the
   * click would close the results and open nothing. The pending ref carries the
   * what; this counter is what makes the effect re-read it.
   */
  const [artifactTicket, setArtifactTicket] = useState(0);
  /** The newest list read, so a superseded one cannot paint over it. */
  const refreshTicket = useRef(0);
  /** The client that currently owns this workspace. A swap or unmount clears it
   *  before any older callback can claim a ticket, write, or report. */
  const liveClient = useRef<ApiClient | undefined>(client);
  // A client swap or unmount retires the in-flight listing immediately. The
  // older callback must not start the next read, write state, or report.
  useLayoutEffect(() => {
    liveClient.current = client;
    return () => {
      liveClient.current = undefined;
      refreshTicket.current += 1;
    };
  }, [client]);
  const ownsClient = (owner: ApiClient | undefined) => owner !== undefined && liveClient.current === owner;
  /** Every Session a read has seen, archived ones included. Pruning runs against
   *  this: the sidebar shows the active set, but a Session that was archived —
   *  or deleted elsewhere — has to be judged on whether the server still has it,
   *  not on whether the sidebar draws it. */
  const membershipRef = useRef<Set<string> | undefined>(undefined);
  const [sessionId, setSessionId] = useState<string>();
  // A draft has no Session to be named by, and the welcome page has to be able
  // to tell one draft from the next — see `landingKey`.
  const [draftEpoch, setDraftEpoch] = useState(0);
  /** The same number the callbacks read synchronously. `startDraft` moves the
   *  epoch and the Session it creates has to know which draft page it left in
   *  the same tick, before React has rendered the next one. */
  const draftEpochRef = useRef(0);
  const draftKey = (): string => `draft-${draftEpochRef.current}`;
  const [detail, setDetail] = useState<SessionDetail>();
  const [loadingSession, setLoadingSession] = useState(false);
  const [copyWriteBlocked, setCopyWriteBlocked] = useState(false);
  const [models, setModels] = useState<ModelProfile[]>([]);
  /** The catalog as the latest render sees it. The 5 s catalog refresh installs a
   *  fresh array even when nothing changed, and a callback that closed over that
   *  array would land in `actions` — which is memoized and read by consumers
   *  that must not rerun (the account page reloads on its identity). */
  const modelsRef = useRef<ModelProfile[]>([]);
  modelsRef.current = models;
  const [presets, setPresets] = useState<ModelProviderPreset[]>([]);
  const [providers, setProviders] = useState<ModelProvider[]>([]);
  const [defaultModelId, setDefaultModelId] = useState<string>();
  /** The mode a conversation created right now would run under: the project or
   *  global default the service applies (#1204). */
  const [defaultApprovalMode, setDefaultApprovalMode] = useState<ApprovalMode>();
  const [selectedModelId, setSelectedModelId] = useState<string>();
  const [run, setRun] = useState<RunStreamState>(emptyRunStream);
  const [running, setRunning] = useState(false);
  /** The turn being timed on screen — see `app/chat-timing.ts`. A phase that
   *  is on screen only after a commit asks here, and the commit is what hands
   *  it to the frame that paints it. */
  const timingRef = useRef<ChatTiming | undefined>(undefined);
  useLayoutEffect(() => {
    timingRef.current?.committed();
  }, [run]);
  useEffect(() => () => {
    timingRef.current?.dispose();
    timingRef.current = undefined;
  }, []);
  const pendingConfigurationRefresh = useRef<DesktopConfigurationRequest | undefined>(undefined);
  const configurationRefreshEpoch = useRef(0);
  const configurationRetryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const followedConfigurationRuns = useRef(new Set<string>());
  const [pendingMessage, setPendingMessage] = useState<PendingMessage>();
  /** The pressed rows on screen, in press order. Not part of `pendingMessage`:
   *  see `PendingDelivery` for why the two cannot share a slot, and why this is
   *  a list where that is one message. */
  const [pendingDeliveries, setPendingDeliveries] = useState<PendingDelivery[]>([]);
  const pendingDeliveriesRef = useRef<PendingDelivery[]>([]);
  /** One funnel for the presses, like `commitQueuedRuns`: several async paths
   *  arrive from outside a render, and the ref is what a callback reads. */
  const commitPendingDeliveries = useCallback((next: (current: PendingDelivery[]) => PendingDelivery[]) => {
    pendingDeliveriesRef.current = next(pendingDeliveriesRef.current);
    setPendingDeliveries(pendingDeliveriesRef.current);
  }, []);
  /**
   * Retire the press bubbles the server's own rows have replaced.
   *
   * A press draws its sentence immediately, before the server has written
   * anything, so the reader never sees the message leave the screen. The
   * server's row is what ends that stand-in, and only once it is actually in
   * the transcript: a bubble dropped while its row was still being written
   * would take the sentence off screen and leave the reader looking at an
   * answer to a question they can no longer see.
   *
   * So this is called wherever a fresh transcript and run list land together,
   * and it drops a bubble only for a run whose `userMessageId` names a message
   * that transcript holds. The sentence moves from below the answer to above
   * it in one frame, which is the visible cost of never showing a blank.
   */
  const releaseDeliveredBubbles = useCallback((
    runs: readonly SessionRun[], messages: readonly ChatMessage[],
  ) => {
    const written = new Set(messages.map((message) => message.id));
    const replaced = new Set(runs
      .filter((run) => run.userMessageId !== undefined && written.has(run.userMessageId))
      .map((run) => run.id));
    if (replaced.size === 0) return;
    commitPendingDeliveries((current) => current.some((entry) => replaced.has(entry.runId))
      ? current.filter((entry) => !replaced.has(entry.runId))
      : current);
  }, [commitPendingDeliveries]);
  const [replays, setReplays] = useState<RunReplay[]>([]);
  const [outputs, setOutputs] = useState<SessionArtifactOutput[]>([]);
  const [artifactsLoading, setArtifactsLoading] = useState(false);
  const [panelFiles, setPanelFiles] = useState<WorkspaceFile[]>([]);
  /** The workspace listing each Session's previews read images from. The open
   *  Session is refreshed with the panel; another Session's is read when a
   *  document from its artifacts is opened. */
  const [mediaListings, setMediaListings] = useState<Record<string, WorkspaceFile[]>>({});
  /** Bytes already read for a Session's preview images, keyed by path and
   *  fingerprint, so a panel refresh that leaves a figure alone does not fetch
   *  it again. Bounded by decoded bytes, like the transcript's reader. The
   *  cache is dropped when the ApiClient changes: a new token must not be served
   *  the old client's read. */
  const mediaReads = useRef(new Map<string, {
    bytes: number;
    reads: Map<string, Promise<DocumentBytes>>;
    sizes: Map<string, number>;
  }>());
  /** The media object each Session's previews use. It keeps its identity until
   *  a listed file's fingerprint or the ApiClient changes, so a refresh or a tab
   *  change does not re-render the document or re-read its figures. */
  const mediaCache = useRef(new Map<string, {
    client: ApiClient;
    fingerprint: string;
    media: WorkspaceMedia;
  }>());
  const [executionRuns, setExecutionRuns] = useState<ExecutionRun[]>([]);
  const [reviews, setReviews] = useState<ArtifactReviewRun[]>([]);
  const [reviewerTasks, setReviewerTasks] = useState<ReviewerAuditTask[]>([]);
  const [reviewerSettings, setReviewerSettings] = useState<SessionReviewerSpecialistSettings>();
  const [reviewerEnabled, setReviewerEnabled] = useState<boolean>();
  /** The settings the two Reviewer writers read, for the same reason every
   *  other write here keeps a ref: the callback must not close over a render. */
  const reviewerSettingsRef = useRef(reviewerSettings);
  reviewerSettingsRef.current = reviewerSettings;
  const [tabs, setTabs] = useState<TabState>(initialTabState);
  /** The documents on screen, for the refresh that runs outside a render. */
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [confirm, setConfirm] = useState<ConfirmRequest>();
  // A confirmation belongs to the client that opened it. Swapping or leaving
  // that client drops the dialog before its old accept callback can run.
  useLayoutEffect(() => {
    setConfirm(undefined);
    return () => { setConfirm(undefined); };
  }, [client]);
  const [uploading, setUploading] = useState(false);
  /** The per-file ceiling `/api/health` reported. `undefined` means the service
   *  did not say, which is not the same as "no limit" — see `splitBySize`. */
  const [uploadLimit, setUploadLimit] = useState<number | undefined>(undefined);
  /** The files in the composer, in the order they were chosen. They belong to
   *  the open Session — a draft has its own — and to the turn being written,
   *  which is why sending takes them away. */
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  /** The same list, for the reads that happen in a callback rather than a
   *  render: a second drop has to count what the first one added. */
  const attachmentsRef = useRef<Attachment[]>([]);
  const commitAttachments = useCallback((update: (current: Attachment[]) => Attachment[]) => {
    attachmentsRef.current = update(attachmentsRef.current);
    setAttachments(attachmentsRef.current);
  }, []);
  const [contextReferences, setContextReferences] = useState<ComposerReference[]>([]);
  const contextReferencesRef = useRef<ComposerReference[]>([]);
  const commitContextReferences = useCallback((update: (current: ComposerReference[]) => ComposerReference[]) => {
    contextReferencesRef.current = update(contextReferencesRef.current);
    setContextReferences(contextReferencesRef.current);
  }, []);

  // Mirrors for the async paths. A run's own callbacks outlive the render that
  // started them, so they cannot close over the state they need to read.
  const sessionRef = useRef<string | undefined>(undefined);
  const projectRef = useRef<string | undefined>(undefined);
  /** The listing 新建会话 reads to decide whether the empty page it would
   *  write already exists. A mirror for the same reason as the rest: the
   *  callback runs long after the render that made it. */
  const sessionsByProjectRef = useRef<Record<string, Session[]>>({});
  /** The inbox, for the paths that write a Session before a render can hand
   *  them one. `refreshSessionLists` is the only reader that may not fail. */
  const inboxRef = useRef<Project | undefined>(undefined);
  const draftModelOverride = useRef<string | undefined>(undefined);
  /**
   * The last model the user picked themselves, for conversations created later.
   *
   * Only an explicit pick writes it: opening a conversation reads that conversation's
   * own model and must not become the default for the next one (#1205). It is restored
   * from desktop storage at mount, so a conversation created after a restart still starts
   * from it.
   */
  const rememberedModelId = useRef<string | undefined>(readRememberedModel(modelStorage()));
  const modelSelectionEpoch = useRef(0);
  /** Which provider-catalog read is the newest. The registry is global, so a
   *  read that merely raced the next view still describes the truth; only an
   *  older read landing after a newer one is stale. */
  const catalogSeq = useRef(0);
  const modelSelectionQueue = useRef(Promise.resolve());
  const runningRef = useRef(false);
  /** The open session's queued runs, in `queueOrder`. Written through one
   *  funnel — several async paths arrive from outside a render — and cleared
   *  with the rest of the per-session state when the view moves on. */
  const [queuedRuns, setQueuedRuns] = useState<SessionRun[]>([]);
  const queuedRunsRef = useRef<SessionRun[]>([]);
  const commitQueuedRuns = useCallback((next: (current: SessionRun[]) => SessionRun[]) => {
    queuedRunsRef.current = next(queuedRunsRef.current);
    setQueuedRuns(queuedRunsRef.current);
  }, []);
  /** The rows the queue card draws from a run listing: every run still waiting
   *  for its slot, except the rows this view pressed 立即发送 on and is holding
   *  a bubble for — the press already took those out of the card, and the
   *  bubble stands for them until the run starts or the server writes their
   *  message. A `directSend` row created by a message sent while the queue is
   *  held (#2622) has no bubble: it waits behind the active run and stays in
   *  the card until the scheduler starts it. */
  const awaitingQueueRuns = useCallback((runs: readonly SessionRun[]): SessionRun[] =>
    runs.filter((run) => isAwaitingQueueSlot(run)
      && !pendingDeliveriesRef.current.some((entry) => entry.runId === run.id)), []);
  /** The open session's whole run listing, for the transcript's placement of a
   *  sentence a running answer took in. Written wherever a listing is read
   *  alongside the transcript — the placement is only as good as the listing
   *  that carried the same messages — and cleared with the rest of the
   *  per-session state when the view moves on.
   *
   *  Named apart from the `runs` each read names its own local by, so a write
   *  inside one of them cannot be mistaken for a read of this. */
  const [runRecords, setRunRecords] = useState<SessionRun[]>([]);
  const commitRunRecords = useCallback((next: SessionRun[]) => { setRunRecords(next); }, []);
  /** Checkpoint messages this window drew for a manual review, until the
   *  coordinator's own copy of one has been read back. */
  const optimisticCheckpoints = useRef(new Set<string>());
  const abortRef = useRef<AbortController | undefined>(undefined);
  const runRef = useRef<RunStreamState>(emptyRunStream());
  /** Rebuilt runs, per Session. A finished run's events never change, and
   *  reading them is one request per run: a Session the user comes back to
   *  keeps the ones it already rebuilt instead of paying for them again. The
   *  map is bounded — the transcript of a Session left long ago is not worth
   *  holding — with the oldest entry dropped first. */
  const replaysBySession = useRef(new Map<string, RunReplay[]>());
  // Opening another row can leave a useful read in flight. A newer read of
  // the same row, a missing detail, or a new client supersedes it.
  const pendingReplayReads = useRef(new Map<string, symbol>());
  /** Session details already shown, for the same reason: a switch paints the
   *  transcript it had and lets the re-read land behind it. */
  const detailsBySession = useRef(new Map<string, SessionDetail>());
  /** The workspace listing each Session last showed, so the panel is populated
   *  from the moment the Session opens rather than when `/files` answers. */
  const panelFilesBySession = useRef(new Map<string, WorkspaceFile[]>());
  /** Sessions whose workspace listing is being read for a preview, so a tab
   *  that is open while its Session is not does not ask again on every render. */
  const mediaListingReads = useRef(new Map<string, object>());
  useEffect(() => {
    for (const tab of tabs.tabs) {
      const target = tab.sessionId;
      if (tab.home || target === undefined || target === sessionId) continue;
      if (mediaListings[target] !== undefined || mediaListingReads.current.has(target)) continue;
      const read = {};
      mediaListingReads.current.set(target, read);
      void listWorkspaceFiles(client, target).then(
        (files) => {
          if (mediaListingReads.current.get(target) !== read) return;
          mediaListingReads.current.delete(target);
          rememberBounded(panelFilesBySession.current, target, files);
          setMediaListings((current) => (current[target] === undefined ? { ...current, [target]: files } : current));
        },
        () => {
          // A failed read leaves the document on its alt text; the next tab
          // change asks again.
          if (mediaListingReads.current.get(target) === read) mediaListingReads.current.delete(target);
        },
      );
    }
  }, [client, mediaListings, sessionId, tabs.tabs]);
  /** Bumped every time the open session goes away. Reading a session's runs is
   *  a batch of requests, and one can still be in flight when another session
   *  is opened; only the batch belonging to the current epoch may be committed. */
  const replayEpoch = useRef(0);
  const toastSeq = useRef(0);
  /** The Session the app is creating right now. A second click, or a send that
   *  races the click, joins that write instead of making a second Session —
   *  but only when it asks for the same Project: 新增会话 in one Project and a
   *  `+` on another are two different Sessions. */
  const sessionCreation = useRef<
    { projectId: string; promise: Promise<string | undefined>; token: object } | undefined
  >(undefined);
  /** Whether startup has already opened the Session it resumes. Resuming is a
   *  one-time event: a later listing must not pull the user out of a draft they
   *  went back to on purpose (a deletion, 新增会话 before its creation lands). */
  const resumed = useRef(false);
  /** Bumped whenever the open Session is replaced — opened or started fresh.
   *  A create still in flight may only adopt its Session while this matches, so
   *  a slow write cannot pull the view back from one the user has since opened. */
  const viewEpoch = useRef(0);
  // Only a failed initial read with no detail can reopen the selected row.
  const failedOpen = useRef<{ id: string; view: number; copy?: CopyOpenGuard } | undefined>(undefined);
  // Retrying the same row keeps its draft and view number, but replaces
  // the request. A late sibling response belongs to its original attempt.
  const opening = useRef<{ client: ApiClient; id: string; view: number; state: "reading" | "missing" | "ready" } | undefined>(undefined);
  // Each destination keeps its receipt until that row's current GET matches.
  // Opening, verifying, failing or leaving another copy must not replace it.
  const pendingCopies = useRef(new Map<string, CopyOpenGuard>());
  const writesBlocked = () => {
    const id = sessionRef.current;
    return id !== undefined && pendingCopies.current.has(id);
  };
  const markCopyWrite = (id: string, copy?: CopyOpenGuard) => {
    if (copy) pendingCopies.current.set(id, copy);
    setCopyWriteBlocked(sessionRef.current === id && pendingCopies.current.has(id));
  };
  const clearCopyWrite = (id: string) => {
    pendingCopies.current.delete(id);
    setCopyWriteBlocked(writesBlocked());
  };
  const holdCopyWrite = () => {
    setCopyWriteBlocked(writesBlocked());
  };
  const openSessionReadOnly = () => {
    const id = sessionRef.current;
    if (id === undefined) return false;
    return sessionReadOnly(detailsBySession.current.get(id)) !== undefined
      || sessionReadOnly(listedSession(sessionsByProjectRef.current, id)) !== undefined;
  };
  const writesRefused = () => writesBlocked() || openSessionReadOnly();
  /** Bumped by every send. A run's `settle` issues its reads when the turn
   *  ends and writes what they return once they land — a whole round trip
   *  later, and with the composer already usable again (`running` is cleared
   *  before `settle` is awaited). A message sent in that window is in neither
   *  the snapshot those reads return nor, once `settle` clears it, the pending
   *  one: the turn it just started loses the message it is answering, and
   *  anything derived from pending (the design the auto-continue anchor is
   *  counted against) loses it too. The epoch is how `settle` can tell whether
   *  the reads it started with are still the newest truth. */
  const sendEpoch = useRef(0);
  /** Bumped by every settle and by every session change. A settle issues its
   *  reads when a turn ends and writes what they return once they land — a whole
   *  round trip later, with the composer already usable again (`running` is
   *  cleared before it is awaited), so two settles can overlap. Only the newest
   *  one may write: an older one's reads predate everything the newer one read,
   *  and writing them last would put the older turn back on screen and replace
   *  the session's replay list with an older, shorter one. */
  const settleEpoch = useRef(0);
  /** The newest `settle`, for the queue hand-off to re-enter. A settle is
   *  declared with `useCallback` and cannot name itself, and the hand-off is
   *  called one await later than the definition anyway — the latest ref is
   *  what keeps the chain on the current settle even as the component
   *  re-renders. */
  const settleRef = useRef<((target: string, noHandoff?: boolean, settledRunId?: string, cardEpoch?: { stale: () => boolean }) => Promise<void>) | undefined>(undefined);
  /** The wires queued submits left open. Each holds a `closeOnTerminal`
   *  stream the server keeps until its run ends, and none of them owns the
   *  live-run abort slot — so leaving the Session (or closing the window)
   *  has to cut them here, or one SSE connection per queued message outlives
   *  the view that opened it. The runs themselves are untouched: a queued
   *  run survives a client disconnect, and cancellation is `cancelRun`'s to
   *  call. */
  const queueWiresRef = useRef(new Set<AbortController>());
  /** The light event wires that follow a background Session's run, keyed by
   *  `${sessionId}:${runId}`. They reuse the existing run-events route: a
   *  Session the reader switched away from still has to lose its sidebar
   *  indicator when its turn ends, without a page refresh. */
  const backgroundRunWires = useRef(new Map<string, AbortController>());
  /** Keys whose list reconciliation is already in flight after a broken
   *  background stream, so one failure does not fan out duplicate reads. */
  const backgroundRunReconciles = useRef(new Set<string>());
  /** Every Session's own unfinished run, for the sidebar rows. */
  const [sessionRuns, setSessionRuns] = useState<Record<string, SessionActiveRun | undefined>>({});
  /** Run ids a terminal event has already settled. A list read that raced that
   *  event can still carry the run as active; it must not resurrect the row. */
  const settledRunIds = useRef(new Set<string>());
  /** Bumped by every event that changes `sessionRuns`. A list read captures it
   *  before its first await; if it moved, the answer predates an event and may
   *  not erase the run that event just added. */
  const sessionRunsVersion = useRef(0);

  sessionRef.current = sessionId;
  projectRef.current = activeProjectId;
  inboxRef.current = inboxProject;
  sessionsByProjectRef.current = sessionsByProject;

  const toast = useCallback((message: string, tone: Toast["tone"] = "error", action?: Toast["action"]) => {
    const id = (toastSeq.current += 1);
    // The row owns the countdown: it is the part that knows whether a pointer
    // or the focus ring is holding the message open, which a timer started
    // here could not (#1803). How long it waits, an action's longer life
    // included, travels with the row too. A repeat of the row above only raises
    // its count, so a burst of identical failures is one readable row (#1828).
    setToasts((current) => pushToast(current, { id, message, tone, count: 1, ...(action ? { action } : {}) }));
  }, []);

  const dismissToast = useCallback((id: number) => {
    setToasts((current) => current.filter((entry) => entry.id !== id));
  }, []);

  const report = useCallback(
    (reason: unknown) => {
      if (isAuthFailure(reason)) {
        onAuthRejected();
        return;
      }
      toast(errorMessage(reason));
    },
    [onAuthRejected, toast],
  );

  /** The run state is written through one funnel so `runRef` can never drift
   *  from it — several async paths read it outside a render. */
  const updateRun = useCallback((next: (current: RunStreamState) => RunStreamState) => {
    runRef.current = next(runRef.current);
    setRun(runRef.current);
  }, []);

  const resetRun = useCallback(() => updateRun(() => emptyRunStream()), [updateRun]);

  /** Fold one run snapshot into the sidebar's per-Session indicators.
   *
   * Same-Session updates are authoritative: a queued message that starts
   * executing must replace its own "queued" mark. Across different runs the
   * priority decides, so a still-running turn is not hidden by a newly queued
   * message behind it. A terminal run clears only its own mark, leaving a
   * different active run — and its own indicator — alone. */
  const noteSessionRun = useCallback((sessionId: string, run: Pick<SessionRun, "id" | "status">) => {
    if (isTerminalRunStatus(run.status)) {
      settledRunIds.current.add(run.id);
      if (settledRunIds.current.size > 200) {
        const oldest = settledRunIds.current.values().next().value;
        if (oldest !== undefined) settledRunIds.current.delete(oldest);
      }
    }
    sessionRunsVersion.current += 1;
    setSessionRuns((current) => mergeRunSnapshot(current, sessionId, run));
  }, []);

  /**
   * Rebuild every finished run of the open session, in the order the server
   *  listed them (`listRuns` orders by `queueOrder`, oldest first, which is also
   *  the order the transcript needs).
   *
   * A session holds one run per turn taken, and each is replayed into a state
   * of its own rather than folded into a single one — see `RunReplay`. The
   * reading is deliberately incremental: a run already held is reused instead
   * of re-read, because a finished run's events never change and `settle` runs
   * after every message.
   *
   * Which runs are worth holding, and which of them may take a message's place,
   * is `replayRun`'s call — see it. The case it guards is a run recorded before
   * events were persisted: its replay is empty, so its stored answer is the only
   * account of it, and a reconstruction with nothing in it must not hide it.
   */
  const buildReplays = useCallback(
    async (target: string, runs: SessionRun[]): Promise<ReplayBatch> => {
      const epoch = replayEpoch.current;
      const held = new Map((replaysBySession.current.get(target) ?? [])
        .map((replay) => [replay.runId, replay]));
      const missing = runs.filter((entry) => isTerminalRunStatus(entry.status) && !held.has(entry.id));
      if (missing.length > 0) {
        const rebuilt = await Promise.all(
          missing.map(async (entry): Promise<RunReplay | undefined> => {
            try {
              return replayRun(entry, foldRunRecords(await listRunEvents(client, target, entry.id, 0)));
            } catch {
              // A run the server kept no events for. Its stored answer stands.
              return undefined;
            }
          }),
        );
        for (const replay of rebuilt) if (replay) held.set(replay.runId, replay);
      }
      const replays = runs.flatMap((entry) => held.get(entry.id) ?? []);
      // A request the catalog has already answered but whose
      // `permission.resolved` never reached the run stream replays as a card
      // nobody can press. The catalog is the only place that still knows the
      // answer, so one read settles every such card at once. Asked only when a
      // replay actually holds a pending one, which a healthy Session never
      // does.
      if (!replays.some((replay) => pendingPermissions(replay.state.permissions).length > 0)) {
        return { epoch, replays };
      }
      // Display-only correction: a failed read leaves the replay as it was.
      const authoritative = await listPermissionRequests(client, target).catch(() => undefined);
      if (!authoritative) return { epoch, replays };
      const reconciled = replays.map((replay) => {
        const permissions = reconcilePermissions(replay.state.permissions, authoritative);
        return permissions === replay.state.permissions
          ? replay
          : { ...replay, state: { ...replay.state, permissions } };
      });
      // The corrected replay replaces the cached copy, so the next settle does
      // not have to ask again.
      for (const replay of reconciled) held.set(replay.runId, replay);
      return { epoch, replays: reconciled };
    },
    [client],
  );

  /** Land a rebuilt batch — unless the session it was read for is already gone,
   *  in which case the reads were wasted but harmless. */
  const commitReplays = useCallback((target: string, batch: ReplayBatch) => {
    // The batch belongs to `target` whether or not it is still on screen, so
    // it is worth keeping either way; only the state write is gated.
    // A missing detail invalidates its preview, even if replay finishes later.
    if (batch.epoch !== replayEpoch.current && !detailsBySession.current.has(target)) return;
    rememberBounded(replaysBySession.current, target, batch.replays);
    if (batch.epoch !== replayEpoch.current || sessionRef.current !== target) return;
    setReplays(batch.replays);
  }, []);

  // ── bootstrap ────────────────────────────────────────────────────────────
  // Health first: it is the one route ahead of the token gate, so it separates
  // "the backend is not up" from "the backend rejected the credential".
  useEffect(() => {
    let cancelled = false;
    setBoot("loading");
    // With no credential there is nothing to check: the app is showing the
    // gate, and firing a request only to be refused would turn "paste your
    // token" into "the token was rejected" — the wrong thing to ask of a
    // first visit. Health is public, but everything behind it is not.
    if (client.token === "") return undefined;
    void (async () => {
      try {
        const health = await getHealth(client);
        if (cancelled) return;
        // Only the Hyperbot backend includes this field; another backend leaves
        // the guide closed rather than guessing from an absent setting.
        setHyperbot(health.hyperbotConfigured === undefined ? undefined : {
          configured: health.hyperbotConfigured,
          missing: health.hyperbotMissing ?? [],
          ...(health.hyperbotError ? { error: health.hyperbotError } : {}),
        });
        setConnection(resolveConnection(health));
      } catch (reason) {
        if (cancelled) return;
        if (isAuthFailure(reason)) {
          onAuthRejected();
          return;
        }
        setConnection("offline");
        setBoot("offline");
        return;
      }
      try {
        // The provider catalog is only needed by the two screens that configure
        // a model. A failure there must not block a workspace that would
        // otherwise work, so it degrades to an empty list instead of an offline
        // screen.
        const catalogRead = catalogSeq.current + 1;
        catalogSeq.current = catalogRead;
        const [profiles, settings, catalog] = await Promise.all([
          listModels(client),
          getSettings(client),
          listProviders(client).catch(() => ({ presets: [], providers: [] })),
        ]);
        if (cancelled) return;
        setModels(profiles);
        if (catalogRead === catalogSeq.current) {
          setPresets(catalog.presets);
          setProviders(catalog.providers);
        }
        const decision = resolveCatalog(profiles, settings.overrides);
        if (decision.boot === "setup") {
          setBoot("setup");
          return;
        }
        setDefaultModelId(decision.defaultModelId);
        setSelectedModelId(decision.defaultModelId ?? profiles[0]?.id);
        if (cancelled) return;
        setBoot("ready");
      } catch (reason) {
        if (cancelled) return;
        if (isAuthFailure(reason)) {
          onAuthRejected();
          return;
        }
        setConnection("offline");
        setBoot("offline");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [attempt, client, onAuthRejected]);

  const retryBoot = useCallback(() => setAttempt((current) => current + 1), []);

  /** Restore catalog and selection together after a local or another window's write. */
  const refreshModels = useCallback(
    async (background = false) => {
      const target = sessionRef.current;
      const projectId = projectRef.current;
      const epoch = modelSelectionEpoch.current;
      const view = viewEpoch.current;
      const catalogRead = catalogSeq.current + 1;
      catalogSeq.current = catalogRead;
      try {
        const [profiles, settings, catalog, fresh, projectSettings] = await Promise.all([
          listModels(client), getSettings(client), listProviders(client).catch(() => undefined),
          target ? client.request<RuntimeSettingsDetails>(`/api/sessions/${encodeURIComponent(target)}/settings`) : Promise.resolve(undefined),
          !target && projectId
            ? client.request<RuntimeSettingsDetails>(`/api/projects/${encodeURIComponent(projectId)}/settings`)
            : Promise.resolve(undefined),
        ]);
        // The provider registry is global rather than view-scoped, so the newest
        // read applies even when the view moved on while it was in flight: the
        // credits provider is created right after sign-in, which is also when
        // the first Session may be opening. An older read landing later is
        // still discarded, so it cannot put an empty registry back.
        if (catalog && catalogRead === catalogSeq.current) {
          setPresets(catalog.presets);
          setProviders(catalog.providers);
        }
        if (viewEpoch.current !== view || modelSelectionEpoch.current !== epoch) return;
        setModels(profiles);
        if (!profiles.length) {
          draftModelOverride.current = undefined;
          rememberedModelId.current = undefined;
          writeRememberedModel(modelStorage(), undefined);
          setDefaultModelId(undefined);
          setSelectedModelId(undefined);
          setBoot("setup");
          return;
        }
        // A remembered pick that left the catalog would point new conversations at a
        // model this instance cannot run, so drop it and fall back below (#1205).
        if (rememberedModelId.current && modelForNewConversation(rememberedModelId.current, profiles) === undefined) {
          rememberedModelId.current = undefined;
          writeRememberedModel(modelStorage(), undefined);
        }
        setDefaultModelId(settings.overrides.modelId);
        setDefaultApprovalMode((target ? undefined : projectSettings?.effective.defaultApprovalMode)
          ?? settings.effective.defaultApprovalMode ?? "ask_for_dangerous");
        if (fresh && target) {
          setDetail(current => {
            if (!current || current.id !== target) return current;
            const next = { ...current, modelId: fresh.effective.modelId, reviewModelId: fresh.effective.reviewModelId,
              settingsOverrides: fresh.overrides, thinkingMode: fresh.effective.thinkingMode, thinkingEffort: fresh.effective.thinkingEffort };
            rememberBounded(detailsBySession.current, target, next);
            return next;
          });
          setSelectedModelId(fresh.effective.modelId);
        } else {
          const inherited = projectSettings ? projectSettings.effective.modelId : settings.overrides.modelId;
          setSelectedModelId(draftModelOverride.current ?? modelForNewConversation(rememberedModelId.current, profiles) ?? inherited ?? profiles[0]?.id);
        }
      } catch (reason) {
        // Background reads retry on the next tick; rejected credentials still
        // go through the authentication gate. Explicit actions keep their toast.
        if (!background || isAuthFailure(reason)) report(reason);
      }
    },
    [client, report],
  );

  // ── projects and session lists ───────────────────────────────────────────
  /**
   * Artifacts read per Session, and the set of reads already in flight.
   *
   * The panel lists every Session's output, not only the open one's. A Session
   * cannot gain an artifact while it is not open — a run writes into the open
   * Session — so its list is read once and then kept; only the open Session is
   * re-read, by `refreshPanel`.
   */
  const artifactsBySession = useRef<Record<string, SessionArtifactOutput[]>>({});
  const artifactsReading = useRef(new Set<string>());
  /** Counts in-flight artifact catalog reads across both background listing and
   *  open-Session panel refreshes so 产物 can show a loading state instead of
   *  claiming there are no artifacts yet. */
  const artifactsInFlight = useRef(0);
  const beginArtifactRead = useCallback(() => {
    artifactsInFlight.current += 1;
    if (artifactsInFlight.current === 1) setArtifactsLoading(true);
  }, []);
  const endArtifactRead = useCallback(() => {
    artifactsInFlight.current = Math.max(0, artifactsInFlight.current - 1);
    if (artifactsInFlight.current === 0) setArtifactsLoading(false);
  }, []);
  /** Sessions whose cache is incomplete — a rejected listing, or one Artifact's
   *  versions request failed — so the next listing reads them again instead of
   *  trusting the cache guard. Cleared only by a complete read. */
  const artifactsPartial = useRef(new Set<string>());

  const publishArtifacts = useCallback(() => {
    // An Artifact can be listed under more than one Session — it was created in
    // one and rewritten in another — and each cache now reads the directory,
    // which returns the same versions. A version is one row: dedupe by its id
    // rather than drawing it once per cache that happened to see it.
    setOutputs(mergeArtifactOutputs([], Object.values(artifactsBySession.current).flat()));
  }, []);

  const readSessionArtifacts = useCallback(
    (target: string, options: { fresh?: boolean } = {}) => {
      // A cached list is final only when it was read completely: a background
      // Session whose read lost one Artifact keeps being retried, because
      // nothing else would ever read it again (only the open Session has
      // `refreshPanel`). A search hit asks for a document by name, which says
      // the cached list may be older than that document — a background run can
      // add one after the read — so it passes `fresh` to skip only this guard.
      // The in-flight dedupe still applies: a second request for the same
      // Session joins the read already under way.
      if (!options.fresh
        && artifactsBySession.current[target] !== undefined
        && !artifactsPartial.current.has(target)) return;
      if (artifactsReading.current.has(target)) return;
      artifactsReading.current.add(target);
      beginArtifactRead();
      void Promise.allSettled([
        listArtifactOutputs(client, target),
        listSessionArtifactDirectory(client, target),
      ])
        .then(([attributed, directory]) => {
          const cached = artifactsBySession.current[target] ?? [];
          const directoryRead = directory.status === "fulfilled" ? directory.value : undefined;
          // The directory is only an extra way into 产物. A failed read there
          // must not throw away the turn-attributed outputs that did arrive,
          // and a partial directory read keeps the rows it failed to re-read.
          if (attributed.status === "fulfilled" || directoryRead !== undefined) {
            artifactsBySession.current[target] = mergeArtifactOutputs(
              attributed.status === "fulfilled" ? attributed.value : cached,
              directoryRead?.outputs ?? cached,
              directoryRead === undefined
                ? []
                : retainedArtifactOutputs(cached, directoryRead.failedArtifactIds),
            );
            publishArtifacts();
          }
          // Only a read that answered both sides, with every versions request
          // fulfilled, is the Session's list; anything else is retried by the
          // next `refreshSessionLists`.
          const complete = attributed.status === "fulfilled"
            && directoryRead !== undefined
            && directoryRead.failedArtifactIds.length === 0;
          if (complete) artifactsPartial.current.delete(target);
          else artifactsPartial.current.add(target);
        })
        .catch(() => {
          // The panel is secondary. The next listing — a run, an upload, a
          // session action — tries this one again.
          artifactsPartial.current.add(target);
        })
        .finally(() => {
          artifactsReading.current.delete(target);
          endArtifactRead();
        });
    },
    [beginArtifactRead, client, endArtifactRead, publishArtifacts],
  );

  /** The open session's executions, read when the session opens and again by
   *  `refreshPanel` once a run has ended. Only the open session is read: the
   *  transcript shows that one, and a failed read leaves its turns without a
   *  file list until the next one. */
  const readExecutionRuns = useCallback(
    (target: string) => {
      const read = opening.current;
      void listExecutionRuns(client, target)
        .then((list) => {
          if (sessionRef.current === target && opening.current === read && read?.state !== "missing") setExecutionRuns(list);
        })
        .catch(() => {
          // Nothing here reports it; the next listing tries again.
        });
    },
    [client],
  );

  /** Forget what a Session that is gone had listed. An artifact another Session
   *  also wrote survives under the Session that made it — only the deleted
   *  Session's versions leave. */
  const pruneArtifacts = useCallback(
    (sessionIds: readonly string[]) => {
      const live = new Set(sessionIds);
      let dropped = false;
      for (const id of Object.keys(artifactsBySession.current)) {
        if (live.has(id)) continue;
        delete artifactsBySession.current[id];
        artifactsPartial.current.delete(id);
        dropped = true;
      }
      if (dropped) publishArtifacts();
    },
    [publishArtifacts],
  );

  /** Re-read the sidebar's list. Returns the Sessions the sidebar now draws —
   *  its active subset, not the unfiltered read behind it — so a caller acts on
   *  what the reader can see; `undefined` when the listing failed, which is not
   *  the same as an empty workspace.
   *
   * The inbox is read alongside the user's Projects even though the server
   * leaves it out of `GET /api/projects`: this map is replaced whole on every
   * refresh (after each create, rename and delete), so a listing that skipped
   * it would empty 会话 the first time the user did anything. */
  const refreshSessionLists = useCallback(async (): Promise<Session[] | undefined> => {
    // Two filter clicks in a row each start a read. The older answer must not
    // paint the list under the newer pill, so every read takes a ticket and only
    // the newest one is allowed to write.
    if (!ownsClient(client)) return undefined;
    const ticket = ++refreshTicket.current;
    const current = () => ownsClient(client) && ticket === refreshTicket.current;
    // Captured before the first await: `sessionRuns` is shared by every
    // Project's read, so an event that lands after this point must survive the
    // answer, even though the answer was computed before it.
    const runsVersion = sessionRunsVersion.current;
    try {
      const inbox = inboxRef.current ?? (await ensureInbox(client));
      if (!current()) return undefined;
      if (inboxRef.current === undefined) {
        inboxRef.current = inbox;
        setInboxProject(inbox);
      }
      const known = await listProjects(client);
      if (!current()) return undefined;
      const entries = await Promise.all(
        [...known, inbox].map(async (project) =>
          // Every Session the Project holds, archived included. The sidebar draws
          // the active set only, but membership — what the artifact catalog is
          // pruned against — is every Session that still exists: reading the
          // active set alone would keep a Session deleted from another client in
          // the snapshot forever, and its 产物 group would survive it.
          [project.id, await listSessions(client, project.id, "all")] as const),
      );
      if (!current()) return undefined;
      setProjects(known);
      const sessions = entries.flatMap(([, list]) => list);
      // Archived Sessions are read for membership, not for the list — and for the
      // search, which has to answer "is this hit archived?" for artifacts too.
      setArchivedIds(new Set(
        sessions.filter((session) => session.archivedAt !== undefined).map((session) => session.id),
      ));
      const drawn = sessions.filter((session) => session.archivedAt === undefined);
      setSessionsByProject(Object.fromEntries(
        entries.map(([id, list]) => [id, list.filter((session) => session.archivedAt === undefined)]),
      ));
      // The list route joins each Session's own unfinished run in one read. A
      // terminal run that a racing event already cleared stays cleared even if
      // this older snapshot still names it; a run the event added while this
      // read was in flight stays visible even though the snapshot predates it.
      setSessionRuns((current) => mergeListedRuns(current, sessions, {
        eventsSinceRead: sessionRunsVersion.current !== runsVersion,
        settledRunIds: settledRunIds.current,
      }));
      // The artifact list spans Sessions, so it can only be pruned against whole
      // membership — which is exactly what the read above is.
      const membership = membershipAfterRead(
        "all",
        sessions.map((session) => session.id),
        membershipRef.current,
      );
      if (membership.snapshot !== undefined) membershipRef.current = membership.snapshot;
      if (membership.pruneAgainst !== undefined) pruneArtifacts(membership.pruneAgainst);
      for (const session of sessions) readSessionArtifacts(session.id);
      // What the sidebar draws, not what the read returned: a caller that picks
      // a Session to open — the boot resume, a reused draft — must not land on
      // one the reader cannot see.
      return drawn;
    } catch (reason) {
      if (!current()) return undefined;
      report(reason);
      return undefined;
    }
  }, [client, pruneArtifacts, readSessionArtifacts, report]);

  // ── background run indicators ────────────────────────────────────────────
  // The open Session's own wire already carries its snapshots. A Session the
  // reader switched away from has no wire, so its sidebar row would keep saying
  // "running" until something else refreshed the list. Follow each such run on
  // the existing run-events route — one light subscription per active
  // background run, not a new channel — and stop as soon as that run ends or
  // the Session is opened again (its normal follow takes over).
  useEffect(() => {
    const desired = new Set<string>();
    for (const [target, run] of Object.entries(sessionRuns)) {
      if (run === undefined || target === sessionId) continue;
      const key = `${target}:${run.id}`;
      desired.add(key);
      if (backgroundRunWires.current.has(key)) continue;
      const controller = new AbortController();
      backgroundRunWires.current.set(key, controller);
      let sawTerminal = false;
      void subscribeRunEvents(client, target, run.id, 0, (event) => {
        if ((event?.type !== "run.status" && event?.type !== "run.queued") || event.run === undefined) return;
        noteSessionRun(target, event.run);
        if (isTerminalRunStatus(event.run.status)) {
          sawTerminal = true;
          // The Session may already have handed its slot to a queued message,
          // and a deleted/archived Session must leave the list: one shared read
          // reconciles every row after a background run ends.
          void refreshSessionLists();
        }
      }, controller.signal, { onSkippedFrames: () => {}, statusOnly: true })
        .catch(() => {})
        .finally(() => {
          if (backgroundRunWires.current.get(key) === controller) backgroundRunWires.current.delete(key);
          // The effect's own abort (the Session was opened, the run left the
          // list, the window closed) needs no reconciliation. A stream that
          // ended or failed without a terminal frame does: otherwise the row
          // keeps a spinner and its archive entry stays inert until some
          // unrelated refresh happens. One read re-checks the server; if the
          // run is gone it clears the row, and if it is still active the effect
          // opens a fresh wire.
          if (controller.signal.aborted || sawTerminal) return;
          if (backgroundRunReconciles.current.has(key)) return;
          backgroundRunReconciles.current.add(key);
          void refreshSessionLists().finally(() => backgroundRunReconciles.current.delete(key));
        });
    }
    for (const [key, controller] of backgroundRunWires.current) {
      if (desired.has(key)) continue;
      controller.abort();
      backgroundRunWires.current.delete(key);
      backgroundRunReconciles.current.delete(key);
    }
  }, [client, noteSessionRun, refreshSessionLists, sessionId, sessionRuns]);

  // Unmounting closes every background wire; the runs themselves stay on the
  // server, exactly as a foreground follow does.
  useEffect(() => () => {
    for (const controller of backgroundRunWires.current.values()) controller.abort();
    backgroundRunWires.current.clear();
    backgroundRunReconciles.current.clear();
  }, []);

  /** Ask the route for a query, once it settles.
   *
   *  The route matches names, titles and — for a non-empty query — message
   *  bodies; the field's copy says so. Each request takes a ticket so an answer
   *  for an older query cannot paint over a newer one, and the timer is cleared
   *  on every keystroke. */
  const search = useCallback((query: string) => {
    setSearchQuery(query);
    setSearchError(undefined);
    // A new query supersedes any page in flight; its own flag must not stay on.
    setSearchMoreBusy(false);
    searchTicket.current += 1;
    const ticket = searchTicket.current;
    if (searchTimer.current !== undefined) clearTimeout(searchTimer.current);
    if (!isSearchable(query)) {
      setSearchResults(undefined);
      return;
    }
    searchTimer.current = setTimeout(() => {
      void searchWorkbench(client, query.trim())
        .then((response) => {
          if (ticket !== searchTicket.current) return;
          setSearchResults(response);
          searchAnswerQuery.current = query.trim();
          searchCursor.current = response.offset + response.results.length;
        })
        .catch((reason: unknown) => {
          if (ticket !== searchTicket.current) return;
          // The route's own sentence, not a rewrite of it.
          setSearchError(reason instanceof Error ? reason.message : TEXT.sidebar.searchFailed);
        });
    }, SEARCH_DEBOUNCE_MS);
  }, [client]);

  /**
   * The next page of the query on screen.
   *
   * The route already counts the whole match set (`total`) and says whether it
   * sent everything (`hasMore`); this adds one page after what is already
   * listed, keeping the total the route reported. The ticket is shared with
   * `search`, so a keystroke during an append wins and the append is dropped.
   */
  const searchMore = useCallback(() => {
    const current = searchAnswer;
    if (current === undefined || !current.hasMore || searchMoreBusy) return;
    const query = searchQuery.trim();
    // The answer on screen must belong to the query still in the field: during
    // the debounce the offset would be the old answer's and its first page lost.
    if (!isSearchable(query) || searchAnswerQuery.current !== query) return;
    // Not a ticket bump: a pending search has to stay able to win.
    const ticket = searchTicket.current;
    setSearchMoreBusy(true);
    void searchWorkbench(client, query, { offset: searchCursor.current })
      .then((response) => {
        if (ticket !== searchTicket.current) return;
        searchCursor.current = response.offset + response.results.length;
        setSearchResults({
          ...response,
          results: mergeSearchHits(current.results, response.results),
        });
      })
      .catch((reason: unknown) => {
        if (ticket !== searchTicket.current) return;
        setSearchError(reason instanceof Error ? reason.message : TEXT.sidebar.searchFailed);
      })
      .finally(() => {
        if (ticket === searchTicket.current) setSearchMoreBusy(false);
      });
  }, [client, searchAnswer, searchMoreBusy, searchQuery]);


  /**
   * Create a Session in the current Project and make it the open one.
   *
   * The one implementation for both paths that need it, 新增会话 and the first
   * write from a draft. It writes to the server — the sidebar lists Sessions
   * that exist, so a draft that only becomes real on the next keystroke is a
   * button that appears to do nothing until the message, which then looks like
   * it created a second Session beside the one already listed. Creating on the
   * click keeps the list and the composer talking about the same Session from
   * the start.
   *
   * Returns `undefined` when no session could be had, having already reported
   * why; the caller has nothing useful left to do.
   */
  const refreshOpenSession = useCallback(async () => {
    const id = sessionRef.current;
    if (id === undefined || runningRef.current) return;
    try {
      const [fresh, runs] = await Promise.all([getSession(client, id), listRuns(client, id)]);
      if (sessionRef.current !== id || runningRef.current) return;
      rememberBounded(detailsBySession.current, id, fresh);
      setDetail(fresh);
      commitQueuedRuns(() => awaitingQueueRuns(runs));
      commitRunRecords(runs);
      const batch = await buildReplays(id, runs);
      if (sessionRef.current === id) commitReplays(id, batch);
    } catch {
      // Background refresh is best effort; the next poll retries.
    }
  }, [awaitingQueueRuns, buildReplays, client, commitQueuedRuns, commitReplays, commitRunRecords]);

  const createOpenSession = useCallback((carryDraft = true): Promise<string | undefined> => {
    const projectId = projectRef.current;
    if (!projectId) {
      // The inbox is created at boot, so this is only reachable if that write
      // failed. The user has no vocabulary for it, so the error is phrased as
      // the session that could not be created.
      toast(TEXT.errors.sessionCreate);
      return Promise.resolve(undefined);
    }
    const inFlight = sessionCreation.current;
    if (inFlight !== undefined && inFlight.projectId === projectId) return inFlight.promise;
    const epoch = viewEpoch.current;
    /** The draft page this creation is leaving. A click on 新增会话 or a send
     *  from that page abandons it; an upload does not — the sentence is still
     *  the reader's, and the created Session is where it belongs now. */
    const leaving = draftKey();
    // The pick the user made for the previous conversation is the default for this one,
    // as long as this instance still has that model (#1205).
    const explicitModelId = draftModelOverride.current ?? modelForNewConversation(rememberedModelId.current, models);
    const token = {};
    const creation = (async () => {
      try {
        // #1206 remembers the approval mode for the new conversation; #1207 keeps the
        // remembered model out of the top-level `modelId` shortcut, which the service
        // expands into the session's review model as well.
        const created = await createSession(client, projectId, {
          ...newSessionRequest(),
          ...(explicitModelId ? { settingsOverrides: { modelId: explicitModelId } } : {}),
        });
        if (viewEpoch.current === epoch) {
          // Before the id lands, so the composer that mounts for the Session
          // reads the draft that belongs to it (or reads nothing, when the
          // gesture that made the Session consumed the sentence).
          if (carryDraft) moveDraft(leaving, created.id);
          else removeDraft(leaving);
          setSessionId(created.id);
          sessionRef.current = created.id;
          const fresh = { ...created, messages: [] };
          rememberBounded(detailsBySession.current, created.id, fresh);
          setDetail(fresh);
          draftModelOverride.current = undefined;
          setSelectedModelId(created.modelId);
        }
        await refreshSessionLists();
        return created.id;
      } catch (reason) {
        report(reason);
        return undefined;
      } finally {
        // Compare tokens rather than clearing blindly: a creation for another
        // Project may have replaced this one while it was in flight.
        if (sessionCreation.current?.token === token) sessionCreation.current = undefined;
      }
    })();
    sessionCreation.current = { projectId, promise: creation, token };
    return creation;
  }, [client, models, refreshSessionLists, report, toast]);

  /**
   * The session a write should land in, created if the app has none open.
   */
  const ensureSession = useCallback(async (carryDraft = true): Promise<string | undefined> => {
    const open = sessionRef.current;
    if (open !== undefined) return writesRefused() ? undefined : open;
    return createOpenSession(carryDraft);
  }, [createOpenSession]);

  const settleTab = useCallback((id: string, patch: Partial<PreviewSlot>) => {
    setTabs((current) => ({
      ...current,
      tabs: current.tabs.map((tab) => (tab.id === id ? { ...tab, ...patch } : tab)),
    }));
  }, []);

  /** The workspace listing the panel showed last, and which Session it was
   *  read for. A refresh compares against it to tell which documents on screen
   *  are out of date. */
  const panelListing = useRef<{ files: WorkspaceFile[]; sessionId: string } | undefined>(undefined);

  // Withdraw just the preview. Clearing the session would also discard
  // attachments, tabs and other input the user may already have prepared.
  const retirePreview = useCallback((id: string, view?: number, copy?: CopyOpenGuard) => {
    detailsBySession.current.delete(id);
    replaysBySession.current.delete(id);
    pendingReplayReads.current.delete(id);
    panelFilesBySession.current.delete(id);
    mediaListingReads.current.delete(id);
    mediaReads.current.delete(id);
    mediaCache.current.delete(id);
    setMediaListings((listings) => {
      if (!Object.hasOwn(listings, id)) return listings;
      const next = { ...listings };
      delete next[id];
      return next;
    });
    panelListing.current = undefined;
    setDetail(undefined);
    setReplays([]);
    setPanelFiles([]);
    setExecutionRuns([]);
    if (view !== undefined) failedOpen.current = { id, view, copy };
  }, []);

  useLayoutEffect(() => {
    const previous = opening.current;
    if (!previous || previous.client === client) return;
    opening.current = undefined;
    pendingReplayReads.current.clear();
    if (previous.id !== sessionRef.current || previous.view !== viewEpoch.current) return;
    // An interrupted open may already have painted its cached preview.
    // Let the next click verify it with the replacement client.
    // Keep the copy write gate closed: swapping the client is not ownership.
    if (previous.state === "reading" || previous.state === "missing") {
      retirePreview(previous.id, previous.view, pendingCopies.current.get(previous.id) ?? failedOpen.current?.copy);
      setLoadingSession(false);
    }
  }, [client, retirePreview]);

  /** Read an open workspace document again after the run rewrote it.
   *
   * The tree is only the index: a document the user has open in the panel
   * showed the text it had when they opened it, so a run that rewrites that
   * file in place left the document behind the list beside it. Only the files
   * whose size or modification time moved are read, and a read that lands
   * after the tab was closed or replaced finds no tab to fill.
   */
  const reloadOpenFiles = useCallback(
    (target: string, files: readonly WorkspaceFile[]) => {
      if (files.length === 0) return;
      const changed = new Set(files.map((file) => file.path));
      for (const tab of tabsRef.current.tabs) {
        // `loading` means the reader's own click is still fetching this one;
        // its answer is newer than this listing is. A tab opened from another
        // Session's workspace belongs to that Session, not to this listing.
        if (tab.source !== "file" || tab.loading || !changed.has(tab.path)) continue;
        if (tab.sessionId !== undefined && tab.sessionId !== target) continue;
        void readWorkspaceFile(client, target, tab.path)
          .then((document) => settleTab(tab.id, {
            ...documentPayload(document.bytes, tab.path, document.mediaType),
            error: undefined,
            loading: false,
          }))
          .catch(() => {
            // The document keeps what it had; the next write reads it again.
          });
      }
    },
    [client, settleTab],
  );

  const refreshPanel = useCallback(
    async (target: string) => {
      const read = opening.current;
      if (read?.id === target && read.state === "missing") return;
      // The four reads are independent: an artifact listing that fails must not
      // leave the workspace tree on the files it had before the run, and the
      // directory is a second way into 产物 because uploads have no turn for
      // `artifact-outputs` to list.
      beginArtifactRead();
      let listed: PromiseSettledResult<SessionArtifactOutput[]>;
      let directory: PromiseSettledResult<Awaited<ReturnType<typeof listSessionArtifactDirectory>>>;
      let files: PromiseSettledResult<WorkspaceFile[]>;
      let executions: PromiseSettledResult<Awaited<ReturnType<typeof listExecutionRuns>>>;
      try {
        [listed, directory, files, executions] = await Promise.allSettled([
          listArtifactOutputs(client, target),
          listSessionArtifactDirectory(client, target),
          listWorkspaceFiles(client, target),
          listExecutionRuns(client, target),
        ]);
      } finally {
        endArtifactRead();
      }
      // The panel belongs to the Session it was read for; a read that lands
      // after the user has left it must not fill another Session's panel.
      if (sessionRef.current !== target || opening.current !== read || (read?.id === target && read.state === "missing")) return;
      if (listed.status === "fulfilled" || directory.status === "fulfilled") {
        const cached = artifactsBySession.current[target] ?? [];
        const directoryRead = directory.status === "fulfilled" ? directory.value : undefined;
        // A directory read that succeeded for the Session but failed for one
        // Artifact must keep that Artifact's cached rows: otherwise one failed
        // versions request removes an upload from 产物 until a later refresh.
        artifactsBySession.current[target] = mergeArtifactOutputs(
          listed.status === "fulfilled" ? listed.value : cached,
          directoryRead?.outputs ?? cached,
          directoryRead === undefined
            ? []
            : retainedArtifactOutputs(cached, directoryRead.failedArtifactIds),
        );
        publishArtifacts();
      }
      // A read that did not answer both sides completely leaves the Session's
      // cache open to a retry by the next background listing.
      const complete = listed.status === "fulfilled"
        && directory.status === "fulfilled"
        && directory.value.failedArtifactIds.length === 0;
      if (complete) artifactsPartial.current.delete(target);
      else artifactsPartial.current.add(target);
      if (executions.status === "fulfilled") setExecutionRuns(executions.value);
      if (files.status === "rejected") return;
      const previous = panelListing.current?.sessionId === target ? panelListing.current.files : [];
      panelListing.current = { files: files.value, sessionId: target };
      rememberBounded(panelFilesBySession.current, target, files.value);
      setPanelFiles(files.value);
      setMediaListings((current) => (current[target] === files.value ? current : { ...current, [target]: files.value }));
      reloadOpenFiles(target, changedFiles(previous, files.value));
    },
    [beginArtifactRead, client, endArtifactRead, publishArtifacts, reloadOpenFiles],
  );

  /**
   * Publish one workspace file a stopped run's notice listed.
   *
   * A cancelled or failed run never reaches the model's `declare_artifact`
   * call, so the reader chooses a file here. `runId` is the notice's run; the
   * service resolves the version's `turnId` from the file's newest recorded
   * producer (the notice's run is only the fallback), and `artifact-outputs`
   * lists the result. Re-reading the panel afterwards is what makes the new
   * version appear without waiting for anything else.
   */
  const publishWorkspaceArtifact = useCallback(
    async (path: string, runId: string) => {
      const target = sessionRef.current;
      if (!target) return;
      await publishWorkspaceArtifactRequest(client, target, { path, runId });
      await refreshPanel(target);
    },
    [client, refreshPanel],
  );

  /**
   * Re-read what the Reviewer has done for one session.
   *
   * Two reads, because the two answer different questions: the reviews are
   * what the conversation draws, and the queue is what says whether one is
   * still coming. An automatic review runs in the coordinator, not in the
   * session's own stream, so nothing pushes it at this window — the queue is
   * the only place "it is running" is visible before the review exists.
   *
   * A failure is swallowed: a session with the Reviewer off answers with an
   * empty list, and a transport blip is not worth a toast in the corner of a
   * conversation that is otherwise fine.
   */
  const refreshReviewer = useCallback(
    async (target: string) => {
      const [listed, tasks, master] = await Promise.allSettled([
        listArtifactReviews(client, target),
        listReviewerAuditTasks(client, target),
        // The master switch can be turned off while this window is open.
        getReviewerSettings(client),
      ]);
      if (sessionRef.current !== target) return;
      if (listed.status === "fulfilled") setReviews(listed.value);
      if (tasks.status === "fulfilled") setReviewerTasks(tasks.value);
      if (master.status === "fulfilled") setReviewerEnabled(master.value.enabled);
    },
    [client],
  );

  // A run publishes artifacts and writes workspace files while it streams, and
  // the panel used to hear about them only when the run ended. `applyEvent`
  // asks for a read on those two events, throttled: the first one lands at
  // once, so a new artifact is listed while the run is still writing, and the
  // rest of the burst collapses into one read per window.
  //
  // The target is kept beside the throttle because `refreshPanel` is bound to
  // one Session; a read scheduled for the Session the user is about to leave
  // must not be fired for the one they moved to. The read itself refuses a
  // mismatch, this is what supplies the Session to ask about.
  const panelRefreshTarget = useRef<string | undefined>(undefined);
  const refreshPanelRef = useRef(refreshPanel);
  refreshPanelRef.current = refreshPanel;
  const panelRefresh = useRef<PanelRefresh | undefined>(undefined);
  if (panelRefresh.current === undefined) {
    panelRefresh.current = createPanelRefresh(() => {
      const target = panelRefreshTarget.current;
      if (target !== undefined) void refreshPanelRef.current(target);
    });
  }

  /**
   * Send files to the open session's workspace, then re-read the panel.
   *
   * The re-read is the point: an upload that only added a toast would leave the
   * workspace tree claiming the files are not there. `refreshPanel` is what the
   * end of a run uses, and it already covers both halves — the tree, and the
   * artifact list, because the route registers each upload as an artifact.
   *
   * An oversized file is dropped here rather than sent to be refused, but only
   * when the server actually told us the ceiling: without it there is nothing to
   * compare against, and a local guess that refuses a file the server would have
   * accepted is a dead end the user cannot get around.
   */
  /** How the next card is named. The id only has to be unique among the cards
   *  on screen; nothing outside this window ever sees it. */
  const attachmentSeq = useRef(0);

  /**
   * Put a batch of cards on the wire.
   *
   * The cards are already in the tray when this starts — they are what the user
   * sees while the upload is happening — and the answer settles their status.
   * One request for the batch rather than one per file: the server counts the
   * batch against its request-size quota, and a batch is what the user did.
   */
  const sendAttachments = useCallback(
    async (sent: readonly Attachment[]): Promise<boolean> => {
      if (sent.length === 0) return false;
      if (writesRefused()) return false;
      const ids = sent.map((item) => item.id);
      const view = viewEpoch.current;
      setUploading(true);
      let target: string | undefined;
      let result: Awaited<ReturnType<typeof uploadWorkspaceFiles>>;
      try {
        // Only now, after the local checks: a drop that is going to be refused
        // must not leave an empty session behind.
        target = await ensureSession();
        if (viewEpoch.current !== view) return false;
        if (target === undefined) {
          commitAttachments((current) => failUpload(current, ids, TEXT.errors.generic));
          return false;
        }
        result = await uploadWorkspaceFiles(client, target, sent.map((item) => item.file));
        // The server still owns the upload after navigation; its completion
        // must not change another view's cards, busy state, or open panel.
        if (viewEpoch.current !== view || sessionRef.current !== target) return false;
        commitAttachments((current) => mergeUpload(current, ids, result));
      } catch (reason) {
        if (viewEpoch.current !== view) return false;
        commitAttachments((current) => failUpload(current, ids, errorMessage(reason)));
        report(reason);
        return false;
      } finally {
        // Clear `uploading` alongside the attachment card state transition so a
        // follow-up upload after `is-uploaded` cannot be rejected by the async
        // side-panel refresh (and that refresh cannot clobber a newer upload).
        if (viewEpoch.current === view) setUploading(false);
      }
      await refreshPanel(target);
      if (viewEpoch.current !== view || sessionRef.current !== target) return false;
      // The card carries the outcome, so the toast is only for what the card
      // cannot say: the reason. A name already reported by its own entry is
      // not repeated from `errors`, which lists the same failures.
      const reported = new Set<string>();
      for (const item of result.uploaded) {
        if (item.status !== "failed") continue;
        reported.add(item.originalName);
        toast(TEXT.upload.failed(item.originalName, item.error ?? TEXT.errors.generic));
      }
      for (const entry of result.errors) {
        if (!reported.has(entry.name)) toast(TEXT.upload.failed(entry.name, entry.error));
      }
      return result.uploaded.some((item) => item.status !== "failed");
    },
    [client, commitAttachments, ensureSession, refreshPanel, report, toast],
  );

  const uploadFiles = useCallback(
    async (files: File[]): Promise<boolean> => {
      if (files.length === 0) return false;
      if (writesRefused()) return false;
      // Both limits are local decisions, made before anything is drawn: a file
      // the route would refuse must not appear as a card that is uploading.
      const { accepted, oversized } = uploadLimit === undefined
        ? { accepted: files, oversized: [] as File[] }
        : splitBySize(files, uploadLimit);
      const ceiling = uploadLimit === undefined
        ? undefined
        : formatByteLimit(uploadLimit) ?? TEXT.upload.unlimited;
      for (const file of oversized) {
        if (ceiling !== undefined) toast(TEXT.upload.tooLarge(file.name, ceiling));
      }
      const room = MAX_ATTACHMENTS - attachmentsRef.current.length;
      const fitting = takeWithinLimit(accepted, room);
      if (fitting.overflow > 0) toast(TEXT.upload.tooMany(MAX_ATTACHMENTS));
      if (fitting.accepted.length === 0) return false;
      const batch: Attachment[] = fitting.accepted.map((file) => {
        attachmentSeq.current += 1;
        return {
          file,
          id: `attachment-${attachmentSeq.current}`,
          name: file.name,
          size: file.size,
          status: "uploading",
        };
      });
      commitAttachments((current) => [...current, ...batch]);
      return sendAttachments(batch);
    },
    [commitAttachments, sendAttachments, toast, uploadLimit],
  );

  const removeAttachment = useCallback(
    (id: string) => {
      commitAttachments((current) => current.filter((item) => item.id !== id));
    },
    [commitAttachments],
  );

  const clearAttachments = useCallback(() => {
    commitAttachments(() => []);
  }, [commitAttachments]);

  const addContextReferences = useCallback(
    (references: ComposerReference[]) => {
      if (references.length === 0) return;
      let overflow = 0;
      commitContextReferences((current) => {
        const merged = mergeLocalReferences(current, references);
        overflow = merged.overflow;
        return merged.references;
      });
      if (overflow > 0) toast(TEXT.localContext.tooMany(LOCAL_CONTEXT_REFERENCE_LIMIT), "info");
    },
    [commitContextReferences, toast],
  );

  const removeContextReference = useCallback(
    (id: string) => {
      commitContextReferences((current) => current.filter((reference) => (reference.path ?? reference.id) !== id));
    },
    [commitContextReferences],
  );

  const revealContextReference = useCallback(
    async (reference: ComposerReference) => {
      await revealLocalContext(localContextBridge(), reference, (message, tone) => toast(message, tone));
    },
    [toast],
  );

  /** Re-send one card that failed. The file is still in the browser, so this is
   *  the same upload with the same card rather than a second one. */
  const retryAttachment = useCallback(
    (id: string) => {
      const card = attachmentsRef.current.find((item) => item.id === id);
      if (card === undefined) return;
      commitAttachments((current) => current.map((item) => (
        item.id === id ? { ...item, error: undefined, status: "uploading" } : item
      )));
      void sendAttachments([{ ...card, error: undefined, status: "uploading" }]);
    },
    [commitAttachments, sendAttachments],
  );

  // ── run stream ───────────────────────────────────────────────────────────
  /** The stream's write into the shared run state, bound to the Session the
   *  run belongs to. Leaving a Session aborts its wire, but events already
   *  decoded can still arrive; they belong to a run that is no longer on
   *  screen and must not be folded into the one that is.
   *
   *  `timing` is the turn's timing when it has one; a followed run has none,
   *  because nobody pressed send for it. */
  const applyEvent = useCallback(
    (target: string, queuedWire = false, timing?: ChatTiming): RunEventHandler =>
      (event, sequence, ageMs) => {
        if (sessionRef.current !== target) return;
        // A queued run's snapshots travel on this stream as ordinary events,
        // and folding one into the live run state would stamp its runId and
        // "queued" status over the answer the reader is watching. The
        // queue-branch wire says so up front (`queuedWire`): every run
        // snapshot on it belongs to a run queued behind the live one. Any
        // other wire only ever carries the run it follows — a send's own run
        // from its first `run.queued` frame, or a followed run's own replay —
        // so there its snapshots fold, and the guard below is only the
        // defence against a snapshot of some third run arriving anyway.
        if ((event?.type === "run.queued" || event?.type === "run.status") && event.run !== undefined) {
          const incoming = event.run;
          // The sidebar's own row follows every snapshot on this wire, including
          // a queued run behind the live one: the row's priority rule keeps the
          // executing turn's indicator while remembering the queue state.
          noteSessionRun(target, incoming);
          const followed = runRef.current.runId;
          if (queuedWire || (followed !== undefined && incoming.id !== followed)) {
            // Not the run this state follows. Terminal or running snapshots
            // remove it from the queue (the scheduler took the slot, or it was
            // cancelled); a queued snapshot puts it there.
            commitQueuedRuns((current) => current.filter((entry) => entry.id !== incoming.id)
              .concat(awaitingQueueRuns([incoming]))
              .sort((left, right) => left.queueOrder - right.queueOrder));
            return;
          }
        }
        // The queue-branch wire stays open until its run reaches a terminal
        // state — that is the server's contract for a queued submit — so the
        // run's execution events arrive here too. Rendering belongs to the
        // follow the settle hands the slot to: folding them here as well
        // would write every delta twice over the same live state. This wire
        // carries only the session-scoped notices (the rename below) and the
        // queue signalling above.
        if (queuedWire && event !== null && event.type !== "session.updated") return;
        // Before the fold, so the record is the event's arrival: the fold and
        // the render it schedules are what the paint records then measure.
        // After the queue-branch return above, so a queued run's own execution
        // events — which render nowhere here — never reach the turn's clock.
        if (timing !== undefined) {
          timing.once("first_event");
          timeRunEvent(timing, event);
        }
        // Stamp the live clock here, never inside the reducer: a replay folds
        // the same events much later, and "no progress for N seconds" must
        // describe the real age of the last progress event. The server writes
        // that age on the frame (`age:`), so opening a run that has been quiet
        // for twenty minutes shows the overdue state immediately instead of
        // treating the replay itself as fresh progress. A frame without an age
        // is a live frame from a writer that did not send one.
        updateRun((current) => {
          const next = reduceRunStream(current, event, sequence);
          if (!isLiveProgressEvent(event)) return next;
          const observedAt = ageMs === undefined
            ? Date.now()
            : Date.now() - Math.max(0, ageMs);
          // Never let an older replayed frame move the clock backwards past a
          // newer frame that already arrived.
          return {
            ...next,
            lastProgressAt: Math.max(next.lastProgressAt ?? 0, observedAt),
            // A replayed tool start says nothing about whether the tool is
            // still working: its substream is not replayed. Only a genuinely
            // live frame may make the parent-budget note trustworthy.
            lastProgressWasLive: isLiveProgressAge(ageMs),
          };
        });
        // The first message names its Session, and the name is what puts the
        // row in the sidebar. The service publishes that rename on this stream,
        // ahead of the run's own events, so the row appears with the message
        // rather than at the end of its first answer. A later rename lands in
        // the same list; the read is shared and rare. The bar over the
        // conversation prints the open Session's own record, so it takes the
        // event's copy of that record: waiting for the read-back that follows
        // the run would leave the bar under the old name — 未命名会话 for a
        // Session's first message — for as long as the answer streams.
        if (event?.type === "session.updated") {
          const incoming = event.session;
          setDetail((current) => {
            if (current?.id !== incoming.id) return current;
            // This stream is followed from cursor 0, so opening a Session whose
            // run is still going replays that run's earlier events — including
            // a `session.updated` older than the record `openSession` has just
            // read. Folding it would take the bar back to the name from before
            // the user's own rename, and the composer back to the approval mode
            // and expert it had then, until the run ends. Every write stamps
            // `updatedAt`, so the newer record wins whatever order they arrive
            // in; a record of the same age is the same state and may land.
            if (incoming.updatedAt < current.updatedAt) return current;
            const next = { ...current, ...incoming };
            // The cache is what paints the Session on the way back to it, so it
            // has to hear this too: without it, leaving and returning shows the
            // older record until `getSession` lands.
            rememberBounded(detailsBySession.current, next.id, next);
            return next;
          });
          void refreshSessionLists();
        }
        // 产物 and the workspace tree are read back from the service rather
        // than folded in from the event: the artifact list spans Sessions and
        // every version, and a read is what keeps it agreeing with the
        // catalog. The event only says that the moment has changed.
        // A `null` event is a frame that could not be read. Its cursor has
        // already moved; there is no event behind it to act on.
        if (event !== null && changesPanel(event.type)) {
          panelRefreshTarget.current = target;
          panelRefresh.current?.request();
        }
        // A manual or in-run checkpoint publishes its own progress and, when
        // it finishes, each review. Both are folded here so the card moves
        // while the run is still going; an automatic review writes neither,
        // which is why the queue is polled as well.
        if (event?.type === "reviewer_checkpoint.updated") {
          const incoming = event.message;
          setDetail((current) => {
            if (current === undefined || current.id !== target) return current;
            const index = current.messages.findIndex((message) => message.id === incoming.id);
            if (index < 0) return { ...current, messages: [...current.messages, incoming] };
            const messages = current.messages.map((message, position) => position === index ? incoming : message);
            return { ...current, messages };
          });
        }
        if (event?.type === "artifact_review.completed") {
          const review = event.review;
          setReviews((current) => [...current.filter((item) => item.id !== review.id), review]);
          void refreshReviewer(target);
        }
      },
    [awaitingQueueRuns, commitQueuedRuns, noteSessionRun, refreshReviewer, refreshSessionLists, updateRun],
  );

  /** Follow an already-existing run. `live` marks it as unfinished, which is
   *  what puts the composer into 停止 state. */
  const follow = useCallback(
    async (target: string, runId: string, live: boolean, quiet = false) => {
      const controller = new AbortController();
      const view = viewEpoch.current;
      // Whether the wire observed the run's terminal event. `settle` chains
      // another queue drain only on a completed run — an interrupted wire
      // leaves the queue for a later settle — and the flag survives the
      // narrowing `outcome` goes through below, where the type checker cannot
      // see the callback assigning "completed".
      let sawTerminal = false;
      let outcome: "completed" | "interrupted" | "cancelled" | "denied" = "interrupted";
      abortRef.current = controller;
      if (live) {
        runningRef.current = true;
        setRunning(true);
      }
      try {
        const receive = applyEvent(target);
        await subscribeRunEvents(client, target, runId, 0, (event, sequence, ageMs) => {
          if (view !== viewEpoch.current || controller.signal.aborted) return;
          if (event?.type === "run.status" && isTerminalRunStatus(event.status)) {
            sawTerminal = true;
            outcome = "completed";
          }
          receive(event, sequence, ageMs);
        }, controller.signal, {
          // One low-key notice for the whole stream, and only when something
          // was actually missing: the run went on, so this is not an error.
          onSkippedFrames: (count) => toast(TEXT.conversation.malformedFrames(count), "info"),
        });
      } catch (reason) {
        if (isAuthFailure(reason)) {
          outcome = "denied";
          onAuthRejected();
        } else if (!isAbortError(reason) && !quiet) {
          toast(TEXT.conversation.streamEnded);
        }
      } finally {
        const ownsWire = abortRef.current === controller;
        if (ownsWire) abortRef.current = undefined;
        // Leaving the Session aborts this wire but not the wait: by the time
        // the finally lands, `running` and the live run describe whichever
        // Session is on screen. Clearing them here would stop a run this view
        // no longer owns — `clearSession` has already cleared them for the
        // Session being left.
        if (ownsWire && view === viewEpoch.current && sessionRef.current === target) {
          runningRef.current = false;
          setRunning(false);
          updateRun(closeRunStream);
        }
      }
      if (controller.signal.aborted) return "cancelled";
      // A wire that ended with a terminal event — through the catch or the
      // happy path alike — completed the run; the interruption outcomes are
      // only for a wire that never saw one.
      if (sawTerminal) return "completed";
      return outcome;
    },
    [applyEvent, client, onAuthRejected, toast, updateRun],
  );
  // Settle after the wire ends, for every kind of follow — a send's own run,
  // the hand-off's adopted run, or one opened mid-run from the sidebar. The
  // drain chain belongs here rather than in `settle`'s own hand-off: `follow`
  // is the one thing all those paths share, and the send path below is the
  // only one that already settles for itself.
  const followAndSettle = useCallback(
    async (target: string, runId: string, live: boolean, quiet = false, cardEpoch?: { stale: () => boolean }) => {
      const view = viewEpoch.current;
      const outcome = await follow(target, runId, live, quiet);
      // Not this view's run any more — the stream was cut by `clearSession`
      // and the Session it belonged to is not the one on screen. Settling it
      // would paste the old Session's transcript over the new one's.
      if (view !== viewEpoch.current || sessionRef.current !== target) return outcome;
      // An auth failure has already sent the view to the sign-in page; a wire
      // this view aborted (Stop, a leave) has no turn left to settle.
      if (outcome === "denied" || outcome === "cancelled") return outcome;
      // A configuration card's continuation is settled under that card's own
      // epoch: a newer card — the receipt that replaced this one — has since
      // rebuilt the view, and this settle's reads would paste the older turn's
      // transcript over the new card's. The send and hand-off paths pass no
      // epoch: their settles own the view outright.
      if (cardEpoch !== undefined && cardEpoch.stale()) return outcome;
      // A completed run settles the ordinary way — the settle's hand-off
      // adopts the next queue entry, and its own `followAndSettle` repeats
      // until the queue is empty. An interrupted wire settles once without
      // the hand-off: its reads land whatever the run persisted and put the
      // panel back in step, but no follow is opened for a stream this view
      // has already lost — re-adopting through a failing wire is a loop, and
      // the queue behind a lost wire is the re-open's to render.
      //
      // `runId` rides along as the settled run: the follow's own `finally`
      // closes the live state before this runs, so `runRef` no longer names
      // the run this settle is closing — and the hand-off below must not
      // re-follow a run the server still lists as running because the list
      // read races the run going terminal. The explicit id is the one thing
      // that keeps the exclusion exact for every caller, not just the send.
      await settleRef.current?.(target, outcome !== "completed", runId, cardEpoch);
      return outcome;
    },
    [follow],
  );

  /** Bring the queue back in step after a queued submit, without touching the
   *  transcript or the replays: those belong to the active run's own settle.
   *  The queue-branch wire stays open until its run reaches a terminal state
   *  (the server's contract for a queued submit), so this read is both the
   *  first record of the queue slot and the honest one if the wire was cut
   *  before the confirmation event arrived. */
  const settleQueued = useCallback(
    async (target: string) => {
      try {
        const runs = await listRuns(client, target);
        if (sessionRef.current !== target) return;
        commitQueuedRuns(() => awaitingQueueRuns(runs));
      } catch (reason) {
        if (!isAuthFailure(reason) && sessionRef.current === target) report(reason);
      }
    },
    [awaitingQueueRuns, client, commitQueuedRuns, report],
  );

  /** Take one queued run out of the queue. The server is the arbiter: it
   *  refuses once the scheduler has taken the run, and the answer it returns
   *  says which of the three endings happened — cancelled here, already
   *  running (Stop is the way to cancel it now), or already finished. The
   *  queue is reconciled from the returned snapshot either way, so the row
   *  does not linger for a cancel the server never accepted. */
  /** The answer tells the caller which way it went: `cancelled` is the only
   *  status that took the run back. The pencil path seeds the composer only
   *  then, so a refused recall leaves both the row and the reader's trust
   *  intact instead of dropping the prompt into a send that would duplicate
   *  a run the scheduler already started. */
  const cancelQueuedRun = useCallback(
    async (runId: string, options?: { silent?: boolean }): Promise<SessionRunStatus | undefined> => {
      const target = sessionRef.current;
      if (!target) return undefined;
      const run = queuedRunsRef.current.find((entry) => entry.id === runId);
      if (!run || run.status !== "queued") return undefined;
      try {
        const cancelled = await cancelRun(client, target, runId);
        if (sessionRef.current !== target) return cancelled.status;
        commitQueuedRuns((current) => current.filter((entry) => entry.id !== runId));
        // The answer is the truth about why the run left the queue; the toast
        // says it in one line instead of leaving the row to explain itself.
        // `silent` is the edit path: the row's prompt is already back in the
        // composer, so the row leaving the queue is not news — only a
        // refusal (the scheduler already took the slot, or the run has
        // finished) still needs a line, because sending the edit would queue
        // the same question twice and the reader must hear why the recall
        // did not take.
        if (cancelled.status === "cancelled" && options?.silent !== true) {
          toast(TEXT.conversation.queuedCancelToastCancelled, "info");
        } else if (cancelled.status === "running" || cancelled.status === "blocked") {
          toast(TEXT.conversation.queuedCancelToastStarted, "info");
        } else if (isTerminalRunStatus(cancelled.status)) {
          toast(TEXT.conversation.queuedCancelToastFinished, "info");
        }
        return cancelled.status;
      } catch (reason) {
        report(reason);
        return undefined;
      }
    },
    [client, commitQueuedRuns, report, toast],
  );

  /**
   * The queue row's ↑ key: put this message into the conversation right now.
   *
   * The press is the whole instruction. The reader's words go up as an ordinary
   * bubble in the same frame — waiting for the server would leave the click
   * unanswered for as long as the round trip takes, and the one thing the press
   * promises is that the message exists in the conversation now. The row leaves
   * the queue at the same time, because a message that is both in the queue and
   * in the conversation reads as two.
   *
   * The bubble stands alone. There is nothing under it: no line saying the
   * moment has not come yet, and no key to take the press back. The design is
   * that the press is a decision and the bubble appearing is the confirmation,
   * so a surface that explained the wait would be telling the reader their own
   * decision was provisional. When the server reports the run delivered the
   * bubble does not change — it was always the promise.
   *
   * A refused press (the scheduler started the run between the read and the
   * click) puts the row back and says so: the alternative is a bubble that
   * stands for nothing.
   */
  const sendQueuedRunNow = useCallback(
    async (runId: string) => {
      const target = sessionRef.current;
      if (!target || writesRefused()) return;
      const run = queuedRunsRef.current.find((entry) => entry.id === runId);
      if (!run || run.status !== "queued") return;
      // The bubble is drawn from this, and the row leaves the queue with it:
      // the two writes are one fact — this message moved from the queue into
      // the conversation — and splitting them would show it in both places.
      // Appended, not set: an ordinary send already on screen is still a
      // message waiting to exist, and a press on a different row must not
      // delete the question its answer is still working on.
      commitPendingDeliveries((current) => current.some((entry) => entry.runId === runId)
        ? current
        : [...current, {
          content: run.prompt,
          ...(run.references?.length ? { references: run.references } : {}),
          runId,
        }]);
      commitQueuedRuns((current) => current.filter((entry) => entry.id !== runId));
      // #2622: choose the request from whether a turn is actually streaming,
      // not from cached detail — after a Stop `runningRef` clears when the
      // terminal frame lands, while `detailsBySession` is refreshed only later
      // by `settle()`, so a stale `queuePaused` would send an idle held row
      // down `/deliver`, which never schedules it. With nothing streaming,
      // always ask the server to send this row directly (`/send-now`): it
      // marks a waiting row `directSend` and schedules it, and is idempotent
      // for any other row. While a turn is streaming, the press stays the
      // older request for the next turn boundary (`/deliver`).
      const streaming = runningRef.current;
      try {
        const sent = streaming
          ? await deliverQueuedRun(client, target, runId)
          : await sendQueuedRunNowRequest(client, target, runId);
        if (sessionRef.current !== target) return;
        // Anything but `queued` means the scheduler owns it now: the message is
        // in the conversation for real, drawn by the run's own stream, so the
        // bubble that stood in for it goes rather than lingering beside it as a
        // duplicate.
        if (sent.status !== "queued") {
          commitPendingDeliveries((current) => current.filter((entry) => entry.runId !== runId));
        }
        if (!streaming) {
          // The directly sent row is this view's turn now: follow it so its
          // answer streams here like any other run, and let its settle hand the
          // queue on — under the held queue that hand-off leaves waiting rows
          // where they are, so the rest of the queue stays put. The branch is
          // the chosen endpoint, never the stale cached `queuePaused`.
          //
          // A settle still closing the turn before this press may not have
          // read yet: take the send epoch over so its writes cannot reset the
          // run state or clear the echo this follow is opening, and clear the
          // old run state so the followed row is adopted cleanly instead of
          // being mistaken for a snapshot of the turn that just stopped.
          sendEpoch.current += 1;
          clearTimeout(configurationRetryTimer.current);
          configurationRetryTimer.current = undefined;
          pendingConfigurationRefresh.current = undefined;
          configurationRefreshEpoch.current += 1;
          resetRun();
          setPendingMessage(undefined);
          await followAndSettle(target, runId, true);
        }
      } catch (reason) {
        report(reason);
        if (sessionRef.current !== target) return;
        // The press did not land: the bubble was standing for a message the
        // server never took, so it goes, and the row comes back where it was.
        commitPendingDeliveries((current) => current.filter((entry) => entry.runId !== runId));
        try {
          const runs = await listRuns(client, target);
          if (sessionRef.current === target) {
            commitQueuedRuns(() => awaitingQueueRuns(runs));
          }
        } catch (refreshReason) {
          report(refreshReason);
        }
      }
    },
    [awaitingQueueRuns, client, commitPendingDeliveries, commitQueuedRuns, followAndSettle, report, resetRun],
  );

  /** The queue card's drag handoff: write the new order, take the server's
   *  queued list back as the answer, and let a refusal put the rows back —
   *  the drag raced the scheduler, and the queue list is the truth. */
  const reorderQueue = useCallback(
    async (orderedRunIds: string[]) => {
      const target = sessionRef.current;
      if (!target) return;
      try {
        const queued = await reorderSessionRunQueue(client, target, orderedRunIds);
        if (sessionRef.current !== target) return;
        commitQueuedRuns(() => awaitingQueueRuns(queued));
      } catch (reason) {
        report(reason);
        // Snap the card back to the server's queue before the user drags on a
        // list the scheduler already changed under them.
        try {
          const runs = await listRuns(client, target);
          if (sessionRef.current === target) {
            commitQueuedRuns(() => awaitingQueueRuns(runs));
          }
        } catch (refreshReason) {
          report(refreshReason);
        }
      }
    },
    [awaitingQueueRuns, client, commitQueuedRuns, report],
  );

  /**
   * Re-read everything a finished run could have changed: the persisted
   * messages (including the server-generated title) and the run list — the
   * only place an assistant message id can be found after the fact.
   *
   * The rebuilt batch and the transcript land in one commit, with the live run
   * cleared alongside them: the run that just ended is in both, and splitting
   * the three would print it twice or leave the answer blinking through its
   * persisted form.
   */
  const settle = useCallback(
    async (target: string, noHandoff = false, settledRunId?: string, cardEpoch?: { stale: () => boolean }) => {
      const settleId = ++settleEpoch.current;
      // Asked at each write rather than captured once: a newer settle may start
      // while this one is still reading, and whether this one is still the last
      // word has to be decided at the moment of writing.
      const newest = () => settleEpoch.current === settleId;
      const epoch = sendEpoch.current;
      // The view this settle belongs to. A user who leaves the Session and
      // comes back to it re-opens the same id, so the session id alone cannot
      // tell that view from the one the settle started in — the view epoch can.
      const view = viewEpoch.current;
      // The run this settle is closing — its id is what tells the hand-off
      // below apart from a run that is merely waiting in the queue: the just-
      // finished run may still be listed (the list read below races the run
      // going terminal), and re-following it would reopen a finished turn.
      // `settledRunId` names the run a `followAndSettle` wire closed — the
      // follow's own `finally` has already cleared `runRef` by then, so the
      // ref alone cannot exclude it; the send path's settle still reads the
      // ref, which is exact for a run the view was watching when it ended.
      const finishedRunId = settledRunId ?? runRef.current.runId;
      let queuedNext: SessionRun | undefined;
      try {
        const [fresh, runs] = await Promise.all([getSession(client, target), listRuns(client, target)]);
        const batch = await buildReplays(target, runs);
        // A settle started after this one has read — or is reading — the turn
        // that came after this snapshot. Both the transcript and the rebuilt
        // replay list belong to the older turn: landing them now would hide the
        // newer message and answer, drop the newer run from the replay cache, and
        // leave the design anchor counting against the previous design. A
        // configuration card's settle is also stale when a newer card has since
        // replaced it: that card's own refresh is rebuilding the view, and this
        // settle's writes would paste the older turn's transcript over it.
        if (newest() && cardEpoch?.stale() !== true) {
          // `commitReplays` drops a batch read for a Session that is no longer
          // open; the transcript and the live run need the same gate. The reads
          // belong to the Session the run was in — the run keeps going on the
          // server, and coming back resumes it — so writing here would put that
          // Session over the one now on screen. The list below is shared and
          // stays worth refreshing either way.
          commitReplays(target, batch);
          rememberBounded(detailsBySession.current, target, fresh);
          if (sessionRef.current === target) {
            setDetail(fresh);
            setSelectedModelId(fresh.modelId);
            // A send that started while these reads were in flight has already
            // closed the finished run and opened its own; resetting here would
            // erase the stream it is writing.
            if (sendEpoch.current === epoch) resetRun();
            // The queue as the server has it. This is also where a queued run
            // leaves the list: the turn that ended is the one that was holding
            // it back, and the scheduler picks the next slot the moment this
            // status lands.
            commitQueuedRuns(() => awaitingQueueRuns(runs));
            // The whole listing, for the transcript's placement of a sentence a
            //  running answer took in. Written beside the transcript rather than
            //  on its own: the placement joins this list to these messages, and
            //  a listing from another read would place a sentence against an
            //  answer that is not on screen.
            commitRunRecords(runs);
            // In the same frame the transcript lands: a press's bubble stands
            // for a message this read may now hold, and the two must not be
            // on screen together.
            releaseDeliveredBubbles(runs, fresh.messages);
          }
        }
        // The hand-off: with the active run terminal, the next queued run (by
        // queueOrder, which is the order the scheduler drains in) is about to
        // be started by the server. Following it here is what keeps the
        // transcript streaming through the whole queue without a press — but
        // only for the Session still on screen: another view's queue is not
        // ours to follow. The candidate may already have left the "queued"
        // status: the scheduler picks the slot the moment the active run's
        // terminal event lands, which can be before this settle's list read —
        // a running or blocked run is still the queue's turn and is followed
        // the same way. Whether this settle is still the newest one — and
        // whether a send has since taken the wire — is decided at the follow
        // below, one read later, not captured here.
        // #2622: under a held queue (a Stop left waiting rows behind) the
        // server will not start those waiting rows at all — the gate stays
        // closed until one is sent directly. Handing the view to one of them
        // would subscribe to a run that never starts, so in that state only a
        // row that is already running/blocked, or one sent directly or already
        // delivered, counts as the queue's next turn. Waiting rows stay in the
        // card until the reader acts on them.
        const held = fresh.queuePaused === true;
        queuedNext = runs
          .filter((run) => (run.status === "queued" || run.status === "running" || run.status === "blocked")
            && run.id !== finishedRunId
            && (!held || run.status !== "queued" || run.directSend === true || !isAwaitingQueueSlot(run)))
          .sort((left, right) => left.queueOrder - right.queueOrder)
          .at(0);
      } catch (reason) {
        if (!isAuthFailure(reason) && sessionRef.current === target) report(reason);
      }
      // Only the echo this settle was started for may be cleared — the ordinary
      // send whose own answer has now been persisted. One sent since then is not
      // in `fresh` (that read predates its persistence), so clearing it would
      // drop a message the user can see is already on its way; a newer settle
      // clears its own. The pressed rows are never this settle's to clear: their
      // message belongs to the answer that took it in, and they leave on their
      // own run's delivery frame.
      if (newest() && sessionRef.current === target && sendEpoch.current === epoch) {
        setPendingMessage(undefined);
      }
      // The list and the panel are shared by every Session; a stale settle's
      // refresh is still a refresh, so it stays unconditional. The Reviewer is
      // read here too: a checkpoint is written by the run that just ended, and
      // the queue it leaves behind is what tells the poll below to keep going.
      await Promise.all([refreshSessionLists(), refreshPanel(target), refreshReviewer(target)]);
      // After the shared refreshes: the follow itself. `follow` re-reads the
      // run from cursor 0, so the queued run's own `run.queued` and start
      // events replay into the live state under the same run id — the reducer
      // and the run-scoped gate above both recognise them as the run being
      // followed — and the transcript picks the turn up where the queue put it.
      // The gates are asked here, at the follow, rather than during the read
      // above: a newer settle, a send that took the wire, or a view that moved
      // on since the read are all better refused late than followed anyway.
      // The view epoch covers the leave-and-return case the session id cannot:
      // coming back to the same Session re-opens the same id under a new view,
      // and this settle belongs to the one that ended, not the one on screen.
      if (queuedNext !== undefined && !noHandoff && newest() && cardEpoch?.stale() !== true
        && sessionRef.current === target && viewEpoch.current === view && !runningRef.current) {
        // The queue entry leaves the list as this follow takes it: the run is
        // no longer waiting behind another one, it is the one being watched.
        commitQueuedRuns((current) => current.filter((entry) => entry.id !== queuedNext!.id));
        // `followAndSettle` re-reads the run from cursor 0, so the queued
        // run's own `run.queued` and start events replay into the live state
        // under the same run id — the reducer and the run-scoped gate above
        // both recognise them as the run being followed — and the transcript
        // picks the turn up where the queue put it. When that run ends, the
        // settle inside `followAndSettle` runs this same hand-off again: the
        // queue drains run after run, one follow at a time, and an
        // interrupted wire is re-adopted rather than followed twice.
        await followAndSettle(target, queuedNext.id, true);
      }
    },
    [awaitingQueueRuns, buildReplays, client, commitQueuedRuns, commitReplays, commitRunRecords, followAndSettle, refreshPanel, refreshReviewer, refreshSessionLists, report, resetRun],
  );
  settleRef.current = settle;

  /** Saving a card does not send the prompt again. The server owns continuation;
   * this client only reads its run and follows it, once the previous wire ends. */
  const refreshConfiguration = useCallback(function retryConfiguration(request: DesktopConfigurationRequest, retry = false): void {
    const target = request.sessionId;
    if (target !== sessionRef.current || (!["applied", "dismissed", "cancelled", "expired"].includes(request.state)
      && !(request.state === "stale" && !("capabilityId" in request))
      && !("resumption" in request && ["pending", "queued", "started"].includes(request.resumption.state)))) return;
    clearTimeout(configurationRetryTimer.current);
    configurationRetryTimer.current = undefined;
    const epoch = ++configurationRefreshEpoch.current;
    pendingConfigurationRefresh.current = request;
    if (request.state === "applied") void refreshModels(true);
    if (runningRef.current) return;
    pendingConfigurationRefresh.current = undefined;
    const view = viewEpoch.current;
    const sent = sendEpoch.current;
    const current = () => target === sessionRef.current && view === viewEpoch.current && sent === sendEpoch.current
      && epoch === configurationRefreshEpoch.current;
    const scheduleRetry = () => {
      pendingConfigurationRefresh.current = request;
      configurationRetryTimer.current = setTimeout(() => {
        if (!current() || pendingConfigurationRefresh.current !== request) return;
        configurationRetryTimer.current = undefined;
        retryConfiguration(request, true);
      }, 2_000);
    };
    void (async () => {
      try {
        const [fresh, runs] = await Promise.all([getSession(client, target), listRuns(client, target)]);
        const batch = await buildReplays(target, runs);
        if (target !== sessionRef.current || view !== viewEpoch.current || sent !== sendEpoch.current
          || epoch !== configurationRefreshEpoch.current || runningRef.current) return;
        rememberBounded(detailsBySession.current, target, fresh);
        setDetail(fresh);
        commitReplays(target, batch);
        resetRun();
        // A queued run is not followed here — it is not live yet, and the
        // queue is what the composer draws for it until the scheduler takes it.
        commitQueuedRuns(() => awaitingQueueRuns(runs));
        commitRunRecords(runs);
        releaseDeliveredBubbles(runs, fresh.messages);
        const live = runs.filter(entry => entry.status === "running" || entry.status === "blocked").at(-1);
        if (live && !followedConfigurationRuns.current.has(live.id)) {
          followedConfigurationRuns.current.add(live.id);
          // `followAndSettle`: a run watched from a configuration card ends
          // like any other — the settle after it lands the turn's transcript
          // and hands the queue its next slot instead of leaving both to a
          // card that may have long been dismissed.
          void followAndSettle(target, live.id, true, retry, { stale: () => epoch !== configurationRefreshEpoch.current }).then(outcome => {
            if (target !== sessionRef.current || view !== viewEpoch.current || sent !== sendEpoch.current) return;
            // Deduplicate completed runs, not broken subscriptions. EOF without
            // a terminal event is also a disconnect, even if fetch succeeded.
            if (outcome === "interrupted") followedConfigurationRuns.current.delete(live.id);
            if (!current() || outcome === "cancelled" || outcome === "denied") return;
            if (outcome === "interrupted") scheduleRetry();
            else {
              // Reconcile through the same view/send/refresh guards. An older
              // settle must not erase a newer card's continuation stream.
              retryConfiguration(request, true);
              void refreshPanel(target);
            }
          });
        }
        void refreshSessionLists();
      } catch (reason) {
        if (target !== sessionRef.current || view !== viewEpoch.current || sent !== sendEpoch.current
          || epoch !== configurationRefreshEpoch.current) return;
        if (!retry || isAuthFailure(reason)) report(reason);
        if (isAuthFailure(reason)) return;
        // The card intentionally does not notify on identical poll snapshots.
        // Retain this refresh separately and retry one read at a time, without
        // sending a prompt or requiring a new configuration state transition.
        scheduleRetry();
      }
    })();
  }, [awaitingQueueRuns, buildReplays, client, commitQueuedRuns, commitReplays, commitRunRecords, followAndSettle, refreshModels, refreshPanel, refreshSessionLists, report, resetRun]);

  useEffect(() => {
    const pending = pendingConfigurationRefresh.current;
    if (!running && pending && !configurationRetryTimer.current) refreshConfiguration(pending);
  }, [running, refreshConfiguration]);

  // ── sending ──────────────────────────────────────────────────────────────
  const send = useCallback(
    async (content: string, clientOrigin?: ClientTurnOrigin, timing?: ChatTiming) => {
      const text = content.trim();
      if (text === "") return;
      // Do not queue this send for after verification: an auto-continue that
      // arrived too early must be dropped, not delayed onto the copy.
      if (writesRefused()) return;
      // A run in flight does not swallow this message: the server queues it
      // behind the active run and executes it when the turn ends. The queue
      // branch sends the same request but owns none of the live-run state —
      // no pending echo (the question is not in the transcript until the
      // queued run executes and the server persists it), no running flag, no
      // stream abort ownership.
      const queuedBehindActiveRun = runningRef.current;
      // Snapshot the context references at the press so the optimistic echo
      // and the wire carry the same set. A client-origin turn never consumes
      // the reader's composer context.
      const outgoingContextReferences = clientOrigin === undefined ? [...contextReferencesRef.current] : [];
      // The clock starts at the press, and only for the message that starts
      // the live run: a queued one executes later, on a wire that renders
      // nothing here, so it is not a turn this module can time.
      const turnTiming = queuedBehindActiveRun ? undefined : (timing ?? startChatTiming());
      if (!queuedBehindActiveRun) {
        turnTiming?.mark("send");
        // Any settle still reading belongs to the turn before this message; it
        // must not write its snapshot — or clear this pending message — over it.
        sendEpoch.current += 1;
        clearTimeout(configurationRetryTimer.current);
        configurationRetryTimer.current = undefined;
        pendingConfigurationRefresh.current = undefined;
        configurationRefreshEpoch.current += 1;
        // Shown from the press, before the Session exists: the composer clears
        // its box on submit, and a message that disappears for the length of a
        // create request reads as a press that was dropped. A client-sent turn
        // carries the note the server will store it with, so the live echo is
        // already drawn as the client's own rather than as the reader's.
        setPendingMessage(clientOrigin === undefined
          ? {
            content: text,
            ...(outgoingContextReferences.length ? { references: outgoingContextReferences } : {}),
          }
          : { content: text, kind: "auto_continue_notice" });
      }
      // A Session created for this message starts empty: the sentence is on its
      // way to the transcript, so carrying it as the new Session's draft would
      // put the message back in the composer when the page changes.
      const session = await ensureSession(false);
      if (session === undefined) {
        if (!queuedBehindActiveRun) setPendingMessage(undefined);
        return;
      }
      // Creating the Session takes a request, and the view can move on while
      // it does. The message was written for the Session that was on screen;
      // sending it into a different one — or drawing its run there — would be
      // a write the user did not ask for.
      if (sessionRef.current !== session) {
        if (!queuedBehindActiveRun) setPendingMessage(undefined);
        return;
      }
      // Automatic turns leave the composer's pending files and context
      // references for the next user message.
      const sentAttachments = clientOrigin !== undefined ? [] : attachmentsRef.current.flatMap((card) => card.status === "uploaded" && card.path
        ? [{ cardId: card.id, reference: { id: card.path, kind: "workspace_file" as const, label: card.name } }]
        : []);
      if (sentAttachments.length) {
        const sentIds = new Set(sentAttachments.map(({ cardId }) => cardId));
        commitAttachments((current) => current.filter((card) => !sentIds.has(card.id)));
      }
      const sentContextReferences = outgoingContextReferences;
      if (sentContextReferences.length) {
        // Drop only the references this send actually took, like the uploaded
        // cards above: a reference added while the Session was being created
        // was not part of the snapshot and belongs to the next message.
        const sentPaths = new Set(sentContextReferences.map((reference) => reference.path ?? reference.id));
        commitContextReferences((current) => current.filter((reference) => !sentPaths.has(reference.path ?? reference.id)));
      }
      const sentReferences = [...sentAttachments.map(({ reference }) => reference), ...sentContextReferences];
      if (!queuedBehindActiveRun) {
        turnTiming?.mark("session", { sessionId: session });
        timingRef.current?.dispose();
        timingRef.current = turnTiming;
        resetRun();
        runningRef.current = true;
        setRunning(true);
      }
      const controller = new AbortController();
      if (!queuedBehindActiveRun) abortRef.current = controller;
      // The queue-branch wire registers here so leaving the view can cut it:
      // the server holds it open to the run's terminal state, and without an
      // owner it would outlive the Session switch that forgot it. The run
      // itself is not cancelled — the backend keeps queued work past a
      // client disconnect — so this only reclaims the connection.
      if (queuedBehindActiveRun) queueWiresRef.current.add(controller);
      try {
        await streamMessage(client, session, {
          content: text,
          ...(clientOrigin === undefined ? {} : { clientOrigin }),
          ...(sentReferences.length ? { references: sentReferences } : {}),
          uiLocale: getLanguage(),
        }, applyEvent(session, queuedBehindActiveRun, turnTiming), controller.signal, {
          // One low-key notice for the whole stream, and only when something
          // was actually missing: the run went on, so this is not an error.
          onSkippedFrames: (count) => toast(TEXT.conversation.malformedFrames(count), "info"),
          onWire: (phase) => turnTiming?.mark(phase),
        });
        turnTiming?.mark("stream_end");
      } catch (reason) {
        turnTiming?.mark(isAbortError(reason) ? "aborted" : "failed");
        if (isAuthFailure(reason)) {
          onAuthRejected();
        } else if (!isAbortError(reason)) {
          // The server keeps the run going; only this view lost the wire.
          report(reason);
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = undefined;
        if (queuedBehindActiveRun) {
          queueWiresRef.current.delete(controller);
          // The queued run is recorded now — either the `run.queued` snapshot
          // arrived and `applyEvent` put it in the queue, or the request
          // failed and `report` has said so. The server keeps a queued run
          // that lost its wire, so a read of the run list is the honest way
          // to bring the queue back in step either way.
          if (sessionRef.current === session) await settleQueued(session);
          return;
        }
        // A send that was left mid-flight has already had its view cleared by
        // `clearSession`; settling it now would write the old Session's
        // transcript over the one the user has since opened.
        if (sessionRef.current === session) {
          runningRef.current = false;
          setRunning(false);
          updateRun(closeRunStream);
          await settle(session);
          turnTiming?.mark("settled");
        }
      }
    },
    [applyEvent, client, commitAttachments, commitContextReferences, ensureSession, onAuthRejected, report, resetRun, settle, settleQueued, toast, updateRun],
  );

  /** Put a recalled queue sentence back the way it came — behind the live
   *  run. The answer and the send are decided in one synchronous read of the
   *  same ref the send itself checks, so the window cannot close between
   *  them (F36). `false` means no live run is left — the sentence may not be
   *  sent then (a send with no live run is an execution the reader never
   *  asked for), and the caller owns the sentence still. The send itself is
   *  not awaited: its wire is held open by the server until the queued run
   *  reaches a terminal state, so the answer it carries (where the sentence
   *  went) is reported the moment the entry is taken, not when the wire
   *  ends. */
  const recallQueuedMessage = useCallback(
    (content: string): boolean => {
      if (!runningRef.current) return false;
      void send(content);
      return true;
    },
    [send],
  );

  /**
   * Answer one authorization request.
   *
   * The reply is folded back in through the same reducer as the stream's own
   * `permission.resolved`, so a card settles the same way whether the
   * resolution came over the wire or was made here — the event for a decision
   * made in this window does still arrive, and the merge is idempotent, so
   * folding it twice costs nothing.
   *
   * `allow_matching` decides its siblings server-side, and `resolvedRequests`
   * is what says which. Folding only the clicked request would leave the
   * siblings' buttons live until their own events landed, which is exactly the
   * window in which a second click sends a second decision.
   */
  const decidePermission = useCallback(
    async (requestId: string, decision: PermissionDecision) => {
      try {
        const result = await decidePermissionRequest(client, requestId, decision);
        for (const request of [...result.resolvedRequests, result.request]) {
          updateRun((current) => reduceRunStream(current, { request, type: "permission.resolved" }));
        }
      } catch (reason) {
        report(reason);
      }
    },
    [client, report, updateRun],
  );

  const stop = useCallback(async () => {
    const target = sessionRef.current;
    if (!target) return;
    const view = viewEpoch.current;
    const epoch = sendEpoch.current;
    try {
      const result = await cancelCurrentRun(client, target);
      // Nothing was running any more, so no terminal event is coming and the
      // stream will simply not close the turn for us.
      if (!result.cancelled && sessionRef.current === target
        && viewEpoch.current === view && sendEpoch.current === epoch) {
        const wire = abortRef.current;
        wire?.abort();
        if (abortRef.current === wire) abortRef.current = undefined;
        runningRef.current = false;
        setRunning(false);
        await settle(target);
      }
    } catch (reason) {
      report(reason);
    }
  }, [client, report, settle]);

  // ── session lifecycle ────────────────────────────────────────────────────
  const clearSession = useCallback(() => {
    if (abortRef.current) timingRef.current?.mark("aborted");
    timingRef.current?.dispose();
    timingRef.current = undefined;
    clearTimeout(configurationRetryTimer.current);
    configurationRetryTimer.current = undefined;
    pendingConfigurationRefresh.current = undefined;
    followedConfigurationRuns.current.clear();
    configurationRefreshEpoch.current += 1;
    abortRef.current?.abort();
    abortRef.current = undefined;
    // The queue-branch wires the Session being left holds: cutting them
    // reclaims the connections (each is held to its run's terminal state by
    // the server's contract) without touching the runs — a queued run
    // survives a disconnect, and the re-open rebuilds the queue from the
    // listing rather than the lost wire.
    for (const controller of queueWiresRef.current) controller.abort();
    queueWiresRef.current.clear();
    // The stream whose wire was just cut will not clear these itself — it
    // only writes while its own Session is still the open one — so leaving a
    // run stops the composer here, and the next Session starts from idle.
    runningRef.current = false;
    setRunning(false);
    setDetail(undefined);
    setPendingMessage(undefined);
    // Leaving a Session takes its pressed-row echoes too: they stand for
    // messages that only exist as drawings here, and none of them belongs to
    // whatever opens next.
    commitPendingDeliveries(() => []);
    // Any batch still being read belongs to the session being left behind. What
    // it rebuilt stays in `replaysBySession`, so coming back needs no re-read.
    replayEpoch.current += 1;
    // A settle still reading belongs to the Session being left. Bumping the
    // epoch here also covers the case nothing else does: leaving and reopening
    // the *same* Session before that settle lands would otherwise make it look
    // current again.
    settleEpoch.current += 1;
    setReplays([]);
    // Open documents belong to the session's workspace, so leaving the session
    // takes them with it rather than showing another session's file contents.
    setTabs(initialTabState());
    // The artifact list is every Session's, so leaving one empties no more than
    // that Session's group — the others keep their rows without a re-read.
    publishArtifacts();
    setPanelFiles([]);
    // The executions belong to the session being left as well.
    setExecutionRuns([]);
    // Reviews and the queue belong to the Session being left; its checkpoints
    // are in its own transcript, so nothing here can be drawn for the next one.
    setReviews([]);
    setReviewerTasks([]);
    setReviewerSettings(undefined);
    // The queued-run list is per-session state too: leaving it behind would
    // paint the next Session with runs it never held and point cancels at the
    // wrong session. The same funnel as every other queue write, so the ref
    // and the state cannot drift.
    commitQueuedRuns(() => []);
    // The run listing is per-session state for the same reason, and it is what
    // the transcript joins to its messages: a listing left behind would place
    // the next Session's sentences against answers it never held.
    commitRunRecords([]);
    // Attachments belong to the Session that received them; the next one has
    // its own workspace, and a card for a file that is not in it would be a
    // receipt for something the user cannot find.
    commitAttachments(() => []);
    // Local context references were chosen for this conversation too; the next
    // Session starts with its own context chips.
    commitContextReferences(() => []);
    setUploading(false);
    // The listing belonged to the Session being left, so the next one starts
    // with nothing to compare against rather than reading its documents as
    // rewritten because the paths happen to collide.
    panelListing.current = undefined;
    // A read waiting for its window to close was scheduled for the Session
    // being left; firing it would only be refused, and leaving it armed would
    // fire it for whichever Session is open by then.
    panelRefresh.current?.cancel();
    panelRefreshTarget.current = undefined;
    resetRun();
  }, [commitAttachments, commitContextReferences, commitQueuedRuns, commitRunRecords, publishArtifacts, resetRun]);

  /** Clear the view back to an empty draft, writing nothing. Used by 新增会话
   *  before it creates, and by a deletion that removed the open Session (there
   *  is nothing to show, and making a replacement session is not this app's
   *  call — the next message will, if the user writes one). */
  /** Leave the open Session and show a draft, without moving the draft epoch.
   *  The project picker enters the draft page it was already on; the epoch is
   *  what names *that page*, so moving it would unmount the composer and take
   *  the sentence with it. */
  const resetToDraft = useCallback(() => {
    viewEpoch.current += 1;
    clearSession();
    setSessionId(undefined);
    sessionRef.current = undefined;
    holdCopyWrite();
    draftModelOverride.current = undefined;
    modelSelectionEpoch.current += 1;
    setSelectedModelId(undefined);
    void refreshModels();
    // A draft is not waiting on anything: an open that was still reading its
    // Session has been abandoned above, and will not clear this itself.
    setLoadingSession(false);
  }, [clearSession, refreshModels]);

  const startDraft = useCallback(() => {
    // The page being left is a draft the reader is abandoning — 新增会话 asks
    // for a new one. Its saved sentence goes with it; a Session's draft is kept
    // under that Session id and is not this key.
    removeDraft(draftKey());
    resetToDraft();
    draftEpochRef.current += 1;
    setDraftEpoch(draftEpochRef.current);
  }, [resetToDraft]);

  /**
   * The welcome page's project picker: point the *next* conversation
   * somewhere, without writing a Session.
   *
   * Unlike 新建会话 this deliberately creates nothing. The picker is offered
   * on a page that may already hold a Session — 新增会话 creates one and lands
   * on an empty transcript — and choosing a Project there is a correction of
   * where the message is going, not a second Session. A page with no Session
   * therefore stays exactly where it is; a page holding one is left behind,
   * and its sentence moves to the draft page now entered. Either way the first
   * send creates the Session in the chosen Project.
   */
  const selectProject = useCallback(
    (projectId?: string) => {
      const target = projectId ?? inboxRef.current?.id;
      if (target === undefined) return;
      // A choice is remembered even when it names the Project already in effect:
      // 无项目 is a real answer, not the absence of one (#2267).
      writeRememberedProject(modelStorage(), target);
      if (target === projectRef.current) return;
      // An external Project whose folder moved is reported when it is opened,
      // with the fix named: the row's menu offers 重新指定文件夹. Sending still
      // asks the server, so this check is advisory, never the only guard.
      const selected = projects.find((project) => project.id === target);
      if (selected?.workspaceKind === "external" && selected.externalRoot) {
        void getProjectWorkspace(client, selected.id).then((status) => {
          if (status.workspaceKind === "external" && (!status.exists || !status.writable)) {
            toast(TEXT.projectFolders.missing(selected.name));
          }
        }).catch(() => { /* the server reports the real refusal when the user sends */ });
      }
      // Refs before state, for the same reason as `newSession`: the next send
      // reads `projectRef`, and state would only land on the next render.
      projectRef.current = target;
      setActiveProjectId(target);

      // A draft is already the next conversation's blank page. Pointing it at
      // another Project is all this gesture was asked to do; resetting the page
      // would remount the composer and take the reader's sentence with it.
      if (sessionRef.current === undefined) {
        // A Session an earlier click is still creating belongs to the Project
        // just left; it must not land as the open one after this switch.
        if (sessionCreation.current !== undefined) {
          viewEpoch.current += 1;
          commitAttachments(() => []);
          setUploading(false);
        }
        // The page stays, but the Project's defaults (model, approval mode)
        // are what the next Session inherits, so they have to be read again.
        // Bumping the epoch discards a catalog read still in flight for the
        // Project just left, which would otherwise land as the newer answer.
        modelSelectionEpoch.current += 1;
        void refreshModels();
        return;
      }

      // An open Session was started in the Project the user just left. Keeping
      // it open would send the next message into the wrong Project, and moving
      // the conversation is not something this release does. The draft page is
      // re-entered, and the sentence it was holding moves with it.
      moveDraft(sessionRef.current, draftKey());
      resetToDraft();
    },
    [client, projects, commitAttachments, refreshModels, resetToDraft, toast],
  );

  const openSession = useCallback(
    async function open(id: string, projectId?: string, expected?: CopyOpenGuard): Promise<void> {
      // The row's Project is known before the Session is read, so it can be
      // adopted first: a message or an upload started while `getSession` is in
      // flight then lands where the user is looking.
      if (projectId !== undefined) {
        projectRef.current = projectId;
        setActiveProjectId(projectId);
        // The row names the Project before the Session read answers, so it is a
        // real adoption and the next start may begin there.
        writeRememberedProject(modelStorage(), projectId);
      }
      const retry = sessionRef.current === id;
      const failed = failedOpen.current;
      const copy = expected
        ?? pendingCopies.current.get(id)
        ?? (retry && opening.current?.client === client ? failed?.copy : undefined);
      const cached = copy ? undefined : detailsBySession.current.get(id);
      if (retry && (!failed || failed.id !== id || failed.view !== viewEpoch.current || cached)) return;
      // Consume the failure before awaiting anything. A retry reads into the
      // existing view and leaves its draft, tabs and attachments alone.
      failedOpen.current = undefined;
      if (!retry) {
        // Leaving a draft page for a Session: that page is not in the column and
        // no gesture returns to it, so its saved sentence goes with it.
        if (sessionRef.current === undefined) removeDraft(draftKey());
        viewEpoch.current += 1;
        clearSession();
        // A cached ready detail would consume the retry id before the
        // navigation GET has confirmed this copy still owns the destination.
        if (copy) retirePreview(id);
        setSessionId(id);
        sessionRef.current = id;
        if (copy) markCopyWrite(id, copy);
        else holdCopyWrite();
        // A Session this window has already shown paints at once; the read below
        // replaces it as soon as the server answers. The cached copy is only a
        // head start, never the last word — `settle` writes back a coarse one.
        if (cached) setDetail(cached);
        const cachedReplays = replaysBySession.current.get(id);
        if (cachedReplays) setReplays(cachedReplays);
        const cachedFiles = panelFilesBySession.current.get(id);
        if (cachedFiles) {
          // Seed the comparison baseline as well: the refresh below then only
          // reloads documents whose file actually moved.
          panelListing.current = { files: cachedFiles, sessionId: id };
          setPanelFiles(cachedFiles);
          setMediaListings((current) => (current[id] === cachedFiles ? current : { ...current, [id]: cachedFiles }));
        }
      }
      if (copy) markCopyWrite(id, copy);
      const view = viewEpoch.current;
      const attempt: NonNullable<typeof opening.current> = { client, id, view, state: "reading" };
      opening.current = attempt;
      if (!retry && !copy) readExecutionRuns(id);
      const current = () => opening.current === attempt && sessionRef.current === id && viewEpoch.current === view;
      // An auxiliary read can fail first, or have its own 404. Only the
      // session's own 404 can invalidate this attempt's cached preview.
      const readDetail = async () => {
        try {
          return await getSession(client, id);
        } catch (reason) {
          if (current() && reason instanceof ApiRequestError && reason.status === 404) {
            attempt.state = "missing";
            retirePreview(id, view, copy);
          }
          throw reason;
        }
      };
      let awaitingDetail = !cached;
      setLoadingSession(true);
      try {
        const [fresh, runs, reviewer, reviewerMaster] = await Promise.all([
          readDetail(),
          listRuns(client, id),
          // The preferences are a small read of their own, and a session that
          // predates the Reviewer has a default rather than a failure.
          getSessionReviewerSettings(client, id).catch(() => undefined),
          // The master switch decides whether the session layer means
          // anything; the menu has to say so instead of offering a switch the
          // server is going to ignore.
          getReviewerSettings(client).catch(() => undefined),
        ]);
        // The user may have opened another Session — or started a new one —
        // while these were in flight. The reads are then wasted, and writing
        // them would show one Session's transcript under another's name.
        if (!current()) return;
        if (copy && !copy.matches(fresh)) {
          // Do not publish the replacement or let its project, runs or files
          // become current. Return to the source with the same retry id.
          report(new Error(TEXT.researchPackage.copyPollingFailed));
          return open(copy.sourceId);
        }
        if (copy) clearCopyWrite(id);
        awaitingDetail = false;
        attempt.state = "ready";
        rememberBounded(detailsBySession.current, id, fresh);
        setDetail(fresh);
        // Search may discover a Session created after the sidebar's last read.
        // Reconcile membership from the server, rather than relying on a run
        // event (an empty Session has none). Starting a new ticket also prevents
        // an older in-flight listing from replacing the refreshed sidebar.
        void refreshSessionLists();
        // The listing the row came from is not proof: the Session's own record
        // is what says which Project it is in.
        projectRef.current = fresh.projectId;
        setActiveProjectId(fresh.projectId);
        // The Session's own record is what says which Project it is in; a Session
        // outside every Project stores the inbox id, the explicit 无项目 answer.
        writeRememberedProject(modelStorage(), fresh.projectId);
        draftModelOverride.current = undefined;
        setSelectedModelId(fresh.modelId);
        setReviewerSettings(reviewer);
        setReviewerEnabled(reviewerMaster?.enabled);
        void refreshPanel(id);
        void refreshReviewer(id);
        setLoadingSession(false);
        // Replaying a run is the only way its thinking block comes back — the
        // persisted transcript has no thinking field at all — so every finished
        // run is rebuilt, and the one still going (if any) streams into `run`.
        // Both start together: the follow does not return until the run it is
        // watching ends, and awaiting it first would hold the whole transcript
        // back for as long as that run takes. A session may be left mid-run —
        // the run keeps going on the server, and coming back to it resumes the
        // follow below.
        // A queued run is not that run: it has no events to follow, and
        // treating its wait as a live turn would put the composer into 停止
        // for a run that has not begun. The queue is drawn from the listing
        // instead, and the run is followed when the active one ends and the
        // scheduler takes the slot — the settle inside `followAndSettle` is
        // what hands it the slot from a re-open, the same way a send's own
        // settle does for the run it started.
        commitQueuedRuns(() => awaitingQueueRuns(runs));
        // The whole listing, in the same read the transcript came from: this is
        // the case P2 is about — a Session opened cold has no optimistic bubble
        // to say where a delivered sentence belongs, so the records are what
        // puts it under the answer that read it.
        commitRunRecords(runs);
        const live = runs.filter((entry) => entry.status === "running" || entry.status === "blocked").at(-1);
        const read = Symbol();
        pendingReplayReads.current.set(id, read);
        const ownsRead = () => pendingReplayReads.current.get(id) === read;
        const rebuilt = buildReplays(id, runs).then((batch) => {
          if (ownsRead()) commitReplays(id, batch);
        }).finally(() => {
          if (ownsRead()) pendingReplayReads.current.delete(id);
        });
        if (live !== undefined) await followAndSettle(id, live.id, true);
        await rebuilt;
      } catch (reason) {
        // A failure for a Session the user has already left is not theirs to
        // see: the one they are on reports its own.
        if (!current()) return;
        if (awaitingDetail && !detailsBySession.current.has(id)) failedOpen.current = { id, view, copy };
        setLoadingSession(false);
        report(reason);
      }
    },
    [awaitingQueueRuns, buildReplays, clearSession, client, commitQueuedRuns, commitReplays, commitRunRecords, followAndSettle, readExecutionRuns, refreshPanel, refreshReviewer, refreshSessionLists, report, retirePreview],
  );

  /**
   * 新增会话.
   *
   * The click creates the Session now rather than leaving a silent draft: the
   * sidebar lists what the server has, so a draft that only becomes real when
   * the first message arrives makes the button look broken and the message
   * look like it created a Session beside the one already on screen.
   *
   * Unless the empty page is already there. The service names a Session from
   * its first message, so a Session still carrying the untitled sentinel has
   * never been written in — clicking again on it is asking for the page that
   * one already is. Opening it is the whole answer; writing a second one buys
   * the user a row they cannot tell from the first.
   */
  const newSession = useCallback(
    (projectId?: string) => {
      const target = projectId ?? projectRef.current ?? inboxRef.current?.id;
      if (target === undefined) {
        toast(TEXT.errors.sessionCreate);
        return;
      }
      writeRememberedProject(modelStorage(), target);
      // A creation already in flight for the same Project — a double click, or
      // a send that had to make the session first — will open its session when
      // it lands. Starting a draft now would only make that creation's epoch
      // check discard it. A creation for a *different* Project is left to land
      // on its own: this click is asking for another one.
      if (sessionCreation.current?.projectId === target) return;

      const reusable = reusableDraft(sessionsByProjectRef.current[target] ?? []);
      if (reusable !== undefined) {
        // The listing is a mirror, so the row may be the one already open; the
        // selected row needs no read unless its initial load failed.
        // An untouched draft is a new conversation too: give it the remembered
        // mode before its read lands, and open it even if that write fails.
        void (async () => {
          try { await inheritForSession(reusable.id, (id, body) => updateSession(client, id, body)); }
          catch { /* the draft keeps the service default */ }
          await openSession(reusable.id, target);
        })();
        return;
      }

      // Refs go before state on purpose: `projectRef` is otherwise only
      // refreshed by a render, and `createOpenSession` below reads it now.
      projectRef.current = target;
      setActiveProjectId(target);
      startDraft();
      // 新增会话 is an explicit request for a clean page: the draft the reader
      // was on does not move to the Session this creates.
      void createOpenSession(false);
    },
    [createOpenSession, openSession, startDraft, toast],
  );

  /**
   * External Project folders. The renderer can only ask the shell for a folder
   * it picked itself; the server validates it and owns the workspace decision.
   */
  const reassignProjectFolder = useCallback(
    async (project: Project) => {
      const bridge = projectFolderBridge();
      if (!bridge) {
        toast(TEXT.projectFolders.noShell);
        return;
      }
      const picked = await bridge.pick();
      if (!picked) return;
      try {
        const updated = await updateProjectWorkspace(client, project.id, picked.path);
        setProjects((current) => current.map((item) => (item.id === project.id ? updated : item)));
        toast(TEXT.projectFolders.reassigned(project.name), "info");
      } catch (reason) {
        report(reason);
      }
    },
    [client, report, toast],
  );

  const projectWorkspaceStatus = useCallback(
    async (project: Project) => {
      try {
        return await getProjectWorkspace(client, project.id);
      } catch {
        return undefined;
      }
    },
    [client],
  );

  const openProjectFolder = useCallback(
    async (project: Project) => {
      const bridge = projectFolderBridge();
      if (!bridge) {
        toast(TEXT.projectFolders.noShell);
        return;
      }
      if (!project.externalRoot) {
        toast(TEXT.projectFolders.noFolder(project.name));
        return;
      }
      const opened = await bridge.open(project.externalRoot);
      if (opened.ok) return;
      if (opened.reason === "missing" || opened.reason === "not-authorized") {
        toast(opened.reason === "missing" ? TEXT.projectFolders.missing(project.name) : TEXT.projectFolders.notAuthorized);
        await reassignProjectFolder(project);
        return;
      }
      toast(opened.message ?? TEXT.projectFolders.unopenable);
    },
    [reassignProjectFolder, toast],
  );

  /**
   * 新建项目: a Project needs nothing but a name, and the server answers with
   * its first Session. Opening that Session is what keeps a new Project from
   * carrying an untitled Session nobody asked for.
   */
  const createProjectAndOpen = useCallback(
    async (name: string, externalRoot?: string) => {
      try {
        const created = await createProjectRequest(client, name, externalRoot);
        // The service creates a project's first conversation with its own default; a
        // new conversation inherits the remembered mode here too, or this supported
        // path would be the one place the rule does not hold.
        try {
          await inheritForSession(created.firstSession.id, (target, body) => updateSession(client, target, body));
        } catch {
          // The project already exists server-side; a failed inheritance write must
          // not hide it. The conversation keeps the service default.
        }
        setProjects((current) => [...current, created.project]);
        // A Project arrives with one untitled conversation. Give it the model the user
        // last picked, so "new conversation" means the same thing on this path too
        // (#1205). A failure here is not fatal: opening the Session reads its real model.
        const remembered = modelForNewConversation(rememberedModelId.current, modelsRef.current);
        if (remembered && created.firstSession.modelId !== remembered) {
          try { await updateSession(client, created.firstSession.id, { modelId: remembered }); }
          catch { /* the stored selection still applies to the next conversation */ }
        }
        await openSession(created.firstSession.id, created.project.id);
        await refreshSessionLists();
      } catch (reason) {
        report(reason);
      }
    },
    [client, openSession, refreshSessionLists, report],
  );

  const selectModel = useCallback(
    async (modelId: string) => {
      // Written before the session update: a conversation created while that write is in
      // flight must already start from the pick the user just made, and a restart keeps it.
      rememberedModelId.current = modelId;
      writeRememberedModel(modelStorage(), modelId);
      modelSelectionEpoch.current += 1;
      const epoch = modelSelectionEpoch.current;
      const target = sessionRef.current;
      // With no Session yet there is nothing to point at; the choice rides
      // into the Session this app is about to create.
      if (!target) {
        draftModelOverride.current = modelId;
        setSelectedModelId(modelId);
        return;
      }
      try {
        const write = modelSelectionQueue.current.then(() => updateSession(client, target, { modelId }));
        modelSelectionQueue.current = write.then(() => undefined, () => undefined);
        const updated = await write;
        if (sessionRef.current !== target || modelSelectionEpoch.current !== epoch) return;
        modelSelectionEpoch.current += 1;
        setSelectedModelId(updated.modelId);
        setDetail((current) => {
          if (!current) return current;
          const next = { ...current, ...updated };
          rememberBounded(detailsBySession.current, target, next);
          return next;
        });
      } catch (reason) {
        report(reason);
      }
    },
    [client, report],
  );

  /**
   * Change the open session's approval mode.
   *
   * With no session open there is nothing to write: the choice applies to the
   * session that exists, and a new one inherits the remembered preference. The reply
   * is read back rather than assumed — the detail is what the composer's
   * picker shows, and a failed write must not leave it claiming a mode the
   * session does not have.
   */
  const setApprovalMode = useCallback(
    async (mode: ApprovalMode) => {
      const target = sessionRef.current;
      if (!target) return;
      const view = viewEpoch.current;
      try {
        const updated = await updateSession(client, target, { approvalMode: mode });
        if (sessionRef.current !== target || viewEpoch.current !== view) return;
        setDetail((current) => {
          if (!current) return current;
          const next = { ...current, approvalMode: updated.approvalMode };
          rememberBounded(detailsBySession.current, target, next);
          return next;
        });
      } catch (reason) {
        report(reason);
      }
    },
    [client, report],
  );

  /**
   * Write one half of the open session's Reviewer preferences.
   *
   * The route replaces the record, so both fields travel on every write and
   * the other one comes from what was last read. The new value is drawn at
   * once — a switch that waits for a round trip reads as broken — and the
   * server's answer replaces it a beat later; a failure puts the old one back
   * and says why.
   */
  const writeReviewerSettings = useCallback(
    async (patch: Partial<SessionReviewerSpecialistSettings>) => {
      const target = sessionRef.current;
      if (!target) return;
      const view = viewEpoch.current;
      const previous = reviewerSettingsRef.current;
      const next: SessionReviewerSpecialistSettings = {
        automaticReviewEnabled: patch.automaticReviewEnabled ?? previous?.automaticReviewEnabled ?? true,
        level: patch.level ?? previous?.level ?? "quick",
      };
      setReviewerSettings(next);
      try {
        const updated = await updateSessionReviewerSettings(client, target, next);
        if (sessionRef.current === target && viewEpoch.current === view) setReviewerSettings(updated);
      } catch (reason) {
        if (sessionRef.current === target && viewEpoch.current === view) setReviewerSettings(previous);
        report(reason);
      }
    },
    [client, report],
  );

  const setAutomaticReview = useCallback(
    (enabled: boolean) => writeReviewerSettings({ automaticReviewEnabled: enabled }),
    [writeReviewerSettings],
  );

  const setReviewLevel = useCallback(
    (level: ReviewerSpecialistLevel) => writeReviewerSettings({ level }),
    [writeReviewerSettings],
  );

  /**
   * Start a manual review and draw its checkpoint card.
   *
   * The route takes the id of the checkpoint message it will append, so this
   * mints one — and draws that message itself. Without it the click would be a
   * toast and nothing else: the review runs in the coordinator, nothing pushes
   * a new transcript at this window, and the verdict's place in the
   * conversation would appear only after reopening the session.
   *
   * A re-run must not reuse the checkpoint it was pressed on. The store
   * refuses an existing id whose tool call id differs, and every existing
   * checkpoint has a different one (`automatic-review:` for an audit, the
   * agent's own call id for an in-run check), so the re-run mints a new id and
   * its verdict lands on a new card rather than rewriting the old one.
   */
  const startReview = useCallback(
    async (kind: "run" | "rerun") => {
      const target = sessionRef.current;
      if (!target) return;
      const messageId = crypto.randomUUID();
      // The tool call id is the coordinator's own for a manual run, so the
      // reviews it produces join this message rather than a second card.
      const checkpoint: ChatMessage = {
        content: "",
        createdAt: new Date().toISOString(),
        id: messageId,
        kind: "reviewer_checkpoint",
        reviewerCheckpoint: { status: "running", toolCallId: `manual-review:${messageId}` },
        role: "assistant",
      };
      try {
        const { task } = await requestReview(client, target, messageId);
        // The user may have opened another Session while the request was in
        // flight; the review still runs, and that Session's own read finds it.
        if (sessionRef.current !== target) return;
        // Task and card are written together: the task is what makes the
        // card's running line true, and the poll it starts is what carries
        // the card to a verdict.
        setReviewerTasks((current) => [...current.filter((row) => row.id !== task.id), task]);
        optimisticCheckpoints.current.add(messageId);
        setDetail((current) => {
          if (current?.id !== target) return current;
          const next = { ...current, messages: [...current.messages, checkpoint] };
          rememberBounded(detailsBySession.current, target, next);
          return next;
        });
        // A confirmation, not a failure: the toast's default tone is the one
        // failures use, and it would put an alert icon on a working request.
        toast(kind === "run" ? TEXT.reviewer.runStarted : TEXT.reviewer.rerunQueued, "info");
      } catch (reason) {
        report(reason);
      }
    },
    [client, report, toast],
  );

  /** Review the session's current artifacts now, without a new version. */
  const runReview = useCallback(() => startReview("run"), [startReview]);

  /** Review them again after a verdict was superseded or failed. */
  const reviewCheckpoint = useCallback(() => startReview("rerun"), [startReview]);

  /**
   * Stop whatever the coordinator is running for this session.
   *
   * The toast reports the request, not the outcome: the run may have finished
   * on its own between the click and the cancel, and the queue read back below
   * is what says which of the two happened.
   */
  const stopReview = useCallback(
    async () => {
      const target = sessionRef.current;
      if (!target) return;
      try {
        await cancelReview(client, target);
        toast(TEXT.reviewer.runStopped, "info");
      } catch (reason) {
        report(reason);
      } finally {
        // Read even after a refusal: a 409 usually means the run ended on its
        // own, and the row must show that rather than keep offering a stop.
        void refreshReviewer(target);
      }
    },
    [client, refreshReviewer, report, toast],
  );

  /** True while the coordinator still owes this session a review. */
  const reviewerBusy = reviewerTasks.some(
    (task) => task.status === "queued" || task.status === "running",
  );

  /**
   * Follow a review that is still coming.
   *
   * An automatic review starts on a quiet window and finishes in the audit
   * coordinator, outside the session's run stream — no event reaches this
   * window when it lands. Polling while the queue says work is outstanding is
   * how the card changes from "审查中" to a verdict without a reload; the
   * moment nothing is outstanding the timer stops.
   */
  useEffect(() => {
    const target = sessionId;
    if (target === undefined || !reviewerBusy) return;
    let alive = true;
    const timer = window.setInterval(() => {
      if (alive) void refreshReviewer(target);
    }, 6000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [refreshReviewer, reviewerBusy, sessionId]);

  /**
   * The Session a review has been outstanding in since this window last read
   * its transcript.
   *
   * An automatic review writes its checkpoint message in the coordinator, and
   * nothing pushes that message at this window: no `reviewer_checkpoint.updated`
   * event reaches a quiet-window audit, and `refreshReviewer` reads the queue
   * and the verdicts but not the transcript. Without this marker the card for
   * an automatic review would surface only on the next unrelated read of the
   * Session — after a manual review, say — and then look like a duplicate.
   */
  const reviewSettling = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (reviewerBusy && sessionId !== undefined) reviewSettling.current = sessionId;
  }, [reviewerBusy, sessionId]);

  /**
   * Read the transcript once the reviewer queue empties.
   *
   * For a review started here, the card this window drew says "running" and
   * nothing more; the server's copy carries the phase, the progress, and — for
   * a run that produced no review — whether it failed or was skipped. For an
   * automatic review that copy is the only one there is, so the read is what
   * makes its card appear at all. The queue being empty is the moment either
   * copy has settled.
   */
  useEffect(() => {
    const target = sessionId;
    if (target === undefined || reviewerBusy) return;
    if (optimisticCheckpoints.current.size === 0 && reviewSettling.current !== target) return;
    // A turn in flight owns the transcript; its settle reads the Session again
    // and brings the server's copy with it.
    if (runningRef.current) return;
    let alive = true;
    void (async () => {
      try {
        const fresh = await getSession(client, target);
        if (!alive || sessionRef.current !== target || runningRef.current) return;
        rememberBounded(detailsBySession.current, target, fresh);
        setDetail(fresh);
        optimisticCheckpoints.current.clear();
        reviewSettling.current = undefined;
      } catch {
        // The card stays as this window drew it; nothing here is worth a
        // toast, and reopening the Session reads the server's copy.
      }
    })();
    return () => {
      alive = false;
    };
  }, [client, reviewerBusy, sessionId]);

  /**
   * Bind an expert to the open session, or unbind it.
   *
   * The reply is read back for the same reason the approval mode's is: the
   * server drops an id it cannot resolve or that is disabled, and the
   * composer's row must not claim an expert the session does not hold.
   */
  const selectSpecialist = useCallback(
    async (specialistId?: string) => {
      const target = sessionRef.current;
      if (!target) return;
      const view = viewEpoch.current;
      try {
        const updated = await updateSession(client, target, { specialistId: specialistId ?? null });
        if (sessionRef.current !== target || viewEpoch.current !== view) return;
        setDetail((current) => {
          if (!current) return current;
          const next = { ...current, specialistId: updated.specialistId };
          rememberBounded(detailsBySession.current, target, next);
          return next;
        });
      } catch (reason) {
        report(reason);
      }
    },
    [client, report],
  );

  const setDefaultModel = useCallback(
    async (modelId: string) => {
      try {
        const settings = await setGlobalModel(client, modelId);
        // Read the answer rather than assume it: the server drops a `modelId`
        // it cannot resolve, and a silent no-op here would show a checkmark
        // against a default that never changed.
        if (settings.overrides.modelId !== modelId) {
          report(new Error(TEXT.settings.model.defaultFailed));
          return;
        }
        setDefaultModelId(modelId);
        await refreshModels();
      } catch (reason) {
        report(reason);
      }
    },
    [client, refreshModels, report],
  );

  // ── mutations ────────────────────────────────────────────────────────────
  const confirmAction = useCallback((request: ConfirmRequest) => {
    const owner = liveClient.current;
    setConfirm({
      ...request,
      onAccept: (replacementModelId) => {
        if (!ownsClient(owner)) return;
        return request.onAccept(replacementModelId);
      },
    });
  }, []);
  const dismissConfirm = useCallback(() => setConfirm(undefined), []);

  /** Run one mutation and, when it succeeds, bring the lists back in step.
   *  `dropIfCurrent` is for the operations that remove the open session. */
  /** Put the Session the service just returned into the view and the cache, the
   *  way a rename does: otherwise the bar and the composer keep describing the
   *  state the row had before the call. */
  const adoptSessionReply = useCallback((updated: Session) => {
    setDetail((current) => {
      if (current?.id !== updated.id) return current;
      // A spread cannot remove a key: a restore answers without `archivedAt`, and
      // merging would keep the old timestamp, so the banner and the gated composer
      // would survive the restore.
      const merged: SessionDetail = { ...current, ...updated };
      if (updated.archivedAt === undefined) delete (merged as { archivedAt?: string }).archivedAt;
      rememberBounded(detailsBySession.current, merged.id, merged);
      return merged;
    });
  }, []);

  /** Forget one Session's cached outputs. The delete path knows exactly which
   *  Session went; a filtered listing cannot prove it, so it cannot do this. */
  const forgetSessionArtifacts = useCallback((id: string) => {
    if (artifactsBySession.current[id] === undefined) return;
    delete artifactsBySession.current[id];
    publishArtifacts();
  }, [publishArtifacts]);

  /** The same for a Project, which reaches Sessions the current filter hides: the
   *  cached outputs carry the Project, the listing does not. */
  const forgetProjectArtifacts = useCallback((projectId: string) => {
    const sweep = forgetProject(artifactsBySession.current, membershipRef.current, projectId);
    for (const sessionId of sweep.removed) delete artifactsBySession.current[sessionId];
    if (sweep.membership !== undefined) membershipRef.current = sweep.membership;
    publishArtifacts();
  }, [publishArtifacts]);

  const mutate = useCallback(
    async (options: { after?: () => void; dropIfCurrent?: boolean; forgetArtifacts?: boolean; forgetDraft?: boolean; id: string; operation: () => Promise<unknown> }) => {
      if (!ownsClient(client)) return;
      const owner = client;
      try {
        await options.operation();
      } catch (reason) {
        if (!ownsClient(owner)) return;
        report(reason);
        return;
      }
      if (!ownsClient(owner)) return;
      if (options.forgetArtifacts) {
        forgetSessionArtifacts(options.id);
        membershipRef.current?.delete(options.id);
      }
      // The Session no longer exists; its saved sentence must not outlive it.
      if (options.forgetDraft) removeDraft(options.id);
      if (options.dropIfCurrent && sessionRef.current === options.id) startDraft();
      await refreshSessionLists();
      if (!ownsClient(owner)) return;
      // After the refresh, never before: the settings page redraws the listing
      // it loaded itself, and it has to see the server's answer, not the one
      // that was in flight.
      options.after?.();
    },
    [client, forgetSessionArtifacts, refreshSessionLists, report, startDraft],
  );

  /** The same write, gated on the version the read was made for: a pick that
   *  replaces one still in flight must not be overwritten by the older answer. */
  const settleVersion = useCallback((id: string, versionId: string, patch: Partial<PreviewSlot>) => {
    setTabs((current) => patchVersion(current, id, versionId, patch));
  }, []);

  const openPreview = useCallback(
    async (request: DocumentRequest, read: (target: string) => Promise<DocumentBytes>) => {
      // An artifact carries the Session its version was written in: the list
      // shows every Session's output, so the open one is only the fallback.
      const target = request.sessionId ?? sessionRef.current;
      if (!target) return;
      // Placement happens before the read, so the tab appears immediately and
      // the content lands in it when it arrives.
      const placed = placeDocument(tabs.tabs, tabs.activeTabId, request);
      // Already open: the click is a request to look at the document, so its
      // tab takes focus and nothing is read a second time.
      if (placed.reused) {
        setTabs(placed);
        return;
      }
      const openedId = placed.activeTabId;
      // The open read and a version pick can race: the picker can move the tab
      // to another version before this read lands, and the newer choice has to
      // win. A file has no version to hold the tab to, so only an artifact's
      // answer is gated.
      const versionId = request.versionId;
      const settle = (patch: Partial<PreviewSlot>) => {
        if (versionId === undefined) settleTab(openedId, patch);
        else settleVersion(openedId, versionId, patch);
      };
      setTabs(placed);
      const name = request.path === "" ? request.label : request.path;
      try {
        const document = await read(target);
        // Text for a document that is read, a data URL for one that is drawn;
        // which of the two is `documentPayload`'s decision, from the name and
        // the type the server gave the bytes.
        settle({ ...documentPayload(document.bytes, name, document.mediaType), loading: false });
      } catch (reason) {
        settle({ error: errorMessage(reason), loading: false });
      }
    },
    [settleTab, settleVersion, tabs.activeTabId, tabs.tabs],
  );

  const openFile = useCallback(
    (file: Pick<WorkspaceFile, "path">) =>
      openPreview(
        { label: fileName(file.path), path: file.path, source: "file" },
        (target) => readWorkspaceFile(client, target, file.path),
      ),
    [client, openPreview],
  );

  /** Open a file in the workspace of the Session a document belongs to, which
   *  is not necessarily the Session open beside the panel. */
  const openFileIn = useCallback(
    (session: string, file: Pick<WorkspaceFile, "path">) =>
      session === sessionRef.current
        // The open Session's own files keep their existing tab identity.
        ? openFile(file)
        : openPreview(
          { label: fileName(file.path), path: file.path, sessionId: session, source: "file" },
          (target) => readWorkspaceFile(client, target, file.path),
        ),
    [client, openFile, openPreview],
  );

  /** The latest file opener, for the media objects that outlive the render
   *  that made them. */
  const openFileRef = useRef(openFileIn);
  openFileRef.current = openFileIn;

  /**
   * The media each Session's previews read their images from, keyed by Session.
   *
   * The listing belongs to the Session that wrote the document, not the one in
   * the conversation column: the artifact list reaches every Session's output.
   * A media object keeps its identity until one of its files' fingerprints
   * changes, so a panel refresh or a tab change does not make `WorkspaceImage`
   * read the same bytes again and flash its loading state. `undefined` while
   * the listing has not been read, so the renderer keeps its alt text instead
   * of claiming a file is missing.
   */
  const workspaceMediaBySession = useMemo(() => {
    const bySession = new Map<string, WorkspaceMedia>();
    for (const [session, files] of Object.entries(mediaListings)) {
      const fingerprints = new Map<string, string>();
      const parts: string[] = [];
      for (const file of files) {
        const fingerprint = workspaceFileFingerprint(file);
        fingerprints.set(file.path, fingerprint);
        parts.push(`${file.path}\u0000${fingerprint}`);
      }
      const fingerprint = parts.join("\u0001");
      const cached = mediaCache.current.get(session);
      if (cached !== undefined && cached.client === client && cached.fingerprint === fingerprint) {
        bySession.set(session, cached.media);
        continue;
      }
      // A new client may carry a new bearer token. Its reads must not be served
      // from the old client's cache, even when the listing is unchanged.
      const clientChanged = cached !== undefined && cached.client !== client;
      let reads = mediaReads.current.get(session);
      if (reads === undefined || clientChanged) {
        reads = { bytes: 0, reads: new Map(), sizes: new Map() };
        mediaReads.current.set(session, reads);
      }
      const cache = reads;
      const media: WorkspaceMedia = {
        has: (path) => fingerprints.has(path),
        open: (path) => { void openFileRef.current(session, { path }); },
        read: (path) => {
          const key = `${path}\u0000${fingerprints.get(path) ?? ""}`;
          const hit = cache.reads.get(key);
          if (hit !== undefined) {
            // Touch: a read still in use is the last to be dropped.
            cache.reads.delete(key);
            cache.reads.set(key, hit);
            return hit;
          }
          const read = readWorkspaceFile(client, session, path, MAX_WORKSPACE_IMAGE_BYTES);
          cache.reads.set(key, read);
          void read.then(
            (document) => settleWorkspaceRead(cache, key, read, document.bytes.byteLength),
            () => settleWorkspaceRead(cache, key, read, undefined),
          );
          return read;
        },
      };
      mediaCache.current.set(session, { client, fingerprint, media });
      bySession.set(session, media);
    }
    return bySession;
  }, [client, mediaListings]);

  const workspaceMediaFor = useCallback((target?: string): WorkspaceMedia | undefined => {
    const session = target ?? sessionId;
    return session === undefined ? undefined : workspaceMediaBySession.get(session);
  }, [sessionId, workspaceMediaBySession]);

  /**
   * Open what one run did to a file: its lines before the run's first write
   * against its lines after the last.
   *
   * The tab is placed and read the way a document is, but the answer is a
   * comparison rather than bytes, so `openPreview`'s read does not fit. The
   * tab is keyed by the path and its diff marker, which keeps it apart from the
   * file's own tab: asking for the file after the comparison opens the file.
   */
  const openFileDiff = useCallback(
    async (runId: string, file: Pick<WorkspaceFile, "path">) => {
      const target = sessionRef.current;
      if (!target) return;
      const placed = placeDocument(tabs.tabs, tabs.activeTabId, {
        diff: true,
        label: `${TEXT.turnFiles.diffTab} · ${fileName(file.path)}`,
        path: file.path,
        runId,
        source: "file",
      });
      if (placed.reused) {
        setTabs(placed);
        return;
      }
      const openedId = placed.activeTabId;
      setTabs(placed);
      try {
        const diff = await readRunFileDiff(client, target, runId, file.path);
        settleTab(openedId, { diff, loading: false });
      } catch (reason) {
        settleTab(openedId, { error: errorMessage(reason), loading: false });
      }
    },
    [client, settleTab, tabs.activeTabId, tabs.tabs],
  );

  // A row is an artifact, not a version: it opens on the version it shows (the
  // newest), and the picker beside the document reaches the rest. The tab is
  // keyed by the artifact, so clicking the row again lands on the open tab
  // whichever version it has been switched to.
  const openArtifact = useCallback(
    (output: SessionArtifactOutput) =>
      openPreview(
        {
          artifactId: output.artifact.id,
          label: artifactName(output),
          path: output.version.sourcePath ?? "",
          // A final report carries the aliases its prose cites; the chip
          // renderer needs them, and every other version arrives without one.
          references: output.version.references,
          sessionId: output.version.sessionId || undefined,
          source: "artifact",
          versionId: output.version.id,
        },
        (target) => readArtifactVersion(client, target, output.version.id),
      ),
    [client, openPreview],
  );

  /**
   * Finish an artifact search hit: the panel lists a Session's artifacts after
   * `readSessionArtifacts` reads the Session the hit names, so the document
   * opens when its output turns up. The reader stays where they were — a hit
   * in another Session is read beside the open conversation, not by switching
   * to it.
   *
   * The wait is dropped as soon as the reader leaves the Session they clicked
   * from — opening a document they have already left would put it over the
   * wrong conversation. The hit's own Session is not the gate: that is the
   * Session whose list is still arriving.
   */
  useEffect(() => {
    const pending = pendingArtifact.current;
    if (pending === undefined) return;
    if (sessionId !== pendingArtifactSession.current) {
      pendingArtifact.current = undefined;
      pendingArtifactSession.current = undefined;
      return;
    }
    const hit = pendingArtifactHit(outputs, pending);
    if (hit === undefined) return;
    pendingArtifact.current = undefined;
    pendingArtifactSession.current = undefined;
    void openArtifact(hit);
  }, [artifactTicket, openArtifact, outputs, sessionId]);

  /**
   * Show another version of the artifact a tab already holds.
   *
   * The tab keeps its id and its place in the strip: a version is a property of
   * the open document, not something to open beside it. The tab is blanked to
   * its loading state first so the old text never sits under the new version's
   * name, and the read only lands if the tab is still on that version — a
   * second pick while the first is in flight wins.
   */
  const selectArtifactVersion = useCallback(
    async (tabId: string, output: SessionArtifactOutput) => {
      // The version is read through the Session that wrote it: the artifact may
      // have been open since another Session wrote it last.
      const target = output.version.sessionId || sessionRef.current;
      if (!target) return;
      const versionId = output.version.id;
      setTabs((current) => ({
        ...current,
        tabs: current.tabs.map((tab) =>
          tab.id === tabId && tab.artifactId === output.artifact.id
            ? {
                ...tab,
                content: undefined,
                dataUrl: undefined,
                error: undefined,
                loading: true,
                // A version may have been written elsewhere than the one before
                // it, and the preview picks its renderer from this path. The
                // citation map belongs to the version too: an older report's
                // chips must not open the newer report's nodes.
                path: output.version.sourcePath ?? "",
                references: output.version.references,
                sessionId: output.version.sessionId || undefined,
                versionId,
              }
            : tab),
      }));
      try {
        const document = await readArtifactVersion(client, target, versionId);
        const name = output.version.sourcePath === undefined || output.version.sourcePath === ""
          ? artifactName(output)
          : output.version.sourcePath;
        settleVersion(tabId, versionId, { ...documentPayload(document.bytes, name, document.mediaType), loading: false });
      } catch (reason) {
        settleVersion(tabId, versionId, { error: errorMessage(reason), loading: false });
      }
    },
    [client, settleVersion],
  );

  const selectPanelTab = useCallback((tabId: string) => {
    setTabs((current) => ({ ...current, activeTabId: tabId }));
  }, []);

  // Closing the last tab leaves a fresh home tab in state and reports that the
  // panel should collapse; re-opening it therefore starts from 新标签页 rather
  // than from whatever was closed.
  const closeTab = useCallback(
    (tabId: string): boolean => {
      const result = closeTabIn(tabs.tabs, tabs.activeTabId, tabId);
      setTabs({ activeTabId: result.activeTabId, tabs: result.tabs });
      return result.collapse;
    },
    [tabs.activeTabId, tabs.tabs],
  );

  const finishSetup = useCallback(() => {
    // Re-runs the bootstrap effect, which is also what loads the Project the
    // first-run wizard could not have seen yet.
    setAttempt((current) => current + 1);
  }, []);

  /** After the model form writes a provider or a profile, both halves of the
   *  catalog are stale: the composer reads `models`, the form reads `providers`. */
  const refreshCatalog = useCallback(() => refreshModels(), [refreshModels]);

  // ── data loading once the app is usable ──────────────────────────────────
  const usable = boot === "ready";
  useEffect(() => {
    if (!usable) return;
    void (async () => {
      try {
        // The inbox is where a launch with no Project begins. It is created
        // here rather than a Project invented for the user: a fresh install
        // now opens with no Projects at all, and 会话 is simply where the
        // first conversation lands.
        const inbox = await ensureInbox(client);
        inboxRef.current = inbox;
        setInboxProject(inbox);
        const listedProjects = await listProjects(client);
        setProjects(listedProjects);
        // A restart begins where the last conversation was. The remembered id is
        // only a candidate: a Project the list no longer holds (deleted, or a data
        // directory replaced under the same storage) falls back to the inbox, and
        // the dead value is dropped so it cannot fail the next start too.
        const remembered = readRememberedProject(modelStorage());
        const startProject = resolveRememberedProject(remembered, listedProjects, inbox.id);
        setActiveProjectId((current) => current ?? startProject);
        projectRef.current = projectRef.current ?? startProject;
        if (remembered !== undefined && remembered !== startProject) {
          writeRememberedProject(modelStorage(), undefined);
        }
        const listed = await refreshSessionLists();
        // An explicit 无项目 is a manual choice, so a Project Session must not
        // pull the landing page (and the stored value) back into its Project on
        // the next start. Resuming an inbox Session still works, and a real
        // remembered Project or an absent key keeps the normal resume. A pick
        // made while this boot was in flight wins over the stored value too.
        const resumeInboxOnly = remembered === inbox.id && projectRef.current === inbox.id;
        const resumable = resumeInboxOnly && listed !== undefined
          ? listed.filter((session) => session.projectId === inbox.id)
          : listed;
        // The sidebar now shows Sessions while the composer is still a draft
        // with none behind it. Sending from there would create a second
        // Session beside the one on screen, so the listing opens the most
        // recent one — the same Session a click on that row would open.
        resumeOnBoot({
          // The listing spans every Project, so the Session being resumed need
          // not belong to the one adopted above. Following it there keeps
          // 新增会话 and uploads in the Project the user is looking at.
          adoptProject: (projectId) => {
            setActiveProjectId(projectId);
            projectRef.current = projectId;
            // The resumed conversation is where the user last was, so the next
            // start may begin in its Project even when no Session is resumed then.
            writeRememberedProject(modelStorage(), projectId);
          },
          listed: resumable,
          open: sessionRef.current,
          opened: resumed,
          openSession: (id) => void openSession(id),
        });
      } catch (reason) {
        report(reason);
      }
    })();
  }, [client, openSession, refreshSessionLists, report, usable]);

  useEffect(() => {
    if (!usable) return;
    void refreshModels();
  }, [refreshModels, usable]);

  useEffect(() => {
    if (!usable) return;
    const refresh = () => {
      if (document.visibilityState === "visible" && !runningRef.current) void refreshModels(true);
    };
    const timer = window.setInterval(refresh, 5_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [refreshModels, usable]);

  // The upload ceiling is a quota setting, so it can only be read from the
  // service. A failure leaves it unknown rather than guessed, and uploading
  // still works — the check it enables is a convenience, not a permission.
  useEffect(() => {
    if (!usable) return;
    void getWorkspaceUploadLimit(client)
      .then((limit) => setUploadLimit(limit))
      .catch(() => setUploadLimit(undefined));
  }, [client, usable]);

  // Unmounting must not leave anything running that the user cannot stop; the
  // stream is dropped, and the backend's own cancel route is the only thing
  // that ends the work itself.
  useEffect(
    () => () => {
      clearTimeout(configurationRetryTimer.current);
      configurationRetryTimer.current = undefined;
      pendingConfigurationRefresh.current = undefined;
      followedConfigurationRuns.current.clear();
      configurationRefreshEpoch.current += 1;
      abortRef.current?.abort();
      // The queue-branch wires go with the window: the server would hold each
      // one open until its run ended, long past the mount that opened it.
      for (const controller of queueWiresRef.current) controller.abort();
      queueWiresRef.current.clear();
    },
    [client],
  );

  // What the sidebar lists: the raw listing keeps the drafts as well, because
  // 新建会话 reuses one and a draft is what a new Project opens on, but a
  // Session nobody has written in is not a row the reader asked for.
  const listedByProject = useMemo(() => {
    const listed: Record<string, Session[]> = {};
    // The column lists every active Session: the narrowings belong to the search
    // results, not to which Sessions exist. A draft nobody has written in is not
    // a row the reader asked for, which `withConversation` already settles.
    for (const [projectId, sessions] of Object.entries(sessionsByProject)) {
      listed[projectId] = withConversation(sessions);
    }
    return listed;
  }, [sessionsByProject]);

  /**
   * The route's answer with the one rule a search keeps: an archived Session is
   * not searchable — and neither are its artifacts — while an imported read-only
   * snapshot is, because 活跃 is archived versus live rather than writable versus
   * read-only. A hit whose Session this page never read is kept.
   */
  const searchResults = useMemo(
    () => (searchAnswer === undefined ? undefined : withoutArchivedHits(searchAnswer, archivedIds).answer),
    [archivedIds, searchAnswer],
  );

  // 会话 is the inbox's own list, not every Session in the workspace: the
  // user's Projects show their Sessions under their own fold.
  const recent = useMemo(
    () => (inboxProject === undefined ? [] : byRecency(listedByProject[inboxProject.id] ?? [])),
    [inboxProject, listedByProject],
  );

  // Which Project the open Session is in, or the inbox while none is open. The
  // name is derived rather than stored so a rename, a switch and a language
  // change all reach it without a second piece of state to keep in step. The
  // inbox is never shown under its stored name: it is a server label, and the
  // interface has its own word for it.
  const activeProject = activeProjectId === undefined
    ? inboxProject
    : (inboxProject?.id === activeProjectId ? inboxProject : undefined)
      ?? projects.find((project) => project.id === activeProjectId);
  const activeProjectName = activeProject === undefined
    ? undefined
    : activeProject.id === inboxProject?.id
      ? TEXT.sidebar.recent
      : activeProject.name;

  /** Open what a result names: a Session, a Project, or an artifact — and, for
   *  an artifact, the document itself once its Session's list arrives. */
  const openSearchResult = useCallback((result: WorkbenchSearchResult) => {
    setSearchQuery("");
    setSearchResults(undefined);
    // A new hit supersedes a wait the previous one left behind: the reader is
    // asking for this document, not the one they clicked before.
    pendingArtifact.current = undefined;
    pendingArtifactSession.current = undefined;
    if (result.kind === "project") {
      // `result.id` is `project:<id>`; the Project actions take the bare id the
      // rest of the API uses, which is why the hit carries `projectId`.
      selectProject(result.projectId);
      return;
    }
    if (result.sessionId === undefined) return;
    if (result.kind === "artifact") {
      // The id has to be the bare one — the route composes `artifact:<id>`, and
      // `pendingArtifactHit` compares it with `output.artifact.id`. A hit whose
      // output is already listed opens at once; any other waits for the read
      // below. That read is the hit Session's artifact list, not `openSession`:
      // the panel already lists every Session's output, so the hit opens
      // beside the conversation the reader is in rather than switching to it.
      const plan = artifactHitPlan(outputs, { id: result.id, sessionId: result.sessionId }, sessionId);
      if ("open" in plan) {
        void openArtifact(plan.open);
        return;
      }
      pendingArtifact.current = plan.pending;
      // The gate is the Session the reader clicked from: leaving it drops the
      // wait, while the hit's own Session is only where the list comes from.
      pendingArtifactSession.current = sessionId;
      setArtifactTicket((ticket) => ticket + 1);
      // A document already listed opens from `outputs` without another read.
      // Anything else may be newer than a cached complete list — a background
      // run can add it after that read — so that one read has to skip the
      // cache instead of trusting it.
      readSessionArtifacts(result.sessionId, {
        fresh: pendingArtifactHit(outputs, plan.pending) === undefined,
      });
      return;
    }
    void openSession(result.sessionId);
  }, [openArtifact, openSession, outputs, readSessionArtifacts, selectProject, sessionId]);


  const actions: WorkspaceActions = useMemo(
    () => ({
      clearAttachments,
      addContextReferences,
      removeContextReference,
      revealContextReference,
      cancelQueuedRun,
      recallQueuedMessage,
      reorderQueue,
      sendQueuedRunNow,
      closeTab,
      confirmAction,
      search,
      searchMore,
      searchMoreBusy,
      openSearchResult,
      createProject: createProjectAndOpen,
      openProjectFolder,
      reassignProjectFolder,
      projectWorkspaceStatus,
      deleteProject: (project) =>
        confirmAction({
          accept: TEXT.menu.delete,
          // The Project's own name, because the row is the only place the user
          // named it — unlike a Session, whose title the service may have
          // chosen from the first message.
          body: TEXT.errors.deleteProjectWarning(project.name),
          // No chip: it said 删除 above a button that already says 删除. An empty
          // eyebrow is the dialog's "plain decision" form.
          eyebrow: "",
          // #1775: one press used to take every Session, workspace and artifact
          // with it, and nothing in the dialog asked the reader to name it.
          requireTypedName: project.name,
          onAccept: async () => {
            if (!ownsClient(client)) return;
            try {
              await deleteProjectRequest(client, project.id);
            } catch (reason) {
              // A Project with a run still going is refused with a 409 saying
              // so; the toast carries that, and nothing is removed here.
              if (!ownsClient(client)) return;
              report(reason);
              return;
            }
            if (!ownsClient(client)) return;
            // The conversation on screen was inside the Project that just went
            // away. It cannot stay: its Session no longer exists, and the next
            // send has to land in the inbox rather than in a Project that is
            // gone.
            // Its Sessions went with it, and under a filter the listing cannot
            // name them; the cached outputs can.
            for (const session of sessionsByProjectRef.current[project.id] ?? []) removeDraft(session.id);
            forgetProjectArtifacts(project.id);
            if (projectRef.current === project.id) {
              projectRef.current = inboxRef.current?.id;
              setActiveProjectId(inboxRef.current?.id);
              // The Project is gone; the next start must not look for it again.
              writeRememberedProject(modelStorage(), inboxRef.current?.id);
              startDraft();
            }
            await refreshSessionLists();
          },
          title: project.name,
        }),
      // No confirmation dialog: archiving is not destruction. The Session moves
      // to 设置 → 会话管理, is read-only there, and comes back with 恢复, so a
      // dialog would only slow down an action two clicks can undo. A run still
      // going is the server's 409, reported verbatim by `mutate`.
      archiveSession: (session) =>
        mutate({
          id: session.id,
          operation: async () => {
            const updated = await archiveSessionRequest(client, session.id);
            if (!ownsClient(client)) return updated;
            adoptSessionReply(updated);
            // A read-only Session cannot use a draft, and the row is leaving the
            // active column with it.
            removeDraft(updated.id);
            // The sidebar holds active Sessions only, so archiving the open one
            // closes the conversation. The archive did that, not a filter.
            if (sessionRef.current === updated.id) startDraft();
            return updated;
          },
        }),
      restoreSession: (session) =>
        mutate({
          id: session.id,
          operation: async () => {
            const updated = await restoreSessionRequest(client, session.id);
            if (!ownsClient(client)) return updated;
            adoptSessionReply(updated);
            return updated;
          },
        }),
      moveSession: (session, projectId) =>
        mutate({
          id: session.id,
          operation: async () => {
            const updated = await moveSessionRequest(client, session.id, projectId);
            adoptSessionReply(updated);
            if (sessionRef.current === updated.id) {
              projectRef.current = updated.projectId;
              setActiveProjectId(updated.projectId);
              writeRememberedProject(modelStorage(), updated.projectId);
            }
          },
          after: () => {
            if (sessionRef.current === session.id) void refreshPanel(session.id);
          },
        }),
      deleteSession: (session, onSettled) =>
        confirmAction({
          accept: TEXT.menu.delete,
          // The name the user is looking at, not the one the service stored:
          // an unnamed Session is filed under an English sentinel, and the
          // dialog asking to delete it is interface text.
          body: TEXT.errors.deleteWarning(sessionTitle(session.title)),
          // No chip, for the same reason as the Project: the button says it.
          eyebrow: "",
          onAccept: () =>
            mutate({
              dropIfCurrent: true,
              forgetArtifacts: true,
              forgetDraft: true,
              id: session.id,
              operation: () => deleteSession(client, session.id),
              ...(onSettled ? { after: onSettled } : {}),
            }),
          title: sessionTitle(session.title),
        }),
      decidePermission,
      dismissConfirm,
      dismissToast,
      finishSetup,
      newSession,
      openArtifact,
      openFile,
      openFileDiff,
      openSession,
      refreshOpenSession,
      workspaceMediaFor,
      publishWorkspaceArtifact,
      renameProject: async (project, name) => {
        try {
          const updated = await renameProjectRequest(client, project.id, name);
          // The server's answer, not the typed name: it trims, and it is the
          // one that refused a duplicate.
          setProjects((current) => current.map((item) => (item.id === updated.id ? updated : item)));
        } catch (reason) {
          report(reason);
        }
      },
      renameSession: (session, title) =>
        mutate({
          id: session.id,
          operation: async () => {
            const updated = await updateSession(client, session.id, { title });
            if (!ownsClient(client)) return updated;
            // The reply is the only news the open Session gets when no run is
            // streaming. The bar prints its title, so without this the row says
            // the new name while the bar keeps the old one until the Session is
            // reopened. The cache takes it too — it is what paints the Session
            // on the way back to it — or leaving and returning would show the
            // name it had before the rename until the read lands.
            setDetail((current) => {
              if (current?.id !== updated.id) return current;
              const next = { ...current, ...updated };
              rememberBounded(detailsBySession.current, next.id, next);
              return next;
            });
          },
        }),
      refreshCatalog,
      applyQuotaSettings: (settings) => setUploadLimit(settings.uploadMaxFileBytes),
      refreshConfiguration,
      refreshSessions: async (verify) => {
        const visible = await refreshSessionLists();
        await verify?.(visible);
      },
      removeAttachment,
      reviewCheckpoint,
      runReview,
      retryAttachment,
      retryBoot,
      selectArtifactVersion,
      selectModel,
      selectPanelTab,
      selectProject,
      selectSpecialist,
      send,
      copyWritesBlocked: writesBlocked,
      setApprovalMode,
      setAutomaticReview,
      setDefaultModel,
      setReviewLevel,
      startDraft,
      stop,
      stopReview,
      toast,
      uploadFiles,
    }),
    [
      addContextReferences,
      removeContextReference,
      revealContextReference,
      cancelQueuedRun,
      recallQueuedMessage,
      reorderQueue,
      sendQueuedRunNow,
      clearAttachments,
      closeTab,
      confirmAction,
      createProjectAndOpen,
      openProjectFolder,
      reassignProjectFolder,
      projectWorkspaceStatus,
      decidePermission,
      dismissConfirm,
      dismissToast,
      finishSetup,
      mutate,
      newSession,
      openArtifact,
      openFile,
      openFileDiff,
      openSession,
      workspaceMediaFor,
      publishWorkspaceArtifact,
      refreshCatalog,
      refreshConfiguration,
      refreshPanel,
      refreshSessionLists,
      removeAttachment,
      report,
      reviewCheckpoint,
      runReview,
      retryAttachment,
      retryBoot,
      // The search handlers read their own state; without these the object
      // the view holds keeps the closure from the render that built it, and
      // 加载更多 returns at its first guard (F1 on #1729).
      search,
      searchMore,
      searchMoreBusy,
      selectArtifactVersion,
      selectModel,
      selectPanelTab,
      selectProject,
      selectSpecialist,
      send,
      setApprovalMode,
      setAutomaticReview,
      setDefaultModel,
      setReviewLevel,
      startDraft,
      stop,
      stopReview,
      toast,
      uploadFiles,
    ],
  );

  const state: WorkspaceState = {
    activeProject,
    activeProjectId,
    activeProjectName,
    attachments,
    contextReferences,
    connection,
    confirm,
    hyperbot,
    defaultModelId,
    defaultApprovalMode,
    detail,
    draftEpoch,
    inboxProject,
    loadingSession,
    copyWriteBlocked,
    models,
    artifactsLoading,
    outputs,
    executionRuns,
    panelFiles,
    pendingDeliveries,
    pendingMessage,
    presets,
    projects,
    providers,
    queuedRuns,
    runRecords,
    recent,
    replays,
    reviews,
    reviewerEnabled,
    reviewerSettings,
    reviewerTasks,
    run,
    running,
    selectedModelId,
    searchQuery,
    searchResults,
    searchError,
    sessionId,
    sessionsByProject: listedByProject,
    sessionRuns,
    tabs,
    toasts,
    uploadLimit,
    uploading,
  };

  return { actions, boot, state };
}
