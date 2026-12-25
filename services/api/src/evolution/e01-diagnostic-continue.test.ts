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
 * Explicit diagnostic continue executes n3 in the Python module.
 *
 * A and B stay at zero calls. The stored bytes are the process output.
 * Retry, a later item, and import do not run n3 again. A missing interpreter
 * fails the continue instead of counting the item in process.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test, before, after } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import type { EvolveEventRecord, EvolveGoal } from "@sciencediscovery/schema";

import { EvolveOrchestrator } from "./orchestrator.js";
import { hashRoundArtifact, roundArtifactPath, stubRoundItem } from "./round-artifact.js";
import { readCommittedRoundManifest } from "./round-manifest.js";
import { exportRoundHandover, restoreRoundHandover } from "./round-package.js";
import { publishComputeRound } from "./round-publish.js";
import { childCommitId, type ContinueItemSpec } from "./round-continue.js";
import { nextContinueItems } from "./routes.js";
import { EvolutionStore } from "./store.js";

const previousDiagnostic = process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC;
const previousLog = process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_LOG;
const previousPython = process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON;

before(() => {
  process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = "1";
});

after(() => {
  restore("SCIENCEDISCOVERY_STUB_DIAGNOSTIC", previousDiagnostic);
  restore("SCIENCEDISCOVERY_STUB_DIAGNOSTIC_LOG", previousLog);
  restore("SCIENCEDISCOVERY_EVOLVE_PYTHON", previousPython);
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function goal(): EvolveGoal {
  return {
    algorithm: "puct",
    baselineProgramCas: "sha256:baseline",
    budget: {
      candidateTimeoutSeconds: 60, expansions: 2, maxCostCents: 500, maxSeconds: 1800,
      maxTokens: 200_000, maxTokensPerCall: 16_000, workers: 1,
    },
    engine: "stub",
    frozen: ["score.py"],
    modelId: "model-1",
    scorecard: {
      aggregate: "weighted_sum",
      confirmedAt: "2026-08-19T00:00:00.000Z",
      confirmedBy: "tester",
      constraints: [],
      criteria: [],
      derivedFrom: { draftRunId: "draft-1", statement: "Push the accuracy up" },
      hash: "sha256:card",
      schemaVersion: 1,
      solvedThreshold: 0.999,
    },
    schemaVersion: 2,
    statement: "Push the accuracy up",
    target: { entrypoint: "classify.py", kind: "program", programId: "p1" },
  };
}

function asSpecs(items: Array<{
  itemId: string;
  inputDigest: string;
  programVersion: string;
  modelVersion: string;
  configDigest: string;
  randomness: string;
  dependsOn: string[];
}>): ContinueItemSpec[] {
  return items.map((item) => ({ ...item, dependsOn: [...item.dependsOn] }));
}

async function publishedRound(store: EvolutionStore): Promise<{ runId: string; sessionId: string }> {
  const run = await store.createRun({ goal: goal(), projectId: "project-1", sessionId: "session-1" });
  const items = ["A", "B"].map((itemId) => {
    const content = `${itemId}:first`;
    return { ...stubRoundItem(run.id, itemId), content, sha256: hashRoundArtifact(content) };
  });
  const record: EvolveEventRecord = {
    createdAt: "2026-12-22T00:00:00.000Z",
    sequence: 1,
    event: { type: "round_completed", items, engineRound: 1, commitId: "c1" },
  };
  await store.appendEvents(run.id, [record]);
  await publishComputeRound(store, run, record);
  return { runId: run.id, sessionId: run.sessionId };
}

function control(store: EvolutionStore): EvolveOrchestrator {
  return new EvolveOrchestrator(
    store,
    { stop: async () => true } as never,
    null,
    async () => ({ available: false }) as never,
  );
}

async function logLines(path: string): Promise<string[]> {
  try {
    const text = (await readFile(path, "utf8")).trim();
    return text ? text.split("\n") : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function itemBytes(dataDir: string, runId: string, requestId: string, itemId: string): Promise<Buffer> {
  const manifest = await readCommittedRoundManifest(dataDir, runId, 1, childCommitId(requestId));
  const item = manifest?.items.find((entry) => entry.itemId === itemId);
  assert.ok(item?.versionId);
  return readFile(roundArtifactPath(dataDir, runId, item.versionId));
}

test("diagnostic continue runs n3 in Python and reuses those bytes", async () => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "e01-diagnostic-continue-"));
  const logPath = resolve(dataDir, "diagnostic-item.log");
  process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_LOG = logPath;
  delete process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON;
  const store = new EvolutionStore(dataDir);
  await store.initialize();
  try {
    const { runId, sessionId } = await publishedRound(store);
    const manifest = await readCommittedRoundManifest(dataDir, runId, 1, "c1");
    assert.ok(manifest);
    const evolve = control(store);
    const request = {
      requestId: "req-n3",
      sessionId,
      engineRound: 1,
      commitId: "c1",
      items: nextContinueItems(asSpecs(manifest.items)),
      retrievalEnabled: false,
    };
    const first = await evolve.continueFromRound(runId, request);
    assert.deepEqual(first.executionCounts, { A: 0, B: 0, n3: 1 });
    const n3Bytes = await itemBytes(dataDir, first.childRun.id, "req-n3", "n3");
    const expectedN3 = "n3:digest-n3:A:first|B:first";
    assert.equal(n3Bytes.toString("utf8"), expectedN3);
    assert.equal(hashRoundArtifact(n3Bytes), hashRoundArtifact(expectedN3));
    assert.deepEqual(await logLines(logPath), ["n3"]);

    const replay = await evolve.continueFromRound(runId, request);
    assert.equal(replay.childRun.id, first.childRun.id);
    assert.deepEqual(await logLines(logPath), ["n3"]);

    const child = await readCommittedRoundManifest(dataDir, first.childRun.id, 1, childCommitId("req-n3"));
    assert.ok(child);
    const next = await evolve.continueFromRound(first.childRun.id, {
      requestId: "req-n4",
      sessionId,
      engineRound: 1,
      commitId: child.commitId,
      items: nextContinueItems(asSpecs(child.items)),
      retrievalEnabled: false,
    });
    assert.deepEqual(next.executionCounts, { A: 0, B: 0, n3: 0, n4: 1 });
    const n4Bytes = await itemBytes(dataDir, next.childRun.id, "req-n4", "n4");
    assert.equal(n4Bytes.toString("utf8").endsWith(expectedN3), true);
    assert.deepEqual(await logLines(logPath), ["n3", "n4"]);

    const handover = await exportRoundHandover(dataDir, first.childRun.id, [], store);
    const copy = await store.createRun({ goal: goal(), projectId: "project-1", sessionId });
    assert.equal(await restoreRoundHandover(dataDir, copy.id, first.childRun.id, handover, []), true);
    const copied = child.items.find((item) => item.itemId === "n3");
    assert.equal(
      (await readFile(roundArtifactPath(dataDir, copy.id, copied!.versionId!))).toString("utf8"),
      expectedN3,
    );
    assert.deepEqual(await logLines(logPath), ["n3", "n4"]);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a missing diagnostic interpreter does not count n3 in process", async () => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "e01-diagnostic-missing-"));
  const logPath = resolve(dataDir, "diagnostic-item.log");
  process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_LOG = logPath;
  process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON = "/root/no-such-diagnostic-python";
  const store = new EvolutionStore(dataDir);
  await store.initialize();
  try {
    const { runId, sessionId } = await publishedRound(store);
    const manifest = await readCommittedRoundManifest(dataDir, runId, 1, "c1");
    assert.ok(manifest);
    await assert.rejects(
      control(store).continueFromRound(runId, {
        requestId: "req-missing",
        sessionId,
        engineRound: 1,
        commitId: "c1",
        items: nextContinueItems(asSpecs(manifest.items)),
      }),
      /diagnostic item subprocess is unavailable/,
    );
    assert.deepEqual(await logLines(logPath), []);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("rejected diagnostic bytes leave no success and the same request can retry", async () => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "e01-diagnostic-retry-"));
  delete process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_LOG;
  const store = new EvolutionStore(dataDir);
  await store.initialize();
  try {
    const { runId, sessionId } = await publishedRound(store);
    const manifest = await readCommittedRoundManifest(dataDir, runId, 1, "c1");
    assert.ok(manifest);
    const request = {
      requestId: "req-retry",
      sessionId,
      engineRound: 1,
      commitId: "c1",
      items: nextContinueItems(asSpecs(manifest.items)),
      retrievalEnabled: false,
    };
    const fixture = resolve(dataDir, "emit.py");
    await writeFile(
      fixture,
      "#!/usr/bin/env python3\nimport sys\nsys.stdin.buffer.read()\nsys.stdout.buffer.write(bytes([65,255,66]))\nsys.exit(0)\n",
      { mode: 0o700 },
    );
    process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON = fixture;
    await assert.rejects(control(store).continueFromRound(runId, request), /not ordinary text/);
    delete process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON;
    const again = await control(store).continueFromRound(runId, request);
    assert.deepEqual(again.executionCounts, { A: 0, B: 0, n3: 1 });
    assert.equal(
      (await itemBytes(dataDir, again.childRun.id, "req-retry", "n3")).toString("utf8"),
      "n3:digest-n3:A:first|B:first",
    );
    const children = (await store.listRuns()).filter((run) => run.resumedFromRunId === runId);
    assert.equal(children.length, 1);
    assert.equal(children[0]?.id, again.childRun.id);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

for (const mode of ["one", "second", "changed-A", "concurrent", "deleted-child", "disabled", "restored"] as const) {
  test(`diagnostic partial retry ${mode}`, async () => {
    const dataDir = await mkdtemp(resolve(tmpdir(), "e05-partial-retry-"));
    const logPath = resolve(dataDir, "items.log");
    process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = "1";
    process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_LOG = logPath;
    const store = new EvolutionStore(dataDir);
    await store.initialize();
    try {
      const { runId, sessionId } = await publishedRound(store);
      const manifest = await readCommittedRoundManifest(dataDir, runId, 1, "c1");
      assert.ok(manifest);
      const request = {
        requestId: "r-partial",
        sessionId,
        engineRound: 1,
        commitId: "c1",
        items: nextContinueItems(asSpecs(manifest.items)),
        retrievalEnabled: false,
      };
      if (mode === "second" || mode === "concurrent") request.items = nextContinueItems(request.items);
      if (mode === "changed-A") {
        request.items = request.items.map((item) => item.itemId === "A" ? { ...item, inputDigest: "changed-A" } : item);
      }
      const badId = request.items.at(-1)!.itemId;
      const fixture = resolve(dataDir, "emit.py");
      const program = [
        "#!/usr/bin/env python3",
        "import sys,json,subprocess",
        "data=sys.stdin.buffer.read()",
        `if json.loads(data)['itemId']==${JSON.stringify(badId)}:`,
        "    sys.stdout.buffer.write(bytes([65,255,66]))",
        "else:",
        "    sys.exit(subprocess.run([sys.executable,'-m','sciencediscovery_evolve.diagnostic_item'],input=data).returncode)",
        "",
      ].join("\n");
      await writeFile(fixture, program, { mode: 0o700 });
      process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON = fixture;
      await assert.rejects(control(store).continueFromRound(runId, request), /not ordinary text/);
      const kids = (await store.listRuns()).filter((run) => run.resumedFromRunId === runId);
      assert.equal(kids.length, 1);
      const child = kids[0]!;
      assert.equal(await readCommittedRoundManifest(dataDir, child.id, 1, childCommitId(request.requestId)), undefined);
      const prior = await logLines(logPath);
      if (mode === "deleted-child") await store.deleteRun(child.id);
      if (mode === "disabled" || mode === "restored") delete process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC;
      process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON = previousPython || "python3";
      const cold = new EvolutionStore(dataDir);
      await cold.initialize();
      if (mode === "deleted-child" || mode === "disabled") {
        await assert.rejects(control(cold).continueFromRound(runId, request));
        const kept = await cold.readRun(child.id);
        assert.equal(kept?.id, mode === "deleted-child" ? undefined : child.id);
        assert.deepEqual(await logLines(logPath), prior);
        assert.equal((await cold.listRuns()).filter((run) => run.resumedFromRunId === runId).length, mode === "deleted-child" ? 0 : 1);
        return;
      }
      if (mode === "restored") {
        await assert.rejects(control(cold).continueFromRound(runId, request), /unavailable/);
        assert.deepEqual(await logLines(logPath), prior);
        process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = "1";
      }
      const replies = await Promise.all(Array.from({ length: mode === "concurrent" ? 2 : 1 }, () =>
        control(cold).continueFromRound(runId, request)));
      assert.deepEqual(await logLines(logPath), [...prior, badId]);
      for (const reply of replies) {
        assert.equal(reply.childRun.id, child.id);
        assert.equal(reply.executionCounts[badId], 1);
        for (const [itemId, count] of Object.entries(reply.executionCounts)) {
          if (itemId !== badId) assert.equal(count, 0);
        }
      }
      assert.equal((await cold.listRuns()).filter((run) => run.resumedFromRunId === runId).length, 1);
    } finally {
      process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = "1";
      restore("SCIENCEDISCOVERY_EVOLVE_PYTHON", previousPython);
      await rm(dataDir, { force: true, recursive: true });
    }
  });
}

for (const mode of ["control", "interpreter", "legacy", "damaged-output", "other-version", "unknown-executor"] as const) {
  test(`diagnostic retry integrity ${mode}`, async () => {
    const dataDir = await mkdtemp(resolve(tmpdir(), "e05-retry-integrity-"));
    const logPath = resolve(dataDir, "items.log");
    process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = "1";
    process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_LOG = logPath;
    const store = new EvolutionStore(dataDir);
    await store.initialize();
    try {
      const { runId, sessionId } = await publishedRound(store);
      const manifest = await readCommittedRoundManifest(dataDir, runId, 1, "c1");
      assert.ok(manifest);
      const request = {
        requestId: "r-integrity",
        sessionId,
        engineRound: 1,
        commitId: "c1",
        items: nextContinueItems(asSpecs(manifest.items)),
        retrievalEnabled: false,
      };
      if (mode !== "legacy") request.items = nextContinueItems(request.items);
      const badId = request.items.at(-1)!.itemId;
      const fixture = resolve(dataDir, "emit.py");
      const program = [
        "#!/usr/bin/env python3",
        "import sys,json,subprocess",
        "data=sys.stdin.buffer.read()",
        `if json.loads(data)['itemId']==${JSON.stringify(badId)}:`,
        "    sys.stdout.buffer.write(bytes([65,255,66]))",
        "else:",
        "    sys.exit(subprocess.run([sys.executable,'-m','sciencediscovery_evolve.diagnostic_item'],input=data).returncode)",
        "",
      ].join("\n");
      await writeFile(fixture, program, { mode: 0o700 });
      process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON = fixture;
      await assert.rejects(control(store).continueFromRound(runId, request), /not ordinary text/);
      const kids = (await store.listRuns()).filter((run) => run.resumedFromRunId === runId);
      assert.equal(kids.length, 1);
      const child = kids[0]!;
      const prior = await logLines(logPath);
      const intentPath = resolve(dataDir, "evolution", "continue-requests", `${request.requestId}.intent.json`);
      const intent = JSON.parse(await readFile(intentPath, "utf8")) as {
        executor?: string;
        completed?: Array<{ versionId: string; sha256: string }>;
      };
      if (mode === "legacy") {
        delete intent.executor;
        delete intent.completed;
        await writeFile(intentPath, JSON.stringify(intent));
        delete process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC;
      }
      if (mode === "damaged-output") {
        await writeFile(roundArtifactPath(dataDir, child.id, intent.completed![0]!.versionId), "changed");
      }
      if (mode === "other-version") {
        const parentA = manifest.items.find((item) => item.itemId === "A");
        assert.ok(parentA?.versionId && parentA.sha256);
        intent.completed![0]!.versionId = parentA.versionId;
        intent.completed![0]!.sha256 = parentA.sha256;
        await writeFile(intentPath, JSON.stringify(intent));
      }
      if (mode === "unknown-executor") {
        intent.executor = "unknown";
        await writeFile(intentPath, JSON.stringify(intent));
      }
      if (mode === "interpreter") {
        process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON = resolve(dataDir, "absent-python");
        await assert.rejects(control(store).continueFromRound(runId, request), /unavailable/);
        assert.deepEqual(await logLines(logPath), prior);
      }
      process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON = previousPython || "python3";
      const cold = new EvolutionStore(dataDir);
      await cold.initialize();
      if (mode === "control" || mode === "interpreter") {
        const reply = await control(cold).continueFromRound(runId, request);
        assert.equal(reply.childRun.id, child.id);
        assert.equal(reply.executionCounts[badId], 1);
        for (const [itemId, count] of Object.entries(reply.executionCounts)) {
          if (itemId !== badId) assert.equal(count, 0);
        }
        assert.deepEqual(await logLines(logPath), [...prior, badId]);
        return;
      }
      await assert.rejects(control(cold).continueFromRound(runId, request));
      assert.deepEqual(await logLines(logPath), prior);
      assert.equal(await readCommittedRoundManifest(dataDir, child.id, 1, childCommitId(request.requestId)), undefined);
      assert.equal((await cold.listRuns()).filter((run) => run.resumedFromRunId === runId).length, 1);
    } finally {
      process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC = "1";
      restore("SCIENCEDISCOVERY_EVOLVE_PYTHON", previousPython);
      await rm(dataDir, { force: true, recursive: true });
    }
  });
}

for (const mode of ["same", "repeat-failure", "changed-item", "different-parent", "success-repeat", "concurrent"] as const) {
  test(`diagnostic request retry stays one child for ${mode}`, async () => {
    const dataDir = await mkdtemp(resolve(tmpdir(), "e05-request-retry-"));
    const logPath = resolve(dataDir, "items.log");
    process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC_LOG = logPath;
    const store = new EvolutionStore(dataDir);
    await store.initialize();
    try {
      const { runId, sessionId } = await publishedRound(store);
      const manifest = await readCommittedRoundManifest(dataDir, runId, 1, "c1");
      assert.ok(manifest);
      const request = {
        requestId: "r-n3",
        sessionId,
        engineRound: 1,
        commitId: "c1",
        items: nextContinueItems(asSpecs(manifest.items)),
        retrievalEnabled: false,
      };
      const fixture = resolve(dataDir, "emit.py");
      await writeFile(
        fixture,
        "#!/usr/bin/env python3\nimport sys\nsys.stdin.buffer.read()\nsys.stdout.buffer.write(bytes([65,255,66]))\n",
        { mode: 0o700 },
      );
      const children = async () => (await store.listRuns()).filter((run) => run.resumedFromRunId === runId);
      if (mode !== "success-repeat") {
        process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON = fixture;
        await assert.rejects(control(store).continueFromRound(runId, request), /not ordinary text/);
        if (mode === "repeat-failure") {
          await assert.rejects(control(store).continueFromRound(runId, request), /not ordinary text/);
        }
      }
      process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON = previousPython || "python3";
      const cold = new EvolutionStore(dataDir);
      await cold.initialize();
      if (mode === "changed-item" || mode === "different-parent") {
        const otherParent = mode === "different-parent" ? (await publishedRound(cold)).runId : runId;
        const other = mode === "changed-item"
          ? { ...request, items: request.items.map((item) => item.itemId === "n3" ? { ...item, inputDigest: "changed-n3" } : item) }
          : request;
        await assert.rejects(control(cold).continueFromRound(otherParent, other), /different request/);
        assert.deepEqual(await logLines(logPath), []);
      }
      if (mode === "concurrent") {
        const [left, right] = await Promise.all([
          control(cold).continueFromRound(runId, request),
          control(cold).continueFromRound(runId, request),
        ]);
        assert.equal(left.childRun.id, right.childRun.id);
        assert.deepEqual(left.executionCounts, { A: 0, B: 0, n3: 1 });
        assert.deepEqual(await logLines(logPath), ["n3"]);
        assert.equal((await children()).length, 1);
        return;
      }
      const good = await control(cold).continueFromRound(runId, request);
      const again = await control(cold).continueFromRound(runId, request);
      assert.equal(good.childRun.id, again.childRun.id);
      assert.deepEqual(good.executionCounts, { A: 0, B: 0, n3: 1 });
      assert.deepEqual(await logLines(logPath), ["n3"]);
      assert.equal((await children()).length, 1);
    } finally {
      restore("SCIENCEDISCOVERY_EVOLVE_PYTHON", previousPython);
      await rm(dataDir, { force: true, recursive: true });
    }
  });
}
