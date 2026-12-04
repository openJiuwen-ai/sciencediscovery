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
import { TEXT } from "../src/text.js";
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

function profile(id: string, name: string, model: string): ModelProfile {
  return { id, model, name } as unknown as ModelProfile;
}

function state(over: Partial<WorkspaceState> = {}): WorkspaceState {
  return {
    models: [],
    presets: [],
    providers: [],
    ...over,
  } as unknown as WorkspaceState;
}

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
    const renderCredits = (signedIn: boolean) =>
      renderToStaticMarkup(
        <ModelSettings
          actions={actions}
          adding={false}
          client={client}
          onAddingChange={noop}
          signedIn={signedIn}
          state={state({ models: [creditsProfile], providers: [creditsProvider] })}
        />,
      );

    const signedOut = renderCredits(false);
    assert.ok(signedOut.includes("is-unavailable"));
    assert.ok(signedOut.includes(TEXT.settings.model.requiresSignIn));
    // Greyed and inert: no test, no default switch on a model that cannot answer.
    assert.ok(!signedOut.includes(`aria-label="${TEXT.settings.model.test}"`));
    assert.ok(!signedOut.includes(TEXT.settings.model.setDefault));

    const signedIn = renderCredits(true);
    assert.ok(!signedIn.includes("is-unavailable"));
    assert.ok(!signedIn.includes(TEXT.settings.model.requiresSignIn));
    assert.ok(signedIn.includes(`aria-label="${TEXT.settings.model.test}"`));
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
    for (const group of Object.values(TEXT.settings.system.groups)) {
      assert.ok(markup.includes(group.label), `missing group ${group.label}`);
    }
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
  before(() => {
    (globalThis as { window?: unknown }).window = {
      addEventListener() {},
      removeEventListener() {},
    };
  });
  after(() => {
    (globalThis as { window?: unknown }).window = previousWindow;
  });

  const mountDialog = async (onGroupChange: (group: string) => void = noop) => {
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(
        <SystemSettingsDialog
          actions={actions}
          client={client}
          group="models"
          onClose={noop}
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
  const pageButtons = (view: ReactTestRenderer) =>
    view.root.findAll((node) => node.type === "button" && String(node.props["title"] ?? "") !== "")
      .filter((node) => node.parent?.type === "li");
  const type = async (view: ReactTestRenderer, value: string) => {
    await act(async () => box(view).props.onChange({ target: { value } }));
  };

  it("keeps the pages a query matches, and opens their category", async () => {
    const view = await mountDialog();
    try {
      assert.equal(pageButtons(view).length, 16, "the whole directory is drawn before anything is typed");

      await type(view, "超时");
      const kept = pageButtons(view);
      assert.equal(kept.length, 1, "only 超时 survives");
      assert.ok(JSON.stringify(view.toJSON()).includes(TEXT.settings.system.groups.timeouts.label));

      await type(view, "");
      assert.equal(pageButtons(view).length, 16, "clearing the box brings the directory back");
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
      assert.equal(pageButtons(view).length, 16, "the directory is back");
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
});
