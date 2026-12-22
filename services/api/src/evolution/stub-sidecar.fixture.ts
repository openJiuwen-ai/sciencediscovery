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
 * Local software-only stub sidecar for first-round publication tests.
 *
 * It writes real artifact files into the API data directory, then streams
 * NDJSON. Modes cover a complete round and the failure paths that must not
 * leave a reusable manifest.
 */

import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";

import { materializeStubRoundItems, stubRoundItem, stubRoundVersionId } from "./round-artifact.js";

export type StubRoundMode =
  | "complete"
  | "no-round"
  | "missing-artifact"
  | "hash-mismatch"
  | "interrupt"
  | "duplicate";

export async function readStubRoundMode(dataDir: string): Promise<StubRoundMode> {
  try {
    const raw = (await readFile(resolve(dataDir, "stub-round-mode"), "utf8")).trim();
    if (
      raw === "no-round" || raw === "missing-artifact" || raw === "hash-mismatch"
      || raw === "interrupt" || raw === "duplicate"
    ) {
      return raw;
    }
  } catch {
    // Default is a complete first round.
  }
  return "complete";
}

function record(sequence: number, event: Record<string, unknown>): string {
  return `${JSON.stringify({ createdAt: new Date().toISOString(), event, sequence })}\n`;
}

export async function startStubSidecar(dataDir: string): Promise<{
  url: string;
  close: () => Promise<void>;
  server: Server;
}> {
  const server = createServer((request, response) => {
    void (async () => {
      if (request.url === "/health") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ status: "healthy" }));
        return;
      }
      if (request.method === "POST" && request.url?.startsWith("/runs/") && request.url.endsWith("/stop")) {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ stopped: true }));
        return;
      }
      if (request.method === "POST" && request.url === "/runs") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { search_id?: string };
        const runId = body.search_id ?? "";
        const mode = await readStubRoundMode(dataDir);
        response.writeHead(200, { "content-type": "application/x-ndjson" });
        response.write(record(1, { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" }));
        if (mode === "interrupt") {
          response.end();
          return;
        }
        if (mode !== "no-round") {
          let items = mode === "missing-artifact"
            ? ["A", "B"].map((itemId) => ({
              ...stubRoundItem(runId, itemId),
              versionId: stubRoundVersionId(runId, itemId),
              sha256: "missing",
            }))
            : await materializeStubRoundItems(dataDir, runId);
          if (mode === "hash-mismatch") {
            items = items.map((item) => ({ ...item, sha256: `mismatch-${item.itemId}` }));
          }
          const completed = {
            commitId: "c1",
            engineRound: 1,
            items,
            type: "round_completed",
          };
          response.write(record(2, completed));
          if (mode === "duplicate") response.write(record(3, completed));
          response.write(record(mode === "duplicate" ? 4 : 3, {
            bestNodeIndex: 0, candidates: 1, status: "succeeded", type: "search_finished",
          }));
          response.end();
          return;
        }
        response.write(record(2, {
          bestNodeIndex: 0, candidates: 1, status: "succeeded", type: "search_finished",
        }));
        response.end();
        return;
      }
      response.statusCode = 404;
      response.end();
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    server,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((done) => server.close(() => done())),
  };
}
