  /**
   * E2E-META
   * Purpose: Verify an Evidence citation keeps its recorded content and metadata when its SourceFile or Paper changes or disappears later, that latest file bytes are never silently presented as the original snapshot, and that reports, references and state stay consistent across reload and cold restart (E2E-M07-REQ-07).
   * Steps:
   *   1. Seed a Session with a workspace PDF, persist its SourceFile, a Paper and Evidence citing each, then add a report citing both Evidence nodes.
   *   2. Open the citations and record the Evidence content/meta, SourceFile preview bytes and Paper title/abstract; replace the workspace file and re-upload the same SourceFile, then reopen and check the recorded object is not silently rewritten.
   *   3. Delete the workspace file and verify the preview reports the missing source while the other source card and Evidence content remain readable.
   *   4. Update the Paper, verify the citation either keeps its original snapshot or clearly marks the latest source, check report version bytes/references unchanged, restore the file and cold-restart with the same result.
   * Environment: Installed NSIS client + HyperBot + bundled local memory-graph sidecar; isolated userData/dataDir.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and default sidecar loopback token only.
   * CostSideEffects: temporary userData/dataDir and restored workspace file removed in finally.
   */
  test("[windows-amd64] E2E-M07-REQ-07 Evidence citations stay consistent when their source file or Paper changes or disappears", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-req-07-");
    const epoch = M07_WIN_EPOCHS[0];
    const stub = await createStub({ replyText: "M07_REQ_07_OK" });
    let client: PackagedClientHandle | undefined;
    const V1 = Buffer.from("%PDF-1.4\n% M07REQ07-V1\n%%EOF\n", "utf8");
    const V2 = Buffer.from("%PDF-1.4\n% M07REQ07-V2\n%%EOF\n", "utf8");
    try {
      const base = runStoreScript<{ projectId: string; sessionId: string }>(dataDir, `
        const project = await store.createProject("M07 REQ-07 source changes");
        const sid = (await store.createSession(project.id, "来源变更会话", {}, {}, { allowUnconfiguredModel: true })).id;
        await store.appendMessage(sid, "user", "查看来源");
        await store.appendMessage(sid, "assistant", "来源如下。");
        return { projectId: project.id, sessionId: sid };
      `);
      const workspacePdf = join(workspacePathOf(dataDir, base.projectId, base.sessionId), "paper.pdf");
      writeWorkspace(dataDir, base.projectId, base.sessionId, { "paper.pdf": V1 });
      let launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      await waitForMemoryHealthy(client, info);
      const origin = sidecarOrigin(epoch);
      const fileId = `source_file:session:${base.sessionId}:paper.pdf`;
      await sidecarUploadFile(origin, info, {
        fileId, mediaType: "application/pdf", name: "paper.pdf", path: "paper.pdf", sessionId: base.sessionId,
        contentHash: "b".repeat(64), size: V1.length,
      });
      await seedPaper(origin, info, base.sessionId, { abstract: "<p>原始摘要片段。</p>", link: PAPER_LINK, title: "原始文献标题" });
      const evidenceFile = await sidecarSeedEvidence(origin, info, {
        confidence: "HIGH", content: "文件来源证据原内容", evidence_type: "measurement", locator: "图 1",
        session_id: base.sessionId, source_file_id: fileId, strength: "STRONG",
      });
      const evidencePaper = await sidecarSeedEvidence(origin, info, {
        confidence: "HIGH", content: "文献来源证据原内容", evidence_type: "QUOTE", locator: "摘要",
        session_id: base.sessionId, source_paper_link: PAPER_LINK, strength: "MODERATE",
      });
      const beforeClose = client;
      await beforeClose.close();
      client = undefined;
      const references = [
        { id: evidenceFile, kind: "evidence", label: "evfile" },
        { id: evidencePaper, kind: "evidence", label: "evpaper" },
      ];
      const reportVersion = runStoreScript<{ reportVersionId: string; reportContentHash: string }>(dataDir, `
        const created = await store.createArtifactVersion({
          content: await cas.put("# 报告\\n\\n来源见 [evfile] [evpaper]。\\n"), kind: "markdown",
          logicalName: "report.md", mediaType: "text/markdown", origin: "llm_declared",
          sessionId: ${JSON.stringify(base.sessionId)},
          references: ${JSON.stringify(references)}, turnId: "turn-report",
        });
        return { reportVersionId: created.version.id, reportContentHash: created.version.content.hash };
      `);

      client = await relaunchClient(beforeClose, { dataDir, portEpoch: epoch, userDataDir });
      await waitForMemoryHealthy(client, info);
      let win = await openLocaleWindow(client);
      const card = win.locator(".memory-dialog");
      const chip = (alias: string) => win.locator(".workspace-panel .graph-chip").filter({ hasText: alias }).first();
      const closeCard = async () => {
        await win.keyboard.press("Escape");
        await expect(card).toHaveCount(0);
      };
      const openCitation = async (alias: string) => {
        await selectSessionWin(win, "来源变更会话");
        await openReport(win, "report.md", "来源见");
        await chip(alias).click();
        await expect(card.locator(".evidence-title")).toBeVisible({ timeout: 30_000 });
      };
      const previewBytes = async () => {
        const iframe = card.locator(".evidence-source-paper iframe.evidence-source-frame");
        await expect(iframe).toHaveAttribute("title", "paper.pdf", { timeout: 30_000 });
        const src = await iframe.getAttribute("src");
        expect(src).toBeTruthy();
        return await blobUrlBytes(win, src!);
      };
      const provenanceText = async () => card.locator(".evidence-source-paper").first().innerText();

      // Initial snapshots.
      await openCitation("evfile");
      await expect(card.locator(".evidence-title")).toHaveText("文件来源证据原内容");
      await expect(card.locator(".evidence-meta-prop").filter({ hasText: "定位" })).toContainText("图 1");
      await card.getByRole("button", { name: "溯源" }).click();
      const originalBytes = await previewBytes();
      expect(originalBytes.equals(V1)).toBe(true);
      await closeCard();

      await openCitation("evpaper");
      await expect(card.locator(".evidence-title")).toHaveText("文献来源证据原内容");
      await card.getByRole("button", { name: "溯源" }).click();
      const paperCard = card.locator(".evidence-source-paper").filter({ hasText: "原始文献标题" });
      await expect(paperCard.locator(".evidence-source-paper-title")).toHaveText("原始文献标题");
      await expect(paperCard.locator(".evidence-source-paper-abstract")).toContainText("原始摘要片段");
      await expect(paperCard.locator(".evidence-source-paper-link")).toHaveAttribute("href", PAPER_LINK);
      await closeCard();

      const reportBefore = await apiResponse(client, `/api/sessions/${base.sessionId}/artifact-versions/${reportVersion.reportVersionId}/content`);
      expect(reportBefore.text).toBe("# 报告\n\n来源见 [evfile] [evpaper]。\n");

      // Replace the physical file and re-upload the same SourceFile.
      writeFileSync(workspacePdf, V2);
      await sidecarUploadFile(origin, info, {
        fileId, mediaType: "application/pdf", name: "paper.pdf", path: "paper.pdf", sessionId: base.sessionId,
        contentHash: "c".repeat(64), size: V2.length,
      });
      await openCitation("evfile");
      await expect(card.locator(".evidence-title")).toHaveText("文件来源证据原内容");
      await expect(card.locator(".evidence-meta-prop").filter({ hasText: "定位" })).toContainText("图 1");
      await card.getByRole("button", { name: "溯源" }).click();
      const changedBytes = await previewBytes();
      const changedText = await provenanceText();
      const silentlyChanged = !changedBytes.equals(V1);
      expect.soft(
        silentlyChanged && !/最新|已更新|当前文件|快照|变更|替换/u.test(changedText),
        `Q8/REQ-07: changed source bytes (${changedBytes.equals(V2) ? "v2" : "other"}) must not silently replace the original snapshot`,
      ).toBe(false);
      await closeCard();

      // Updating the Paper must not silently rewrite the Evidence's source view.
      await seedPaper(origin, info, base.sessionId, { abstract: "<p>更新后的摘要内容。</p>", link: PAPER_LINK, title: "更新后的文献标题" });
      await openCitation("evpaper");
      await expect(card.locator(".evidence-title")).toHaveText("文献来源证据原内容");
      await card.getByRole("button", { name: "溯源" }).click();
      const updatedPaperText = await card.locator(".evidence-source-paper").first().innerText();
      const updatedTitle = await card.locator(".evidence-source-paper-title").first().innerText();
      const silentlyUpdated = updatedTitle.includes("更新后的") || updatedPaperText.includes("更新后的摘要");
      expect.soft(
        silentlyUpdated && !/最新|已更新|当前|快照|变更/u.test(updatedPaperText),
        "Q8/REQ-07: an updated Paper source must not silently replace the recorded source without a latest/snapshot marker",
      ).toBe(false);
      await closeCard();

      // Delete the source file: explicit missing state, other sources and the
      // Evidence preview stay intact, and the report bytes are unchanged.
      rmSync(workspacePdf, { force: true });
      await openCitation("evfile");
      await expect(card.locator(".evidence-title")).toHaveText("文件来源证据原内容");
      await card.getByRole("button", { name: "溯源" }).click();
      const missingCard = card.locator(".evidence-source-paper").first();
      await expect(missingCard).toBeVisible({ timeout: 30_000 });
      await expect.poll(async () => /找不到文件|missing|not found|failed|无法|Internal server error/i.test(await missingCard.innerText()), { timeout: 30_000 }).toBe(true);
      await expect(missingCard).not.toContainText("M07REQ07-V1");
      await expect(missingCard).not.toContainText("M07REQ07-V2");
      await closeCard();
      // Paper evidence still renders its own card while the file source is gone.
      await openCitation("evpaper");
      await card.getByRole("button", { name: "溯源" }).click();
      await expect(card.locator(".evidence-source-paper").filter({ hasText: /原始文献标题|更新后的文献标题/u }).first()).toBeVisible();
      await closeCard();

      // Report bytes/references and the recorded Evidence/SourceFile nodes are
      // unchanged by the file changes.
      const reportAfter = await apiResponse(client, `/api/sessions/${base.sessionId}/artifact-versions/${reportVersion.reportVersionId}/content`);
      expect(reportAfter.text).toBe("# 报告\n\n来源见 [evfile] [evpaper]。\n");
      const artifacts = await apiJson<Array<{ id: string; logicalName?: string }>>(
        client, `/api/sessions/${base.sessionId}/artifacts`,
      );
      const reportArtifact = artifacts.find((artifact) => artifact.logicalName === "report.md");
      expect(reportArtifact).toBeDefined();
      const reportVersions = await apiJson<Array<{
        content: { hash: string }; id: string; references?: Array<{ id: string; label: string }>;
      }>>(client, `/api/sessions/${base.sessionId}/artifacts/${reportArtifact!.id}/versions`);
      const reportVersionAfter = reportVersions.find((version) => version.id === reportVersion.reportVersionId);
      expect(reportVersionAfter?.content.hash).toBe(reportVersion.reportContentHash);
      expect(reportVersionAfter?.references?.map((ref) => ({ id: ref.id, label: ref.label }))).toEqual([
        { id: evidenceFile, label: "evfile" },
        { id: evidencePaper, label: "evpaper" },
      ]);
      const evidenceHits = await queryMemory(client, ["Evidence"], base.sessionId);
      expect(evidenceHits.hits.map((hit) => hit.id)).toEqual(expect.arrayContaining([evidenceFile, evidencePaper]));

      // Restore the original file, reload, then cold restart: stable records.
      writeFileSync(workspacePdf, V1);
      await openCitation("evfile");
      await card.getByRole("button", { name: "溯源" }).click();
      expect((await previewBytes()).equals(V1)).toBe(true);
      await closeCard();
      const beforeRestart = client;
      await beforeRestart.close();
      client = undefined;
      client = await relaunchClient(beforeRestart, { dataDir, portEpoch: epoch, userDataDir });
      await waitForMemoryHealthy(client, info);
      win = await openLocaleWindow(client);
      const restartedCard = win.locator(".memory-dialog");
      await selectSessionWin(win, "来源变更会话");
      await openReport(win, "report.md", "来源见");
      await win.locator(".workspace-panel .graph-chip").filter({ hasText: "evfile" }).first().click();
      await expect(restartedCard.locator(".evidence-title")).toHaveText("文件来源证据原内容");
      await restartedCard.getByRole("button", { name: "溯源" }).click();
      const restartedIframe = restartedCard.locator(".evidence-source-paper iframe.evidence-source-frame");
      await expect(restartedIframe).toHaveAttribute("title", "paper.pdf", { timeout: 30_000 });
      const restartedBytes = await blobUrlBytes(win, (await restartedIframe.getAttribute("src"))!);
      expect(restartedBytes.equals(V1)).toBe(true);
      await win.keyboard.press("Escape");
      const finalReport = await apiResponse(client, `/api/sessions/${base.sessionId}/artifact-versions/${reportVersion.reportVersionId}/content`);
      expect(finalReport.text).toBe(reportBefore.text);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });
