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

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";

import type { PanelResize } from "../app/use-panel-width.js";
import type { PreviewSlot, TabState, WorkspaceActions } from "../app/use-workspace.js";
import type { WorkspaceMedia } from "../app/workspace-media.js";
import { artifactGroups, type ArtifactGroup } from "../app/artifact-groups.js";
import { artifactHints, artifactName, artifactPath, versionsOf } from "../app/artifact-labels.js";
import { buildFileTree, filterFileTree, type FileTreeNode } from "../app/file-tree.js";
import { panelDocuments, panelIsCompact, type PanelGroup } from "../app/panel-compact.js";
import { DOC_MIN_WIDTH, LIST_MIN_WIDTH, LIST_NUDGE_STEP, isListClosed, listWidth } from "../app/panel-split.js";
import { usePanelSplit } from "../app/use-panel-split.js";
import { fileFolder, fileName } from "../app/paths.js";
import { PANEL_MAX_WIDTH, PANEL_MIN_WIDTH, PANEL_NUDGE_STEP, PANEL_NUDGE_STRIDE } from "../app/panel-width.js";
import { captureReadingAnchor, restoreReadingAnchor, type ReadingAnchor } from "../app/reading-anchor.js";
import { documentKind } from "../app/preview-kind.js";
import { sizeInUnit } from "../app/size-units.js";
import type { ToolDetail as ToolDetailData } from "../app/tool-io.js";
import { detectStructureFormat } from "../molecular.js";
import type {
  ComposerReference,
  Session,
  SessionArtifactOutput,
  Subagent,
  WorkspaceFile,
} from "../api/types.js";
import { subagentTask } from "../run-stream/subagent.js";
import { formatRelativeTime, TEXT } from "../text.js";
import { tabsProps } from "./use-tabs.js";
import { DocumentPreview } from "./DocumentPreview.js";
import { FullscreenIcon } from "./FullscreenIcon.js";
import { ReaderFontControls, readerFontStyle, useReaderFont } from "./ReaderFontControls.js";
import { SubagentDetail } from "./SubagentDetail.js";
import { ToolDetail } from "./ToolDetail.js";
import { useTopmostEscapeWhileOpen, useTopmostKeys } from "./use-dialog-escape.js";

export type { PanelGroup } from "../app/panel-compact.js";

interface Props {
  actions: WorkspaceActions;
  activeGroup: PanelGroup;
  /** Whether one or more Session artifact catalog reads are still in flight. */
  artifactsLoading?: boolean;
  files: WorkspaceFile[];
  /** Whether the server capped the listing at its scan bound. */
  filesTruncated?: boolean;
  /** Leaves a child's or a tool's record for the panel's own groups. It is the
   *  way out of the mode `subagent` and `tool` open. */
  onCloseDetail: () => void;
  onCollapse: () => void;
  /** A surface above the panel that keeps its own Escape listener — the
   *  settings page, whose forms do not take dialog tokens — sets this while it
   *  is open, so the reading mode declines the key instead of closing behind
   *  it. */
  escapeStandDown?: boolean;
  /** Reports that the panel's full screen started or ended. The shell uses it
   *  to keep the keyboard out of the conversation column the panel covers. */
  onFullscreenChange?: (fullscreen: boolean) => void;
  /** Opens the memory card behind a citation chip in a report. */
  onReferenceClick?: (reference: ComposerReference, sessionId?: string) => void;
  onSelectGroup: (group: PanelGroup) => void;
  /** Whether the shell shows the panel. A hidden panel is never full screen,
   *  so reopening it returns to its column. */
  open?: boolean;
  outputs: SessionArtifactOutput[];
  resize: PanelResize;
  /** The Session whose artifacts head the list, and which a row with no Session
   *  of its own falls back to. */
  sessionId?: string;
  /** Every Session the app knows about, newest first: the artifact list shows
   *  their output too, grouped under each Session's name. */
  sessions?: Session[];
  /** The subagent whose execution is open. While set, the panel shows only
   *  that child's record — it is not a tab beside 产物 and 工作区. */
  subagent?: Subagent;
  /** The catalog read that fills a replayed child's steps is still in flight. */
  subagentLoading?: boolean;
  /** The record has stopped refreshing: a run of failed catalog reads. The
   *  steps shown may be behind what the child has done. */
  subagentStale?: boolean;
  /** One input or result block of a tool call, opened from the run. It is the
   *  same mode as `subagent`: the panel shows only that text. */
  tool?: ToolDetailData;
  /** The search the open Session is running or has finished, shown under the
   *  任务 tab. Absent when the Session has no runs, and then the tab is absent
   *  too: an empty 任务 page would be a door into a room with nothing in it. */
  task?: ReactNode;
  tabs: TabState;
}

