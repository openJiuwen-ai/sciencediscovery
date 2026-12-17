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
 * #2139: the settings row's thinking control, driven through a render.
 *
 * The row is opened by the same click a reader makes, so this covers the write
 * that reaches `PUT /api/models/:id` — not just the helper's choice list. The
 * unsupported case asserts the absence of a control a run could not honour.
 */
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});

import assert from "node:assert/strict";
import React from "react";

import type { ModelProfile, ModelProvider } from "../src/api/types.js";
import type { WorkspaceActions, WorkspaceState } from "../src/app/use-workspace.js";
import { ModelSettings } from "../src/views/settings/ModelSettings.js";
import { StubClient } from "./api-stub.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const noop = () => {};
const actions = {
  confirmAction: noop,
  refreshCatalog: async () => {},
  setDefaultModel: async () => {},
  toast: noop,
} as unknown as WorkspaceActions;

function profile(over: Partial<ModelProfile> = {}): ModelProfile {
  return {
    apiProtocol: "openai-chat-completions",
    baseUrl: "https://api.example.test/v1",
    id: "m1",
    model: "deepseek-chat",
    name: "DeepSeek",
    ...over,
  } as ModelProfile;
}

function state(models: ModelProfile[], providers: ModelProvider[] = []): WorkspaceState {
  return { models, presets: [], providers } as unknown as WorkspaceState;
}

async function openRow(value: ModelProfile): Promise<{ root: ReactTestRenderer; stub: StubClient }> {
  const stub = new StubClient().reply({});
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(
      <ModelSettings
        actions={actions}
        adding={false}
        client={stub.asClient()}
        onAddingChange={noop}
        signedIn
        state={state([value])}
      />,
    );
  });
  const row = tree.root.findAll((node: ReactTestInstance) => node.props?.className === "model-row-main")[0];
  if (!row) throw new Error("the model row was not rendered");
  await act(async () => { row.props.onClick(); });
  return { root: tree, stub };
}

function selectsIn(root: ReactTestRenderer): ReactTestInstance[] {
  return root.root.findAll((node: ReactTestInstance) => node.type === "select");
}

function rowText(root: ReactTestRenderer): string {
  return root.root.findAll((node: ReactTestInstance) => typeof node.type === "string")
    .flatMap((node) => node.children)
    .filter((child): child is string => typeof child === "string")
    .join(" ");
}

/** The warning that names a stored value the endpoint will not run with. */
function thinkingNote(root: ReactTestRenderer): ReactTestInstance | undefined {
  return root.root.findAll((node: ReactTestInstance) => typeof node.props?.className === "string"
    && node.props.className.split(" ").includes("model-thinking-mismatch"))[0];
}

/** Its reset, which is only rendered inside that warning. */
function resetButton(root: ReactTestRenderer): ReactTestInstance | undefined {
  return thinkingNote(root)?.findAll((node: ReactTestInstance) => node.type === "button")[0];
}

