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
 * The session header's background-task entry and its compact anchored popover.
 *
 * The entry appears only while the session has background tasks; there is no
 * "0" state. The popover lists in-flight tasks first and ended tasks under a
 * foldable heading that can be cleared locally. Each row expands in place for
 * its summary and progress, and stopping asks for confirmation inline before
 * calling the API.
 */

import { useEffect, useId, useRef, useState } from "react";

import type {
  BackgroundTaskKind,
  BackgroundTaskView,
} from "../api/background-tasks.js";
import {
  availableTaskActions,
  backgroundTaskKey,
  formatTaskDuration,
  formatTaskTime,
  isActiveBackgroundStatus,
  splitBackgroundTasks,
  taskDetailCopyText,
  taskElapsedMs,
  taskKindLabel,
  taskProgressPercent,
  taskStatusLabel,
  taskSummaryText,
  taskTargetText,
} from "../app/background-tasks.js";
import type { BackgroundTaskActionResult } from "../app/use-background-tasks.js";
import { TEXT } from "../text.js";
import { CopyButton } from "./CopyButton.js";
import { useTopmostEscapeWhileOpen } from "./use-dialog-escape.js";

export interface BackgroundTasksMenuProps {
  tasks: readonly BackgroundTaskView[];
  /** `kind:id` keys whose stop request is on the wire. */
  pending?: ReadonlySet<string>;
  onStop: (kind: BackgroundTaskKind, id: string) => Promise<BackgroundTaskActionResult>;
  /** Resets the popover's own state when the open session changes. */
  sessionId?: string;
}

