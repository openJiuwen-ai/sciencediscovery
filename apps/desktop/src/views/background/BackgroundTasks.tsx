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

/**
 * The unified background-task section at the foot of the transcript.
 *
 * Every kind of task the session runs in the background — evolve searches,
 * Idea Tree research, background commands, subagents and watches — appears
 * here as one card. Active tasks are never folded; ended tasks fold behind a
 * count. Clicking a card opens a compact detail directly beneath it, and the
 * same actions the server allows are offered without leaving the conversation.
 */

import { useEffect, useState, type ReactNode } from "react";

import type { ApiClient } from "../../api/client.js";
import {
  getWatch,
  type BackgroundTaskAction,
  type BackgroundTaskKind,
  type BackgroundTaskStatus,
  type BackgroundTaskView,
  type WatchView,
} from "../../api/background-tasks.js";
import {
  availableTaskActions,
  backgroundTaskKey,
  formatTaskDuration,
  splitTranscriptTasks,
  targetLabel,
  targetStatusLabel,
  taskElapsedMs,
  taskExtraKey,
  taskKindLabel,
  taskProgressPercent,
  taskStatusLabel,
  taskSummaryText,
  watchInfoRows,
  watchRecordRows,
  type BackgroundTaskExtra,
} from "../../app/background-tasks.js";
import { formatTokens } from "../../evolve/model.js";
import { TEXT } from "../../text.js";

export interface BackgroundActionProps {
  task: BackgroundTaskView;
  onAction: (task: BackgroundTaskView, action: BackgroundTaskAction) => void | Promise<void>;
  pending?: ReadonlySet<string>;
  variant?: "mini" | "large";
}

export function TaskKindIcon({ kind }: { kind: BackgroundTaskKind }) {
  const glyph = (() => {
    switch (kind) {
    case "evolve":
      return <><path d="M12 3l1.7 4.9L18.6 9.6l-4.9 1.7L12 16.2l-1.7-4.9L5.4 9.6l4.9-1.7L12 3z" /><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15z" /></>;
    case "idea":
      return <><circle cx="12" cy="5.5" r="2.4" /><circle cx="6" cy="18.5" r="2.4" /><circle cx="18" cy="18.5" r="2.4" /><path d="M12 7.9v4.3M12 12.2L7.2 16.4M12 12.2l4.8 4.2" /></>;
    case "execution":
      return <><rect height="15" rx="2.5" width="18" x="3" y="4.5" /><path d="M7 9.5l3 2.5-3 2.5M12.5 14.5H17" /></>;
    case "subagent":
      return <><circle cx="9" cy="8" r="3" /><path d="M3.5 19c.7-3 2.9-4.6 5.5-4.6S13.8 16 14.5 19" /><circle cx="17" cy="9.5" r="2.2" /><path d="M15.6 14.6c2.6 0 4.3 1.3 4.9 3.9" /></>;
    case "watch":
      return <><circle cx="12" cy="12.5" r="8" /><path d="M12 8.5v4.2l2.8 1.7M9.5 2.8h5" /></>;
    }
  })();
  return (
    <span aria-hidden="true" className={`bg-kind-icon is-${kind}`}>
      <svg fill="none" height="17" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="17">
        {glyph}
      </svg>
    </span>
  );
}

export function TaskStatusPill({ status, label }: { status: BackgroundTaskStatus; label?: string }) {
  const spinning = status === "running" || status === "blocked";
  return (
    <span className={`bg-status is-${status}`} data-status={status}>
      {spinning ? <span aria-hidden="true" className={`bg-spinner${status === "blocked" ? " is-amber" : ""}`} /> : null}
      <span>{label ?? taskStatusLabel(status)}</span>
    </span>
  );
}

export function TaskProgressBar({
  task,
  green = false,
  labelled = false,
}: {
  task: Pick<BackgroundTaskView, "progress">;
  green?: boolean;
  labelled?: boolean;
}) {
  const percent = taskProgressPercent(task);
  if (percent === undefined) return null;
  return (
    <span
      aria-label={TEXT.backgroundTasks.progress.label}
      aria-valuemax={100}
      aria-valuemin={0}
      aria-valuenow={percent}
      className={`bg-progress${green ? " is-green" : ""}${labelled ? " is-wide" : ""}`}
      role="progressbar"
      title={`${percent}%`}
    >
      <i style={{ width: `${percent}%` }} />
    </span>
  );
}