function GroupIcon({ group }: { group: PanelGroup }) {
  if (group === "task") {
    return (
      <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="16">
        <rect height="16" rx="3" width="16" x="4" y="4" />
        <path d="M8 9h8M8 12.5h8M8 16h4" />
      </svg>
    );
  }
  if (group === "artifacts") {
    return (
      <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="16">
        <path d="M14 3.5H7.5A1.5 1.5 0 0 0 6 5v14a1.5 1.5 0 0 0 1.5 1.5h9A1.5 1.5 0 0 0 18 19V7.5z" />
        <path d="M14 3.5V8h4" />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="16">
      <path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
    </svg>
  );
}

const WORKSPACE_SIZE_UNITS = ["B", "KiB", "MiB", "GiB", "TiB"] as const;

/** A workspace row's size, the way a file manager prints it: binary units with a
 *  space and one decimal above bytes. The unit follows the printed value, so a row
 *  one byte under a unit reads "1.0 MiB", never "1024.0 KiB". */
export function formatWorkspaceSize(bytes: number): string {
  const print = (value: number): number => Number(value.toFixed(1));
  const { unit, value } = sizeInUnit(bytes, print, WORKSPACE_SIZE_UNITS.length);
  return unit === 0 ? `${Math.round(value)} B` : `${value.toFixed(1)} ${WORKSPACE_SIZE_UNITS[unit]}`;
}

/** Who produced a version, as the version menu states it: the open Session says
 *  so, another Session is named, and a version whose Session the app no longer
 *  has is left unnamed rather than attributed to the open one. */
function versionProducer(
  output: SessionArtifactOutput,
  sessions: readonly Session[],
  currentSessionId: string | undefined,
): string {
  const producer = output.version.sessionId || output.artifact.createdInSessionId;
  if (!producer) return TEXT.workspace.untitledSession;
  if (producer === currentSessionId) return TEXT.workspace.currentSession;
  return sessions.find((session) => session.id === producer)?.title
    || (producer === output.artifact.createdInSessionId ? output.artifact.createdInSessionTitle : "")
    || TEXT.workspace.untitledSession;
}

/** The clock time a version was written, shown beside its producer so two
 *  versions of the same name are told apart by when they arrived. */
function versionTime(iso: string | undefined): string {
  const time = iso === undefined ? Number.NaN : Date.parse(iso);
  if (Number.isNaN(time)) return "";
  return new Date(time).toLocaleTimeString(TEXT.languageTag, { hour: "2-digit", minute: "2-digit" });
}

function previewName(label: string, path: string): string {
  return path === "" ? label : path;
}

/**
 * Save the open document under the name the reader knows it by.
 *
 * A drawn document is already a data URL and is saved from it as it stands; a
 * text one becomes a blob, which is the only thing a link will take for text.
 * An artifact's file name comes from the artifact itself, since its version
 * may carry no path at all.
 */
function downloadDocument(slot: PreviewSlot, artifact: SessionArtifactOutput | undefined): void {
  const name = fileName(artifact === undefined ? slot.path : artifact.artifact.name);
  if (slot.dataUrl !== undefined) {
    const link = document.createElement("a");
    link.download = name;
    link.href = slot.dataUrl;
    link.click();
    return;
  }
  const url = URL.createObjectURL(new Blob([slot.content ?? ""], { type: slot.mediaType ?? "text/plain" }));
  const link = document.createElement("a");
  link.download = name;
  link.href = url;
  link.click();
  URL.revokeObjectURL(url);
}

/* ── artifact and file lists ────────────────────────────────────────────── */

function ArtifactList({
  actions,
  activeId,
  groups,
  hints,
  loading = false,
  query,
}: {
  actions: WorkspaceActions;
  activeId?: string;
  /** The Sessions' artifacts, the open Session's first. */
  groups: ArtifactGroup[];
  /** What tells each colliding row apart — see `artifactHints`. */
  hints: Map<string, string>;
  /** Whether artifact catalog reads are still in flight. */
  loading?: boolean;
  query: string;
}) {
  // A Session's group folds away, the way a folder does in the tree beside it.
  // The open Session's group is open; the others start closed, so the list
  // opens on the work in hand and the rest is one click away rather than
  // pushing it down. Only the reader's own choices are recorded here — the
  // default belongs to `artifactGroups`, which is what knows which group is
  // the open one.
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const needle = query.trim().toLowerCase();
  // The path is searchable too: when two artifacts share a name, the folder is
  // the only thing the reader can type to reach the one they mean.
  const shown = groups
    .map((group) => ({
      group,
      outputs: group.outputs.filter((output) =>
        needle === ""
        || artifactName(output).toLowerCase().includes(needle)
        || artifactPath(output).toLowerCase().includes(needle)),
    }))
    .filter(({ outputs }) => outputs.length > 0);
  if (shown.length === 0) {
    if (needle === "" && loading) {
      return (
        <div aria-busy="true" className="panel-loading" role="status">
          <div className="panel-loading-label">{TEXT.workspace.artifactsLoading}</div>
          <div aria-hidden="true" className="panel-loading-skeleton">
            <span className="settings-skeleton-block panel-skeleton-head" />
            <span className="settings-skeleton-block panel-skeleton-row" />
            <span className="settings-skeleton-block panel-skeleton-row is-short" />
          </div>
        </div>
      );
    }
    return (
      <div className="panel-empty">
        {needle === "" ? TEXT.workspace.empty : TEXT.workspace.searchEmpty}
      </div>
    );
  }
  // Every group is headed by the Session that made its files, even when there
  // is only one: an artifact belongs to a Session, and a list that names the
  // Session only once a second one exists changes shape as a Project grows.
  return (
    <>
      {shown.map(({ group, outputs }) => {
        // A search opens every group it reaches: a match behind a fold is a
        // match the reader cannot see, and typing is already a request to see
        // what is there. The fold is remembered for when the search is cleared.
        const open = needle !== "" || (opened[group.sessionId] ?? group.isCurrent);
        return (
          <div className="panel-output" key={group.sessionId}>
            <button
              aria-expanded={open}
              className={`panel-output-head${group.isCurrent ? " is-current" : ""}${open ? " is-open" : ""}`}
              onClick={() => setOpened((current) => ({ ...current, [group.sessionId]: !open }))}
              title={group.title}
              type="button"
            >
              <span aria-hidden="true" className="tree-chev">▸</span>
              <span className="label">{group.title}</span>
              {group.isCurrent ? <span className="label-meta">{TEXT.workspace.currentSession}</span> : null}
            </button>
            {!open ? null : outputs.map((output) => {
              const name = artifactName(output);
              // One row per artifact, keyed by the artifact: its versions are
              // behind the picker beside the document, not rows of their own.
              //
              // The hint is computed over the whole list, not the filtered one,
              // so it does not flicker away while the reader is still typing.
              const hint = hints.get(output.artifact.id) ?? "";
              const isActive = output.artifact.id === activeId;
              return (
                <button
                  className={`panel-list-row${isActive ? " is-active" : ""}`}
                  key={output.artifact.id}
                  data-artifact-id={output.artifact.id}
                  onClick={() => void actions.openArtifact(output)}
                  title={output.artifact.description ?? artifactPath(output)}
                  type="button"
                >
                  <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="15">
                    <path d="M14 3.5H7.5A1.5 1.5 0 0 0 6 5v14a1.5 1.5 0 0 0 1.5 1.5h9A1.5 1.5 0 0 0 18 19V7.5z" />
                    <path d="M14 3.5V8h4" />
                  </svg>
                  <span className="label">{name}</span>
                  {hint === "" ? null : (
                    <span className="label-meta" title={artifactPath(output)}>{hint}</span>
                  )}
                </button>
              );
            })}
          </div>
        );
      })}
    </>
  );
}

function TreeLevel({ actions, activePath, node }: {
  actions: WorkspaceActions;
  activePath?: string;
  node: FileTreeNode;
}) {
  const [folded, setFolded] = useState<Record<string, boolean>>({});
  return (
    <>
      {node.subdirectories.map((child) => {
        const open = folded[child.path] !== false;
        return (
          <div key={child.path}>
            <button
              aria-expanded={open}
              className={`panel-list-row is-folder${open ? " is-open" : ""}`}
              onClick={() => setFolded((current) => ({ ...current, [child.path]: !open }))}
              type="button"
            >
              <span className="tree-chev">▸</span>
              <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="15">
                <path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
              </svg>
              <span className="label">{child.name}</span>
            </button>
            {open ? (
              <div className="panel-list-group">
                <TreeLevel actions={actions} activePath={activePath} node={child} />
              </div>
            ) : null}
          </div>
        );
      })}
      {node.files.map((file) => (
        <button
          className={`panel-list-row${file.path === activePath ? " is-active" : ""}`}
          key={file.path}
          onClick={() => void actions.openFile(file)}
          title={`${file.path} · ${formatWorkspaceSize(file.size)} · ${formatRelativeTime(file.modifiedAt)}`}
          type="button"
        >
          <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="15">
            <path d="M14 3.5H7.5A1.5 1.5 0 0 0 6 5v14a1.5 1.5 0 0 0 1.5 1.5h9A1.5 1.5 0 0 0 18 19V7.5z" />
            <path d="M14 3.5V8h4" />
          </svg>
          <span className="label">{fileName(file.path)}</span>
        </button>
      ))}
    </>
  );
}

function PanelSearch({ label, onChange, placeholder, value }: {
  label: string;
  onChange: (value: string) => void;
  placeholder: string;
  value: string;
}) {
  return (
    <label className="panel-search">
      <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" viewBox="0 0 24 24" width="14">
        <circle cx="11" cy="11" r="6.2" />
        <path d="M16 16l4 4" />
      </svg>
      <input
        aria-label={label}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        type="search"
        value={value}
      />
    </label>
  );
}

function CheckGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="12" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="12">
      <path d="M4.5 12.5 9.5 17.5 19.5 6.5" />
    </svg>
  );
}

