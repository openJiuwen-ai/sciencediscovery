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
const { after, before, describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
// The test runner compiles JSX with the classic runtime, so React has to be in
// scope even though the app itself uses the automatic one.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create } from "./support/dom-renderer.js";
import type { ReactTestRenderer } from "./support/dom-renderer.js";

import type { ModelProfile, ModelProvider } from "../src/api/types.js";
import type { WorkspaceActions, WorkspaceState } from "../src/app/use-workspace.js";
import { CREDITS_PROVIDER_NAME } from "../src/auth/credits-model.js";
import { setLanguage, TEXT } from "../src/text.js";
import { SystemSettingsDialog } from "../src/views/SystemSettingsDialog.js";
import { ModelSettings } from "../src/views/settings/ModelSettings.js";
import { McpServers } from "../src/views/settings/system/McpServers.js";
import { SpecialistsSettings } from "../src/views/settings/system/Specialists.js";
import { TimeoutSettings } from "../src/views/settings/system/Timeouts.js";
import { StubClient } from "./api-stub.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

const noop = () => {};
const client = new StubClient().asClient();
const actions = {
  confirmAction: noop,
  refreshCatalog: async () => {},
  setDefaultModel: async () => {},
  toast: noop,
} as unknown as WorkspaceActions;

function profile(id: string, name: string, model: string, over: Partial<ModelProfile> = {}): ModelProfile {
  return { id, model, name, ...over } as unknown as ModelProfile;
}

function state(over: Partial<WorkspaceState> = {}): WorkspaceState {
  return {
    models: [],
    presets: [],
    providers: [],
    ...over,
  } as unknown as WorkspaceState;
}

// Skills / MCP / Specialists moved to the primary rail (#2404), so they are no
// longer directory entries. The directory carries every other group.
const DIRECTORY_GROUPS = Object.entries(TEXT.settings.system.groups)
  .filter(([key]) => !["skills", "mcp", "specialists"].includes(key))
  .map(([, group]) => group);
// The Hyperbot page is listed only when the backend reports the Hyperbot
// executor (#2580); these cases render a non-Hyperbot state.
const NON_HYPERBOT_GROUPS = Object.entries(TEXT.settings.system.groups)
  .filter(([key]) => !["skills", "mcp", "specialists", "hyperbot"].includes(key))
  .map(([, group]) => group);

describe("the model list", () => {
  it("marks exactly one default and offers to change it on the others", () => {
    const markup = renderToStaticMarkup(
      <ModelSettings
        actions={actions}
        adding={false}
        client={client}
        onAddingChange={noop}
        signedIn
        state={state({
          defaultModelId: "m1",
          models: [
            profile("m1", "自定义网关 · DeepSeek", "deepseek-chat"),
            profile("m2", "Qwen", "qwen-max"),
          ],
        })}
      />,
    );

    assert.ok(markup.includes("deepseek-chat"));
    assert.ok(markup.includes("qwen-max"));
    // 主模型 is also a substring of 设为主模型, so count the tag itself.
    assert.equal(markup.split(`settings-tag is-primary">${TEXT.settings.model.default}<`).length - 1, 1);
    // The default row has no 设为主模型; the other one does.
    assert.equal(markup.split(TEXT.settings.model.setDefault).length - 1, 1);
    assert.equal(markup.split(`aria-label="${TEXT.settings.model.test}"`).length - 1, 2);
  });

  it("draws the row's delete as a live control rather than a placeholder", () => {
    const markup = renderToStaticMarkup(
      <ModelSettings
        actions={actions}
        adding={false}
        client={client}
        onAddingChange={noop}
        signedIn
        state={state({ models: [profile("m1", "Qwen", "qwen-max")] })}
      />,
    );

    assert.equal(markup.split(`aria-label="${TEXT.settings.model.delete}"`).length - 1, 1);
    // Enabled: deletion exists now, so the row must not keep pointing at a
    // route the service does not have. The confirmation it raises is a
    // pointer-and-keyboard path; `settings-interactions.spec.ts` presses it.
    assert.doesNotMatch(markup, /aria-label="删除"[^>]*disabled=""/);
  });

  it("reads the credits model as unavailable while no account is signed in", () => {
    const creditsProvider = { id: "p-credits", name: CREDITS_PROVIDER_NAME } as unknown as ModelProvider;
    const creditsProfile = {
      id: "m-credits",
      model: "credits-free",
      name: "华为账号积分模型",
      providerId: "p-credits",
    } as unknown as ModelProfile;
    const renderCredits = (signedIn: boolean, staleModelIds?: ReadonlySet<string>) =>
      renderToStaticMarkup(
        <ModelSettings
          actions={actions}
          adding={false}
          client={client}
          onAddingChange={noop}
          signedIn={signedIn}
          staleModelIds={staleModelIds}
          state={state({ models: [creditsProfile], providers: [creditsProvider] })}
        />,
      );

    const signedOut = renderCredits(false);
    assert.ok(signedOut.includes("is-unavailable"));
    assert.ok(signedOut.includes(TEXT.settings.model.requiresSignIn));
    // Greyed and inert: no test, no default switch on a model that cannot answer.
    assert.ok(!signedOut.includes(`aria-label="${TEXT.settings.model.test}"`));
    assert.ok(!signedOut.includes(TEXT.settings.model.setDefault));

    // Signed out, no account's gateway has answered, so a stale id handed down
    // from the last session must not read as 已下线: one state per row, and
    // still no delete — the account decides on the next sign-in.
    const signedOutStale = renderCredits(false, new Set(["m-credits"]));
    assert.ok(signedOutStale.includes("is-unavailable"));
    assert.ok(signedOutStale.includes(TEXT.settings.model.requiresSignIn));
    assert.ok(!signedOutStale.includes(TEXT.settings.model.retired));
    assert.ok(!signedOutStale.includes(`aria-label="${TEXT.settings.model.delete}"`));
    assert.match(signedOutStale, /class="model-row-main"[^>]*disabled=""/);

    const signedIn = renderCredits(true);
    assert.ok(!signedIn.includes("is-unavailable"));
    assert.ok(!signedIn.includes(TEXT.settings.model.requiresSignIn));
    assert.ok(signedIn.includes(`aria-label="${TEXT.settings.model.test}"`));
  });

  it("keeps a retired credits model's row closed: its only action is the delete", () => {
    const creditsProvider = { id: "p-credits", name: CREDITS_PROVIDER_NAME } as unknown as ModelProvider;
    const creditsProfile = {
      id: "m-credits",
      model: "credits-retired",
      name: "华为账号积分模型",
      providerId: "p-credits",
    } as unknown as ModelProfile;
    const markup = renderToStaticMarkup(
      <ModelSettings
        actions={actions}
        adding={false}
        client={client}
        onAddingChange={noop}
        signedIn
        staleModelIds={new Set(["m-credits"])}
        state={state({ models: [creditsProfile], providers: [creditsProvider] })}
      />,
    );

    assert.ok(markup.includes(TEXT.settings.model.retired));
    assert.equal(markup.split(`aria-label="${TEXT.settings.model.delete}"`).length - 1, 1);
    // The row never opens, so its main button is disabled rather than a press that does nothing.
    assert.ok(!markup.includes('aria-expanded="true"'));
    assert.match(markup, /class="model-row-main" disabled=""/);
  });

  it("groups a provider's models into one card headed by the provider's state", () => {
    const provider = {
      hasApiToken: true,
      id: "p1",
      name: "DeepSeek",
      tokenOptional: false,
    } as unknown as ModelProvider;
    const tested = (latencyMs: number, testedAt: string) => ({
      category: "ok",
      destination: { apiProtocol: "openai-chat-completions", baseUrl: "https://api.example.test/v1" },
      latencyMs,
      message: "ok",
      ok: true,
      testedAt,
      timeoutMs: 30_000,
    });
    const markup = renderToStaticMarkup(
      <ModelSettings
        actions={actions}
        adding={false}
        client={client}
        onAddingChange={noop}
        signedIn
        state={state({
          defaultModelId: "m1",
          models: [
            profile("m1", "DeepSeek · probe-x", "probe-x", {
              lastConnectivityTest: tested(99, "2026-12-01T00:00:00.000Z"),
              providerId: "p1",
            }),
            profile("m2", "DeepSeek · probe-y", "probe-y", {
              lastConnectivityTest: tested(12, "2026-12-10T00:00:00.000Z"),
              providerId: "p1",
            }),
          ],
          providers: [provider],
        })}
      />,
    );

    // Two models, one provider: one card and two rows inside it.
    assert.equal(markup.split('class="model-provider-card').length - 1, 1);
    assert.equal(markup.match(/class="model-row(?: |")/gu)?.length, 2);
    assert.match(markup, /class="model-provider-title"><h3>DeepSeek<\/h3>/u);
    assert.ok(markup.includes(TEXT.settings.model.modelCount(2)));
    assert.ok(markup.includes(TEXT.settings.model.tokenSaved));
    // The heading states the newest probe, not the first model's result.
    const head = markup.slice(markup.indexOf("model-provider-head"), markup.indexOf("model-provider-rows"));
    assert.ok(head.includes(TEXT.settings.model.testOk(12)));
    assert.ok(!head.includes(TEXT.settings.model.testOk(99)));
    // The actions stayed on the rows: the default tag and the test/delete
    // controls are still per model.
    assert.equal(markup.split(`settings-tag is-primary">${TEXT.settings.model.default}<`).length - 1, 1);
    assert.equal(markup.split(`aria-label="${TEXT.settings.model.test}"`).length - 1, 2);
    assert.equal(markup.split(`aria-label="${TEXT.settings.model.delete}"`).length - 1, 2);
  });

  it("resolves equal probe timestamps to the later model row", () => {
    const provider = { hasApiToken: true, id: "p1", name: "DeepSeek", tokenOptional: false } as unknown as ModelProvider;
    const testAt = "2026-12-10T00:00:00.000Z";
    const test = (latencyMs: number) => ({
      category: "ok",
      destination: { apiProtocol: "openai-chat-completions", baseUrl: "https://api.example.test/v1" },
      latencyMs,
      message: "ok",
      ok: true,
      testedAt: testAt,
      timeoutMs: 30_000,
    });
    const markup = renderToStaticMarkup(
      <ModelSettings
        actions={actions}
        adding={false}
        client={client}
        onAddingChange={noop}
        signedIn
        state={state({
          models: [
            profile("m1", "DeepSeek · first", "first", { lastConnectivityTest: test(11), providerId: "p1" }),
            profile("m2", "DeepSeek · second", "second", { lastConnectivityTest: test(22), providerId: "p1" }),
          ],
          providers: [provider],
        })}
      />,
    );
    const head = markup.slice(markup.indexOf("model-provider-head"), markup.indexOf("model-provider-rows"));
    // Equal timestamps resolve to the later row by design; the tie-break is
    // explicit so the heading cannot silently follow the loop's last-wins order.
    assert.ok(head.includes(TEXT.settings.model.testOk(22)));
    assert.ok(!head.includes(TEXT.settings.model.testOk(11)));
  });

  it("keeps a profile with no provider record and shows a provider with no models", () => {
    const emptyProvider = {
      hasApiToken: false,
      id: "p-empty",
      name: "Empty gateway",
      tokenOptional: false,
    } as unknown as ModelProvider;
    const markup = renderToStaticMarkup(
      <ModelSettings
        actions={actions}
        adding={false}
        client={client}
        onAddingChange={noop}
        signedIn
        state={state({
          models: [profile("m1", "Probe 不可达 · probe-model", "probe-model", { providerId: "gone" })],
          providers: [emptyProvider],
        })}
      />,
    );

    // The provider record still gets its card, and the providerless profile
    // keeps its own card with the actions it had (#2368).
    assert.equal(markup.split('class="model-provider-card').length - 1, 2);
    assert.match(markup, /class="model-provider-card is-standalone"/u);
    // Without a provider record the stored name is the only name there is:
    // the heading and the row keep its provider half too (#2368 review F1).
    assert.match(markup, /class="model-provider-title"><h3>Probe 不可达 · probe-model<\/h3>/u);
    assert.ok(markup.includes("<strong>Probe 不可达 · probe-model</strong>"));
    assert.ok(markup.includes(TEXT.settings.model.providerEmpty));
    assert.ok(markup.includes(TEXT.settings.model.tokenMissing));
    assert.ok(markup.includes(TEXT.settings.model.setDefault));
    assert.equal(markup.split(`aria-label="${TEXT.settings.model.test}"`).length - 1, 1);
  });

  it("explains an empty catalog instead of showing an empty list", () => {
    const markup = renderToStaticMarkup(
      <ModelSettings
        actions={actions}
        adding={false}
        client={client}
        onAddingChange={noop}
        signedIn
        state={state()}
      />,
    );

    assert.ok(markup.includes(TEXT.settings.model.empty));
    assert.ok(!markup.includes("model-list"));
  });

  it("opens the add form in a modal when 添加模型 was pressed", () => {
    const markup = renderToStaticMarkup(
      <ModelSettings
        actions={actions}
        adding
        client={client}
        onAddingChange={noop}
        signedIn
        state={state()}
      />,
    );

    assert.match(markup, /role="dialog"/);
    assert.ok(markup.includes(TEXT.settings.model.add));
    assert.ok(markup.includes(TEXT.wizard.provider.baseUrl));
    assert.ok(markup.includes(TEXT.wizard.provider.apiKey));
    assert.ok(markup.includes(`>${TEXT.settings.model.save}</button>`));
  });
});

