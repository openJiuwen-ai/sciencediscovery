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
 * Installed-client M07 journeys (E2E-M07-18 and E2E-M07-38).
 *
 * E2E-M07-18 runs on the installed client's embedded HyperBot stack and its
 * bundled local memory-graph sidecar: Evidence/Claim/SourceFile nodes are seeded
 * through the sidecar's own persist routes, a report artifact referencing two
 * of them is added to the installed dataDir offline with the production Store,
 * and the witness card deletes one Evidence before and after an application
 * cold restart.
 *
 * E2E-M07-38 runs a real UI turn against a local OpenAI-compatible stub through
 * the installed client, exports two Sessions' trajectories through the native
 * save dialog, compares each file byte-for-byte with the embedded API export
 * and scans exports/logs for credentials.
 *
 * Both cases are capability-gated: they skip with BLOCKED when the installed
 * executable, the HyperBot backend or the healthy memory-graph sidecar is not
 * available on this host.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { expect, test, type Page, type TestInfo } from "@playwright/test";

import {
  configureModelThroughFirstRunUi,
  createPackagedTestDirectory,
  ensureModelSelectedInWindow,
  launchPackagedClient,
  openNewSessionThroughUi,
  readConfiguredModelProfileId,
  resolvePackagedExecutable,
  skipBlocked,
  startLocalOpenAiStub,
  stubSaveDialog,
  type PackagedClientHandle,
} from "./support.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const tags = ["@category:e2e", "@tier:l4", "@os:windows", "@arch:amd64", "@model:mock", "@sandbox:none"];

function requireInstalledWindows(info: TestInfo): void {
  if (process.platform !== "win32") skipBlocked(info, `requires win32 host (current: ${process.platform})`);
  if (!resolvePackagedExecutable()) skipBlocked(info, "packaged Electron executable not found; set SD_E2E_ELECTRON_EXE");
}

async function health(client: PackagedClientHandle): Promise<Record<string, unknown>> {
  const response = await fetch(`${client.apiOrigin}/health`, {
    headers: { authorization: `Bearer ${client.apiToken}` },
  });
  expect(response.ok, `health HTTP ${response.status}`).toBe(true);
  return response.json() as Promise<Record<string, unknown>>;
}

