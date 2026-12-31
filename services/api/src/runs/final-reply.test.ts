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

import {
  appendTurnText,
  beginTurn,
  completedStopReason,
  createFinalReplyTracker,
  finalReplyTruncated,
  markTurnTruncated,
  resetCurrentTurn,
  resolveFinalReply,
} from "./final-reply.js";

test("the final reply is the last turn's text, without the earlier turn that preceded a tool call", () => {
  const state = createFinalReplyTracker();
  beginTurn(state, 1);
  appendTurnText(state, "I suggest A. ");
  appendTurnText(state, "Let me check.");
  // The tool runs; the model's next turn starts.
  beginTurn(state, 2);
  appendTurnText(state, "After checking, ");
  appendTurnText(state, "I choose B.");
  assert.deepEqual(resolveFinalReply(state), { text: "After checking, I choose B.", turn: 2 });
  assert.equal(completedStopReason(state), "completed");
});

test("a last turn that only called a tool leaves no final reply, and does not fall back to the earlier turn", () => {
  const state = createFinalReplyTracker();
  beginTurn(state, 1);
  appendTurnText(state, "I suggest A.");
  beginTurn(state, 2);
  // Turn 2 produces only a tool call: no text arrives.
  assert.deepEqual(resolveFinalReply(state), null);
  assert.equal(completedStopReason(state), "no_answer");
});

test("a run with no model text at all has no final reply", () => {
  const state = createFinalReplyTracker();
  beginTurn(state, 1);
  assert.deepEqual(resolveFinalReply(state), null);
  assert.equal(completedStopReason(state), "no_answer");
});

test("whitespace-only output is not a reply", () => {
  const state = createFinalReplyTracker();
  beginTurn(state, 1);
  appendTurnText(state, "  \n");
  assert.deepEqual(resolveFinalReply(state), null);
  assert.equal(completedStopReason(state), "no_answer");
});

test("the reply is trimmed of the leading and trailing whitespace the stream produced", () => {
  const state = createFinalReplyTracker();
  beginTurn(state, 3);
  appendTurnText(state, "\n  The answer is 42.  \n");
  assert.deepEqual(resolveFinalReply(state), { text: "The answer is 42.", turn: 3 });
});

test("a reply cut off at the token limit is reported as truncated", () => {
  const state = createFinalReplyTracker();
  beginTurn(state, 1);
  appendTurnText(state, "The answer is half of a sen");
  markTurnTruncated(state);
  assert.equal(finalReplyTruncated(state), true);
  assert.equal(completedStopReason(state), "token_truncated");
});

test("a turn that spent its whole allowance on thinking and produced no text is no_answer, not truncated", () => {
  const state = createFinalReplyTracker();
  beginTurn(state, 1);
  markTurnTruncated(state);
  assert.deepEqual(resolveFinalReply(state), null);
  assert.equal(completedStopReason(state), "no_answer");
});

test("truncation is per turn: an earlier truncated turn does not mark a later complete reply", () => {
  const state = createFinalReplyTracker();
  beginTurn(state, 1);
  appendTurnText(state, "Cut off mid-sen");
  markTurnTruncated(state);
  beginTurn(state, 2);
  appendTurnText(state, "A complete answer.");
  assert.equal(finalReplyTruncated(state), false);
  assert.equal(completedStopReason(state), "completed");
});

test("resetting the current turn discards its text, and the next turn starts clean", () => {
  const state = createFinalReplyTracker();
  beginTurn(state, 1);
  appendTurnText(state, "Draft that was rejected.");
  resetCurrentTurn(state);
  appendTurnText(state, "Retried answer.");
  assert.deepEqual(resolveFinalReply(state), { text: "Retried answer.", turn: 1 });
});

test("a run that never started a model turn has no final reply", () => {
  const state = createFinalReplyTracker();
  assert.deepEqual(resolveFinalReply(state), null);
  assert.equal(completedStopReason(state), "no_answer");
});
