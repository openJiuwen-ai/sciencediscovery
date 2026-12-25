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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import type { ScientificArtifact } from "../src/api/types.js";
import { historyQueryArtifacts } from "../src/views/history-query-artifacts.js";

function artifact(name: string): ScientificArtifact {
  return { id: name, logicalName: name, name } as ScientificArtifact;
}

test("history query prefers mapped evidence over research-case records", () => {
  const listed = historyQueryArtifacts([
    artifact("research-cases/case-1.json"),
    artifact("seq.fa"),
  ]);
  assert.deepEqual(listed.map((item) => item.logicalName), ["seq.fa"]);
});

test("history query keeps case records when they are the only artifacts", () => {
  const listed = historyQueryArtifacts([artifact("research-cases/case-1.json")]);
  assert.deepEqual(listed.map((item) => item.logicalName), ["research-cases/case-1.json"]);
});
