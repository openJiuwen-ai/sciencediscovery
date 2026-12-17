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

import { TEXT } from "../src/text.js";
import {
  hyperbotFieldLabels, hyperbotMissingLabels, hyperbotMissingSummary,
} from "../src/views/settings/hyperbot-copy.js";

test("Hyperbot connection fields are named in the active dictionary", () => {
  const labels = hyperbotFieldLabels();
  assert.equal(labels, TEXT.settings.system.hyperbot.fields, "the labels are the dictionary's, not a second copy");
  // The server reports these four ids; a settings page that lost one would
  // silently render the raw identifier instead of the field name.
  for (const field of ["url", "token", "modelRoute", "model"]) {
    assert.ok(labels[field]?.length, `${field} has a label`);
    assert.notEqual(labels[field], field, `${field} is translated, not echoed`);
  }
});

test("a missing field is reported in the order the server sent it", () => {
  const labels = hyperbotFieldLabels();
  assert.deepEqual(hyperbotMissingLabels(["token", "url"]), [labels.token, labels.url]);
  assert.equal(hyperbotMissingSummary(["url"]), TEXT.settings.system.hyperbot.missing(labels.url));
  assert.equal(hyperbotMissingSummary(["url", "model"]),
    TEXT.settings.system.hyperbot.missing(`${labels.url}, ${labels.model}`));
});

test("an unknown field id still reaches the user", () => {
  // A newer server may name a field this build has no label for. Dropping it
  // would produce a summary that hides the reason the connection is unusable.
  assert.deepEqual(hyperbotMissingLabels(["futureField"]), ["futureField"]);
  assert.match(hyperbotMissingSummary(["futureField"]), /futureField/);
});
