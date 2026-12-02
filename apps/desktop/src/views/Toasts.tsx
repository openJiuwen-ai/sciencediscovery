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

import type { Toast } from "../app/use-workspace.js";
import { TEXT } from "../text.js";

const GLYPH: Record<Toast["tone"], string> = { error: "!", info: "i" };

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
        // `.toast` starts at opacity 0; `.visible` is the stylesheet's shown
        // state. Without it every toast is in the DOM but invisible, which is
        // how a refusal became a gesture the reader never saw an answer to.
        <div className={`toast toast-${toast.tone} visible`} key={toast.id}>
          <span className="toast-icon">{GLYPH[toast.tone]}</span>
          <span>{toast.message}</span>
          <button
            aria-label={TEXT.menu.cancel}
            className="side-mini-button"
            onClick={() => onDismiss(toast.id)}
            type="button"
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