describe("the settings dialog", () => {
  const renderDialog = (group: Parameters<typeof SystemSettingsDialog>[0]["group"]) =>
    renderToStaticMarkup(
      <SystemSettingsDialog
        actions={actions}
        client={client}
        group={group}
        onClose={noop}
        onGroupChange={noop}
        onShowGuide={noop}
        signedIn
        state={state()}
      />,
    );

  it("carries the whole directory and marks the group being shown", () => {
    const markup = renderDialog("models");

    assert.match(markup, /role="dialog"/);
    assert.ok(markup.includes(`aria-label="${TEXT.settings.system.title}"`));
    for (const category of Object.values(TEXT.settings.system.categories)) {
      assert.ok(markup.includes(category), `missing category ${category}`);
    }
    for (const group of NON_HYPERBOT_GROUPS) {
      assert.ok(markup.includes(group.label), `missing group ${group.label}`);
    }
    assert.ok(!markup.includes(TEXT.settings.system.groups.hyperbot.label),
      "the Hyperbot page is listed on a non-Hyperbot backend");
    assert.match(markup, /aria-current="page"[^>]*class="active"/);
    assert.ok(markup.includes(TEXT.settings.model.add));
  });

  it("has no footer and no shared save, because every pane writes on its own press", () => {
    const markup = renderDialog("models");

    assert.ok(!markup.includes("settings-footer"));
    // A shared 保存 could only ever be disabled: nothing is staged to commit.
    assert.ok(!markup.includes(`>${TEXT.settings.system.save}</button>`));
    assert.ok(markup.includes(TEXT.settings.model.add));
  });

  it("shows 通用 before any data is read, because the preference is local", () => {
    const markup = renderDialog("general");

    assert.ok(markup.includes(TEXT.settings.general.language.field));
    // The picker shows the language in force; the other choice lives in the
    // menu it opens, not in the page.
    assert.ok(markup.includes(TEXT.settings.general.language.chinese));
    assert.ok(!markup.includes(TEXT.settings.loading));
  });

  it("gives a server-backed page its loading state on first paint", () => {
    const markup = renderDialog("timeouts");

    assert.ok(markup.includes(TEXT.settings.system.groups.timeouts.label));
    assert.ok(markup.includes(TEXT.settings.system.groups.timeouts.description));
    assert.ok(markup.includes(TEXT.settings.loading));
  });
});

