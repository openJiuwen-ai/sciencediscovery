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

import test from "node:test";
import assert from "node:assert/strict";

import { SignInFlowController, type SignInFlowHandle } from "../src/signin-flow.ts";

function handle(flowId: string): SignInFlowHandle & { stops: number } {
  const entry = {
    flowId,
    stops: 0,
    stop: () => { entry.stops += 1; },
  };
  return entry;
}

test("only the newest flow attempt can become active", async () => {
  const flows = new SignInFlowController();
  const firstAttempt = flows.beginAttempt();
  const secondAttempt = flows.beginAttempt();
  const stale = handle("flow-a");
  assert.equal(flows.activate(firstAttempt, stale), false);
  assert.equal(stale.stops, 1);
  const current = handle("flow-b");
  assert.equal(flows.activate(secondAttempt, current), true);
  assert.equal(flows.take("flow-b"), current);
  assert.equal(flows.take("flow-b"), null);
});

test("a stale result cannot clear or take over the active flow", async () => {
  const flows = new SignInFlowController();
  const attempt = flows.beginAttempt();
  const active = handle("flow-b");
  assert.equal(flows.activate(attempt, active), true);
  assert.equal(flows.take("flow-a"), null);
  // The active flow is still current and cancellable after the stale result.
  assert.equal(flows.cancel("flow-b"), true);
  assert.equal(active.stops, 1);
});

test("a stale cancel does not stop the newer active flow", async () => {
  const flows = new SignInFlowController();
  const first = handle("flow-a");
  const second = handle("flow-b");
  const firstAttempt = flows.beginAttempt();
  assert.equal(flows.activate(firstAttempt, first), true);
  const secondAttempt = flows.beginAttempt();
  assert.equal(first.stops, 1, "starting B stops A");
  assert.equal(flows.activate(secondAttempt, second), true);
  assert.equal(flows.cancel("flow-a"), false);
  assert.equal(second.stops, 0);
  // B can still be cancelled by its own id.
  assert.equal(flows.cancel("flow-b"), true);
  assert.equal(second.stops, 1);
});

test("cancelling without a flow id also invalidates a pending begin", async () => {
  const flows = new SignInFlowController();
  const pendingAttempt = flows.beginAttempt();
  assert.equal(flows.cancel(), false);
  assert.equal(flows.isCurrentAttempt(pendingAttempt), false);
  const late = handle("flow-late");
  assert.equal(flows.activate(pendingAttempt, late), false);
  assert.equal(late.stops, 1);
});
