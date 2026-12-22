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

import { useState } from "react";
import { isEvidenceSessionReadOnly } from "@sciencediscovery/schema";
import { sessionReadOnly } from "../app/session-read-only.js";

import type { WorkspaceActions } from "../app/use-workspace.js";
import type { SessionBackgroundSummary } from "../api/background-tasks.js";
import type { SessionDetail } from "../api/types.js";
import { TEXT } from "../text.js";
import { PromptDialog } from "./PromptDialog.js";
import { sessionTitle } from "../app/session-title.js";
import { SidebarToggle } from "./SidebarToggle.js";

interface Props {
  actions: WorkspaceActions;
  detail?: SessionDetail;
  /** Brings the collapsed left column back. The control belongs at the page
   *  head's left edge, where the content itself starts. */
  onExpandSidebar?: () => void;
  onToggleWorkspace: () => void;
  projectName?: string;
  sidebarCollapsed?: boolean;
  workspaceOpen: boolean;
  /** Whether the panel can be on screen at all at this window width: below the
   *  panel's own minimum the control is not offered, rather than opening a
   *  state nothing renders (#1634 F7). */
  workspaceToggleAvailable?: boolean;
  /** Which view fills the session area. The switch is offered only for a
   *  loaded Session; without one there is nothing to inspect. */
  view?: "conversation" | "trajectory";
  onViewChange?: (view: "conversation" | "trajectory") => void;
  /** The open session's background task counts; the capsule is drawn only
   *  when both this and its click handler are supplied. */
  background?: SessionBackgroundSummary;
  onOpenBackgroundTasks?: () => void;
}

function stamp(detail: SessionDetail): string {
  const raw = detail.updatedAt ?? detail.createdAt;
  const time = Date.parse(raw);
  if (Number.isNaN(time)) return "";
  return new Date(time).toLocaleTimeString(TEXT.languageTag, { hour: "2-digit", minute: "2-digit" });
}

/**
 * The task header: the session's name, the project it belongs to, and the one
 * control that acts on the panel.
 *
 * The crumb used to lead with the Project; the handoff puts the session first
 * and the project beside it as quiet metadata, which is also the order of
 * importance — the project is fixed, the session is what the page is about.
 *
 * The rename is the double-click on the title and the row menu in the sidebar;
 * there is no ⋯ here, because every entry it would carry — rename, archive,
 * delete — is already on the session's own sidebar row.
 */
