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
 * 设置 › 通用 › 检查更新 — the one thing on this page that talks to the
 * updater in the Electron shell.
 *
 * The shell owns the update state machine (updater.ts): the probe, the card,
 * the download, the install. This component only asks for a check and reports
 * what came back, so it holds no update state of its own and cannot drift
 * from the card.
 *
 * Three states have to be distinguishable, and they are not the same thing:
 *  - no bridge   → a plain browser (apps/web, or a dev server). Say so; a
 *                  button that silently does nothing is worse than no button.
 *  - checkNow    → the shell answers immediately with either an error (the
 *                  updater is not armed, i.e. a dev build) or null, meaning
 *                  "the probe is running, pull checkResult shortly".
 *  - checkResult → the verdict, polled once after the probe settles.
 *
 * The poll is short and bounded on purpose. electron-updater's check either
 * fails fast (offline) or finishes when the channel file is parsed; a slow
 * response is a stuck network, and the honest answer then is the failure
 * message rather than a spinner forever.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import { TEXT } from "../../text.js";
import { Row } from "./rows.js";

/** Mirror of the shell's CheckResult (application/src/updater.ts). Duplicated
 *  rather than imported: apps/desktop must not depend on the shell's source
 *  tree, and the shape is four fields. */
type CheckResult =
  | { kind: "checked" }
  | { kind: "busy" }
  | { kind: "error"; message: string };

interface UpdateBridge {
  checkNow?: () => Promise<CheckResult | null>;
  checkResult?: () => Promise<CheckResult | null>;
}

/** How long to keep asking for the verdict after a click. */
const RESULT_POLL_INTERVAL_MS = 400;
const RESULT_POLL_TIMEOUT_MS = 30_000;

function bridge(): UpdateBridge | undefined {
  return (window as typeof window & { sdShell?: { update?: UpdateBridge } }).sdShell?.update;
}

type Status =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "done"; result: CheckResult };

export function UpdateCheckRow() {
  const t = TEXT.settings.general.update;
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  // Read the bridge synchronously, not in an effect: whether the shell can
  // answer is a fact about this document, and deciding it after the first
  // paint would flash a button that cannot work before taking it away.
  const [available] = useState(() => {
    const shell = bridge();
    return shell?.checkNow !== undefined && shell.checkResult !== undefined;
  });
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

  const clearTimers = useCallback(() => {
    for (const timer of timers.current) clearTimeout(timer);
    timers.current = [];
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  const check = useCallback(async () => {
    const shell = bridge();
    // The guard exists for the type checker: `available` already proved both
    // methods are there, and it cannot change after mount.
    if (shell?.checkNow === undefined || shell.checkResult === undefined) return;
    clearTimers();
    setStatus({ kind: "checking" });
    let immediate: CheckResult | null = null;
    try {
      immediate = await shell.checkNow();
    } catch {
      setStatus({ kind: "done", result: { kind: "error", message: "check failed" } });
      return;
    }
    // An error right away (updater not armed in this build) is the answer.
    if (immediate !== null) {
      setStatus({ kind: "done", result: immediate });
      return;
    }
    // Otherwise poll for the verdict the updater stores when the probe ends.
    const deadline = Date.now() + RESULT_POLL_TIMEOUT_MS;
    const poll = async (): Promise<void> => {
      let result: CheckResult | null = null;
      try {
        result = await shell.checkResult!();
      } catch {
        result = { kind: "error", message: "check failed" };
      }
      if (result !== null) {
        setStatus({ kind: "done", result });
        return;
      }
      if (Date.now() >= deadline) {
        setStatus({ kind: "done", result: { kind: "error", message: "timeout" } });
        return;
      }
      timers.current.push(setTimeout(() => void poll(), RESULT_POLL_INTERVAL_MS));
    };
    timers.current.push(setTimeout(() => void poll(), RESULT_POLL_INTERVAL_MS));
  }, [clearTimers]);

  if (!available) {
    // The explanation IS the answer here, so it is drawn as the row's hint
    // visible rather than behind the "!" affordance, and there is no second
    // copy of the same sentence in the control slot.
    return (
      <Row hint={t.unavailable} hintVisible title={t.field}>
        <span className="settings-hint">{t.unavailable}</span>
      </Row>
    );
  }

  const checking = status.kind === "checking";
  // Idle: the hint is an explanation of what the button will do, and belongs
  // behind the "!" like every other row's. Once clicked, the same slot carries
  // the outcome — and an outcome nobody has to hover to read is the whole
  // point of pressing the button, so from then on it is drawn visibly.
  const outcome = status.kind === "done"
    ? (status.result.kind === "checked"
      ? t.checked
      : status.result.kind === "busy"
        ? t.busy
        : t.failed)
    : checking
      ? t.checking
      : undefined;

  return (
    <Row hint={outcome ?? t.hint} hintVisible={outcome !== undefined} title={t.field}>
      <button
        className="secondary-button"
        disabled={checking}
        onClick={() => void check()}
        type="button"
      >
        {checking ? t.checking : t.action}
      </button>
    </Row>
  );
}
