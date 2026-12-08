// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { linuxHyperbotPlatform } from "./bundle-hyperbot.mjs";

test("linuxHyperbotPlatform maps binary-release arches onto Node distribution keys", () => {
  assert.equal(linuxHyperbotPlatform("x86_64"), "linux-x64");
  assert.equal(linuxHyperbotPlatform("amd64"), "linux-x64");
  assert.equal(linuxHyperbotPlatform("aarch64"), "linux-arm64");
  assert.equal(linuxHyperbotPlatform("arm64"), "linux-arm64");
  assert.throws(() => linuxHyperbotPlatform("ppc64"), /Unsupported Linux Hyperbot architecture/);
});