/**
 * The way back from a closed column.
 *
 * It stays out of sight until the pointer is on the edge, so a closed panel
 * looks as plain as an open one, and the arrow points towards the column it
 * brings back. It is only the drawing: the divider underneath is still the
 * control. A press on the edge is a drag like any other; one that never moved
 * is a click, and a click there restores the default split. Intercepting the
 * press with a button of its own would take the middle of the divider away
 * from the drag, which is exactly where the pointer is when the control shows.
 *
 * Exported because it only exists after a drag, and its markup is the part
 * worth testing.
 */
export function PanelExpand({ side }: { side: "left" | "right" }) {
  return (
    <span aria-hidden="true" className={`panel-expand is-${side}`}>
      <svg fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="14">
        <path d={side === "left" ? "m9 5 7 7-7 7" : "m15 5-7 7 7 7"} />
      </svg>
    </span>
  );
}

/**
 * The versions of the open artifact, as a card rather than the platform's own
 * menu: a native select draws a square popup in the system's highlight colour
 * in the middle of the panel's quiet chrome. Exported because the menu exists
 * only while it is open, and its rows are the part worth testing.
 */
export function VersionMenu({
  current,
  currentSessionId,
  onSelect,
  sessions = [],
  versions,
}: {
  current?: string;
  /** The open Session, whose versions are labelled as this conversation's. */
  currentSessionId?: string;
  onSelect: (version: SessionArtifactOutput) => void;
  /** Every Session the app knows, for naming the one that wrote a version. */
  sessions?: readonly Session[];
  versions: SessionArtifactOutput[];
}) {
  return (
    <div aria-label={TEXT.workspace.version} className="doc-version-menu" role="menu">
      {versions.map((output) => {
        const selected = output.version.id === current;
        // A version number alone cannot say whether v4 is this conversation's
        // work or another one's, which is the question the picker exists to
        // answer once same-named products share a Project.
        const time = versionTime(output.version.createdAt);
        const producer = versionProducer(output, sessions, currentSessionId);
        const meta = time === "" ? producer : `${producer} · ${time}`;
        return (
          <button
            aria-checked={selected}
            className={`doc-version-option${selected ? " is-current" : ""}`}
            key={output.version.id}
            onClick={() => onSelect(output)}
            role="menuitemradio"
            title={meta}
            type="button"
          >
            <span>v{output.version.version}</span>
            <span className="doc-version-meta">{meta}</span>
            {selected ? <CheckGlyph /> : null}
          </button>
        );
      })}
    </div>
  );
}

