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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import {
  formatCpuIdList,
  normalizeCpuCoreIds,
  parseCpuIdList,
  parseCpusAllowedList,
  resolveCpuAffinity,
  resolveTasksetExecutable,
  type CpuCapacity,
} from "./cpu-affinity.js";

const capacity: CpuCapacity = { availableCpuCores: 4, allowedCpuIds: [0, 1, 4, 5] };

test("CPU lists parse ranges and commas into sorted unique core IDs", () => {
  assert.deepEqual(parseCpuIdList("0-1,4,6-7"), [0, 1, 4, 6, 7]);
  assert.deepEqual(parseCpuIdList(" 5 "), [5]);
  assert.deepEqual(parseCpuIdList("2,2,1"), [1, 2]);
  assert.deepEqual(parseCpuIdList(""), []);
  assert.throws(() => parseCpuIdList("3-1"), /invalid range/);
  assert.throws(() => parseCpuIdList("0,,1"), /empty range/);
  assert.throws(() => parseCpuIdList("a"), /core IDs or ranges/);
});

test("CPU list formatting compacts runs", () => {
  assert.equal(formatCpuIdList([0, 1, 2, 4]), "0-2,4");
  assert.equal(formatCpuIdList([5]), "5");
  assert.equal(formatCpuIdList([4, 2, 3]), "2-4");
  assert.equal(formatCpuIdList([]), "");
});

test("core ID arrays reject invalid values and normalize order and duplicates", () => {
  assert.deepEqual(normalizeCpuCoreIds([4, 2, 4, 3]), [2, 3, 4]);
  assert.deepEqual(normalizeCpuCoreIds(undefined), []);
  assert.throws(() => normalizeCpuCoreIds([-1]), /non-negative integers/);
  assert.throws(() => normalizeCpuCoreIds([1.5]), /non-negative integers/);
});

test("Cpus_allowed_list parses the kernel affinity mask", () => {
  assert.deepEqual(parseCpusAllowedList("Name:\tnode\nCpus_allowed_list:\t0-2,8\n"), [0, 1, 2, 8]);
  assert.throws(() => parseCpusAllowedList("Name:\tnode\n"), /Cpus_allowed_list is missing/);
});

test("count mode takes the first N allowed cores", () => {
  assert.deepEqual(resolveCpuAffinity({ maxCpuCores: 2 }, undefined, capacity, "linux"), {
    assignedCpuCores: 2,
    cpuAffinity: "0-1",
    cpuCoreIds: [0, 1],
  });
});

test("list mode binds exactly the requested allowed cores", () => {
  assert.deepEqual(resolveCpuAffinity({ cpuCoreIds: [5, 4] }, undefined, capacity, "linux"), {
    assignedCpuCores: 2,
    cpuAffinity: "4-5",
    cpuCoreIds: [4, 5],
  });
  assert.deepEqual(resolveCpuAffinity({ cpuCoreIds: [5] }, undefined, capacity, "linux"), {
    assignedCpuCores: 1,
    cpuAffinity: "5",
    cpuCoreIds: [5],
  });
});

test("zero or empty disables the limit; an explicit request overrides Runner defaults", () => {
  assert.equal(resolveCpuAffinity({ maxCpuCores: 0, cpuCoreIds: [] }, { maxCpuCores: 2 }, capacity, "linux"), undefined);
  assert.equal(resolveCpuAffinity({}, { maxCpuCores: 2 }, capacity, "linux")?.cpuAffinity, "0-1");
  assert.equal(resolveCpuAffinity(undefined, { cpuCoreIds: [4] }, capacity, "linux")?.cpuAffinity, "4");
  assert.equal(resolveCpuAffinity(undefined, undefined, capacity, "linux"), undefined);
});

test("count and list are mutually exclusive and validated against capacity", () => {
  assert.throws(
    () => resolveCpuAffinity({ maxCpuCores: 2, cpuCoreIds: [0] }, undefined, capacity, "linux"),
    /either maxCpuCores or cpuCoreIds/,
  );
  assert.throws(
    () => resolveCpuAffinity({ maxCpuCores: 5 }, undefined, capacity, "linux"),
    /exceeds the Runner's 4 available cores/,
  );
  assert.throws(
    () => resolveCpuAffinity({ cpuCoreIds: [2] }, undefined, capacity, "linux"),
    /CPU core 2 is not available on this Runner \(allowed: 0-1,4-5\)/,
  );
  assert.throws(
    () => resolveCpuAffinity({ maxCpuCores: -1 }, undefined, capacity, "linux"),
    /non-negative integer/,
  );
  assert.throws(
    () => resolveCpuAffinity({ maxCpuCores: 1.5 }, undefined, capacity, "linux"),
    /non-negative integer/,
  );
  assert.throws(
    () => resolveCpuAffinity({ cpuCoreIds: [0, 1, 4, 5] }, undefined, { availableCpuCores: 2, allowedCpuIds: [0, 1, 4, 5] }, "linux"),
    /selects 4 cores but only 2 are available/,
  );
});

test("non-Linux platforms treat the limit as a no-op", () => {
  assert.equal(resolveCpuAffinity({ maxCpuCores: 2 }, undefined, capacity, "darwin"), undefined);
  assert.equal(resolveCpuAffinity({ cpuCoreIds: [0] }, undefined, capacity, "win32"), undefined);
});

test("taskset lookup reports a missing binary clearly", async () => {
  await assert.rejects(resolveTasksetExecutable("/nonexistent-path-for-cpu-affinity"), /requires 'taskset'/);
});
