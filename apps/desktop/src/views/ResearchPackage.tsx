// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { isEvidenceSessionReadOnly } from "@sciencediscovery/schema";
import { readResearchPackageBlob, ResearchPackageDownloadStalledError } from "../api/research-package-stream.js";
import { ApiRequestError, isAbortError, type ApiClient } from "../api/client.js";
import type { Project, Session, SessionDetail } from "../api/types.js";
import type { CopyOpenGuard } from "../app/use-workspace.js";
import { cancelExport, importPackage, inspectPackage, openExportStream, packagePreview, packagePreviewPair, readCopy, readExport, ResearchPackageDownloadStartTimeoutError, startCopy, startExport, type CopyOperation, type ExportOperation, type PackageInspection, type PackagePreview, type PackagePreviewPair } from "../api/research-package.js";
import { canStreamExport, exportHistoryBridge, exportShellBridge, writeExportStream, type ExportHistoryRow } from "../app/export-bridge.js";
import { exportTimestamp, scrubExportName } from "../app/export-name.js";
import { ExportHistoryList } from "./ExportHistoryList.js";
import { getSession } from "../api/sessions.js";
import { formatBytes } from "../app/format-bytes.js";
import { TEXT } from "../text.js";
import { untitled } from "../app/session-order.js";
import { useTopmostEscapeWhileOpen } from "./use-dialog-escape.js";
import { useResumedCopy } from "./use-resumed-copy.js";
import { copyPollStep, type CopyPollStep } from "./research-package-copy-poll.js";
import {
  beginSnapshotRetry, clearSnapshotRetry, finishSnapshotCheck, peekSnapshotRetry, snapshotOperationId, snapshotRetryKey, snapshotRetryLifetime,
} from "./research-package-copy-retry.js";
import { exportPollStep } from "./research-package-poll.js";
import { omissionRows } from "./research-package-omissions.js";
import "../styles/research-package.css";

/**
 * The size the user actually downloads: a `.sdresearch` is the gzip-compressed
 * archive, so 预计大小 follows `downloadBytes`. The uncompressed numbers stay
 * next to it, and the cap keeps measuring them (#1347).
 */
const downloadBytesOf = (value?: PackagePreview) => value?.downloadBytes ?? value?.estimatedBytes;

/** The dialog is mounted on the body, like every other dialog of this app.
 *
 *  It is opened from the session column, which stays usable while the
 *  workspace panel covers the conversation; a dialog drawn inside `<main>`
 *  would inherit that column's `inert` during the panel's full screen and
 *  paint above the panel without being usable (review 2026-12-04, F2). The
 *  node is returned as it is where there is no document, so a static render
 *  still reaches it. */
function withBodyPortal(node: ReactNode): ReactNode {
  // Portals need a real body. The unit tests render without one (a document
  // stub with listeners only), so a missing `document.body` falls back to
  // inline markup instead of throwing.
  return typeof document === "undefined" || document.body === undefined
    ? node
    : createPortal(node, document.body);
}

/** The two export profiles the dialog offers, in card order. */
const profileValues = ["necessary", "complete"] as const;

export interface PackageRequest {
  kind: "export" | "import" | "branch"; projectId?: string; sessionId?: string; messageId?: string;
}

/** Default "save as" name — the session title plus a local timestamp — so the
 *  native dialog opens with a sensible, editable filename. */
export function suggestedExportName(detail: SessionDetail): string {
  const title = scrubExportName(detail.title ?? "");
  // An unused session carries the sentinel "Untitled session" (#1398 review F2),
  // so the fallback has to cover it as well as a blank title. The label goes
  // through the same scrub as a real title: a translation with a colon or a
  // slash must not compose a filename the save dialog rejects.
  const name = untitled(title) ? scrubExportName(TEXT.researchPackage.untitledSession) : title;
  return `${name}_${exportTimestamp()}.sdresearch`;
}

interface ExportRecord {
  id: string;
  project: string;
  filename: string;
  /** Opaque token for the destination the user picked in the shell's save
   *  dialog; null in a plain browser, which saves through a download instead.
   *  The path itself never reaches the renderer. */
  destinationToken: string | null;
  phase: "packaging" | "saving" | "saved" | "save-failed" | "pack-failed" | "canceled";
  task: ExportOperation;
  /** Consecutive poll failures for this task, so one task's outage cannot
   *  exhaust another task's retry budget. */
  failures: number;
  savedToken?: string;
  /** What the dialog shows: localized when the sentence is one the client knows. */
  error?: string;
  /** The failure's own wording — the server's, the transport's, or a rejected
   *  value — shown only inside a details block (#1024, #1398). */
  rawError?: string;
  /** The package profile and session title travel with the write, so the shell
   *  can record a row that says which search the package belongs to. */
  level?: "necessary" | "complete";
  /** The session this package was exported from, captured when the export
   *  starts: packaging outlives the dialog, so the live request is not the
   *  exporting session by the time the write lands. */
  sessionId?: string;
  sessionTitle?: string;
  /** The preview's compressed download estimate, kept so a polled byte count can
   *  become a fraction while the writer is still packing (#2174). */
  expectedBytes?: number;
}

/** What the running row says. The task itself only knows "queued"/"running";
 *  a record that has left packaging is saving the finished archive. */
export function exportStageLabel(record: Pick<ExportRecord, "phase" | "task">, t: typeof TEXT.researchPackage): string {
  if (record.phase === "saving") return t.exportSaving;
  if (record.task.status === "queued") return t.exportStageQueued;
  return t.exportStagePackaging;
}

/** Determinate only when both halves exist. A missing estimate leaves the
 *  indicator indeterminate instead of inventing a denominator. */
export function exportPercent(record: Pick<ExportRecord, "phase" | "task" | "expectedBytes">): number | undefined {
  if (record.phase === "saving") return 100;
  const total = record.expectedBytes;
  if (total === undefined || total <= 0) return undefined;
  const written = record.task.bytesWritten;
  if (written === undefined) return undefined;
  // The estimate is not the final size, so the bar must not claim completion
  // while the server still reports the task as running.
  return Math.min(99, Math.max(0, Math.round((written / total) * 100)));
}

/** The one determinate indicator, shared by the toast and the dialog's list so
 *  both read the same fraction (#2174). */
function ExportProgressBar({ record }: { record: Pick<ExportRecord, "phase" | "task" | "expectedBytes"> }) {
  const percent = exportPercent(record);
  if (percent === undefined) return null;
  const stage = exportStageLabel(record, TEXT.researchPackage);
  return <div
    aria-label={record.task.filename}
    aria-valuemax={100}
    aria-valuemin={0}
    aria-valuenow={percent}
    aria-valuetext={`${percent}% · ${stage}`}
    className="research-export-progress-track"
    role="progressbar"
  >
    <div className="research-export-progress-fill" style={{ width: `${percent}%` }} />
  </div>;
}

const EXPORT_STATUS_REQUEST_TIMEOUT_MS = 15_000;
const COPY_STEP_TIMEOUT_MS = 15_000;
const EXPORT_DOWNLOAD_RETRY_DELAYS_MS = [500, 1_500] as const;
/** How many `EXPORT_PREVIEW_PENDING` answers one preview waits through before it
 *  stops retrying. The selection's own preview and each profile card keep their
 *  own budget, so a permanently pending server cannot keep the dialog requesting
 *  forever (#1440 F2). */
const PREVIEW_PENDING_LIMIT = 6;
const PREVIEW_PENDING_RETRY_MS = 1_500;

/** Identity of an export selection. A successful preview authorizes an export
 *  only for the exact selection it was computed for (#1440 F1), and an over-cap
 *  acknowledgment belongs to that selection too (#1440 F4). `undefined` is the
 *  default selection (whatever the preview marks selected) and `[]` is Select
 *  all switched off: they are different selections, so the default gets its own
 *  sentinel instead of sharing the empty suffix with the empty file list. Array
 *  paths are JSON-encoded so a path containing "," cannot collide either. */
function previewSelectionKey(sessionId: string, level: string, graph: boolean, files?: string[]): string {
  return `${sessionId}|${level}|${graph}|${files === undefined ? "default" : JSON.stringify(files)}`;
}

function isRetryableExportReadError(reason: unknown): boolean {
  if (reason instanceof ApiRequestError) return reason.status === 502 || reason.status === 503 || reason.status === 504;
  return reason instanceof TypeError && !isAbortError(reason);
}

function waitForExportRetry(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("The export visit ended", "AbortError"));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException("The export visit ended", "AbortError"));
    }, { once: true });
  });
}

export async function openExportStreamWithRetry(client: ApiClient, project: string, task: ExportOperation, current: () => boolean = () => true, signal?: AbortSignal): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= EXPORT_DOWNLOAD_RETRY_DELAYS_MS.length; attempt += 1) {
    if (!current() || signal?.aborted) throw lastError ?? new DOMException("The export visit ended", "AbortError");
    try {
      return await openExportStream(client, project, task, signal);
    } catch (reason) {
      lastError = reason;
      if (!current() || signal?.aborted) throw reason;
      if (!isRetryableExportReadError(reason) || attempt === EXPORT_DOWNLOAD_RETRY_DELAYS_MS.length) throw reason;
      await waitForExportRetry(EXPORT_DOWNLOAD_RETRY_DELAYS_MS[attempt]!, signal);
      if (!current() || signal?.aborted) throw reason;
    }
  }
  // Defensive only: the loop rethrows on its last attempt, so nothing reaches
  // this line today, and the caller rethrows on the final attempt as well.
  // Should that ever change, the failure must still be a localized sentence
  // rather than a bare non-Error value.
  throw new Error(TEXT.researchPackage.downloadFailed, { cause: lastError });
}

