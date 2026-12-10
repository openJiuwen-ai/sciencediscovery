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
 * #2139: the choices a model row may offer, and which value a run will send.
 *
 * The two questions are separated on purpose. "What may this variant be
 * configured with" comes from the variant-aware contract; "what will the next
 * run use" comes from the same precedence `runs/index.ts` applies. A test that
 * only rendered the settings row could not tell a wrong source label from a
 * right one, so the resolution is asserted here on its own.
 */
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});

import assert from "node:assert/strict";

import type { ModelProfile, ModelProvider, SessionDetail } from "../src/api/types.js";
import {
  effectiveThinking,
  modelThinkingView,
  THINKING_INHERIT_MODE,
} from "../src/app/model-thinking.js";

function profile(over: Partial<ModelProfile> = {}): ModelProfile {
  return {
    apiProtocol: "openai-chat-completions",
    baseUrl: "https://api.example.test/v1",
    id: "model-1",
    model: "deepseek-chat",
    name: "DeepSeek",
    ...over,
  } as ModelProfile;
}

const PROVIDERS = [] as readonly ModelProvider[];

describe("the choices a model offers", () => {
  it("offers the variant's modes with the provider default first, and its effort stops", () => {
    const view = modelThinkingView(profile({ apiVariant: "deepseek" }), PROVIDERS);
    assert.equal(view.controls.supported, true);
    assert.equal(view.modeChoices[0], THINKING_INHERIT_MODE, "inherit/provider default is always offered first");
    assert.deepEqual(view.modeChoices, ["auto", "enabled", "disabled"]);
    assert.ok(view.effortChoices.includes("high"));
    assert.equal(view.mismatch, undefined);
  });

  it("offers no thinking choice on a variant that has no control field", () => {
    // `openai` is deliberately outside THINKING_CONTROL_VARIANTS: the endpoint
    // has no compatible field, so a saved value would be dropped at run time.
    const view = modelThinkingView(profile({ apiVariant: "openai" }), PROVIDERS);
    assert.equal(view.controls.supported, false);
    assert.deepEqual(view.effortChoices, []);
    assert.deepEqual(view.modeChoices, [THINKING_INHERIT_MODE]);
  });

  it("keeps a variant's declared effort list instead of the vendor's", () => {
    const view = modelThinkingView(profile({
      apiVariant: "deepseek",
      facts: { thinkingEfforts: ["low", "high"] },
    }), PROVIDERS);
    assert.deepEqual(view.effortChoices, ["low", "high"]);
  });

  it("reports a stored effort the variant no longer accepts, without rewriting it", () => {
    const stored = profile({
      apiVariant: "gemini",
      facts: { thinkingEfforts: ["low", "high"] },
      thinkingEffort: "max",
      thinkingMode: "enabled",
    });
    const view = modelThinkingView(stored, PROVIDERS);
    assert.deepEqual(view.mismatch, { effort: "max" });
    assert.equal(stored.thinkingEffort, "max", "the stored value is the service's; the row only explains it");
  });

  it("stays quiet about an effort stored while thinking follows the provider default", () => {
    // The effort rides the request only while thinking is on, so a stop the
    // variant dropped is inert under `auto`: a warning here would describe a
    // value no run reads, and there would be nothing the reader could do about
    // it either — the effort control is hidden in this mode.
    const view = modelThinkingView(profile({
      apiVariant: "gemini",
      facts: { thinkingEfforts: ["low", "high"] },
      thinkingEffort: "max",
      thinkingMode: "auto",
    }), PROVIDERS);
    assert.equal(view.mismatch, undefined);
  });

  it("reports a stored mode the variant does not offer", () => {
    // Gemini's modes are auto/enabled: `disabled` is stored but not offered.
    const view = modelThinkingView(profile({ apiVariant: "gemini", thinkingMode: "disabled" }), PROVIDERS);
    assert.deepEqual(view.mismatch, { mode: "disabled" });
  });

  it("says nothing about a stored pair on an endpoint with no thinking control", () => {
    // Nothing of thinking reaches the wire there, and the service always stores
    // a pair, so a warning would be permanent and its reset could not clear it:
    // a mode-only write keeps the stored effort, and this variant does not
    // narrow one. The row explains that the values are kept and never sent.
    const view = modelThinkingView(profile({ apiVariant: "openai", thinkingEffort: "high", thinkingMode: "enabled" }), PROVIDERS);
    assert.equal(view.mismatch, undefined);
    assert.deepEqual(view.effortChoices, []);
    assert.deepEqual(view.modeChoices, [THINKING_INHERIT_MODE]);
  });
});

