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
const { describe, test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { ControlPlaneClient, isTerminalRunStatus } from "./control-plane-client.js";
import { confirmCancellation } from "./run.js";

type FakeClient = Pick<ControlPlaneClient, "cancelRun" | "waitForTerminalRun">;

const run = (status: string) => ({ id: "run-1", sessionId: "session-1", status });

describe("isTerminalRunStatus", () => {
  test("the four statuses after which the backend makes no further model request", () => {
    for (const status of ["cancelled", "completed", "failed", "interrupted"]) {
      assert.equal(isTerminalRunStatus(status), true, status);
    }
    for (const status of ["queued", "running", "blocked", "timed_out"]) {
      assert.equal(isTerminalRunStatus(status), false, status);
    }
  });
});

describe("confirmCancellation", () => {
  test("a cancel answered with a terminal status is confirmed without polling", async () => {
    let polled = 0;
    const client: FakeClient = {
      cancelRun: async () => run("cancelled"),
      waitForTerminalRun: async () => {
        polled += 1;
        return run("cancelled");
      },
    };
    const outcome = await confirmCancellation(client, "session-1", "run-1");
    assert.deepEqual(outcome, { confirmed: true, finalStatus: "cancelled" });
    assert.equal(polled, 0);
  });

  test("a cancel answered 202 is confirmed once the Run reaches a terminal status", async () => {
    const statuses = ["running", "running", "cancelled"];
    const client: FakeClient = {
      cancelRun: async () => run("running"),
      waitForTerminalRun: async () => run(statuses.pop()!),
    };
    const outcome = await confirmCancellation(client, "session-1", "run-1", { timeoutMs: 1_000 });
    assert.deepEqual(outcome, { confirmed: true, finalStatus: "cancelled" });
  });

  test("the Run may have completed on its own before the cancel landed; that still counts as stopped", async () => {
    const client: FakeClient = {
      cancelRun: async () => run("completed"),
      waitForTerminalRun: async () => { throw new Error("must not poll"); },
    };
    const outcome = await confirmCancellation(client, "session-1", "run-1");
    assert.deepEqual(outcome, { confirmed: true, finalStatus: "completed" });
  });

  test("a Run that never reaches a terminal status in time is reported as unconfirmed, not thrown", async () => {
    const client: FakeClient = {
      cancelRun: async () => run("running"),
      waitForTerminalRun: async () => { throw new Error("Run run-1 did not reach a terminal state within 10ms (last status: running)."); },
    };
    const outcome = await confirmCancellation(client, "session-1", "run-1", { timeoutMs: 10 });
    assert.equal(outcome.confirmed, false);
    assert.equal(outcome.finalStatus, null);
    assert.match(outcome.reason ?? "", /did not reach a terminal state/);
  });

  test("a cancel request that fails on the wire is reported as unconfirmed", async () => {
    const client: FakeClient = {
      cancelRun: async () => { throw new Error("fetch failed"); },
      waitForTerminalRun: async () => { throw new Error("must not poll"); },
    };
    const outcome = await confirmCancellation(client, "session-1", "run-1");
    assert.deepEqual(outcome, { confirmed: false, finalStatus: null, reason: "fetch failed" });
  });

  test("the cancel request and the polling share one budget instead of each getting the full timeout", async () => {
    let pollBudget: number | undefined;
    const client: FakeClient = {
      cancelRun: async () => {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 60));
        return run("running");
      },
      waitForTerminalRun: async (_sessionId: string, _runId: string, options?: { timeoutMs?: number }) => {
        pollBudget = options?.timeoutMs;
        return run("cancelled");
      },
    };
    const started = Date.now();
    const outcome = await confirmCancellation(client, "session-1", "run-1", { timeoutMs: 100 });
    assert.deepEqual(outcome, { confirmed: true, finalStatus: "cancelled" });
    assert.ok(pollBudget !== undefined && pollBudget <= 45, `polling budget was ${pollBudget}ms after a 60ms cancel`);
    assert.ok(Date.now() - started < 100, "the whole confirmation stayed within the single budget");
  });
});

