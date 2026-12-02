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
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

import { adapterServiceDefinition, jiuwenswarmPaths, jiuwenswarmServiceDefinition, resolvePortReadyTimeoutMs, waitForGateway } from "./jiuwenswarm.js";
import type { PythonRunResult } from "./jiuwenswarm.js";
import type { PayloadManifest } from "./payload-manifest.js";

const baseManifest: PayloadManifest = {
  app: { apiEntry: "app/services/api/dist/server.js", root: "app", runnerEntry: "app/services/runner/dist/server.js", webDir: "app/apps/desktop/dist" },
  architecture: "x86_64",
  formatVersion: 2,
  node: { path: "node/bin/node", version: "v22.19.0" },
  product: "sciencediscovery",
  python: { path: "python/bin/python3", sitePackages: "python/lib/python3.12/site-packages", version: "3.12.13" },
  runtimeArchitecture: "x64",
  version: "0.0.0",
};

const withJiuwenswarm: PayloadManifest = {
  ...baseManifest,
  jiuwenswarm: { adapterSitePackages: "adapter/site-packages", sitePackages: "jiuwenswarm/site-packages", tag: "workswarm0.2.6" },
};

describe("jiuwenswarmPaths", () => {
  test("refuses a payload that was not built with JiuwenSwarm embedded", () => {
    assert.throws(
      () => jiuwenswarmPaths({
        manifest: baseManifest, payloadRoot: "/cache/payload/abc", dataDir: "/data",
        baseEnv: {}, pythonBinary: "/cache/payload/abc/python/bin/python3", log: () => {},
      }),
      /not built with JiuwenSwarm embedded/,
    );
  });

  test("resolves site-packages under the payload and HOME/data under the data dir, never the real $HOME", () => {
    const paths = jiuwenswarmPaths({
      manifest: withJiuwenswarm, payloadRoot: "/cache/payload/abc", dataDir: "/data",
      baseEnv: { HOME: "/root" }, pythonBinary: "/cache/payload/abc/python/bin/python3", log: () => {},
    });
    assert.equal(paths.sitePackages, "/cache/payload/abc/jiuwenswarm/site-packages");
    assert.equal(paths.adapterSitePackages, "/cache/payload/abc/adapter/site-packages");
    assert.equal(paths.home, "/data/jiuwenswarm-home");
    assert.equal(paths.dataDir, "/data/jiuwenswarm-data");
    assert.equal(paths.instanceWorkspace, "/data/jiuwenswarm-home/.jiuwenswarm-instances/sciencediscovery");
  });
});

describe("jiuwenswarmServiceDefinition", () => {
  test("runs the bundled interpreter with PYTHONPATH set to the embedded site-packages, never a console-script wrapper", () => {
    const paths = jiuwenswarmPaths({
      manifest: withJiuwenswarm, payloadRoot: "/cache/payload/abc", dataDir: "/data",
      baseEnv: {}, pythonBinary: "/cache/payload/abc/python/bin/python3", log: () => {},
    });
    const service = jiuwenswarmServiceDefinition(paths, {
      JIUWENSWARM_HOME: "/standalone", JIUWENSWARM_CONFIG: "/standalone/config.yaml",
      JIUWENSWARM_DATA_DIR: "/standalone/data", OPENAI_API_KEY: "standalone-secret", PATH: "/usr/bin",
    });
    assert.equal(service.command, "/cache/payload/abc/python/bin/python3");
    assert.ok(service.args[0] === "-c" && service.args[1]?.includes("jiuwenswarm.start_services"));
    assert.equal(
      service.env.PYTHONPATH,
      "/cache/payload/abc/adapter/site-packages/sciencediscovery_adapter:/cache/payload/abc/jiuwenswarm/site-packages",
    );
    assert.equal(service.env.SCIENCE_AGENT_JIUWENSWARM_BOOTSTRAP, "1");
    assert.equal(service.env.HOME, "/data/jiuwenswarm-home");
    assert.equal(service.env.JIUWENSWARM_HOME, "/data/jiuwenswarm-home");
    assert.equal(service.env.JIUWENSWARM_CONFIG, undefined);
    assert.equal(service.env.OPENAI_API_KEY, undefined);
    assert.equal(service.env.PATH, "/usr/bin");
    assert.equal(service.env.JIUWENSWARM_DATA_DIR, "/data/jiuwenswarm-data");
    assert.equal(service.healthUrl, undefined, "its ports are not known until it reports them");
  });
});

