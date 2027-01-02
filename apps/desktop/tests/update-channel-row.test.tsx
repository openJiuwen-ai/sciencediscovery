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
 * 设置 › 关于 › 更新渠道.
 *
 * The row is a thin shell over `window.sdShell.update.channel` / `setChannel`, so
 * what needs pinning is the set of states it must not confuse: no bridge (plain
 * browser or old shell), the default release selection, the stored daily
 * selection read on mount, a switch that is still in flight, a busy updater, and
 * an IPC failure. The selected pill moves only on `{ ok: true }`, which is what
 * keeps a refused switch on the old channel.
 *
 * Two things about the markup these cases read:
 *  - `Pills` is the shared segmented control; each button carries
 *    `aria-pressed` for the selected channel, so selection is read from that
 *    rather than from the cosmetic `active` class.
 *  - `Row` is rendered with a `note` (both channel descriptions and the switch's
 *    outcome), so there is no "!" hint button beside the pills.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { afterEach, test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { EN } from "../src/text/en.js";
import { ZH } from "../src/text/zh.js";
import { getLanguage, setLanguage, TEXT } from "../src/text.js";
import { AboutSettingsView } from "../src/views/settings/AboutSettings.js";
import {
  UpdateChannelRow,
  type ChannelSwitchResult,
  type UpdateChannel,
  type UpdateChannelBridge,
} from "../src/views/settings/UpdateChannelRow.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

// react-test-renderer warns on every mount without this, and the warning is
// noise in a suite whose failures should be read.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = () => TEXT.settings.about.channel;

/** A window stub with just enough surface for anything under the row that
 *  touches the document. The channel logic itself reads only `sdShell.update`. */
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

/** Install the shell's channel bridge, with a working default so a case that
 *  only cares about one half does not have to spell out the other. */
function withBridge(over: Partial<UpdateChannelBridge> = {}): void {
  setWindow({
    sdShell: {
      update: {
        channel: async (): Promise<UpdateChannel> => "release",
        setChannel: async (): Promise<ChannelSwitchResult> => ({ ok: true, channel: "release" }),
        ...over,
      },
    },
  });
}

afterEach(() => {
  setWindow(undefined);
  // A case may switch the language; the next one starts from Chinese.
  setLanguage("zh-CN");
});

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

async function flush(): Promise<void> {
  await act(async () => {
    for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
  });
}

async function mount(): Promise<ReactTestRenderer> {
  const renderer = await act(async () => create(<UpdateChannelRow />));
  await flush();
  return renderer;
}

/** The two channel pills, in order. `Row` has no hint here, so these are the
 *  only buttons the row draws. */
function pills(view: ReactTestRenderer): ReactTestInstance[] {
  return view.root.findAllByType("button").filter((node) => node.props["aria-pressed"] !== undefined);
}

function pill(view: ReactTestRenderer, label: string): ReactTestInstance {
  const node = pills(view).find((item) => item.children.includes(label));
  assert.ok(node, `no channel pill labelled ${JSON.stringify(label)}`);
  return node;
}

function selected(node: ReactTestInstance): boolean {
  return node.props["aria-pressed"] === true;
}

function inLanguage(locale: "zh-CN" | "en", body: () => void): void {
  const before = getLanguage();
  setLanguage(locale);
  try {
    body();
  } finally {
    setLanguage(before);
  }
}

test("no channel bridge: the row is not drawn at all", async () => {
  // A plain browser has no shell at all. The row is absent, not greyed: there is
  // no choice it could save.
  delete (globalThis as { window?: unknown }).window;
  assert.equal(renderToStaticMarkup(<UpdateChannelRow />), "", "a plain browser must not draw the channel row");

  // A shell from before the release.yaml updater has the update bridge but
  // neither channel method.
  setWindow({ sdShell: { update: { checkNow: async () => null, checkResult: async () => null } } });
  assert.equal(renderToStaticMarkup(<UpdateChannelRow />), "", "an old shell must not draw the channel row");

  // Half a bridge is not a bridge: a shell with only one of the two methods
  // cannot both read and save the setting, so the row stays out.
  for (const half of [
    { channel: async () => "release" },
    { setChannel: async () => ({ ok: true, channel: "release" }) },
  ]) {
    setWindow({ sdShell: { update: half } });
    assert.equal(renderToStaticMarkup(<UpdateChannelRow />), "",
      `a half bridge (${Object.keys(half)[0]} alone) must not draw the channel row`);
  }

  // And the same on the About page in a browser: the update row keeps its
  // unavailable state, and no channel copy or dead pill leaks in.
  delete (globalThis as { window?: unknown }).window;
  const about = renderToStaticMarkup(<AboutSettingsView identity={null} loading={false} />);
  assert.equal(about.includes(t().title), false, "the channel row leaked into a browser-only About page");
  assert.equal(about.includes("aria-pressed"), false, "a channel pill leaked into a browser-only About page");

  // Mounting the row directly draws nothing either.
  const renderer = await act(async () => create(<UpdateChannelRow />));
  try {
    assert.equal(renderer.toJSON(), null, "the unsupported row must render nothing");
    assert.equal(renderer.root.findAllByType("button").length, 0, "the unsupported row must have no controls");
  } finally {
    await act(async () => { renderer.unmount(); });
  }
});

test("the default is release, and both channels' meanings are on the page", async () => {
  let reads = 0;
  withBridge({ channel: async () => { reads += 1; return "release"; } });

  // Static markup: the default selection and both descriptions are present
  // before the stored choice has even been read.
  const html = renderToStaticMarkup(<UpdateChannelRow />);
  const channel = t();
  assert.ok(html.includes(channel.title), "the row is not labelled 更新渠道");
  assert.ok(html.includes(channel.options.release.label), "the release pill is missing");
  assert.ok(html.includes(channel.options.daily.label), "the daily pill is missing");
  assert.ok(html.includes(channel.options.release.description), "the release description is missing");
  assert.ok(html.includes(channel.options.daily.description), "the daily description is missing");
  assert.ok(html.includes(channel.optionLine(channel.options.release.label, channel.options.release.description)),
    "the release description is not joined to its option name");
  assert.ok(html.includes(channel.optionLine(channel.options.daily.label, channel.options.daily.description)),
    "the daily description is not joined to its option name");
  assert.equal(html.includes("row-hint-affordance"), false, "the channel row must not carry a \"!\" mark");

  const renderer = await mount();
  try {
    assert.equal(reads, 1, "entering the page must read the stored channel exactly once");
    assert.equal(pills(renderer).length, 2, "there must be exactly two channel pills");
    assert.equal(selected(pill(renderer, channel.options.release.label)), true, "release must be selected by default");
    assert.equal(selected(pill(renderer, channel.options.daily.label)), false, "daily must not be selected by default");
  } finally {
    await act(async () => { renderer.unmount(); });
  }
});

test("entering the page selects a stored daily channel", async () => {
  let reads = 0;
  withBridge({ channel: async () => { reads += 1; return "daily"; } });
  const renderer = await mount();
  try {
    assert.equal(reads, 1, "the stored channel must be read on mount");
    assert.equal(selected(pill(renderer, t().options.daily.label)), true, "the stored daily choice must be selected");
    assert.equal(selected(pill(renderer, t().options.release.label)), false, "release must not stay selected over a stored daily choice");
  } finally {
    await act(async () => { renderer.unmount(); });
  }
});

test("a stored value this build does not know falls back to release", async () => {
  withBridge({ channel: async () => "nightly" as unknown as UpdateChannel });
  const renderer = await mount();
  try {
    assert.equal(selected(pill(renderer, t().options.release.label)), true, "an unknown stored channel must fall back to release");
    assert.equal(selected(pill(renderer, t().options.daily.label)), false);
  } finally {
    await act(async () => { renderer.unmount(); });
  }
});

test("choosing daily calls setChannel(daily), disables both pills while it runs, and selects it only after ok", async () => {
  const writes: UpdateChannel[] = [];
  let settle: (value: ChannelSwitchResult) => void = () => undefined;
  const pending = new Promise<ChannelSwitchResult>((resolve) => { settle = resolve; });
  withBridge({
    channel: async () => "release",
    setChannel: async (next) => { writes.push(next); return await pending; },
  });
  const renderer = await mount();
  try {
    const daily = pill(renderer, t().options.daily.label);
    await act(async () => { (daily.props.onClick as () => void)(); });

    // In flight: the write went out once, both pills are disabled, and the old
    // channel is still the selected one.
    assert.deepEqual(writes, ["daily"], "the click must call setChannel(daily) exactly once");
    assert.equal(pill(renderer, t().options.daily.label).props.disabled, true, "daily must be disabled while switching");
    assert.equal(pill(renderer, t().options.release.label).props.disabled, true, "release must be disabled while switching");
    assert.equal(selected(pill(renderer, t().options.release.label)), true, "the old channel must stay selected until the switch succeeds");
    assert.equal(selected(pill(renderer, t().options.daily.label)), false, "the new channel must not be selected before the shell accepts it");
    assert.ok(textOf(renderer.toJSON()).includes(t().switching), "the row should say it is switching");

    // A second press while the first write is pending must not write again.
    await act(async () => { (pill(renderer, t().options.daily.label).props.onClick as () => void)(); });
    assert.deepEqual(writes, ["daily"], "a double click must not send a second switch");

    await act(async () => {
      settle({ ok: true, channel: "daily" });
      await pending;
    });
    await flush();
    assert.equal(selected(pill(renderer, t().options.daily.label)), true, "a successful switch must select the new channel");
    assert.equal(selected(pill(renderer, t().options.release.label)), false, "the old channel must give up the selection");
    assert.equal(pill(renderer, t().options.daily.label).props.disabled, false, "the pills must be enabled again after the answer");
    const text = textOf(renderer.toJSON());
    for (const sentence of [t().switching, t().busy, t().failed]) {
      assert.equal(text.includes(sentence), false, `no notice must remain after a successful switch: ${sentence}`);
    }
  } finally {
    await act(async () => { renderer.unmount(); });
  }
});

test("a busy updater says so and keeps the old channel", async () => {
  const writes: UpdateChannel[] = [];
  withBridge({
    channel: async () => "release",
    // The refusal is what decides this case; even if a shell named another
    // channel in it, the row keeps the one it had.
    setChannel: async (next) => { writes.push(next); return { ok: false, reason: "busy", channel: "daily" }; },
  });
  const renderer = await mount();
  try {
    await act(async () => { (pill(renderer, t().options.daily.label).props.onClick as () => void)(); });
    await flush();

    assert.deepEqual(writes, ["daily"]);
    const text = textOf(renderer.toJSON());
    assert.ok(text.includes(t().busy), `the busy refusal must name its own cause, got: ${text}`);
    assert.equal(t().busy, "正在下载或安装，暂不能切换渠道");
    assert.equal(text.includes(t().failed), false, "a busy refusal must not read as a generic failure");
    assert.equal(text.includes(t().switching), false, "the switching line must be replaced by the answer");
    assert.equal(selected(pill(renderer, t().options.release.label)), true, "a busy refusal must keep the previous channel");
    assert.equal(selected(pill(renderer, t().options.daily.label)), false, "a busy refusal must not move the selection");
    assert.equal(pill(renderer, t().options.daily.label).props.disabled, false, "the pills must be usable again after the refusal");
    assert.equal(pill(renderer, t().options.release.label).props.disabled, false);
  } finally {
    await act(async () => { renderer.unmount(); });
  }
});

test("an IPC throw or a non-busy refusal reports a failed switch and keeps the old channel", async () => {
  const failures: { name: string; setChannel: NonNullable<UpdateChannelBridge["setChannel"]> }[] = [
    { name: "throws", setChannel: async () => { throw new Error("IPC channel closed"); } },
    { name: "refuses", setChannel: async () => ({ ok: false, channel: "release" }) },
  ];
  for (const failure of failures) {
    withBridge({ channel: async () => "release", setChannel: failure.setChannel });
    const renderer = await mount();
    try {
      await act(async () => { (pill(renderer, t().options.daily.label).props.onClick as () => void)(); });
      await flush();

      const text = textOf(renderer.toJSON());
      assert.ok(text.includes(t().failed), `${failure.name}: the failed switch must be reported, got: ${text}`);
      assert.equal(t().failed, "渠道切换失败，请重试");
      assert.equal(text.includes(t().busy), false, `${failure.name}: a failure must not be reported as busy`);
      assert.equal(text.includes(t().switching), false, `${failure.name}: the switching line must be replaced by the answer`);
      assert.equal(selected(pill(renderer, t().options.release.label)), true, `${failure.name}: the old channel must stay selected`);
      assert.equal(selected(pill(renderer, t().options.daily.label)), false, `${failure.name}: the selection must not move`);
      assert.equal(pill(renderer, t().options.daily.label).props.disabled, false, `${failure.name}: the pills must be enabled again`);
    } finally {
      await act(async () => { renderer.unmount(); });
    }
  }
});

test("a failed channel read keeps release selected and reports the failure", async () => {
  withBridge({ channel: async () => { throw new Error("channel store unreadable"); } });
  const renderer = await mount();
  try {
    assert.equal(selected(pill(renderer, t().options.release.label)), true, "the release default must stay selected");
    assert.equal(selected(pill(renderer, t().options.daily.label)), false);
    const text = textOf(renderer.toJSON());
    assert.ok(text.includes(t().failed), `a failed read must be reported, got: ${text}`);
    assert.equal(pill(renderer, t().options.release.label).props.disabled, false, "the row must remain usable for a retry");
  } finally {
    await act(async () => { renderer.unmount(); });
  }
});

test("both dictionaries carry the channel row's whole wording, and both render it", () => {
  const zh = ZH.settings.about.channel;
  const en = EN.settings.about.channel;
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), "zh and en must carry the same channel keys");
  assert.deepEqual(Object.keys(zh.options).sort(), ["daily", "release"]);
  assert.deepEqual(Object.keys(zh.options.release).sort(), ["description", "label"]);
  assert.deepEqual(Object.keys(zh.options.daily).sort(), ["description", "label"]);

  // The exact Chinese wording agreed for the row.
  assert.equal(zh.title, "更新渠道");
  assert.equal(zh.options.release.label, "正式版");
  assert.equal(zh.options.release.description, "适合日常使用、稳定优先");
  assert.equal(zh.options.daily.label, "开发版");
  assert.equal(zh.options.daily.description, "可提前体验新功能，但可能不稳定");
  assert.equal(zh.busy, "正在下载或安装，暂不能切换渠道");
  assert.equal(zh.failed, "渠道切换失败，请重试");
  assert.equal(zh.optionLine("正式版", "适合日常使用、稳定优先"), "正式版：适合日常使用、稳定优先");

  // English says the same thing and leaves no Chinese behind.
  const cjk = /[\u3400-\u9fff]/u;
  assert.equal(en.title, "Update channel");
  for (const key of ["title", "switching", "busy", "failed"] as const) {
    assert.ok(en[key].length > 0, `en channel.${key} is empty`);
    assert.equal(cjk.test(en[key]), false, `en channel.${key} contains Chinese: ${en[key]}`);
  }
  for (const option of ["release", "daily"] as const) {
    assert.ok(en.options[option].label.length > 0, `en channel.options.${option}.label is empty`);
    assert.ok(en.options[option].description.length > 0, `en channel.options.${option}.description is empty`);
    assert.equal(cjk.test(en.options[option].label + en.options[option].description), false,
      `en channel.options.${option} contains Chinese`);
    assert.ok(cjk.test(zh.options[option].label + zh.options[option].description),
      `zh channel.options.${option} should be Chinese`);
  }
  assert.equal(en.optionLine("Release", "For everyday use, with stability first"),
    "Release: For everyday use, with stability first");

  // The rendered row in each language: title, both option labels and both
  // descriptions. The inactive language must not leak into the English page.
  for (const [locale, dict] of [["zh-CN", zh], ["en", en]] as const) {
    withBridge();
    inLanguage(locale, () => {
      const html = renderToStaticMarkup(<UpdateChannelRow />);
      assert.ok(html.includes(dict.title), `${locale}: title is not rendered`);
      for (const option of ["release", "daily"] as const) {
        assert.ok(html.includes(dict.options[option].label), `${locale}: ${option} label is not rendered`);
        assert.ok(html.includes(dict.options[option].description), `${locale}: ${option} description is not rendered`);
        assert.ok(html.includes(dict.optionLine(dict.options[option].label, dict.options[option].description)),
          `${locale}: ${option} option line is not rendered`);
      }
      if (locale === "en") assert.equal(cjk.test(html), false, `the English channel row contains Chinese:\n${html}`);
    });
  }
});

