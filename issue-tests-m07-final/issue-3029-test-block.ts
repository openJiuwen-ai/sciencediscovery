  /**
   * E2E-META
   * Purpose: Verify installed-client trajectory timeline consistency: lanes and blocks match the ledger, selection/zoom/inspector stay aligned, untimed records stay out of the timeline, sub-agent lanes relate to their parent Run, nested Agents are surfaced, and the timeline survives reload and cold restart (E2E-M07-REQ-11).
   * Steps:
   *   1. Seed a Session and route a multi-Run fixture with a child and second-level Agent, tool/result pairs, dense timestamps, an untimed entry and a warning; open the trajectory.
   *   2. Check summary/warnings/untimed notice, compare timeline lane labels and every block key with ledger rows, click a block and verify the matching inspector row, zoom with the wheel and drag-select/clear and verify focus marks.
   *   3. Expand the child Agent and verify its lane/blocks appear and relate to the parent Run; check whether the second-level Agent is surfaced.
   *   4. Search/select/clear, reload the page and cold-restart with the same routes, verifying lane/block counts and ledger rows remain consistent.
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-REQ-11 installed timeline matches the ledger across lanes, selection, zoom and restart", { tag: tags }, async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-req-11-");
    const epoch = M07_WIN_EPOCHS[3];
    const stub = await createStub({ replyText: "M07_REQ_11_OK" });
    let client: PackagedClientHandle | undefined;
    try {
      const seeded = runStoreScript<{ sessionId: string }>(dataDir, `
        const project = await store.createProject("M07 REQ-11 timeline");
        const sid = (await store.createSession(project.id, "时间线会话", {}, {}, { allowUnconfiguredModel: true })).id;
        await store.appendMessage(sid, "user", "查看时间线");
        await store.appendMessage(sid, "assistant", "时间线结果。");
        return { sessionId: sid };
      `);
      const fixture = raceFixture(seeded.sessionId, "TL", { child: true, untimed: true });
      const main = mainAgent(seeded.sessionId);
      const childId = "subagent:child";
      const grandId = "subagent:grand";
      const indexEntries = fixture.index.entries as Record<string, unknown>[];
      const indexAgents = fixture.index.agents as Record<string, unknown>[];
      indexAgents.push({ id: grandId, label: "二级子任务", parentId: childId, parentRunId: "run-1" });
      const grandIn = { agentId: grandId, contextId: "context:grand1", eventType: "context.captured", id: "entry-grand-in", kind: "input", label: "context.captured", timestamp: TIME(8), turn: 1 };
      const grandOut = { agentId: grandId, contextId: "context:grand1", eventType: "model.completed", id: "entry-grand-out", kind: "output", label: "model.completed", preview: "二级回答 TL", timestamp: TIME(9), turn: 1, usage: { input: 4, output: 3 } };
      indexEntries.push(grandIn, grandOut);
      fixture.details = {
        ...(fixture.details ?? {}),
        "entry-grand-in": { context: { input: { history: [], systemPrompt: "二级系统", tools: [] } }, entry: grandIn, value: {} },
        "entry-grand-out": { context: { input: { history: [], systemPrompt: "二级系统", tools: [] } }, entry: grandOut, value: { assistantMessage: { content: "二级回答 TL" } } },
      };
      fixture.requests.push(requestRow("context:grand1", grandId, "二级问题 TL", { first: true, turn: 1 }));
      fixture.index = { ...fixture.index, agents: indexAgents, entries: indexEntries, warnings: ["时间线完整性提示 TL"] };
      const install = async (page: Page) => {
        await installSyntheticTrajectory(page, seeded.sessionId, fixture);
      };
      let launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      let win = launched.win;
      const pageErrors: string[] = [];
      win.on("pageerror", (error) => pageErrors.push(error.message));
      await install(win);
      await selectSession(win, "时间线会话");
      await openTrajectoryView(win);
      const board = win.locator(".trajectory");
      await expect(board).toContainText("回答 TL", { timeout: 30_000 });
      // Warnings and untimed notice are shown; untimed entry is listed in the
      // ledger but never placed on the timeline.
      await expect(board.locator(".trajectory-warnings")).toContainText(/记录完整性说明|时间线完整性提示 TL/u);
      await expect(board.locator(".trajectory-notice").filter({ hasText: "这些记录没有可靠时间" })).toBeVisible();
      await expect(board).toContainText("无时间记录 TL");
      const timeline = board.locator(".trajectory-timeline");
      await expect(timeline).toBeVisible();
      const laneLabels = await timeline.locator(".trajectory-timeline-label").allTextContents();
      expect(laneLabels).toContain("主 Agent");
      const initialBlocks = await timeline.locator(".trajectory-timeline-block").evaluateAll((nodes) => (
        nodes.map((node) => node.getAttribute("data-row-key") ?? "")
      ));
      expect(initialBlocks.length).toBeGreaterThan(0);
      expect(initialBlocks).not.toContain("entry-untimed");
      const ledgerRows = await collectRowSnapshot(win);
      const ledgerKeys = new Set(ledgerRows.map((row) => row.key));
      const requestKeys = await board.locator(".trajectory-request-dot").evaluateAll((nodes) => (
        nodes.map((node) => node.getAttribute("aria-label") ?? "")
      ));
      expect(requestKeys.length).toBeGreaterThan(0);
      for (const key of initialBlocks) {
        expect.soft(ledgerKeys.has(key) || /request/u.test(key), `timeline block ${key} should correspond to a ledger row`).toBe(true);
      }
      expect(new Set(initialBlocks).size).toBe(initialBlocks.length);

      // Click a timeline block: the same row becomes selected and the inspector opens.
      const firstBlock = timeline.locator(".trajectory-timeline-block").first();
      const blockKey = await firstBlock.getAttribute("data-row-key");
      await firstBlock.click();
      const inspector = board.locator(".trajectory-inspector");
      await expect(inspector).toBeVisible();
      await expect(board.locator(`.trajectory-row[data-row-key="${blockKey}"]`).first()).toHaveAttribute("data-selected", "true");
      await win.keyboard.press("Escape");
      await expect(inspector).toHaveCount(0);

      // Zoom via wheel and drag-select then clear with right click.
      const lanes = timeline.locator(".trajectory-timeline-lanes");
      await lanes.hover();
      await win.mouse.wheel(0, -300);
      await expect(timeline.locator(".trajectory-timeline-block").first()).toBeVisible();
      const trackBox = await timeline.locator(".trajectory-timeline-track").first().boundingBox();
      expect(trackBox).toBeTruthy();
      await win.mouse.move(trackBox!.x + 12, trackBox!.y + trackBox!.height / 2);
      await win.mouse.down();
      await win.mouse.move(trackBox!.x + Math.min(trackBox!.width - 4, 220), trackBox!.y + trackBox!.height / 2, { steps: 5 });
      await win.mouse.up();
      await expect(timeline.locator(".trajectory-timeline-selection").first()).toBeVisible();
      const focused = await board.locator(".trajectory-row[data-timeline-focus='inside']").count();
      expect(focused).toBeGreaterThan(0);
      await lanes.click({ button: "right", position: { x: 20, y: 10 } });
      await expect(timeline.locator(".trajectory-timeline-selection")).toHaveCount(0);

      // Expand the child Agent: its lane and blocks appear; check second-level surfacing.
      await board.locator(".trajectory-list").evaluate((element) => { element.scrollTop = element.scrollHeight; });
      await board.locator(".trajectory-expand").first().click();
      await expect(timeline.locator(".trajectory-timeline-label")).toContainText(["主 Agent", "并发子任务"]);
      await expect(board).toContainText("子回答 TL");
      const expandedLabels = await timeline.locator(".trajectory-timeline-label").allTextContents();
      const grandSurfaced = expandedLabels.includes("二级子任务") || (await board.innerText()).includes("二级子任务") || (await board.innerText()).includes("二级回答 TL");
      expect.soft(grandSurfaced, "Q15: the second-level sub-agent should be surfaced under its parent").toBe(true);
      if (!grandSurfaced) {
        info.annotations.push({ type: "NOTE", description: "Q15/REQ-11: second-level Agent entries are not surfaced in the installed trajectory UI" });
      }

      // Search/select/clear keeps the ledger/timeline usable.
      const search = board.getByRole("searchbox");
      await search.fill("回答 TL");
      await expect(board.locator(".trajectory-row").filter({ hasText: "回答 TL" }).first()).toBeVisible();
      await search.fill("");
      await expect(board).toContainText("回答 TL");

      // Reload and cold restart keep the same timeline lane/block structure.
      const laneCountBefore = await timeline.locator(".trajectory-timeline-label").count();
      const blockCountBefore = await timeline.locator(".trajectory-timeline-block").count();
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await install(win);
      await selectSession(win, "时间线会话");
      await openTrajectoryView(win);
      await expect(win.locator(".trajectory")).toContainText("回答 TL", { timeout: 30_000 });
      await win.locator(".trajectory .trajectory-expand").first().click();
      await expect(win.locator(".trajectory-timeline-label")).toContainText(["主 Agent", "并发子任务"]);
      expect(await win.locator(".trajectory-timeline-label").count()).toBe(laneCountBefore);
      expect(await win.locator(".trajectory-timeline-block").count()).toBe(blockCountBefore);
      const beforeRestart = client;
      await beforeRestart.close();
      client = undefined;
      client = await relaunchClient(beforeRestart, { dataDir, portEpoch: epoch, userDataDir });
      win = await openLocaleWindow(client);
      win.on("pageerror", (error) => pageErrors.push(error.message));
      await install(win);
      await selectSession(win, "时间线会话");
      await openTrajectoryView(win);
      await expect(win.locator(".trajectory")).toContainText("回答 TL", { timeout: 30_000 });
      await win.locator(".trajectory .trajectory-expand").first().click();
      await expect(win.locator(".trajectory-timeline-label")).toContainText(["主 Agent", "并发子任务"]);
      expect(await win.locator(".trajectory-timeline-block").count()).toBe(blockCountBefore);
      expect(pageErrors).toEqual([]);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });
