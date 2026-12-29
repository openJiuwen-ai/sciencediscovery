/**
 * E2E-META
 * Purpose: Exercise the M10 auxiliary runtime-readiness cases (not_initialized / installing / error / canInitialize false) against the deterministic Desktop API fixture.
 * Steps:
 *   1. Block every start entry while the runtime is not ready, prepare it once from the details, and assert the filled draft still does not send.
 *   2. Drive the installing and delayed-init transitions and assert the state is distinguishable, init is not repeated, the form survives and recovery is usable.
 *   3. Show a long error and a non-installable runtime, keep the form through details close, and recover to a usable ready state.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks. This is the auxiliary state-flow layer for states the installed Windows client cannot reach (canInitialize false, prepare/installing/not_initialized).
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: deterministic fixture responses only where the journey requires them.
 * OtherExternal: none
 * Credentials: fixture token only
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

import { expect, test, type Page } from "@playwright/test";

import {
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSessionWithTranscript,
  type Mock,
  type RecordedCall,
} from "./fixtures.js";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

function posts(mock: Mock): RecordedCall[] {
  return mock.calls.filter(
    (call) => call.method === "POST" && call.path === "/api/sessions/session-1/messages",
  );
}

function initPosts(mock: Mock): RecordedCall[] {
  return mock.calls.filter(
    (call) => call.method === "POST" && call.path === "/api/evolve/init",
  );
}

async function openEvolve(page: Page): Promise<void> {
  await expect(page.locator("main .message.assistant")).toContainText("晶格常数是 5.43 Å。");
  const composer = page.locator("main .composer:not(.is-landing)");
  const settings = composer.getByRole("button", { name: "会话设置", exact: true });
  await settings.click();
  await expect(settings).toHaveAttribute("aria-expanded", "true");
  await composer.getByRole("button", { name: "程序演进实验", exact: true }).click();
}

/** E2E-M10-01 (正, auxiliary): an unready runtime blocks every start entry,
 *  prepares once through the details dialog, and restores a usable form that
 *  still only fills the composer without sending. */