export function SessionBar({
  actions,
  detail,
  onExpandSidebar,
  onToggleWorkspace,
  projectName,
  sidebarCollapsed,
  workspaceOpen,
  workspaceToggleAvailable = true,
  view = "conversation",
  onViewChange,
  background,
  onOpenBackgroundTasks,
}: Props) {
  const [renaming, setRenaming] = useState(false);
  // A Session that has been started but not read back yet has no detail; it
  // then carries the same name the sidebar gives it, not a second word for
  // the same state.
  const title = detail ? sessionTitle(detail.title) : TEXT.sessionBar.untitled;

  return (
    <header className="task-head">
      {sidebarCollapsed && onExpandSidebar ? (
        <SidebarToggle onClick={onExpandSidebar} open={false} />
      ) : null}
      <span
        className="task-head-title"
        onDoubleClick={detail ? () => setRenaming(true) : undefined}
        role={detail ? "button" : undefined}
        title={detail ? `${title} · ${TEXT.sessionBar.renameHint}` : undefined}
        tabIndex={detail ? 0 : undefined}
      >
        {title}
      </span>
      {detail && (isEvidenceSessionReadOnly(detail) || sessionReadOnly(detail) === "archived") ? (
        <span
          className="research-readonly-badge"
          title={sessionReadOnly(detail) === "archived"
            ? TEXT.researchPackage.readOnlyArchived
            : TEXT.researchPackage.readOnlyTitle}
        >
          🔒 {TEXT.researchPackage.readOnlyBadge}
        </span>
      ) : null}
      <div className="task-head-meta">
        {projectName ? (
          <>
            <svg aria-hidden="true" fill="none" height="13" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="13">
              <path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
            </svg>
            <span className="project">{projectName}</span>
          </>
        ) : null}
        {detail ? (
          <>
            <span aria-hidden="true" className="sep" />
            <span>{stamp(detail)}</span>
          </>
        ) : null}
      </div>
      <div className="task-head-actions">
        {detail && background !== undefined && onOpenBackgroundTasks !== undefined ? (
          <button
            aria-label={TEXT.backgroundTasks.capsule.aria(background.active, background.blocked)}
            className={`bg-capsule${background.blocked > 0 ? " is-attention" : ""}`}
            onClick={onOpenBackgroundTasks}
            title={background.blocked > 0
              ? `${TEXT.backgroundTasks.capsule.open} · ${TEXT.backgroundTasks.capsule.attention(background.blocked)}`
              : TEXT.backgroundTasks.capsule.open}
            type="button"
          >
            <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="14">
              <circle cx="12" cy="12.5" r="8" />
              <path d="M12 8.5v4.2l2.8 1.7M9.5 2.8h5" />
            </svg>
            <span>{TEXT.backgroundTasks.capsule.label}</span>
            <span className="bg-capsule-count">{background.active}</span>
          </button>
        ) : null}
        {detail && onViewChange ? (
          <div className="view-toggle" role="group" aria-label={TEXT.trajectoryView.title}>
            <button
              aria-pressed={view === "conversation"}
              onClick={() => onViewChange("conversation")}
              type="button"
            >
              {TEXT.trajectoryView.viewConversation}
            </button>
            <button
              aria-pressed={view === "trajectory"}
              onClick={() => onViewChange("trajectory")}
              type="button"
            >
              {TEXT.trajectoryView.viewTrajectory}
            </button>
          </div>
        ) : null}
        {/* Only the closed state has this button: once the panel is open, its
            own header carries the collapse control, and a second one here
            would be the same action drawn twice. */}
        {workspaceOpen || !workspaceToggleAvailable ? null : (
          <button
            aria-expanded={false}
            aria-label={TEXT.sessionBar.workspaceToggle}
            className="bar-icon-button"
            onClick={onToggleWorkspace}
            title={TEXT.sessionBar.workspaceToggle}
            type="button"
          >
            {/* A panel outline with its own right-hand pane: the shape of the
                thing the button opens, rather than a generic grid glyph. */}
            <svg aria-hidden="true" fill="none" height="16" viewBox="0 0 24 24" width="16">
              <rect height="14" rx="2.5" stroke="currentColor" strokeWidth="1.8" width="18" x="3" y="5" />
              <path d="M16 5v14" stroke="currentColor" strokeWidth="1.8" />
            </svg>
          </button>
        )}
      </div>
      {renaming && detail ? (
        <PromptDialog
          accept={TEXT.menu.confirm}
          fieldLabel={TEXT.sessionBar.sessionTitle}
          restoreFocus={() => typeof document !== "undefined" && typeof document.querySelector === "function"
            ? document.querySelector<HTMLElement>(".task-head-title")
            : null}
          onCancel={() => setRenaming(false)}
          onSubmit={(next) => {
            setRenaming(false);
            // The field opens on the name the user can see; confirming it
            // unchanged is not a rename to that phrase.
            if (next !== title) void actions.renameSession(detail, next);
          }}
          title={TEXT.menu.rename}
          value={title}
        />
      ) : null}
    </header>
  );
}

/**
 * The header an empty Session draws when the sidebar is folded.
 *
 * The only way back to the column is the toggle in this header — `Sidebar` does
 * not render while the column is hidden, and neither the rail nor the workspace
 * panel owns one — so removing the whole header on the welcome page would strand
 * a reader whose fold is persisted (#2217 review F1).
 *
 * It carries the toggle and nothing else: no name, no timestamp, no 对话/轨迹
 * switch, no panel button. There is no conversation to name yet, and the issue's
 * point is that this page must not look like one.
 */
export function LandingHeaderToggle({ onExpandSidebar }: { onExpandSidebar: () => void }) {
  return (
    <header className="task-head is-landing">
      <SidebarToggle onClick={onExpandSidebar} open={false} />
    </header>
  );
}
