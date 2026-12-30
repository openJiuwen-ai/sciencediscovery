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

import React from "react";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ApiClient } from "../src/api/client.js";
import { getLanguage, setLanguage, TEXT } from "../src/text.js";
import { ModelForm } from "../src/views/ModelForm.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});

const client = {} as unknown as ApiClient;
const noop = () => undefined;
const SUBMIT = "save";

function formProps() {
  return {
    client,
    onConfigured: noop,
    onProvidersChanged: noop,
    presets: [],
    providers: [],
    submitLabel: SUBMIT,
  };
}

function textOf(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" ? child : textOf(child)))
    .join("");
}

function keyInput(view: ReactTestRenderer): ReactTestInstance {
  const wrapper = view.root.findAllByType("span")
    .find((node) => String(node.props["className"]).includes("field-secret"));
  const input = wrapper?.findAllByType("input")[0];
  assert.ok(input, "the form draws its API key input");
  return input;
}

function secretToggle(view: ReactTestRenderer): ReactTestInstance {
  const toggle = view.root.findAllByType("button").find((node) =>
    String(node.props["className"]).includes("field-secret-toggle"));
  assert.ok(toggle, "the form draws its visibility toggle");
  return toggle;
}

describe("the API key field", () => {
  it("associates its label with the input and leaves the reveal toggle outside the label", () => {
    const originalLanguage = getLanguage();
    try {
      for (const language of ["zh-CN", "en"] as const) {
        setLanguage(language);
        const markup = renderToStaticMarkup(<ModelForm {...formProps()} />);

        const label = /<label[^>]*class="field-label"[^>]*for="([^"]+)"[^>]*>((?:(?!<\/label>).)*)<\/label>/su.exec(markup);
        assert.ok(label, `${language}: the API key label is associated through htmlFor`);
        const id = label[1]!;
        assert.ok(id.length > 0, `${language}: the associated input has a stable id`);
        const labelBody = label[2]!;
        assert.ok(labelBody.includes(TEXT.wizard.provider.apiKey), `${language}: the label names the field`);
        assert.ok(!labelBody.includes(TEXT.wizard.provider.reveal), `${language}: reveal copy is not in the label`);
        assert.ok(!labelBody.includes(TEXT.wizard.provider.conceal), `${language}: conceal copy is not in the label`);

        const input = new RegExp(`<input[^>]*id="${id}"[^>]*>`, "u").exec(markup);
        assert.ok(input, `${language}: the API key input carries the label's htmlFor id`);
        assert.ok(input[0].includes('type="password"'), `${language}: the input still masks the key by default`);

        const toggle = /<button[^>]*class="field-secret-toggle"[^>]*>([^<]*)<\/button>/u.exec(markup);
        assert.ok(toggle, `${language}: the visibility toggle is its own button`);
        assert.equal(toggle[1], TEXT.wizard.provider.reveal, `${language}: the toggle keeps its own accessible name`);
        assert.ok(markup.indexOf("</label>") < markup.indexOf("field-secret-toggle"),
          `${language}: the toggle button is rendered outside the API key label`);
      }
    } finally {
      setLanguage(originalLanguage);
    }
  });

  it("keeps its accessible label while the toggle switches between visible and concealed", async () => {
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<ModelForm {...formProps()} />);
    });
    try {
      const input = keyInput(view);
      const toggle = secretToggle(view);
      const label = view.root.findAllByType("label").find((node) => node.props["htmlFor"] === input.props["id"]);
      assert.ok(label, "the input is associated with a real htmlFor label");
      assert.ok(typeof input.props["id"] === "string" && input.props["id"].length > 0);
      assert.equal(textOf(label), TEXT.wizard.provider.apiKey, "the input's accessible name is only its field label");
      assert.equal(label.findAllByType("button").length, 0, "the toggle is not a descendant of the label");
      assert.equal(textOf(toggle), TEXT.wizard.provider.reveal);

      await act(async () => toggle.props["onClick"]());
      const revealed = keyInput(view);
      assert.equal(revealed.props["type"], "text", "pressing the toggle reveals the key");
      assert.equal(textOf(secretToggle(view)), TEXT.wizard.provider.conceal,
        "the toggle's own label follows its visible state");
      const revealedLabel = view.root.findAllByType("label")
        .find((node) => node.props["htmlFor"] === revealed.props["id"]);
      assert.ok(revealedLabel, "the revealed input stays associated with the same label");
      assert.equal(textOf(revealedLabel), TEXT.wizard.provider.apiKey,
        "revealing does not change the input's accessible name");

      await act(async () => secretToggle(view).props["onClick"]());
      assert.equal(keyInput(view).props["type"], "password", "the toggle conceals the key again");
    } finally {
      await act(async () => view.unmount());
    }
  });
});