test("E2E-M10-01 a missing runtime blocks the design and installing it from the details restores the form", {
  annotation: [{ type: "case", description: "E2E-M10-01" }],
}, async ({ page }) => {
  const mock = await installMockApi(page, {
    evolveInit: { canInitialize: true, state: "ready" },
    evolveStatus: { canInitialize: true, state: "not_initialized" },
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  await page.waitForLoadState("networkidle");

  await openEvolve(page);
  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(dialog).toBeVisible();
  // The runtime is not usable: the feature states that beside the form and
  // refuses to place a design.
  await expect(dialog.locator(".evolve-create-runtime")).toBeVisible();
  await dialog.getByLabel("任务描述").fill("让压缩比更高");
  const submit = dialog.getByRole("button", { name: "填入输入框" });
  await expect(submit).toBeDisabled();
  // Enter in the filled task does not bypass the disabled start either.
  await dialog.getByLabel("任务描述").press("Enter");
  await expect(dialog).toBeVisible();
  expect(posts(mock)).toHaveLength(0);
  expect(initPosts(mock)).toHaveLength(0);

  await dialog.getByRole("button", { name: "查看详情" }).click();
  const details = page.getByRole("dialog", { name: "演化运行时不可用" });
  await expect(details).toBeVisible();
  // The details explain the missing runtime and point at its logs without
  // requiring exact wording or paths as the contract.
  await expect(details.locator(".evolve-runtime-intro")).toBeVisible();
  await expect(details.locator(".evolve-runtime-logs li").first()).toBeVisible();
  const prepare = details.getByRole("button", { name: "准备运行时" });
  await expect(prepare).toBeEnabled();
  await prepare.click();

  await expect.poll(() => initPosts(mock).length).toBe(1);
  await expect(details).toBeHidden();
  await expect(dialog.locator(".evolve-create-runtime")).toHaveCount(0);
  await expect(submit).toBeEnabled();
  // Recovery keeps the filled task (including the newline Enter inserted)
  // and only places its trimmed text in the composer.
  await expect(dialog.getByLabel("任务描述")).toHaveValue("让压缩比更高\n");
  await submit.click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(".composer-command")).toContainText("/evolve-design");
  await expect(page.locator("#composer-textarea")).toHaveValue("让压缩比更高");
  expect(posts(mock)).toHaveLength(0);
  expect(mock.calls.filter(
    (call) => call.method === "POST" && call.path.startsWith("/api/evolve/runs"),
  )).toHaveLength(0);
  expect(initPosts(mock)).toHaveLength(1);

  // A command typed into the composer while the runtime is missing opens the
  // same blocked dialog rather than sending a design message.
  mock.setEvolveStatus({ canInitialize: true, state: "not_initialized" });
  const clearCommand = page.locator(".composer-command-clear");
  if (await clearCommand.count() > 0) await clearCommand.click();
  await page.locator("#composer-textarea").fill("/evolve-design --algorithm puct 阻断入口");
  await page.locator("#composer-textarea").press("Enter");
  const blocked = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(blocked).toBeVisible();
  await expect(blocked.locator(".evolve-create-runtime")).toBeVisible();
  await blocked.getByLabel("任务描述").fill("阻断入口");
  await expect(blocked.getByRole("button", { name: "填入输入框" })).toBeDisabled();
  await blocked.getByRole("button", { name: "取消", exact: true }).click();
  expect(posts(mock)).toHaveLength(0);
});

/** E2E-M10-03 (态, auxiliary): installing → ready via polling, and
 *  not_initialized → delayed init keeps the form and never repeats init. */
test("E2E-M10-03 the installing state advances by polling and the delayed init shows a busy state", {
  annotation: [{ type: "case", description: "E2E-M10-03" }],
}, async ({ page }) => {
  let state: "ready" | "installing" | "not_initialized" = "installing";
  let initCalls = 0;
  let releaseInit: (() => void) | undefined;
  let statusReads = 0;
  const mock = await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
  await page.route("**/api/evolve/status", (route) => {
    statusReads += 1;
    return route.fulfill({
      body: JSON.stringify({ canInitialize: true, state }),
      contentType: "application/json",
      status: 200,
    });
  });
  await page.route("**/api/evolve/init", async (route) => {
    initCalls += 1;
    if (state === "not_initialized") {
      await new Promise<void>((resolve) => { releaseInit = resolve; });
    }
    state = "ready";
    return route.fulfill({
      body: JSON.stringify({ canInitialize: true, state: "ready" }),
      contentType: "application/json",
      status: 200,
    });
  });
  await page.goto("/");
  await page.waitForLoadState("networkidle");

  await openEvolve(page);
  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  // The preparing state is distinguishable and cannot be started, and does
  // not trigger an install by itself.
  await expect(dialog.locator(".evolve-create-runtime")).toBeVisible();
  await dialog.getByLabel("任务描述").fill("让压缩比更高");
  await dialog.getByRole("radio", { name: /OpenEvolve/ }).click();
  await page.mouse.move(0, 0);
  const submit = dialog.getByRole("button", { name: "填入输入框" });
  await expect(submit).toBeDisabled();

  await dialog.getByRole("button", { name: "查看详情" }).click();
  const details = page.getByRole("dialog", { name: "演化运行时不可用" });
  await expect(details).toBeVisible();
  const detailsPrimary = details.locator(".modal-footer .primary-button");
  await expect(detailsPrimary).toBeDisabled();
  expect(initCalls).toBe(0);

  // The runtime becomes ready on a later status read.
  state = "ready";
  await expect(details).toBeHidden({ timeout: 15_000 });
  await expect(dialog.locator(".evolve-create-runtime")).toHaveCount(0);
  // The form kept the task and algorithm chosen before the switch.
  await expect(dialog.getByLabel("任务描述")).toHaveValue("让压缩比更高");
  await expect(dialog.getByRole("radio", { name: /OpenEvolve/ })).toHaveAttribute("aria-checked", "true");
  await expect(submit).toBeEnabled();
  expect(initCalls).toBe(0);
  expect(posts(mock)).toHaveLength(0);

  // Second path: not_initialized, the user clicks prepare once, and the
  // request is held long enough to show a busy, non-repeatable state.
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  state = "not_initialized";
  statusReads = 0;
  await page.reload();
  await page.waitForLoadState("networkidle");
  await openEvolve(page);
  const dialog2 = page.getByRole("dialog", { name: "新建程序演进实验" });
  await dialog2.getByLabel("任务描述").fill("再试一次");
  await dialog2.getByRole("button", { name: "查看详情" }).click();
  const details2 = page.getByRole("dialog", { name: "演化运行时不可用" });
  await expect(details2).toBeVisible();
  expect(statusReads).toBeGreaterThan(0);
  const prepare = details2.locator(".modal-footer .primary-button");
  await expect(prepare).toBeEnabled();
  await prepare.click();
  await expect.poll(() => initCalls).toBe(1);
  await expect(prepare).toBeDisabled();
  // Extra clicks while the single init is pending do not start a second one.
  await prepare.evaluate((element) => (element as HTMLButtonElement).click());
  expect(initCalls).toBe(1);
  releaseInit?.();
  await expect(details2).toBeHidden({ timeout: 10_000 });
  const submit2 = dialog2.getByRole("button", { name: "填入输入框" });
  await expect(submit2).toBeEnabled();
  await expect(dialog2.getByLabel("任务描述")).toHaveValue("再试一次");
  expect(initCalls).toBe(1);
  expect(posts(mock)).toHaveLength(0);
  await dialog2.getByRole("button", { name: "取消", exact: true }).click();
});

/** E2E-M10-04 (边, auxiliary): a non-installable runtime, a long error and a
 *  missing error render distinctly; errors stay readable and operable, Escape
 *  closes only the details, the form survives and ready recovers. */
test("E2E-M10-04 an error runtime shows its full text, canInitialize false disables install and Escape keeps the form", {
  annotation: [{ type: "case", description: "E2E-M10-04" }],
}, async ({ page }) => {
  const longError = `Evolve service is unavailable: ${"超长原文\"引号\" ".repeat(230)}tail-marker`;
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const mock = await installMockApi(page, {
    evolveStatus: { canInitialize: false, error: longError, state: "error" },
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  await page.waitForLoadState("networkidle");

  await openEvolve(page);
  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  const submit = dialog.getByRole("button", { name: "填入输入框" });
  await expect(submit).toBeDisabled();
  await dialog.getByLabel("任务描述").fill("让压缩比更高");
  await dialog.getByRole("switch", { name: "自定义演进参数" }).check();
  await dialog.getByLabel("上传 JSON").setInputFiles({
    name: "params.json",
    mimeType: "application/json",
    buffer: Buffer.from('{"window":8,"capacity":32}'),
  });
  await dialog.getByRole("checkbox", { name: "参与搜索 window" }).check();
  await dialog.getByRole("button", { name: "查看详情" }).click();

  const details = page.getByRole("dialog", { name: "演化运行时不可用" });
  await expect(details).toBeVisible();
  // The full error is shown rather than a toast or a truncated line, and an
  // install is not offered when the deployment cannot install.
  await expect(details).toContainText(longError);
  await expect(details.locator(".modal-footer .primary-button")).toBeDisabled();
  await expect(details.locator(".evolve-runtime-operator")).toBeVisible();
  expect(initPosts(mock)).toHaveLength(0);

  // Escape closes only the runtime details; the form keeps its choices and
  // still refuses to place a design while the runtime is broken.
  await page.keyboard.press("Escape");
  await expect(details).toBeHidden();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("任务描述")).toHaveValue("让压缩比更高");
  await expect(dialog.getByRole("switch", { name: "自定义演进参数" })).toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: "参与搜索 window" })).toBeChecked();
  await expect(dialog.getByLabel("window", { exact: true })).toHaveValue("8");
  await expect(submit).toBeDisabled();

  // Variant: not_initialized with no error renders no empty error row.
  mock.setEvolveStatus({ canInitialize: false, state: "not_initialized" });
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await openEvolve(page);
  const dialog2 = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(dialog2.locator(".evolve-create-runtime")).toBeVisible();
  await dialog2.getByRole("button", { name: "查看详情" }).click();
  const details2 = page.getByRole("dialog", { name: "演化运行时不可用" });
  await expect(details2).toBeVisible();
  await expect(details2.locator(".evolve-runtime-report")).toHaveCount(0);
  await expect(details2.locator(".modal-footer .primary-button")).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(details2).toBeHidden();
  await dialog2.getByRole("button", { name: "取消", exact: true }).click();

  // Variant: ready without a sandbox reports no risk banner and enables submit;
  // submitting places the draft without sending it.
  mock.setEvolveStatus({ canInitialize: false, state: "ready" });
  await openEvolve(page);
  const dialog3 = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(dialog3.locator(".evolve-create-runtime")).toHaveCount(0);
  await expect(dialog3.locator(".evolve-create-notice")).toHaveCount(0);
  await dialog3.getByLabel("任务描述").fill("恢复后可以提交");
  await expect(dialog3.getByRole("button", { name: "填入输入框" })).toBeEnabled();
  await dialog3.getByRole("button", { name: "填入输入框" }).click();
  await expect(dialog3).toBeHidden();
  await expect(page.locator(".composer-command")).toContainText("/evolve-design");
  await expect(page.locator("#composer-textarea")).toHaveValue("恢复后可以提交");

  // Ready on a direct host keeps the no-sandbox notice.
  mock.setEvolveStatus({ canInitialize: false, sandbox: "direct", state: "ready" });
  await openEvolve(page);
  const dialog4 = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(dialog4.locator(".evolve-create-runtime")).toHaveCount(0);
  await expect(dialog4.locator(".evolve-create-notice")).toBeVisible();
  await expect(dialog4.locator(".evolve-create-notice")).toContainText(/沙箱/);
  await dialog4.getByRole("button", { name: "取消", exact: true }).click();

  expect(initPosts(mock)).toHaveLength(0);
  expect(posts(mock)).toHaveLength(0);
  expect(pageErrors).toEqual([]);
});
