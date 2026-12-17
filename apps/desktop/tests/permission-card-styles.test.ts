// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const design = readFileSync(new URL("../src/styles/design.css", import.meta.url), "utf8");

test("pending permission actions are inline on wide cards and can wrap on narrow cards (#2343)", () => {
  const actions = design.match(/\.permission-actions\s*\{([\s\S]*?)\}/)?.[1] ?? "";
  assert.match(actions, /display:\s*flex/);
  assert.match(actions, /flex-direction:\s*row/);
  assert.match(actions, /flex-wrap:\s*wrap/);
  assert.match(design, /container:\s*permission-card\s*\/\s*inline-size/);
  assert.match(design, /@container\s+permission-card\s*\(max-width:\s*560px\)[\s\S]*?\.permission-actions\s*\{[\s\S]*?grid-column:\s*1\s*\/\s*-1/);
});