describe("a supported model's thinking control", () => {
  it("writes the inherit choice as thinkingMode auto and keeps the stored effort", async () => {
    const stored = profile({ apiVariant: "deepseek", thinkingEffort: "high", thinkingMode: "enabled" });
    const { root, stub } = await openRow(stored);
    const selects = selectsIn(root);
    assert.equal(selects.length, 2, "the mode and, while thinking is on, the effort");

    await act(async () => { selects[0]!.props.onChange({ target: { value: "auto" } }); });

    const put = stub.calls.filter((call) => call.init.method === "PUT").at(-1);
    assert.ok(put, "the row wrote the profile");
    const body = JSON.parse(String(put!.init.body)) as Record<string, unknown>;
    assert.equal(body.thinkingMode, "auto");
    assert.equal(body.thinkingEffort, "high", "the stored stop is not rewritten by choosing the provider default");
    assert.equal(put!.path, "/api/models/m1");
  });

  it("writes the chosen effort as the provider's own string", async () => {
    const stored = profile({ apiVariant: "deepseek", thinkingEffort: "high", thinkingMode: "enabled" });
    const { root, stub } = await openRow(stored);
    const effort = selectsIn(root)[1]!;
    assert.deepEqual(
      [...new Set(effort.findAll((node: ReactTestInstance) => node.type === "option")
        .map((node) => node.props.value))],
      ["low", "medium", "high", "xhigh", "max"],
    );

    await act(async () => { effort.props.onChange({ target: { value: "max" } }); });
    const put = stub.calls.filter((call) => call.init.method === "PUT").at(-1)!;
    const body = JSON.parse(String(put.init.body)) as Record<string, unknown>;
    assert.equal(body.thinkingEffort, "max", "untranslated provider string");
    assert.equal(body.thinkingMode, "enabled");
  });

  it("hides the effort choice while thinking follows the provider default", async () => {
    const stored = profile({ apiVariant: "deepseek", thinkingEffort: "high", thinkingMode: "auto" });
    const { root } = await openRow(stored);
    assert.equal(selectsIn(root).length, 1, "no effort choice when the mode is auto");
  });
});

describe("a model with no thinking control", () => {
  it("offers no choice and says the saved value is not sent", async () => {
    // `openai` has no compatible field on the wire, so a control here would be
    // a promise a run cannot keep.
    const stored = profile({ apiVariant: "openai", thinkingEffort: "high", thinkingMode: "enabled" });
    const { root } = await openRow(stored);
    assert.equal(selectsIn(root).length, 0);
    assert.match(rowText(root), /不声明思考控制|declares no thinking control/u);
  });

  it("does not call a stored pair a mismatch and offers no reset that cannot clear it", async () => {
    // Nothing of thinking reaches the wire here, and the service always stores
    // a pair, so the old warning showed forever: its reset wrote `auto` plus
    // the same effort, the service kept that effort, and the note came back.
    const stored = profile({ apiVariant: "openai", thinkingEffort: "high", thinkingMode: "enabled" });
    const { root } = await openRow(stored);
    assert.equal(thinkingNote(root), undefined, "an inert pair is not an error");
    assert.equal(resetButton(root), undefined, "no reset is offered where none could change what is stored");
  });

  it("says nothing for the pair the service stores by default", async () => {
    // A profile that never touched thinking is stored as `auto` / `high`; that
    // is the ordinary case, not a value to complain about.
    const stored = profile({ apiVariant: "openai", thinkingEffort: "high", thinkingMode: "auto" });
    const { root } = await openRow(stored);
    assert.equal(thinkingNote(root), undefined);
    assert.equal(resetButton(root), undefined);
    assert.match(rowText(root), /不声明思考控制|declares no thinking control/u);
  });
});

describe("a stored pair the endpoint no longer accepts", () => {
  it("resets to a stop the endpoint declares, so the note does not come back", async () => {
    // A mode-only write would keep the stored `max` — the service does not
    // narrow an effort it is not asked to change — and the note would return on
    // the next render. The reset therefore writes a declared stop as well.
    const stored = profile({
      apiVariant: "deepseek",
      facts: { thinkingEfforts: ["low", "high"] },
      thinkingEffort: "max",
      thinkingMode: "enabled",
    });
    const { root, stub } = await openRow(stored);
    assert.ok(thinkingNote(root), "the row explains the stored stop");

    const reset = resetButton(root);
    assert.ok(reset, "the reset is offered where it can change the stored pair");
    await act(async () => { reset!.props.onClick(); });

    const put = stub.calls.filter((call) => call.init.method === "PUT").at(-1);
    assert.ok(put, "the reset wrote the profile");
    const body = JSON.parse(String(put!.init.body)) as Record<string, unknown>;
    assert.equal(body.thinkingMode, "auto");
    assert.equal(body.thinkingEffort, "high", "a stop this endpoint declares, so the stored pair becomes legal");
  });
});