describe("the value a run will use", () => {
  const model = profile({ apiVariant: "deepseek", thinkingEffort: "medium", thinkingMode: "enabled" });

  it("uses the model default when the Session pinned nothing", () => {
    const detail = { settingsOverrides: {} } as unknown as SessionDetail;
    assert.deepEqual(effectiveThinking(detail, model), { effort: "medium", mode: "enabled", source: "model" });
  });

  it("uses the Session's own override over the model default", () => {
    const detail = {
      settingsOverrides: { thinkingEffort: "high", thinkingMode: "disabled" },
      thinkingEffort: "high",
      thinkingMode: "disabled",
    } as unknown as SessionDetail;
    // With thinking off no effort is on the wire, so none is claimed.
    assert.deepEqual(effectiveThinking(detail, model), { mode: "disabled", source: "session" });
  });

  it("still calls a resolution a Session override when only the effort was pinned", () => {
    const detail = {
      settingsOverrides: { thinkingEffort: "low" },
      thinkingEffort: "low",
      thinkingMode: "enabled",
    } as unknown as SessionDetail;
    assert.deepEqual(effectiveThinking(detail, model), { effort: "low", mode: "enabled", source: "session" });
  });

  it("falls back to the provider default with no Session and no model default", () => {
    const bare = profile({ apiVariant: "deepseek" });
    assert.deepEqual(effectiveThinking(undefined, bare), { mode: "auto", source: "provider" });
  });

  it("names a resolved value that disagrees with the model default as a more specific setting", () => {
    // The service resolves project/deployment layers this client cannot see, so
    // its `thinkingMode` is the truth even when the model default disagrees —
    // and calling that "the model default" would mislabel someone else's choice.
    const detail = { settingsOverrides: {}, thinkingMode: "disabled" } as unknown as SessionDetail;
    assert.deepEqual(effectiveThinking(detail, model), { mode: "disabled", source: "settings" });
  });

  it("sends no effort while thinking follows the provider default", () => {
    // `chatThinkingFields` writes nothing at all for `auto`, so a menu line that
    // printed the stored stop would name a value the request never carries.
    const following = profile({ apiVariant: "deepseek", thinkingEffort: "high", thinkingMode: "auto" });
    assert.deepEqual(effectiveThinking({ settingsOverrides: {} } as unknown as SessionDetail, following),
      { mode: "auto", source: "model" });
  });

  it("claims nothing on an endpoint that cannot express thinking", () => {
    // The run deletes the effort and collapses the mode to `auto` for a variant
    // with no control field, and the client then sends no thinking field at all.
    const plain = profile({ apiVariant: "openai", thinkingEffort: "high", thinkingMode: "enabled" });
    assert.deepEqual(effectiveThinking({ settingsOverrides: {} } as unknown as SessionDetail, plain),
      { mode: "auto", source: "endpoint" });
  });

  it("does not throw on a profile with no protocol and no base URL", () => {
    // The schema helper infers the protocol from `baseUrl`; a profile that has
    // neither (a fixture's bare record) must be treated as an endpoint with no
    // thinking control rather than crash the whole app on boot.
    const bare = profile({ apiProtocol: undefined, baseUrl: undefined } as Partial<ModelProfile>);
    assert.deepEqual(effectiveThinking({ settingsOverrides: {} } as unknown as SessionDetail, bare),
      { mode: "auto", source: "endpoint" });
  });

  it("narrows a stored stop to one the endpoint declares", () => {
    // `runs/index.ts` narrows the resolved effort against the stop list before a
    // request exists; the displayed value is that narrowed one, not the stored.
    const declared = profile({
      apiVariant: "deepseek",
      facts: { thinkingEfforts: ["low", "high"] },
      thinkingEffort: "medium",
      thinkingMode: "enabled",
    });
    assert.deepEqual(effectiveThinking({ settingsOverrides: {} } as unknown as SessionDetail, declared),
      { effort: "high", mode: "enabled", source: "model" });
  });
});
