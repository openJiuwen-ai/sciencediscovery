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
const { after, before, describe, test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";


import { Supervisor, type ServiceDefinition } from "./supervisor.js";

/** A Node script that serves /health and stays up until it is signalled. */
const HEALTHY_SERVICE = `
const { createServer } = require("node:http");
const server = createServer((request, response) => {
  response.writeHead(request.url === "/health" ? 200 : 404).end("ok");
});
server.listen(Number(process.env.PORT), "127.0.0.1");
process.on("SIGTERM", () => { server.close(); process.exit(0); });
`;

const IMMEDIATE_EXIT = 'process.exit(3);\n';
const DELAYED_EXIT = 'setTimeout(() => { process.exit(3); }, 250);\n';
const IGNORES_SIGTERM = `
process.on("SIGTERM", () => {});
const { createServer } = require("node:http");
const server = createServer((request, response) => response.writeHead(200).end("ok"));
server.listen(Number(process.env.PORT), "127.0.0.1");
setInterval(() => {}, 1000);
`;

const AUTHED_SERVICE = `
const { createServer } = require("node:http");
const server = createServer((request, response) => {
  response.writeHead(request.url === "/health" && request.headers.authorization === "Bearer health-token" ? 200 : 401).end("ok");
});
server.listen(Number(process.env.PORT), "127.0.0.1");
process.on("SIGTERM", () => { server.close(); process.exit(0); });
`;

/** Reserve distinct, currently free 127.0.0.1 ports by holding listen(0) sockets together. */
async function reserveFreePorts(count: number): Promise<number[]> {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const open: Server[] = [];
    try {
      const outcomes = await Promise.allSettled(
        Array.from({ length: count }, () =>
          new Promise<Server>((resolve, reject) => {
            const server = createNetServer();
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
              server.off("error", reject);
              resolve(server);
            });
          }),
        ),
      );
      let rejected = false;
      let failure: unknown;
      for (const outcome of outcomes) {
        if (outcome.status === "fulfilled") {
          open.push(outcome.value);
        } else {
          rejected = true;
          failure = outcome.reason;
        }
      }
      if (rejected || open.length !== count) {
        if (attempt === maxAttempts) {
          throw failure instanceof Error ? failure : new Error("could not reserve free loopback ports");
        }
        continue;
      }
      const ports = open.map((server) => (server.address() as AddressInfo).port);
      if (new Set(ports).size === count) return ports;
    } finally {
      await Promise.all(open.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    }
  }
  throw new Error("could not reserve distinct free loopback ports");
}

/** Prove a reserved loopback port is still free by binding and releasing a probe socket. */
async function assertFreeLoopbackPort(port: number): Promise<void> {
  const probe = createNetServer();
  try {
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(port, "127.0.0.1", () => {
        probe.off("error", reject);
        resolve();
      });
    });
  } finally {
    if (probe.listening) await new Promise<void>((resolve) => probe.close(() => resolve()));
  }
}

