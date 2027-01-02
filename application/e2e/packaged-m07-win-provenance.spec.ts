// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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
 * Installed-client M07-01 provenance journeys on Windows + HyperBot
 * (`E2E-M07-WIN-01`..`WIN-05`, `E2E-M07-14`, `E2E-M07-REQ-01`).
 *
 * Every case runs against the installed NSIS client's embedded HyperBot stack
 * with an isolated userData/dataDir. Artifact versions, execution runs and
 * CAS blobs are seeded offline with the production Store/CAS while the client
 * is stopped; renderer failures/races are injected with `page.route` and the
 * real file system. No product source is modified.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import {
  apiJson,
  apiResponse,
  assertNoSecretText,
  collectUiDownload,
  createStub,
  launchConfiguredClient,
  M07_WIN_EPOCHS,
  M07_WIN_TAGS,
  openLocaleWindow,
  openReport,
  putMemorySettings,
  readMemorySettings,
  relaunchClient,
  removeWorkRoot,
  reportChip,
  requireInstalledWindows,
  runStoreScript,
  scanFilesForSecrets,
  sidecarOrigin,
  sidecarUploadFile,
  selectSession,
  sendTurn,
  waitForMemoryHealthy,
  waitForRunStatus,
  memorySidecar,
  winWorkRoot,
} from "./packaged-m07-win.ts";
import type { PackagedClientHandle } from "./support.ts";

const tags = [...M07_WIN_TAGS];

const CAS_POOLS = ["agent-state", "data"] as const;
function casBlobBackup(dataDir: string, hash: string): { restore: () => void; remove: () => void; paths: string[] } {
  const paths = [
    ...CAS_POOLS.map((pool) => join(dataDir, "versioning", pool, "blobs", "sha256", hash)),
    join(dataDir, "cas", "sha256", hash.slice(0, 2), hash),
  ];
  const backups = paths.filter((path) => existsSync(path)).map((path) => ({ bytes: readFileSync(path), path }));
  return {
    paths,
    remove: () => { for (const entry of backups) rmSync(entry.path, { force: true }); },
    restore: () => {
      const primary = paths[0]!;
      const source = backups.find((entry) => entry.path === primary) ?? backups[0];
      if (source) {
        rmSync(primary, { force: true });
        writeFileSync(primary, source.bytes);
      }
    },
  };
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}
function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function collectDownload(win: Page, action: () => Promise<void>): Promise<{ bytes: Buffer; name: string }> {
  return collectUiDownload(win, action);
}

const EXECUTION_RUN_SHAPE = (sessionId: string, id: string, turnId: string, refs: {
  code: { hash: string; size: number };
  envSnapshot: { hash: string; size: number } | null;
  stderr: { hash: string; size: number };
  stdout: { hash: string; size: number };
}, over: Record<string, unknown> = {}) => ({
  cgroupMode: "none", code: refs.code, createdFiles: [], environmentRevisionId: null, envSnapshot: refs.envSnapshot,
  exitCode: 0, finishedAt: "2026-10-01T08:30:00.000Z", id, kernelId: `kernel-${id}`, kernelMode: "ephemeral",
  language: "python", modifiedFiles: [], networkPolicy: "none", permissionEpochId: "permission-1",
  runnerVersion: "runner-test", sandbox: "bubblewrap", sessionId, startedAt: "2026-10-01T08:00:00.000Z",
  status: "succeeded", stderr: refs.stderr, stdout: refs.stdout, tool: "run_python", toolVersion: "1",
  turnId, workingDirectory: "/runs", ...over,
});