test("the busy and failure sentences render in English too", async () => {
  assert.equal(EN.settings.about.channel.busy,
    "A download or installation is in progress, so the channel cannot be switched right now");
  assert.equal(EN.settings.about.channel.failed, "Could not switch the channel. Try again.");

  const failures: { setChannel: NonNullable<UpdateChannelBridge["setChannel"]>; sentence: string }[] = [
    { setChannel: async () => ({ ok: false, reason: "busy", channel: "release" }), sentence: EN.settings.about.channel.busy },
    { setChannel: async () => { throw new Error("IPC failed"); }, sentence: EN.settings.about.channel.failed },
  ];
  for (const failure of failures) {
    withBridge({ channel: async () => "release", setChannel: failure.setChannel });
    setLanguage("en");
    const renderer = await mount();
    try {
      await act(async () => {
        const daily = pill(renderer, EN.settings.about.channel.options.daily.label);
        (daily.props.onClick as () => void)();
      });
      await flush();
      const text = textOf(renderer.toJSON());
      assert.ok(text.includes(failure.sentence), `expected ${JSON.stringify(failure.sentence)}, got: ${text}`);
      assert.equal(/[\u3400-\u9fff]/u.test(text), false, `the English row contains Chinese: ${text}`);
    } finally {
      await act(async () => { renderer.unmount(); });
    }
  }
});