describe("the server-backed settings panes", () => {
  it("MCP states what the page is for before its read answers", () => {
    const markup = renderToStaticMarkup(
      <McpServers
        adding={false}
        client={client}
        onAddingChange={noop}
        onConfirm={noop}
        onToast={noop}
      />,
    );

    // The explanation belongs to the page rather than to the data, so it is
    // there while the read is still running.
    assert.ok(markup.includes(TEXT.settings.system.groups.mcp.description));
    assert.ok(markup.includes(TEXT.settings.loading));
    assert.ok(!markup.includes(TEXT.settings.system.mcp.empty));
  });

  it("专家 starts its read behind a loading gate", () => {
    const markup = renderToStaticMarkup(
      <SpecialistsSettings client={client} onConfirm={noop} />,
    );

    assert.ok(markup.includes("settings-section"));
    assert.ok(markup.includes(TEXT.settings.loading));
  });

  it("超时 starts its read behind a loading gate", () => {
    const markup = renderToStaticMarkup(<TimeoutSettings client={client} />);

    assert.ok(markup.includes("settings-section"));
    assert.ok(markup.includes(TEXT.settings.loading));
  });
});

describe("the directory's search box", () => {
  // `SystemSettingsDialog` binds Escape and `/` on `window`; the unit layer has
  // no DOM, so the surface gets a stub for as long as these cases are mounted
  // (#1814). The two earlier suites render statically, which never runs an
  // effect, so they never needed it.
  const previousWindow = (globalThis as { window?: unknown }).window;
  // The dialog binds Escape (and `/`) on `window`; recording the listeners lets
  // a case model what the browser does with a key instead of only asserting
  // that a handler asked for it (#1814 review F5).
  const windowListeners = new Map<string, Set<(event: never) => void>>();
  before(() => {
    (globalThis as { window?: unknown }).window = {
      addEventListener(type: string, fn: (event: never) => void) {
        const set = windowListeners.get(type) ?? new Set();
        set.add(fn);
        windowListeners.set(type, set);
      },
      removeEventListener(type: string, fn: (event: never) => void) {
        windowListeners.get(type)?.delete(fn);
      },
    };
  });
  after(() => {
    windowListeners.clear();
    (globalThis as { window?: unknown }).window = previousWindow;
  });

  const mountDialog = async (onGroupChange: (group: string) => void = noop, onClose: () => void = noop) => {
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(
        <SystemSettingsDialog
          actions={actions}
          client={client}
          group="models"
          onClose={onClose}
          onGroupChange={onGroupChange as never}
          onShowGuide={noop}
          signedIn
          state={state()}
        />,
      );
    });
    return view;
  };
  const box = (view: ReactTestRenderer) => view.root.findByProps({ className: "settings-nav-search" }).findByType("input");
  // A page button is whatever sits directly inside the directory's `li`. The
  // count must not depend on the tooltip: an entry without a sentence (关于,
  // design D4) has nothing to say on hover and gets no `title`, and would be
  // left out of the count.
  const pageButtons = (view: ReactTestRenderer) =>
    view.root.findAll((node) => node.type === "button" && node.parent?.type === "li");
  const type = async (view: ReactTestRenderer, value: string) => {
    await act(async () => box(view).props.onChange({ target: { value } }));
  };

  it("keeps the pages a query matches, and opens their category", async () => {
    const view = await mountDialog();
    try {
      assert.equal(pageButtons(view).length, NON_HYPERBOT_GROUPS.length,
        "the whole directory is drawn before anything is typed");

      await type(view, "超时");
      const kept = pageButtons(view);
      assert.equal(kept.length, 1, "only 超时 survives");
      assert.ok(JSON.stringify(view.toJSON()).includes(TEXT.settings.system.groups.timeouts.label));

      await type(view, "");
      assert.equal(pageButtons(view).length, NON_HYPERBOT_GROUPS.length,
        "clearing the box brings the directory back");
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("says so when nothing matches, and Escape empties the box before it closes the surface", async () => {
    const view = await mountDialog();
    try {
      await type(view, "没有这一页");
      assert.equal(pageButtons(view).length, 0, "no page is left");
      assert.ok(JSON.stringify(view.toJSON()).includes(TEXT.settings.system.navSearchEmpty("没有这一页")));

      let stopped = false;
      await act(async () => {
        box(view).props.onKeyDown({ key: "Escape", preventDefault() {}, stopPropagation() { stopped = true; } });
      });
      assert.equal(box(view).props.value, "", "Escape empties the box");
      assert.equal(stopped, true, "and keeps the key from the surface's own Escape");
      assert.equal(pageButtons(view).length, NON_HYPERBOT_GROUPS.length,
        "the directory is back");
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("walks the matches with the arrow keys and opens one with Enter", async () => {
    const opened: string[] = [];
    const view = await mountDialog((group) => opened.push(group));
    try {
      await type(view, "网络");
      const matches = pageButtons(view).length;
      assert.ok(matches >= 2, "网络 matches more than one page");
      await act(async () => box(view).props.onKeyDown({ key: "ArrowDown", preventDefault() {} }));
      await act(async () => box(view).props.onKeyDown({ key: "Enter", preventDefault() {} }));
      assert.equal(opened.length, 1, "Enter opens the page the arrows are on");
      await act(async () => box(view).props.onKeyDown({ key: "ArrowDown", preventDefault() {} }));
      await act(async () => box(view).props.onKeyDown({ key: "Enter", preventDefault() {} }));
      assert.equal(opened.length, 2);
      assert.notEqual(opened[0], opened[1], "the second press opens the next page");
    } finally {
      await act(async () => view.unmount());
    }
  });
  it("starts the reverse walk at the last match, and announces the selection", async () => {
    const view = await mountDialog();
    try {
      await type(view, "网络");
      const optionIds = pageButtons(view).map((node) => String(node.props["id"]));
      assert.ok(optionIds.length >= 2, "网络 matches more than one page");
      const active = () => box(view).props["aria-activedescendant"];

      assert.equal(box(view).props["role"], "combobox", "the box is announced as a combobox");
      assert.equal(box(view).props["aria-controls"], "settings-nav-results");
      assert.equal(box(view).props["aria-expanded"], true, "and says its list is open");
      assert.equal(active(), undefined, "nothing is selected before the first key");

      await act(async () => box(view).props.onKeyDown({ key: "ArrowUp", preventDefault() {} }));
      assert.equal(active(), optionIds[optionIds.length - 1], "the first ArrowUp selects the last match");

      await type(view, "");
      await type(view, "网络");
      assert.equal(active(), undefined, "clearing the box drops the selection");
      await act(async () => box(view).props.onKeyDown({ key: "ArrowDown", preventDefault() {} }));
      assert.equal(active(), optionIds[0], "the first ArrowDown selects the first match");

      const announced = JSON.stringify(view.toJSON());
      assert.ok(announced.includes(TEXT.settings.system.navSearchCount(optionIds.length)), "the match count is announced");
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("keeps composition keys and the unfiltered directory out of the combobox", async () => {
    const opened: string[] = [];
    const view = await mountDialog((group) => opened.push(group));
    try {
      assert.equal(box(view).props.role, undefined);
      assert.equal(box(view).props["aria-controls"], undefined);
      await act(async () => box(view).props.onKeyDown({ key: "ArrowDown", preventDefault() { throw new Error("unfiltered arrow was taken"); } }));
      assert.equal(box(view).props["aria-activedescendant"], undefined);

      await type(view, "网络");
      await act(async () => box(view).props.onKeyDown({ key: "ArrowDown", preventDefault() {} }));
      await act(async () => box(view).props.onKeyDown({ key: "Enter", nativeEvent: { isComposing: true }, preventDefault() {} }));
      await act(async () => box(view).props.onKeyDown({ key: "Enter", keyCode: 229, preventDefault() {} }));
      await act(async () => box(view).props.onKeyDown({ key: "ArrowDown", nativeEvent: { isComposing: true }, preventDefault() { throw new Error("IME arrow was taken"); } }));
      assert.deepEqual(opened, [], "candidate selection does not open a settings page");
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("reopens the folded directory with the slash shortcut", async () => {
    const view = await mountDialog();
    try {
      const toggle = view.root.findByProps({ className: "settings-nav-head" }).findByType("button");
      await act(async () => toggle.props.onClick());
      assert.ok(JSON.stringify(view.toJSON()).includes("is-nav-collapsed"));
      await act(async () => {
        for (const fn of windowListeners.get("keydown") ?? []) {
          fn({ key: "/", target: null, defaultPrevented: false, metaKey: false, ctrlKey: false, altKey: false, preventDefault() {} } as never);
        }
      });
      assert.ok(!JSON.stringify(view.toJSON()).includes("is-nav-collapsed"));
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("does not fold a category whose heading is clicked while a query is active", async () => {
    const view = await mountDialog();
    try {
      await type(view, "网络");
      const heading = view.root
        .findAll((node) => node.type === "button" && String(node.props["aria-controls"] ?? "").startsWith("settings-category-"))[0]!;
      const categoryId = String(heading.props["aria-controls"]).replace("settings-category-", "");
      await act(async () => heading.props.onClick());
      await type(view, "");
      const list = view.root.findAll((node) => node.type === "ul" && node.props["id"] === `settings-category-${categoryId}`)[0]!;
      assert.equal(list.props["hidden"], false, "the category is still expanded once the query is gone");
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("describes the search box without advertising the panel's slash shortcut", async () => {
    const view = await mountDialog();
    try {
      const placeholder = String(box(view).props.placeholder);
      assert.equal(placeholder, "搜索设置页");
      assert.equal(TEXT.settings.system.navSearchPlaceholder, "搜索设置页");
      assert.doesNotMatch(placeholder, /\/|聚焦/);
    } finally {
      await act(async () => view.unmount());
    }

    setLanguage("en");
    try {
      const english = await mountDialog();
      try {
        const placeholder = String(box(english).props.placeholder);
        assert.equal(placeholder, "Search settings");
        assert.equal(TEXT.settings.system.navSearchPlaceholder, "Search settings");
        assert.doesNotMatch(placeholder, /\/|press/i);
      } finally {
        await act(async () => english.unmount());
      }
    } finally {
      setLanguage("zh-CN");
    }
  });

  it("keeps Escape from the surface while there is a query, and lets it through when the box is empty", async () => {
    let closes = 0;
    const view = await mountDialog(noop, () => { closes += 1; });
    try {
      const listeners = [...(windowListeners.get("keydown") ?? [])];
      // The surface binds Escape and the `/` shortcut on window; both are
      // delivered, and only the first one acts on Escape.
      assert.ok(listeners.length >= 1, "the surface binds its keys on window");

      // The browser never delivers a key whose handler stopped it, so the model
      // calls the window listeners only when nothing called stopPropagation.
      const press = async (event: { key: string; defaultPrevented: boolean; stopPropagation: () => void; preventDefault: () => void }) => {
        await act(async () => {
          box(view).props.onKeyDown(event);
          if (!(event as unknown as { stopped?: boolean }).stopped) for (const fn of listeners) fn(event as never);
        });
      };
      await type(view, "网络");
      await press({ key: "Escape", defaultPrevented: false, stopPropagation() { (this as unknown as { stopped?: boolean }).stopped = true; }, preventDefault() {} });
      assert.equal(closes, 0, "the surface stays open while the box had something to clear");
      assert.equal(box(view).props.value, "", "and the box is empty now");

      await press({ key: "Escape", defaultPrevented: false, stopPropagation() {}, preventDefault() {} });
      assert.equal(closes, 1, "with nothing to clear the surface closes");
    } finally {
      await act(async () => view.unmount());
    }
  });
});