/**
 * What a failed download tells the user (#1398 reviews F1/F4).
 *
 * `persistArchive` uses this only while the failure still belongs to the
 * download, i.e. before the archive starts going to its destination; a save
 * that fails afterwards is the shell's failure and gets the generic save
 * sentence instead. The visible sentence comes from the text table — a
 * transport failure's own wording, such as Chromium's "Failed to fetch", is
 * English in a Chinese dialog — so that wording is demoted to `rawError`, which
 * only the technical-details block shows. A timeout the client phrased itself,
 * or a server error the client knows, keeps its more specific localized
 * sentence. A rejection that carries no readable text contributes no
 * `rawError` rather than "undefined" or "[object Object]".
 */
export function saveFailureDetail(reason: unknown, timeoutDetail?: string): { error: string; rawError?: string } {
  const raw = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "";
  // A refusal the stream itself can name keeps its advice above the fold: the
  // export task is gone (404) or the archive expired (410), which the generic
  // download sentence would bury in the details block (#1398 review).
  const status = reason instanceof ApiRequestError ? reason.status : undefined;
  const statusDetail = status === 404
    ? TEXT.researchPackage.taskMissing
    : status === 410
      ? TEXT.researchPackage.taskExpired
      : undefined;
  const error = timeoutDetail ?? statusDetail ?? taskErrorMessage(raw) ?? TEXT.researchPackage.downloadFailed;
  return { error, rawError: raw && raw !== error ? raw : undefined };
}
interface ExportFlash { id: number; tone: "success" | "error" | "neutral"; message: string; savedToken?: string; }

interface Props {
  client: ApiClient; request?: PackageRequest; detail?: SessionDetail;
  copyOwner?: string;
  copyGeneration?: number;
  copyResumed?: boolean;
  projects: Project[];
  onOpen: (session: string, copy?: CopyOpenGuard) => void;
  onRefresh: (verify?: (visible: readonly Session[] | undefined) => Promise<void>) => Promise<void>;
}
// A lost response must retry the same server operation. A different session
// or a different branch message has its own request id and polling lifetime.
const copyKey = (sessionId: string, messageId?: string) => JSON.stringify([sessionId, messageId ?? null]);
interface CopyTask {
  requestId: string;
  retryKey?: string;
  pending: boolean;
  copy?: CopyOperation;
  awaitingOpen?: boolean;
  error?: string;
}

function matchesReadyCopy(copy: CopyOperation | undefined, detail: Session): boolean {
  const snapshot = detail.researchSnapshot;
  return copy?.state === "ready" && copy.entrySessionId === detail.id
    && snapshot?.role === "research_copy" && snapshot.state === "ready"
    && !!snapshot.operationId && copy.id === snapshot.operationId;
}

/** What the copy line says, if anything. A ready copy is reached through 继续聊天,
 *  which navigates on its own, so there is deliberately no text and no second
 *  "open" affordance for that state (#1057). */
export function copyStatusLine(copy: CopyOperation | undefined, t: typeof TEXT.researchPackage): string | undefined {
  if (!copy || copy.state === "ready") return undefined;
  return copy.state === "copying" ? t.copying : copy.error ?? t.failed;
}
/**
 * The task failures the client can phrase itself (#1024). A failure that is not
 * named here keeps the server's wording, but only inside the details block: the
 * alert line must not be raw English in a Chinese dialog.
 */
export function taskErrorMessage(error?: string): string | undefined {
  if (!error) return undefined;
  const t = TEXT.researchPackage;
  const trimmed = error.trim();
  if (/exceeds the archive size limit/i.test(error)) return t.packageTooLarge;
  // The two sentences that reach here: the upload refusal from `inspect`/`import`
  // ("This file is not a valid research package: one of its metadata entries is over
  // the size limit.") and the export task's writer refusal ("A research package
  // cannot carry records.json larger than 64 MiB ...").
  if (/one of its metadata entries is over the size limit|cannot carry records\.json larger than/i.test(error)) return t.packageMetadataTooLarge;
  if (/^(Export task not found|Completed export not found)$/i.test(trimmed)) return t.taskMissing;
  if (/导出文件已过期|export (file )?(has )?expired/i.test(error)) return t.taskExpired;
  if (/服务重启时导出尚未完成/i.test(error)) return t.taskRestarted;
  // The export task fails with one of these when the session moved on after the
  // preview or while the archive was being written. Both mean "recalculate and
  // export again", so they share one localized sentence instead of collapsing
  // into 操作失败 with the server's wording behind 技术细节 (#1440 F3).
  if (/会话内容已更新|导出期间会话内容发生变化/.test(error)) return t.taskRevisionChanged;
  // The poll settles its own terminal answers with sentences from these same
  // dictionaries (a deleted task, the retry limit). Those are already the copy
  // the user must read, so they pass through instead of collapsing into 操作失败
  // with the real sentence demoted to 技术细节 (#1235 review 2, F9).
  return [t.exportMissing, t.exportPollingFailed, t.taskMissing, t.taskExpired, t.taskRestarted, t.failed, t.legacyUnavailable]
    .includes(trimmed) ? trimmed : undefined;
}

/**
 * Every omission the manifest carries is shown; `research-package-omissions.ts`
 * turns each entry into a row: the package's own text verbatim, with only the
 * dialog's family name beside it. The count the card prints is `items.length`,
 * never the number of rows that happen to be pretty: a package whose entries are
 * all reference-shaped must not read as complete.
 */

