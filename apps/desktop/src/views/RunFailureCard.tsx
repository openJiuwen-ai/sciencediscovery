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

import type { ChatMessage } from "../api/types.js";
import { formatRunFailure, formatRunFailureTitle, settingsGroupForRunFailure, streamCauseFromDiagnostic, type RunFailureSettings } from "../run-failure.js";
import { TEXT } from "../text.js";

/** One failure, with recovery guidance first and the complete evidence on demand. */
export function RunFailureCard({ code, message, timeout, scope = "run", onRetry, retryBlockedReason, onOpenSettings }: {
  code?: string;
  message: string;
  timeout?: ChatMessage["timeout"];
  scope?: "run" | "notice";
  /** Re-send the message this run started from. Absent when this surface has no
   *  message to re-send (a persisted timeout notice) or the failure is one a
   *  retry cannot clear. */
  onRetry?: () => void;
  /** Why the control cannot be used right now — a run in flight, a read-only
   *  transcript, no model. Shown as the button's own explanation. */
  retryBlockedReason?: string;
  /** Open the settings pane whose work is the next step. Absent in a read-only
   *  or settings-less surface: the summary still names the pane, it is just not
   *  a door. */
  onOpenSettings?: (group: RunFailureSettings) => void;
}) {
  // The producer writes a stable English token; this sentence is generated from the
  // active dictionary, so a Chinese interface never shows the raw token to a reader.
  // The original text stays below it for the record and for CI comparisons.
  const streamCause = streamCauseFromDiagnostic(message);
  // Only a class whose own sentence names a settings pane gets a control here:
  // the button must not invent a destination the reason did not claim.
  const settings = settingsGroupForRunFailure(code);
  return (
    <div className="message assistant run-failure-row">
      <section className="run-failure" role="status">
        <div className="run-failure-heading">
          <svg aria-hidden="true" className="run-failure-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 7.5v5m0 4h.01" />
          </svg>
          <h3>{formatRunFailureTitle(code, message, timeout, scope)}</h3>
        </div>
        <p className="run-failure-summary">{formatRunFailure(code, message, timeout, scope)}</p>
        <details className="run-failure-details">
          <summary>{TEXT.runFailure.technicalDetails}</summary>
          <div className="run-failure-diagnostics">
            {code !== undefined && <p className="run-failure-code"><code>{code}</code></p>}
            {streamCause !== undefined && <p className="run-failure-stream-cause">{streamCause}</p>}
            <pre>{message}</pre>
          </div>
        </details>
        {onRetry === undefined && (settings === undefined || onOpenSettings === undefined) ? null : (
          <div className="run-failure-actions">
            {/* The guide comes first: the reader's next step is usually a
                setting, and a retry that repeats the same failure is the second
                choice. Both sit under the reason as secondary controls. */}
            {settings === undefined || onOpenSettings === undefined ? null : (
              <button
                className="run-failure-settings"
                onClick={() => onOpenSettings(settings)}
                type="button"
              >
                {TEXT.runFailure.openSettings(TEXT.settings.system.groups[settings].label)}
              </button>
            )}
            {onRetry === undefined ? null : (
              <button
                className="run-failure-retry"
                disabled={retryBlockedReason !== undefined}
                onClick={onRetry}
                title={retryBlockedReason}
                type="button"
              >
                {TEXT.runFailure.retry}
              </button>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
