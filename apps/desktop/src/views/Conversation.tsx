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

import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { ConfigurationRequestCard, genericConfigurationPresentation, type ConfigurationProcessRecordProps } from "@sciencediscovery/configuration-ui";
import type { ConfigurationRequestView, ConnectorConfigurationRequest } from "@sciencediscovery/schema";
import type { useConfigurationRequests } from "../app/use-configuration-requests.js";
import { useLanguage } from "../app/use-language.js";
import { configurationRequestActions, decideLegacyConnectorConfiguration, type DesktopConfigurationRequest } from "../api/configuration.js";
import { legacyConfigurationPresentation } from "../app/legacy-configuration.js";
import {
  MAX_WORKSPACE_IMAGE_BYTES,
  settleWorkspaceRead,
  workspaceFileFingerprint,
  type WorkspaceMedia,
} from "../app/workspace-media.js";
import { LegacyConnectorConfigurationCard } from "./LegacyConnectorConfigurationCard.js";
import { cancelRun, readWorkspaceFile, type DocumentBytes } from "../api/sessions.js";
import { ApiRequestError } from "../api/client.js";

import { evolveCommandDisplayText } from "../evolve/command.js";
import type { PendingDelivery, PendingMessage } from "../app/use-workspace.js";
import type { ToolDetail } from "../app/tool-io.js";
import type { ApiClient } from "../api/client.js";
import type {
  ArtifactReviewRun,
  ChatMessage,
  ClientTurnOrigin,
  ComposerReference,
  ExecutionRun,
  PermissionDecision,
  PermissionRequest,
  RuntimeNotice,
  SessionArtifactOutput,
  SessionDetail,
  SessionRun,
  WorkspaceFile,
} from "../api/types.js";
import type { RunStreamState } from "../run-stream/model.js";
import { hasReplayContent, placeReplays, type RunReplay } from "../run-stream/replay.js";
import { allSubagents } from "../run-stream/model.js";
import { formatClock, TEXT } from "../text.js";
import { scheduleTimingLabel } from "../app/schedules.js";
import type { ScheduleTask } from "../api/schedules.js";
import type { ScheduleCreateCardModel } from "./ScheduleTaskCards.js";
import { coalesceTimeoutNotices, type RunFailureSettings } from "../run-failure.js";
import { RunFailureCard } from "./RunFailureCard.js";
import { retryAnchorContent } from "./retry-prompt.js";
import { AnswerBlock, AssistantAvatar, AssistantTurns, StopDivider } from "./AssistantTurn.js";
import { ToolCardStoreProvider } from "./ToolCardState.js";
import { CopyButton } from "./CopyButton.js";
import { UploadCards } from "./UploadCards.js";
import { useTurnUsage } from "../app/use-turn-usage.js";
import { TurnUsage } from "./TurnUsage.js";
import { placeUploads, type UploadedFile } from "./uploads.js";
import { turnArtifactsByRun, turnLineage, type TurnArtifact } from "../app/turn-artifacts.js";
import { turnFilesByRun } from "../app/turn-files.js";
import { ReviewCard } from "./reviewer/ReviewCard.js";

import { desktopConfigurationPresentation } from "../app/configuration-presentation.js";
import type { SettingsGroup } from "./SystemSettingsDialog.js";

interface Props {
  onOpenConfigurationSettings?: (group: SettingsGroup) => void;
  /** Open About and start its update check in one step. */
  onAboutUpdateCheck?: () => void;
  onBranch?: (messageId: string) => void;
  onConfigurationChange?: (request: DesktopConfigurationRequest) => void;
  configurationReadOnly?: boolean;
  configuration?: ReturnType<typeof useConfigurationRequests>;
  client: ApiClient;
  detail?: SessionDetail;
  loading: boolean;
  onDecidePermission: (request: PermissionRequest, decision: PermissionDecision) => Promise<void>;
  permissionHost?: HTMLDivElement | null;
  /** Open one subagent's execution in the workspace panel. The transcript
   *  itself only ever draws its line. */
  onOpenSubagent?: (id: string) => void;
  /** Open one tool's input or result in the workspace panel. The card shows a
   *  clipped preview of both. */
  onOpenTool?: (detail: ToolDetail) => void;
  /** Open the right panel's artifact group from a turn strip's overflow card. */
  onOpenArtifactPanel?: () => void;
  /** Show one of a turn's artifacts in the right panel, at the version its card
   *  names. The strip is a door into the panel, not the dialog. */
  onPreviewArtifact?: (row: TurnArtifact) => void;
  /** Re-send one message through the composer's own send path — the failure
   *  card's 重试 (#1844). A turn the client sent on its own carries its
   *  `clientOrigin`, so the retry goes back out on the client's channel instead
   *  of becoming a message the reader appears to have typed. Absent where the
   *  transcript has no writer, such as an imported read-only snapshot. */
  onRetryMessage?: (content: string, clientOrigin?: ClientTurnOrigin) => void;
  /** Why a retry cannot start right now — a run in flight, a read-only
   *  transcript, no model. The control carries it as its explanation. */
  retryBlockedReason?: string;
  /** Publish one file a stopped run's notice listed. The run id is the notice's
   *  turn, not a claim of authorship: the service records the producer it
   *  already has. Absent in a read-only transcript, where the notice lists
   *  files but cannot write. */
  onPublishArtifact?: (path: string, runId: string) => Promise<unknown>;
  /** Every artifact version this Session holds; each turn's strip is selected
   *  from it by run id (#1252). The right panel reads the same list. */
  outputs?: readonly SessionArtifactOutput[];
  /** The open session's recorded executions. Each turn's file list — the files
   *  it wrote that no declared artifact stands for — is selected from them by
   *  run id (#1797). */
  executionRuns?: readonly ExecutionRun[];
  /** Open a workspace file in the right panel, from a turn's file list. */
  onOpenWorkspaceFile?: (path: string) => void;
  /** Open what a run did to a file, from a turn's file list. */
  onOpenWorkspaceFileDiff?: (runId: string, path: string) => void;
  /** Opens the memory card behind a `[alias]` chip in an answer. The report
   *  preview and the conversation point at the same card. */
  onReferenceClick?: (reference: ComposerReference, sessionId?: string) => void;
  /** The session's workspace: the files whose provenance says they arrived by
   *  upload are drawn above the question they were sent with. */
  workspaceFiles: readonly WorkspaceFile[];
  pending?: PendingMessage;
  /** The rows pressed ↑ whose message has not reached the model yet. A list:
   *  several presses can wait on the same answer. Distinct from `pending`,
   *  which is the one ordinary send — see `PendingDelivery`. */
  pendingDeliveries?: readonly PendingDelivery[];
  /** Every run of this session, as the server lists them. The transcript needs
   *  the records to place a sentence a running answer took in: `placeDeliveries`
   *  reads which answer owns it, which stored order cannot say. */
  runs?: readonly SessionRun[];
  /** Every review of this session's report-shaped versions. The card at a
   *  checkpoint reads its own share of this list by `toolCallId`. */
  reviews?: readonly ArtifactReviewRun[];
  /** Tool calls whose review is queued or running right now. A checkpoint
   *  with no reviews yet draws its running line only for one of these. */
  reviewerActive?: ReadonlySet<string>;
  /** Ask for the checkpoint behind a message to be reviewed again. */
  onReview?: (messageId: string) => void;
  /** Every finished run of this session, each to be rendered in the place of
   *  the answer it wrote. */
  replays: readonly RunReplay[];
  /** The run streaming right now, which has no persisted answer to take. */
  run: RunStreamState;
  /** The session's Idea Tree researches, drawn after the last turn rather than
   *  pinned above the transcript. The three surfaces keep the order the
   *  session lists them in: the research cards, the legacy graph's card, and
   *  the notice that the list could not be read. */
  ideaCards?: ReactNode;
  ideaLegacy?: ReactNode;
  ideaNotice?: ReactNode;
  /** What the conversation produced that outlives it: the session's searches,
   *  drawn after the last turn and after the Idea Tree surfaces. */
  evolve?: ReactNode;
  /** The session's created scheduled-task cards, anchored beside the turn that created each. */
  scheduleCards?: readonly ScheduleCreateCardModel[];
  onOpenScheduleTask?: (task: ScheduleTask) => void;
}

const NO_OUTPUTS: readonly SessionArtifactOutput[] = [];
const NO_EXECUTIONS: readonly ExecutionRun[] = [];
const NO_RUNS: readonly SessionRun[] = [];

const EMPTY_CONFIGURATION: ReturnType<typeof useConfigurationRequests> = {
  requests: [], legacyRequests: [], loading: false, error: false,
  refresh: async () => {}, update: () => {}, remove: () => {},
};

