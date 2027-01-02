// Port-epoch decisions. Pure functions only.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  epochFromEnv, firstFreeEpoch, healthUrlForPorts, MAX_PORT_EPOCH,
  portsForEpoch, probeHealthyEpoch, stackEnvForPorts, uiUrlForPorts,
} from "../src/ports.ts";

test("epoch 0 is the stack default contract", () => {
  const p = portsForEpoch(0);
  assert.equal(p.publicPort, 4310);
  assert.equal(p.runnerPort, 4311);
  assert.equal(p.legacyPort, 4410);
  assert.equal(p.memoryGraphPort, 17674);
  assert.equal(p.evolvePort, 4313);
  assert.deepEqual(stackEnvForPorts(p), {}); // nothing overridden at epoch 0
  assert.equal(uiUrlForPorts(p), "http://127.0.0.1:4310");
  assert.equal(healthUrlForPorts(p), "http://127.0.0.1:4410/api/health");
});

test("direct executors use the public API port across epochs", async () => {
  assert.equal(healthUrlForPorts(portsForEpoch(3), false), "http://127.0.0.1:4313/api/health");
  const fetchImpl = (async (url: string | URL) => ({
    ok: String(url) === "http://127.0.0.1:4313/api/health",
  })) as typeof fetch;
  assert.equal(await probeHealthyEpoch(fetchImpl, 5, 100, false), 3);
  assert.equal(await firstFreeEpoch((port) => port !== 4410, 5, false), 0);
});

test("epoch N shifts all three ports together", () => {
  const p = portsForEpoch(3);
  assert.equal(p.publicPort, 4313);
  assert.equal(p.runnerPort, 4314);
  assert.equal(p.legacyPort, 4413);
  assert.equal(stackEnvForPorts(p).SCIENCE_AGENT_PORT, "4313");
  assert.equal(stackEnvForPorts(p).SCIENCE_AGENT_RUNNER_PORT, "4314");
  assert.equal(stackEnvForPorts(p).SCIENCE_AGENT_LEGACY_PORT, "4413");
});

test("epoch N shifts memory-graph and evolve too, URL tracking the port", () => {
  const p = portsForEpoch(1);
  assert.equal(p.memoryGraphPort, 17675);
  assert.equal(p.evolvePort, 4314);
  const env = stackEnvForPorts(p);
  assert.equal(env.SCIENCE_AGENT_MEMORY_GRAPH_PORT, "17675");
  assert.equal(env.SCIENCE_AGENT_MEMORY_GRAPH_URL, "http://127.0.0.1:17675");
  assert.equal(env.SCIENCE_AGENT_EVOLVE_PORT, "4314");
});

test("epoch N shifts the runner URL with the runner port", () => {
  // The API's runner client is URL-driven with a :4311 default; without the
  // shifted URL a non-zero epoch leaves it pointed at whatever epoch 1 put on
  // 4311 (the adapter), so every runner call 404s and run_shell reports
  // RUNNER_UNAVAILABLE while the runner is healthy on its shifted port.
  const p = portsForEpoch(1);
  const env = stackEnvForPorts(p);
  assert.equal(env.SCIENCE_AGENT_RUNNER_PORT, "4312");
  assert.equal(env.SCIENCE_AGENT_RUNNER_URL, "http://127.0.0.1:4312");
  const p3 = portsForEpoch(3);
  const env3 = stackEnvForPorts(p3);
  assert.equal(env3.SCIENCE_AGENT_RUNNER_PORT, "4314");
  assert.equal(env3.SCIENCE_AGENT_RUNNER_URL, "http://127.0.0.1:4314");
});

test("the runner URL follows SCIENCE_AGENT_RUNNER_HOST, not hardcoded loopback", () => {
  // The runner binds SCIENCE_AGENT_RUNNER_HOST (default 127.0.0.1); the
  // exported URL must follow it or a non-loopback bind leaves the API's
  // runner client — and start-stack's readiness probe — on 127.0.0.1 while
  // the runner listens elsewhere.
  const p = portsForEpoch(1);
  assert.equal(
    stackEnvForPorts(p, "0.0.0.0").SCIENCE_AGENT_RUNNER_URL,
    "http://0.0.0.0:4312",
  );
  assert.equal(
    stackEnvForPorts(p, "192.168.1.10").SCIENCE_AGENT_RUNNER_URL,
    "http://192.168.1.10:4312",
  );
  // Whitespace-only host falls back to loopback, matching start-stack's
  // "?? 127.0.0.1" default.
  assert.equal(
    stackEnvForPorts(p, "  ").SCIENCE_AGENT_RUNNER_URL,
    "http://127.0.0.1:4312",
  );
  // Epoch 0 stays the byte-identical default contract regardless of host.
  assert.deepEqual(stackEnvForPorts(portsForEpoch(0), "0.0.0.0"), {});
});

test("epochFromEnv: pinned, garbage and out-of-range", () => {
  assert.equal(epochFromEnv({ SD_SHELL_PORT_EPOCH: "2" }), 2);
  assert.equal(epochFromEnv({ SD_SHELL_PORT_EPOCH: " 5 " }), 5);
  assert.equal(epochFromEnv({}), null);
  assert.equal(epochFromEnv({ SD_SHELL_PORT_EPOCH: "" }), null);
  assert.equal(epochFromEnv({ SD_SHELL_PORT_EPOCH: "abc" }), null);
  assert.equal(epochFromEnv({ SD_SHELL_PORT_EPOCH: "-1" }), null);
  assert.equal(epochFromEnv({ SD_SHELL_PORT_EPOCH: String(MAX_PORT_EPOCH + 1) }), null);
  assert.equal(epochFromEnv({ SD_SHELL_PORT_EPOCH: "1.5" }), null);
});

test("probeHealthyEpoch finds the running epoch", async () => {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL) => {
    calls.push(String(url));
    if (String(url).includes(":4412/")) return { ok: true } as Response;
    throw new Error("ECONNREFUSED");
  }) as typeof fetch;
  const epoch = await probeHealthyEpoch(fetchImpl, 10, 100);
  assert.equal(epoch, 2);
  assert.equal(calls.length, 3); // stopped probing once found
});

test("probeHealthyEpoch returns null when nothing listens", async () => {
  const fetchImpl = (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch;
  assert.equal(await probeHealthyEpoch(fetchImpl, 5, 100), null);
});

test("firstFreeEpoch skips epochs with any occupied port", async () => {
  const occupied = new Set([4310, 4312, 4411]); // epoch0 public, epoch2 public, epoch1 legacy
  const epoch = await firstFreeEpoch((port) => !occupied.has(port), 10);
  assert.equal(epoch, 3);
});

test("a busy memory-graph port pushes the epoch even when 4310-family is free (field case)", async () => {
  // An old instance's memory-graph held 17674 while every epoch
  // port was free — the stack died on bind. The epoch decision must see it.
  const occupied = new Set([17674]);
  const epoch = await firstFreeEpoch((port) => !occupied.has(port), 10);
  assert.equal(epoch, 1);
});

test("firstFreeEpoch returns null when every epoch is blocked", async () => {
  const epoch = await firstFreeEpoch(() => false, 4);
  assert.equal(epoch, null);
});
