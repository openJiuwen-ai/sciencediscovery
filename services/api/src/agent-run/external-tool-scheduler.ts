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

import type { createToolRegistry } from "../native-agent/index.js";

export interface ScheduledToolCall {
  args: Record<string, unknown>;
  batch: number;
  id: string;
  name: string;
  seq: number;
}

type Prepared = ReturnType<ReturnType<typeof createToolRegistry>["prepareBatch"]>;
export type Dispatch = Awaited<ReturnType<ReturnType<typeof createToolRegistry>["execute"]>>;

/**
 * Keeps the native loop's scheduling rules when an external agent calls the tools of one model response
 * side by side. Per response, the registry decides which calls may overlap (`isConcurrencySafe`;
 * anything not declared safe runs alone) and which are superseded by another call of the same
 * response (batch policies, e.g. two `update_plan`). A call therefore waits for the calls the model
 * made before it that it may not overlap with, in the order the model made them.
 */
export class ToolScheduler {
  private readonly prepared = new Map<number, Prepared>();
  private readonly arrived = new Set<string>();
  private readonly finished = new Set<string>();

  constructor(
    private readonly registry: ReturnType<typeof createToolRegistry>,
    private readonly announcements: { all: ScheduledToolCall[]; failedBeforeBridge: Set<string> },
    /** How long to wait for an earlier call that never reaches the bridge. */
    private readonly graceMs = 5_000,
  ) {}

  async run(call: { args: Record<string, unknown>; id: string; name: string }, signal: AbortSignal, started: () => void): Promise<Dispatch> {
    const own = this.announcements.all.find((item) => item.id === call.id);
    // A call nobody announced (see claim) has no place in an order: run it as it comes.
    if (!own) { signal.throwIfAborted(); started(); return await this.registry.execute(call as never, signal); }
    this.arrived.add(call.id);
    try {
      // Announcements of one response arrive back to back; let them all in before deciding.
      await new Promise((resolve) => setImmediate(resolve));
      const batchCalls = this.announcements.all.filter((item) => item.batch === own.batch);
      let prepared = this.prepared.get(own.batch);
      if (!prepared) {
        prepared = this.registry.prepareBatch(batchCalls.map(({ args, id, name }) => ({ args, id, name })) as never);
        this.prepared.set(own.batch, prepared);
      }
      const exclusive = (item: { args: Record<string, unknown>; id: string; name: string }) =>
        // Fail closed like the native loop: only an explicit "parallel" may overlap.
        prepared!.executionMode?.({ args: item.args, id: item.id, name: item.name } as never) !== "parallel";
      const mine = exclusive(own);
      for (const earlier of batchCalls.filter((item) => item.seq < own.seq && (mine || exclusive(item)))) {
        const deadline = Date.now() + this.graceMs;
        while (!this.finished.has(earlier.id) && !this.announcements.failedBeforeBridge.has(earlier.id)
          && (this.arrived.has(earlier.id) || Date.now() < deadline)) {
          if (signal.aborted) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      signal.throwIfAborted();
      started();
      return await prepared.execute({ args: call.args, id: call.id, name: call.name } as never, signal);
    } finally {
      this.finished.add(call.id);
    }
  }
}
