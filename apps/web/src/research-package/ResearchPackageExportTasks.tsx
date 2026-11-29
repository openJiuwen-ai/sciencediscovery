// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "../api.js";
import { downloadBlob } from "../artifact-download.js";
import type { ToastTone } from "../Toasts.js";
import type { ResearchPackageExportTaskView } from "../api/plugins.js";
import { ResearchPackageDownloadStalledError } from "../api/research-package-stream.js";
import { translateActive } from "../i18n/index.js";
import { exportCompletionStep, exportPollStep } from "./export-poll.js";

type TrackedExport = Pick<ResearchPackageExportTaskView, "id" | "filename" | "createdAt"> & { projectId: string };
const STORAGE_KEY = "sciencediscovery.research-package-exports.v1";
const listeners = new Set<() => void>();
let memoryTasks: TrackedExport[] | undefined;

function readTasks(): TrackedExport[] {
  if (memoryTasks) return memoryTasks;
  if (typeof window === "undefined") return [];
  try {
    const parsed: unknown = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? "[]");
    memoryTasks = Array.isArray(parsed) ? parsed.filter((item): item is TrackedExport => Boolean(item)
      && typeof item.projectId === "string" && typeof item.id === "string"
      && typeof item.filename === "string" && typeof item.createdAt === "string") : [];
  } catch { memoryTasks = []; }
  return memoryTasks;
}

function writeTasks(tasks: TrackedExport[]): void {
  memoryTasks = tasks;
  if (typeof window !== "undefined") {
    try { window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(tasks)); } catch { /* In-memory tracking still works for this page. */ }
  }
  for (const listener of listeners) listener();
}

export function trackResearchPackageExport(projectId: string, task: ResearchPackageExportTaskView): void {
  const current = readTasks().filter((item) => item.id !== task.id);
  writeTasks([...current, { projectId, id: task.id, filename: task.filename, createdAt: task.createdAt }]);
}

function removeResearchPackageExport(taskId: string): void {
  writeTasks(readTasks().filter((item) => item.id !== taskId));
}

/** Consecutive poll failures per task, so one task's outage cannot spend
 *  another task's retry budget. Module-scoped like the task list itself: the
 *  monitor stays mounted at app scope. */
const failures = new Map<string, number>();

/** The archive download's own budget. It cannot share `failures`: the status
 *  poll's count has to survive a `completed` answer to be useful there, and a
 *  download that inherited four status failures would drop a finished export
 *  after a single attempt. */
const downloadFailures = new Map<string, number>();
const EXPORT_STATUS_REQUEST_TIMEOUT_MS = 15_000;

const POLL_TEXT = () => ({
  exportCanceled: translateActive("researchPackage.exportCanceled"),
  exportDownloadFailed: translateActive("researchPackage.exportDownloadFailed"),
  exportFailed: translateActive("researchPackage.exportFailed"),
  exportMissing: translateActive("researchPackage.exportMissing"),
  exportPollingFailed: translateActive("researchPackage.exportPollingFailed"),
  legacyUnavailable: translateActive("researchPackage.legacyUnavailable"),
  retryBackgroundExport: translateActive("researchPackage.retryBackgroundExport"),
});

/** The completion line the monitor shows. Exported so the wording is testable without
 *  a DOM: a size-dropped package must say so where the user lands, not only in the
 *  dialog they already closed (#1539 A2). */
export function completionToastDetail(downloaded: string, trajectoryOmittedForSize?: boolean): string {
  // The toast body is clamped to four lines and auto-dismisses; the dialog's full
  // sentence gets ellipsized there, so the toast carries a short one (#1569).
  return trajectoryOmittedForSize
    ? `${downloaded} ${translateActive("researchPackage.trajectoryOmittedToast")}`
    : downloaded;
}

/** The monitor stays mounted at app scope, so exports survive session navigation. */
export function ResearchPackageExportMonitor({ client, onToast }: {
  client: ApiClient;
  onToast: (tone: ToastTone, title: string, detail?: string) => void;
}) {
  const [generation, setGeneration] = useState(0);
  const polling = useRef(false);
  useEffect(() => {
    const update = () => setGeneration((value) => value + 1);
    listeners.add(update);
    return () => { listeners.delete(update); };
  }, []);
  useEffect(() => {
    let active = true;
    const poll = async () => {
      if (polling.current) return;
      polling.current = true;
      try {
        for (const task of readTasks()) {
          if (!active) return;
          try {
            const status = await client.getResearchPackageExport(task.projectId, task.id, AbortSignal.timeout(EXPORT_STATUS_REQUEST_TIMEOUT_MS));
            if (!active) return;
            // The status step still owes the user the server's reason when the
            // export failed; without it a `failed` export only ever shows the
            // generic retry line, which the base and the desktop do not do.
            const step = exportPollStep(failures.get(task.id) ?? 0, { ok: true, status: status.status, ...(status.error ? { error: status.error } : {}) }, POLL_TEXT());
            if (status.status === "completed") {
              // The status route answered; the archive still has to be fetched.
              // This branch keeps its own budget: publishing `completed` does not
              // reset the count, or a failing download would restart forever.
              try {
                const blob = await client.downloadResearchPackageExport(task.projectId, task.id);
                if (!active) return;
                downloadBlob(blob, status.filename || task.filename);
                failures.delete(task.id);
                downloadFailures.delete(task.id);
                removeResearchPackageExport(task.id);
                onToast("success", translateActive("researchPackage.exportComplete"),
                  completionToastDetail(translateActive("researchPackage.exportDownloaded", { filename: status.filename || task.filename }), status.trajectoryOmittedForSize));
              } catch (reason) {
                if (!active) return;
                const save = exportCompletionStep(downloadFailures.get(task.id) ?? 0, { ok: false, reason }, POLL_TEXT());
                downloadFailures.set(task.id, save.failures);
                if (save.drop) {
                  failures.delete(task.id);
                  downloadFailures.delete(task.id);
                  removeResearchPackageExport(task.id);
                  if (save.notice) {
                    const detail = reason instanceof ResearchPackageDownloadStalledError
                      ? translateActive("researchPackage.exportDownloadStalled") : save.notice.detail;
                    onToast(save.notice.tone, save.notice.title, detail);
                  }
                }
              }
              continue;
            }
            failures.set(task.id, step.failures);
            if (!step.drop) continue;
            failures.delete(task.id);
            downloadFailures.delete(task.id);
            removeResearchPackageExport(task.id);
            if (step.notice) onToast(step.notice.tone, step.notice.title, step.notice.detail);
          } catch (reason) {
            if (!active) return;
            // A pruned task, a legacy outage and an ordinary transport failure
            // are different outcomes; the old `catch {}` treated them all as
            // "retry forever" (#981 on the web).
            const step = exportPollStep(failures.get(task.id) ?? 0, { ok: false, reason }, POLL_TEXT());
            failures.set(task.id, step.failures);
            if (!step.drop) {
              if (step.notice) onToast(step.notice.tone, step.notice.title, step.notice.detail);
              continue;
            }
            failures.delete(task.id);
            downloadFailures.delete(task.id);
            removeResearchPackageExport(task.id);
            if (step.notice) onToast(step.notice.tone, step.notice.title, step.notice.detail);
          }
        }
      } finally { polling.current = false; }
    };
    void poll();
    const timer = window.setInterval(() => { void poll(); }, 2_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [client, generation, onToast]);
  return null;
}
