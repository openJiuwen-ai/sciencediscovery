// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import {
  STARTER_BOOTSTRAP_ATTEMPTS,
  STARTER_BOOTSTRAP_COMMAND_TIMEOUT_MS,
  STARTER_BOOTSTRAP_RETRY_BASE_MS,
  STARTER_BOOTSTRAP_RETRY_MAX_MS,
  STARTER_BOOTSTRAP_WORST_CASE_WINDOW_MS,
  STARTER_SETUP_TIMEOUT_MS,
  starterBootstrapRetryDelayCeilingMs,
} from "./starter-bootstrap-timing.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"],
});

test("starter bootstrap timing covers three attempts and derives the retry backoff window", () => {
  assert.equal(STARTER_BOOTSTRAP_COMMAND_TIMEOUT_MS, 180_000);
  assert.equal(STARTER_BOOTSTRAP_ATTEMPTS, 3);
  assert.equal(STARTER_BOOTSTRAP_RETRY_BASE_MS, 1_000);
  assert.equal(STARTER_BOOTSTRAP_RETRY_MAX_MS, 4_000);
  assert.equal(starterBootstrapRetryDelayCeilingMs(1), 1_000);
  assert.equal(starterBootstrapRetryDelayCeilingMs(2), 2_000);
  assert.equal(starterBootstrapRetryDelayCeilingMs(3), 4_000);
  assert.equal(starterBootstrapRetryDelayCeilingMs(4), 4_000);
  assert.equal(
    STARTER_BOOTSTRAP_WORST_CASE_WINDOW_MS,
    STARTER_BOOTSTRAP_ATTEMPTS * STARTER_BOOTSTRAP_COMMAND_TIMEOUT_MS
      + starterBootstrapRetryDelayCeilingMs(1)
      + starterBootstrapRetryDelayCeilingMs(2),
  );
  assert.equal(STARTER_BOOTSTRAP_WORST_CASE_WINDOW_MS, 543_000);
  assert.ok(STARTER_SETUP_TIMEOUT_MS >= STARTER_BOOTSTRAP_WORST_CASE_WINDOW_MS + 30_000);
  assert.ok(STARTER_BOOTSTRAP_WORST_CASE_WINDOW_MS > 3 * 180_000,
    "the window includes retry backoff beyond the three command timeouts");
});
