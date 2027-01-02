// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { expect, test } from "@playwright/test";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi } from "./fixtures.js";

/**
 * E2E-META
 * Purpose: Add details to an existing report from 我的反馈: same receipt, one comment, no new report.
 * Steps:
 *   1. Seed one report and open 我的反馈.
 *   2. Press 补充信息, check the banner names the receipt, type details and submit.
 *   3. The follow-up request carries the same receipt and body; the success screen appears.
 *   4. Done returns to a history that still has one record.
 * Environment: Desktop app with a journey-owned in-memory control plane and a stubbed follow-up endpoint.
 * Type: mocked
 * LLM: none. WebSearch: none. PaperSources: none. MCP: none.
 * OtherExternal: the feedback Worker's follow-up route is stubbed. Credentials: fixture token only. CostSideEffects: local fixtures only.
 */

const HISTORY_KEY = "sciencediscovery-desktop:feedback-history";
const LOCALE_KEY = "sciencediscovery-desktop:locale";
const DRAFT_KEY = "sciencediscovery-desktop:feedback-draft";
const ENDPOINT = "https://sciencediscovery-feedback.sciencediscovery.workers.dev/api/feedback/follow-up";

const record = {
  excerpt: "运行到第三步时卡住。",
  kind: "bug",
  receipt: "FB-AAAA-2345",
  status: "submitted",
  submittedAt: "2026-12-02T03:34:53.398Z",
  title: "导出流程卡住",
};

test("补充信息 appends to the same report", { tag: "@ui-st" }, async ({ page }) => {
  await page.addInitScript(
    ([tokenKey, token, historyKey, localeKey, stored]) => {
      localStorage.setItem(tokenKey, token);
      localStorage.setItem(historyKey, stored);
      localStorage.setItem(localeKey, "zh-CN");
      localStorage.setItem("sciencediscovery-desktop:feedback-draft", JSON.stringify({
        kind: "bug", body: "未发送的草稿", contact: "", reproducibility: "always", impact: "minor", includeDiagnostics: true,
      }));
    },
    [TOKEN_STORAGE_KEY, TOKEN, HISTORY_KEY, LOCALE_KEY, JSON.stringify([record])] as const,
  );
  await page.addInitScript((endpoint) => {
    const original = window.fetch.bind(window);
    const bodies: unknown[] = [];
    (window as unknown as { __followUps: () => unknown[] }).__followUps = () => bodies;
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith(endpoint)) return original(input, init);
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      return Promise.resolve(new Response(JSON.stringify({
        receipt: "FB-AAAA-2345",
        commentId: "77",
        createdAt: "2026-12-09T10:00:00Z",
      }), { status: 201, headers: { "Content-Type": "application/json" } }));
    };
  }, ENDPOINT);

  await installMockApi(page, { sessions: [] });
  await page.goto("/");
  await page.getByRole("button", { name: "信息反馈" }).click();
  await page.getByRole("menuitem", { name: "我的反馈" }).click();
  await page.getByRole("button", { name: "补充信息" }).click();

  await expect(page.getByText("这条补充会追加到 FB-AAAA-2345")).toBeVisible();
  await page.locator(".feedback-body").fill("补充：第三步的日志显示连接被拒绝。");
  await page.getByRole("button", { name: "提交补充" }).click();

  await expect(page.getByText("补充信息已提交")).toBeVisible();

  // The success view replaced the form, so the control that had focus is gone.
  // The dialog must keep the keyboard on the view that changed — inside the
  // dialog and not on the header's × — or the next Tab leaves it (#1745 F3/F5).
  await expect.poll(() => page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    if (active === document.body) return "body";
    if (active?.closest(".feedback-dialog") === null || active === null) return "outside";
    return active.classList.contains("modal-close") ? "close" : "inside";
  })).toBe("inside");
  const sent = await page.evaluate(() => (window as unknown as { __followUps: () => Array<Record<string, unknown>> }).__followUps());
  expect(sent).toHaveLength(1);
  expect(sent[0]?.receipt).toBe("FB-AAAA-2345");
  expect(sent[0]?.body).toContain("第三步的日志显示连接被拒绝");

  await page.getByRole("button", { name: "完成" }).click();
  await expect(page.locator(".feedback-history-item")).toHaveCount(1);

  await page.getByRole("tab", { name: "填写反馈" }).click();
  await expect(page.locator(".feedback-body")).toHaveValue("未发送的草稿");
});
