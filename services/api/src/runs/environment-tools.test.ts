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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import { environmentToolsAvailable } from "./index.js";

test("an external-only Runner still gives the Agent its environment tools", () => {
  assert.equal(environmentToolsAvailable({
    scientificEnvs: { available: false, external: { supported: true } },
  }), true);
});

test("a ready managed base keeps the environment tools", () => {
  assert.equal(environmentToolsAvailable({
    scientificEnvs: { available: true, external: { supported: false } },
  }), true);
});

test("a Runner with no usable environment route keeps them hidden", () => {
  assert.equal(environmentToolsAvailable({
    scientificEnvs: { available: false, external: { supported: false } },
  }), false);
  assert.equal(environmentToolsAvailable({}), false);
  assert.equal(environmentToolsAvailable(undefined), false);
});
