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

import { EN } from "../src/text/en.js";
import { TEXT } from "../src/text.js";
import { UpdateCheckRow } from "../src/views/settings/UpdateCheckRow.js";
import { act, create } from "./support/dom-renderer.js";

// react-test-renderer warns on every mount without this, and the warning is
// noise in a suite whose failures should be read.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = TEXT.settings.about.update;

/** The version the row shows on its left. The About page passes the running
 *  version; the row's own behaviour does not depend on its value. */
const VERSION = "0.4.1";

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
  const html = renderToStaticMarkup(React.createElement(UpdateCheckRow, { version: VERSION }));
  assert.ok(html.includes(t.unavailable), "a browser-only environment must state that checks are unavailable");
  // The button is drawn but cannot be pressed: a control that is there and
  // grey says "this exists, it is not available here", which an absent button
  // does not.
  const button = html.match(/<button[^>]*about-update-button[^>]*>/u)?.[0] ?? "";
  assert.match(button, /\bdisabled=""/u, "the button must not be pressable when nothing is behind it");
});

test("D2 place 5: without the shell the reason is named, and it is printed once", () => {
  // The row used to hand the same sentence to the outer Row as its visible
  // hint AND put it in the control slot, so the line read twice over. The
  // existing case above only asked whether the sentence appeared, which a
  // duplicate satisfies. Here the count is the point.
  // The wording also says what the matter is: nothing is connected to the
  // desktop app, rather than "this environment does not support it".
  setWindow({});
  const html = renderToStaticMarkup(React.createElement(UpdateCheckRow, { version: VERSION }));
  assert.equal(t.unavailable, "没有连接到桌面程序，无法检查更新",
    "the sentence must name the cause instead of a blanket \"not supported\"");
  const occurrences = html.split(t.unavailable).length - 1;
  assert.equal(occurrences, 1, `the reason must be printed once, got ${occurrences}:\n${html}`);
  // It is the outcome line under the version row, drawn like a failed check —
  // the bad tone, with a dot that the stylesheet draws on an empty mark — and
  // it stays: unlike a check's result it states a standing fact about this
  // page, so withdrawing it would hide the reason. (Design D5: it used to be
  // muted with a "!" of its own, a third style on one line.)
  const line = html.match(/<span class="about-update-result[^"]*"[^>]*>.*?<\/span><\/span>/u)?.[0] ?? "";
  assert.match(line, /about-update-result is-bad/u, `the reason is not drawn like a failed check:\n${html}`);
  assert.match(line, /about-update-sign"><\/span>/u, `the outcome line's mark is not the empty span a failure's dot is drawn on:\n${html}`);
  assert.equal(line.includes("is-neutral"), false, `the reason is still drawn in the muted tone:\n${html}`);
  assert.match(line, new RegExp(`about-update-sentence">${t.unavailable}<`, "u"),
    `the reason is not the outcome line's sentence:\n${html}`);
});

test("D2 place 5: every outcome is a sentence of its own, worded as agreed", () => {
  // Eight outcomes, eight sentences. Each failure names the problem and what
  // to do about it, so the reader can tell a dead network from a release that
  // has no files without opening anything.
  const expected = [
    [t.upToDate(""), "已是最新版本"],
    [t.available("v0.4.2"), "发现新版本 v0.4.2，左下角已显示提示"],
    [t.networkFailed, "无法连接更新服务器：网络已断开，或代理不可用。请检查网络后重试"],
    [t.timeout, "更新服务器没有及时响应：请稍后重试"],
    [t.feedMissing, "发布页缺少更新文件：非本机网络问题，请联系发布者重新上传安装包"],
    [t.unknown, "更新服务器返回了无法识别的内容：请稍后重试，仍不行请联系发布者"],
    [t.inactive, "当前运行的是开发版，没有可用的更新来源"],
    [t.unavailable, "没有连接到桌面程序，无法检查更新"],
  ] as const;
  for (const [actual, wanted] of expected) {
    assert.equal(actual, wanted);
  }
  // "You are on the latest version" no longer repeats the version in
  // brackets: the version sits on the same line, to the left of the button.
  assert.equal(t.upToDate("0.4.1"), t.upToDate("9.9.9"),
    "the up-to-date sentence must not carry the version any more");
  // The shell hands over the release's version as the publisher wrote it in
  // the feed, without a leading "v". The design prints a found update with
  // one, so it is added here whatever the feed says — and never twice.
  assert.equal(t.available("0.4.2"), "发现新版本 v0.4.2，左下角已显示提示",
    "a found update is printed with a leading v");
  assert.equal(t.available("v0.4.2"), t.available("0.4.2"), "a version that already has the v must not get a second one");
});

test("D2 place 2: a result is withdrawn a few seconds after it is shown", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  withBridge({ checkNow: async () => ({ kind: "up-to-date", current: "0.4.2" }), checkResult: async () => null });
  const renderer = await act(async () => create(React.createElement(UpdateCheckRow, { version: VERSION })));
  const [button] = actionButtons(renderer);
  await act(async () => { (button.props as { onClick: () => void }).onClick(); });

  // Shown the moment the answer arrives.
  let text = textOf(renderer.toJSON());
  assert.ok(text.includes("已是最新版本"), `the result must be shown when it arrives, got: ${text}`);

  // Still there just before the limit, gone after it.
  await act(async () => { context.mock.timers.tick(4_900); });
  text = textOf(renderer.toJSON());
  assert.ok(text.includes("已是最新版本"), "the result was withdrawn too early");
  await act(async () => { context.mock.timers.tick(200); });
  text = textOf(renderer.toJSON());
  assert.equal(text.includes("已是最新版本"), false, `the result must be withdrawn after a few seconds, got: ${text}`);
});

