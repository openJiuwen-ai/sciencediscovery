// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTest } from "../support/tagged/compat.mjs";
import { realApiProxy } from "./real-api-proxy.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

async function withUpstream(
  handler: (response: ServerResponse) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const heldOpen = new Set<ServerResponse>();
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      heldOpen.add(response);
      handler(response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}/v1`);
  } finally {
    for (const response of heldOpen) response.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("realApiProxy completes and records usage when upstream emits [DONE] without closing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "real-api-proxy-"));
  const ledger = join(dir, "ledger.json");
  try {
    await withUpstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "READY" }, finish_reason: "stop" }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } })}\n\n`);
      response.write("data: [DONE]\n\n");
    }, async (baseUrl) => {
      const proxy = await realApiProxy({ baseUrl, token: "upstream-token", ledger });
      try {
        const reply = await fetch(`${proxy.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "stub", stream: true, messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(reply.status, 200);
        const text = await reply.text();
        assert.match(text, /READY/);
        assert.match(text, /\[DONE\]/);
      } finally {
        await proxy.stop();
      }
    });
    assert.deepEqual(JSON.parse(readFileSync(ledger, "utf8")), {
      requests: 1,
      inputBytes: Buffer.byteLength(JSON.stringify({ messages: [{ role: "user", content: "hi" }] })),
      inputTokens: 12,
      outputTokens: 4,
      unreportedCalls: 0,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("realApiProxy records provider usage if downstream closes after usage, and leaves mid-stream cancels unreported", async () => {
  const dir = mkdtempSync(join(tmpdir(), "real-api-proxy-"));
  const ledger = join(dir, "ledger.json");
  try {
    await withUpstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "READY" }, finish_reason: "stop" }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } })}\n\n`);
    }, async (baseUrl) => {
      const proxy = await realApiProxy({ baseUrl, token: "upstream-token", ledger });
      try {
        const controller = new AbortController();
        const reply = await fetch(`${proxy.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "stub", stream: true, messages: [{ role: "user", content: "hi" }] }),
          signal: controller.signal,
        });
        const reader = reply.body!.getReader();
        let received = "";
        while (!received.includes("prompt_tokens")) {
          const part = await reader.read();
          if (part.done) break;
          received += new TextDecoder().decode(part.value);
        }
        controller.abort();
        await reader.cancel().catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 30));
      } finally {
        await proxy.stop();
      }
    });

    await withUpstream((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "partial" } }] })}\n\n`);
    }, async (baseUrl) => {
      const proxy = await realApiProxy({ baseUrl, token: "upstream-token", ledger });
      try {
        const controller = new AbortController();
        const reply = await fetch(`${proxy.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "stub", stream: true, messages: [{ role: "user", content: "hi" }] }),
          signal: controller.signal,
        });
        const reader = reply.body!.getReader();
        await reader.read();
        controller.abort();
        await reader.cancel().catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 30));
      } finally {
        await proxy.stop();
      }
    });

    const saved = JSON.parse(readFileSync(ledger, "utf8")) as {
      requests: number;
      inputTokens: number;
      outputTokens: number;
      unreportedCalls: number;
    };
    assert.equal(saved.requests, 2);
    assert.equal(saved.inputTokens, 20);
    assert.equal(saved.outputTokens, 5);
    assert.equal(saved.unreportedCalls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
