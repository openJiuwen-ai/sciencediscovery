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

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import type { ApiClient } from "../api/client.js";
import { listSkills, listSpecialists } from "../api/settings.js";
import type {
  ApprovalMode,
  ComposerReference,
  ModelProfile,
  ModelProvider,
  Project,
  ReviewerSpecialistLevel,
  SessionEnvironmentSelection,
  SkillDescriptor,
  Specialist,
} from "../api/types.js";
import { getSessionSettings, listExternalEnvironments, updateSessionEnvironment } from "../api/sessions.js";
import { REVIEWER_LEVELS } from "../api/reviewer.js";
import { clipboardImageFiles, formatFileSize, type Attachment } from "../app/attachments.js";
import {
  localContextBridge,
  localContextPlatform,
  toLocalPathReference,
  type LocalContextEntry,
} from "../app/local-context.js";
import type { ComposerDraft } from "../app/draft-store.js";
import { appendToDraft, dropWhenAttached } from "../app/ink-strokes.js";
import { commitsOnEnter } from "../app/ime-enter.js";
import type { LandingCategory, LandingSeed } from "../app/landing.js";
import { skillChoices, skillDraft, skillMark, slashQuery } from "../app/slash.js";
import { useLoaded } from "../app/use-loaded.js";
import { isCreditsModel } from "../auth/credits-model.js";
import { isEvolveCommand } from "../evolve/command.js";
import { ideaTaskMissing, isIdeaTreeCommand } from "../idea/command.js";
import type { EffectiveThinking } from "../app/model-thinking.js";
import { TEXT } from "../text.js";
import type { EvolveDirectionInput, InkStroke } from "@sciencediscovery/schema";
import { AttachmentTray } from "./AttachmentTray.js";
import { SketchPad } from "./SketchPad.js";
import { EvolveGlyph, EvolveTreeGlyph } from "./evolve/glyphs.js";
import { IdeaTreeGlyph } from "./idea/glyphs.js";
import { filterExperts } from "./expert-catalog.js";
import { modelBrand } from "./model-brand.js";
import { modelDisplayName, modelLabel, modelNameParts, modelProviderOf } from "./provider-name.js";
import { ProjectPicker } from "./ProjectPicker.js";
import { SessionEnvironmentRow } from "./SessionEnvironmentRow.js";
import { leavesMenu } from "./RowMenu.js";
import { useFlyoutPlacement } from "./use-flyout-placement.js";
import { useTopmostEscapeWhileOpen } from "./use-dialog-escape.js";
import { Switch } from "./settings/rows.js";

const stopIcon = new URL("../assets/icons/send-inactive.svg", import.meta.url).href;

/** The category chip the welcome page puts in front of the input. */
export interface ComposerTag {
  kind: LandingCategory;
  label: string;
  onClear: () => void;
}

/** A command a setup dialog placed in the input.
 *
 *  The flags are not prose: a user who edits `/evolve-design --algorithm
 *  puct` by hand can break the one word the agent reads. So the dialog's
 *  output is drawn as a token at the start of the input, and the sentence it
 *  collected becomes the first draft after it. Both leave together, joined at
 *  submit time — until then the token is part of the input, not a message. */
export interface SeededCommand {
  /** The flags, exactly as they will be sent. Absent when the seed is only
   *  restoring a sentence — an Idea Tree draft the parameters card handed back
   *  (#1277) has no token of its own. */
  command?: string;
  /** The parameters the dialog confirmed, if its panel was used. They travel
   *  with the token because the dialog closes before the user sends, and are
   *  dropped with the token if the reader takes the flags back. */
  direction?: EvolveDirectionInput;
  /** Bumped on every seed, so choosing the same design twice still lands. */
  nonce: number;
  /** The surface that created it — an open Session's id, or the welcome page's
   *  draft key. A composer drawing any other surface ignores the seed (#1434).
   *  The shell also drops it when the session changes, but that runs in an
   *  effect: the newly opened session's composer has already mounted, so
   *  ownership is what keeps the sentence from arriving there. */
  owner: string;
  /** What the dialog collected, written after the token for the user to
   *  finish or replace. */
  text: string;
  /** Adopt the sentence only while the field is still empty.
   *
   *  A dropped draft is restored for the reader, never over them: the send
   *  that was skipped decided that from a report the field publishes in an
   *  effect, which a refresh resolving in the same tick can outrun. Checking
   *  the field where the seed lands makes the guard atomic. Deliberate seeds
   *  (a starter prompt, a design command) keep replacing, as they always have. */
  onlyIfEmpty?: boolean;
  /** Join the sentence to whatever the field already holds, instead of
   *  replacing it. The queue's restore takes this road when no live run is
   *  left to re-enter (F36): the sentence may not be sent — a send with no
   *  live run is an execution the reader never asked for — so it is appended
   *  to the draft, and nothing runs until the reader presses send. */
  appendToDraft?: boolean;
  /** Where the seed came from. `"queue-recall"` is the pencil's own recall
   *  path: its refusal is the one the shell restores through the queue (F36),
   *  because the sentence came from there and the row is already gone. Every
   *  other refused seed keeps its pre-queue behavior (F41): the send it was
   *  back-filling already decided where the sentence belongs, and the new
   *  session's composer is not it. */
  origin?: "queue-recall";
}

interface Props {
  approvalMode?: ApprovalMode;
  /** The open session's Reviewer preferences. `undefined` before the session's
   *  own record has been read — the menu then leaves the switch at its product
   *  default rather than claiming the user turned it off. */
  automaticReviewEnabled?: boolean;
  /** The system-wide Reviewer switch. `false` means the session's own switch
   *  has no effect, and the menu says why instead of pretending it works. */
  reviewerEnabled?: boolean;
  /** The Reviewer has a run queued or in flight for this session. The row
   *  then offers 停止审查 instead of 立即审查: one control, one state. */
  reviewerRunning?: boolean;
  reviewLevel?: ReviewerSpecialistLevel;
  onAutomaticReview?: (enabled: boolean) => void;
  onReviewLevel?: (level: ReviewerSpecialistLevel) => void;
  /** Review the session's current artifacts now, without waiting for a new
   *  version. Independent of 自动审阅: that decides whether a run happens by
   *  itself, this one asks for it explicitly. */
  onRunReview?: () => void;
  onStopReview?: () => void;
  /** The Project the next conversation would go into, for the landing strip's
   *  picker to mark. Undefined until the boot knows which Projects exist. */
  activeProjectId?: string;
  /** Why uploading is not on offer, or `undefined` when it is. A reason rather
   *  than a flag because the button's tooltip has to say what is missing. */
  attachBlocked?: string;
  /** #2139: the effective thinking value of the open Session, for the model
   *  menu. Absent where nothing has been resolved yet. */
  thinking?: EffectiveThinking;
  /** Reads the expert catalog for 专家's flyout. Absent in a static render,
   *  where the flyout is never opened and there is nothing to fetch. */
  client?: ApiClient;
  /** The open Session, for settings rows that read the session record, and
   *  the conversation the sketchpad reads into: without one (the welcome page)
   *  the pen button is not offered. */
  sessionId?: string;
  /** The per-file ceiling to state in that tooltip, already formatted. */
  attachLimit?: string;
  /** The files this turn already holds, shown above the input. */
  attachments: readonly Attachment[];
  /** Local read-only path references held for this turn (not copied into the
   *  workspace). Absent in static renders, where no selection can be made. */
  contextReferences?: readonly ComposerReference[];
  /** Why chat is gated, or `undefined` when it is not — the shell reports the
   *  JiuwenSwarm cluster is still starting. A reason rather than a flag so
   *  the placeholder can say what is being waited on. */
  jwBlocked?: string;
  /** Why this conversation cannot send at all — an archived Session is
   *  read-only. A reason rather than a flag, so the placeholder can say it. */
  readOnlyReason?: string;
  /** The welcome page's arrangement: the card floats, and a grey strip under
   *  it carries the project and the permission mode. */
  landing?: boolean;
  models: ModelProfile[];
  onApprovalMode: (mode: ApprovalMode) => void;
  /** 新建项目 from the landing strip: a Project needs nothing but a name. */
  onCreateProject: (name: string, externalRoot?: string) => void;
  /** Starts a new experiment. It is a row in 会话设置 rather than a control of
   *  its own: the header no longer carries a second entry point. Existing
   *  searches keep their cards in the transcript. The composer's draft rides
   *  along, so a sentence already written becomes the new design's task. */
  onEvolve?: (draft: string) => void;
  /** Opens the Idea Tree parameters card. The composer's draft rides along, so
   *  the research the card starts carries the objective already written instead
   *  of asking for it again. Absent where there is nothing to configure — a
   *  static render, for one. */
  onIdeaTree?: (draft: string) => void;
  onOpenSettings: () => void;
  /** A skill whose choice has more to it than its command: the pick is handed
   *  here with the draft it would have replaced, and `true` means the surface
   *  it opened has taken the draft, so no command is written. */
  onPickSkill?: (skill: SkillDescriptor, draft: string) => boolean;
  onSelectModel: (modelId: string) => void;
  /** Point the next conversation at a Project, or at none (`undefined`). */
  onSelectProject: (projectId?: string) => void;
  /** Binds an expert to the session, or clears the binding. */
  onSelectSpecialist?: (specialistId?: string) => void;
  /** Empty the attachment tray. */
  onClearAttachments: () => void;
  /** Add local read-only path references selected from the File/Folder menu. */
  onAddContextReferences?: (references: ComposerReference[]) => void;
  /** Remove one local read-only reference (by its path id). */
  onRemoveContextReference?: (id: string) => void;
  /** Reveal one local read-only reference in the system file manager. */
  onRevealContextReference?: (reference: ComposerReference) => void;
  /** Take one attachment out of the tray. */
  onRemoveAttachment: (id: string) => void;
  /** Upload a failed attachment again. */
  onRetryAttachment: (id: string) => void;
  /** `command` is the seeded token when the draft started from a setup
   *  dialog; the two are one message, but only the caller knows how to join
   *  them. */
  /** Returning a promise keeps the draft visible (and the input disabled)
   *  while a send prepares an account session; `false` means the send was
   *  dropped and the draft stays. */
  onSend: (content: string, command?: string, direction?: EvolveDirectionInput) => boolean | void | Promise<boolean | void>;
  /** Checks the Evolve runtime at send time for a `/evolve-design` draft.
   *  Resolves true only when a fresh status read says ready; omitted where the
   *  surface has no runtime to check. */
  onCheckEvolveReady?: () => Promise<boolean>;
  /** Reports the whole draft, not only whether the field has text: the shell
   *  keeps it under this surface's key, so leaving the page and coming back
   *  restores the sentence (and the command token) the reader was holding.
   *  `hasText` is still derived by the shell from `text`. */
  onDraftChange?: (draft: ComposerDraft) => void;
  /** A seed the composer refused (an `onlyIfEmpty` seed that found the field
   *  holding text) never landed — the shell that sent it owns the sentence it
   *  carried, so it is told, and the restore path (not a silent drop) is the
   *  shell's to run (F35). The seed travels whole — `origin` included — so
   *  the shell can tell a queue recall from a skipped send's back-fill and
   *  restore only the ones that are its to restore (F41). */
  onSeedRefused?: (seed: { command?: string; origin?: "queue-recall"; text: string }) => void;
  onStop: () => void;
  /** May answer whether the files landed; the sketchpad's drawing is kept until its image has. */
  onUpload: (files: File[]) => void | Promise<boolean | void>;
  /** Shown in the landing strip, beside the folder. Absent when the next
   *  conversation goes into no Project: the strip then shows the picker's
   *  invitation in place of a name. */
  projectName?: string;
  /** The Projects the landing strip's picker offers; the inbox is not one. */
  projects: Project[];
  /** Where the model menu gets each row's brand mark. A profile names its
   *  provider, and the provider knows its preset. */
  providers?: ModelProvider[];
  running: boolean;
  /** A starter prompt chosen on the welcome page, to be placed in the input. */
  seed?: LandingSeed;
  /** A design command a setup dialog placed here, drawn as a token before the
   *  input. Distinct from `seed`: the token is sent with the draft. */
  seededCommand?: SeededCommand;
  /** What this page was holding when it was last left. Read only when the
   *  composer mounts: the surface is keyed the same way, so a switch from one
   *  Session (or draft page) to another mounts a composer that starts from the
   *  sentence saved there. Later edits are reported through `onDraftChange`,
   *  not fed back into this prop. */
  initialDraft?: ComposerDraft;
  /** The surface this composer draws, named the way the shell names the page it
   *  is on. A seed whose `owner` is another surface belongs to the composer
   *  that surface draws, not to this one (#1434). Required rather than derived
   *  from `seededCommand`, so a mount that forgot it is a compile error and not
   *  a card whose confirm silently does nothing. */
  surfaceKey: string;
  /** Told when the reader drops that token. The seed is owned by the shell, so
   *  the composer cannot clear it alone: the other mount would keep drawing it. */
  onClearCommand?: () => void;
  selectedModelId?: string;
  /** Bumped by the shell when the skill catalog may have changed under this
   *  composer — 设置 was just closed. See the palette's read below. */
  skillsEpoch?: number;
  /** Bumped by the shell when the expert catalog may have changed under this
   *  composer — the rail's 专家 was just closed. Without it a role disabled there
   *  would still be drawn as enabled, and a renamed one with its old name. */
  specialistsEpoch?: number;
  unavailableModel?: boolean;
  /** Why the selection is unusable, when the shell knows better than the
   *  default "the model was deleted" copy — a signed-out credits model, say. */
  unavailableModelText?: string;
  /** The expert the open session is bound to, if any. */
  selectedSpecialistId?: string;
  /** The category the welcome page attached to this turn. */
  tag?: ComposerTag;
  uploading: boolean;
}

