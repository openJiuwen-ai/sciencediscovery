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

/**
 * The per-run publication queue (#2127).
 *
 * A run publishes its events in order, one at a time, so the stored sequence
 * matches the order the model produced. The obvious way to write that — chain
 * each publication onto the previous promise — has two defects that compose:
 *
 *  - one rejection skips every later link of the chain, so an event that could
 *    not be stored takes the rest of the run's timeline with it; and
 *  - the promise the caller gets is the chain itself, which callers discard
 *    (`void emit(...)`) at nineteen sites, so the rejection reaches the process
 *    as an unhandled rejection and Node ends it.
 *
 * This publisher keeps the order and drops both: the link the next event waits
 * on resolves whatever happened, while the promise handed back to the caller
 * still rejects for a caller that awaits it. That promise is the one the chain
 * waits on, so it is always handled — discarding it is harmless, awaiting it
 * reports the failure. Each failure is counted and reported, and the run's
 * teardown reads the count so the trajectory carries a record that events were
 * lost instead of simply stopping.
 */

import type { RunStreamEvent } from "@sciencediscovery/schema";

/** How far an event travels; structurally the delivery flag the run loop uses. */
export interface RunEventDelivery {
  transient?: boolean;
}

/** What one publication attempt produced: the stored record, or a live-only one. */
export type RunEventAttempt = (event: RunStreamEvent, delivery?: RunEventDelivery) => Promise<unknown>;

export interface RunEventPublisherOptions {
  /** Called once per event that could not be persisted, with that event. */
  reportLoss?: (loss: { error: unknown; event: RunStreamEvent }) => void;
}

export interface RunEventPublisher {
  /** Queue one event. Rejects for an awaiting caller; never poisons the queue. */
  publish: (event: RunStreamEvent, delivery?: RunEventDelivery) => Promise<void>;
  /** Wait for every queued publication, including the failed ones. Never rejects. */
  drain: () => Promise<void>;
  /** How many events of this run could not be persisted. */
  lostEvents: () => number;
  /** The last failure that cost an event, for the teardown record. */
  lastError: () => string | undefined;
}

export function createRunEventPublisher(
  publishEvent: RunEventAttempt,
  options: RunEventPublisherOptions = {},
): RunEventPublisher {
  let queue: Promise<void> = Promise.resolve();
  let lost = 0;
  let lastError: string | undefined;

  const publish = (event: RunStreamEvent, delivery?: RunEventDelivery): Promise<void> => {
    const attempt = queue.then(async () => {
      try {
        await publishEvent(event, delivery);
      } catch (error) {
        lost += 1;
        lastError = error instanceof Error ? error.message : String(error);
        options.reportLoss?.({ error, event });
        // The caller that awaits this must still see the failure; the queue
        // below is what keeps the next event from inheriting it.
        throw error;
      }
    });
    // The link the next event is queued on resolves either way. This handler is
    // also what makes the returned promise handled, so a discarded
    // `void publish(...)` cannot become an unhandled rejection — while the same
    // promise still rejects for a caller that awaits it.
    queue = attempt.then(() => undefined, () => undefined);
    return attempt;
  };

  return {
    publish,
    drain: async () => { await queue; },
    lostEvents: () => lost,
    lastError: () => lastError,
  };
}
