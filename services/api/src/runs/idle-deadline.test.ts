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

import assert from "node:assert/strict";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

import { createIdleDeadlineReporter, lazyExternalWait } from "./idle-deadline.js";

test("the idle-deadline signal publishes transitions, not every nested wait", () => {
  const events: Array<{ paused: boolean; type: string }> = [];
  const report = createIdleDeadlineReporter((event) => { events.push(event); });
  report(false);
  report(true);
  report(true);
  report(false);
  report(false);
  assert.deepEqual(events, [
    { paused: true, type: "run.idle_deadline" },
    { paused: false, type: "run.idle_deadline" },
  ]);
});

test("the external-wait hook resolves the run when the wait begins, not when the options are built", () => {
  let execution: { beginExternalWait(): () => void } | undefined;
  const begin = lazyExternalWait(() => execution);
  assert.throws(begin, /No main AgentRun is active/);
  let released = 0;
  execution = { beginExternalWait: () => () => { released += 1; } };
  const release = begin();
  release();
  assert.equal(released, 1);
});
