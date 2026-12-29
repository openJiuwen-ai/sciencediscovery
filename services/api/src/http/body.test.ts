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
import { ApiStatusError } from "./api-status-error.js";
import { readJson, readJsonValue, readMultipartSkill } from "./body.js";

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

function multipartRequest(payload: string | Buffer, contentType?: string): IncomingMessage {
  const stream = Readable.from([Buffer.isBuffer(payload) ? payload : Buffer.from(payload)]);
  return Object.assign(stream, {
    headers: contentType === undefined ? {} : { "content-type": contentType },
  }) as unknown as IncomingMessage;
}

function multipartFile(boundary: string, content: string, fieldName = "file"): string {
  return `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="skill.zip"\r\nContent-Type: application/zip\r\n\r\n${content}\r\n--${boundary}--\r\n`;
}

test("readMultipartSkill refuses empty files and malformed multipart uploads as client input", async () => {
  const boundaryError = "Skill import must be multipart/form-data with a valid boundary";
  const cases: Array<{ contentType?: string; message: string; payload: string }> = [
    { message: boundaryError, payload: "" },
    { contentType: "multipart/form-data", message: boundaryError, payload: "garbled upload" },
    { contentType: "text/plain", message: boundaryError, payload: "garbled upload" },
    { contentType: `multipart/form-data; boundary=${"b".repeat(201)}`, message: boundaryError, payload: "" },
    { contentType: "multipart/form-data; boundary=abc", message: "Skill import multipart body is malformed", payload: "--abcX" },
    {
      contentType: "multipart/form-data; boundary=abc",
      message: "Skill import multipart headers are malformed",
      payload: "--abc\r\nContent-Disposition: form-data; name=\"file\"; filename=\"skill.zip\"",
    },
    {
      contentType: "multipart/form-data; boundary=abc",
      message: "Skill import multipart body has no closing boundary",
      payload: "--abc\r\nContent-Disposition: form-data; name=\"file\"; filename=\"skill.zip\"\r\n\r\nzip-bytes",
    },
    {
      contentType: "multipart/form-data; boundary=abc",
      message: "Skill import file is empty",
      payload: multipartFile("abc", ""),
    },
    {
      contentType: "multipart/form-data; boundary=abc",
      message: "Skill import must contain one file field",
      payload: multipartFile("abc", "metadata", "description"),
    },
  ];
  for (const { contentType, message, payload } of cases) {
    await assert.rejects(readMultipartSkill(multipartRequest(payload, contentType)), (error: unknown) => {
      assert.ok(error instanceof ApiStatusError, String(error));
      assert.equal(error.statusCode, 400);
      assert.equal(error.message, message);
      return true;
    });
  }
});

test("readMultipartSkill still accepts a valid file upload", async () => {
  const upload = await readMultipartSkill(multipartRequest(multipartFile("abc", "zip-bytes"), "multipart/form-data; boundary=abc"));
  assert.equal(upload.filename, "skill.zip");
  assert.equal(upload.bytes.toString("utf8"), "zip-bytes");
});
