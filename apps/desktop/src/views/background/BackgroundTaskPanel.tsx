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
 * The right panel's 任务 group: the session's unified background task list,
 * grouped as needs-action → in flight → ended, and the detail views for the
 * kinds that do not already have one (watches, background commands, and a
 * fallback for a task whose own detail record is not loaded).
 */

import { useEffect, useState } from "react";

import type { ApiClient } from "../../api/client.js";
import {
  getWatch,
  type BackgroundTaskAction,
  type BackgroundTaskView,
  type WatchView,
} from "../../api/background-tasks.js";
import {
  availableTaskActions,
  backgroundTaskKey,
  formatTaskDuration,
  formatTaskTimeHM,
  groupPanelTasks,
  targetLabel,
  targetStatusLabel,
  taskElapsedMs,
  taskKindLabel,
  taskProgressPercent,
  taskStatusLabel,
  taskSummaryText,
  watchInfoRows,
  watchRecordRows,
  watchSummaryText,
} from "../../app/background-tasks.js";
import { TEXT } from "../../text.js";
import {
  TaskActionButtons,
  TaskKindIcon,
  TaskProgressBar,
  TaskStatusPill,
} from "./BackgroundTasks.js";

export interface BackgroundTaskActionHandler {
  onAction: (task: BackgroundTaskView, action: BackgroundTaskAction) => void | Promise<void>;
  pending?: ReadonlySet<string>;
}

function PanelTaskRow({
  task,
  onOpen,
  onAction,
  pending,
}: {
  task: BackgroundTaskView;
  onOpen: (task: BackgroundTaskView) => void;
  onAction: (task: BackgroundTaskView, action: BackgroundTaskAction) => void | Promise<void>;
  pending?: ReadonlySet<string>;
}) {
  const actions = availableTaskActions(task);
  return (
    <div className={`bg-task-row${task.status === "blocked" ? " is-blocked" : ""}`}>
      <button
        aria-label={TEXT.backgroundTasks.panel.openRow(task.title)}
        className="bg-task-row-main"
        onClick={() => onOpen(task)}
        type="button"
      >
        <TaskKindIcon kind={task.kind} />
        <span className="bg-task-row-body">
          <span className="bg-task-row-top">
            <span className="bg-task-row-title">{task.title}</span>
            <TaskStatusPill status={task.status} />
          </span>
          <span className="bg-task-row-sub">
            <TaskProgressBar green={task.kind === "idea"} task={task} />
            <span className="bg-task-row-summary">{taskSummaryText(task)}</span>
          </span>
        </span>
      </button>
      {actions.length > 0 ? (
        <div className="bg-task-row-actions">
          <TaskActionButtons onAction={onAction} pending={pending} task={task} />
        </div>
      ) : null}
    </div>
  );
}

export interface BackgroundTasksPanelProps extends BackgroundTaskActionHandler {
  tasks: readonly BackgroundTaskView[];
  onOpenTask: (task: BackgroundTaskView) => void;
}

export function BackgroundTasksPanel({
  tasks,
  onOpenTask,
  onAction,
  pending,
}: BackgroundTasksPanelProps) {
  if (tasks.length === 0) {
    return (
      <div className="bg-panel">
        <div className="bg-panel-empty">
          <span>{TEXT.backgroundTasks.panel.empty}</span>
          <span className="bg-panel-empty-hint">{TEXT.backgroundTasks.panel.emptyHint}</span>
        </div>
      </div>
    );
  }
  const { blocked, active, done } = groupPanelTasks(tasks);
  const renderRow = (task: BackgroundTaskView) => (
    <PanelTaskRow
      key={backgroundTaskKey(task)}
      onAction={onAction}
      onOpen={onOpenTask}
      pending={pending}
      task={task}
    />
  );
  return (
    <div className="bg-panel">
      {blocked.length > 0 ? (
        <>
          <div className="bg-panel-callout" role="status">
            <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="14">
              <path d="M12 3 2.8 19h18.4z" />
              <path d="M12 9v4.5M12 16.5h.01" />
            </svg>
            <span>{TEXT.backgroundTasks.panel.attentionCallout(blocked.length)}</span>
          </div>
          <div className="bg-panel-group-title">{TEXT.backgroundTasks.panel.groupBlocked(blocked.length)}</div>
          {blocked.map(renderRow)}
        </>
      ) : null}
      {active.length > 0 ? (
        <>
          <div className="bg-panel-group-title">{TEXT.backgroundTasks.panel.groupActive(active.length)}</div>
          {active.map(renderRow)}
        </>
      ) : null}
      {done.length > 0 ? (
        <>
          <div className="bg-panel-group-title">{TEXT.backgroundTasks.panel.groupDone(done.length)}</div>
          {done.map(renderRow)}
        </>
      ) : null}
      <p className="bg-panel-note">{TEXT.backgroundTasks.panel.footNote}</p>
    </div>
  );
}

function DetailBack({ onBack }: { onBack: () => void }) {
  return (
    <div className="bg-detail-head">
      <button className="bg-back-btn" onClick={onBack} type="button">
        {`← ${TEXT.backgroundTasks.backToList}`}
      </button>
    </div>
  );
}

function DetailSub({ task }: { task: Pick<BackgroundTaskView, "kind" | "status" | "startedAt" | "finishedAt" | "elapsedMs"> }) {
  const elapsed = taskElapsedMs(task);
  return (
    <div className="bg-detail-sub">
      <TaskStatusPill status={task.status} />
      <span>{taskKindLabel(task.kind)}</span>
      {elapsed === undefined ? null : (
        <span>{TEXT.backgroundTasks.elapsed(formatTaskDuration(elapsed))}</span>
      )}
    </div>
  );
}

