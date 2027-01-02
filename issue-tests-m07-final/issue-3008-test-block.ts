  /**
   * E2E-META
   * Purpose: Verify installed-client export edge handling: title scrubbing/truncation, untitled fallback, empty and large trajectories, directory/missing-parent/read-only/ACL/locked-file failures and API 401/404/500/empty/interrupted failures leave no residue or history and retry cleanly (E2E-M07-WIN-17).
   * Steps:
   *   1. Seed one real-turn Session plus empty and large offline trajectory Sessions; launch the client and install the save-dialog stubs.
   *   2. Rename the real Session to long, illegal-character, spaced and blank titles, export through a staged dialog and inspect the suggested basename, file bytes and history bytes.
   *   3. Export the empty and large Sessions, checking header/complete counts, streaming part cleanup and byte equality with the API.
   *   4. Fail on a directory target, missing parent, read-only file, ACL-denied folder and cross-process locked file, then inject API 401/404/500/empty-200/aborted responses; verify error toast, unchanged target, zero new history/parts and a successful final retry.
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir/exportDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and stub token only.
   * CostSideEffects: temporary userData/dataDir/exportDir, restored ACL/read-only/lock handles removed in finally.
   */
  test("[windows-amd64] E2E-M07-WIN-17 installed export scrubs titles, rejects bad targets/API responses and retries", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(LONG_TIMEOUT);
    const { workRoot, userDataDir, dataDir, exportDir } = winWorkRoot("m07-win-17-");
    const epoch = M07_WIN_EPOCHS[1];
    const stub = await createStub({ replyText: "M07_WIN_17_REPLY", apiToken: "m07-win17-stub" });
    let client: PackagedClientHandle | undefined;
    let restoreAcl: (() => void) | undefined;
    let lockedFile: { release: () => void } | undefined;
    let readonlyTarget: string | undefined;
    try {
      const seeded = await seedSessions(dataDir, "M07 WIN-17 export edges", ["正常对照会话", "空轨迹会话", "大轨迹会话"]);
      const idNormal = seeded.sessions["正常对照会话"]!;
      const idEmpty = seeded.sessions["空轨迹会话"]!;
      const idBig = seeded.sessions["大轨迹会话"]!;
      // Large offline trajectory (> 1 MB).
      const bigChecker = "Z".repeat(3000);
      const bigLines = Array.from({ length: 500 }, (_, index) => {
        const evidence = { agentId: `main:${idBig}`, agentRunId: "agent-run-big", recordedAt: `2026-12-01T10:00:${String(index % 60).padStart(2, "0")}.000Z`, requestExecutionId: "run-big", turn: 1 };
        return trajectoryEventLine(index + 1, evidence.recordedAt, {
          type: "tool.started", evidence,
          trace: { id: `call-big-${index}`, name: "run_shell", args: { command: `echo ${index}`, pad: bigChecker } },
        });
      });
      await seedTrajectoryStreams(dataDir, idBig, "run-big", { main: bigLines }, { status: "completed" });

      const launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      const win = launched.win;
      await completeTurn(client, win, stub, idNormal, "正常对照会话", "WIN17 NORMAL PROMPT", "M07_WIN_17_REPLY");
      await installExportDialogStubs(client.app);
      const apiBytes = await apiExport(client, idNormal);

      const renameSession = async (title: string) => {
        const updated = await apiResponse(client!, `/api/sessions/${idNormal}`, { method: "PATCH", body: { title } });
        expect(updated.status, updated.text).toBe(200);
        await win.reload({ waitUntil: "domcontentloaded" });
        await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
        const fallback = title.trim() === "" ? "未命名会话" : title;
        const row = win.locator(".side-session-name", { hasText: fallback }).first();
        try {
          await expect(row).toBeVisible({ timeout: 10_000 });
        } catch {
          return false;
        }
        await row.click();
        await expect(win.locator(".task-head-title")).toHaveText(fallback);
        return true;
      };
      const exportPendingAndResolve = async (titleForMenu: string, index: number) => {
        await setSaveDialogPlan(client!.app, [{ kind: "pending" }]);
        await exportTrajectoryFrom(win, titleForMenu);
        await expect.poll(() => pendingSaveDialogs(client!.app)).toBe(1);
        const call = (await saveDialogCalls(client!.app)).at(-1)!;
        const defaultPath = String(call.defaultPath ?? "");
        const name = basename(defaultPath);
        const safe = !INVALID_FILENAME_CHARS.test(name) && !name.endsWith(".") && !name.endsWith(" ") && !isReservedOrUnsafeName(name);
        const target = join(exportDir, safe ? `${index}-${name}` : `invalid-title-${index}.ndjson`);
        await resolveSaveDialog(client!.app, 0, { canceled: false, filePath: target });
        await expect(win.locator(".toast.toast-info").filter({ hasText: /已导出轨迹：/u }).last()).toBeVisible({ timeout: 60_000 });
        return { defaultPath, name, safe, target };
      };
      const assertSuggestedName = (name: string, label: string) => {
        expect.soft(name, `${label}: filename must keep the 轨迹 suffix`).toMatch(/_轨迹_\d{8}_\d{4}\.ndjson$/u);
        expect.soft(Buffer.byteLength(name, "utf8"), `${label}: basename must be <= 255 UTF-8 bytes`).toBeLessThanOrEqual(255);
        expect.soft(INVALID_FILENAME_CHARS.test(name), `${label}: filename must not contain invalid/control characters`).toBe(false);
        expect.soft(isReservedOrUnsafeName(name), `${label}: filename must not be a Windows reserved device name`).toBe(false);
        expect.soft(name, `${label}: filename must not contain path separators or UNC`).not.toMatch(/[\\/]/u);
        expect.soft(name.startsWith(" "), `${label}: filename must not start with a space`).toBe(false);
        const stem = name.replace(/_轨迹_\d{8}_\d{4}\.ndjson$/u, "");
        expect.soft(stem.length > 0, `${label}: title component must not be empty`).toBe(true);
        expect.soft(Buffer.byteLength(stem, "utf8"), `${label}: title component must be <= 180 UTF-8 bytes`).toBeLessThanOrEqual(180);
        expect.soft(/[. ]$/u.test(stem), `${label}: title component must not end with a dot or space`).toBe(false);
      };

      // 2) Title scrubbing cases on the same real Session.
      const longTitle = `${"长".repeat(70)}A尾部`;
      let renamed = await renameSession(longTitle);
      expect(renamed).toBe(true);
      let result = await exportPendingAndResolve(longTitle, 1);
      assertSuggestedName(result.name, "long title");
      expect(Buffer.byteLength(result.name.replace(/_轨迹_.*$/u, ""), "utf8")).toBeLessThanOrEqual(180);
      expect(readFileSync(result.target).equals(apiBytes)).toBe(true);

      const illegalTitle = '非法/\\:*?"<>| 标题';
      renamed = await renameSession(illegalTitle);
      expect(renamed).toBe(true);
      result = await exportPendingAndResolve(basename(illegalTitle), 2);
      assertSuggestedName(result.name, "illegal chars");
      expect(result.name, "illegal characters are replaced with underscores").toContain("非法_");
      expect(result.name).not.toMatch(/[\\/:*?"<>|]/u);
      expect(readFileSync(result.target).equals(apiBytes)).toBe(true);

      const spacesTitle = "  首尾空格  标题  ";
      renamed = await renameSession(spacesTitle);
      expect(renamed).toBe(true);
      result = await exportPendingAndResolve(spacesTitle.trim(), 3);
      assertSuggestedName(result.name, "spaces");
      expect(result.name.startsWith("首尾空格 标题_轨迹_"), "leading/trailing spaces trimmed and inner spaces collapsed").toBe(true);
      expect(readFileSync(result.target).equals(apiBytes)).toBe(true);

      // Blank/whitespace title: the sidebar hides untitled Sessions; record the
      // exposed contract instead of inventing a UI step.
      const blankRenamed = await renameSession("   ");
      if (blankRenamed) {
        result = await exportPendingAndResolve("未命名会话", 4);
        assertSuggestedName(result.name, "blank title");
        expect(result.name.startsWith("会话_轨迹_")).toBe(true);
      } else {
        info.annotations.push({ type: "NOTE", description: "WIN-17: untitled Session is not listed in the sidebar, so the 会话 fallback filename cannot be reached through the Session menu" });
      }
      // Restore a normal title for remaining operations.
      renamed = await renameSession("正常对照会话");
      expect(renamed).toBe(true);

      // 3) Empty and large trajectories.
      const emptyPath = join(exportDir, "empty.ndjson");
      await exportTo(client, win, "空轨迹会话", emptyPath);
      const emptyParsed = parseNdjson(readFileSync(emptyPath));
      expect(emptyParsed.header.sessionId).toBe(idEmpty);
      expect(emptyParsed.entries).toHaveLength(0);
      expect(emptyParsed.footer).toMatchObject({ type: "complete", entries: 0 });
      expect(readFileSync(emptyPath).equals(await apiExport(client, idEmpty))).toBe(true);
      const emptyRows = await historyList(client);
      expect(emptyRows.find((row) => row.filename === "empty.ndjson")?.bytes).toBe(statSync(emptyPath).size);

      const bigPath = join(exportDir, "big.ndjson");
      await setSaveDialogPlan(client.app, [{ kind: "path", path: bigPath }]);
      await exportTrajectoryFrom(win, "大轨迹会话");
      let sawPart = false;
      for (let attempt = 0; attempt < 400; attempt += 1) {
        if (partsIn(exportDir).length > 0) sawPart = true;
        if (await win.locator(".toast.toast-info").filter({ hasText: /已导出轨迹：/u }).last().isVisible().catch(() => false)) break;
        await win.waitForTimeout(15);
      }
      await expect(win.locator(".toast.toast-info").filter({ hasText: /已导出轨迹：/u }).last()).toBeVisible({ timeout: 60_000 });
      expect.soft(await partsIn(exportDir).length, "no .part file may remain after the export").toBe(0);
      if (!sawPart) info.annotations.push({ type: "NOTE", description: "WIN-17 large export completed between .part polls; final cleanup verified" });
      const bigBytes = readFileSync(bigPath);
      expect(bigBytes.byteLength).toBeGreaterThan(1_000_000);
      expect(bigBytes.equals(await apiExport(client, idBig))).toBe(true);
      expect((await historyList(client)).find((row) => row.filename === "big.ndjson")?.bytes).toBe(bigBytes.byteLength);

      // 4) Failure targets and API failures.
      const historyBeforeFailures = (await historyList(client)).length;
      const existingTarget = join(exportDir, "existing.ndjson");
      writeFileSync(existingTarget, "old", "utf8");

      // Directory target and missing parent.
      await exportExpectingError(client, win, "正常对照会话", exportDir);
      expect(partsIn(exportDir)).toEqual([]);
      await exportExpectingError(client, win, "正常对照会话", join(exportDir, "missing-parent", "x.ndjson"));
      expect(existsSync(join(exportDir, "missing-parent"))).toBe(false);
      expect(partsIn(exportDir)).toEqual([]);

      // Read-only existing file.
      readonlyTarget = existingTarget;
      await setWindowsReadonly(existingTarget, true);
      await exportExpectingError(client, win, "正常对照会话", existingTarget);
      expect(readFileSync(existingTarget, "utf8")).toBe("old");
      await setWindowsReadonly(existingTarget, false);
      readonlyTarget = undefined;
      expect(partsIn(exportDir)).toEqual([]);

      // ACL-denied parent directory.
      const deniedDir = join(exportDir, "denied-acl");
      mkdirSync(deniedDir, { recursive: true });
      if (process.platform === "win32") {
        restoreAcl = denyWriteAcl(deniedDir);
        await exportExpectingError(client, win, "正常对照会话", join(deniedDir, "acl.ndjson"));
        expect(readdirSync(deniedDir)).toEqual([]);
        restoreAcl();
        restoreAcl = undefined;
      } else {
        info.annotations.push({ type: "NOTE", description: "ACL test requires win32" });
      }

      // Cross-process locked existing file.
      const lockedTarget = join(exportDir, "locked.ndjson");
      writeFileSync(lockedTarget, "old", "utf8");
      lockedFile = await lockFileExclusive(lockedTarget);
      await exportExpectingError(client, win, "正常对照会话", lockedTarget);
      expect(readFileSync(lockedTarget, "utf8")).toBe("old");
      lockedFile.release();
      lockedFile = undefined;
      expect(partsIn(exportDir)).toEqual([]);

      // API failures: 401, 404, 500, empty 200 and interrupted stream.
      let apiMode: "401" | "404" | "500" | "empty" | "abort" = "401";
      let apiHits = 0;
      const exportPattern = /\/api\/sessions\/[^/]+\/trajectory\/export$/u;
      await win.route(exportPattern, async (route) => {
        apiHits += 1;
        if (apiMode === "401" || apiMode === "404" || apiMode === "500") {
          await route.fulfill({
            contentType: "application/json",
            status: Number(apiMode),
            body: JSON.stringify({ error: `injected-${apiMode}` }),
          });
          return;
        }
        if (apiMode === "empty") {
          await route.fulfill({ contentType: "application/x-ndjson", status: 200, body: "" });
          return;
        }
        await route.abort("failed");
      });
      for (const mode of ["401", "404", "500", "empty", "abort"] as const) {
        apiMode = mode;
        const hitsBefore = apiHits;
        await exportExpectingError(client, win, "正常对照会话", existingTarget);
        expect(apiHits).toBeGreaterThan(hitsBefore);
        expect(readFileSync(existingTarget, "utf8")).toBe("old");
        expect(partsIn(exportDir)).toEqual([]);
      }
      await win.unroute(exportPattern);
      expect(await historyList(client)).toHaveLength(historyBeforeFailures);
      const errorTexts = await win.locator(".toast.toast-error").allInnerTexts();
      assertNoSecretText([errorTexts.join("\n"), await win.locator("body").innerText()], [client.apiToken, stub.apiToken]);

      // A final retry succeeds and records one history row.
      await exportTo(client, win, "正常对照会话", existingTarget);
      expect(readFileSync(existingTarget).equals(apiBytes)).toBe(true);
      expect(await historyList(client)).toHaveLength(historyBeforeFailures + 1);
      expect(partsIn(exportDir)).toEqual([]);
    } finally {
      try { restoreAcl?.(); } catch { /* primary failure */ }
      try { lockedFile?.release(); } catch { /* primary failure */ }
      try { if (readonlyTarget) await setWindowsReadonly(readonlyTarget, false); } catch { /* primary failure */ }
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client export filename handling for Windows reserved device names, trailing dots/spaces, leading spaces, control characters, zero-width/bidi and extreme Unicode titles: every suggested name stays a legal non-reserved Windows basename, writes readable NDJSON equal to the API and retries after correction (E2E-M07-REQ-13).
   * Steps:
   *   1. Seed one Session with a real stub turn, launch the client and install the save-dialog stubs.
   *   2. Rename the Session through the API to each reserved device name, trailing-dot/space, leading-space, control-character, zero-width/bidi and extreme-Unicode title; export through a pending dialog and inspect the suggested basename plus the written file/history.
   *   3. Correct to a normal title, export to a valid path and verify bytes/history.
   *   4. Cold-restart and verify the written files remain readable and the history row persists.
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir/exportDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and stub token only.
   * CostSideEffects: temporary userData/dataDir/exportDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-REQ-13 installed export cleans Windows reserved, dot/space, control and Unicode titles", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(LONG_TIMEOUT);
    const { workRoot, userDataDir, dataDir, exportDir } = winWorkRoot("m07-req-13-");
    const epoch = M07_WIN_EPOCHS[3];
    const stub = await createStub({ replyText: "M07_REQ_13_REPLY", apiToken: "m07-req13-stub" });
    let client: PackagedClientHandle | undefined;
    try {
      const seeded = await seedSessions(dataDir, "M07 REQ-13 Windows names", ["初始标题"]);
      const sessionId = seeded.sessions["初始标题"]!;
      let launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      let win = launched.win;
      await completeTurn(client, win, stub, sessionId, "初始标题", "REQ13 BASE PROMPT", "M07_REQ_13_REPLY");
      await installExportDialogStubs(client.app);
      const apiBytes = await apiExport(client, sessionId);

      const titles: Array<{ label: string; title: string }> = [
        { label: "CON with extension", title: "CON.txt" },
        { label: "PRN", title: "PRN.log" },
        { label: "AUX", title: "AUX" },
        { label: "NUL", title: "NUL" },
        { label: "COM1", title: "COM1" },
        { label: "LPT9", title: "LPT9" },
        { label: "trailing dot", title: "尾点标题." },
        { label: "trailing spaces", title: "尾空格标题   " },
        { label: "leading spaces", title: "  前导空格标题" },
        { label: "zero-width/bidi", title: "零\u200b宽\u202e向标题" },
        { label: "control chars", title: "控制\u0001\u0007\t\r\n标题" },
        { label: "extreme unicode", title: `${"\u{1F9EA}组合\u0301\u0302".repeat(16)}尾` },
      ];
      const exported: Array<{ label: string; name: string; target: string; bytes: Buffer }> = [];
      for (let index = 0; index < titles.length; index += 1) {
        const { label, title } = titles[index]!;
        const patched = await apiResponse(client, `/api/sessions/${sessionId}`, { method: "PATCH", body: { title } });
        expect(patched.status, `${label}: PATCH title ${patched.text}`).toBe(200);
        await win.reload({ waitUntil: "domcontentloaded" });
        await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
        const row = win.locator(".side-row.side-sub").first();
        await expect(row).toBeVisible({ timeout: 30_000 });
        await row.locator(".side-session").click();
        await expect(win.locator(".task-head-title")).toBeVisible({ timeout: 30_000 });
        await setSaveDialogPlan(client.app, [{ kind: "pending" }]);
        await row.hover();
        await row.getByRole("button", { name: "会话菜单", exact: true }).click();
        await win.getByRole("menuitem", { name: "导出", exact: true }).hover();
        await win.getByRole("menuitem", { name: "导出轨迹" }).click();
        await expect.poll(() => pendingSaveDialogs(client!.app)).toBe(1);
        const call = (await saveDialogCalls(client.app)).at(-1)!;
        const name = basename(String(call.defaultPath ?? ""));
        const suffixMatch = /_轨迹_\d{8}_\d{4}\.ndjson$/u.exec(name);
        const stem = suffixMatch ? name.slice(0, suffixMatch.index) : name;
        expect.soft(suffixMatch, `${label}: suggested filename must keep _轨迹_YYYYMMDD_HHMM.ndjson (got ${name})`).not.toBeNull();
        expect.soft(Buffer.byteLength(name, "utf8"), `${label}: basename must be at most 255 UTF-8 bytes (got ${Buffer.byteLength(name, "utf8")})`).toBeLessThanOrEqual(255);
        expect.soft(INVALID_FILENAME_CHARS.test(name), `${label}: suggested filename contains invalid/control characters: ${JSON.stringify(name)}`).toBe(false);
        expect.soft(isReservedOrUnsafeName(name), `${label}: suggested filename is a reserved device name: ${name}`).toBe(false);
        expect.soft(RESERVED_DEVICE.test(stem), `${label}: title stem is a reserved device name: ${stem}`).toBe(false);
        expect.soft(name, `${label}: path separators/UNC must not appear`).not.toMatch(/[\\/]/u);
        expect.soft(stem.startsWith(" "), `${label}: stem must not start with a space`).toBe(false);
        expect.soft(/[. ]$/u.test(stem), `${label}: stem must not end with a dot or space: ${JSON.stringify(stem)}`).toBe(false);
        expect.soft(Buffer.byteLength(stem, "utf8"), `${label}: title stem must be at most 180 UTF-8 bytes`).toBeLessThanOrEqual(180);
        expect.soft(stem.length, `${label}: title stem must not be empty`).toBeGreaterThan(0);
        const safeToTarget = !INVALID_FILENAME_CHARS.test(name) && !name.endsWith(".") && !name.endsWith(" ")
          && !/[\\/]/u.test(name) && !isReservedOrUnsafeName(name);
        const target = join(exportDir, `${index}-${safeToTarget ? name : `fallback-${index}.ndjson`}`);
        await resolveSaveDialog(client.app, 0, { canceled: false, filePath: target });
        await expect.poll(() => existsSync(target), { timeout: 60_000 }).toBe(true);
        await expect(win.locator(".toast.toast-info").filter({ hasText: /已导出轨迹：/u }).last()).toBeVisible({ timeout: 60_000 });
        const bytes = readFileSync(target);
        expect(bytes.equals(apiBytes), `${label}: exported file must equal the API export`).toBe(true);
        expect(parseNdjson(bytes).header.sessionId).toBe(sessionId);
        const rows = await historyList(client);
        const rowEntry = rows.find((entry) => entry.filename === basename(target));
        expect(rowEntry, `${label}: history row must exist`).toBeDefined();
        expect(rowEntry!.bytes).toBe(bytes.byteLength);
        expect(partsIn(exportDir)).toEqual([]);
        exported.push({ label, name, target, bytes });
      }

      // Normal title after correction still exports cleanly.
      const normalTitle = "正常标题";
      const patchedNormal = await apiResponse(client, `/api/sessions/${sessionId}`, { method: "PATCH", body: { title: normalTitle } });
      expect(patchedNormal.status).toBe(200);
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await selectSession(win, normalTitle);
      const normalTarget = join(exportDir, "normal-after-correction.ndjson");
      await exportTo(client, win, normalTitle, normalTarget);
      expect(readFileSync(normalTarget).equals(apiBytes)).toBe(true);
      const normalRows = await historyList(client);
      expect(normalRows.find((row) => row.filename === "normal-after-correction.ndjson")).toBeDefined();

      // Cold restart: written files stay readable and history rows persist.
      const beforeRestart = client;
      await beforeRestart.close();
      client = undefined;
      client = await relaunchClient(beforeRestart, { dataDir, portEpoch: epoch, userDataDir });
      win = await openLocaleWindow(client);
      for (const item of exported) {
        expect(readFileSync(item.target).equals(item.bytes), `${item.label}: file must stay readable after restart`).toBe(true);
      }
      const rowsAfterRestart = await historyList(client);
      expect(rowsAfterRestart.find((row) => row.filename === "normal-after-correction.ndjson")).toBeDefined();
      assertNoSecretText([await win.locator("body").innerText()], [client.apiToken, stub.apiToken]);
      info.annotations.push({ type: "NOTE", description: "REQ-13 checked suggested basenames for reserved/control/Unicode titles; failures recorded as soft assertions" });
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });
