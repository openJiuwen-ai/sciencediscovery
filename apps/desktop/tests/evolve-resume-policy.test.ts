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

import {
  decideResume,
  RESUME_ATTEMPTS,
  RESUME_DELAY_MS,
} from "../src/evolve/resume-policy.js";

test("a dropped stream is resumed at most three times, two seconds apart", () => {
  assert.equal(RESUME_ATTEMPTS, 3);
  assert.equal(RESUME_DELAY_MS, 2_000);

  let resumes = 0;
  for (let attempt = 1; attempt <= RESUME_ATTEMPTS; attempt += 1) {
    const decision = decideResume({ kind: "failed", reason: "connection reset" }, resumes);
    assert.equal(decision.kind, "resume");
    if (decision.kind !== "resume") continue;
    assert.equal(decision.resumes, attempt, "each resume counts once");
    assert.equal(decision.delayMs, RESUME_DELAY_MS, "a failure waits before reopening");
    resumes = decision.resumes;
  }

  const spent = decideResume({ kind: "failed", reason: "still refused" }, resumes);
  assert.deepEqual(spent, { kind: "error", message: "still refused" },
    "after the third resume the failure becomes the panel's error");
});

test("a stream that closes without a record is the end of the log, not a drop", () => {
  assert.deepEqual(decideResume({ kind: "closed", received: 0 }, 0), { kind: "done" },
    "an empty replay is complete and must not be retried");
  // Even with attempts left, an empty close never consumes one.
  assert.equal(decideResume({ kind: "closed", received: 0 }, RESUME_ATTEMPTS - 1).kind, "done");
});

test("a clean close with records resumes immediately, and stops once attempts are spent", () => {
  const resumed = decideResume({ kind: "closed", received: 4 }, 0);
  assert.deepEqual(resumed, { kind: "resume", resumes: 1, delayMs: 0 },
    "the server replays from the cursor, so a clean resume needs no delay");

  assert.deepEqual(decideResume({ kind: "closed", received: 4 }, RESUME_ATTEMPTS), { kind: "done" },
    "a clean close after the last attempt stops without an error");
});
