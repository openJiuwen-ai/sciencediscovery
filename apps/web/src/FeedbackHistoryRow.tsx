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

import { useEffect, useRef, useState } from "react";

import { FEEDBACK_MAIN_ISSUE_PATTERN } from "@sciencediscovery/operational-logging/feedback";

import type { FeedbackRecord } from "./feedback-store.js";
import { TrashIcon } from "./icons.js";

/** Strings for the maintainer-update block; the dialog supplies them from the
 *  active dictionary, so the row itself stays language-agnostic. */
export interface FeedbackProgressLabels {
  notes: string;
  expand: string;
  collapse: string;
  issue: string;
  truncated: string;
}

export interface FeedbackHistoryRowProps {
  record: FeedbackRecord;
  kindLabel: string;
  statusLabel: string;
  deleteLabel: string;
  refreshLabel?: string;
  followUpLabel?: string;
  resultLabel?: string;
  progressLabels?: FeedbackProgressLabels;
  showResult?: boolean;
  checking?: boolean;
  onDelete(receipt: string): void;
  onRefresh?(receipt: string): void;
  onFollowUp?(receipt: string): void;
}

/**
 * One row of 我的反馈. The stored title leads so a user can tell two reports
 * apart; the receipt stays visible because it is what support asks for. A
 * record written before the title/excerpt fields existed falls back to the
 * receipt rather than printing "undefined".
 */
export function FeedbackHistoryRow({
  record,
  kindLabel,
  statusLabel,
  deleteLabel,
  refreshLabel,
  followUpLabel,
  resultLabel,
  progressLabels,
  showResult = true,
  checking = false,
  onDelete,
  onRefresh,
  onFollowUp,
}: FeedbackHistoryRowProps) {
  const [notesOpen, setNotesOpen] = useState(false);
  // Whether the collapsed preview actually cuts the newest note off. A single
  // short note has nothing to expand, and a toggle that only relabels itself
  // reads as broken; a single long note still needs the unclamp.
  const [clamped, setClamped] = useState(false);
  const newestBodyRef = useRef<HTMLParagraphElement>(null);
  const title = record.title?.trim() || record.receipt;
  const excerpt = record.excerpt?.trim();
  // A one-line description becomes both the title and the excerpt; showing the
  // same sentence twice adds no information.
  const showExcerpt = excerpt !== undefined && excerpt.length > 0 && excerpt !== title;
  const shownResult = showResult ? record.result : undefined;
  // `localStorage` is client-writable, so re-check the shapes instead of
  // trusting whatever a record carries. Text is rendered as a React child, so
  // a malformed note is dropped rather than stringified.
  const notes = (Array.isArray(record.notes) ? record.notes : []).filter(
    (note) => typeof note?.id === "string"
      && typeof note?.createdAt === "string"
      && typeof note?.body === "string"
      && note.body.trim().length > 0,
  );
  const issueUrl = typeof record.issueUrl === "string" && FEEDBACK_MAIN_ISSUE_PATTERN.test(record.issueUrl)
    ? record.issueUrl
    : undefined;
  const shownNotes = notesOpen ? notes : notes.slice(-1);
  useEffect(() => {
    // Measure only the collapsed preview; once expanded every note is shown
    // in full and the toggle has to stay so the reader can collapse it again.
    if (notesOpen) return;
    const element = newestBodyRef.current;
    setClamped(element !== null && element.scrollHeight > element.clientHeight + 1);
  }, [notesOpen, notes]);
  const showToggle = notes.length > 1 || clamped;
  return (
    <div className="feedback-history-item">
      <div className="feedback-history-copy">
        <strong className="feedback-history-title">{title}</strong>
        {showExcerpt ? <p className="feedback-history-excerpt">{excerpt}</p> : null}
        <small>
          {title === record.receipt ? null : `${record.receipt} · `}
          {kindLabel} · <span className="feedback-history-status">{statusLabel}</span> · {record.submittedAt}
        </small>
        {shownResult ? (
          <p className="feedback-history-result">
            {resultLabel ? <span>{resultLabel}</span> : null}
            {shownResult}
          </p>
        ) : null}
        {progressLabels && notes.length > 0 ? (
          <div className="feedback-history-notes">
            <span className="feedback-history-notes-title">{progressLabels.notes}</span>
            {shownNotes.map((note, index) => (
              <div className="feedback-history-note" key={`${note.id}-${index}`}>
                <p
                  className={notesOpen ? "feedback-history-note-body" : "feedback-history-note-body clamped"}
                  ref={index === shownNotes.length - 1 ? newestBodyRef : undefined}
                >
                  {note.body}
                </p>
                <small className="feedback-history-note-time">{note.createdAt}</small>
              </div>
            ))}
            {showToggle ? (
              <button
                aria-expanded={notesOpen}
                className="feedback-history-notes-toggle"
                onClick={() => setNotesOpen((current) => !current)}
                type="button"
              >
                {notesOpen ? progressLabels.collapse : progressLabels.expand}
              </button>
            ) : null}
            {record.notesTruncated ? (
              <p className="feedback-history-notes-truncated">{progressLabels.truncated}</p>
            ) : null}
          </div>
        ) : null}
        {progressLabels && issueUrl ? (
          <a className="feedback-history-issue" href={issueUrl} rel="noopener noreferrer" target="_blank">{progressLabels.issue}</a>
        ) : null}
      </div>
      {onFollowUp ? (
        <button className="icon-button feedback-followup" onClick={() => onFollowUp(record.receipt)} aria-label={followUpLabel} title={followUpLabel} type="button">✎</button>
      ) : null}
      {onRefresh ? (
        <button className="icon-button feedback-refresh" onClick={() => onRefresh(record.receipt)} disabled={checking} aria-label={refreshLabel} title={refreshLabel} type="button">{checking ? "…" : "↻"}</button>
      ) : null}
      <button className="icon-button feedback-delete" onClick={() => onDelete(record.receipt)} aria-label={deleteLabel} title={deleteLabel} type="button"><TrashIcon size={16} /></button>
    </div>
  );
}
