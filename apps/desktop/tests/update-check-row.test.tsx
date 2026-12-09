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
 * 设置 › 通用 › 检查更新 (W42).
 *
 * The row is a thin shell over `window.sdShell.update`, so what needs pinning
 * is the set of states it must not confuse: no bridge at all, a bridge that
 * answers with an error immediately (updater not armed), a bridge that answers
 * null and only later has a verdict, and a verdict that never arrives.
 *
 * Two things about the markup these cases read, both of which cost a round of
 * debugging to learn:
 *  - `Row` draws its "!" affordance as a <button> *before* the control slot,
 *    so `findAllByType("button")[0]` is the hint mark, not the action. The
 *    action is picked by its class.
 *  - The hint is only rendered while the affordance is open — a tooltip is
 *    not in the static tree. Assertions about it therefore go through
 *    `hintVisible` output (the `<small>`), which is the only hint text a
 *    static render can see.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { afterEach, test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { TEXT } from "../src/text.js";
import { UpdateCheckRow } from "../src/views/settings/UpdateCheckRow.js";
import { act, create } from "./support/dom-renderer.js";

// react-test-renderer warns on every mount without this, and the warning is
// noise in a suite whose failures should be read.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = TEXT.settings.general.update;

/** A window stub with just enough surface for the settings Row wrapper: it
 *  attaches resize/scroll listeners when its hint text opens, and reads
 *  `getComputedStyle` to place the popover. The row's own logic never looks at
 *  any of it. */
function windowStub(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    ...extra,
  };
}

function setWindow(value: Record<string, unknown> | undefined): void {
  if (value === undefined) {
    delete (globalThis as { window?: unknown }).window;
    return;
  }
  (globalThis as { window?: unknown }).window = windowStub(value);
}

/** Install a shell bridge. `checkProgress` is added when a case omits it
 *  because the row requires all three methods to consider the shell usable
 *  (W45): a case that only cares about the verdict should not have to spell
 *  out an unrelated probe. Pass `checkProgress: undefined` explicitly to test
 *  the "old shell, no progress channel" path. */
function withBridge(update: Record<string, unknown>): void {
  const progress = "checkProgress" in update ? update.checkProgress : async () => null;
  setWindow({ sdShell: { update: { ...update, checkProgress: progress } } });
}

afterEach(() => { setWindow(undefined); });

/** Every string a rendered tree puts on screen, flattened. */
function textOf(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(textOf).join(" ");
  if (node !== null && typeof node === "object" && "children" in node) {
    const children = (node as { children?: unknown }).children;
    return Array.isArray(children) ? children.map(textOf).join(" ") : "";
  }
  return "";
}

/** The action button, as opposed to the hint affordance that shares the tag. */
function actionButtons(view: { root: { findAllByType: (type: string) => { props: Record<string, unknown> }[] } }) {
  return view.root.findAllByType("button")
    .filter((node) => String(node.props.className ?? "").includes("secondary-button"));
}

test("W42: no shell bridge — the row says so instead of offering a dead button", () => {
  setWindow({});
  const html = renderToStaticMarkup(React.createElement(UpdateCheckRow));
  assert.ok(html.includes(t.unavailable), "a browser-only environment must state that checks are unavailable");
  // The sentence itself contains the action's words in zh (「检查更新」 is inside
  // 「当前环境不支持检查更新」), so the check is for the control, not the string.
  assert.ok(!html.includes("secondary-button"), "no button when there is nothing behind it");
});

test("W42: bridge present — the row offers the button", () => {
  withBridge({ checkNow: async () => null, checkResult: async () => null });
  const html = renderToStaticMarkup(React.createElement(UpdateCheckRow));
  assert.ok(html.includes("secondary-button"), "the button must render when the shell can answer");
  assert.ok(html.includes(t.action), "and it must be labelled with the action");
});

test("W42: an immediate error (updater not armed) is reported, not swallowed", async () => {
  let calls = 0;
  withBridge({
    checkNow: async () => { calls += 1; return { kind: "error", reason: "inactive" }; },
    checkResult: async () => null,
  });
  const renderer = await act(async () => create(React.createElement(UpdateCheckRow)));
  const [button] = actionButtons(renderer);
  assert.ok(button, "the action button is on screen before the click");
  await act(async () => { (button.props as { onClick: () => void }).onClick(); });
  assert.equal(calls, 1, "the click must reach the shell exactly once");
  assert.ok(textOf(renderer.toJSON()).includes(t.inactive),
    "an unarmed updater must name its own cause, not read as a network failure");
});

