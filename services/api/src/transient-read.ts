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
 * Read a JSON array, retrying the read when the filesystem answered with a
 * transient errno (#2127).
 *
 * `atomic-file.ts` bounds the retry for the write side, where the code has to
 * be picky: `appendFile` and a rename are not idempotent, so only the errors a
 * Windows handle provokes are repeated. A read is the other way round — it has
 * no side effect at all, so repeating it is always safe, and the errors worth
 * repeating are the ones a network or FUSE-style mount answers under load:
 * `EIO`, `EAGAIN`, `EBUSY`, `ENODATA`, `ESTALE`, `EWOULDBLOCK`.
 *
 * `ENOENT` keeps its meaning: the collection has not been created yet, which is
 * an empty array, not a failure. Every other code — and a malformed record —
 * still surfaces as itself and immediately; a retry cannot repair either, and
 * pretending the collection is empty would rewrite history.
 */

import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

/** The errnos a busy mount raises while the record itself is fine. */
const TRANSIENT = new Set(["EAGAIN", "EBUSY", "EIO", "ENODATA", "ESTALE", "EWOULDBLOCK"]);

/** Ten attempts, 1 + 2 + 4 + … + 512 ms — the same budget the write side
 *  spends on a rename, which is long enough for a transient mount hiccup and
 *  short enough that one stuck read does not stall a run for a second. */
const ATTEMPTS = 10;

/** Test seams: the real read and the real timer, unless a test says otherwise. */
export interface ReadJsonArrayOptions {
  readFile?: (path: string) => Promise<string>;
  sleep?: (milliseconds: number) => Promise<unknown>;
}

/** True when this error is one a repeat of the read may survive. */
export function isTransientReadError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code !== undefined && TRANSIENT.has(code);
}

/** Read `path` as a JSON array; a missing file is an empty array. */
export async function readJsonArray<T>(path: string, options: ReadJsonArrayOptions = {}): Promise<T[]> {
  const read = options.readFile ?? ((target: string) => readFile(target, "utf8"));
  const sleep = options.sleep ?? delay;
  for (let attempt = 0; ; attempt += 1) {
    let text: string;
    try {
      text = await read(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return [];
      if (!isTransientReadError(error) || attempt >= ATTEMPTS) throw error;
      await sleep(2 ** attempt);
      continue;
    }
    // Outside the retry: a truncated or malformed array needs a person, and
    // reading it again would only pay the same answer ten times.
    return JSON.parse(text) as T[];
  }
}