/**
 * Notices the desktop transcript does not draw.
 *
 * `review_notice` is the Reviewer Specialist's internal record — the read-only
 * feedback the lead Agent gets on its next turn. Its content is written for a
 * model, so the transcript does not print it. A `reviewer_checkpoint` is drawn
 * too, but by `ReviewCard`, which is why it never reaches the notice row.
 */
const HIDDEN_NOTICE_KINDS: ReadonlySet<string> = new Set(["review_notice", "reviewer_checkpoint"]);

/** A rejected steer is a record of an attempt the running turn never carried.
 *  It must not read as an accepted sent bubble, especially once the queued row
 *  is put back and the next run writes the real message. */
function RejectedSteerNotice({ content }: { content: string }) {
  return (
    <div className="message assistant is-notice" data-steer-status="rejected" role="note">
      <div aria-hidden="true" className="avatar-mini">
        ⌁
      </div>
      <div className="body">
        <div className="role">
          <span>{TEXT.conversation.steerRejectedLabel}</span>
        </div>
        <div className="status-strip">{content}</div>
      </div>
    </div>
  );
}

/**
 * Runtime notices that ride along in the persisted transcript. They are not
 * something either side typed, so they render as a status line rather than as
 * a message bubble. The labels live in `TEXT` and are read per render, since
 * this row can survive a language switch.
 *
 * It is also the row a client-sent turn is drawn with while the turn is still
 * streaming: that echo has no `ChatMessage` of its own yet, so only the two
 * fields read here are required.
 */
function NoticeRow({ message, onOpenSettings }: {
  message: Pick<ChatMessage, "content" | "kind"> & Partial<Pick<ChatMessage, "timeout">>;
  /** A persisted timeout notice is still the same class: its sentence names the
   *  timeout setting, so it gets the same door when this surface has one. */
  onOpenSettings?: (group: RunFailureSettings) => void;
}) {
  const label = message.kind ? (TEXT.conversation.notices[message.kind] ?? message.kind) : "";
  if (message.kind === "timeout_notice") {
    return <RunFailureCard code="timeout" scope="notice" message={message.content} onOpenSettings={onOpenSettings} timeout={message.timeout} />;
  }
  return (
    <div className="message assistant is-notice">
      <div aria-hidden="true" className="avatar-mini">
        ⌁
      </div>
      <div className="body">
        <div className="role">
          <span>{label}</span>
        </div>
        <div className="status-strip">{message.content}</div>
      </div>
    </div>
  );
}

/** The one wake the transcript must explain: a run the server started after an
 *  interruption cut the previous turn short before it reported anything. Every
 *  other wake has nothing to add to the run below it, but this one is the only
 *  reason a second run exists at all, and the interrupted run stays marked as
 *  interrupted. */
function InterruptionNotice({ notice, runId }: { notice: RuntimeNotice; runId: string }) {
  return (
    <div className="message assistant is-notice">
      <div aria-hidden="true" className="avatar-mini">
        ⌁
      </div>
      <div className="body">
        <div className="role">
          <span>{TEXT.conversation.notices.wake_notice}</span>
        </div>
        <div className="status-strip">{TEXT.conversation.interruptedResume(notice.wakeAttempt ?? 2)}</div>
        <div className="status-strip">{TEXT.conversation.interruptedRun(runId)}</div>
      </div>
    </div>
  );
}

/** A wake the platform sent for finished background tasks. The terminal notice
 *  text is the platform's own record; the row names what finished in the same
 *  quiet system style as the interruption notice. */
