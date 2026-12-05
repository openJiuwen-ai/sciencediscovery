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

test("设置 › 关于 is one click away in the system category", () => {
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

  // The directory entry is still the way in, but it no longer carries the
  // description as a tooltip: descriptions became on-demand help in #1914, and
  // About is not one of the groups that keeps a trigger.
  assert.ok(markup.includes(TEXT.settings.system.groups.about.label));
  assert.ok(
    !markup.includes(`title="${TEXT.settings.system.groups.about.description}"`),
    "the directory entry still repeats the description as a tooltip",
  );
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