describe("adapterServiceDefinition", () => {
  test("takes the public port, proxies to the API on the legacy port, and points at JiuwenSwarm's discovered ports", () => {
    const paths = jiuwenswarmPaths({
      manifest: withJiuwenswarm, payloadRoot: "/cache/payload/abc", dataDir: "/data",
      baseEnv: {}, pythonBinary: "/cache/payload/abc/python/bin/python3", log: () => {},
    });
    const service = adapterServiceDefinition(paths, {}, {
      publicPort: 4310, legacyPort: 4410, host: "127.0.0.1", dataDir: "/data",
      endpoints: { gatewayPort: 20001, webPort: 20000 },
      authToken: "generated-access-token",
    });
    assert.deepEqual(service.args, ["-m", "sciencediscovery_adapter.server"]);
    assert.equal(service.env.PYTHONPATH, "/cache/payload/abc/adapter/site-packages");
    assert.equal(service.env.SCIENCE_AGENT_PORT, "4310");
    assert.equal(service.env.SCIENCE_AGENT_LEGACY_PORT, "4410");
    assert.equal(service.env.SCIENCE_AGENT_DATA_DIR, "/data");
    assert.equal(service.env.JIUWENSWARM_GATEWAY_URL, "ws://127.0.0.1:20001/tui");
    assert.equal(service.env.JIUWENSWARM_MGMT_URL, "ws://127.0.0.1:20000/ws");
    assert.equal(service.healthUrl, "http://127.0.0.1:4310/agent/info");
    assert.deepEqual(service.healthHeaders, { authorization: "Bearer generated-access-token" });
  });
});

describe("waitForGateway", () => {
  const paths = jiuwenswarmPaths({
    manifest: withJiuwenswarm, payloadRoot: "/cache/payload/abc", dataDir: "/data",
    baseEnv: {}, pythonBinary: "/cache/payload/abc/python/bin/python3", log: () => {},
  });
  const running = (gateway: number, web: number): PythonRunResult => ({
    code: 0,
    stdout: `Instance:     sciencediscovery\nStatus:       running\nPID:          4242\nPorts:\n  agent_server: 19092\n  gateway: ${gateway}\n  web: ${web}\n`,
    stderr: "",
  });
  const never = (): Promise<void> => Promise.resolve();

  test("returns the discovered ports once both accept a connection", async () => {
    const probed: number[] = [];
    const endpoints = await waitForGateway(paths, {}, () => false, {
      readStatus: async () => running(20001, 20000),
      portAccepts: async (port) => { probed.push(port); return true; },
      delay: never,
    });
    assert.deepEqual(endpoints, { gatewayPort: 20001, webPort: 20000 });
    // Both ports are probed, not just the gateway the status line also names.
    assert.deepEqual([...probed].sort((a, b) => a - b), [20000, 20001]);
  });

  test("keeps waiting while the web channel has not bound its socket yet", async () => {
    // The shape of the real race: `--status` already says running because the
    // pid file is written before JiuwenSwarm waits for its own services, and
    // the web channel binds several startup stages later. A fixed grace
    // period returns here and the adapter's first management call — which is
    // not retried — fails with "Connection refused".
    let webAttempts = 0;
    const endpoints = await waitForGateway(paths, {}, () => false, {
      readStatus: async () => running(20001, 20000),
      portAccepts: async (port) => {
        if (port === 20001) return true;
        webAttempts += 1;
        return webAttempts >= 4;
      },
      delay: never,
    });
    assert.deepEqual(endpoints, { gatewayPort: 20001, webPort: 20000 });
    assert.equal(webAttempts, 4, "the web port was polled until it accepted");
  });

  test("keeps waiting while the gateway has not accepted a connection yet", async () => {
    let gatewayAttempts = 0;
    const endpoints = await waitForGateway(paths, {}, () => false, {
      readStatus: async () => running(20001, 20000),
      portAccepts: async (port) => {
        if (port === 20000) return true;
        gatewayAttempts += 1;
        return gatewayAttempts >= 3;
      },
      delay: never,
    });
    assert.deepEqual(endpoints, { gatewayPort: 20001, webPort: 20000 });
    assert.equal(gatewayAttempts, 3);
  });

  test("names both ports and which one stayed closed when neither comes up in time", async () => {
    await assert.rejects(
      waitForGateway(paths, {}, () => false, {
        readStatus: async () => running(20001, 20000),
        portAccepts: async (port) => port === 20001,
        delay: never,
        portReadyTimeoutMs: 0,
      }),
      (error: Error) => {
        assert.match(error.message, /did not accept connections within 0ms/);
        assert.match(error.message, /gateway 20001: open/);
        assert.match(error.message, /web 20000: closed/);
        return true;
      },
    );
  });

  test("stops waiting when JiuwenSwarm exits while its ports are still closed", async () => {
    let settled = false;
    await assert.rejects(
      waitForGateway(paths, {}, () => { const was = settled; settled = true; return was; }, {
        readStatus: async () => running(20001, 20000),
        portAccepts: async () => false,
        delay: never,
      }),
      /exited before its ports came up/,
    );
  });

  test("still polls the status until the instance reports running", async () => {
    let statusCalls = 0;
    const endpoints = await waitForGateway(paths, {}, () => false, {
      readStatus: async () => {
        statusCalls += 1;
        return statusCalls < 3 ? { code: 0, stdout: "Status:       stopped\n", stderr: "" } : running(20001, 20000);
      },
      portAccepts: async () => true,
      delay: never,
    });
    assert.deepEqual(endpoints, { gatewayPort: 20001, webPort: 20000 });
    assert.equal(statusCalls, 3);
  });

  test("refuses to wait on an instance that exited before it ever reported running", async () => {
    await assert.rejects(
      waitForGateway(paths, {}, () => true, { readStatus: async () => running(20001, 20000), delay: never }),
      /exited before its gateway came up/,
    );
  });
});

