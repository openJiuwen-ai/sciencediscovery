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

import type { PermissionDecision, PermissionRequest } from "../api/types.js";
import { formatPermissionRequest, waitSeconds } from "../permission-summary.js";
import { formatStamp, TEXT } from "../text.js";

/** The three answers, in the order the server ranks them: least to most.
 *
 * The label is read when a card renders, not when this module loads. `TEXT` is
 * a proxy over the language store, so a string captured here at import time
 * would stay in the language the app started in — the buttons would keep
 * saying 仅允许一次 after the interface had been switched to English. */
const DECISIONS: Array<{ decision: PermissionDecision; label: () => string; tone: "danger" | "secondary" }> = [
  { decision: "allow_once", label: () => TEXT.permission.allowOnce, tone: "secondary" },
  { decision: "allow_matching", label: () => TEXT.permission.allowMatching, tone: "secondary" },
  { decision: "deny", label: () => TEXT.permission.deny, tone: "danger" },
];

/**
 * A decision the run is waiting on.
 *
 * Rendered only while the request is pending: once it has an answer the card is
 * gone, because the tool card below it already says what happened and a settled
 * authorization is not something to keep re-reading. A request that is still
 * pending when the run has ended keeps its card — the question was asked, and
 * dropping it silently would leave the transcript claiming a decision that
 * never came — but its buttons are disabled, since nothing is left to unblock.
 */
export function PermissionCard({
  busy,
  interactive,
  onDecision,
  request,
}: {
  /** A decision for this request, or for a sibling an `allow_matching` answer
   *  would cover, is already in flight. */
  busy: boolean;
  interactive: boolean;
  onDecision: (request: PermissionRequest, decision: PermissionDecision) => void;
  request: PermissionRequest;
}) {
  if (request.state !== "pending" && request.state !== "expired") return null;
  // An expired question keeps its card but answers to nothing: the wait ran out,
  // the run that asked is gone, and the server refuses a late decision. The card
  // stays as the record that the question was asked (#1765).
  const expired = request.state === "expired";
  // A direct host command is authorized one command at a time: its matching
  // grant is hashed over the exact command, so "allow similar" can only ever
  // re-match that same string and reads as a promise it cannot keep (#2136).
  // The card offers the two answers that mean what they say.
  //
  // Only the command card is meant. The specialist-runtime consent carries the
  // same action, but its grant is keyed on the subagent and its workspace root,
  // so there the answer does cover the next direct run and keeps being offered.
  //
  // A matching grant written before this change — or through the API — still
  // satisfies its own request; the card just cannot create another one.
  const directHostCommand =
    request.action === "direct_code" && request.description?.kind === "direct-host";
  const decisions = directHostCommand
    ? DECISIONS.filter((entry) => entry.decision !== "allow_matching")
    : DECISIONS;
  return (
    <article className={expired ? "permission-card permission-card-expired" : "permission-card"}>
      <div className="permission-body">
        <span className="permission-eyebrow">
          {expired ? TEXT.permission.expiredEyebrow : TEXT.permission.required}
        </span>
        {/* The sentence comes from the request's structured description, composed
            in the language in force; a direct-host command keeps its newlines. */}
        <h4 style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>{formatPermissionRequest(request)}</h4>
        <code>{request.resource}</code>
        {/* How long this answer is waited for, stated where the question is
            asked. The value is the run's own limit, not the current setting:
            settings activate on the next run, so today's value would describe a
            wait this request never had. Absent means the request predates the
            field and no limit can be claimed. */}
        {request.waitTimeoutMs === undefined ? null : (
          <p className="permission-wait">
            {expired
              ? TEXT.permission.expiredNote
              : request.waitTimeoutMs === 0
                ? TEXT.permission.waitUnlimited
                : TEXT.permission.waitLimited(waitSeconds(request.waitTimeoutMs))}
          </p>
        )}
        {expired && request.waitTimeoutMs === undefined ? (
          <p className="permission-wait">{TEXT.permission.expiredNote}</p>
        ) : null}
        <details className="permission-details">
          <summary>{TEXT.permission.details}</summary>
          <dl>
            <dt>{TEXT.permission.action}</dt>
            <dd>
              <code>{request.action}</code>
            </dd>
            <dt>{TEXT.permission.resource}</dt>
            <dd>
              <code>{request.resource}</code>
            </dd>
            <dt>{TEXT.permission.requested}</dt>
            <dd>{formatStamp(request.createdAt)}</dd>
            {request.toolCallId === undefined ? null : (
              <>
                <dt>{TEXT.permission.toolCall}</dt>
                <dd>
                  <code>{request.toolCallId}</code>
                </dd>
              </>
            )}
          </dl>
        </details>
      </div>
      <div className="permission-actions">
        {decisions.map((entry) => (
          <button
            className={`${entry.tone}-button`}
            disabled={expired || busy || !interactive}
            key={entry.decision}
            onClick={() => onDecision(request, entry.decision)}
            type="button"
          >
            {entry.label()}
          </button>
        ))}
      </div>
    </article>
  );
}