type Menu = "context" | "model" | "permission" | "settings";

/** The pen beside the plus: write or sketch, and have it read. */
function PenGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="17" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="17">
      <path d="M4 20l1.2-4.6L15.6 5a2.1 2.1 0 0 1 3 3L8.2 18.4z" />
      <path d="M13.8 6.8l3 3" />
    </svg>
  );
}

function PlusGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="17" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" viewBox="0 0 24 24" width="17">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

/** The paperclip/folder mark for 添加上下文, beside the upload plus. */
function ContextGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="17" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="17">
      <path d="M4.5 7.5a2 2 0 0 1 2-2h3l1.6 2h6.4a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2z" />
      <path d="M12 10.8v4.7M9.65 13.15h4.7" />
    </svg>
  );
}

function FolderMarkGlyph({ directory = false }: { directory?: boolean }) {
  if (directory) {
    return (
      <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="15">
        <path d="M3.5 7.5a2 2 0 0 1 2-2h3.2l1.7 2h8.1a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="15">
      <path d="M6.5 3.8h7.2L18 8.1v12.1H6.5z" />
      <path d="M13.6 3.9v4.3h4.3M9.3 12h6M9.3 15.4h4.2" />
    </svg>
  );
}

/** The sliders beside the plus: the session's own settings, not the app's. */
function SlidersGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="17" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="17">
      <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
      <circle cx="15" cy="7" r="2.1" />
      <circle cx="9" cy="17" r="2.1" />
    </svg>
  );
}

type SettingsPanel = "experts" | "reviewer";

/** The page-with-check that marks 自动审阅. */
function ReviewGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="18" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="18">
      <path d="M7 4.5h10a1.5 1.5 0 0 1 1.5 1.5v13A1.5 1.5 0 0 1 17 20.5H7A1.5 1.5 0 0 1 5.5 19V6A1.5 1.5 0 0 1 7 4.5z" />
      <path d="m9 12.6 2.2 2.2L15 10.6" />
    </svg>
  );
}

/** A triangle while a run can be started, a square while it can be stopped. */
function RunGlyph({ stop = false }: { stop?: boolean }) {
  if (stop) {
    return (
      <svg aria-hidden="true" fill="none" height="18" stroke="currentColor" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="18">
        <rect height="11" rx="1.8" width="11" x="6.5" y="6.5" />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" fill="none" height="18" stroke="currentColor" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="18">
      <path d="M8 5.6 18 12 8 18.4z" />
    </svg>
  );
}

/** Three shrinking bars: the level row, which is about how much is checked. */
function LevelGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="18" stroke="currentColor" strokeLinecap="round" strokeWidth="1.7" viewBox="0 0 24 24" width="18">
      <path d="M5 8.5h14M7.5 12.5h9M10.5 16.5h3" />
    </svg>
  );
}

/** The shield that marks permission, and its warning form for 完全访问. */
function ShieldGlyph({ alert = false }: { alert?: boolean }) {
  return (
    <svg aria-hidden="true" fill="none" height="18" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="18">
      <path d="M12 3.4 5.2 6.4v5.1c0 4.2 2.8 7.1 6.8 8.7 4-1.6 6.8-4.5 6.8-8.7V6.4z" />
      {alert ? (
        <>
          <path d="M12 8.7v3.4" />
          <path d="M12 15.6h.01" />
        </>
      ) : (
        <path d="m8.8 12.15 2.15 2.15 4.3-4.45" />
      )}
    </svg>
  );
}

/** The person that marks 专家. */
function PersonGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="18" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="18">
      <circle cx="12" cy="8" r="3.3" />
      <path d="M5.4 19.4c.7-3.2 3.4-5.2 6.6-5.2s5.9 2 6.6 5.2" />
    </svg>
  );
}

/** The tick against the chosen option in a flyout. */
function CheckGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="15">
      <path d="M4.5 12.5 9.5 17.5 19.5 6.5" />
    </svg>
  );
}

/** The ✕ that detaches the category chip from the turn. */
function CloseGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="11" stroke="currentColor" strokeLinecap="round" strokeWidth="1.9" viewBox="0 0 24 24" width="11">
      <path d="m6 6 12 12M18 6 6 18" />
    </svg>
  );
}

function ChevronRightGlyph() {
  return (
    <svg aria-hidden="true" className="session-menu-chev" fill="none" height="12" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="12">
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}

/** The dash in a quiet square: 专家's "none" option. */
function NoneGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeWidth="2" viewBox="0 0 24 24" width="14">
      <path d="M5 12h14" />
    </svg>
  );
}

/**
 * Scroll a list so its current row is visible, scrolling the list alone.
 *
 * `scrollIntoView` moves every scrollable ancestor, and the shell hides its
 * horizontal overflow: opening 专家 scrolled the shell sideways and dragged the
 * whole composer with it, so the flyout was measured against a position the
 * page no longer had. Nothing outside the list may move.
 *
 * The menu lists mark their current row with `aria-current`; the `/` palette
 * marks one with `aria-selected`, a listbox option's own state, so its row is
 * handed in instead of found by that attribute.
 */
function scrollRowIntoList(list: HTMLDivElement | null, row?: HTMLElement | null) {
  if (list === null) return;
  const current = row === undefined
    ? list.querySelector<HTMLElement>('[aria-current="true"]')
    : row;
  if (current === null) return;
  const listRect = list.getBoundingClientRect();
  const rowRect = current.getBoundingClientRect();
  if (rowRect.top < listRect.top) list.scrollTop += rowRect.top - listRect.top;
  else if (rowRect.bottom > listRect.bottom) list.scrollTop += rowRect.bottom - listRect.bottom;
}

/**
 * Where a flyout goes when the window cannot hold it beside its column.
 *
 * A flyout opens to the right of the card it belongs to. Near the window's
 * right edge that puts its own right edge outside the viewport, where the
 * shell's `overflow-x: hidden` clips it: the border and the end of every line
 * disappear, and there is no scrollbar that could reach them. Measured on mount
 * and on resize, so the flyout slides left just enough to fit instead of
 * crossing the edge.
 *
 * `style` stays `undefined` while the stylesheet's own `left: calc(100% + 4px)`
 * fits, so the ordinary window carries no inline geometry at all.
 */
/**
 * 权限模式's choices, beside the row that opened them.
 *
 * Each option says under its name what it allows. That sentence used to be a
 * `title`, which only a mouse reaches — for the one switch that widens what
 * the session can touch, the consequence has to be text on screen and a
 * description a screen reader reads.
 *
 * Exported because it is only mounted while its row is open.
 */
export function PermissionFlyout({
  mode,
  onApprovalMode,
  onClose,
  running = false,
}: {
  /** The current mode, or `undefined` while nothing has been chosen. */
  mode?: ApprovalMode;
  onApprovalMode: (mode: ApprovalMode) => void;
  onClose: () => void;
  /** A turn is in progress: the switch applies to what has not run yet, stops
   *  the session's kernels and shell sessions, and settles a waiting approval
   *  only when the new policy covers it. */
  running?: boolean;
}) {
  const flyout = useFlyoutPlacement();

  return (
    <div className="session-menu-flyout" ref={flyout.ref} style={flyout.style}>
      <button
        aria-describedby="session-permission-ask-desc"
        aria-label={TEXT.composer.permission}
        className={`session-flyout-row${mode === "ask_for_dangerous" ? " is-selected" : ""}`}
        onClick={() => {
          onApprovalMode("ask_for_dangerous");
          onClose();
        }}
        type="button"
      >
        <span className="session-flyout-icon">
          <ShieldGlyph />
        </span>
        <span className="session-flyout-text">
          <span className="session-flyout-label">{TEXT.composer.permission}</span>
          <span className="session-flyout-desc" id="session-permission-ask-desc">
            {TEXT.composer.permissionAskDesc}
          </span>
        </span>
        {mode === "ask_for_dangerous" ? (
          <span className="session-flyout-check">
            <CheckGlyph />
          </span>
        ) : null}
      </button>
      <button
        aria-describedby="session-permission-auto-desc"
        aria-label={TEXT.composer.permissionAuto}
        className={`session-flyout-row${mode === "auto" ? " is-selected" : ""}`}
        onClick={() => {
          onApprovalMode("auto");
          onClose();
        }}
        type="button"
      >
        <span className="session-flyout-icon">
          <ShieldGlyph />
        </span>
        <span className="session-flyout-text">
          <span className="session-flyout-label">{TEXT.composer.permissionAuto}</span>
          <span className="session-flyout-desc" id="session-permission-auto-desc">
            {TEXT.composer.permissionAutoDesc}
          </span>
        </span>
        {mode === "auto" ? (
          <span className="session-flyout-check">
            <CheckGlyph />
          </span>
        ) : null}
      </button>
      <button
        aria-describedby="session-permission-full-desc"
        aria-label={TEXT.composer.permissionFull}
        className={`session-flyout-row is-danger${mode === "always_allow" ? " is-selected" : ""}`}
        onClick={() => {
          onApprovalMode("always_allow");
          onClose();
        }}
        type="button"
      >
        <span className="session-flyout-icon">
          <ShieldGlyph alert />
        </span>
        <span className="session-flyout-text">
          <span className="session-flyout-label">{TEXT.composer.permissionFull}</span>
          <span className="session-flyout-desc" id="session-permission-full-desc">
            {TEXT.composer.permissionFullDesc}
          </span>
        </span>
        {mode === "always_allow" ? (
          <span className="session-flyout-check">
            <CheckGlyph />
          </span>
        ) : null}
      </button>
      {running ? (
        /* Visible, not only a title (#1330): the reader who opened this flyout
           mid-run is deciding what the rest of the running turn may do. The
           copy states the server's actual scope: teardown of the session's
           kernels and shell sessions, and a `direct_code` request that still
           asks on its own. */
        <p className="session-flyout-note">{TEXT.composer.permissionRunningHint}</p>
      ) : null}
    </div>
  );
}