export function ResearchPackage({ client, copyOwner, copyGeneration, copyResumed, request, projects, detail: activeDetail, onOpen, onRefresh }: Props) {
  const t = TEXT.researchPackage;
  const [dialog, setDialog] = useState<"export" | "import" | "branch">();
  const [detail, setDetail] = useState<SessionDetail>();
  const [importProjectId, setImportProjectId] = useState("");
  const projectId = request?.kind === "import" ? importProjectId || request.projectId : request?.projectId;
  const [level, setLevel] = useState("necessary");
  // The export dialog offers both optional payloads the API understands. The
  const [graph, setGraph] = useState(false);
  const [preview, setPreview] = useState<PackagePreview>();
  /** The selection the visible preview was successfully computed for. The
   *  estimate may stay on screen while a new one is calculated (#1057), but
   *  only a preview whose selection still matches may authorize the export. */
  const [previewSelection, setPreviewSelection] = useState<string>();
  // Keyed by revision + size + selection: a new selection has to be confirmed
  // again, even when the reported size happens to be unchanged.
  const [acknowledgedLimitKey, setAcknowledgedLimitKey] = useState<string>();
  /** Every profile's preview from the one paired request: the two cards and the
   *  default selection's size line read the same measurement (#1629). */
  const [pair, setPair] = useState<PackagePreviewPair>();
  const [files, setFiles] = useState<string[]>();
  /** True while a preview for the current selection is in flight: the file list
   *  stays mounted and only the size line reports the recalculation (#1057). */
  const [estimating, setEstimating] = useState(false);
  /** The scope was deleted while the dialog was open: no preview will ever arrive. */
  const [scopeGone, setScopeGone] = useState(false);
  /** The level/options the last preview described. Only a change there may
   *  reset the list, because only then does the list itself change. */
  const previewScope = useRef("");
  /** How many times the pending answer has come back for this selection. A bounded
   *  wait turns the silent retry into a status line with a manual retry (#1024). */
  const pendingTries = useRef(0);
  /** The selection the pending budget belongs to, so a file tick restarts it. */
  const pendingScope = useRef("");
  const [previewStalled, setPreviewStalled] = useState(false);
  /** Bumped by the manual retry so the preview effect runs again. */
  const [previewNonce, setPreviewNonce] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [file, setFile] = useState<File>(), [inspection, setInspection] = useState<PackageInspection>();
  const [inspectedProject, setInspectedProject] = useState<string>();
  const [inspectNonce, setInspectNonce] = useState(0);
  const inspectAttempt = useRef("");
  // A new request may have the same client, project and file as a retired
  // one. Bind callbacks to the actual opening, including the render that
  // owns its selection, not to those reusable values.
  const [importScope, setImportScope] = useState<object>();
  const liveImport = useRef<object | undefined>(undefined);
  const ownsImport = () => importScope !== undefined && liveImport.current === importScope;
  /** Export callbacks belong to the client that opened them. A swap or unmount
   *  retires the visit before a late picker, submit, download or write can run. */
  const liveExport = useRef(true);
  const exportVisit = useRef(0);
  const exportAbort = useRef(new AbortController());
  const ownsExport = (visit: number) => liveExport.current && exportVisit.current === visit;
  useLayoutEffect(() => {
    liveExport.current = true;
    exportVisit.current += 1;
    if (exportAbort.current.signal.aborted) exportAbort.current = new AbortController();
    return () => {
      liveExport.current = false;
      exportVisit.current += 1;
      exportAbort.current.abort();
    };
  }, [client]);
  const [packageError, setError] = useState(""), [packageBusy, setBusy] = useState(false);
  /** Whether a dialog is on screen, for a callback that settles after it left. */
  const dialogRef = useRef(dialog);
  dialogRef.current = dialog;
  /** The selection the pair request belongs to: `undefined` is the default scope,
   *  an array is a custom file selection with its own preview request. */
  const filesRef = useRef(files);
  filesRef.current = files;
  /**
   * Closing is the user abandoning what the dialog was doing. Whatever it was
   * still holding — an inspection that failed, a preview that never came back —
   * belongs to that dialog: left in `error`, it is drawn on the page once the
   * dialog is gone, which reads as the cancel itself having failed.
   */
  function releaseImport() {
    liveImport.current = undefined;
    inspectAttempt.current = "";
    busyRef.current = false;
    setBusy(false);
    setDragging(false);
  }
  function close() {
    if (dialog === "import") {
      if (!ownsImport()) return;
      releaseImport();
    }
    setError(""); setDialog(undefined);
  }
  // The preview service's own sentence: shown under 技术细节/Technical details, never as
  // the visible lead, which stays localized (#1347 review).
  const [estimateError, setEstimateError] = useState("");
  const [exports, setExports] = useState<ExportRecord[]>([]);
  const [progressExpanded, setProgressExpanded] = useState(false);
  const [flashQueue, setFlashQueue] = useState<ExportFlash[]>([]);
  // A transient poll message ("retrying…"), kept apart from `error` so a poll
  // step never clears an error it did not set.
  const [exportNotice, setExportNotice] = useState("");
  const [messageId, setMessageId] = useState("");
  const readOnly = isEvidenceSessionReadOnly(activeDetail);
  const canContinue = activeDetail?.researchSnapshot?.role === "imported_snapshot" && activeDetail.researchSnapshot.state === "ready" && activeDetail.researchSnapshot.continuationAvailable === true;
  const retryKey = canContinue
    ? snapshotRetryKey(copyOwner, (activeDetail as SessionDetail & { copyRetryScope?: string }).copyRetryScope)
    : undefined;
  const branch = activeDetail?.conversationBranch;
  const [sourceTitle, setSourceTitle] = useState<string>();
  useEffect(() => {
    if (!branch?.sourceSessionId) { setSourceTitle(undefined); return; }
    let active = true;
    setSourceTitle(undefined);
    void getSession(client, branch.sourceSessionId)
      .then(source => { if (active) setSourceTitle(source.title?.trim() || undefined); })
      .catch(() => {});
    return () => { active = false; };
  }, [client, branch?.sourceSessionId]);
  // Acquire synchronously (two clicks can precede the next render). Updating
  // one task never replaces another task's timer or captures an old map.
  const [copies, setCopies] = useState(new Map<string, CopyTask>());
  const copyTasks = useRef(copies);
  const openedCopies = useRef<Array<{ operationId: string; projectId: string; sessionId: string; onlyMember: boolean; expiresAt: number }>>([]);
  const copyCancels = useRef(new Set<() => void>());
  const copyView = useRef({ sessionId: activeDetail?.id, request, client, copyOwner, copyGeneration, retryKey });
  useLayoutEffect(() => {
    const switched = copyView.current.sessionId !== activeDetail?.id
      || copyView.current.client !== client || copyView.current.copyOwner !== copyOwner
      || copyView.current.copyGeneration !== copyGeneration;
    copyView.current = { sessionId: activeDetail?.id, request, client, copyOwner, copyGeneration, retryKey };
    if (switched && dialogRef.current === "branch") close();
    // A different authenticated snapshot may reuse a local session id. Do not
    // let the previous task mutate this view, even if its POST returns late.
    if (canContinue && activeDetail) {
      const key = copyKey(activeDetail.id);
      const previous = copyTasks.current.get(key);
      if (previous && previous.retryKey !== retryKey) {
        const next = new Map(copyTasks.current);
        next.delete(key);
        copyTasks.current = next;
        setCopies(next);
      }
    }
  }, [activeDetail?.id, request, client, copyOwner, copyGeneration, retryKey, canContinue]);
  useLayoutEffect(() => {
    setCopies(copyTasks.current);
    return () => {
      copyTasks.current = new Map();
      openedCopies.current = [];
      for (const cancel of copyCancels.current) cancel();
      copyCancels.current.clear();
    };
  }, [client, copyOwner, copyGeneration]);
  // A list refresh or navigation request does not prove that the destination
  // opened. Consume the retry id only on the matching ready detail.
  useEffect(() => {
    const snapshot = activeDetail?.researchSnapshot;
    if (!activeDetail || snapshot?.role !== "research_copy" || snapshot.state !== "ready" || !snapshot.operationId) return;
    // After a reload the user may reach the copy through the sidebar before
    // retrying. Keep only a bounded, in-memory record of actual ready details.
    if (activeDetail.projectId && /^[a-f0-9]{64}$/.test(snapshot.operationId)) {
      const now = Date.now();
      const opened = { projectId: activeDetail.projectId, operationId: snapshot.operationId,
        sessionId: activeDetail.id,
        onlyMember: snapshot.sessionIds?.length === 1 && snapshot.sessionIds[0] === activeDetail.id,
        expiresAt: now + snapshotRetryLifetime };
      openedCopies.current = [opened, ...openedCopies.current.filter(item =>
        item.expiresAt > now && (item.projectId !== opened.projectId || item.operationId !== opened.operationId
          || item.sessionId !== opened.sessionId))].slice(0, 32);
    }
    let changed = false;
    const all = new Map(copyTasks.current);
    for (const [key, task] of all) {
      if (matchesReadyCopy(task.copy, activeDetail)) {
        clearSnapshotRetry(task.retryKey, task.requestId);
        all.delete(key);
        changed = true;
      }
    }
    if (!changed) return;
    copyTasks.current = all;
    setCopies(all);
  }, [activeDetail]);
  const branchMessage = request?.kind === "branch" && request.sessionId === activeDetail?.id && !readOnly
    ? request.messageId : undefined;
  const selectedCopy = activeDetail && (readOnly || branchMessage)
    ? copies.get(copyKey(activeDetail.id, branchMessage)) : undefined;
  const copy = selectedCopy?.copy;
  const resumed = useResumedCopy(client, activeDetail?.id,
    copyResumed && !selectedCopy ? retryKey : undefined, copyGeneration);
  // An open from the sidebar can precede the returning status read.
  const watching = copyResumed && retryKey && !selectedCopy && resumed
    && !openedCopies.current.some(item => item.operationId === resumed.operation.id
      && item.projectId === activeDetail?.projectId && item.sessionId === resumed.operation.entrySessionId
      && item.expiresAt > Date.now()) ? resumed : undefined;
  const progress = watching?.operation.state === "ready" ? t.copyReady
    : watching?.operation.state === "failed" ? t.copyRetryFailed
    : copyStatusLine(copy ?? watching?.operation, t);
  const busy = packageBusy || (dialog === "branch" && !!selectedCopy?.pending && !copy);
  const error = packageError || (!dialog || dialog === "branch" ? selectedCopy?.error : undefined);
  const branchReady = !!detail && detail.id === activeDetail?.id && !readOnly
    && !!messageId && messageId === branchMessage && !isEvidenceSessionReadOnly(detail);
  const busyRef = useRef(false);
  // Escape belongs to the dialog stack while this dialog is open: the surface
  // it is opened over — the panel's full screen — stands back, and the key
  // closes this dialog only.
  useTopmostEscapeWhileOpen(() => {
    // A dialog appended after this one in the document — one that has not
    // joined the stack yet — still owns the key.
    const panel = document.querySelector<HTMLElement>(".research-package-dialog");
    if ([...document.querySelectorAll('[role="dialog"]')].at(-1) !== panel) return;
    if (!busyRef.current && !busy) close();
  }, dialog !== undefined);
  const exportsRef = useRef<ExportRecord[]>([]);
  const flashTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const flashSeq = useRef(0);

  const patchExport = useCallback((id: string, patch: Partial<ExportRecord>) => {
    setExports(current => current.map(record => record.id === id ? { ...record, ...patch } : record));
  }, []);
  /** Toasts stack in the corner, as many as fit; each one retires on its own timer. */
  const pushFlash = useCallback((tone: ExportFlash["tone"], message: string, savedToken?: string) => {
    const id = (flashSeq.current += 1);
    setFlashQueue(current => [...current.slice(-3), { id, tone, message, savedToken }]);
    const timer = setTimeout(() => {
      flashTimers.current.delete(id);
      setFlashQueue(current => current.filter(flash => flash.id !== id));
    }, tone === "error" ? 8000 : 5000);
    flashTimers.current.set(id, timer);
  }, []);
  // A toast timer must not fire after the view is gone or the toast was dismissed
  // (#1235 review 2, F15).
  useEffect(() => () => { for (const timer of flashTimers.current.values()) clearTimeout(timer); flashTimers.current.clear(); }, []);
  const dismissFlash = useCallback((id: number) => {
    const timer = flashTimers.current.get(id);
    if (timer !== undefined) clearTimeout(timer);
    flashTimers.current.delete(id);
    setFlashQueue(current => current.filter(flash => flash.id !== id));
  }, []);

  useEffect(() => { exportsRef.current = exports; }, [exports]);

  /** The shell's durable list of finished exports (#1154): the dialog shows
   *  this session's rows from it, so closing the dialog — or restarting the app
   *  — no longer erases the package. */
  const historyBridge = exportHistoryBridge();
  const [history, setHistory] = useState<ExportHistoryRow[]>([]);
  const refreshHistory = useCallback(async () => {
    if (!historyBridge) return;
    try {
      setHistory(await historyBridge.list());
    } catch {
      setHistory([]);
    }
  }, [historyBridge]);

  // Save the completed archive to its destination. In the shell this is a write
  // bound to the token the dialog issued; in a plain browser it falls back to a
  // browser download (the browser's save prompt is that platform's destination
  // choice). Used for both auto-save and retry.
  const persistArchive = useCallback(async (record: ExportRecord) => {
    const visit = exportVisit.current;
    if (!ownsExport(visit)) return;
    patchExport(record.id, { phase: "saving" });
    /** True once the archive starts going to its destination. Before that a
     *  failure is a download failure; after it, it is a save failure, and the
     *  shell's own wording can name the destination path the renderer must not
     *  show (#1398 review F4). */
    let writing = false;
    try {
      const signal = exportAbort.current.signal;
      const response = await openExportStreamWithRetry(client, record.project, record.task, () => ownsExport(visit), signal);
      if (!ownsExport(visit)) return;
      const bridge = exportShellBridge();
      let savedToken: string | undefined;
      if (bridge && record.destinationToken && canStreamExport(bridge) && response.body) {
        writing = true;
        await writeExportStream(bridge, record.destinationToken, response.body, {
          level: record.level,
          projectId: record.project,
          recordId: record.id,
          sessionId: record.sessionId,
          sessionTitle: record.sessionTitle,
        }, () => ownsExport(visit), signal);
        if (!ownsExport(visit)) return;
        savedToken = record.destinationToken;
        await refreshHistory();
      } else if (bridge && record.destinationToken) {
        // An older shell without the streaming channels; the archive arrives as
        // one buffer, which is what this shell can accept. The buffer is read
        // before the write starts, so a failed read still counts as a download
        // failure.
        const archive = await (await readResearchPackageBlob(response)).arrayBuffer();
        if (!ownsExport(visit)) return;
        writing = true;
        await bridge.write(record.destinationToken, archive, {
          level: record.level,
          projectId: record.project,
          recordId: record.id,
          sessionId: record.sessionId,
          sessionTitle: record.sessionTitle,
        });
        if (!ownsExport(visit)) return;
        savedToken = record.destinationToken;
        await refreshHistory();
      } else {
        const blob = await readResearchPackageBlob(response);
        if (!ownsExport(visit)) return;
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a"); anchor.href = url; anchor.download = record.task.filename;
        document.body.append(anchor); anchor.click(); anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      if (!ownsExport(visit)) return;
      patchExport(record.id, { phase: "saved", savedToken });
      pushFlash("success", TEXT.researchPackage.exportSaved, savedToken);
    } catch (reason) {
      if (!ownsExport(visit)) return;
      let timeoutDetail: string | undefined;
      if (reason instanceof ResearchPackageDownloadStalledError) {
        timeoutDetail = TEXT.researchPackage.exportDownloadStalled;
      } else if (reason instanceof ResearchPackageDownloadStartTimeoutError) {
        timeoutDetail = TEXT.researchPackage.exportDownloadStartTimeout;
      }
      // A download failure gets the localized download sentence with the raw
      // wording kept for the details block. Once the write has begun, the shell
      // said what happened and may have named a path: only the generic save
      // sentence is shown, and no raw wording is recorded (#1398 review F4).
      // The row and the toast beside it read the same sentence, so one failure
      // never gets two explanations (#1398 review, HongyeZhou).
      const detail = writing
        ? { error: timeoutDetail ?? TEXT.researchPackage.exportSaveFailed, rawError: undefined }
        : saveFailureDetail(reason, timeoutDetail);
      patchExport(record.id, { phase: "save-failed", ...detail });
      pushFlash("error", detail.error);
    }
  }, [client, detail?.id, patchExport, pushFlash, refreshHistory, request?.sessionId]);
  // The polling tick keeps one timer and must not restart when a save
  // callback identity changes; it reads the latest through this ref.
  const persistArchiveRef = useRef(persistArchive);
  useEffect(() => { persistArchiveRef.current = persistArchive; }, [persistArchive]);

  // Poll every packaging task until it is terminal, then auto-save on
  // completion. One tick handles all active tasks, and each task keeps its own
  // failure count through exportPollStep, so a deleted task (404) and the
  // legacy outage each settle that task instead of spinning forever.
  useEffect(() => {
    let cancelled = false;
    const visit = exportVisit.current;
    const current = () => !cancelled && ownsExport(visit);
    let timer: ReturnType<typeof setTimeout>;
    const settle = async (record: ExportRecord, task: ExportOperation): Promise<void> => {
      if (!current()) return;
      if (task.status === "completed") { patchExport(record.id, { task }); await persistArchiveRef.current({ ...record, task }); }
      else if (task.status === "canceled") { patchExport(record.id, { task, phase: "canceled" }); pushFlash("neutral", TEXT.researchPackage.exportCanceled); }
      else { const message = taskErrorMessage(task.error); patchExport(record.id, { task, phase: "pack-failed", error: message ?? TEXT.researchPackage.failed, rawError: task.error }); pushFlash("error", message ?? TEXT.researchPackage.failed); }
    };
    const tick = async () => {
      if (!current()) return;
      const active = exportsRef.current.filter(record => record.phase === "packaging" && (record.task.status === "queued" || record.task.status === "running"));
      for (const record of active) {
        if (!current()) return;
        try {
          const next = await readExport(client, record.project, record.task.id, AbortSignal.timeout(EXPORT_STATUS_REQUEST_TIMEOUT_MS));
          if (!current()) return;
          const step = exportPollStep(record.project, record.task, record.failures, { ok: true, task: next }, t);
          patchExport(record.id, { failures: step.failures, task: step.task.task });
          setExportNotice(step.error);
          if (step.terminate) await settle(record, step.task.task);
        } catch (reason) {
          if (!current()) return;
          const step = exportPollStep(record.project, record.task, record.failures, { ok: false, reason }, t);
          patchExport(record.id, { failures: step.failures, task: step.task.task });
          setExportNotice(step.error);
          if (step.terminate) await settle(record, step.task.task);
        }
      }
      timer = setTimeout(tick, 1000);
    };
    timer = setTimeout(tick, 1000);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [client, patchExport, pushFlash]);

  const requestClient = useRef(client);
  useLayoutEffect(() => {
    const swapped = requestClient.current !== client;
    requestClient.current = client;
    if (dialogRef.current === "import") {
      releaseImport();
      setDialog(undefined);
      setError("");
    } else if (dialogRef.current === "export") {
      setDialog(undefined);
      setError("");
    }
    const scope = request?.kind === "import" ? {} : undefined;
    liveImport.current = scope;
    setImportScope(scope);
    if (!request) return;
    if (swapped && request.kind === "export") return;
    const view = copyView.current;
    if (request.kind === "branch" && view.sessionId !== undefined && request.sessionId !== view.sessionId) return;
    let active = true;
    const current = () => active && (!scope || liveImport.current === scope)
      && (request.kind !== "branch" || copyView.current === view);
    setImportProjectId(""); setInspectedProject(undefined);
    setDialog(request.kind); setDetail(undefined); setPreview(undefined); setPreviewSelection(undefined); setEstimating(false); previewScope.current = ""; setPair(undefined); setScopeGone(false); setError(""); setFiles(undefined); setFile(undefined); setInspection(undefined); setLevel("necessary"); setGraph(false); setAcknowledgedLimitKey(undefined); setMessageId(request.messageId ?? "");
    // Every open starts a fresh bounded wait: a stalled preview from the previous
    // open must not greet the user as already exhausted (#1235 review 2, F11).
    pendingTries.current = 0; pendingScope.current = ""; setPreviewStalled(false);
    if (request.sessionId) void getSession(client, request.sessionId).then(value => { if (current() && liveExport.current) setDetail(value); }).catch(reason => { if (current() && liveExport.current) setError(reason?.status === 404 ? t.sourceUnavailable : String(reason.message ?? reason)); });
    return () => {
      active = false;
      liveImport.current = undefined;
    };
  }, [client, request]);

  useEffect(() => {
    if (!dialog) return;
    const previous = document.activeElement as HTMLElement | null;
    const panel = document.querySelector<HTMLElement>(".research-package-dialog");
    panel?.querySelector<HTMLElement>("button:not(:disabled), input:not(:disabled), select")?.focus();
    const onKey = (event: KeyboardEvent) => {
      if ([...document.querySelectorAll('[role="dialog"]')].at(-1) !== panel) return;
      if (event.key !== "Tab" || !panel) return;
      const items = [...panel.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled), summary")];
      const first = items[0], last = items.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("keydown", onKey); previous?.focus(); };
  }, [dialog]);

  useEffect(() => {
    if (dialog !== "export") return;
    void refreshHistory();
  }, [dialog, refreshHistory]);

  useEffect(() => {
    if (dialog !== "export" || !detail || !projectId) return;
    let active = true;
    // One request feeds the cards and the default selection's size line. The pair
    // is a single measurement on one revision, so the numbers the dialog compares
    // were produced by the same rule; two independent requests sampled different
    // record bytes and could even land on different revisions (#1629).
    let timer: ReturnType<typeof setTimeout> | undefined;
    let tries = 0;
    const load = () => {
      // The wait belongs to the default selection's line; a custom file selection
      // has its own request and budget below.
      if (filesRef.current === undefined) { setEstimating(true); setPreviewStalled(false); }
      void packagePreviewPair(client, projectId, detail.id).then(result => {
        if (!active || !liveExport.current) return;
        setPair(result);
        if (filesRef.current === undefined) { setEstimating(false); setPreviewStalled(false); }
      }).catch(reason => {
        if (!active || !liveExport.current) return;
        if (reason?.code === "EXPORT_PREVIEW_PENDING") {
          // The paired request waits through a bounded number of pending answers and
          // keeps exactly one timer, so a permanently pending preview stops asking
          // instead of outliving the selected preview's budget (#1440 F2). The manual
          // retry bumps previewNonce, which restarts it with a fresh budget.
          tries += 1;
          if (tries >= PREVIEW_PENDING_LIMIT) {
            if (filesRef.current === undefined) { setPreviewStalled(true); setEstimating(false); }
            return;
          }
          timer = setTimeout(load, PREVIEW_PENDING_RETRY_MS);
          return;
        }
        if (filesRef.current !== undefined) return;
        // The default selection has no other preview to fall back to, so report the
        // failure the same way the selection preview used to.
        setEstimating(false);
        if (reason?.status === 404 || reason?.code === "EXPORT_PREVIEW_RESOURCE_DELETED") {
          // A deleted scope is final: drop what the dialog was showing so no stale
          // pair authorizes an export, and stop promising a size (#1629 review 2).
          setScopeGone(true); setPair(undefined); setPreview(undefined); setPreviewSelection(undefined);
          setError(t.sourceUnavailable);
        } else { setError(t.estimateFailed); setEstimateError(String(reason?.message ?? reason)); }
      });
    };
    load();
    return () => { active = false; clearTimeout(timer); };
  }, [client, dialog, detail?.id, projectId, previewNonce]);
  useEffect(() => {
    if (dialog !== "export" || !detail) return;
    // A custom file selection is previewed by its own request below. Without one the
    // visible estimate is the paired profile for the current level and graph toggle,
    // so the line and the card never quote two numbers for one scope (#1629).
    if (files !== undefined) return;
    const paired = level === "necessary" ? pair?.necessary
      : graph ? pair?.completeWithMemoryGraph : pair?.complete;
    if (!paired) return;
    // The pair already describes this level/options scope, so a later file tick
    // must not blank the list as if the scope itself had changed (#1057).
    previewScope.current = `${level}|${graph}`;
    setPreview(paired);
    setPreviewSelection(previewSelectionKey(detail.id, level, graph, undefined));
    setEstimating(false);
    setPreviewStalled(false);
  }, [dialog, detail, pair, level, graph, files]);
  useEffect(() => {
    if (dialog !== "export" || !detail || !projectId) return;
    // The paired answer owns the default selection; only a custom file selection
    // needs its own preview request (and its own pending budget).
    if (files === undefined) return;
    let active = true; let timer: ReturnType<typeof setTimeout>;
    // Ticking a workspace file must not blank the dialog: the list stays mounted and
    // only the size line says it is recalculating (#1057). The pending budget is
    // keyed on the whole selection, so a changed file set starts it over without
    // touching what is already on screen.
    const scope = `${level}|${graph}`;
    if (previewScope.current !== scope) {
      previewScope.current = scope;
      setPreview(undefined);
      setPreviewSelection(undefined);
    }
    const selection = previewSelectionKey(detail.id, level, graph, files);
    if (pendingScope.current !== selection) {
      pendingScope.current = selection;
      pendingTries.current = 0;
      setPreviewStalled(false);
    }
    setEstimating(true); setError(""); setEstimateError("");
    const load = () => { void packagePreview(client, projectId, detail.id, level, false, graph && level === "complete", files).then(value => {
      if (!active) return;
      pendingTries.current = 0; setPreviewStalled(false);
      // Record what this successful answer describes. A later failure keeps the
      // estimate on screen, but the stale selection no longer authorizes export.
      setPreview(value); setPreviewSelection(selection); setEstimating(false); setEstimateError("");
    }).catch(reason => {
      if (!active) return;
      if (reason?.code === "EXPORT_PREVIEW_PENDING") {
        // The server says the preview is still being computed. Keep retrying for a
        // bounded wait, then stop and say so: a permanently disabled button with no
        // status line is what #1024 reports.
        pendingTries.current += 1;
        if (pendingTries.current >= PREVIEW_PENDING_LIMIT) { setPreviewStalled(true); setEstimating(false); }
        else { setEstimating(true); timer = setTimeout(load, PREVIEW_PENDING_RETRY_MS); }
      } else if (reason?.status === 404) {
        setEstimating(false); setError(t.sourceUnavailable);
      } else {
        // A failed estimate is not a raw service sentence on screen: the lead is
        // localized and the service's own text moves under the technical details.
        setEstimating(false); setError(t.estimateFailed); setEstimateError(String(reason?.message ?? reason));
      }
    }); }; load();
    return () => { active = false; clearTimeout(timer); };
  }, [client, dialog, detail?.id, projectId, level, graph, files, previewNonce]);
  function packageFailure(reason: unknown): string {
    // Both refusals carry a code. Fall back to the server sentence when the code was lost.
    const code = (reason as { code?: string } | undefined)?.code;
    const message = reason instanceof Error ? reason.message : String(reason);
    const tooLarge = code === "RESEARCH_PACKAGE_TOO_LARGE" || code === "PAYLOAD_TOO_LARGE"
      || message === "Research package exceeds the archive size limit";
    const metadataTooLarge = code === "RESEARCH_PACKAGE_METADATA_TOO_LARGE"
      || /one of its metadata entries is over the size limit|cannot carry records\.json larger than/i.test(message);
    return metadataTooLarge ? t.packageMetadataTooLarge : tooLarge ? t.packageTooLarge : message;
  }
  async function perform(action: () => Promise<void>, current: () => boolean = () => true) {
    // Acquire before React can disable the button. A retired task must not
    // release a lock acquired by the next import.
    if (!current() || busyRef.current) return;
    busyRef.current = true; setBusy(true); setError("");
    try { await action(); }
    catch (reason) { if (current()) setError(packageFailure(reason)); }
    finally { if (current()) { busyRef.current = false; setBusy(false); } }
  }
  function selectImportFile(selected?: File) {
    if (!canUseImport()) return;
    setFile(selected);
    setInspection(undefined);
    setInspectedProject(undefined);
    inspectAttempt.current = "";
    if (selected && projectId) inspectSelected(selected, projectId);
  }
  function inspectSelected(selected: File, destination: string) {
    if (!ownsImport() || busyRef.current) return;
    const key = `${selected.name}:${selected.size}:${selected.lastModified}:${destination}:${inspectNonce}`;
    inspectAttempt.current = key;
    void perform(async () => {
      const next = await inspectPackage(client, destination, selected);
      if (!ownsImport()) return;
      setInspection(next);
      setInspectedProject(destination);
    }, ownsImport);
  }
  useEffect(() => {
    // File selection can happen before the inbox project id is known. Inspect
    // once the destination exists so the import button does not stay disabled.
    // A failed inspect must not restart just because the busy flag settled.
    if (dialog !== "import" || !ownsImport() || !file || !projectId || inspection) return;
    const key = `${file.name}:${file.size}:${file.lastModified}:${projectId}:${inspectNonce}`;
    if (inspectAttempt.current === key) return;
    inspectSelected(file, projectId);
  }, [client, dialog, file, importScope, inspection, inspectNonce, projectId]);
  // An input or button captured before another file was selected must not
  // dispatch against the new selection, even in the same dialog.
  const importControls = useRef<(() => boolean) | null>(null);
  function canUseImport(): boolean {
    return importControls.current === canUseImport && ownsImport() && !busyRef.current;
  }
  useLayoutEffect(() => {
    importControls.current = dialog === "import" && !busy ? canUseImport : null;
    return () => { importControls.current = null; };
  });
  // Bound one request (including JSON decoding) or the final list refresh.
  // A caller that ignores the signal must not keep the button locked or let
  // a late result navigate after a retry.
  async function copyStep<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const cancel = () => controller.abort(new Error(t.copyPollingFailed));
    const timer = setTimeout(cancel, COPY_STEP_TIMEOUT_MS);
    copyCancels.current.add(cancel);
    try {
      return await new Promise<T>((resolve, reject) => {
        controller.signal.onabort = () => reject(controller.signal.reason);
        run(controller.signal).then(resolve, reject);
      });
    } finally {
      clearTimeout(timer);
      controller.signal.onabort = null;
      copyCancels.current.delete(cancel);
    }
  }
  async function copyResearch(id?: string) {
    const source = id ? detail : activeDetail;
    const view = copyView.current;
    if (!source || source.id !== view.sessionId || busyRef.current) return;
    if (client !== view.client || copyOwner !== view.copyOwner
      || copyGeneration !== view.copyGeneration || retryKey !== view.retryKey) return;
    if (id ? !branchReady || id !== messageId || dialogRef.current !== "branch" || request !== view.request : !canContinue) return;
    const key = copyKey(source.id, id);
    let prior = copyTasks.current.get(key);
    // Only the explicit click may adopt an observed receipt. Recheck the live
    // slot first so an expired or replaced id can never open the old target.
    if (!id && !prior && watching && retryKey && peekSnapshotRetry(retryKey)?.requestId === watching.requestId) {
      if (watching.operation.state === "ready") {
        prior = { copy: watching.operation, requestId: watching.requestId, retryKey, pending: false, awaitingOpen: true };
      } else if (watching.operation.state === "failed") {
        clearSnapshotRetry(retryKey, watching.requestId);
      }
    }
    if (prior?.pending) return;
    const unopened = !id && prior?.awaitingOpen ? prior.copy : undefined;
    // A same-id retry must keep the verified ready receipt. Dropping it would
    // hide the destination from a later matching open, and a late failure
    // could then restore the already consumed request id.
    const storageKey = id ? undefined : retryKey;
    const retry = beginSnapshotRetry(storageKey, prior?.requestId);
    let task: CopyTask = {
      requestId: retry.requestId,
      ...(storageKey ? { retryKey: storageKey } : {}),
      pending: true,
      ...(prior?.copy?.state === "ready" ? { copy: prior.copy } : {}),
    };
    const current = () => copyTasks.current.get(key) === task;
    const publish = (next?: CopyTask) => {
      const all = new Map(copyTasks.current);
      if (next) { task = next; all.set(key, task); }
      else all.delete(key);
      copyTasks.current = all;
      setCopies(all);
    };
    const fail = (message: string, terminal = false) => {
      // Ambiguous POST/GET failures must not allocate a second durable copy.
      // A verified ready receipt stays on the task so a later matching open
      // can retire this retry id without treating a list refresh as adoption.
      if (terminal) clearSnapshotRetry(task.retryKey, task.requestId);
      publish({
        pending: false,
        error: message,
        requestId: terminal ? crypto.randomUUID() : task.requestId,
        ...(storageKey ? { retryKey: storageKey } : {}),
        ...(!terminal && task.copy?.state === "ready" ? { copy: task.copy } : {}),
        ...(!terminal && unopened ? { awaitingOpen: true } : {}),
      });
    };
    const matches = (value: CopyOperation & { requestId?: string }) => value.sourceSessionId === source.id
      && value.sourceMessageId === id && !!value.id
      && (value.requestId === undefined || value.requestId === task.requestId)
      && (!prior?.copy || prior.copy.id === value.id);
    const guard = (copy: CopyOperation): CopyOpenGuard => ({
      sourceId: source.id,
      matches: destination => destination.archivedAt === undefined
        && destination.projectId === source.projectId && matchesReadyCopy(copy, destination)
        && (id ? destination.conversationBranch?.sourceSessionId === source.id
          && destination.conversationBranch?.sourceMessageId === id : !destination.conversationBranch),
    });
    publish(task);
    try {
      // Only a user click with an existing stored id can enter this path.
      // The synchronous lock above also covers a double click during digest.
      if (storageKey && retry.recovered && !prior?.copy && openedCopies.current.some(item =>
        item.projectId === source.projectId && item.expiresAt > Date.now())) {
        const expected = await copyStep(() => snapshotOperationId(source.id, task.requestId)).catch(() => undefined);
        if (!current()) return;
        if (copyView.current !== view) return publish(prior);
        const visited = openedCopies.current.filter(item => item.projectId === source.projectId
          && item.operationId === expected && item.expiresAt > Date.now());
        let opened = visited.length === 1 && visited[0]!.onlyMember;
        // A group may contain other sessions from the same copy operation.
        // Resolve its actual entry before replacing a lost request id.
        if (expected && !opened && visited.length) {
          const receipt = await copyStep(signal => readCopy(client, source.id, expected, signal)).catch(() => undefined);
          if (!current()) return;
          if (copyView.current !== view) return publish(prior);
          opened = !!receipt && matches(receipt) && receipt.id === expected && receipt.state === "ready"
            && visited.some(item => item.sessionId === receipt.entrySessionId && item.expiresAt > Date.now());
        }
        const requestId = finishSnapshotCheck(storageKey, task.requestId, opened);
        if (!requestId) return publish();
        if (requestId !== task.requestId) publish({ ...task, requestId });
      }
      // onOpen is fire-and-forget. If the previous navigation never loaded a
      // matching detail, retry that destination without creating another copy.
      if (unopened?.entrySessionId) {
        const target = unopened.entrySessionId;
        let destination: SessionDetail;
        try {
          destination = await copyStep(() => getSession(client, target));
        } catch (reason) {
          if (!current()) return;
          // A late failure from a previous visit cannot retire the stored
          // request. The current view must confirm deletion on its own.
          if (copyView.current !== view) return publish(prior);
          // Only a missing destination ends this attempt. Never create a new
          // copy in the same click or rotate on a permission/transport failure.
          if (reason instanceof ApiRequestError && (reason.status === 404 || reason.status === 410)) {
            return fail(t.copyMissing, true);
          }
          return fail(packageFailure(reason));
        }
        if (!current()) return;
        if (copyView.current !== view) return publish(prior);
        const owner = guard(unopened);
        if (!owner.matches(destination)) return fail(t.failed);
        publish({ ...task, pending: false, awaitingOpen: true });
        if (copyView.current === view) onOpen(target, owner);
        return;
      }
      let operation = await copyStep(signal => startCopy(client, source.id, task.requestId, id, signal));
      if (!current()) return;
      if (!matches(operation)) return fail(t.failed);
      if (id && operation.state !== "failed" && copyView.current === view) setDialog(undefined);
      let failures = 0;
      if (operation.state === "copying") publish({ ...task, copy: operation });
      while (operation.state === "copying") {
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); copyCancels.current.delete(done); resolve(); };
          const timer = setTimeout(done, failures ? 3000 : 1000);
          copyCancels.current.add(done);
        });
        if (!current()) return;
        let step: CopyPollStep;
        try {
          const next = await copyStep(signal => readCopy(client, source.id, operation.id, signal));
          if (!current()) return;
          if (next.id !== operation.id || !matches(next)) return fail(t.failed);
          step = copyPollStep(operation, failures, { ok: true, copy: next }, t);
        } catch (reason) {
          if (!current()) return;
          step = copyPollStep(operation, failures, { ok: false, reason }, t);
        }
        if (!step.copy) return fail(step.error || t.failed);
        failures = step.failures;
        operation = step.copy;
      }
      if (operation.state === "failed") return fail(operation.error ?? t.failed, true);
      if (operation.state !== "ready" || !operation.entrySessionId || operation.entrySessionId === source.id) return fail(t.failed);
      // The user may already have opened this destination from the sidebar
      // while the POST or poll was still outstanding. A sibling from the same
      // operation is insufficient now that we know the exact entry session.
      const alreadyOpened = !id && openedCopies.current.some(item => item.projectId === source.projectId
        && item.operationId === operation.id && item.sessionId === operation.entrySessionId && item.expiresAt > Date.now());
      if (alreadyOpened) clearSnapshotRetry(task.retryKey, task.requestId);
      // Consume before refreshing so even a failed refresh cannot revive it.
      publish(alreadyOpened ? undefined : { ...task, pending: true, copy: operation });
      // Refresh the list for background successes as well. Only the initiating
      // view may navigate, even if the user switched away and back meanwhile.
      // A historical receipt outlives its destination. A missing list row
      // alone cannot retire the request id. Only the destination's own
      // 404/410 may do that, and only on a later click may we create again.
      const entry = operation.entrySessionId;
      const owner = guard(operation);
      let removed = false;
      await copyStep(signal => onRefresh(async visible => {
        if (signal.aborted || !current() || copyView.current !== view) return;
        const listed = visible?.find(row => row.id === entry);
        let destination = listed;
        if (!destination) {
          try { destination = await getSession(client, entry); }
          catch (reason) {
            if (reason instanceof ApiRequestError && (reason.status === 404 || reason.status === 410)) {
              removed = true;
              return;
            }
            throw reason;
          }
        }
        // If the list succeeded but disagrees with the detail, keep the
        // source selected until both agree on an explicit retry.
        if ((visible && !listed) || !owner.matches(destination)) {
          throw new Error(t.copyPollingFailed);
        }
      }));
      if (!current()) return;
      if (removed) return copyView.current === view ? fail(t.copyMissing, true) : fail(t.copyPollingFailed);
      publish(id && copyView.current !== view ? undefined : { ...task, pending: false, awaitingOpen: true });
      if (copyView.current === view) onOpen(operation.entrySessionId, owner);
    } catch (reason) {
      if (current()) fail(packageFailure(reason));
    }
  }
  // Settle the record from what the server actually did. `cancel` returns a
  // terminal task unchanged, so a cancel that raced completion must not replace
  // a successful package with "canceled" (or claim a cancellation that never
  // happened).
  async function cancelOne(record: ExportRecord) {
    const visit = exportVisit.current;
    if (!ownsExport(visit)) return;
    try {
      const next = await cancelExport(client, record.project, record.id);
      if (!ownsExport(visit)) return;
      if (next.status === "canceled") {
        patchExport(record.id, { task: next, phase: "canceled" });
        pushFlash("neutral", t.exportCanceled);
      } else if (next.status === "completed") {
        // Packaging finished first: keep the package and go straight to saving.
        const completed = { ...record, task: next };
        patchExport(record.id, { task: next });
        await persistArchiveRef.current(completed);
      } else if (next.status === "failed") {
        patchExport(record.id, { task: next, phase: "pack-failed", error: taskErrorMessage(next.error) ?? t.failed, rawError: next.error });
        pushFlash("error", taskErrorMessage(next.error) ?? t.failed);
      } else {
        patchExport(record.id, { task: next });
      }
    } catch (reason) { if (ownsExport(visit)) setError(reason instanceof Error ? reason.message : String(reason)); }
  }
  async function openLocation(token: string) {
    const bridge = exportShellBridge();
    if (bridge) { try { await bridge.showInFolder(token); } catch { /* reveal is best-effort */ } }
  }
  function retrySave(record: ExportRecord) { if (ownsExport(exportVisit.current)) void persistArchiveRef.current(record); }

  /** The dialog's rows are this session's only. */
  /** The session the open dialog packages; without one there is no list to
   *  scope to, rather than every session's packages. */
  const dialogSessionId = request?.sessionId ?? detail?.id;
  const sessionHistory = dialogSessionId === undefined
    ? []
    : history.filter(row => row.sessionId === dialogSessionId);

  async function revealHistory(row: ExportHistoryRow) {
    if (!historyBridge) return;
    try {
      const result = await historyBridge.reveal(row.token);
      if (result.missing) await refreshHistory();
    } catch { await refreshHistory(); }
  }

  async function forgetHistory(row: ExportHistoryRow) {
    if (!historyBridge) return;
    try { await historyBridge.forget(row.id); } finally { await refreshHistory(); }
  }
  /** Cancel only while the server task can still be cancelled — not while the
   *  archive is already being written to its destination. */
  const canCancel = (record: ExportRecord): boolean =>
    record.phase === "packaging" && (record.task.status === "queued" || record.task.status === "running");

  const activeExports = exports.filter(record => record.phase === "packaging" || record.phase === "saving");
  const finishedExports = exports.filter(record => record.phase === "saved" || record.phase === "save-failed" || record.phase === "pack-failed");

  // The only omission number derivable from this payload: files the user unticked
  // (or that the server did not select), never an invented version count (#1057).
  const excludedWorkspaceFiles = preview
    ? preview.files.filter(item => files ? !files.includes(item.path) : item.selected === false).length
    : 0;
  const allFilesSelected = preview ? preview.files.length > 0 && excludedWorkspaceFiles === 0 : false;
  // A ready copy is reached through 继续聊天, which navigates as soon as the copy
  // exists; a second permanent "open" entry point only duplicated it (#1057).
  // The cap and the exact tar size come from the preview response, so this gate
  // matches what the server refuses on instead of re-deriving an estimate.
  const limitBytes = preview?.maxBytes;
  const archiveBytes = preview?.archiveBytes ?? preview?.estimatedBytes;
  // The two cards answer "is complete bigger than necessary?", so they may only be
  // read together when both parts of the paired answer carry the same defined
  // revision — and when that revision is still the one the visible selection
  // describes. A mismatch means the evidence moved (import then re-export), and
  // sizes measured on two revisions are not comparable (#1629).
  const pairRevision = pair?.revision ?? pair?.necessary?.revision;
  const cardsComparable = pairRevision !== undefined
    && pair?.necessary?.revision === pairRevision && pair?.complete?.revision === pairRevision
    && (preview?.revision === undefined || preview.revision === pairRevision);
  const overLimit = limitBytes !== undefined && archiveBytes !== undefined && archiveBytes > limitBytes;
  const selectionKey = previewSelectionKey(detail?.id ?? "", level, graph, files);
  const previewMatchesSelection = preview !== undefined && previewSelection === selectionKey;
  // The acknowledgment belongs to the selection as well as to the size: an
  // over-cap confirmation for one file set must not authorize a different one
  // the user has never seen warned about (#1440 F4).
  const limitKey = overLimit ? `${preview?.revision ?? ""}:${archiveBytes}:${selectionKey}` : undefined;
  const overLimitAcknowledged = limitKey !== undefined && acknowledgedLimitKey === limitKey;
  const blockedByLimit = overLimit && !overLimitAcknowledged;
  const formatLimit = (bytes: number) => formatBytes(bytes);
  // Every manifest entry becomes a row, and the summary counts all of them: a
  // package whose entries are all reference-shaped must not read as complete.
  const importOmissions = inspection
    ? omissionRows(inspection.manifest.omissions, t.omissionText)
    : [];
  // A copy whose package declared an immutable payload it did not carry may still
  // be continued, so `canContinue` stays true — but the panel must not read as a
  // clean import: it names what is missing instead (#1532).
  const missingEvidence = activeDetail?.researchSnapshot?.continuationDowngraded === true
    ? omissionRows(activeDetail.researchSnapshot.missingImmutableEvidence ?? [], t.omissionText)
    : [];
  return <>
    {readOnly ? <div className="research-package-resume"><div><strong>{t.readOnlyTitle}</strong><p className="research-package-notice">{canContinue ? t.readOnly : t.continueUnavailable}</p>{missingEvidence.length ? <div className="research-package-degraded" role="status"><p className="research-package-notice">{t.continuationDowngraded(missingEvidence.length)}</p><ul aria-label={t.continuationDowngraded(missingEvidence.length)} className="research-package-degraded-list" tabIndex={0}>{missingEvidence.map((row) => <li key={row.key} title={row.hint}>{row.label}</li>)}</ul></div> : null}</div><button className="primary-button" disabled={!canContinue || busy || !!selectedCopy?.pending} onClick={() => void copyResearch()} type="button">{t.continue}</button></div> : null}
    {branch ? <div className="research-package-source">{t.contextFrom} <button aria-label={t.source} onClick={() => onOpen(branch.sourceSessionId)} type="button">{sourceTitle ?? t.source}</button></div> : null}
    {progress !== undefined ? <div className="research-package-status" role="status">{progress}</div> : null}
    {activeExports.length > 0 || flashQueue.length ? <div className="research-toast-stack">
      {activeExports.length > 0 ? <div className="research-toast is-neutral research-export-progress" role="status"><span aria-hidden="true" className="spinner" /><div className="research-export-summary"><button className="research-package-progress-toggle" onClick={() => setProgressExpanded(value => !value)} type="button">{t.exportsInProgress(activeExports.length)}</button>{activeExports.length === 1 ? <><span className="research-export-stage">{exportStageLabel(activeExports[0]!, t)}</span><ExportProgressBar record={activeExports[0]!} /></> : null}</div>{progressExpanded ? <ul className="research-package-progress-list">{activeExports.map(record => <li key={record.id}><span>{record.task.filename}</span><span className="research-export-stage">{exportPercent(record) !== undefined ? `${exportPercent(record)}% · ${exportStageLabel(record, t)}` : exportStageLabel(record, t)}</span>{canCancel(record) ? <button onClick={() => void cancelOne(record)} type="button">{TEXT.menu.cancel}</button> : null}</li>)}</ul> : null}</div> : null}
      {flashQueue.map(flash => <div className={`research-toast is-${flash.tone}`} key={flash.id} role="status">
      <span aria-hidden="true" className="research-toast-icon">{flash.tone === "success" ? <svg fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="14"><path d="M4 12.5l5 5L20 6.5" /></svg> : flash.tone === "error" ? <svg fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="14"><path d="M6 6l12 12M18 6L6 18" /></svg> : <svg fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="14"><circle cx="12" cy="12" r="9" /><path d="M12 8v5M12 16.5v.5" /></svg>}</span>
      <span className="research-toast-text">{flash.message}</span>
      {flash.savedToken ? <button className="research-toast-action" onClick={() => void openLocation(flash.savedToken!)} type="button">{t.openLocation}</button> : null}
      <button aria-label={TEXT.toast.dismiss} className="research-toast-close" onClick={() => dismissFlash(flash.id)} type="button">×</button>
    </div>)}</div> : null}
    {!dialog && (error || exportNotice) ? <p role="alert" className="research-package-error">{error || exportNotice}</p> : null}
    {dialog ? withBodyPortal(<div className="modal-backdrop" onClick={() => !busy && close()}><section className={`modal-panel research-package-dialog${dialog === "import" ? " is-import" : ""}`} role="dialog" aria-modal="true" aria-labelledby="research-package-title" onClick={event => event.stopPropagation()}>
      <header className="modal-header"><h2 id="research-package-title">{dialog === "export" ? t.export : dialog === "import" ? t.import : t.branch}</h2><div className="research-dialog-tools"><button className="modal-close" aria-label={TEXT.dialog.close} disabled={busy} onClick={() => close()} type="button">×</button></div></header>
      <div className="modal-body">
        {dialog === "export" ? <>
          <p className="research-dialog-lede">{t.evidenceOnly}</p>
          <p className="research-field-label">{t.exportTypes}</p>
          <div className="research-package-profiles">{profileValues.map(value => {
            const card = value === "necessary" ? pair?.necessary : pair?.complete;
            return <button key={value} aria-pressed={level === value} className={level === value ? "is-selected" : ""} onClick={() => { setLevel(value); setFiles(undefined); if (value !== "complete") { setGraph(false); } }} type="button">
              <span className="research-profile-heading"><span className="research-profile-icon" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">{value === "necessary" ? <><path d="M7 3h7l4 4v14H7zM14 3v5h4M10 12h5M10 16h5" /></> : <><rect x="4" y="6" width="16" height="15" rx="2" /><path d="M8 6V3h8v3M4 11h16M10 15h4" /></>}</svg></span><strong>{value === "necessary" ? t.necessary : t.complete}</strong></span>
              <span className="research-profile-badges">{(value === "necessary"
                ? [t.badgeConversation, t.badgeCurrentFiles, t.badgeDependencies]
                : [t.badgeConversation, t.badgeFileVersions, t.badgeHistory]).map(badge => <span className="research-badge" key={badge}>{badge}</span>)}</span>
              <span className="research-profile-description">{value === "necessary" ? t.necessaryHint : t.completeHint}</span>
              <span className="research-package-size"><span>{t.estimate}</span><b>{cardsComparable && card ? formatBytes(downloadBytesOf(card)!) : "—"}</b></span>
            </button>;
          })}</div>
          {level === "complete" ? <>
            <p className="research-field-label">{t.otherContent}</p>
            <div className="research-package-options">
              <label><input type="checkbox" checked={graph} onChange={event => setGraph(event.target.checked)} />{t.graph}</label>
            </div>
          </> : null}
          {estimating ? <p className="research-package-notice">{t.recalculating}</p> : null}
          {estimating && !preview ? <p className="research-package-status" role="status"><span aria-hidden="true" className="spinner" />{t.previewRetrying}</p> : null}
          {previewStalled ? <div className="research-package-pending" role="status"><p>{t.pendingLong}</p><button className="secondary-button" onClick={() => { pendingTries.current = 0; setPreviewStalled(false); setEstimating(true); setPreviewNonce(value => value + 1); }} type="button">{t.retryPreview}</button></div> : null}
          <p className="research-package-selected-size">{preview ? <>{t.estimateDownload} <b>{formatBytes(downloadBytesOf(preview)!)}</b> · {t.estimateUncompressed} <b>{formatBytes(preview.estimatedBytes)}</b>{estimating ? ` · ${t.recalculating}` : null}</> : scopeGone ? "—" : t.calculating}</p>
          {preview?.downloadBytes !== undefined ? <p className="research-package-notice">{t.downloadNote}</p> : null}
          {limitBytes !== undefined ? <p className="research-package-notice">{t.sizeLimit(formatLimit(limitBytes))}</p> : null}
          {blockedByLimit ? <div role="alert" className="research-package-limit">
            <p>{t.overLimit(formatLimit(archiveBytes ?? 0), formatLimit(limitBytes ?? 0))}</p>
            {level === "necessary" ? <p>{t.overLimitNecessaryOnly}</p> : null}
            <p>{t.overLimitRisk}</p>
            <button className="secondary-button" onClick={() => setAcknowledgedLimitKey(limitKey)} type="button">{t.exportAnyway}</button>
          </div> : null}
          {overLimitAcknowledged ? <p role="status" className="research-package-notice">{t.overLimitConfirmed}</p> : null}
          {preview ? <details className="research-files-block" open>
            <summary>{t.filesWithCount(preview.files.length)}</summary>
            <label className="research-select-all"><input type="checkbox" checked={allFilesSelected} onChange={event => setFiles(event.target.checked ? preview.files.map(row => row.path) : [])} />{t.selectAll}</label>
            <div className="research-file-grid">{preview.files.map(item => <label key={item.path} title={item.path}><input type="checkbox" checked={files ? files.includes(item.path) : item.selected !== false} onChange={event => { const selected = files ?? preview.files.filter(row => row.selected !== false).map(row => row.path); setFiles(event.target.checked ? [...selected, item.path] : selected.filter(path => path !== item.path)); }} /><span title={item.path}>{item.path}</span></label>)}</div>
          </details> : null}
          {excludedWorkspaceFiles > 0 ? <p className="research-package-notice">{t.omissionsSummary(excludedWorkspaceFiles)}</p> : null}
          {sessionHistory.length > 0 || activeExports.length > 0 || finishedExports.some(record => record.phase !== "saved") ? <div className="research-package-saved"><h3>{t.exportRecords}</h3>
            {activeExports.map(record => <div className="research-package-saved-row is-active" key={record.id}>
              <span>{record.task.filename}</span>
              <span className="research-export-stage">{exportPercent(record) !== undefined ? `${exportPercent(record)}% · ${exportStageLabel(record, t)}` : exportStageLabel(record, t)}</span>
              {canCancel(record) ? <button onClick={() => void cancelOne(record)} type="button">{TEXT.menu.cancel}</button> : null}
              <ExportProgressBar record={record} />
            </div>)}
            {historyBridge ? <ExportHistoryList locale={TEXT.languageTag} onForget={record => void forgetHistory(record)} onReveal={record => void revealHistory(record)} rows={sessionHistory} /> : null}
            {finishedExports.filter(record => record.phase !== "saved").map(record => <div className="research-package-saved-row" key={record.id}><span>{record.filename}</span>{record.phase === "save-failed" ? <><span className="is-error">{record.error ?? t.exportSaveFailed}</span>{record.rawError ? <details className="research-package-raw"><summary>{t.detailsRaw}</summary><code>{record.rawError}</code></details> : null}<button onClick={() => retrySave(record)} type="button">{t.retrySave}</button></> : null}{record.phase === "pack-failed" ? <><span className="is-error">{record.error ?? t.failed}</span>{record.rawError && record.rawError !== record.error ? <details className="research-package-raw"><summary>{t.detailsRaw}</summary><code>{record.rawError}</code></details> : null}</> : null}</div>)}
            {historyBridge ? null : finishedExports.filter(record => record.phase === "saved" && record.savedToken).map(record => <div className="research-package-saved-row" key={record.id}><span>{record.filename}</span><button onClick={() => void openLocation(record.savedToken!)} type="button">{t.openLocation}</button></div>)}
          </div> : null}
        </> : dialog === "import" ? <>
          <p className="research-dialog-lede">{t.importHint}</p>
          <p className="research-field-label">{t.projectDestination}</p>
          <select className="research-import-select" value={importProjectId} disabled={busy} onChange={event => { if (canUseImport()) setImportProjectId(event.target.value); }}><option value="">{t.noProject}</option>{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select>
          <p className="research-package-notice">{t.projectDestinationHint}</p>
          <p className="research-field-label">{t.chooseFile}</p>
          {file ? (
            <div className="research-file-card">
              <div className="research-file-card-header">
                <span aria-hidden="true" className="research-file-card-icon"><svg fill="none" height="20" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="20"><path d="M7 3h7l4 4v14H7z" /><path d="M14 3v5h4" /></svg></span>
                <span className="research-file-card-body"><b>{file.name}</b><span>{formatBytes(file.size)}</span></span>
                <label className="research-file-card-reselect">{t.reselect}<input className="research-package-upload-input" type="file" accept=".sdresearch" disabled={busy} onChange={event => selectImportFile(event.target.files?.[0])} /></label>
              </div>
              {inspection ? <>
                <p className="research-import-meta">{inspection.manifest.source.title ? <><b>{inspection.manifest.source.title}</b> · </> : null}{inspection.objectCount} {t.objects} · {t.recordsBytes} {formatBytes(inspection.recordsBytes)}</p>
                {/* The package's own omissions, from `inspection.manifest.omissions`
                    — never a fixed list, and never a subset: every entry is a row and
                    the count is its length. A row's id, path and reason are the
                    package's own text; the count line, the family name, the hover hint,
                    the not-readable marker and the placeholder for an entry that cannot
                    be described are the dialog's words. The list starts collapsed — the
                    count is the useful part, the rows are one click away. */}
                {importOmissions.length > 0 ? <details className="research-import-omissions">
                  <summary>{t.importOmissions(importOmissions.length)}</summary>
                  <ul className="research-import-omissions-list">{importOmissions.map((row) => <li key={row.key} title={row.hint}>{row.label}</li>)}</ul>
                </details> : <p className="research-import-omissions is-empty">{t.importOmissions(0)}</p>}
              </> : null}

            </div>
          ) : (
            <label className={`research-package-upload${dragging ? " is-dragging" : ""}`} onDragOver={event => { event.preventDefault(); if (canUseImport()) setDragging(true); }} onDragLeave={() => { if (canUseImport()) setDragging(false); }} onDrop={event => { event.preventDefault(); if (!canUseImport()) return; setDragging(false); const selected = event.dataTransfer.files[0]; if (selected) selectImportFile(selected); }}><svg aria-hidden="true" className="research-upload-icon" width="40" height="40" viewBox="0 0 40 40" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M5 11a3 3 0 0 1 3-3h8l4 4h12a3 3 0 0 1 3 3v16a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3z"/><circle cx="31" cy="13" r="7" fill="white"/><path d="M31 9v8m-4-4h8"/></svg><strong>{t.choose}</strong><span>{t.dropHint}</span><input className="research-package-upload-input" type="file" accept=".sdresearch" disabled={busy} onChange={event => selectImportFile(event.target.files?.[0])} /></label>
          )}
        </> : <p>{t.branchHint}</p>}
        {error ? <div role="alert" className="research-package-error">
          <p>{error}</p>
          {estimateError && error === t.estimateFailed ? <details className="research-package-raw"><summary>{t.detailsRaw}</summary><code>{estimateError}</code></details> : null}
          {dialog === "import" && file && projectId && !inspection ? <button className="secondary-button" disabled={busy} onClick={() => { if (!canUseImport()) return; inspectAttempt.current = ""; setInspectNonce(value => value + 1); }} type="button">{t.retryInspect}</button> : null}
        </div> : null}
      </div>
      <footer className="modal-footer"><button aria-label={dialog === "branch" ? t.closeBranch : undefined} className="secondary-button" disabled={busy} onClick={() => close()} type="button">{dialog === "branch" ? t.close : t.cancelAction}</button><button className="primary-button" disabled={busy || (dialog === "export" ? !preview?.revision || estimating || blockedByLimit || !previewMatchesSelection : dialog === "import" ? !inspection : !branchReady || !!selectedCopy?.pending)} type="button" onClick={() => {
        if (dialog === "branch") void copyResearch(messageId);
        else if (dialog === "export" && detail && projectId && preview?.revision) void perform(async () => {
          const visit = exportVisit.current;
          if (!ownsExport(visit)) return;
          // Choose the destination first; cancelling the dialog aborts the
          // export before any packaging task is started. Only the opaque token
          // crosses the bridge — the path stays in the main process.
          const bridge = exportShellBridge();
          let destinationToken: string | null = null;
          if (bridge) {
            const picked = await bridge.saveDialog(suggestedExportName(detail));
            if (!ownsExport(visit) || picked.canceled || !picked.token) return;
            destinationToken = picked.token;
          }
          if (!ownsExport(visit)) return;
          const task = await startExport(client, projectId, { sessionId: detail.id, revision: preview.revision!, level, includeFullTrajectory: false, includeFullMemoryGraph: level === "complete" && graph, filePaths: files, allowOverCap: overLimitAcknowledged });
          if (!ownsExport(visit)) return;
          const record: ExportRecord = { id: task.id, project: projectId, filename: task.filename, destinationToken, phase: "packaging", task, failures: 0, error: taskErrorMessage(task.error), level: level as "necessary" | "complete", sessionId: request?.sessionId ?? detail?.id, sessionTitle: detail?.title, expectedBytes: preview?.downloadBytes };
          setExports(current => [...current, record]); setDialog(undefined);
          // startExport normally returns `queued`; a terminal answer still has
          // to be settled immediately instead of waiting for a poll that never
          // runs against a non-active status.
          if (task.status === "completed") { await persistArchiveRef.current(record); }
          else if (task.status === "failed") { const message = taskErrorMessage(task.error); patchExport(task.id, { phase: "pack-failed", error: message ?? t.failed, rawError: task.error }); pushFlash("error", message ?? t.failed); }
          else if (task.status === "canceled") { patchExport(task.id, { phase: "canceled" }); pushFlash("neutral", t.exportCanceled); }
        }, () => ownsExport(exportVisit.current));
        else if (dialog === "import" && file && projectId && inspection && canUseImport()) void perform(async () => {
          const result = await importPackage(client, projectId, file,
            inspectedProject === projectId ? inspection.packageChecksum : undefined, ownsImport);
          if (!ownsImport()) return;
          await onRefresh();
          if (!ownsImport()) return;
          close();
          const source = result.importedSessionIds[0];
          // A dialog that just closes is indistinguishable from an import that
          // did nothing (#1626). Say which of the two happened: the original
          // session was opened because the package is already here, or the
          // restored sessions were created.
          pushFlash("success", result.alreadyImported ? t.importedAlreadyInProject
            : result.importedSessionIds.length > 1 ? t.importedSessionCount(result.importedSessionIds.length) : t.importedSuccess);
          if (source) onOpen(source);
        }, ownsImport);
      }}>{busy ? t.working : dialog === "export" ? t.startExport : dialog === "import" ? t.confirmImport : t.branch}</button></footer>
    </section></div>) : null}
  </>;
}
