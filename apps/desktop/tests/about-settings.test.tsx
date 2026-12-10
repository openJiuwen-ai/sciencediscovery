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
import { TEXT } from "../src/text.js";
import { SystemSettingsDialog } from "../src/views/SystemSettingsDialog.js";
import { subscribeFeedbackOpen, type FeedbackSeed } from "../src/feedback/open.js";
import { OfflineScreen } from "../src/views/OfflineScreen.js";
import { AboutSettings, AboutSettingsView } from "../src/views/settings/AboutSettings.js";
import { StubClient } from "./api-stub.js";
import { act, create } from "./support/dom-renderer.js";

const SHA = "44d09cd6a1f69f3f0a5c0f70f0a3e6b5c2d1e0f9";
const BUILT_AT = "2026-11-30T18:26:01.000Z";
const FULL = { appVersion: "0.4.0", repoCommit: SHA, builtAt: BUILT_AT, platform: "win32" };
const t = () => TEXT.settings.about;

const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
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

test("设置 › 关于 is one click away in its own category at the bottom of the menu", () => {
  const markup = renderToStaticMarkup(
    <SystemSettingsDialog
      actions={{} as unknown as WorkspaceActions}
      client={new StubClient().asClient()}
      group="about"
      onClose={() => undefined}
      onGroupChange={() => undefined}
      onShowGuide={() => undefined}
      signedIn
      state={{} as unknown as WorkspaceState}
    />,
  );

  // The directory entry carries the About description, and the pane is the
  // About page (its hook has not resolved in static markup, so the loading
  // frame is what proves the switch ran). 关于 used to sit under 系统; it is
  // now the last category of the menu, on its own (design D2 place 9), which
  // is what the case in settings-pages.test.tsx pins.
  assert.ok(markup.includes(`title="${TEXT.settings.system.groups.about.description}"`));
  assert.ok(markup.includes(TEXT.settings.system.groups.about.label));
  assert.ok(markup.includes(t().loading));
});

test("the shell's identity fills every row, with a real commit link and UTC text", () => {
  const markup = renderToStaticMarkup(
    <AboutSettingsView identity={FULL} loading={false} source="shell" />,
  );

  assert.ok(markup.includes(t().heading));
  assert.ok(markup.includes(t().appVersion));
  assert.ok(markup.includes("0.4.0"));
  assert.ok(markup.includes(t().repoCommit));
  assert.ok(markup.includes("44d09cd6"), "the commit is shortened for display");
  assert.ok(
    markup.includes(`href="https://github.com/openJiuwen-ai/sciencediscovery/commit/${SHA}"`),
    "the short SHA is not clickable",
  );
  assert.ok(markup.includes(BUILT_AT), "the UTC build time is not quoted verbatim");
  assert.ok(markup.includes("本地时区"), "the build time is not also shown in local time");
  assert.ok(markup.includes(t().platform));
  assert.ok(markup.includes("win32"));
  assert.ok(markup.includes(t().copySummary));
  assert.ok(markup.includes(t().shellSource));
});

test("a payload whose commit is unknown paints text, never a dead GitHub link", () => {
  const markup = renderToStaticMarkup(
    <AboutSettingsView identity={{ appVersion: "0.4.0", repoCommit: "unknown" }} loading={false} source="shell" />,
  );

  assert.ok(!markup.includes("/commit/"), "an unknown commit was linked");
  assert.ok(markup.includes(t().unknown));
  assert.ok(!markup.includes("0.0.0"), "the bundle constant leaked into the About page");
});

test("without a shell identity the page says so instead of inventing a version", () => {
  const markup = renderToStaticMarkup(
    <AboutSettingsView identity={null} loading={false} source="none" />,
  );

  assert.ok(markup.includes(t().noShell), "the explicit no-shell sentence is missing");
  assert.ok(markup.includes(t().unknown));
  assert.ok(!markup.includes("0.0.0"));
  // There is nothing to copy, so the summary control is disabled rather than
  // producing a line full of placeholders.
  assert.match(markup, /<button[^>]*disabled=""[^>]*>[^<]*复制版本信息/);
});

test("/health's build is shown when no shell hosts the page, and names that source", () => {
  const markup = renderToStaticMarkup(
    <AboutSettingsView identity={{ ...FULL, platform: "linux" }} loading={false} source="health" />,
  );

  assert.ok(markup.includes(t().healthSource), "the reader is not told where the values came from");
  assert.ok(markup.includes("0.4.0"));
  assert.ok(markup.includes("linux"));
});

test("the loading frame does not render unknown values as if they were answers", () => {
  const markup = renderToStaticMarkup(<AboutSettingsView identity={null} loading source="none" />);
  assert.ok(markup.includes(t().loading));
  assert.ok(!markup.includes(t().noShell));
});

test("D2 place 6: the version and the check button share the first line of the page", () => {
  // The manual check moved here from 通用. The line is the first thing on the
  // page: 当前版本 and the version on the left, 检查更新 on the right.
  // The version carries a leading "v", the way the update card writes it.
  const update = TEXT.settings.about.update;
  const markup = renderToStaticMarkup(
    <AboutSettingsView identity={FULL} loading={false} source="shell" />,
  );

  const label = markup.indexOf(TEXT.settings.about.currentVersion);
  const version = markup.indexOf("v0.4.0");
  const button = markup.indexOf(`>${update.action}</button>`);
  const buildHeading = markup.indexOf(t().heading);
  assert.ok(label >= 0, "the line is not labelled 当前版本");
  assert.ok(version >= 0, "the version is not shown with a leading v");
  assert.ok(button >= 0, "the check button is missing from the 关于 page");
  assert.ok(label < buildHeading && button < buildHeading,
    "the version line must come before the build-identity group");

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

  // The build-identity group below is untouched: its own 版本号 row keeps the
  // bare number, without a leading v.
  const ownVersionRow = markup.slice(markup.indexOf(t().appVersion));
  assert.ok(ownVersionRow.includes(">0.4.0<"), "the build-identity version row changed");
});