/**
 * 会话设置, behind the sliders beside the plus: a column of the session's own
 * rows and, beside the open one, its choices. The two columns are separate
 * cards so a flyout is never clipped by the row column's own scroll box.
 *
 * 权限模式 is not one of these rows. It has its own control beside them in the
 * footer (#1204), and a second door to the same two choices only made this menu
 * look like it still held a setting the footer had taken over.
 *
 * Exported because it is only mounted while open, and a static render of the
 * composer never gets there.
 */
export function SessionSettingsMenu({
  approvalMode,
  automaticReviewEnabled,
  reviewerEnabled,
  reviewerRunning = false,
  experts,
  expertsLoading,
  onApprovalMode,
  onAutomaticReview,
  onClose,
  onEvolve,
  onIdeaTree,
  onReviewLevel,
  onRunReview,
  onSelectSpecialist,
  onStopReview,
  reviewLevel,
  running,
  selectedSpecialistId,
  sessionId,
  client,
}: {
  approvalMode?: ApprovalMode;
  /** Absent until the session's Reviewer record has been read. */
  automaticReviewEnabled?: boolean;
  /** Absent while the system-wide switch has not been read. */
  reviewerEnabled?: boolean;
  onApprovalMode?: (mode: ApprovalMode) => void;
  reviewerRunning?: boolean;
  onAutomaticReview?: (enabled: boolean) => void;
  onReviewLevel?: (level: ReviewerSpecialistLevel) => void;
  onRunReview?: () => void;
  onStopReview?: () => void;
  reviewLevel?: ReviewerSpecialistLevel;
  /** True while a run holds the menu's choices locked. */
  running?: boolean;
  /** The experts a session can be bound to, already read by the composer.
   *  Held there rather than here so reopening the menu does not blank the row
   *  above it back to 无 while the catalog is fetched again. */
  experts?: Specialist[];
  expertsLoading?: boolean;
  onClose: () => void;
  /** Opens the evolve surface. Absent in a static render, where the entry has
   *  nowhere to go. */
  onEvolve?: () => void;
  /** Opens the Idea Tree parameters card; absent in a static render. */
  onIdeaTree?: () => void;
  onSelectSpecialist?: (specialistId?: string) => void;
  selectedSpecialistId?: string;
  sessionId?: string;
  client?: ApiClient;
}) {
  const [panel, setPanel] = useState<SettingsPanel>();
  const reviewerFlyout = useFlyoutPlacement();
  const expertsFlyout = useFlyoutPlacement();
  // Three states, not two. "Unbound" is only when the Session holds no id at
  // all: a bound id whose row the catalog cannot show yet (still loading, the
  // row was just disabled and the read is in flight, or the catalog on screen
  // predates the binding) must never be drawn as 无. Doing that told the reader
  // the binding was gone while the server still had it (#binding-visibility).
  const selectedExpert = selectedSpecialistId === undefined
    ? undefined
    : (experts ?? []).find((row) => row.id === selectedSpecialistId);
  const expertLabel = selectedSpecialistId === undefined
    ? TEXT.composer.expertsNone
    : selectedExpert === undefined
      ? TEXT.composer.expertsBoundUnavailable
      : `${selectedExpert.name}${selectedExpert.enabled === false ? ` · ${TEXT.composer.expertsDisabled}` : ""}`;
  const expertHint = selectedSpecialistId === undefined
    ? TEXT.composer.expertsHint
    : selectedExpert === undefined
      ? TEXT.composer.boundExpertUnavailableHint
      : selectedExpert.enabled === false
        ? TEXT.composer.boundExpertDisabledHint
        : TEXT.composer.expertsHint;
  const toggle = (next: SettingsPanel) => setPanel((current) => (current === next ? undefined : next));

  return (
    <div className="composer-dropdown is-settings" onPointerDown={(event) => event.stopPropagation()}>
      <div className="session-menu">
        <div className="session-menu-panel">
          {/* An action rather than a setting: it opens a surface instead of
              showing a value, so it carries no value capsule or chevron. It
              sits first, the way the handoff orders this menu. */}
          {onEvolve === undefined ? null : (
            <>
              <button
                className="session-menu-row"
                onClick={() => {
                  onClose();
                  onEvolve();
                }}
                type="button"
              >
                <span className="session-menu-icon">
                  <EvolveGlyph size={18} />
                </span>
                <span className="session-menu-label">{TEXT.composer.evolveExperiment}</span>
              </button>
              <div className="session-menu-divider" />
            </>
          )}
          {/* 程序演进实验's sibling: the same kind of action, one row lower, and
              the only way into Idea Tree's parameters from a conversation. */}
          {onIdeaTree === undefined ? null : (
            <>
              <button
                className="session-menu-row"
                onClick={() => {
                  onClose();
                  onIdeaTree();
                }}
                type="button"
              >
                <span className="session-menu-icon">
                  <IdeaTreeGlyph size={18} />
                </span>
                <span className="session-menu-label">{TEXT.composer.ideaTree}</span>
              </button>
              <div className="session-menu-divider" />
            </>
          )}
          {/* The reviewer rows belong to a Session: with none open there is
              nothing to review, and the handlers would return early. */}
          {onRunReview === undefined ? null : (<>
          {/* 自动审阅 is a switch, not a flyout: it has one value and no
              choices behind it, exactly as the permission row's neighbour in
              the reference. The level row below is the one with options. */}
          <div className="session-menu-row is-static">
            <span className="session-menu-icon">
              <ReviewGlyph />
            </span>
            <span className="session-menu-label">{TEXT.reviewer.settings}</span>
            {onAutomaticReview === undefined ? null : (
              <Switch
                disabled={reviewerEnabled === false}
                label={TEXT.reviewer.settings}
                onChange={onAutomaticReview}
                value={automaticReviewEnabled ?? true}
              />
            )}
          </div>
          {/* This window offers no way to switch the reviewer back on: the
              system-wide switch is another client's or an older
              configuration's. A row that still offered a working switch
              would be lying about the outcome. */}
          {reviewerEnabled === false ? (
            <p className="session-menu-note" role="status">{TEXT.reviewer.unavailable}</p>
          ) : null}
          {/* Not gated on 自动审阅 either: the coordinator reads this level for
              a manual run as well, so turning automatic review off must not
              take away the only way to choose what 立即审查 will do. */}
          <button
            aria-expanded={panel === "reviewer"}
            aria-haspopup="true"
            className={`session-menu-row${panel === "reviewer" ? " is-open" : ""}`}
            disabled={reviewerEnabled === false}
            onClick={() => toggle("reviewer")}
            title={automaticReviewEnabled === false ? TEXT.reviewer.levelManualHint : undefined}
            type="button"
          >
            <span className="session-menu-icon">
              <LevelGlyph />
            </span>
            <span className="session-menu-label">{TEXT.reviewer.level}</span>
            <span className="session-menu-value">
              <span className="session-menu-value-text">
                {TEXT.reviewer.levelName(reviewLevel ?? "quick")}
              </span>
              <ChevronRightGlyph />
            </span>
          </button>
          {/* Not gated on 自动审阅: that switch decides whether a review happens
              by itself, while this row is the reader asking for one now. The
              label carries the state, so the same row starts and stops. Like
              程序演进实验, an action with nowhere to go is not drawn at all. */}
          <button
            className="session-menu-row"
            disabled={reviewerEnabled === false}
            onClick={() => (reviewerRunning ? onStopReview?.() : onRunReview())}
            type="button"
          >
            <span className="session-menu-icon">
              <RunGlyph stop={reviewerRunning} />
            </span>
            <span className="session-menu-label">
              {reviewerRunning ? TEXT.reviewer.stopRun : TEXT.reviewer.runNow}
            </span>
          </button>
          <div className="session-menu-divider" />
          </>)}
          <button
            aria-describedby="session-experts-hint"
            aria-expanded={panel === "experts"}
            aria-haspopup="true"
            className={`session-menu-row${panel === "experts" ? " is-open" : ""}`}
            onClick={() => toggle("experts")}
            type="button"
          >
            <span className="session-menu-icon">
              <PersonGlyph />
            </span>
            <span className="session-menu-label">{TEXT.composer.experts}</span>
            <span className="session-menu-value">
              <span className="session-menu-value-text">{expertLabel}</span>
              <ChevronRightGlyph />
            </span>
            {/* The row's explanation, shown over it on hover. It is aria-hidden
                because a tooltip inside the button would otherwise be read as
                part of the row's name; the hidden sentence below carries the
                same words to assistive technology. */}
            <span aria-hidden="true" className="session-menu-tip">{expertHint}</span>
          </button>
          <span className="sr-only" id="session-experts-hint">{expertHint}</span>
          {sessionId !== undefined && client !== undefined
            ? <SessionEnvironmentRow client={client} disabled={running || reviewerRunning} sessionId={sessionId} />
            : null}
        </div>

        {panel === "reviewer" ? (
          <div className="session-menu-flyout" ref={reviewerFlyout.ref} style={reviewerFlyout.style}>
            {REVIEWER_LEVELS.map((level) => (
              <button
                className={`session-flyout-row${reviewLevel === level ? " is-selected" : ""}`}
                key={level}
                onClick={() => {
                  onReviewLevel?.(level);
                  onClose();
                }}
                type="button"
              >
                <span className="session-flyout-text">
                  <span className="session-flyout-label">{TEXT.reviewer.levelName(level)}</span>
                  <span className="session-flyout-desc">
                    {level === "deep" ? TEXT.reviewer.levelDeepDesc : TEXT.reviewer.levelQuickDesc}
                  </span>
                </span>
                {reviewLevel === level ? (
                  <span className="session-flyout-check">
                    <CheckGlyph />
                  </span>
                ) : null}
              </button>
            ))}
          </div>
        ) : null}

        {panel === "experts" ? (
          <ExpertFlyout
            loading={expertsLoading ?? false}
            onClose={onClose}
            onSelect={(specialistId) => {
              onSelectSpecialist?.(specialistId);
              onClose();
            }}
            selectedId={selectedSpecialistId}
            specialists={experts ?? []}
          />
        ) : null}
      </div>
    </div>
  );
}

