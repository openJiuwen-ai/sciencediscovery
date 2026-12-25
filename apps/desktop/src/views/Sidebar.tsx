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

import { useEffect, useRef, useState } from "react";

import { commitsOnEnter } from "../app/ime-enter.js";
import { PANEL_NUDGE_STEP, PANEL_NUDGE_STRIDE, SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH } from "../app/panel-width.js";
import type { SidebarResize } from "../app/use-sidebar-width.js";
import type { WorkspaceActions } from "../app/use-workspace.js";
import { sessionBackgroundStatus } from "../app/background-tasks.js";
import { byRecency, untitled } from "../app/session-order.js";
import { formatStars, REPO_URL, useGithubStars } from "../app/use-github-stars.js";
import { openFeedbackTab } from "../feedback/open.js";
import type { Project, Session, SessionActiveRun, WorkbenchSearchResponse, WorkbenchSearchResult } from "../api/types.js";
import { hasOpenSurface } from "./dialog-escape.js";
import { SearchDialog, type SearchKindFilter } from "./SearchDialog.js";
import { TEXT } from "../text.js";
import { NewProjectDialog } from "./NewProjectDialog.js";
import { RowMenu, type MenuState } from "./RowMenu.js";
import { sessionTitle } from "../app/session-title.js";
import { SidebarToggle } from "./SidebarToggle.js";

const searchIcon = new URL("../assets/icons/search.svg", import.meta.url).href;
const newSessionIcon = new URL("../assets/icons/new-session.svg", import.meta.url).href;
const migrationIcon = new URL("../assets/icons/migration.svg", import.meta.url).href;

const feedbackComposeIcon = (
  <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="14">
    <path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
    <path d="M18.4 2.6a1.9 1.9 0 0 1 2.7 2.7l-8.7 8.7-3.4.7.7-3.4z" />
  </svg>
);

const feedbackHistoryIcon = (
  <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="14">
    <path d="M3 12a9 9 0 1 0 9-9 9.8 9.8 0 0 0-6.7 2.7L3 8" />
    <path d="M3 3v5h5" />
    <path d="M12 7v5l4 2" />
  </svg>
);

/** One rename in progress, whichever kind of row it started from. A Project
 *  and a Session both rename from a double-click and from their `⋯` menu, and
 *  only one field is open at a time, so the two share a piece of state. */
type Renaming =
  | { kind: "project"; project: Project; value: string }
  | { kind: "session"; session: Session; value: string };

interface Props {
  actions: WorkspaceActions;
  /** The field asks the workspace to run `GET /api/search`. The field is drawn
   *  only when this is given: a column rendered without a workspace has nothing
   *  to search. */
  onSearch?: (query: string) => void;
  /** Ask for the next page of the current query. */
  onSearchMore?: () => void;
  /** The next page is in flight. */
  searchMoreBusy?: boolean;
  /** A result was chosen: a Session opens, a Project switches, an artifact opens. */
  onSearchOpen?: (result: WorkbenchSearchResult) => void;
  /** Whether the palette is open. It floats over the workspace below the
   *  panel's full-screen layer, so the shell stands that mode down while it
   *  is up; the unmount report keeps a palette from outliving its column. */
  onSearchPanelChange?: (open: boolean) => void;
  onExportSession?: (session: Session) => void;
  onExportTrajectory?: (session: Session) => void;
  onImportSession?: () => void;
  /** Narrow screen drawer: the aside is an overlay, the splitter is not drawn,
   *  and choosing a Session asks the shell to close it. */
  drawer?: boolean;
  /** Called after choosing a Session or starting one; only the drawer uses it. */
  onNavigate?: () => void;
  /** The Project of the open Session, for the fold's highlight. */
  activeProjectId?: string;
  activeSessionId?: string;
  onToggleSidebar?: () => void;
  /** The Projects the user made, oldest first. The inbox is not among them:
   *  its Sessions are the `recent` list, and it gets no fold. */
  projects: Project[];
  /** The inbox Project's id, so a Session in a Project can be moved back to 会话. */
  inboxProjectId?: string;
  /** The Sessions that belong to no Project, newest first. */
  recent: Session[];
  /** Every Session's own unfinished run, keyed by Session id. A row shows its
   *  own run whether or not it is the open Session, so switching conversations
   *  does not hide a background turn. */
  sessionRuns?: Record<string, SessionActiveRun | undefined>;
  /** What `GET /api/search` answered for the current query, if anything. */
  searchResults?: WorkbenchSearchResponse;
  /** Why the last search failed, when it did. */
  searchError?: string;
  /** The query the results belong to; the field is controlled from the workspace. */
  searchQuery?: string;
  /** The column's width and the splitter's callbacks. The width is owned by the
   *  shell, because the panel's budget and the full-screen inset read the same
   *  number; the column only renders the handle that changes it. */
  resize: SidebarResize;
  sessionsByProject: Record<string, Session[]>;
}

