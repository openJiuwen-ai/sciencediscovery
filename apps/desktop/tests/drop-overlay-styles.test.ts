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

const css = readFileSync(new URL("../src/styles/overlays.css", import.meta.url), "utf8");
const zh = readFileSync(new URL("../src/text/zh.ts", import.meta.url), "utf8");

test("the drag overlay is local to the conversation column and matches the upload prompt (#2432)", () => {
  const overlay = css.match(/\.drop-overlay\s*\{([\s\S]*?)\}/)?.[1] ?? "";
  assert.match(overlay, /position:\s*absolute/);
  assert.match(overlay, /backdrop-filter:\s*blur\(8px\)/);
  assert.match(css, /\.drop-mark\s*\{[\s\S]*?width:\s*40px[\s\S]*?height:\s*48px/);
  assert.match(css, /\.drop-title\s*\{[\s\S]*?font-size:\s*18px/);
  assert.match(zh, /dropTitle:\s*"松开即可上传文件"/);
  assert.doesNotMatch(zh, /dropBody:/);
});
