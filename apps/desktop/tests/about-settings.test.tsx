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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { afterEach, test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
// The test runner compiles JSX with the classic runtime, so React has to be in
// scope even though the app itself uses the automatic one.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { WorkspaceActions, WorkspaceState } from "../src/app/use-workspace.js";
import { EN } from "../src/text/en.js";
import { ZH } from "../src/text/zh.js";
import { setLanguage, TEXT } from "../src/text.js";
import { SystemSettingsDialog } from "../src/views/SystemSettingsDialog.js";
import { subscribeFeedbackOpen, type FeedbackSeed } from "../src/feedback/open.js";
import { OfflineScreen } from "../src/views/OfflineScreen.js";
import { AboutSettings, AboutSettingsView } from "../src/views/settings/AboutSettings.js";
import { UpdateCheckRow } from "../src/views/settings/UpdateCheckRow.js";
import { StubClient } from "./api-stub.js";
import { act, create } from "./support/dom-renderer.js";

const SHA = "44d09cd6a1f69f3f0a5c0f70f0a3e6b5c2d1e0f9";
const BUILT_AT = "2026-11-30T18:26:01.000Z";
const FULL = { appVersion: "0.4.0", repoCommit: SHA, builtAt: BUILT_AT, platform: "win32" };
const t = () => TEXT.settings.about;

const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
  // A case may switch the language; the next one starts from Chinese.
  setLanguage("zh-CN");
  if (navigatorDescriptor !== undefined) {
    Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
  }
});

function stubClipboard(): string[] {
  const written: string[] = [];
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: async (value: string) => { written.push(value); } } },
  });
  return written;
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
  });
}

function dialog(group: "about" | "general"): string {
  return renderToStaticMarkup(
    <SystemSettingsDialog
      actions={{} as unknown as WorkspaceActions}
      client={new StubClient().asClient()}
      group={group}
      onClose={() => undefined}
      onGroupChange={() => undefined}
      onShowGuide={() => undefined}
      signedIn
      state={{} as unknown as WorkspaceState}
    />,
  );
}

/** How many times a word is written on the page, counting text only. */
function occurrences(markup: string, word: string): number {
  return markup.split(word).length - 1;
}