test.describe("packaged-installed M07-01 provenance (windows-amd64)", { tag: tags }, () => {
  /**
   * E2E-META
   * Purpose: Verify the installed HyperBot client's pinned artifact provenance, running-turn state, deleted source Session notice and cold-restart consistency (E2E-M07-WIN-01).
   * Steps:
   *   1. Seed an isolated dataDir with source Session A (two versions of 结果.csv plus an upstream CSV), report Session B citing v1 and a running Session C, then launch the installed client and configure the local stub model.
   *   2. Open B's report chip, verify v1 bytes/header/picker/provenance (upstream, code, log, process environment), start a held turn in C and reopen the artifact while running.
   *   3. Release the turn, verify the final state and that v1/v2 keep independent provenance, then delete Session A through the API and read the deleted-source notice and API response.
   *   4. Cold-restart the installed client on the same dataDir and verify the same UI/API state and bytes; other Sessions stay unaffected.
   * Environment: Installed NSIS client with embedded HyperBot; isolated userData/dataDir; local deterministic OpenAI-compatible stub.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */

  /**
   * E2E-META
   * Purpose: Exercise installed-client artifact provenance boundaries: missing artifacts, absent pinned versions, empty/long/hostile provenance and missing CAS (E2E-M07-WIN-02).
   * Steps:
   *   1. Seed an isolated dataDir with reports for a missing artifact, a pinned-version gap, empty provenance, long code/stdout/env tri-state, corrupted env snapshots, hostile names/content and broken references; launch the installed client.
   *   2. Open each report chip and verify missing/error state, hidden empty blocks, scrolling long content, process environment copy, text-only hostile names/content and no script execution.
   *   3. Delete and restore a CAS blob to verify the failed read is reported honestly and reads again once restored.
   *   4. Probe API boundaries (unknown Session/detail/workspace path, traversal) and malicious download names without leaking tokens or internal paths; normal artifacts still open.
   * Environment: Installed NSIS client with embedded HyperBot; isolated userData/dataDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token only.
   * CostSideEffects: temporary userData/dataDir and restored CAS blob removed in finally.
   */

  /**
   * E2E-META
   * Purpose: Verify installed-client provenance races: late responses, cancellation, rapid retry, session switches, double clicks and concurrent API reads (E2E-M07-WIN-03).
   * Steps:
   *   1. Seed two Projects with S1/S2 and S3, three versions v1/v2/v3 of one artifact and a report pinned to v1; launch the installed client with route counters/holds.
   *   2. Hold v1 provenance, switch to v2, release the late response; hold v2, switch to v1; close while held; verify the final selection is never overwritten.
   *   3. Inject a first 500 on versions and double-click retry; double-click a chip; switch Sessions with a held response; verify one dialog and final consistency.
   *   4. Run 20 concurrent API read groups and cross-Project access checks; verify every response matches its requested version and other Projects are rejected without metadata leaks.
   * Environment: Installed NSIS client with embedded HyperBot; isolated userData/dataDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-WIN-03 provenance races keep the last selection and converge under concurrent reads", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(420_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-win-03-");
    const epoch = M07_WIN_EPOCHS[2];
    const stub = await createStub({ replyText: "M07_WIN_03_OK" });
    let client: PackagedClientHandle | undefined;
    try {
      const seeded = runStoreScript<{
        projectP1: string; projectP2: string; sessionS1: string; sessionS2: string; sessionS3: string;
        artifactId: string; v1Id: string; v2Id: string; v3Id: string;
      }>(dataDir, `
        const p1 = await store.createProject("M07 WIN-03 P1");
        const p2 = await store.createProject("M07 WIN-03 P2");
        const s1 = (await store.createSession(p1.id, "竞态会话S1", {}, {}, { allowUnconfiguredModel: true })).id;
        const s2 = (await store.createSession(p1.id, "竞态会话S2", {}, {}, { allowUnconfiguredModel: true })).id;
        const s3 = (await store.createSession(p2.id, "跨项目S3", {}, {}, { allowUnconfiguredModel: true })).id;
        for (const sid of [s1, s2, s3]) {
          await store.appendMessage(sid, "user", "读取版本");
          await store.appendMessage(sid, "assistant", "版本如下。");
        }
        const mkRun = async (version, code, log) => {
          const run = ${JSON.stringify(EXECUTION_RUN_SHAPE("__SID__", "run-race0000001", "turn-r", {
            code: { hash: "", size: 0 }, envSnapshot: null, stderr: { hash: "", size: 0 }, stdout: { hash: "", size: 0 },
          }))};
          run.sessionId = s1;
          run.id = "run-race000000" + version;
          run.code = await cas.put(code);
          run.stdout = await cas.put(log);
          run.stderr = await cas.put("");
          run.envSnapshot = await cas.put(JSON.stringify({ REV: String(version) }));
          await store.appendExecutionRun(run);
          return run.id;
        };
        const r1 = await mkRun(1, "print('v1')", "wrote v1\\n");
        const v1 = await store.createArtifactVersion({
          content: await cas.put("样品,值\\nA,v1\\n"), executionRunIds: [r1], kind: "dataset",
          logicalName: "结果.csv", mediaType: "text/csv", origin: "llm_declared",
          sessionId: s1, turnId: "turn-r1",
        });
        const r2 = await mkRun(2, "print('v2')", "wrote v2\\n");
        const v2 = await store.createArtifactVersion({
          artifactId: v1.artifact.id, baseVersionId: v1.version.id,
          content: await cas.put("样品,值\\nA,v2\\n"), executionRunIds: [r2], kind: "dataset",
          logicalName: "结果.csv", mediaType: "text/csv", origin: "llm_declared",
          sessionId: s1, turnId: "turn-r2",
        });
        const r3 = await mkRun(3, "print('v3')", "wrote v3\\n");
        const v3 = await store.createArtifactVersion({
          artifactId: v1.artifact.id, baseVersionId: v2.version.id,
          content: await cas.put("样品,值\\nA,v3\\n"), executionRunIds: [r3], kind: "dataset",
          logicalName: "结果.csv", mediaType: "text/csv", origin: "llm_declared",
          sessionId: s1, turnId: "turn-r3",
        });
        const report = await store.createArtifactVersion({
          content: await cas.put("# 报告\\n\\n见 [artifact1]。\\n"), kind: "markdown",
          logicalName: "report.md", mediaType: "text/markdown", origin: "llm_declared",
          sessionId: s1, references: [{ id: v1.artifact.id, kind: "artifact", label: "artifact1", version: 1 }],
          turnId: "turn-b",
        });
        const reportS3 = await store.createArtifactVersion({
          content: await cas.put("# S3 报告\\n\\n见 [artifact1]。\\n"), kind: "markdown",
          logicalName: "report-s3.md", mediaType: "text/markdown", origin: "llm_declared",
          sessionId: s3, references: [], turnId: "turn-b3",
        });
        return {
          projectP1: p1.id, projectP2: p2.id, sessionS1: s1, sessionS2: s2, sessionS3: s3,
          artifactId: v1.artifact.id, v1Id: v1.version.id, v2Id: v2.version.id, v3Id: v3.version.id,
        };
      `);

      const launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      const win = launched.win;
      const dialog = win.locator(".artifact-dialog");
      const provenancePath = (versionId: string) => new RegExp(`/api/sessions/[^/]+/artifact-versions/${versionId}/provenance$`, "u");
      const versionsPath = new RegExp(`/api/sessions/${seeded.sessionS1}/artifacts/${seeded.artifactId}/versions$`, "u");
      const counts = { content: 0, provenance: 0, versions: 0 };
      win.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (/\/artifact-versions\/[^/]+\/content$/u.test(path)) counts.content += 1;
        if (/\/artifact-versions\/[^/]+\/provenance$/u.test(path)) counts.provenance += 1;
        if (/\/artifacts\/[^/]+\/versions$/u.test(path)) counts.versions += 1;
      });

      const routeVersions = async (route: import("@playwright/test").Route) => {
        const url = new URL(route.request().url());
        if (!url.pathname.endsWith(`/sessions/${seeded.sessionS1}/artifacts/${seeded.artifactId}/versions`)) {
          await route.continue();
          return;
        }
        await route.continue();
      };
      void routeVersions;

      // Hold a specific version's provenance response.
      let holdGate: { active: number; done: Deferred; held: Deferred; release: Deferred } | undefined;
      const holdVersion = async (versionId: string) => {
        holdGate = { active: 0, done: deferred(), held: deferred(), release: deferred() };
        const gate = holdGate;
        await win.route(new RegExp(`/api/sessions/[^/]+/artifact-versions/${versionId}/provenance$`, "u"), async (route) => {
          gate.active += 1;
          gate.held.resolve();
          await gate.release.promise;
          try {
            // The dialog may have been closed while the response was held,
            // aborting the fetch. Never let a cancelled route stall teardown.
            await Promise.race([
              route.continue(),
              new Promise((resolve) => setTimeout(resolve, 1_500)),
            ]);
          } catch {
            // The request was already cancelled by the renderer.
          } finally {
            gate.active -= 1;
            if (gate.active === 0) gate.done.resolve();
          }
        });
      };
      const waitHeld = async (): Promise<void> => {
        await Promise.race([
          holdGate!.held.promise,
          new Promise<void>((_, reject) => setTimeout(
            () => reject(new Error("held provenance request was never issued")), 15_000,
          )),
        ]);
      };
      const releaseHeld = async (versionId: string) => {
        const gate = holdGate;
        gate?.release.resolve();
        await Promise.race([
          gate?.done.promise,
          new Promise((resolve) => setTimeout(resolve, 3_000)),
        ]);
        await Promise.race([
          win.unroute(new RegExp(`/api/sessions/[^/]+/artifact-versions/${versionId}/provenance$`, "u")),
          new Promise((resolve) => setTimeout(resolve, 2_000)),
        ]);
        await new Promise((done) => setTimeout(done, 200));
        holdGate = undefined;
      };

      await selectSession(win, "竞态会话S1");
      await openReport(win, "report.md", "见");
      const chip = reportChip(win, "artifact1");
      const picker = dialog.getByRole("combobox", { name: "产物版本" });
      const prov = dialog.locator(".memory-artifact-provenance");
      await chip.click();
      await dialog.getByRole("button", { name: "溯源" }).click();
      await expect(prov.locator(".memory-log-body")).toContainText("wrote v1");
      expect(counts.provenance).toBeGreaterThanOrEqual(1);

      // 1) Hold v1 provenance, select v2, release the late v1 response.
      await picker.selectOption(seeded.v1Id);
      await holdVersion(seeded.v1Id);
      await picker.selectOption(seeded.v2Id);
      await expect(prov.locator(".memory-log-body")).toContainText("wrote v2");
      await picker.selectOption(seeded.v1Id);
      await waitHeld();
      await picker.selectOption(seeded.v2Id);
      await expect(prov.locator(".memory-log-body")).toContainText("wrote v2");
      await releaseHeld(seeded.v1Id);
      await expect(dialog.locator(".memory-log-body")).toContainText("wrote v2");
      await expect(dialog.locator(".memory-log-body")).not.toContainText("wrote v1");
      await expect(dialog.locator(".artifact-dialog-version")).toHaveText("第 2 版 / 共 3 版");

      // 2) Rapid v1→v2→v1 with v2 held: the final v1 stays.
      await picker.selectOption(seeded.v1Id);
      await expect(prov.locator(".memory-log-body")).toContainText("wrote v1");
      await holdVersion(seeded.v2Id);
      await picker.selectOption(seeded.v2Id);
      await waitHeld();
      await picker.selectOption(seeded.v3Id);
      await picker.selectOption(seeded.v1Id);
      await expect(prov.locator(".memory-log-body")).toContainText("wrote v1");
      await releaseHeld(seeded.v2Id);
      await expect(dialog.locator(".memory-log-body")).toContainText("wrote v1");
      await expect(dialog.locator(".memory-log-body")).not.toContainText("wrote v3");

      // 3) Escape while provenance is held: no dialog reappears after release.
      const pageErrors: string[] = [];
      win.on("pageerror", (error) => pageErrors.push(error.message));
      await holdVersion(seeded.v3Id);
      await picker.selectOption(seeded.v3Id);
      await waitHeld();
      await win.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await releaseHeld(seeded.v3Id);
      expect(await win.locator(".artifact-dialog").count()).toBe(0);
      expect(pageErrors).toEqual([]);

      // 4) versions first 500 -> error; rapid double retry converges once.
      let failVersions = true;
      let versionsHits = 0;
      await win.route(versionsPath, async (route) => {
        versionsHits += 1;
        if (failVersions) {
          failVersions = false;
          await route.fulfill({ contentType: "application/json", body: JSON.stringify({ error: "versions temporary failure" }), status: 500 });
          return;
        }
        await route.continue();
      });
      await chip.click();
      await expect(dialog.locator(".memory-state")).toContainText("打不开这条产物。");
      await expect(dialog.locator(".memory-state")).toContainText("versions temporary failure");
      await dialog.getByRole("button", { name: "重试" }).dblclick();
      await expect(dialog.locator("h2")).toHaveText("结果.csv");
      await dialog.getByRole("button", { name: "溯源" }).click();
      await expect(dialog.locator(".memory-code")).toHaveCount(1);
      await expect(dialog.locator(".memory-provenance-block").filter({ hasText: "代码" })).toHaveCount(1);
      await win.unroute(versionsPath);
      expect(versionsHits).toBeGreaterThanOrEqual(2);

      // 5) Rapid double-click of the same chip opens one dialog.
      await win.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      // Two clicks dispatched on the chip itself: a real double-click's second
      // press lands on the backdrop the first click opened and closes it.
      await chip.evaluate((element) => {
        (element as HTMLElement).click();
        (element as HTMLElement).click();
      });
      await expect(dialog).toHaveCount(1);
      await win.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);

      // 6) Close then switch to S3 while a held response is released.
      await holdVersion(seeded.v1Id);
      await chip.click();
      await dialog.getByRole("button", { name: "溯源" }).click();
      await waitHeld();
      await win.keyboard.press("Escape");
      await selectSession(win, "跨项目S3");
      await openReport(win, "report-s3.md", "S3 报告");
      await releaseHeld(seeded.v1Id);
      await expect(win.locator(".artifact-dialog")).toHaveCount(0);
      await expect(win.locator(".workspace-panel .doc-body")).toContainText("S3 报告");
      expect(pageErrors).toEqual([]);

      // 7) Concurrent API reads: 20 interleaved version groups and same-project reads.
      const groups = Array.from({ length: 20 }, (_, index) => ({
        contentVersion: index % 2 === 0 ? seeded.v1Id : seeded.v2Id,
        provenanceVersion: index % 2 === 0 ? seeded.v1Id : seeded.v2Id,
        sessionIndex: index % 2 === 0 ? seeded.sessionS1 : seeded.sessionS2,
      }));
      const expectedContent = "样品,值\nA,v1\n";
      const concurrent = await Promise.all(groups.map(async (group) => {
        const [versions, content, provenance] = await Promise.all([
          apiResponse(client!, `/api/sessions/${seeded.sessionS1}/artifacts/${seeded.artifactId}/versions`),
          apiResponse(client!, `/api/sessions/${group.sessionIndex}/artifact-versions/${group.contentVersion}/content`),
          apiResponse(client!, `/api/sessions/${group.sessionIndex}/artifact-versions/${group.provenanceVersion}/provenance`),
        ]);
        return { content, expected: expectedContent, group, provenance, versions };
      }));
      for (const result of concurrent) {
        expect(result.versions.status).toBe(200);
        const versions = JSON.parse(result.versions.text) as Array<{ id: string }>;
        expect(versions.map((version) => version.id)).toEqual([seeded.v1Id, seeded.v2Id, seeded.v3Id]);
        expect(result.content.status).toBe(200);
        expect(result.content.text).toBe(result.group.contentVersion === seeded.v1Id ? "样品,值\nA,v1\n" : "样品,值\nA,v2\n");
        expect(result.provenance.status).toBe(200);
        const provenance = JSON.parse(result.provenance.text) as { version: { id: string }; executionLog: Array<{ stdout: string }> };
        expect(provenance.version.id).toBe(result.group.provenanceVersion);
        expect(provenance.executionLog[0]?.stdout).toBe(result.group.provenanceVersion === seeded.v1Id ? "wrote v1\n" : "wrote v2\n");
      }
      // Same Project S2 reads S1's artifact normally; another Project is rejected
      // without leaking version metadata or content.
      const sameProject = await apiResponse(client, `/api/sessions/${seeded.sessionS2}/artifacts/${seeded.artifactId}/versions`);
      expect(sameProject.status).toBe(200);
      const crossVersions = await apiResponse(client, `/api/sessions/${seeded.sessionS3}/artifacts/${seeded.artifactId}/versions`);
      expect(crossVersions.status).toBeGreaterThanOrEqual(400);
      expect(crossVersions.text).not.toContain(seeded.v1Id);
      expect(crossVersions.text).not.toContain("结果.csv");
      const crossContent = await apiResponse(client, `/api/sessions/${seeded.sessionS3}/artifact-versions/${seeded.v1Id}/content`);
      expect(crossContent.status).toBeGreaterThanOrEqual(400);
      expect(crossContent.text).not.toContain("v1");
      const crossProv = await apiResponse(client, `/api/sessions/${seeded.sessionS3}/artifact-versions/${seeded.v1Id}/provenance`);
      expect(crossProv.status).toBeGreaterThanOrEqual(400);
      expect(crossProv.text).not.toContain("wrote v1");
      expect(counts.content).toBeGreaterThanOrEqual(1);
      expect(counts.versions).toBeGreaterThanOrEqual(1);
      expect(counts.provenance).toBeGreaterThanOrEqual(1);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client provenance fallback when scientific memory is off, CAS is missing and preview/versions/provenance fail independently (E2E-M07-WIN-04).
   * Steps:
   *   1. Seed an artifact version with store/CAS provenance and an upstream version, plus a report citing it; launch the client and wait for memory-graph healthy.
   *   2. Read and render provenance with memory enabled, disable memory and verify identical store/CAS provenance, then enable it again.
   *   3. Delete the CAS blob of a second version, verify honest failure and recovery after restoring the blob.
   *   4. Inject one 500 each on provenance, content and versions; verify independent failure surfaces, retry recovery, no residual errors and restored settings.
   * Environment: Installed NSIS client + HyperBot + bundled memory-graph sidecar; isolated userData/dataDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and default sidecar loopback token only.
   * CostSideEffects: temporary userData/dataDir and restored CAS blob removed in finally.
   */
  test("[windows-amd64] E2E-M07-WIN-04 provenance falls back to the store with memory off and recovers from CAS and route failures", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(480_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-win-04-");
    const epoch = M07_WIN_EPOCHS[3];
    const stub = await createStub({ replyText: "M07_WIN_04_OK" });
    let client: PackagedClientHandle | undefined;
    let casBackup: { restore: () => void; remove: () => void; paths: string[] } | undefined;
    let originalSettings: { backend?: string; enabled: boolean } | undefined;
    try {
      const seeded = runStoreScript<{
        artifactId: string; casArtifactId: string; casHash: string; casVersionId: string;
        rawVersionId: string; sessionId: string; v1Id: string;
      }>(dataDir, `
        const project = await store.createProject("M07 WIN-04 fallback");
        const sid = (await store.createSession(project.id, "回退会话", {}, {}, { allowUnconfiguredModel: true })).id;
        await store.appendMessage(sid, "user", "读取溯源");
        await store.appendMessage(sid, "assistant", "溯源如下。");
        const raw = await store.createArtifactVersion({
          content: await cas.put("raw,value\\nA,1\\n"), kind: "dataset", logicalName: "raw-a.csv",
          mediaType: "text/csv", origin: "llm_declared", sessionId: sid, turnId: "turn-0",
        });
        const run = ${JSON.stringify(EXECUTION_RUN_SHAPE("__SID__", "run-fallback001", "turn-1", {
          code: { hash: "", size: 0 }, envSnapshot: null, stderr: { hash: "", size: 0 }, stdout: { hash: "", size: 0 },
        }))};
        run.sessionId = sid;
        run.code = await cas.put("print('fallback')");
        run.stdout = await cas.put("fallback-log\\n");
        run.stderr = await cas.put("");
        run.envSnapshot = await cas.put(JSON.stringify({ FALLBACK: "1" }));
        await store.appendExecutionRun(run);
        const v1 = await store.createArtifactVersion({
          content: await cas.put("a,值\\n1,旧\\n"), executionRunIds: [run.id],
          inputArtifactVersionIds: [raw.version.id], kind: "dataset", logicalName: "result.csv",
          mediaType: "text/csv", origin: "llm_declared", sessionId: sid, turnId: "turn-1",
        });
        const report = await store.createArtifactVersion({
          content: await cas.put("# 报告\\n\\n见 [artifact1]。\\n"), kind: "markdown",
          logicalName: "report.md", mediaType: "text/markdown", origin: "llm_declared",
          sessionId: sid, references: [{ id: v1.artifact.id, kind: "artifact", label: "artifact1", version: 1 }],
          turnId: "turn-b",
        });
        const casVersion = await store.createArtifactVersion({
          content: await cas.put("cas,value\\n1,2\\n"), kind: "dataset", logicalName: "cas.csv",
          mediaType: "text/csv", origin: "llm_declared", sessionId: sid, turnId: "turn-cas",
        });
        const casReport = await store.createArtifactVersion({
          content: await cas.put("# 报告\\n\\n见 [artifact1]。\\n"), kind: "markdown",
          logicalName: "cas-report.md", mediaType: "text/markdown", origin: "llm_declared",
          sessionId: sid, references: [{ id: casVersion.artifact.id, kind: "artifact", label: "artifact1", version: 1 }],
          turnId: "turn-cas-b",
        });
        return {
          sessionId: sid, artifactId: v1.artifact.id, v1Id: v1.version.id, rawVersionId: raw.version.id,
          casArtifactId: casVersion.artifact.id, casVersionId: casVersion.version.id,
          casHash: casVersion.version.content.hash,
        };
      `);

      const launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      const win = launched.win;
      await waitForMemoryHealthy(client, info);
      originalSettings = await readMemorySettings(client);
      const dialog = win.locator(".artifact-dialog");
      const prov = dialog.locator(".memory-artifact-provenance");
      const openResult = async (report = "report.md") => {
        await openReport(win, report, "见");
        await reportChip(win, "artifact1").click();
        await expect(dialog).toBeVisible();
      };
      const closeDialog = async () => {
        await win.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
      };

      const enabledProv = await apiResponse(client, `/api/sessions/${seeded.sessionId}/artifact-versions/${seeded.v1Id}/provenance`);
      expect(enabledProv.status).toBe(200);
      const enabledBody = enabledProv.json as {
        code: Array<{ code: string }>; dependencies: Array<{ artifact: { logicalName: string } }>;
        executionLog: Array<{ stdout: string }>; version: { id: string };
      };
      expect(enabledBody.code[0]?.code).toBe("print('fallback')");
      expect(enabledBody.executionLog[0]?.stdout).toBe("fallback-log\n");
      expect(enabledBody.dependencies.some((dep) => dep.artifact.logicalName === "raw-a.csv")).toBe(true);

      await selectSession(win, "回退会话");
      await openResult();
      await dialog.getByRole("button", { name: "溯源" }).click();
      await expect(prov.getByRole("button", { name: /raw-a\.csv/u })).toBeVisible();
      await expect(prov.locator(".memory-code-body")).toContainText("print('fallback')");
      await expect(prov.locator(".memory-log-body")).toContainText("fallback-log");
      await expect(prov.locator(".memory-process-environment")).toContainText("FALLBACK");
      await closeDialog();

      // Memory off falls back to the same Store/CAS provenance.
      await putMemorySettings(client, { enabled: false });
      const disabledProv = await apiResponse(client, `/api/sessions/${seeded.sessionId}/artifact-versions/${seeded.v1Id}/provenance`);
      expect(disabledProv.status).toBe(200);
      const disabledBody = disabledProv.json as typeof enabledBody;
      expect(disabledBody.version.id).toBe(seeded.v1Id);
      expect(disabledBody.code[0]?.code).toBe("print('fallback')");
      expect(disabledBody.executionLog[0]?.stdout).toBe("fallback-log\n");
      expect(disabledBody.dependencies.some((dep) => dep.artifact.logicalName === "raw-a.csv")).toBe(true);
      await openResult();
      await dialog.getByRole("button", { name: "溯源" }).click();
      await expect(prov.locator(".memory-code-body")).toContainText("print('fallback')");
      await expect(prov.locator(".memory-log-body")).toContainText("fallback-log");
      await expect(prov.locator(".memory-trace-empty")).toHaveCount(0);
      await closeDialog();
      await putMemorySettings(client, { enabled: true, ...(originalSettings.backend ? { backend: originalSettings.backend } : { backend: "local" }) });
      await openResult();
      await dialog.getByRole("button", { name: "溯源" }).click();
      await expect(prov.locator(".memory-code-body")).toContainText("print('fallback')");
      await closeDialog();

      // CAS missing fails honestly; restoring the blob reads again.
      casBackup = casBlobBackup(dataDir, seeded.casHash);
      casBackup.remove();
      const missingContent = await apiResponse(client, `/api/sessions/${seeded.sessionId}/artifact-versions/${seeded.casVersionId}/content`);
      expect(missingContent.status).not.toBe(200);
      expect(missingContent.text).not.toContain(seeded.casHash);
      await openResult("cas-report.md");
      await expect(dialog.locator(".memory-state")).toBeVisible({ timeout: 30_000 });
      await expect(dialog.locator(".data-table tbody")).toHaveCount(0);
      await closeDialog();
      casBackup.restore();
      const restored = await apiResponse(client, `/api/sessions/${seeded.sessionId}/artifact-versions/${seeded.casVersionId}/content`);
      expect(restored.status).toBe(200);
      await openResult("cas-report.md");
      await expect(dialog.locator(".data-table tbody")).toContainText("2");
      await closeDialog();

      // Route failures: provenance 500 -> retry; content 500 leaves provenance
      // working; versions 500 -> retry.
      let provFail = true;
      let provHits = 0;
      const provPattern = new RegExp(`/api/sessions/[^/]+/artifact-versions/${seeded.v1Id}/provenance$`, "u");
      await win.route(provPattern, async (route) => {
        provHits += 1;
        if (provFail) {
          provFail = false;
          await route.fulfill({ contentType: "application/json", body: JSON.stringify({ error: "provenance gateway failed" }), status: 500 });
          return;
        }
        await route.continue();
      });
      await openResult();
      await dialog.getByRole("button", { name: "溯源" }).click();
      await expect(dialog.locator(".memory-state")).toContainText("溯源没有读出来。");
      await dialog.locator(".memory-state").getByRole("button", { name: "重试" }).click();
      await expect(prov.locator(".memory-code-body")).toContainText("print('fallback')");
      expect(provHits).toBeGreaterThanOrEqual(2);
      await win.unroute(provPattern);
      await closeDialog();

      let contentFail = true;
      let contentHits = 0;
      const contentPattern = new RegExp(`/api/sessions/[^/]+/artifact-versions/${seeded.v1Id}/content$`, "u");
      await win.route(contentPattern, async (route) => {
        contentHits += 1;
        if (contentFail) {
          contentFail = false;
          await route.fulfill({ contentType: "application/json", body: JSON.stringify({ error: "content unavailable" }), status: 500 });
          return;
        }
        await route.continue();
      });
      // Version bytes are immutable and cached per renderer client. Reload to
      // start from an empty cache before making the content read fail.
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await openResult();
      await expect(dialog.locator(".memory-state")).toContainText("content unavailable");
      await dialog.getByRole("button", { name: "溯源" }).click();
      await expect(prov.locator(".memory-code-body")).toContainText("print('fallback')");
      await expect(dialog.locator(".memory-code")).toHaveCount(1);
      await win.unroute(contentPattern);
      expect(contentHits).toBeGreaterThanOrEqual(1);
      await closeDialog();

      let versionsFail = true;
      let versionsHits = 0;
      const versionsPattern = new RegExp(`/api/sessions/${seeded.sessionId}/artifacts/${seeded.artifactId}/versions$`, "u");
      await win.route(versionsPattern, async (route) => {
        versionsHits += 1;
        if (versionsFail) {
          versionsFail = false;
          await route.fulfill({ contentType: "application/json", body: JSON.stringify({ error: "versions unavailable" }), status: 500 });
          return;
        }
        await route.continue();
      });
      await openResult();
      await expect(dialog.locator(".memory-state")).toContainText("打不开这条产物。");
      await expect(dialog.locator(".memory-state")).toContainText("versions unavailable");
      await dialog.getByRole("button", { name: "重试" }).click();
      await expect(dialog.locator("h2")).toHaveText("result.csv");
      await expect(dialog.locator(".data-table tbody")).toContainText("旧");
      await win.unroute(versionsPattern);
      expect(versionsHits).toBeGreaterThanOrEqual(2);
      await closeDialog();

      // Restore original settings and verify there are no extra versions/files.
      await putMemorySettings(client, {
        enabled: originalSettings.enabled,
        ...(originalSettings.backend ? { backend: originalSettings.backend } : {}),
      });
      const finalSettings = await readMemorySettings(client);
      expect(finalSettings.enabled).toBe(originalSettings.enabled);
      const versionsAfter = await apiResponse(client, `/api/sessions/${seeded.sessionId}/artifacts/${seeded.artifactId}/versions`);
      expect((versionsAfter.json as unknown[]).length).toBe(1);
    } finally {
      try { casBackup?.restore(); } catch { /* primary failure */ }
      try {
        if (client && originalSettings) {
          await putMemorySettings(client, {
            enabled: originalSettings.enabled,
            ...(originalSettings.backend ? { backend: originalSettings.backend } : {}),
          }).catch(() => undefined);
        }
      } catch { /* primary failure */ }
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client artifact versions stay immutable across restarts, later versions and source-Session deletion, with no credential leaks (E2E-M07-14).
   * Steps:
   *   1. Seed an isolated dataDir with v1/v2 of a report-cited artifact (different upstream, code, log, environment) and launch the installed client.
   *   2. Download v1 and v2 content/scripts, record API content/provenance, cold-restart on the same dataDir and verify the same picker, bytes and provenance.
   *   3. Close the client, write v3 through the production Store/CAS, relaunch and verify v1/v2 are untouched while v3 has its own provenance.
   *   4. Delete the source Session and verify content/version history remain with the deleted-source notice; scan downloads/logs for credentials.
   * Environment: Installed NSIS client with embedded HyperBot; isolated userData/dataDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and local stub token only.
   * CostSideEffects: temporary userData/dataDir and downloads removed in finally.
   */

  /**
   * E2E-META
   * Purpose: Verify the installed client opens upstream artifacts and source files from a cited version, downloads every code block's script, binds managed package environments and process environments to the chosen version, and keeps them consistent across a cold restart (E2E-M07-REQ-01).
   * Steps:
   *   1. Seed two Sessions in one Project with two versions of a result artifact built by python and R runs (two code blocks), two upstream artifacts, two managed environment revisions and process environments; also seed a report citing both the result and a graph-mirrored source-file input.
   *   2. Launch the installed client and its bundled memory-graph sidecar; mirror the source-linked artifact's execution with an uploaded SourceFile input through the sidecar observation route.
   *   3. Open the report, verify the cited version's upstream artifact opens the exact upstream file/version beside the pinned dialog, download both scripts and verify names/bytes, and read both managed and process environments.
   *   4. Switch versions and verify scripts, upstream and environments change together; verify the source_file upstream is present and opens the exact SourceFile object (Q1/S-16).
   *   5. Cold-restart the client and re-verify the same selection, bytes, scripts and environments; scan outputs for credentials.
   * Environment: Installed NSIS client with embedded HyperBot + bundled local memory-graph sidecar; isolated userData/dataDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and default sidecar loopback token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-REQ-01 installed upstream click, multi-code scripts and managed environment bind the chosen version", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-req-01-");
    const epoch = M07_WIN_EPOCHS[0];
    const stub = await createStub({ replyText: "M07_REQ_01_OK" });
    let client: PackagedClientHandle | undefined;
    try {
      const seeded = runStoreScript<{
        projectId: string; sessionA: string; sessionB: string;
        resultArtifactId: string; v1Id: string; v2Id: string;
        rawArtifactId: string; rawVersionId: string; raw2VersionId: string;
        sourceLinkedArtifactId: string; sourceLinkedVersion: number; sourceLinkedContentHash: string;
        sourceLinkedVersionId: string; sourceRun: {
          id: string; codeHash: string; codeSize: number; stdoutHash: string; stdoutSize: number;
          stderrHash: string; stderrSize: number;
        };
      }>(dataDir, `
        const project = await store.createProject("M07 REQ-01 upstream");
        const sidA = (await store.createSession(project.id, "上游来源会话A", {}, {}, { allowUnconfiguredModel: true })).id;
        const sidB = (await store.createSession(project.id, "报告会话B", {}, {}, { allowUnconfiguredModel: true })).id;
        for (const sid of [sidA, sidB]) {
          await store.appendMessage(sid, "user", "查看产物");
          await store.appendMessage(sid, "assistant", "产物如下。");
        }
        const raw1 = await store.createArtifactVersion({
          content: await cas.put("raw,one\\n"), kind: "dataset", logicalName: "raw.csv",
          mediaType: "text/csv", origin: "llm_declared", sessionId: sidA, turnId: "turn-0",
        });
        const raw2 = await store.createArtifactVersion({
          content: await cas.put("raw,two\\n"), kind: "dataset", logicalName: "raw-2.csv",
          mediaType: "text/csv", origin: "llm_declared", sessionId: sidA, turnId: "turn-0",
        });
        const pySpec = JSON.stringify({ language: "python", packages: ["pandas==2.2.0", "numpy==1.26.4"], platform: "win32-amd64", provisioner: "micromamba" });
        const rSpec = JSON.stringify({ language: "r", packages: ["ggplot2==3.5.1"], platform: "win32-amd64", provisioner: "micromamba" });
        const revisions = store.listEnvironmentRevisions();
        const envPySpec = await cas.put(pySpec);
        const envRSpec = await cas.put(rSpec);
        await store.replaceScientificEnvironmentCatalog(store.listEnvironments(), [
          ...revisions,
          {
            channels: ["conda-forge"], createdAt: "2026-10-01T08:00:00.000Z", environmentId: "env-req01-py",
            id: "env-req01-py", language: "python", languageVersion: "3.12.4", packages: ["pandas==2.2.0", "numpy==1.26.4"],
            packageSpecHash: envPySpec.hash, platform: "win32-amd64", provisioner: "micromamba", runnerVersion: "runner-test",
            snapshot: envPySpec,
          },
          {
            channels: ["conda-forge"], createdAt: "2026-10-01T08:00:00.000Z", environmentId: "env-req01-r",
            id: "env-req01-r", language: "r", languageVersion: "4.4.1", packages: ["ggplot2==3.5.1"],
            packageSpecHash: envRSpec.hash, platform: "win32-amd64", provisioner: "micromamba", runnerVersion: "runner-test",
            snapshot: envRSpec,
          },
        ]);
        const makeRun = async (id, turnId, language, tool, code, stdout, env, envRev, extra = {}) => {
          const run = ${JSON.stringify(EXECUTION_RUN_SHAPE("__SID__", "run-req01", "turn-req01", {
            code: { hash: "", size: 0 }, envSnapshot: null, stderr: { hash: "", size: 0 }, stdout: { hash: "", size: 0 },
          }))};
          run.sessionId = sidA;
          run.id = id;
          run.turnId = turnId;
          run.language = language;
          run.tool = tool;
          run.kernelId = "kernel-" + id;
          run.code = await cas.put(code);
          run.stdout = await cas.put(stdout);
          run.stderr = await cas.put("");
          run.envSnapshot = await cas.put(JSON.stringify(env));
          run.environmentRevisionId = envRev;
          Object.assign(run, extra);
          await store.appendExecutionRun(run);
          return run;
        };
        const codePy1 = "import pandas as pd\\nprint('v1-py')\\n";
        const codeR1 = "cat('v1-r')\\n";
        const codePy2 = "import pandas as pd\\nprint('v2-py')\\n";
        const runPy1 = await makeRun("run-req01-py1", "turn-req01-a", "python", "run_python", codePy1, "py-out-v1\\n", { PY_ENV: "1" }, "env-req01-py");
        const runR1 = await makeRun("run-req01-r1", "turn-req01-a", "r", "run_r", codeR1, "r-out-v1\\n", { R_ENV: "1" }, "env-req01-r");
        const v1 = await store.createArtifactVersion({
          content: await cas.put("result,value\\n1,v1\\n"), executionRunIds: [runPy1.id, runR1.id],
          inputArtifactVersionIds: [raw1.version.id], kind: "dataset", logicalName: "result.csv",
          mediaType: "text/csv", origin: "llm_declared", sessionId: sidA, turnId: "turn-req01-a",
        });
        const runPy2 = await makeRun("run-req01-py2", "turn-req01-b", "python", "run_python", codePy2, "py-out-v2\\n", { PY_ENV: "2" }, "env-req01-py");
        const v2 = await store.createArtifactVersion({
          artifactId: v1.artifact.id, baseVersionId: v1.version.id,
          content: await cas.put("result,value\\n1,v2\\n"), executionRunIds: [runPy2.id],
          inputArtifactVersionIds: [raw2.version.id], kind: "dataset", logicalName: "result.csv",
          mediaType: "text/csv", origin: "llm_declared", sessionId: sidA, turnId: "turn-req01-b",
        });
        const runSource = await makeRun("run-req01-src", "turn-req01-s", "shell", "run_shell",
          "cat notes.txt\\n", "source-linked-log\\n", { SOURCE_ENV: "1" }, "env-req01-py");
        const sourceLinked = await store.createArtifactVersion({
          content: await cas.put("source,linked\\n"), executionRunIds: [runSource.id],
          kind: "dataset", logicalName: "source-linked.csv", mediaType: "text/csv",
          origin: "llm_declared", sessionId: sidA, turnId: "turn-req01-s",
        });
        const report = await store.createArtifactVersion({
          content: await cas.put("# 报告\\n\\n见 [artifact1] 与 [artifact2]。\\n"), kind: "markdown",
          logicalName: "report.md", mediaType: "text/markdown", origin: "llm_declared",
          sessionId: sidB, references: [
            { id: v1.artifact.id, kind: "artifact", label: "artifact1", version: 1 },
            { id: sourceLinked.artifact.id, kind: "artifact", label: "artifact2", version: 1 },
          ],
          turnId: "turn-req01-b",
        });
        return {
          projectId: project.id, sessionA: sidA, sessionB: sidB,
          resultArtifactId: v1.artifact.id, v1Id: v1.version.id, v2Id: v2.version.id,
          rawArtifactId: raw1.artifact.id, rawVersionId: raw1.version.id, raw2VersionId: raw2.version.id,
          sourceLinkedArtifactId: sourceLinked.artifact.id,
          sourceLinkedVersion: sourceLinked.version.version,
          sourceLinkedContentHash: sourceLinked.version.content.hash,
          sourceLinkedVersionId: sourceLinked.version.id,
          sourceRun: {
            id: runSource.id,
            codeHash: runSource.code.hash, codeSize: runSource.code.size,
            stdoutHash: runSource.stdout.hash, stdoutSize: runSource.stdout.size,
            stderrHash: runSource.stderr.hash, stderrSize: runSource.stderr.size,
          },
        };
      `);

      const launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      await waitForMemoryHealthy(client, info);
      // Upload a SourceFile and mirror the source-linked artifact's execution
      // with that SourceFile as an input so the graph knows the dependency.
      const origin = sidecarOrigin(epoch);
      const fileId = `source_file:session:${seeded.sessionA}:notes.txt`;
      await sidecarUploadFile(origin, info, {
        fileId, mediaType: "text/plain", name: "notes.txt", path: "notes.txt", sessionId: seeded.sessionA,
      });
      const mirrored = await memorySidecar(origin, info, "/observe/execution", {
        code_hash: seeded.sourceRun.codeHash,
        code_hash_size: seeded.sourceRun.codeSize,
        execution_id: seeded.sourceRun.id,
        exit_code: 0,
        finished_at: "2026-10-01T08:30:00.000Z",
        input_source_files: [{ file_id: fileId }],
        language: "shell",
        produced_artifacts: [{
          artifact_id: seeded.sourceLinkedArtifactId,
          content_hash: seeded.sourceLinkedContentHash,
          input_artifact_versions: [],
          logical_name: "source-linked.csv",
          media_type: "text/csv",
          path: "source-linked.csv",
          project_id: seeded.projectId,
          turn_id: "turn-req01-s",
          version: seeded.sourceLinkedVersion,
        }],
        session_id: seeded.sessionA,
        started_at: "2026-10-01T08:00:00.000Z",
        status: "succeeded",
        stderr_hash: seeded.sourceRun.stderrHash,
        stdout_hash: seeded.sourceRun.stdoutHash,
        tool: "run_shell",
        turn_id: "turn-req01-s",
      });
      expect(mirrored.status, mirrored.text).toBe(200);

      let win = launched.win;
      let dialog = win.locator(".artifact-dialog");
      let prov = dialog.locator(".memory-artifact-provenance");
      const downloads: Array<{ bytes: Buffer; name: string }> = [];
      const collect = async (action: () => Promise<void>) => {
        const download = await collectUiDownload(win, action);
        downloads.push(download);
      };
      const openAlias = async (alias: string) => {
        await selectSession(win, "报告会话B");
        await openReport(win, "report.md", "见");
        await reportChip(win, alias).click();
        await expect(dialog).toBeVisible();
      };
      const verifyVersion = async (versionId: string, expected: {
        codeNames: string[]; codeBodies: string[]; envPackages: string[]; logText: string; envVars: string[];
      }) => {
        const picker = dialog.getByRole("combobox", { name: "产物版本" });
        await picker.selectOption(versionId);
        await expect(dialog.locator(".data-table tbody")).toBeVisible();
        await dialog.getByRole("button", { name: "溯源" }).click();
        const codes = prov.locator(".memory-code");
        await expect(codes).toHaveCount(expected.codeBodies.length);
        const scriptButtons = prov.getByRole("button", { name: "下载脚本" });
        await expect(scriptButtons).toHaveCount(expected.codeBodies.length);
        for (let index = 0; index < expected.codeBodies.length; index += 1) {
          await expect(codes.nth(index).locator(".memory-code-body")).toContainText(expected.codeBodies[index]!);
          const before = downloads.length;
          await collect(() => scriptButtons.nth(index).click());
          expect(downloads.length).toBe(before + 1);
          expect(downloads.at(-1)!.bytes.toString("utf8")).toBe(expected.codeBodies[index]);
          expect(downloads.at(-1)!.name).toMatch(/^artifact-v\d+-run-.+\.(py|R|sh)$/u);
        }
        const envTexts: string[] = [];
        for (const text of await prov.locator(".memory-environment").allTextContents()) envTexts.push(text);
        for (const pkg of expected.envPackages) expect(envTexts.join("\n")).toContain(pkg);
        for (const variable of expected.envVars) await expect(prov.locator(".memory-process-environment")).toContainText(variable);
        await expect(prov.locator(".memory-log-body").first()).toContainText(expected.logText);
        const apiProv = await apiJson<{
          code: Array<{ code: string; runId: string; language: string }>;
          executionLog: Array<{ processEnvironment: Record<string, string> | null; stdout: string }>;
          environments: Array<{ packages: string[] }>;
          version: { id: string };
        }>(client!, `/api/sessions/${seeded.sessionB}/artifact-versions/${versionId}/provenance`);
        expect(apiProv.version.id).toBe(versionId);
        expect(apiProv.code.map((item) => item.code)).toEqual(expected.codeBodies);
        expect(apiProv.environments.map((env) => env.packages.join(",")).join("|")).toContain(expected.envPackages[0]!);
      };

      await openAlias("artifact1");
      await dialog.getByRole("button", { name: "溯源" }).click();
      await expect(prov.getByRole("button", { name: /raw\.csv/u })).toBeVisible();
      // Upstream artifact click opens the exact upstream version beside the
      // dialog; the provenance dialog stays pinned to v1.
      await prov.getByRole("button", { name: /raw\.csv/u }).click();
      const panel = win.locator(".workspace-panel");
      await expect(panel.locator(".doc-tab.is-active .doc-tab-name")).toHaveText("raw.csv");
      await expect(panel.locator(".data-table tbody")).toContainText("one");
      await expect(panel.locator(".data-table tbody")).not.toContainText("two");
      await expect(dialog.locator("h2")).toHaveText("result.csv");
      await expect(dialog.getByRole("button", { name: "溯源" })).toHaveAttribute("aria-pressed", "true");
      await verifyVersion(seeded.v1Id, {
        codeNames: ["artifact-v1-run-req01-py1.py", "artifact-v1-run-req01-r1.R"],
        codeBodies: ["import pandas as pd\nprint('v1-py')\n", "cat('v1-r')\n"],
        envPackages: ["pandas==2.2.0", "numpy==1.26.4", "ggplot2==3.5.1"],
        envVars: ["PY_ENV", "R_ENV"],
        logText: "py-out-v1",
      });
      await verifyVersion(seeded.v2Id, {
        codeNames: ["artifact-v2-run-req01-py2.py"],
        codeBodies: ["import pandas as pd\nprint('v2-py')\n"],
        envPackages: ["pandas==2.2.0"],
        envVars: ["PY_ENV"],
        logText: "py-out-v2",
      });
      // Switching back binds the upstream artifact to v1 again.
      await verifyVersion(seeded.v1Id, {
        codeNames: ["artifact-v1-run-req01-py1.py", "artifact-v1-run-req01-r1.R"],
        codeBodies: ["import pandas as pd\nprint('v1-py')\n", "cat('v1-r')\n"],
        envPackages: ["pandas==2.2.0", "ggplot2==3.5.1"],
        envVars: ["PY_ENV", "R_ENV"],
        logText: "py-out-v1",
      });
      await expect(prov.getByRole("button", { name: /raw-2\.csv/u })).toHaveCount(0);

      // S-16/Q1: a SourceFile input must appear as an upstream object and, when
      // the UI exposes it, open the exact object rather than only its name.
      await win.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await openAlias("artifact2");
      await dialog.getByRole("button", { name: "溯源" }).click();
      const sourceApi = await apiJson<{
        dependencies: Array<{ artifact?: { logicalName?: string; name?: string }; kind?: string; version?: { id: string } }>;
      }>(client!, `/api/sessions/${seeded.sessionB}/artifact-versions/${seeded.sourceLinkedVersionId}/provenance`);
      const sourceDep = sourceApi.dependencies.find((dep) => dep.kind === "source_file" || dep.artifact?.logicalName === "notes.txt" || dep.artifact?.name === "notes.txt");
      expect(sourceDep, "Q1/S-16: source_file upstream dependency must not be dropped from the cited version's provenance").toBeDefined();
      const sourceUi = prov.locator(".memory-dependency").filter({ hasText: "notes.txt" });
      await expect(sourceUi, "Q1/S-16: upstream source_file must be visible in the provenance panel").toBeVisible();
      expect(await sourceUi.evaluate((element) => element.tagName), "Q1/S-16: upstream source_file must be openable, not a bare label").toBe("BUTTON");
      await win.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);

      // Cold restart: same version selection, bytes, scripts and environments.
      await client.close();
      client = await relaunchClient(client, { dataDir, portEpoch: epoch, userDataDir });
      win = await openLocaleWindow(client);
      dialog = win.locator(".artifact-dialog");
      prov = dialog.locator(".memory-artifact-provenance");
      await openAlias("artifact1");
      await expect(dialog.getByRole("combobox", { name: "产物版本" })).toHaveValue(seeded.v1Id);
      await verifyVersion(seeded.v1Id, {
        codeNames: ["artifact-v1-run-req01-py1.py", "artifact-v1-run-req01-r1.R"],
        codeBodies: ["import pandas as pd\nprint('v1-py')\n", "cat('v1-r')\n"],
        envPackages: ["pandas==2.2.0", "ggplot2==3.5.1"],
        envVars: ["PY_ENV", "R_ENV"],
        logText: "py-out-v1",
      });
      const collectTexts = [
        await win.locator("body").innerText(),
        ...downloads.map((entry) => entry.bytes.toString("utf8")),
      ];
      assertNoSecretText(collectTexts, [client.apiToken, stub.apiToken, "sciencediscovery-memory-graph-local"]);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });


  /**
   * E2E-META
   * Purpose: Verify the installed client reports dangling and cyclic upstream chains, missing execution runs, missing environment revisions and missing code/log CAS explicitly without fabricating links, and recovers once the missing data returns (E2E-M07-REQ-02).
   * Steps:
   *   1. Seed a normal artifact chain plus a dangling dependency, a cycle between two versions, a version whose execution run is absent, a run naming an absent environment revision and a run whose code blob is removed after launch; seed one report per scenario.
   *   2. Open the normal report and verify the readable chain; then open each broken report and check the readable parts stay intact and each missing link is named honestly (no fabricated upstream/environment/code/log and no loop or crash).
   *   3. Query the embedded provenance API for the same versions and check it carries the readable parts without inventing missing objects.
   *   4. Restore the missing run, environment revision and CAS blob (restarting for the catalog records) and verify the same citations recover with unchanged versions and upstream relations.
   * Environment: Installed NSIS client with embedded HyperBot; isolated userData/dataDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token only.
   * CostSideEffects: temporary userData/dataDir and restored CAS blob removed in finally.
   */



  /**
   * E2E-META
   * Purpose: Verify downloads bind to the version and Session at click time while version switches overlap held content/provenance responses, with no cross-version or cross-Session bytes and no duplicate dialogs (E2E-M07-REQ-03).
   * Steps:
   *   1. Seed two Sessions in one Project, each with a same-named artifact and its own versions/code, plus a report per Session; launch the installed client with route holds.
   *   2. Hold v2 content and switch v2 then v3: the disabled download never saves v2, and once released the current download is v3's bytes; legacy late responses do not overwrite v3.
   *   3. Hold v2 provenance, start a script download on the rendered v1 then switch: the saved script is v1's click-time code with v1's filename; releasing v2 only updates the view afterwards.
   *   4. Fail versions once, double-click retry: one dialog, one successful read; a repeated chip click still yields a single dialog.
   *   5. Hold v2 content, switch to Session B and release: B's download carries only B's bytes and the old response never lands in B.
   * Environment: Installed NSIS client with embedded HyperBot; isolated userData/dataDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-REQ-03 installed downloads stay bound to the click-time version under races", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(480_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-req-03-");
    const epoch = M07_WIN_EPOCHS[2];
    const stub = await createStub({ replyText: "M07_REQ_03_OK" });
    let client: PackagedClientHandle | undefined;
    try {
      const seeded = runStoreScript<{
        projectId: string; sessionA: string; sessionB: string;
        artifactA: string; v1Id: string; v2Id: string; v3Id: string;
        artifactB: string; bV1Id: string;
      }>(dataDir, `
        const project = await store.createProject("M07 REQ-03 download races");
        const sidA = (await store.createSession(project.id, "下载竞态会话A", {}, {}, { allowUnconfiguredModel: true })).id;
        const sidB = (await store.createSession(project.id, "下载竞态会话B", {}, {}, { allowUnconfiguredModel: true })).id;
        for (const sid of [sidA, sidB]) {
          await store.appendMessage(sid, "user", "下载产物");
          await store.appendMessage(sid, "assistant", "产物如下。");
        }
        const mkRun = async (sid, id, turnId, code, log) => {
          const run = ${JSON.stringify(EXECUTION_RUN_SHAPE("__SID__", "run-req03", "turn-req03", {
            code: { hash: "", size: 0 }, envSnapshot: null, stderr: { hash: "", size: 0 }, stdout: { hash: "", size: 0 },
          }))};
          run.sessionId = sid;
          run.id = id;
          run.turnId = turnId;
          run.kernelId = "kernel-" + id;
          run.code = await cas.put(code);
          run.stdout = await cas.put(log);
          run.stderr = await cas.put("");
          run.envSnapshot = await cas.put(JSON.stringify({ REQ03: id }));
          await store.appendExecutionRun(run);
          return run.id;
        };
        const r1 = await mkRun(sidA, "run-req03-v1", "turn-a1", "print('a-v1')", "a-v1-log");
        const v1 = await store.createArtifactVersion({
          content: await cas.put("样品,值\\nA,v1\\n"), executionRunIds: [r1],
          kind: "dataset", logicalName: "结果.csv", mediaType: "text/csv",
          origin: "llm_declared", sessionId: sidA, turnId: "turn-a1",
        });
        const r2 = await mkRun(sidA, "run-req03-v2", "turn-a2", "print('a-v2')", "a-v2-log");
        const v2 = await store.createArtifactVersion({
          artifactId: v1.artifact.id, baseVersionId: v1.version.id,
          content: await cas.put("样品,值\\nA,v2\\n"), executionRunIds: [r2],
          kind: "dataset", logicalName: "结果.csv", mediaType: "text/csv",
          origin: "llm_declared", sessionId: sidA, turnId: "turn-a2",
        });
        const r3 = await mkRun(sidA, "run-req03-v3", "turn-a3", "print('a-v3')", "a-v3-log");
        const v3 = await store.createArtifactVersion({
          artifactId: v1.artifact.id, baseVersionId: v2.version.id,
          content: await cas.put("样品,值\\nA,v3\\n"), executionRunIds: [r3],
          kind: "dataset", logicalName: "结果.csv", mediaType: "text/csv",
          origin: "llm_declared", sessionId: sidA, turnId: "turn-a3",
        });
        const reportA = await store.createArtifactVersion({
          content: await cas.put("# 报告A\\n\\n见 [artifact1]。\\n"), kind: "markdown", logicalName: "report-a.md",
          mediaType: "text/markdown", origin: "llm_declared", sessionId: sidA,
          references: [{ id: v1.artifact.id, kind: "artifact", label: "artifact1", version: 1 }], turnId: "turn-ra",
        });
        const rb = await mkRun(sidB, "run-req03-b1", "turn-b1", "print('b-only')", "b-v1-log");
        const bV1 = await store.createArtifactVersion({
          forceNewArtifact: true,
          content: await cas.put("样品,值\\nB,v1\\n"), executionRunIds: [rb],
          kind: "dataset", logicalName: "结果.csv", mediaType: "text/csv",
          origin: "llm_declared", sessionId: sidB, turnId: "turn-b1",
        });
        await store.createArtifactVersion({
          content: await cas.put("# 报告B\\n\\n见 [artifact1]。\\n"), kind: "markdown", logicalName: "report-b.md",
          mediaType: "text/markdown", origin: "llm_declared", sessionId: sidB,
          references: [{ id: bV1.artifact.id, kind: "artifact", label: "artifact1", version: 1 }], turnId: "turn-rb",
        });
        return {
          projectId: project.id, sessionA: sidA, sessionB: sidB,
          artifactA: v1.artifact.id, v1Id: v1.version.id, v2Id: v2.version.id, v3Id: v3.version.id,
          artifactB: bV1.artifact.id, bV1Id: bV1.version.id,
        };
      `);

      const launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      const win = launched.win;
      const dialog = win.locator(".artifact-dialog");
      const picker = dialog.getByRole("combobox", { name: "产物版本" });
      const prov = dialog.locator(".memory-artifact-provenance");
      const downloads: Array<{ bytes: Buffer; name: string }> = [];
      const collect = async (action: () => Promise<void>) => {
        const download = await collectUiDownload(win, action);
        downloads.push(download);
        return download;
      };
      const openSessionReport = async (title: string, reportName: string) => {
        await selectSession(win, title);
        await openReport(win, reportName, "见");
        await reportChip(win, "artifact1").click();
        await expect(dialog).toBeVisible();
      };

      const deferred = () => {
        let resolve!: () => void;
        const promise = new Promise<void>((done) => { resolve = done; });
        return { promise, resolve };
      };
      type Gate = { entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> };
      let holdContentV2: Gate | undefined;
      let holdProvV2: Gate | undefined;
      let contentHits = 0;
      let provenanceHits = 0;
      const contentPattern = /\/api\/sessions\/[^/]+\/artifact-versions\/[^/]+\/content$/u;
      const provenancePattern = /\/api\/sessions\/[^/]+\/artifact-versions\/[^/]+\/provenance$/u;
      await win.route(contentPattern, async (route) => {
        contentHits += 1;
        if (holdContentV2 && route.request().url().includes(`/${seeded.v2Id}/`)) {
          holdContentV2.entered.resolve();
          await holdContentV2.release.promise;
        }
        await route.continue();
      });
      await win.route(provenancePattern, async (route) => {
        provenanceHits += 1;
        if (holdProvV2 && route.request().url().includes(`/${seeded.v2Id}/`)) {
          holdProvV2.entered.resolve();
          await holdProvV2.release.promise;
        }
        await route.continue();
      });

      // 1) v2 content held; switch to v3; release v2: v3's bytes win and the
      // disabled download never saves the v2 response.
      await openSessionReport("下载竞态会话A", "report-a.md");
      await expect(picker).toHaveValue(seeded.v1Id);
      await expect(dialog.locator(".data-table tbody")).toContainText(/A\s*v1/u);
      holdContentV2 = { entered: deferred(), release: deferred() };
      await picker.selectOption(seeded.v2Id);
      await holdContentV2.entered.promise;
      const downloadButton = dialog.getByRole("button", { name: "下载当前版本" });
      await expect(downloadButton).toBeDisabled();
      await picker.selectOption(seeded.v3Id);
      await expect(dialog.locator(".data-table tbody")).toContainText(/A\s*v3/u);
      holdContentV2.release.resolve();
      holdContentV2 = undefined;
      await expect(dialog.locator(".data-table tbody")).toContainText(/A\s*v3/u);
      await expect(dialog.locator(".data-table tbody")).not.toContainText(/A\s*v2/u);
      await expect(downloadButton).toBeEnabled();
      const v3Download = await collect(() => downloadButton.click());
      expect(v3Download.name).toBe("结果.csv");
      expect(v3Download.bytes.toString("utf8")).toBe("样品,值\nA,v3\n");
      expect(contentHits).toBeGreaterThanOrEqual(1);

      // 2) v1 provenance rendered and its script downloads v1 bytes. While v2
      // provenance is loading the stale v1 script action is withdrawn, so a
      // click cannot save the wrong version; after release v2 becomes current.
      await picker.selectOption(seeded.v1Id);
      await dialog.getByRole("button", { name: "溯源" }).click();
      await expect(prov.locator(".memory-code-body")).toContainText("print('a-v1')");
      const v1Script = await collect(() => prov.getByRole("button", { name: "下载脚本" }).click());
      expect(v1Script.name).toBe("artifact-v1-run-req03-v1.py");
      expect(v1Script.bytes.toString("utf8")).toBe("print('a-v1')");
      holdProvV2 = { entered: deferred(), release: deferred() };
      await picker.selectOption(seeded.v2Id);
      await holdProvV2.entered.promise;
      await expect(prov.getByRole("button", { name: "下载脚本" })).toHaveCount(0);
      holdProvV2.release.resolve();
      holdProvV2 = undefined;
      await expect(prov.locator(".memory-code-body")).toContainText("print('a-v2')");
      await expect(prov.locator(".memory-code-body")).not.toContainText("print('a-v3')");
      expect(provenanceHits).toBeGreaterThanOrEqual(1);

      // 3) A failing versions list then a rapid double retry leaves one dialog
      // and one successful read; a repeated chip click never stacks dialogs.
      let versionsFail = true;
      let versionsHits = 0;
      const versionsPattern = new RegExp(`/api/sessions/${seeded.sessionA}/artifacts/${seeded.artifactA}/versions$`, "u");
      await win.route(versionsPattern, async (route) => {
        versionsHits += 1;
        if (versionsFail) {
          versionsFail = false;
          await route.fulfill({ contentType: "application/json", status: 500, body: JSON.stringify({ error: "versions temporary failure" }) });
          return;
        }
        await route.continue();
      });
      await win.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await reportChip(win, "artifact1").click();
      await expect(dialog.locator(".memory-state")).toContainText("打不开这条产物。");
      await dialog.getByRole("button", { name: "重试" }).dblclick();
      await expect(dialog.locator("h2")).toHaveText("结果.csv");
      await expect(dialog.locator(".data-table tbody")).toContainText(/A\s*v1/u);
      await expect(dialog).toHaveCount(1);
      expect(versionsHits).toBeGreaterThanOrEqual(2);
      await win.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await reportChip(win, "artifact1").evaluate((element) => {
        (element as HTMLElement).click();
        (element as HTMLElement).click();
      });
      await expect(dialog).toHaveCount(1);
      await win.unroute(versionsPattern);

      // 4) Hold v2 content, switch to Session B, release: B's download carries
      // only B's bytes and the late A response never opens or overwrites B.
      // Reload to clear the per-client immutable document cache before holding
      // v2's content again; then reopen fresh in A.
      await win.keyboard.press("Escape").catch(() => undefined);
      await expect(dialog).toHaveCount(0);
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await openSessionReport("下载竞态会话A", "report-a.md");
      holdContentV2 = { entered: deferred(), release: deferred() };
      await picker.selectOption(seeded.v2Id);
      await holdContentV2.entered.promise;
      await win.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await selectSession(win, "下载竞态会话B");
      await openReport(win, "report-b.md", "见");
      await reportChip(win, "artifact1").click();
      const bPicker = dialog.getByRole("combobox", { name: "产物版本" });
      await expect(bPicker).toHaveValue(seeded.bV1Id);
      await expect(dialog.locator(".data-table tbody")).toContainText(/B\s*v1/u);
      holdContentV2.release.resolve();
      holdContentV2 = undefined;
      await win.waitForTimeout(150);
      await expect(dialog).toHaveCount(1);
      await expect(bPicker).toHaveValue(seeded.bV1Id);
      await expect(dialog.locator(".data-table tbody")).toContainText(/B\s*v1/u);
      await expect(dialog.locator(".data-table tbody")).not.toContainText(/A\s*v2/u);
      const bDownload = await collect(() => dialog.getByRole("button", { name: "下载当前版本" }).click());
      expect(bDownload.name).toBe("结果.csv");
      expect(bDownload.bytes.toString("utf8")).toBe("样品,值\nB,v1\n");
      await win.keyboard.press("Escape");
      await win.unroute(contentPattern);
      await win.unroute(provenancePattern);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });


});
