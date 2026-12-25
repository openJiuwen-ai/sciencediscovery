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

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
} from "react";
import { appendEvolveDirection, isEvidenceSessionReadOnly, isEvolveRunLive, type ClientTurnOrigin, type EvolveAlgorithm, type EvolveDirectionInput } from "@sciencediscovery/schema";

import { ApiClient, ApiRequestError } from "./api/client.js";
import { TOKEN_STORAGE_KEY } from "./state/storage.js";
import { AccountApiError, accountsConfigured, revokeAccountSession } from "./auth/account.js";
import { ensureCreditsModel, isCreditsProvider } from "./auth/credits-model.js";
import { requiresLocalToken } from "./auth/gate.js";
import { clearSession, parseSession, readSession, saveSession, SESSION_STORAGE_KEY, startSessionRefreshLoop, type UserSession } from "./auth/session.js";
import { CopyOwners, sameCopyAccount, type CopyIdentity } from "./app/copy-owner.js";
import { ensureFreshAccountSession, subscribeSessionWake } from "./auth/session-refresh.js";
import { sendWithFreshSession } from "./auth/run-session.js";
import { LoginPage, hasAuthCallback, settleAuthCallback, settleAuthTicket } from "./views/LoginPage.js";
import { AccountPage, SignedOutAccount } from "./views/AccountPage.js";
import { AutomationPage } from "./views/AutomationPage.js";
import { useScheduleCards } from "./views/ScheduleTaskCards.js";
import type { ScheduleTask } from "./api/schedules.js";
import { cancelRun, createSession, ensureInbox, getSubagent } from "./api/sessions.js";
import { controlIdeaResearch } from "./api/idea-tree.js";
import { listSpecialists } from "./api/settings.js";
import { newSessionRequest } from "./app/approval-mode-preference.js";
import type {
  ComposerReference,
  PermissionDecision,
  PermissionRequest,
  Session,
  SessionArtifactOutput,
  Subagent,
  SubagentStep,
  Specialist,
  WorkbenchSearchResult,
} from "./api/types.js";
import { CATALOG_FAILURES_BEFORE_STALE, createCatalogPoll } from "./app/catalog-poll.js";
import { resumeGitSkillImport } from "./app/git-skill-import-job.js";
import type { GuideStep } from "./app/guide.js";
import { isLandingPage, landingKey, showsSessionHeader } from "./app/landing.js";
import { effectiveThinking } from "./app/model-thinking.js";
import { isEmptyDraft, readDraft, writeDraft, type ComposerDraft } from "./app/draft-store.js";
import { canExportSession } from "./app/session-export.js";
import { sessionTitle } from "./app/session-title.js";
import { saveTrajectoryExport } from "./app/trajectory-export.js";
import { exportShellBridge } from "./app/export-bridge.js";
import { openTrajectoryExport } from "./api/trajectory.js";
import { retryBlockedReason } from "./app/send-gate.js";
import { listedSession, openSessionRecord, sessionReadOnly, writableAction } from "./app/session-read-only.js";
import { useIdeaResearches } from "./app/use-idea-researches.js";
import { useBackgroundTasks } from "./app/use-background-tasks.js";
import { useJiuwenReadiness, jwReadyFromBridge, reportUiPainted, wizardIntroHandled } from "./app/shell-bridge.js";
import type { ToolDetail } from "./app/tool-io.js";
import { followSubagent } from "./app/follow-subagent.js";
import { useFileDrop } from "./app/use-file-drop.js";
import { startUpload, uploadBlocked } from "./app/upload.js";
import { useLanguage } from "./app/use-language.js";
import { panelIsCompact } from "./app/panel-compact.js";
import { PANEL_COMPACT_WIDTH, panelCanShow, panelStandsOpen } from "./app/panel-width.js";
import { usePanelWidth } from "./app/use-panel-width.js";
import { useSidebarWidth } from "./app/use-sidebar-width.js";
import { useWorkspace } from "./app/use-workspace.js";
import { useWorkspaceClient } from "./app/use-workspace-client.js";
import { useConfigurationRequests } from "./app/use-configuration-requests.js";
import { formatByteLimit } from "./app/upload.js";
import {
  composeEvolveMessage,
  designHasSearch,
  evolveCommandAlgorithm,
  evolveCommandCheckpointMode,
  evolveCommandGoal,
  evolveDraftTask,
  isEvolveSkill,
  latestEvolveCheckpointMode,
  splitEvolveCommand,
} from "./evolve/command.js";
import { designAnchor, useAutoContinue } from "./evolve/use-auto-continue.js";
import { composeIdeaMessage, IDEA_TREE_TEAM_COMMAND, ideaCommandOf, ideaTaskOf, isIdeaTreeCommand } from "./idea/command.js";
import { stepAwaitingIdea } from "./idea/awaiting.js";
import { taskTabKept } from "./idea/task-tab.js";
import { useEvolve } from "./evolve/use-evolve.js";
import { allSubagents } from "./run-stream/model.js";
import { mergedSubagentSteps } from "./run-stream/subagent.js";
import {
  GUIDE_STORAGE_KEY,
  RIGHT_PANEL_STORAGE_KEY,
  SIDEBAR_STORAGE_KEY,
  readStoredFlag,
  readStoredFlagOnByDefault,
  writeStoredFlag,
} from "./state/storage.js";
import { applyDocumentLanguage, TEXT } from "./text.js";
import { inheritedApprovalMode, rememberApprovalMode } from "./app/approval-mode-preference.js";
import { FeedbackDialog } from "./feedback/FeedbackDialog.js";
import { ArtifactDialog } from "./views/ArtifactDialog.js";
import { CheckpointRefusedProvider, CheckpointReplyProvider, type CheckpointReply } from "./views/CheckpointCard.js";
import { Composer, type SeededCommand } from "./views/Composer.js";
import { ConfirmDialog } from "./views/ConfirmDialog.js";
import { Conversation } from "./views/Conversation.js";
import { QueueCard } from "./views/QueueCard.js";
import { draftEvolveDirection, retryEvolveRun, startOfflineCdr } from "./api/evolve.js";
import { EvolveCreateDialog } from "./views/evolve/EvolveCreateDialog.js";
import { IdeaTreeOverrideDialog } from "./views/idea/IdeaTreeOverrideDialog.js";
import { defersIdeaSend } from "./idea/send-gate.js";
import { EvolveDetail } from "./views/evolve/EvolveDetail.js";
import { EvolveStallNotice } from "./views/EvolveStallNotice.js";
import { EvolveRuns } from "./views/evolve/EvolveRuns.js";
import { Guide } from "./views/Guide.js";
import { Landing } from "./views/Landing.js";
import { MemoryCardDialog } from "./views/MemoryCardDialog.js";
import { OfflineScreen } from "./views/OfflineScreen.js";
import { HyperbotSetupScreen } from "./views/HyperbotSetupScreen.js";
import { Rail } from "./views/Rail.js";
import { LandingHeaderToggle, SessionBar } from "./views/SessionBar.js";
import { Trajectory } from "./views/Trajectory.js";
import { EvolveMemoryCard } from "./views/evolve/EvolveMemoryCard.js";
import { IdeaResearchCards } from "./views/idea/IdeaResearchCard.js";
import { IdeaResearchPanel } from "./views/idea/IdeaResearchPanel.js";
import { LegacyIdeaCard, LegacyIdeaTreePanel, useLegacyIdeaTree } from "./views/idea/LegacyIdeaTree.js";
import { ResearchPackage, type PackageRequest } from "./views/ResearchPackage.js";
import { SetupWizard } from "./views/SetupWizard.js";
import {
  SystemSettingsDialog,
  type SettingsGroup,
} from "./views/SystemSettingsDialog.js";
import { Sidebar } from "./views/Sidebar.js";
import { Toasts } from "./views/Toasts.js";
import { ArchivedSessionBanner } from "./views/ArchivedSessionBanner.js";
import { WorkspacePanel, type PanelGroup } from "./views/WorkspacePanel.js";
import type { TurnArtifact } from "./app/turn-artifacts.js";

interface Props {
  /** Read once in `main.tsx`, before the tree mounts. */
  initialToken: string;
}

