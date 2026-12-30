// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0

/**
 * IDEA-PERSIST-02 (R layer): changing global Idea Tree settings leaves an
 * existing research snapshot, tree and stages untouched; a later research uses
 * the new defaults; restarting the real API keeps both without rewriting old
 * data or leaving partial writes. Only the model provider is deterministic:
 * the API, Runner, Hyperbot tool loop, Python research engine, persistence and
 * Desktop UI are the real stack.
 */
import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

import { expect, type TestInfo } from "@playwright/test";

import type { JourneyFixture } from "../../../test/helpers/journeys.ts";
import { restartRealApi } from "../../../test/helpers/desktop-real-stack.ts";
import {
  cleanupIdeaJourney,
  createIdeaJourney,
  ideaTreeSettings,
  openProjectSession,
  putIdeaTreeSettings,
  readJson,
  requireHyperbotStack,
  researchList,
  researchView,
  restoreIdeaTreeSettings,
  startIdeaResearch,
  test,
} from "./idea-tree-persist-support.ts";

const BASELINE_SETTINGS = {
  templateId: "scientific-hypothesis-general/v1",
  explorationIntensity: "quick",
  scoreDirection: "maximize",
  maxDepth: 2,
  maxNodes: 20,
  maxTokens: 300_000,
} as const;
const CHANGED_SETTINGS = { maxDepth: 3, maxNodes: 30, maxTokens: 350_000 } as const;
const TASK_A = "旧设置：评估低成本铁催化剂在近中性水处理中的回收与金属浸出";
const TASK_B = "新设置：评估铁基催化剂回收率与浸出风险";

type Json = Record<string, any>;

interface FileRecord {
  sha256: string;
  size: string;
  mtimeNs: string;
}