test("D2 place 2: a running check narrates the step it is on, the button says 检查中…", async (context) => {
  // While the check runs, the step sentence under the card names what the
  // shell is doing (restored by the three small issues agreed on issue #2546:
  // the confirmed design had removed the narration, owner asked for it back),
  // the button reads 检查中… once and cannot be pressed again.
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  withBridge({
    checkNow: async () => null,
    checkResult: async () => null,
    checkProgress: async () => "fetch-manifest" as const,
  });
  const renderer = await act(async () => create(React.createElement(UpdateCheckRow, { version: VERSION })));
  const [button] = actionButtons(renderer);
  await act(async () => { (button.props as { onClick: () => void }).onClick(); });
  await act(async () => { context.mock.timers.tick(500); });

  const text = textOf(renderer.toJSON());
  assert.ok(text.includes(t.stepFetchManifest), `the running step is not narrated, got: ${text}`);
  assert.equal(text.split(t.checking).length - 1, 1, "检查中… appears exactly once, on the button");
  const [running] = actionButtons(renderer);
  assert.equal(running.props.disabled, true, "the button cannot be pressed again while the check runs");
  // The step sentence is a neutral (grey-dot) outcome line under the card.
  const line = renderer.root.findAllByProps({ role: "status" })[0];
  assert.ok(line, "the step sentence needs the outcome line under the card");
  assert.ok(String(line.props.className).includes("is-neutral"), `the step line must be neutral, got: ${String(line.props.className)}`);
  assert.equal(line.findAllByProps({ className: "about-update-sign" })[0].children.join(""), "",
    "the step line carries the empty mark the grey dot is drawn on");
});

test("W45: the step sentence follows the shell's progress while the check runs", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const steps = ["waiting", "resolve-release", "fetch-manifest"] as const;
  let reads = 0;
  withBridge({
    checkNow: async () => null,
    checkResult: async () => null,
    checkProgress: async () => steps[Math.min(reads++, steps.length - 1)],
  });
  const renderer = await act(async () => create(React.createElement(UpdateCheckRow, { version: VERSION })));
  const [button] = actionButtons(renderer);
  await act(async () => { (button.props as { onClick: () => void }).onClick(); });
  const seen: string[] = [];
  for (let i = 0; i < steps.length; i += 1) {
    await act(async () => { context.mock.timers.tick(500); });
    seen.push(textOf(renderer.toJSON()));
  }
  assert.ok(seen[0].includes(t.stepWaiting), `first poll should narrate waiting, got: ${seen[0]}`);
  assert.ok(seen[1].includes(t.stepResolveRelease), `second poll should narrate resolving the release list, got: ${seen[1]}`);
  assert.ok(seen[2].includes(t.stepFetchManifest), `third poll should narrate reading the manifest, got: ${seen[2]}`);
  assert.equal(seen[2].includes(t.stepResolveRelease), false, "the previous step must be replaced, not kept alongside");
});

test("W45: a null step (nothing reported yet) shows the connecting sentence", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  withBridge({ checkNow: async () => null, checkResult: async () => null, checkProgress: async () => null });
  const renderer = await act(async () => create(React.createElement(UpdateCheckRow, { version: VERSION })));
  const [button] = actionButtons(renderer);
  await act(async () => { (button.props as { onClick: () => void }).onClick(); });
  await act(async () => { context.mock.timers.tick(500); });
  const text = textOf(renderer.toJSON());
  assert.ok(text.includes(t.stepWaiting), `a null step must fall back to the connecting sentence, got: ${text}`);
});

