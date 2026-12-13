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
 * The settings row's "Reads images" switch, driven through a render.
 *
 * The sketchpad offers only models marked as reading images. A provider whose
 * listing says nothing about images (DeepSeek's own) leaves the mark off, and
 * this switch is where a person turns it on; it writes `vision` through the
 * same whole-record `PUT /api/models/:id` as the rest of the row.
 */
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});

import assert from "node:assert/strict";
import React from "react";

import type { ModelProfile } from "../src/api/types.js";
import type { WorkspaceActions, WorkspaceState } from "../src/app/use-workspace.js";
import { EN } from "../src/text/en.js";
import { ZH } from "../src/text/zh.js";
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
    apiVariant: "deepseek",
    baseUrl: "https://api.deepseek.test/v1",
    id: "m1",
    model: "deepseek-flash",
    name: "DeepSeek Flash",
    thinkingMode: "disabled",
    ...over,
  } as ModelProfile;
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
        state={{ models: [value], presets: [], providers: [] } as unknown as WorkspaceState}
      />,
    );
  });
  const row = tree.root.findAll((node: ReactTestInstance) => node.props?.className === "model-row-main")[0];
  if (!row) throw new Error("the model row was not rendered");
  await act(async () => { row.props.onClick(); });
  return { root: tree, stub };
}

function visionBox(root: ReactTestRenderer): ReactTestInstance {
  const choice = root.root.findAll((node: ReactTestInstance) => node.props?.className === "model-vision-choice")[0];
  if (!choice) throw new Error("the row has no Reads images switch");
  return choice.findAll((node: ReactTestInstance) => node.type === "input" && node.props.type === "checkbox")[0]!;
}

function lastPut(stub: StubClient): Record<string, unknown> {
  const put = stub.calls.filter((call) => call.init.method === "PUT").at(-1);
  assert.ok(put, "the row wrote the profile");
  assert.equal(put!.path, "/api/models/m1");
  return JSON.parse(String(put!.init.body)) as Record<string, unknown>;
}

describe("a model's Reads images switch", () => {
  it("is off for a model whose provider did not say, and turning it on writes vision with the rest of the profile", async () => {
    const { root, stub } = await openRow(profile());
    const box = visionBox(root);
    assert.equal(box.props.checked, false);

    await act(async () => { box.props.onChange({ target: { checked: true } }); });
    const body = lastPut(stub);
    assert.equal(body.vision, true);
    assert.equal(body.model, "deepseek-flash");
    assert.equal(body.name, "DeepSeek Flash");
    assert.equal(body.thinkingMode, "disabled", "the rest of the stored profile is written back as it was");
  });

  it("is on for a model that reads images, and turning it off writes vision false", async () => {
    const { root, stub } = await openRow(profile({ vision: true }));
    const box = visionBox(root);
    assert.equal(box.props.checked, true);

    await act(async () => { box.props.onChange({ target: { checked: false } }); });
    assert.equal(lastPut(stub).vision, false);
  });

  it("other writes on the row keep the stored mark", async () => {
    const { root, stub } = await openRow(profile({ vision: true }));
    // The row's other control is the thinking slider; a stop that is not the stored one writes the profile.
    const stop = root.root.findAll((node: ReactTestInstance) => node.type === "button"
      && typeof node.props?.className === "string"
      && node.props.className.split(" ").includes("idea-intensity-stop")
      && node.props["aria-pressed"] === false)[0];
    if (!stop) throw new Error("the row has no thinking stop to move to");
    const before = stub.calls.length;
    await act(async () => { stop.props.onClick(); });
    assert.ok(stub.calls.length > before, "moving the slider wrote the profile");
    assert.equal(lastPut(stub).vision, true);
  });

  it("is labelled and explained in both languages", () => {
    assert.equal(EN.settings.model.vision.label, "Reads images");
    assert.equal(ZH.settings.model.vision.label, "可读取图像");
    for (const text of [EN, ZH]) assert.ok(text.settings.model.vision.hint && text.settings.model.vision.saveFailed);
  });
});
