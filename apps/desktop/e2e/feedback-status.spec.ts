// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { expect, test } from "@playwright/test";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi } from "./fixtures.js";

/**
 * E2E-META
 * Purpose: 我的反馈 shows the real processing status, the maintainer's result and updates, a public issue link, and says when a lookup failed.
 * Steps:
 *   1. Seed four submitted records and open 我的反馈.
 *   2. The status endpoint answers one as resolved with a result, maintainer notes and a public issue link, one as in-progress without notes, one with an empty note list, one as 502, and one as no_record.
 *   3. The resolved row reads 已完成, shows the result, previews the newest note, expands to all notes and links the issue; the no-notes row keeps its stored note; the empty-list row drops its note; the other rows read 查询失败 and 暂无记录.
 *   4. Refresh asks again and shows the newer status.
 * Environment: Desktop app with a journey-owned in-memory control plane and a stubbed feedback Worker.
 * Type: mocked
 * LLM: none. WebSearch: none. PaperSources: none. MCP: none.
 * OtherExternal: the feedback Worker's status route is stubbed. Credentials: fixture token only. CostSideEffects: local fixtures only.
 */

const HISTORY_KEY = "sciencediscovery-desktop:feedback-history";
const LOCALE_KEY = "sciencediscovery-desktop:locale";
const ENDPOINT = "https://sciencediscovery-feedback.sciencediscovery.workers.dev/api/feedback/status";

const records = [
  {
    excerpt: "运行到第三步时卡住，重试也一样。",
    kind: "bug",
    receipt: "FB-AAAA-2345",
    status: "submitted",
    submittedAt: "2026-12-02T03:34:53.398Z",
    title: "导出流程卡住",
  },
  {
    excerpt: "希望支持批量导入。",
    kind: "idea",
    receipt: "FB-BBBB-3456",
    status: "submitted",
    submittedAt: "2026-12-01T11:20:00.000Z",
    title: "批量导入建议",
  },
  {
    excerpt: "这条记录在服务端已经找不到。",
    kind: "bug",
    receipt: "FB-CCCC-4567",
    status: "submitted",
    submittedAt: "2026-11-30T09:00:00.000Z",
    title: "较早的反馈",
  },
  {
    excerpt: "正在排查中。",
    kind: "bug",
    receipt: "FB-DDDD-5678",
    status: "submitted",
    submittedAt: "2026-12-03T09:00:00.000Z",
    title: "科学记忆无法索引",
    notes: [{ id: "8", body: "请补充复现步骤和日志。", createdAt: "2026-12-08T09:30:00Z" }],
    issueUrl: "https://github.com/openJiuwen-ai/sciencediscovery/issues/77",
  },
  {
    excerpt: "旧进展应当被撤下。",
    kind: "bug",
    receipt: "FB-EEEE-7892",
    status: "submitted",
    submittedAt: "2026-12-04T09:00:00Z",
    title: "进展被撤下的反馈",
    notes: [{ id: "9", body: "这条旧进展已经被维护者撤下。", createdAt: "2026-12-09T10:00:00Z" }],
  },
];

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([tokenKey, token, historyKey, localeKey, stored]) => {
      localStorage.setItem(tokenKey, token);
      localStorage.setItem(historyKey, stored);
      localStorage.setItem(localeKey, "zh-CN");
    },
    [TOKEN_STORAGE_KEY, TOKEN, HISTORY_KEY, LOCALE_KEY, JSON.stringify(records)] as const,
  );
});