test("D2 place 6: the update check is no longer on 通用", () => {
  // Moving the row here means it is gone from where it was. Leaving a second
  // copy would give the user two buttons for one check.
  const markup = renderToStaticMarkup(
    <SystemSettingsDialog
      actions={{} as unknown as WorkspaceActions}
      client={new StubClient().asClient()}
      group="general"
      onClose={() => undefined}
      onGroupChange={() => undefined}
      onShowGuide={() => undefined}
      signedIn
      state={{} as unknown as WorkspaceState}
    />,
  );
  const update = TEXT.settings.about.update;
  assert.equal(markup.includes(`>${update.action}</button>`), false,
    "通用 must not offer the update check any more");
  assert.ok(markup.includes(TEXT.settings.system.groups.general.description),
    "the page itself is still there");
});

test("D2 place 5: without the shell the reason stays and the button cannot be pressed", () => {
  // A plain browser (apps/web, a dev server) has nothing to check with. The
  // design keeps the button on the page but grey, and states the cause once,
  // under the version row. Unlike the result of a check, this line does not
  // go away: it is a standing fact, and hiding it would leave a grey button
  // with no explanation.
  const markup = renderToStaticMarkup(
    <AboutSettingsView identity={FULL} loading={false} source="none" />,
  );
  const update = TEXT.settings.about.update;
  assert.equal(markup.split(update.unavailable).length - 1, 1, "the reason is not printed exactly once");
  const button = markup.match(/<button[^>]*about-update-button[^>]*>/u)?.[0] ?? "";
  assert.match(button, /\bdisabled=""/u, "the button can be pressed with nothing behind it");
  assert.match(markup, /about-update-result is-neutral/u, "the reason is not drawn as a muted outcome line");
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
  assert.ok(shellText.includes(t().shellSource));
  assert.equal(shellClient.calls.length, 0, "/health was asked even though the shell answered");

  delete (globalThis as { window?: unknown }).window;
  const healthClient = new StubClient().reply({ build: { ...FULL, appVersion: "0.4.0-health" } });
  const healthRendered = await act(async () => create(
    React.createElement(AboutSettings, { client: healthClient.asClient() }),
  ));
  await flush();
  const healthText = JSON.stringify(healthRendered.toJSON());
  assert.ok(healthText.includes("0.4.0-health"));
  assert.ok(healthText.includes(t().healthSource));
  assert.equal(healthClient.calls[0]?.path, "/api/health");

  const noneClient = new StubClient().reply({});
  const noneRendered = await act(async () => create(
    React.createElement(AboutSettings, { client: noneClient.asClient() }),
  ));
  await flush();
  assert.ok(JSON.stringify(noneRendered.toJSON()).includes(t().noShell));
});

test("each row and the summary line copy their own text", async () => {
  const written = stubClipboard();
  const renderer = await act(async () => create(
    React.createElement(AboutSettingsView, { identity: FULL, loading: false, source: "shell" }),
  ));
  const buttons = renderer.root.findAllByType("button");
  const byLabel = (label: string) => {
    const button = buttons.find((candidate) => candidate.props["aria-label"] === label);
    assert.ok(button, `no copy control named "${label}"`);
    return button;
  };

  await act(async () => { byLabel(t().copyRow(t().appVersion)).props.onClick(); });
  await flush();
  assert.deepEqual(written, ["0.4.0"]);

  await act(async () => { byLabel(t().copyRow(t().repoCommit)).props.onClick(); });
  await flush();
  assert.deepEqual(written.at(-1), "44d09cd6");

  await act(async () => { byLabel(t().copyRow(t().builtAt)).props.onClick(); });
  await flush();
  assert.ok(String(written.at(-1)).includes(BUILT_AT), "the build-time row copied something else");

  await act(async () => { byLabel(t().copyRow(t().platform)).props.onClick(); });
  await flush();
  assert.deepEqual(written.at(-1), "win32");

  const summary = renderer.root.findAllByType("button")
    .find((candidate) => candidate.children.includes(t().copySummary));
  assert.ok(summary, "the one-click version summary is missing");
  await act(async () => { summary.props.onClick(); });
  await flush();
  assert.equal(
    written.at(-1),
    `ScienceDiscovery 0.4.0 (win32) · commit 44d09cd6 · built ${BUILT_AT}`,
  );
  // The control confirms the copy in place.
  assert.ok(JSON.stringify(renderer.toJSON()).includes(t().copied));
});

test("both dictionaries carry the About page's whole key set", () => {
  const zh = ZH.settings.about as Record<string, unknown>;
  const en = EN.settings.about as Record<string, unknown>;
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());

  const required = [
    "heading", "appVersion", "appVersionHint", "repoCommit", "repoCommitHint", "builtAt",
    "builtAtHint", "platform", "platformHint", "copy", "copyRow", "copied", "copyFailed",
    "copySummary", "unknown", "noShell", "healthSource", "shellSource", "loading", "builtAtValue",
  ];
  for (const key of required) {
    assert.ok(key in zh, `zh is missing settings.about.${key}`);
    assert.ok(key in en, `en is missing settings.about.${key}`);
  }
  assert.ok(zh.noShell !== en.noShell, "the no-shell sentence was not translated");
  assert.equal(ZH.settings.system.groups.about.label, "关于");
  assert.equal(EN.settings.system.groups.about.label, "About");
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
