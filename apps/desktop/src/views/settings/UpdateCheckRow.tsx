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
 * 设置 › 关于 › 当前版本 — the one thing on this page that talks to the
 * updater in the Electron shell.
 *
 * The shell owns the update state machine (updater.ts): the probe, the card,
 * the download, the install. This component only asks for a check and reports
 * what came back, so it holds no update state of its own and cannot drift
 * from the card.
 *
 * Three states have to be distinguishable, and they are not the same thing:
 *  - no bridge   → a plain browser (a browser-only dev server). Say so, once;
 *                  a button that silently does nothing is worse than no button.
 *  - checkNow    → the shell answers immediately with either an error (the
 *                  updater is not armed, i.e. a dev build) or null, meaning
 *                  "the probe is running, pull checkResult shortly".
 *  - checkResult → the verdict, polled once after the probe settles.
 *
 * The poll is short and bounded on purpose. electron-updater's check either
 * fails fast (offline) or finishes when the channel file is parsed; a slow
 * response is a stuck network, and the honest answer then is the failure
 * message rather than a spinner forever.
 *
 * The row is the first line of the About page (design D2 places 2, 5, 6): the
 * running version on the left, the button on the right. The outcome goes on a
 * line of its own OUTSIDE the card, right under it and flush with the card's
 * left edge (design D5): inside the card it sat 24px under the version and
 * only 14px above the card's bottom, close to neither, and it stretched the
 * card whenever it appeared. The outcome is shown for a few seconds and then
 * withdrawn, so a stale "you are up to date" from an hour ago is never left
 * on the page as if it were news.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { TEXT, withV } from "../../text.js";
import { Row } from "./rows.js";

/** Mirror of the shell's CheckResult (application/src/updater.ts). Duplicated
 *  rather than imported: apps/desktop must not depend on the shell's source
 *  tree, and the shape is a handful of fields.
 *
 *  The failure case carries a REASON, not a message: the shell classifies the
 *  rejection and this component owns the wording, so the sentence a user reads
 *  lives in the same dictionary as every other string on the page. */
type CheckFailureReason = "inactive" | "feed-missing" | "network" | "timeout" | "unknown";

type CheckResult =
  | { kind: "up-to-date"; current: string }
  | { kind: "available"; version: string }
  | { kind: "busy" }
  | { kind: "error"; reason: CheckFailureReason };

/** Mirror of the shell's CheckStep (application/src/updater.ts): the steps a
 *  check really goes through, as emitted from its HTTP layer. Duplicated for
 *  the same reason as CheckResult. */
type CheckStep = "resolve-release" | "fetch-manifest" | "fetch-artifact" | "waiting";

interface UpdateBridge {
  checkNow?: () => Promise<CheckResult | null>;
  checkResult?: () => Promise<CheckResult | null>;
  /** Optional: an older shell has no progress channel, and the row still
   *  works with the two methods above. */
  checkProgress?: () => Promise<CheckStep | null>;
}

/** How long to keep asking for the verdict after a click. */
const RESULT_POLL_INTERVAL_MS = 400;
const RESULT_POLL_TIMEOUT_MS = 30_000;

/** How long an outcome stays on screen before it is withdrawn. */
const RESULT_LIFETIME_MS = 5_000;

function bridge(): UpdateBridge | undefined {
  // Read the global through `globalThis`: this row is rendered by two suites
  // with `renderToStaticMarkup` in Node, where there is no `window` at all. A
  // bare `window` there is a ReferenceError that takes the whole settings page
  // down with it. No `window` simply means "no shell", which the `!available`
  // branch below already answers.
  const w = (globalThis as { window?: { sdShell?: { update?: UpdateBridge } } }).window;
  return w?.sdShell?.update;
}

type Status =
  | { kind: "idle" }
  | { kind: "checking"; step: CheckStep | null }
  | { kind: "done"; result: CheckResult };

/** The dictionary this row reads. Named once: three functions share it. */
type UpdateText = typeof TEXT.settings.about.update;

/** The tone of an outcome line: good news is drawn in the normal text colour,
 *  bad news in red, and what is neither in grey, so a failed check can be told
 *  from a passed one before it is read. */