export function TaskActionButtons({ task, onAction, pending, variant = "mini" }: BackgroundActionProps) {
  const actions = availableTaskActions(task);
  if (actions.length === 0) return null;
  const key = backgroundTaskKey(task);
  const disabled = pending?.has(key) ?? false;
  const buttonClass = variant === "large" ? "bg-btn" : "bg-action-btn";
  return (
    <>
      {actions.map((action) => {
        const label = TEXT.backgroundTasks.actions[action];
        const aria = action === "pause"
          ? TEXT.backgroundTasks.actions.pauseAria(task.title)
          : action === "resume"
            ? TEXT.backgroundTasks.actions.resumeAria(task.title)
            : TEXT.backgroundTasks.actions.stopAria(task.title);
        return (
          <button
            aria-label={aria}
            className={`${buttonClass}${action === "stop" ? " is-danger" : ""}${action === "resume" ? " is-primary" : ""}`}
            disabled={disabled}
            key={action}
            onClick={(event) => {
              event.stopPropagation();
              void onAction(task, action);
            }}
            title={aria}
            type="button"
          >
            {label}
          </button>
        );
      })}
    </>
  );
}

function progressText(task: BackgroundTaskView, percent: number): string {
  const progress = task.progress;
  const pieces: string[] = [];
  if (progress?.current !== undefined && progress?.total !== undefined) {
    pieces.push(TEXT.backgroundTasks.progress.currentOf(progress.current, progress.total));
  }
  pieces.push(TEXT.backgroundTasks.progress.percent(percent));
  return pieces.join(" · ");
}

