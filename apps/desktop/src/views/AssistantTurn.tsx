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

import { memo, useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { Markdown } from "../Markdown.js";
import { formatBytes } from "../app/format-bytes.js";
import type { ApiClient } from "../api/client.js";
import type { ToolDetail } from "../app/tool-io.js";
import { isRetryableRunFailure, type RunFailureSettings } from "../run-failure.js";
import { RunFailureCard } from "./RunFailureCard.js";
import { waitSeconds } from "../permission-summary.js";
import { TEXT } from "../text.js";
import { isTerminalRunStatus } from "../run-stream/model.js";
import type { AssistantTurn as Turn, AutoAuthorizedAction, PermissionEntry, RunStreamState } from "../run-stream/model.js";
import { openFeedback } from "../feedback/open.js";
import { permissionAskIndex, permissionMatchingKey, refusedPermissions, visiblePermissions } from "../run-stream/permission.js";
import { subagentTask } from "../run-stream/subagent.js";
import { LEAD_AGENT_ID } from "../run-stream/model.js";
import { pendingPermissions } from "../run-stream/permission.js";
import type {
  ComposerReference,
  PermissionDecision,
  PermissionRequest,
  SessionRunBlockedReason,
  SessionRunEndedOn,
  SessionRunStatus,
  Subagent,
  WorkspaceFile,
  WorkspaceFileOrigin,
} from "../api/types.js";
import { CheckpointAnsweredProvider } from "./CheckpointCard.js";
import { CopyButton } from "./CopyButton.js";
import { collapseHint } from "./collapse-hint.js";
import { PermissionCard, RefusedPermissionRow } from "./PermissionCard.js";
import { ThinkingBlock } from "./ThinkingBlock.js";
import { TurnArtifactStrip } from "./TurnArtifactStrip.js";
import { TurnFilesCard } from "./TurnFilesCard.js";
import type { TurnArtifact, TurnArtifacts } from "../app/turn-artifacts.js";
import type { TurnFile } from "../app/turn-files.js";
import type { WorkspaceMedia } from "../app/workspace-media.js";
import { ToolCard } from "./ToolCard.js";
import { RowMenu, type MenuState } from "./RowMenu.js";

/** The model's initial. Kept because the persisted transcript still has a
 *  model name to fall back on where no avatar is drawn. */
export function markOf(name: string): string {
  return name.trim().slice(0, 1).toUpperCase() || "◈";
}

/** The product mark every assistant row wears in the handoff. One product,
 *  one mark — the model's initial made the avatar look like a person. The
 *  artwork lives in the stylesheet (`assets/avatar/assistant.png`), so a
 *  transparent PNG keeps its own soft edge instead of being redrawn in SVG. */
export function AssistantAvatar() {
  return <div aria-hidden="true" className="avatar-mini is-brand" />;
}

/**
 * The command on an Auto row is a label, not the payload. A shell command or
 * tool-call argument block can be thousands of characters and contain
 * newlines; one line here keeps the reason — the part that explains the
 * decision — visible instead of pushing it below a wall of arguments.
 */
function autoCommandLabel(command: string | undefined): string | undefined {
  if (!command) return undefined;
  const oneLine = command.replace(/\r?\n/g, " ").trim();
  if (!oneLine) return undefined;
  return oneLine.length > 120 ? `${oneLine.slice(0, 120)}…` : oneLine;
}

/**
 * What the approval mode let through without a card.
 *
 * Sandbox egress keeps its per-execution line, because the hosts are what the
 * reader needs to see. Auto decisions are one collapsed line per turn: the
 * count, then the action, command and reason once expanded.
 */
function AutoAuthorizedStrip({ entries }: { entries: AutoAuthorizedAction[] }) {
  const network = entries.filter((entry) => (entry.hosts?.length ?? 0) > 0);
  const auto = entries.filter((entry) => entry.action !== undefined && !(entry.hosts?.length));
  if (!network.length && !auto.length) return null;
  return (
    <>
      {network.map((entry) => (
        <div className="status-strip" key={entry.authorizationId}>
          {TEXT.conversation.sandboxNetworkAuthorized({
            hosts: (entry.hosts ?? []).join(", "),
            purpose: entry.purpose ?? "",
            runner: entry.runnerId ?? "",
          })}
        </div>
      ))}
      {auto.length > 0 ? (
        <details className="status-strip auto-approved-strip">
          <summary>{TEXT.conversation.autoApprovedCount(auto.length)}</summary>
          <ul>
            {auto.map((entry) => {
              const command = autoCommandLabel(entry.command);
              return (
                <li key={entry.authorizationId}>
                  {TEXT.conversation.autoApprovedDetail({
                    action: entry.action ? TEXT.permission.actions[entry.action] : (entry.resource ?? ""),
                    ...(command ? { command } : {}),
                    reason: entry.reason ?? "",
                  })}
                </li>
              );
            })}
          </ul>
        </details>
      ) : null}
    </>
  );
}

/** Actions belong to the completed reply they act on. */
function AnswerTools({ content, onBranch, usage }: { content: string; onBranch?: () => void; usage?: ReactNode }) {
  const [menu, setMenu] = useState<MenuState>();

  return (
    <div className="answer-tools">
      <CopyButton content={content} label={TEXT.conversation.copyAnswer} />
      {onBranch ? <button className="answer-tool" aria-label={TEXT.researchPackage.messageMenu} aria-haspopup="menu" type="button" onClick={event => setMenu({ x: event.clientX, y: event.clientY, items: [{ label: TEXT.researchPackage.branch, onSelect: onBranch }] })}>⋯</button> : null}
      {usage}
      <RowMenu menu={menu} onClose={() => setMenu(undefined)} />
    </div>
  );
}

/**
 * One answer body.
 *
 * Shared between the two ways an answer reaches the screen — reconstructed from
 * a run's events, or read back from the session's stored messages — because
 * they are the same thing to look at, and having one element for both is what
 * keeps them from drifting apart.
 */
export function AnswerBlock({
  onBranch,
  actions,
  answered,
  content,
  live,
  onReferenceClick,
  references,
  truncated,
  usage,
  workspaceMedia,
}: {
  usage?: ReactNode;
  onBranch?: () => void;
  /** The copy/feedback row belongs under a finished answer, not under the
   *  prose a folded run wrote on its way to one. */
  actions?: boolean;
  /** A later turn exists, so a checkpoint card here is history: it folds. */
  answered?: boolean;
  content: string;
  /** Text still arriving: a cursor follows it and the next frame will be longer. */
  live?: boolean;
  /** Opens the memory card behind a `[alias]` chip in the answer. */
  onReferenceClick?: (reference: ComposerReference) => void;
  /** The aliases this answer cites. Without them the tokens stay plain text. */
  references?: ComposerReference[];
  truncated?: boolean;
  /** The Session workspace the answer's images and file links read. */
  workspaceMedia?: WorkspaceMedia;
}) {
  return (
    <div className="text">
      <CheckpointAnsweredProvider value={answered === true}>
        <Markdown onReferenceClick={onReferenceClick} references={references} workspaceMedia={workspaceMedia}>{content}</Markdown>
      </CheckpointAnsweredProvider>
      {truncated ? (
        <div className="workspace-empty">{TEXT.conversation.truncatedBody}</div>
      ) : null}
      {live ? <span className="spinner" /> : null}
      {actions === true && !live ? <AnswerTools content={content} onBranch={onBranch} usage={usage} /> : null}
    </div>
  );
}

/** What the tool cards need beyond the turn itself. Bundled because every one
 *  of them threads through unchanged. */
interface ToolContext {
  blockedReason?: SessionRunBlockedReason;
  client: ApiClient;
  deciding: ReadonlySet<string>;
  interactive: boolean;
  onDecide: (request: PermissionRequest, decision: PermissionDecision) => void;
  onOpenSubagent?: (id: string) => void;
  /** Hand one tool's input or result to the right panel. */
  onOpenTool?: (detail: ToolDetail) => void;
  permissions: PermissionEntry[];
  runId?: string;
  sessionId?: string;
}

function subagentStatusLabel(subagent: Subagent): string {
  const labels = TEXT.subagent.status;
  return labels[subagent.status];
}

function subagentStatusIcon(subagent: Subagent): ReactNode {
  if (subagent.status === "running") return <span aria-hidden="true" className="spinner" />;
  if (subagent.status === "failed" || subagent.status === "timed_out") return "!";
  if (subagent.status === "cancelled") return "·";
  return "✓";
}

/**
 * One delegated subagent, drawn like a tool call instead of as a member card.
 *
 * The line says only what the child was asked to do — no avatar, no specialist
 * name — because the person reading the transcript is following the work, not
 * a roster. Pressing it opens this child's own execution and output in the
 * right panel; the line itself stays where it was delegated from.
 */
function SubagentLine({ onOpen, subagent }: { onOpen?: (id: string) => void; subagent: Subagent }) {
  const description = subagentTask(subagent);
  const status = subagentStatusLabel(subagent);
  return (
    <button
      aria-label={`${TEXT.subagent.lineLabel} ${description} · ${status}`}
      className={`subagent-line is-${subagent.status}`}
      onClick={() => onOpen?.(subagent.id)}
      title={`${description} · ${status}`}
      type="button"
    >
      <span aria-hidden="true" className="subagent-line-icon">{subagentStatusIcon(subagent)}</span>
      <span className="subagent-line-title">
        <span className="subagent-line-label">{TEXT.subagent.lineLabel}</span>
        <span className="subagent-line-text">{description}</span>
      </span>
      <span className="subagent-line-status">{status}</span>
      <span aria-hidden="true" className="subagent-line-chev">›</span>
    </button>
  );
}

/**
 * The tools that only exist to manage children.
 *
 * Their work is now the subagent line and the panel behind it, so drawing the
 * call as well would say the same thing twice in the transcript. They are
 * hidden only when the turn actually holds a child snapshot: an older record
 * whose subagent events were pruned still has the tool call as its only
 * account of what happened.
 */
const DELEGATION_TOOL_PREFIX = "subagent_";

function isDelegationTool(name: string): boolean {
  return name === "task" || name.startsWith(DELEGATION_TOOL_PREFIX);
}

/**
 * One model invoke attempt: its reasoning, then its answer.
 *
 * A run can hold several — the model is re-invoked after a tool call — and
 * each keeps its own body, because collapsing them into one would silently
 * drop everything the model said before the tool ran.
 *
 * Tool calls are woven between the answer blocks at the index they were made
 * from: `after === -1` puts a call before the first answer, `after === i` puts
 * it after the i-th. That is what makes an agent loop read in order — the model
 * says something, calls a tool, is re-invoked and says something else — instead
 * of collecting every call in a heap at the end.
 *
 * This is the *inside* of a folded run: the one response the fold hands back to
 * the transcript (`detach`) is not drawn here, because that answer is the run's
 * visible result and belongs beside it rather than one click away.
 */
function TurnBlock({
  detach,
  live,
  media,
  tools,
  turn,
}: {
  /** The index of the response rendered outside the fold, if this turn owns it. */
  detach?: number;
  live: boolean;
  media?: WorkspaceMedia;
  tools: ToolContext;
  turn: Turn;
}) {
  const layers: ReactNode[] = [];
  const hasChildren = turn.subagents.length > 0;

  for (let index = -1; index < turn.responses.length; index += 1) {
    const response = index < 0 ? undefined : turn.responses[index];
    // A response that streamed no prose is skipped, but the calls recorded
    // against its slot are still emitted below.
    if (response && response.content.trim() !== "" && index !== detach) {
      layers.push(
        <div className="text" key={response.responseId ?? index}>
          {/* Anything inside the fold is history — the fold only opens behind
              the reader's click — so a checkpoint card here is answered by
              definition and draws folded from the start. */}
          <CheckpointAnsweredProvider value={true}>
            <Markdown workspaceMedia={media}>{response.content}</Markdown>
          </CheckpointAnsweredProvider>
          {response.truncated ? (
            <div className="workspace-empty">{TEXT.conversation.truncatedBody}</div>
          ) : null}
          {/* Keyed on the response, not on the turn. Testing "is this the turn's
              last response" put a cursor on all nine turns of a nine-turn run,
              because every turn has a last response of its own. `settled` is the
              server's own answer to "is this one still streaming". */}
          {live && !response.settled ? <span className="spinner" /> : null}
        </div>,
      );
    }
    // After the answer, not before it: `after` is set to `responses.length - 1`
    // when the call is announced, so it names the answer the model had just
    // finished producing when it reached for a tool.
    for (const tool of turn.tools.filter((candidate) =>
      candidate.after === index && !(hasChildren && isDelegationTool(candidate.trace.name)))) {
      layers.push(
        <ToolCard
          authorized={tools.permissions.some((entry) =>
            entry.request.state === "allowed" && entry.request.toolCallId === tool.trace.id)}
          blockedReason={tools.blockedReason}
          client={tools.client}
          key={`tool-${tool.id}`}
          onOpenTool={tools.onOpenTool}
          runId={tools.runId}
          sessionId={tools.sessionId}
          trace={tool.trace}
        />,
      );
    }
    // A delegated subagent sits where it was delegated, in the same weave as a
    // tool call: one line in the run's own history, not a card outside the fold.
    for (const entry of turn.subagents.filter((candidate) => candidate.after === index)) {
      layers.push(
        <SubagentLine
          key={`subagent-${entry.subagent.id}`}
          onOpen={tools.onOpenSubagent}
          subagent={entry.subagent}
        />,
      );
    }
  }

  // A turn is a bookkeeping unit, not a section of the transcript: the server
  // opens a new one for every re-invocation of the model, and the reader is
  // following one continuous piece of work. So the turn draws no wrapper and
  // no heading — its reasoning and its layers take their place directly in the
  // run's stream, in the order they happened.
  return (
    <>
      <ThinkingBlock live={live && turn.responses.length === 0} text={turn.thinking} truncated={turn.thinkingTruncated} />
      {layers}
    </>
  );
}

/** The outstanding authorization requests, on their own below the run they
 *  belong to.
 *
 * Never inside the folded line: a run waiting on an answer is waiting on the
 * person reading, and a question folded shut behind a summary is a run that
 * appears to have stopped for no reason. It is drawn whether the run is over or
 * still going, which also keeps it in one place instead of two. */
function PendingCards({ asked, context, requests, host }: {
  /** Each request's 1-based place in the turn, for the repeated-ask count. */
  asked: ReadonlyMap<string, number>;
  context: ToolContext;
  requests: PermissionRequest[];
  host?: HTMLDivElement | null;
}) {
  if (requests.length === 0) return null;
  const cards = (
    <>
      {requests.map((request) => (
        <PermissionCard
          busy={context.deciding.has(request.id)
            || context.deciding.has(`group:${permissionMatchingKey(request)}`)}
          count={asked.get(request.id)}
          interactive={context.interactive}
          key={request.id}
          onDecision={context.onDecide}
          request={request}
        />
      ))}
    </>
  );
  return context.interactive && host ? createPortal(cards, host) : cards;
}

/** The server's own wording for a cancellation nobody needs to read twice: it
 *  is the same sentence for every stopped run, and it arrives in the server's
 *  language, not the reader's. */
const GENERIC_CANCEL_REASONS = new Set(["Run cancelled", "Run cancelled before execution"]);

/** How a stopped run ends its turn: a hairline across the column with the word
 *  in the middle. Nothing failed, so the line carries no mark and no box — a
 *  run the reader stopped themselves is not an event to be flagged. */
export function StopDivider({ reason, word, onRetry, retryBlockedReason }: {
  reason?: string;
  word: string;
  /** Re-send the message this run started from. Offered for an interruption,
   *  which is a run the reader can pick up again; not for a cancellation they
   *  asked for. */
  onRetry?: () => void;
  retryBlockedReason?: string;
}) {
  return (
    <div className="message assistant is-divider">
      <div className="status-divider" title={reason}>
        <span>{word}</span>
      </div>
      {/* Below the line, not in it: the divider's whole shape is two hairlines
          meeting the word at the centre (#1844). */}
      {onRetry === undefined ? null : (
        <div className="status-divider-actions">
          <button
            className="status-divider-retry"
            disabled={retryBlockedReason !== undefined}
            onClick={onRetry}
            title={retryBlockedReason}
            type="button"
          >
            {TEXT.runFailure.retry}
          </button>
        </div>
      )}
    </div>
  );
}

/** Imported files are registered as artifacts when they arrive, so the notice
 *  offers no publish action for them; the server refuses to stamp them with a
 *  run that did not write them. */
const IMPORTED_FILE_ORIGINS: ReadonlySet<WorkspaceFileOrigin> = new Set([
  "mcp-download",
  "remote-compute",
  "upload",
]);

/**
 * The workspace a stopped run leaves on screen, with the reader's route into
 * 产物.
 *
 * A model declares artifacts at the end of its turn; a run stopped (or failed)
 * before that call leaves files in the workspace with nothing in the transcript
 * saying so. The terminal event carries the same workspace listing
 * `run.completed` does, and this notice lists it.
 *
 * The heading names the workspace, not this run's output: the listing is the
 * whole workspace (the aborted write is not always attributable), so it can
 * include uploads and files an earlier run published. Rows the server cannot
 * attribute to a run — imports — therefore carry no action, and publishing is
 * always explicit: declaring automatically would deliver intermediates the
 * model never meant to publish (`analysis.py`, a backup plan). Nothing reaches
 * 产物 until the reader presses one row.
 *
 * Every file in the event gets a row and its own action: the event is already
 * bounded at the workspace listing bound, the list scrolls, and a row the
 * reader cannot see is a file the reader cannot publish anywhere in the desktop.
 * The heading says "at least" once the listing reaches that bound, because the
 * scan stops there and the received count is then a floor, not the total.
 *
 * The bound duplicates the server's `MAX_WORKSPACE_SCAN_FILES`
 * (packages/workspace/src/workspace.ts): the desktop cannot import that package,
 * so the number is repeated here and a test reads the server source to fail when
 * either side moves alone.
 */
export const WORKSPACE_LISTING_BOUND = 500;

function StoppedRunFiles({
  failed,
  files,
  onPublishArtifact,
  runId,
}: {
  failed: boolean;
  files: WorkspaceFile[];
  onPublishArtifact?: (path: string, runId: string) => Promise<unknown>;
  runId?: string;
}) {
  const [outcome, setOutcome] = useState<ReadonlyMap<string, "failed" | "published" | "publishing">>(new Map());
  if (files.length === 0) return null;
  // Without a run id there is nothing to record the version under, and a
  // read-only transcript has no writer at all: the list stays information.
  const publishable = onPublishArtifact !== undefined && runId !== undefined;
  const settle = (path: string, next: "failed" | "published" | "publishing") => {
    setOutcome((current) => new Map(current).set(path, next));
  };
  const publish = (path: string) => {
    if (!publishable) return;
    settle(path, "publishing");
    void onPublishArtifact(path, runId).then(
      () => settle(path, "published"),
      () => settle(path, "failed"),
    );
  };
  const failure = [...outcome.values()].includes("failed");
  // The scan stops at this many files, so a listing that reaches it is a floor:
  // saying "the workspace has 500 files" would understate a larger workspace.
  const atLeast = files.length >= WORKSPACE_LISTING_BOUND;
  // Deliberately not the marked notice row: the reader stopped this run, so it
  // gets no warning mark — the divider already says it stopped, and this block
  // only answers "what is left and what can I do with it".
  return (
    <div className="stopped-files">
      <div className="status-strip">
        {failed ? TEXT.conversation.failedFiles(files.length, atLeast) : TEXT.conversation.cancelledFiles(files.length, atLeast)}
      </div>
      <ul className="stopped-file-list">
        {files.map((file) => {
          const status = outcome.get(file.path);
          const imported = file.provenance !== undefined && IMPORTED_FILE_ORIGINS.has(file.provenance.origin);
          return (
            <li className="stopped-file" key={file.path}>
              <span className="stopped-file-name" title={file.path}>{file.path}</span>
              <span className="stopped-file-size">{formatBytes(file.size)}</span>
              {imported ? (
                <span className="stopped-file-published">{TEXT.conversation.importedFile}</span>
              ) : !publishable ? null : status === "published" ? (
                <span className="stopped-file-published">{TEXT.conversation.artifactPublished}</span>
              ) : (
                <button
                  aria-label={TEXT.conversation.publishArtifactNamed(file.path)}
                  className="stopped-file-publish"
                  disabled={status === "publishing"}
                  onClick={() => publish(file.path)}
                  type="button"
                >
                  {status === "publishing" ? TEXT.conversation.publishingArtifact
                    : status === "failed" ? TEXT.conversation.publishArtifactRetry
                      : TEXT.conversation.publishArtifact}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {failure ? <div className="stopped-file-error" role="alert">{TEXT.conversation.publishArtifactFailed}</div> : null}
    </div>
  );
}

/** The settings panes a failure or an unknown-event notice can open. */
type SettingsTarget = RunFailureSettings | "about";

/** Events this desktop build could not interpret, said in a way the reader can
 *  act on: update first, report if the update did not help, and keep the raw
 *  event types behind the same evidence disclosure the failure card uses. */
function UnknownEventsCard({
  onAboutUpdateCheck,
  onOpenSettings,
  run,
}: {
  onAboutUpdateCheck?: () => void;
  onOpenSettings?: (group: SettingsTarget) => void;
  run: RunStreamState;
}) {
  if (run.unknownEvents <= 0) return null;
  const kinds = run.unknownEventKinds ?? [];
  const listed = kinds.reduce((sum, kind) => sum + kind.count, 0);
  const otherCount = Math.max(0, run.unknownEvents - listed);
  const kindCount = otherCount > 0 ? undefined : kinds.length;
  const summary = TEXT.conversation.unknownEventsSummary(run.unknownEvents, kindCount);
  const eventTypeLabel = (type: string) => type || TEXT.conversation.unknownEventsUnnamed;
  const sequencesFor = (kind: (typeof kinds)[number]) => [
    kind.firstSequence === undefined ? undefined : TEXT.conversation.unknownEventsFirstSeen(kind.firstSequence),
    kind.lastSequence !== undefined && kind.lastSequence !== kind.firstSequence
      ? TEXT.conversation.unknownEventsLastSeen(kind.lastSequence) : undefined,
  ].filter((part): part is string => part !== undefined).join(" · ");
  const report = () => {
    const detail = [
      `unknownEvents: ${run.unknownEvents}`,
      ...(run.runId === undefined ? [] : [`runId: ${run.runId}`]),
      ...kinds.map((kind) => {
        const sequences = sequencesFor(kind);
        return `- ${eventTypeLabel(kind.type)} × ${kind.count}${sequences ? ` (${sequences})` : ""}`;
      }),
      ...(otherCount > 0 ? [`- ${TEXT.conversation.unknownEventsOtherEvents(otherCount)}`] : []),
    ].join("\n");
    openFeedback({
      kind: "bug",
      title: TEXT.conversation.unknownEventsFeedbackTitle,
      body: `${summary}\n\n${TEXT.conversation.unknownEventsFeedbackBody}`,
      diagnostics: detail,
    });
  };
  return (
    <div className="message assistant run-failure-row unknown-events-row">
      <section className="run-failure unknown-events-card">
        <div className="run-failure-heading">
          <svg aria-hidden="true" className="run-failure-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 7.5v5m0 4h.01" />
          </svg>
          <h3><span role="status">{summary}</span></h3>
        </div>
        <p className="run-failure-summary">{TEXT.conversation.unknownEventsGuidance}</p>
        {kinds.length === 0 && otherCount === 0 ? null : (
          <details className="run-failure-details">
            <summary>{TEXT.conversation.unknownEventsDetails}</summary>
            <div className="run-failure-diagnostics">
              <ul className="unknown-events-list">
                {kinds.map((kind) => (
                  <li key={kind.type || "(unnamed)"}>
                    <code>{eventTypeLabel(kind.type)}</code>
                    <span className="unknown-events-count">× {kind.count}</span>
                    {sequencesFor(kind) ? <span className="unknown-events-sequence">{sequencesFor(kind)}</span> : null}
                  </li>
                ))}
                {otherCount > 0 ? <li>{TEXT.conversation.unknownEventsOtherEvents(otherCount)}</li> : null}
              </ul>
            </div>
          </details>
        )}
        <div className="run-failure-actions">
          {onOpenSettings === undefined && onAboutUpdateCheck === undefined ? null : (
            <button
              className="unknown-events-action"
              onClick={() => {
                if (onAboutUpdateCheck !== undefined) onAboutUpdateCheck();
                else onOpenSettings?.("about");
              }}
              type="button"
            >
              {TEXT.conversation.unknownEventsCheckUpdate}
            </button>
          )}
          <button className="unknown-events-action" onClick={report} type="button">
            {TEXT.conversation.unknownEventsFeedback}
          </button>
        </div>
      </section>
    </div>
  );
}

/** The status band under a finished turn. It only appears when it has
 *  something to say, so a clean run leaves no residue.
 *
 *  Two shapes live here, because two different things are being said: a run
 *  that stopped without failing gets the divider (cancelled, interrupted), and
 *  anything that went wrong or is worth investigating — an error, dropped
 *  events, a stream that ended without saying — keeps the marked notice row.
 *
 *  `aboveFiles` is drawn between that word and the stopped run's workspace
 *  listing: the files the run wrote are named first, and the whole workspace —
 *  the fallback for a write no record attributes — follows. */
function RunStatusLine({
  aboveFiles,
  onAboutUpdateCheck,
  onPublishArtifact,
  onOpenSettings,
  onRetry,
  retryBlockedReason,
  run,
}: {
  aboveFiles?: ReactNode;
  /** Open About and start its update check in one step for the unknown-event notice. */
  onAboutUpdateCheck?: () => void;
  onPublishArtifact?: (path: string, runId: string) => Promise<unknown>;
  /** Re-send the message this run started from, when the failure is one a
   *  second send can clear (#1844). */
  onRetry?: () => void;
  retryBlockedReason?: string;
  /** Open the settings pane the failure's own sentence names, or About's
   *  update check for the unknown-event notice. */
  onOpenSettings?: (group: SettingsTarget) => void;
  run: RunStreamState;
}) {
  const lines: ReactNode[] = [];
  if (run.droppedEvents > 0) lines.push(<div className="status-strip" key="dropped">{TEXT.conversation.droppedEvents(run.droppedEvents)}</div>);
  let stop: { reason?: string; word: string } | undefined;
  if (!run.error && run.status === "cancelled") {
    const reason = run.cancelledReason !== undefined && !GENERIC_CANCEL_REASONS.has(run.cancelledReason)
      ? run.cancelledReason
      : undefined;
    stop = { reason, word: TEXT.conversation.cancelled };
  } else if (!run.error && run.status === "interrupted") {
    stop = { word: TEXT.conversation.interrupted };
  } else if (!run.error && run.terminal && run.status === undefined) {
    lines.push(<div className="status-strip" key="ended">{TEXT.conversation.streamEnded}</div>);
  }
  return (
    <>
      {run.error && run.error.code !== "SESSION_MODEL_UNAVAILABLE" && (
        <RunFailureCard
          code={run.error.code}
          message={run.error.message}
          onOpenSettings={onOpenSettings}
          onRetry={isRetryableRunFailure(run.error.code) ? onRetry : undefined}
          retryBlockedReason={retryBlockedReason}
          timeout={run.error.timeout}
        />
      )}
      <UnknownEventsCard onAboutUpdateCheck={onAboutUpdateCheck} onOpenSettings={onOpenSettings} run={run} />
      {/* What ended this run, when an unanswered authorization did (#1765).
          Rendered only for a terminal run: the field is written at the terminal
          transition, and a live run that still carries one would be a record
          from an earlier attempt — showing it above a turn that later finished
          would claim an ending that did not happen. */}
      {run.endedOn === undefined || !isTerminalRunStatus(run.status) ? null : (
        <div className="status-strip" key="ended-on">{endedOnLabel(run.endedOn)}</div>
      )}
      {stop === undefined ? null : (
        <StopDivider
          onRetry={run.status === "interrupted" ? onRetry : undefined}
          reason={stop.reason}
          retryBlockedReason={retryBlockedReason}
          word={stop.word}
        />
      )}
      {aboveFiles}
      <StoppedRunFiles
        failed={run.error !== undefined || run.status === "failed"}
        files={run.terminalFiles ?? []}
        onPublishArtifact={onPublishArtifact}
        runId={run.runId}
      />
      {run.error?.code === "SESSION_MODEL_UNAVAILABLE" && (
        <div className="message assistant is-notice">
          <div aria-hidden="true" className="avatar-mini">!</div>
          <div className="body">
            <div className="status-strip">{TEXT.errors.modelUnavailable}</div>
          </div>
        </div>
      )}
      {lines.length === 0 ? null : (
        <div className="message assistant is-notice">
          <div aria-hidden="true" className="avatar-mini">
            !
          </div>
          <div className="body">{lines}</div>
        </div>
      )}
    </>
  );
}

/** The duration of a terminal run that has no fold line to carry it.
 *
 *  `用时` is produced by the fold's summary, so a run that never produced
 *  anything foldable — a failure before the model answered, a stop before the
 *  first turn — used to end with no time on it at all (#1304), even though
 *  `startedAt`/`finishedAt` are both in the run state. Drawn only where the
 *  fold is absent, so a folded run still prints the span exactly once. Runs
 *  with an answer place this above it; runs without one keep their status row. */
function terminalSpan(status: SessionRunStatus | undefined, ms: number): string {
  // A run that completed its answer names the outcome first, as the design
  // does; the other outcomes keep the plain elapsed figure (#2391).
  return status === "completed" ? TEXT.conversation.completedIn(ms) : TEXT.conversation.elapsed(ms);
}

function RunDuration({ run }: { run: RunStreamState }) {
  if (!run.terminal || run.startedAt === undefined || run.finishedAt === undefined) return null;
  return <div className="run-duration">{terminalSpan(run.status, run.finishedAt - run.startedAt)}</div>;
}

/** The status words the folded line falls back on when a run has no measured
 *  span — a record written before the times existed. Read from `TEXT` when
 *  asked rather than captured, so a language switch reaches the fold too. */
function statusLabel(status: SessionRunStatus): string {
  const text = TEXT.conversation;
  switch (status) {
    case "blocked": return text.blocked;
    case "cancelled": return text.cancelled;
    case "completed": return text.completed;
    case "failed": return text.failed;
    case "interrupted": return text.interrupted;
    case "queued": return text.queued;
    case "running": return text.running;
  }
}

/** The question the run was waiting on when it ended (#1765).
 *
 *  The failure sentence says a timeout was reached; this says what was never
 *  answered — the action, the resource, and the wait limit the run had. Without
 *  it the reader knows the turn died on a permission wait but not which one,
 *  and the card is the only other place the question survives. */
function endedOnLabel(ended: SessionRunEndedOn): string {
  const wait = ended.waitTimeoutMs === undefined
    ? undefined
    : ended.waitTimeoutMs === 0 ? TEXT.permission.waitUnlimited : TEXT.permission.waitLimited(waitSeconds(ended.waitTimeoutMs));
  const head = ended.outcome === "expired"
    ? TEXT.conversation.endedOnExpired
    : TEXT.conversation.endedOnCancelled;
  return [head(ended.action, ended.resource), wait].filter((part) => part !== undefined).join(" ");
}

/** The specific wait a blocked run is in, when the record names one. Returns
 *  undefined for records written before the reason was persisted, so those
 *  keep the generic status word rather than inventing a cause. */
function blockedReasonLabel(reason: SessionRunBlockedReason | undefined): string | undefined {
  if (reason === undefined) return undefined;
  return reason.kind === "permission"
    ? TEXT.conversation.blockedPermission
    : TEXT.conversation.blockedConfiguration;
}

/** Where a run's visible answer came from, so the fold can hand exactly that
 *  one response over instead of drawing it twice. */
interface ShownAnswer {
  content: string;
  response: number;
  settled: boolean;
  truncated: boolean;
  turn: number;
}

/**
 * The answer a run leaves on screen.
 *
 * The last response that produced any prose, anywhere in the run: the model may
 * have been re-invoked a dozen times, and it is the last thing it said that the
 * user is waiting for. While the run is still going this is the sentence being
 * written right now, which is why it stays outside the fold and grows in place.
 */
function shownAnswer(run: RunStreamState): ShownAnswer | undefined {
  for (let turnIndex = run.turns.length - 1; turnIndex >= 0; turnIndex -= 1) {
    const turn = run.turns[turnIndex]!;
    for (let index = turn.responses.length - 1; index >= 0; index -= 1) {
      const response = turn.responses[index]!;
      if (response.content.trim() === "") continue;
      return {
        content: response.content,
        response: index,
        settled: response.settled,
        truncated: response.truncated,
        turn: turn.turn,
      };
    }
  }
  return undefined;
}

/** Whether anything would actually be hidden by folding this run: reasoning,
 *  tool calls, or prose that is not the answer itself. A plain question and
 *  answer has none of the three and gets no fold line. */
function hasMiddleContent(run: RunStreamState, answer: ShownAnswer | undefined): boolean {
  return run.turns.some((turn) =>
    turn.thinking.trim() !== ""
    || turn.subagents.length > 0
    || turn.tools.length > 0
    || turn.responses.some((response, index) =>
      response.content.trim() !== ""
      && !(answer !== undefined && answer.turn === turn.turn && answer.response === index)));
}

/**
 * What the run is doing at this instant, read off the events already in hand:
 * the newest child or tool the stream has not reported finished. A real long
 * run spends its minutes inside one of these, so naming it is what tells the
 * reader the wait has a shape — the folded line otherwise says the same
 * sentence for all 77 of them.
 *
 * The newest recorded position wins: tools and subagents each remember the
 * response index they followed, which is the only ordering the run state keeps.
 * A child is preferred to a call that followed the same response, because the
 * delegation is the activity the transcript is watching.
 */
function runningActivity(run: RunStreamState): string | undefined {
  for (let turnIndex = run.turns.length - 1; turnIndex >= 0; turnIndex -= 1) {
    const turn = run.turns[turnIndex]!;
    let latest: { after: number; label: string } | undefined;
    for (const tool of turn.tools) {
      if (tool.trace.status !== "running") continue;
      if (latest === undefined || tool.after >= latest.after) {
        latest = { after: tool.after, label: TEXT.conversation.workingTool(tool.trace.name) };
      }
    }
    for (const entry of turn.subagents) {
      if (entry.subagent.status !== "running") continue;
      const task = subagentTask(entry.subagent);
      if (task === "") continue;
      if (latest === undefined || entry.after >= latest.after) {
        latest = { after: entry.after, label: TEXT.conversation.workingSubagent(task) };
      }
    }
    if (latest !== undefined) return latest.label;
  }
  return undefined;
}

/** The newest plan step the model marked in progress, if any. It is real
 *  backend state (`plan.updated`), not an inferred stage. */
function planActivity(run: RunStreamState): string | undefined {
  // Defensive as well as the reducer's filter: a cached or older state must
  // never attribute a subagent's step to the lead run.
  if (run.plan?.agentId !== LEAD_AGENT_ID) return undefined;
  const step = run.plan.items.find((item) => item.status === "in_progress")?.step.trim();
  return step ? TEXT.conversation.workingPlan(step) : undefined;
}

/** The server's newest model turn (`agent.phase`). This is the fallback that
 *  keeps a long model-only stretch moving: without it the line repeats one
 *  sentence for the entire run (#1630). */
function turnActivity(run: RunStreamState): string | undefined {
  return run.phaseTurn === undefined ? undefined : TEXT.conversation.turnStage(run.phaseTurn);
}

/** Whether any delegated child is still running. A child pauses the parent
 *  idle deadline (`beginExternalWait`) and a reopen cannot see its substream
 *  progress, so the parent budget is not a valid quiet/overdue bound then. An
 *  ordinary tool does not pause that deadline and keeps the note. */
function hasRunningSubagent(run: RunStreamState): boolean {
  return run.turns.some((turn) =>
    turn.subagents.some((entry) => entry.subagent.status === "running"));
}

/** Whether an ordinary tool is still marked running. */
function hasRunningTool(run: RunStreamState): boolean {
  return run.turns.some((turn) =>
    turn.tools.some((tool) => tool.trace.status === "running"));
}

/** The one line that stands in for everything a run did. `working` marks the
 *  lines whose icon is a turning ring rather than a still glyph: a live run
 *  that is thinking, not one that is waiting. `elapsed` is the live clock,
 *  drawn apart from the title so a long stage name can be cut short while the
 *  time stays readable. `now` is passed in rather than read here so the line is
 *  a pure function of the run and the clock. */
function foldLabel(
  run: RunStreamState,
  now: number,
): { elapsed?: string; icon: string; title: string; working: boolean } {
  if (!run.terminal) {
    // Waiting and thinking are different things to the person watching: one
    // means the run is working, the other means it is waiting on them. A
    // waiting run has no progress to measure — the clock would count the row,
    // not the model.
    const waiting = run.status === "queued"
      ? statusLabel(run.status)
      : run.status === "blocked"
        ? blockedReasonLabel(run.blockedReason) ?? statusLabel(run.status)
        : undefined;
    if (waiting !== undefined) return { icon: "💭", title: waiting, working: false };
    // Precedence is what the person is actually waiting on: a running tool,
    // then a delegated child, then the model's own plan step, then the turn.
    // The turn rides along on the first three so a tool-using stretch still
    // shows that the run advanced between model calls.
    const activity = runningActivity(run) ?? planActivity(run);
    const turn = turnActivity(run);
    return {
      elapsed: run.startedAt === undefined
        ? undefined
        : TEXT.conversation.elapsedNow(Math.max(0, now - run.startedAt)),
      icon: "💭",
      title: activity === undefined
        ? turn ?? TEXT.conversation.thinkingNow
        : turn === undefined ? activity : `${activity} · ${turn}`,
      working: true,
    };
  }
  if (run.startedAt !== undefined && run.finishedAt !== undefined) {
    return { icon: "⏱", title: terminalSpan(run.status, run.finishedAt - run.startedAt), working: false };
  }
  return {
    icon: "💭",
    title: (run.status === undefined ? undefined : statusLabel(run.status))
      ?? TEXT.conversation.thinking,
    working: false,
  };
}

/** Re-render once a second while a run is live, for the clock on its line. A
 *  finished run's span never changes, so it freezes there and costs nothing. */
function useRunClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

/**
 * The folded line's own contents, split out from the run so the once-a-second
 * clock re-renders this sentence instead of every Markdown body under it. The
 * title carries its full text as a tooltip: a narrow column truncates a stage
 * name, and the time beside it has to stay readable either way.
 */

function RunFoldSummary({ run }: { run: RunStreamState }) {
  const label = foldLabel(run, useRunClock(!run.terminal));
  return (
    <>
      {/* The sentence starts the line, at the column's left edge, where the
          name above it and the composer below it start. The ring that turns
          while the model works follows the words rather than leading them: a
          leading ring would push the sentence in by its own width, which is
          what made the line look indented against everything else. */}
      <span className="collapse-title" title={label.title}>{label.title}</span>
      {label.elapsed === undefined
        ? null
        : <span className="collapse-elapsed">{label.elapsed}</span>}
      <span className="collapse-icon">
        {label.working
          ? <span aria-hidden="true" className="spinner run-spinner" />
          : label.icon}
      </span>
      <span className="collapse-meta" {...collapseHint()} />
      <span aria-hidden="true" className="collapse-chev"><svg fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" viewBox="0 0 14 14" width="14"><path d="m5 3 4 4-4 4" /></svg></span>
    </>
  );
}

/** How long the transcript waits without a progress event before saying so.
 *  Short turns never see this; a run that has gone quiet for half a minute is
 *  the first moment "slow" deserves a different sentence from "working". */
const PROGRESS_STALL_HINT_MS = 30_000;

/**
 * The elapsed-vs-expected line under a live run (#1630).
 *
 * Two real facts, and nothing else: how long since the last event the server
 * actually reported, and how much of the run's own idle bound is left. The
 * bound comes from `run.started` (`idleTimeoutMs`), so an overdue line says the
 * server *may* have stopped the turn — it never claims a timeout that has not
 * been reported. A record with no bound (or `0`, the server's "disabled" value)
 * shows only the progress age, never invented budget wording.
 *
 * It draws nothing while the run is queued, blocked, or terminal: in the first
 * two the wait is expected and about something else, and in the last the
 * status line already tells the story.
 */
function RunProgressNote({ run }: { run: RunStreamState }) {
  const now = useRunClock(!run.terminal);
  if (
    run.terminal
    || isTerminalRunStatus(run.status)
    || run.status !== "running"
    || run.lastProgressAt === undefined
  ) return null;
  // The parent idle deadline is paused for a child run and for external/runner
  // waits (`beginExternalWait`). A reopen also replays only the main run
  // stream, so a still-working child's substream progress is invisible here.
  // Showing the parent budget during a delegation would call a healthy long
  // child overdue; the stage line stays, and the child's own timeout notice
  // reports a hung child. A running tool does not pause that deadline, but its
  // substream is also absent from the replay: until a genuinely live frame
  // arrives, the only evidence is an old `tool.started`, which cannot prove the
  // tool is silent. Suppress the note until then; a silent tool after a stale
  // reopen has no pre-warning, and the server timeout notice covers it.
  if (hasRunningSubagent(run)) return null;
  // The server pauses the same deadline for waits the rest of the transcript
  // cannot see (runner, MCP readiness, configuration, token renewal, internal
  // maintenance). Its `run.idle_deadline` frame says so, and a paused budget
  // must never be shown as overdue.
  if (run.idleDeadlinePaused === true) return null;
  // An approval wait pauses the same deadline and leaves the status `running`;
  // the card is the whole state until the user answers. Calling that quiet
  // stretch overdue would contradict a card that is still actionable.
  if (pendingPermissions(run.permissions).length > 0) return null;
  if (hasRunningTool(run) && run.lastProgressWasLive !== true) return null;
  const since = Math.max(0, now - run.lastProgressAt);
  const budget = run.idleTimeoutMs !== undefined && run.idleTimeoutMs > 0
    ? run.idleTimeoutMs
    : undefined;
  if (budget === undefined ? since < PROGRESS_STALL_HINT_MS : since < Math.min(PROGRESS_STALL_HINT_MS, budget)) {
    return null;
  }
  let announcement: string;
  let overdue = false;
  let text: string;
  if (budget === undefined) {
    announcement = TEXT.conversation.progressSlowAnnouncement;
    text = TEXT.conversation.progressWaitingNoBudget(since);
  } else if (since >= budget) {
    overdue = true;
    announcement = TEXT.conversation.progressOverdueAnnouncement;
    text = TEXT.conversation.progressOverdue(since, budget);
  } else {
    announcement = TEXT.conversation.progressSlowAnnouncement;
    text = TEXT.conversation.progressWaiting(since, budget - since, budget);
  }
  return (
    <div
      className={`status-strip run-progress-note${overdue ? " is-stalled" : ""}`}
      data-overdue={overdue ? "true" : undefined}
      role="status"
    >
      {/* The visible sentence ticks every second, but a screen reader should
          hear only the state change. aria-hidden keeps the changing seconds out
          of the live region; the sr-only sentence changes only on the slow →
          overdue transition. */}
      <span className="run-progress-visible" aria-hidden="true">{text}</span>
      <span className="sr-only run-progress-announcement">{announcement}</span>
    </div>
  );
}

/**
 * The reconstructed run, rendered in place of the persisted assistant message.
 *
 * Everything the run did between the question and its answer — the reasoning,
 * the tool calls, the prose the model produced on the way — is folded into a
 * single line: "正在运行 execute  已用 12 分 3 秒" while it works, "用时 12 分 3
 * 秒" once it is done. Only the answer stays out, which is the point of the
 * shape: a hundred-turn run costs one line of transcript instead of a hundred.
 * The live line keeps counting and names the step it is on, because an
 * unchanging sentence is what makes a long run look stuck (#1315).
 *
 * `finalContent` is the run's persisted completion payload. It replaces the
 * visible streamed prose at completion, including when only some deltas
 * survived; the response's place in the fold stays the same.
 *
 * The in-flight set of decisions lives here rather than in the run state: it is
 * about this window's clicks, not about what the run did, and it must not
 * survive a re-render of the run.
 *
 * Memoised: the shell re-renders for state that has nothing to do with the
 * transcript (opening the artifact dialog is one), and re-rendering every
 * answer then re-parses every Markdown body of the session — seconds of main
 * thread for a long one. The callbacks this receives are stable for the same
 * reason.
 */
export const AssistantTurns = memo(function AssistantTurns({
  usage,
  artifacts,
  onBranch,
  onRetry,
  retryBlockedReason,
  onOpenSettings,
  onAboutUpdateCheck,
  answered,
  client,
  onDecide,
  onOpenArtifactPanel,
  onOpenSubagent,
  onOpenTool,
  onOpenWorkspaceFile,
  onOpenWorkspaceFileDiff,
  onPreviewArtifact,
  onPublishArtifact,
  onReferenceClick,
  references,
  run,
  sessionId,
  files,
  workspaceMedia,
  permissionHost,
}: {
  usage?: ReactNode;
  onBranch?: () => void;
  /** A later turn exists in the transcript, so this run's checkpoint cards
   *  fold. The conversation is the only place that knows this. */
  answered?: boolean;
  client: ApiClient;
  onDecide: (request: PermissionRequest, decision: PermissionDecision) => Promise<void>;
  /** Open one child's execution in the right panel. Absent where there is no
   *  such panel — the line still shows the task, it just is not a door. */
  onOpenSubagent?: (id: string) => void;
  /** Open one tool's input or result in the right panel. */
  onOpenTool?: (detail: ToolDetail) => void;
  /** Opens the memory card behind a `[alias]` chip in the answer. */
  onReferenceClick?: (reference: ComposerReference) => void;
  /** The aliases the persisted answer cites. The replayed run carries its own
   *  (from `run.completed`); this is the stored message's copy, which is what
   *  survives a record whose completion event was pruned. */
  references?: ComposerReference[];
  /** The Session workspace the answers' images and file links read, and the
   *  panel they open in. Absent in a transcript with no workspace. */
  workspaceMedia?: WorkspaceMedia;
  /** The artifacts this turn wrote, already selected per run (#1252). The
   *  strip is only drawn once the run is terminal; declared artifacts also
   *  suppress the fallback file list on a cleanly completed turn (#2951). */
  artifacts?: TurnArtifacts;
  /** The files this turn wrote that its artifact cards do not show, already
   *  selected per run (#1797). The fallback list is only drawn once the run is
   *  terminal and either the run did not complete cleanly or the turn declared
   *  no artifacts (#2951). */
  files?: readonly TurnFile[];
  /** Open one of those files in the right panel, where the workspace's files
   *  are read. Absent where the transcript is read-only. */
  onOpenWorkspaceFile?: (path: string) => void;
  /** Open what the run did to one of those files, as a line comparison. */
  onOpenWorkspaceFileDiff?: (runId: string, path: string) => void;
  /** Show one artifact in the right panel, at the version its card names. */
  onPreviewArtifact?: (row: TurnArtifact) => void;
  /** Publish one file a stopped run left behind. Absent where the transcript is
   *  read-only: the notice still lists the files, it just has no writer. */
  onPublishArtifact?: (path: string, runId: string) => Promise<unknown>;
  /** Open the right panel's artifact group — the strip's route to the rest. */
  onOpenArtifactPanel?: () => void;
  /** Re-send the message this run started from. Absent where the transcript
   *  has no message to re-send or the run cannot be retried (#1844). */
  onRetry?: () => void;
  /** Why retrying is not possible right now; the control carries it. */
  retryBlockedReason?: string;
  /** Open the settings pane a failure's own sentence points at. Absent where
   *  there is no settings dialog to open, so the sentence stays information. */
  onOpenSettings?: (group: SettingsTarget) => void;
  /** Open About and start its update check for the unknown-event notice. */
  onAboutUpdateCheck?: () => void;
  run: RunStreamState;
  sessionId?: string;
  permissionHost?: HTMLDivElement | null;
}) {
  const [deciding, setDeciding] = useState<ReadonlySet<string>>(() => new Set());
  // The stored message is the copy that outlives a pruned event log, so it
  // wins when present; a replayed run's own completion event carries the same
  // list and covers a transcript whose message has not reloaded yet.
  const citations = references ?? run.references;
  const answer = shownAnswer(run);
  const finalBody = run.finalContent?.trim() ? run.finalContent : undefined;
  // With no streamed response there is no slot to detach from the fold.
  const showFinal = finalBody !== undefined && answer === undefined;
  const live = !run.terminal;
  // The turn's files are a fallback shown once it has ended: a cleanly
  // completed turn that already declared artifacts shows only its artifact
  // cards (#2951). Completed turns with no declared artifacts and every
  // non-clean terminal run — failed, cancelled, interrupted, status-less, or
  // completed with an error — keep the list. It is passed to the status line
  // because a stopped run names its files between the word that says it
  // stopped and the listing of the whole workspace.
  const declaredArtifacts = artifacts !== undefined && artifacts.visible.length + artifacts.hidden > 0;
  const cleanlyCompleted = run.status === "completed" && run.error === undefined;
  const written = run.terminal && (!cleanlyCompleted || !declaredArtifacts)
    ? (
        <TurnFilesCard
          files={files}
          onOpenFile={onOpenWorkspaceFileDiff !== undefined
            ? (file) => onOpenWorkspaceFileDiff(file.runId, file.path)
            : onOpenWorkspaceFile === undefined ? undefined : (file) => onOpenWorkspaceFile(file.path)}
        />
      )
    : undefined;
  // While a run is going, its line is the whole entry: nothing is drawn under
  // it until the run has ended, so a stage reply neither streams there nor is
  // pulled back later. Once the run is over, only its last reply stands under
  // the line; every earlier reply stays inside the fold with the rest of the
  // run. The exception is a completion payload that arrives without a streamed
  // body — the run has already ended when it exists, and it is the answer.
  // The persisted completion message (`run.completed` -> `event.message.content`)
  // is stored uncapped via `store.appendMessage`, so `finalBody` is never
  // truncated even when an in-flight `model.delta`/`model.snapshot` frame was.
  const shown = live ? undefined
    : answer !== undefined && finalBody !== undefined
      ? { ...answer, content: finalBody, truncated: false }
      : answer;
  const decide = (request: PermissionRequest, decision: PermissionDecision) => {
    // An `allow_matching` answer decides every pending sibling, and it does so
    // server-side — recording the group key locks those cards in the same tick
    // rather than after their resolutions arrive.
    const keys = decision === "allow_matching"
      ? [request.id, `group:${permissionMatchingKey(request)}`]
      : [request.id];
    setDeciding((current) => new Set([...current, ...keys]));
    void onDecide(request, decision).finally(() => {
      setDeciding((current) => {
        const next = new Set(current);
        for (const key of keys) next.delete(key);
        return next;
      });
    });
  };
  const tools: ToolContext = {
    blockedReason: run.blockedReason,
    client,
    deciding,
    interactive: live,
    onDecide: decide,
    onOpenSubagent,
    onOpenTool,
    permissions: run.permissions,
    runId: run.runId,
    sessionId,
  };
  const pending = visiblePermissions(run.permissions);
  // The turn's own order, so a repeated ask can say it is the second one, and the
  // refusals already made, kept as one line instead of cards that vanish as soon
  // as they are answered. Both derivations are tested beside the filters they
  // belong to (`run-stream/permission.ts`), so this view has no second copy.
  const asked = permissionAskIndex(run.permissions);
  const refused = refusedPermissions(run.permissions);
  // A continuation that actually happened is one visible line, deliberately
  // outside the fold: folding it with the tools would hide both the extra cost
  // and the fact that the first turn produced no result (#1583).
  const continued = run.continuedTurns !== undefined && run.continuedTurns > 0
    ? <div className="status-strip continuation-note" role="status">{TEXT.conversation.autoContinued}</div>
    : null;
  // The one continuation also stopped on a preamble. It is a second, distinct
  // fact after the continuation line: the run was re-invoked but still produced
  // no result, so the reader must not read the first notice as success.
  const stalled = run.continuationStalled === true
    ? <div className="status-strip continuation-note is-stalled" role="status">{TEXT.conversation.autoContinuedStalled}</div>
    : null;
  // A run still going always shows its line, even before it has thought
  // anything: that line is what says the run exists.
  const fold = live || hasMiddleContent(run, shown);
  // Nothing happened and nothing is going to: a run that failed or was
  // interrupted before producing anything is its status line, and an empty fold
  // above it would be furniture. A turn whose response streamed no prose at all
  // — the failure case — leaves the same emptiness behind a body that would
  // otherwise carry a model name and nothing else, under a second avatar.
  if (!fold && shown === undefined && !showFinal) {
    return (
      <>
        {continued}
        {stalled}
        <RunStatusLine aboveFiles={written} onAboutUpdateCheck={onAboutUpdateCheck} onOpenSettings={onOpenSettings} onPublishArtifact={onPublishArtifact} onRetry={onRetry} retryBlockedReason={retryBlockedReason} run={run} />
        <RunDuration run={run} />
        {!live && usage ? <div className="answer-tools">{usage}</div> : null}
        {run.terminal ? (
          <TurnArtifactStrip
            artifacts={artifacts}
            onPreviewArtifact={onPreviewArtifact}
            onOpenArtifactPanel={onOpenArtifactPanel}
          />
        ) : null}
        <AutoAuthorizedStrip entries={run.autoAuthorizedActions} />
        <PendingCards asked={asked} context={tools} host={permissionHost} requests={pending} />
        <RefusedPermissionRow requests={refused} />
      </>
    );
  }
  return (
    <>
      <div className="message assistant">
        <div className="assistant-head">
          <AssistantAvatar />
          <div className="role">
            <span>{TEXT.appName}</span>
          </div>
        </div>
        <div className="body">
          {fold ? (
            <details
              className="msg-collapse run-fold"
              data-progress-at={run.lastProgressAt}
              data-progress-live={run.lastProgressWasLive === true ? "true" : undefined}
            >
              <summary>
                <RunFoldSummary run={run} />
              </summary>
              <div className="collapse-body">
                {run.turns.map((turn) => (
                  <TurnBlock
                    detach={shown !== undefined && shown.turn === turn.turn ? shown.response : undefined}
                    key={turn.turn}
                    live={live}
                    media={workspaceMedia}
                    tools={tools}
                    turn={turn}
                  />
                ))}
              </div>
            </details>
          ) : <RunDuration run={run} />}
          <RunProgressNote run={run} />
          {continued}
          {stalled}
          {shown === undefined ? null : (
            <AnswerBlock
              actions={!live}
              answered={answered}
              content={shown.content}
              onBranch={onBranch}
              live={live && !shown.settled}
              onReferenceClick={onReferenceClick}
              references={citations}
              truncated={shown.truncated}
              usage={usage}
              workspaceMedia={workspaceMedia}
            />
          )}
          {showFinal ? (
            <AnswerBlock
              actions
              answered={answered}
              content={finalBody}
              usage={usage}
              onBranch={onBranch}
              onReferenceClick={onReferenceClick}
              references={citations}
              workspaceMedia={workspaceMedia}
            />
          ) : null}
          {/* The approval mode approved these without a card; egress keeps its
              per-execution line and Auto decisions share one summary. */}
          <AutoAuthorizedStrip entries={run.autoAuthorizedActions} />
        </div>
      </div>
      <RunStatusLine aboveFiles={written} onAboutUpdateCheck={onAboutUpdateCheck} onOpenSettings={onOpenSettings} onPublishArtifact={onPublishArtifact} onRetry={onRetry} retryBlockedReason={retryBlockedReason} run={run} />
      {!live && shown === undefined && !showFinal && usage ? <div className="answer-tools">{usage}</div> : null}
      {run.terminal ? (
        <TurnArtifactStrip
          artifacts={artifacts}
          onPreviewArtifact={onPreviewArtifact}
          onOpenArtifactPanel={onOpenArtifactPanel}
        />
      ) : null}
      <PendingCards asked={asked} context={tools} host={permissionHost} requests={pending} />
      <RefusedPermissionRow requests={refused} />
    </>
  );
});