/** The trigger and its menu. Only rendered when there is more than one version,
 *  so the closed state always has something behind it. */
function VersionPicker({
  current,
  currentSessionId,
  onSelect,
  sessions,
  versions,
}: {
  current?: string;
  currentSessionId?: string;
  onSelect: (version: SessionArtifactOutput) => void;
  sessions?: readonly Session[];
  versions: SessionArtifactOutput[];
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const shown = versions.find((output) => output.version.id === current) ?? versions[0];

  // Escape closes the menu and hands focus back to the trigger, since the menu
  // it was in is gone. The token exists only while the menu is open, so the
  // reading mode behind it stands back for this key.
  useTopmostEscapeWhileOpen(() => {
    setOpen(false);
    trigger.current?.focus();
  }, open);

  useEffect(() => {
    if (!open) return;
    // A click anywhere else closes the menu, the way the composer's own menus do.
    const dismiss = (event: globalThis.PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  return (
    <span className="doc-versions" ref={root}>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={shown === undefined
          ? TEXT.workspace.version
          : `${TEXT.workspace.version} v${shown.version.version}`}
        className={`doc-version-button${open ? " is-open" : ""}`}
        onClick={() => setOpen((value) => !value)}
        ref={trigger}
        title={TEXT.workspace.version}
        type="button"
      >
        {shown === undefined ? "" : `v${shown.version.version}`}
        <svg aria-hidden="true" fill="none" height="10" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 10 10" width="10">
          <path d="m2.5 4 2.5 2.5L7.5 4" />
        </svg>
      </button>
      {open ? (
        <VersionMenu
          current={shown?.version.id}
          currentSessionId={currentSessionId}
          onSelect={(version) => {
            setOpen(false);
            // The menu unmounts with the pick, and focus would land on the
            // body; the trigger is what the reader is looking at now.
            trigger.current?.focus();
            onSelect(version);
          }}
          sessions={sessions}
          versions={versions}
        />
      ) : null}
    </span>
  );
}

/**
 * The right column: 任务, 产物 and 工作区.
 *
 * 产物 and 工作区 keep a 240px list on the left and open the selected document
 * in tabs on the right. A document belongs to the group it was opened from, so
 * switching groups does not show an artifact under the workspace tab.
 *
 * 任务 is a mode rather than a list: a search is one thing, and its detail has
 * the whole column. The tab appears only while the Session has a run, because
 * every other Session has nothing to put behind it.
 */
export function WorkspacePanel({
  actions,
  activeGroup,
  artifactsLoading = false,
  files,
  filesTruncated = false,
  onCloseDetail,
  onCollapse,
  escapeStandDown = false,
  onFullscreenChange,
  onReferenceClick,
  onSelectGroup,
  open = true,
  outputs,
  resize,
  sessionId,
  sessions = [],
  subagent,
  subagentLoading,
  subagentStale,
  task,
  tool,
  tabs,
}: Props) {
  const [expanded, setExpanded] = useState(false);
  /** Whether the panel is stretched over the conversation column. The panel
   *  keeps its place in the shell's row, so the column keeps its width under
   *  it and nothing in the document is mounted again. */
  const [fullscreen, setFullscreen] = useState(false);
  /** The reader's type size, written down for the next document too. Re-read
   *  when the mode starts, so a size chosen in the dialog reaches this panel
   *  without waiting for the app to restart. */
  const [readerFont, setReaderFont] = useReaderFont(fullscreen);
  const [artifactQuery, setArtifactQuery] = useState("");
  const [fileQuery, setFileQuery] = useState("");
  const body = useRef<HTMLDivElement>(null);
  const panelNode = useRef<HTMLElement>(null);
  const activeTab = useRef<HTMLDivElement>(null);
  /** The reader's place in the document when full screen starts or ends, put
   *  back once the panel has its other width. */
  const anchor = useRef<ReadingAnchor<Element> | undefined>(undefined);
  /** Enter or leave full screen. The place is recorded first because the
   *  document is wrapped again at the other width, and the same scroll offset
   *  would then name another place — or none, past the new end. */
  const toggleFullscreen = () => {
    anchor.current = body.current === null ? undefined : captureReadingAnchor(body.current);
    setFullscreen((value) => !value);
  };

  const docs = panelDocuments(tabs, activeGroup);
  const active = tabs.tabs.find((slot) => slot.id === tabs.activeTabId && docs.includes(slot));
  // Nothing to read in this group: the panel is one list column, not a list
  // beside an empty page. The reading width stays remembered — it comes back
  // with the first document — and the conversation keeps the rest of the row.
  const compact = !fullscreen && panelIsCompact(tabs, activeGroup, {
    subagent: subagent !== undefined,
    tool: tool !== undefined,
  });
  // The list shows every Session's artifacts, grouped by the Session that made
  // them, with the open Session's group first. The versions of the artifact on
  // screen are the picker's business, and it is the newest version that has a
  // row — whichever Session wrote it.
  const artifactSections = artifactGroups(outputs, sessions, sessionId, TEXT.workspace.untitledSession);
  const artifacts = artifactSections.flatMap((group) => group.outputs);
  // The picker reaches versions written by any Session, so it reads the union
  // rather than the group a row happens to sit under.
  const allVersions = artifactSections.flatMap((group) => group.versions);
  const activeArtifact = active?.artifactId === undefined
    ? undefined
    : outputs.find((output) => output.artifact.id === active.artifactId);
  const activeVersions = active?.artifactId === undefined ? [] : versionsOf(allVersions, active.artifactId);

  // The list column and the document column share the panel, and the divider
  // between them is the reader's: drag it left and the list goes, drag it right
  // and the document does. See `panel-split` for where each one snaps closed.
  const splitBody = useRef<HTMLDivElement>(null);
  const panel = usePanelSplit(splitBody);
  const listClosed = isListClosed(panel.split);
  const closed = listClosed || panel.split.docClosed;
  /**
   * The preview media, with its `open` made a panel gesture.
   *
   * A figure or file link inside a 产物 document opens a 文件 tab, so the tab
   * strip and the column have to switch to 文件 first — otherwise the active
   * slot is filtered out and the reader sees the empty-state sentence with the
   * opened document nowhere. The wrapper is cached by the media it wraps, so a
   * refresh that keeps the same media object does not hand the document a new
   * one and make it re-read its figures; a new object is still offered when the
   * provider changes, so a Session whose listing arrives late gets its media.
   */
  const wrappedMedia = useRef(new WeakMap<WorkspaceMedia, WorkspaceMedia>());
  const previewMediaFor = useMemo(() => (sessionId?: string): WorkspaceMedia | undefined => {
    const media = actions.workspaceMediaFor?.(sessionId);
    if (media === undefined) return undefined;
    const cached = wrappedMedia.current.get(media);
    if (cached !== undefined) return cached;
    const opened: WorkspaceMedia = {
      ...media,
      open: (path) => {
        onSelectGroup("files");
        panel.openDoc();
        media.open(path);
      },
    };
    wrappedMedia.current.set(media, opened);
    return opened;
  }, [actions.workspaceMediaFor, onSelectGroup, panel.openDoc]);
  // A click on a row is a request to see the document, and a closed document
  // column would swallow it: opening anything brings the column back.
  const listActions: WorkspaceActions = {
    ...actions,
    openArtifact: (output) => {
      panel.openDoc();
      return actions.openArtifact(output);
    },
    openFile: (file) => {
      panel.openDoc();
      return actions.openFile(file);
    },
  };
  // What the list actually gets: the panel can be narrowed after the divider
  // was moved, and the document column keeps its minimum — otherwise the reader
  // would lose the page with nothing marked closed and no edge to click.
  const listPx = panel.width > 0 ? listWidth(panel.split, panel.width) : panel.split.list;
  // The separator reports the same measured body the drag uses, so its value
  // never sits outside its own range when the panel is narrower than the drag.
  // Before the first measurement it falls back to the panel's own width.
  const bodyWidth = panel.width > 0 ? panel.width : resize.width;
  const listMax = Math.max(LIST_MIN_WIDTH, Math.round(bodyWidth) - DOC_MIN_WIDTH);
  const splitter = (
    <div
      aria-label={closed ? TEXT.workspace.expand : TEXT.workspace.resizeList}
      aria-orientation="vertical"
      aria-valuemax={listMax}
      aria-valuemin={0}
      aria-valuenow={listClosed ? 0 : Math.min(listPx, listMax)}
      className="panel-splitter"
      onKeyDown={(event) => {
        if (closed && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          panel.reset();
          return;
        }
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        panel.nudge(event.key === "ArrowLeft" ? -LIST_NUDGE_STEP : LIST_NUDGE_STEP);
      }}
      onPointerDown={panel.start}
      role="separator"
      tabIndex={0}
    >
      {/* A closed column leaves no border behind to say the divider is there,
          so the edge offers a way back instead: the control is invisible until
          the pointer reaches the divider, then one click restores the default
          split. It sits inside the divider rather than over it, so its press
          still reaches the drag — and its cursor is the pointer's, since a
          click is what it is for. */}
      {listClosed ? <PanelExpand side="left" /> : null}
      {panel.split.docClosed ? <PanelExpand side="right" /> : null}
    </div>
  );

  useEffect(() => {
    setExpanded(false);
  }, [tabs.activeTabId]);

  // Full screen belongs to the document view, which holds its control. It ends
  // with the view: when the shell hides the panel, and when the panel shows a
  // page without a document tab bar — a record, a tool's text, the 任务 page or
  // an empty group — since none of them has the button that leaves it.
  // The same fact the control is rendered on: full screen must not outlive the
  // document whose tab bar holds the way out.
  const documentsShown = tool === undefined && subagent === undefined && activeGroup !== "task" && active !== undefined;
  useEffect(() => {
    if (fullscreen && (!open || !documentsShown)) setFullscreen(false);
  }, [fullscreen, open, documentsShown]);

// Escape leaves full screen the way the button does, and the reader's
  // shortcut enters or leaves it. Both are claimed only while this panel is the
  // surface a key press is meant for: a dialog opened over it holds the token,
// 设置 stands it down for the reason `escapeStandDown` states, and the token
  // does not block the search shortcut, because the palette is meant to stand
  // the mode down rather than be refused (#1732 queue review).
  //
  // The shortcut also asks where the focus is. With the chat focused, the key
  // is someone typing rather than reading, and claiming it there would fill the
  // window with a panel they were not looking at; it is left unclaimed instead.
  const shortcutReader = (): boolean => {
    const focused = typeof document === "undefined" ? null : document.activeElement;
    if (focused !== null && focused !== document.body && !panelNode.current?.contains(focused)) return false;
    toggleFullscreen();
    return true;
  };
  useTopmostKeys(
    {
      onEscape: fullscreen ? toggleFullscreen : undefined,
      onShortcut: shortcutReader,
    },
    open && documentsShown && !expanded && !escapeStandDown,
    false,
  );

  // The document has its new width by now, so the reader's place can be put
  // back before anything is painted.
  useLayoutEffect(() => {
    if (body.current !== null) restoreReadingAnchor(body.current, anchor.current);
    anchor.current = undefined;
  }, [fullscreen]);

  useEffect(() => {
    if (onFullscreenChange !== undefined) onFullscreenChange(fullscreen);
  }, [fullscreen, onFullscreenChange]);

  // Opening a document has to show the tab it landed in. In a narrow panel the
  // strip scrolls, and a new tab past the right edge would otherwise look like
  // the document had been swapped into the tab already on screen.
  useEffect(() => {
    activeTab.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [tabs.activeTabId]);

  const activeName = active === undefined ? "" : previewName(active.label, active.path);
  const structure =
    active !== undefined
    && !active.loading
    && detectStructureFormat({ content: active.content ?? "", name: activeName }) !== undefined;
  /** The two kinds the type-size control acts on: Markdown and plain text.
   *  A table's, a PDF's or a code page's type is the document's own, so the
   *  control is not offered there. */
  const activeKind = active === undefined ? undefined : documentKind(activeName, active.mediaType);
  const textual = activeKind === "markdown" || activeKind === "prose";
  // Two tabs can carry the same label — two artifacts that share a file name,
  // or a file and an artifact with the same name. Only then is there a second
  // fact worth showing; a unique label keeps the whole tab for itself.
  const hints = artifactHints(artifacts);
  const labelCounts = new Map<string, number>();
  for (const slot of docs) labelCounts.set(slot.label, (labelCounts.get(slot.label) ?? 0) + 1);
  const tabHint = (slot: PreviewSlot): string => {
    if ((labelCounts.get(slot.label) ?? 0) < 2) return "";
    // An artifact's note comes from the list it was opened from; a source file
    // has only its folder to offer. A version is not a note here any more —
    // one tab holds one artifact, and its version has a picker of its own.
    const note = slot.artifactId === undefined ? undefined : hints.get(slot.artifactId);
    return note ?? fileFolder(slot.path);
  };
  const tabTitle = (slot: PreviewSlot): string => (slot.path === "" ? slot.label : slot.path);
  // A search narrows the tree to the files that match and the folders above
  // them; `undefined` means nothing matched, which the column says outright
  // rather than drawing folders that hold no result.
  const shownTree = filterFileTree(buildFileTree(files), fileQuery);

  const groups: { id: PanelGroup; label: string }[] = [
    ...(task === undefined ? [] : [{ id: "task" as const, label: TEXT.workspace.groups.task }]),
    { id: "artifacts", label: TEXT.workspace.groups.artifacts },
    { id: "files", label: TEXT.workspace.groups.files },
  ];
  const subagentDescription = subagent === undefined ? "" : subagentTask(subagent);

  const docArea = (
    <div className="panel-doc">
      {docs.length === 0 ? null : (
        <>
          {/* The strip and its actions share a row; the strips must not be the
              same element, or the tablist inherits the 46px height rule as a
              width and clips every tab but the first. */}
          <div className="doc-tabbar">
            <div
              {...tabsProps({
                idBase: "doc",
                onChange: actions.selectPanelTab,
                sharedPanelId: "doc-body-panel",
                value: tabs.activeTabId,
                values: docs.map((slot) => slot.id),
              }).tabListProps}
              className="doc-tabs"
              role="tablist"
            >
              {docs.map((slot) => {
                const isActive = slot.id === tabs.activeTabId;
                const hint = tabHint(slot);
                return (
                  <div
                    className={`doc-tab${isActive ? " is-active" : ""}`}
                    key={slot.id}
                    ref={isActive ? activeTab : undefined}
                    role="presentation"
                  >
                    <button
                      {...tabsProps({
                        idBase: "doc",
                        onChange: actions.selectPanelTab,
                        sharedPanelId: "doc-body-panel",
                        value: tabs.activeTabId,
                        values: docs.map((entry) => entry.id),
                      }).tabProps(slot.id)}
                      className="doc-tab-label"
                      onClick={() => actions.selectPanelTab(slot.id)}
                      title={tabTitle(slot)}
                      type="button"
                    >
                      <span className="doc-tab-name">{slot.label}</span>
                      {hint === "" ? null : <span className="doc-tab-hint">{hint}</span>}
                    </button>
                    <button
                      aria-label={TEXT.workspace.closeTab}
                      className="doc-tab-close"
                      onClick={() => {
                        if (actions.closeTab(slot.id)) onCollapse();
                      }}
                      title={TEXT.workspace.closeTab}
                      type="button"
                    >
                      {/* A glyph's own bearings cannot be centred by a box, so
                          the ✕ is drawn: it is the same distance from all four
                          edges of the 18px hover square. */}
                      <svg aria-hidden="true" fill="none" height="10" stroke="currentColor" strokeLinecap="round" strokeWidth="1.6" viewBox="0 0 10 10" width="10">
                        <path d="M2 2l6 6M8 2 2 8" />
                      </svg>
                    </button>
                  </div>
                );
              })}
            </div>
            <div className="doc-tabs-actions">
              {/* The version of the open artifact, in the document's own top
                  right. One version is not a choice, so it gets no picker. */}
              {active !== undefined && activeVersions.length > 1 ? (
                <VersionPicker
                  current={active.versionId}
                  currentSessionId={sessionId}
                  // Keyed by the open document: a menu left open belongs to the
                  // document it was opened on, not to whatever replaces it.
                  key={active.id}
                  onSelect={(output) => void actions.selectArtifactVersion(active.id, output)}
                  sessions={sessions}
                  versions={activeVersions}
                />
              ) : null}
              {/* The three sizes are offered only in the wider view: in the
                  column the document is read at its own size, and the control
                  would be a setting with nothing to show. */}
              {fullscreen && textual ? <ReaderFontControls onChange={setReaderFont} size={readerFont} /> : null}
              {active !== undefined ? (
                <button
                  aria-label={TEXT.workspace.download}
                  className="panel-icon-button"
                  onClick={() => downloadDocument(active, activeArtifact)}
                  title={TEXT.workspace.download}
                  type="button"
                >
                  <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="15">
                    <path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19h14" />
                  </svg>
                </button>
              ) : null}
              {/* The panel's own control, where it stays in both states: the
                  tab bar is part of what full screen stretches. */}
              {active !== undefined ? (
                <button
                  aria-label={fullscreen ? TEXT.workspace.exitFullscreen : TEXT.workspace.fullscreen}
                  aria-pressed={fullscreen}
                  className="panel-icon-button"
                  onClick={toggleFullscreen}
                  title={fullscreen ? TEXT.workspace.exitFullscreen : TEXT.workspace.fullscreen}
                  type="button"
                >
                  <FullscreenIcon fullscreen={fullscreen} />
                </button>
              ) : null}
            </div>
          </div>
<div
            {...tabsProps({
              idBase: "doc",
              onChange: actions.selectPanelTab,
              sharedPanelId: "doc-body-panel",
              value: tabs.activeTabId,
              values: docs.map((slot) => slot.id),
            }).panelProps(tabs.activeTabId)}
            className="doc-body"
            ref={body}
            style={fullscreen && textual ? readerFontStyle(readerFont) : undefined}
          >
            {active === undefined ? (
              <div className="doc-placeholder">{TEXT.workspace.open}</div>
            ) : structure ? (
              <DocumentPreview
                expanded={expanded}
                onExpand={setExpanded}
                onReferenceClick={onReferenceClick}
                slot={active}
                workspaceMediaFor={previewMediaFor}
              />
            ) : (
              <div className="artifact-canvas">
                <DocumentPreview
                  expanded={expanded}
                  onExpand={setExpanded}
                  onReferenceClick={onReferenceClick}
                  slot={active}
                  workspaceMediaFor={previewMediaFor}
                />
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );

  return (
    <aside className={`workspace-panel${compact ? " is-compact" : ""}${fullscreen ? " is-fullscreen" : ""}`} data-guide="panel" ref={panelNode}>
      {/* Compact means the panel's width is the list's own, not a reading width
          the reader could drag: the edge has nothing to divide here, and a
          drag would either fight the content-driven width or bring back the
          wide empty column this state exists to remove. */}
      {compact ? null : (
        <div
          aria-label={TEXT.workspace.resize}
          aria-orientation="vertical"
          aria-valuemax={PANEL_MAX_WIDTH}
          aria-valuemin={PANEL_MIN_WIDTH}
          aria-valuenow={resize.width}
          className="workspace-splitter"
          onKeyDown={(event) => {
            const grow = event.key === "ArrowLeft";
            if (!grow && event.key !== "ArrowRight") return;
            event.preventDefault();
            const step = event.shiftKey ? PANEL_NUDGE_STRIDE : PANEL_NUDGE_STEP;
            resize.nudge(grow ? step : -step);
          }}
          onPointerDown={resize.start}
          role="separator"
          tabIndex={0}
        />
      )}
      <header className={`panel-head${subagent === undefined && tool === undefined ? "" : " is-subagent"}`}>
        {/* A child's record and a tool's text are modes of the panel, not tabs
            beside 产物 and 工作区, so the way back has to be drawn here. The
            line that opened it is in the transcript, which the reader is no
            longer looking at. */}
        {subagent === undefined && tool === undefined ? null : (
          <button
            aria-label={TEXT.workspace.backToGroups}
            className="panel-icon-button panel-back"
            onClick={onCloseDetail}
            title={TEXT.workspace.backToGroups}
            type="button"
          >
            <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="15">
              <path d="M14.5 5.5 8 12l6.5 6.5" />
            </svg>
          </button>
        )}
        {tool !== undefined ? (
          <div className="panel-subagent-title" title={tool.name}>
            <span className="panel-subagent-label">{TEXT.conversation.toolCall}</span>
            <span className="panel-subagent-text">{tool.name}</span>
          </div>
        ) : subagent === undefined ? (
          <div
            {...tabsProps({
              idBase: "panel-group",
              onChange: onSelectGroup,
              sharedPanelId: "panel-group-body",
              value: activeGroup,
              values: groups.map((group) => group.id),
            }).tabListProps}
            className="panel-group-tabs"
            role="tablist"
          >
            {groups.map((group) => (
              <button
                {...tabsProps({
                  idBase: "panel-group",
                  onChange: onSelectGroup,
                  sharedPanelId: "panel-group-body",
                  value: activeGroup,
                  values: groups.map((entry) => entry.id),
                }).tabProps(group.id)}
                aria-label={group.label}
                className={`panel-group-tab${activeGroup === group.id ? " is-active" : ""}`}
                key={group.id}
                onClick={() => onSelectGroup(group.id)}
                title={group.label}
                type="button"
              >
                <GroupIcon group={group.id} />
                <span>{group.label}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className="panel-subagent-title" title={subagentDescription}>
            <span className="panel-subagent-label">{TEXT.subagent.lineLabel}</span>
            <span className="panel-subagent-text">{subagentDescription}</span>
          </div>
        )}
        <div className="panel-head-actions">
          <button
            aria-label={TEXT.workspace.collapsePanel}
            className="panel-icon-button"
            onClick={onCollapse}
            title={TEXT.workspace.collapsePanel}
            type="button"
          >
            <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="15">
              <rect height="14" rx="2.5" stroke="currentColor" strokeWidth="1.7" width="18" x="3" y="5" />
              <path d="M15 5v14" stroke="currentColor" strokeWidth="1.7" />
            </svg>
          </button>
        </div>
      </header>

      {tool !== undefined ? (
        <div className="panel-body is-tool">
          <ToolDetail detail={tool} />
        </div>
      ) : subagent === undefined && activeGroup === "task" ? (
        <div
          {...tabsProps({
            idBase: "panel-group",
            onChange: onSelectGroup,
            sharedPanelId: "panel-group-body",
            value: activeGroup,
            values: groups.map((group) => group.id),
          }).panelProps(activeGroup)}
          className="panel-body is-task"
        >{task}</div>
      ) : subagent === undefined ? (
        <div
          {...tabsProps({
            idBase: "panel-group",
            onChange: onSelectGroup,
            sharedPanelId: "panel-group-body",
            value: activeGroup,
            values: groups.map((group) => group.id),
          }).panelProps(activeGroup)}
          className={`panel-body${compact || panel.split.docClosed ? " is-doc-closed" : ""}${!compact && listClosed ? " is-list-closed" : ""}`}
          ref={splitBody}
          style={{ "--panel-list-width": `${listPx}px` } as CSSProperties}
        >
          {activeGroup === "artifacts" ? (
            <>
              <div className="panel-list">
                <div className="panel-list-title">{TEXT.workspace.allArtifacts}</div>
                <PanelSearch
                  label={TEXT.workspace.searchArtifacts}
                  onChange={setArtifactQuery}
                  placeholder={TEXT.workspace.searchArtifacts}
                  value={artifactQuery}
                />
                <ArtifactList
                  actions={listActions}
                  activeId={active?.artifactId}
                  groups={artifactSections}
                  hints={hints}
                  loading={artifactsLoading}
                  query={artifactQuery}
                />
              </div>
              {compact ? null : splitter}
              {compact ? null : docArea}
            </>
          ) : (
            <>
              <div className="panel-list">
                <div className="panel-list-title">{TEXT.workspace.collapsible}</div>
                <PanelSearch
                  label={TEXT.workspace.searchFiles}
                  onChange={setFileQuery}
                  placeholder={TEXT.workspace.searchFiles}
                  value={fileQuery}
                />
                {filesTruncated ? (
                  <div className="panel-truncation-note" role="status">{TEXT.workspace.filesTruncated}</div>
                ) : null}
                {files.length === 0 ? (
                  <div className="panel-empty">{TEXT.workspace.filesEmpty}</div>
                ) : shownTree === undefined ? (
                  <div className="panel-empty">{TEXT.workspace.searchEmpty}</div>
                ) : (
                  <TreeLevel actions={listActions} activePath={active?.path} node={shownTree} />
                )}
              </div>
              {compact ? null : splitter}
              {compact ? null : docArea}
            </>
          )}
        </div>
      ) : (
        <div className="panel-body is-subagent">
          {/* Keyed by the record: a fold's mounted body belongs to the child it
              was opened for, and reusing the component for the next child would
              mount that child's whole timeline while it is still folded. */}
          <SubagentDetail
            key={subagent.id}
            loading={subagentLoading ?? false}
            stale={subagentStale ?? false}
            subagent={subagent}
          />
        </div>
      )}
    </aside>
  );
}
