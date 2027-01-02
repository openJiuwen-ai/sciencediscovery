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
 * The NPU scoring chain through the real sidecar and a real Ascend device.
 *
 * An `npu_job` scorecard is not measured locally: the sidecar posts the fixed
 * program and the candidate as one signed execution, and the runner on the
 * NPU hosts it. This case stands in for the runner's HTTP surface but not for
 * its device — the submitted program is executed with the layer's
 * `SCIENCE_AGENT_NPU_PYTHON`, which carries MindSpore for Ascend. The score in
 * the event log is therefore the one the device computed.
 *
 * This file is not selected by any CI plan: every tagged profile requires
 * `npu: none`, and the opt-in NPU layer runs a fixed script list, not the
 * tagged plan. It is run by hand (`pnpm ci:run --npu required`) on an NPU
 * host; until the NPU layer selects the tagged plan it provides no automated
 * gate.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";

const { after, test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "arch:amd64", "model:mock", "npu:required"],
});

import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type { EvolveEventRecord, EvolveGoal, EvolveRun } from "@sciencediscovery/schema";

import { RunTokenRegistry } from "./llm-proxy.js";
import { EvolveOrchestrator } from "./orchestrator.js";
import { EvolveSidecarClient } from "./sidecar.js";
import { EvolutionStore } from "./store.js";

const run = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const cleanups: Array<() => unknown> = [];
after(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

function digest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function until<T>(read: () => Promise<T | undefined> | T | undefined, label: string, timeout = 180_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() >= end) throw new Error(`timed out waiting for ${label}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}

async function startSidecar(dataDir: string): Promise<string> {
  const override = process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON?.trim();
  const args = ["-m", "uvicorn", "sciencediscovery_evolve.server:app", "--host", "127.0.0.1", "--port", "0"];
  const [command, argv] = override
    ? [override, args]
    : ["uv", ["run", "--frozen", "--project", "services/evolve", "--extra", "test", "--extra", "candidates", "python", ...args]];
  const child: ChildProcess = spawn(command, argv, {
    cwd: repoRoot,
    env: { ...process.env, PYTHONPATH: resolve(repoRoot, "services/evolve/src"), SCIENCE_AGENT_DATA_DIR: dataDir, SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN: "st-internal" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  cleanups.push(() => new Promise<void>((closed) => {
    if (child.exitCode !== null) { closed(); return; }
    child.once("close", () => closed());
    child.kill("SIGTERM");
  }));
  let log = "";
  let url = "";
  const read = (chunk: Buffer) => {
    log = (log + chunk.toString("utf8")).slice(-20_000);
    url ||= /Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/.exec(log)?.[1] ?? "";
  };
  child.stdout?.on("data", read);
  child.stderr?.on("data", read);
  return until(() => {
    if (child.exitCode !== null) throw new Error(`the evolve sidecar exited before it was ready: ${log.slice(-4000)}`);
    return url || undefined;
  }, "the evolve sidecar");
}

/** The device program the sidecar submits with every candidate.
 *
 *  It reads the candidate bound by the sidecar, runs one real Ascend tensor
 *  operation, and prints the artifact the runner contract expects. */
const FIXED_PROGRAM = [
  "import json",
  "import mindspore as ms",
  "ms.set_context(device_target='Ascend')",
  "gain = float(_EVOLVE_CANDIDATE['gain'])",
  "value = (ms.Tensor([1.0], ms.float32) + ms.Tensor([gain], ms.float32)).asnumpy().tolist()[0]",
  "print(json.dumps({'device': 'npu', 'score': float(value)}))",
  "",
].join("\n");

/** The runner and model surface the sidecar reaches through the control plane.
 *
 *  `/internal/evolve-runner/...` is where `RunnerNpuClient` posts and polls;
 *  `/internal/evolve-llm/...` is the mutator. The execution's `code` is run with
 *  the NPU interpreter, so the number the search records came off the device
 *  rather than from a fixture. */
async function startRunner(): Promise<{ close: () => Promise<void>; url: string }> {
  const npuPython = process.env.SCIENCE_AGENT_NPU_PYTHON?.trim();
  assert.ok(npuPython, "the st-npu layer provides SCIENCE_AGENT_NPU_PYTHON");
  const executions = new Map<string, string>();
  const server: Server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname.endsWith("/v1/chat/completions")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        choices: [{ message: { content: '{"gain": 0.5}' } }],
        usage: { completion_tokens: 4, prompt_tokens: 10, total_tokens: 14 },
      }));
      return;
    }
    if (request.method === "POST" && url.pathname.endsWith("/shell-executions")) {
      const body = JSON.parse(raw || "{}") as { code?: string; executionId?: string };
      assert.equal(typeof body.code, "string");
      assert.equal(typeof body.executionId, "string");
      executions.set(body.executionId!, body.code!);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ state: "queued" }));
      return;
    }
    const execution = /\/shell-executions\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && execution) {
      const code = executions.get(decodeURIComponent(execution[1]!));
      if (code === undefined) {
        response.writeHead(404).end("{}");
        return;
      }
      const completed = await run(npuPython, ["-c", code], { env: process.env, timeout: 120_000 });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ result: { stdout: completed.stdout }, state: "completed" }));
      return;
    }
    response.writeHead(404).end("{}");
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    close: () => new Promise<void>((closed) => { server.closeAllConnections(); server.close(() => closed()); }),
    url: `http://127.0.0.1:${port}`,
  };
}