function InlineTaskDetail({
  client,
  sessionId,
  task,
  extras,
  pending,
  onAction,
  onOpenTask,
  onCollapse,
}: {
  client: ApiClient;
  sessionId: string;
  task: BackgroundTaskView;
  extras?: ReadonlyMap<string, BackgroundTaskExtra>;
  pending?: ReadonlySet<string>;
  onAction: (task: BackgroundTaskView, action: BackgroundTaskAction) => void | Promise<void>;
  onOpenTask: (task: BackgroundTaskView) => void;
  onCollapse: () => void;
}) {
  const [watch, setWatch] = useState<WatchView>();
  const watchId = task.detailRef.id !== "" ? task.detailRef.id : task.id;

  useEffect(() => {
    if (task.kind !== "watch" || sessionId === "") {
      setWatch(undefined);
      return undefined;
    }
    let disposed = false;
    setWatch(undefined);
    void getWatch(client, sessionId, watchId)
      .then((next) => {
        if (!disposed) setWatch(next);
      })
      .catch(() => {
        // The task row already carries the summary; a failed detail read only
        // means the timing rows fall back to what the list provided.
      });
    return () => {
      disposed = true;
    };
  }, [client, sessionId, task.kind, task.id, task.status, watchId]);

  const percent = taskProgressPercent(task);
  const elapsed = taskElapsedMs(task);
  const extra = extras?.get(taskExtraKey(task));
  const rows: Array<{ label: string; value: ReactNode }> = [];
  const push = (label: string, value: ReactNode): void => {
    if (value === undefined || value === null || value === "") return;
    rows.push({ label, value });
  };
  const target = task.target;
  const targetText = target === undefined
    ? ""
    : `${targetLabel(target)}${target.status ? ` · ${targetStatusLabel(target.status)}` : ""}`;

  if (task.kind === "evolve") {
    if (percent !== undefined) push(TEXT.backgroundTasks.inline.progress, progressText(task, percent));
    push(TEXT.backgroundTasks.inline.summary, task.summary.trim());
    push(TEXT.backgroundTasks.inline.target, targetText);
  } else if (task.kind === "idea") {
    if (extra?.phase !== undefined && extra.phase !== "") push(TEXT.backgroundTasks.inline.phase, extra.phase);
    if (extra?.tokensKnown !== false && extra?.tokens !== undefined) {
      push(TEXT.backgroundTasks.inline.tokens, formatTokens(extra.tokens));
    }
    if (percent !== undefined && (extra?.phase === undefined || extra?.tokens === undefined)) {
      push(TEXT.backgroundTasks.inline.progress, progressText(task, percent));
    }
    push(TEXT.backgroundTasks.inline.summary, task.summary.trim());
    push(TEXT.backgroundTasks.inline.target, targetText);
  } else if (task.kind === "execution") {
    push(TEXT.backgroundTasks.inline.lastState, taskStatusLabel(task.status));
    if (percent !== undefined) push(TEXT.backgroundTasks.inline.progress, progressText(task, percent));
    push(TEXT.backgroundTasks.inline.summary, task.summary.trim());
    push(TEXT.backgroundTasks.inline.target, targetText);
  } else if (task.kind === "subagent") {
    push(TEXT.backgroundTasks.inline.status, taskStatusLabel(task.status));
    push(TEXT.backgroundTasks.inline.summary, task.summary.trim());
    push(TEXT.backgroundTasks.inline.target, targetText);
  } else {
    for (const row of watchInfoRows(watch ?? task)) rows.push(row);
  }

  const watchRows = task.kind === "watch" ? watchRecordRows(watch ?? task) : [];

  return (
    <div className="bg-inline-detail" onClick={(event) => event.stopPropagation()}>
      <div className="bg-inline-head">
        <span className="bg-inline-kind">{taskKindLabel(task.kind)}</span>
        {elapsed === undefined ? null : (
          <span className="bg-inline-elapsed">{TEXT.backgroundTasks.elapsed(formatTaskDuration(elapsed))}</span>
        )}
        {task.kind === "watch" ? null : <TaskStatusPill label={taskStatusLabel(task.status)} status={task.status} />}
      </div>
      {percent !== undefined ? (
        <div className="bg-inline-progress">
          <TaskProgressBar green={task.kind === "idea"} labelled task={task} />
        </div>
      ) : null}
      {rows.length > 0 ? (
        <dl className="bg-detail-grid">
          {rows.map((row, index) => (
            <div className="bg-detail-row" key={`${row.label}-${index}`}>
              <dt>{row.label}</dt>
              <dd>{row.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {task.kind === "watch" ? (
        <div className="bg-watch-record">
          <div className="bg-detail-k">
            {TEXT.backgroundTasks.inline.monitorRecord}
            <span className="bg-note">{TEXT.backgroundTasks.inline.monitorNote}</span>
          </div>
          <div className="bg-watch-rows">
            {watchRows.map((row) => (
              <div className="bg-watch-row" key={row.key}>
                <span className="bg-watch-time">{row.time === "" ? TEXT.backgroundTasks.inline.valueMissing : row.time}</span>
                <span>{row.text}</span>
              </div>
            ))}
          </div>
        </div>
      ) : null}
      <div className="bg-inline-actions">
        <TaskActionButtons pending={pending} onAction={onAction} task={task} variant="large" />
        <button className="bg-btn" onClick={() => onOpenTask(task)} type="button">
          {TEXT.backgroundTasks.openInPanel}
        </button>
        <button className="bg-btn is-ghost" onClick={onCollapse} type="button">
          {TEXT.backgroundTasks.collapse}
        </button>
      </div>
      {task.kind === "watch" ? (
        <p className="bg-inline-note">{TEXT.backgroundTasks.watchFootNote}</p>
      ) : null}
    </div>
  );
}

function InlineTaskCard({
  client,
  sessionId,
  task,
  expanded,
  onToggle,
  extras,
  pending,
  onAction,
  onOpenTask,
}: {
  client: ApiClient;
  sessionId: string;
  task: BackgroundTaskView;
  expanded: boolean;
  onToggle: () => void;
  extras?: ReadonlyMap<string, BackgroundTaskExtra>;
  pending?: ReadonlySet<string>;
  onAction: (task: BackgroundTaskView, action: BackgroundTaskAction) => void | Promise<void>;
  onOpenTask: (task: BackgroundTaskView) => void;
}) {
  const actions = availableTaskActions(task);
  const detailId = `bg-detail-${task.kind}-${task.id}`.replace(/[^a-zA-Z0-9_-]/gu, "_");
  const hint = expanded ? TEXT.backgroundTasks.collapseHint : TEXT.backgroundTasks.expandHint;
  return (
    <div className={`bg-item${expanded ? " is-expanded" : ""}`}>
      <div className={`bg-card${expanded ? " is-expanded" : ""}`}>
        <button
          aria-controls={detailId}
          aria-expanded={expanded}
          className="bg-card-toggle"
          onClick={onToggle}
          title={hint}
          type="button"
        >
          <TaskKindIcon kind={task.kind} />
          <span className="bg-card-main">
            <span className="bg-card-title">{task.title}</span>
            <span className="bg-card-sub">
              <TaskProgressBar green={task.kind === "idea"} task={task} />
              <span className="bg-card-summary">{taskSummaryText(task)}</span>
            </span>
          </span>
          <TaskStatusPill status={task.status} />
        </button>
        {actions.length > 0 ? (
          <div className="bg-card-actions">
            <TaskActionButtons onAction={onAction} pending={pending} task={task} />
          </div>
        ) : null}
        <button
          aria-label={hint}
          className={`bg-expand-cue${expanded ? " is-expanded" : ""}`}
          onClick={onToggle}
          title={hint}
          type="button"
        >
          <svg aria-hidden="true" fill="none" height="12" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 10 10" width="12">
            <path d="M2 3.5L5 6.5L8 3.5" />
          </svg>
        </button>
      </div>
      {expanded ? (
        <div className="bg-inline-wrap" id={detailId}>
          <InlineTaskDetail
            client={client}
            extras={extras}
            onAction={onAction}
            onCollapse={onToggle}
            onOpenTask={onOpenTask}
            pending={pending}
            sessionId={sessionId}
            task={task}
          />
        </div>
      ) : null}
    </div>
  );
}

export interface BackgroundTasksSectionProps {
  client: ApiClient;
  sessionId: string;
  tasks: readonly BackgroundTaskView[];
  extras?: ReadonlyMap<string, BackgroundTaskExtra>;
  pending?: ReadonlySet<string>;
  onAction: (task: BackgroundTaskView, action: BackgroundTaskAction) => void | Promise<void>;
  onOpenTask: (task: BackgroundTaskView) => void;
}

export function BackgroundTasksSection({
  client,
  sessionId,
  tasks,
  extras,
  pending,
  onAction,
  onOpenTask,
}: BackgroundTasksSectionProps) {
  const [expandedKey, setExpandedKey] = useState<string>();
  const [completedOpen, setCompletedOpen] = useState(false);

  useEffect(() => {
    setExpandedKey(undefined);
    setCompletedOpen(false);
  }, [sessionId]);

  if (tasks.length === 0) return null;
  const { active, completed } = splitTranscriptTasks(tasks);
  const toggle = (task: BackgroundTaskView) => {
    const key = backgroundTaskKey(task);
    setExpandedKey((current) => (current === key ? undefined : key));
  };
  const renderCard = (task: BackgroundTaskView) => (
    <InlineTaskCard
      client={client}
      expanded={expandedKey === backgroundTaskKey(task)}
      extras={extras}
      key={backgroundTaskKey(task)}
      onAction={onAction}
      onOpenTask={onOpenTask}
      onToggle={() => toggle(task)}
      pending={pending}
      sessionId={sessionId}
      task={task}
    />
  );

  return (
    <section aria-label={TEXT.backgroundTasks.sectionAria} className="bg-section">
      <div className="bg-section-head">
        <span className="bg-section-title">{TEXT.backgroundTasks.title}</span>
        <span className="bg-section-summary">{TEXT.backgroundTasks.activeSummary(active.length)}</span>
        <span className="bg-section-hint">
          {active.some((task) => task.status === "running") ? (
            <span aria-hidden="true" className="bg-spinner bg-spinner-small" />
          ) : null}
          {TEXT.backgroundTasks.panelHint}
        </span>
      </div>
      {active.length > 0 ? <div className="bg-cards">{active.map(renderCard)}</div> : null}
      {completed.length > 0 ? (
        <div className="bg-completed">
          <button
            aria-expanded={completedOpen}
            className="bg-completed-toggle"
            onClick={() => setCompletedOpen((open) => !open)}
            type="button"
          >
            <span aria-hidden="true">{completedOpen ? "▾" : "▸"}</span>
            {TEXT.backgroundTasks.completedToggle(completed.length)}
          </button>
          {completedOpen ? <div className="bg-cards bg-completed-cards">{completed.map(renderCard)}</div> : null}
        </div>
      ) : null}
    </section>
  );
}

