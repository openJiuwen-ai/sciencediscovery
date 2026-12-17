// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { expect } from "@playwright/test";
import { researchTrajectoryFixture } from "./support/research-package.fixture.ts";
import { test } from "./helpers/e2e.ts";
import { apiBaseUrl, authorizationHeader } from "./e2e-auth.js";
import { artifactTree, cleanupJourney, createProjectAndSession, openProjectSession, type JourneyFixture } from "./helpers/journeys.ts";

/**
 * E2E-META
 * Purpose: Restore research history, file provenance, artifact provenance, execution logs and scientific memory from an evidence package.
 * Steps:
 * 1. Create a Project and Session.
 * 2. Open the Session import action, verify immediate inspection progress and confirm a complete .sdresearch package.
 * 3. Preview undeclared Python/JSON, PNG, empty, large and binary workspace files; download their original names and bytes.
 * 4. Confirm the conversation, exact model input, complete long reasoning, file revisions and artifact code/output are visible.
 * 5. Inspect the artifact in scientific memory and the archived task logs.
 * 6. Reload and confirm the snapshot remains read-only; create an independent research copy.
 * 7. Confirm the source notice disappears after ten seconds and stays hidden after reload.
 * 8. Compare history, artifact versions, task logs and scientific memory; edit only the copy.
 * 9. Compare necessary/complete previews and verify a pending custom selection recovers and exports the selected scope with the original reasoning.
 * Environment: Isolated local API, Runner, memory graph and web stack.
 * Type: mocked
 * LLM: none; package fixture contains a historical transcript and workspace file.
 * WebSearch: none.
 * PaperSources: none.
 * MCP: none.
 * OtherExternal: none.
 * Credentials: E2E_API_TOKEN for the isolated stack only.
 * CostSideEffects: Temporary Project and Session are removed; no paid calls.
 */
