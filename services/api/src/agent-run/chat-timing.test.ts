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
import { performance } from "node:perf_hooks";
import type { TestContext } from "node:test";

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { afterEach, test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

import type { LogFields } from "@sciencediscovery/operational-logging";

import { runLog } from "../logging.js";
import {
  endChatTiming,
  finishChatTiming,
  markChatTiming,
  spanChatTiming,
  startChatTiming,
} from "./chat-timing.js";

const TRACE_KEY = "SCIENCE_AGENT_TRACE_CHAT_TIMING";
const originalTrace = process.env[TRACE_KEY];

interface Line {
  event: string;
  fields: LogFields;
}

function setEnabled(enabled: boolean): void {
  if (enabled) process.env[TRACE_KEY] = "1";
  else delete process.env[TRACE_KEY];
}

function capture(context: TestContext): Line[] {
  const lines: Line[] = [];
  context.mock.method(runLog, "info", (event: string, fields?: LogFields) => {
    lines.push({ event, fields: fields ?? {} });
  });
  return lines;
}

afterEach(() => {
  if (originalTrace === undefined) delete process.env[TRACE_KEY];
  else process.env[TRACE_KEY] = originalTrace;
  endChatTiming("run");
  endChatTiming("other");
  for (let index = 0; index <= 1_000; index += 1) endChatTiming(`bounded-${index}`);
});

test("writes nothing while the trace switch is off", (context) => {
  setEnabled(false);
  const lines = capture(context);

  startChatTiming("run", "session");
  markChatTiming("run", "prep.history", "code");
  spanChatTiming("run", "model.first_token", "model", performance.now());
  finishChatTiming("run");

  assert.deepEqual(lines, []);
});

test("marks a gapless chain of phases with ids and categories", (context) => {
  setEnabled(true);
  const lines = capture(context);

  startChatTiming("run", "session");
  markChatTiming("run", "prep.history", "code");
  markChatTiming("run", "model.first_token", "model", { turn: 2 });
  finishChatTiming("run");

  assert.equal(lines.length, 3);
  assert.deepEqual(lines.map((line) => line.fields.phase), ["prep.history", "model.first_token", "completed"]);
  assert.deepEqual(lines.map((line) => line.fields.category), ["code", "model", "total"]);
  for (const line of lines) {
    assert.equal(line.event, "chat.timing");
    assert.equal(line.fields.runId, "run");
    assert.equal(line.fields.sessionId, "session");
    assert.equal(typeof line.fields.ms, "number");
    assert.ok((line.fields.ms as number) >= 0);
    assert.equal(typeof line.fields.sinceEntryMs, "number");
  }
  assert.equal(lines[1]?.fields.turn, 2);
  assert.ok((lines[2]!.fields.sinceEntryMs as number) >= (lines[0]!.fields.sinceEntryMs as number));
});

test("a nested span is recorded without closing the current lap", (context) => {
  setEnabled(true);
  const lines = capture(context);

  startChatTiming("run", "session", performance.now() - 25);
  markChatTiming("run", "agent.execute", "model");
  spanChatTiming("run", "model.reply_stream", "model", performance.now() - 5);
  markChatTiming("run", "finalize", "code");

  assert.deepEqual(lines.map((line) => line.fields.phase), ["agent.execute", "model.reply_stream", "finalize"]);
  assert.ok((lines[1]!.fields.ms as number) >= 5, "the span measures its own interval");
  assert.ok((lines[2]!.fields.sinceEntryMs as number) >= 25, "the total starts at the entry timestamp");
});

test("finishing logs one total and releases the run", (context) => {
  setEnabled(true);
  const lines = capture(context);

  startChatTiming("run", "session");
  finishChatTiming("run");
  markChatTiming("run", "late", "code");
  finishChatTiming("run");

  assert.equal(lines.length, 1);
  assert.equal(lines[0]?.fields.phase, "completed");
  assert.equal(lines[0]?.fields.category, "total");
});

test("an unknown run is ignored and end releases without a record", (context) => {
  setEnabled(true);
  const lines = capture(context);

  markChatTiming("missing", "prep.history", "code");
  spanChatTiming("missing", "model.first_token", "model", performance.now());
  finishChatTiming("missing");

  startChatTiming("run", "session");
  endChatTiming("run");
  markChatTiming("run", "after.end", "code");

  assert.deepEqual(lines, []);
});

test("turning the switch off mid-turn stops later records", (context) => {
  setEnabled(true);
  const lines = capture(context);

  startChatTiming("run", "session");
  markChatTiming("run", "prep.history", "code");
  setEnabled(false);
  markChatTiming("run", "hidden", "code");
  setEnabled(true);
  markChatTiming("run", "prep.prompt", "code");

  assert.deepEqual(lines.map((line) => line.fields.phase), ["prep.history", "prep.prompt"]);
});

test("the entry table stays bounded", (context) => {
  setEnabled(true);
  const lines = capture(context);

  for (let index = 0; index <= 1_000; index += 1) startChatTiming(`bounded-${index}`, "session");
  markChatTiming("bounded-0", "evicted", "code");
  markChatTiming("bounded-1000", "retained", "code");

  assert.deepEqual(lines.map((line) => line.fields.phase), ["retained"]);
});
