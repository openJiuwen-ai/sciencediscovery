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

import type { FeedbackRecord } from "./feedback-store.js";
import { TrashIcon } from "./icons.js";

export interface FeedbackHistoryRowProps {
  record: FeedbackRecord;
  kindLabel: string;
  statusLabel: string;
  deleteLabel: string;
  refreshLabel?: string;
  followUpLabel?: string;
  resultLabel?: string;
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
  showResult = true,
  checking = false,
  onDelete,
  onRefresh,
  onFollowUp,
}: FeedbackHistoryRowProps) {
  const title = record.title?.trim() || record.receipt;
  const excerpt = record.excerpt?.trim();
  // A one-line description becomes both the title and the excerpt; showing the
  // same sentence twice adds no information.
  const showExcerpt = excerpt !== undefined && excerpt.length > 0 && excerpt !== title;
  const shownResult = showResult ? record.result : undefined;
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
