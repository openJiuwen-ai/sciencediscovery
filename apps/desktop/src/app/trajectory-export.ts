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
 * Save a Session's trajectory as NDJSON.
 *
 * The destination is chosen before the request starts, so cancelling the save
 * dialog never creates a download. Inside the shell the response goes straight
 * to the chosen file, chunk by chunk; a browser gets its own "save as" dialog
 * where the platform has one, and the download manager otherwise.
 *
 * The file is the API's own export, unchanged: a `trajectory` line, one
 * `entry` line per recorded event, and a `complete` line. That is evidence for
 * reading and reporting, not a restorable package.
 */

import { canStreamExport, exportShellBridge, writeExportStream, type ExportShellBridge } from "./export-bridge.js";
import { exportTimestamp, scrubExportName } from "./export-name.js";
import { TEXT } from "../text.js";

/** A destination the browser's own save dialog opened for this export. */
export interface BrowserExportTarget {
  write(blob: Blob): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

export interface TrajectoryExportTargets {
  /** The Electron shell, when one is hosting the page. Defaults to the page's
   *  own bridge; a test supplies its own. */
  bridge?: ExportShellBridge | null;
  /** Opens the browser's save dialog and returns its destination. Called
   *  before the export is fetched: Chromium only shows the picker while the
   *  click's user activation is still live, and a large fetch can outlast it. */
  browserTarget?: (filename: string) => Promise<BrowserExportTarget | "canceled" | "unavailable">;
  /** The platform download, the last resort in a browser without a picker. */
  download?: (blob: Blob, filename: string) => void;
}

export interface TrajectoryExportOptions extends TrajectoryExportTargets {
  /** The Session's display name, for the suggested filename and the history
   *  row the shell records after a save. */
  sessionTitle: string;
  /** The caller's own cancellation. The request is opened only after a
   *  destination is chosen, so without one an in-flight export cannot be
   *  stopped; forwarding it is the caller's decision, not a promise this
   *  function invents. */
  signal?: AbortSignal;
  /** Opens the authenticated export response. Called only after a destination
   *  has been chosen, so a cancelled dialog asks the server for nothing. */
  fetchExport: (signal?: AbortSignal) => Promise<Response>;
}

export interface TrajectoryExportResult {
  /** The shell's opaque destination token; absent when a browser saved it. */
  token?: string;
  filename: string;
}

/** `<会话标题>_轨迹_<日期>_<时分>.ndjson`, scrubbed the same way as the
 *  research package's name so every save dialog accepts what it is given. */
export function trajectoryFileName(sessionTitle: string, date = new Date()): string {
  const name = scrubExportName(sessionTitle) || TEXT.trajectory.untitled;
  return `${name}_${TEXT.trajectory.fileSuffix}_${exportTimestamp(date)}.ndjson`;
}

/** Save the trajectory. Returns null when the user cancelled — not an error. */
export async function saveTrajectoryExport(options: TrajectoryExportOptions): Promise<TrajectoryExportResult | null> {
  const filename = trajectoryFileName(options.sessionTitle);
  const bridge = options.bridge ?? exportShellBridge();

  if (bridge) {
    const destination = await bridge.saveDialog(filename, {
      buttonLabel: TEXT.trajectory.saveButton,
      filters: [{ extensions: ["ndjson"], name: TEXT.trajectory.filterName }],
      title: TEXT.trajectory.saveTitle,
    });
    if (destination.canceled || destination.token === null) return null;
    const response = await options.fetchExport(options.signal);
    // Only the title travels with the write: the shell keeps the path, and a
    // row without a Session id stays out of the research package's per-Session
    // list while still naming its Session in 设置 › 导出记录.
    if (canStreamExport(bridge) && response.body) {
      await writeExportStream(bridge, destination.token, response.body, { sessionTitle: options.sessionTitle });
    } else {
      await bridge.write(destination.token, await response.arrayBuffer(), { sessionTitle: options.sessionTitle });
    }
    return { filename, token: destination.token };
  }

  const target = await (options.browserTarget ?? browserTarget)(filename);
  if (target === "canceled") return null;
  try {
    const response = await options.fetchExport(options.signal);
    const blob = await response.blob();
    // An empty 200 is refused like the native stream sink: never write a
    // zero-byte file or download, and let the catch abort an opened picker.
    if (blob.size === 0) throw new Error("导出数据为空，未保存。");
    if (target === "unavailable") {
      // No picker on this platform: the download manager is the destination.
      (options.download ?? downloadBlob)(blob, filename);
      return { filename };
    }
    await target.write(blob);
    await target.close();
    return { filename };
  } catch (reason) {
    // A destination opened by the picker holds a file lock until it is closed
    // or aborted. A failed fetch or read must release it too, or a retry to the
    // same file can be refused; and a half-written file must never fall
    // through to a download the user did not ask for.
    if (target !== "unavailable") await target.abort().catch(() => undefined);
    throw reason;
  }
}

/** The Chromium "save as" dialog, where the platform exposes it.
 *
 *  A cancelled dialog is not a failure; neither is a platform without the
 *  picker, which falls back to the download manager. Anything else — a refused
 *  picker, a destination that cannot be written — is a failure the caller
 *  reports, never a silent second copy in the downloads folder. */
async function browserTarget(filename: string): Promise<BrowserExportTarget | "canceled" | "unavailable"> {
  if (typeof window === "undefined") return "unavailable";
  const picker = (window as BrowserFilePickerWindow).showSaveFilePicker;
  if (typeof picker !== "function") return "unavailable";
  let writable: { abort?: () => Promise<void>; close: () => Promise<void>; write: (data: Blob) => Promise<void> };
  try {
    const handle = await picker.call(window, {
      suggestedName: filename,
      types: [{ accept: { "application/x-ndjson": [".ndjson"] }, description: TEXT.trajectory.filterName }],
    });
    writable = await handle.createWritable();
  } catch (reason) {
    if (reason instanceof DOMException && reason.name === "AbortError") return "canceled";
    throw reason;
  }
  const destination = writable;
  return {
    abort: async () => { await destination.abort?.(); },
    close: () => destination.close(),
    write: (blob) => destination.write(blob),
  };
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The browser save picker, declared narrowly so no DOM lib upgrade is needed. */
interface BrowserFilePickerWindow extends Window {
  showSaveFilePicker?: (options: {
    suggestedName?: string;
    types?: Array<{ accept: Record<string, string[]>; description?: string }>;
  }) => Promise<{
    createWritable: () => Promise<{
      abort?: () => Promise<void>;
      close: () => Promise<void>;
      write: (data: Blob) => Promise<void>;
    }>;
  }>;
}