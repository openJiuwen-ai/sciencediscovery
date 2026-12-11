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

test("the composer geometry matches the 3_2 authorization design (#2344)", () => {
  const composer = design.match(/\.composer\s*\{([\s\S]*?)\}/)?.[1] ?? "";
  assert.match(composer, /min-height:\s*128px/);
  assert.match(composer, /margin:\s*10px auto 25px/);

  const seat = design.match(/\.composer-seat\s*\{([\s\S]*?)\}/)?.[1] ?? "";
  assert.match(seat, /margin:\s*10px auto 25px/);
  assert.match(design, /\.composer-seat \.composer\s*\{[\s\S]*?min-height:\s*128px/);
});
