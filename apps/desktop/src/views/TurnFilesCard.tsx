// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd.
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

import { memo, useState, type ReactNode } from "react";

import { formatBytes } from "../app/format-bytes.js";
import { fileKind, TURN_FILE_LIMIT, type TurnFile } from "../app/turn-files.js";
import { TEXT } from "../text.js";
import { KindIcon } from "./TurnArtifactStrip.js";

export interface TurnFilesCardProps {
  /** The files this turn wrote that its artifact cards do not already show;
   *  absent or empty draws nothing. */
  files?: readonly TurnFile[];
  /** Open what the run did to one of the files. Absent where the transcript is
   *  read-only: the rows then name the files and are not doors. */
  onOpenFile?: (file: TurnFile) => void;
}

/** What a row says about a file besides its name: whether the turn created it
 *  or changed it, what it is, and how big it is now. */
function describe(file: TurnFile): string {
  const t = TEXT.turnFiles;
  return [
    file.change === "created" ? t.created : t.modified,
    t.kinds[fileKind(file.path)],
    file.size === undefined ? undefined : formatBytes(file.size),
  ].filter((part) => part !== undefined && part !== "").join(" · ");
}

/** How many of the turn's files are new and how many it changed, for the
 *  heading of a list with several files. */
function summary(files: readonly TurnFile[]): string {
  const created = files.filter((file) => file.change === "created").length;
  return TEXT.turnFiles.summary(created, files.length - created);
}

/** The lines a file gained and lost, in the colours a diff uses. A binary side
 *  has no count to show; its kind and size already say what it is. */
function lineCounts(added: number, deleted: number): ReactNode {
  return (
    <>
      {" · "}
      <span className="turn-file-added">{`+${added}`}</span>
      {" "}
      <span className="turn-file-deleted">{`−${deleted}`}</span>
    </>
  );
}

function counts(file: TurnFile): ReactNode {
  if (file.binary === true || file.added === undefined || file.deleted === undefined) return null;
  return lineCounts(file.added, file.deleted);
}

/** The turn's whole edit, for the heading of a list with several files: the
 *  counts the server could produce, summed. Files it could not count are left
 *  out rather than summed as zero. */
function totals(files: readonly TurnFile[]): ReactNode {
  const counted = files.filter((file) =>
    file.binary !== true && file.added !== undefined && file.deleted !== undefined);
  if (counted.length === 0) return null;
  const added = counted.reduce((sum, file) => sum + (file.added ?? 0), 0);
  const deleted = counted.reduce((sum, file) => sum + (file.deleted ?? 0), 0);
  return lineCounts(added, deleted);
}

/**
 * The fallback files a turn wrote, listed once the run has ended (#1797).
 *
 * The transcript draws this only when the terminal run did not complete
 * cleanly or declared no artifacts (#2951): a cleanly completed turn with
 * declared artifacts shows its artifact cards instead, while failed, cancelled,
 * interrupted, status-less and completed-with-error runs keep this list even
 * when they already have partial artifacts.
 *
 * A turn's artifact cards show what the model declared. This is the fallback:
 * the scripts, the intermediate outputs, and — when the model declared nothing —
 * the result itself. The list is read off the run's execution records rather
 * than off anything the model said, so it is there after a run that failed
 * before it declared an artifact, after one that never tried, and after one
 * that stopped with only part of its deliverables declared.
 *
 * One file is a single row that names it. Several are a heading with the count
 * and one row per file, the first four shown and the rest behind an expander:
 * these are the turn's supporting files, and a card each would read as more
 * deliverables than the turn has.
 *
 * A row opens what the run did to the file in the right panel: its lines before
 * the run's first write against its lines after the last. A declared artifact
 * still has a fixed version of its own; this comparison is the run's change to
 * the file, and the file it reads is the one the workspace holds now.
 */
export const TurnFilesCard = memo(function TurnFilesCard({ files, onOpenFile }: TurnFilesCardProps) {
  const [expanded, setExpanded] = useState(false);
  if (!files || files.length === 0) return null;
  const t = TEXT.turnFiles;
  const single = files.length === 1 ? files[0] : undefined;
  const foldable = files.length > TURN_FILE_LIMIT;
  const rows = foldable && !expanded ? files.slice(0, TURN_FILE_LIMIT) : files;
  return (
    <section aria-label={t.label} className="turn-files">
      {single === undefined ? (
        <p className="turn-file-head">
          <span aria-hidden="true" className="turn-artifact-icon is-script">
            <KindIcon kind="script" />
          </span>
          <span className="turn-file-text">
            <span className="turn-file-name">{t.editedCount(files.length)}</span>
            <span className="turn-file-meta">{summary(files)}{totals(files)}</span>
          </span>
        </p>
      ) : (
        <button
          aria-label={`${t.editedName(single.path)} · ${describe(single)}`}
          className="turn-file-head"
          disabled={!onOpenFile}
          onClick={() => onOpenFile?.(single)}
          title={t.open}
          type="button"
        >
          <span aria-hidden="true" className={`turn-artifact-icon is-${fileKind(single.path)}`}>
            <KindIcon kind={fileKind(single.path)} />
          </span>
          <span className="turn-file-text">
            <span className="turn-file-name">{t.editedName(single.path)}</span>
            <span className="turn-file-meta">{describe(single)}{counts(single)}</span>
          </span>
        </button>
      )}
      {single === undefined ? (
        <ul className="turn-file-list">
          {rows.map((file) => (
            <li key={file.path}>
              <button
                aria-label={`${file.path} · ${describe(file)}`}
                className="turn-file-row"
                disabled={!onOpenFile}
                onClick={() => onOpenFile?.(file)}
                title={t.open}
                type="button"
              >
                <span className="turn-file-path">{file.path}</span>
                <span className="turn-file-meta">{describe(file)}{counts(file)}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {foldable ? (
        <button
          aria-expanded={expanded}
          className="turn-file-toggle"
          onClick={() => setExpanded((value) => !value)}
          type="button"
        >
          {expanded ? t.collapse : t.expand(files.length - TURN_FILE_LIMIT)}
        </button>
      ) : null}
    </section>
  );
});
