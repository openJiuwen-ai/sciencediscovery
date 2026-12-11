// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { SessionRunEvent } from "../../packages/schema/src/index.js";
import { nativeArtifactFixture } from "../../services/api/src/native-artifact.fixture.js";
import { modelToolText } from "../helpers/swarm-model-result.fixture.js";
import { createTest } from "../support/tagged/compat.mjs";
import { verifySwarmRuntime } from "./swarm-runtime.fixture.js";

const { test, before } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "swarm:required", "status:external"],
});
before(verifySwarmRuntime);

type Read = { path: string; offset?: number; limit?: number };
type ToolMessage = { role: string; tool_call_id?: string; content: string };

async function setup(t: TestContext) {
  const f = await nativeArtifactFixture(t);
  const scope = "/api/sessions/" + f.sessionId;
  const upload = async (path: string, content: string | readonly number[]) => {
    const form = new FormData();
    form.append("files", new Blob([typeof content === "string" ? content : Uint8Array.from(content)], {
      type: "application/octet-stream",
    }), path);
    const response = await f.api.request(scope + "/workspace/upload", { method: "POST", body: form });
    assert.equal(response.status, 201, await response.clone().text());
    const receipt = await response.json() as { uploaded: Array<{ path: string; status: string }> };
    assert.deepEqual(receipt.uploaded.map(row => [row.path, row.status]), [[path, "created"]]);
    return path;
  };
  const readMany = async (...requests: Read[]) => {
    const calls = requests.map(args => ({ name: "read_file", id: randomUUID(), arguments: args }));
    f.planned.push(calls.length === 1 ? calls[0]! : calls);
    const run = await f.settle(await f.start("Read the requested calibration files through the workspace tool."));
    assert.equal(run.status, "completed", run.error ?? "The owned workspace read did not complete");
    const reply = await f.api.request(scope + "/runs/" + run.id + "/events");
    assert.equal(reply.status, 200);
    const events = await reply.json() as SessionRunEvent[];
    assert.equal(events.filter(row => row.event.type === "tool.completed" && row.event.trace?.name === "read_file").length, calls.length);
    const messages = f.modelRequests.at(-1)?.messages as ToolMessage[];
    return Promise.all(calls.map(async ({ id }) => {
      const receipts = messages.filter(row => row.role === "tool" && row.tool_call_id === id);
      assert.equal(receipts.length, 1, id);
      return modelToolText(receipts[0]!.content);
    }));
  };
  const read = async (args: Read) => (await readMany(args))[0]!;
  return { ...f, upload, read, readMany };
}

test("a complete Swarm workspace read retains CRLF, blank rows, Unicode and an unterminated final row", async t => {
  const f = await setup(t);
  const bytes = "spectrum α\r\n\r\nreference β\nfinal γ";
  const path = await f.upload("calibration-notebook.txt", bytes);
  assert.equal(await f.read({ path }), bytes);
});

test("Swarm resumes a default workspace line page at the exact next calibration row", async t => {
  const f = await setup(t);
  const records = Array.from({ length: 2002 }, (_, index) => "Row " + (index + 1));
  const path = await f.upload("calibration-rows.txt", records.join("\n"));
  const first = await f.read({ path });
  assert.match(first, /lines 1-2000\b/u);
  const marker = first.match(/offset=(\d+)\)/u);
  assert.equal(marker?.[1], "2001");
  assert.ok(first.endsWith("Row 1999\nRow 2000\n"));
  assert.doesNotMatch(first, /Row 2001/u);
  const last = await f.read({ path, offset: Number(marker?.[1]) });
  assert.match(last, /lines 2001-2002 of 2002\b/u);
  assert.ok(last.endsWith("This is the end of the file.\nRow 2001\nRow 2002"));
});

test("a byte-limited Swarm workspace page leaves the next full record intact for its continuation", async t => {
  const f = await setup(t);
  const firstLine = "A".repeat(24_000) + "\n";
  const secondLine = "B".repeat(18_000) + " end";
  const path = await f.upload("broad-records.txt", firstLine + secondLine);
  const first = await f.read({ path, limit: 5 });
  assert.match(first, /lines 1-1\b.*24001 bytes shown/u);
  assert.ok(first.endsWith(firstLine));
  assert.doesNotMatch(first, /was cut|B{5}/u);
  const second = await f.read({ path, offset: 2, limit: 5 });
  assert.match(second, /lines 2-2 of 2/u);
  assert.ok(second.endsWith(secondLine));
});

test("Swarm truncates an over-wide workspace row on a Unicode boundary and keeps the next row addressable", async t => {
  const f = await setup(t);
  const path = await f.upload("unicode-grid.txt", "a" + "🔬".repeat(11_000) + "\nDone with calibration");
  const first = await f.read({ path });
  assert.match(first, /Line 1 is wider than one page and was cut/u);
  assert.match(first, /offset=2/u);
  assert.ok(!first.includes("\uFFFD"), "the page must not split a UTF-8 code point");
  assert.ok(!first.includes("Done with calibration"), "the following row belongs to its own page");
  const body = first.split("\n").at(-1)!;
  assert.ok(body.startsWith("a") && body.endsWith("🔬"));
  assert.ok(Buffer.byteLength(body, "utf8") <= 40 * 1024);
  const next = await f.read({ path, offset: 2 });
  assert.ok(next.endsWith("Done with calibration"));
});

test("a multi-byte character crossing the workspace sniff window still reaches the Swarm model as text", async t => {
  const f = await setup(t);
  const text = "S".repeat(8190) + "🔬\nVerified channel";
  const path = await f.upload("centered-sampling.dat", text);
  assert.equal(await f.read({ path }), text);
});

test("a NUL byte in a PNG workspace file returns only typed binary metadata to the Swarm model", async t => {
  const f = await setup(t);
  const path = await f.upload("calibration-tile.PNG", [137, 80, 78, 71, 13, 10, 26, 10, 0, 88, 89, 90]);
  const result = JSON.parse(await f.read({ path }));
  assert.deepEqual({ path: result.path, size: result.size, mediaType: result.mediaType, binary: result.binary }, {
    path, size: 12, mediaType: "image/png", binary: true,
  });
  assert.equal(result.content, undefined);
  assert.equal(result.base64, undefined);
});

test("invalid UTF-8 without NUL is classified as binary even with a text filename on the Swarm wire", async t => {
  const f = await setup(t);
  const path = await f.upload("invalid-capture.txt", [67, 97, 108, 0xc3, 0x28]);
  const result = JSON.parse(await f.read({ path }));
  assert.equal(result.binary, true);
  assert.equal(result.mediaType, "text/plain");
  assert.equal(result.size, 5);
  assert.equal(result.path, path);
  assert.equal(result.text, undefined);
});

test("a Swarm workspace read beyond the recorded final row reports an empty range and no continuation", async t => {
  const f = await setup(t);
  const path = await f.upload("finished-reading.txt", "first\nfinal");
  const receipt = await f.read({ path, offset: 30, limit: 10 });
  assert.match(receipt, /lines 30-29 of 2\b.*0 bytes shown/u);
  assert.match(receipt, /This is the end of the file\.\n$/u);
  assert.doesNotMatch(receipt, /Continue with|first|final/u);
});

test("Swarm receives one receipt per workspace read when the same batch asks for two different files", async t => {
  const f = await setup(t);
  const left = await f.upload("reference.txt", "Reference channel θ");
  const right = await f.upload("measured.txt", "Measured channel λ");
  assert.deepEqual(await f.readMany({ path: right }, { path: left }), ["Measured channel λ", "Reference channel θ"]);
});