/** The magnifier at the start of 专家's search field. */
function SearchGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" viewBox="0 0 24 24" width="15">
      <circle cx="11" cy="11" r="6" />
      <path d="m16 16 4 4" />
    </svg>
  );
}

/** The colours an expert's initial can take. They carry nothing — the list is
 *  ordered and filtered — they only make one row easier to find again. */
const EXPERT_TONES = ["is-blue", "is-pink", "is-amber", "is-violet", "is-teal"] as const;

function expertTone(id: string): string {
  let hash = 0;
  for (const character of id) hash = (hash * 31 + (character.codePointAt(0) ?? 0)) % 997;
  return EXPERT_TONES[hash % EXPERT_TONES.length] ?? "is-blue";
}

/**
 * Put focus and the caret at the end of a draft that was just filled in — on
 * the next frame, after React has painted the new text into the field — and
 * return the cancel an effect hands back. Both a starter prompt and a design's
 * command land in the input rather than sending immediately, so the reader is
 * meant to keep typing after them.
 */
function focusAtEnd(node: HTMLTextAreaElement): () => void {
  const frame = window.requestAnimationFrame(() => {
    node.focus();
    const end = node.value.length;
    node.setSelectionRange(end, end);
  });
  return () => window.cancelAnimationFrame(frame);
}


/**
 * 专家's choices: the experts this app can bind to a session.
 *
 * The reference lists them the way a catalog does — a search line, then one
 * row per expert with its initial and its one-line description — rather than
 * as a menu of names. 无 keeps its place at the top of the list: it is how a
 * binding is undone.
 *
 * Exported because it is only mounted while its row is open.
 */
export function ExpertFlyout({
  loading,
  onClose,
  onSelect,
  selectedId,
  specialists,
}: {
  loading: boolean;
  onClose: () => void;
  onSelect: (specialistId?: string) => void;
  selectedId?: string;
  specialists: Specialist[];
}) {
  const [query, setQuery] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const flyout = useFlyoutPlacement();
  const shown = filterExperts(specialists, query);

  // The list can be longer than the card; opening it on the bound expert is
  // what shows the reader where the session stands, without hunting for the
  // tick.
  useEffect(() => {
    scrollRowIntoList(list.current);
  }, []);

  return (
    <div className="session-menu-flyout is-experts" ref={flyout.ref} style={flyout.style}>
      <label className="expert-search">
        <SearchGlyph />
        <input
          aria-label={TEXT.composer.expertsSearch}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={TEXT.composer.expertsSearch}
          type="search"
          value={query}
        />
      </label>
      <div className="session-menu-divider" />
      <div className="expert-list" ref={list}>
        <button
          aria-current={selectedId === undefined ? "true" : undefined}
          className={`expert-row${selectedId === undefined ? " is-selected" : ""}`}
          onClick={() => onSelect(undefined)}
          type="button"
        >
          <span className="expert-mark is-none">
            <NoneGlyph />
          </span>
          <span className="expert-text">
            <span className="expert-name">{TEXT.composer.expertsNone}</span>
          </span>
          {selectedId === undefined ? (
            <span className="session-flyout-check">
              <CheckGlyph />
            </span>
          ) : null}
        </button>
        {shown.map((specialist) => {
          const selected = specialist.id === selectedId;
          return (
            <button
              aria-current={selected ? "true" : undefined}
              className={`expert-row${selected ? " is-selected" : ""}`}
              disabled={specialist.enabled === false}
              key={specialist.id}
              onClick={() => onSelect(specialist.id)}
              type="button"
            >
              <span className={`expert-mark ${expertTone(specialist.id)}`}>
                {specialist.name.slice(0, 1)}
              </span>
              <span className="expert-text">
                <span className="expert-name">
                  {specialist.name}{specialist.enabled === false ? ` · ${TEXT.composer.expertsDisabled}` : ""}
                </span>
                {specialist.description === "" ? null : (
                  <span className="expert-desc">{specialist.description}</span>
                )}
              </span>
              {selected ? (
                <span className="session-flyout-check">
                  <CheckGlyph />
                </span>
              ) : null}
            </button>
          );
        })}
        {loading && shown.length === 0 ? (
          <p className="expert-note">{TEXT.composer.expertsLoading}</p>
        ) : null}
        {!loading && shown.length === 0 ? (
          <p className="expert-note">{TEXT.composer.expertsEmpty}</p>
        ) : null}
      </div>
      <p className="expert-note expert-binding-hint">{TEXT.composer.expertsBindingHint}</p>
    </div>
  );
}

