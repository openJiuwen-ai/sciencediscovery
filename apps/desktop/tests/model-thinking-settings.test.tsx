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
 * #2139 / #2691: the settings row's thinking control, driven through a render.
 *
 * The row is opened by the same click a reader makes, so this covers the write
 * that reaches `PUT /api/models/:id` — not just the helper's stop list. The
 * unsupported case asserts the short sentence and the absence of a control a
 * run could not honour.
 */
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});

import assert from "node:assert/strict";
import React from "react";

import type { ModelProfile, ModelProvider } from "../src/api/types.js";
import type { WorkspaceActions, WorkspaceState } from "../src/app/use-workspace.js";
import { setLanguage } from "../src/text.js";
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

async function openRow(
  value: ModelProfile,
  stub: StubClient = new StubClient().reply({}),
): Promise<{ root: ReactTestRenderer; stub: StubClient }> {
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

function rangesIn(root: ReactTestRenderer): ReactTestInstance[] {
  return root.root.findAll((node: ReactTestInstance) => node.type === "input" && node.props?.type === "range");
}

function stopButtons(root: ReactTestRenderer): ReactTestInstance[] {
  return root.root.findAll((node: ReactTestInstance) => node.type === "button"
    && typeof node.props?.className === "string"
    && node.props.className.split(" ").includes("idea-intensity-stop"));
}

function stopButton(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return stopButtons(root).find((node) => node.children.join("") === label);
}

function rowText(root: ReactTestRenderer): string {
  return root.root.findAll((node: ReactTestInstance) => typeof node.type === "string")
    .flatMap((node) => node.children)
    .filter((child): child is string => typeof child === "string")
    .join(" ");
}

function thinkingBlock(root: ReactTestRenderer): ReactTestInstance | undefined {
  return root.root.findAll((node: ReactTestInstance) => typeof node.props?.className === "string"
    && node.props.className.split(" ").includes("model-thinking"))[0];
}

function nodeText(node: ReactTestInstance): string {
  return node.children
    .map((child) => typeof child === "string" ? child : nodeText(child))
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();
}

function puts(stub: StubClient) {
  return stub.calls.filter((call) => call.init.method === "PUT");
}

function lastPutBody(stub: StubClient): Record<string, unknown> {
  const put = puts(stub).at(-1);
  assert.ok(put, "the row wrote the profile");
  assert.equal(put!.path, "/api/models/m1");
  return JSON.parse(String(put!.init.body)) as Record<string, unknown>;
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
  it("renders one slider with the variant's stops and no explanation text or selects", async () => {
    const stored = profile({ apiVariant: "deepseek", thinkingEffort: "high", thinkingMode: "enabled" });
    const { root } = await openRow(stored);
    assert.equal(selectsIn(root).length, 0, "the two old selects are gone");
    assert.equal(rangesIn(root).length, 1, "one slider is the whole control");
    assert.deepEqual(
      stopButtons(root).map((node) => node.children.join("")),
      ["默认", "关闭", "low", "medium", "high", "xhigh", "max"],
    );
    const range = rangesIn(root)[0]!;
    assert.equal(range.props["aria-label"], "思考强度");
    assert.equal(range.props["aria-valuetext"], "high");
    assert.equal(range.props.value, 4, "stored high sits after auto/off/low/medium");
    assert.doesNotMatch(rowText(root), /这是这个模型自己的默认值|只在开启思考时使用/u);
  });

  it("writes the inherit choice as thinkingMode auto and keeps the stored effort", async () => {
    // `max` is not the hardcoded fallback `high`, so a writer that invented an
    // effort instead of preserving the stored one would fail here.
    const stored = profile({ apiVariant: "deepseek", thinkingEffort: "max", thinkingMode: "enabled" });
    const { root, stub } = await openRow(stored);
    const auto = stopButton(root, "默认");
    assert.ok(auto, "the provider default is the first stop");
    await act(async () => { auto!.props.onClick(); });

    const body = lastPutBody(stub);
    assert.equal(body.thinkingMode, "auto");
    assert.equal(body.thinkingEffort, "max", "the stored stop is not rewritten by choosing the provider default");
  });

  it("writes off as thinkingMode disabled and keeps the stored effort", async () => {
    const stored = profile({ apiVariant: "deepseek", thinkingEffort: "low", thinkingMode: "enabled" });
    const { root, stub } = await openRow(stored);
    const off = stopButton(root, "关闭");
    assert.ok(off);
    await act(async () => { off!.props.onClick(); });

    const body = lastPutBody(stub);
    assert.equal(body.thinkingMode, "disabled");
    assert.equal(body.thinkingEffort, "low", "turning thinking off does not rewrite the stored stop");
  });

  it("writes the chosen effort as the provider's own string with thinkingMode enabled", async () => {
    const stored = profile({ apiVariant: "deepseek", thinkingEffort: "high", thinkingMode: "enabled" });
    const { root, stub } = await openRow(stored);
    const max = stopButton(root, "max");
    assert.ok(max);
    await act(async () => { max!.props.onClick(); });

    const body = lastPutBody(stub);
    assert.equal(body.thinkingEffort, "max", "untranslated provider string");
    assert.equal(body.thinkingMode, "enabled");
  });

  it("shows the stored effort when a supported model is stored as auto", async () => {
    const stored = profile({ apiVariant: "deepseek", thinkingEffort: "max", thinkingMode: "auto" });
    const { root } = await openRow(stored);
    const range = rangesIn(root)[0]!;
    assert.equal(range.props.value, 0);
    assert.equal(range.props["aria-valuetext"], "跟随服务商默认");
    const auto = stopButton(root, "默认");
    assert.equal(auto?.props["aria-pressed"], true);
  });

  it("writes once when a drag settles, not while passing over intermediate stops", async () => {
    const stored = profile({ apiVariant: "deepseek", thinkingEffort: "high", thinkingMode: "enabled" });
    const { root, stub } = await openRow(stored);
    const range = rangesIn(root)[0]!;
    await act(async () => {
      range.props.onPointerDown();
      range.props.onChange({ target: { value: "5" } });
      range.props.onChange({ target: { value: "6" } });
    });
    assert.equal(puts(stub).length, 0, "dragging over stops has not written yet");
    assert.equal(rangesIn(root)[0]!.props.value, 6, "the thumb follows the drag");

    await act(async () => { rangesIn(root)[0]!.props.onPointerUp(); });
    assert.equal(puts(stub).length, 1, "the settled stop writes once");
    const body = lastPutBody(stub);
    assert.equal(body.thinkingMode, "enabled");
    assert.equal(body.thinkingEffort, "max");
  });

  it("commits a keyboard move when the key is released", async () => {
    const stored = profile({ apiVariant: "deepseek", thinkingEffort: "high", thinkingMode: "enabled" });
    const { root, stub } = await openRow(stored);
    const range = rangesIn(root)[0]!;
    await act(async () => {
      range.props.onKeyDown({ key: "ArrowRight" });
      range.props.onChange({ target: { value: "5" } });
    });
    assert.equal(puts(stub).length, 0, "nothing is written while the key is still held");
    await act(async () => { rangesIn(root)[0]!.props.onKeyUp({ key: "ArrowRight" }); });
    assert.equal(puts(stub).length, 1);
    assert.equal(lastPutBody(stub).thinkingEffort, "xhigh");
  });

  it("omits off where disabled is not offered, and keeps the variant's own stops", async () => {
    const gemini = await openRow(profile({ apiVariant: "gemini", thinkingEffort: "low", thinkingMode: "enabled" }));
    assert.deepEqual(
      stopButtons(gemini.root).map((node) => node.children.join("")),
      ["默认", "low", "medium", "high"],
    );
    assert.equal(stopButton(gemini.root, "关闭"), undefined, "gemini does not accept disabled");

    const kimi = await openRow(profile({ apiVariant: "kimi-k3", thinkingEffort: "low", thinkingMode: "enabled" }));
    assert.deepEqual(
      stopButtons(kimi.root).map((node) => node.children.join("")),
      ["默认", "low", "high", "max"],
    );

    const narrowed = await openRow(profile({
      apiVariant: "deepseek",
      facts: { thinkingEfforts: ["low", "high"] },
      thinkingEffort: "high",
      thinkingMode: "enabled",
    }));
    assert.deepEqual(
      stopButtons(narrowed.root).map((node) => node.children.join("")),
      ["默认", "关闭", "low", "high"],
    );
  });

  it("keeps an On stop for qwen and minimax, which support thinking without effort stops", async () => {
    for (const apiVariant of ["qwen", "minimax"] as const) {
      const stored = profile({ apiVariant, thinkingMode: "auto" });
      const { root, stub } = await openRow(stored);
      assert.equal(root.root.findAll((node: ReactTestInstance) => typeof node.props?.className === "string"
        && node.props.className.includes("model-thinking-slider")).length, 1, `${apiVariant} shows the slider`);
      assert.deepEqual(stopButtons(root).map((node) => node.children.join("")), ["默认", "关闭", "开启"]);
      assert.doesNotMatch(rowText(root), /当前api不支持/u);
      const on = stopButton(root, "开启");
      assert.ok(on);
      await act(async () => { on!.props.onClick(); });
      const body = lastPutBody(stub);
      assert.equal(body.thinkingMode, "enabled");
      assert.equal("thinkingEffort" in body && body.thinkingEffort !== undefined, false, "no undeclared effort is sent");
    }
  });

  it("disables the slider while saving and reports a failed write", async () => {
    let reject!: (reason: unknown) => void;
    const pending = new Promise<unknown>((_, fail) => { reject = fail; });
    const stored = profile({ apiVariant: "deepseek", thinkingEffort: "high", thinkingMode: "enabled" });
    const { root, stub } = await openRow(stored, new StubClient().reply(pending));
    const range = rangesIn(root)[0]!;
    act(() => { range.props.onChange({ target: { value: "5" } }); });
    assert.equal(rangesIn(root)[0]!.props.disabled, true, "the slider is disabled while the write is on its way");
    assert.ok(stopButtons(root).every((node) => node.props.disabled === true));

    await act(async () => {
      reject(new Error("boom"));
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
    });
    assert.equal(puts(stub).length, 1);
    assert.match(rowText(root), /boom/u);
    assert.equal(rangesIn(root)[0]!.props.disabled, false);
  });
});