test("complete research package import restores a visible Session history", { tag: ["@isolation:session", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@mocked"] }, async ({ page, journey }) => {
  page.setDefaultTimeout(15_000);
  await page.addInitScript(() => localStorage.setItem("sciencediscovery-locale", "zh-CN"));
  // The export dialog streams the package into the File System Access picker when the
  // browser has one, and automation cannot drive a native save dialog: without this
  // the export never reaches the download this journey reads. Taking the picker away
  // exercises the fallback every browser without that API gets, and the streaming
  // path itself is covered by apps/web/tests/save-stream.test.ts (#1216).
  await page.addInitScript(() => {
    Object.defineProperty(window, "showSaveFilePicker", { configurable: true, value: undefined });
  });
  let fixture: JourneyFixture | undefined;
  const previewFiles = [
    { path: "分析 Script.py", bytes: Buffer.from('# 原始脚本\r\nif True:\r\n    print("研究")\r\n') },
    { path: "参数 Data.json", bytes: Buffer.from('{\n  "precision": 1.234567890123456789e-10,\n  "note": "原始格式"\n}\n') },
    { path: "研究 图像.PNG", bytes: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGOIqpj2HwAFAAJoyXH0AwAAAABJRU5ErkJggg==", "base64") },
    { path: "empty.txt", bytes: Buffer.alloc(0) },
    { path: "large.log", bytes: Buffer.from("original log\n".repeat(30_000) + "END_OF_ORIGINAL_FILE\n") },
    { path: "raw.bin", bytes: Buffer.from([0, 255, 1, 2, 128, 13, 10]) },
  ];
  const packageFixture = researchTrajectoryFixture(previewFiles);
  const packageBytes = packageFixture.bytes;
  journey.scenario({ goal: "Restore viewable research evidence, provenance, task logs and scientific memory by importing a package.", preconditions: ["Isolated product stack with persistent memory graph", "Local historical package fixture only; no commands are executed"] });
  try {
    await journey.step("Create a Project and Session", "The target Session is ready to receive the package.", async () => {
      fixture = await createProjectAndSession(page, { projectName: `Package import ${Date.now()}`, sessionTitle: "Package target" });
      const other = await page.request.post(`${apiBaseUrl()}/api/projects/${fixture.project.id}/sessions`, { headers: authorizationHeader(), data: { title: "Background task navigation" } });
      expect(other.ok()).toBeTruthy();
      await openProjectSession(page, fixture);
    });
    await journey.step("Inspect and import from the Session menu", "The package preview is shown before import and the restored Session opens afterwards.", async () => {
      await page.getByRole("button", { name: "Package target的更多操作", exact: true }).click();
      await page.getByRole("menuitem", { name: "导入证据包", exact: true }).click();
      const chooser = page.locator(".research-export-dialog input[type=file]");
      const dialog = page.getByRole("dialog", { name: "导入证据包", exact: true });
      let releaseInspection!: () => void;
      const inspectionGate = new Promise<void>((resolve) => { releaseInspection = resolve; });
      const inspectRoute = "**/research-package/inspect";
      await page.route(inspectRoute, async (route) => { await inspectionGate; await route.continue(); });
      try {
        await chooser.setInputFiles({ name: "complete.sdresearch", mimeType: "application/octet-stream", buffer: Buffer.from(packageBytes) });
        await expect(dialog.getByRole("status")).toContainText("正在读取证据包");
        await expect(dialog.getByRole("button", { name: "关闭", exact: true })).toBeDisabled();
      } finally { releaseInspection(); }
      await expect(dialog).toContainText("将导入到当前空会话");
      await page.unroute(inspectRoute);
      await dialog.getByRole("button", { name: "导入证据包", exact: true }).click();
      await expect(dialog).toContainText("1 个会话", { timeout: 60_000 });
      await expect(dialog.getByRole("button", { name: "创建新会话继续研究", exact: true })).toBeEnabled();
      await dialog.getByRole("button", { name: "查看导入会话", exact: true }).click();
    });
    await journey.step("Verify restored history and file", "The imported transcript is visible and its workspace object is readable from the target Session.", async () => {
      await expect(page.getByText("Imported evidence prompt visible in history")).toBeVisible();
      const response = await page.request.get(`${apiBaseUrl()}/api/sessions/${encodeURIComponent(fixture!.session.id)}/file?path=results%2Fverified.csv`, { headers: authorizationHeader() });
      expect(response.ok()).toBeTruthy();
      expect(await response.text()).toBe("value\n42\n");
    });
    await journey.step("Compare export scope before sharing", "Necessary selects evidence files and marks trajectory limits. Complete resets defaults, retries a pending custom selection, and downloads the selected files with the full reasoning.", async () => {
      await page.getByRole("button", { name: "Imported history的更多操作", exact: true }).click();
      const exportMenu = page.getByRole("menuitem", { name: "导出", exact: true });
      if (await exportMenu.getAttribute("aria-expanded") !== "true") await exportMenu.click();
      await page.getByRole("menuitem", { name: "导出证据包", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "导出证据包", exact: true });
      await expect(dialog.getByRole("button", { name: "刷新大小", exact: true })).toHaveCount(0);
      // Import invalidates the background cache; all five export profiles must
      // finish before the dialog can publish a consistent revision's sizes.
      await expect(dialog.locator(".research-choice-card")).toHaveText([/必要导出.*[0-9]+(?:\.[0-9]+)? (?:B|KiB|MiB|GiB)/, /完整导出.*[0-9]+(?:\.[0-9]+)? (?:B|KiB|MiB|GiB)/], { timeout: 60_000 });
      await expect(dialog).toContainText("包含轨迹摘要");
      await dialog.getByText("自定义内容", { exact: true }).click();
      const result = dialog.locator("label").filter({ hasText: "results/verified.csv" }).getByRole("checkbox");
      const scratch = dialog.locator("label").filter({ hasText: "参数 Data.json" }).getByRole("checkbox");
      await expect(result).toBeChecked();
      await expect(scratch).not.toBeChecked();
      const downloadPackage = async (background = false) => {
        const pending = page.waitForEvent("download");
        await dialog.getByRole("button", { name: background ? "后台导出" : "立即导出", exact: true }).click();
        if (background) await expect(dialog).toHaveCount(0);
        const download = await pending;
        expect(download.suggestedFilename()).toBe("Imported history.sdresearch");
        if (background) await expect(page.getByText("证据包导出完成", { exact: true })).toBeVisible();
        const stream = await download.createReadStream();
        if (!stream) throw new Error("Missing evidence package download");
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        const response = await page.request.post(`${apiBaseUrl()}/api/projects/${fixture!.project.id}/research-package/inspect`, {
          headers: { ...authorizationHeader(), "content-type": "application/octet-stream" }, data: Buffer.concat(chunks),
        });
        expect(response.ok()).toBeTruthy();
        return response.json();
      };
      await expect(dialog.getByRole("button", { name: "立即导出", exact: true })).toBeEnabled();
      const necessary = await downloadPackage();
      expect(necessary.manifest.exportProfile.level).toBe("necessary");
      expect(necessary.manifest.exportProfile.capabilities.fullTrajectory).toBe(false);
      expect(necessary.manifest.exportProfile.omitted.workspaceFiles).toBe(previewFiles.length);
      await page.getByRole("button", { name: "Imported history的更多操作", exact: true }).click();
      if (await exportMenu.getAttribute("aria-expanded") !== "true") await exportMenu.click();
      await page.getByRole("menuitem", { name: "导出证据包", exact: true }).click();
      await dialog.getByRole("button", { name: "完整导出", exact: false }).click();
      await dialog.getByRole("checkbox", { name: /包含完整轨迹/ }).check();
      await expect(dialog.getByRole("checkbox", { name: /包含完整科学记忆图谱/ })).not.toBeChecked();
      await expect(dialog).not.toContainText("包含轨迹摘要");
      await expect(dialog.getByRole("button", { name: "立即导出", exact: true })).toBeEnabled();
      const previewRequests: string[] = [];
      const trackPreview = (request: import("@playwright/test").Request) => { if (request.url().includes("/research-package/preview?")) previewRequests.push(request.url()); };
      page.on("request", trackPreview);
      await dialog.getByRole("button", { name: "必要导出", exact: false }).click();
      await expect(dialog).toContainText("包含轨迹摘要");
      await dialog.getByRole("button", { name: "完整导出", exact: false }).click();
      await dialog.getByRole("checkbox", { name: /包含完整轨迹/ }).check();
      await dialog.getByRole("checkbox", { name: /包含完整科学记忆图谱/ }).check();
      await expect(dialog.getByRole("button", { name: "立即导出", exact: true })).toBeEnabled();
      expect(previewRequests.every((url) => new URL(url).searchParams.get("defaults") === "1")).toBe(true);
      page.off("request", trackPreview);
      await dialog.getByText("自定义内容", { exact: true }).click();
      await expect(scratch).toBeChecked();
      let customPreviewRequests = 0;
      const customPreviewUrl = (url: URL) => url.pathname.endsWith("/research-package/preview") && url.searchParams.get("customFiles") === "1";
      const pendingOnce = async (route: import("@playwright/test").Route) => {
        if (++customPreviewRequests === 1) {
          await route.fulfill({ status: 202, json: { code: "EXPORT_PREVIEW_PENDING" } });
        } else {
          await route.fallback();
        }
      };
      await page.route(customPreviewUrl, pendingOnce);
      try {
        await scratch.uncheck();
        await expect.poll(() => customPreviewRequests).toBeGreaterThanOrEqual(2);
        await expect(dialog.getByRole("button", { name: "立即导出", exact: true })).toBeEnabled();
      } finally {
        await page.unroute(customPreviewUrl, pendingOnce);
      }
      await expect(dialog.getByRole("button", { name: "立即导出", exact: true })).toBeEnabled();
      // #1347: the headline is the size of the downloaded gzip file, the uncompressed
      // size is still shown next to it, and the cap keeps its own label.
      await expect(dialog.locator(".research-export-estimate strong")).toHaveText(/预计 \d+(?:\.\d+)? (?:B|KiB|MiB|GiB)/);
      await expect(dialog).toContainText("下载的 .sdresearch 是 gzip 压缩包");
      await expect(dialog).toContainText(/未压缩约 \d+(?:\.\d+)? (?:B|KiB|MiB|GiB)/);
      await expect(dialog).toContainText("未压缩上限：");
      await expect(dialog.getByRole("alert")).toHaveCount(0);
      const complete = await downloadPackage(true);
      expect(complete.manifest.exportProfile.level).toBe("complete");
      expect(complete.manifest.exportProfile.omitted.workspaceFiles).toBe(1);
      expect(complete.manifest.exportProfile.included.workspaceFiles).toBe(previewFiles.length);
      expect(complete.manifest.exportProfile.capabilities.fullTrajectory).toBe(true);
      expect(complete.manifest.exportProfile.capabilities.fullMemoryGraph).toBe(true);
      expect(complete.manifest.exportProfile.included.memoryNodes).toBeGreaterThan(0);
      expect(complete.manifest.exportProfile.included.trajectoryEvents).toBeGreaterThan(necessary.manifest.exportProfile.included.trajectoryEvents);
    });
    await journey.step("Inspect imported model input and complete reasoning", "The exact frozen input and all reasoning packets, including the final marker, remain readable after reload.", async () => {
      await page.getByRole("button", { name: "轨迹", exact: true }).click();
      const viewer = page.locator(".trajectory-view");
      for (const reload of [false, true]) {
        if (reload) await page.reload();
        await viewer.locator('.trajectory-event-list button[data-event-type="context.captured"]').click();
        await viewer.locator(".trajectory-input").getByRole("button", { name: "原始 JSON", exact: true }).click();
        await expect.poll(async () => JSON.parse(await viewer.locator(".trajectory-raw").innerText())).toEqual(packageFixture.input);
        await viewer.locator('.trajectory-event-list button[data-event-type="assistant.thinking.delta"]').click();
        expect(await viewer.locator(".trajectory-value").innerText()).toBe(packageFixture.thinking);
      }
      await page.keyboard.press("Escape");
    });
    await journey.step("Preview and download ordinary workspace files", "Undeclared Python/JSON retain their formatting; PNG renders as an image; empty, large and binary files have clear states, and icon downloads keep the original name and bytes.", async () => {
      const tree = await artifactTree(page);
      await tree.openPhysicalFiles();
      for (const file of previewFiles) {
        await page.getByRole("button", { name: `打开 ${file.path}`, exact: true }).click();
        const dialog = page.locator(".workspace-file-preview-modal").getByRole("dialog");
        await expect(dialog.getByRole("heading", { name: file.path, exact: true })).toBeVisible();
        if (/\.(py|json)$/.test(file.path)) {
          const source = dialog.getByLabel("带行号的源码", { exact: true });
          await expect(source).toBeVisible();
          const lines = await source.locator(".source-line-text").allTextContents();
          // The shared source reader normalizes line endings and adds a gutter;
          // compare only its content, then verify original bytes on download.
          expect(lines.join("")).toBe(file.bytes.toString().replace(/\r\n?/g, "\n"));
        } else if (/\.png$/i.test(file.path)) {
          const image = dialog.getByRole("img", { name: file.path, exact: true });
          await expect(image).toBeVisible();
          await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 0)).toBe(true);
          await expect(dialog).not.toContainText("此文件为二进制或暂不支持预览的文本编码");
        } else if (file.path === "empty.txt") {
          await expect(dialog).toContainText("此文件为空。");
        } else if (file.path === "large.log") {
          await expect(dialog).toContainText("仅展示前 262,144 字节，下载可获取完整原始文件。");
          await expect(dialog.getByLabel("带行号的源码", { exact: true })).not.toContainText("END_OF_ORIGINAL_FILE");
        } else {
          await expect(dialog).toContainText("此文件为二进制或暂不支持预览的文本编码");
        }
        const downloadEvent = page.waitForEvent("download");
        const downloadButton = dialog.getByRole("button", { name: /^(?:下载|下载完整文件)$/ });
        await expect(downloadButton.locator("svg")).toBeVisible();
        await expect(downloadButton).toHaveText("");
        await downloadButton.click();
        const download = await downloadEvent;
        expect(download.suggestedFilename()).toBe(file.path);
        const stream = await download.createReadStream();
        if (!stream) throw new Error("Download did not produce a readable original file");
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        expect(Buffer.concat(chunks)).toEqual(file.bytes);
        await page.keyboard.press("Escape");
        await expect(dialog).not.toBeVisible();
      }
    });
    await journey.step("Inspect file provenance", "The generated file retains its execution, artifact v4 and two recorded revisions.", async () => {
      const tree = await artifactTree(page);
      await tree.openPhysicalFiles();
      const fileRow = page.locator(".workspace-file-tree-row").filter({ hasText: "verified.csv" });
      await fileRow.hover();
      await fileRow.getByRole("button", { name: "查看 results/verified.csv 的溯源信息", exact: true }).click();
      const details = page.getByRole("dialog").filter({ has: page.locator(".workspace-provenance") });
      await expect(details).toContainText("run_shell");
      await expect(details).toContainText("v4");
      await expect(details.locator(".workspace-provenance-revisions > li")).toHaveCount(2);
    });
    await journey.step("Inspect artifact provenance", "The artifact shows its restored code and execution output.", async () => {
      await page.getByRole("button", { name: "关闭详情查看器", exact: true }).click();
      const tree = await artifactTree(page);
      await tree.artifacts.filter({ hasText: "verified.csv" }).click();
      const details = page.locator(".artifact-modal-panel");
      await details.getByRole("button", { name: "溯源", exact: true }).click();
      await expect(details).toContainText("printf");
      await expect(details).toContainText("research-output-42");
    });
    await journey.step("Inspect scientific memory", "The artifact opens its restored memory chain with four nodes and three edges.", async () => {
      const details = page.locator(".artifact-modal-panel");
      await details.getByRole("button", { name: "在科学记忆中查看此产物", exact: true }).click();
      const memory = page.locator(".memory-explorer-panel");
      await expect(memory).toBeVisible();
      await expect(memory).toContainText("verified.csv");
      await memory.getByRole("button", { name: "跳过", exact: true }).click();
      await expect(memory.locator(".memory-explorer-stats")).toContainText("4 / 4 节点");
      await expect(memory.locator(".memory-explorer-stats")).toContainText("3 / 3 边");
    });
    await journey.step("Inspect archived task logs", "The imported completed execution shows its original output without contacting the source Runner.", async () => {
      await page.getByRole("button", { name: "关闭 ScienceMemory", exact: true }).click();
      await expect(page.locator(".memory-explorer-panel")).toBeHidden();
      const artifact = page.locator(".artifact-modal-panel");
      if (await artifact.isVisible()) {
        await artifact.getByRole("button", { name: "关闭产物查看器", exact: true }).click();
      }
      await expect(artifact).toBeHidden();
      const tasks = page.locator('aside.workspace-panel [data-folder="tasks"]');
      if (await tasks.getAttribute("open") === null) await tasks.locator(":scope > summary").click();
      await tasks.locator("summary").filter({ hasText: "执行" }).click();
      await tasks.locator("summary").filter({ hasText: "original-unreachable-runner" }).click();
      await tasks.getByRole("button", { name: "查看日志", exact: true }).click();
      await expect(tasks.getByLabel("执行日志")).toContainText("research-output-42");
      await expect(tasks.getByLabel("执行日志")).toContainText("historical-warning");
      await tasks.getByLabel("执行日志").scrollIntoViewIfNeeded();
    });
    await journey.step("Reopen imported research", "Reloading preserves the transcript, artifact and scientific memory.", async () => {
      await page.reload();
      await expect(page.getByText("Imported evidence prompt visible in history")).toBeVisible();
      const tree = await artifactTree(page);
      await expect(tree.artifacts.filter({ hasText: "verified.csv" })).toBeVisible();
      const response = await page.request.get(`${apiBaseUrl()}/api/memory/subgraph?session_id=${encodeURIComponent(fixture!.session.id)}`, { headers: authorizationHeader() });
      expect(response.ok()).toBeTruthy();
      const graph = await response.json();
      expect(graph.nodes.some((node: { label: string }) => node.label === "Artifact")).toBeTruthy();
      await tree.artifacts.filter({ hasText: "verified.csv" }).click();
      await page.locator(".artifact-modal-panel").getByRole("button", { name: "在科学记忆中查看此产物", exact: true }).click();
      const memory = page.locator(".memory-explorer-panel");
      await expect(memory).toContainText("verified.csv");
      await expect(memory.locator(".memory-explorer-stats")).toContainText("4 / 4 节点");
      await expect(memory.locator(".memory-explorer-stats")).toContainText("3 / 3 边");
    });
      const sourceId = fixture!.session.id;
      const endpoint = (id: string, suffix: string) => `${apiBaseUrl()}/api/sessions/${encodeURIComponent(id)}${suffix}`;
      const read = async (id: string, suffix = "") => {
        const response = await page.request.get(endpoint(id, suffix), { headers: authorizationHeader() });
        expect(response.ok()).toBeTruthy(); return response.json();
      };
      const graphFor = async (id: string) => {
        const response = await page.request.get(`${apiBaseUrl()}/api/memory/subgraph?session_id=${encodeURIComponent(id)}`, { headers: authorizationHeader() });
        expect(response.ok()).toBeTruthy(); return response.json();
      };
      let original: Awaited<ReturnType<typeof read>>;
      let beforeRuns: Awaited<ReturnType<typeof read>>;
      let beforeArtifacts: Awaited<ReturnType<typeof read>>;
      let originalGraph: Awaited<ReturnType<typeof graphFor>>;
      let copyId = "";
    await journey.step("Continue in an independent Session", "The copy continues after navigating away; completion survives reload and leaves the other Session open.", async () => {
      await page.getByRole("button", { name: "关闭 ScienceMemory", exact: true }).click();
      await page.keyboard.press("Escape");
      await expect(page.locator("form.composer textarea")).toHaveCount(0);
      await expect(page.locator("form.composer .research-snapshot-composer")).toContainText("导入证据快照 · 只读");
      await expect(page.locator("form.composer").getByRole("button", { name: "创建新会话继续研究", exact: true })).toBeEnabled();
      await expect(page.locator(".research-snapshot-banner")).toHaveCount(0);
      const denied = await page.request.post(endpoint(sourceId, "/files"), { headers: authorizationHeader(), data: { path: "results/verified.csv", content: "changed" } });
      expect(denied.status()).toBe(409);
      expect((await denied.json()).code).toBe("SESSION_EVIDENCE_LOCKED");
      original = await read(sourceId);
      beforeRuns = await read(sourceId, "/execution-runs");
      beforeArtifacts = await read(sourceId, "/artifacts");
      originalGraph = await graphFor(sourceId);
      for (const action of ["archive", "restore"]) {
        const response = await page.request.post(endpoint(sourceId, `/${action}`), { headers: authorizationHeader() });
        expect(response.ok()).toBeTruthy();
      }
      const stillLocked = await page.request.post(endpoint(sourceId, "/files"), { headers: authorizationHeader(), data: { path: "results/verified.csv", content: "changed" } });
      expect(stillLocked.status()).toBe(409);
      const continuationResponse = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith(`/api/sessions/${sourceId}/research-continuations`));
      // Delay only the browser's acknowledgement; the real API continues its durable task.
      let releaseAcknowledgement!: () => void;
      const acknowledgement = new Promise<void>((resolve) => { releaseAcknowledgement = resolve; });
      const continuationRoute = `**/api/sessions/${sourceId}/research-continuations`;
      await page.route(continuationRoute, async (route) => { const response = await route.fetch(); await acknowledgement; await route.fulfill({ response }); });
      await page.getByRole("button", { name: "创建新会话继续研究", exact: true }).click();
      await expect(page.locator(".research-continuation-action")).toContainText("任务在后台继续，切换会话后仍可查看进度。");
      await page.locator("#sessions-panel-content button.nav-item").filter({ hasText: "Background task navigation" }).click();
      await expect(page.getByRole("heading", { name: "Background task navigation", exact: true })).toBeVisible();
      releaseAcknowledgement();
      const response = await continuationResponse;
      await page.unroute(continuationRoute);
      const operation = await response.json();
      await expect.poll(async () => (await read(sourceId, `/research-continuations/${operation.id}`)).state, { timeout: 60_000 }).toBe("ready");
      const completed = await read(sourceId, `/research-continuations/${operation.id}`);
      const retried = await page.request.post(endpoint(sourceId, "/research-continuations"), { headers: authorizationHeader(), data: response.request().postDataJSON() });
      expect(retried.ok()).toBeTruthy();
      expect(await retried.json()).toEqual(completed);
      copyId = completed.entrySessionId;
      expect(copyId).not.toBe(sourceId);
      await expect(page.getByRole("heading", { name: "Background task navigation", exact: true })).toBeVisible();
      await page.reload();
      await expect(page.getByRole("heading", { name: "Background task navigation", exact: true })).toBeVisible();
    });
    for (const [width, height] of [[380, 800], [900, 600], [1440, 900]]) {
      await journey.step(`Keep the active Session usable at ${width}x${height}`, "Successful background copying leaves the current Session open without a persistent task notice.", async () => {
        await page.setViewportSize({ width, height });
        await expect(page.getByRole("heading", { name: "Background task navigation", exact: true })).toBeVisible();
        await expect(page.locator(".research-background-tasks")).toHaveCount(0);
        await expect(page.locator("form.composer textarea")).toBeEnabled();
        const composer = await page.locator("form.composer").boundingBox();
        expect(composer).not.toBeNull();
        expect(composer!.x).toBeGreaterThanOrEqual(0);
        expect(composer!.x + composer!.width).toBeLessThanOrEqual(width);
        expect(composer!.y + composer!.height).toBeLessThanOrEqual(height);
        journey.note(`Background completion viewport: ${width}x${height}, DPR ${await page.evaluate(() => devicePixelRatio)}; the current composer remains usable.`);
      });
    }
    await journey.step("Open the completed research copy", "The writable copy preserves history, files, provenance and scientific memory; editing it leaves the snapshot intact.", async () => {
      await page.clock.install();
      const copy = await read(copyId);
      await openProjectSession(page, { ...fixture!, session: { ...fixture!.session, id: copyId, title: copy.title } });
      await expect(page.getByRole("heading", { name: /继续研究/ })).toBeVisible();
      await expect(page.locator("form.composer textarea")).toBeEnabled();
      await expect(page.locator(".research-snapshot-banner")).toContainText("此研究会话从导入证据快照创建，新增研究不会改写原始快照。");
      await page.clock.fastForward(10_000);
      await expect(page.locator(".research-snapshot-banner")).toHaveCount(0);
      await page.reload();
      await expect(page.locator("form.composer textarea")).toBeEnabled();
      await expect(page.locator(".research-snapshot-banner")).toHaveCount(0);
      const copied = await read(copyId);
      const copiedTrajectory = await read(copyId, "/trajectory");
      for (const entry of copiedTrajectory.entries as { id: string; kind: string }[]) {
        const detail = await read(copyId, `/trajectory/detail?id=${encodeURIComponent(entry.id)}`);
        expect(detail.context.input).toEqual(packageFixture.input);
        if (entry.kind === "thinking") expect(detail.value.packets.map((packet: { event: { delta: string } }) => packet.event.delta).join("")).toBe(packageFixture.thinking);
      }
      for (const file of previewFiles) {
        const response = await page.request.get(endpoint(copyId, `/file?path=${encodeURIComponent(file.path)}`), { headers: authorizationHeader() });
        expect(response.ok()).toBeTruthy();
        expect(await response.body()).toEqual(file.bytes);
      }
      expect(copied.messages.map(({ content, role, createdAt }: { content: string; role: string; createdAt: string }) => ({ content, role, createdAt }))).toEqual(original.messages.map(({ content, role, createdAt }: { content: string; role: string; createdAt: string }) => ({ content, role, createdAt })));
      expect((await read(copyId, "/execution-runs")).length).toBe(beforeRuns.length);
      const copiedArtifacts = await read(copyId, "/artifacts");
      expect(copiedArtifacts).toHaveLength(beforeArtifacts.length);
      const versions = await read(copyId, `/artifacts/${copiedArtifacts[0].id}/versions`);
      expect(versions[0].version).toBe(4);
      const provenance = await read(copyId, "/workspace/provenance?path=results%2Fverified.csv");
      expect(provenance.revisions).toHaveLength(2);
      expect(provenance.currentRevision.artifactVersionIds).toContain(versions[0].id);
      const graph = await graphFor(copyId);
      expect(graph.nodes).toHaveLength(originalGraph.nodes.length);
      expect(graph.edges).toHaveLength(originalGraph.edges.length);
      const changed = await page.request.post(endpoint(copyId, "/files"), { headers: authorizationHeader(), data: { path: "results/verified.csv", content: "value\n99\n" } });
      expect(changed.ok()).toBeTruthy();
      const originalFile = await page.request.get(endpoint(sourceId, "/file?path=results%2Fverified.csv"), { headers: authorizationHeader() });
      expect(await originalFile.text()).toBe("value\n42\n");
      expect((await read(sourceId)).messages).toEqual(original.messages);
      expect(await graphFor(sourceId)).toEqual(originalGraph);
    });
  } finally {
    if (fixture) await cleanupJourney(page, fixture);
  }
});

