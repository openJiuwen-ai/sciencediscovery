/**
 * E2E-META
 * Purpose: Exercise the Desktop Add context journey against the deterministic API fixture.
 * Steps:
 *   1. Choose local files and a folder through the narrowed localContext shell bridge.
 *   2. Send the selected read-only path references, reload, reveal them and report a missing path.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks and a stubbed Electron preload bridge.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: none
 * CostSideEffects: none
 */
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

import { expect, test } from "@playwright/test";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi } from "./fixtures.js";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("add context Files and Folder become local_path chips, send without upload, and persist", async ({ page }) => {
  const mock = await installMockApi(page, { sessions: [] });
  await page.addInitScript(() => {
    const state = { missing: false, revealed: [] as string[] };
    (window as unknown as { __localContextTest: typeof state }).__localContextTest = state;
    (window as unknown as { sdShell: unknown }).sdShell = {
      platform: "win32",
      localContext: {
        pickFiles: async () => ({
          canceled: false,
          files: [{ kind: "file", name: "measurements.csv", path: "/Users/me/measurements.csv", size: 18432 }],
        }),
        pickFolder: async () => ({
          canceled: false,
          folder: { name: "experiment-data", path: "/Users/me/experiment-data" },
        }),
        listFolder: async () => ({
          entries: [
            { kind: "file", name: "measurements.csv", path: "/Users/me/experiment-data/measurements.csv", size: 18432 },
            { kind: "file", name: "protocol.md", path: "/Users/me/experiment-data/protocol.md", size: 4096 },
          ],
          name: "experiment-data",
          ok: true,
          path: "/Users/me/experiment-data",
        }),
        reveal: async (path: string) => {
          state.revealed.push(path);
          return state.missing
            ? { missing: true, ok: false, reason: "missing" }
            : { missing: false, ok: true };
        },
      },
    };
  });
  await page.goto("/");
  const addContext = page.getByRole("button", { name: "添加上下文", exact: true });
  await expect(addContext).toBeVisible();

  await test.step("Files adds a local_path chip, reveals it, and remove leaves no empty tray", async () => {
    await addContext.click();
    const menu = page.locator(".context-menu");
    await expect(menu).toBeVisible();
    await expect(menu).toContainText("文件");
    await expect(menu).toContainText("文件夹");
    await expect(menu).toContainText("Windows 上运行的命令没有操作系统级沙箱隔离");
    await expect(menu).toContainText("本地路径只作为只读上下文引用，不会复制到会话工作区");
    await expect(menu).toContainText("远程机器不会挂载这些本地路径");
    await menu.getByRole("menuitem", { name: /^文件 /u }).click();
    await expect(page.locator(".context-chip-name")).toHaveText("measurements.csv");

    await page.getByRole("button", { name: "在系统文件管理器中打开 measurements.csv" }).click();
    expect(await page.evaluate(() => (window as unknown as { __localContextTest: { revealed: string[] } }).__localContextTest.revealed))
      .toEqual(["/Users/me/measurements.csv"]);

    await page.getByRole("button", { name: "移除 measurements.csv" }).click();
    await expect(page.locator(".composer .context-chip")).toHaveCount(0);
    await expect(page.locator(".composer .context-tray")).toHaveCount(0);
  });

  await test.step("Folder lists files with sizes, supports unchecking and cancel leaves no chip", async () => {
    await addContext.click();
    await page.locator(".context-menu").getByRole("menuitem", { name: /^文件夹 /u }).click();
    const panel = page.locator(".context-menu.is-folder");
    await expect(panel).toBeVisible();
    await expect(panel).toContainText("measurements.csv");
    await expect(panel).toContainText("protocol.md");
    await expect(panel).toContainText("18KB");
    await expect(panel).toContainText("4KB");
    const checks = panel.locator('input[type="checkbox"]');
    await expect(checks).toHaveCount(3);
    await panel.getByRole("button", { name: "取消" }).click();
    await expect(page.locator(".composer .context-chip")).toHaveCount(0);

    await addContext.click();
    await page.locator(".context-menu").getByRole("menuitem", { name: /^文件夹 /u }).click();
    const second = page.locator(".context-menu.is-folder");
    await expect(second).toBeVisible();
    await second.locator('input[type="checkbox"]').nth(1).uncheck();
    await expect(second.locator(".context-action.is-primary")).toHaveText("添加上下文（1）");
    await second.locator(".context-action.is-primary").click();
    await expect(page.locator(".context-chip")).toHaveCount(1);
    await expect(page.locator(".context-chip-name")).toHaveText("protocol.md");
  });

  await test.step("Sending carries the path reference without copying it into the workspace", async () => {
    const request = page.waitForRequest((candidate) => candidate.method() === "POST" && candidate.url().endsWith("/messages"));
    await page.locator("#composer-textarea").fill("请只读查看这个上下文");
    await page.locator("#composer-textarea").press("Enter");
    expect((await request).postDataJSON()).toEqual({
      content: "请只读查看这个上下文",
      references: [{
        id: "/Users/me/experiment-data/protocol.md",
        kind: "local_path",
        label: "protocol.md",
        path: "/Users/me/experiment-data/protocol.md",
        pathKind: "file",
      }],
      uiLocale: "zh-CN",
    });
    await expect(page.locator(".composer .context-tray .context-chip")).toHaveCount(0);
    await expect(page.locator(".message.user .user-context-tray .context-chip")).toHaveCount(1);
    await expect(page.locator(".message.user .user-context-tray .context-chip-name")).toHaveText("protocol.md");
    expect(mock.calls.some((call) => call.path.includes("/workspace/upload"))).toBe(false);
  });

  await test.step("The sent chip survives reload and reports a missing path instead of failing silently", async () => {
    await page.reload();
    await expect(page.locator(".message.user .user-context-tray .context-chip-name")).toHaveText("protocol.md");
    await page.getByRole("button", { name: "在系统文件管理器中打开 protocol.md" }).click();
    expect(await page.evaluate(() => (window as unknown as { __localContextTest: { revealed: string[] } }).__localContextTest.revealed))
      .toContain("/Users/me/experiment-data/protocol.md");
    await page.evaluate(() => { (window as unknown as { __localContextTest: { missing: boolean } }).__localContextTest.missing = true; });
    await page.getByRole("button", { name: "在系统文件管理器中打开 protocol.md" }).click();
    await expect(page.locator(".toast.toast-error")).toContainText("「protocol.md」已不存在或无法访问");
  });
});