test("我的反馈 shows the real processing state and reports a failed lookup", { tag: "@ui-st" }, async ({ page }) => {
  // The feedback Worker is a different origin, so the status read is stubbed in
  // the page's own fetch instead of through a route handler.
  await page.addInitScript((endpoint) => {
    const original = window.fetch.bind(window);
    let calls = 0;
    (window as unknown as { __statusCalls: () => number }).__statusCalls = () => calls;
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith(endpoint)) return original(input, init);
      calls += 1;
      const receipt = new URL(url).searchParams.get("receipt");
      if (receipt === "FB-CCCC-4567") {
        return Promise.resolve(new Response(JSON.stringify({ error: "no_record" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }));
      }
      if (receipt === "FB-DDDD-5678") {
        // The comments read failed, so the Worker omits notes; the stored copy
        // must stay instead of being wiped by the patch.
        return Promise.resolve(new Response(JSON.stringify({
          receipt,
          status: "in-progress",
          updatedAt: "2026-12-08T10:00:00Z",
        }), { status: 200, headers: { "Content-Type": "application/json" } }));
      }
      if (receipt === "FB-EEEE-7892") {
        return Promise.resolve(new Response(JSON.stringify({
          receipt,
          status: "received",
          notes: [],
          updatedAt: "2026-12-09T10:05:00Z",
        }), { status: 200, headers: { "Content-Type": "application/json" } }));
      }
      if (receipt !== "FB-AAAA-2345") {
        return Promise.resolve(new Response(JSON.stringify({ error: "upstream_failed" }), {
          status: 502,
          headers: { "Content-Type": "application/json" },
        }));
      }
      return Promise.resolve(new Response(JSON.stringify({
        receipt,
        status: "resolved",
        result: "已在最新版本修复，请更新后重试。",
        notes: [
          { id: "1", body: "我们已经收到，正在复现。", createdAt: "2026-12-08T09:00:00Z" },
          { id: "2", body: "请补充第三步的日志。", createdAt: "2026-12-08T10:00:00Z" },
        ],
        issueUrl: "https://github.com/openJiuwen-ai/sciencediscovery/issues/123",
        updatedAt: "2026-12-08T10:00:00Z",
      }), { status: 200, headers: { "Content-Type": "application/json" } }));
    };
  }, ENDPOINT);

  await installMockApi(page, { sessions: [] });
  await page.goto("/");
  await page.getByRole("button", { name: "信息反馈" }).click();
  await page.getByRole("menuitem", { name: "我的反馈" }).click();

  const resolvedRow = page.locator(".feedback-history-item").filter({ hasText: "导出流程卡住" });
  await expect(resolvedRow).toContainText("已完成");
  await expect(resolvedRow).toContainText("已在最新版本修复，请更新后重试。");

  // The newest maintainer note is the preview; the older one appears only after
  // the full-text toggle, and the public issue is one click away.
  await expect(resolvedRow).toContainText("进展说明");
  await expect(resolvedRow).toContainText("请补充第三步的日志。");
  await expect(resolvedRow.locator(".feedback-history-note")).toHaveCount(1);
  await expect(resolvedRow.getByRole("link", { name: "在 GitHub 查看进展" }))
    .toHaveAttribute("href", "https://github.com/openJiuwen-ai/sciencediscovery/issues/123");
  await resolvedRow.getByRole("button", { name: "展开全文" }).click();
  await expect(resolvedRow.locator(".feedback-history-note")).toHaveCount(2);
  await expect(resolvedRow).toContainText("我们已经收到，正在复现。");
  await expect(resolvedRow.getByRole("button", { name: "收起" })).toBeVisible();

  const failedRow = page.locator(".feedback-history-item").filter({ hasText: "批量导入建议" });
  await expect(failedRow).toContainText("查询失败");

  const missingRow = page.locator(".feedback-history-item").filter({ hasText: "较早的反馈" });
  await expect(missingRow).toContainText("暂无记录");

  const progressRow = page.locator(".feedback-history-item").filter({ hasText: "科学记忆无法索引" });
  await expect(progressRow).toContainText("处理中");
  // 处理中 is only rendered after the read landed, so this also proves the
  // no-notes response has been applied: the stored note must survive it.
  const stored = await page.evaluate(() => localStorage.getItem("sciencediscovery-desktop:feedback-history"));
  expect(stored).toContain("请补充复现步骤和日志。");
  await expect(progressRow).toContainText("请补充复现步骤和日志。");

  const retractedRow = page.locator(".feedback-history-item").filter({ hasText: "进展被撤下的反馈" });
  await expect(retractedRow).toContainText("已受理");
  await expect(retractedRow).not.toContainText("这条旧进展已经被维护者撤下。");

  const before = await page.evaluate(() => (window as unknown as { __statusCalls: () => number }).__statusCalls());
  await resolvedRow.getByRole("button", { name: "刷新进展" }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __statusCalls: () => number }).__statusCalls())).toBeGreaterThan(before);
  await expect(resolvedRow).toContainText("已完成");
});
