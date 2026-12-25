// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import { formatCpuCoreIds, parseCpuCoreIds } from "../src/app/cpu-cores.js";

test("CPU core IDs format into compact ranges", () => {
  assert.equal(formatCpuCoreIds([0, 1, 2, 4]), "0-2,4");
  assert.equal(formatCpuCoreIds([5]), "5");
  assert.equal(formatCpuCoreIds([4, 2, 3, 4]), "2-4");
  assert.equal(formatCpuCoreIds([]), "");
});

test("CPU core ID lists parse ranges and single cores, rejecting malformed input", () => {
  assert.deepEqual(parseCpuCoreIds("0-1,4"), [0, 1, 4]);
  assert.deepEqual(parseCpuCoreIds(" 5 "), [5]);
  assert.deepEqual(parseCpuCoreIds("3,3,2"), [2, 3]);
  for (const invalid of ["", "bad", "3-1", "0,,1", "a-2"]) {
    assert.equal(parseCpuCoreIds(invalid), undefined, invalid);
  }
});
