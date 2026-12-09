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
 *  tree, and the shape is a handful of fields.
 *
 *  The failure case carries a REASON, not a message: the shell classifies the
 *  rejection and this component owns the wording, so the sentence a user reads
 *  lives in the same dictionary as every other string on the page. */
type CheckFailureReason = "inactive" | "feed-missing" | "network" | "timeout" | "unknown";

/** Mirror of the shell's CheckStep (application/src/updater.ts). Same reason
 *  for duplicating rather than importing as CheckResult above. */
type CheckStep = "resolve-release" | "fetch-manifest" | "fetch-artifact" | "waiting";

type CheckResult =
  | { kind: "up-to-date"; current: string }
  | { kind: "available"; version: string }
  | { kind: "busy" }
  | { kind: "error"; reason: CheckFailureReason };

interface UpdateBridge {
  checkNow?: () => Promise<CheckResult | null>;
  checkResult?: () => Promise<CheckResult | null>;
  /** Current step of a running manual check, or null when none is running. */
  checkProgress?: () => Promise<CheckStep | null>;
}

/** How long to keep asking for the verdict after a click. */
const RESULT_POLL_INTERVAL_MS = 400;
const RESULT_POLL_TIMEOUT_MS = 30_000;

function bridge(): UpdateBridge | undefined {
  // Read the global through `globalThis`: this row is part of 通用, which
  // two existing suites render with `renderToStaticMarkup` in Node, where
  // there is no `window` at all. A bare `window` there is a ReferenceError
  // that takes the whole settings page down with it. No `window` simply
  // means "no shell", which the `!available` branch below already answers.
  const w = (globalThis as { window?: { sdShell?: { update?: UpdateBridge } } }).window;
  return w?.sdShell?.update;
}

type Status =
  | { kind: "idle" }
  | { kind: "checking"; step: CheckStep | null }
  | { kind: "done"; result: CheckResult };

/** The sentence for one verdict. Pure, so the mapping is testable without a
 *  renderer — and so there is exactly one place where a new failure reason
 *  has to be given words. */
function describe(result: CheckResult, t: typeof TEXT.settings.general.update): string {
  switch (result.kind) {
    case "up-to-date": return t.upToDate(result.current);
    case "available": return t.available(result.version);
    case "busy": return t.busy;
    case "error": return describeFailure(result.reason, t);
  }
}

/** Failure wording, split out because the reason union is the part that grows. */
function describeFailure(
  reason: CheckFailureReason,
  t: typeof TEXT.settings.general.update,
): string {
  switch (reason) {
    case "inactive": return t.inactive;
    case "feed-missing": return t.feedMissing;
    case "network": return t.networkFailed;
    case "timeout": return t.timeout;
    case "unknown": return t.unknown;
  }
}

/** The line for one step of a running check. Pure.
 *
 *  These describe requests that actually went out (the shell reads them off
 *  the HTTP layer), so the wording stays literal: which file is being fetched,
 *  not a stage in some imagined pipeline. */
function describeStep(step: CheckStep, t: typeof TEXT.settings.general.update): string {
  switch (step) {
    case "resolve-release": return t.stepResolveRelease;
    case "fetch-manifest": return t.stepFetchManifest;
    case "fetch-artifact": return t.stepFetchArtifact;
    case "waiting": return t.stepWaiting;
  }
}

export function UpdateCheckRow() {
  const t = TEXT.settings.general.update;
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  // Read the bridge synchronously, not in an effect: whether the shell can
  // answer is a fact about this document, and deciding it after the first
  // paint would flash a button that cannot work before taking it away.
  // A shell that predates the progress channel (or one downgraded onto this
  // renderer) still has a working check. Requiring all three would take a
  // working button away to gain a nicer sentence — the worse trade of the two,
  // so the third method is optional and only its absence changes the wording.
  const [available] = useState(() => {
    const shell = bridge();
    return shell?.checkNow !== undefined && shell.checkResult !== undefined;
  });
  const [narrates] = useState(() => bridge()?.checkProgress !== undefined);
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
    setStatus({ kind: "checking", step: null });
    let immediate: CheckResult | null = null;
    try {
      immediate = await shell.checkNow();
    } catch {
      // The IPC call itself failed, so the shell never answered. That is a
      // transport failure between the two processes, which for the user is
      // the same situation as an unreachable server: try again.
      setStatus({ kind: "done", result: { kind: "error", reason: "network" } });
      return;
    }
    // An error right away (updater not armed in this build) is the answer.
    if (immediate !== null) {
      setStatus({ kind: "done", result: immediate });
      return;
    }
    // Otherwise poll for the verdict the updater stores when the probe ends.
    // The same tick also picks up the current step, so one timer drives both
    // and they cannot disagree about whether the check is still running.
    const deadline = Date.now() + RESULT_POLL_TIMEOUT_MS;
    const poll = async (): Promise<void> => {
      let result: CheckResult | null = null;
      let step: CheckStep | null = null;
      // Read the step BEFORE the verdict: once the verdict lands the step is
      // cleared, and reading them in the other order can pair a fresh verdict
      // with a stale null step and flash "waiting" on the way out.
      // Skipped entirely when the shell has no progress channel.
      //
      // The step is guarded on its own. It names what the probe is doing while
      // it runs; the verdict is the answer. Reading both under one guard let a
      // failed step read abort the verdict, and a check that had succeeded was
      // then reported as a network problem the user does not have.
      if (narrates) {
        try {
          step = await shell.checkProgress!();
        } catch {
          step = null;
        }
      }
      try {
        result = await shell.checkResult!();
      } catch {
        result = { kind: "error", reason: "network" };
      }
      if (result !== null) {
        setStatus({ kind: "done", result });
        return;
      }
      // Still running: update the narration in place. Without this the row
      // said "检查中…" twice (hint and button) and nothing else for as long
      // as the probe took.
      setStatus({ kind: "checking", step });
      if (Date.now() >= deadline) {
        // The probe outlived the budget with nothing to report. "timeout" is
        // the honest verdict: the check did not fail, it did not answer.
        setStatus({ kind: "done", result: { kind: "error", reason: "timeout" } });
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
  //
  // Every outcome says what happened, in its own words. Collapsing them into
  // "check complete" made a found update indistinguishable from no update;
  // collapsing every failure into "check your network" sent users to debug a
  // connection that was fine while the release itself had no assets.
  //
  // While running, the slot narrates the request in flight instead of
  // repeating the button's own "检查中…". The two used to print the same four
  // characters side by side, which is the duplication this replaced: the
  // button name is the label, the hint is the detail, and only the hint moves.
  const step = checking ? status.step : null;
  const hint = status.kind === "done"
    ? describe(status.result, t)
    : step !== null
      ? describeStep(step, t)
      : checking
        ? t.stepWaiting
        : t.hint;
  // Before a click the hint is optional reading (behind the "!"); after one
  // it is the answer, so it is always drawn.
  const hintVisible = status.kind !== "idle";

  return (
    <Row hint={hint} hintVisible={hintVisible} title={t.field}>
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