test("W42: 'no update' and 'update found' are different sentences", async () => {
  // The two halves of the old single "checked" state. Reporting them
  // identically was the defect: a user with an update waiting was told
  // "check complete, if a new version exists the card shows it" — which is
  // exactly what they already knew before pressing the button.
  for (const [result, expected] of [
    [{ kind: "up-to-date", current: "0.4.2" }, t.upToDate("0.4.2")],
    [{ kind: "available", version: "0.4.3" }, t.available("0.4.3")],
  ] as const) {
    withBridge({ checkNow: async () => result, checkResult: async () => null });
    const renderer = await act(async () => create(React.createElement(UpdateCheckRow)));
    const [button] = actionButtons(renderer);
    await act(async () => { (button.props as { onClick: () => void }).onClick(); });
    const text = textOf(renderer.toJSON());
    assert.ok(text.includes(expected), `expected the row to say ${JSON.stringify(expected)}, got ${JSON.stringify(text)}`);
    assert.ok(!text.includes(t.checking), "and the spinner must be gone");
  }
});

test("W42: 'up to date' names the version it is talking about", () => {
  // A bare "you are up to date" is unfalsifiable if the app checked the
  // wrong feed; the version makes the claim checkable.
  assert.ok(t.upToDate("0.4.2").includes("0.4.2"));
  assert.ok(t.available("0.4.3").includes("0.4.3"));
});

test("W42: each failure reason gets its own wording, and none is the network line", () => {
  // The reason exists to change what the user does next, so the sentences
  // must actually differ. A broken release feed (v0.4.2 shipped zero assets)
  // said "please check the network connection" and sent every reporter to
  // debug a connection that was fine.
  const reasons = ["inactive", "feed-missing", "network", "timeout", "unknown"] as const;
  const sentences = new Map<string, string>([
    ["inactive", t.inactive],
    ["feed-missing", t.feedMissing],
    ["network", t.networkFailed],
    ["timeout", t.timeout],
    ["unknown", t.unknown],
  ]);
  assert.equal(sentences.size, reasons.length, "every reason needs a sentence");
  assert.equal(new Set(sentences.values()).size, reasons.length, "and no two reasons may share one");
  for (const reason of reasons) {
    const sentence = sentences.get(reason)!;
    assert.ok(sentence.length > 0, `${reason} must say something`);
    if (reason !== "network") {
      assert.ok(!/网络连接/.test(sentence) || /不是你的网络/.test(sentence),
        `${reason} must not tell the user to check the network: ${sentence}`);
    }
  }
  // The feed-missing line has to release the user from the network theory
  // explicitly, because that is the one they will otherwise keep chasing.
  assert.match(t.feedMissing, /不是你的网络/);
});

test("W42: null means 'probe running' — the verdict is polled until it lands", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let polls = 0;
  withBridge({
    checkNow: async () => null,
    checkResult: async () => {
      polls += 1;
      // The first poll is before the probe settles, the second has the answer.
      return polls >= 2 ? { kind: "up-to-date", current: "0.4.2" } : null;
    },
  });
  const renderer = await act(async () => create(React.createElement(UpdateCheckRow)));
  const [button] = actionButtons(renderer);
  await act(async () => { (button.props as { onClick: () => void }).onClick(); });
  // Two poll intervals: the first poll answers "not yet" and queues another.
  await act(async () => { context.mock.timers.tick(500); });
  await act(async () => { context.mock.timers.tick(500); });
  assert.ok(polls >= 2, `expected the row to poll again for a verdict, saw ${polls}`);
  assert.ok(textOf(renderer.toJSON()).includes(t.upToDate("0.4.2")), "a settled probe reports its verdict");
});