test("D4: 设置 › 关于 is one click away at the bottom of the menu, and the menu says it once", () => {
  const markup = dialog("about");
  const menu = markup.slice(0, markup.indexOf("settings-main"));

  // The page is still the last thing in the menu, under everything else: no
  // entry of the menu comes after it.
  assert.ok(menu.includes(`id="settings-nav-option-about"`), "the 关于 entry is missing from the menu");
  const entries = [...menu.matchAll(/id="settings-nav-option-([a-z-]+)"/gu)].map((match) => match[1]);
  assert.equal(entries.at(-1), "about", `关于 is not the last page of the menu: ${entries.join(", ")}`);
  // Every page of the dictionary is in the menu, except the three that main
  // moved to the primary navigation (技能, MCP 服务器 and 专家): the menu must
  // not lose a page, and 关于 must not be the reason one is missing.
  const inPrimaryRail = ["skills", "mcp", "specialists"];
  // This dialog is rendered without a Hyperbot backend, so the Hyperbot page
  // is not listed (#2580).
  const expected = Object.keys(TEXT.settings.system.groups)
    .filter((group) => !inPrimaryRail.includes(group) && group !== "hyperbot");
  assert.deepEqual([...entries].sort(), expected.sort(), "the menu does not list exactly the settings pages");
  // Design D4: the category heading that repeated the page's name is gone, so
  // the word is written once in the menu instead of twice.
  assert.equal(occurrences(menu, ">关于</strong>"), 1, "the menu writes 关于 more than once");
  assert.equal(occurrences(menu, ">关于<"), 1, "the menu writes 关于 more than once");
  // No category heading is left above it: the entry follows a category border
  // directly, the way a page of another category follows its heading.
  assert.ok(!menu.includes(`aria-controls="settings-category-about"`),
    "the 关于 category still has a fold button of its own");
  // The entry's sentence is gone with it, so hovering the entry shows no
  // tooltip — there is nothing left for it to describe.
  const entry = menu.match(/<button[^>]*id="settings-nav-option-about"[^>]*>/u)?.[0] ?? "";
  assert.ok(entry !== "", "the 关于 entry is missing from the menu");
  assert.equal(/\btitle="/u.test(entry), false, "the 关于 entry still has a tooltip");
  // The other entries keep theirs.
  const general = menu.match(/<button[^>]*id="settings-nav-option-general"[^>]*>/u)?.[0] ?? "";
  assert.ok(general.includes(`title="${TEXT.settings.system.groups.general.description}"`),
    "the 通用 entry lost its tooltip");

  // The pane is the About page: its hook has not resolved in static markup, so
  // the loading frame is what proves the switch ran.
  assert.ok(markup.includes(t().loading));
});

test("D4: without a channel bridge the About page is the version line and nothing else", () => {
  const markup = renderToStaticMarkup(
    <AboutSettingsView identity={FULL} loading={false} />,
  );

  // What stays (design D4): the running version and the button that asks
  // whether a newer one exists.
  const update = TEXT.settings.about.update;
  assert.ok(markup.includes(TEXT.settings.about.currentVersion), "the line is not labelled 当前版本");
  assert.ok(markup.includes("v0.4.0"), "the version is not shown with a leading v");
  assert.ok(markup.includes(`>${update.action}</button>`), "the check button is missing");

  // What goes (the three red boxes): the sentence saying where the values come
  // from, and the whole build-identity group — its heading, the button that
  // copied the one-line summary, and the four rows with their copy buttons.
  // Their words are written out here: they are no longer in the dictionary.
  for (const removed of ["构建身份", "版本号", "构建提交", "构建时间", "平台", "复制版本信息", ">复制<"]) {
    assert.equal(markup.includes(removed), false, `the page still writes ${removed}`);
  }
  assert.equal(markup.includes(">0.4.0<"), false, "a second, bare version number is still drawn");
  assert.equal(markup.includes(SHA.slice(0, 8)), false, "the commit is still on the page");
  assert.equal(markup.includes(BUILT_AT), false, "the build time is still on the page");
  assert.equal(markup.includes("win32"), false, "the platform is still on the page");
  assert.equal(markup.includes("/commit/"), false, "the commit link is still on the page");
  assert.equal(markup.includes("about-copy"), false, "a copy control is still on the page");
  assert.equal(markup.includes("about-value"), false, "a build-identity value cell is still on the page");

  // No shell bridge is installed here, so the channel row is not drawn and the
  // page is one row: nothing but the version line sits in the pane. A shell with
  // the channel bridge adds the channel row (covered below).
  assert.equal(occurrences(markup, 'class="settings-row'), 1, "the page has more than one row");
  assert.equal(markup.includes("<section"), false, "the page still has a group of its own");
});

test("D4: no data source adds a line to the page", () => {
  // The line that named the source (the shell's version.json, or /health) is
  // gone for every source, and so is the warning for a page with no source.
  // What each source contributes is the version it knows, or the word for
  // "unknown" when it knows nothing.
  const shell = renderToStaticMarkup(<AboutSettingsView identity={FULL} loading={false} />);
  const health = renderToStaticMarkup(
    <AboutSettingsView identity={{ ...FULL, platform: "linux" }} loading={false} />,
  );
  const none = renderToStaticMarkup(<AboutSettingsView identity={null} loading={false} />);

  assert.ok(shell.includes("v0.4.0"));
  assert.ok(health.includes("v0.4.0"), "/health's build is not shown");
  assert.ok(none.includes(t().unknown), "a page with no source does not say the version is unknown");
  assert.ok(!none.includes("0.0.0"), "the bundle constant leaked into the About page");
  for (const [name, markup] of [["shell", shell], ["health", health], ["none", none]] as const) {
    assert.equal(occurrences(markup, 'class="settings-row'), 1, `the ${name} page has more than one row`);
    assert.equal(markup.includes("settings-hint"), false, `the ${name} page still carries a note`);
    assert.equal(markup.includes("is-warn"), false, `the ${name} page still carries a warning`);
  }
});

test("D4: the English page is the same one line", () => {
  // Design D4 holds in both languages: the same page, the same removals.
  setLanguage("en");
  const page = renderToStaticMarkup(<AboutSettingsView identity={FULL} loading={false} />);
  const update = EN.settings.about.update;
  assert.ok(page.includes(EN.settings.about.currentVersion), "the line is not labelled Current version");
  assert.ok(page.includes(">v0.4.0<"), "the version is not shown");
  assert.equal(occurrences(page, 'class="settings-row'), 1, "the page has more than one row");
  for (const removed of ["Build identity", "Build commit", "Build time", "Platform", "Copy version information"]) {
    assert.equal(page.includes(removed), false, `the page still writes ${removed}`);
  }

  const markup = dialog("about");
  const menu = markup.slice(0, markup.indexOf("settings-main"));
  assert.equal(occurrences(menu, ">About<"), 1, "the menu writes About more than once");
  const header = markup.match(/<header class="settings-detail-header">(.*?)<\/header>/u)?.[1] ?? "";
  assert.equal(header.includes("<p"), false, "the pane's header still has a sentence under the title");
  const entry = menu.match(/<button[^>]*id="settings-nav-option-about"[^>]*>/u)?.[0] ?? "";
  assert.ok(entry !== "", "the About entry is missing from the menu");
  assert.equal(/\btitle="/u.test(entry), false, "the About entry still has a tooltip");
});

test("D4: the About page has no sentence under its heading", () => {
  // The pane's header used to repeat the menu entry's description under the
  // title. The title now stands on its own.
  const markup = dialog("about");
  const header = markup.match(/<header class="settings-detail-header">(.*?)<\/header>/u)?.[1] ?? "";
  assert.ok(header !== "", "the pane's header was not found");
  assert.equal((header.match(/<h3>/gu) ?? []).length, 1, "the pane does not have exactly one title");
  assert.equal(header.includes("<p"), false, "the pane's header still has a sentence under the title");
});

test("D4: the loading frame is the only thing drawn while the version is read", () => {
  const markup = renderToStaticMarkup(<AboutSettingsView identity={null} loading />);
  assert.ok(markup.includes(t().loading));
  assert.equal(markup.includes(t().unknown), false, "unknown values are shown before anything was read");
});

test("D2 place 6: the version and the check button share the first line of the page", () => {
  // The manual check moved here from 通用. The line is the first thing on the
  // page: 当前版本 and the version on the left, 检查更新 on the right.
  // The version carries a leading "v", the way the update card writes it.
  const update = TEXT.settings.about.update;
  const markup = renderToStaticMarkup(
    <AboutSettingsView identity={FULL} loading={false} />,
  );

  const label = markup.indexOf(TEXT.settings.about.currentVersion);
  const version = markup.indexOf("v0.4.0");
  const button = markup.indexOf(`>${update.action}</button>`);
  assert.ok(label >= 0, "the line is not labelled 当前版本");
  assert.ok(version >= 0, "the version is not shown with a leading v");
  assert.ok(button >= 0, "the check button is missing from the 关于 page");

  // One line: label and version are in the row's title cell, the button is in
  // its control cell, and nothing closes the row between them.
  const titleCell = markup.lastIndexOf("row-title", label);
  const controlCell = markup.lastIndexOf("row-control", button);
  assert.ok(titleCell >= 0 && titleCell < label, "当前版本 is not in a row's title cell");
  // The version is printed after the label, not in the control slot.
  const versionCell = markup.lastIndexOf("row-after", version);
  assert.ok(versionCell >= 0 && versionCell < version, "the version is not in the label cell");
  assert.ok(controlCell > versionCell, "the button is not in the row's control cell");
  assert.equal(markup.slice(titleCell, controlCell).includes("settings-row"), false,
    "the version and the button ended up in two different rows");
  assert.equal(markup.slice(titleCell, controlCell).includes("row-hint"), false,
    "the line must not carry a \"!\" mark");
});

test("D2 place 6: the update check is no longer on 通用", () => {
  // Moving the row here means it is gone from where it was. Leaving a second
  // copy would give the user two buttons for one check.
  const markup = dialog("general");
  const update = TEXT.settings.about.update;
  assert.equal(markup.includes(`>${update.action}</button>`), false,
    "通用 must not offer the update check any more");
  assert.ok(markup.includes(TEXT.settings.system.groups.general.description),
    "the page itself is still there");
});

test("D2 place 5: without the shell the reason stays and the button cannot be pressed", () => {
  // A plain browser (a browser-only dev server) has nothing to check with. The
  // design keeps the button on the page but grey, and states the cause once,
  // under the version row. Unlike the result of a check, this line does not
  // go away: it is a standing fact, and hiding it would leave a grey button
  // with no explanation. The row decides this from the shell bridge alone, so
  // the case makes sure no shell is in reach.
  delete (globalThis as { window?: unknown }).window;
  const markup = renderToStaticMarkup(<AboutSettingsView identity={FULL} loading={false} />);
  const update = TEXT.settings.about.update;
  assert.equal(markup.split(update.unavailable).length - 1, 1, "the reason is not printed exactly once");
  const button = markup.match(/<button[^>]*about-update-button[^>]*>/u)?.[0] ?? "";
  assert.match(button, /\bdisabled=""/u, "the button can be pressed with nothing behind it");
  // The line is drawn like a failed check (design D5): red, with a dot. It
  // used to be muted with a "!" of its own.
  assert.match(markup, /about-update-result is-bad/u, "the reason is not drawn like a failed check");
  assert.equal(markup.includes("about-update-result is-neutral"), false, "the reason is still drawn in the muted tone");
});

test("the update channel row sits beside the update check only when the shell offers the channel bridge", () => {
  // The channel row is a shell capability: a shell that implements
  // channel()/setChannel() draws it right under the version row; a browser or
  // an older shell has neither method and keeps the single row.
  const channel = t().channel;
  const updateCheck = { checkNow: async () => null, checkResult: async () => null };
  (globalThis as { window?: unknown }).window = {
    sdShell: {
      update: {
        ...updateCheck,
        channel: async () => "release" as const,
        setChannel: async () => ({ ok: true as const, channel: "daily" as const }),
      },
    },
  };
  const page = renderToStaticMarkup(<AboutSettingsView identity={FULL} loading={false} />);
  assert.equal(occurrences(page, 'class="settings-row'), 2,
    "a shell with the channel bridge must draw the version row and the channel row");
  assert.ok(page.includes(channel.title), "the channel row is missing from the About page");
  assert.ok(page.includes(channel.options.release.description), "the release description is missing from the About page");
  assert.ok(page.includes(channel.options.daily.description), "the daily description is missing from the About page");
  assert.ok(page.includes(`aria-label="${channel.title}"`), "the channel pills must be grouped under the channel title");
  assert.ok(page.includes('class="settings-section about-channel"'),
    "the channel row must sit in a settings section so the shared pill styles apply");
  const version = page.indexOf(TEXT.settings.about.currentVersion);
  const channelRow = page.indexOf("about-channel");
  const updateRow = page.indexOf('class="about-update"');
  assert.ok(version >= 0 && updateRow >= 0 && channelRow > updateRow && channelRow > version,
    "the channel row must follow the update check row, which carries the version line");

  // An older shell has the update check but neither channel method: the page
  // keeps its single version row and draws no channel control.
  (globalThis as { window?: unknown }).window = { sdShell: { update: updateCheck } };
  const old = renderToStaticMarkup(<AboutSettingsView identity={FULL} loading={false} />);
  assert.equal(occurrences(old, 'class="settings-row'), 1, "an old shell must keep the single version row");
  assert.equal(old.includes(channel.title), false, "an old shell must not be shown the channel row");
  assert.equal(old.includes("aria-pressed"), false, "an old shell must not be shown channel pills");
});

test("the page asks the shell first, then the authenticated /health build", async () => {
  (globalThis as { window?: unknown }).window = {
    sdShell: { build: async () => ({ ...FULL, appVersion: "0.4.0-shell" }) },
  };
  const shellClient = new StubClient().reply({});
  const shellRendered = await act(async () => create(
    React.createElement(AboutSettings, { client: shellClient.asClient() }),
  ));
  await flush();
  const shellText = JSON.stringify(shellRendered.toJSON());
  assert.ok(shellText.includes("0.4.0-shell"));
  assert.equal(shellClient.calls.length, 0, "/health was asked even though the shell answered");

  delete (globalThis as { window?: unknown }).window;
  const healthClient = new StubClient().reply({ build: { ...FULL, appVersion: "0.4.0-health" } });
  const healthRendered = await act(async () => create(
    React.createElement(AboutSettings, { client: healthClient.asClient() }),
  ));
  await flush();
  const healthText = JSON.stringify(healthRendered.toJSON());
  assert.ok(healthText.includes("0.4.0-health"));
  assert.equal(healthClient.calls[0]?.path, "/api/health");

  const noneClient = new StubClient().reply({});
  const noneRendered = await act(async () => create(
    React.createElement(AboutSettings, { client: noneClient.asClient() }),
  ));
  await flush();
  assert.ok(JSON.stringify(noneRendered.toJSON()).includes(t().unknown));
});

test("both dictionaries carry the About page's whole key set", () => {
  const zh = ZH.settings.about as Record<string, unknown>;
  const en = EN.settings.about as Record<string, unknown>;
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());

  // Design D4 removed the build-identity group and the line naming the source,
  // so none of their words is part of the page any more.
  const required = ["currentVersion", "update", "channel", "unknown", "loading"];
  for (const key of required) {
    assert.ok(key in zh, `zh is missing settings.about.${key}`);
    assert.ok(key in en, `en is missing settings.about.${key}`);
  }
  for (const key of [
    "heading", "appVersion", "appVersionHint", "repoCommit", "repoCommitHint", "builtAt",
    "builtAtHint", "platform", "platformHint", "copy", "copyRow", "copied", "copyFailed",
    "copySummary", "noShell", "healthSource", "shellSource", "builtAtValue",
  ]) {
    assert.equal(key in zh, false, `zh still carries settings.about.${key}, which nothing shows`);
    assert.equal(key in en, false, `en still carries settings.about.${key}, which nothing shows`);
  }
  assert.equal(ZH.settings.system.groups.about.label, "关于");
  assert.equal(EN.settings.system.groups.about.label, "About");
});

test("D4: neither language has a sentence under the About title", () => {
  // The description is what the menu showed as the entry's tooltip and the
  // pane repeated under its title. With the sentence gone from the page, the
  // entry no longer carries it either.
  for (const dictionary of [ZH, EN]) {
    assert.equal(dictionary.settings.system.groups.about.description, "",
      "the About entry still carries a description");
  }
});

test("the offline screen's feedback diagnostic carries appVersion and the short commit", async () => {
  stubClipboard();
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: { writeText: async () => undefined },
      platform: "test-platform",
      userAgent: "test-agent",
    },
  });
  (globalThis as { window?: unknown }).window = {
    location: { origin: "http://127.0.0.1:4310" },
    sdShell: { build: async () => FULL },
  };
  const seeds: FeedbackSeed[] = [];
  const unsubscribe = subscribeFeedbackOpen((seed) => seeds.push(seed));
  try {
    const renderer = await act(async () => create(
      React.createElement(OfflineScreen, {
        client: new StubClient().reply({}).asClient(),
        onRetry: () => undefined,
        reason: "unreachable",
      }),
    ));
    await flush();
    const feedbackButton = renderer.root.findAllByType("button")
      .find((candidate) => candidate.children.includes(TEXT.feedback.entry));
    assert.ok(feedbackButton, "the offline screen lost its feedback entry");
    await act(async () => { feedbackButton.props.onClick(); });
    await flush();

    assert.equal(seeds.length, 1);
    const diagnostics = seeds[0]?.diagnostics ?? "";
    assert.match(diagnostics, /0\.4\.0/);
    assert.match(diagnostics, /44d09cd6/);
    assert.ok(!diagnostics.includes("0.0.0"), "the diagnostic fell back to the desktop bundle's version");
  } finally {
    unsubscribe();
  }
});

test("an About update request starts the check once and is not repeated on remount", async () => {
  let checks = 0;
  (globalThis as { window?: unknown }).window = {
    sdShell: {
      update: {
        checkNow: async () => { checks += 1; return { kind: "up-to-date", current: "0.4.0" }; },
        checkResult: async () => ({ kind: "up-to-date", current: "0.4.0" }),
      },
    },
  };
  function Harness({ show }: { show: boolean }) {
    const [pending, setPending] = React.useState(true);
    return show
      ? <UpdateCheckRow autoCheck={pending} onAutoCheck={() => setPending(false)} version="0.4.0" />
      : null;
  }
  const renderer = await act(async () => create(<Harness show />));
  try {
    await flush();
    assert.equal(checks, 1);
    await act(async () => { renderer.update(<Harness show={false} />); });
    await act(async () => { renderer.update(<Harness show />); });
    await flush();
    assert.equal(checks, 1, "returning to About must not rerun the one-shot check");
  } finally {
    await act(async () => { renderer.unmount(); });
  }
});