function Chevron({ down = true }: { down?: boolean }) {
  return (
    <svg
      className="model-chev"
      fill="none"
      height="12"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2.2"
      style={down ? undefined : { transform: "rotate(180deg)" }}
      viewBox="0 0 24 24"
      width="12"
    >
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

/**
 * The model menu's contents: the models, a hairline, and the way to add one.
 *
 * One row per model. Non-credits rows show `provider · model` as visible text
 * (wrapping the model name to a second line when needed), because the brand mark
 * alone cannot tell two providers with the same brand apart (#2368); the full
 * string is also the row's accessible name. A credits row shows the model name
 * alone beside its 积分/Credits badge (#2474), while the full name stays in its
 * title and accessible name. The composer pill uses the same derivation, so the
 * two agree.
 */
export function ModelMenu({
  models,
  onAdd,
  onSelect,
  providers = [],
  selectedId,
  thinking,
}: {
  models: ModelProfile[];
  onAdd: () => void;
  onSelect: (modelId: string) => void;
  providers?: ModelProvider[];
  selectedId?: string;
  /** #2139: what the next run will send, and which layer chose it. Absent on a
   *  page with no open Session yet: there is nothing to resolve it against. */
  thinking?: EffectiveThinking;
}) {
  const list = useRef<HTMLDivElement>(null);

  // With more models than the list can show, the one in use may start below
  // the fold. Put it in view without moving the card.
  useEffect(() => {
    scrollRowIntoList(list.current);
  }, [selectedId]);

  return (
    <>
      {/* No line on an endpoint with no thinking control: no thinking field is
          on the wire at all, so naming a pair would describe a value the
          request never carries. */}
      {thinking === undefined || thinking.source === "endpoint" ? null : (
        <p className="model-menu-thinking" title={TEXT.composer.thinkingHint}>
          {TEXT.composer.thinkingEffective(
            TEXT.settings.model.thinking.modes[thinking.mode] ?? thinking.mode,
            thinking.effort,
            TEXT.settings.model.thinking.source[thinking.source],
          )}
        </p>
      )}
      <div className="model-menu-list" ref={list}>
        {models.map((model) => {
          const name = modelDisplayName(model, providers);
          const current = model.id === selectedId;
          // The badge follows the model, not the selection: the credits price
          // is the same whether this row is the one in use or not.
          const credits = isCreditsModel(model, modelProviderOf(model, providers));
          return (
            <button
              aria-current={current ? "true" : undefined}
              aria-label={credits ? TEXT.composer.creditsModelRow(name) : name}
              className="model-option"
              data-model-id={model.id}
              key={model.id}
              onClick={() => onSelect(model.id)}
              title={name}
              type="button"
            >
              <span
                aria-hidden="true"
                className="model-option-icon"
                data-brand={modelBrand(model, providers)}
              />
              <span className="model-option-text">
                {credits ? (
                  // 积分 marks a credits row, so it names the model alone.
                  <span className="model-option-label" title={name}>{modelLabel(name)}</span>
                ) : (
                  <ModelName className="model-option-label" parts={modelNameParts(model, providers)}>{name}</ModelName>
                )}
                {credits ? (
                  <span
                    aria-hidden="true"
                    className="model-option-badge"
                    title={TEXT.composer.creditsModelHint}
                  >
                    {TEXT.composer.creditsModel}
                  </span>
                ) : null}
              </span>
              {current ? (
                <span className="model-option-check">
                  <CheckGlyph />
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      <div className="model-menu-divider" />
      <button className="model-option is-add" onClick={onAdd} type="button">
        <span aria-hidden="true" className="model-option-plus">
          <PlusGlyph />
        </span>
        <span className="model-option-label">{TEXT.composer.addCustomModel}</span>
      </button>
    </>
  );
}

/** The folder-open mark beside a local-path chip: reveal in the OS manager. */
function OpenFolderGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="14">
      <path d="M4 8a2 2 0 0 1 2-2h3l1.6 2H18a2 2 0 0 1 2 2v1" />
      <path d="M4 8v9a2 2 0 0 0 2 2h10l3.2-8H7.4z" />
    </svg>
  );
}

/**
 * 「添加上下文」's menu and, after choosing a folder, its file checklist.
 *
 * Files comes straight from the native multi-select dialog. Folder lists the
 * directory's direct files through the main process with sizes and checkboxes;
 * confirming adds only the ticked entries (the folder itself is an explicit
 * row). Cancelling, or confirming with nothing ticked (the button is disabled),
 * adds no empty chip. A plain browser has no shell bridge and says so instead
 * of enabling controls that cannot work.
 */
export function AddContextMenu({
  onAdd,
  onClose,
}: {
  onAdd?: (references: ComposerReference[]) => void;
  onClose: () => void;
}) {
  const bridge = localContextBridge();
  const platform = localContextPlatform();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [folder, setFolder] = useState<{
    folder: { name: string; path: string };
    entries: LocalContextEntry[];
    selected: Set<string>;
    truncated: boolean;
  }>();

  const chooseFiles = async () => {
    if (!bridge) {
      setNotice(TEXT.localContext.noShell);
      return;
    }
    setBusy(true);
    setNotice(undefined);
    try {
      const result = await bridge.pickFiles();
      if (result.canceled) return;
      const references = (result.files ?? [])
        .map((entry) => toLocalPathReference({ ...entry, kind: "file" }))
        .filter((entry): entry is ComposerReference => entry !== undefined);
      if (references.length === 0) {
        setNotice(TEXT.localContext.pickFailed);
        return;
      }
      onAdd?.(references);
      onClose();
    } catch {
      setNotice(TEXT.localContext.pickFailed);
    } finally {
      setBusy(false);
    }
  };

  const chooseFolder = async () => {
    if (!bridge) {
      setNotice(TEXT.localContext.noShell);
      return;
    }
    setBusy(true);
    setNotice(undefined);
    try {
      const picked = await bridge.pickFolder();
      if (picked.canceled) return;
      if (!picked.folder) {
        setNotice(picked.reason === "not-a-directory" ? TEXT.localContext.folderListFailed : TEXT.localContext.pickFailed);
        return;
      }
      const listed = await bridge.listFolder(picked.folder.path);
      if (!listed.ok || listed.entries === undefined) {
        setNotice(listed.reason === "missing"
          ? TEXT.localContext.missing(picked.folder.name)
          : TEXT.localContext.folderListFailed);
        return;
      }
      // The listed files start ticked so a folder can be added in one press;
      // the folder itself is an explicit row the reader may tick instead.
      setFolder({
        entries: listed.entries,
        folder: {
          name: listed.name ?? picked.folder.name,
          path: listed.path ?? picked.folder.path,
        },
        selected: new Set(listed.entries.map((entry) => entry.path)),
        truncated: listed.truncated === true,
      });
    } catch {
      setNotice(TEXT.localContext.folderListFailed);
    } finally {
      setBusy(false);
    }
  };

  const toggle = (path: string) => {
    setFolder((current) => {
      if (!current) return current;
      const selected = new Set(current.selected);
      if (selected.has(path)) selected.delete(path);
      else selected.add(path);
      return { ...current, selected };
    });
  };

  const confirmFolder = () => {
    if (!folder || folder.selected.size === 0) return;
    const references: ComposerReference[] = [];
    if (folder.selected.has(folder.folder.path)) {
      const whole = toLocalPathReference({ kind: "directory", name: folder.folder.name, path: folder.folder.path });
      if (whole) references.push(whole);
    }
    for (const entry of folder.entries) {
      if (!folder.selected.has(entry.path)) continue;
      const reference = toLocalPathReference({ kind: entry.kind, name: entry.name, path: entry.path });
      if (reference) references.push(reference);
    }
    if (references.length === 0) return;
    onAdd?.(references);
    onClose();
  };

  if (folder !== undefined) {
    return (
      <div className="context-menu is-folder" role="dialog" aria-label={TEXT.localContext.folderTitle(folder.folder.name)}>
        <div className="context-menu-head" title={folder.folder.path}>{TEXT.localContext.folderTitle(folder.folder.name)}</div>
        <div className="context-folder-list">
          <label className="context-check-row">
            <input
              checked={folder.selected.has(folder.folder.path)}
              onChange={() => toggle(folder.folder.path)}
              type="checkbox"
            />
            <span className="context-check-name">{TEXT.localContext.wholeFolder}</span>
            <span className="context-check-meta">{folder.folder.name}</span>
          </label>
          <div className="context-folder-section">{TEXT.localContext.filesSection}</div>
          {folder.entries.length === 0 ? (
            <p className="context-note">{TEXT.localContext.folderEmpty}</p>
          ) : folder.entries.map((entry) => (
            <label className="context-check-row" key={entry.path} title={entry.path}>
              <input
                checked={folder.selected.has(entry.path)}
                onChange={() => toggle(entry.path)}
                type="checkbox"
              />
              <span className="context-check-name">{entry.name}</span>
              <span className="context-check-meta">{formatFileSize(entry.size ?? 0)}</span>
            </label>
          ))}
          {folder.truncated ? (
            <p className="context-note">{TEXT.localContext.folderTruncated(folder.entries.length)}</p>
          ) : null}
        </div>
        <div className="context-menu-actions">
          <button className="context-action" onClick={onClose} type="button">{TEXT.localContext.cancel}</button>
          <button
            className="context-action is-primary"
            disabled={folder.selected.size === 0}
            onClick={confirmFolder}
            type="button"
          >
            {TEXT.localContext.confirm(folder.selected.size)}
          </button>
        </div>
        <p className="context-note">{TEXT.localContext.readOnlyNote}</p>
        {platform === "win32" ? <p className="context-note is-warning">{TEXT.localContext.windowsReadOnly}</p> : null}
      </div>
    );
  }

  return (
    <div aria-label={TEXT.localContext.menuLabel} className="context-menu" role="menu">
      <div className="context-menu-head">{TEXT.localContext.menuLabel}</div>
      <button
        className="context-menu-row"
        disabled={bridge === undefined || busy}
        onClick={() => void chooseFiles()}
        role="menuitem"
        type="button"
      >
        <span className="context-menu-icon"><FolderMarkGlyph /></span>
        <span className="context-menu-text">
          <span className="context-menu-label">{TEXT.localContext.files}</span>
          <span className="context-menu-desc">{TEXT.localContext.filesHint}</span>
        </span>
      </button>
      <button
        className="context-menu-row"
        disabled={bridge === undefined || busy}
        onClick={() => void chooseFolder()}
        role="menuitem"
        type="button"
      >
        <span className="context-menu-icon"><FolderMarkGlyph directory /></span>
        <span className="context-menu-text">
          <span className="context-menu-label">{TEXT.localContext.folder}</span>
          <span className="context-menu-desc">{TEXT.localContext.folderHint}</span>
        </span>
      </button>
      <p className="context-note">{TEXT.localContext.readOnlyNote}</p>
      {platform === "win32" ? <p className="context-note is-warning">{TEXT.localContext.windowsReadOnly}</p> : null}
      {bridge === undefined ? <p className="context-note is-warning" role="status">{TEXT.localContext.noShell}</p> : null}
      {notice === undefined ? null : <p className="context-note is-error" role="status">{notice}</p>}
    </div>
  );
}

/** The local read-only references held for this turn, above the input. An
 *  empty list renders nothing, so removing the last/refusing a picker leaves
 *  no empty chip behind. */
export function ContextReferenceTray({
  onOpen,
  onRemove,
  references,
}: {
  onOpen?: (reference: ComposerReference) => void;
  onRemove?: (id: string) => void;
  references: readonly ComposerReference[];
}) {
  const shown = references.filter((reference) => {
    const path = reference.path ?? reference.id;
    return reference.kind === "local_path" && typeof path === "string" && path.trim() !== "";
  });
  if (shown.length === 0) return null;
  return (
    <div aria-label={TEXT.localContext.tray} className="context-tray" role="list">
      {shown.map((reference) => {
        const path = reference.path ?? reference.id;
        const directory = reference.pathKind === "directory";
        const label = reference.label.trim() || path;
        return (
          <div className="context-chip" key={path} role="listitem" title={path}>
            <span className="context-chip-icon" data-kind={directory ? "directory" : "file"}>
              <FolderMarkGlyph directory={directory} />
            </span>
            <span className="context-chip-text">
              <span className="context-chip-name">{label}</span>
              <span className="context-chip-meta">
                {directory ? TEXT.localContext.kindFolder : TEXT.localContext.kindFile}
              </span>
            </span>
            <button
              aria-label={TEXT.localContext.openInFileManager(label)}
              className="context-chip-open"
              onClick={() => onOpen?.(reference)}
              title={TEXT.localContext.openInFileManager(label)}
              type="button"
            >
              <OpenFolderGlyph />
            </button>
            <button
              aria-label={TEXT.localContext.remove(label)}
              className="context-chip-remove"
              onClick={() => onRemove?.(path)}
              title={TEXT.localContext.remove(label)}
              type="button"
            >
              <CloseGlyph />
            </button>
          </div>
        );
      })}
    </div>
  );
}

/**
 * A model's name in a line too narrow to hold all of it. When the name has a
 * provider half, the model half keeps its width and the provider half is the
 * one cut short: `华为账号积分 · <model>` used to lose its model to the
 * ellipsis, which is the half that tells the rows apart. The text is unchanged
 * — `provider · model` — so the line's accessible name and a reader selecting
 * it still get the whole of it. Only the composer's pill and the menu's rows
 * that are not credits models use it; a credits row names the model alone.
 */
function ModelName({ children, className, parts, title }: {
  children: ReactNode;
  className: string;
  /** The two halves of `children`; absent when the name is one string. */
  parts?: { provider: string | undefined; model: string };
  title?: string;
}) {
  if (parts?.provider === undefined) return <span className={className} title={title}>{children}</span>;
  return (
    <span className={`${className} model-name-split`} title={title}>
      <span className="model-name-provider">{`${parts.provider} · `}</span>
      <span className="model-name-model">{parts.model}</span>
    </span>
  );
}

/**
 * The composer, as the handoff draws it: one rounded card, the input over a
 * footer of 上传, 会话设置, the model and 发送.
 *
 * The plus does one thing — it opens the file picker, because uploading is the
 * only way of giving the turn more than text this service carries. Permission
 * and 专家 live behind the sliders beside it, the way the reference groups a
 * session's own settings.
 */
export function Composer({
  activeProjectId,
  thinking,
  approvalMode,
  automaticReviewEnabled,
  reviewerEnabled,
  reviewerRunning,
  onRunReview,
  onStopReview,
  attachBlocked,
  attachLimit,
  attachments,
  contextReferences = [],
  jwBlocked,
  readOnlyReason,
  client,
  sessionId,
  initialDraft,
  landing = false,
  models,
  onApprovalMode,
  onAutomaticReview,
  onReviewLevel,
  onClearAttachments,
  onAddContextReferences,
  onClearCommand,
  onCreateProject,
  onEvolve,
  onIdeaTree,
  onOpenSettings,
  onPickSkill,
  onRemoveAttachment,
  onRevealContextReference,
  onRemoveContextReference,
  onRetryAttachment,
  onSelectModel,
  onSelectProject,
  onSelectSpecialist,
  onSend,
  onCheckEvolveReady,
  onDraftChange,
  onSeedRefused,
  onStop,
  onUpload,
  projectName,
  projects,
  providers = [],
  reviewLevel,
  running,
  seed,
  seededCommand,
  selectedModelId,
  skillsEpoch = 0,
  specialistsEpoch = 0,
  surfaceKey,
  unavailableModel = false,
  unavailableModelText,
  selectedSpecialistId,
  tag,
  uploading,
}: Props) {
  // The shell resolves a mode for every surface (the session's, the reader's last
  // choice, or the project/global default); asking is only the last fallback, so
  // there is no third "follow settings" state (#1204 owner decision).
  const mode = approvalMode ?? "ask_for_dangerous";
  const fullAccess = mode === "always_allow";
  const autoMode = mode === "auto";
  /** The seed this surface may draw: only the one it created itself.
   *
   *  The shell drops a seed when the session changes, but as an effect, so the
   *  composer of the session being opened renders once with the old seed still
   *  in hand — and its initial state is exactly what that first render reads
   *  (#1434). Ownership is checked here, where the surface being drawn is
   *  known, so no later mount can adopt another surface's sentence. */
  const ownSeed = seededCommand !== undefined && seededCommand.owner === surfaceKey
    ? seededCommand
    : undefined;
  // A restored draft comes first: the page was holding a sentence before this
  // mount, and a seed that only fills empty fields must see that sentence and
  // refuse rather than replace it with its own. A deliberate seed still wins
  // through the effect below, which runs after the first frame.
  const [text, setText] = useState(initialDraft?.text ?? ownSeed?.text ?? "");
  /** The dialog's flags, kept apart from the sentence so the token cannot be
   *  edited into something the agent no longer understands. Seeded in the
   *  initial state as well as in the effect below, so a composer mounted with
   *  a token already in hand draws it on the first frame. */
  const [command, setCommand] = useState<string | undefined>(initialDraft?.command ?? ownSeed?.command);
  /** The parameters the token carries. Kept beside it rather than read from
   *  `ownSeed` at submit time: a restored draft has flags that belong to the
   *  sentence, and the seed that put them there may already be gone. */
  const [direction, setDirection] = useState<EvolveDirectionInput | undefined>(
    initialDraft?.direction ?? ownSeed?.direction,
  );
  /** The command the last applied seed owned. When the shell drops that seed,
   *  the token goes with it — but a token restored from `initialDraft` has no
   *  seed to drop, so the first mount must not clear it. */
  const seedCommand = useRef<string | undefined>(ownSeed?.command);
  /** True while a send awaits the account session. The draft stays in the
   *  field, so a slow refresh cannot look like a press that was dropped. */
  const [sending, setSending] = useState(false);
  /** True while a design send is asking the runtime for a fresh status. */
  const [checkingEvolve, setCheckingEvolve] = useState(false);
  /** The last design send was refused because the runtime was not ready; the
   *  sentence stays while the preserved draft is still an evolve command. */
  const [evolveNotReady, setEvolveNotReady] = useState(false);
  /** True from the first press of a send until the draft has been committed
   *  cleared, or a send the shell dropped/failed has settled. Covers the whole
   *  press, including the evolve readiness check before the shell is called. A
   *  ref rather than render state because two clicks in the same task both read
   *  the closure from before the first press ever committed anything (#3090). */
  const sendInFlight = useRef(false);
  useEffect(() => {
    if (text === "" && command === undefined && direction === undefined) {
      sendInFlight.current = false;
    }
  }, [command, direction, text]);
  /** The field text as of the latest commit. The seed effect below cannot list
   *  `text` as a dependency without reapplying itself on every keystroke, and a
   *  report published from a passive effect can lag a refresh that resolves in
   *  the same tick. This effect runs before the seed effect on a commit that
   *  carries both, so the ref is the atomic answer to "is the field empty". */
  const latestText = useRef(text);
  useEffect(() => {
    latestText.current = text;
    onDraftChange?.({
      text,
      ...(command === undefined ? {} : { command }),
      ...(command === undefined || direction === undefined ? {} : { direction }),
    });
  }, [command, direction, onDraftChange, text]);
  const [menu, setMenu] = useState<Menu>();
  /** Each composer menu's anchor wraps its trigger and dropdown together, so a
   *  pointer press inside either is not an outside dismissal. The trigger ref
   *  is where Escape hands focus back after closing the menu. */
  const menuAnchors = useRef<Record<Menu, HTMLSpanElement | null>>({
    context: null,
    model: null,
    permission: null,
    settings: null,
  });
  const menuTriggers = useRef<Record<Menu, HTMLButtonElement | null>>({
    context: null,
    model: null,
    permission: null,
    settings: null,
  });
  /** The sketchpad: open or not, the image it was opened to read, and the
   *  strokes it holds, kept here so closing it does not lose the drawing. */
  const [sketch, setSketch] = useState<{ image?: { name: string; path: string } }>();
  const [sketchStrokes, setSketchStrokes] = useState<InkStroke[]>([]);
  // A drawing belongs to the conversation it was begun in.
  useEffect(() => {
    setSketch(undefined);
    setSketchStrokes([]);
  }, [sessionId]);
  const area = useRef<HTMLTextAreaElement>(null);
  // Inserting a reading hands the keyboard to the draft. The pad's focus trap
  // gives the focus back to whatever opened it as the pad unmounts, so the
  // draft takes it in the effect of that commit, which runs after the trap's.
  const focusDraftAfterPad = useRef(false);
  useEffect(() => {
    if (sketch || !focusDraftAfterPad.current) return;
    focusDraftAfterPad.current = false;
    area.current?.focus();
  }, [sketch]);
  // A restored sentence should read as "where I left off": the caret goes to
  // its end, without pulling focus back from the project picker the reader used
  // to come here.
  useEffect(() => {
    const node = area.current;
    if (node === null || node.value === "") return;
    node.setSelectionRange(node.value.length, node.value.length);
  }, []);
  const picker = useRef<HTMLInputElement>(null);
  /** The input row and the command token inside it, measured together: the
   *  token sits on the first line only and the field is indented by its width,
   *  so both numbers have to come from the actual layout. */
  const row = useRef<HTMLDivElement>(null);
  const token = useRef<HTMLSpanElement>(null);

  // Keep the bound expert's name visible while refreshing after a settings change.
  // The epoch is in the cache key, not just a dependency: `useLoaded` re-reads
  // when the remembered key changes, and a disable in 设置 must reach this
  // composer without a window reload (#binding-visibility).
  const experts = useLoaded(
    () => client === undefined ? Promise.resolve([]) : listSpecialists(client),
    client === undefined ? undefined : { client, key: `composer-specialists:${specialistsEpoch}` },
  );
  // The last catalog actually read. A new epoch starts the cache empty, so for
  // one frame `experts.value` is undefined; painting the bound expert's name
  // from this keeps 会话设置 from flashing "unavailable" whenever 设置 closes.
  // A fresh answer always replaces it, so a deleted role still disappears.
  const lastExperts = useRef<Specialist[]>([]);
  if (experts.value !== undefined) lastExperts.current = experts.value;
  const expertCatalog = experts.value ?? lastExperts.current;

  /** The skills `/` can offer. Read once with the experts: both are small
   *  catalogs, and the palette has to have something to draw the moment the
   *  slash is typed. `skillsEpoch` re-reads it after 设置 closes, where a skill
   *  may have been imported or edited. */
  const [skills, setSkills] = useState<SkillDescriptor[]>([]);
  useEffect(() => {
    if (client === undefined) return;
    let cancelled = false;
    void listSkills(client)
      .then((rows) => {
        if (!cancelled) setSkills(rows);
      })
      .catch(() => {
        if (!cancelled) setSkills([]);
      });
    return () => {
      cancelled = true;
    };
  }, [client, skillsEpoch]);

  // The palette is derived from the draft rather than opened by a key: it is
  // showing exactly while the draft is one `/` command (see `slashQuery`), so
  // typing the space that starts the request closes it without any state to
  // keep in step. Only the highlighted row and an explicit Escape are state.
  const query = slashQuery(text);
  const choices = query === undefined ? [] : skillChoices(skills, query);
  const [highlight, setHighlight] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => setHighlight(0), [query]);
  useEffect(() => setDismissed(false), [query]);
  const open = choices.length > 0 && !dismissed;
  const active = Math.min(highlight, Math.max(choices.length - 1, 0));
  // The list scrolls under the highlight rather than growing past its fold: a
  // catalog is not bounded by the palette's height, so the row the arrows land
  // on has to be brought into view. Only the list moves (see
  // `scrollRowIntoList`) — the composer stays where the reader put it.
  const palette = useRef<HTMLDivElement>(null);
  const paletteRows = useRef<Array<HTMLButtonElement | null>>([]);
  useEffect(() => {
    if (!open) return;
    scrollRowIntoList(palette.current, paletteRows.current[active] ?? null);
  }, [active, open, query]);

  const pickSkill = (skill: SkillDescriptor) => {
    // A skill with a setup surface of its own takes the pick: its command
    // carries flags the dialog asks for, so writing the bare command would
    // only be a step towards opening that dialog anyway. The draft goes with
    // it — a task already written belongs in the dialog's task field — and is
    // emptied here because the slash was the whole of it.
    if (onPickSkill?.(skill, text) === true) {
      setText("");
      setDismissed(true);
      return;
    }
    setText(skillDraft(skill));
    setDismissed(true);
    const node = area.current;
    if (!node) return;
    node.focus();
    const end = node.value.length;
    node.setSelectionRange(end, end);
  };

  const selected = models.find((model) => model.id === selectedModelId);
  /** The pill and the menu rows use one naming rule: the provider from its
   *  current record, then the model half of the stored name. */
  const selectedName = selected ? modelDisplayName(selected, providers) : undefined;
  // A run in flight does not block sending: the message joins the queue
  // behind it (the server owns the ordering), so the composer stays usable
  // and the key just changes its meaning — see the button row below. The
  // account-session refresh is a different wait: nothing was handed to the
  // server yet, so the same draft keeps its turn and a second press must
  // not start a second send.
  /** This draft is an Idea Tree command with no task under it — typed bare, or
   *  seeded as a token with an empty box. Such a draft cannot start a research,
   *  so the send is disabled and a hint asks for the task instead of letting the
   *  press look available and do nothing (#1631). A seeded token keeps its
   *  command apart from the sentence, so the task is the box's own text. */
  const missingIdeaTask = command === undefined
    ? ideaTaskMissing(text)
    : isIdeaTreeCommand(command) && text.trim() === "";
  const ideaTaskHint = missingIdeaTask && readOnlyReason === undefined && jwBlocked === undefined;
  const busy = sending || checkingEvolve;
  const draftIsEvolve = command === undefined ? isEvolveCommand(text) : isEvolveCommand(command);
  const evolveReadyHint = evolveNotReady && draftIsEvolve;
  const describedBy = ideaTaskHint
    ? "composer-idea-task-hint"
    : evolveReadyHint ? "composer-evolve-not-ready-hint" : undefined;
  const canSend = text.trim() !== "" && !missingIdeaTask && !busy && jwBlocked === undefined
    && readOnlyReason === undefined && selected !== undefined;
  /** Why the send button cannot be pressed, in the order the reader can act on
   *  it: a read-only session first, then a connection that is not ready, then a
   *  model that has not been chosen, then a send already in flight. An empty
   *  draft is not a problem to explain — the button simply says 发送. The reason
   *  is a title only: nothing about `canSend` or what a press does changes
   *  (#1840). While a run is going the button is not drawn at all: Enter still
   *  queues the message, but the surface offers no send key to explain. */
  const sendBlockedReason = readOnlyReason
    ?? jwBlocked
    ?? (selected === undefined ? TEXT.composer.sendNoModel : undefined)
    ?? (busy ? TEXT.composer.sendBusy : undefined);

  // Grow with the content up to the CSS max-height, then scroll. Done by hand
  // because a textarea cannot size to its content.
  useEffect(() => {
    const node = area.current;
    if (!node) return;
    node.style.height = "auto";
    node.style.height = `${node.scrollHeight}px`;
    // Growing or shrinking the field resets its scroll, and the token rides on
    // that scroll (see the layout effect below).
    row.current?.style.setProperty("--composer-command-shift", `${-node.scrollTop}px`);
  }, [text]);

  // The command token is drawn out of flow at the start of the first line, and
  // the field's first line is indented past it. As a flex sibling the token
  // would push the whole paragraph right, leaving a blank gutter under it on
  // every wrapped line. Both numbers are measured rather than fixed: the
  // token's width depends on the language, the loaded font, and whether a
  // category chip sits in front of it.
  useLayoutEffect(() => {
    const box = row.current;
    if (box === null) return;
    let live = true;
    const measure = () => {
      const pill = token.current;
      const field = area.current;
      if (!live || pill === null || field === null) {
        box.style.removeProperty("--composer-command-left");
        box.style.removeProperty("--composer-command-indent");
        return;
      }
      // The token starts where the field's text starts: with the token out of
      // flow, the field is the first thing in the row (after any category
      // chip, which is why this is measured and not a constant).
      const left = field.getBoundingClientRect().left - box.getBoundingClientRect().left;
      box.style.setProperty("--composer-command-left", `${left}px`);
      box.style.setProperty("--composer-command-indent", `${pill.getBoundingClientRect().width + 8}px`);
    };
    measure();
    // A font finishing its load changes the token's width without a render.
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    if (observer !== undefined && token.current !== null) observer.observe(token.current);
    void document.fonts?.ready.then(measure).catch(() => undefined);
    window.addEventListener("resize", measure);
    return () => {
      live = false;
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [command, tag]);

  // A starter prompt from the welcome page replaces whatever the input holds:
  // it is a deliberate choice, not text inserted at the caret. The cursor goes
  // to the end so the reader can keep typing from where the prompt stops.
  useEffect(() => {
    if (seed === undefined) return;
    setText(seed.text);
    const node = area.current;
    if (!node) return;
    return focusAtEnd(node);
  }, [seed]);

  // A design's command lands here as a token, with the dialog's goal after it
  // and the caret at the end: the next keystroke continues the sentence, which
  // is the whole point of placing it in the input instead of sending it.
  //
  // A seed the reader takes away takes the token with it. That is the reader
  // dropping the flags — the composer is the surface `ownSeed` was drawn for —
  // and a token left behind would turn the next ordinary message into a search
  // in a session that never asked for one. The sentence stays: it is the
  // reader's, and the only thing the dialog contributed is the flags. A seed
  // another surface owns is not this composer's to drop, so it is simply
  // ignored above: nothing was drawn for it here and nothing is taken away.
  useEffect(() => {
    if (ownSeed === undefined) {
      // Only a token this seed put there is this effect's to take away. A
      // command restored with the page's draft has no seed behind it, and the
      // first mount (where nothing was seeded) must leave it alone.
      if (seedCommand.current !== undefined) {
        seedCommand.current = undefined;
        setCommand(undefined);
        setDirection(undefined);
      }
      return;
    }
    const node = area.current;
    // A seed that joins rather than replaces (F36): the sentence came back
    // with no live run left to re-enter, so sending it would be an
    // execution the reader never asked for. It is appended to whatever the
    // field holds — the reader's own words first, the sentence after — and
    // nothing runs until the reader presses send. A token is not taken
    // away: the seed concerns only the sentence.
    if (ownSeed.appendToDraft === true) {
      setText(latestText.current === "" ? ownSeed.text : `${latestText.current}\n${ownSeed.text}`);
      if (!node) return;
      return focusAtEnd(node);
    }
    // A seed that may only fill an empty field is dropped rather than
    // replacing text already typed: the shell decided this from a report that
    // a same-tick keystroke can outrun, so the field as drawn now decides.
    // The refusal is not silent (F35): the seed's sentence exists nowhere
    // else once dropped — the shell is told and owns the restore. The whole
    // seed travels (F41): `origin` is how the shell tells the pencil's
    // recall, whose sentence the queue is still holding a place for, from a
    // skipped send's back-fill, whose sentence belongs to the surface it
    // was written for and must not re-enter anywhere else.
    if (ownSeed.onlyIfEmpty === true && latestText.current !== "") {
      onSeedRefused?.({ command: ownSeed.command, origin: ownSeed.origin, text: ownSeed.text });
      return;
    }
    seedCommand.current = ownSeed.command;
    setCommand(ownSeed.command);
    setDirection(ownSeed.direction);
    setEvolveNotReady(false);
    setText(ownSeed.text);
    if (!node) return;
    return focusAtEnd(node);
  }, [ownSeed]);

  const dismissMenuWithEscape = useCallback(() => {
    if (menu === undefined) return;
    setMenu(undefined);
    menuTriggers.current[menu]?.focus();
  }, [menu]);
  useTopmostEscapeWhileOpen(dismissMenuWithEscape, menu !== undefined);

  useEffect(() => {
    if (!menu) return;
    // Capture phase so an outside press dismisses before any click target
    // underneath can act. `leavesMenu` keeps the press inside the open menu
    // and on its trigger: the trigger's own click toggles the menu, so
    // dismissing on its pointerdown would let that click reopen it (#2975).
    const dismiss = (event: PointerEvent) => {
      if (leavesMenu(event.target, null, menuAnchors.current[menu])) setMenu(undefined);
    };
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, [menu]);

  const sendDraft = async (content: string, selectedCommand?: string, direction?: EvolveDirectionInput) => {
    // The submit path owns `sendInFlight` so a same-task second press cannot
    // even start an evolve readiness check; an actual send only starts once.
    try {
      // `false` means the shell took the draft somewhere else — the Idea Tree card
      // asks for parameters before the command leaves (#1277). The draft stays,
      // because nothing was sent.
      const sent = direction ? onSend(content, selectedCommand, direction) : onSend(content, selectedCommand);
      if (sent === false) {
        sendInFlight.current = false;
        return;
      }
      if (sent instanceof Promise) {
        setSending(true);
        try {
          if (await sent === false) {
            sendInFlight.current = false;
            return;
          }
        } finally {
          setSending(false);
        }
      }
      setText("");
      setCommand(undefined);
      setDirection(undefined);
      // A successful send releases the guard from the effect above once the
      // cleared draft has committed; releasing here would let a same-task
      // second click through before React hides the old draft.
    } catch {
      // The click path has no caller to observe the returned promise, so a
      // failed send must not escape as an unhandled rejection. Keep the draft
      // and release the guard so the reader can retry.
      sendInFlight.current = false;
    }
  };

  const submit = () => {
    if (!canSend || sendInFlight.current) return;
    // Claim the press synchronously: two clicks in the same task share this
    // closure, so a state flag has not committed yet when the second arrives.
    sendInFlight.current = true;
    // The token and the sentence are one message; the parameters the dialog
    // confirmed belong to that token, so they leave with it and with nothing
    // else.
    const content = text;
    const selectedCommand = command;
    const carried = command === undefined ? undefined : direction;
    if (!draftIsEvolve || onCheckEvolveReady === undefined) {
      void sendDraft(content, selectedCommand, carried);
      return;
    }
    setCheckingEvolve(true);
    void (async () => {
      try {
        let ready = false;
        try {
          ready = await onCheckEvolveReady();
        } catch {
          ready = false;
        }
        if (!ready) {
          setEvolveNotReady(true);
          // The draft stays for a retry once the runtime recovers.
          sendInFlight.current = false;
          return;
        }
        setEvolveNotReady(false);
        await sendDraft(content, selectedCommand, carried);
      } catch {
        sendInFlight.current = false;
      } finally {
        setCheckingEvolve(false);
      }
    })();
  };

  /** Drop the dialog's flags and keep the sentence: the reader changed their
   *  mind about the search, not about what they were going to say. */
  const clearCommand = () => {
    setCommand(undefined);
    setDirection(undefined);
    setEvolveNotReady(false);
    onClearCommand?.();
  };

  const chooseFiles = () => {
    if (attachBlocked !== undefined || uploading) return;
    setMenu(undefined);
    picker.current?.click();
  };

  const stop = (event: { stopPropagation: () => void }) => event.stopPropagation();

  return <>
    <div
      className={`composer${landing ? " is-landing" : ""}${attachments.length > 0 ? " has-attachments" : ""}`}
      data-guide="composer"
    >
      {open ? (
        <div aria-label={TEXT.composer.skillsPalette} className="composer-skills" ref={palette} role="listbox">
          {choices.map((skill, index) => (
            <button
              aria-selected={index === active}
              className={`expert-row${index === active ? " is-selected" : ""}`}
              key={skill.id}
              ref={(node) => { paletteRows.current[index] = node; }}
              onMouseDown={(event) => {
                // The press would otherwise move the caret out of the draft
                // before the click lands, and choosing a skill is a write to
                // that draft.
                event.preventDefault();
                pickSkill(skill);
              }}
              role="option"
              type="button"
            >
              <span className="expert-mark is-skill" aria-hidden="true">{skillMark(skill)}</span>
              <span className="expert-text">
                <span className="expert-name">{skill.name}</span>
                {skill.description === "" ? null : (
                  <span className="expert-desc">{skill.description}</span>
                )}
              </span>
            </button>
          ))}
        </div>
      ) : null}
      {attachments.length > 0 ? (
        <AttachmentTray
          attachments={attachments}
          onClear={onClearAttachments}
          {...(client && sessionId && !readOnlyReason
            ? { onRead: (item: Attachment) => setSketch({ image: { name: item.name, path: item.path! } }) }
            : {})}
          onRemove={onRemoveAttachment}
          onRetry={onRetryAttachment}
        />
      ) : null}
      <ContextReferenceTray
        onOpen={onRevealContextReference}
        onRemove={onRemoveContextReference}
        references={contextReferences}
      />
      <div className="composer-input" ref={row}>
        {tag ? (
          <span className="composer-tag">
            <span aria-hidden="true" className="composer-tag-icon" data-kind={tag.kind} />
            <span className="composer-tag-label">{tag.label}</span>
            <button
              aria-label={TEXT.landing.clearCategory}
              className="composer-tag-clear"
              onClick={tag.onClear}
              type="button"
            >
              <CloseGlyph />
            </button>
          </span>
        ) : null}
        {/* The design's flags, before the sentence they belong to: one token,
            in the accent colour, so it reads as something the app placed here
            rather than text the user has to keep intact. */}
        {command === undefined ? null : <span className="composer-command" ref={token} title={command}>
          <EvolveTreeGlyph size={13} />
          <span className="composer-command-text">{command}</span>
          <button
            aria-label={TEXT.composer.clearCommand}
            className="composer-command-clear"
            onClick={clearCommand}
            type="button"
          >
            <CloseGlyph />
          </button>
        </span>}
        <textarea
          aria-describedby={describedBy}
          disabled={busy || jwBlocked !== undefined || readOnlyReason !== undefined}
          id="composer-textarea"
          onChange={(event) => {
            setText(event.target.value);
            setEvolveNotReady(false);
          }}
          onKeyDown={(event) => {
            // The palette claims the keys it navigates with before the
            // composer reads Enter as send — but only while it is showing
            // rows, so a draft with no matching skill still sends.
            if (open) {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setHighlight((current) => (current + 1) % choices.length);
                return;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                setHighlight((current) => (current - 1 + choices.length) % choices.length);
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                setDismissed(true);
                return;
              }
              if (event.key === "Tab" || (commitsOnEnter(event) && !event.shiftKey)) {
                event.preventDefault();
                const choice = choices[active];
                if (choice !== undefined) pickSkill(choice);
                return;
              }
            }
            if (commitsOnEnter(event) && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
          onPaste={(event) => {
            // A pasted screenshot is a file item, not text: Chrome inserts
            // nothing for it, so without this the paste looks ignored. The
            // files take the same route as the plus and a drop.
            const files = clipboardImageFiles(
              Array.from(event.clipboardData?.items ?? []),
            );
            if (files.length === 0) return;
            // A clipboard that also carries text keeps the browser's paste:
            // the sentence must land at the caret. Only an image alone (no
            // plain text) loses its default, which would insert nothing.
            if ((event.clipboardData?.getData("text/plain") ?? "") === "") event.preventDefault();
            void onUpload(files);
          }}
          onScroll={(event) => {
            // The token is out of flow, so it does not scroll with the text on
            // its own; past the max-height it would sit over the lines that
            // scrolled under it. It moves by the field's own offset instead.
            row.current?.style.setProperty(
              "--composer-command-shift",
              `${-event.currentTarget.scrollTop}px`,
            );
          }}
          // The token decides what the box is asking for: a design token wants an
          // optimization target and its scoring, an Idea Tree token wants a
          // research task, and no token falls back to the ordinary invitation.
          // That invitation is the same sentence on the welcome page and inside
          // a session — the design draws one wording for both, so a session
          // starting does not silently change what the box is asking.
          placeholder={readOnlyReason ?? jwBlocked ?? (command === undefined
            ? TEXT.landing.placeholder
            : isIdeaTreeCommand(command) ? TEXT.composer.ideaTreePlaceholder : TEXT.composer.evolvePlaceholder)}
          ref={area}
          rows={1}
          value={text}
        />
      </div>
      {/* Why the send is disabled: a bare Idea Tree command cannot start a
          research, and the disabled button alone would say nothing. A line of
          its own rather than a toast, because it has to stay while the draft
          does (#1631). */}
      {ideaTaskHint ? (
        <p className="composer-hint" id="composer-idea-task-hint" role="status">
          {TEXT.composer.ideaTreeTaskMissing}
        </p>
      ) : null}
      {evolveReadyHint ? (
        <p className="composer-hint" id="composer-evolve-not-ready-hint" role="status">
          {TEXT.composer.evolveRuntimeNotReady}
        </p>
      ) : null}
      <div className="composer-footer">
        <button
          aria-label={TEXT.composer.uploadFile}
          className="composer-plus"
          disabled={attachBlocked !== undefined || uploading}
          onClick={chooseFiles}
          title={attachBlocked ?? TEXT.composer.attachHint(attachLimit)}
          type="button"
        >
          {uploading ? <span className="spinner" /> : <PlusGlyph />}
        </button>

        {client && sessionId && !readOnlyReason ? (
          <button
            aria-label={TEXT.composer.sketch}
            className="composer-plus composer-sketch"
            onClick={() => setSketch({})}
            title={TEXT.composer.sketch}
            type="button"
          >
            <PenGlyph />
          </button>
        ) : null}

        <span className="composer-menu-anchor is-context" ref={(node) => { menuAnchors.current.context = node; }}>
          <button
            aria-expanded={menu === "context"}
            aria-label={TEXT.localContext.addContext}
            className="composer-plus composer-context"
            disabled={attachBlocked !== undefined}
            ref={(node) => { menuTriggers.current.context = node; }}
            onClick={(event) => {
              event.stopPropagation();
              setMenu(menu === "context" ? undefined : "context");
            }}
            title={attachBlocked ?? TEXT.localContext.addContext}
            type="button"
          >
            <ContextGlyph />
          </button>
          {menu === "context" ? (
            <div className="composer-dropdown is-context" onPointerDown={stop}>
              <AddContextMenu
                onAdd={(references) => onAddContextReferences?.(references)}
                onClose={() => setMenu(undefined)}
              />
            </div>
          ) : null}
        </span>

        <span className="composer-menu-anchor is-settings" ref={(node) => { menuAnchors.current.settings = node; }}>
          <button
            aria-expanded={menu === "settings"}
            aria-label={TEXT.composer.sessionSettings}
            className="composer-plus composer-settings"
            ref={(node) => { menuTriggers.current.settings = node; }}
            onClick={(event) => {
              event.stopPropagation();
              if (menu === "settings") setMenu(undefined);
              else {
                experts.reload();
                setMenu("settings");
              }
            }}
            title={TEXT.composer.sessionSettings}
            type="button"
          >
            <SlidersGlyph />
          </button>
          {menu === "settings" ? (
            <SessionSettingsMenu
              sessionId={sessionId}
              client={client}
              approvalMode={approvalMode}
              automaticReviewEnabled={automaticReviewEnabled}
              reviewerEnabled={reviewerEnabled}
              reviewerRunning={reviewerRunning}
              experts={expertCatalog.filter((expert) => expert.enabled !== false || expert.id === selectedSpecialistId)}
              expertsLoading={experts.loading}
              onAutomaticReview={onAutomaticReview}
              onReviewLevel={onReviewLevel}
              onRunReview={onRunReview}
              onStopReview={onStopReview}
              reviewLevel={reviewLevel}
              running={running}
              onApprovalMode={onApprovalMode}
              onClose={() => setMenu(undefined)}
              // The draft is carried into the setup dialog: a sentence already
              // written is the task the new design would start from.
              onEvolve={onEvolve === undefined ? undefined : () => onEvolve(text)}
              onIdeaTree={onIdeaTree === undefined ? undefined : () => onIdeaTree(text)}
              onSelectSpecialist={onSelectSpecialist}
              selectedSpecialistId={selectedSpecialistId}
            />
          ) : null}
        </span>

        {/* The active permission mode, and now its only door (#1204): 会话设置 no
            longer repeats the row. The shield says which policy the next turn runs
            under; the label names it. */}
        <span className="composer-menu-anchor is-permission" ref={(node) => { menuAnchors.current.permission = node; }}>
          <button
            aria-expanded={menu === "permission"}
            aria-label={fullAccess ? TEXT.composer.permissionFull : autoMode ? TEXT.composer.permissionAuto : TEXT.composer.permission}
            className={`composer-permission${fullAccess ? " is-danger" : ""}`}
            ref={(node) => { menuTriggers.current.permission = node; }}
            onClick={(event) => {
              event.stopPropagation();
              setMenu(menu === "permission" ? undefined : "permission");
            }}
            title={running ? TEXT.composer.permissionModeRunning : TEXT.composer.permissionMode}
            type="button"
          >
            <ShieldGlyph alert={fullAccess} />
            <span className="composer-permission-label">
              {fullAccess ? TEXT.composer.permissionFull : autoMode ? TEXT.composer.permissionAuto : TEXT.composer.permission}
            </span>
          </button>
          {menu === "permission" ? (
            <div className="composer-dropdown is-permission" onPointerDown={(event) => event.stopPropagation()}>
              <PermissionFlyout
                mode={mode}
                onApprovalMode={onApprovalMode}
                onClose={() => setMenu(undefined)}
                running={running}
              />
            </div>
          ) : null}
        </span>

        <input
          className="composer-file-input"
          multiple
          onChange={(event) => {
            const chosen = [...(event.target.files ?? [])];
            // Cleared so that choosing the same file twice in a row still
            // fires a change event: the input's value would otherwise be
            // unchanged and the browser would swallow the second selection.
            event.target.value = "";
            if (chosen.length > 0) void onUpload(chosen);
          }}
          ref={picker}
          type="file"
        />

        <span className="composer-spacer" />

        <span className="composer-menu-anchor is-model" ref={(node) => { menuAnchors.current.model = node; }}>
          <button
            aria-expanded={menu === "model"}
            aria-label={TEXT.composer.modelSelect}
            className="composer-model-pill"
            data-model-id={selected?.id}
            ref={(node) => { menuTriggers.current.model = node; }}
            onClick={(event) => {
              event.stopPropagation();
              if (running) {
                setMenu(undefined);
                return;
              }
              setMenu(menu === "model" ? undefined : "model");
            }}
            title={running ? TEXT.composer.pillLocked : TEXT.composer.modelSelect}
            type="button"
          >
            <ModelName className="model-name" parts={selected ? modelNameParts(selected, providers) : undefined} title={selectedName}>
              {selectedName ?? (unavailableModel ? unavailableModelText ?? TEXT.errors.modelUnavailable : TEXT.errors.modelRequired)}
            </ModelName>
            <Chevron down={menu !== "model"} />
          </button>
          {menu === "model" ? (
            <div className="composer-dropdown is-models" onPointerDown={stop}>
              <ModelMenu
                models={models}
                thinking={thinking}
                onAdd={() => {
                  setMenu(undefined);
                  onOpenSettings();
                }}
                onSelect={(modelId) => {
                  setMenu(undefined);
                  onSelectModel(modelId);
                }}
                providers={providers}
                selectedId={selected?.id}
              />
            </div>
          ) : null}
        </span>

        {/* While a run is going the footer holds one key: Stop. The design draws
            no send key beside it — a draft typed mid-run still joins the queue
            behind the run, but by Enter, the way the composer already sends. */}
        {running ? (
          <button
            aria-label={TEXT.composer.stop}
            className="send-button-icon send-stop-button"
            onClick={onStop}
            title={TEXT.composer.stopHint}
            type="button"
          >
            <img alt="" aria-hidden="true" className="send-stop-icon" src={stopIcon} />
          </button>
        ) : (
          <button
            aria-label={TEXT.composer.send}
            className="send-button-icon"
            disabled={!canSend}
            onClick={submit}
            title={sendBlockedReason ?? TEXT.composer.send}
            type="button"
          >
            <span aria-hidden="true" className="send-glyph" />
          </button>
        )}
      </div>

      {landing ? (
        <div className="composer-strip">
          <ProjectPicker
            activeProjectId={activeProjectId}
            label={projectName ?? TEXT.landing.projectDirectory}
            onCreateProject={onCreateProject}
            onSelectProject={onSelectProject}
            projects={projects}
          />
        </div>
      ) : null}
    </div>
    {/* In the body, not in the composer: a fixed dialog must not be clipped
        or placed by the composer's own layout. */}
    {sketch && client && sessionId ? createPortal(
      <SketchPad
        client={client}
        {...(sketch.image ? { image: sketch.image } : {})}
        models={models}
        onClose={() => setSketch(undefined)}
        onInsert={(inserted, drawing) => {
          setText((draft) => appendToDraft(draft, inserted));
          focusDraftAfterPad.current = true;
          setSketch(undefined);
          if (sketch.image) return;
          // The drawing is dropped once its image is attached. An upload that is
          // refused or fails leaves it on the pad, to be inserted again.
          const drawn = sketchStrokes;
          const drop = () => setSketchStrokes((current) => (current === drawn ? [] : current));
          if (drawing) dropWhenAttached(onUpload([drawing]), drop);
          else drop();
        }}
        onStrokes={setSketchStrokes}
        {...(selectedModelId ? { selectedModelId } : {})}
        sessionId={sessionId}
        strokes={sketchStrokes}
      />,
      document.body,
    ) : null}
  </>;
}