function BackgroundNotice({ records }: { records: NonNullable<RuntimeNotice["records"]> }) {
  const backgrounds = records.filter((record) => record.kind === "background");
  if (backgrounds.length === 0) return null;
  return (
    <div className="message assistant is-notice is-background-notice" role="status">
      <div aria-hidden="true" className="avatar-mini">
        ⌁
      </div>
      <div className="body">
        <div className="role">
          <span>{TEXT.backgroundTasks.notice.title}</span>
        </div>
        {backgrounds.map((record, index) => (
          <div className="status-strip" key={`${record.sourceId}-${index}`}>
            {TEXT.backgroundTasks.notice.finished}
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * One of the reader's turns: the text alone, in the handoff's grey bubble
 * against the right edge. There is no avatar and no role line — the bubble's
 * side is the role, and a label saying 你 over every question was furniture.
 *
 * Files sent with the question sit above the bubble, in the same column, so
 * the two read as one turn. The copy action sits below the bubble, in flow and
 * always visible: it can be tabbed to, needs no hover, and never covers or
 * reflows the prompt it copies. Every turn owns the same column whether or not
 * it carries files, so the bare prompt is wrapped too.
 */
/** One local reference chip in the sent turn: the path stays visible after
 *  send/reload, and its only action is reveal in the system file manager. */
function LocalPathReferenceChips({
  onOpen,
  references,
}: {
  onOpen?: (reference: ComposerReference) => void;
  references?: readonly ComposerReference[];
}) {
  const shown = (references ?? []).filter((reference) => {
    if (reference.kind !== "local_path") return false;
    const path = reference.path ?? reference.id;
    return typeof path === "string" && path.trim() !== "";
  });
  if (shown.length === 0) return null;
  return (
    <div aria-label={TEXT.localContext.tray} className="context-tray user-context-tray" role="list">
      {shown.map((reference) => {
        const path = reference.path ?? reference.id;
        const directory = reference.pathKind === "directory";
        const label = reference.label.trim() || path;
        return (
          <div className="context-chip" key={path} role="listitem" title={path}>
            <span aria-hidden="true" className="context-chip-icon" data-kind={directory ? "directory" : "file"}>
              {directory ? (
                <svg fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="15">
                  <path d="M3.5 7.5a2 2 0 0 1 2-2h3.2l1.7 2h8.1a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
                </svg>
              ) : (
                <svg fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="15">
                  <path d="M6.5 3.8h7.2L18 8.1v12.1H6.5z" />
                  <path d="M13.6 3.9v4.3h4.3M9.3 12h6M9.3 15.4h4.2" />
                </svg>
              )}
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
              disabled={onOpen === undefined}
              onClick={() => onOpen?.(reference)}
              title={TEXT.localContext.openInFileManager(label)}
              type="button"
            >
              <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="14">
                <path d="M4 8a2 2 0 0 1 2-2h3l1.6 2H18a2 2 0 0 1 2 2v1" />
                <path d="M4 8v9a2 2 0 0 0 2 2h10l3.2-8H7.4z" />
              </svg>
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function UserRow({ content, files, onReferenceClick, references, workspaceMedia }: {
  content: string;
  files?: readonly UploadedFile[];
  /** Reveal a persisted local_path reference in the system file manager. */
  onReferenceClick?: (reference: ComposerReference) => void;
  /** Persisted structured references carried by this turn. */
  references?: readonly ComposerReference[];
  /** Lets image upload cards draw a thumbnail and open the file in the panel. */
  workspaceMedia?: WorkspaceMedia;
}) {
  // A `/evolve-design` message carries the flags the setup dialog collected.
  // They are the agent's input, not the reader's words: the row prints the
  // command with the flags that describe the design, minus the acceptance
  // switch; the message itself is untouched.
  const shown = evolveCommandDisplayText(content);
  return (
    <div className="message user">
      <div className="user-turn">
        {files === undefined || files.length === 0 ? null : <UploadCards files={files} media={workspaceMedia} />}
        <LocalPathReferenceChips onOpen={onReferenceClick} references={references} />
        <div className="body">
          <div className="text">{shown}</div>
        </div>
        <div className="answer-tools user-answer-tools">
          <CopyButton content={shown} label={TEXT.conversation.copyPrompt} />
        </div>
      </div>
    </div>
  );
}

/** A task created in a turn: distinct from the delivery turn-trigger card. */
function ScheduleCreateCard({ card, onOpen }: {
  card: ScheduleCreateCardModel;
  onOpen?: (task: ScheduleTask) => void;
}) {
  const openable = card.task !== undefined && !card.deleted;
  return (
    <div className="schedule-create-card-row">
      <div className="schedule-task-card" data-schedule-id={card.id}>
        {openable ? (
          <button
            aria-label={TEXT.automation.card.openLabel(card.title)}
            className="schedule-task-card-open"
            onClick={() => onOpen?.(card.task!)}
            type="button"
          >
            <span aria-hidden="true" className="schedule-task-card-icon">
              <svg fill="none" height="17" stroke="currentColor" strokeLinecap="round" strokeWidth="1.6" viewBox="0 0 24 24" width="17">
                <circle cx="12" cy="12" r="8" /><path d="M12 7.5V12l3 2" />
              </svg>
            </span>
            <span className="schedule-task-card-body">
              <span className="schedule-task-card-title">{card.title}</span>
              <span className="schedule-task-card-frequency">{scheduleTimingLabel(card.timing)}</span>
            </span>
            <span className="schedule-task-card-action">{TEXT.automation.card.open}</span>
          </button>
        ) : (
          <div className="schedule-task-card-open is-deleted">
            <span aria-hidden="true" className="schedule-task-card-icon">
              <svg fill="none" height="17" stroke="currentColor" strokeLinecap="round" strokeWidth="1.6" viewBox="0 0 24 24" width="17">
                <circle cx="12" cy="12" r="8" /><path d="M12 7.5V12l3 2" />
              </svg>
            </span>
            <span className="schedule-task-card-body">
              <span className="schedule-task-card-title">{card.title}</span>
              <span className="schedule-task-card-frequency">{TEXT.automation.card.deleted}</span>
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

/** A Host scheduled-task delivery in the conversation: the compact turn-trigger
 *  row naming the automation and firing time. Expanding it shows the notice
 *  body, even after the task has ended or been deleted. */
function ScheduleTriggerCard({ delivery, content }: {
  delivery: NonNullable<SessionRun["scheduleDelivery"]>;
  content: string;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const time = formatClock(delivery.dueAt);
  return (
    <div className="message assistant is-notice is-schedule-trigger">
      <section className="schedule-trigger">
        <button
          aria-controls={bodyId}
          aria-expanded={open}
          aria-label={delivery.scheduleTitle}
          className="schedule-trigger-card"
          onClick={() => setOpen((value) => !value)}
          type="button"
        >
          <span aria-hidden="true" className="schedule-trigger-icon">
            <svg fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeWidth="1.6" viewBox="0 0 24 24" width="16">
              <circle cx="12" cy="12" r="8" /><path d="M12 7.5V12l3 2" />
            </svg>
          </span>
          <span className="schedule-trigger-title">{TEXT.automation.title}</span>
          <span className="schedule-trigger-time">{time}</span>
          <svg aria-hidden="true" className={`schedule-trigger-chevron${open ? " is-open" : ""}`} fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="14">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
        {open ? (
          <div className="schedule-trigger-body" id={bodyId}>
            <p>{TEXT.automation.trigger.explanation}</p>
            <div className="schedule-trigger-content">{content}</div>
          </div>
        ) : null}
      </section>
    </div>
  );
}

function MessageRow({
  usage,
  answered,
  message,
  onBranch,
  onOpenSettings,
  onReferenceClick,
  uploads,
  workspaceMedia,
  scheduleDelivery,
}: {
  usage?: ReactNode;
  answered?: boolean;
  message: ChatMessage;
  onBranch?: () => void;
  scheduleDelivery?: SessionRun["scheduleDelivery"];
  onOpenSettings?: (group: RunFailureSettings) => void;
  onReferenceClick?: (reference: ComposerReference) => void;
  uploads?: readonly UploadedFile[];
  /** The Session workspace a stored answer's images and file links read. */
  workspaceMedia?: WorkspaceMedia;
}) {
  // An automatic wake carries no user-authored body — the schema keeps the
  // model-facing prompt out of `content` precisely so a wake is never shown as
  // something the user typed — so a generic wake's card was a blank strip,
  // saying nothing the run below it does not say better. The one exception is
  // a wake the server started after an interruption: that card explains why a
  // second run exists, so it is drawn here. Either way the message stays in the
  // transcript: it is where the run the wake started is anchored, and dropping
  // it would send that run to the end of the conversation instead of to the
  // place it happened.
  if (message.kind === "wake_notice") {
    const records = message.runtimeNotice?.records ?? [];
    const backgroundNotice = records.some((record) => record.kind === "background")
      ? <BackgroundNotice records={records} />
      : null;
    if (message.runtimeNotice?.wakeAfterRunId) {
      return (
        <>
          <InterruptionNotice notice={message.runtimeNotice} runId={message.runtimeNotice.wakeAfterRunId} />
          {backgroundNotice}
        </>
      );
    }
    return backgroundNotice;
  }
  // The review record is the Reviewer Specialist's own audit trail. A
  // checkpoint never reaches here — the transcript draws `ReviewCard` for it
  // above — so the second kind in the set is a guard for any other entry point.
  if (message.kind !== undefined && HIDDEN_NOTICE_KINDS.has(message.kind)) return null;
  // A steer the running turn never carried is kept as a notice of the failed
  // attempt. Drawing it as the reader's ordinary bubble would make it look
  // accepted and, once the requeued row writes the real message, duplicate it.
  if (message.kind === "steer" && message.steerStatus === "rejected") {
    return <RejectedSteerNotice content={message.content} />;
  }
  // A delivered steer is the reader's own words written into a running turn,
  // not a system notice: draw it as their message bubble, in the turn it guided.
  if (message.kind && message.kind !== "message" && message.kind !== "steer") {
    return <NoticeRow message={message} onOpenSettings={onOpenSettings} />;
  }
  if (message.role === "user") {
    if (scheduleDelivery !== undefined) {
      return <ScheduleTriggerCard content={message.content} delivery={scheduleDelivery} />;
    }
    return (
      <UserRow
        content={message.content}
        files={uploads}
        onReferenceClick={onReferenceClick}
        references={message.references}
        workspaceMedia={workspaceMedia}
      />
    );
  }
  return (
    <>
      <div className="message assistant">
        {/* The handoff puts the mark and the name on their own line, with the
            answer starting below them at the column's left edge. Keeping the
            header out of the body is what lets the two line up: content that
            started after the avatar would be indented by a column the answer
            text has no reason to lose. */}
        <div className="assistant-head">
          <AssistantAvatar />
          <div className="role">
            <span>{TEXT.appName}</span>
          </div>
        </div>
        <div className="body">
          {/* The same element a replayed run renders its answer with, so a stored
              answer and a reconstructed one cannot drift apart. */}
          <AnswerBlock
            actions
            answered={answered}
            content={message.content}
            usage={usage}
            onBranch={onBranch}
            onReferenceClick={onReferenceClick}
            references={message.references}
            workspaceMedia={workspaceMedia}
          />
        </div>
      </div>
      {/* A run the reader stopped after the model had already written part of
          its answer leaves that text in the transcript (the server saves it
          before the run settles). Without a mark the next run's answer reads as
          a continuation of a sentence the model never finished — the same
          hairline a live stop draws says where the text ends. No retry button:
          a stored message has no run to re-send, and the composer is one
          keypress away. */}
      {message.interrupted === true ? <StopDivider word={TEXT.conversation.interrupted} /> : null}
    </>
  );
}

/** How long the run line waits before it is drawn for a message that has just
 *  been sent. A line that lands in the same frame as the press reads as a
 *  canned animation rather than as a receipt; a beat of silence is what asking
 *  something looks like. Only the placeholder waits — real events are drawn at
 *  once. */
const RUN_LINE_DELAY_MS = 1000;

/** True once `flag` has been true for `delayMs`, and false again as soon as it
 *  is not. The timer belongs to the flag, so a second message gets its own
 *  beat rather than inheriting the first one's. */
function useAfter(flag: boolean, delayMs: number): boolean {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (!flag) {
      setElapsed(false);
      return;
    }
    const timer = window.setTimeout(() => setElapsed(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [flag, delayMs]);
  return flag && elapsed;
}

/** The tool-call prefix the window mints for a review the reader started. It
 *  is not a run's tool call, so the running turn does not hold its card back. */
const MANUAL_REVIEW_PREFIX = "manual-review:";

/** One persisted message and the position it held in stored order — what
 *  `answeredAfter` is keyed by, so it survives being drawn somewhere else. */
interface PlacedMessage {
  index: number;
  message: ChatMessage;
}

/**
 * Put each review checkpoint at the end of the turn whose artifacts it read.
 *
 * A checkpoint message is written when the review starts, mid-turn, and the
 * run's answer is only written when the run ends — so stored order would draw
 * the card above the thinking and tool calls it reviews, directly under the
 * question it is not answering. The card is the verdict on what the turn
 * produced, so it belongs after that turn's answer. A turn is the messages
 * between two of the reader's own: checkpoints are held back to the boundary
 * before the next question, keep their own order, and a checkpoint that
 * precedes the first question stays at the head of the transcript.
 *
 * It reads placed entries rather than raw messages so it can run after
 * `placeDeliveries` has already moved a delivered sentence to its answer: the
 * boundary it holds a card to is then the real end of the turn, not the
 * mid-turn position the sentence was stored at.
 *
 * A sentence `placeDeliveries` moved is not a boundary, though it is a user
 * message and looks like one: it was read by the turn above it, so it sits
 * inside that turn rather than starting a new one. Holding a card to it would
 * draw the verdict above the sentence the verdict's own turn read.
 */
function placeCheckpoints(entries: readonly PlacedMessage[], moved: ReadonlySet<number>): PlacedMessage[] {
  const placed: PlacedMessage[] = [];
  const held: PlacedMessage[] = [];
  for (const entry of entries) {
    if (entry.message.role === "user" && held.length > 0 && !moved.has(entry.index)) {
      placed.push(...held);
      held.length = 0;
    }
    if (entry.message.kind === "reviewer_checkpoint") held.push(entry);
    else placed.push(entry);
  }
  placed.push(...held);
  return placed;
}

/** The order a transcript is drawn in, and the sentences that have to wait for
 *  the turn still streaming. */
interface DeliveryPlacement {
  /** Drawn after the live turn: their answer is being written right now and has
   *  no row to sit under yet. Each names the delivered run it stands for, which
   *  is what lets a pressed row's own bubble take over while it is still on
   *  screen. */
  deferred: Array<{ entry: PlacedMessage; runId: string }>;
  /** Storage positions of the sentences drawn under the answer that read them.
   *  They are user messages that are not turn boundaries, which is what
   *  `placeCheckpoints` needs to know. */
  moved: ReadonlySet<number>;
  placed: PlacedMessage[];
}

/**
 * Put each message a running answer took in at its turn boundary after the
 * answer that read it.
 *
 * The server writes such a message at the boundary, because the model has to
 * see it in the history it is reading — while the answer it belongs to is only
 * written when the run ends. Stored order therefore draws the sentence above
 * the answer that answers it, as though it were the question that started the
 * turn. That is the order a transcript read cold falls back to, and it is not
 * the one the reader saw: the pressed row's own bubble was drawn at the foot of
 * the conversation, under the answer. The two disagree the moment that bubble
 * is gone, and it only ever lived in memory — leaving the Session is enough.
 *
 * The run records say which answer owns the sentence: the delivered run's
 * `consumedByRunId` names the run that read it, and that run's
 * `assistantMessageId` names the answer it wrote. So the sentence is drawn
 * after that answer, in the order the server wrote the sentences — several
 * presses may wait on one answer and each keeps its place.
 *
 * While the consuming run is the turn still streaming, its answer does not
 * exist yet and the sentence is held back to the foot instead: the place its
 * own bubble stood, so the hand-over stays invisible for as long as the answer
 * takes. A run that ended without writing anything has no answer to carry the
 * sentence either, and there the stored position stands — it is at least below
 * the question that started the turn.
 *
 * Anything the records cannot account for stays where it was stored: an old
 * conversation, a run whose record is not in this listing, an answer that is
 * not in the transcript, a sentence that already sits below the answer that
 * read it, and a sentence that is the consuming run's own start.
 */
function placeDeliveries(
  messages: readonly ChatMessage[],
  runs: readonly SessionRun[],
  liveRunId: string | undefined,
): DeliveryPlacement {
  const placed: PlacedMessage[] = messages.map((message, index) => ({ index, message }));
  const byId = new Map(runs.map((run) => [run.id, run]));
  /** The delivered run each sentence stands for, among the ones a running
   *  answer consumed. A run with no `userMessageId` has no message to move, and
   *  one nobody consumed was answered by starting it — the ordinary send. */
  const consumedBy = new Map<string, SessionRun>();
  for (const run of runs) {
    if (run.consumedByRunId === undefined || run.userMessageId === undefined) continue;
    if (!consumedBy.has(run.userMessageId)) consumedBy.set(run.userMessageId, run);
  }
  const hasSteer = messages.some((message) =>
    message.role === "user" && message.kind === "steer" && message.steerStatus !== "rejected");
  if (consumedBy.size === 0 && !hasSteer) return { deferred: [], moved: new Set(), placed };

  /** The sentences to draw after each answer, in the order they were written.
   *  Keyed by the answer's position rather than its id: an id is not unique
   *  across a fork, and two answers sharing one would put the second
   *  sentence's followers under the first answer. */
  const after = new Map<number, PlacedMessage[]>();
  const deferred: Array<{ entry: PlacedMessage; runId: string }> = [];
  /** Storage positions this function moved. A position rather than a message
   *  id because it is what `answeredAfter` is keyed by, and an id is not
   *  guaranteed to be unique across a fork. */
  const held = new Set<number>();
  for (const [position, entry] of placed.entries()) {
    if (entry.message.role !== "user") continue;
    // A rejected steer is a notice of an attempt that was not carried; it is
    // not a sentence the answer below took in, so leave it in stored order.
    if (entry.message.kind === "steer" && entry.message.steerStatus === "rejected") continue;
    const delivered = consumedBy.get(entry.message.id);
    // A steer aimed at the streaming run belongs at the foot even when the
    // consuming run's own record is not in `runs`: the accepted queued row
    // names the consumer, but an ordinary send/start may not have refreshed
    // the listing yet. Checking the message's own `runId` keeps it below the
    // streaming answer in both shapes, and keeps the queued row id for the
    // echo check while the pressed bubble is still on screen.
    if (entry.message.kind === "steer" && entry.message.steerStatus !== "rejected"
      && liveRunId !== undefined && entry.message.runId === liveRunId) {
      held.add(entry.index);
      deferred.push({ entry, runId: delivered?.id ?? liveRunId });
      continue;
    }
    if (delivered === undefined) {
      // A persisted steer names the run it was sent to even when no queued
      // delivery row stands for it (an explicit steer, or a queued steer whose
      // response has not reached the client yet). After that run's answer
      // exists, place it under the answer it guided.
      if (entry.message.kind === "steer" && entry.message.steerStatus !== "rejected"
        && entry.message.runId !== undefined) {
        const consumer = byId.get(entry.message.runId);
        const anchor = consumer?.assistantMessageId === undefined
          ? -1
          : placed.findIndex((candidate) => candidate.message.id === consumer.assistantMessageId);
        if (anchor === -1 || anchor <= position || placed[anchor]!.message.role !== "assistant") continue;
        held.add(entry.index);
        const bucket = after.get(anchor);
        if (bucket === undefined) after.set(anchor, [entry]);
        else bucket.push(entry);
      }
      continue;
    }
    const consumer = byId.get(delivered.consumedByRunId!);
    // A record that is not in this listing cannot say where its sentence goes,
    // and a sentence that is the consuming run's own start is already in the
    // right place: it is the question that run answers.
    if (consumer === undefined || consumer.userMessageId === entry.message.id) continue;
    if (consumer.assistantMessageId === undefined) {
      if (consumer.id === liveRunId) {
        held.add(entry.index);
        deferred.push({ entry, runId: delivered.id });
      }
      continue;
    }
    const anchor = placed.findIndex((candidate) => candidate.message.id === consumer.assistantMessageId);
    // An answer that is not in the transcript has nowhere to carry the
    // sentence, and one that already sits above it means the stored order is
    // right — neither is a case for moving anything. The last test is what
    // makes the walk below lossless: an anchor is an answer, so it is never one
    // of the sentences held here, and the walk reaches every bucket.
    if (anchor === -1 || anchor <= position || placed[anchor]!.message.role !== "assistant") continue;
    held.add(entry.index);
    const bucket = after.get(anchor);
    if (bucket === undefined) after.set(anchor, [entry]);
    else bucket.push(entry);
  }
  if (held.size === 0) return { deferred, moved: new Set(), placed };

  const ordered: PlacedMessage[] = [];
  /** Emitted once by storage position rather than by the id it was found
   *  under: a sentence drawn twice is as wrong as one dropped. */
  const emitted = new Set<number>();
  const emit = (entry: PlacedMessage) => {
    if (emitted.has(entry.index)) return;
    emitted.add(entry.index);
    ordered.push(entry);
  };
  for (const [position, entry] of placed.entries()) {
    if (held.has(entry.index)) continue;
    emit(entry);
    for (const follower of after.get(position) ?? []) emit(follower);
  }
  return { deferred, moved: held, placed: ordered };
}

/** Where each Session's transcript was left: the offset the reader put it at
 *  and whether they were following the bottom, keyed by Session id. The
 *  desktop draws one `<Conversation>` for every Session, without a key
 *  (`App.tsx`), so without this A's offset and follow flag follow the reader
 *  into B. It is written while the reader scrolls and at every pin rather than
 *  read off the node on the way out: `openSession` clears the detail before it
 *  sets the next one (`use-workspace.ts`), and by then the emptied transcript
 *  has clamped `scrollTop` to 0.
 *
 *  It lives at module scope because the instance does not outlive the view:
 *  `App` draws its welcome page instead of the transcript whenever the Session
 *  has nothing to read (`landing`), which is what starting a new conversation
 *  and opening an empty Session both do. One entry per Session visited in this
 *  process; nothing is persisted across restarts. The cap keeps a long-lived
 *  window from growing one entry per Session ever visited — a Session evicted
 *  this way simply opens at its bottom again. */
const scrollMemory = new Map<string, { offset: number; stick: boolean }>();
const SCROLL_MEMORY_LIMIT = 32;

function rememberScroll(id: string, offset: number, stick: boolean) {
  // Re-inserting refreshes the entry's place in the insertion order, so the
  // first key is the least recently written and is what the cap drops.
  scrollMemory.delete(id);
  scrollMemory.set(id, { offset, stick });
  while (scrollMemory.size > SCROLL_MEMORY_LIMIT) {
    const oldest = scrollMemory.keys().next().value;
    if (oldest === undefined) break;
    scrollMemory.delete(oldest);
  }
}

/**
 * The transcript.
 *
 * Two sources have to be merged, and the merge is the whole trick here:
 * `SessionDetail.messages` is what the server persisted — the user's turns and
 * the assistant's final answers, with no thinking at all — while the events of
 * each run are what reconstructs how those answers were arrived at. So every
 * finished run is rendered **in the place of the answer it wrote**, which is
 * what brings its thinking and its tool calls back after a reload without
 * printing the answer twice. A session that took several turns has one replay
 * per turn, and the run still streaming has none yet, so it goes at the end.
 *
 * Review checkpoint messages are written mid-turn, before the answer they
 * belong after; `placeCheckpoints` is what draws them at the turn's end.
 */
export function Conversation({
  onOpenConfigurationSettings,
  onAboutUpdateCheck,
  onBranch,
  onConfigurationChange,
  configurationReadOnly = false,
  configuration = EMPTY_CONFIGURATION,
  client,
  detail,
  loading,
  onDecidePermission,
  permissionHost,
  onOpenSubagent,
  onOpenTool,
  onOpenArtifactPanel,
  onPreviewArtifact,
  onPublishArtifact,
  onRetryMessage,
  retryBlockedReason,
  onReferenceClick,
  outputs,
  executionRuns,
  onOpenWorkspaceFile,
  onOpenWorkspaceFileDiff,
  pending,
  pendingDeliveries = [],
  runs = NO_RUNS,
  reviews = [],
  reviewerActive,
  onReview,
  replays,
  run,
  ideaCards,
  ideaLegacy,
  ideaNotice,
  evolve,
  scheduleCards,
  onOpenScheduleTask,
  workspaceFiles,
}: Props) {
  const language = useLanguage();
  const usageRevision = `${run.runId ?? ""}:${run.terminal}:${detail?.messages.length ?? 0}:${replays.map(item => `${item.runId}:${item.state.terminal}`).join(",")}`;
  const usage = useTurnUsage(client, detail?.id, usageRevision);
  const usageNodes = useMemo(() => {
    const nodes = new Map<string, ReactNode>();
    for (const [id, data] of usage.index.byRun) nodes.set(`run:${id}`, <TurnUsage data={data}
      loading={usage.loading} failed={usage.failed} onRefresh={usage.refresh} />);
    for (const [id, data] of usage.index.byMessage) nodes.set(`message:${id}`, <TurnUsage data={data}
      loading={usage.loading} failed={usage.failed} onRefresh={usage.refresh} />);
    return nodes;
  }, [usage.index, usage.loading, usage.failed, usage.refresh]);
  const usageFallback = useMemo(() => usage.loading || usage.failed
    ? <TurnUsage loading={usage.loading} failed={usage.failed} onRefresh={usage.refresh} /> : undefined,
    [usage.loading, usage.failed, usage.refresh]);
  const usageFor = (runId?: string, messageId?: string) => usageNodes.get(runId ? `run:${runId}` : `message:${messageId}`) ?? usageFallback;
  const presentation = genericConfigurationPresentation(configuration.requests, detail?.messages ?? [], new Map(), detail?.id);
  const legacyPresentation = legacyConfigurationPresentation(configuration.legacyRequests, detail?.messages ?? [], replays, detail?.id);
  function renderLegacyConfiguration(request: ConnectorConfigurationRequest) {
    return <div className="desktop-configuration" key={request.id}>
      <LegacyConnectorConfigurationCard
        key={`${request.sessionId}:${request.id}`}
        request={request}
        ProcessRecord={ConfigurationRecord}
        readOnly={configurationReadOnly || configuration.error}
        runActive={Boolean(run.runId) && !run.terminal
          && !(run.runId === request.runId && run.status === "blocked")}
        onRefresh={configuration.refresh}
        onDecision={async decision => {
          configuration.update(await decideLegacyConnectorConfiguration(client, request, decision));
          await configuration.refresh();
        }}
      />
    </div>;
  }
  function renderConfiguration(request: ConfigurationRequestView) {
    const presentation = desktopConfigurationPresentation(request);
    return <div className="desktop-configuration" key={request.id}>
      <ConfigurationRequestCard
        key={`${request.sessionId}:${request.id}`}
        request={request}
        compact={{ connectorRestoration: presentation.connectorRestoration, connectorAddition: presentation.connectorAddition, destructive: presentation.destructive, fieldIds: presentation.fieldIds, targetLabel: presentation.targetLabel,
          unsupported: presentation.unsupported || Boolean(presentation.settingsGroup && !onOpenConfigurationSettings),
          settingsDestination: presentation.settingsGroup as "models" | "timeouts" | "mcp" | "proxy" | undefined,
          onOpenSettings: presentation.settingsGroup && onOpenConfigurationSettings
            ? () => onOpenConfigurationSettings(presentation.settingsGroup!) : undefined }}
        locale={language}
        ProcessRecord={ConfigurationRecord}
        ApiRequestError={ApiRequestError}
        actions={configurationRequestActions(client, request)}
        readOnly={configurationReadOnly || configuration.error}
        runActive={Boolean(request.runId) && run.runId === request.runId && !run.terminal && run.status !== "blocked"}
        onUpdate={configuration.update}
        onUnavailable={() => configuration.remove(request.id)}
        onStopTask={request.runId ? async () => {
          await cancelRun(client, request.sessionId, request.runId!);
          await configuration.refresh();
          onConfigurationChange?.(request);
        } : undefined}
      />
    </div>;
  }
  const scroller = useRef<HTMLElement>(null);
  /** The transcript itself, watched for growth after the pin. */
  const content = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  /** How tall the transcript was at the last pin. Growth after it is the
   *  transcript getting longer, not the reader leaving the bottom — the scroll
   *  event an appended answer fires would otherwise read as a scroll-away and
   *  stop the transcript following the run, leaving the run's own line under
   *  the composer, out of sight. */
  const pinned = useRef({ height: 0 });
  /** The Session the mounted node draws. Written only by the switch effect
   *  below, never during render: a scroll report that arrives before it names
   *  the Session carries the outgoing transcript being clamped to 0, and
   *  taking that position would erase the record the restore is about to read. */
  const shown = useRef<string | undefined>(undefined);
  const sessionId = detail?.id;

  const messages = detail?.messages ?? [];
  const scheduleCardsByMessage = new Map<string, ScheduleCreateCardModel[]>();
  for (const card of scheduleCards ?? []) {
    if (typeof card.anchorMessageId !== "string") continue;
    const list = scheduleCardsByMessage.get(card.anchorMessageId) ?? [];
    list.push(card);
    scheduleCardsByMessage.set(card.anchorMessageId, list);
  }
  const failures = coalesceTimeoutNotices(messages, replays, run);
  /** A review records the tool call that asked for it, and the checkpoint
   *  message carries the same id. That join is what puts each review under the
   *  turn that produced its artifacts instead of at the end of the session. */
  const reviewsByToolCall = useMemo(() => {
    const byToolCall = new Map<string, ArtifactReviewRun[]>();
    for (const review of reviews) {
      if (review.toolCallId === undefined) continue;
      const list = byToolCall.get(review.toolCallId) ?? [];
      list.push(review);
      byToolCall.set(review.toolCallId, list);
    }
    return byToolCall;
  }, [reviews]);
  const { following, replacing, trailing } = placeReplays(failures.replays, messages);
  /**
   * A retry is the same message sent again, so it needs the text of the user
   * message the run started from (#1844). A replay names that message, so the
   * text is read once here instead of being recovered per card. A run whose
   * anchor is no longer in the transcript gets no retry: sending a guess would
   * be a different message.
   */
  const promptByRunId = new Map<string, string>();
  /** A run the client sent on its own, by id. The retry of its turn has to go
   *  back out on the client's channel; the run's own record is where the origin
   *  is read, never the text. */
  const originByRunId = new Map<string, ClientTurnOrigin>();
  for (const replay of failures.replays) {
    const content = retryAnchorContent(replay, messages);
    if (content !== undefined) promptByRunId.set(replay.runId, content);
    if (replay.state.clientOrigin !== undefined) originByRunId.set(replay.runId, replay.state.clientOrigin);
  }
  if (failures.run.runId !== undefined && failures.run.clientOrigin !== undefined) {
    originByRunId.set(failures.run.runId, failures.run.clientOrigin);
  }
  const retryFor = (runId: string | undefined, fallback?: string): (() => void) | undefined => {
    if (onRetryMessage === undefined || runId === undefined) return undefined;
    const anchored = promptByRunId.get(runId);
    const content = anchored ?? fallback;
    // A blank prompt is a wake or a configuration notice, not a message the
    // reader wrote. `send` would drop it at the empty guard, so the control
    // must not be drawn rather than look pressable and do nothing (#1847/F12).
    if (content === undefined || content.trim() === "") return undefined;
    // The run's own origin decides the channel. The pending fallback is offered
    // only for a typed turn (the caller withholds it otherwise), so it never
    // carries one: before settle there may be no run record to read yet.
    const origin = anchored === undefined ? undefined : originByRunId.get(runId);
    return () => onRetryMessage(content, origin);
  };
  const visibleRun = failures.run;
  /** A chip opens the card for this session; the transcript is the session's
   *  own, so the id is not a per-row value. Stable so the memoised turns under
   *  it are not re-rendered — and their Markdown re-parsed — by a press that
   *  merely opens the dialog. */
  /** Which Run a version belongs to: the transcript's own runs, and the children
   *  whose versions name them instead. A version with neither is left out rather
   *  than guessed at by timestamp. */
  const lineage = useMemo(
    () => turnLineage(
      [
        ...(run.runId === undefined ? [] : [run.runId]),
        ...replays.map((replay) => replay.runId),
      ],
      [...allSubagents(run), ...replays.flatMap((replay) => allSubagents(replay.state))],
    ),
    [run, replays],
  );
  /** One selection per run, made once per `outputs`/`lineage` pair: the
   *  conversation draws a strip under every turn, and walking the whole output
   *  list in each of them would make typing in the composer cost
   *  O(turns × outputs). */
  const artifactsByRun = useMemo(
    () => turnArtifactsByRun(outputs ?? NO_OUTPUTS, lineage),
    [lineage, outputs],
  );
  /** The same selection for the files each run wrote, made once for the same
   *  reason: every turn's list comes out of one walk of the session's records. */
  const filesByRun = useMemo(
    () => turnFilesByRun(executionRuns ?? NO_EXECUTIONS, outputs ?? NO_OUTPUTS, lineage, workspaceFiles),
    [executionRuns, lineage, outputs, workspaceFiles],
  );
  /** What each listed file's bytes were when the listing was read: its size and
   *  modification time. A rewrite changes the fingerprint; a settle that leaves
   *  the file alone does not, so the prose is not re-read after every run. */
  const workspaceFingerprints = useMemo(() => {
    const byPath = new Map<string, string>();
    for (const file of workspaceFiles) byPath.set(file.path, workspaceFileFingerprint(file));
    return byPath;
  }, [workspaceFiles]);
  /** Reads already made in this Session, keyed by path and fingerprint, so a
   *  remount or a panel refresh does not fetch the same bytes twice and a
   *  rewritten file does not keep showing its first read. Cleared when the
   *  Session changes; bounded by total decoded bytes, with the oldest read
   *  dropped first, so a long transcript of large images does not keep growing. */
  const workspaceReads = useRef<{
    bytes: number;
    reads: Map<string, Promise<DocumentBytes>>;
    sessionId?: string;
    sizes: Map<string, number>;
  }>({ bytes: 0, reads: new Map(), sizes: new Map() });
  /** What an answer's prose can read and open: the Session's workspace files,
   *  read with its authenticated client and opened in the panel. The object
   *  keeps its identity until a path or a file's fingerprint changes, so
   *  Markdown bodies are not re-rendered on every keystroke or settle. */
  const workspaceMedia = useMemo<WorkspaceMedia | undefined>(() => {
    const sessionId = detail?.id;
    if (sessionId === undefined || onOpenWorkspaceFile === undefined) return undefined;
    const cache = workspaceReads.current;
    if (cache.sessionId !== sessionId) {
      cache.sessionId = sessionId;
      cache.reads.clear();
      cache.sizes.clear();
      cache.bytes = 0;
    }
    return {
      open: (path) => onOpenWorkspaceFile(path),
      read: (path) => {
        const fingerprint = workspaceFingerprints.get(path);
        // A capped-out file has no listing fingerprint to key a cache entry on.
        // Caching it under an empty key would pin stale bytes after a rewrite.
        if (fingerprint === undefined) {
          return readWorkspaceFile(client, sessionId, path, MAX_WORKSPACE_IMAGE_BYTES);
        }
        const key = `${path}\u0000${fingerprint}`;
        const hit = cache.reads.get(key);
        if (hit !== undefined) {
          // Touch: a read still in use is the last to be dropped.
          cache.reads.delete(key);
          cache.reads.set(key, hit);
          return hit;
        }
        const read = readWorkspaceFile(client, sessionId, path, MAX_WORKSPACE_IMAGE_BYTES);
        cache.reads.set(key, read);
        void read.then(
          (document) => settleWorkspaceRead(cache, key, read, document.bytes.byteLength),
          () => settleWorkspaceRead(cache, key, read, undefined),
        );
        return read;
      },
    };
  }, [client, detail?.id, onOpenWorkspaceFile, workspaceFingerprints]);
  const referenceClick = useMemo(
    () => onReferenceClick === undefined
      ? undefined
      : (reference: ComposerReference) => onReferenceClick(reference, detail?.id),
    [onReferenceClick, detail?.id],
  );
  /** The files each question was sent with, and the ones still waiting for a
   *  question. Uploads are workspace files rather than message fields, so they
   *  are matched to turns by time — see `placeUploads`. */
  const uploads = placeUploads(workspaceFiles, messages);
  /** Whether a user turn comes after each message — the one fact a checkpoint
   *  card cannot read for itself. A later answer means the card's question has
   *  been met, so the card folds to its header. A just-sent message counts as
   *  one already (`pending`), so pressing 确认 folds the card in the same frame
   *  rather than when the server persists the reply. */
  const answeredAfter = useMemo(() => {
    const flags = messages.map(() => false);
    let later = pending !== undefined;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      flags[index] = later;
      if (messages[index]!.role === "user") later = true;
    }
    return flags;
  }, [messages, pending]);
  const reconstructed = hasReplayContent(visibleRun);
  /** A message just sent has no run events yet — the request is still in
   *  flight — but the run exists from the press, and its line is what says so.
   *  Waiting for the first event would leave the user's message alone in the
   *  transcript for as long as the round trip takes; drawing the placeholder in
   *  the same frame as the press would claim the run started before the server
   *  has said anything. So the placeholder is drawn a beat late, and anything
   *  the stream has actually produced is drawn at once. */
  const placeholder = useAfter(pending !== undefined, RUN_LINE_DELAY_MS);
  // A turn the queue handed over may have produced nothing yet — the run was
  // just adopted, its first frame only named it — but it already has the
  // reader's question to lead with, and the transcript that does not draw it
  // answers a question nobody can see (W4). `pending`'s own delay is not
  // this case's: the hand-off arrives on the wire, not from the press, and
  // waiting would only hold the question back from a turn already going.
  const adopted = visibleRun.prompt !== undefined && !visibleRun.terminal
    && (visibleRun.status === "running" || visibleRun.status === "blocked" || visibleRun.status === "queued");
  const liveRun = (reconstructed || placeholder || adopted) && !replays.some(replay => replay.runId === visibleRun.runId);
  /** The sentence a queued run begins its turn with, before the server has
   *  persisted it (W4). Only a live run whose question has no row of its own
   *  has one: `pending` is the ordinary send's own leading row, and
   *  `userMessageId` names the persisted message, so between them every
   *  question the reader can see being answered is already on the wall — the
   *  one place this row is needed is the queued turn the hand-off adopts,
   *  whose press left the transcript long ago. A run that never carried a
   *  snapshot (a record from before the queue, or a wake) has no sentence to
   *  lead with, and its turn starts with whatever the run itself draws.
   *  The last comparison is the belt to the snapshot's braces: the server
   *  names the message the moment it persists it, but the frame that carries
   *  the name can still trail the re-read that lands the message — without
   *  it the two draws side by side (the same question twice) for the gap.
   *  The belt matches the message, not the text: content repeats (a re-sent
   *  "继续", an earlier turn with the same sentence), and a same-text row
   *  from a turn this run never wrote is not this run's own record. Only a
   *  user row at least as new as the run's own start can be the persisted
   *  question this row would duplicate. */
  const leadingQuestion = liveRun && pending === undefined && visibleRun.prompt !== undefined
    // A continuation the client sent on its own has no reader's words to lead
    // with: its own marked row arrives when the server persists it, and drawing
    // its sentence here would put that bubble back for the length of the turn.
    && visibleRun.clientOrigin === undefined
    && (visibleRun.userMessageId === undefined || !messages.some(message => message.id === visibleRun.userMessageId))
    && !messages.some(message => message.role === "user" && message.content === visibleRun.prompt
      && visibleRun.startedAt !== undefined && Date.parse(message.createdAt) >= visibleRun.startedAt)
    ? visibleRun.prompt
    : undefined;
  /** When the turn now streaming began. A review card stamped after it belongs
   *  to that unfinished turn and waits for its answer; without a start time the
   *  card is drawn as stored rather than guessed at. */
  const liveSince = liveRun ? visibleRun.startedAt : undefined;
  /** The transcript in the order it is drawn. A sentence a running answer took
   *  in at its turn boundary is stored above the answer that read it — the
   *  server has to write it there, because the model reads it as history — so
   *  `placeDeliveries` puts it back under that answer, which is where the
   *  pressed row's own bubble stood. Checkpoints then land at the end of the
   *  turn as drawn, not as stored. */
  const delivery = useMemo(
    () => placeDeliveries(messages, runs, liveRun ? visibleRun.runId : undefined),
    [messages, runs, liveRun, visibleRun.runId],
  );
  const placed = useMemo(() => placeCheckpoints(delivery.placed, delivery.moved), [delivery]);
  /** The sentences the server has written for a turn still streaming, drawn
   *  under that turn — where the pressed row's own bubble stood, so the
   *  hand-over stays invisible for as long as the answer takes.
   *
   *  A bubble still on screen for one of these would print the same sentence
   *  twice, so the bubble keeps the row until it goes: `releaseDeliveredBubbles`
   *  drops it the moment the message reaches the transcript. */
  const deferred = useMemo(() => {
    if (delivery.deferred.length === 0) return [];
    const stillEchoed = new Set(pendingDeliveries.map((entry) => entry.runId));
    return delivery.deferred
      .filter(({ runId }) => !stillEchoed.has(runId))
      .map(({ entry }) => entry);
  }, [delivery, pendingDeliveries]);

  // A switch replaces the transcript under this same <Conversation>, and a
  // mount is the same question: the record outlives the instance, so coming
  // back from the welcome page restores where the reader was. Put that Session
  // back where they left it — or, for a Session opened for the first time in
  // this process, at its bottom — and measure the new transcript from there.
  // A layout effect so the reader never sees the old offset or the top painted
  // first. The pin below then either lands on the same bottom (following) or
  // leaves the restored offset alone (reading further up).
  useLayoutEffect(() => {
    const node = scroller.current;
    shown.current = sessionId;
    const record = sessionId === undefined ? undefined : scrollMemory.get(sessionId);
    stick.current = record?.stick ?? true;
    if (node === null) return;
    node.scrollTop = record !== undefined && !record.stick
      ? record.offset
      : node.scrollHeight;
    pinned.current = { height: node.scrollHeight };
  }, [sessionId]);

  // `liveRun` pins too: the run line is drawn a beat after the press, and a
  // pin that skipped it would leave the one line saying the run exists below
  // the composer for as long as the model takes to say anything.
  useEffect(() => {
    const node = scroller.current;
    if (!node || !stick.current) return;
    node.scrollTop = node.scrollHeight;
    pinned.current = { height: node.scrollHeight };
    if (sessionId !== undefined && shown.current === sessionId) {
      rememberScroll(sessionId, node.scrollTop, true);
    }
  }, [liveRun, messages, pending, replays, run, sessionId]);

  // Content that arrives after the pin makes the transcript taller below the
  // reader instead of moving it, and nothing above re-pins for it: the search
  // cards are fetched a beat after the messages they sit under, so a session
  // opened with runs left its card half hidden under the composer. A reader at
  // the bottom wants the newest thing in view however it arrived, so follow
  // growth the same way an appended answer is followed — and leave someone
  // reading further up alone.
  useEffect(() => {
    const node = scroller.current;
    const inner = content.current;
    if (node === null || inner === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (!stick.current) return;
      node.scrollTop = node.scrollHeight;
      pinned.current = { height: node.scrollHeight };
      const id = shown.current;
      if (id !== undefined) rememberScroll(id, node.scrollTop, true);
    });
    observer.observe(inner);
    return () => observer.disconnect();
  }, []);

  const onScroll = () => {
    const node = scroller.current;
    if (!node) return;
    // A Session whose restore has not run yet has no position of its own in the
    // node: what is reported there belongs to the emptied transcript on the way
    // out. Writing it under the Session about to be restored would erase the
    // record the restore is about to read.
    if (sessionId === undefined || sessionId !== shown.current) return;
    // Follow only while the user is already at the bottom: pulling someone
    // back down while they read an earlier turn is worse than not following.
    // What counts is the distance the reader put there themselves, so the
    // text appended since the last pin is discounted.
    const grown = Math.max(0, node.scrollHeight - pinned.current.height);
    stick.current = node.scrollHeight - node.scrollTop - node.clientHeight <= 80 + grown;
    rememberScroll(sessionId, node.scrollTop, stick.current);
  };

  return (
    <ToolCardStoreProvider sessionId={sessionId}>
      <section className="conversation" onScroll={onScroll} ref={scroller}>
        <div className="messages" ref={content}>
        {placed.map(({ index, message }) => {
          if (failures.hiddenNoticeIds.has(message.id) || presentation.suppressedNoticeIds.has(message.id)
            || legacyPresentation.suppressedNoticeIds.has(message.id)) return null;
          // The card is drawn at the end of its turn, after the answer it is a
          // verdict on; `placeCheckpoints` is what puts it there.
          if (message.kind === "reviewer_checkpoint") {
            const checkpoint = message.reviewerCheckpoint;
            if (checkpoint === undefined) return null;
            // A card written while this turn is still being written is a
            // message between the agents, not a verdict for the reader: drawing
            // it now would put it above the reply it is a verdict on. It waits
            // for the turn to end. A card the coordinator wrote after an
            // earlier turn is drawn at once, and so is one the reader started
            // themselves — only what the run wrote is held.
            if (liveSince !== undefined && !checkpoint.toolCallId.startsWith(MANUAL_REVIEW_PREFIX)
              && Date.parse(message.createdAt) >= liveSince) return null;
            return (
              <ReviewCard
                checkpoint={checkpoint}
                key={message.id}
                messageId={message.id}
                onReview={onReview}
                reviews={reviewsByToolCall.get(checkpoint.toolCallId) ?? []}
                running={reviewerActive?.has(checkpoint.toolCallId) ?? false}
              />
            );
          }
          const configurationAtNotice = presentation.byNoticeId.get(message.id);
          const legacyAtNotice = legacyPresentation.byNoticeId.get(message.id);
          // The API's empty request anchor is represented by the pending card
          // below. Keep meaningful continuation messages and unknown notices.
          if (!configurationAtNotice && message.kind === "configuration_notice" && !message.content.trim()
            && configuration.requests.some(request => request.sessionId === detail?.id && request.id === message.configurationRequestId)) return null;
          const replacement = replacing.get(message.id);
          return (
            <Fragment key={message.id}>
              {configurationAtNotice ? renderConfiguration(configurationAtNotice) : legacyAtNotice ? renderLegacyConfiguration(legacyAtNotice) : replacement === undefined ? (
                <MessageRow
                  usage={usageFor(undefined, message.id)}
                  answered={answeredAfter[index]}
                  message={message}
                  scheduleDelivery={runs.find((run) => run.userMessageId === message.id && run.scheduleDelivery !== undefined)?.scheduleDelivery}
                  onBranch={onBranch && message.role === "assistant" ? () => onBranch(message.id) : undefined}
                  onOpenSettings={onOpenConfigurationSettings}
                  onReferenceClick={referenceClick}
                  uploads={uploads.byMessage.get(message.id)}
                  workspaceMedia={workspaceMedia}
                />
              ) : (
                <AssistantTurns
                  usage={usageFor(replacement.runId)}
                  answered={answeredAfter[index]}
                  artifacts={artifactsByRun.get(replacement.runId ?? "")}
                  files={filesByRun.get(replacement.runId ?? "")}
                  client={client}
                  onDecide={onDecidePermission}
                  onOpenArtifactPanel={onOpenArtifactPanel}
                  onOpenWorkspaceFile={onOpenWorkspaceFile}
                  onOpenWorkspaceFileDiff={onOpenWorkspaceFileDiff}
                  workspaceMedia={workspaceMedia}
                  onPreviewArtifact={onPreviewArtifact}
                  onPublishArtifact={onPublishArtifact}
                  onOpenSubagent={onOpenSubagent}
                  onAboutUpdateCheck={onAboutUpdateCheck}
                  onOpenTool={onOpenTool}
                  onReferenceClick={referenceClick}
                  // The answer being replaced is the message whose chips the
                  // replay is drawing: its references are what make the
                  // `[alias]` tokens in the reconstructed text links.
                  references={message.references}
                  run={replacement}
                  onOpenSettings={onOpenConfigurationSettings}
                  onRetry={retryFor(replacement.runId)}
                  retryBlockedReason={retryBlockedReason}
                  onBranch={onBranch ? () => onBranch(message.id) : undefined}
                  sessionId={detail?.id}
                />
              )}
              {(scheduleCardsByMessage.get(message.id) ?? []).map((card) => (
                <ScheduleCreateCard card={card} key={card.id} onOpen={onOpenScheduleTask} />
              ))}
              {/* A run that never wrote an answer still belongs here, after
                  the message that started it, rather than at the end of a
                  conversation it did not come last in. */}
              {(following.get(message.id) ?? []).map((replay) => (
                <AssistantTurns
                  usage={usageFor(replay.runId)}
                  answered={answeredAfter[index]}
                  artifacts={artifactsByRun.get(replay.runId)}
                  files={filesByRun.get(replay.runId)}
                  client={client}
                  key={replay.runId}
                  onDecide={onDecidePermission}
                  onOpenArtifactPanel={onOpenArtifactPanel}
                  onOpenWorkspaceFile={onOpenWorkspaceFile}
                  onOpenWorkspaceFileDiff={onOpenWorkspaceFileDiff}
                  workspaceMedia={workspaceMedia}
                  onPreviewArtifact={onPreviewArtifact}
                  onPublishArtifact={onPublishArtifact}
                  onOpenSubagent={onOpenSubagent}
                  onAboutUpdateCheck={onAboutUpdateCheck}
                  onOpenTool={onOpenTool}
                  onReferenceClick={referenceClick}
                  run={replay.state}
                  onOpenSettings={onOpenConfigurationSettings}
                  onRetry={retryFor(replay.runId)}
                  retryBlockedReason={retryBlockedReason}
                  sessionId={detail?.id}
                />
              ))}
            </Fragment>
          );
        })}
        {trailing.map((replay) => (
          <AssistantTurns
            usage={usageFor(replay.runId)}
            answered={pending !== undefined}
            artifacts={artifactsByRun.get(replay.runId)}
            files={filesByRun.get(replay.runId)}
            client={client}
            key={replay.runId}
            onDecide={onDecidePermission}
            onOpenArtifactPanel={onOpenArtifactPanel}
            onOpenWorkspaceFile={onOpenWorkspaceFile}
            onOpenWorkspaceFileDiff={onOpenWorkspaceFileDiff}
            workspaceMedia={workspaceMedia}
            onPreviewArtifact={onPreviewArtifact}
            onPublishArtifact={onPublishArtifact}
            onOpenSubagent={onOpenSubagent}
            onAboutUpdateCheck={onAboutUpdateCheck}
            onOpenTool={onOpenTool}
            onReferenceClick={referenceClick}
            run={replay.state}
            onOpenSettings={onOpenConfigurationSettings}
            onRetry={retryFor(replay.runId)}
            retryBlockedReason={retryBlockedReason}
            sessionId={detail?.id}
          />
        ))}
        {/* An ordinary send is the question the answer below is replying to:
            it stays where it was typed, above the answer. Only a message
            pressed ↑ moves down — see the row after the answer.

            Drawn the way the server will store it: a turn the client sent on
            its own is not the reader's bubble even for the length of the turn,
            so the pending echo carries its kind. */}
        {pending !== undefined ? (pending.kind !== undefined && pending.kind !== "message"
          ? <NoticeRow message={{ content: pending.content, kind: pending.kind }} onOpenSettings={onOpenConfigurationSettings} />
          : (
            <UserRow
              content={pending.content}
              files={uploads.trailing}
              onReferenceClick={referenceClick}
              references={pending.references}
              workspaceMedia={workspaceMedia}
            />
          )) : null}
        {/* A queued turn begins before its question is a message: the hand-off
            replays the run's own `run.queued` snapshot, which carries the
            sentence as it was sent, and the answer that follows starts
            streaming under a transcript that does not show it (W4). The row
            drawn here is that sentence — the reader's own words, up before the
            agent has said anything. The server's persisted row takes over the
            moment it exists (`userMessageId` names it): the leading row is
            dropped rather than doubled, and a run whose message was already
            written never draws one at all. */}
        {liveRun && leadingQuestion !== undefined ? (
          <UserRow
            content={leadingQuestion}
            onReferenceClick={referenceClick}
            references={visibleRun.promptReferences}
          />
        ) : null}
        {liveRun ? (
          <AssistantTurns
            permissionHost={permissionHost}
            usage={usageFor(visibleRun.runId)}
            artifacts={artifactsByRun.get(visibleRun.runId ?? "")}
            files={filesByRun.get(visibleRun.runId ?? "")}
            client={client}
            onDecide={onDecidePermission}
            onOpenArtifactPanel={onOpenArtifactPanel}
            onOpenWorkspaceFile={onOpenWorkspaceFile}
            onOpenWorkspaceFileDiff={onOpenWorkspaceFileDiff}
            workspaceMedia={workspaceMedia}
            onPreviewArtifact={onPreviewArtifact}
            onPublishArtifact={onPublishArtifact}
            onOpenSubagent={onOpenSubagent}
            onAboutUpdateCheck={onAboutUpdateCheck}
            onOpenTool={onOpenTool}
            onReferenceClick={referenceClick}
            run={visibleRun}
            onOpenSettings={onOpenConfigurationSettings}
            onRetry={retryFor(visibleRun.runId, pending !== undefined
              && (pending.kind === undefined || pending.kind === "message") ? pending.content : undefined)}
            retryBlockedReason={retryBlockedReason}
            sessionId={detail?.id}
          />
        ) : null}
        {/* The sentences the turn above took in at its last boundary. Their
            answer is the run still streaming, which has no row to sit under
            yet, so they are drawn here — the foot of what is on screen, where
            the pressed row's own bubble stood. A bubble still on screen for one
            of them keeps the row: this list skips it rather than print the
            same sentence twice. */}
        {deferred.map(({ message }) => (
          <UserRow
            content={message.content}
            files={uploads.byMessage.get(message.id)}
            key={message.id}
            onReferenceClick={referenceClick}
            references={message.references}
            workspaceMedia={workspaceMedia}
          />
        ))}
        {/* The rows pressed ↑ while an answer is streaming, drawn after that
            answer. Each is waiting for that answer's next turn boundary, so
            they belong at the foot of what is on screen: above the answer they
            would read as the question it is replying to, and the reader would
            see their sentence jump down the moment it is taken in. Below it,
            the hand-off is invisible. An ordinary send never reaches these
            rows: it is drawn above the answer, as the question it is.
            Every pressed row keeps its own bubble, in the order the presses
            were made: pressing a second row does not cancel the first, and both
            wait on the same answer. A bubble is a plain user row — it leaves
            when the server's own row reaches the transcript, so there is
            nothing under it to say it is only standing in. */}
        {pendingDeliveries.map((entry) => (
          <UserRow
            content={entry.content}
            files={uploads.trailing}
            key={entry.runId}
            onReferenceClick={referenceClick}
            references={entry.references}
          />
        ))}
        {presentation.visibleRequests.map(renderConfiguration)}
        {legacyPresentation.visibleRequests.map(renderLegacyConfiguration)}
        {configuration.loading && !configuration.requests.length && !configuration.legacyRequests.length ? <div className="status-strip">{TEXT.boot.checking}</div> : null}
        {configuration.error ? <div className="desktop-configuration configuration-load-error" role="alert">
          <span>{TEXT.conversation.configurationRefreshFailed}</span>
          <button type="button" onClick={() => void configuration.refresh()}>{TEXT.conversation.retryConfiguration}</button>
        </div> : null}
        {ideaCards != null || ideaLegacy != null || ideaNotice != null ? (
          <div className="idea-tree-slot">
            {ideaCards}
            {ideaLegacy}
            {ideaNotice}
          </div>
        ) : null}
        {evolve}
        {loading ? <div className="status-strip">{TEXT.boot.checking}</div> : null}
        </div>
      </section>
    </ToolCardStoreProvider>
  );
}

/** Terminal receipts use the new transcript's compact disclosure, while pending
 * decisions retain their complete destination, impact and action controls. */
export function ConfigurationRecord({ children, label, failed, className = "" }: ConfigurationProcessRecordProps) {
  return <details className={`msg-collapse tool-card desktop-configuration-record ${className}${failed ? " failed" : ""}`}>
    <summary>
      <span className="collapse-title">{label}</span>
      {failed ? <span className="configuration-failed">!</span> : null}
      <span aria-hidden="true" className="collapse-chev">›</span>
    </summary>
    <div className="configuration-record-body">{children}</div>
  </details>;
}