export function outcomeTone(result: CheckResult): "ok" | "bad" | "neutral" {
  if (result.kind === "error") return "bad";
  if (result.kind === "busy") return "neutral";
  return "ok";
}

/** The mark in front of an outcome, so the result can be told apart before
 *  the sentence is read: good news is a green tick, everything else a dot in
 *  the line's own colour. A dot rather than a cross: in this app a cross
 *  means "close", and it read as one here. The dot is drawn by the
 *  stylesheet on an empty span (no character of its own), so this returns an
 *  empty string for a failure and for a busy answer alike; the tone is what
 *  tells the two apart (red for a failure, grey for "wait a moment"). */
export function outcomeSign(result: CheckResult): "✓" | "" {
  return result.kind === "up-to-date" || result.kind === "available" ? "✓" : "";
}

/** The outcome line: its mark and its sentence, side by side. The caller
 *  works out the three parts, because one outcome — no shell behind this page
 *  — is not an answer the shell gave and so is not a `CheckResult`. */
function Outcome({ sentence, sign, tone }: { sentence: string; sign: string; tone: "ok" | "bad" | "neutral" }) {
  return (
    // Two columns of a grid. The class carries the display, so this is a span
    // like everything else on the line.
    <span className={`about-update-result is-${tone}`} role="status">
      {/* The mark is decoration: a screen reader hears the sentence, and the
          sentence already says whether it is good news. */}
      <span aria-hidden="true" className="about-update-sign">{sign}</span>
      <span className="about-update-sentence">{sentence}</span>
    </span>
  );
}

/** The sentence for one verdict. Pure, so the mapping is testable without a
 *  renderer — and so there is exactly one place where a new failure reason
 *  has to be given words. */
export function describe(result: CheckResult, t: UpdateText = TEXT.settings.about.update): string {
  switch (result.kind) {
    case "up-to-date": return t.upToDate(result.current);
    case "available": return t.available(result.version);
    case "busy": return t.busy;
    case "error": return describeFailure(result.reason, t);
  }
}

/** Failure wording, split out because the reason union is the part that grows. */
function describeFailure(reason: CheckFailureReason, t: UpdateText): string {
  switch (reason) {
    case "inactive": return t.inactive;
    case "feed-missing": return t.feedMissing;
    case "network": return t.networkFailed;
    case "timeout": return t.timeout;
    case "unknown": return t.unknown;
  }
}

/** The sentence for the step a running check is on. Pure, like `describe`.
 *  `null` is the moment just after the click, before the shell has reported
 *  anything: the honest sentence then is the connection one. */
export function describeStep(step: CheckStep | null, t: UpdateText = TEXT.settings.about.update): string {
  switch (step) {
    case "resolve-release": return t.stepResolveRelease;
    case "fetch-manifest": return t.stepFetchManifest;
    case "fetch-artifact": return t.stepFetchArtifact;
    case "waiting": return t.stepWaiting;
    default: return t.stepWaiting;
  }
}

