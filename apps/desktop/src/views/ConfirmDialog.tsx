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

import { useState } from "react";

import { commitsOnEnter } from "../app/ime-enter.js";
import type { ConfirmRequest } from "../app/use-workspace.js";
import { TEXT } from "../text.js";
import { useTopmostEscape } from "./use-dialog-escape.js";
import { useRestoreFocus } from "./use-restore-focus.js";

/**
 * The gate in front of everything irreversible.
 *
 * The body always states the consequence — what is destroyed, what cannot be
 * undone — because a bare "are you sure?" trains people to click through,
 * which is exactly the wrong habit in front of 删除.
 */
export function ConfirmDialog({
  onDismiss,
  request,
  restoreFocus,
}: {
  onDismiss: () => void;
  /** Where the focus goes when what opened this is gone (a deleted row). */
  restoreFocus?: () => HTMLElement | null | undefined;
  request: ConfirmRequest;
}) {
  const [replacement, setReplacement] = useState(request.modelReplacement?.models.length === 1 ? request.modelReplacement.models[0]?.id ?? "" : "");
  // The typed name is compared exactly: no trimming, no case folding, so a
  // paste of something almost right cannot pass by accident (#1775).
  const [typedName, setTypedName] = useState("");
  // One rule decides whether the action may run: a request that names itself
  // needs exactly that text, anything else is a single press. The button's
  // disabled state, the Enter key and the click all read it, so they cannot
  // disagree about whether the reader has confirmed.
  const confirmed = request.requireTypedName === undefined || typedName === request.requireTypedName;
  const accept = () => {
    if (!confirmed) return;
    // Dismiss first: the work may replace the screen underneath, and a modal
    // that outlives its own action is a trap.
    onDismiss();
    void request.onAccept(replacement || undefined);
  };
  // The confirmation is the topmost dialog whenever it is up: it is the one
  // the reader opened last, and the surface behind it — settings on `window`,
  // a card on `document` — stays open until the question is answered.
  // Capture phase: the settings modal behind this one registered its own
  // document listener first, so bubble order would give it Escape (#1839).
  useTopmostEscape(onDismiss, true, true, true);
  // The confirmation takes the focus for its buttons and its field; closing it
  // has to put the reader back where they were (#1853).
  useRestoreFocus(restoreFocus);

  // A confirmation that names its own context wears an eyebrow chip; one that
  // passes "" is a plain decision and shows no chip at all. A chip that repeats
  // the confirmation's own verb (删除 above 删除) names nothing and is dropped,
  // so a caller cannot bring the noise back by passing it again.
  // Only an eyebrow the caller named can be noise; the default 确认 is the
  // dialog's own label, not a claim about context, and stays as it was.
  const named = request.eyebrow;
  const eyebrow = named === undefined
    ? TEXT.menu.confirm
    : named === request.accept ? "" : named;

  // The panel is one decision — title, consequence, two answers — and the
  // design draws nothing else: no chip, no ×, no rules. Its own class on the
  // scrim keeps the blur off this dialog only (#2427, CF-V1); Escape and the
  // backdrop are the ways out besides the footer, so dropping the × does not
  // drop a reachable exit.
  return (
    <div className="modal-backdrop confirm-backdrop" onPointerDown={onDismiss}>
      <div
        aria-labelledby="confirm-title"
        aria-modal="true"
        className="modal-panel modal-panel-narrow confirm-dialog"
        onPointerDown={(event) => event.stopPropagation()}
        role="dialog"
      >
        <header className="modal-header">
          {eyebrow === "" ? null : <span className="modal-eyebrow">{eyebrow}</span>}
          <h2 id="confirm-title">{request.title}</h2>
        </header>
        <div className="modal-body">
          <p className={request.warning === true ? "modal-body-warning" : undefined}>
            {request.warning === true ? (
              <svg
                aria-hidden="true"
                fill="none"
                height="16"
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="1.8"
                viewBox="0 0 24 24"
                width="16"
              >
                <path d="m21.73 18-8-14a2 2 0 0 0-3.46 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
                <path d="M12 9v4" />
                <path d="M12 17h.01" />
              </svg>
            ) : null}
            {request.body}
          </p>
          {request.requireTypedName === undefined ? null : (
            <label className="form-field">
              <span>{TEXT.errors.typeToConfirm(request.requireTypedName)}</span>
              <input
                aria-label={TEXT.errors.typeToConfirm(request.requireTypedName)}
                autoFocus
                className="field-input"
                onChange={(event) => setTypedName(event.target.value)}
                onKeyDown={(event) => {
                  // The reader's hands are on the keyboard after typing the
                  // name; Enter is what they reach for, and it runs the same
                  // accept path as the button. An IME's confirming Enter is
                  // not this one, and an incomplete name stays refused.
                  if (commitsOnEnter(event)) accept();
                }}
                value={typedName}
              />
            </label>
          )}
          {request.modelReplacement ? <label className="form-field">
            <span>{request.modelReplacement.label}</span>
            <select value={replacement} onChange={(event) => setReplacement(event.target.value)}>
              <option value="">{request.modelReplacement.emptyLabel}</option>
              {request.modelReplacement.models.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}
            </select>
          </label> : null}
        </div>
        <footer className="modal-footer confirm-footer">
          <button className="secondary-button" onClick={onDismiss} type="button">
            {request.dismiss ?? TEXT.menu.cancel}
          </button>
          <button
            className="primary-button"
            disabled={!confirmed}
            onClick={accept}
            type="button"
          >
            {request.accept}
          </button>
        </footer>
      </div>
    </div>
  );
}
