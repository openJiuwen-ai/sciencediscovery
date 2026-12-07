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
import {
  MODEL_TIMEOUT_DEFAULT_SECONDS,
  modelTimeoutSeconds,
  parseModelTimeoutSeconds,
} from "../src/views/model-timeout.js";

const { describe, it } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

describe("the model probe limit", () => {
  it("shows the stored value, or the product default", () => {
    assert.equal(MODEL_TIMEOUT_DEFAULT_SECONDS, 30);
    assert.equal(modelTimeoutSeconds(undefined), "30");
    assert.equal(modelTimeoutSeconds(12_000), "12");
    assert.equal(modelTimeoutSeconds(1_500), "1.5");
  });

  it("accepts whole seconds inside the bounds only", () => {
    assert.equal(parseModelTimeoutSeconds("30"), 30_000);
    assert.equal(parseModelTimeoutSeconds(" 5 "), 5_000);
    assert.equal(parseModelTimeoutSeconds("1"), 1_000);
    assert.equal(parseModelTimeoutSeconds("60"), 60_000);
    for (const refused of ["", "0", "61", "1.5", "abc", "-1"]) {
      assert.equal(parseModelTimeoutSeconds(refused), undefined, `${JSON.stringify(refused)} should be refused`);
    }
  });
});
