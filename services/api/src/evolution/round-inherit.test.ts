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
 * E05: inheritance is accepted by executor-side counts and verified bytes.
 *
 * After A and B finish and stay unchanged, a continuation may execute C once.
 * C must receive the verified A and B contents and persist the executor output.
 * Disabling retrieval, reopening the store, and importing a writable copy must
 * keep the same counts and bytes. A crash before the child receipt is written
 * can only see the previous complete parent manifest.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import io, { mkdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";

import type { EvolveGoal } from "@sciencediscovery/schema";

import { exportEvolveRuns, restoreEvolveRuns } from "./package.js";
import { RoundCommitLog, type RoundManifestItem } from "./round-commit.js";
import {
  CountingRoundExecutor,
  ContinueRoundError,
  continueFromCommittedRound,
  writeRoundVersion,
  writeScopedRoundVersion,
  type ContinueItemSpec,
  type RoundItemExecutionContext,
} from "./round-continue.js";
import {
  collectManifestArtifacts,
  hashRoundArtifact,
  readLineageArtifactContent,
  roundArtifactPath,
  writeRoundArtifact,
} from "./round-artifact.js";
import { publishRoundManifest, readLastCompleteManifest } from "./round-manifest.js";
import { EvolutionStore } from "./store.js";

function temporaryDataDir(name: string): string {
  return resolve(process.cwd(), ".tmp", `${name}-${Date.now()}-${process.pid}`);
}

function goal(): EvolveGoal {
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

function spec(itemId: string): ContinueItemSpec {
  return {
    itemId,
    inputDigest: `digest-${itemId}`,
    programVersion: "prog-1",
    modelVersion: "model-1",
    configDigest: "cfg-1",
    randomness: "seed-0",
    dependsOn: [],
  };
}

function publishedItem(itemId: string, versionId: string, sha256: string): RoundManifestItem {
  return { ...spec(itemId), status: "completed", versionId, sha256 };
}

async function seedRoundOne(dataDir: string, store: EvolutionStore, sessionId: string): Promise<string> {
  await store.initialize();
  const run = await store.createRun({ goal: goal(), sessionId, projectId: "project-1" });
  const accepted = await new RoundCommitLog(dataDir).accept(run.id, {
    type: "round_completed", engineRound: 1, commitId: "c1",
  }, 4);
  assert.equal(accepted.accepted, true);
  if (!accepted.accepted) throw new Error("round one was not accepted");
  await writeRoundVersion(dataDir, { versionId: "ver-a", sha256: "hash-a" });
  await writeRoundVersion(dataDir, { versionId: "ver-b", sha256: "hash-b" });
  const published = await publishRoundManifest(dataDir, accepted.commit, [
    publishedItem("A", "ver-a", "hash-a"),
    publishedItem("B", "ver-b", "hash-b"),
  ], async (versionId) => {
    if (versionId === "ver-a") return { versionId, sha256: "hash-a" };
    if (versionId === "ver-b") return { versionId, sha256: "hash-b" };
    return undefined;
  });
  assert.equal(published.published, true);
  await store.finishRun(run.id, "succeeded");
  return run.id;
}

async function continueAbc(
  store: EvolutionStore,
  parentRunId: string,
  sessionId: string,
  requestId: string,
  retrievalEnabled: boolean,
) {
  const executor = new CountingRoundExecutor(store.dataDir);
  const result = await continueFromCommittedRound(store, parentRunId, {
    requestId,
    sessionId,
    engineRound: 1,
    commitId: "c1",
    retrievalEnabled,
    items: [spec("A"), spec("B"), spec("C")],
  }, { executor });
  return { executor, result };
}

test("A and B stay at 0 new executions and C runs once, including after retrieval is disabled", async () => {
  const dataDir = temporaryDataDir("round-inherit-counts");
  const store = new EvolutionStore(dataDir);
  try {
    const parentId = await seedRoundOne(dataDir, store, "session-1");
    const enabled = await continueAbc(store, parentId, "session-1", "req-e05-on", true);
    assert.equal(enabled.executor.count("A"), 0);
    assert.equal(enabled.executor.count("B"), 0);
    assert.equal(enabled.executor.count("C"), 1);

    const disabled = await continueAbc(store, parentId, "session-1", "req-e05-off", false);
    assert.equal(disabled.result.retrievalEnabled, false);
    assert.equal(disabled.executor.count("A"), 0);
    assert.equal(disabled.executor.count("B"), 0);
    assert.equal(disabled.executor.count("C"), 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a cold reopen of the same data directory keeps the inheritance counts", async () => {
  const dataDir = temporaryDataDir("round-inherit-cold");
  try {
    const first = new EvolutionStore(dataDir);
    const parentId = await seedRoundOne(dataDir, first, "session-1");
    const reopened = new EvolutionStore(dataDir);
    const continued = await continueAbc(reopened, parentId, "session-1", "req-e05-cold", false);
    assert.equal(continued.executor.count("A"), 0);
    assert.equal(continued.executor.count("B"), 0);
    assert.equal(continued.executor.count("C"), 1);
    assert.equal((await readLastCompleteManifest(dataDir, parentId))?.commitId, "c1");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a writable imported copy keeps the same counts after retrieval is disabled", async () => {
  const sourceDir = temporaryDataDir("round-inherit-copy-source");
  const copyDir = temporaryDataDir("round-inherit-copy-target");
  const source = new EvolutionStore(sourceDir);
  const copy = new EvolutionStore(copyDir);
  try {
    const parentId = await seedRoundOne(sourceDir, source, "session-source");
    const packed = await exportEvolveRuns(source, ["session-source"]);
    const restored = await restoreEvolveRuns(
      copy,
      { sessionId: "session-copy", projectId: "project-copy", writableCopy: true },
      { runs: packed.runs },
    );
    const localId = restored.runIds.get(parentId)!;
    const copyScope = (await copy.readRun(localId))!.researchScopeId!;
    const blocked = await continueAbc(copy, localId, "session-copy", "req-e05-copy-missing", false);
    assert.deepEqual(blocked.result.reused, []);
    assert.equal(blocked.executor.count("A"), 1);
    assert.equal(blocked.executor.count("B"), 1);

    await writeScopedRoundVersion(copyDir, copyScope, { versionId: "ver-a", sha256: "hash-a" });
    await writeScopedRoundVersion(copyDir, copyScope, { versionId: "ver-b", sha256: "hash-b" });
    const continued = await continueAbc(copy, localId, "session-copy", "req-e05-copy", false);
    assert.equal(continued.executor.count("A"), 0);
    assert.equal(continued.executor.count("B"), 0);
    assert.equal(continued.executor.count("C"), 1);
    assert.equal(continued.result.childRun.sessionId, "session-copy");
  } finally {
    await rm(sourceDir, { force: true, recursive: true });
    await rm(copyDir, { force: true, recursive: true });
  }
});

test("an unpublished leftover round cannot replace the last complete parent", async () => {
  const dataDir = temporaryDataDir("round-inherit-recover");
  const store = new EvolutionStore(dataDir);
  try {
    const parentId = await seedRoundOne(dataDir, store, "session-1");
    const leftoverDir = resolve(dataDir, "evolution", "runs", parentId, "round-manifests");
    await mkdir(leftoverDir, { recursive: true });
    await writeFile(resolve(leftoverDir, "2-c2.json"), "{", "utf8");
    const continued = await continueAbc(store, parentId, "session-1", "req-e05-recover", false);
    assert.equal(continued.executor.count("A"), 0);
    assert.equal(continued.executor.count("B"), 0);
    assert.equal(continued.executor.count("C"), 1);
    assert.equal((await readLastCompleteManifest(dataDir, parentId))?.commitId, "c1");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

function digest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function fileSpec(itemId: string, dependsOn: string[] = [], inputDigest = `digest-${itemId}`): ContinueItemSpec {
  return {
    itemId,
    inputDigest,
    programVersion: "prog-1",
    modelVersion: "model-1",
    configDigest: "cfg-1",
    randomness: "seed-0",
    dependsOn,
  };
}

async function seedFileParent(
  dataDir: string,
  store: EvolutionStore,
  sessionId: string,
  contents: Record<string, string>,
): Promise<string> {
  await store.initialize();
  const run = await store.createRun({ goal: goal(), sessionId, projectId: "project-1" });
  const accepted = await new RoundCommitLog(dataDir).accept(run.id, {
    type: "round_completed", engineRound: 1, commitId: "c1",
  }, 4);
  assert.equal(accepted.accepted, true);
  if (!accepted.accepted) throw new Error("file parent was not accepted");
  const items: RoundManifestItem[] = [];
  for (const [itemId, content] of Object.entries(contents)) {
    const versionId = `ver-${run.id}-${itemId}`;
    const written = await writeRoundArtifact(dataDir, run.id, versionId, content);
    items.push({
      ...fileSpec(itemId),
      status: "completed",
      versionId: written.versionId,
      sha256: written.sha256,
      artifactSource: "file",
    });
  }
  const published = await publishRoundManifest(dataDir, accepted.commit, items, async (versionId) => {
    const item = items.find((entry) => entry.versionId === versionId);
    return item?.sha256 ? { versionId, sha256: item.sha256 } : undefined;
  });
  assert.equal(published.published, true);
  await store.finishRun(run.id, "succeeded");
  return run.id;
}

function contentExecutor() {
  const calls: string[] = [];
  const outputs = new Map<string, string>();
  return {
    calls,
    outputs,
    executor: {
      async execute(item: ContinueItemSpec, context?: RoundItemExecutionContext) {
        calls.push(item.itemId);
        const payload = (context?.inputs ?? []).map((input) => {
          assert.equal(typeof input.content, "string");
          assert.equal(hashRoundArtifact(input.content!), input.sha256);
          return input.content;
        }).join("|");
        const content = `${item.itemId}=${payload}`;
        outputs.set(item.itemId, content);
        return { content, sha256: digest(content) };
      },
    },
  };
}

async function readItemContent(store: EvolutionStore, runId: string, itemId: string): Promise<{ content: string; sha256: string }> {
  const last = await readLastCompleteManifest(store.dataDir, runId);
  const item = last?.items.find((entry) => entry.itemId === itemId);
  assert.ok(item?.versionId && item.sha256);
  const content = await readLineageArtifactContent(store, runId, item!.versionId!);
  assert.equal(typeof content, "string");
  return { content: content!, sha256: item!.sha256! };
}

test("synthetic continue writes executor bytes from verified A and B into C and D", async () => {
  const dataDir = temporaryDataDir("round-inherit-bytes");
  const store = new EvolutionStore(dataDir);
  try {
    const parentId = await seedFileParent(dataDir, store, "session-1", { A: "alpha", B: "beta" });
    const first = contentExecutor();
    const continued = await continueFromCommittedRound(store, parentId, {
      requestId: "req-bytes-c",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [fileSpec("A"), fileSpec("B"), fileSpec("C", ["A", "B"])],
    }, { executor: first.executor });
    assert.deepEqual(first.calls, ["C"]);
    assert.deepEqual(continued.executionCounts, { A: 0, B: 0, C: 1 });
    const childC = await readItemContent(store, continued.childRun.id, "C");
    assert.equal(childC.content, "C=alpha|beta");
    assert.equal(childC.sha256, digest(childC.content));
    assert.equal((await readItemContent(store, continued.childRun.id, "A")).content, "alpha");
    assert.equal((await readItemContent(store, continued.childRun.id, "B")).content, "beta");

    const second = contentExecutor();
    const next = await continueFromCommittedRound(store, continued.childRun.id, {
      requestId: "req-bytes-d",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c-req-bytes-c",
      items: [fileSpec("A"), fileSpec("B"), fileSpec("C", ["A", "B"]), fileSpec("D", ["C"])],
    }, { executor: second.executor });
    assert.deepEqual(second.calls, ["D"]);
    assert.deepEqual(next.executionCounts, { A: 0, B: 0, C: 0, D: 1 });
    const childD = await readItemContent(store, next.childRun.id, "D");
    assert.equal(childD.content, "D=C=alpha|beta");
    assert.equal(childD.sha256, digest(childD.content));
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("changing B recomputes only B and dependents and rewrites their bytes", async () => {
  const dataDir = temporaryDataDir("round-inherit-bytes-changed-b");
  const store = new EvolutionStore(dataDir);
  try {
    const parentId = await seedFileParent(dataDir, store, "session-1", { A: "alpha", B: "beta" });
    const first = contentExecutor();
    const continued = await continueFromCommittedRound(store, parentId, {
      requestId: "req-bytes-base",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [fileSpec("A"), fileSpec("B"), fileSpec("C", ["B"]), fileSpec("D", ["C"])],
    }, { executor: first.executor });
    assert.deepEqual(first.calls, ["C", "D"]);
    const changed = contentExecutor();
    const next = await continueFromCommittedRound(store, continued.childRun.id, {
      requestId: "req-bytes-changed-b",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c-req-bytes-base",
      items: [fileSpec("A"), fileSpec("B", [], "digest-B-changed"), fileSpec("C", ["B"]), fileSpec("D", ["C"])],
    }, { executor: changed.executor });
    assert.deepEqual(changed.calls, ["B", "C", "D"]);
    assert.deepEqual(next.executionCounts, { A: 0, B: 1, C: 1, D: 1 });
    assert.equal((await readItemContent(store, next.childRun.id, "A")).content, "alpha");
    assert.equal((await readItemContent(store, next.childRun.id, "B")).content, "B=");
    assert.equal((await readItemContent(store, next.childRun.id, "C")).content, "C=B=");
    assert.equal((await readItemContent(store, next.childRun.id, "D")).content, "D=C=B=");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("replay, cold reopen and retrieval switches keep the same child bytes", async () => {
  for (const retrievalEnabled of [false, true]) {
    const dataDir = temporaryDataDir(`round-inherit-bytes-replay-${retrievalEnabled}`);
    const store = new EvolutionStore(dataDir);
    try {
      const parentId = await seedFileParent(dataDir, store, "session-1", { A: "alpha", B: "beta" });
      const runner = contentExecutor();
      const request = {
        requestId: `req-bytes-replay-${retrievalEnabled}`,
        sessionId: "session-1",
        engineRound: 1,
        commitId: "c1",
        retrievalEnabled,
        items: [fileSpec("A"), fileSpec("B"), fileSpec("C", ["A", "B"])],
      };
      const first = await continueFromCommittedRound(store, parentId, request, { executor: runner.executor });
      const cold = new EvolutionStore(dataDir);
      await cold.initialize();
      const replay = await continueFromCommittedRound(cold, parentId, request, { executor: runner.executor });
      assert.equal(replay.childRun.id, first.childRun.id);
      assert.deepEqual(runner.calls, ["C"]);
      const stored = await readItemContent(cold, first.childRun.id, "C");
      assert.equal(stored.content, "C=alpha|beta");
      assert.equal(stored.sha256, digest(stored.content));
    } finally {
      await rm(dataDir, { force: true, recursive: true });
    }
  }
});

test("a writable copy detached from the original directory still hands C bytes to D", async () => {
  const sourceDir = temporaryDataDir("round-inherit-bytes-copy-source");
  const copyDir = temporaryDataDir("round-inherit-bytes-copy-target");
  const source = new EvolutionStore(sourceDir);
  const copy = new EvolutionStore(copyDir);
  try {
    const parentId = await seedFileParent(sourceDir, source, "session-source", { A: "alpha", B: "beta" });
    const first = contentExecutor();
    const continued = await continueFromCommittedRound(source, parentId, {
      requestId: "req-bytes-copy-c",
      sessionId: "session-source",
      engineRound: 1,
      commitId: "c1",
      items: [fileSpec("A"), fileSpec("B"), fileSpec("C", ["A", "B"])],
    }, { executor: first.executor });
    const packed = await exportEvolveRuns(source, ["session-source"]);
    const restored = await restoreEvolveRuns(
      copy,
      { sessionId: "session-copy", projectId: "project-copy", writableCopy: true },
      { runs: packed.runs },
    );
    const copyChildId = restored.runIds.get(continued.childRun.id)!;
    await rename(resolve(sourceDir, "evolution", "runs", parentId), resolve(sourceDir, `offline-${parentId}`));
    await rename(resolve(sourceDir, "evolution", "runs", continued.childRun.id), resolve(sourceDir, `offline-${continued.childRun.id}`));
    const next = contentExecutor();
    const result = await continueFromCommittedRound(copy, copyChildId, {
      requestId: "req-bytes-copy-d",
      sessionId: "session-copy",
      engineRound: 1,
      commitId: "c-req-bytes-copy-c",
      items: [fileSpec("A"), fileSpec("B"), fileSpec("C", ["A", "B"]), fileSpec("D", ["C"])],
    }, { executor: next.executor });
    assert.deepEqual(next.calls, ["D"]);
    assert.equal((await readItemContent(copy, result.childRun.id, "C")).content, "C=alpha|beta");
    assert.equal((await readItemContent(copy, result.childRun.id, "D")).content, "D=C=alpha|beta");
  } finally {
    await rm(sourceDir, { force: true, recursive: true });
    await rm(copyDir, { force: true, recursive: true });
  }
});

test("missing or mismatched executor output cannot be marked successful", async () => {
  const dataDir = temporaryDataDir("round-inherit-bytes-reject");
  const store = new EvolutionStore(dataDir);
  try {
    const parentId = await seedFileParent(dataDir, store, "session-1", { A: "alpha", B: "beta" });
    const request = {
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [fileSpec("A"), fileSpec("B"), fileSpec("C", ["A", "B"])],
    };
    await assert.rejects(
      () => continueFromCommittedRound(store, parentId, { ...request, requestId: "req-bytes-missing" }, {
        executor: { async execute() { return { content: undefined as unknown as string, sha256: "00" }; } },
      }),
      (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 409,
    );
    await assert.rejects(
      () => continueFromCommittedRound(store, parentId, { ...request, requestId: "req-bytes-mismatch" }, {
        executor: { async execute() { return { content: "C=alpha|beta", sha256: "00" }; } },
      }),
      (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 409,
    );
    const children = (await store.listRuns("session-1")).filter((run) => run.resumedFromRunId === parentId);
    assert.equal(children.every((run) => run.status !== "succeeded"), true);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("revoke while collecting C inputs starts only B", async () => {
  for (const retrievalEnabled of [false, true]) {
    const dataDir = temporaryDataDir(`round-inherit-guard-revoke-${retrievalEnabled}`);
    const store = new EvolutionStore(dataDir);
    const read = io.readFile;
    try {
      const parentId = await seedFileParent(dataDir, store, "session-1", { A: "alpha", B: "beta" });
      const parentA = roundArtifactPath(dataDir, parentId, `ver-${parentId}-A`);
      const calls: string[] = [];
      let revoked = false;
      const sessions = {
        assertSessionWritable(id: string) {
          if (revoked) throw new Error("revoked");
          return { id, projectId: "project-1" };
        },
      };
      io.readFile = (async (...args: Parameters<typeof read>) => {
        const value = await read(...args);
        if (String(args[0]) === parentA && calls.join(",") === "B") revoked = true;
        return value;
      }) as typeof read;
      syncBuiltinESMExports();
      await assert.rejects(
        () => continueFromCommittedRound(store, parentId, {
          requestId: `req-guard-revoke-${retrievalEnabled}`,
          sessionId: "session-1",
          engineRound: 1,
          commitId: "c1",
          retrievalEnabled,
          items: [fileSpec("A"), fileSpec("B", [], "digest-B-changed"), fileSpec("C", ["A", "B"]), fileSpec("D", ["C"])],
        }, {
          sessions,
          executor: {
            async execute(item) {
              calls.push(item.itemId);
              const content = item.itemId === "B" ? "new-B" : `${item.itemId}-out`;
              return { content, sha256: digest(content) };
            },
          },
        }),
        (error: unknown) => error instanceof ContinueRoundError,
      );
      assert.equal(revoked, true);
      assert.deepEqual(calls, ["B"]);
      const children = (await store.listRuns("session-1")).filter((run) => run.resumedFromRunId === parentId);
      assert.equal(children.every((run) => run.status !== "succeeded"), true);
    } finally {
      io.readFile = read;
      syncBuiltinESMExports();
      await rm(dataDir, { force: true, recursive: true });
    }
  }
});

test("a missing child C file cannot publish success and cold retry stays failed", async () => {
  for (const retrievalEnabled of [false, true]) {
    const dataDir = temporaryDataDir(`round-inherit-guard-lost-${retrievalEnabled}`);
    const store = new EvolutionStore(dataDir);
    try {
      const parentId = await seedFileParent(dataDir, store, "session-1", { A: "alpha", B: "beta" });
      const request = {
        requestId: `req-guard-lost-${retrievalEnabled}`,
        sessionId: "session-1",
        engineRound: 1,
        commitId: "c1",
        retrievalEnabled,
        items: [fileSpec("A"), fileSpec("B"), fileSpec("C", ["A", "B"]), fileSpec("D", ["C"])],
      };
      await assert.rejects(
        () => continueFromCommittedRound(store, parentId, request, {
          executor: {
            async execute(item, context) {
              if (item.itemId === "C") {
                const content = "C=alpha|beta";
                return { content, sha256: digest(content) };
              }
              const child = (await store.listRuns("session-1")).find((run) => run.resumedFromRunId === parentId)!;
              await unlink(roundArtifactPath(dataDir, child.id, context!.inputs[0]!.versionId));
              return { content: `D=${context!.inputs[0]!.content}` };
            },
          },
        }),
        (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 409,
      );
      const failed = (await store.listRuns("session-1")).filter((run) => run.resumedFromRunId === parentId);
      assert.equal(failed.every((run) => run.status !== "succeeded"), true);
      const cold = new EvolutionStore(dataDir);
      await cold.initialize();
      await assert.rejects(
        () => continueFromCommittedRound(cold, parentId, request, {
          executor: { async execute() { return { content: "should-not-run" }; } },
        }),
        (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 409,
      );
      const children = (await cold.listRuns("session-1")).filter((run) => run.resumedFromRunId === parentId);
      assert.equal(children.every((run) => run.status !== "succeeded"), true);
    } finally {
      await rm(dataDir, { force: true, recursive: true });
    }
  }
});

test("an explicit empty digest is rejected and an omitted digest is still accepted", async () => {
  const dataDir = temporaryDataDir("round-inherit-guard-digest");
  const store = new EvolutionStore(dataDir);
  try {
    const parentId = await seedFileParent(dataDir, store, "session-1", { A: "alpha", B: "beta" });
    const request = {
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [fileSpec("A"), fileSpec("B"), fileSpec("C", ["A", "B"])],
    };
    await assert.rejects(
      () => continueFromCommittedRound(store, parentId, { ...request, requestId: "req-guard-empty-digest" }, {
        executor: {
          async execute() {
            return { content: "C=alpha|beta", sha256: "" };
          },
        },
      }),
      (error: unknown) => error instanceof ContinueRoundError && error.statusCode === 409,
    );
    const omitted = await continueFromCommittedRound(store, parentId, { ...request, requestId: "req-guard-omit-digest" }, {
      executor: {
        async execute(_item, context) {
          const payload = (context?.inputs ?? []).map((input) => input.content).join("|");
          return { content: `C=${payload}` };
        },
      },
    });
    assert.equal(omitted.childRun.status, "succeeded");
    assert.equal((await readItemContent(store, omitted.childRun.id, "C")).content, "C=alpha|beta");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("invalid UTF-8 bytes recompute A and legal Unicode text stays reusable", async () => {
  const dataDir = temporaryDataDir("round-inherit-guard-decode");
  const store = new EvolutionStore(dataDir);
  try {
    const legal = `alpha-${String.fromCharCode(65533)}\nbeta`;
    const parentId = await seedFileParent(dataDir, store, "session-1", { A: legal, B: "beta\n" });
    const intact = contentExecutor();
    const reused = await continueFromCommittedRound(store, parentId, {
      requestId: "req-guard-unicode",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [fileSpec("A"), fileSpec("B"), fileSpec("C", ["A", "B"])],
    }, { executor: intact.executor });
    assert.deepEqual(intact.calls, ["C"]);
    assert.equal((await readItemContent(store, reused.childRun.id, "A")).content, legal);

    const damagedId = await seedFileParent(dataDir, store, "session-1", {
      A: `sample-${String.fromCharCode(65533)}`,
      B: "beta",
    });
    await writeFile(
      roundArtifactPath(dataDir, damagedId, `ver-${damagedId}-A`),
      Buffer.concat([Buffer.from("sample-"), Buffer.of(0xff)]),
    );
    const repaired = contentExecutor();
    const continued = await continueFromCommittedRound(store, damagedId, {
      requestId: "req-guard-decode",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: [fileSpec("A"), fileSpec("B"), fileSpec("C", ["A", "B"])],
    }, { executor: repaired.executor });
    assert.equal(repaired.calls.includes("A"), true);
    assert.equal((await readItemContent(store, continued.childRun.id, "A")).content, "A=");
    const exported = await collectManifestArtifacts(store, damagedId, [`ver-${damagedId}-A`]);
    assert.deepEqual(exported, []);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});
