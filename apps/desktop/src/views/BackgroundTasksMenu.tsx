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
  displayTaskTitle,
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

/** Rows a group shows before its fold control holds the rest back. */
const FOLD_LIMIT = 5;
/** How long an armed stop waits for its confirming press. */
const KILL_ARM_MS = 3_000;

function storageKey(sessionId: string | undefined): string {
  return `background-tasks:${sessionId ?? ""}`;
}

function readStored(sessionId: string | undefined): { dismissed?: string[]; endedOpen?: boolean | null; liveAll?: boolean; endedAll?: boolean } {
  if (typeof localStorage === "undefined") return {};
  try { return JSON.parse(localStorage.getItem(storageKey(sessionId)) ?? "{}") as { dismissed?: string[]; endedOpen?: boolean | null; liveAll?: boolean; endedAll?: boolean }; } catch { return {}; }
}

function QueuedIcon({ size = 12 }: { size?: number }) {
  return (
    <svg aria-hidden="true" fill="none" height={size} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width={size}>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 8v4l2.5 1.8" />
    </svg>
  );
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


function TaskTitle({ task }: { task: BackgroundTaskView }) {
  const ref = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const label = displayTaskTitle(task);
  useEffect(() => {
    const element = ref.current;
    if (element === null) return undefined;
    const measure = () => {
      const inner = element.querySelector<HTMLElement>(".background-task-title-inner");
      if (inner === null) return;
      const shift = Math.max(0, Math.ceil(inner.scrollWidth - element.clientWidth));
      element.style.setProperty("--background-task-marquee-shift", `-${shift}px`);
      element.style.setProperty("--background-task-marquee-duration", `${Math.max(2, Math.ceil(shift / 36))}s`);
      setOverflow(shift > 1);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [label, task.shell]);
  return (
    <div
      className={`background-task-title${task.kind === "execution" ? " is-command" : ""}${overflow ? " is-overflowing" : ""}`}
      ref={ref}
      title={label}
    >
      <span className="background-task-title-inner">
        {task.shell === undefined ? null : <><span className="background-task-shell">{task.shell}</span>{" "}</>}
        {label}
      </span>
    </div>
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
  const [expandedKey, setExpandedKey] = useState<string>();
  const [confirming, setConfirming] = useState<string>();
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const [endedOpen, setEndedOpen] = useState<boolean | null>(null);
  const [liveAll, setLiveAll] = useState(false);
  const [endedAll, setEndedAll] = useState(false);
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const anchorRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();

  useEffect(() => {
    const stored = readStored(sessionId);
    setOpen(false);
    setExpandedKey(undefined);
    setConfirming(undefined);
    setDismissed(new Set(stored.dismissed ?? []));
    setEndedOpen(stored.endedOpen ?? null);
    setLiveAll(stored.liveAll === true);
    setEndedAll(stored.endedAll === true);
    setErrors({});
  }, [sessionId]);

  useEffect(() => {
    if (typeof localStorage === "undefined") return;
    try {
      localStorage.setItem(storageKey(sessionId), JSON.stringify({ dismissed: [...dismissed], endedOpen, liveAll, endedAll }));
    } catch { /* storage is best effort */ }
  }, [sessionId, dismissed, endedOpen, liveAll, endedAll]);

  useEffect(() => {
    if (confirming === undefined) return undefined;
    const timer = setTimeout(() => setConfirming(undefined), KILL_ARM_MS);
    return () => clearTimeout(timer);
  }, [confirming]);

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
  const settledExpanded = endedOpen ?? groups.active.length === 0;
  const liveFoldable = groups.active.length > FOLD_LIMIT + 1;
  const shownLive = liveFoldable && !liveAll ? groups.active.slice(0, FOLD_LIMIT) : groups.active;
  const endedFoldable = visibleEnded.length > FOLD_LIMIT + 1;
  const shownEnded = settledExpanded && endedFoldable && !endedAll ? visibleEnded.slice(0, FOLD_LIMIT)
    : settledExpanded ? visibleEnded : [];
  if (visibleCount === 0) return null;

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
    setExpandedKey(undefined);
    setEndedAll(false);
    setErrors({});
    if (groups.active.length === 0) setOpen(false);
  };

  const toggleExpanded = (key: string) => {
    setExpandedKey((current) => (current === key ? undefined : key));
  };

  const renderRow = (task: BackgroundTaskView) => {
    const key = backgroundTaskKey(task);
    const active = isActiveBackgroundStatus(task.status);
    const expandedNow = expandedKey === key;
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

    const summaryId = `${popoverId}-${key.replace(/[^a-zA-Z0-9_-]/gu, "-")}-summary`;
    const accessibleSummary = [
      task.shell ?? taskKindLabel(task.kind),
      taskStatusLabel(task.status),
      elapsed === undefined ? "" : formatTaskDuration(elapsed),
      task.exitCode === undefined ? "" : TEXT.backgroundTasks.exitCode(task.exitCode),
    ].filter((part) => part !== "").join(", ");

    return (
      <div className={`background-task-row is-${task.status}`} data-task-key={key} key={key}>
        <span className="sr-only" id={summaryId}>{accessibleSummary}</span>
        <div className="background-task-main">
          <span
            aria-label={taskStatusLabel(task.status)}
            className={`background-task-status-mark is-${task.status}${task.status === "completed" && task.exitCode !== undefined && task.exitCode !== 0 ? " is-warning" : ""}`}
            role="img"
            title={taskStatusLabel(task.status)}
          >
            {task.status === "running" ? <span aria-hidden="true" className="background-task-dot" /> : null}
            {task.status === "queued" ? <QueuedIcon /> : null}
            {task.status === "blocked" ? <span aria-hidden="true">!</span> : null}
            {task.status === "paused" ? <span aria-hidden="true">Ⅱ</span> : null}
          </span>
          <div className="background-task-text">
            <TaskTitle task={task} />
            <div className="background-task-meta">
              {task.exitCode === undefined ? null : (
                <span className="background-task-exit">{TEXT.backgroundTasks.exitCode(task.exitCode)}</span>
              )}
              {elapsed === undefined ? null : (
                <span className="background-task-elapsed">{formatTaskDuration(elapsed)}</span>
              )}
            </div>
          </div>
          <div className="background-task-controls">
            <button
              aria-describedby={summaryId}
              aria-expanded={expandedNow}
              aria-label={detailLabel}
              className="background-task-icon-button background-task-expand"
              onClick={() => toggleExpanded(key)}
              title={detailLabel}
              type="button"
            >
              <Chevron />
            </button>
            {canStop ? (
              <button
                aria-label={confirmingNow
                  ? TEXT.backgroundTasks.actions.confirmTitle(task.title)
                  : TEXT.backgroundTasks.actions.stopAria(task.title)}
                className={`background-task-stop${confirmingNow ? " is-armed" : ""}`}
                disabled={pendingNow}
                onClick={() => { if (confirmingNow) void confirmStop(); else openConfirm(); }}
                type="button"
              >
                {pendingNow
                  ? TEXT.backgroundTasks.actions.stopping
                  : confirmingNow ? TEXT.backgroundTasks.actions.confirmStop : TEXT.backgroundTasks.actions.stop}
              </button>
            ) : null}
          </div>
        </div>
        {error === undefined ? null : (
          <div className="background-task-error" role="alert">{error}</div>
        )}
        {expandedNow ? (
          <div className="background-task-detail">
            {task.kind === "execution" ? (
              <>
                <div className="background-task-command-row">
                  <div className="background-task-command"><span aria-hidden="true">$ </span>{task.command ?? displayTaskTitle(task)}</div>
                  <CopyButton content={task.command ?? displayTaskTitle(task)} label={TEXT.backgroundTasks.detail.copy} />
                </div>
                {task.output === undefined
                  ? (summary === "" ? null : <div className="background-task-detail-value">{summary}</div>)
                  : <pre className="background-task-output">{task.output}</pre>}
              </>
            ) : (
              <>
                <div className="background-task-detail-title">{displayTaskTitle(task)}</div>
                {summary === "" ? null : <div className="background-task-detail-value">{summary}</div>}
              </>
            )}
            {progress === undefined ? null : (
              <div className="background-task-detail-block">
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
            {task.kind === "execution" ? null : (
              <div className="background-task-detail-meta">
                <span>{formatTaskTime(task.startedAt)}</span>
                {elapsed === undefined ? null : <span>{formatTaskDuration(elapsed)}</span>}
              </div>
            )}
            {task.kind === "execution" ? null : (
              <div className="background-task-detail-actions">
                <CopyButton content={taskDetailCopyText(task)} label={TEXT.backgroundTasks.detail.copy} />
              </div>
            )}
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
  const hasExecutingActive = groups.active.some((task) => task.status !== "queued");
  const hasQueuedActive = groups.active.some((task) => task.status === "queued");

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
        {hasExecutingActive ? (
          <span aria-hidden="true" className="background-tasks-entry-spinner" />
        ) : hasQueuedActive ? (
          <span aria-hidden="true" className="background-tasks-entry-queued"><QueuedIcon size={14} /></span>
        ) : (
          <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="14">
            <circle cx="12" cy="12" r="8" />
            <path d="M12 8v4l2.5 1.8" />
          </svg>
        )}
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
                  {shownLive.map((task) => renderRow(task))}
                  {liveFoldable ? (
                    <button className="background-tasks-more" onClick={() => setLiveAll((value) => !value)} type="button">
                      {liveAll ? TEXT.backgroundTasks.showLess : TEXT.backgroundTasks.showMore(groups.active.length - FOLD_LIMIT)}
                    </button>
                  ) : null}
                </section>
              ) : null}
              {visibleEnded.length > 0 ? (
                <section className="background-tasks-group">
                  <div className="background-tasks-group-head">
                    <button
                      aria-expanded={settledExpanded}
                      className="background-tasks-group-toggle"
                      onClick={() => setEndedOpen(!settledExpanded)}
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
                  {shownEnded.map((task) => renderRow(task))}
                  {settledExpanded && endedFoldable ? (
                    <button className="background-tasks-more" onClick={() => setEndedAll((value) => !value)} type="button">
                      {endedAll ? TEXT.backgroundTasks.showLess : TEXT.backgroundTasks.showMore(visibleEnded.length - FOLD_LIMIT)}
                    </button>
                  ) : null}
                </section>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
