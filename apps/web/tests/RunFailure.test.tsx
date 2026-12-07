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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import type { RunFailureCode } from "@sciencediscovery/schema";
import { RUN_FAILURE_CODES } from "@sciencediscovery/schema";
import { en, zhCN } from "../src/i18n/messages.js";
import { setActiveLocale } from "../src/i18n/locale.js";
import { formatRunFailure } from "../src/run-failure.js";

test("a failure class reads as a plain cause with a recovery action", () => {
  setActiveLocale("en");
  assert.match(
    formatRunFailure("rate-limited"),
    /^The model service is limiting requests\. Wait a moment and try again\.$/,
  );
  assert.match(
    formatRunFailure("transport-error"),
    /^The model service could not be reached\./,
  );
});

test("the Chinese locale renders the plain cause in Chinese", () => {
  setActiveLocale("zh-CN");
  assert.match(
    formatRunFailure("unauthorized"),
    /^模型服务拒绝了当前凭据，请检查模型注册表中的 API Key 后重试。$/,
  );
});

test("every stable failure class has a zh-CN message", () => {
  // Read the classes from the schema, not from a list here: a new class added
  // without its wording would otherwise reach a real failure card as a blank.
  // `SESSION_MODEL_UNAVAILABLE` is the exception — the composer renders it, and
  // the test below covers that path.
  for (const code of RUN_FAILURE_CODES) {
    if (code === "SESSION_MODEL_UNAVAILABLE") continue;
    const key = `runFailure.${code}` as const;
    assert.ok(zhCN[key], `${key} needs a zh-CN message`);
    assert.ok(en[key], `${key} needs an en message`);
  }
});

test("the catch-all class does not claim the model refused the request", () => {
  // `semantic-error` is the backend's catch-all: the run may have died in the
  // model gateway, in a tool, or in the sandbox. Asserting "rejected" sends the
  // reader to check the model configuration for a cause that may not be there,
  // so both locales must stay neutral and point at the technical details instead
  // — the same wording the desktop client already uses.
  for (const [locale, neutral, details] of [
    ["en", /unexpected issue/i, /technical details/i],
    ["zh-CN", /意外问题/, /技术详情/],
  ] as const) {
    setActiveLocale(locale);
    const message = formatRunFailure("semantic-error");
    assert.doesNotMatch(message, /rejected|拒绝/i, `${locale} must not assert the model refused the request`);
    assert.doesNotMatch(message, /model configuration|模型配置/i, `${locale} must not send the reader to the model settings`);
    assert.match(message, neutral, `${locale} must name the failure as unexpected`);
    assert.match(message, details, `${locale} must keep the technical-details pointer`);
  }
  setActiveLocale("en");
});

test("a model without a saved API key points at the model settings", () => {
  setActiveLocale("en");
  assert.match(
    formatRunFailure("model-credential-missing"),
    /no saved API key, so the run cannot start\. Add one in Settings › Models/,
  );
  setActiveLocale("zh-CN");
  assert.match(
    formatRunFailure("model-credential-missing"),
    /没有保存 API Key，运行无法开始。到 设置 › 模型 补上后重试。/,
  );
  setActiveLocale("en");
});

test("missing and future failure classes have localized recovery guidance", () => {
  for (const [locale, messages] of [["en", en], ["zh-CN", zhCN]] as const) {
    setActiveLocale(locale);
    assert.equal(formatRunFailure(undefined), messages["runFailure.unknown"]);
    assert.equal(formatRunFailure("future-failure" as RunFailureCode), messages["runFailure.unknown"]);
    assert.equal(formatRunFailure("toString" as RunFailureCode), messages["runFailure.unknown"]);
    assert.equal(formatRunFailure("timeout"), messages["runFailure.timeout"]);
  }
  setActiveLocale("en");
});


test("a deleted queued model offers localized model selection recovery", () => {
  for (const [locale, messages] of [["en", en], ["zh-CN", zhCN]] as const) {
    setActiveLocale(locale);
    assert.equal(formatRunFailure("SESSION_MODEL_UNAVAILABLE"), messages["composer.modelUnavailable"]);
  }
  setActiveLocale("en");
});