test("W42: a verdict that never arrives times out instead of spinning forever", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  withBridge({ checkNow: async () => null, checkResult: async () => null });
  const renderer = await act(async () => create(React.createElement(UpdateCheckRow)));
  const [button] = actionButtons(renderer);
  await act(async () => { (button.props as { onClick: () => void }).onClick(); });
  await act(async () => {
    // Past the 30s poll budget; each tick runs whatever poll is queued.
    for (let elapsed = 0; elapsed < 32_000; elapsed += 500) {
      context.mock.timers.tick(500);
      await Promise.resolve();
    }
  });
  assert.ok(textOf(renderer.toJSON()).includes(t.timeout),
    "an endless poll must end in the timeout line, not a stuck spinner and not a network accusation");
});

test("W45: the hint narrates the step in flight instead of repeating the button", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  // The probe never returns a verdict, so the row stays in its running state
  // and we can read what it says there.
  withBridge({
    checkNow: async () => null,
    checkResult: async () => null,
    checkProgress: async () => "fetch-manifest" as const,
  });
  const renderer = await act(async () => create(React.createElement(UpdateCheckRow)));
  const [button] = actionButtons(renderer);
  await act(async () => { (button.props as { onClick: () => void }).onClick(); });
  await act(async () => { context.mock.timers.tick(500); });

  const text = textOf(renderer.toJSON());
  assert.ok(text.includes(t.stepFetchManifest), `expected the narrating line, got: ${text}`);
  // The duplication this replaced: the hint and the button both printed
  // 「检查中…」, four identical characters side by side saying nothing.
  assert.equal(text.split(t.checking).length - 1, 1,
    "the running label belongs to the button alone; the hint must say something else");
});

test("W45: a shell without the progress channel still offers the button", async () => {
  // An older shell (or a downgrade) has checkNow/checkResult but no
  // checkProgress. Requiring the third method would hide a button that works.
  withBridge({ checkNow: async () => ({ kind: "up-to-date", current: "0.4.2" }), checkResult: async () => null, checkProgress: undefined });
  const html = renderToStaticMarkup(React.createElement(UpdateCheckRow));
  assert.ok(html.includes("secondary-button"), "a two-method bridge must still get a working row");
});

test("W48: a progress read that fails does not turn a successful check into a network failure", async (context) => {
  // The step is a nicety: it names what the probe is doing while it runs. The
  // verdict is the answer. Reading both in one guarded block let a failure in
  // the first abort the second, and a check that succeeded was then reported
  // as a network problem the user does not have.
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let verdictReads = 0;
  withBridge({
    checkNow: async () => null,
    checkProgress: async () => { throw new Error("IPC channel closed"); },
    checkResult: async () => { verdictReads += 1; return { kind: "up-to-date", current: "0.4.2" }; },
  });
  const renderer = await act(async () => create(React.createElement(UpdateCheckRow)));
  const [button] = actionButtons(renderer);
  await act(async () => { (button.props as { onClick: () => void }).onClick(); });
  await act(async () => { context.mock.timers.tick(500); });

  assert.equal(verdictReads, 1, "the verdict is still read when the step cannot be");
  const text = textOf(renderer.toJSON());
  assert.ok(text.includes(t.upToDate("0.4.2")), `a successful check reports its result, got: ${text}`);
  assert.equal(text.includes(t.networkFailed), false, "and does not send the user to debug a network that is fine");
});

test("W45: before a click the hint stays behind the mark, not on the page", () => {
  // The row spends its life in one of two modes and the hint has to move
  // between them. Idle, the sentence ("when one is found, a card appears…") is
  // optional reading and belongs behind the "!" — a settings page that prints
  // every explanation reads as a page of warnings. After a click the sentence
  // *is* the answer and must be drawn.
  //
  // This is the state `hintVisible` exists to switch, and it is easy to get
  // wrong in the direction that still looks fine: passing the bare `hintVisible`
  // prop instead of `hintVisible={hintVisible}` makes it permanently true, the
  // idle hint is always printed, and every narration test still passes because
  // they all run after a click.
  withBridge({ checkNow: async () => null, checkResult: async () => null });
  const html = renderToStaticMarkup(React.createElement(UpdateCheckRow));
  assert.ok(!html.includes(`<small>${t.hint}</small>`),
    "an idle row must not print its explanation; it goes behind the mark");
  assert.ok(html.includes("row-hint-affordance"),
    "and the mark is what carries it instead");
});