export function App({ initialToken }: Props) {
  const [packageRequest, setPackageRequest] = useState<PackageRequest>();
  const [accountSession, setAccountSession] = useState<UserSession | undefined>(() => readSession());
  /** The HUAWEI callback is consumed on mount, before `replaceState` strips the
   *  fragment: a workspace that already holds a local token would otherwise
   *  skip the sign-in page and never exchange the ticket. It is released once
   *  an account exists, so a later sign-out stays in the workspace. */
  const [settlingAuth, setSettlingAuth] = useState(() => hasAuthCallback(window.location.hash));
  /** Set when the server answered 401, so the gate can say "this one was
   *  refused" instead of the generic "we have no credential". */
  const [rejected, setRejected] = useState(false);
  /** 设置 opens over the task surface and holds which pane it last showed, so
   *  reopening lands where the user left off. */
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** A sign-in started from the account panel comes back to it rather than to
   *  the way-in page. The panel's return address carries `?account=1`, which is
   *  read once here: the ticket exchange strips the address back to the page. */
  const returnToAccount = useRef(new URLSearchParams(window.location.search).has("account"));
  /** Opens on the panel for that return, so the workspace behind it is never
   *  replaced by the sign-in page while the ticket is being exchanged. */
  const [accountOpen, setAccountOpen] = useState(() => returnToAccount.current);
  const [automationTask, setAutomationTask] = useState<ScheduleTask>();
  const [scheduleActive, setScheduleActive] = useState(false);
  const [settingsGroup, setSettingsGroup] = useState<SettingsGroup>("general");
  /** Set once when the unknown-event card asks About to run its update check. */
  const [aboutUpdateCheckPending, setAboutUpdateCheckPending] = useState(false);
  /** Bumped whenever 设置 is opened from outside, so the rail's own 设置 entry
   *  restores a folded directory the way 会话 restores the folded session
   *  column (#2188). */
  const [settingsDirectoryEpoch, setSettingsDirectoryEpoch] = useState(0);
  // 恢复 an archived Session is one request; the flag is what keeps a second
  // press off it while that request is out (#1686).
  const [restoringArchived, setRestoringArchived] = useState(false);
  /** Bumped when 设置 closes after showing 技能. The composer's `/` palette reads
   *  the skill catalog once, so a skill installed or edited behind that surface
   *  would otherwise stay missing from — or stale in — the palette until the
   *  window reloads. Another page's close does not re-read it. */
  const [skillsEpoch, setSkillsEpoch] = useState(0);
  const skillsVisited = useRef(false);
  /** The same signal for 专家: a role disabled, renamed or edited in 设置 must
   *  reach the composer's 会话设置 row without a window reload, because that row
   *  is what says whether the open Session's binding is usable. */
  const [specialistsEpoch, setSpecialistsEpoch] = useState(0);
  const specialistsVisited = useRef(false);
  /** The citation whose memory card is open. It is a dialog over whichever
   *  document cites it, not a surface: closing it leaves the reader exactly
   *  where the chip was pressed. */
  const [memoryReference, setMemoryReference] = useState<{
    reference: ComposerReference;
    sessionId?: string;
  } | undefined>();
  /** The artifact whose preview dialog is open. An artifact citation opens the
   *  document itself in the middle of the window, as the previous client did, so
   *  the reader never leaves the report they were reading. */
  const [artifactReference, setArtifactReference] = useState<{
    reference: ComposerReference;
    sessionId?: string;
  } | undefined>();
  /** The artifact a 上游文件 link in the open dialog put in the panel. While the
   *  panel is still showing it, the dialog moves out of the panel's way instead
   *  of covering it. It clears when the dialog closes: the link is a reading aid
   *  for the document on screen, not a lasting mode of the panel. */
  const [linkedArtifactId, setLinkedArtifactId] = useState<string | undefined>();
  /** The task sidebar folds away; the conversation's does too when the panel
   *  needs the room. */
  // The permission mode new conversations inherit: the reader's last choice, stored so
  // it survives a restart, and never applied to a session that already exists (#1204).
  const [lastApprovalMode, setLastApprovalMode] = useState(inheritedApprovalMode());
  const [sidebarOpen, setSidebarOpen] = useState(() =>
    readStoredFlagOnByDefault(localStorage, SIDEBAR_STORAGE_KEY),
  );
  const [workspaceOpen, setWorkspaceOpen] = useState(() =>
    readStoredFlag(localStorage, RIGHT_PANEL_STORAGE_KEY),
  );
  /** Which of the panel's groups is showing. Opening an artifact or a file from
   *  elsewhere in the app lands on the group that lists it; a panel that is
   *  simply being opened lands on 产物, which is what a run produces. */
  const [panelGroup, setPanelGroup] = useState<PanelGroup>("artifacts");
  /** Latest values for the turn strip's stable callback — see
   *  `previewTurnArtifact`. Assigned during render, the way `use-workspace`
   *  keeps its own `tabsRef`. */
  const openArtifactInPanelRef = useRef<(output: SessionArtifactOutput) => void>(() => {});
  /** The same for a turn's file list — see `openWorkspaceFile`. */
  const openWorkspaceFileRef = useRef<(path: string) => void>(() => {});
  /** The same for a turn's file change — see `openWorkspaceFileDiff`. */
  const openWorkspaceFileDiffRef = useRef<(runId: string, path: string) => void>(() => {});
  const outputsRef = useRef<readonly SessionArtifactOutput[]>([]);
  /** The subagent whose execution the panel is showing, if any. It is a
   *  mode of the panel rather than a fourth tab: the transcript's line opens
   *  it, and the panel's own back arrow closes it. */
  const [openSubagentId, setOpenSubagentId] = useState<string | undefined>();
  /** Which view fills the session area. The trajectory board reads the
   *  Session it was opened for, so switching Sessions returns to the chat. */
  const [sessionView, setSessionView] = useState<"conversation" | "trajectory">("conversation");
  const [permissionHost, setPermissionHost] = useState<HTMLDivElement | null>(null);
  /** One input or result block of a tool call, shown in the panel. Like the
   *  subagent, it is a mode of the panel rather than a tab, and the two are
   *  mutually exclusive: one panel can only show one record. */
  const [openTool, setOpenTool] = useState<ToolDetail | undefined>();

  // The language lives in a module store rather than in state, because
  // `TEXT` is read from components the tree passes no props to. Reading it
  // here is what turns a switch in 设置 › 通用 into a re-render of the whole
  // app; `TEXT` itself then resolves against the new dictionary.
  const language = useLanguage();
  useEffect(applyDocumentLanguage, [language]);

  // Credential lifetime and account lifetime differ. Rotate this partition
  // independently of the ApiClient, including when both owners are unavailable.
  const [copyOwners] = useState(() => new CopyOwners());
  const [copyIdentity, setCopyIdentity] = useState<CopyIdentity>({ owner: undefined, generation: 0 });
  const initialCopyMode = useRef<"account" | "local" | undefined>(
    !initialToken || settlingAuth ? undefined : accountSession ? "account" : "local",
  );
  // A delayed setup callback belongs to one sign-in attempt. A newer
  // choice must also invalidate the callback on its temporary API client.
  const signInVersion = useRef(0);
  const onClientRejected = useCallback(() => {
    signInVersion.current++;
    setCopyIdentity(copyOwners.rotate());
    setRejected(true);
    try {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    } catch {
      // A credential we could not clear is still one we do not use.
    }
  }, [copyOwners]);
  // The latest account, read by callbacks that must not change identity when
  // the account page updates the record (a new callback would restart its load).
  const accountSessionRef = useRef(accountSession);
  accountSessionRef.current = accountSession;
  useLayoutEffect(() => {
    let reload = false;
    try {
      const navigation = window.performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      reload = navigation?.type === "reload" && window.opener == null;
    } catch { /* Without navigation evidence start a new tab owner. */ }
    setCopyIdentity(copyOwners.start(initialCopyMode.current, reload));
    const check = () => setCopyIdentity(copyOwners.check());
    const onStorage = (event: StorageEvent) => {
      if (event.key === SESSION_STORAGE_KEY) {
        // A refresh or profile rename can also change the account storage.
        // Compare the already-delivered principals only, never persist them.
        const active = accountSessionRef.current;
        if (sameCopyAccount(active, parseSession(event.oldValue)) && sameCopyAccount(active, parseSession(event.newValue))) {
          check();
          return;
        }
      } else if (event.key !== null && event.key !== TOKEN_STORAGE_KEY) {
        const next = copyOwners.changed(event.key);
        if (next) setCopyIdentity(next);
        return;
      }
      signInVersion.current++;
      setCopyIdentity(copyOwners.detach());
    };
    const onHide = (event: PageTransitionEvent) => {
      if (!event.persisted) copyOwners.leave();
    };
    window.addEventListener("pagehide", onHide);
    window.addEventListener("pageshow", check);
    window.addEventListener("focus", check);
    window.addEventListener("storage", onStorage);
    return () => {
      signInVersion.current++;
      window.removeEventListener("pagehide", onHide);
      window.removeEventListener("pageshow", check);
      window.removeEventListener("focus", check);
      window.removeEventListener("storage", onStorage);
    };
  }, [copyOwners]);
  const adoptSession = useCallback((next: UserSession) => {
    if (!sameCopyAccount(accountSessionRef.current, next)) {
      signInVersion.current++;
      setCopyIdentity(copyOwners.rotate("account"));
    }
    setAccountSession(next);
  }, [copyOwners]);
  // The page reads the account back after every change, so the record it hands
  // over is written through to storage as well: a rename must survive a reload.
  const updateAccountSession = useCallback((next: UserSession) => {
    adoptSession(next);
    saveSession(next);
  }, [adoptSession]);

  // The client is rebuilt with the token, because every request carries it. A
  // token change is rare enough that re-creating it is cheaper than threading
  // a mutable header through every call site.
  const { client, onAuthRejected, setToken, token } = useWorkspaceClient(initialToken, onClientRejected);
  const { actions, boot, state } = useWorkspace(client, onAuthRejected);
  const scheduleCards = useScheduleCards(client, state.sessionId, state.detail?.messages ?? [], {
    detailReady: state.detail !== undefined && !state.loadingSession,
    turnActive: state.running,
    onScheduleActive: setScheduleActive,
  });
  useEffect(() => {
    if (!scheduleActive || state.sessionId === undefined) return undefined;
    const timer = setInterval(() => { void actions.refreshOpenSession(); }, 3_000);
    return () => clearInterval(timer);
  }, [actions.refreshOpenSession, scheduleActive, state.sessionId]);
  // An import or export request belongs to one workspace visit. The dialog
  // unmounts on sign-out or reload while App itself can survive both transitions.
  // Clear during render so the next client never mounts with the previous request.
  const importVisit = useRef<object | undefined>(undefined);
  const packageVisit = useRef({ client, boot });
  if (packageVisit.current.client !== client || packageVisit.current.boot !== boot) {
    packageVisit.current = { client, boot };
    if (packageRequest?.kind === "import" || packageRequest?.kind === "export") setPackageRequest(undefined);
  }
  useLayoutEffect(() => {
    importVisit.current = {};
    setPackageRequest(current => current?.kind === "import" || current?.kind === "export" ? undefined : current);
    return () => { importVisit.current = undefined; };
  }, [client, boot]);
  useEffect(() => {
    setSessionView("conversation");
  }, [state.sessionId]);
  // A Git Skill import keeps running in the API across a reload, but switching
  // its new packages on is the client's work. Pick the job back up once the
  // backend has answered, before the reader opens 设置 again; an extra request
  // during the auth checks could turn a stale id into a 401 for the whole app.
  useEffect(() => {
    if (boot !== "ready" && boot !== "setup") return;
    void resumeGitSkillImport(client);
  }, [boot, client]);
  // Signing out drops the account, not the machine's credential: a workspace
  // running on a custom model keeps working, and the user surface turns into a
  // signed-out page with the one way back in. It is a decision with a visible
  // cost — the credit model stops answering until the next sign-in — so the
  // button asks before it acts.
  const signOut = useCallback(() => {
    actions.confirmAction({
      accept: TEXT.account.signOut,
      body: TEXT.account.signOutBody,
      eyebrow: "",
      onAccept: () => {
        const current = accountSessionRef.current;
        signInVersion.current++;
        setCopyIdentity(copyOwners.rotate("local"));
        if (current) void revokeAccountSession(current.accessToken).catch(() => undefined);
        clearSession();
        setAccountSession(undefined);
        setAccountOpen(true);
      },
      title: TEXT.account.signOutTitle,
      warning: true,
    });
  }, [actions, copyOwners]);
  const creditsModelToken = useRef<string | undefined>(undefined);
  /** Provider syncs run one at a time. Deduping by token alone would let a
   *  rotation start a second update while the first is still in flight, and
   *  the older request could finish last, leaving the provider with the token
   *  the run no longer holds. */
  const creditsSync = useRef<{ token: string; promise: Promise<void> } | undefined>(undefined);
  const syncCreditsModel = useCallback((session: UserSession): Promise<void> => {
    const token = session.accessToken;
    if (creditsSync.current?.token === token) return creditsSync.current.promise;
    const previous = creditsSync.current?.promise ?? Promise.resolve();
    const entry = { token, promise: Promise.resolve() };
    const promise = previous
      .catch(() => undefined)
      .then(() => ensureCreditsModel(client, session))
      .then((models) => {
        creditsModelToken.current = token;
        if (models) void actions.refreshCatalog();
      })
      .catch(() => {
        // Leave the token unset so the next send or effect retries the sync.
        if (creditsSync.current === entry) creditsSync.current = undefined;
      });
    entry.promise = promise;
    creditsSync.current = entry;
    return promise;
  }, [client, actions]);

  useEffect(() => {
    if (!accountSession || boot !== "ready") return;
    // A build with no account-service base cannot reach the credits gateway:
    // `ensureCreditsModel` would fetch `/v1/models` from the local API and get
    // the SPA's index.html. Skip it instead of failing invisibly.
    if (!accountsConfigured()) return;
    if (creditsModelToken.current === accountSession.accessToken) return;
    void syncCreditsModel(accountSession);
  }, [accountSession, actions, boot, client, syncCreditsModel]);
  // The account session is what the composer's balance and the sidebar's user
  // card read. The local service token alone is not an account: it is only the
  // credential that lets the shell reach this machine.
  // A suspended window does not run the refresh timer, so the first request
  // after sleep can carry a token that expired while the machine was idle: the
  // wake signals below put the loop on its wake-up path (short account
  // timeout, quick retries) instead of waiting for a timer that may not fire
  // late on every platform.
  useEffect(() => {
    if (!accountSession) return;
    const loop = startSessionRefreshLoop({
      session: accountSession,
      ensureFresh: ensureFreshAccountSession,
      onSession: adoptSession,
      onDenied: () => {
        signInVersion.current++;
        setCopyIdentity(copyOwners.rotate());
        clearSession();
        setAccountSession(undefined);
        setToken("");
      },
    });
    if (!accountsConfigured()) return loop.stop;
    const onVisibility = () => {
      if (document.visibilityState === "visible") loop.wake();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      // Restored from the back/forward cache (or a suspended page): the timer
      // did not run, so renew before the first request.
      if (event.persisted) loop.wake();
    };
    // The shell's powerMonitor sees a real system resume / unlock even when the
    // window stayed visible, where the events below do not fire.
    const unsubscribeWake = subscribeSessionWake(loop.wake);
    window.addEventListener("focus", loop.wake);
    window.addEventListener("online", loop.wake);
    window.addEventListener("pageshow", onPageShow);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      unsubscribeWake?.();
      window.removeEventListener("focus", loop.wake);
      window.removeEventListener("online", loop.wake);
      window.removeEventListener("pageshow", onPageShow);
      document.removeEventListener("visibilitychange", onVisibility);
      loop.stop();
    };
  }, [accountSession, adoptSession, copyOwners]);

  // The task column is the first column of the shell's flex row, and its width
  // is a user preference. The panel's ceiling depends on how wide it currently
  // renders: both are columns in the same row (#1634).
  const sidebar = useSidebarWidth(workspaceOpen);
  const resize = usePanelWidth(sidebarOpen, sidebar.width);

  /** The runtime and the open Session's searches. The transcript's run cards
   *  read `runs` directly, which is why the hook exists at this level rather
   *  than inside the panel: the searches must stay reachable while the panel is
   *  closed. */
  const evolve = useEvolve(client, state.sessionId);
  /** The sidecar's readiness is the existing startup signal: when it turns
   *  ready, an Idea Tree surface that hit the startup 503 re-reads instead of
   *  leaving its notice latched. */
  const evolveReady = evolve.status.state === "ready";
  /** The session's Idea Tree researches. Read at this level for the same reason
   *  as the searches: a card stays reachable while the task panel is closed. */
  const idea = useIdeaResearches(client, state.sessionId, evolveReady);
  /** Sessions written before the research API still carry a legacy tree; it is
   *  only asked for when the session has no research to describe it. */
  const legacy = useLegacyIdeaTree(client, state.sessionId, idea.views.length === 0 && !idea.unavailable, evolveReady);
  /** The active session's background tasks, polled while the window is
   *  visible for the header entry and its popover. */
  const background = useBackgroundTasks(client, state.sessionId);
  /** The sidebar's per-session background summary comes from the session list.
   *  A change in the open session's counts is the moment to re-read it, so the
   *  active row does not lag behind the poll. */
  const backgroundSignature = `${background.counts.active}:${background.counts.blocked}:${background.counts.paused}`;
  const lastBackgroundSignature = useRef<{ sessionId?: string; signature: string } | undefined>(undefined);
  useEffect(() => {
    const last = lastBackgroundSignature.current;
    if (last === undefined || last.sessionId !== state.sessionId) {
      lastBackgroundSignature.current = { sessionId: state.sessionId, signature: backgroundSignature };
      return;
    }
    if (last.signature === backgroundSignature) return;
    lastBackgroundSignature.current = { sessionId: state.sessionId, signature: backgroundSignature };
    void actions.refreshSessions();
  }, [actions, backgroundSignature, state.sessionId]);
  /** Which research the task panel shows, by id. */
  const [ideaResearchId, setIdeaResearchId] = useState<string>();
  /** True from the moment `/idea-tree <task>` is sent until the research it
   *  starts shows up in the list. The command is a message the agent acts on —
   *  it is not intercepted — so the only way to open the panel at the start
   *  rather than at the next unrelated refresh is to know that one is expected. */
  const [awaitingIdea, setAwaitingIdea] = useState(false);
  /** The legacy tree, open in the 任务 tab. It has no research and no stream, so
   *  it is selected separately from `ideaResearchId`. */
  const [legacyOpen, setLegacyOpen] = useState(false);
  const refreshEvolve = evolve.refresh;
  /** Which search the panel is showing, by id. Storing the id rather than the
   *  record keeps the panel reading the same list the run cards do, so a status
   *  that moves while the panel is open changes both at once. */
  const [evolveRunId, setEvolveRunId] = useState<string>();
  /** Set the moment a design command leaves the composer, and cleared when the
   *  new run opens or the reader moves on. Only a run this window started opens
   *  任务 by itself: a reload or a session switch leaves the panel where it was,
   *  because the search is not news to the person who just came back to it. */
  const [awaitingRun, setAwaitingRun] = useState(false);
  /** The ids the list already held, so "new" means new and not merely "the
   *  first list a slow poll happened to return". */
  const seenRunIds = useRef<Set<string>>(new Set());
  /** The same for the session's researches, kept apart from the runs: an Idea
   *  Tree research is created by the agent, so it can only be recognised after
   *  the fact. `awaitingIdeaFrom` records how many list reads had finished when
   *  the command left, which is what makes the first read after it a baseline
   *  rather than news — a read that started earlier can still land later. */
  const awaitingIdeaFrom = useRef<{ loads: number; baseline?: ReadonlySet<string> } | undefined>(undefined);
  /** The instant the command was sent; a run older than it was already there. */
  const awaitingSince = useRef(0);
  /** The create dialog, open with a typed goal when the command was diverted
   *  here because the runtime is not ready. */
  const [evolveCreate, setEvolveCreate] = useState<{
    algorithm?: EvolveAlgorithm;
    checkpointMode?: "auto" | "confirm";
    goal?: string;
  } | undefined>();
  /** The Idea Tree parameters card. Declared with the other state, above the
   *  early returns, so the hook order never depends on which branch renders. */
  const [ideaTreeOpen, setIdeaTreeOpen] = useState(false);
  /** An Idea Tree command waiting for its parameters; the card is open on it. */
  const [pendingIdeaSend, setPendingIdeaSend] = useState<string>();
  /** The card was opened from 会话设置 instead of from a typed command. Confirming
   *  it starts the research, so the command is one this window sends itself —
   *  there is no draft to send, and cancelling must not seed one. */
  const [ideaTreeStart, setIdeaTreeStart] = useState(false);
  /** The task the composer held when the settings row was pressed. It becomes
   *  the sentence under the token, so a draft the reader already wrote is kept
   *  rather than replaced by an empty box. */
  const [ideaTreeTask, setIdeaTreeTask] = useState("");
  /** The same value for the callbacks a card holds from an earlier render: a
   *  write that resolves after the reader cancelled must not resurrect it. */
  const pendingIdeaSendRef = useRef<string | undefined>(undefined);

  const rememberPendingIdeaSend = (text: string | undefined) => {
    pendingIdeaSendRef.current = text;
    setPendingIdeaSend(text);
  };
  /** A design command the dialog placed in the composer instead of sending.
   *  Held here because the composer has two mounts — the welcome page and the
   *  conversation — and the dialog opens over either. Each seed names the
   *  surface it was collected for (#1434), and is cleared when the composer
   *  sends, when the reader removes the token, and when the session changes: a
   *  token kept across the switch would come back as a search in the session
   *  that collected it the next time the reader returned there. */
  const [seededCommand, setSeededCommand] = useState<SeededCommand>();
  const [specialistSeed, setSpecialistSeed] = useState<{ sessionId: string; nonce: number; text: string }>();

  // An open panel belongs to one session's searches, like a selected
  // subagent. The create dialog is deliberately left alone: it starts a run
  // in whichever session is open when it sends, and the session the app is
  // opening as it boots is not a reason to close a dialog the user just opened.
  //
  // The seeded command is not left alone either. The composer ignores a seed
  // another surface owns (#1434), but the seed itself belongs to the session
  // it was collected in: keeping it would put the token back in that session's
  // input on the next visit, where the reader never asked for it again.
  useEffect(() => {
    setEvolveRunId(undefined);
    // A research id is the previous session's, so it goes with the run id.
    setIdeaResearchId(undefined);
    setLegacyOpen(false);
    setAwaitingRun(false);
    setAwaitingIdea(false);
    awaitingIdeaFrom.current = undefined;
    setSeededCommand(undefined);
    setIdeaTreeStart(false);
    seenRunIds.current = new Set();
  }, [state.sessionId]);

  // The list is not polled until a research is live, and the agent creates this
  // one during a run, so the panel would otherwise wait for an unrelated
  // refresh. Looking every few seconds is bounded: a command that never produced
  // a research must not keep the window asking forever.
  useEffect(() => {
    if (!awaitingIdea) return undefined;
    void idea.reload();
    const started = Date.now();
    const timer = window.setInterval(() => {
      if (Date.now() - started > 5 * 60_000) {
        setAwaitingIdea(false);
        return;
      }
      idea.reload();
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [awaitingIdea, idea.reload]);

  // Open a research this window asked for. The first list read that finishes
  // after the command is the state the session was already in — a read that
  // started earlier can still land later — so only an id that appears in a later
  // read is the research the agent just created. A reopened session ends up with
  // no wait at all, and nothing opens by itself.
  useEffect(() => {
    if (!awaitingIdea) return;
    const wait = awaitingIdeaFrom.current;
    if (wait === undefined || idea.loads <= wait.loads) return;
    const step = stepAwaitingIdea(wait.baseline, idea.views.map((view) => view.research.id));
    wait.baseline = step.baseline;
    if (step.fresh === undefined) return;
    setAwaitingIdea(false);
    awaitingIdeaFrom.current = undefined;
    setIdeaResearchId(step.fresh);
    setEvolveRunId(undefined);
    setLegacyOpen(false);
    setPanelGroup("task");
    setWorkspaceOpen(true);
  }, [awaitingIdea, idea.loads, idea.views]);

  // A start is only visible once the list is re-read, and the list poll is
  // idle until something is active. Looking every few seconds until the new
  // run lands is what makes the panel open at the start rather than at the
  // next unrelated refresh.
  useEffect(() => {
    if (!awaitingRun) return;
    void refreshEvolve();
    const timer = window.setInterval(() => void refreshEvolve(), 3_000);
    return () => window.clearInterval(timer);
  }, [awaitingRun, refreshEvolve]);

  // Open a run this window started. Everything the list held before the
  // command is recorded as seen, and a run older than the command does not
  // count even if a slow load delivers it late.
  useEffect(() => {
    const fresh = awaitingRun
      ? evolve.runs.find((run) => {
        if (seenRunIds.current.has(run.id)) return false;
        const created = Date.parse(run.createdAt);
        return Number.isNaN(created) || created >= awaitingSince.current - 2_000;
      })
      : undefined;
    for (const run of evolve.runs) seenRunIds.current.add(run.id);
    if (fresh === undefined) return;
    setAwaitingRun(false);
    setEvolveRunId(fresh.id);
    setPanelGroup("task");
    setWorkspaceOpen(true);
  }, [awaitingRun, evolve.runs]);

  // 任务 is a tab an open panel shows; when the Session's runs go away (a new
  // Session, a deleted run) the tab goes with them, and an empty mode would
  // leave the column with nothing in it. An Idea Tree research is the other
  // thing the tab shows, so a selected one keeps the tab: without it, opening
  // a research's card landed on 产物 and the panel never appeared.
  useEffect(() => {
    if (panelGroup !== "task" || automationTask !== undefined) return;
    const selected = idea.views.some((view) => view.research.id === ideaResearchId);
    if (taskTabKept(evolve.runs.length, selected)) return;
    setPanelGroup("artifacts");
  }, [automationTask, evolve.runs.length, idea.views, ideaResearchId, panelGroup]);

  // A search is created by the server while the agent's turn is running, and
  // the list is not polled until one is active. The created event is therefore
  // the one moment the app knows to look now rather than at the next poll.
  useEffect(() => {
    if (state.run.evolveRunsCreated > 0) void refreshEvolve();
  }, [refreshEvolve, state.run.evolveRunsCreated]);

  // The same for a research: the agent starts it partway through the turn, the
  // list is only polled while one is live, and the command's waiting window is
  // shorter than a real model's preparation. The created event is the one
  // moment the app knows to look now, so the card at the transcript's foot
  // appears with the research rather than after an unrelated refresh.
  useEffect(() => {
    if (state.run.ideaResearchesCreated > 0) idea.reload();
  }, [idea.reload, state.run.ideaResearchesCreated]);

  // The shell (when present) pushes JiuwenSwarm cluster readiness.
  // "shell present, no verdict yet" is NOT ready — the composer stays gated
  // with an explanatory banner until the cluster actually reports reachable
  // (a `?? true` default here would let messages hit semantic-errors while
  // the cluster is still booting). Browser dev (no shell) is never gated.
  const { hasShell: jwHasShell, state: jiuwenState } = useJiuwenReadiness();
  const jwReady = jwReadyFromBridge(jwHasShell, jiuwenState);

  useEffect(() => {
    writeStoredFlag(localStorage, RIGHT_PANEL_STORAGE_KEY, workspaceOpen);
  }, [workspaceOpen]);

  // The task column's fold is a preference, not a side effect of the panel
  // taking the column: after a refresh the reader gets back the width they
  // asked for (#1291).
  useEffect(() => {
    writeStoredFlag(localStorage, SIDEBAR_STORAGE_KEY, sidebarOpen);
  }, [sidebarOpen]);

  /** The first-run guide: three cards over the composer, 设置 and the panel. */
  const [guideOpen, setGuideOpen] = useState(false);
  /** The Hyperbot connection guide stays open until the reader saves a usable
   *  connection, opens the settings page, or chooses to configure it later. */
  const [hyperbotGuideDismissed, setHyperbotGuideDismissed] = useState(false);
  /** Whether the guide has been dealt with — shown, dismissed, or never shown
   *  because it had been read. A ref, not state: it only decides whether the
   *  timer below may still fire, and a state change would re-run the effect
   *  that started it.
   *
   *  It also covers storage that refuses to keep the flag: without it, a
   *  dismissed guide would reopen on the next render forever. */
  const guideHandled = useRef(false);
  /** The panel as the user left it. The guide opens the panel for its last card
   *  and 结束 puts back what was there, so reading three cards does not
   *  rearrange the window. */
  const panelBeforeGuide = useRef(false);
  /** What the page was on the last render. The guide is opened from a timer and
   *  from a settings button, neither of which may close over the page as it was
   *  when the handler was built. */
  const pageRef = useRef({ landing: false, running: false });
  const workspaceOpenRef = useRef(workspaceOpen);
  useEffect(() => {
    workspaceOpenRef.current = workspaceOpen;
  }, [workspaceOpen]);

  const openGuide = useCallback(() => {
    panelBeforeGuide.current = workspaceOpenRef.current;
    // The welcome page is where a conversation starts, so that is the page the
    // first card describes. Switched here, before the cards are drawn, so the
    // card is placed against the composer it is about rather than jumping to
    // it once the page changes underneath. Nothing is written: a draft is what
    // the app shows before the first message, and it is where the reader is
    // left — the tour is for someone who has not started yet.
    const page = pageRef.current;
    if (!page.landing && !page.running) actions.startDraft();
    setGuideOpen(true);
  }, [actions]);

  // Shown on the first arrival at the task page, which is also the first
  // moment it is true: `setup` replaces the shell with the wizard, and the
  // cards describe a page that is not there yet. The pause is for the paint —
  // a card that lands before the page has drawn measures nothing.
  useEffect(() => {
    if (boot !== "ready" || guideHandled.current) return;
    if (readStoredFlag(localStorage, GUIDE_STORAGE_KEY)) {
      guideHandled.current = true;
      return;
    }
    const timer = window.setTimeout(() => {
      guideHandled.current = true;
      openGuide();
    }, 400);
    return () => window.clearTimeout(timer);
  }, [boot, openGuide]);

  const closeGuide = useCallback(() => {
    setGuideOpen(false);
    // Written on every exit, including a skip: the guide has had its one
    // chance, and 设置 › 通用 › 重新查看 is the way back.
    writeStoredFlag(localStorage, GUIDE_STORAGE_KEY, true);
    setWorkspaceOpen(panelBeforeGuide.current);
  }, []);

  /** 右侧栏 is a card about something that may be closed, so the guide opens
   *  it; the other two put the panel back the way the user had it. */
  const guideStep = useCallback((step: GuideStep) => {
    setWorkspaceOpen(step.key === "panel" ? true : panelBeforeGuide.current);
  }, []);

  /** A subagent may be in the live run or in any replayed one; both are the
   *  same view of the session, so the lookup spans both. */
  const foundSubagent = useMemo(() => {
    if (openSubagentId === undefined) return undefined;
    const candidates = [
      ...allSubagents(state.run),
      ...state.replays.flatMap((replay) => allSubagents(replay.state)),
    ];
    return candidates.find((subagent) => subagent.id === openSubagentId);
  }, [openSubagentId, state.replays, state.run]);
  // A settled run moves from `run` to `replays` in the same tick it is
  // refreshed, and a lookup that failed for that one render would blank the
  // panel the user is reading. Keeping the last resolved copy bridges it.
  const lastSubagent = useRef<Subagent | undefined>(undefined);
  useEffect(() => {
    if (foundSubagent !== undefined) lastSubagent.current = foundSubagent;
  }, [foundSubagent]);

  /** The run's event log stores subagent snapshots without their steps, so a
   *  replayed child arrives empty. The catalog has them, and is re-read when
   *  the open child reaches a terminal status so the last steps are complete.
   *
   *  Only the open child is read: the panel shows one record at a time, and
   *  the roster route carried every sibling's steps — megabytes for a long
   *  run — to choose one of them. A running child is read on open and then
   *  polled until it settles (see the effect below). The followed stream below
   *  carries the steps emitted while this window is attached, but a child
   *  continued by a wake turn publishes its continuation under the wake run,
   *  not the run that named it, so it is not on the stream this panel tails.
   *  The catalog is where the run loop flushes those steps; skipping it left
   *  the panel without them until the child settled. */
  const [subagentCatalog, setSubagentCatalog] = useState<Subagent | undefined>(undefined);
  const [subagentLoading, setSubagentLoading] = useState(false);
  /** Set when the record has stopped being refreshed — a run of failed polls.
   *  The held copy stands, but the panel says it may be behind. */
  const [subagentStale, setSubagentStale] = useState(false);
  useEffect(() => {
    if (openSubagentId === undefined || state.sessionId === undefined) {
      setSubagentCatalog(undefined);
      setSubagentLoading(false);
      setSubagentStale(false);
      return;
    }
    // While the child runs this is the only source for a continuation the
    // wake run published, and the run loop keeps flushing it, so a read at
    // open would be a still image: poll it until the child settles. Once it
    // settles the effect runs again — `foundSubagent.status` changed — and
    // reads the complete record one last time.
    const polling = foundSubagent?.status === "running";
    let cancelled = false;
    setSubagentLoading(true);
    setSubagentStale(false);
    const read = () => getSubagent(client, state.sessionId!, openSubagentId).then((child) => {
      if (cancelled) return;
      setSubagentCatalog(child);
      setSubagentStale(false);
      setSubagentLoading(false);
    });
    if (!polling) {
      // Terminal record: one read, no cadence. A failure leaves the held copy
      // in place; there is no longer anything to expect it to grow.
      void read().catch(() => {
        if (!cancelled) setSubagentLoading(false);
      });
      return () => {
        cancelled = true;
      };
    }
    // A poll reads the whole record, so it runs only while the window is
    // shown; a hidden window waits for `visibilitychange` and reads once on
    // return. A failed read keeps the copy already held — the run-state copy
    // still names the task and shows its status, so this is not worth an
    // error banner — but failures in a row mean the record is frozen, and
    // after a few the panel says so instead of looking live.
    const poll = createCatalogPoll(read, {
      onFailing: (count) => {
        if (cancelled) return;
        setSubagentLoading(false);
        if (count >= CATALOG_FAILURES_BEFORE_STALE) setSubagentStale(true);
      },
    });
    const onVisibilityChange = () => poll.visibilityChanged();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      cancelled = true;
      poll.stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [client, foundSubagent?.parentTurnId, foundSubagent?.status, openSubagentId, state.sessionId]);

  const catalogSubagent = subagentCatalog?.id === openSubagentId ? subagentCatalog : undefined;
  const resolvedSubagent = foundSubagent
    ?? catalogSubagent
    ?? (lastSubagent.current?.id === openSubagentId ? lastSubagent.current : undefined);

  /** The child's steps, read from its own stream while it is still working.
   *
   * The steps a child records are written to `subagent-<id>`; the run's own
   * timeline keeps only the milestones. The live copy on the run stream reaches
   * whoever is attached at the moment it is emitted, so a child that started
   * before this window did, or that was continued by a later process, is not on
   * it at all. The catalog read above covers what was already flushed; following
   * the child's stream is what keeps 执行详情 filling after it. */
  /** The followed stream's steps, bound to the record they were read for. A
   *  snapshot outlives the selection that asked for it by one render, so it
   *  carries its own id: another child's steps are never drawn under this one. */
  const [followed, setFollowed] = useState<{ runId: string; steps: SubagentStep[]; subagentId: string }>();
  const followedRunId = resolvedSubagent?.status === "running" && resolvedSubagent.parentTurnId
    ? resolvedSubagent.parentTurnId
    : undefined;
  useEffect(() => {
    if (openSubagentId === undefined || state.sessionId === undefined || followedRunId === undefined) return;
    const subagentId = openSubagentId;
    const runId = followedRunId;
    return followSubagent({
      client,
      onSteps: (steps) => setFollowed({ runId, steps, subagentId }),
      runId,
      sessionId: state.sessionId,
      subagentId,
    });
  }, [client, followedRunId, openSubagentId, state.sessionId]);

  // The record's steps come from three copies of unequal freshness — see
  // `mergedSubagentSteps`. A replay's snapshot is the terminal state but says
  // nothing about what the child did, so its steps come from the catalog; a
  // running child's snapshot carries what this window saw, the followed stream
  // carries what the child wrote, and the catalog carries the continuation a
  // wake turn published elsewhere. The snapshot stays the copy shown for an id
  // it shares, because it is the freshest of the three.
  const openSubagent = useMemo(() => {
    if (resolvedSubagent === undefined) return undefined;
    const followedSteps = followed !== undefined
      && followed.subagentId === openSubagentId
      && followed.runId === followedRunId
      ? followed.steps
      : [];
    const steps = mergedSubagentSteps(resolvedSubagent.steps, catalogSubagent?.steps, followedSteps);
    return steps === resolvedSubagent.steps ? resolvedSubagent : { ...resolvedSubagent, steps };
  }, [catalogSubagent, followed, followedRunId, openSubagentId, resolvedSubagent]);

  // A selection belongs to one session's transcript. Carrying it into another
  // would open a panel on a subagent the reader cannot see.
  useEffect(() => {
    setOpenSubagentId(undefined);
    setOpenTool(undefined);
    lastSubagent.current = undefined;
    setSubagentCatalog(undefined);
  }, [state.sessionId]);

  // Pressing a line opens the child it belongs to, and pressing the same line
  // again keeps it open: the reader pressed a row to read it, and a row that
  // took the record away on a second press would look like a misread rather
  // than a decision. The panel draws its own way back.
  const openSubagentDetails = useCallback((id: string) => {
    setOpenSubagentId(id);
    setOpenTool(undefined);
    setWorkspaceOpen(true);
  }, []);

  /**
   * The same gesture for a tool's input or result: the block opens it, and
   * pressing another block swaps the panel's content, because the panel is
   * where the reader is already looking.
   */
  const openToolDetails = useCallback((detail: ToolDetail) => {
    setOpenTool(detail);
    setOpenSubagentId(undefined);
    setWorkspaceOpen(true);
  }, []);

  /**
   * A turn strip's overflow row (#1252): the files the strip does not list are
   * in the panel's artifact group, so that is where it goes. Any record the
   * panel was showing steps aside, as it does for a dependency link.
   */
  const openArtifactPanel = useCallback(() => {
    setOpenSubagentId(undefined);
    setOpenTool(undefined);
    setPanelGroup("artifacts");
    setWorkspaceOpen(true);
  }, []);

  /**
   * A search result the reader picked. 会话 and 项目 keep their own moves; an
   * artifact also opens the panel on 产物 before its document arrives, because
   * the panel may be closed or left on another group and the hit names a
   * document, not a place in the sidebar.
   */
  const openSearchHit = useCallback((result: WorkbenchSearchResult) => {
    // A hit with no Session — the Session was deleted between the search and
    // the click — cannot open a document: the hook returns without one, and
    // opening the panel here would leave an empty 产物 column.
    if (result.kind === "artifact" && result.sessionId !== undefined) openArtifactPanel();
    actions.openSearchResult(result);
  }, [actions.openSearchResult, openArtifactPanel]);

  /**
   * A turn strip's card (#1252): read the file in the panel, where files are
   * read, at the version the card printed.
   *
   * The output record is matched on its version id, not on the ordinal alone:
   * the id is what the card names, and a record that has gone (deleted between
   * the render and the press) draws nothing rather than quietly opening the
   * newest version in place of the one asked for.
   */
  const previewTurnArtifact = useCallback((row: TurnArtifact) => {
    const output = outputsRef.current.find((candidate) =>
      candidate.artifact.id === row.artifact.id && candidate.version.id === row.version.id);
    if (output !== undefined) openArtifactInPanelRef.current(output);
  }, []);

  /**
   * A row of a turn's file list (#1797): read the file in the panel, where files
   * are read. It is the workspace's file as it is now and not one fixed version
   * — only a declared artifact has one of those — so there is nothing to match
   * on but its path. Stable for the same reason as `previewTurnArtifact`.
   */
  const openWorkspaceFile = useCallback((path: string) => {
    openWorkspaceFileRef.current(path);
  }, []);

  /**
   * A row of a turn's file list opens what the run did to that file, which is
   * what the card is about; the file itself stays reachable from the panel and
   * from a link in the answer. Stable for the same reason as
   * `openWorkspaceFile`.
   */
  const openWorkspaceFileDiff = useCallback((runId: string, path: string) => {
    openWorkspaceFileDiffRef.current(runId, path);
  }, []);

  /** Back from a child's record or a tool's text to the panel's own groups. */
  const closePanelDetail = useCallback(() => {
    setOpenSubagentId(undefined);
    setOpenTool(undefined);
  }, []);

  /**
   * What a citation chip does.
   *
   * An Artifact chip is the artifact, not a record about it: pressing it opens
   * the document in a dialog in the middle of the window, the way the old web
   * UI did — a panel of path / media type / content hash was a detour between
   * the reader and the figure they cited. An Evidence chip has no document to
   * open, so it keeps its card.
   *
   * The reference names the Session that wrote the artifact when the report
   * carries one; the transcript's own Session is the fallback, since a chip is
   * always rendered inside the Session that cited it.
   *
   * Stable across renders on purpose: the transcript and the panel are
   * memoised on their props, and a new function here would make every chip
   * press re-render every answer it sits in — which is the bulk of the wait
   * between the press and the dialog.
   */
  const revealContextReferenceRef = useRef(actions.revealContextReference);
  revealContextReferenceRef.current = actions.revealContextReference;
  const openReference = useCallback((reference: ComposerReference, sessionId?: string) => {
    if (reference.kind === "local_path") {
      void revealContextReferenceRef.current(reference);
      return;
    }
    if (reference.kind === "artifact") {
      // A new document is a new reading: the panel link belonged to the one
      // before it.
      setLinkedArtifactId(undefined);
      setArtifactReference({ reference, sessionId });
      return;
    }
    setMemoryReference({ reference, sessionId });
  }, []);

  const closeArtifactDialog = useCallback(() => {
    setArtifactReference(undefined);
    setLinkedArtifactId(undefined);
  }, []);

  // Same reason as `openReference`: the transcript is memoised, and this is a
  // prop it would otherwise see as new on every render.
  const decidePermission = useCallback(
    (request: PermissionRequest, decision: PermissionDecision) =>
      actions.decidePermission(request.id, decision),
    [actions],
  );

  // Uploading needs a session, and opens one if there is none — so the only
  // things it cannot survive are the boot itself and the two read-only states:
  // an archived Session and an imported evidence snapshot, which the server
  // refuses to write into. Boot is read separately from the gate because a
  // closed gate has three causes and only two of them are read-only. The
  // listeners are installed regardless of that: a file dropped on a page that
  // ignores it would otherwise navigate away from the app entirely.
  const listedOpen = listedSession(state.sessionsByProject, state.sessionId);
  const openRecord = openSessionRecord(state.detail, listedOpen);
  const readOnly = sessionReadOnly(state.detail) ?? sessionReadOnly(listedOpen);
  const evidenceReadOnly = isEvidenceSessionReadOnly(state.detail) || isEvidenceSessionReadOnly(listedOpen);
  const bootReady = boot === "ready";
  const canUpload = bootReady && readOnly === undefined && !state.copyWriteBlocked;
  /** The same reason the upload refusal gives, so the plus, a paste and the drop
   *  card cannot disagree about why nothing can be attached. */
  const attachBlocked = state.copyWriteBlocked
    ? TEXT.researchPackage.copyPollingFailed
    : uploadBlocked(bootReady, readOnly);

  /**
   * Upload the files into the session's workspace.
   *
   * A landed batch leaves the screen as it was: the panel stays closed when it
   * was closed, and keeps its group and open document when it was open. The
   * attachment card is the receipt; opening the workspace is the reader's own
   * gesture, not a side effect of attaching a file.
   *
   * The plus button is disabled in both refusing states, but a drop and a
   * paste arrive here directly: their refusal has to be said out loud rather
   * than looking like a gesture the app never saw.
   */
  const upload = useCallback(
    async (files: File[]) => {
      if (state.copyWriteBlocked) {
        actions.toast(TEXT.researchPackage.copyPollingFailed, "error");
        return;
      }
      await startUpload(files, {
        bootReady,
        readOnly,
        toast: actions.toast,
        uploadFiles: actions.uploadFiles,
        uploading: state.uploading,
      });
    },
    [actions, bootReady, readOnly, state.copyWriteBlocked, state.uploading],
  );

  const dragging = useFileDrop((files) => void upload(files), canUpload);

  /** A session with nothing to read yet shows the welcome page instead of an
   *  empty transcript: the composer sits centred with the wordmark, rather
   *  than pinned to the bottom of a page with nothing above it. A run that is
   *  still going keeps the transcript, even before its first event lands. */
  // Poll the selected Session even while it still has no messages: an API-
  // created configuration request must not disappear behind the welcome page.
  const configuration = useConfigurationRequests({
    client, sessionId: state.detail?.id, active: state.running,
    refreshKey: `${state.detail?.updatedAt ?? ""}:${state.detail?.messages.map(message => message.id).join(",") ?? ""}:${state.run.status ?? ""}:${state.run.turns.flatMap(turn => turn.tools.map(tool => `${tool.id}:${tool.trace.status}`)).join(",")}`,
    onChange: actions.refreshConfiguration,
  });
  const landing = isLandingPage({
    configuration,
    loadingSession: state.loadingSession,
    running: state.running,
    transcript: state,
  });

  useEffect(() => {
    pageRef.current = { landing, running: state.running };
  }, [landing, state.running]);

  useEffect(() => {
    if (landing && specialistSeed && specialistSeed.sessionId === state.sessionId) {
      setSpecialistSeed(undefined);
    }
  }, [landing, specialistSeed, state.sessionId]);

  // The tour is a tour of the page a new conversation starts on, so while it is
  // on screen the page stays there. Switching once when the guide opens is not
  // enough: the Session the boot listing resumes can finish opening after the
  // cards are already up. A run in progress is left alone — it is not a page
  // the tour may discard, and the composer card is true of it as it stands. The
  // overlay takes the clicks, so nothing else can move the page in between.
  useEffect(() => {
    if (!guideOpen || landing || state.running) return;
    actions.startDraft();
  }, [actions, guideOpen, landing, state.running]);

  const acceptToken = (next: string, duringSignIn = false) => {
    if (!duringSignIn) {
      signInVersion.current++;
      setCopyIdentity(copyOwners.rotate(accountSessionRef.current ? "account" : "local"));
    }
    try {
      localStorage.setItem(TOKEN_STORAGE_KEY, next);
    } catch {
      // Session-only credential; the app still works until the tab closes.
    }
    setRejected(false);
    // A token pasted from the callback-failure page ends that callback. Without
    // this, the settling branch keeps rendering the sign-in page after boot is
    // ready, and the token form disappears because `requiresLocalToken` is now
    // false — a page with no spinner and no way forward until a reload.
    setSettlingAuth(false);
    setToken(next);
    actions.retryBoot();
  };

  /** A HUAWEI sign-in opens the workspace directly: the credits-backed model is
   *  registered before the new token reaches the boot effect, so the catalog is
   *  never briefly empty (which would show the model wizard for a user who
   *  already chose to pay with credits). */
  const authenticate = useCallback(async (session: UserSession, localToken: string) => {
    const attempt = ++signInVersion.current;
    const signingIn = copyOwners.rotate();
    setCopyIdentity(signingIn);
    let creditsModelReady = false;
    if (accountsConfigured()) {
      try {
        await ensureCreditsModel(new ApiClient(localToken, () => {
          if (attempt !== signInVersion.current) return;
          setSettlingAuth(false);
          onAuthRejected();
        }), session);
        creditsModelReady = true;
      } catch {
        // The gateway may be unreachable; the model wizard is the fallback.
      }
    }
    if (attempt !== signInVersion.current) return;
    // Seal the temporary client too. A parallel request can fail after a
    // sibling has already finished the setup promise.
    signInVersion.current++;
    // Otherwise this build has no account service to bill credits to: no
    // provider is registered, so the custom-model wizard is the way in.
    // A signed-out workspace already holds this machine's token: re-accepting
    // the same one would restart boot behind the account panel, and a sign-in
    // that came from that panel lands on the panel itself. Only the catalog
    // needs refreshing, which keeps the account details on screen.
    if (localToken !== token) {
      acceptToken(localToken, true);
    } else if (creditsModelReady) {
      // Re-run the bootstrap so a freshly registered credits model opens the
      // workspace. This is deliberately not gated on the `boot` value captured
      // in this callback: a callback return can settle while boot is still
      // reading an empty catalog, and that older closure would then leave the
      // setup wizard on screen even though the model now exists.
      actions.finishSetup();
    } else {
      void actions.refreshCatalog();
    }
    // An intervening rejection or sign-out must not resurrect this partition.
    setCopyIdentity(copyOwners.check() === signingIn ? copyOwners.rotate("account") : copyOwners.detach());
    setAccountSession(session);
    setSettlingAuth(false);
    setAccountOpen(returnToAccount.current);
  }, [actions, copyOwners, onAuthRejected, token]);

  // A restored account settles the callback latch as well: the ticket is no
  // longer the reason this render is a sign-in page.
  useEffect(() => {
    if (accountSession) setSettlingAuth(false);
  }, [accountSession]);

  // A sign-in started from the account panel is settled here, not on the
  // sign-in page: the panel stays on screen, says it is confirming, and swaps
  // to the details as soon as the ticket is exchanged.
  const panelSettlementStarted = useRef(false);
  useEffect(() => {
    if (!returnToAccount.current || panelSettlementStarted.current) return;
    panelSettlementStarted.current = true;
    void (async () => {
      try {
        const settled = await settleAuthCallback(window.location.hash);
        if (settled) {
          await authenticate(settled.session, settled.localToken);
          return;
        }
      } catch {
        // A refused ticket or an unreachable service falls through to the
        // panel's signed-out state, which offers the button again.
      }
      window.history.replaceState(null, "", window.location.pathname);
      setSettlingAuth(false);
    })();
  }, [authenticate]);

  /** The command is a way into the surface, not only a message.
   *
   *  A command typed as text — pasted, or written without picking the skill
   *  from the palette — always opens the setup dialog rather than being sent.
   *  The dialog is the one place the task, the search, the pace and the
   *  parameters are visible together, and on a host with no sandbox it is the
   *  only writer of `--allow-direct`: a pasted flag is a word typed without
   *  the warning on screen, and the dialog is where that warning is read and
   *  answered. The sentence typed after the command rides along, so it is not
   *  written twice. A token the dialog already placed in the composer takes
   *  the branch above instead — sending it is the user's final word, and it
   *  must not reopen the dialog.
   *
   *  Defined above the boot screens' early returns because the checkpoint
   *  provider below reads it in an effect: a `const` declared after an early
   *  `return` is still in its temporal dead zone when that effect commits. */
  /** A research is expected: remember the baseline its panel opens against.
   *
   *  The command stays a message — the agent runs its preparation and calls
   *  `create_idea_research`, because the evidence it gathers cannot be produced
   *  here. Remembering that one was asked for, plus the ids the session already
   *  had when a read has finished, is what lets the panel open on the research
   *  that request creates rather than on one that was already there. */
  const rememberAwaitingIdea = () => {
    awaitingIdeaFrom.current = idea.loads > 0
      ? { loads: idea.loads, baseline: new Set(idea.views.map((view) => view.research.id)) }
      : { loads: idea.loads };
    setAwaitingIdea(true);
  };

  /** The Session open at each render, read by a send that had to wait. */
  const sessionIdRef = useRef(state.sessionId);
  useEffect(() => {
    sessionIdRef.current = state.sessionId;
  }, [state.sessionId]);
  /** The composer surface drawn now; a dropped draft falls back to it. */
  const surfaceKey = landingKey(state);
  const composerVisitRef = useRef({ key: surfaceKey });
  if (composerVisitRef.current.key !== surfaceKey) composerVisitRef.current = { key: surfaceKey };
  /** Whether the composer drawn now already holds text the reader typed. The
   *  sentence itself lives in the draft store, so a surface the reader leaves
   *  can hand it to the one they come back to. */
  const draftRef = useRef<{ owner: string; hasText: boolean }>({ owner: "", hasText: false });
  const reportDraft = useCallback((draft: ComposerDraft) => {
    writeDraft(surfaceKey, draft);
    draftRef.current = { owner: surfaceKey, hasText: draft.text.trim() !== "" };
  }, [surfaceKey]);

  /** Whether a model belongs to the credits provider. */
  const creditsProviderIds = new Set(
    state.providers
      .filter((provider) => isCreditsProvider(provider))
      .map((provider) => provider.id)
      .filter((id): id is string => Boolean(id)),
  );
  const isCreditsModel = (model: { providerId?: string }) => model.providerId !== undefined && creditsProviderIds.has(model.providerId);

  /** Whether the run will call the account gateway through the credits model. */
  const selectedModelUsesCredits = (): boolean => state.models.some(
    (model) => model.id === state.selectedModelId && isCreditsModel(model),
  );

  /**
   * Sends after the credits model is known to carry a usable token.
   *
   * A window that was suspended (sleep, or App Nap) does not run the refresh
   * timer, so the first run after a wake can otherwise reach the account
   * gateway with an expired token and be reported as a model-authentication
   * failure. Only a credits run reads that token, so only a credits run waits;
   * the wait is bounded, and both the refresh and the provider sync are allowed
   * to fail — the run then starts and reports its own error.
   */
  const sendAfterRefresh = (
    content: string,
    command: string | undefined,
    direction: EvolveDirectionInput | undefined,
    send: () => Promise<unknown>,
  ): boolean | Promise<boolean> => {
    const targetSessionId = state.sessionId;
    const visit = composerVisitRef.current;
    const refreshToken = accountSession?.refreshToken;
    const needsWait = accountsConfigured() && selectedModelUsesCredits() && accountSession !== undefined;
    let started: ((sent: boolean) => void) | undefined;
    const startedPromise = needsWait
      ? new Promise<boolean>((resolve) => { started = resolve; })
      : undefined;
    const run = sendWithFreshSession({
      session: accountSession,
      needsAccountSession: accountsConfigured() && selectedModelUsesCredits(),
      targetSessionId,
      currentSessionId: () => sessionIdRef.current,
      isTargetVisitCurrent: () => composerVisitRef.current === visit,
      ensureFreshSession: ensureFreshAccountSession,
      onSessionRenewed: (session) => {
        // A refresh that outlived a sign-out must not sign the user back in.
        if (accountSessionRef.current?.refreshToken === refreshToken) adoptSession(session);
      },
      // The composer holds the draft until the run starts; the run itself then
      // owns the turn, so this resolves at the start, not at its end.
      onSendStarted: () => started?.(true),
      syncProvider: syncCreditsModel,
      send,
    });
    if (!needsWait || startedPromise === undefined) {
      // A send that does not read the account token keeps the composer's
      // existing synchronous verdict: the press starts it immediately.
      void run;
      return true;
    }
    void run.then((outcome) => {
      if (outcome !== "skipped") return;
      // The message was written for the surface that was open at the press and
      // the reader moved on. Keep the sentence there; a draft has no stable
      // surface to return to, so it lands in the composer drawn now — unless
      // that composer already holds text, which must not be replaced.
      const currentComposerKey = composerVisitRef.current.key;
      if (targetSessionId === undefined && draftRef.current.owner === currentComposerKey && draftRef.current.hasText) {
        actions.toast(TEXT.errors.draftNotSent, "error");
        started?.(false);
        return;
      }
      setSeededCommand({
        command,
        direction,
        nonce: Date.now(),
        owner: targetSessionId === undefined ? currentComposerKey : visit.key,
        onlyIfEmpty: true,
        text: content,
      });
      started?.(false);
    }).catch(() => started?.(false));
    return startedPromise;
  };

  const sendMessage = (content: string, command?: string, direction?: EvolveDirectionInput, clientOrigin?: ClientTurnOrigin): boolean | Promise<boolean> => {
    // Keep the draft. Returning false leaves the composer text in place, and
    // this press is not held to fire after the copy GET lands.
    if (state.copyWriteBlocked || actions.copyWritesBlocked()) return false;
    if (evidenceReadOnly) { actions.toast(TEXT.researchPackage.readOnly, "error"); return true; }
    // An archived Session is read-only on the server, and the composer alone is
    // not enough: a Session with no transcript opens on the welcome page, whose
    // composer had no reason to show. The refusal belongs at the send, where it
    // is one rule for both surfaces.
    if (openRecord?.archivedAt !== undefined) { actions.toast(TEXT.errors.archivedComposer, "error"); return true; }
    // The Idea Tree token the parameters card seeded. The composer will not send
    // it without a task, so a task is always here; composing rather than
    // deferring is what keeps the card out of the send path.
    if (command !== undefined && isIdeaTreeCommand(command)) {
      setSeededCommand(undefined);
      rememberAwaitingIdea();
      return sendAfterRefresh(content, command, undefined, () => actions.send(composeIdeaMessage(command, content)));
    }
    // The token came from the design dialog, which collected the goal, the
    // search and the no-sandbox consent before placing it. Sending it is a
    // question about the sentence only, so the detour below — which is for
    // commands typed by hand — does not apply.
    if (command !== undefined) {
      setSeededCommand(undefined);
      awaitingSince.current = Date.now();
      setAwaitingRun(true);
      const message = composeEvolveMessage(command, content);
      return sendAfterRefresh(content, command, direction, () => actions.send(direction ? appendEvolveDirection(message, direction) : message));
    }
    const goal = evolveCommandGoal(content);
    if (goal !== undefined) {
      setEvolveCreate({
        algorithm: evolveCommandAlgorithm(content),
        checkpointMode: evolveCommandCheckpointMode(content),
        goal: goal === "" ? undefined : goal,
      });
      return true;
    }
    // Only a Session can hold parameters. With no conversation open the card's
    // confirm is disabled by construction, so deferring there would hold the
    // command behind a button nobody can press: the welcome page sends it as it
    // always did, and `send()` creates the Session on the way.
    if (defersIdeaSend(content) && state.detail?.id !== undefined) {
      // #1277: the parameters card opens before an Idea Tree command leaves, but
      // the command is not intercepted — `confirmIdeaSend` sends the same draft
      // unchanged once the card is confirmed. The composer keeps it meanwhile,
      // because this send did not happen.
      rememberPendingIdeaSend(content);
      setIdeaTreeOpen(true);
      return false;
    }
    if (isIdeaTreeCommand(content)) {
      rememberAwaitingIdea();
    }
    return sendAfterRefresh(content, undefined, undefined, () => actions.send(content, clientOrigin));
  };

  /** The current `sendMessage`, read at press time. Holding it in a ref is
   *  what lets the provider's value stay stable while a run streams: a value
   *  rebuilt on every event would re-render every checkpoint card in the
   *  transcript on every delta. It starts as a no-op and the effect replaces
   *  it before any card can be pressed.
   *
   *  These hooks sit above the boot screens' early returns on purpose: a hook
   *  declared after them runs on the main screen and not on the loading one,
   *  and React counts that as a different number of hooks between renders. */
  const latestSend = useRef<(content: string) => void>(() => {});
  useEffect(() => {
    latestSend.current = sendMessage;
  });
  /** The client's own channel for a turn nobody typed: the evolve
   *  auto-continuations. It is deliberately not `latestSend`, which is the
   *  person's channel — what a person sends is stored as their message, and
   *  what the client sends here is stored with its own marker. A press that
   *  the reader made (a checkpoint's confirm, the stall notice's button, a
   *  retry) therefore stays a normal user turn even though its sentence is a
   *  template. */
  const latestAutoSend = useRef<(text: string, origin: ClientTurnOrigin) => void>(() => {});
  useEffect(() => {
    latestAutoSend.current = (text, origin) => { void sendMessage(text, undefined, undefined, origin); };
  });
  const checkpointReply = useMemo<CheckpointReply>(() => ({
    busy: state.running,
    reply: (text) => latestSend.current(text),
  }), [state.running]);

  /** The design the auto-continue belongs to, read from the Session itself:
   *  its design commands, plus the one being sent (the transcript is written
   *  when the turn settles, so a design's first ending would otherwise be
   *  keyed against the previous design's number). Derived rather than
   *  remembered here, so it cannot outlive the Session or disagree with a
   *  design another client started in it. */
  const design = useMemo(
    () => designAnchor(state.detail?.messages ?? [], state.pendingMessage?.content),
    [state.detail?.messages, state.pendingMessage?.content],
  );

  /** The pace that design was started with, from the same transcript. Only a
   *  design nobody is waiting on may be carried forward. */
  const designPace = useMemo(
    () => latestEvolveCheckpointMode(state.detail?.messages ?? [], state.pendingMessage?.content),
    [state.detail?.messages, state.pendingMessage?.content],
  );

  /** Whether *this design* already has a search. The Session's whole run list
   *  would answer for designs that are long finished, and a second no-confirm
   *  design in the same conversation would never be carried. The command `now`
   *  being sent counts: a design whose `/evolve-design` is still pending owns
   *  no run, whatever the previous design in the transcript started. */
  const searchStarted = useMemo(
    () => designHasSearch(
      evolve.runs,
      state.detail?.messages ?? [],
      state.pendingMessage?.content,
    ),
    [evolve.runs, state.detail?.messages, state.pendingMessage?.content],
  );

  // A no-confirm design that ends its turn on an auto card is carried forward
  // here — the model cannot start the next turn by itself, and the card offers
  // nothing to press. See the hook for what it refuses to act on.
  const autoContinue = useAutoContinue({
    checkpointMode: designPace,
    design,
    running: state.running,
    run: state.run,
    searchStarted,
    sendAutoContinuation: (text, origin) => latestAutoSend.current(text, origin),
    sessionId: state.sessionId,
  });

  // Whether the panel is stretched over the conversation column. The column is
  // covered while it is, so it takes no keyboard focus of its own: the focus
  // would land on a control the reader cannot see. It sits above the boot
  // screens' early returns like the hooks around it.
  const [panelFullscreen, setPanelFullscreen] = useState(false);
  // The search palette floats over the workspace below the panel's full-screen
  // layer, so the reading mode stands down while it is open.
  const [searchPaletteOpen, setSearchPaletteOpen] = useState(false);

  // [SD-PERF] Tell the shell once the loading page is gone and the first real
  // screen is drawn — the moment a user would call "the app is open". This is
  // the one signal that marks it: `loadUi-loadURL` is stamped before the
  // navigation starts, and `AGENT-READY` answers a different question (is the
  // agent cluster reachable) from a poll running in parallel with the UI load,
  // so neither existing event marks this boundary.
  //
  // Only the two USABLE boot states report. "setup" is the model-configuration
  // wizard a cold start lands on, "ready" the workspace a warm start lands on.
  // "offline" is deliberately excluded: the window did paint, but what it
  // painted is an error screen with a retry button, and counting that as
  // "the app is open" would turn a broken launch into a fast green one — the
  // W25 shape this gate exists to refuse. A launch that never reaches a usable
  // screen therefore leaves the event missing, and the metric reads as a hang
  // rather than as a number. The two token gates above render a login page
  // rather than the loading page, so they are excluded for the same reason.
  //
  // After the frame is committed, not during render: the shell stamps the
  // moment with its own clock, and a stamp taken mid-render would be a
  // promise rather than a fact. The ref keeps it to ONE report per page — a
  // later `boot` change (a retry, a re-bootstrap) is a different event and
  // must not overwrite the launch's own measurement.
  //
  // The scheduled callback is deliberately NOT cancelled on cleanup: `boot`
  // can move again within a frame or two (offline -> loading -> ready across a
  // retry), and cancelling would drop the report for good — the ref is already
  // set, so the next run returns early and the launch reads as "never
  // painted". Two frames is ~32ms; a pending callback that outlives its effect
  // is harmless because the ref makes it fire at most once.
  const uiPaintedReported = useRef(false);
  useEffect(() => {
    if (boot !== "setup" && boot !== "ready") return;
    if (settlingAuth || requiresLocalToken(token)) return;
    if (uiPaintedReported.current) return;
    uiPaintedReported.current = true;
    // Captured into a local before the callbacks are scheduled: the guard above
    // narrows `boot` to the two usable states here, but the rAF closures below
    // would re-read the outer binding, and a label that could ever say
    // "offline"/"loading" is exactly the mislabel this argument exists to
    // prevent.
    const painted: "setup" | "ready" = boot;
    // Two frames: the first commits this render, the second runs after the
    // browser has actually presented it. A single frame fires before the
    // pixels are on screen, which is exactly the gap this metric exists to
    // close — measuring it would rebuild the bug it was added to fix.
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : null;
    if (!raf) { reportUiPainted(painted); return; }
    raf(() => { raf(() => { reportUiPainted(painted); }); });
  }, [boot, settlingAuth, token]);

  // Returning from HUAWEI ID takes priority over every other gate: the ticket
  // has to be exchanged even when the machine already has its local token (and
  // therefore a perfectly usable, signed-out workspace). A sign-in that came
  // from the account panel settles inside the panel instead (see above), so
  // the page is only shown for a callback that started on it.
  if (settlingAuth && !accountSession && !returnToAccount.current) {
    return (
      <>
        <LoginPage
          onAuthenticated={(session, localToken) => void authenticate(session, localToken)}
          // The browser-served Linux build has no shell bridge: a callback that
          // fails lands on a fresh page load, and this is the page it lands on.
          // Keep the documented token path reachable from it.
          offerLocalToken={requiresLocalToken(token)}
          onLocalToken={acceptToken}
          tokenRejected={rejected}
        />
        <Toasts onDismiss={actions.dismissToast} toasts={state.toasts} />
      </>
    );
  }

  // The local service token is the only hard credential: without it even the
  // model catalog is unreadable, so a browser that has never been handed one
  // can only be signed in through HUAWEI ID.
  if (requiresLocalToken(token)) {
    return (
      <>
        <LoginPage
          offerLocalToken
          onAuthenticated={(session, localToken) => void authenticate(session, localToken)}
          onLocalToken={acceptToken}
          tokenRejected={rejected}
        />
        <Toasts onDismiss={actions.dismissToast} toasts={state.toasts} />
      </>
    );
  }

  if (boot === "loading") {
    return (
      <div className="boot-page">
        <div className="boot-card">
          <div className="boot-mark" aria-hidden="true">
            ⬡
          </div>
          <h1 className="boot-title">{TEXT.appName}</h1>
          <p className="boot-body">{TEXT.boot.checking}</p>
        </div>
      </div>
    );
  }

  if (boot === "offline") {
    // The dialog still mounts here: the offline screen offers a feedback entry
    // that carries the failure's diagnostics, so it must have a listener.
    return (
      <>
        <OfflineScreen client={client} onRetry={actions.retryBoot} reason="unreachable" />
        <FeedbackDialog client={client} />
      </>
    );
  }

  // No account and no model: the entry page offers the two ways in — sign in
  // for credits, or point the workspace at a model endpoint. Either one is
  // enough to open the workspace; the other stays configurable from there.
  if (!accountSession && (boot === "setup" || boot === "auth")) {
    return (
      <>
        <LoginPage
          client={client}
          offerModelSetup
          onAuthenticated={(session, localToken) => void authenticate(session, localToken)}
          onModelConfigured={() => actions.finishSetup()}
          onProvidersChanged={actions.refreshCatalog}
          presets={state.presets}
          providers={state.providers}
        />
        <Toasts onDismiss={actions.dismissToast} toasts={state.toasts} />
      </>
    );
  }

  // The wizard replaces the shell rather than sitting over it: with no model
  // there is no session to send from, so there is nothing behind it to see.
  if (boot === "setup") {
    return (
      <>
        <SetupWizard
          client={client}
          initialStep={wizardIntroHandled() ? "model" : "workspace"}
          onConfigured={() => actions.finishSetup()}
          onProvidersChanged={actions.refreshCatalog}
          presets={state.presets}
          providers={state.providers}
        />
        <Toasts onDismiss={actions.dismissToast} toasts={state.toasts} />
      </>
    );
  }

  // The panel and the sidebar only stand together where the composer still
  // fits beside them. Narrower than that the panel is *closed*, not merely
  // hidden: `panel-open`/`workspace-hidden`, the bar's 工作区面板 control and
  // the panel's own 收起面板 have to describe the same thing, or the click that
  // opens it destroys its own affordance (review F2 on #1634).
  // Opening the panel where three columns do not fit but the panel can still be
  // shown folds the task column — and that has to be a fact about the inputs, not
  // an event: every way into the panel (bar toggle, tool details, artifacts,
  // uploads, run and search cards, the guide) sets `workspaceOpen` and nothing
  // else, so an event-local flag would leave all of them silent in the band
  // (F8, F10 on #1634). It is not a sidebar preference either: the stored flag is
  // untouched, and the fold stops applying as soon as the panel closes or the
  // window is wide enough again (F5).
  const narrowFoldApplies = workspaceOpen && !resize.fitsThreeColumns && panelCanShow(resize.viewport);
  const panelOpen = panelStandsOpen(
    workspaceOpen,
    sidebarOpen && !narrowFoldApplies,
    resize.viewport,
    sidebar.width,
  );
  const panelRequested = workspaceOpen && !accountOpen && !searchPaletteOpen;

  /** The ceiling as a phrase, for the two places that state it: the attach
   *  button's tooltip and the drop overlay. `undefined` means the service never
   *  said, and then no number is shown rather than a guessed one. */
  const limit = state.uploadLimit;
  const attachLimit = limit === undefined
    ? undefined
    : formatByteLimit(limit) ?? TEXT.upload.unlimited;

  // The panel has no collapsed state of its own: closing its last tab lands
  // here, and so does the toolbar's panel toggle.
  //
  // A mode (a subagent's record, a tool block) belongs to the panel being
  // open. Leaving it set would mean the next time the panel appears it shows
  // the record that happened to be up when it was closed, and that the
  // transcript's line for that record would then toggle it *off* instead of
  // opening it — the reader closed the panel, not the record, and asking for
  // the panel back asks for its groups.
  const collapsePanel = () => {
    setWorkspaceOpen(false);
    setOpenSubagentId(undefined);
    setOpenTool(undefined);
    // A 上游文件 link is a relationship between two visible surfaces; one of
    // them going away ends it.
    setLinkedArtifactId(undefined);
    // The group belongs to the panel being open in the same way: a panel the
    // reader asked for again opens on 产物, not on the file tree they happened
    // to be browsing when they closed it.
    setPanelGroup("artifacts");
  };

  // The two column widths are published as custom properties rather than
  // written into the row here, because more than one thing has to agree on
  // each: the panel's track and the panel itself read `--panel-width`, the task
  // column's width and the full-screen panel's inset read `--d-sidebar`. Both
  // inherit, so setting them once on the shell reaches everything that needs
  // them. `--d-sidebar` carries the rendered width, not the remembered one, so
  // the inset and the column cannot disagree about what is on screen.
  outputsRef.current = state.outputs;

  // The shell publishes the width the panel is actually laid out at, not the
  // remembered reading width: the toast stack stops at the panel's edge and
  // reads the same property. Compact means no document is open in the group on
  // screen; the remembered width is still what `resize` hands back when a
  // document opens.
  const panelCompact = !panelFullscreen && panelIsCompact(state.tabs, panelGroup, {
    subagent: openSubagent !== undefined,
    tool: openTool !== undefined,
  });
  const shellStyle = {
    "--d-sidebar": `${sidebar.width}px`,
    "--panel-width": `${panelCompact ? PANEL_COMPACT_WIDTH : resize.width}px`,
  } as CSSProperties;

  // The archived row belongs to the Session page in both of its shapes. An
  // archived Session with no messages falls back to the welcome page, and the
  // row used to be drawn only on the transcript branch — so that Session had no
  // way out of the archive at all (#1686 review F1).
  const archivedBanner = sessionReadOnly(state.detail) === "archived" ? (
    <ArchivedSessionBanner
      onBack={() => openSettings("session-management")}
      onRestore={() => void restoreArchived()}
      restoring={restoringArchived}
    />
  ) : null;

  // 恢复 in place: `restoreSession` adopts the server's reply, so the detail
  // stops being archived and the banner and the composer gate follow without a
  // navigation. A failure is `mutate`'s toast, and the banner staying put is the
  // honest result of that.
  const restoreArchived = async () => {
    const detail = state.detail;
    if (detail === undefined || restoringArchived) return;
    setRestoringArchived(true);
    try {
      await actions.restoreSession(detail);
    } finally {
      setRestoringArchived(false);
    }
  };

  const openSettings = (group: SettingsGroup) => {
    setSettingsGroup(group);
    // Every way into 设置 asks for its directory: entering the surface, or
    // pressing its rail entry while the directory is folded away (#2188).
    setSettingsDirectoryEpoch((epoch) => epoch + 1);
    // 会话 / 设置 / 用户 are peers in the rail: opening one puts the other away,
    // so the user page is never buried under the settings surface.
    setAccountOpen(false);
    if (group === "skills") skillsVisited.current = true;
    if (group === "specialists") specialistsVisited.current = true;
    setSettingsOpen(true);
  };

  const openAboutUpdateCheck = () => {
    setAboutUpdateCheckPending(true);
    openSettings("about");
  };

  const closeSettings = () => {
    setSettingsOpen(false);
    // 导入 or a card's 编辑 happens on this surface, so closing it after 技能 is
    // the moment the composer's palette is known to be out of date.
    if (skillsVisited.current) {
      skillsVisited.current = false;
      setSkillsEpoch((epoch) => epoch + 1);
    }
    // The same reasoning for 专家: a disable or an edit there is the reason the
    // open Session's 专家 row can be stale.
    if (specialistsVisited.current) {
      specialistsVisited.current = false;
      setSpecialistsEpoch((epoch) => epoch + 1);
    }
  };

  // Try is a new, bound conversation with an editable draft, never an automatic Run.
  const trySpecialist = async (specialist: Specialist, prompt?: string) => {
    const current = (await listSpecialists(client)).find(row => row.id === specialist.id);
    if (!current || current.enabled === false) throw new Error(TEXT.settings.system.specialists.tryDisabled);
    const inbox = state.inboxProject ?? await ensureInbox(client);
    const created = await createSession(client, inbox.id, {
      ...newSessionRequest(),
      title: specialist.name,
      specialistId: specialist.id,
      ...(state.selectedModelId ? { settingsOverrides: { modelId: state.selectedModelId } } : {}),
    }).catch((reason: unknown) => {
      if (reason instanceof ApiRequestError && reason.code === "SPECIALIST_DISABLED") {
        throw new Error(TEXT.settings.system.specialists.tryDisabled);
      }
      throw reason;
    });
    await actions.refreshSessions();
    await actions.openSession(created.id, inbox.id);
    if (prompt !== undefined) setSpecialistSeed({ sessionId: created.id, nonce: Date.now(), text: prompt });
    closeSettings();
  };

  /** The run the 任务 tab shows: the one the reader picked, else the one that
   *  wants attention, else the newest. The tab appears for any run, so there is
   *  always something behind it when the Session has one. */
  const evolveRun = evolve.runs.find((run) => run.id === evolveRunId)
    ?? evolve.runs.find((run) => isEvolveRunLive(run))
    ?? evolve.runs[0];
  /** Retry writes a new run into the Session, so a read-only Session only
   *  gets the reason. The server enforces the same rule; this keeps the card
   *  from offering an action it knows will be refused. */
  const evolveRetryAllowed = state.detail?.archivedAt === undefined
    && !isEvidenceSessionReadOnly(state.detail);

  /** Open a run in the panel from its card in the transcript: the card should
   *  not have to open the panel first. */
  /** The research the 任务 tab shows, when its card was the way in. */
  const ideaResearch = idea.views.find((view) => view.research.id === ideaResearchId);

  const showEvolveRun = (id: string) => {
    closePanelDetail();
    setEvolveRunId(id);
    // 任务 shows one thing: a research or a legacy tree left selected would keep
    // drawing over the run the reader just asked for, and #1169 requires Evolve
    // to stay usable in a session that has both.
    setIdeaResearchId(undefined);
    setLegacyOpen(false);
    setPanelGroup("task");
    setWorkspaceOpen(true);
  };

  /** Retry a failed search from the card. The server owns the goal: this only
   *  names the failed record, so the frozen scorecard/baseline cannot be
   *  replaced by a client. A refusal is already a localized sentence when it
   *  comes from this side's own rules; anything else is reported with the
   *  card's own retry sentence rather than leaking a raw server string. */
  const retryEvolve = async (id: string) => {
    try {
      await retryEvolveRun(client, id);
      // The new run is active, so the poll picks it up; refreshing now makes
      // the replacement card appear without waiting for the next three-second
      // tick.
      await refreshEvolve();
    } catch {
      actions.toast(TEXT.evolve.retryFailed, "error");
    }
  };

  /** The same for a research's card: the panel is the 任务 tab, and the search
   *  detail steps aside for it. */
  const showIdeaResearch = (id: string) => {
    setIdeaResearchId(id);
    setEvolveRunId(undefined);
    setLegacyOpen(false);
    setPanelGroup("task");
    setWorkspaceOpen(true);
  };

  /** Resume an interrupted Idea Tree research directly from its transcript card. */
  const retryIdeaResearch = async (id: string) => {
    const sid = state.sessionId;
    if (!sid) return;
    try {
      const next = await controlIdeaResearch(client, sid, id, "continue");
      idea.apply(next, sid);
    } catch (reason: unknown) {
      actions.toast(reason instanceof Error ? reason.message : String(reason), "error");
    }
  };

  /** 会话设置's row always starts a new design. A search already in the
   *  session stays reachable through its card in the transcript, so opening
   *  the newest one here would only hide the create dialog behind a run that
   *  has nothing left to do. The composer's draft rides into the new design's
   *  task field: a sentence already written is the one the design would start
   *  from. */
  const openEvolve = (draft?: string) => {
    setEvolveCreate({ goal: evolveDraftTask(draft ?? "") });
  };

  const closeEvolveCreate = () => setEvolveCreate(undefined);

  /** The Idea Tree parameters card, opened from 会话设置's `idea-tree` row.
   *
   *  Confirming it is not a send. The card writes this conversation's parameters
   *  and then `seedIdeaTree` places the command token in the composer, where the
   *  reader completes the task and sends it — the same shape Evolve's setup
   *  dialog already uses. `goal` is whatever the composer held; a draft that is
   *  itself an Idea Tree command contributes no task, so a token can never
   *  become another token's objective. */
  const openIdeaTree = (goal = "") => {
    rememberPendingIdeaSend(undefined);
    setIdeaTreeTask(ideaTaskOf(goal));
    setIdeaTreeStart(true);
    setIdeaTreeOpen(true);
  };

  const closeIdeaTree = () => {
    setIdeaTreeStart(false);
    setIdeaTreeOpen(false);
  };

  /** Put the command token in the composer, with the task the reader already
   *  wrote under it. Nothing is sent: the send button is theirs, and it is also
   *  the only place a running turn refuses the message. */
  const seedIdeaCommand = (command: string, task: string) => {
    setIdeaTreeStart(false);
    setIdeaTreeOpen(false);
    setIdeaTreeTask("");
    setSeededCommand({ command, nonce: Date.now(), owner: landingKey(state), text: task });
  };

  /** Put a recalled sentence back when the reader's typing won the field
   *  (F35): it goes through the queue the way it came — but only while a
   *  live run is still there to queue behind (F36). Without one, a send is
   *  an execution the reader never asked for, so the sentence joins the
   *  draft instead, and the reader decides when (or whether) to send it. */
  const restoreRecalledSentence = (text: string) => {
    if (actions.recallQueuedMessage(text)) {
      actions.toast(TEXT.conversation.queuedEditLostToDraft, "info");
      return;
    }
    setSeededCommand({ nonce: Date.now(), owner: landingKey(state), appendToDraft: true, text });
    actions.toast(TEXT.conversation.queuedEditNoLiveRun, "info");
  };

  /** The pencil on a queued row: the prompt comes back to the composer as a
   *  draft to rewrite — the same channel `cancelIdeaSend` uses to hand a
   *  sentence back, so no new surface is invented. The row leaves the queue
   *  and the text comes back as one gesture (F16): sending the rewrite
   *  cannot queue the question twice, because the row is already out. The
   *  seed waits for the cancel's own answer (F22): a recall the scheduler
   *  beat (the row started running, or finished) does not put the prompt in
   *  the composer — a send from there would duplicate a run already going —
   *  so the recall reports through its refusal line and the row stays the
   *  truth on the wall. */
  const editQueuedRun = async (runId: string) => {
    const run = state.queuedRuns.find((entry) => entry.id === runId);
    if (run === undefined) return;
    // A recall never replaces a sentence the reader wrote (F31): the row
    // stays and says why, so the recall cannot take the queue's row out and
    // the draft's text away at the same time — there would be no copy of
    // either left anywhere.
    if (draftRef.current.owner === landingKey(state) && draftRef.current.hasText) {
      actions.toast(TEXT.conversation.queuedEditDraftKept, "info");
      return;
    }
    const outcome = await actions.cancelQueuedRun(runId, { silent: true });
    if (outcome !== "cancelled") return;
    // The cancel's round trip is a window the reader can type in (F33): the
    // first check saw an empty field, this one sees the words typed since.
    // The row is already gone, so the sentence is put back the way it came —
    // through the queue while a live run still exists to queue behind, and
    // into the draft when the window took the live run too (F35/F36): a
    // notice is not a copy, so either way the sentence stays reachable.
    if (draftRef.current.owner === landingKey(state) && draftRef.current.hasText) {
      restoreRecalledSentence(run.prompt);
      return;
    }
    // The same-tick backstop the send path already uses: the composer's own
    // guard decides on the field as drawn, and a refusal there is not silent
    // either — the seed's sentence goes back through the same restore path
    // (`onSeedRefused` below), so nothing the reader wrote and nothing the
    // recall carried is lost on any interleaving. `origin` names the path
    // (F41): the refusal handler restores only the queue's own recalls.
    setSeededCommand({ nonce: Date.now(), origin: "queue-recall", onlyIfEmpty: true, owner: landingKey(state), text: run.prompt });
  };

  const seedIdeaTree = () => seedIdeaCommand(IDEA_TREE_TEAM_COMMAND, ideaTreeTask);

  /** A typed Idea Tree command was waiting for the card: turn it into the token
   *  the reader sends, keeping the command they typed and the task under it. */
  const confirmIdeaSend = () => {
    // Read through the ref: the card may be calling a callback captured before a
    // cancel cleared this.
    const pending = pendingIdeaSendRef.current;
    rememberPendingIdeaSend(undefined);
    setIdeaTreeOpen(false);
    if (pending === undefined) return;
    seedIdeaCommand(ideaCommandOf(pending) ?? IDEA_TREE_TEAM_COMMAND, ideaTaskOf(pending));
  };

  /** The card was dismissed: nothing is sent and the draft comes back. */
  const cancelIdeaSend = () => {
    const pending = pendingIdeaSendRef.current;
    rememberPendingIdeaSend(undefined);
    setIdeaTreeOpen(false);
    if (pending !== undefined) setSeededCommand({ nonce: Date.now(), owner: landingKey(state), text: pending });
  };

  /**
   * A 上游文件 link inside the open artifact dialog.
   *
   * The dialog stays on the artifact the reader was reading: pressing a
   * dependency is a question about *this* document, and swapping the document
   * under the cursor would throw away the context the question came from. The
   * dependency opens beside it in the panel instead.
   *
   * The panel needs no room to itself — it is already a column of the window,
   * and opening it is what the link asks for. `panelOffset` is what keeps the
   * dialog from covering it; neither surface draws any extra chrome for the
   * link.
   */
  const openDependencyInPanel = (output: SessionArtifactOutput) => {
    setWorkspaceOpen(true);
    setPanelGroup("artifacts");
    // The panel shows one record; a child's steps or a tool block would sit
    // in front of the document the link asked for.
    setOpenSubagentId(undefined);
    setOpenTool(undefined);
    setLinkedArtifactId(output.artifact.id);
    // An open tab keeps its place and only its version moves: `openArtifact`
    // focuses a tab that is already open rather than re-reading it, which
    // would leave an older version of the dependency on screen.
    const openTab = state.tabs.tabs.find(
      (tab) => tab.artifactId === output.artifact.id,
    );
    if (openTab === undefined) {
      void actions.openArtifact(output);
      return;
    }
    actions.selectPanelTab(openTab.id);
    if (openTab.versionId !== output.version.id) {
      void actions.selectArtifactVersion(openTab.id, output);
    }
  };

  // The strip's door into the panel: `openDependencyInPanel` already focuses an
  // open tab and moves it to the requested version, which is exactly the gesture
  // a card asks for.
  openArtifactInPanelRef.current = openDependencyInPanel;

  // A turn's file row opens the workspace file itself: the panel shows the
  // files group, where a document opened from the workspace belongs, and the
  // subagent or tool detail steps aside for it as it does for a dependency.
  openWorkspaceFileRef.current = (path) => {
    setPanelGroup("files");
    setWorkspaceOpen(true);
    setOpenSubagentId(undefined);
    setOpenTool(undefined);
    void actions.openFile({ path });
  };

  // A turn's file row opens the run's change to that file. The panel is where
  // documents are read, and the comparison is another document there.
  openWorkspaceFileDiffRef.current = (runId, path) => {
    setPanelGroup("files");
    setWorkspaceOpen(true);
    setOpenSubagentId(undefined);
    setOpenTool(undefined);
    void actions.openFileDiff(runId, { path });
  };

  // The dialog only keeps its offset while the panel is still showing the
  // dependency: pointing the panel at another document or another group ends
  // the gesture, and the dialog goes back to the middle of the window.
  const activeArtifactId = state.tabs.tabs.find(
    (tab) => tab.id === state.tabs.activeTabId,
  )?.artifactId;
  const linkedToPanel = linkedArtifactId !== undefined
    && panelOpen
    && panelGroup === "artifacts"
    && activeArtifactId === linkedArtifactId;

  /** Checkpoints whose review is still queued or running. The review card
   *  reads this to draw its running line instead of an empty verdict.
   *
   *  Deliberately not a hook: this sits below the boot screens' early returns,
   *  and a hook here would change the hook order when boot settles. */
  const reviewerActive = new Set(
    state.reviewerTasks
      .filter((task) => task.status === "queued" || task.status === "running")
      .map((task) => task.toolCallId),
  );

  /** The composer is one component in two places — under the transcript, and
   *  in the middle of the welcome page — so its props are assembled once. */
  // Signing out revokes the credits provider's token, so leaving it in the
  // picker would offer a model whose every run fails with 401. The provider
  // stays in the catalog — signing back in needs no setup — it just is not
  // offered until there is an account again.
  const offeredModels = accountSession ? state.models : state.models.filter((model) => !isCreditsModel(model));
  const creditsModelSignedOut = !accountSession
    && state.models.some((model) => model.id === state.selectedModelId && isCreditsModel(model));
  /** The page this composer draws, named the way `Landing` and the transcript
   *  composer are keyed. The draft saved under it is what a mount starts from;
   *  after that the composer owns the field and reports every edit back. */
  const savedDraft = readDraft(surfaceKey);
  // #2139: what the next run will send, resolved the same way `runs/index.ts`
  // resolves it (a settings override, then the model default, then the provider)
  // and then gated the same way the request builder gates it.
  const composerThinking = effectiveThinking(
    state.detail,
    state.models.find((model) => model.id === state.selectedModelId),
    state.providers,
  );
  const composerProps: Omit<ComponentProps<typeof Composer>, "landing" | "seed" | "tag"> = {
    activeProjectId: state.activeProjectId,
    thinking: composerThinking,
    // The session's own mode, else the reader's last choice, else the project/global
  // default the service would apply — never a third "follow settings" state (#1204).
  approvalMode: state.detail?.approvalMode ?? lastApprovalMode ?? state.defaultApprovalMode ?? "ask_for_dangerous",
    // A review is something a Session does. On the welcome or draft composer
    // there is nothing to review, and the rows would answer a click by
    // returning early; they are not drawn at all.
    automaticReviewEnabled: state.sessionId === undefined ? undefined : state.reviewerSettings?.automaticReviewEnabled,
    reviewerEnabled: state.sessionId === undefined ? undefined : state.reviewerEnabled,
    // The same queued-or-running test the cards use: one notion of "a review
    // is happening now", so the menu's 停止审查 and the running lines cannot
    // disagree about whether there is anything to stop.
    reviewerRunning: state.sessionId !== undefined && reviewerActive.size > 0,
    reviewLevel: state.sessionId === undefined ? undefined : state.reviewerSettings?.level,
    onAutomaticReview: state.sessionId === undefined
      ? undefined
      : (enabled) => void actions.setAutomaticReview(enabled),
    onReviewLevel: state.sessionId === undefined
      ? undefined
      : (level) => void actions.setReviewLevel(level),
    onRunReview: state.sessionId === undefined ? undefined : () => void actions.runReview(),
    onStopReview: state.sessionId === undefined ? undefined : () => void actions.stopReview(),
    attachBlocked,
    attachLimit,
    attachments: state.attachments,
    contextReferences: state.contextReferences,
    client,
    sessionId: state.sessionId,
    // A mount starts from the sentence this page was left holding. An empty
    // record is passed as no draft at all, so the composer's own initial state
    // is what it always was for a page nobody has written on.
    initialDraft: isEmptyDraft(savedDraft) ? undefined : savedDraft,
    jwBlocked: jwReady ? undefined : TEXT.composer.jwBlocked,
    models: offeredModels,
    // Part of the props, not of one call site: the composer is drawn under the
    // transcript *and* in the middle of the welcome page, and an archived
    // Session with an empty transcript takes the second path. Passing the reason
    // only where the transcript is non-empty left that Session looking writable.
    readOnlyReason: readOnly === "archived" ? TEXT.errors.archivedComposer
      : readOnly === "evidence" ? TEXT.researchPackage.readOnly : undefined,
    onApprovalMode: (mode) => {
    // The choice is remembered before it is applied: a new conversation started
    // from this instance inherits it, and the selector on the landing page has
    // nothing else to read it from.
    rememberApprovalMode(mode);
    setLastApprovalMode(mode);
    // Unconditional: the action itself is a no-op without an open session, while
    // `state.detail` is cleared during a read, so guarding on it loses the choice
    // made in that window.
    void actions.setApprovalMode(mode);
  },
    onClearAttachments: actions.clearAttachments,
    onAddContextReferences: actions.addContextReferences,
    onRemoveContextReference: actions.removeContextReference,
    onRevealContextReference: (reference) => void actions.revealContextReference(reference),
    onClearCommand: () => setSeededCommand(undefined),
    onCreateProject: (name, externalRoot) => void actions.createProject(name, externalRoot),
    onEvolve: openEvolve,
    onIdeaTree: openIdeaTree,
    onOpenSettings: () => openSettings("models"),
    // A skill that has a setup surface opens it instead of dropping its
    // command into the draft — the same dialog 会话设置's evolve row opens.
    // The draft is the task it was going to replace.
    onPickSkill: (skill, draft) => {
      if (!isEvolveSkill(skill)) return false;
      setEvolveCreate({ goal: evolveDraftTask(draft) });
      return true;
    },
    onRemoveAttachment: actions.removeAttachment,
    onRetryAttachment: actions.retryAttachment,
    onSelectModel: (modelId) => void actions.selectModel(modelId),
    onSelectProject: (projectId) => actions.selectProject(projectId),
    onSelectSpecialist: (specialistId) => void actions.selectSpecialist(specialistId),
    onSend: sendMessage,
    onDraftChange: reportDraft,
    // An `onlyIfEmpty` seed the composer refused never landed (F35): the
    // keystroke outran the shell's report, and the sentence the seed carried
    // would vanish with the drop. Only the queue's own recalls are restored
    // (F41: `origin` is how the two paths are told apart) — the row is
    // already out, so the queue is the one place the sentence can go back
    // to. A skipped send's back-fill is not this callback's to restore: the
    // send it was waiting for already decided where the sentence belongs
    // (the surface it was written for), and re-entering it anywhere else —
    // the queue of a session the reader has since opened, above all —
    // would be a write nobody asked for. It keeps the behavior it had
    // before this PR: the reader's words stay, and the shell's own report
    // already told them the draft was not sent.
    onSeedRefused: (seed) => {
      if (seed.origin !== "queue-recall") return;
      restoreRecalledSentence(seed.text);
    },
    onStop: () => void actions.stop(),
    onUpload: (files) => void upload(files),
    // No name when the next conversation goes into no Project: the strip then
    // shows its invitation to choose one, which is what the inbox means from
    // the welcome page — 会话 is the column's word for the result, not a
    // place the user would pick.
    projectName: state.activeProject?.kind === "inbox" ? undefined : state.activeProjectName,
    projects: state.projects,
    providers: state.providers,
    running: state.running,
    seededCommand,
    selectedModelId: state.selectedModelId,
    // A seed is drawn only by the surface that created it (#1434): the
    // page and the conversation are named the way `Landing` is keyed.
    surfaceKey,
    skillsEpoch,
    specialistsEpoch,
    unavailableModel: creditsModelSignedOut
      || Boolean(state.detail?.settingsOverrides?.modelId && !state.models.some(model => model.id === state.detail?.settingsOverrides.modelId)),
    unavailableModelText: creditsModelSignedOut ? TEXT.errors.modelSignInRequired : undefined,
    selectedSpecialistId: state.detail?.specialistId,
    uploading: state.uploading,
  };

  /** Save the Session's trajectory evidence. The file is the API's own export,
   *  so it says the same thing as the previous viewer's download. A cancel is
   *  not a failure and says nothing. */
  const exportTrajectory = async (session: Session) => {
    const title = sessionTitle(session.title);
    try {
      const result = await saveTrajectoryExport({
        sessionTitle: title,
        fetchExport: (signal) => openTrajectoryExport(client, session.id, signal),
      });
      if (!result) return;
      const token = result.token;
      const bridge = token === undefined ? null : exportShellBridge();
      actions.toast(
        TEXT.trajectory.exported(result.filename),
        "info",
        token !== undefined && bridge
          ? { label: TEXT.researchPackage.openLocation, onSelect: () => { void bridge.showInFolder(token); } }
          : undefined,
      );
    } catch {
      actions.toast(TEXT.trajectory.failed, "error");
    }
  };


  // The task column and the panel are two columns of the same row, not one
  // slot with two claimants (#1634): the panel used to hide the sidebar and
  // "show sidebar" used to close the panel, so a reader could not keep the
  // session list while looking at the workspace. Each is now opened and closed
  // on its own, and the panel's width budget carries the sidebar while it is up
  // (see `panelShellReserve`).
  const taskSidebar = sidebarOpen && !narrowFoldApplies;
  const showExpand = !taskSidebar;
  const expandSidebar = () => {
    // Where the fold is what hid the column, asking for it back is the other
    // half of the trade: the panel goes and the column returns. Where both
    // columns fit, the gesture only restores the column — closing the panel
    // there would undo exactly what #1634 added (F12).
    if (narrowFoldApplies) setWorkspaceOpen(false);
    setSidebarOpen(true);
  };

  // A Hyperbot build with no usable connection gets its own screen instead of
  // a chat that fails on every message. It is dismissible, so a reader can
  // still reach 设置 › Hyperbot 连接 or use the rest of the workspace (#2173).
  if (state.hyperbot && !state.hyperbot.configured && !hyperbotGuideDismissed) {
    return (
      <>
        <HyperbotSetupScreen
          client={client}
          onConfigured={() => actions.retryBoot()}
          onOpenSettings={() => {
            setHyperbotGuideDismissed(true);
            openSettings("hyperbot");
          }}
          onSkip={() => setHyperbotGuideDismissed(true)}
          status={state.hyperbot}
        />
        <Toasts onDismiss={actions.dismissToast} toasts={state.toasts} />
      </>
    );
  }

  const shellClass = [
    "app-shell",
    "page-task",
    taskSidebar ? "" : "sidebar-hidden",
    panelOpen ? "panel-open" : "workspace-hidden",
    accountOpen ? "account-open" : "",
  ].filter(Boolean).join(" ");

  const closeAutomationTask = () => {
    setAutomationTask(undefined);
    if (panelGroup === "task" && !(legacyOpen && legacy.graph !== undefined) && ideaResearch === undefined && evolveRun === undefined) {
      setPanelGroup("artifacts");
    }
  };

  return (
    <CheckpointReplyProvider value={checkpointReply}>
      <div className={shellClass} style={shellStyle}>
        <Rail
          account={accountSession}
          accountOpen={accountOpen}
          onOpenAccount={() => {
            setSettingsOpen(false);
            setAccountOpen(true);
          }}
          onOpenSettings={() => {
            openSettings(["skills", "mcp", "specialists"].includes(settingsGroup) ? "general" : settingsGroup);
          }}
          activeCapability={settingsGroup === "skills" || settingsGroup === "mcp" || settingsGroup === "specialists" ? settingsGroup : undefined}
          onOpenCapability={openSettings}
          onSelectTask={() => {
            closeSettings();
            setAccountOpen(false);
            // 会话 is the entry named after the Session list, so selecting it
            // brings a folded column back instead of answering with the
            // surface behind it (#2188). Where the column is already up this
            // is a no-op; where the panel's fold hid it, the existing trade
            // in `expandSidebar` applies.
            expandSidebar();
          }}
          settingsOpen={settingsOpen}
        />

        {taskSidebar ? (
          <Sidebar
            actions={actions}
            onExportSession={session => {
              if (!canExportSession(session, state.projects, state.inboxProject?.id)) { actions.toast(TEXT.researchPackage.sourceUnavailable, "error"); return; }
              setPackageRequest({ kind: "export", sessionId: session.id, projectId: session.projectId });
            }}
            onExportTrajectory={exportTrajectory}
            onImportSession={() => {
              void (async () => {
                const visit = importVisit.current;
                const inbox = state.inboxProject ?? await ensureInbox(client);
                if (visit && visit === importVisit.current) setPackageRequest({ kind: "import", projectId: inbox.id });
              })();
            }}
            activeProjectId={state.activeProjectId}
            activeSessionId={state.sessionId}
            onToggleSidebar={() => setSidebarOpen(false)}
            projects={state.projects}
            inboxProjectId={state.inboxProject?.id}
            recent={state.recent}
            resize={sidebar}
            sessionRuns={state.sessionRuns}
            searchError={state.searchError}
            searchQuery={state.searchQuery}
            searchResults={state.searchResults}
            onSearch={(query) => actions.search(query)}
            onSearchMore={() => actions.searchMore()}
            searchMoreBusy={actions.searchMoreBusy}
            onSearchOpen={openSearchHit}
            onSearchPanelChange={setSearchPaletteOpen}
            sessionsByProject={state.sessionsByProject}
          />
        ) : null}

        <main aria-busy={state.loadingSession} className="main-area" data-session-id={state.sessionId} inert={panelFullscreen}>
          {showsSessionHeader({
            detail: state.detail,
            landing,
            // An archived Session or an imported evidence snapshot keeps its bar
            // even with an empty transcript: that bar is where its read-only
            // state is named (#2217 review).
            readOnly: readOnly !== undefined,
            sessionId: state.sessionId,
            view: sessionView,
          }) ? (
            <SessionBar
              actions={actions}
              detail={state.detail}
              onExpandSidebar={expandSidebar}
              onToggleWorkspace={() => setWorkspaceOpen(true)}
              // A Session outside every Project is not "in 会话": that is
              // the column's name for the list, not a place to print beside the
              // title, so the bar carries no Project at all for one.
              projectName={state.activeProject?.kind === "inbox" ? undefined : state.activeProjectName}
              sidebarCollapsed={showExpand}
              workspaceOpen={panelOpen}
              workspaceToggleAvailable={panelCanShow(resize.viewport)}
              view={sessionView}
              onViewChange={state.sessionId ? setSessionView : undefined}
              backgroundTasks={{
                onStop: background.stop,
                pending: background.pending,
                sessionId: state.sessionId,
                tasks: background.tasks,
              }}
            />
          ) : showExpand ? (
            // The welcome page has no conversation to name, but a folded sidebar
            // still needs its way back, and that control lives in this header
            // (#2217 review F1).
            <LandingHeaderToggle onExpandSidebar={expandSidebar} />
          ) : null}
          {sessionView === "trajectory" && state.sessionId !== undefined ? (
            <Trajectory
              client={client}
              model={state.detail?.modelId}
              onClose={() => setSessionView("conversation")}
              running={state.running}
              sessionId={state.sessionId}
            />
          ) : landing && !evidenceReadOnly ? (
            /* The page's category and its open topic row belong to one
               session; the key is what ends them when the session does. */
            <Landing
              composer={composerProps}
              externalSeed={specialistSeed?.sessionId === state.sessionId ? specialistSeed : undefined}
              key={landingKey(state)}
              notice={archivedBanner}
            />
          ) : (
            <>
              {/* A design the client stopped carrying says so on the card it
                  stopped at; the value is the step, and every other card
                  ignores it. Hidden while a turn runs: the refusal describes
                  the ending that already happened, and a new answer that
                  happens to stream a card of the same step must not wear that
                  ending's badge for a frame. */}
              <CheckpointRefusedProvider value={state.running ? undefined : autoContinue.refusedStep}>
                <Conversation
                  onAboutUpdateCheck={openAboutUpdateCheck}
                  onOpenConfigurationSettings={openSettings}
                  client={client}
                  detail={state.detail}
                  configuration={configuration}
                  onConfigurationChange={actions.refreshConfiguration}
                  configurationReadOnly={sessionReadOnly(state.detail) !== undefined}
                  // The failure card's 重试 re-sends the message through this
                  // app's one send entry, and says why it cannot when the
                  // composer could not send either (#1844).
                  onRetryMessage={(text, origin) => {
                    // A turn the client sent itself is retried on the client's
                    // own channel: re-sending it as the reader's message would
                    // put the impersonating bubble back.
                    if (origin === undefined) latestSend.current(text);
                    else latestAutoSend.current(text, origin);
                  }}
                  retryBlockedReason={retryBlockedReason({
                    jwReady,
                    models: offeredModels,
                    readOnly,
                    running: state.running,
                    selectedModelId: state.selectedModelId,
                  })}
                  // One card per research; the panel is where the tree and the
                  // controls live, so the card itself only opens it. These are
                  // the transcript's foot, not its header: `Conversation` draws
                  // them after the last turn, where an Evolve run card also sits.
                  // They keep their order: researches, the legacy graph that
                  // predates them, and a list that could not be read. An empty
                  // column would otherwise read as "nothing was ever started"
                  // when the sidecar is down.
                  ideaCards={idea.views.length ? <IdeaResearchCards onOpen={showIdeaResearch} onRetry={retryIdeaResearch} views={idea.views} /> : null}
                  ideaLegacy={legacy.graph ? (
                    <LegacyIdeaCard
                      graph={legacy.graph}
                      onOpen={() => { setLegacyOpen(true); setIdeaResearchId(undefined); setEvolveRunId(undefined); setPanelGroup("task"); setWorkspaceOpen(true); }}
                    />
                  ) : null}
                  ideaNotice={idea.unavailable || idea.error || legacy.error ? (
                    <p className="idea-notice" role="alert">
                      {idea.unavailable ? TEXT.ideaTree.unavailable : idea.error ?? legacy.error}
                    </p>
                  ) : null}
                  // A design the client will not carry any further says why
                  // above the searches: a stall with no card to carry the badge
                  // has nothing else on screen to say the search never started.
                  // Hidden while a turn runs, like the card's own stop badge.
                  evolve={<>
                    <EvolveStallNotice
                      busy={state.running}
                      notice={state.running ? undefined : autoContinue.notice}
                      onSend={(text) => latestSend.current(text)}
                    />
                    {/* A search keeps running after the turn that started it, so
                        its card is the last thing the conversation produced. It
                        draws nothing for a session that has no searches. */}
                    <EvolveRuns
                      onOpen={showEvolveRun}
                      onRetry={evolveRetryAllowed ? retryEvolve : undefined}
                      runs={evolve.runs}
                    />
                  </>}
                  scheduleCards={scheduleCards}
                  onOpenScheduleTask={(task) => { setAutomationTask(task); setPanelGroup("task"); setWorkspaceOpen(true); }}
                  loading={state.loadingSession}
                  onDecidePermission={decidePermission}
                  permissionHost={permissionHost}
                  onOpenArtifactPanel={openArtifactPanel}
                  onOpenSubagent={openSubagentDetails}
                  onOpenWorkspaceFile={openWorkspaceFile}
                  onOpenWorkspaceFileDiff={openWorkspaceFileDiff}
                  onPreviewArtifact={previewTurnArtifact}
                  onPublishArtifact={writableAction(state.detail, actions.publishWorkspaceArtifact)}
                  onOpenTool={openToolDetails}
                  onBranch={isEvidenceSessionReadOnly(state.detail) || state.running ? undefined : messageId => setPackageRequest({ kind: "branch", sessionId: state.detail?.id, projectId: state.detail?.projectId, messageId })}
                  onReferenceClick={openReference}
                  outputs={state.outputs}
                  executionRuns={state.executionRuns}
                  pending={state.pendingMessage}
                  pendingDeliveries={state.pendingDeliveries}
                  runs={state.runRecords}
                  reviews={state.reviews}
                  reviewerActive={reviewerActive}
                  onReview={() => void actions.reviewCheckpoint()}
                  replays={state.replays}
                  run={state.run}
                  workspaceFiles={state.panelFiles}
                />
              </CheckpointRefusedProvider>
              {archivedBanner}
          {evidenceReadOnly ? null : (
            /* The design's seat (F15): the queue card and the composer are two
                boxes stacked in one column — the card lists the queued rows
                above, and the input's top edge sits over the card's bottom
                border so the two read as one stack. With nothing queued the
                card stays away and the composer is exactly the box it always
                was. The wrapper is one element either way (only its class and
                the card toggle), so the composer beneath is never remounted
                and the draft it holds, the caret and the palette survive the
                queue emptying or filling mid-sentence. */
            <div className={state.queuedRuns.length > 0 ? "queue-seat" : "composer-seat"}>
              <div className="permission-seat" ref={setPermissionHost} />
              {state.queuedRuns.length > 0 ? (
                <QueueCard
                  onCancel={sessionReadOnly(openRecord) === undefined ? actions.cancelQueuedRun : undefined}
                  onEdit={sessionReadOnly(openRecord) === undefined ? editQueuedRun : undefined}
                  onReorder={sessionReadOnly(openRecord) === undefined ? actions.reorderQueue : undefined}
                  onSendNow={sessionReadOnly(openRecord) === undefined ? actions.sendQueuedRunNow : undefined}
                  queuedRuns={state.queuedRuns}
                />
              ) : null}
              <Composer {...composerProps} key={landingKey(state)} />
            </div>
          )}
            </>
          )}
          <ResearchPackage client={client} copyOwner={copyIdentity.owner} copyGeneration={copyIdentity.generation} copyResumed={copyIdentity.resumed} request={packageRequest} projects={state.projects} detail={state.detail} onOpen={(id, copy) => void actions.openSession(id, undefined, copy)} onRefresh={actions.refreshSessions} />
        </main>

        <WorkspacePanel
          actions={actions}
          activeGroup={panelGroup}
          artifactsLoading={state.artifactsLoading}
          files={state.panelFiles}
          onCloseDetail={closePanelDetail}
          onCollapse={collapsePanel}
          escapeStandDown={settingsOpen}
          onFullscreenChange={setPanelFullscreen}
          onReferenceClick={openReference}
          onSelectGroup={setPanelGroup}
          // The account page and the search palette are drawn below the
          // panel's full-screen layer, so the reading mode ends when either
          // opens rather than leaving them hidden under the panel.
          open={panelRequested && panelOpen}
          outputs={state.outputs}
          resize={resize}
          sessionId={state.sessionId}
          sessions={state.recent}
          subagent={openSubagent}
          subagentLoading={subagentLoading && (openSubagent?.steps.length ?? 0) === 0}
          subagentStale={subagentStale}
          task={automationTask !== undefined
            ? <AutomationPage
              client={client}
              initialTask={automationTask}
              key={`${state.sessionId}:${automationTask.id}`}
              onClose={closeAutomationTask}
              onOpenSession={(sessionId) => {
                if (sessionId !== state.sessionId) {
                  closeAutomationTask();
                  void actions.openSession(sessionId);
                }
              }}
              sessionId={state.sessionId}
              sessionTitle={state.detail?.title}
            />
            : legacyOpen && legacy.graph !== undefined
              ? <LegacyIdeaTreePanel graph={legacy.graph} onClose={() => setLegacyOpen(false)} />
              : ideaResearch !== undefined
                ? <IdeaResearchPanel
                  client={client}
                  evolveReady={evolveReady}
                  key={ideaResearch.research.id}
                  onClose={() => setIdeaResearchId(undefined)}
                  onResearchChanged={idea.apply}
                  researchId={ideaResearch.research.id}
                  sessionId={state.sessionId!}
                />
                : evolveRun === undefined ? undefined : <EvolveDetail
                  client={client}
                  key={evolveRun.id}
                  // The right panel stays mounted when hidden. Drop the card and
                  // its polling then, and while the session or task is changing.
                  columnVisible={panelOpen}
                  memory={panelRequested && state.sessionId && state.detail?.id === state.sessionId &&
                    evolveRun.sessionId === state.sessionId ? (
                      <EvolveMemoryCard
                        client={client}
                        key={state.sessionId}
                        readOnly={readOnly !== undefined}
                        refreshToken={state.detail.messages?.length ?? 0}
                        sessionId={state.sessionId}
                      />
                    ) : null}
                  onError={(message) => actions.toast(message, "error")}
                  onRunChanged={() => void refreshEvolve()}
                  run={evolveRun}
                />}
          tabs={state.tabs}
          tool={openTool}
        />
      </div>

      {accountOpen && accountSession ? (
        <AccountPage
          account={accountSession}
          onAccountChange={updateAccountSession}
          onSignOut={signOut}
          onToggleSidebar={expandSidebar}
          sidebarOpen={taskSidebar}
        />
      ) : accountOpen ? (
        // After signing out the account surface shows a grey avatar and the
        // single way back in; the workspace behind it stays usable with a
        // custom model.
        <SignedOutAccount
          onClose={() => setAccountOpen(false)}
          pending={settlingAuth}
          onBrowserSignIn={(ticket) => settleAuthTicket(ticket)}
          onSignedIn={async (session, localToken) => {
            // The panel is the account surface, so a settled sign-in swaps it
            // for the details rather than stopping on a success summary or
            // leaving for the workspace. authenticate() closes the panel on its
            // ordinary path, so it is reopened on the details afterwards.
            await authenticate(session, localToken);
            setAccountOpen(true);
          }}
        />
      ) : null}

      {settingsOpen ? (
        <SystemSettingsDialog
          directoryEpoch={settingsDirectoryEpoch}
          aboutAutoCheck={aboutUpdateCheckPending}
          onAboutAutoCheck={() => setAboutUpdateCheckPending(false)}
          onTrySpecialist={trySpecialist}
          actions={actions}
          client={client}
          group={settingsGroup}
          onClose={closeSettings}
          onGroupChange={(next) => {
            if (next === "skills") skillsVisited.current = true;
            if (next === "specialists") specialistsVisited.current = true;
            setSettingsGroup(next);
          }}
          // 设置 is where a user looks when the interface is what they cannot
          // find, so the guide's one replay lives there. The dialog has to go
          // first: the cards point at the page behind it.
          onShowGuide={() => {
            setSettingsOpen(false);
            openGuide();
          }}
          signedIn={accountSession !== undefined}
          state={state}
        />
      ) : null}

      {artifactReference ? (
        <ArtifactDialog
          client={client}
          key={`artifact:${artifactReference.reference.id}:${artifactReference.reference.version ?? ""}`}
          onClose={closeArtifactDialog}
          onOpenArtifact={openDependencyInPanel}
          onReferenceClick={openReference}
          // Portaled dialogs sit outside the shell, so the panel's width is
          // handed over as a number rather than read from `--panel-width`.
          panelOffset={linkedToPanel ? resize.width : 0}
          reference={artifactReference.reference}
          sessionId={artifactReference.sessionId}
        />
      ) : null}

      {memoryReference ? (
        <MemoryCardDialog
          client={client}
          key={`${memoryReference.reference.kind}:${memoryReference.reference.id}:${memoryReference.reference.version ?? ""}`}
          onClose={() => setMemoryReference(undefined)}
          onOpenSettings={() => {
            setMemoryReference(undefined);
            openSettings("memory");
          }}
          reference={memoryReference.reference}
          sessionId={memoryReference.sessionId}
        />
      ) : null}

      {guideOpen ? <Guide onClose={closeGuide} onStep={guideStep} /> : null}

      {ideaTreeOpen ? (
        <IdeaTreeOverrideDialog
          client={client}
          onClose={pendingIdeaSend === undefined ? closeIdeaTree : cancelIdeaSend}
          // Both paths seed the command token; neither sends. The settings row's
          // confirm is also the write, so it needs a Session open.
          onConfirm={pendingIdeaSend === undefined
            ? (ideaTreeStart && state.detail?.id !== undefined ? seedIdeaTree : undefined)
            : confirmIdeaSend}
          sessionId={state.detail?.id}
          seedsCommand={pendingIdeaSend === undefined && ideaTreeStart}
        />
      ) : null}

      {evolveCreate === undefined ? null : (
        <EvolveCreateDialog
          activeRun={evolve.runs.some((run) => isEvolveRunLive(run))}
          archived={sessionReadOnly(state.detail) === "archived"}
          error={evolve.error}
          initialAlgorithm={evolveCreate.algorithm}
          initialCheckpointMode={evolveCreate.checkpointMode}
          initialGoal={evolveCreate.goal}
          initializing={evolve.initializing}
          onClose={closeEvolveCreate}
          onGenerateDirection={state.detail
            ? (task, signal) => draftEvolveDirection(client, state.detail!.id, task, signal)
            : undefined}
          onInitialize={() => void evolve.initialize()}
          onRefreshStatus={evolve.refreshStatus}
          onOfflineCdr={state.detail && evolveRetryAllowed ? async () => {
            const run = await startOfflineCdr(client, state.detail!.id);
            closeEvolveCreate();
            showEvolveRun(run.id);
            await refreshEvolve();
          } : undefined}
          onSend={(command, direction) => {
            closeEvolveCreate();
            // The flags become a token in the composer, the task the sentence
            // after it, and the confirmed parameters ride with the token until
            // the user sends. The message leaves when the user says so, not
            // when the dialog closes: the design usually needs a sentence of
            // its own added after the task.
            const draft = splitEvolveCommand(command);
            setSeededCommand({
              command: draft.command,
              direction,
              nonce: Date.now(),
              owner: landingKey(state),
              text: draft.goal,
            });
          }}
          running={state.running}
          status={evolve.status}
        />
      )}

      {/* The whole window is the drop target, so the whole window is what has
          to say so. It is drawn only while a file is actually over the app,
          and it repeats the reason when there is no session — a drop that does
          nothing is the one outcome the user cannot diagnose. */}
      {dragging ? (
        <div className="drop-overlay">
          <div className={`drop-card${canUpload ? "" : " is-blocked"}`}>
            <span className="drop-mark" aria-hidden="true">{canUpload ? "⬇" : "⊘"}</span>
            <strong className="drop-title">
              {canUpload ? TEXT.upload.dropTitle : attachBlocked}
            </strong>
            {canUpload ? <span className="drop-body">{TEXT.upload.dropBody(attachLimit)}</span> : null}
          </div>
        </div>
      ) : null}

      <Toasts onDismiss={actions.dismissToast} toasts={state.toasts} />

      {/* Rendered whenever chat is gated — including the "shell
          present but no verdict yet" case, so a disabled composer is always
          explained. Right-bottom overlay, out of the layout's way. */}
      {!jwReady ? (
        <div className="jw-banner" role="status">
          <span className="spinner" style={{ width: 14, height: 14 }} aria-hidden="true" />
          <div className="jw-banner-body">
            <strong>{TEXT.jiuwen.starting}</strong>
            <span>
              {jiuwenState?.message ?? TEXT.jiuwen.preparing}
              {jiuwenState?.elapsed !== undefined ? ` (${jiuwenState.elapsed}s)` : ""}
            </span>
          </div>
        </div>
      ) : null}

      {state.confirm ? (
        <ConfirmDialog
          onDismiss={actions.dismissConfirm}
          request={state.confirm}
          restoreFocus={() => typeof document !== "undefined" && typeof document.querySelector === "function"
            ? document.querySelector<HTMLElement>(".side-new-split > .side-new")
            : null}
        />
      ) : null}

      <FeedbackDialog client={client} />
    </CheckpointReplyProvider>
  );
}