interface DirectorySnapshot {
  dirs: string[];
  files: Record<string, FileRecord>;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>).sort().map(key => [key, canonical((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

function digest(value: unknown): string {
  return sha256(JSON.stringify(canonical(value)));
}

/** Same top-scoring rule as the Desktop 推荐 marker; derived only from the view. */
function recommendedIds(view: Json): string[] {
  const direction = view.research.settings?.scoreDirection === "minimize" ? "minimize" : "maximize";
  const scored = (view.graph.nodes as Json[]).filter((node) =>
    node.kind !== "direction"
    && node.status === "done"
    && node.searchStatus !== "pruned"
    && node.score !== null
    && Number.isFinite(node.score));
  if (scored.length === 0) return [];
  const sorted = [...scored].sort((a, b) => direction === "minimize" ? a.score - b.score : b.score - a.score);
  const topCount = Math.min(3, Math.max(1, Math.ceil(sorted.length / 2)));
  return sorted.slice(0, topCount).map(node => String(node.id)).sort();
}

function viewSnapshot(view: Json): Json {
  const nodes = (view.graph.nodes as Json[]).map((node) => ({
    id: node.id,
    parentId: node.parentId ?? null,
    kind: node.kind ?? null,
    depth: node.depth,
    hypothesis: node.hypothesis,
    status: node.status,
    searchStatus: node.searchStatus,
    score: node.score,
    childrenIds: node.childrenIds ?? [],
    stages: node.stages ?? null,
    artifactRefs: node.artifactRefs ?? [],
    completedResultHandle: node.completedResultHandle ?? null,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
  }));
  const research = view.research as Json;
  return {
    research: {
      id: research.id,
      status: research.status,
      phase: research.phase,
      round: research.round,
      batch: research.batch,
      batchCompleted: research.batchCompleted,
      tokens: research.tokens,
      usageKnown: research.usageKnown,
      pendingStop: research.pendingStop ?? null,
      reason: research.reason,
      modelId: research.modelId,
      currentNodeId: research.currentNodeId ?? null,
      settings: research.settings,
      template: research.template ?? null,
      createdAt: research.createdAt,
      updatedAt: research.updatedAt,
      activities: (research.activities ?? []).map((activity: Json) => ({
        role: activity.role,
        nodeId: activity.nodeId ?? null,
        round: activity.round,
        status: activity.status,
        startedAt: activity.startedAt,
        finishedAt: activity.finishedAt ?? null,
        error: activity.error ?? null,
      })),
    },
    graph: {
      treeId: view.graph.treeId,
      revision: view.graph.revision,
      objective: view.graph.objective,
      nodes,
      edges: view.graph.edges,
    },
    recommended: recommendedIds(view),
  };
}

async function readDirectory(root: string): Promise<DirectorySnapshot> {
  const dirs: string[] = [];
  const files: Record<string, FileRecord> = {};
  const walk = async (directory: string, prefix: string): Promise<void> => {
    dirs.push(prefix || ".");
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(full, relative);
        continue;
      }
      const info = await stat(full, { bigint: true });
      const bytes = await readFile(full);
      files[relative] = {
        sha256: sha256(bytes),
        size: info.size.toString(),
        mtimeNs: info.mtimeNs.toString(),
      };
    }
  };
  await walk(root, "");
  return { dirs: dirs.sort(), files };
}

function assertDirectoryLayout(snapshot: DirectorySnapshot, researchIds: string[]): void {
  expect(snapshot.dirs).toEqual([".", ".summaries"]);
  const expected = [
    ...researchIds.map(id => `${id}.json`),
    ...researchIds.map(id => `.summaries/${id}.json`),
  ].sort();
  expect(Object.keys(snapshot.files).sort()).toEqual(expected);
}

async function assertSummaryMarker(sessionDirectory: string, researchId: string): Promise<void> {
  const documentPath = join(sessionDirectory, `${researchId}.json`);
  const summaryPath = join(sessionDirectory, ".summaries", `${researchId}.json`);
  const raw = await readFile(summaryPath, "utf8");
  const marker = /"size"\s*:\s*(\d+)\s*,\s*"mtimeNs"\s*:\s*(\d+)/u.exec(raw);
  if (!marker) throw new Error(`summary ${researchId} must carry a _document marker`);
  const info = await stat(documentPath, { bigint: true });
  expect(BigInt(marker[1]!)).toBe(info.size);
  expect(BigInt(marker[2]!)).toBe(info.mtimeNs);
  const summary = JSON.parse(raw) as Json;
  expect(summary.id).toBe(researchId);
  expect(summary.status).toBe("completed");
}

function proposeDepths(stub: { requests: Array<{ payload: any }> }, from = 0): number[] {
  return stub.requests.slice(from)
    .filter(request => request.payload?.maximumCandidates)
    .map(request => Number(request.payload.maxDepth));
}

async function waitForIdleRuns(page: Parameters<typeof readJson>[0], sessionId: string, timeout = 120_000): Promise<void> {
  await expect.poll(async () => {
    const runs = await readJson<Json[]>(page, `/api/sessions/${encodeURIComponent(sessionId)}/runs`);
    return runs.filter(run => run.status === "queued" || run.status === "running").length;
  }, { timeout, intervals: [500, 1_000, 2_000] }).toBe(0);
}

async function restartStack(page: Parameters<typeof readJson>[0]): Promise<{
  restarted: { oldPid: number; newPid: number };
  healthBefore: Json;
  healthAfter: Json;
  connectionBefore: Json;
  connectionAfter: Json;
}> {
  const healthBefore = await readJson<Json>(page, "/health");
  const connectionBefore = await readJson<Json>(page, "/api/hyperbot/connection");
  const restarted = await restartRealApi({ timeoutMs: 180_000 });
  await expect.poll(async () => {
    try {
      return (await readJson<Json>(page, "/health")).status;
    } catch {
      return "unavailable";
    }
  }, { timeout: 120_000, intervals: [1_000, 2_000, 3_000] }).toBe("ok");
  await expect.poll(async () => {
    try {
      const connection = await readJson<Json>(page, "/api/hyperbot/connection");
      return connection.enabled === true && connection.configured === true;
    } catch {
      return false;
    }
  }, { timeout: 120_000, intervals: [1_000, 2_000, 3_000] }).toBe(true);
  const healthAfter = await readJson<Json>(page, "/health");
  const connectionAfter = await readJson<Json>(page, "/api/hyperbot/connection");
  expect(healthAfter.status).toBe("ok");
  expect(healthAfter.agentExecutor).toBe("hyperbot");
  expect(healthAfter.hyperbotConfigured).toBe(true);
  expect(connectionAfter.enabled).toBe(true);
  expect(connectionAfter.configured).toBe(true);
  expect(connectionAfter.botId).toBeTruthy();
  expect(connectionAfter.toolCatalog?.id).toBeTruthy();
  return { restarted, healthBefore, healthAfter, connectionBefore, connectionAfter };
}

async function record(testInfo: TestInfo, name: string, data: unknown): Promise<void> {
  await testInfo.attach(name, {
    contentType: "application/json",
    body: JSON.stringify(data, null, 2),
  });
}

test.describe("Idea Tree research persistence", () => {
  test.use({ locale: "zh-CN" });

  /**
   * E2E-META
   * Purpose: Verify global Idea Tree setting changes never rewrite an existing research snapshot, tree or stages, a new research uses the new global settings, and both survive a real API restart without partial writes.
   * Steps:
   *   1. Gate the isolated Linux Hyperbot stack, record global Idea Tree settings and start a completed research under baseline settings; snapshot the API view, tree stages, recommendations and research files.
   *   2. Change the global settings and assert the old research API view and all persisted files (bytes, mtime, summaries) are unchanged.
   *   3. Create a second research in the same session, assert it uses the new settings in the API, model request and desktop view, and that the old research and its files are untouched with no temp or partial files.
   *   4. Restart the real API on the same data directory, assert both researches are listed and read back identically, every file is byte-identical to before the restart, no new model request was made, and the Desktop reopens both completed research cards.
   * Environment: R layer: Linux real service stack with Hyperbot executor, Bot binding/tool catalog and ready Runner, plus a local deterministic OpenAI-compatible model stub on 127.0.0.1; Desktop Vite entry on 4176.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible HTTP stub; real research engine and Hyperbot tool loop; no external model or API key.
   * WebSearch: none requested
   * PaperSources: none requested
   * MCP: none requested
   * OtherExternal: Local API, Runner, evolve service, sandbox and browser only.
   * Credentials: E2E_API_TOKEN for the isolated stack; no external model credentials.
   * CostSideEffects: No billable model calls; temporary Project, Session and model are removed and the global Idea Tree settings are restored in finally.
   */
  test("IDEA-PERSIST-02 global settings changes keep old research intact and both survive restart", {
    tag: ["@mocked", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap", "@fixture:research"],
  }, async ({ page, journey }, testInfo) => {
    test.setTimeout(1_200_000);
    const dataDir = process.env.SCIENCE_DISCOVERY_DATA_DIR;
    if (!dataDir) {
      await record(testInfo, "environment-blocked.json", {
        reason: "SCIENCE_DISCOVERY_DATA_DIR is not set; the isolated wrapper must expose the stack data directory.",
      });
      throw new Error("BLOCKED: IDEA-PERSIST-02 requires SCIENCE_DISCOVERY_DATA_DIR from .ci/run-desktop-research.sh");
    }
    await requireHyperbotStack(page, testInfo);
    const beforeSettings = await ideaTreeSettings(page);
    let fixture: JourneyFixture | undefined;
    let stub: any;
    let projectId = "";
    let sessionId = "";
    let sessionDirectory = "";
    let researchIdA = "";
    let researchIdB = "";
    let snapshotA: Json = {};
    let snapshotB: Json = {};
    let hashA = "";
    let hashB = "";
    let filesA: DirectorySnapshot = { dirs: [], files: {} };
    let filesBeforeRestart: DirectorySnapshot = { dirs: [], files: {} };
    let listBeforeRestart: Json[] = [];

    try {
      await journey.step("start research A under the recorded baseline settings", "The completed research persists its settings, tree, stages and recommendations; its JSON document and summary are captured.", async () => {
        await putIdeaTreeSettings(page, BASELINE_SETTINGS);
        expect(await ideaTreeSettings(page)).toMatchObject(BASELINE_SETTINGS);
        const created = await createIdeaJourney(page);
        stub = created.stub;
        fixture = created.fixture;
        projectId = fixture.project.id;
        sessionId = fixture.session.id;
        const first = await startIdeaResearch(page, sessionId, TASK_A);
        researchIdA = String(first.view.research.id);
        expect(first.view.research.status).toBe("completed");
        expect(first.view.research.settings).toMatchObject(BASELINE_SETTINGS);
        expect(first.view.graph.nodes.length).toBeGreaterThan(2);
        expect(recommendedIds(first.view).length).toBeGreaterThan(0);
        expect(new Set(proposeDepths(stub))).toEqual(new Set([BASELINE_SETTINGS.maxDepth]));
        await waitForIdleRuns(page, sessionId);

        sessionDirectory = join(dataDir, "idea-research", projectId, sessionId);
        filesA = await readDirectory(sessionDirectory);
        assertDirectoryLayout(filesA, [researchIdA]);
        await assertSummaryMarker(sessionDirectory, researchIdA);
        snapshotA = viewSnapshot(first.view);
        hashA = digest(snapshotA);
        const document = JSON.parse(await readFile(join(sessionDirectory, `${researchIdA}.json`), "utf8")) as Json;
        expect(document.id).toBe(researchIdA);
        expect(document.status).toBe("completed");
        expect(document.settings).toMatchObject(BASELINE_SETTINGS);
        await record(testInfo, "research-a-created.json", {
          at: new Date().toISOString(),
          researchId: researchIdA,
          viewDigest: digest(first.view),
          snapshotDigest: hashA,
          treeDigest: digest(snapshotA.graph),
          stagesDigest: digest(snapshotA.graph.nodes.map((node: Json) => ({ id: node.id, stages: node.stages }))),
          recommended: snapshotA.recommended,
          settings: first.view.research.settings,
          fileTree: filesA,
          documentRevision: document.revision,
          proposeDepths: proposeDepths(stub),
        });
      });

      await journey.step("changing the global settings leaves research A untouched", "No API view field or persisted byte of research A changes when the global defaults move.", async () => {
        await putIdeaTreeSettings(page, CHANGED_SETTINGS);
        expect(await ideaTreeSettings(page)).toMatchObject({ ...BASELINE_SETTINGS, ...CHANGED_SETTINGS });
        const afterChange = await researchView(page, sessionId, researchIdA);
        expect(digest(viewSnapshot(afterChange))).toBe(hashA);
        expect(afterChange.research.settings).toMatchObject(BASELINE_SETTINGS);
        const filesAfterChange = await readDirectory(sessionDirectory);
        expect(filesAfterChange).toEqual(filesA);
        await assertSummaryMarker(sessionDirectory, researchIdA);
        await record(testInfo, "research-a-after-settings-change.json", {
          at: new Date().toISOString(),
          globalSettings: await ideaTreeSettings(page),
          snapshotDigest: digest(viewSnapshot(afterChange)),
          expectedSnapshotDigest: hashA,
          fileTreeUnchanged: true,
          existingFiles: filesAfterChange,
        });
      });

      await journey.step("a new research B uses the new settings while research A stays intact", "Research B records the new global settings in the API and model payloads, leaves A and its files unchanged, and leaves no temp or partial files.", async () => {
        const mark = stub.requests.length;
        const second = await startIdeaResearch(page, sessionId, TASK_B);
        researchIdB = String(second.view.research.id);
        expect(researchIdB).not.toBe(researchIdA);
        expect(second.view.research.status).toBe("completed");
        expect(second.view.research.settings).toMatchObject({ ...BASELINE_SETTINGS, ...CHANGED_SETTINGS });
        expect(second.view.graph.nodes.length).toBeGreaterThan(2);
        expect(recommendedIds(second.view).length).toBeGreaterThan(0);
        const depthsForB = proposeDepths(stub, mark);
        expect(depthsForB.length).toBeGreaterThan(0);
        expect(new Set(depthsForB)).toEqual(new Set([CHANGED_SETTINGS.maxDepth]));
        await waitForIdleRuns(page, sessionId);

        const aAfterB = await researchView(page, sessionId, researchIdA);
        expect(digest(viewSnapshot(aAfterB))).toBe(hashA);
        const filesB = await readDirectory(sessionDirectory);
        assertDirectoryLayout(filesB, [researchIdA, researchIdB]);
        expect(filesB.files[`${researchIdA}.json`]).toEqual(filesA.files[`${researchIdA}.json`]);
        expect(filesB.files[`.summaries/${researchIdA}.json`]).toEqual(filesA.files[`.summaries/${researchIdA}.json`]);
        await assertSummaryMarker(sessionDirectory, researchIdA);
        await assertSummaryMarker(sessionDirectory, researchIdB);
        for (const [relative, record] of Object.entries(filesB.files)) {
          if (relative.endsWith(".json")) {
            const parsed = JSON.parse(await readFile(join(sessionDirectory, relative), "utf8"));
            expect(parsed, `${relative} must be complete JSON`).toBeTruthy();
          }
        }
        snapshotB = viewSnapshot(second.view);
        hashB = digest(snapshotB);
        filesBeforeRestart = filesB;
        listBeforeRestart = await researchList(page, sessionId);
        expect(listBeforeRestart.map(item => item.research.id).sort()).toEqual([researchIdA, researchIdB].sort());
        await record(testInfo, "research-b-created.json", {
          at: new Date().toISOString(),
          researchId: researchIdB,
          viewDigest: digest(second.view),
          snapshotDigest: hashB,
          treeDigest: digest(snapshotB.graph),
          stagesDigest: digest(snapshotB.graph.nodes.map((node: Json) => ({ id: node.id, stages: node.stages }))),
          recommended: snapshotB.recommended,
          settings: second.view.research.settings,
          proposeDepths: depthsForB,
          researchAUnchanged: digest(viewSnapshot(aAfterB)) === hashA,
          fileTree: filesB,
        });
      });

      await journey.step("restarting the real API preserves both studies and rewrites nothing", "Both researches list and read back identically, every persisted byte and timestamp is unchanged, no temp file appears and no model call is made on recovery.", async () => {
        const requestMark = stub.requests.length;
        const restart = await restartStack(page);
        const listed = await researchList(page, sessionId);
        expect(listed.map(item => item.research.id).sort()).toEqual([researchIdA, researchIdB].sort());
        expect(listed).toEqual(listBeforeRestart);

        const viewA = await researchView(page, sessionId, researchIdA);
        const viewB = await researchView(page, sessionId, researchIdB);
        expect(viewA.research.status).toBe("completed");
        expect(viewB.research.status).toBe("completed");
        expect(viewA.research.settings).toMatchObject(BASELINE_SETTINGS);
        expect(viewB.research.settings).toMatchObject({ ...BASELINE_SETTINGS, ...CHANGED_SETTINGS });
        expect(digest(viewSnapshot(viewA))).toBe(hashA);
        expect(digest(viewSnapshot(viewB))).toBe(hashB);
        expect(viewSnapshot(viewA)).toEqual(snapshotA);
        expect(viewSnapshot(viewB)).toEqual(snapshotB);

        const filesAfterRestart = await readDirectory(sessionDirectory);
        expect(filesAfterRestart).toEqual(filesBeforeRestart);
        assertDirectoryLayout(filesAfterRestart, [researchIdA, researchIdB]);
        await assertSummaryMarker(sessionDirectory, researchIdA);
        await assertSummaryMarker(sessionDirectory, researchIdB);
        expect(stub.requests.length, "no completed research may call the model after restart").toBe(requestMark);
        const runsAfterRestart = await readJson<Json[]>(page, `/api/sessions/${encodeURIComponent(sessionId)}/runs`);
        expect(runsAfterRestart.filter(run => run.status === "queued" || run.status === "running")).toHaveLength(0);

        await openProjectSession(page, fixture!);
        const cards = page.locator(".idea-run-card.is-completed");
        await expect(cards).toHaveCount(2, { timeout: 60_000 });
        await expect(cards.filter({ hasText: "旧设置" })).toHaveCount(1);
        await expect(cards.filter({ hasText: "新设置" })).toHaveCount(1);
        const screenshot = await page.screenshot({ fullPage: true });
        await testInfo.attach("restart-reopened.png", { contentType: "image/png", body: screenshot });
        await record(testInfo, "after-restart.json", {
          at: new Date().toISOString(),
          restart,
          listed: listed.map(item => ({
            id: item.research.id,
            status: item.research.status,
            settings: item.research.settings,
            updatedAt: item.research.updatedAt,
          })),
          snapshotDigests: { a: digest(viewSnapshot(viewA)), b: digest(viewSnapshot(viewB)) },
          expectedDigests: { a: hashA, b: hashB },
          treeDigests: { a: digest(viewSnapshot(viewA).graph), b: digest(viewSnapshot(viewB).graph) },
          recommended: { a: recommendedIds(viewA), b: recommendedIds(viewB) },
          files: filesAfterRestart,
          filesUnchanged: true,
          modelRequestsUnchanged: true,
          completedCards: 2,
        });
      });
    } finally {
      try {
        if (beforeSettings && fixture) await restoreIdeaTreeSettings(page, beforeSettings);
      } finally {
        if (fixture && stub) await cleanupIdeaJourney(page, fixture, stub);
      }
    }
  });
});
