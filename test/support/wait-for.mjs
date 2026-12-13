// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
//
// One waiting helper for the scripts/*.test.mjs suite: the launcher tests and
// the perf-smoke tests both need "poll a filesystem/process predicate until it
// holds". It used to be two verbatim copies; the mirror's CodeCheck gate reports
// identical implementations as findings (the desktop test helpers it flagged
// before were resolved the same way), so both files share this one.

import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

/** Poll `predicate` every 50ms until it holds, or fail the test with `label`. */
export async function waitFor(predicate, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(50);
  }
  assert.fail(`timed out waiting for ${label}`);
}
