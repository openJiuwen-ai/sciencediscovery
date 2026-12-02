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

import { useEffect, useState } from "react";

import type { Toast } from "../app/use-workspace.js";
import { TEXT } from "../text.js";

const GLYPH: Record<Toast["tone"], string> = { error: "!", info: "i" };

/**
 * One notice. It enters visible on the frame after it mounts: the stylesheet
 * draws the row at opacity 0 so it can ease in, and without that class the row
 * would sit invisible for the whole time it is on screen.
 */
function ToastRow({ onDismiss, toast }: { onDismiss: (id: number) => void; toast: Toast }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => setVisible(true), []);
  return (
    <div className={`toast toast-${toast.tone}${visible ? " visible" : ""}`}>
      <span className="toast-icon">{GLYPH[toast.tone]}</span>
      <span>{toast.message}</span>
      {/* A notice can carry one command — 打开所在位置 after a save. */}
      {toast.action ? (
        <button className="toast-action" onClick={toast.action.onSelect} type="button">
          {toast.action.label}
        </button>
      ) : null}
      <button
        aria-label={TEXT.toast.dismiss}
        className="side-mini-button"
        onClick={() => onDismiss(toast.id)}
        type="button"
      >
        ×
      </button>
    </div>
  );
}

/**
 * Failures land here rather than in a banner: they name what the server said,
 * and they leave on their own so a recovered app is not buried under a stack
 * of stale complaints. Errors wait longer than notices because they carry
 * something the user has to read.
 */
export function Toasts({
  onDismiss,
  toasts,
}: {
  onDismiss: (id: number) => void;
  toasts: Toast[];
}) {
  if (toasts.length === 0) return null;
  return (
    <div className="toast-viewport" role="status">
      {toasts.map((toast) => (
        <ToastRow key={toast.id} onDismiss={onDismiss} toast={toast} />
      ))}
    </div>
  );
}