describe("a model with no thinking control", () => {
  it("shows only the title and the short unsupported sentence, with no control", async () => {
    const stored = profile({ apiVariant: "openai", thinkingEffort: "high", thinkingMode: "enabled" });
    const { root } = await openRow(stored);
    assert.equal(selectsIn(root).length, 0);
    assert.equal(rangesIn(root).length, 0);
    assert.equal(stopButtons(root).length, 0);
    assert.equal(resetButton(root), undefined);
    const block = thinkingBlock(root);
    assert.ok(block);
    assert.equal(nodeText(block!), "思考 当前api不支持");
    assert.doesNotMatch(nodeText(block!), /不声明思考控制|已保存的模式或强度会保留|这是这个模型自己的默认值|只在开启思考时使用/u);
  });

  it("renders the short English unsupported sentence", async () => {
    setLanguage("en");
    try {
      const stored = profile({ apiVariant: "openai", thinkingEffort: "high", thinkingMode: "enabled" });
      const { root } = await openRow(stored);
      assert.equal(selectsIn(root).length, 0);
      assert.equal(rangesIn(root).length, 0);
      const block = thinkingBlock(root);
      assert.ok(block);
      assert.equal(nodeText(block!), "Thinking Not supported by this API");
      assert.doesNotMatch(nodeText(block!), /declares no thinking control|no thinking field is sent|saved mode or effort is kept/u);
    } finally {
      setLanguage("zh-CN");
    }
  });

  it("does not call a stored pair a mismatch and offers no reset that cannot clear it", async () => {
    const stored = profile({ apiVariant: "openai", thinkingEffort: "high", thinkingMode: "enabled" });
    const { root } = await openRow(stored);
    assert.equal(thinkingNote(root), undefined, "an inert pair is not an error");
    assert.equal(resetButton(root), undefined, "no reset is offered where none could change what is stored");
  });

  it("says nothing for the pair the service stores by default", async () => {
    const stored = profile({ apiVariant: "openai", thinkingEffort: "high", thinkingMode: "auto" });
    const { root } = await openRow(stored);
    assert.equal(thinkingNote(root), undefined);
    assert.equal(resetButton(root), undefined);
    assert.equal(nodeText(thinkingBlock(root)!), "思考 当前api不支持");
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
    assert.equal(rangesIn(root)[0]!.props.value, 3, "the thumb rests on the declared high stop");

    const reset = resetButton(root);
    assert.ok(reset, "the reset is offered where it can change the stored pair");
    await act(async () => { reset!.props.onClick(); });

    const body = lastPutBody(stub);
    assert.equal(body.thinkingMode, "auto");
    assert.equal(body.thinkingEffort, "high", "a stop this endpoint declares, so the stored pair becomes legal");
  });

  it("shows the provider default for a stored mode the variant does not offer and still offers reset", async () => {
    const stored = profile({ apiVariant: "gemini", thinkingMode: "disabled", thinkingEffort: "high" });
    const { root, stub } = await openRow(stored);
    assert.ok(thinkingNote(root), "the row explains the stored mode");
    assert.equal(rangesIn(root)[0]!.props.value, 0);
    assert.equal(stopButton(root, "关闭"), undefined);

    const reset = resetButton(root);
    assert.ok(reset);
    await act(async () => { reset!.props.onClick(); });
    const body = lastPutBody(stub);
    assert.equal(body.thinkingMode, "auto");
  });
});
