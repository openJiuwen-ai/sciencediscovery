// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createTest } from "../support/tagged/compat.mjs";
import { MIN_REQUEST_TIMEOUT_MS, remainingRequestTimeout } from "./request-budget.ts";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });

test("a nearly spent budget still yields a full second for the single request", () => {
  // The 24 ms of the reported Real E2E failure is the remainder of a one hour budget.
  assert.equal(remainingRequestTimeout(1_000, () => 976), MIN_REQUEST_TIMEOUT_MS);
  assert.equal(remainingRequestTimeout(3_600_000, () => 3_599_976), 1_000);
});

test("an exhausted or overrun budget never yields a zero or negative timeout", () => {
  for (const left of [0, -1, -5_000]) assert.equal(remainingRequestTimeout(1_000, () => 1_000 - left), 1_000);
});

test("the remainder is used while it is longer than the floor and shorter than the cap", () => {
  assert.equal(remainingRequestTimeout(10_000, () => 0), 10_000);
  assert.equal(remainingRequestTimeout(10_000, () => 0, 5_000), 5_000);
  assert.equal(remainingRequestTimeout(10_000, () => 7_500, 5_000), 2_500);
});

test("the floor wins over a cap below it, so a request is never unusable", () => {
  assert.equal(remainingRequestTimeout(10_000, () => 9_000, 500), 1_000);
});