test("W45: an old shell without checkProgress shows only 检查中…, no step line", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  withBridge({ checkNow: async () => null, checkResult: async () => null, checkProgress: undefined });
  const renderer = await act(async () => create(React.createElement(UpdateCheckRow, { version: VERSION })));
  const [button] = actionButtons(renderer);
  await act(async () => { (button.props as { onClick: () => void }).onClick(); });
  await act(async () => { context.mock.timers.tick(500); });
  const text = textOf(renderer.toJSON());
  assert.equal(text.split(t.checking).length - 1, 1, "检查中… is the only running text");
  assert.equal(renderer.root.findAllByProps({ role: "status" }).length, 0,
    "without a progress channel there is no step line to draw");
  for (const sentence of [t.stepWaiting, t.stepResolveRelease, t.stepFetchManifest, t.stepFetchArtifact]) {
    assert.equal(text.includes(sentence), false, `an old shell must not narrate steps: ${sentence}`);
  }
});

test("W45: the four step sentences exist in both dictionaries and English has no Chinese", () => {
  for (const key of ["stepWaiting", "stepResolveRelease", "stepFetchManifest", "stepFetchArtifact"] as const) {
    const zh = TEXT.settings.about.update[key];
    const en = EN.settings.about.update[key];
    assert.ok(zh.length > 0, `${key} missing in zh`);
    assert.ok(en.length > 0, `${key} missing in en`);
    assert.equal(/[\u4e00-\u9fff]/u.test(en), false, `${key} English sentence contains Chinese: ${en}`);
    assert.ok(/[\u4e00-\u9fff]/u.test(zh), `${key} zh sentence should be Chinese: ${zh}`);
  }
  // The four Chinese sentences are distinct, and the fallback equals the
  // waiting sentence.
  const zhSteps = new Set(["stepWaiting", "stepResolveRelease", "stepFetchManifest", "stepFetchArtifact"]
    .map((k) => TEXT.settings.about.update[k as keyof typeof TEXT.settings.about.update] as string));
  assert.equal(zhSteps.size, 4, "the four step sentences must differ");
});

test("D2 place 2: each outcome carries its mark — a tick for good news, a dot for everything else", async () => {
  // The design draws a green ✓ before a successful outcome and a dot before
  // every other one (design D5 replaced the cross, which in this app means
  // "close"), so the result can be told apart before it is read. The mark
  // sits in a column of its own, so a sentence that wraps stays aligned
  // under its first line.
  // A dot carries no character: it is drawn by the stylesheet on the empty
  // span, and the tone is what gives it its colour — `is-bad` a red dot for a
  // failure, `is-neutral` a muted one for "wait a moment". So for both the
  // mark must be empty, and it must still be there — its column is what keeps
  // the sentence at the same x as the other marks.
  const cases = [
    [{ kind: "up-to-date", current: "0.4.2" }, "✓", "ok"],
    [{ kind: "available", version: "0.4.3" }, "✓", "ok"],
    [{ kind: "error", reason: "network" }, "", "bad"],
    [{ kind: "error", reason: "timeout" }, "", "bad"],
    [{ kind: "error", reason: "feed-missing" }, "", "bad"],
    [{ kind: "error", reason: "unknown" }, "", "bad"],
    [{ kind: "error", reason: "inactive" }, "", "bad"],
    [{ kind: "busy" }, "", "neutral"],
  ] as const;
  for (const [result, mark, tone] of cases) {
    withBridge({ checkNow: async () => result, checkResult: async () => null });
    const renderer = await act(async () => create(React.createElement(UpdateCheckRow, { version: VERSION })));
    const [button] = actionButtons(renderer);
    await act(async () => { (button.props as { onClick: () => void }).onClick(); });

    const line = renderer.root.findAllByProps({ role: "status" })[0];
    assert.ok(line, `${JSON.stringify(result)}: no outcome line was drawn`);
    assert.ok(String(line.props.className).includes(`is-${tone}`),
      `${JSON.stringify(result)}: the outcome line is not ${tone}, got ${String(line.props.className)}`);
    const marks = line.findAllByProps({ className: "about-update-sign" });
    assert.equal(marks.length, 1, `${JSON.stringify(result)}: the outcome needs exactly one mark`);
    assert.equal(marks[0].children.join(""), mark, `${JSON.stringify(result)}: the mark is wrong`);
  }
});

