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
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";

import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { readJson, readJsonValue } from "./body.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const DEFAULT_CEILING = 1_500_000;

/** A JSON object of exactly `bytes` bytes. */
function body(bytes: number): IncomingMessage {
  const frame = JSON.stringify({ pad: "" });
  return Readable.from([Buffer.from(JSON.stringify({ pad: "x".repeat(bytes - frame.length) }))]) as unknown as IncomingMessage;
}

test("a caller that names no ceiling keeps the API's default one", async () => {
  assert.equal((await readJson<{ pad: string }>(body(DEFAULT_CEILING))).pad.length, DEFAULT_CEILING - 10);
  await assert.rejects(readJson(body(DEFAULT_CEILING + 1)), /Request body exceeds its size limit/);
  await assert.rejects(readJsonValue(body(DEFAULT_CEILING + 1)), /Request body exceeds its size limit/);
});

test("a named ceiling raises or lowers the limit for that call only", async () => {
  assert.equal((await readJson<{ pad: string }>(body(DEFAULT_CEILING + 1), 3_000_000)).pad.length, DEFAULT_CEILING - 9);
  await assert.rejects(readJson(body(200), 100), /Request body exceeds its size limit/);
  await assert.rejects(readJson(body(DEFAULT_CEILING + 1)), /Request body exceeds its size limit/);
});