function InfoRows({ rows }: { rows: Array<{ label: string; value: string }> }) {
  if (rows.length === 0) return null;
  return (
    <dl className="bg-detail-grid">
      {rows.map((row, index) => (
        <div className="bg-detail-row" key={`${row.label}-${index}`}>
          <dt>{row.label}</dt>
          <dd>{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export interface WatchDetailProps extends BackgroundTaskActionHandler {
  client: ApiClient;
  sessionId: string;
  task: BackgroundTaskView;
  onBack: () => void;
}

/** The phase-one watch detail: target status, start, deadline, last observed
 *  status and the terminal reason. There is no periodic check timeline — the
 *  watch is event-driven in phase one. */
export function WatchDetail({
  client,
  sessionId,
  task,
  onBack,
  onAction,
  pending,
}: WatchDetailProps) {
  const [watch, setWatch] = useState<WatchView>();
  const watchId = task.detailRef.id !== "" ? task.detailRef.id : task.id;

  useEffect(() => {
    let disposed = false;
    setWatch(undefined);
    void getWatch(client, sessionId, watchId)
      .then((next) => {
        if (!disposed) setWatch(next);
      })
      .catch(() => {
        // Keep showing what the session list already knows about the watch.
      });
    return () => {
      disposed = true;
    };
  }, [client, sessionId, task.status, watchId]);

  const current = watch ?? task;
  const infoRows = watchInfoRows(current);
  const records = watchRecordRows(current);
  const banner = watchSummaryText(current);
  const bannerTone = task.status === "paused" || task.status === "stopped" ? " is-paused" : "";
  const targetText = targetLabel(current.target);
  const fallbackLast = watch?.lastStatus ?? task.target?.status;
  const effectiveRows = infoRows.length > 0
    ? infoRows
    : [
      { label: TEXT.backgroundTasks.inline.target, value: targetText || TEXT.backgroundTasks.inline.noTarget },
      { label: TEXT.backgroundTasks.inline.targetStatus, value: targetStatusLabel(fallbackLast) },
    ];

  return (
    <div className="bg-detail">
      <DetailBack onBack={onBack} />
      <h3 className="bg-detail-title">{task.title}</h3>
      <DetailSub task={task} />
      {banner === "" ? null : (
        <div className={`bg-watch-banner${bannerTone}`}>
          <TaskKindIcon kind="watch" />
          <span>{banner}</span>
        </div>
      )}
      <div className="bg-detail-card">
        <InfoRows rows={effectiveRows} />
      </div>
      <div className="bg-detail-card">
        <div className="bg-detail-k">
          {TEXT.backgroundTasks.inline.monitorRecord}
          <span className="bg-note">{TEXT.backgroundTasks.inline.monitorNote}</span>
        </div>
        <div className="bg-watch-rows">
          {records.map((row) => (
            <div className="bg-watch-row" key={row.key}>
              <span className="bg-watch-time">{row.time === "" ? TEXT.backgroundTasks.inline.valueMissing : row.time}</span>
              <span>{row.text}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="bg-detail-actions">
        <TaskActionButtons onAction={onAction} pending={pending} task={task} variant="large" />
      </div>
      <p className="bg-panel-note">{TEXT.backgroundTasks.watchFootNote}</p>
    </div>
  );
}

export interface BackgroundTaskDetailProps extends BackgroundTaskActionHandler {
  task: BackgroundTaskView;
  onBack: () => void;
}

/** The detail for a background command, and the fallback for any task whose
 *  richer view is not loaded: its state, summary, target and progress. */
export function BackgroundTaskDetail({
  task,
  onBack,
  onAction,
  pending,
}: BackgroundTaskDetailProps) {
  const percent = taskProgressPercent(task);
  const rows: Array<{ label: string; value: string }> = [];
  const push = (label: string, value: string): void => {
    if (value.trim() !== "") rows.push({ label, value });
  };
  if (task.kind === "execution") push(TEXT.backgroundTasks.inline.lastState, taskStatusLabel(task.status));
  if (task.kind === "subagent") push(TEXT.backgroundTasks.inline.status, taskStatusLabel(task.status));
  if (task.summary.trim() !== "") push(TEXT.backgroundTasks.inline.summary, task.summary.trim());
  if (task.target !== undefined) {
    const status = task.target.status === undefined ? "" : ` · ${targetStatusLabel(task.target.status)}`;
    push(TEXT.backgroundTasks.inline.target, `${targetLabel(task.target)}${status}`);
  }
  const started = formatTaskTimeHM(task.startedAt);
  if (started !== "") push(TEXT.backgroundTasks.inline.startedAt, started);
  return (
    <div className="bg-detail">
      <DetailBack onBack={onBack} />
      <h3 className="bg-detail-title">{task.title}</h3>
      <DetailSub task={task} />
      {percent === undefined ? null : (
        <div className="bg-inline-progress">
          <TaskProgressBar labelled task={task} />
        </div>
      )}
      <div className="bg-detail-card">
        <InfoRows rows={rows} />
      </div>
      <div className="bg-detail-actions">
        <TaskActionButtons onAction={onAction} pending={pending} task={task} variant="large" />
      </div>
      <p className="bg-panel-note">{TEXT.backgroundTasks.detailFootNote}</p>
    </div>
  );
}