test("D5: the outcome is drawn outside the card, right under it", async () => {
  // The outcome used to be handed to `Row` as its note, and so was drawn
  // INSIDE the card: a third line of it, 24px under the version and only
  // 14px above the card's bottom edge, stretching the card whenever it
  // appeared. It now belongs under the card, as the card's next sibling.
  const result = { kind: "error", reason: "feed-missing" } as const;
  withBridge({ checkNow: async () => result, checkResult: async () => null });
  const renderer = await act(async () => create(React.createElement(UpdateCheckRow, { version: VERSION })));
  const [button] = actionButtons(renderer);
  await act(async () => { (button.props as { onClick: () => void }).onClick(); });

  const card = renderer.root.find((node) => node.props.className === "settings-row");
  // Inside the card there is no outcome, and the card is not laid out as a
  // row that wraps a note onto a second line.
  assert.equal(card.findAllByProps({ role: "status" }).length, 0,
    "the outcome is still drawn inside the card");
  assert.equal(String(card.props.className).includes("has-note"), false,
    "the card is still laid out as a row with a note");
  assert.equal(renderer.root.findAllByProps({ className: "row-note-line" }).length, 0,
    "the card still has a note line inside it");

  // The outcome is on a line of its own, outside the card.
  const notes = renderer.root.findAllByProps({ className: "about-update-note" });
  assert.equal(notes.length, 1, "the outcome needs exactly one line under the card");
  assert.equal(notes[0].findAllByProps({ role: "status" }).length, 1, "the outcome is not on the line under the card");
});

test("D5: the outcome line comes right after the card, with nothing between them", () => {
  // Read off the static markup, where the order of the elements is plain
  // text. The card closes (its last three elements: the control, the title
  // line and the card itself), and the very next thing that opens is the
  // outcome line.
  setWindow({});
  const html = renderToStaticMarkup(React.createElement(UpdateCheckRow, { version: VERSION }));
  const cardEndAt = html.indexOf("</button></div></div>", html.indexOf('class="settings-row'));
  const noteAt = html.indexOf('<div class="about-update-note"');
  assert.ok(cardEndAt >= 0, `the card is not where the test expects it:\n${html}`);
  assert.ok(noteAt > cardEndAt, `the outcome line must come after the card has closed:\n${html}`);
  assert.equal(html.slice(cardEndAt + "</button></div></div>".length, noteAt), "",
    "something is drawn between the card and the outcome line");
  assert.equal(html.includes("has-note"), false, "the card must not be laid out as a row with a note");
  assert.equal(html.includes("row-note-line"), false, "the card must not have a note line inside it");
});

test("W42: bridge present — the row offers the button", () => {
  withBridge({ checkNow: async () => null, checkResult: async () => null });
  const html = renderToStaticMarkup(React.createElement(UpdateCheckRow, { version: VERSION }));
  assert.ok(html.includes("secondary-button"), "the button must render when the shell can answer");
  assert.ok(html.includes(t.action), "and it must be labelled with the action");
});

test("W42: an immediate error (updater not armed) is reported, not swallowed", async () => {
  let calls = 0;
  withBridge({
    checkNow: async () => { calls += 1; return { kind: "error", reason: "inactive" }; },
    checkResult: async () => null,
  });
  const renderer = await act(async () => create(React.createElement(UpdateCheckRow, { version: VERSION })));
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
    const renderer = await act(async () => create(React.createElement(UpdateCheckRow, { version: VERSION })));
    const [button] = actionButtons(renderer);
    await act(async () => { (button.props as { onClick: () => void }).onClick(); });
    const text = textOf(renderer.toJSON());
    assert.ok(text.includes(expected), `expected the row to say ${JSON.stringify(expected)}, got ${JSON.stringify(text)}`);
    assert.ok(!text.includes(t.checking), "and the spinner must be gone");
  }
});