test("an NPU search executes its candidate on Ascend and records the device score", { timeout: 300_000 }, async () => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "evolve-st-npu-"));
  const sidecar = await startSidecar(dataDir);
  const runner = await startRunner();
  cleanups.push(runner.close, () => rm(dataDir, { force: true, recursive: true }));
  const baseline = '{"gain":0}';
  const baselineHash = digest(baseline);
  const scriptHash = digest(FIXED_PROGRAM);

  const store = new EvolutionStore(dataDir);
  await store.initialize();
  const orchestrator = new EvolveOrchestrator(
    store,
    new EvolveSidecarClient({ connection: async () => ({ internalToken: "st-internal", url: sidecar }), internalToken: "st-internal", url: sidecar }),
    null,
    async () => ({ available: true, backend: "direct", bwrapPath: "", disableUserns: false, procMode: "proc" }),
    new RunTokenRegistry(),
    {
      apiOrigin: runner.url,
      cas: { read: async (hash) => Buffer.from(hash === scriptHash ? FIXED_PROGRAM : baseline) },
    },
  );
  const goal = {
    algorithm: "puct",
    baselineProgramCas: `sha256:${baselineHash}`,
    budget: {
      candidateTimeoutSeconds: 180, expansions: 2, maxCostCents: 100,
      maxSeconds: 180, maxTokens: 100_000, maxTokensPerCall: 4_000, workers: 1,
    },
    engine: "puct",
    frozen: [],
    modelId: "model-writer",
    scorecard: {
      aggregate: "weighted_sum", confirmedAt: "2026-08-19T00:00:00.000Z", confirmedBy: "st",
      constraints: [], direction: { editable: ["gain"] }, hash: "sha256:npu-card", solvedThreshold: 0.8,
      criteria: [{
        direction: "maximize", id: "score", name: "score", normalize: { kind: "identity" }, weight: 1,
        measure: { kind: "npu_job", scriptCas: `sha256:${scriptHash}`, timeoutSeconds: 180 },
      }],
    },
    statement: "Maximise the NPU tensor sum",
  } as unknown as EvolveGoal;

  const started: EvolveRun = await orchestrator.start({ goal, sessionId: "st-npu" });
  const settled = await until(async () => {
    const current = await store.readRun(started.id);
    return current && !["pending", "running"].includes(current.status) ? current : undefined;
  }, "the NPU search to settle");
  assert.equal(settled.status, "succeeded", JSON.stringify(settled.error ?? settled));

  const records: EvolveEventRecord[] = await store.readEvents(started.id);
  const evaluated = records
    .map((record) => record.event as { gateScore?: number; reward?: number; type?: string })
    .filter((event) => event.type === "evaluated" && typeof event.gateScore === "number");
  assert.ok(evaluated.length > 0, "the search recorded a measured candidate");
  // The fixed program adds the candidate's gain to 1.0 on the device, so 1.5
  // is the artifact the NPU produced. A locally fabricated score would not
  // carry this value, and the expanded node carries the same measurement.
  assert.ok(evaluated.some((event) => event.gateScore === 1.5), "the device score reached the event log");
  const expanded = records
    .map((record) => record.event as { score?: number; type?: string })
    .filter((event) => event.type === "expanded");
  assert.ok(expanded.some((event) => event.score === 1.5), "the expanded candidate carries the device score");
});
