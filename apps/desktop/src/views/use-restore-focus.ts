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

import { useEffect, useRef } from "react";

/**
 * Gives the focus back to the control that opened a dialog, when it closes.
 *
 * A dialog that moves the focus into itself owes the reader a way back: without
 * this the caret lands on `<body>` and the keyboard has to start over from the
 * top of the page (#1853). The settings surfaces and the search dialog already
 * do it; this is the same rule for the two plain dialogs and the artifact one.
 *
 * The opener is captured on mount, so the dialog never has to be told which
 * control opened it. A dialog that the reader's own action replaced — a row it
 * deleted, a card it closed — cannot receive the focus back; `fallback` names
 * where it goes instead (the list that held the row), and is only consulted
 * when the captured element is gone.
 */
export function useRestoreFocus(fallback?: () => HTMLElement | null | undefined): void {
  const opener = useRef<HTMLElement | null>(null);
  const fallbackOf = useRef(fallback);
  fallbackOf.current = fallback;

  useEffect(() => {
    const active = document.activeElement;
    opener.current = typeof HTMLElement !== "undefined" && active instanceof HTMLElement ? active : null;
    return () => {
      const target = opener.current;
      if (target !== null && target.isConnected) {
        target.focus();
        return;
      }
      fallbackOf.current?.()?.focus();
    };
  }, []);
}