/**
 * What the row's menu offers for archiving, and what has to be said before the
 * click.
 *
 * Kept as a function of the Session and the run state rather than inline in the
 * menu, because "an archived Session offers 恢复", "a running one offers
 * neither", and "archiving is not fully undone by 恢复" are the three rules a
 * reviewer will check, and a portal is a poor place to check them.
 */
export function archiveActionFor(
  session: Pick<Session, "archivedAt">,
  running: boolean,
): { disabled: boolean; hint?: string; label: string; note?: string } {
  if (running) return { disabled: true, label: TEXT.menu.archive, note: TEXT.errors.archiveBlockedByRun };
  // Archiving tears the Session's scientific-environment kernels down and drops
  // persistent memory that was not written to disk; 恢复 clears `archivedAt` and
  // nothing else. The confirmation dialog was removed on purpose — archiving is
  // reversible enough to need no gate — so the consequence is a `hint`: shown
  // while the pointer is on 归档, not left sitting in the menu.
  if (session.archivedAt !== undefined) return { disabled: false, label: TEXT.menu.restore };
  return { disabled: false, label: TEXT.menu.archive, hint: TEXT.errors.archiveTearsDownKernel };
}

export interface MoveTarget {
  id: string;
  label: string;
}

/**
 * What the Session row's 移动到项目 entry offers, and when it is inert.
 *
 * Mirrors what the service refuses (`moveSession`): a read-only snapshot, an
 * archived Session, an active run, or an external-workspace Project on either
 * side. The same function feeds the menu's standing note.
 */
export function moveActionFor(
  session: Pick<Session, "archivedAt" | "researchSnapshot">,
  running: boolean,
  targets: readonly MoveTarget[],
  sourceExternal = false,
): { disabled: boolean; note?: string; targets: readonly MoveTarget[] } {
  if (session.archivedAt !== undefined) {
    return { disabled: true, note: TEXT.errors.moveBlockedArchived, targets };
  }
  const snapshot = session.researchSnapshot;
  if (snapshot && (snapshot.role === "imported_snapshot" || snapshot.state !== "ready")) {
    return { disabled: true, note: TEXT.errors.moveBlockedReadOnly, targets };
  }
  if (running) return { disabled: true, note: TEXT.errors.moveBlockedByRun, targets };
  if (sourceExternal) return { disabled: true, note: TEXT.errors.moveBlockedExternal, targets };
  if (targets.length === 0) return { disabled: true, note: TEXT.errors.moveNoTargets, targets };
  return { disabled: false, targets };
}

function basename(session: Session): string {
  return sessionTitle(session.title);
}

/** The local calendar date of an instant, as a whole-day index. Reading the
 *  local components and normalizing them to UTC keeps a DST change from turning
 *  one calendar day into 23 or 25 hours. */