describe("ControlPlaneClient.waitForTerminalRun", () => {
  function serverWithStatuses(statuses: string[], delayMs = 0) {
    let polls = 0;
    const seen: string[] = [];
    const server = createServer(async (_request, response) => {
      polls += 1;
      const status = statuses[Math.min(polls - 1, statuses.length - 1)]!;
      seen.push(status);
      if (delayMs) await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(run(status)));
    });
    return { server, seen: () => seen };
  }

  test("polls until the Run is terminal and returns it", async () => {
    const { server, seen } = serverWithStatuses(["running", "running", "cancelled"]);
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    try {
      const client = new ControlPlaneClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: "t" });
      const terminal = await client.waitForTerminalRun("session-1", "run-1", { timeoutMs: 2_000, intervalMs: 5 });
      assert.equal(terminal.status, "cancelled");
      assert.deepEqual(seen(), ["running", "running", "cancelled"]);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  test("rejects when the deadline passes while the Run is still active", async () => {
    const { server } = serverWithStatuses(["running"]);
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    try {
      const client = new ControlPlaneClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: "t" });
      await assert.rejects(
        client.waitForTerminalRun("session-1", "run-1", { timeoutMs: 30, intervalMs: 10 }),
        /did not reach a terminal state within 30ms \(last status: running\)/,
      );
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  test("an aborted signal ends the wait early", async () => {
    const { server } = serverWithStatuses(["running"], 200);
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    try {
      const client = new ControlPlaneClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: "t" });
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 20);
      await assert.rejects(
        client.waitForTerminalRun("session-1", "run-1", { timeoutMs: 5_000, intervalMs: 50, signal: controller.signal }),
        /aborted/,
      );
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  test("a Run that is already terminal is returned on the first read", async () => {
    const { server, seen } = serverWithStatuses(["completed"]);
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    try {
      const client = new ControlPlaneClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: "t" });
      const terminal = await client.waitForTerminalRun("session-1", "run-1", { timeoutMs: 2_000 });
      assert.equal(terminal.status, "completed");
      assert.deepEqual(seen(), ["completed"]);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});

describe("ControlPlaneClient.cancelRun", () => {
  test("a POST /cancel that never answers is abandoned at the request deadline", async () => {
    // The handler never responds: without a request-level deadline the CLI
    // would wait here for as long as the server keeps the socket open, with
    // the `--serve` child API still running.
    const server = createServer(() => undefined);
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    try {
      const client = new ControlPlaneClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: "t" });
      const started = Date.now();
      const outcome = await confirmCancellation(client, "session-1", "run-1", { timeoutMs: 50 });
      assert.equal(outcome.confirmed, false);
      assert.equal(outcome.finalStatus, null);
      assert.ok(Date.now() - started < 2_000, `returned after ${Date.now() - started}ms`);
      // `confirmCancellation` forwards its own budget as the cancel deadline.
      await assert.rejects(client.cancelRun("session-1", "run-1", { requestTimeoutMs: 20 }), /timeout|aborted/i);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});

describe("ControlPlaneClient.health", () => {
  /** A server that accepts the connection but never answers `/api/health`. */
  async function heldHealth() {
    const server = createServer(() => undefined);
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const client = new ControlPlaneClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: "t" });
    const close = async () => {
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    };
    return { client, close };
  }

  test("a held /api/health is given up at the timeout instead of blocking the CLI", async () => {
    const { client, close } = await heldHealth();
    try {
      const started = Date.now();
      assert.equal(await client.health({ timeoutMs: 50 }), false);
      assert.ok(Date.now() - started < 2_000, `returned after ${Date.now() - started}ms`);
    } finally {
      await close();
    }
  });

  test("a signal ends a held probe at once, long before its timeout", async () => {
    const { client, close } = await heldHealth();
    try {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 20);
      const started = Date.now();
      assert.equal(await client.health({ signal: controller.signal, timeoutMs: 60_000 }), false);
      assert.ok(Date.now() - started < 2_000, `the probe waited ${Date.now() - started}ms for a signal that arrived after 20ms`);
    } finally {
      await close();
    }
  });

  test("a healthy API is still reported true, and a non-ok status false", async () => {
    let status = 200;
    const server = createServer((_request, response) => { response.writeHead(status).end(); });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    try {
      const client = new ControlPlaneClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: "t" });
      assert.equal(await client.health(), true);
      status = 503;
      assert.equal(await client.health(), false);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});
