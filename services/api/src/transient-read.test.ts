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

import { isTransientReadError, readJsonArray } from "./transient-read.js";

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: filesystem answered ${code}, read`), { code });
}

const noWait = async () => {};

test("a read the mount answered ENODATA is retried and the record survives", async () => {
  // Incident A in #2127: `ENODATA: no data available, read` escaped the read of
  // the run index. Repeating a read has no side effect, so the collection is
  // still there on the second attempt.
  const waits: number[] = [];
  let attempts = 0;
  const values = await readJsonArray<{ id: string }>("runs.json", {
    readFile: async () => {
      attempts += 1;
      if (attempts === 1) throw errno("ENODATA");
      if (attempts === 2) throw errno("ENODATA");
      return JSON.stringify([{ id: "run-1" }]);
    },
    sleep: async (milliseconds: number) => { waits.push(milliseconds); },
  });

  assert.deepEqual(values, [{ id: "run-1" }]);
  assert.equal(attempts, 3, "the same read is repeated until the mount answers");
  assert.deepEqual(waits, [1, 2], "the backoff is the bounded ramp the write side uses");
});

test("every errno a busy mount raises is retried", async () => {
  for (const code of ["EAGAIN", "EBUSY", "EIO", "ENODATA", "ESTALE", "EWOULDBLOCK"]) {
    let attempts = 0;
    const values = await readJsonArray<number>("runs.json", {
      readFile: async () => {
        attempts += 1;
        if (attempts === 1) throw errno(code);
        return "[7]";
      },
      sleep: noWait,
    });
    assert.deepEqual(values, [7], `${code} is transparent to the caller`);
    assert.equal(attempts, 2);
  }
});

test("a missing collection is still an empty array, not a retried failure", async () => {
  let attempts = 0;
  const values = await readJsonArray("runs.json", {
    readFile: async () => {
      attempts += 1;
      throw errno("ENOENT");
    },
    sleep: noWait,
  });

  assert.deepEqual(values, []);
  assert.equal(attempts, 1, "ENOENT keeps its meaning: nothing has been created yet");
});

test("a non-transient errno surfaces as itself instead of becoming an empty history", async () => {
  // The tempting shortcut — "the read failed, assume the collection is empty" —
  // rewrites the session's history. A directory where the index should be is
  // the deterministic version of it: unrecoverable, and reported as such.
  let attempts = 0;
  await assert.rejects(
    readJsonArray("runs.json", {
      readFile: async () => {
        attempts += 1;
        throw errno("EISDIR");
      },
      sleep: noWait,
    }),
    (error: NodeJS.ErrnoException) => error.code === "EISDIR",
  );
  assert.equal(attempts, 1);
  assert.equal(isTransientReadError(errno("EISDIR")), false);
});

test("a malformed record is not retried", async () => {
  let attempts = 0;
  await assert.rejects(
    readJsonArray("runs.json", {
      readFile: async () => {
        attempts += 1;
        return '{"not":"an array"';
      },
      sleep: noWait,
    }),
    SyntaxError,
  );
  assert.equal(attempts, 1, "reading a truncated file again would pay the same answer ten times");
});

test("a read that never answers fails after the attempts run out", async () => {
  let attempts = 0;
  await assert.rejects(
    readJsonArray("runs.json", {
      readFile: async () => {
        attempts += 1;
        throw errno("ENODATA");
      },
      sleep: noWait,
    }),
    (error: NodeJS.ErrnoException) => error.code === "ENODATA",
  );
  assert.equal(attempts, 11, "ten retries after the first attempt, then the real errno");
});