test("W42: 'up to date' and 'available' are checkable claims", () => {
  // A bare "you are up to date" is unfalsifiable if the app checked the
  // wrong feed, so something on the row has to say which version it means.
  // The version used to sit in brackets inside the sentence; in the confirmed
  // design it is printed beside the button instead (the D2 place 6 case in
  // about-settings.test.tsx), so the sentence itself no longer repeats it.
  assert.equal(typeof t.upToDate, "function");
  assert.ok(t.available("0.4.3").includes("0.4.3"), "a found update still names its version");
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
      assert.ok(!/网络连接/.test(sentence) || /非本机网络问题/.test(sentence),
        `${reason} must not tell the user to check the network: ${sentence}`);
    }
  }
  // The feed-missing line has to release the user from the network theory
  // explicitly, because that is the one they will otherwise keep chasing.
  assert.match(t.feedMissing, /非本机网络问题/);
  // The English line says the same thing (design D5): the wording was
  // changed in both dictionaries, so the two are pinned together.
  assert.equal(EN.settings.about.update.feedMissing,
    "The release page has no update file: this is not a problem with this computer's network. Ask the publisher to upload the installer again");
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
  const renderer = await act(async () => create(React.createElement(UpdateCheckRow, { version: VERSION })));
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
  const renderer = await act(async () => create(React.createElement(UpdateCheckRow, { version: VERSION })));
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

test("W45: a shell without the progress channel still offers the button", async () => {
  // An older shell (or a downgrade) has checkNow/checkResult but no
  // checkProgress. The row narrates nothing then (covered above), but the
  // two methods are all it needs and the button must still work.
  withBridge({ checkNow: async () => ({ kind: "up-to-date", current: "0.4.2" }), checkResult: async () => null, checkProgress: undefined });
  const html = renderToStaticMarkup(React.createElement(UpdateCheckRow, { version: VERSION }));
  assert.ok(html.includes("secondary-button"), "a two-method bridge must still get a working row");
});

test("W48: a broken progress channel does not turn a successful check into a network failure", async (context) => {
  // The step is a nicety: it names what the probe is doing while it runs. The
  // verdict is the answer. Reading both in one guarded block let a failure in
  // the first abort the second, and a check that succeeded was then reported
  // as a network problem the user does not have. The progress read therefore
  // has its own try/catch and never stops the verdict read.
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let verdictReads = 0;
  withBridge({
    checkNow: async () => null,
    checkProgress: async () => { throw new Error("IPC channel closed"); },
    checkResult: async () => { verdictReads += 1; return { kind: "up-to-date", current: "0.4.2" }; },
  });
  const renderer = await act(async () => create(React.createElement(UpdateCheckRow, { version: VERSION })));
  const [button] = actionButtons(renderer);
  await act(async () => { (button.props as { onClick: () => void }).onClick(); });
  await act(async () => { context.mock.timers.tick(500); });

  assert.equal(verdictReads, 1, "the verdict is still read when the step cannot be");
  const text = textOf(renderer.toJSON());
  assert.ok(text.includes(t.upToDate("0.4.2")), `a successful check reports its result, got: ${text}`);
  assert.equal(text.includes(t.networkFailed), false, "and does not send the user to debug a network that is fine");
});

test("D2 place 6: an unknown version is not given a v", () => {
  // Without the shell and without a reachable server the About page has no
  // version to show and passes its "unknown" word. A leading "v" belongs to a
  // number; in front of a word it reads as a typo.
  withBridge({ checkNow: async () => null, checkResult: async () => null });
  const html = renderToStaticMarkup(React.createElement(UpdateCheckRow, { version: TEXT.settings.about.unknown }));
  assert.ok(html.includes(`>${TEXT.settings.about.unknown}<`), "the unknown word is not shown");
  assert.equal(html.includes(`v${TEXT.settings.about.unknown}`), false, "the unknown word was given a leading v");
  // The rule lives once in each dictionary, so the two are pinned together.
  assert.equal(EN.settings.about.update.available("0.4.2"), `Version v0.4.2 is available — see the card in the bottom-left corner`);
  assert.equal(EN.settings.about.update.available("v0.4.2"), EN.settings.about.update.available("0.4.2"),
    "the English sentence must not double the v either");
});

test("D2 place 6: before a click the line is only the version and the button", () => {
  // The row used to carry an explanation behind a "!" mark ("when one is found,
  // a card appears…"). In the confirmed design the line is bare: 当前版本, the
  // version with a leading "v", and the button — nothing else to open or read.
  withBridge({ checkNow: async () => null, checkResult: async () => null });
  const html = renderToStaticMarkup(React.createElement(UpdateCheckRow, { version: VERSION }));
  assert.ok(html.includes(TEXT.settings.about.currentVersion), "the line is not labelled 当前版本");
  assert.ok(html.includes(`>v${VERSION}<`), "the version is not printed with a leading v");
  assert.ok(html.includes(t.action), "the check button is missing");
  assert.equal(html.includes("row-hint-affordance"), false,
    "the line must not carry a \"!\" mark any more");
  assert.equal(html.includes("about-update-result"), false,
    "no outcome is drawn before a check has run");
});
