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

import assert from "node:assert/strict";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import { setLanguage, TEXT } from "../src/text.js";
import { modelTestFailure, modelTestFailureLine } from "../src/views/model-test-failure.js";
import type { ModelConnectivityTestResult } from "../src/api/types.js";

const { describe, it } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

/** What the API actually returns for an unreachable endpoint. */
const NETWORK: ModelConnectivityTestResult = {
  category: "network",
  message: "Could not connect to model provider; support is unknown",
  ok: false,
};

describe("a failed connectivity test speaks the interface's language", () => {
  it("puts the category's sentence on the line the reader acts on", () => {
    setLanguage("zh-CN");
    const failure = modelTestFailure(NETWORK);
    assert.equal(failure.message, TEXT.wizard.testCategories["network"]);
    assert.match(failure.message, /连不上这个地址/u);
    assert.doesNotMatch(failure.message, /Could not connect/u);
  });

  it("keeps the API's own sentence visible as the detail, not in a tooltip", () => {
    const failure = modelTestFailure(NETWORK);
    assert.equal(failure.detail, "Could not connect to model provider; support is unknown");
    assert.equal(
      modelTestFailureLine(failure),
      `${TEXT.wizard.testCategories["network"]} · Could not connect to model provider; support is unknown`,
    );
  });

  it("frames the detail where the category cannot tell the causes apart", () => {
    // invalid_response covers the byte limit, an unsupported protocol and a
    // missing capability answer alike; the localized sentence names one of them.
    const failure = modelTestFailure({
      category: "invalid_response",
      message: "The endpoint response exceeded the connectivity-test byte limit",
      ok: false,
    });
    assert.equal(failure.message, TEXT.wizard.testCategories["invalid_response"]);
    assert.equal(failure.detail, "The endpoint response exceeded the connectivity-test byte limit");
  });

  it("falls back to the API's sentence for a category this client does not know", () => {
    const failure = modelTestFailure({ category: "some_new_category", message: "New diagnosis", ok: false });
    assert.equal(failure.message, "New diagnosis");
    assert.equal(failure.detail, undefined);
    assert.equal(modelTestFailureLine(failure), "New diagnosis");
  });

  it("falls back to the generic sentence when neither the category nor the API says anything", () => {
    const failure = modelTestFailure({ category: "some_new_category", message: "   ", ok: false });
    assert.equal(failure.message, TEXT.errors.generic);
    assert.equal(failure.detail, undefined);
  });

  it("follows the interface language, not a sentence frozen at import", () => {
    setLanguage("en");
    try {
      const failure = modelTestFailure(NETWORK);
      assert.equal(failure.message, TEXT.wizard.testCategories["network"]);
      assert.match(failure.message, /Cannot reach this address/u);
    } finally {
      setLanguage("zh-CN");
    }
  });
});