describe("resolvePortReadyTimeoutMs", () => {
  // The port wait must not be shorter than the status poll above it (90 x 2s
  // = 180s). The pid file is written when JiuwenSwarm forks its children,
  // BEFORE it waits for its own services, so this window covers everything
  // between the fork and the web channel's bind — a shorter bound turns a
  // slow-but-working first launch into a hard failure that the fixed delay it
  // replaced never produced.
  test("defaults to the status budget, not a shorter number", () => {
    assert.equal(resolvePortReadyTimeoutMs({}), 180_000);
  });

  test("honours an override so a loaded self-hosted runner can raise it", () => {
    assert.equal(
      resolvePortReadyTimeoutMs({ SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS: "600" }),
      600_000,
    );
  });

  // The shell path's port_budget_seconds (scripts/jiuwenswarm.sh) is pinned to
  // the same table in scripts/jiuwenswarm.test.mjs. If the two ever disagree,
  // one environment value works on one start path and hard-fails on the other
  // — which is exactly what these cases exist to prevent.
  //
  // Surrounding whitespace is accepted on both paths: `X= 180` in a .env or a
  // CI variable is a value a person wrote, not a typo to reject.
  //
  // One static declaration per case, not a loop: audit-node.mjs only accepts a
  // literal test name, so a name built from JSON.stringify(value) is refused as
  // dynamic registration and the whole collection step fails before a single
  // test runs. The loop over a literal array is allowed; a computed name inside
  // it is not.
  test("reads a plain value", () => {
    assert.equal(resolvePortReadyTimeoutMs({ SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS: "180" }), 180_000);
  });
  test("reads a value with a leading space", () => {
    assert.equal(resolvePortReadyTimeoutMs({ SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS: " 180" }), 180_000);
  });
  test("reads a value with a trailing space", () => {
    assert.equal(resolvePortReadyTimeoutMs({ SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS: "180 " }), 180_000);
  });
  test("reads a value padded with tabs", () => {
    assert.equal(resolvePortReadyTimeoutMs({ SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS: "\t180\t" }), 180_000);
  });
  test("reads a zero-padded value as decimal, not octal", () => {
    assert.equal(resolvePortReadyTimeoutMs({ SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS: "0180" }), 180_000);
  });

  // Blank falls back to the default rather than failing.
  test("falls back to the default for an empty value", () => {
    assert.equal(resolvePortReadyTimeoutMs({ SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS: "" }), 180_000);
  });
  test("falls back to the default for a whitespace-only value", () => {
    assert.equal(resolvePortReadyTimeoutMs({ SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS: "   " }), 180_000);
  });

  // Same shape as evolveStartupTimeoutMs: a typo must fail loudly rather than
  // silently fall back to a bound the operator did not ask for.
  //
  // The non-decimal forms are here because Number() used to accept them and the
  // shell cannot: "1e9" would have been a 31-year budget on this path and a
  // hard failure on the shell path. Both now refuse them, and the message says
  // "positive whole seconds", which is what the grammar actually is.
  //
  // The loop over a literal array is allowed by the audit; only the name has to
  // stay a plain template literal over the bound variable.
  for (const value of ["0", "000", "-1", "0.5", "180.5", "1e9", "0x10", "invalid", "Infinity", "1 80", "9007199254740991"]) {
    test(`rejects ${value}`, () => {
      assert.throws(
        () => resolvePortReadyTimeoutMs({ SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS: value }),
        /JIUWENSWARM_PORT_TIMEOUT_SECONDS/,
      );
    });
  }

  // Capped where seconds x 1000 stops being a safe integer — the same bound the
  // shell path applies.
  test("accepts the largest whole-second budget whose millisecond form is safe", () => {
    assert.equal(
      resolvePortReadyTimeoutMs({ SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS: "9007199254740" }),
      9_007_199_254_740_000,
    );
    assert.throws(
      () => resolvePortReadyTimeoutMs({ SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS: "9007199254741" }),
      /JIUWENSWARM_PORT_TIMEOUT_SECONDS/,
    );
  });

  test("rejects with the message the shell path uses", () => {
    assert.throws(
      () => resolvePortReadyTimeoutMs({ SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS: "1e9" }),
      (error: unknown) => error instanceof Error
        && error.message === "SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS must be positive whole seconds",
    );
  });
});