function calendarDay(time: number): number {
  const date = new Date(time);
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

/** The row's relative stamp: 15:46 today, then 昨天, 1天前, 3天前, 1周前. */
export function stamp(
  session: Pick<Session, "createdAt" | "updatedAt">,
  now = Date.now(),
): string {
  const raw = session.updatedAt ?? session.createdAt;
  const time = Date.parse(raw);
  if (Number.isNaN(time)) return "";
  const days = Math.round((calendarDay(now) - calendarDay(time)) / 86_400_000);
  // "Today" is the same local calendar date, not "under 24 hours": 22:00
  // yesterday and 15:46 today must not both read as a bare clock time.
  if (days <= 0) return new Date(time).toLocaleTimeString(TEXT.languageTag, { hour: "2-digit", minute: "2-digit" });
  if (days === 1) return TEXT.workspace.yesterday;
  if (days < 7) return TEXT.workspace.daysAgo(days);
  return TEXT.workspace.weeksAgo(Math.floor(days / 7));
}

const PAGE_SIZE = 6;

/**
 * The rows a folded list shows: its first page, plus the open Session when
 * that one sits deeper in the list.
 *
 * The open Session is the row the reader is already using, so folding it away
 * would make the column disagree with the page beside it. It is appended
 * rather than inserted, which leaves the first page in its recency order and
 * never pushes a newer row out to make room.
 */
function foldPage(sessions: readonly Session[], activeSessionId: string | undefined): readonly Session[] {
  const first = sessions.slice(0, PAGE_SIZE);
  if (activeSessionId === undefined || first.some((session) => session.id === activeSessionId)) return first;
  const active = sessions.find((session) => session.id === activeSessionId);
  return active === undefined ? first : [...first, active];
}

/** How many rows a folded list holds back; zero means it fits on one page. */
function hiddenCount(sessions: readonly Session[], activeSessionId: string | undefined): number {
  return sessions.length - foldPage(sessions, activeSessionId).length;
}

/**
 * The session column: 科研会话, one way in, then two lists that say what a
 * Session belongs to.
 *
 * 项目 comes first — every Project the user made is a fold with its own `+`,
 * which starts a Session inside it. Below it, 会话 holds the conversations
 * that belong to no Project: the inbox's Sessions, where the top button and the
 * first message land. That distinction is the point of the screen: a
 * conversation is standalone until someone puts it in a Project, and a Project
 * exists because someone named one. Until now the app invented a single
 * 我的工作区 and filed everything under it, so the column could not say either
 * thing.
 *
 * This column used to end with a 会话 section that held nothing but a running
 * Session, if any. 会话 takes its place, and the running Session keeps its
 * spinner on its own row instead of being listed twice.
 */
/** The key the header advertises: ⌘K on a Mac, Ctrl+K elsewhere. Both open the
 *  search — the listener accepts `metaKey` or `ctrlKey` — so this names the one
 *  the platform's readers expect rather than narrowing what works (#1864). */
export function searchShortcutLabel(
  platform: string | undefined = typeof navigator === "undefined" ? "" : navigator.platform,
): string {
  return /mac/iu.test(platform ?? "") ? "⌘K" : "Ctrl+K";
}

export function Sidebar({
  actions,
  onExportSession,
  onExportTrajectory,
  onImportSession,
  activeProjectId,
  activeSessionId,
  onToggleSidebar,
  drawer = false,
  onNavigate,
  projects,
  inboxProjectId,
  recent,
  resize,
  sessionRuns,
  searchError,
  searchQuery = "",
  searchResults,
  onSearch,
  onSearchMore,
  searchMoreBusy,
  onSearchOpen,
  onSearchPanelChange,
  sessionsByProject,
}: Props) {
  const [menu, setMenu] = useState<MenuState>();
  const feedbackTrigger = useRef<HTMLButtonElement>(null);
  const feedbackMenuOpen = menu?.className === "feedback-menu";

  const openFeedbackMenu = (trigger: HTMLButtonElement, initialFocus: "first" | "last") => {
    const rect = trigger.getBoundingClientRect();
    const activate = (tab: "compose" | "history") => {
      // The dialog remembers what had focus when it renders. Hand it the entry
      // rather than the item that is about to unmount, so closing returns the
      // focus to the entry instead of body.
      feedbackTrigger.current?.focus();
      openFeedbackTab(tab);
    };
    setMenu({
      above: true,
      anchor: trigger,
      className: "feedback-menu",
      initialFocus,
      items: [
        { icon: feedbackComposeIcon, label: TEXT.feedback.tab.compose, onSelect: () => activate("compose") },
        { icon: feedbackHistoryIcon, label: TEXT.feedback.tab.history, onSelect: () => activate("history") },
      ],
      keyboard: true,
      width: rect.width,
      x: rect.left,
      y: rect.top,
    });
  };
  const [renaming, setRenaming] = useState<Renaming>();
  const [creating, setCreating] = useState(false);
  /** Folded-up Projects, by id. Empty means every fold is open — the state a
   *  column of two or three Projects should start in — and a Project created
   *  later inherits it without being added anywhere. */
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  /** Which lists have been asked to show past their first page, keyed by the
   *  list (`recent` or a Project id), so one long list does not unfold the
   *  others. */
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const stars = useGithubStars();
  /** Whether the sidebar Search row has opened the workspace dialog. */
  const [searchOpen, setSearchOpen] = useState(false);

  // The shell ends the panel's full screen while this palette is open: the
  // palette is drawn below that layer and would otherwise sit under the panel.
  useEffect(() => {
    onSearchPanelChange?.(searchOpen);
    return () => { onSearchPanelChange?.(false); };
  }, [onSearchPanelChange, searchOpen]);
  /** 全部 groups every hit by kind; a kind shows only that kind. */
  const [searchKind, setSearchKind] = useState<SearchKindFilter>("all");

  // A single click in the drawer chooses a Session and closes the drawer, but
  // the second press of a double-click is the rename gesture. Waiting out the
  // double-click before choosing lets the rename field open instead of the
  // drawer unmounting on the first click (#2205 review).
  const clickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelSessionClick = () => {
    if (clickTimer.current !== null) {
      clearTimeout(clickTimer.current);
      clickTimer.current = null;
    }
  };
  useEffect(() => cancelSessionClick, []);
  const selectSession = (session: Session) => {
    if (!onNavigate) {
      void actions.openSession(session.id, session.projectId);
      return;
    }
    cancelSessionClick();
    clickTimer.current = setTimeout(() => {
      clickTimer.current = null;
      onNavigate();
      void actions.openSession(session.id, session.projectId);
    }, 300);
  };
  const startRenaming = (session: Session) => {
    cancelSessionClick();
    setRenaming({ kind: "session", session, value: sessionTitle(session.title) });
  };

  // The drawer takes the focus when it opens and gives it back when it closes,
  // so a keyboard reader is not left on the page behind the overlay.
  const asideRef = useRef<HTMLElement>(null);
  const asideOpener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!drawer) return;
    if (typeof document !== "undefined" && typeof HTMLElement !== "undefined") {
      const active = document.activeElement;
      asideOpener.current = active instanceof HTMLElement ? active : null;
    }
    asideRef.current?.focus?.();
    return () => {
      const opener = asideOpener.current;
      asideOpener.current = null;
      if (opener !== null && opener.isConnected) opener.focus();
    };
  }, [drawer]);

  /** Closing is one gesture wherever it starts — ×, the overlay, Escape: the
   *  query clears. The focus goes back to what opened the dialog, and the dialog
   *  itself is the only owner of that (it captured the opener when it mounted);
   *  a second restore here would fight it, and would also pull the focus back
   *  when a hit is picked and the app is about to move the reader. */
  const closeSearch = () => {
    setSearchOpen(false);
    setSearchKind("all");
    onSearch?.("");
  };

  useEffect(() => {
    // The shortcut is bound to the window, and a renderer that has none (the
    // component tests render on react-test-renderer) has nothing to bind to.
    if (typeof document === "undefined") return;
    // The palette shortcut every editor uses: Cmd+K on macOS, Ctrl+K elsewhere.
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k") return;
      // A dialog above owns the keyboard: opening the search under it would
      // put the focus in a field the reader cannot see, and the visible dialog
      // would lose its clicks. Escape closes that dialog first. The predicate
      // reads the shared stack *and* the document, because the settings page
      // and several other dialogs never register in the stack.
      if (hasOpenSurface()) return;
      event.preventDefault();
      setSearchOpen(true);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const anchor = (event: { clientX: number; clientY: number }) => ({
    x: event.clientX,
    y: event.clientY,
  });

  /** Fold a Project away, or bring it back. Unfolding shows the page a
   *  Project starts with: asking a list to show past its page is a one-off
   *  look at that list, not a property of the Project (Issue #2296). The two
   *  state sets are independent, so they are updated separately — never one
   *  from inside the other's updater. */
  const toggleFold = (id: string) => {
    setFolded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setExpanded((current) => {
      if (!current.has(id)) return current;
      const next = new Set(current);
      next.delete(id);
      return next;
    });
  };

  const showAll = (key: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      next.add(key);
      return next;
    });

  const commitRename = (next: Renaming) => {
    const name = next.value.trim();
    setRenaming(undefined);
    if (name === "") return;
    if (next.kind === "project") {
      // A Project's name is shown exactly as stored, so the comparison is
      // against the row the reader is looking at.
      if (name !== next.project.name) void actions.renameProject(next.project, name);
      return;
    }
    // The sentinel is the service's name for "nobody has named this". Storing
    // it as a Session's name would make a conversation the column and 会话
    // are built not to list: the row would leave the sidebar while its
    // messages stayed. 未命名会话 is what the field shows for an unnamed
    // Session, and Enter on that text is not a rename to it either.
    if (untitled(name)) return;
    // Compared against what the field showed, not what the service stored: an
    // untouched field on an unnamed Session holds 未命名会话, and Enter without
    // an edit is not a rename to that phrase.
    if (name !== sessionTitle(next.session.title)) void actions.renameSession(next.session, name);
  };

  /** The field is the same for both rows; only the value being edited differs. */
  const editValue = (value: string) =>
    setRenaming((current) => (current === undefined ? current : { ...current, value }));

  const renameField = (next: Renaming) => (
    <input
      autoFocus
      className="side-rename-input"
      onBlur={() => commitRename(next)}
      onChange={(event) => editValue(event.target.value)}
      onKeyDown={(event) => {
        if (commitsOnEnter(event)) commitRename(next);
        if (event.key === "Escape") {
          // Keep the drawer open: Escape leaves the inline rename first and
          // the surface only closes on a second press (#2205 review).
          event.stopPropagation();
          setRenaming(undefined);
        }
      }}
      value={next.value}
    />
  );

  const sessionRow = (session: Session) => {
    const active = session.id === activeSessionId;
    const editing = renaming?.kind === "session" && renaming.session.id === session.id;
    const activeRun = sessionRuns?.[session.id];
    const backgroundState = sessionBackgroundStatus(session.background);
    // The Session's own state, not the open view's: a background run keeps its
    // indicator, and its 归档 entry is inert for the same reason. One read for
    // the menu's four uses, so the label, hint and note cannot disagree.
    const archive = archiveActionFor(session, activeRun !== undefined);
    const sourceExternal = projects.find((project) => project.id === session.projectId)?.workspaceKind === "external";
    const moveTargets: MoveTarget[] = [
      ...projects
        .filter((project) => project.id !== session.projectId && project.workspaceKind !== "external")
        .map((project) => ({ id: project.id, label: project.name })),
      ...(inboxProjectId !== undefined && inboxProjectId !== session.projectId
        ? [{ id: inboxProjectId, label: TEXT.sidebar.recent }]
        : []),
    ];
    const move = moveActionFor(session, activeRun !== undefined, moveTargets, sourceExternal);
    return (
      <div className={`side-row side-sub${active ? " is-active" : ""}`} key={session.id}>
        <button
          className="side-session"
          onClick={() => selectSession(session)}
          // Double-click is the design's own rename gesture; the `⋯` menu
          // beside the name opens the same field, which keeps it discoverable.
          onDoubleClick={() => startRenaming(session)}
          title={`${basename(session)} · ${TEXT.sidebar.renameHint}`}
          type="button"
        >
          {editing ? renameField(renaming) : <span className="side-session-name">{basename(session)}</span>}
          {/* The run belongs to this Session, not to a section of its own: a
              second row for it would be the same conversation listed twice.
              One indicator per row: the server already reduced concurrent runs
              to the most actionable one. */}
          {activeRun === undefined ? null : (
            <span
              aria-label={TEXT.sidebar.runStatus[activeRun.status]}
              className={activeRun.status === "running"
                ? "side-spinner"
                : `side-run-indicator side-run-${activeRun.status}`}
              role="img"
              title={TEXT.sidebar.runStatus[activeRun.status]}
            >
              {activeRun.status === "blocked" ? "!" : null}
            </span>
          )}
          {backgroundState === undefined ? null : (
            <span
              aria-label={TEXT.sidebar.backgroundStatus[backgroundState]}
              className={`side-bg-status is-${backgroundState}`}
              role="img"
              title={TEXT.sidebar.backgroundStatus[backgroundState]}
            >
              {backgroundState === "running" && activeRun === undefined ? (
                <span aria-hidden="true" className="side-bg-spinner" />
              ) : null}
              {backgroundState === "blocked" ? <span aria-hidden="true" className="side-bg-mark">!</span> : null}
              {backgroundState === "paused" ? <span aria-hidden="true" className="side-bg-mark">Ⅱ</span> : null}
            </span>
          )}
          {editing ? null : <span className="side-session-time">{stamp(session)}</span>}
        </button>
        <div className="side-actions">
          <button
            aria-label={TEXT.sessionBar.sessionMenu}
            className="side-mini-button"
            onClick={(event) =>
              setMenu({
                ...anchor(event),
                items: [
                  {
                    icon: "✎",
                    label: TEXT.menu.rename,
                    onSelect: () => setRenaming({ kind: "session", session, value: sessionTitle(session.title) }),
                  },
                  {
                    // A folder with an arrow: filing the Session somewhere else.
                    icon: (
                      <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="15">
                        <path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
                        <path d="M12 11v5m-2.5-2.5L12 16l2.5-2.5" />
                      </svg>
                    ),
                    disabled: move.disabled,
                    ...(move.disabled ? {} : {
                      submenu: move.targets.map((target) => ({
                        label: target.label,
                        onSelect: () => void actions.moveSession(session, target.id),
                      })),
                    }),
                    label: TEXT.menu.moveToProject,
                  },
                  // Archiving is reversible — the Session waits in 设置 → 会话管理
                  // and can be restored — so it runs without a confirmation
                  // dialog. What it does *not* give back is a hint on this entry,
                  // shown while the pointer is on it; a run in progress is refused
                  // by the service with a 409, and that one is the menu's `note`,
                  // because it is why the entry is inert.
                  {
                    disabled: archive.disabled,
                    ...(archive.hint !== undefined ? { hint: archive.hint } : {}),
                    // A box with its lid, the same "put it away, it can come
                    // back" idea as the 会话管理 page it lands on. Drawn inline
                    // like the export glyph: the design has no icon font.
                    icon: (
                      <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="15">
                        <rect height="4" rx="1" width="18" x="3" y="4" />
                        <path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8" />
                        <path d="M10 12h4" />
                      </svg>
                    ),
                    label: archive.label,
                    onSelect: () => {
                      if (session.archivedAt === undefined) actions.archiveSession(session);
                      else actions.restoreSession(session);
                    },
                  },
                  ...(onExportSession || onExportTrajectory ? [{
                    icon: <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4" /></svg>,
                    label: TEXT.menu.export,
                    submenu: [
                      ...(onExportSession ? [{
                        icon: <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4" /></svg>,
                        label: TEXT.researchPackage.export,
                        onSelect: () => onExportSession(session),
                      }] : []),
                      ...(onExportTrajectory ? [{
                        icon: <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12h4l2.5-6 4 12 2.5-6H21" /></svg>,
                        label: TEXT.trajectory.export,
                        onSelect: () => onExportTrajectory(session),
                      }] : []),
                    ],
                  }] : []),
                  {
                    icon: "🗑",
                    label: TEXT.menu.delete,
                    onSelect: () => void actions.deleteSession(session),
                  },
                ],
                ...((archive.note ?? move.note) !== undefined ? { note: archive.note ?? move.note } : {}),
              })
            }
            title={TEXT.sessionBar.sessionMenu}
            type="button"
          >
            ⋯
          </button>
        </div>
      </div>
    );
  };

  /** A page of Sessions, then the number still behind it — the rule in every
   *  list here, so a Project with a year of history cannot bury the one below
   *  it. The control names what pressing it adds, so the cut cannot read as
   *  Sessions that were deleted (Issue #1348). */
  const sessionList = (key: string, sessions: readonly Session[]) => {
    const ordered = byRecency(sessions);
    const shown = expanded.has(key) ? ordered : foldPage(ordered, activeSessionId);
    const hidden = ordered.length - shown.length;
    return (
      <>
        {shown.map((session) => sessionRow(session))}
        {hidden > 0 ? (
          <button className="side-more" onClick={() => showAll(key)} type="button">
            {TEXT.sidebar.showMore(hidden)}
          </button>
        ) : null}
      </>
    );
  };

  return (
    <>
      <aside
        aria-label={drawer ? TEXT.sidebar.title : undefined}
        className={drawer ? "sidebar is-drawer" : "sidebar"}
        ref={asideRef}
        role={drawer ? "dialog" : undefined}
        tabIndex={drawer ? -1 : undefined}
      >
      <div className="side-head">
        <span className="side-title">{TEXT.sidebar.title}</span>
        {onToggleSidebar ? <SidebarToggle onClick={onToggleSidebar} open /> : null}
      </div>

      <div className="side-new-split"><button className="side-new" onClick={() => {
        onNavigate?.();
        actions.newSession();
      }} type="button">
        <img alt="" aria-hidden="true" src={newSessionIcon} />
        <span>{TEXT.sidebar.newTask}</span>
      </button>
        <button className="side-new side-import-button" onClick={() => {
          onNavigate?.();
          onImportSession?.();
        }} type="button">
          <img alt="" aria-hidden="true" src={migrationIcon} /><span>{TEXT.researchPackage.import}</span>
        </button>
        {onSearch === undefined ? null : (
          <button
            aria-keyshortcuts="Control+K Meta+K"
            aria-label={TEXT.sidebar.searchLabel}
            className="side-new side-search-entry"
            onClick={() => setSearchOpen(true)}
            title={TEXT.sidebar.searchLabelWithShortcut(searchShortcutLabel())}
            type="button"
          >
            <img alt="" aria-hidden="true" src={searchIcon} />
            <span>{TEXT.sidebar.searchLabel}</span>
          </button>
        )}

      </div>

      <div className="side-scroll">
        <div className="side-label side-label-row">
          <span>{TEXT.sidebar.project}</span>
          <button
            aria-label={TEXT.sidebar.newProject}
            className="side-mini-button is-add"
            onClick={() => setCreating(true)}
            title={TEXT.sidebar.newProject}
            type="button"
          >
            {/* The same glyph as 新建会话 and the Project row's `+`, not a text
              * glyph: a `+` set in the font paints ~10px of ink beside a 16px
              * stroked icon, which is what made this one look smaller (#2213). */}
            <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" viewBox="0 0 24 24" width="16">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
        </div>
        {projects.length === 0 ? <div className="side-empty">{TEXT.sidebar.noProjects}</div> : null}
        {projects.map((project) => {
          const open = !folded.has(project.id);
          const sessions = sessionsByProject[project.id] ?? [];
          // A folded Project says its own rule above the page, so the size of
          // the cut is visible before the control is pressed. Once expanded
          // there is no rule to state.
          const foldedPage = open && !expanded.has(project.id) && hiddenCount(sessions, activeSessionId) > 0;
          const editing = renaming?.kind === "project" && renaming.project.id === project.id;
          return (
            <div key={project.id}>
              <div
                className={`side-row side-project${open ? " is-open" : ""}${project.id === activeProjectId ? " is-active" : ""}`}
              >
                {editing ? (
                  <div className="side-project-toggle">{renameField(renaming)}</div>
                ) : (
                  <button
                    aria-expanded={open}
                    className="side-project-toggle"
                    onClick={() => toggleFold(project.id)}
                    // The same gesture a Session has: a Project's name is the
                    // one piece of it the user chose, and the `⋯` menu opens the
                    // same field for anyone who does not guess double-click.
                    onDoubleClick={() => setRenaming({ kind: "project", project, value: project.name })}
                    title={`${project.name} · ${TEXT.sidebar.renameHint}`}
                    type="button"
                  >
                    <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="15">
                      <path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
                    </svg>
                    <span className="label">{project.name}</span>
                    {/* No chevron beside the name: the name itself is the fold
                        control. `aria-expanded` above carries the state, so a
                        `^`/`v` glyph beside it would only repeat what the row
                        already says — and fold the name's own reading. */}
                  </button>
                )}
                <div className="side-actions">
                  <button
                    aria-label={TEXT.sidebar.newSessionInProject(project.name)}
                    className="side-mini-button is-add"
                    onClick={() => {
                      onNavigate?.();
                      actions.newSession(project.id);
                    }}
                    title={TEXT.sidebar.newSessionInProject(project.name)}
                    type="button"
                  >
                    {/* The same glyph as 新建会话, not a larger `+`: a text glyph
                      * is sized by the font and paints ~10px of ink next to a
                      * 16px stroked icon, which is what made this one look
                      * smaller (#1708). */}
                    <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" viewBox="0 0 24 24" width="16">
                      <path d="M12 5v14M5 12h14" />
                    </svg>
                  </button>
                  <button
                    aria-label={TEXT.sidebar.projectMenu}
                    className="side-mini-button"
                    onClick={async (event) => {
                      const anchored = anchor(event);
                      // Moving a healthy folder is not an everyday action: the
                      // item is offered when the folder is unusable, which is
                      // the case it recovers from. The server additionally
                      // refuses while a run is bound to the old folder.
                      const status = project.workspaceKind === "external"
                        ? await actions.projectWorkspaceStatus(project)
                        : undefined;
                      const canReassign = project.workspaceKind === "external"
                        && (status === undefined || !status.exists || !status.writable);
                      setMenu({
                        ...anchored,
                        items: [
                          ...(project.workspaceKind === "external" ? [
                            {
                              icon: "📂",
                              label: TEXT.projectFolders.open,
                              onSelect: () => void actions.openProjectFolder(project),
                            },
                            ...(canReassign ? [{
                              icon: "🔁",
                              label: TEXT.projectFolders.reassign,
                              onSelect: () => void actions.reassignProjectFolder(project),
                            }] : []),
                          ] : []),
                          {
                            icon: "✎",
                            label: TEXT.menu.rename,
                            onSelect: () => setRenaming({ kind: "project", project, value: project.name }),
                          },
                          {
                            icon: "🗑",
                            label: TEXT.menu.delete,
                            onSelect: () => actions.deleteProject(project),
                          },
                        ],
                      });
                    }}
                    title={TEXT.sidebar.projectMenu}
                    type="button"
                  >
                    ⋯
                  </button>
                </div>
              </div>
              {open ? (
                <>
                  {/* The fold's rule sits above the page it describes, on its own
                      line: in the Project row it would squeeze the name on a
                      narrow column each time the row's actions appear. */}
                  {foldedPage ? <div className="side-project-rule">{TEXT.sidebar.pageRule(PAGE_SIZE)}</div> : null}
                  {sessions.length === 0
                    ? <div className="side-empty">{TEXT.sidebar.noTasks}</div>
                    : sessionList(project.id, sessions)}
                </>
              ) : null}
            </div>
          );
        })}

        {/* The column's own answer to "where will a new conversation go": the
            top button starts one outside any Project, and this is the list it
            lands in. It sits last because it is the fallback, not a place the
            user filed anything. */}
        <div className="side-label side-label-spaced">{TEXT.sidebar.recent}</div>
        {recent.length === 0 ? (
          <div className="side-empty">{TEXT.sidebar.noRecent}</div>
        ) : (
          <div className="side-flat">{sessionList("recent", recent)}</div>
        )}
      </div>

      {/* The repository's star count and the feedback entry share the column's
          bottom corner, in that order: the star is the fixed souvenir, the
          feedback entry sits to its right. */}
      <div className="side-footer-row">
        <a
          aria-label={TEXT.sidebar.githubStar}
          className="side-star"
          href={REPO_URL}
          rel="noreferrer noopener"
          target="_blank"
          title={TEXT.sidebar.githubStar}
        >
          <svg aria-hidden="true" height="16" viewBox="0 0 16 16" width="16">
            <path d="M8 0C3.58 0 0 3.58 0 8a8 8 0 0 0 5.47 7.59c.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.4 7.4 0 0 1 2-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8 8 0 0 0 16 8c0-4.42-3.58-8-8-8Z" fill="currentColor" />
          </svg>
          <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinejoin="round" strokeWidth="1.4" viewBox="0 0 24 24" width="15">
            <path d="m12 3.9 2.5 5.1 5.6.8-4.1 4 1 5.6-5-2.6-5 2.6 1-5.6-4.1-4 5.6-.8z" />
          </svg>
          {stars === undefined ? null : <span className="side-star-count">{formatStars(stars)}</span>}
        </a>
        <button
          aria-expanded={feedbackMenuOpen}
          aria-haspopup="menu"
          aria-label={TEXT.feedback.entry}
          className="side-feedback"
          onClick={(event) => {
            const trigger = event.currentTarget;
            if (menu?.anchor === trigger) {
              setMenu(undefined);
              return;
            }
            openFeedbackMenu(trigger, "first");
          }}
          onKeyDown={(event) => {
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
            event.preventDefault();
            const trigger = event.currentTarget;
            if (menu?.anchor === trigger) {
              const entries = [...document.querySelectorAll<HTMLButtonElement>(
                '.feedback-menu button[role="menuitem"]:not([disabled])',
              )];
              const target = event.key === "ArrowUp" || event.key === "End" ? entries.length - 1 : 0;
              entries[target]?.focus();
              return;
            }
            openFeedbackMenu(trigger, event.key === "ArrowUp" || event.key === "End" ? "last" : "first");
          }}
          ref={feedbackTrigger}
          title={TEXT.feedback.entry}
          type="button"
        >
          {feedbackMenuOpen ? (
            <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="16">
              <path d="m6 15 6-6 6 6" />
            </svg>
          ) : (
            <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="16">
              <path d="M4 6h16v10H8l-4 4z" />
            </svg>
          )}
          <span>{TEXT.feedback.entry}</span>
        </button>
      </div>



      {creating ? (
        <NewProjectDialog
          accept={TEXT.menu.confirm}
          onCancel={() => setCreating(false)}
          onSubmit={(name, externalRoot) => {
            setCreating(false);
            void actions.createProject(name, externalRoot);
          }}
          projects={projects}
          title={TEXT.sidebar.newProject}
        />
      ) : null}

      <RowMenu menu={menu} onClose={() => setMenu(undefined)} />

      {/* The column's right edge. The handle sits inside the column because
          `.sidebar` clips its own overflow; six pixels is the hot zone, and
          the line it draws on hover or focus is two. */}
      {drawer ? null : (
      <div
        aria-label={TEXT.sidebar.resizeLabel}
        aria-orientation="vertical"
        aria-valuemax={SIDEBAR_MAX_WIDTH}
        aria-valuemin={SIDEBAR_MIN_WIDTH}
        aria-valuenow={resize.width}
        className="sidebar-splitter"
        onDoubleClick={resize.reset}
        onKeyDown={(event) => {
          if (event.key === "Home" || event.key === "End") {
            event.preventDefault();
            resize.jumpTo(event.key === "Home" ? SIDEBAR_MIN_WIDTH : SIDEBAR_MAX_WIDTH);
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            resize.reset();
            return;
          }
          const grow = event.key === "ArrowRight";
          if (!grow && event.key !== "ArrowLeft") return;
          event.preventDefault();
          const step = event.shiftKey ? PANEL_NUDGE_STRIDE : PANEL_NUDGE_STEP;
          resize.nudge(grow ? step : -step);
        }}
        onPointerDown={resize.start}
        role="separator"
        tabIndex={0}
      />
      )}
      </aside>

      {searchOpen && onSearch !== undefined ? (
        <SearchDialog
          error={searchError}
          kind={searchKind}
          onClose={closeSearch}
          onKind={setSearchKind}
          onMore={() => onSearchMore?.()}
          moreBusy={searchMoreBusy ?? false}
          onPick={(result) => {
            setSearchOpen(false);
            setSearchKind("all");
            onNavigate?.();
            onSearchOpen?.(result);
          }}
          onQuery={(query) => {
            onSearch(query);
          }}
          onRetry={() => onSearch(searchQuery.trim())}
          query={searchQuery}
          results={searchResults}
        />
      ) : null}
    </>
  );
}