describe("service supervision", () => {
  let workspace = "";

  before(async () => {
    workspace = await mkdtemp(join(tmpdir(), "sciencediscovery-supervisor-"));
    await writeFile(join(workspace, "healthy.cjs"), HEALTHY_SERVICE);
    await writeFile(join(workspace, "exits.cjs"), IMMEDIATE_EXIT);
    await writeFile(join(workspace, "delayed-exit.cjs"), DELAYED_EXIT);
    await writeFile(join(workspace, "stubborn.cjs"), IGNORES_SIGTERM);
    await writeFile(join(workspace, "authed.cjs"), AUTHED_SERVICE);
  });

  after(async () => {
    await rm(workspace, { force: true, recursive: true });
  });

  const service = (name: string, script: string, port?: number): ServiceDefinition => ({
    args: [join(workspace, script)],
    command: process.execPath,
    cwd: workspace,
    env: { ...process.env, PORT: String(port ?? 0) },
    name,
    ...(port ? { healthUrl: `http://127.0.0.1:${port}/health` } : {}),
  });

  test("starts services in order and gates each on health", async () => {
    const [firstPort, secondPort] = await reserveFreePorts(2);
    const started: string[] = [];
    const supervisor = new Supervisor({
      healthAttempts: 100,
      healthIntervalMs: 50,
      log: (message) => started.push(message),
    });
    try {
      await supervisor.start([
        service("first", "healthy.cjs", firstPort),
        service("second", "healthy.cjs", secondPort),
      ]);
      // Both endpoints answer only because start() waited for each in turn.
      for (const port of [firstPort, secondPort]) {
        assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).ok, true);
      }
      assert.deepEqual(started, ["Starting first...", "Starting second..."]);
    } finally {
      await supervisor.stop();
    }
  });

  test("forwards health headers to the readiness probe", async () => {
    const [port] = await reserveFreePorts(1);
    const supervisor = new Supervisor({ healthAttempts: 100, healthIntervalMs: 50, log: () => {} });
    try {
      const definition = service("authed", "authed.cjs", port);
      await supervisor.start([{ ...definition, healthHeaders: { authorization: "Bearer health-token" } }]);
      assert.equal((await fetch(`http://127.0.0.1:${port}/health`, { headers: { authorization: "Bearer health-token" } })).ok, true);
      assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 401);
    } finally {
      await supervisor.stop();
    }
  });

  test("reports which service died before it became healthy", async () => {
    const [port] = await reserveFreePorts(1);
    const supervisor = new Supervisor({ healthAttempts: 50, healthIntervalMs: 50, log: () => {} });
    try {
      await assert.rejects(
        supervisor.start([service("doomed", "exits.cjs", port)]),
        /doomed exited before becoming healthy \(status 3\)/,
      );
    } finally {
      await supervisor.stop();
    }
  });

  test("does not probe a healthy listener on the legacy PID-derived doomed port", async () => {
    const legacyPort = 24_000 + (process.pid % 1_000) * 10 + 3;
    let legacyProbeCount = 0;
    const legacyHealth = createHttpServer((request, response) => {
      legacyProbeCount += 1;
      response.writeHead(request.url === "/health" ? 200 : 404).end("ok");
    });
    let ownedLegacyListener: Server | undefined;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException) => {
        legacyHealth.off("listening", onListening);
        if (error.code !== "EADDRINUSE") {
          reject(error);
          return;
        }
        fetch(`http://127.0.0.1:${legacyPort}/health`, { signal: AbortSignal.timeout(2_000) })
          .then(async (response) => {
            if (response.status !== 200) {
              reject(new Error(`legacy port ${legacyPort} is occupied but /health answered ${response.status}`));
              return;
            }
            await response.text();
            resolve();
          })
          .catch((fetchError: unknown) => {
            reject(new Error(`legacy port ${legacyPort} is occupied but /health could not be verified: ${String(fetchError)}`));
          });
      };
      const onListening = () => {
        legacyHealth.off("error", onError);
        ownedLegacyListener = legacyHealth;
        resolve();
      };
      legacyHealth.once("error", onError);
      legacyHealth.once("listening", onListening);
      legacyHealth.listen(legacyPort, "127.0.0.1");
    });
    try {
      // Verify the decoy is actually healthy, then reset the counter so only
      // probes made after this point are attributed to the supervisor.
      const decoyHealth = await fetch(`http://127.0.0.1:${legacyPort}/health`, { signal: AbortSignal.timeout(2_000) });
      assert.equal(decoyHealth.status, 200);
      await decoyHealth.text();
      legacyProbeCount = 0;

      const [port] = await reserveFreePorts(1);
      assert.ok(port !== undefined, "expected one reserved free port");
      assert.notEqual(port, legacyPort, "fresh port must differ from the occupied legacy port");
      await assertFreeLoopbackPort(port);

      const supervisor = new Supervisor({ healthAttempts: 50, healthIntervalMs: 20, log: () => {} });
      try {
        // The legacy listener is a decoy that must never be probed; the delayed
        // exit gives any stray probe time to make the doomed service look healthy.
        await assert.rejects(
          supervisor.start([service("doomed", "delayed-exit.cjs", port)]),
          /doomed exited before becoming healthy \(status 3\)/,
        );
        assert.equal(legacyProbeCount, 0, "Supervisor probed the legacy PID-derived port");
      } finally {
        await supervisor.stop();
      }
    } finally {
      const listener = ownedLegacyListener;
      if (listener) await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  });

  test("gives up on an endpoint that never answers", async () => {
    const [servicePort, probePort] = await reserveFreePorts(2);
    const supervisor = new Supervisor({ healthAttempts: 3, healthIntervalMs: 20, log: () => {} });
    try {
      const definition = service("silent", "healthy.cjs", servicePort);
      // Point the health probe at a reserved port nothing listens on.
      await assert.rejects(
        supervisor.start([{ ...definition, healthUrl: `http://127.0.0.1:${probePort}/health` }]),
        /silent did not become healthy/,
      );
    } finally {
      await supervisor.stop();
    }
  });

  test("waitForFirstExit names the service that stopped", async () => {
    const [port] = await reserveFreePorts(1);
    const supervisor = new Supervisor({ healthAttempts: 100, healthIntervalMs: 50, log: () => {} });
    try {
      await supervisor.start([service("stopper", "healthy.cjs", port)]);
      const stopped = supervisor.waitForFirstExit();
      await fetch(`http://127.0.0.1:${port}/health`);
      process.kill(0, 0); // no-op sanity check that signalling works in this env
      await supervisor.stop();
      const first = await stopped;
      assert.equal(first.name, "stopper");
    } finally {
      await supervisor.stop();
    }
  });

  test("escalates to SIGKILL when a service ignores SIGTERM", async () => {
    const [port] = await reserveFreePorts(1);
    const messages: string[] = [];
    const supervisor = new Supervisor({
      healthAttempts: 100,
      healthIntervalMs: 50,
      log: (message) => messages.push(message),
      shutdownGraceMs: 300,
    });
    await supervisor.start([service("stubborn", "stubborn.cjs", port)]);
    await supervisor.stop();
    assert.match(messages.join("\n"), /stubborn ignored SIGTERM; sending SIGKILL/);
  });

  test("stop is idempotent", async () => {
    const [port] = await reserveFreePorts(1);
    const supervisor = new Supervisor({ healthAttempts: 100, healthIntervalMs: 50, log: () => {} });
    await supervisor.start([service("once", "healthy.cjs", port)]);
    await supervisor.stop();
    await supervisor.stop();
  });
});
