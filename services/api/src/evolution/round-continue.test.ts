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
 * E03: continue from a specified committed round and count executor calls.
 *
 * Unchanged A and B must add 0 executions. A new C must execute once. A
 * condition change recomputes only the affected items. Retrieval being off
 * must not change inheritance. Snapshots, unauthorized sessions and engines
 * that cannot inherit are refused without a silent full rerun.
 */

import { createHash } from "node:crypto";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createServer } from "node:http";
import io, { mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";

import type { EvolveGoal } from "@sciencediscovery/schema";

import { EvolveOrchestrator } from "./orchestrator.js";
import { exportEvolveRuns, restoreEvolveRuns } from "./package.js";
import { RoundCommitLog, type RoundManifestItem } from "./round-commit.js";
import {
  CountingRoundExecutor,
  ContinueRoundError,
  childCommitId,
  continueFromCommittedRound,
  readRoundVersionCatalog,
  writeRoundVersion,
  type ContinueItemSpec,
} from "./round-continue.js";
import { publishRoundManifest, readLastCompleteManifest } from "./round-manifest.js";
import { handleContinueRun, handleGetContinuePlan } from "./routes.js";
import { EvolveSidecarClient } from "./sidecar.js";
import { EvolutionStore } from "./store.js";
import { SessionStoreHttpError } from "../store.js";

function temporaryDataDir(name: string): string {
  return resolve(process.cwd(), ".tmp", `${name}-${Date.now()}-${process.pid}`);
}

function receiptFiles(dataDir: string, requestId: string): string[] {
  return [
    resolve(dataDir, "evolution", "continue-requests", `${requestId}.json`),
    resolve(dataDir, "evolution", "continue-requests", "receipts", `${createHash("sha256").update(requestId, "utf8").digest("hex")}.json`),
    resolve(dataDir, "evolution", "continue-requests", "receipts", `${Buffer.from(requestId, "utf8").toString("hex")}.json`),
  ];
}

function goal(engine?: string): EvolveGoal {
  return {
    algorithm: "puct",
    baselineProgramCas: "sha256:baseline",
    budget: {
      candidateTimeoutSeconds: 60,
      expansions: 6,
      maxCostCents: 500,
      maxSeconds: 1800,
      maxTokens: 200_000,
      maxTokensPerCall: 16_000,
      workers: 1,
    },
    ...(engine ? { engine } : {}),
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

function spec(itemId: string, dependsOn: string[] = [], digest = `digest-${itemId}`): ContinueItemSpec {
  return {
    itemId,
    inputDigest: digest,
    programVersion: "prog-1",
    modelVersion: "model-1",
    configDigest: "cfg-1",
    randomness: "seed-0",
    dependsOn,
  };
}

function publishedItem(item: ContinueItemSpec, versionId: string, sha256: string): RoundManifestItem {
  return {
    ...item,
    status: "completed",
    versionId,
    sha256,
  };
}

async function seedParent(
  dataDir: string,
  store: EvolutionStore,
  items: RoundManifestItem[],
  engine = "stub",
): Promise<{ runId: string; versions: Map<string, string> }> {
  await store.initialize();
  const run = await store.createRun({ goal: goal(engine), sessionId: "session-1", projectId: "project-1" });
  const accepted = await new RoundCommitLog(dataDir).accept(run.id, {
    type: "round_completed", engineRound: 1, commitId: "c1",
  }, 4);
  assert.equal(accepted.accepted, true);
  if (!accepted.accepted) throw new Error("parent commit was not accepted");
  const versions = new Map<string, string>();
  for (const item of items) {
    if (item.versionId && item.sha256) {
      versions.set(item.versionId, item.sha256);
      await writeRoundVersion(dataDir, { versionId: item.versionId, sha256: item.sha256 });
    }
  }
  const published = await publishRoundManifest(dataDir, accepted.commit, items, async (versionId) => {
    const sha256 = versions.get(versionId);
    return sha256 ? { versionId, sha256 } : undefined;
  });
  assert.equal(published.published, true);
  await store.finishRun(run.id, "succeeded");
  return { runId: run.id, versions };
}

function resolver(versions: Map<string, string>) {
  return async (versionId: string) => {
    const sha256 = versions.get(versionId);
    return sha256 ? { versionId, sha256 } : undefined;
  };
}

test("unchanged A and B add 0 executions and new C executes once", async () => {
  const dataDir = temporaryDataDir("round-continue-abc");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const executor = new CountingRoundExecutor(dataDir);
    const result = await continueFromCommittedRound(store, parent.runId, {
      requestId: "req-abc",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    }, { resolveVersion: resolver(parent.versions), executor });

    assert.equal(result.childRun.resumedFromRunId, parent.runId);
    assert.deepEqual(result.reused, ["A", "B"]);
    assert.deepEqual(result.recomputed, ["C"]);
    assert.equal(executor.count("A"), 0);
    assert.equal(executor.count("B"), 0);
    assert.equal(executor.count("C"), 1);
    assert.deepEqual(result.executionCounts, { A: 0, B: 0, C: 1 });
    assert.equal((await store.listRuns("session-1")).length, 2);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a changed B recomputes only B and the items that depend on it", async () => {
  const dataDir = temporaryDataDir("round-continue-changed-b");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
      publishedItem(spec("C", ["B"]), "ver-c", "hash-c"),
    ]);
    const executor = new CountingRoundExecutor(dataDir);
    const result = await continueFromCommittedRound(store, parent.runId, {
      requestId: "req-changed-b",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B", [], "digest-B-changed"), spec("C", ["B"])],
    }, { resolveVersion: resolver(parent.versions), executor });

    assert.deepEqual(result.reused, ["A"]);
    assert.deepEqual(result.recomputed, ["B", "C"]);
    assert.equal(executor.count("A"), 0);
    assert.equal(executor.count("B"), 1);
    assert.equal(executor.count("C"), 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("concurrent retries of the same request create one child run", async () => {
  const dataDir = temporaryDataDir("round-continue-dedupe");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const executor = new CountingRoundExecutor(dataDir);
    const request = {
      requestId: "req-same",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    };
    const [first, second] = await Promise.all([
      continueFromCommittedRound(store, parent.runId, request, { resolveVersion: resolver(parent.versions), executor }),
      continueFromCommittedRound(store, parent.runId, request, { resolveVersion: resolver(parent.versions), executor }),
    ]);
    assert.equal(first.childRun.id, second.childRun.id);
    assert.equal((await store.listRuns("session-1")).filter((run) => run.resumedFromRunId === parent.runId).length, 1);
    assert.equal(executor.count("C"), 1);
    assert.equal(executor.count("A"), 0);
    assert.equal(executor.count("B"), 0);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("retrieval disabled still inherits unchanged items", async () => {
  const dataDir = temporaryDataDir("round-continue-no-retrieval");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const executor = new CountingRoundExecutor(dataDir);
    const result = await continueFromCommittedRound(store, parent.runId, {
      requestId: "req-no-retrieval",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      retrievalEnabled: false,
      items: [spec("A"), spec("B"), spec("C")],
    }, { resolveVersion: resolver(parent.versions), executor });
    assert.equal(result.retrievalEnabled, false);
    assert.equal(executor.count("A"), 0);
    assert.equal(executor.count("B"), 0);
    assert.equal(executor.count("C"), 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a snapshot, foreign session, unsupported engine or uncommitted round is refused", async () => {
  const dataDir = temporaryDataDir("round-continue-refuse");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
    ]);
    const executor = new CountingRoundExecutor(dataDir);
    const base = {
      requestId: "req-refuse",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("C")],
    };

    await store.patchRun(parent.runId, { origin: "snapshot" });
    await assert.rejects(
      () => continueFromCommittedRound(store, parent.runId, base, { resolveVersion: resolver(parent.versions), executor }),
      (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 409,
    );
    await store.patchRun(parent.runId, { origin: undefined });

    await assert.rejects(
      () => continueFromCommittedRound(store, parent.runId, { ...base, sessionId: "session-other" }, {
        resolveVersion: resolver(parent.versions), executor,
      }),
      (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 403,
    );

    await assert.rejects(
      () => continueFromCommittedRound(store, parent.runId, { ...base, engineRound: 2, commitId: "missing" }, {
        resolveVersion: resolver(parent.versions), executor,
      }),
      (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 409,
    );

    const production = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a2", "hash-a2"),
    ], "puct");
    await assert.rejects(
      () => continueFromCommittedRound(store, production.runId, { ...base, requestId: "req-puct" }, {
        resolveVersion: resolver(production.versions), executor,
      }),
      (error: unknown) => error instanceof ContinueRoundError
        && error.statusCode === 409
        && error.code === "HISTORY_VIEW_ONLY",
    );

    assert.equal(executor.count("A"), 0);
    assert.equal(executor.count("C"), 0);
    assert.equal((await store.listRuns("session-1")).every((run) => !run.resumedFromRunId), true);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a read-only session and an unauthorized item are refused", async () => {
  const dataDir = temporaryDataDir("round-continue-auth");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
    ]);
    const executor = new CountingRoundExecutor(dataDir);
    await assert.rejects(
      () => continueFromCommittedRound(store, parent.runId, {
        requestId: "req-locked",
        sessionId: "session-1",
        engineRound: 1,
        commitId: "c1",
        items: [spec("A")],
      }, {
        resolveVersion: resolver(parent.versions),
        executor,
        sessions: {
          assertSessionWritable() {
            throw new SessionStoreHttpError("Session is archived and read-only", 409);
          },
        },
      }),
      (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 409,
    );
    await assert.rejects(
      () => continueFromCommittedRound(store, parent.runId, {
        requestId: "req-unauth-item",
        sessionId: "session-1",
        engineRound: 1,
        commitId: "c1",
        items: [spec("A"), spec("secret")],
      }, {
        resolveVersion: resolver(parent.versions),
        executor,
        authorizeItem: (item) => item.itemId !== "secret",
      }),
      (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 403,
    );
    assert.equal(executor.count("A"), 0);
    assert.equal((await store.listRuns("session-1")).length, 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("the HTTP continue entry uses the orchestrator and keeps the same counts", async () => {
  const dataDir = temporaryDataDir("round-continue-http");
  const store = new EvolutionStore(dataDir);
  const executor = new CountingRoundExecutor(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const orchestrator = new EvolveOrchestrator(
      store,
      new EvolveSidecarClient({ internalToken: "test", url: "http://127.0.0.1:9" }),
      null,
      async () => ({ backend: "bwrap", bwrapPath: "bwrap", disableUserns: false, procMode: "proc" }),
    );
    const server = createServer((request, response) => {
      void (async () => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const match = url.pathname.match(/^\/api\/evolve\/runs\/([^/]+)\/continue$/);
        if (match && request.method === "POST") {
          return handleContinueRun(request, response, store, orchestrator, decodeURIComponent(match[1]!), undefined, {
            resolveVersion: resolver(parent.versions),
            executor,
          });
        }
        response.writeHead(404).end();
      })().catch((error: unknown) => {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      });
    });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/evolve/runs/${parent.runId}/continue`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId: "req-http",
          sessionId: "session-1",
          engineRound: 1,
          commitId: "c1",
          retrievalEnabled: false,
          items: [spec("A"), spec("B"), spec("C")],
        }),
      });
      assert.equal(response.status, 201);
      const body = await response.json() as { executionCounts: Record<string, number>; childRun: { resumedFromRunId?: string } };
      assert.equal(body.childRun.resumedFromRunId, parent.runId);
      assert.deepEqual(body.executionCounts, { A: 0, B: 0, C: 1 });
      assert.equal(executor.count("A"), 0);
      assert.equal(executor.count("B"), 0);
      assert.equal(executor.count("C"), 1);

      const refused = await fetch(`http://127.0.0.1:${port}/api/evolve/runs/${parent.runId}/continue`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId: "req-http-foreign",
          sessionId: "session-other",
          engineRound: 1,
          commitId: "c1",
          items: [spec("A")],
        }),
      });
      assert.equal(refused.status, 403);
    } finally {
      await new Promise<void>((closed) => { server.close(() => closed()); });
    }
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("receipt replay rechecks write permission and item authorization", async () => {
  const dataDir = temporaryDataDir("round-continue-replay-auth");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const request = {
      requestId: "req-replay-auth",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    };
    await continueFromCommittedRound(store, parent.runId, request, { resolveVersion: resolver(parent.versions) });
    await assert.rejects(
      () => continueFromCommittedRound(store, parent.runId, request, {
        resolveVersion: resolver(parent.versions),
        sessions: { assertSessionWritable() { throw new Error("read-only"); } },
      }),
      (error: unknown) => error instanceof ContinueRoundError && [403, 409].includes(error.statusCode),
    );
    await assert.rejects(
      () => continueFromCommittedRound(store, parent.runId, request, {
        resolveVersion: resolver(parent.versions),
        authorizeItem: async () => false,
      }),
      (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 403,
    );
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("dependency changes, cycles and execution order are enforced before scheduling", async () => {
  const dataDir = temporaryDataDir("round-continue-deps");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B", ["A"]), "ver-b", "hash-b"),
    ]);
    const removed = new CountingRoundExecutor(dataDir);
    await continueFromCommittedRound(store, parent.runId, {
      requestId: "req-removed-dep",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    }, { resolveVersion: resolver(parent.versions), executor: removed });
    assert.equal(removed.count("B"), 1);
    assert.equal(removed.count("C"), 1);

    const ordered: string[] = [];
    await continueFromCommittedRound(store, parent.runId, {
      requestId: "req-topo",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("C", ["D"]), spec("D")],
    }, {
      resolveVersion: resolver(parent.versions),
      executor: {
        async execute(item) {
          ordered.push(item.itemId);
          const content = `ordered:${item.itemId}`;
          return { content, sha256: createHash("sha256").update(content).digest("hex") };
        },
      },
    });
    assert.deepEqual(ordered, ["D", "C"]);

    const cyclic = new CountingRoundExecutor(dataDir);
    await assert.rejects(
      () => continueFromCommittedRound(store, parent.runId, {
        requestId: "req-cycle",
        sessionId: "session-1",
        engineRound: 1,
        commitId: "c1",
        items: [spec("C", ["D"]), spec("D", ["C"])],
      }, { resolveVersion: resolver(parent.versions), executor: cyclic }),
      (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 409,
    );
    assert.equal(cyclic.count("C"), 0);
    assert.equal(cyclic.count("D"), 0);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a damaged receipt or interrupted start cannot create or execute a second child", async () => {
  const dataDir = temporaryDataDir("round-continue-receipt");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const executor = new CountingRoundExecutor(dataDir);
    const request = {
      requestId: "req-damaged-receipt",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    };
    await continueFromCommittedRound(store, parent.runId, request, {
      resolveVersion: resolver(parent.versions), executor,
    });
    const receipt = resolve(dataDir, "evolution", "continue-requests", "req-damaged-receipt.json");
    const saved = await readFile(receipt);
    await writeFile(receipt, "{", "utf8");
    await assert.rejects(
      () => continueFromCommittedRound(store, parent.runId, request, {
        resolveVersion: resolver(parent.versions), executor,
      }),
      (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 409,
    );
    await writeFile(receipt, saved);
    assert.equal(executor.count("C"), 1);
    assert.equal((await store.listRuns("session-1")).filter((run) => run.resumedFromRunId === parent.runId).length, 1);

    await writeFile(resolve(dataDir, "evolution", "continue-requests", "req-interrupted.intent.json"), `${JSON.stringify({
      format: "sd-evolve-continue-v1",
      requestId: "req-interrupted",
      identity: "started",
      status: "started",
    })}\n`, "utf8");
    const interrupted = {
      ...request,
      requestId: "req-interrupted",
    };
    // The stored identity will not match, so write a real started marker through a partial path:
    await rm(resolve(dataDir, "evolution", "continue-requests", "req-interrupted.intent.json"), { force: true });
    const first = continueFromCommittedRound(store, parent.runId, interrupted, {
      resolveVersion: resolver(parent.versions),
      executor: {
        async execute() {
          throw new Error("executor interrupted");
        },
      },
    });
    await assert.rejects(() => first);
    await assert.rejects(
      () => continueFromCommittedRound(store, parent.runId, interrupted, {
        resolveVersion: resolver(parent.versions), executor,
      }),
      (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 409,
    );
    assert.equal((await store.listRuns("session-1")).filter((run) => run.resumedFromRunId === parent.runId).length, 2);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("concurrent catalog writes keep every registered version", async () => {
  const dataDir = temporaryDataDir("round-continue-catalog");
  try {
    await writeRoundVersion(dataDir, { versionId: "vA", sha256: "hash" });
    await writeRoundVersion(dataDir, { versionId: "vB", sha256: "hash" });
    await Promise.all(Array.from({ length: 8 }, (_, index) => writeRoundVersion(dataDir, {
      versionId: `x${index}`,
      sha256: `h${index}`,
    })));
    assert.equal((await readRoundVersionCatalog(dataDir)).size, 10);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a lost receipt after success cannot create or execute a second child", async () => {
  const dataDir = temporaryDataDir("round-continue-lost-receipt");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const executor = new CountingRoundExecutor(dataDir);
    const request = {
      requestId: "req-lost-receipt",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    };
    const first = await continueFromCommittedRound(store, parent.runId, request, {
      resolveVersion: resolver(parent.versions), executor,
    });
    for (const receipt of receiptFiles(dataDir, "req-lost-receipt")) {
      await unlink(receipt).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    await assert.rejects(
      () => continueFromCommittedRound(store, parent.runId, request, {
        resolveVersion: resolver(parent.versions), executor,
      }),
      (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 409,
    );
    assert.equal(executor.count("C"), 1);
    assert.equal((await store.listRuns("session-1")).filter((run) => run.resumedFromRunId === parent.runId).length, 1);
    assert.equal(first.childRun.id.length > 0, true);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("an interrupted request id cannot take a different payload", async () => {
  const dataDir = temporaryDataDir("round-continue-intent-payload");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
    ]);
    const request = {
      requestId: "req-intent-payload",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("C")],
    };
    await assert.rejects(() => continueFromCommittedRound(store, parent.runId, request, {
      resolveVersion: resolver(parent.versions),
      executor: { async execute() { throw new Error("fault"); } },
    }));
    await assert.rejects(
      () => continueFromCommittedRound(store, parent.runId, { ...request, items: [spec("D")] }, {
        resolveVersion: resolver(parent.versions),
        executor: new CountingRoundExecutor(dataDir),
      }),
      (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 409,
    );
    assert.equal((await store.listRuns("session-1")).filter((run) => run.resumedFromRunId === parent.runId).length, 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a receipt whose child belongs to another session is refused", async () => {
  const dataDir = temporaryDataDir("round-continue-child-mismatch");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const executor = new CountingRoundExecutor(dataDir);
    const request = {
      requestId: "req-child-mismatch",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    };
    await continueFromCommittedRound(store, parent.runId, request, {
      resolveVersion: resolver(parent.versions), executor,
    });
    const other = await store.createRun({
      sessionId: "other",
      projectId: "other-proj",
      goal: goal("stub"),
    });
    const receipts = receiptFiles(dataDir, "req-child-mismatch");
    for (const receipt of receipts) {
      try {
        await readFile(receipt, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      const record = JSON.parse(await readFile(receipt, "utf8")) as { result: { childRun: { id: string } } };
      record.result.childRun.id = other.id;
      await writeFile(receipt, `${JSON.stringify(record)}\n`, "utf8");
    }
    await assert.rejects(
      () => continueFromCommittedRound(store, parent.runId, request, {
        resolveVersion: resolver(parent.versions), executor,
      }),
      (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 409,
    );
    assert.equal(executor.count("C"), 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("request ids once.intent and once keep separate receipts", async () => {
  const dataDir = temporaryDataDir("round-continue-request-id");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const executor = new CountingRoundExecutor(dataDir);
    const base = {
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    };
    const first = await continueFromCommittedRound(store, parent.runId, { ...base, requestId: "once.intent" }, {
      resolveVersion: resolver(parent.versions), executor,
    });
    await continueFromCommittedRound(store, parent.runId, { ...base, requestId: "once" }, {
      resolveVersion: resolver(parent.versions), executor,
    });
    const again = await continueFromCommittedRound(store, parent.runId, { ...base, requestId: "once.intent" }, {
      resolveVersion: resolver(parent.versions), executor,
    });
    assert.equal(again.childRun.id, first.childRun.id);
    assert.equal(executor.count("C"), 2);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("request ids once.intent and once.intent.receipt keep separate receipts", async () => {
  const dataDir = temporaryDataDir("round-continue-receipt-suffix");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const executor = new CountingRoundExecutor(dataDir);
    const base = {
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    };
    const first = await continueFromCommittedRound(store, parent.runId, { ...base, requestId: "once.intent" }, {
      resolveVersion: resolver(parent.versions), executor,
    });
    const second = await continueFromCommittedRound(store, parent.runId, { ...base, requestId: "once.intent.receipt" }, {
      resolveVersion: resolver(parent.versions), executor,
    });
    const again = await continueFromCommittedRound(store, parent.runId, { ...base, requestId: "once.intent" }, {
      resolveVersion: resolver(parent.versions), executor,
    });
    assert.equal(again.childRun.id, first.childRun.id);
    assert.notEqual(second.childRun.id, first.childRun.id);
    assert.equal(executor.count("C"), 2);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

for (const length of [125, 126, 128]) {
  test(`a continue request id of length ${length} can finish and replay`, async () => {
    const dataDir = temporaryDataDir(`round-continue-request-length-${length}`);
    const store = new EvolutionStore(dataDir);
    try {
      const parent = await seedParent(dataDir, store, [
        publishedItem(spec("A"), "ver-a", "hash-a"),
        publishedItem(spec("B"), "ver-b", "hash-b"),
      ]);
      const executor = new CountingRoundExecutor(dataDir);
      const request = {
        requestId: "r".repeat(length),
        sessionId: "session-1",
        engineRound: 1,
        commitId: "c1",
        items: [spec("A"), spec("B"), spec("C")],
      };
      const first = await continueFromCommittedRound(store, parent.runId, request, {
        resolveVersion: resolver(parent.versions), executor,
      });
      const replay = await continueFromCommittedRound(store, parent.runId, request, {
        resolveVersion: resolver(parent.versions), executor,
      });
      assert.equal(replay.childRun.id, first.childRun.id);
      assert.equal(executor.count("C"), 1);
      if (length === 128) {
        const last = await readLastCompleteManifest(dataDir, first.childRun.id);
        assert.ok(last);
        assert.equal(last.commitId, childCommitId(request.requestId));
        assert.equal(last.commitId.length <= 128, true);
        const next = await continueFromCommittedRound(store, first.childRun.id, {
          ...request,
          requestId: "next-after-long",
          commitId: last.commitId,
          items: [spec("A"), spec("B"), spec("C"), spec("D")],
        }, { executor });
        assert.equal(next.recomputed.includes("D"), true);
        assert.equal(executor.count("D"), 1);
      }
    } finally {
      await rm(dataDir, { force: true, recursive: true });
    }
  });
}

test("a receipt whose parent commit or round was rewritten cannot be replayed", async () => {
  const dataDir = temporaryDataDir("round-continue-parent-commit");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const executor = new CountingRoundExecutor(dataDir);
    const request = {
      requestId: "once",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    };
    await continueFromCommittedRound(store, parent.runId, request, {
      resolveVersion: resolver(parent.versions), executor,
    });
    const receipts = receiptFiles(dataDir, "once");
    for (const receipt of receipts) {
      try {
        await readFile(receipt, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      const record = JSON.parse(await readFile(receipt, "utf8")) as {
        result: { parentCommitId: string; parentEngineRound: number };
      };
      record.result.parentCommitId = "foreign";
      record.result.parentEngineRound = 88;
      await writeFile(receipt, `${JSON.stringify(record)}\n`, "utf8");
    }
    await assert.rejects(
      () => continueFromCommittedRound(store, parent.runId, request, {
        resolveVersion: resolver(parent.versions), executor,
      }),
      (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 409,
    );
    assert.equal(executor.count("C"), 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("the HTTP round plan reports a committed stub round and keeps production engines read-only", async () => {
  const dataDir = temporaryDataDir("round-continue-plan-http");
  const store = new EvolutionStore(dataDir);
  try {
    const stubParent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
    ]);
    const production = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
    ], "puct");
    const server = createServer((request, response) => {
      void (async () => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const match = url.pathname.match(/^\/api\/evolve\/runs\/([^/]+)\/round$/);
        if (match && request.method === "GET") {
          return handleGetContinuePlan(response, store, decodeURIComponent(match[1]!));
        }
        response.writeHead(404).end();
      })().catch((error: unknown) => {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      });
    });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const stubPlan = await fetch(`http://127.0.0.1:${port}/api/evolve/runs/${stubParent.runId}/round`);
      assert.equal(stubPlan.status, 200);
      const stubBody = await stubPlan.json() as { canContinue: boolean; lastRound: { commitId: string; items: Array<{ itemId: string }> } };
      assert.equal(stubBody.canContinue, true);
      assert.equal(stubBody.lastRound.commitId, "c1");
      assert.deepEqual(stubBody.lastRound.items.map((item) => item.itemId), ["A"]);
      const nextBody = stubBody as typeof stubBody & { nextItems: Array<{ itemId: string }> };
      assert.deepEqual(nextBody.nextItems.map((item) => item.itemId).slice(0, 1), ["A"]);
      assert.equal(nextBody.nextItems.length, 2);
      assert.equal(nextBody.nextItems[1]!.itemId.startsWith("n"), true);

      const productionPlan = await fetch(`http://127.0.0.1:${port}/api/evolve/runs/${production.runId}/round`);
      assert.equal(productionPlan.status, 200);
      const productionBody = await productionPlan.json() as { canContinue: boolean; reason: string };
      assert.equal(productionBody.canContinue, false);
      assert.match(productionBody.reason, /history/);
    } finally {
      await new Promise<void>((closed) => { server.close(() => closed()); });
    }
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("trusted getSession refuses replay and continue after the copy loses snapshot attribution", async () => {
  const dataDir = temporaryDataDir("round-continue-current-scope");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const exported = await exportEvolveRuns(store, ["session-1"]);
    const copy = await restoreEvolveRuns(store, {
      sessionId: "copy", projectId: "target", writableCopy: true, researchScopeId: "snapshot:op1",
    }, exported);
    const copyId = copy.runIds.get(parent.runId);
    assert.ok(copyId);
    let current: { projectId: string; researchSnapshot?: { operationId: string } } = {
      projectId: "target", researchSnapshot: { operationId: "op1" },
    };
    const sessions = {
      assertSessionWritable: () => current,
      getSession: () => current,
    };
    const request = {
      requestId: "once",
      sessionId: "copy",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    };
    const first = await continueFromCommittedRound(store, copyId, request, { sessions });
    assert.equal(first.childRun.researchScopeId, "snapshot:op1");

    current = { projectId: "target" };
    await assert.rejects(
      () => continueFromCommittedRound(store, copyId, request, { sessions }),
      (error: unknown) => error instanceof ContinueRoundError && [403, 409].includes(error.statusCode),
    );
    await assert.rejects(
      () => continueFromCommittedRound(store, first.childRun.id, {
        ...request, requestId: "after", commitId: "c-once",
      }, { sessions }),
      (error: unknown) => error instanceof ContinueRoundError && [403, 409].includes(error.statusCode),
    );
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("trusted getSession refuses a reverse scope change and a sibling copy", async () => {
  const dataDir = temporaryDataDir("round-continue-scope-controls");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
    ]);
    const request = {
      requestId: "ordinary",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("C")],
    };
    await continueFromCommittedRound(store, parent.runId, request, {
      sessions: {
        assertSessionWritable: () => ({ projectId: "project-1" }),
        getSession: () => ({ projectId: "project-1" }),
      },
    });
    await assert.rejects(
      () => continueFromCommittedRound(store, parent.runId, request, {
        sessions: {
          assertSessionWritable: () => ({ projectId: "project-1", researchSnapshot: { operationId: "op-now" } }),
          getSession: () => ({ projectId: "project-1", researchSnapshot: { operationId: "op-now" } }),
        },
      }),
      (error: unknown) => error instanceof ContinueRoundError && [403, 409].includes(error.statusCode),
    );

    const exported = await exportEvolveRuns(store, ["session-1"]);
    const copy = await restoreEvolveRuns(store, {
      sessionId: "copy", projectId: "target", writableCopy: true, researchScopeId: "snapshot:op1",
    }, exported);
    const copyId = copy.runIds.get(parent.runId);
    assert.ok(copyId);
    const copyRequest = { ...request, requestId: "copy-once", sessionId: "copy" };
    const matching = {
      assertSessionWritable: () => ({ projectId: "target", researchSnapshot: { operationId: "op1" } }),
      getSession: () => ({ projectId: "target", researchSnapshot: { operationId: "op1" } }),
    };
    const replayed = await continueFromCommittedRound(store, copyId, copyRequest, { sessions: matching });
    const again = await continueFromCommittedRound(store, copyId, copyRequest, { sessions: matching });
    assert.equal(again.childRun.id, replayed.childRun.id);
    await assert.rejects(
      () => continueFromCommittedRound(store, copyId, copyRequest, {
        sessions: {
          assertSessionWritable: () => ({ projectId: "target", researchSnapshot: { operationId: "op2" } }),
          getSession: () => ({ projectId: "target", researchSnapshot: { operationId: "op2" } }),
        },
      }),
      (error: unknown) => error instanceof ContinueRoundError && [403, 409].includes(error.statusCode),
    );
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a simplified guard without getSession still continues a persisted copy", async () => {
  const dataDir = temporaryDataDir("round-continue-simplified-guard");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
    ]);
    const exported = await exportEvolveRuns(store, ["session-1"]);
    const copy = await restoreEvolveRuns(store, {
      sessionId: "copy", projectId: "target", writableCopy: true, researchScopeId: "snapshot:op1",
    }, exported);
    const copyId = copy.runIds.get(parent.runId);
    assert.ok(copyId);
    const result = await continueFromCommittedRound(store, copyId, {
      requestId: "simple",
      sessionId: "copy",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("C")],
    }, {
      sessions: { assertSessionWritable: () => ({ projectId: "target" }) },
    });
    assert.equal(result.childRun.researchScopeId, "snapshot:op1");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

function writableSessions() {
  let writable = true;
  const current = { projectId: "project-1" };
  return {
    revoke() { writable = false; },
    sessions: {
      getSession: () => current,
      assertSessionWritable() {
        if (!writable) throw new Error("read-only");
        return current;
      },
    },
  };
}

function holdGate() {
  let signal!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { signal = resolve; });
  const pause = new Promise<void>((resolve) => { release = resolve; });
  return {
    waiting,
    release,
    async wait() {
      signal();
      await pause;
    },
  };
}

test("revoke during version lookup does not create a child or execute a new item", async () => {
  const dataDir = temporaryDataDir("round-continue-revoke-plan");
  const store = new EvolutionStore(dataDir);
  const executor = new CountingRoundExecutor(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const live = writableSessions();
    const hold = holdGate();
    const job = continueFromCommittedRound(store, parent.runId, {
      requestId: "revoke-plan",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    }, {
      sessions: live.sessions,
      executor,
      resolveVersion: async (versionId) => {
        await hold.wait();
        const sha256 = parent.versions.get(versionId);
        return sha256 ? { versionId, sha256 } : undefined;
      },
    }).catch((error: unknown) => error);
    await hold.waiting;
    live.revoke();
    hold.release();
    const result = await job;
    assert.ok(result instanceof ContinueRoundError && [403, 409].includes(result.statusCode));
    assert.equal((await store.listRuns("session-1")).length, 1);
    assert.equal(executor.count("C"), 0);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("revoke during receipt authorization does not return the old child", async () => {
  const dataDir = temporaryDataDir("round-continue-revoke-replay");
  const store = new EvolutionStore(dataDir);
  const executor = new CountingRoundExecutor(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const live = writableSessions();
    const request = {
      requestId: "revoke-replay",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    };
    await continueFromCommittedRound(store, parent.runId, request, {
      sessions: live.sessions,
      executor,
      resolveVersion: resolver(parent.versions),
    });
    assert.equal(executor.count("C"), 1);
    const hold = holdGate();
    const job = continueFromCommittedRound(store, parent.runId, request, {
      sessions: live.sessions,
      executor,
      resolveVersion: resolver(parent.versions),
      authorizeItem: async () => {
        await hold.wait();
        return true;
      },
    }).catch((error: unknown) => error);
    await hold.waiting;
    live.revoke();
    hold.release();
    const result = await job;
    assert.ok(result instanceof ContinueRoundError && [403, 409].includes(result.statusCode));
    assert.equal(executor.count("C"), 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("revoke before continue still refuses and a later legal retry stays idempotent", async () => {
  const dataDir = temporaryDataDir("round-continue-revoke-before");
  const store = new EvolutionStore(dataDir);
  const executor = new CountingRoundExecutor(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
    ]);
    const live = writableSessions();
    live.revoke();
    await assert.rejects(
      () => continueFromCommittedRound(store, parent.runId, {
        requestId: "revoke-before",
        sessionId: "session-1",
        engineRound: 1,
        commitId: "c1",
        items: [spec("A"), spec("C")],
      }, { sessions: live.sessions, executor, resolveVersion: resolver(parent.versions) }),
      (error: unknown) => error instanceof ContinueRoundError && [403, 409].includes(error.statusCode),
    );
    assert.equal(executor.count("C"), 0);
    const open = writableSessions();
    const request = {
      requestId: "legal-once",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("C")],
    };
    const first = await continueFromCommittedRound(store, parent.runId, request, {
      sessions: open.sessions, executor, resolveVersion: resolver(parent.versions),
    });
    const again = await continueFromCommittedRound(store, parent.runId, request, {
      sessions: open.sessions, executor, resolveVersion: resolver(parent.versions),
    });
    assert.equal(again.childRun.id, first.childRun.id);
    assert.equal(executor.count("C"), 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("revoke during C does not schedule dependent D and does not rerun", async () => {
  const dataDir = temporaryDataDir("round-continue-revoke-next");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const live = writableSessions();
    const hold = holdGate();
    const seen: string[] = [];
    const executor = {
      async execute(item: ContinueItemSpec) {
        seen.push(item.itemId);
        if (item.itemId === "C") await hold.wait();
        const content = `fresh:${item.itemId}`;
        return { content, sha256: createHash("sha256").update(content).digest("hex") };
      },
    };
    const request = {
      requestId: "revoke-during-c",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C"), spec("D", ["C"])],
    };
    const job = continueFromCommittedRound(store, parent.runId, request, {
      sessions: live.sessions,
      executor,
      resolveVersion: resolver(parent.versions),
    }).catch((error: unknown) => error);
    await hold.waiting;
    live.revoke();
    hold.release();
    const result = await job;
    assert.ok(result instanceof ContinueRoundError && [403, 409].includes(result.statusCode));
    assert.deepEqual(seen, ["C"]);
    const retry = await continueFromCommittedRound(store, parent.runId, request, {
      sessions: live.sessions,
      executor,
      resolveVersion: resolver(parent.versions),
    }).catch((error: unknown) => error);
    assert.ok(retry instanceof ContinueRoundError);
    assert.deepEqual(seen, ["C"]);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("without revocation C and D execute once and retry stays idempotent", async () => {
  const dataDir = temporaryDataDir("round-continue-revoke-next-control");
  const store = new EvolutionStore(dataDir);
  const executor = new CountingRoundExecutor(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const live = writableSessions();
    const request = {
      requestId: "control-cd",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C"), spec("D", ["C"])],
    };
    const first = await continueFromCommittedRound(store, parent.runId, request, {
      sessions: live.sessions, executor, resolveVersion: resolver(parent.versions),
    });
    const replay = await continueFromCommittedRound(store, parent.runId, request, {
      sessions: live.sessions, executor, resolveVersion: resolver(parent.versions),
    });
    assert.equal(replay.childRun.id, first.childRun.id);
    assert.equal(executor.count("C"), 1);
    assert.equal(executor.count("D"), 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a failed continue leaves no pending child and the same request stays failed", async () => {
  const dataDir = temporaryDataDir("round-continue-failed-child");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const request = {
      requestId: "req-failed-child",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    };
    const first = await continueFromCommittedRound(store, parent.runId, request, {
      resolveVersion: resolver(parent.versions),
      executor: {
        async execute() {
          throw new Error("synthetic artifact write failed");
        },
      },
    }).catch((error: unknown) => error);
    assert.ok(first instanceof ContinueRoundError);
    const runs = await store.listRuns("session-1");
    assert.equal(runs.some((run) => run.status === "pending" || run.status === "running"), false);
    assert.equal(runs.filter((run) => run.resumedFromRunId === parent.runId && run.status === "failed").length, 1);
    const retry = await continueFromCommittedRound(store, parent.runId, request, {
      resolveVersion: resolver(parent.versions),
      executor: new CountingRoundExecutor(dataDir),
    }).catch((error: unknown) => error);
    assert.ok(retry instanceof ContinueRoundError);
    assert.equal((await store.listRuns("session-1")).length, 2);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

async function withSingleWriteFailure(
  dataDir: string,
  match: (path: string, body: unknown) => boolean,
  run: () => Promise<void>,
): Promise<void> {
  const original = io.writeFile;
  let injected = false;
  io.writeFile = (async (path: unknown, data: unknown, ...args: unknown[]) => {
    if (!injected && String(path).startsWith(`${dataDir}/`) && typeof data === "string") {
      let body: unknown;
      try { body = JSON.parse(data); } catch { body = undefined; }
      if (match(String(path), body)) {
        injected = true;
        throw Object.assign(new Error("injected continue write failure"), { code: "EIO" });
      }
    }
    return (original as (...params: unknown[]) => Promise<void>)(path, data, ...args);
  }) as typeof original;
  syncBuiltinESMExports();
  try {
    await run();
    assert.equal(injected, true);
  } finally {
    io.writeFile = original;
    syncBuiltinESMExports();
  }
}

test("commit interruptions recover one child after a cold reopen", async () => {
  for (const mode of ["bind-child", "receipt", "finish-intent"] as const) {
    const dataDir = temporaryDataDir(`round-continue-commit-${mode}`);
    const store = new EvolutionStore(dataDir);
    try {
      const parent = await seedParent(dataDir, store, [
        publishedItem(spec("A"), "ver-a", "hash-a"),
        publishedItem(spec("B"), "ver-b", "hash-b"),
      ]);
      const request = {
        requestId: `req-commit-${mode}`,
        sessionId: "session-1",
        engineRound: 1,
        commitId: "c1",
        items: [spec("A"), spec("B"), spec("C")],
      };
      const executor = new CountingRoundExecutor();
      await withSingleWriteFailure(dataDir, (path, body) => {
        const value = body as { requestId?: string; status?: string; childRunId?: string; result?: unknown } | undefined;
        if (mode === "bind-child") return value?.requestId === request.requestId && value.status === "started" && Boolean(value.childRunId);
        if (mode === "receipt") return value?.requestId === request.requestId && Boolean(value.result);
        return value?.requestId === request.requestId && value.status === "done";
      }, async () => {
        await continueFromCommittedRound(store, parent.runId, request, {
          resolveVersion: resolver(parent.versions), executor,
        }).catch(() => undefined);
      });
      const cold = new EvolutionStore(dataDir);
      await cold.initialize();
      const retry = await continueFromCommittedRound(cold, parent.runId, request, {
        resolveVersion: resolver(parent.versions), executor,
      }).catch((error: unknown) => error);
      const children = (await cold.listRuns("session-1")).filter((run) => run.resumedFromRunId === parent.runId);
      assert.equal(children.length, 1, mode);
      assert.equal(["pending", "running"].includes(children[0]!.status), false, mode);
      assert.ok(executor.count("C") <= 1, mode);
      const intent = JSON.parse(await readFile(resolve(dataDir, "evolution", "continue-requests", `${request.requestId}.intent.json`), "utf8")) as { status: string };
      if (children[0]!.status === "succeeded") {
        assert.equal((retry as { childRun: { id: string } }).childRun.id, children[0]!.id, mode);
        assert.equal(intent.status, "done", mode);
        assert.equal(executor.count("C"), 1, mode);
      } else {
        assert.equal(children[0]!.status, "failed", mode);
        assert.equal(intent.status, "failed", mode);
        assert.ok(retry instanceof ContinueRoundError, mode);
      }
    } finally {
      await rm(dataDir, { force: true, recursive: true });
    }
  }
});

test("concurrent retries after a receipt interruption keep one successful child", async () => {
  const dataDir = temporaryDataDir("round-continue-commit-concurrent");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const request = {
      requestId: "req-commit-concurrent",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    };
    const executor = new CountingRoundExecutor();
    await withSingleWriteFailure(dataDir, (_path, body) => {
      const value = body as { requestId?: string; result?: unknown } | undefined;
      return value?.requestId === request.requestId && Boolean(value.result);
    }, async () => {
      await continueFromCommittedRound(store, parent.runId, request, {
        resolveVersion: resolver(parent.versions), executor,
      }).catch(() => undefined);
    });
    const cold = new EvolutionStore(dataDir);
    await cold.initialize();
    const retries = await Promise.all([
      continueFromCommittedRound(cold, parent.runId, request, { resolveVersion: resolver(parent.versions), executor }),
      continueFromCommittedRound(cold, parent.runId, request, { resolveVersion: resolver(parent.versions), executor }),
    ]);
    assert.equal(retries[0]!.childRun.id, retries[1]!.childRun.id);
    assert.equal(executor.count("C"), 1);
    assert.equal((await cold.listRuns("session-1")).filter((run) => run.resumedFromRunId === parent.runId).length, 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("revoke during commit recovery does not return the child or execute C again", async () => {
  const dataDir = temporaryDataDir("round-continue-commit-revoke");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const request = {
      requestId: "req-commit-revoke",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    };
    const executor = new CountingRoundExecutor();
    const live = writableSessions();
    await withSingleWriteFailure(dataDir, (_path, body) => {
      const value = body as { requestId?: string; result?: unknown } | undefined;
      return value?.requestId === request.requestId && Boolean(value.result);
    }, async () => {
      await continueFromCommittedRound(store, parent.runId, request, {
        sessions: live.sessions, resolveVersion: resolver(parent.versions), executor,
      }).catch(() => undefined);
    });
    live.revoke();
    const retry = await continueFromCommittedRound(store, parent.runId, request, {
      sessions: live.sessions, resolveVersion: resolver(parent.versions), executor,
    }).catch((error: unknown) => error);
    assert.ok(retry instanceof ContinueRoundError || retry instanceof Error);
    assert.equal(executor.count("C"), 1);
    assert.equal((await store.listRuns("session-1")).filter((run) => run.resumedFromRunId === parent.runId).length, 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("request ids once and once.child keep separate receipts in either order", async () => {
  for (const ids of [["once", "once.child"], ["once.child", "once"]] as const) {
    const dataDir = temporaryDataDir(`round-continue-ids-${ids[0]}`);
    const store = new EvolutionStore(dataDir);
    try {
      const parent = await seedParent(dataDir, store, [
        publishedItem(spec("A"), "ver-a", "hash-a"),
        publishedItem(spec("B"), "ver-b", "hash-b"),
      ]);
      const executor = new CountingRoundExecutor();
      const base = {
        sessionId: "session-1",
        engineRound: 1,
        commitId: "c1",
        items: [spec("A"), spec("B"), spec("C")],
      };
      const first = await continueFromCommittedRound(store, parent.runId, { ...base, requestId: ids[0] }, {
        resolveVersion: resolver(parent.versions), executor,
      });
      const second = await continueFromCommittedRound(store, parent.runId, { ...base, requestId: ids[1] }, {
        resolveVersion: resolver(parent.versions), executor,
      });
      const replayFirst = await continueFromCommittedRound(store, parent.runId, { ...base, requestId: ids[0] }, {
        resolveVersion: resolver(parent.versions), executor,
      });
      const replaySecond = await continueFromCommittedRound(store, parent.runId, { ...base, requestId: ids[1] }, {
        resolveVersion: resolver(parent.versions), executor,
      });
      assert.notEqual(first.childRun.id, second.childRun.id);
      assert.equal(replayFirst.childRun.id, first.childRun.id);
      assert.equal(replaySecond.childRun.id, second.childRun.id);
      assert.equal(executor.count("C"), 2);
    } finally {
      await rm(dataDir, { force: true, recursive: true });
    }
  }
});

test("a leftover child-link file does not block creating once.child", async () => {
  const dataDir = temporaryDataDir("round-continue-legacy-child-link-create");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const executor = new CountingRoundExecutor();
    await mkdir(resolve(dataDir, "evolution", "continue-requests"), { recursive: true });
    await writeFile(resolve(dataDir, "evolution", "continue-requests", "once.child.json"), `${JSON.stringify({
      format: "sd-evolve-continue-v1",
      requestId: "once",
      childRunId: "11111111-1111-4111-8111-111111111111",
    }, null, 2)}\n`, "utf8");
    const created = await continueFromCommittedRound(store, parent.runId, {
      requestId: "once.child",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    }, {
      resolveVersion: resolver(parent.versions), executor,
    });
    const replay = await continueFromCommittedRound(store, parent.runId, {
      requestId: "once.child",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    }, {
      resolveVersion: resolver(parent.versions), executor,
    });
    assert.equal(replay.childRun.id, created.childRun.id);
    assert.equal(executor.count("C"), 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a leftover child-link file does not hide a valid once.child receipt", async () => {
  const dataDir = temporaryDataDir("round-continue-legacy-child-link");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const executor = new CountingRoundExecutor();
    const childReq = {
      requestId: "once.child",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    };
    const first = await continueFromCommittedRound(store, parent.runId, childReq, {
      resolveVersion: resolver(parent.versions), executor,
    });
    await writeFile(resolve(dataDir, "evolution", "continue-requests", "once.child.json"), `${JSON.stringify({
      format: "sd-evolve-continue-v1",
      requestId: "once",
      childRunId: first.childRun.id,
    }, null, 2)}\n`, "utf8");
    const replay = await continueFromCommittedRound(store, parent.runId, childReq, {
      resolveVersion: resolver(parent.versions), executor,
    });
    assert.equal(replay.childRun.id, first.childRun.id);
    assert.equal(executor.count("C"), 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("concurrent once and once.child each keep one child", async () => {
  const dataDir = temporaryDataDir("round-continue-ids-concurrent");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const executor = new CountingRoundExecutor();
    const base = {
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    };
    const [once, child] = await Promise.all([
      continueFromCommittedRound(store, parent.runId, { ...base, requestId: "once" }, {
        resolveVersion: resolver(parent.versions), executor,
      }),
      continueFromCommittedRound(store, parent.runId, { ...base, requestId: "once.child" }, {
        resolveVersion: resolver(parent.versions), executor,
      }),
    ]);
    assert.notEqual(once.childRun.id, child.childRun.id);
    assert.equal(executor.count("C"), 2);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("cold retry after create links the preallocated child and leaves no pending run", async () => {
  const dataDir = temporaryDataDir("round-continue-prealloc-cold");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const childRunId = "11111111-1111-4111-8111-111111111111";
    await store.createRun({
      id: childRunId,
      goal: goal("stub"),
      sessionId: "session-1",
      projectId: "project-1",
      resumedFromRunId: parent.runId,
    });
    const request = {
      requestId: "req-prealloc-cold",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    };
    await mkdir(resolve(dataDir, "evolution", "continue-requests"), { recursive: true });
    await writeFile(resolve(dataDir, "evolution", "continue-requests", "req-prealloc-cold.intent.json"), `${JSON.stringify({
      format: "sd-evolve-continue-v1",
      requestId: request.requestId,
      identity: JSON.stringify({
        parentRunId: parent.runId,
        sessionId: request.sessionId,
        engineRound: request.engineRound,
        commitId: request.commitId,
        items: request.items,
      }),
      status: "started",
      childRunId,
    }, null, 2)}\n`, "utf8");
    const cold = new EvolutionStore(dataDir);
    await cold.initialize();
    const retry = await continueFromCommittedRound(cold, parent.runId, request, {
      resolveVersion: resolver(parent.versions),
      executor: new CountingRoundExecutor(),
    }).catch((error: unknown) => error);
    assert.ok(retry instanceof ContinueRoundError);
    const child = await cold.readRun(childRunId);
    assert.equal(child?.status, "failed");
    const intent = JSON.parse(await readFile(resolve(dataDir, "evolution", "continue-requests", "req-prealloc-cold.intent.json"), "utf8")) as {
      status: string;
      childRunId?: string;
    };
    assert.equal(intent.status, "failed");
    assert.equal(intent.childRunId, childRunId);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("revoke during cold recovery of a preallocated child does not execute C", async () => {
  const dataDir = temporaryDataDir("round-continue-prealloc-revoke");
  const store = new EvolutionStore(dataDir);
  try {
    const parent = await seedParent(dataDir, store, [
      publishedItem(spec("A"), "ver-a", "hash-a"),
      publishedItem(spec("B"), "ver-b", "hash-b"),
    ]);
    const childRunId = "22222222-2222-4222-8222-222222222222";
    await store.createRun({
      id: childRunId,
      goal: goal("stub"),
      sessionId: "session-1",
      projectId: "project-1",
      resumedFromRunId: parent.runId,
    });
    const request = {
      requestId: "req-prealloc-revoke",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [spec("A"), spec("B"), spec("C")],
    };
    await mkdir(resolve(dataDir, "evolution", "continue-requests"), { recursive: true });
    await writeFile(resolve(dataDir, "evolution", "continue-requests", "req-prealloc-revoke.intent.json"), `${JSON.stringify({
      format: "sd-evolve-continue-v1",
      requestId: request.requestId,
      identity: JSON.stringify({
        parentRunId: parent.runId,
        sessionId: request.sessionId,
        engineRound: request.engineRound,
        commitId: request.commitId,
        items: request.items,
      }),
      status: "started",
      childRunId,
    }, null, 2)}\n`, "utf8");
    const live = writableSessions();
    live.revoke();
    const executor = new CountingRoundExecutor();
    const retry = await continueFromCommittedRound(store, parent.runId, request, {
      sessions: live.sessions,
      resolveVersion: resolver(parent.versions),
      executor,
    }).catch((error: unknown) => error);
    assert.ok(retry instanceof ContinueRoundError);
    assert.equal(executor.count("C"), 0);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});