/**
 * E2E-META
 * Purpose: Copy a research question and branch a completed reply with inherited evidence and a persistent return link.
 * Steps:
 * 1. Import historical research into an empty Session and open its transcript.
 * 2. Copy the user question and verify the clipboard content and success feedback.
 * 3. Confirm the snapshot cannot branch, then create a writable research continuation.
 * 4. Branch its completed reply and verify inherited evidence and the source reference.
 * 5. Reload, return to the writable source reply and verify the original snapshot remains read-only.
 * Environment: Isolated local API, Runner, memory graph and web stack.
 * Type: mocked
 * LLM: none; the imported fixture provides the completed research reply.
 * WebSearch: none.
 * PaperSources: none.
 * MCP: none.
 * OtherExternal: none.
 * Credentials: E2E_API_TOKEN for the isolated stack only.
 * CostSideEffects: Temporary Project and Sessions are removed; no paid calls.
 */
test("copy a user message and branch a completed research reply", { tag: ["@isolation:session", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@mocked"] }, async ({ page, journey }) => {
  page.setDefaultTimeout(15_000);
  let fixture: JourneyFixture | undefined;
  await page.addInitScript(() => {
    localStorage.setItem("sciencediscovery-locale", "en");
    // Capture the clipboard API boundary without depending on OS clipboard permissions.
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async (text: string) => { localStorage.setItem("journey-copied-message", text); },
    } });
  });
  journey.scenario({ goal: "Copy a research question and continue a completed reply in an independent chat with a persistent way back.",
    preconditions: ["Isolated product stack and scientific memory", "Historical evidence fixture; no live model requests"] });
  try {
    let sourceMessageId = "";
    let sourceSessionId = "";
    let branchId = "";
    await journey.step("Open historical research", "The imported question and completed reply are visible.", async () => {
      fixture = await createProjectAndSession(page, { projectName: `Chat branch ${Date.now()}`, sessionTitle: "Branch target" });
      const imported = await page.request.post(`${apiBaseUrl()}/api/projects/${fixture.project.id}/research-package/import?sessionId=${fixture.session.id}`,
        { headers: authorizationHeader(), data: Buffer.from(researchTrajectoryFixture().bytes) });
      expect(imported.ok()).toBeTruthy();
      await openProjectSession(page, fixture);
    });
    await journey.step("Copy the user question", "The clipboard receives the original question and the copy action reports success.", async () => {
      await page.locator("article.message.user").getByRole("button", { name: "Copy message", exact: true }).click();
      await expect.poll(() => page.evaluate(() => localStorage.getItem("journey-copied-message"))).toBe("Imported evidence prompt visible in history");
      await expect(page.locator("article.message.user .copy-button")).toHaveClass(/copied/);
      await page.locator(".replayed-reply-actions").getByRole("button", { name: "Copy message as Markdown", exact: true }).click();
      await expect.poll(() => page.evaluate(() => localStorage.getItem("journey-copied-message"))).toBe("Imported evidence result visible in history");
    });
    await journey.step("Continue the locked snapshot in a writable chat", "The snapshot cannot branch directly; a research continuation retains its evidence and enables branching.", async () => {
      await page.getByRole("button", { name: "More reply actions", exact: true }).click();
      await expect(page.getByRole("menuitem", { name: "Branch to new chat", exact: true })).toBeDisabled();
      await page.keyboard.press("Escape");
      const pending = page.waitForResponse((item) => item.request().method() === "POST" && item.url().endsWith("/research-continuations"));
      await page.locator("form.composer").getByRole("button", { name: "Continue research in a new session", exact: true }).click();
      const operation = await (await pending).json();
      const endpoint = `${apiBaseUrl()}/api/sessions/${fixture!.session.id}/research-continuations/${operation.id}`;
      await expect.poll(async () => (await (await page.request.get(endpoint, { headers: authorizationHeader() })).json()).state, { timeout: 60_000 }).toBe("ready");
      sourceSessionId = (await (await page.request.get(endpoint, { headers: authorizationHeader() })).json()).entrySessionId;
      await expect(page.locator("form.composer textarea")).toBeEnabled();
      const source = await page.request.get(`${apiBaseUrl()}/api/sessions/${sourceSessionId}`, { headers: authorizationHeader() });
      sourceMessageId = (await source.json()).messages[1].id;
    });
    await journey.step("Branch the assistant reply", "One new writable chat opens with inherited evidence and a return boundary.", async () => {
      expect(await page.locator("article.message.user .message-more-button").count()).toBe(0);
      const response = page.waitForResponse((item) => item.request().method() === "POST" && item.url().endsWith("/conversation-branches"));
      await page.getByRole("button", { name: "More reply actions", exact: true }).click();
      await page.getByRole("menuitem", { name: "Branch to new chat", exact: true }).click();
      const operation = await (await response).json();
      const endpoint = `${apiBaseUrl()}/api/sessions/${sourceSessionId}/research-continuations/${operation.id}`;
      await expect.poll(async () => (await (await page.request.get(endpoint, { headers: authorizationHeader() })).json()).state, { timeout: 60_000 }).toBe("ready");
      branchId = (await (await page.request.get(endpoint, { headers: authorizationHeader() })).json()).entrySessionId;
      await expect(page.getByRole("button", { name: "Continue from chat", exact: true })).toBeVisible();
      await expect(page.locator("form.composer textarea")).toBeEnabled();
      const tree = await artifactTree(page);
      await expect(tree.artifacts.filter({ hasText: "verified.csv" })).toBeVisible();
      const branch = await page.request.get(`${apiBaseUrl()}/api/sessions/${branchId}`, { headers: authorizationHeader() });
      expect((await branch.json()).conversationBranch.sourceMessageId).toBe(sourceMessageId);
    });
    await journey.step("Reload and return to the source", "The boundary survives reload and returns to the source reply without changing the imported snapshot.", async () => {
      await page.reload();
      await page.getByRole("button", { name: "Continue from chat", exact: true }).click();
      await expect(page.locator(`#chat-message-${sourceMessageId}`)).toBeFocused();
      await expect(page.locator("form.composer textarea")).toBeEnabled();
      await expect(page.getByRole("button", { name: "Continue from chat", exact: true })).toHaveCount(0);
      await openProjectSession(page, fixture!);
      await expect(page.locator("form.composer textarea")).toHaveCount(0);
      await expect(page.locator("form.composer .research-snapshot-composer")).toContainText("Imported evidence snapshot · read-only");
      await expect(page.getByRole("button", { name: "Continue from chat", exact: true })).toHaveCount(0);
    });
  } finally {
    if (fixture) await cleanupJourney(page, fixture);
  }
});