export function UpdateCheckRow({ autoCheck, onAutoCheck, version }: { autoCheck?: boolean; onAutoCheck?: () => void; version: string }) {
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  // Read the bridge synchronously, not in an effect: whether the shell can
  // answer is a fact about this document, and deciding it after the first
  // paint would flash a button that cannot work before taking it away.
  const [available] = useState(() => {
    const shell = bridge();
    return shell?.checkNow !== undefined && shell.checkResult !== undefined;
  });
  /** Whether this shell can narrate steps at all. False on an old shell:
   *  then a running check shows only the button's 检查中… as before. */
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
      settle({ kind: "error", reason: "network" });
      return;
    }
    // An error right away (updater not armed in this build) is the answer.
    if (immediate !== null) {
      settle(immediate);
      return;
    }
    // Otherwise poll for the verdict the updater stores when the probe ends.
    const deadline = Date.now() + RESULT_POLL_TIMEOUT_MS;
    const poll = async (): Promise<void> => {
      // The step is a nicety; the verdict is the answer (W48). Read them in
      // two separate guarded calls so a broken progress channel can never
      // turn a successful check into a network failure.
      let step: CheckStep | null = null;
      if (shell.checkProgress !== undefined) {
        try {
          step = await shell.checkProgress();
        } catch {
          step = null;
        }
      }
      let result: CheckResult | null = null;
      try {
        result = await shell.checkResult!();
      } catch {
        result = { kind: "error", reason: "network" };
      }
      if (result !== null) {
        settle(result);
        return;
      }
      if (Date.now() >= deadline) {
        // The probe outlived the budget with nothing to report. "timeout" is
        // the honest verdict: the check did not fail, it did not answer.
        settle({ kind: "error", reason: "timeout" });
        return;
      }
      setStatus({ kind: "checking", step });
      timers.current.push(setTimeout(() => void poll(), RESULT_POLL_INTERVAL_MS));
    };
    timers.current.push(setTimeout(() => void poll(), RESULT_POLL_INTERVAL_MS));

    function settle(result: CheckResult): void {
      setStatus({ kind: "done", result });
      // The outcome is news, not a fixture: after a few seconds it goes away
      // and the row returns to its quiet state.
      timers.current.push(setTimeout(() => setStatus({ kind: "idle" }), RESULT_LIFETIME_MS));
    }
  }, [clearTimers]);

  useEffect(() => {
    // The unknown-event card's "Check for updates" opens this page with a
    // one-shot request; the row reports it consumed before checking, so a
    // remount of this pane cannot silently fire the check again.
    if (!autoCheck) return;
    onAutoCheck?.();
    if (available) void check();
  }, [available, autoCheck, check, onAutoCheck]);

  const text = TEXT.settings.about.update;
  // The version is printed right after the label, with a leading "v" the way
  // the update card writes it.
  const versionLabel = <span className="about-version">{withV(version)}</span>;
  // The outcome is NOT handed to `Row` as its `note`. A note is drawn inside
  // the card, as a third line of it; the outcome belongs under the card, so
  // it is rendered as the card's next sibling (design D5). The page wraps
  // this row in `.about-update` (AboutSettings.tsx), which is what ties the
  // card and the line together. `Row` itself is left as it is, and no other
  // settings page is affected. `control` is the button, which differs
  // between the two cases below, so each case passes its own.
  const line = (control: ReactNode, outcome: ReactNode) => (
    <>
      <Row after={versionLabel} title={TEXT.settings.about.currentVersion}>
        {control}
      </Row>
      {outcome}
    </>
  );
  // Without the shell there is nothing to check with. The button stays on the
  // page but cannot be pressed, and the reason is the outcome line under the
  // card — printed once, and left there: unlike the result of a check it is a
  // standing fact about this page, so withdrawing it would leave a grey
  // button with no explanation. (It used to be printed a second time beside
  // the label, and the line read the same words twice over.)
  // It is drawn like a failed check (red dot, red sentence) and not in the
  // muted tone with a "!" of its own: it says the same kind of thing — this
  // cannot be done right now — and an error look of its own read as a third
  // style (design D5).
  if (!available) {
    return line(
      <button className="secondary-button about-update-button" disabled type="button">
        {text.action}
      </button>,
      <div className="about-update-note">
        <Outcome sentence={text.unavailable} sign="" tone="bad" />
      </div>,
    );
  }

  const result = status.kind === "done" ? status.result : null;
  const running = status.kind === "checking";
  // While running, the step sentence narrates the check; on an old shell
  // without the progress channel there is nothing to narrate and the line
  // is absent (the button's 检查中… is the only thing shown).
  const outcome = result !== null
    ? (
      <div className="about-update-note">
        <Outcome sentence={describe(result)} sign={outcomeSign(result)} tone={outcomeTone(result)} />
      </div>
    )
    : running && narrates
      ? (
        <div className="about-update-note">
          <Outcome sentence={describeStep(status.step)} sign="" tone="neutral" />
        </div>
      )
      : null;
  return line(
    <button
      className="secondary-button about-update-button"
      disabled={status.kind === "checking"}
      onClick={() => void check()}
      type="button"
    >
      {status.kind === "checking" ? text.checking : text.action}
    </button>,
    outcome,
  );
}