function KindIcon({ kind }: { kind: BackgroundTaskKind }) {
  if (kind === "evolve") {
    return (
      <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="15">
        <path d="M20 12a8 8 0 1 1-2.3-5.7" />
        <path d="M20 4v4h-4" />
        <circle cx="12" cy="12" r="2.2" />
      </svg>
    );
  }
  if (kind === "idea") {
    return (
      <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="15">
        <path d="M9 18h6M10 21h4" />
        <path d="M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.3 1 2.1h5c0-.8.4-1.6 1-2.1A6 6 0 0 0 12 3Z" />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="15">
      <path d="M5 7l4 5-4 5M12 17h7" />
    </svg>
  );
}

function Chevron() {
  return (
    <svg aria-hidden="true" className="background-task-chevron" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="14">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function BackgroundTasksMenu({
  tasks,
  pending,
  onStop,
  sessionId,
}: BackgroundTasksMenuProps) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [confirming, setConfirming] = useState<string>();
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const [endedOpen, setEndedOpen] = useState(true);
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const anchorRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();

  useEffect(() => {
    setOpen(false);
    setExpanded(new Set());
    setConfirming(undefined);
    setDismissed(new Set());
    setEndedOpen(true);
    setErrors({});
  }, [sessionId]);

  const close = () => {
    setOpen(false);
    setConfirming(undefined);
  };

  useTopmostEscapeWhileOpen(close, open);

  useEffect(() => {
    if (!open || typeof document === "undefined") return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const anchor = anchorRef.current;
      if (anchor !== null && !anchor.contains(event.target as Node)) close();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [open]);

  const groups = splitBackgroundTasks(tasks);
  const visibleEnded = groups.ended.filter((task) => !dismissed.has(backgroundTaskKey(task)));
  const visibleCount = groups.active.length + visibleEnded.length;
  if (visibleCount === 0 && !open) return null;

  const toggleOpen = () => {
    if (open) close();
    else setOpen(true);
  };

  const clearEnded = () => {
    setDismissed((current) => {
      const next = new Set(current);
      for (const task of visibleEnded) next.add(backgroundTaskKey(task));
      return next;
    });
    setConfirming(undefined);
    setExpanded(new Set());
    setErrors({});
  };

  const toggleExpanded = (key: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const renderRow = (task: BackgroundTaskView) => {
    const key = backgroundTaskKey(task);
    const active = isActiveBackgroundStatus(task.status);
    const expandedNow = expanded.has(key);
    const confirmingNow = confirming === key;
    const pendingNow = pending?.has(key) ?? false;
    const canStop = availableTaskActions(task).includes("stop");
    const elapsed = taskElapsedMs(task);
    const summary = taskSummaryText(task);
    const target = taskTargetText(task);
    const progress = taskProgressPercent(task);
    const error = errors[key];
    const detailLabel = expandedNow
      ? TEXT.backgroundTasks.actions.collapse
      : TEXT.backgroundTasks.actions.expand;

    const confirmStop = async () => {
      if (pendingNow) return;
      let result: BackgroundTaskActionResult;
      try {
        result = await onStop(task.kind, task.id);
      } catch (reason: unknown) {
        result = { ok: false, error: reason instanceof Error ? reason.message : String(reason) };
      }
      setConfirming((current) => (current === key ? undefined : current));
      if (result.ok) {
        setErrors((current) => {
          if (!(key in current)) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
      } else {
        setErrors((current) => ({
          ...current,
          [key]: result.error ?? TEXT.backgroundTasks.actions.failed,
        }));
      }
    };

    const openConfirm = () => {
      setConfirming(key);
      setErrors((current) => {
        if (!(key in current)) return current;
        const next = { ...current };
        delete next[key];
        return next;
      });
    };

    return (
      <div className={`background-task-row is-${task.status}`} data-task-key={key} key={key}>
        <div className="background-task-main">
          <span className={`background-task-kind is-${task.kind}`}>
            <KindIcon kind={task.kind} />
          </span>
          <div className="background-task-text">
            <div className="background-task-title">{task.title}</div>
            <div className="background-task-meta">
              <span className="background-task-kind-label">{taskKindLabel(task.kind)}</span>
              <span className={`background-task-status is-${task.status}`}>
                {taskStatusLabel(task.status)}
              </span>
              {elapsed === undefined ? null : (
                <span className="background-task-elapsed">{formatTaskDuration(elapsed)}</span>
              )}
            </div>
            {!active ? <div className="background-task-reason">{summary}</div> : null}
          </div>
          <div className="background-task-controls">
            <button
              aria-expanded={expandedNow}
              aria-label={detailLabel}
              className="background-task-icon-button background-task-expand"
              onClick={() => toggleExpanded(key)}
              title={detailLabel}
              type="button"
            >
              <Chevron />
            </button>
            {canStop && !confirmingNow ? (
              <button
                aria-label={TEXT.backgroundTasks.actions.stopAria(task.title)}
                className="background-task-stop"
                disabled={pendingNow}
                onClick={openConfirm}
                type="button"
              >
                {TEXT.backgroundTasks.actions.stop}
              </button>
            ) : null}
          </div>
        </div>
        {confirmingNow ? (
          <div
            aria-label={TEXT.backgroundTasks.actions.confirmAria(task.title)}
            className="background-task-confirm"
            role="group"
          >
            <div className="background-task-confirm-title">
              {TEXT.backgroundTasks.actions.confirmTitle(task.title)}
            </div>
            <div className="background-task-confirm-body">
              {TEXT.backgroundTasks.actions.confirmBody}
            </div>
            <div className="background-task-confirm-actions">
              <button
                className="background-task-cancel"
                onClick={() => setConfirming(undefined)}
                type="button"
              >
                {TEXT.backgroundTasks.actions.cancel}
              </button>
              <button
                className="background-task-confirm-stop"
                disabled={pendingNow}
                onClick={() => { void confirmStop(); }}
                type="button"
              >
                {pendingNow
                  ? TEXT.backgroundTasks.actions.stopping
                  : TEXT.backgroundTasks.actions.confirmStop}
              </button>
            </div>
          </div>
        ) : null}
        {error === undefined ? null : (
          <div className="background-task-error" role="alert">{error}</div>
        )}
        {expandedNow ? (
          <div className="background-task-detail">
            <div className="background-task-detail-block">
              <div className="background-task-detail-label">{TEXT.backgroundTasks.detail.title}</div>
              <div className="background-task-detail-value background-task-detail-title">{task.title}</div>
            </div>
            <dl className="background-task-detail-list">
              <div>
                <dt>{TEXT.backgroundTasks.detail.kind}</dt>
                <dd>{taskKindLabel(task.kind)}</dd>
              </div>
              <div>
                <dt>{TEXT.backgroundTasks.detail.status}</dt>
                <dd>{taskStatusLabel(task.status)}</dd>
              </div>
              <div>
                <dt>{TEXT.backgroundTasks.detail.startedAt}</dt>
                <dd>{formatTaskTime(task.startedAt) || TEXT.backgroundTasks.detail.valueMissing}</dd>
              </div>
              {task.finishedAt === undefined ? null : (
                <div>
                  <dt>{TEXT.backgroundTasks.detail.finishedAt}</dt>
                  <dd>{formatTaskTime(task.finishedAt) || TEXT.backgroundTasks.detail.valueMissing}</dd>
                </div>
              )}
              {elapsed === undefined ? null : (
                <div>
                  <dt>{TEXT.backgroundTasks.detail.elapsed}</dt>
                  <dd>{formatTaskDuration(elapsed)}</dd>
                </div>
              )}
              {target === "" ? null : (
                <div>
                  <dt>{TEXT.backgroundTasks.detail.target}</dt>
                  <dd>{target}</dd>
                </div>
              )}
              <div>
                <dt>{TEXT.backgroundTasks.detail.id}</dt>
                <dd>{task.id}</dd>
              </div>
            </dl>
            <div className="background-task-detail-block">
              <div className="background-task-detail-label">{TEXT.backgroundTasks.detail.summary}</div>
              <div className="background-task-detail-value">
                {summary || TEXT.backgroundTasks.detail.valueMissing}
              </div>
            </div>
            {progress === undefined ? null : (
              <div className="background-task-detail-block">
                <div className="background-task-detail-label">{TEXT.backgroundTasks.detail.progress}</div>
                <div className="background-task-progress" aria-hidden="true">
                  <i style={{ width: `${progress}%` }} />
                </div>
                <div className="background-task-progress-text">
                  {task.progress?.current !== undefined && task.progress?.total !== undefined
                    ? `${TEXT.backgroundTasks.progress.currentOf(task.progress.current, task.progress.total)} · `
                    : ""}
                  {TEXT.backgroundTasks.progress.percent(progress)}
                </div>
              </div>
            )}
            <div className="background-task-detail-actions">
              <CopyButton content={taskDetailCopyText(task)} label={TEXT.backgroundTasks.detail.copy} />
            </div>
          </div>
        ) : null}
      </div>
    );
  };

  const entryLabel = visibleCount > 0
    ? TEXT.backgroundTasks.entry(visibleCount)
    : TEXT.backgroundTasks.title;
  const entryAria = visibleCount > 0
    ? TEXT.backgroundTasks.entryAria(visibleCount)
    : TEXT.backgroundTasks.title;

  return (
    <div className="background-tasks-anchor" ref={anchorRef}>
      <button
        aria-controls={open ? popoverId : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={entryAria}
        className="background-tasks-entry"
        onClick={toggleOpen}
        title={TEXT.backgroundTasks.open}
        type="button"
      >
        <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="14">
          <circle cx="12" cy="12" r="8" />
          <path d="M12 8v4l2.5 1.8" />
        </svg>
        <span>{entryLabel}</span>
      </button>
      {open ? (
        <div
          aria-label={TEXT.backgroundTasks.title}
          className="background-tasks-popover"
          id={popoverId}
          role="dialog"
        >
          {visibleCount === 0 ? (
            <div className="background-tasks-empty">{TEXT.backgroundTasks.empty}</div>
          ) : (
            <>
              {groups.active.length > 0 ? (
                <section className="background-tasks-group">
                  <div className="background-tasks-group-title">
                    {TEXT.backgroundTasks.activeGroup(groups.active.length)}
                  </div>
                  {groups.active.map((task) => renderRow(task))}
                </section>
              ) : null}
              {visibleEnded.length > 0 ? (
                <section className="background-tasks-group">
                  <div className="background-tasks-group-head">
                    <button
                      aria-expanded={endedOpen}
                      className="background-tasks-group-toggle"
                      onClick={() => setEndedOpen((value) => !value)}
                      type="button"
                    >
                      <span>{TEXT.backgroundTasks.endedGroup(visibleEnded.length)}</span>
                      <Chevron />
                    </button>
                    <button
                      className="background-tasks-clear"
                      onClick={clearEnded}
                      type="button"
                    >
                      {TEXT.backgroundTasks.clear}
                    </button>
                  </div>
                  {endedOpen ? visibleEnded.map((task) => renderRow(task)) : null}
                </section>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
