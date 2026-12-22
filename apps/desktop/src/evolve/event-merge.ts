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
 * One ordered fold for the task panel's HTTP snapshot and SSE stream.
 *
 * The two sources share a watermark. A later sequence stays pending until the
 * gap is filled, a duplicate at or below the watermark is ignored, and the
 * poll cursor is the last sequence actually applied to the view.
 */

import type { EvolveEventRecord } from "@sciencediscovery/schema";

export interface EvolveEventMerger {
  readonly folded: number;
  /** True when a later sequence is waiting for a missing earlier one. */
  readonly hasGap: boolean;
  ingest(records: readonly EvolveEventRecord[]): EvolveEventRecord[];
  reset(): void;
}

export function createEvolveEventMerger(): EvolveEventMerger {
  let folded = 0;
  const pending = new Map<number, EvolveEventRecord>();

  return {
    get folded() {
      return folded;
    },
    get hasGap() {
      return pending.size > 0;
    },
    ingest(records) {
      for (const record of records) {
        if (!Number.isInteger(record.sequence) || record.sequence <= folded) continue;
        pending.set(record.sequence, record);
      }
      const ready: EvolveEventRecord[] = [];
      for (let next = pending.get(folded + 1); next; next = pending.get(folded + 1)) {
        ready.push(next);
        pending.delete(next.sequence);
        folded = next.sequence;
      }
      return ready;
    },
    reset() {
      folded = 0;
      pending.clear();
    },
  };
}