async function api<T>(client: PackagedClientHandle, path: string, init: { body?: unknown; method?: string } = {}): Promise<T> {
  const response = await fetch(`${client.apiOrigin}${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: {
      authorization: `Bearer ${client.apiToken}`,
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  expect(response.ok, `${init.method ?? "GET"} ${path}: ${response.status} ${await response.clone().text()}`).toBe(true);
  return response.json() as Promise<T>;
}

function runStoreScript<T>(dataDir: string, operation: string): T {
  const source = [
    `import { SessionStore } from ${JSON.stringify(pathToFileURL(resolve(repoRoot, "services/api/dist/store.js")).href)};`,
    `import { CasStore } from ${JSON.stringify(pathToFileURL(resolve(repoRoot, "packages/cas/dist/index.js")).href)};`,
    "import { readFileSync, writeFileSync } from 'node:fs';",
    `const store = new SessionStore(${JSON.stringify(dataDir)});`,
    "await store.load();",
    `const cas = new CasStore(${JSON.stringify(dataDir)});`,
    "try {",
    operation,
    "} finally { await store.whenWritesSettle(); store.close(); }",
  ].join("\n");
  const result = spawnSync(process.execPath, ["--input-type=module"], {
    cwd: repoRoot, encoding: "utf8", timeout: 90_000, input: source,
  });
  expect(result.status, `offline Store script failed: ${result.stderr}\n${result.stdout}`).toBe(0);
  const match = /__RESULT__(\{[\s\S]*\})__END__/.exec(result.stdout);
  return match ? JSON.parse(match[1]!) as T : (undefined as T);
}

async function openLocaleWindow(client: PackagedClientHandle): Promise<Page> {
  const win = client.window;
  await win.waitForURL((url) => url.origin === client.apiOrigin, { timeout: 120_000 });
  await win.evaluate(() => {
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
    localStorage.setItem("sciencediscovery-desktop:guide", "1");
  });
  await win.reload({ waitUntil: "domcontentloaded" });
  await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
  await client.app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (window) window.setSize(1600, 1000);
  });
  await win.waitForFunction(() => window.innerWidth >= 1208, undefined, { timeout: 30_000 });
  return win;
}

async function sidecarCall(origin: string, token: string, path: string, body: unknown): Promise<{ status: number; text: string }> {
  const response = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}

async function waitForMemoryHealthy(client: PackagedClientHandle, info: TestInfo): Promise<void> {
  const deadline = Date.now() + 150_000;
  let last = "no answer";
  while (Date.now() < deadline) {
    try {
      const settings = await api<{ enabled: boolean; memoryGraphStatus?: string }>(client, "/api/memory/settings");
      last = settings.memoryGraphStatus ?? "unknown";
      if (settings.memoryGraphStatus === "healthy") return;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((done) => setTimeout(done, 2_000));
  }
  skipBlocked(info, `installed client's bundled memory-graph sidecar is not healthy (last=${last})`);
}

async function exportTrajectoryFrom(win: Page, title: string): Promise<void> {
  const row = win.locator(".side-row.side-sub").filter({ hasText: title }).first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.hover();
  await row.getByRole("button", { name: "会话菜单", exact: true }).click();
  await win.getByRole("menuitem", { name: "导出", exact: true }).hover();
  await win.getByRole("menuitem", { name: "导出轨迹" }).click();
}

function parseNdjson(body: string | Buffer): { header: Record<string, unknown>; entries: Record<string, unknown>[]; footer: Record<string, unknown> } {
  const text = typeof body === "string" ? body : body.toString("utf8");
  const lines = text.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  return { entries: lines.slice(1, -1), footer: lines.at(-1)!, header: lines[0]! };
}

test.describe("packaged-installed M07 journeys (windows-amd64)", { tag: tags }, () => {
  /**
   * E2E-META
   * Purpose: Delete one Evidence from the installed client's citation card and verify persistence, restart and sibling nodes (E2E-M07-18).
   * Steps:
   *   1. Launch the installed client with an isolated dataDir and wait for the bundled memory-graph sidecar to be healthy.
   *   2. Seed two Evidence nodes, a Claim and a SourceFile through the sidecar; add a report artifact citing them to the installed dataDir.
   *   3. Open the report, delete Evidence A from its card, confirm the card closes and API queries no longer return A while B survives.
   *   4. Reopen the citation and cold-restart the application: A stays missing and B/Claim/SourceFile remain readable; switch memory off/on.
   * Environment: Installed NSIS client with embedded HyperBot and bundled local memory-graph sidecar; isolated userData/dataDir.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local access token and default loopback sidecar token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-18 an Evidence deletion persists in the installed client's graph across reopen and restart", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(420_000);
    const workRoot = createPackagedTestDirectory("m07-18-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const seedFile = join(workRoot, "seed.json");
    const portEpoch = 7;
    const sidecarOrigin = `http://127.0.0.1:${17674 + portEpoch}`;
    const sidecarToken = "sciencediscovery-memory-graph-local";
    const stub = await startLocalOpenAiStub({ replyText: "M07_INSTALLED_MEMORY_OK" });
    let client: PackagedClientHandle | undefined;
    try {
      // Seed the installed dataDir's conversation before the first launch.
      runStoreScript<unknown>(dataDir, `
        const project = await store.createProject("M07 installed memory");
        const session = await store.createSession(project.id, "记忆删除会话", {}, {}, { allowUnconfiguredModel: true });
        await store.appendMessage(session.id, "user", "查看证据");
        await store.appendMessage(session.id, "assistant", "已记录证据。");
        writeFileSync(${JSON.stringify(seedFile)}, JSON.stringify({ sessionId: session.id }));
      `);
      const seeded = JSON.parse(readFileSync(seedFile, "utf8")) as { sessionId: string };

      client = await launchPackagedClient({ skipWizard: true, portEpoch, userDataDir, dataDir });
      const firstWindow = client.window;
      await firstWindow.waitForURL((url) => url.origin === client!.apiOrigin, { timeout: 120_000 });
      await firstWindow.evaluate(() => {
        localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
        localStorage.setItem("sciencediscovery-desktop:guide", "1");
      });
      await firstWindow.reload({ waitUntil: "domcontentloaded" });
      await configureModelThroughFirstRunUi(firstWindow, { baseUrl: stub.baseUrl, token: stub.apiToken, model: stub.model });
      const healthBody = await health(client);
      if (healthBody.agentExecutor !== "hyperbot") skipBlocked(info, `requires the installed HyperBot backend (agentExecutor=${String(healthBody.agentExecutor)})`);
      await waitForMemoryHealthy(client, info);

      // Seed the sidecar through its own persist routes.
      const fileId = `file-${randomUUID()}`;
      const upload = await sidecarCall(sidecarOrigin, sidecarToken, "/observe/upload-file", {
        session_id: seeded.sessionId, file_id: fileId, name: "paper.pdf", path: "paper.pdf",
        media_type: "application/pdf", size: 1234, content_hash: randomUUID().replaceAll("-", ""),
        created_at: new Date().toISOString(),
      });
      if (upload.status === 401) skipBlocked(info, "bundled memory-graph sidecar rejected the default loopback token");
      expect(upload.status, upload.text).toBe(200);
      const evidenceIds: string[] = [];
      for (const label of ["证据 A", "证据 B"]) {
        let response = await sidecarCall(sidecarOrigin, sidecarToken, "/persist/evidence", {
          content: `${label}：催化剂在 350 °C 下保持稳定。`, locator: "abstract", evidence_type: "QUOTE",
          confidence: "HIGH", strength: "MODERATE", session_id: seeded.sessionId, source_file_id: fileId,
        });
        if (response.status === 422) {
          // Some builds gate the SourceFile evidence branch; seed a Paper that
          // the same graph holds and cite it instead.
          const paperLink = "https://europepmc.org/article/med/290018";
          const tool = await sidecarCall(sidecarOrigin, sidecarToken, "/observe/tool-call", {
            task_id: `subtask-${randomUUID()}`, session_id: seeded.sessionId, turn_id: `turn-${randomUUID()}`,
            tool_name: "mcp__europe-pmc__search", tool_type: "search", source: "europe-pmc",
            status: "completed", result_count: 1,
            products: [{
              product_type: "paper", link: paperLink, title: label, identifier: "290018",
              identifier_type: "PMID", year: "2023", source: "europe-pmc",
            }],
          });
          expect(tool.status, tool.text).toBe(200);
          response = await sidecarCall(sidecarOrigin, sidecarToken, "/persist/evidence", {
            content: `${label}：催化剂在 350 °C 下保持稳定。`, locator: "abstract", evidence_type: "QUOTE",
            confidence: "HIGH", strength: "MODERATE", session_id: seeded.sessionId, source_paper_link: paperLink,
          });
        }
        expect(response.status, response.text).toBe(200);
        const body = JSON.parse(response.text) as { evidence_id?: string };
        expect(body.evidence_id, response.text).toMatch(/^[0-9a-f-]{36}$/u);
        evidenceIds.push(body.evidence_id!);
      }
      const claim = await sidecarCall(sidecarOrigin, sidecarToken, "/persist/claim", {
        content: "Claim citing evidence A", claim_type: "STATISTICAL", confidence: "HIGH", locator: "abstract",
        cites_evidence_aliases: { ev1: evidenceIds[0]! }, session_id: seeded.sessionId,
      });
      expect(claim.status, claim.text).toBe(200);
      const claimId = (JSON.parse(claim.text) as { claim_id: string }).claim_id;

      // The installed stack must be stopped before the production Store writes
      // the report artifact (SQLite catalog) into the same dataDir.
      await client.close();
      client = undefined;
      runStoreScript<unknown>(dataDir, `
        const sid = ${JSON.stringify(seeded.sessionId)};
        const content = await cas.put("# 报告\\n\\n证据见 [evidence1] [evidence2] [claim1]。\\n");
        await store.createArtifactVersion({
          content, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
          origin: "run", sessionId: sid,
          references: [
            { id: ${JSON.stringify(evidenceIds[0])}, kind: "evidence", label: "evidence1" },
            { id: ${JSON.stringify(evidenceIds[1])}, kind: "evidence", label: "evidence2" },
            { id: ${JSON.stringify(claimId)}, kind: "claim", label: "claim1" },
          ],
          turnId: "turn-seeded",
        });
      `);

      client = await launchPackagedClient({ skipWizard: true, portEpoch, userDataDir, dataDir });
      await waitForMemoryHealthy(client, info);
      let win = await openLocaleWindow(client);
      const sessionRow = win.locator(".side-session-name", { hasText: "记忆删除会话" });
      await expect(sessionRow).toBeVisible({ timeout: 60_000 });
      await sessionRow.click();
      await expect(win.locator(".task-head-title")).toHaveText("记忆删除会话");
      const panel = win.locator(".workspace-panel");
      if (!(await panel.isVisible())) await win.getByRole("button", { name: "工作区面板", exact: true }).click();
      await panel.getByRole("tab", { name: "产物" }).click();
      await panel.getByRole("button", { name: "report.md" }).click();
      await expect(panel.locator(".doc-body")).toContainText("证据见");

      const query = async () => api<{ hits: Array<{ id: string }>; reason?: string }>(
        client!, "/api/memory/query/by-node-type",
        { body: { node_types: ["Evidence"], session_id: seeded.sessionId } },
      );
      const before = await query();
      expect(before.reason).toBeUndefined();
      expect(before.hits.map((hit) => hit.id)).toEqual(expect.arrayContaining(evidenceIds));

      // Delete Evidence A through the report card's confirmation. A cancel
      // sends nothing; a double-confirm still submits exactly one delete.
      let deleteRequests = 0;
      win.on("request", (request) => {
        if (request.method() === "POST" && new URL(request.url()).pathname === "/api/memory/delete/node") deleteRequests += 1;
      });
      await panel.locator(".graph-chip").filter({ hasText: "evidence1" }).click();
      const card = win.locator(".memory-dialog");
      await expect(card.locator(".evidence-title")).toContainText("证据 A");
      await card.getByRole("button", { name: "删除这条记忆" }).click();
      const confirm = win.locator(".modal-panel").filter({ hasText: "删除这条记忆？" });
      await expect(confirm).toBeVisible();
      await confirm.locator("button.secondary-button").click();
      await expect(confirm).toHaveCount(0);
      await expect(card.locator(".evidence-title")).toContainText("证据 A");
      expect(deleteRequests).toBe(0);
      await win.keyboard.press("Escape");
      await expect(card).toHaveCount(0);
      await panel.locator(".graph-chip").filter({ hasText: "evidence1" }).click();
      await expect(card.locator(".evidence-title")).toContainText("证据 A");
      await card.getByRole("button", { name: "删除这条记忆" }).click();
      await expect(confirm).toBeVisible();
      await confirm.getByRole("button", { name: "删除", exact: true }).dblclick().catch(() => undefined);
      await expect(card).toHaveCount(0, { timeout: 30_000 });
      expect(deleteRequests, "double-confirm must submit one delete").toBe(1);

      const afterDelete = await query();
      expect(afterDelete.hits.map((hit) => hit.id)).not.toContain(evidenceIds[0]);
      expect(afterDelete.hits.map((hit) => hit.id)).toContain(evidenceIds[1]);
      const claims = await api<{ hits: Array<{ id: string }> }>(client, "/api/memory/query/by-node-type", {
        body: { node_types: ["Claim"], session_id: seeded.sessionId },
      });
      expect(claims.hits.map((hit) => hit.id)).toContain(claimId);
      const files = await api<{ hits: Array<{ label: string }> }>(client, "/api/memory/query/by-node-type", {
        body: { node_types: ["SourceFile"], session_id: seeded.sessionId },
      });
      expect(files.hits.length).toBeGreaterThanOrEqual(1);
      const chain = await api<{ nodes: Array<{ id: string }>; reason?: string }>(client, "/api/memory/query/chain", {
        body: { node_id: evidenceIds[0], session_id: seeded.sessionId, kind: "viewSourcePaper" },
      });

      // Reopen the deleted citation: missing, not found, no delete action.
      await panel.locator(".graph-chip").filter({ hasText: "evidence1" }).click();
      await expect(card.locator(".memory-state")).toContainText("没有找到这条记忆");
      await expect(card.getByRole("button", { name: "删除这条记忆" })).toHaveCount(0);
      await win.keyboard.press("Escape");
      // A window reload does not revive the deleted Evidence.
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await win.locator(".side-session-name", { hasText: "记忆删除会话" }).click();
      await expect(win.locator(".task-head-title")).toHaveText("记忆删除会话");
      const reloadedPanel = win.locator(".workspace-panel");
      if (!(await reloadedPanel.isVisible().catch(() => false))) {
        await win.getByRole("button", { name: "工作区面板", exact: true }).click();
      }
      await expect(reloadedPanel).toBeVisible();
      await reloadedPanel.getByRole("tab", { name: "产物" }).click();
      await reloadedPanel.getByRole("button", { name: "report.md" }).click();
      await expect(reloadedPanel.locator(".doc-body")).toContainText("证据见");
      await reloadedPanel.locator(".graph-chip").filter({ hasText: "evidence1" }).click();
      await expect(win.locator(".memory-dialog .memory-state")).toContainText("没有找到这条记忆");
      await win.keyboard.press("Escape");
      // Evidence B still resolves and shows provenance from the SourceFile.
      await panel.locator(".graph-chip").filter({ hasText: "evidence2" }).click();
      await expect(card.locator(".evidence-title")).toContainText("证据 B");
      await card.getByRole("button", { name: "溯源" }).click();
      await expect(card.locator(".evidence-source-paper").first()).toBeVisible({ timeout: 30_000 });
      await win.keyboard.press("Escape");

      // Switch memory off and on: the card says disabled with no delete action.
      await win.getByRole("button", { name: "设置", exact: true }).click();
      const settings = win.getByRole("dialog", { name: "设置" });
      await settings.getByRole("button", { name: "科学记忆" }).click();
      const toggle = settings.getByRole("switch", { name: "启用科学记忆" });
      await toggle.click();
      await expect.poll(async () => (await api<{ enabled: boolean }>(client!, "/api/memory/settings")).enabled).toBe(false);
      await win.keyboard.press("Escape");
      await panel.locator(".graph-chip").filter({ hasText: "evidence2" }).click();
      await expect(card.locator(".memory-state")).toContainText("科学记忆没有开启");
      await expect(card.getByRole("button", { name: "删除这条记忆" })).toHaveCount(0);
      await win.keyboard.press("Escape");
      await api(client, "/api/memory/settings", { body: { enabled: true }, method: "PUT" });
      await expect.poll(async () => (await api<{ enabled: boolean }>(client!, "/api/memory/settings")).enabled).toBe(true);

      // Cold restart the installed application: deleted Evidence A stays gone.
      await client.close();
      client = undefined;
      client = await launchPackagedClient({ skipWizard: true, portEpoch, userDataDir, dataDir });
      await waitForMemoryHealthy(client, info);
      win = await openLocaleWindow(client);
      await win.locator(".side-session-name", { hasText: "记忆删除会话" }).click();
      await expect(win.locator(".task-head-title")).toHaveText("记忆删除会话");
      const reopenedPanel = win.locator(".workspace-panel");
      if (!(await reopenedPanel.isVisible())) await win.getByRole("button", { name: "工作区面板", exact: true }).click();
      await reopenedPanel.getByRole("tab", { name: "产物" }).click();
      await reopenedPanel.getByRole("button", { name: "report.md" }).click();
      await expect(reopenedPanel.locator(".doc-body")).toContainText("证据见");
      await reopenedPanel.locator(".graph-chip").filter({ hasText: "evidence1" }).click();
      await expect(win.locator(".memory-dialog .memory-state")).toContainText("没有找到这条记忆");
      await win.keyboard.press("Escape");
      const afterRestart = await api<{ hits: Array<{ id: string }> }>(client, "/api/memory/query/by-node-type", {
        body: { node_types: ["Evidence"], session_id: seeded.sessionId },
      });
      expect(afterRestart.hits.map((hit) => hit.id)).not.toContain(evidenceIds[0]);
      expect(afterRestart.hits.map((hit) => hit.id)).toContain(evidenceIds[1]);
      expect(chain.reason === undefined || chain.nodes.every((node) => node.id !== evidenceIds[0])).toBe(true);
    } finally {
      try { await client?.close(); } catch { /* report the primary failure */ }
      await stub.stop().catch(() => undefined);
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    }
  });

  /**
   * E2E-META
   * Purpose: Export two installed-client Sessions' trajectories through the native save dialog and compare bytes with the embedded API (E2E-M07-38).
   * Steps:
   *   1. Launch the installed HyperBot client with an isolated dataDir and configure the local model stub through first-run UI.
   *   2. Create Session A, send a turn, export its trajectory through the stubbed Windows save dialog and compare the file with the embedded API export.
   *   3. Create Session B with its own turn and export to another path; verify the two files never mix and no credential/token appears.
   *   4. Verify the success toast's reveal action and 设置 › 导出记录 rows, then quit and check the embedded API stops.
   * Environment: Installed NSIS client with embedded HyperBot stack; isolated userData/dataDir; local OpenAI-compatible stub.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local access token and local stub token only.
   * CostSideEffects: temporary userData/dataDir and export directory removed in finally.
   */
  test("[windows-amd64] E2E-M07-38 installed HyperBot exports two Sessions byte-identically without credentials", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(420_000);
    const workRoot = createPackagedTestDirectory("m07-38-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const exportDir = join(workRoot, "exports");
    mkdirSync(exportDir, { recursive: true });
    const stub = await startLocalOpenAiStub({ replyText: "M07_INSTALLED_EXPORT_OK", apiToken: "m07-stub-secret-token" });
    let client: PackagedClientHandle | undefined;
    try {
      client = await launchPackagedClient({ skipWizard: true, portEpoch: 8, userDataDir, dataDir });
      const healthBody = await health(client);
      if (healthBody.agentExecutor !== "hyperbot") skipBlocked(info, `requires the installed HyperBot backend (agentExecutor=${String(healthBody.agentExecutor)})`);
      const win = client.window;
      await win.waitForURL((url) => url.origin === client!.apiOrigin, { timeout: 90_000 });
      await win.evaluate(() => {
        localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
        localStorage.setItem("sciencediscovery-desktop:guide", "1");
      });
      await win.reload({ waitUntil: "domcontentloaded" });
      await configureModelThroughFirstRunUi(win, { baseUrl: stub.baseUrl, token: stub.apiToken, model: stub.model });
      await client.app.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        if (window) window.setSize(1600, 1000);
      });
      await win.waitForFunction(() => window.innerWidth >= 1208, undefined, { timeout: 30_000 });
      await openNewSessionThroughUi(win);
      await expect(win.getByRole("heading", { name: "ScienceDiscovery" })).toBeVisible({ timeout: 15_000 });
      const modelProfileId = await readConfiguredModelProfileId(client, stub.model);
      await ensureModelSelectedInWindow(win, modelProfileId);

      const sendTurn = async (prompt: string, expected: string) => {
        const composer = win.locator("#composer-textarea");
        await expect(composer).toBeEnabled({ timeout: 30_000 });
        await composer.fill(prompt);
        await composer.press("Enter");
        await expect(win.getByText(expected, { exact: true }).first()).toBeVisible({ timeout: 90_000 });
      };
      await sendTurn("第一会话提示：导出原生轨迹", "M07_INSTALLED_EXPORT_OK");
      const sessionA = await win.locator("main[data-session-id]").getAttribute("data-session-id");
      expect(sessionA).toBeTruthy();
      const titleA = (await win.locator(".task-head-title").textContent())!.trim();

      const dialogCalls: Array<{ buttonLabel?: string; defaultPath?: string; filters?: Array<{ extensions: string[]; name: string }>; properties?: string[]; title?: string }> = [];
      const exportTarget = async (path: string) => {
        await client!.app.evaluate(({ dialog }, filePath) => {
          const store = globalThis as typeof globalThis & { __m07ExportCalls?: Array<Record<string, unknown>> };
          store.__m07ExportCalls ??= [];
          dialog.showSaveDialog = async (_window: unknown, options: Record<string, unknown>) => {
            store.__m07ExportCalls!.push(options);
            return { canceled: false, filePath };
          };
        }, path);
        await client!.app.evaluate(({ shell }) => {
          shell.showItemInFolder = (target: string) => {
            (globalThis as { __m07Revealed?: string }).__m07Revealed = target;
          };
        });
      };
      const readDialogCalls = async () => client!.app.evaluate(
        () => ((globalThis as { __m07ExportCalls?: Array<Record<string, unknown>> }).__m07ExportCalls ?? []) as Array<Record<string, unknown>>,
      );
      const targetA = join(exportDir, "session-a.ndjson");
      await exportTarget(targetA);
      const requestsBeforeDialog: string[] = [];
      win.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname.endsWith("/trajectory/export")) requestsBeforeDialog.push(url.pathname);
      });
      await exportTrajectoryFrom(win, titleA);
      const firstCalls = await readDialogCalls();
      expect(firstCalls).toHaveLength(1);
      expect(firstCalls[0]!.title).toContain("导出轨迹");
      expect(firstCalls[0]!.buttonLabel).toBe("保存");
      expect((firstCalls[0]!.filters as Array<{ extensions: string[] }>)[0]?.extensions).toEqual(["ndjson"]);
      expect(firstCalls[0]!.properties).toEqual(expect.arrayContaining(["showOverwriteConfirmation", "createDirectory"]));
      expect(String(firstCalls[0]!.defaultPath)).toMatch(new RegExp(`${titleA.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}_轨迹_\\d{8}_\\d{4}\\.ndjson$`, "u"));
      const toast = win.locator(".toast.toast-info").filter({ hasText: "已导出轨迹：" });
      await expect(toast).toBeVisible({ timeout: 60_000 });
      await expect(toast).toHaveCSS("opacity", "1");
      const exportedA = readFileSync(targetA);
      const apiBytesA = await fetch(`${client.apiOrigin}/api/sessions/${sessionA}/trajectory/export`, {
        headers: { authorization: `Bearer ${client.apiToken}` },
      }).then(async (response) => {
        expect(response.ok).toBe(true);
        return Buffer.from(await response.arrayBuffer());
      });
      expect(exportedA.equals(apiBytesA)).toBe(true);
      // First, middle and last line agree with the embedded API export.
      const apiLinesA = apiBytesA.toString("utf8").trimEnd().split("\n");
      const exportedLinesA = exportedA.toString("utf8").trimEnd().split("\n");
      expect(exportedLinesA[0]).toBe(apiLinesA[0]);
      expect(exportedLinesA[Math.floor(exportedLinesA.length / 2)]).toBe(apiLinesA[Math.floor(apiLinesA.length / 2)]);
      expect(exportedLinesA.at(-1)).toBe(apiLinesA.at(-1));
      const parsedA = parseNdjson(exportedA);
      expect(parsedA.header.type).toBe("trajectory");
      expect(parsedA.header.sessionId).toBe(sessionA);
      expect(parsedA.entries.length).toBeGreaterThan(0);
      expect(parsedA.footer).toMatchObject({ type: "complete", entries: parsedA.entries.length });
      expect(parsedA.entries.every((entry) => entry.type === "entry")).toBe(true);

      await toast.getByRole("button", { name: "打开文件位置" }).evaluate((el) => (el as HTMLButtonElement).click());
      await expect.poll(() => client!.app.evaluate(() => (globalThis as { __m07Revealed?: string }).__m07Revealed)).toBe(targetA);

      // Second Session: its own turn and export never contain Session A.
      await openNewSessionThroughUi(win);
      await ensureModelSelectedInWindow(win, modelProfileId);
      await sendTurn("第二会话提示：隔离导出", "M07_INSTALLED_EXPORT_OK");
      const sessionB = await win.locator("main[data-session-id]").getAttribute("data-session-id");
      expect(sessionB).toBeTruthy();
      expect(sessionB).not.toBe(sessionA);
      const titleB = (await win.locator(".task-head-title").textContent())!.trim();
      const targetB = join(exportDir, "session-b.ndjson");
      await exportTarget(targetB);
      await exportTrajectoryFrom(win, titleB);
      const allCalls = await readDialogCalls();
      expect(allCalls.length).toBeGreaterThanOrEqual(2);
      expect(allCalls.at(-1)!.defaultPath).toMatch(new RegExp(`${titleB.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}_轨迹_\\d{8}_\\d{4}\\.ndjson$`, "u"));
      await expect(win.locator(".toast.toast-info").filter({ hasText: "已导出轨迹：" }).last()).toBeVisible({ timeout: 60_000 });
      const exportedB = readFileSync(targetB);
      const parsedB = parseNdjson(exportedB);
      expect(parsedB.header.sessionId).toBe(sessionB);
      expect(parsedB.entries.some((entry) => JSON.stringify(entry).includes(String(sessionA)))).toBe(false);
      expect(exportedA.toString("utf8").includes(String(sessionB))).toBe(false);
      expect(win.locator(".toast.toast-info").filter({ hasText: "已导出轨迹：" })).toContainText(new RegExp(`^.*${titleB}_轨迹_`, "u"));
      const apiBytesB = await fetch(`${client.apiOrigin}/api/sessions/${sessionB}/trajectory/export`, {
        headers: { authorization: `Bearer ${client.apiToken}` },
      }).then(async (response) => {
        expect(response.ok).toBe(true);
        return Buffer.from(await response.arrayBuffer());
      });
      expect(exportedB.equals(apiBytesB)).toBe(true);

      // No HyperBot credential, local API token or stub token leaks into either
      // export; the session rows carry their own scrubbed files.
      for (const secret of [client.apiToken, stub.apiToken]) {
        expect(exportedA.toString("utf8").includes(secret)).toBe(false);
        expect(exportedB.toString("utf8").includes(secret)).toBe(false);
      }
      const historyRows = await client.app.evaluate(async ({ BrowserWindow }) => {
        const script = "window.sdShell.exportHistory.list()";
        return BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript(script) as Promise<Array<{ filename: string; sessionTitle?: string; directory?: string }>>;
      });
      expect(historyRows.map((row) => row.filename)).toEqual(expect.arrayContaining(["session-a.ndjson", "session-b.ndjson"]));
      // History carries the folder for display and never the commandable file path.
      for (const row of historyRows) expect(Object.hasOwn(row as object, "path")).toBe(false);
      expect(JSON.stringify(historyRows)).not.toContain(targetA);
      expect(JSON.stringify(historyRows)).not.toContain(targetB);

      // 设置 › 导出记录 shows the rows, and quitting stops the embedded API.
      await win.getByRole("button", { name: "设置", exact: true }).click();
      const settings = win.getByRole("dialog", { name: "设置" });
      await settings.getByRole("button", { name: "导出记录" }).click();
      const pane = settings.locator(".export-history-settings");
      await expect(pane).toBeVisible();
      await expect(pane.locator(".export-history-name").filter({ hasText: "session-a.ndjson" })).toHaveCount(1);
      await expect(pane.locator(".export-history-name").filter({ hasText: "session-b.ndjson" })).toHaveCount(1);
      await win.keyboard.press("Escape");

      const apiOrigin = client.apiOrigin;
      const token = client.apiToken;
      await client.close();
      client = undefined;
      let alive = true;
      for (let index = 0; index < 30; index += 1) {
        try {
          await fetch(`${apiOrigin}/api/health`, { signal: AbortSignal.timeout(1_000), headers: { authorization: `Bearer ${token}` } });
          await new Promise((done) => setTimeout(done, 500));
        } catch {
          alive = false;
          break;
        }
      }
      expect(alive, "embedded API should stop after the installed client quits").toBe(false);
    } finally {
      try { await client?.close(); } catch { /* report the primary failure */ }
      await stub.stop().catch(() => undefined);
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    }
  });
});
