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
 * The parts of uploading that are decisions rather than plumbing, kept out of
 * the components so they can be tested: this repository's test environment has
 * no DOM, so anything that reads a `DataTransfer` or a rendered node is out of
 * reach. What is left here is what the upload actually depends on — which files
 * are small enough, whether a drag is carrying files at all, and why a batch
 * cannot start.
 */

/** What the app assumes when `GET /api/health` cannot be read — the route's own
 *  compiled-in default (1 GiB). Guessing high is the safe direction: a file the
 *  server refuses comes back as a per-file error the user can read, while
 *  refusing locally on a guess the server would have accepted is a dead end
 *  with no way around it. */
import { TEXT } from "../text.js";
import type { SessionReadOnly } from "./session-read-only.js";
import { sizeInUnit } from "./size-units.js";

export const DEFAULT_MAX_FILE_BYTES = 1_073_741_824;

/** The ladder the limit is written in: a limit is a round number to compare a
 *  file against, so it is stated the way it is configured (`1 GiB`) rather than
 *  to one decimal the way a file's own size is (`1.0 GiB`).
 *
 *  `undefined` for a non-positive limit, which the server reads as "no limit";
 *  wording that is the caller's, because every user-visible string in this app
 *  lives in `src/text.ts`. */
export function formatByteLimit(bytes: number): string | undefined {
  if (bytes <= 0) return undefined;
  const units = ["B", "KiB", "MiB", "GiB", "TiB"] as const;
  const print = (value: number): number => Number.isInteger(value) ? value : Number(value.toFixed(1));
  // Promoted on the printed number, so a limit never reads "1024 MiB".
  const { unit, value } = sizeInUnit(bytes, print, units.length);
  return `${print(value)} ${units[unit]}`;
}

/**
 * Split a selection into what can be sent and what the route would refuse.
 *
 * A limit of `0` means no limit — that is how the server reads its own quota, so
 * filtering everything out against it would refuse every file on a machine
 * configured for no limit at all. The two lists keep the selection's order, so
 * the files the user picked first are the ones uploaded first.
 */
export function splitBySize<T extends { name: string; size: number }>(
  files: readonly T[],
  maxFileBytes: number,
): { accepted: T[]; oversized: T[] } {
  if (maxFileBytes <= 0) return { accepted: [...files], oversized: [] };
  const accepted: T[] = [];
  const oversized: T[] = [];
  for (const file of files) {
    if (file.size > maxFileBytes) oversized.push(file);
    else accepted.push(file);
  }
  return { accepted, oversized };
}

/**
 * Why a batch of files cannot be taken right now.
 *
 * The three ways into the tray — the plus, a drop and a paste — end at the same
 * upload, so they also share its refusals. `archived` and `readOnly` are the
 * two Session states that take no writes, kept apart because their remedies
 * differ: restore an archived Session, but copy an imported evidence Session.
 * `starting` is neither: the shell has not opened its Session yet, and the
 * refusal clears itself once boot finishes, so it must not borrow either
 * read-only sentence. `busy` is another batch still on the wire. None may fail
 * silently: a gesture the app answers with nothing is the one outcome the
 * reader cannot diagnose.
 *
 * Boot is a separate argument rather than part of `canUpload` because a false
 * gate cannot say which of the three it is. Folding them together is how a
 * startup drag came to be reported as a read-only Session.
 */
export type UploadRefusal = "archived" | "busy" | "readOnly" | "starting";

export function uploadRefusal(
  bootReady: boolean,
  readOnly: SessionReadOnly | undefined,
  uploading: boolean,
): UploadRefusal | undefined {
  if (!bootReady) return "starting";
  if (readOnly !== undefined) return readOnly === "archived" ? "archived" : "readOnly";
  if (uploading) return "busy";
  return undefined;
}

/** The one sentence a refusal is shown as.
 *
 * The toast, the plus button's tooltip and the drop card all read their words
 * here, so the three surfaces cannot drift into describing the same state
 * differently.
 */
export function uploadRefusalMessage(refusal: UploadRefusal): string {
  switch (refusal) {
    case "archived": return TEXT.upload.archived;
    case "readOnly": return TEXT.upload.readOnly;
    case "starting": return TEXT.upload.starting;
    case "busy": return TEXT.upload.busyRefusal;
  }
}

/** Why the plus button and the drop card take no files, or `undefined` when
 *  they do. A batch already on the wire is not part of this: it disables the
 *  controls for a moment, but it is not what the tooltip has to explain.
 */
export function uploadBlocked(
  bootReady: boolean,
  readOnly: SessionReadOnly | undefined,
): string | undefined {
  const refusal = uploadRefusal(bootReady, readOnly, false);
  return refusal === undefined ? undefined : uploadRefusalMessage(refusal);
}

/** What `startUpload` needs from the shell: the gate, the reason it is closed,
 *  the batch sender, where a landed file is shown, and the way the app speaks
 *  to the reader. */
export interface UploadStart {
  bootReady: boolean;
  readOnly: SessionReadOnly | undefined;
  reveal: () => void;
  toast: (message: string, tone?: "error" | "info") => void;
  uploadFiles: (files: File[]) => Promise<boolean>;
  uploading: boolean;
}

/**
 * The one way a batch of files reaches the tray.
 *
 * The plus, a drop and a paste all end here, so the refusal and the reveal are
 * the same for the three of them, and so is the promise that a refused gesture
 * says why instead of looking ignored. The decision is separate from the view
 * so a test can prove the guard still runs before `uploadFiles`: a second batch
 * sent while one is in flight would clear `uploading` in its own `finally` and
 * make the first batch look settled.
 *
 * Returns whether a batch was started and landed; a refusal or a failed batch
 * returns `false` without revealing the panel.
 */
export async function startUpload(files: File[], options: UploadStart): Promise<boolean> {
  const refusal = uploadRefusal(options.bootReady, options.readOnly, options.uploading);
  if (refusal !== undefined) {
    // The two Session states are a failure the reader has to act on; `busy`
    // and `starting` are states that clear themselves, so they get the neutral
    // tone the status line would have used. Named explicitly: the toast sink's
    // parameter defaults to "error", so `undefined` would select the error tone
    // (#1748 review).
    const tone = refusal === "archived" || refusal === "readOnly" ? "error" : "info";
    options.toast(uploadRefusalMessage(refusal), tone);
    return false;
  }
  if (!(await options.uploadFiles(files))) return false;
  options.reveal();
  return true;
}

/**
 * Whether a drag is carrying files, which is the only kind this app takes.
 *
 * A drag of selected text also fires `dragenter`/`dragover` on the window, so
 * without this test the whole shell would announce an upload for a drag that
 * could never produce one. `types` is a `DOMStringList`-like live list, hence
 * the read rather than a spread by the caller.
 */
export function carriesFiles(types: readonly string[]): boolean {
  return types.includes("Files");
}
