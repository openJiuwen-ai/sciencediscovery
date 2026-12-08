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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

import type { RunStreamEvent } from "@sciencediscovery/schema";

import { createRunEventPublisher } from "./run-event-publisher.js";

/** A run event standing in for a real one: the publisher only forwards it. */
function event(name: string): RunStreamEvent {
  return { name } as unknown as RunStreamEvent;
}

function nameOf(value: RunStreamEvent): string {
  return (value as unknown as { name: string }).name;
}

const failure = () => Object.assign(new Error("ENODATA: no data available, read"), { code: "ENODATA" });

test("one unpersistable event does not drop the events queued behind it", async () => {
  // The old sink chained each publication onto the previous promise, so the
  // rejected link skipped every later `.then` — the rest of the run's timeline
  // disappeared with the event that failed.
  const attempted: string[] = [];
  const stored: string[] = [];
  const publisher = createRunEventPublisher(async (value) => {
    const name = nameOf(value);
    attempted.push(name);
    if (name === "second") throw failure();
    stored.push(name);
  });

  void publisher.publish(event("first"));
  void publisher.publish(event("second"));
  void publisher.publish(event("third"));
  await publisher.drain();

  assert.deepEqual(attempted, ["first", "second", "third"], "every event is attempted");
  assert.deepEqual(stored, ["first", "third"], "only the failing event is missing");
  assert.equal(publisher.lostEvents(), 1);
  assert.match(publisher.lastError() ?? "", /ENODATA/);
});

test("a discarded publication cannot become an unhandled rejection", async () => {
  // `void emit(...)` at nineteen call sites is how the incident became process
  // death: nothing was listening to the promise the sink returned. The runner
  // itself fails a test on an escaped rejection, so this passing is the check;
  // the listener makes the intent explicit and names the failing event.
  const unhandled: unknown[] = [];
  const observe = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", observe);
  try {
    const publisher = createRunEventPublisher(async () => { throw failure(); });
    void publisher.publish(event("only"));
    await publisher.drain();
    await delay(20);

    assert.deepEqual(unhandled, [], "the rejection was already handled when the caller discarded it");
  } finally {
    process.off("unhandledRejection", observe);
  }
});

test("an awaiting caller still sees the failure", async () => {
  const publisher = createRunEventPublisher(async () => { throw failure(); });
  await assert.rejects(publisher.publish(event("only")), /ENODATA/);
  await publisher.drain();
});

test("draining never fails the teardown", async () => {
  const publisher = createRunEventPublisher(async () => { throw failure(); });
  void publisher.publish(event("only"));
  await publisher.drain();
  assert.equal(publisher.lostEvents(), 1);
});

test("each lost event is reported with its own event", async () => {
  const losses: string[] = [];
  const publisher = createRunEventPublisher(async (value) => {
    if (nameOf(value) !== "kept") throw failure();
  }, {
    reportLoss: ({ event: lost }) => { losses.push(nameOf(lost)); },
  });

  void publisher.publish(event("lost-1"));
  void publisher.publish(event("kept"));
  void publisher.publish(event("lost-2"));
  await publisher.drain();

  assert.deepEqual(losses, ["lost-1", "lost-2"]);
  assert.equal(publisher.lostEvents(), 2);
});

test("publication order is the order the events were handed over", async () => {
  const stored: string[] = [];
  const publisher = createRunEventPublisher(async (value) => {
    // A publication that takes a turn: order must come from the queue, not luck.
    await delay(1);
    stored.push(nameOf(value));
  });

  void publisher.publish(event("a"));
  void publisher.publish(event("b"));
  void publisher.publish(event("c"));
  await publisher.drain();

  assert.deepEqual(stored, ["a", "b", "c"]);
  assert.equal(publisher.lostEvents(), 0);
});
