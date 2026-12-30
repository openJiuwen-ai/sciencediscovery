// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { expect, test, type Locator, type Page, type Request } from "@playwright/test";
import { CREATED_AT, TOKEN, TOKEN_STORAGE_KEY, installMockApi, isPairedPreview, makeSession, previewPair, revealAndClick } from "./fixtures.js";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createJourneyReporter } from "../../../test/helpers/journey-report.ts";

/**
 * E2E-META
 * Purpose: Export, import and branch research through the desktop conversation controls.
 * Steps: 1. Open a session menu and export. 2. Import through both new-session menus.
 * 3. Branch from an earlier reply and verify the later conversation is absent.
 * 4. Open the reply menu after the initial session/run refresh settles.
 * Environment: Desktop app with a journey-owned in-memory control plane.
 * Type: mocked
 * LLM: none. WebSearch: none. PaperSources: none. MCP: none.
 * OtherExternal: none. Credentials: fixture token only. CostSideEffects: local fixtures only.
 */
test.beforeEach(async ({ page }) => {
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [TOKEN_STORAGE_KEY, TOKEN]);
});

/** GETs whose answers can replace the transcript or sidebar while the reader is
 *  opening a conversation control. Opening the resumed Session issues several
 *  of them (the Session, its runs and the sidebar listing refresh), and one can
 *  land after the transcript has already painted. */
const SESSION_REFRESH_PATHS = [
  /^\/api\/projects\/[^/]+\/sessions$/u,
  /^\/api\/sessions\/[^/]+$/u,
  /^\/api\/sessions\/[^/]+\/runs$/u,
];

interface SessionRefreshWatcher {
  waitForIdle: (quietMs?: number) => Promise<void>;
}

/** Track the initial session/run reads from before navigation, because a
 *  refresh can already be in flight when the transcript first renders. */
function watchSessionRefresh(page: Page): SessionRefreshWatcher {
  const inFlight = new Set<Request>();
  let lastActivity = Date.now();
  const tracked = (request: Request): boolean => {
    if (request.method() !== "GET") return false;
    const path = new URL(request.url()).pathname;
    return SESSION_REFRESH_PATHS.some(pattern => pattern.test(path));
  };
  const start = (request: Request) => {
    if (!tracked(request)) return;
    inFlight.add(request);
    lastActivity = Date.now();
  };
  const finish = (request: Request) => {
    if (!inFlight.delete(request)) return;
    lastActivity = Date.now();
  };
  page.on("request", start);
  page.on("requestfinished", finish);
  page.on("requestfailed", finish);
  return {
    async waitForIdle(quietMs = 150) {
      const deadline = Date.now() + 15_000;
      for (;;) {
        if (inFlight.size === 0 && Date.now() - lastActivity >= quietMs) return;
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for session/run refresh to settle (${inFlight.size} in flight)`);
        }
        await page.waitForTimeout(25);
      }
    },
  };
}

/** Wait until the transcript can no longer move under a click: the initial
 *  session/run reads have answered and the `.message` entrance animation
 *  (`msgIn`, 0.25 s) has finished. */
async function settleTranscript(page: Page, refresh: SessionRefreshWatcher): Promise<void> {
  await refresh.waitForIdle();
  await page.locator(".conversation .message").evaluateAll(async messages => {
    await Promise.all(messages.flatMap(message =>
      message.getAnimations({ subtree: true }).map(animation => animation.finished.catch(() => undefined))));
  });
  // A refresh that started while the entrance animation was running has to
  // answer too; otherwise it could still move the transcript under the click.
  await refresh.waitForIdle();
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
}

for (const kind of ["continuation", "branch"] as const) {
  test(`${kind} recovers from a durable failure with a fresh request and a visible sidebar row`, { tag: "@ui-st" }, async ({ page }, info) => {
    const source = Object.assign(makeSession({ messages }), kind === "continuation" ? { researchSnapshot: { role: "imported_snapshot", state: "ready", continuationAvailable: true } } : {});
    const mock = await installMockApi(page, { sessions: [source] });
    const refresh = watchSessionRefresh(page);
    const keys: string[] = [];
    const stored = new Map<string, any>();
    await page.route(kind === "branch" ? "**/conversation-branches" : "**/research-continuations", async route => {
      const key = route.request().postDataJSON().requestId;
      keys.push(key);
      if (!stored.has(key)) {
        const first = stored.size === 0;
        const operation = { id: key, sourceSessionId: "session-1", state: first ? kind === "continuation" ? "copying" : "failed" : "ready", error: first ? "Temporary restore failure" : undefined, entrySessionId: first ? undefined : "retry-result" };
        stored.set(key, operation);
        if (!first) mock.state.sessions.push(makeSession({ id: "retry-result", title: "重试成功", messages: kind === "branch" ? messages.slice(0, 2) : messages }));
      }
      await route.fulfill({ json: stored.get(key) });
    });
    await page.route("**/research-continuations/*", async route => {
      const key = new URL(route.request().url()).pathname.split("/").at(-1)!;
      stored.get(key).state = "failed";
      await route.fulfill({ json: stored.get(key) });
    });
    await test.step("1. Acknowledge and display a durable operation failure", async () => {
      await page.goto("/");
      await expect(page.locator(".conversation")).toContainText("下文结论");
      await settleTranscript(page, refresh);
      if (kind === "continuation") await page.getByRole("button", { name: "继续聊天", exact: true }).click();
      else {
        await page.getByRole("button", { name: "回复菜单" }).first().click();
        await page.getByRole("menuitem", { name: "创建新分支聊天" }).click();
        await page.getByRole("dialog").getByRole("button", { name: "创建新分支聊天", exact: true }).click();
      }
      await expect(page.locator(".research-package-status").first()).toContainText("Temporary restore failure");
    });
    await test.step("2. Retry without reload, then navigate to the new session and back", async () => {
      if (kind === "continuation") await page.getByRole("button", { name: "继续聊天", exact: true }).click();
      else await page.getByRole("dialog").getByRole("button", { name: "创建新分支聊天", exact: true }).click();
      await expect(page.locator(".task-head-title")).toHaveText("重试成功");
      await expect(page.locator(".side-sub.is-active .side-session-name")).toHaveText("重试成功");
      expect(keys).toHaveLength(2); expect(keys[0]).not.toBe(keys[1]);
      await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
      await expect(page.locator(".task-head-title")).toHaveText("晶体结构分析");
      await page.locator(".side-session-name", { hasText: "重试成功" }).click();
      await expect(page.locator("#composer-textarea")).toBeVisible();
    });
    await info.attach("journey-report", { body: `${kind}: durable failure, fresh-key retry, refreshed sidebar and round-trip navigation passed.`, contentType: "text/plain" });
  });
}

test("reply menu waits for the transcript animation and the initial session/run refresh to settle", { tag: "@ui-st" }, async ({ page }, info) => {
  const delayMs = 800;
  const requestCounts = new Map<string, number>();
  const delayedRefreshes: string[] = [];
  let runsReadyAt: number | undefined;
  let sessionsReadyAt: number | undefined;
  let clickedAt: number | undefined;
  let animationsAtClick: number | undefined;
  let resolveClick: () => void = () => {};
  const clickObserved = new Promise<void>(resolve => { resolveClick = resolve; });

  await installMockApi(page, { sessions: [makeSession({ messages })] });
  const refresh = watchSessionRefresh(page);
  // The Session open schedules a second sidebar listing and the transcript
  // issues its own runs read after the first paint. Hold both so a click that
  // does not wait for them fires while they are still in flight.
  await page.route(url => url.pathname.startsWith("/api/"), async route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (request.method() === "GET") {
      const count = (requestCounts.get(pathname) ?? 0) + 1;
      requestCounts.set(pathname, count);
      const delayed = (pathname === "/api/sessions/session-1/runs" && count === 2)
        || (pathname === "/api/projects/project-1/sessions" && count === 2);
      if (delayed) {
        delayedRefreshes.push(pathname);
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
    await route.fallback();
  });
  page.on("requestfinished", request => {
    if (request.method() !== "GET") return;
    const pathname = new URL(request.url()).pathname;
    if (pathname === "/api/sessions/session-1/runs" && requestCounts.get(pathname) === 2 && runsReadyAt === undefined) runsReadyAt = Date.now();
    if (pathname === "/api/projects/project-1/sessions" && requestCounts.get(pathname) === 2 && sessionsReadyAt === undefined) sessionsReadyAt = Date.now();
  });
  await page.exposeFunction("__recordReplyMenuClick", (runningAnimations: number) => {
    clickedAt = Date.now();
    animationsAtClick = runningAnimations;
    resolveClick();
  });
  await page.addInitScript(() => {
    document.addEventListener("click", event => {
      const target = event.target instanceof Element ? event.target.closest('button[aria-label="回复菜单"]') : null;
      if (target === null) return;
      const animations = document.querySelector(".conversation")?.getAnimations({ subtree: true })
        .filter(animation => animation.playState === "running").length ?? 0;
      (window as unknown as { __recordReplyMenuClick?: (count: number) => void }).__recordReplyMenuClick?.(animations);
    }, true);
  });

  await page.goto("/");
  await expect(page.locator(".conversation")).toContainText("下文结论");
  await settleTranscript(page, refresh);
  expect(delayedRefreshes.sort()).toEqual(["/api/projects/project-1/sessions", "/api/sessions/session-1/runs"]);
  expect(runsReadyAt).toBeDefined();
  expect(sessionsReadyAt).toBeDefined();

  await page.getByRole("button", { name: "回复菜单" }).first().click();
  await expect(page.getByRole("menuitem", { name: "创建新分支聊天" })).toBeVisible();
  await clickObserved;
  expect(clickedAt!).toBeGreaterThanOrEqual(Math.max(runsReadyAt!, sessionsReadyAt!));
  expect(animationsAtClick).toBe(0);
  await info.attach("journey-report", { body: "Reply menu opened after the delayed initial session/run refresh answered and the transcript animation finished.", contentType: "text/plain" });
});

for (const snapshot of [
  { role: "imported_snapshot", state: "ready", continuationAvailable: false },
  { role: "imported_snapshot", state: "ready" },
  { role: "imported_snapshot", state: "importing", continuationAvailable: true },
  { role: "research_copy", state: "failed", continuationAvailable: true },
]) {
  test(`unavailable snapshot ${JSON.stringify(snapshot)} offers no rejected actions`, async ({ page }, info) => {
    await installMockApi(page, { sessions: [Object.assign(makeSession({ messages }), { researchSnapshot: snapshot })] });
    await test.step("Inspect the unavailable snapshot", async () => {
      await page.goto("/");
      await expect(page.locator(".conversation")).toContainText("下文结论");
      await expect(page.getByRole("button", { name: "继续聊天", exact: true })).toBeDisabled();
      await expect(page.getByRole("button", { name: "回复菜单", exact: true })).toHaveCount(0);
      await expect(page.locator("#composer-textarea")).toHaveCount(0);
      await expect(page.locator(".research-package-resume")).toContainText("尚未完整恢复");
    });
    await info.attach("journey-report", { body: "Unavailable snapshot hides branch/send/upload and disables continuation with an explanation.", contentType: "text/plain" });
  });
}

test("a read-only copy that declared many lost versions keeps the strip bounded and Continue in view", async ({ page }, info) => {
  // 271 declared version objects is the package shape #1532 was reported for: the
  // list of what is missing must scroll on its own instead of growing the strip
  // until the conversation collapses and the Continue button leaves the window.
  const declared = Array.from({ length: 271 }, (_, index) =>
    `version:agent-state:sha256:${String(index).padStart(64, "0")}:unavailable source object`);
  await installMockApi(page, { sessions: [Object.assign(makeSession({ messages }), { researchSnapshot: {
    role: "imported_snapshot", state: "ready", continuationAvailable: true,
    continuationDowngraded: true, missingImmutableEvidence: declared } })] });
  await page.goto("/");
  const strip = page.locator(".research-package-resume");
  const list = page.locator(".research-package-degraded-list");
  await expect(list).toBeVisible();
  await expect(list.getByRole("listitem")).toHaveCount(271);
  const stripBox = await strip.boundingBox();
  expect(stripBox).not.toBeNull();
  expect(stripBox!.height).toBeLessThanOrEqual(420);
  const metrics = await list.evaluate(node => ({ clientHeight: node.clientHeight, scrollHeight: node.scrollHeight }));
  expect(metrics.clientHeight).toBeLessThanOrEqual(330);
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
  const button = page.getByRole("button", { name: "继续聊天", exact: true });
  const buttonBox = await button.boundingBox();
  const viewport = page.viewportSize();
  expect(buttonBox).not.toBeNull();
  expect(viewport).not.toBeNull();
  expect(buttonBox!.y).toBeGreaterThanOrEqual(0);
  expect(buttonBox!.y + buttonBox!.height).toBeLessThanOrEqual(viewport!.height);
  // The horizontal axis: the Electron window's own minimum width. A digest is one
  // 83-character word, and without a break it pushes Continue outside the window
  // (the review's F1). The list must scroll, and the button must stay inside.
  await page.setViewportSize({ width: 960, height: 800 });
  const narrowViewport = page.viewportSize()!;
  const narrowStrip = await strip.evaluate((node) => ({ scrollWidth: node.scrollWidth, clientWidth: node.clientWidth }));
  expect(narrowStrip.scrollWidth).toBeLessThanOrEqual(narrowStrip.clientWidth);
  const narrowButton = await button.boundingBox();
  expect(narrowButton).not.toBeNull();
  expect(narrowButton!.x + narrowButton!.width).toBeLessThanOrEqual(narrowViewport.width);
  expect(narrowButton!.y + narrowButton!.height).toBeLessThanOrEqual(narrowViewport.height);
  await info.attach("journey-report", { body: "A 271-item degraded list scrolls inside the strip; Continue stays inside the viewport.", contentType: "text/plain" });
});

test("a missing project reports a recoverable export error and stacked Escape only closes the top dialog", async ({ page }, info) => {
  await installMockApi(page, { sessions: [makeSession({ messages })] });
  await page.route("**/research-package/preview?*", route => route.fulfill({ status: 404, json: { error: "Project not found" } }));
  await test.step("1. Export after the project disappeared", async () => {
    await page.goto("/");
    await expect(page.locator(".task-head-title")).toHaveText("晶体结构分析");
    await revealAndClick(page, page.getByRole("button", { name: "会话菜单", exact: true }));
    await page.getByRole("menuitem", { name: "导出", exact: true }).hover();
    await page.getByRole("menuitem", { name: "导出会话" }).click();
    await expect(page.getByRole("dialog").getByRole("alert")).toContainText("会话或所属项目已不存在");
    await expect(page.getByRole("button", { name: "开始导出" })).toBeDisabled();
  });
  await test.step("2. Close a stacked dialog without dismissing export", async () => {
    await page.evaluate(() => {
      const top = document.createElement("section"); top.setAttribute("role", "dialog"); top.setAttribute("aria-label", "Top dialog"); document.body.append(top);
      document.addEventListener("keydown", event => { if (event.key === "Escape") { event.preventDefault(); top.remove(); } }, { once: true });
    });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "导出会话" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });
  await info.attach("journey-report", { body: "Missing-project error and topmost-only Escape behavior verified.", contentType: "text/plain" });
});

for (const locale of ["zh-CN", "en"]) {
  test(`review states: read-only import and export preparing/failure (${locale})`, async ({ page }, info) => {
    const en = locale === "en";
    await page.addInitScript(locale => localStorage.setItem("sciencediscovery-desktop:locale", locale), locale);
    await installMockApi(page, { sessions: [Object.assign(makeSession({ messages }), { researchSnapshot: { role: "imported_snapshot", state: "ready", continuationAvailable: true } })] });
    let fail = false;
    await page.route("**/research-package/**", async route => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith("/preview")) {
        const preview = { revision: "r", estimatedBytes: 2048, downloadBytes: 1024, files: [], omissions: [] };
        return route.fulfill({ json: isPairedPreview(url) ? previewPair(preview) : preview });
      }
      await route.fulfill({ json: { id: "status-export", status: fail ? "failed" : "running", filename: "research.sdresearch", bytesWritten: fail ? undefined : 512, error: en ? "Export failed: storage unavailable (simulated failure)." : "导出失败：存储暂不可用（模拟失败）。" } });
    });
    const capture = async (name: string) => {
      const dir = process.env.REVIEW_SCREENSHOTS_DIR;
      if (dir) { await mkdir(dir, { recursive: true }); await page.screenshot({ path: join(dir, `${name}-${en ? "en" : "zh"}.png`), animations: "disabled" }); }
    };
    await test.step("1. Inspect the read-only imported conversation", async () => {
      await page.goto("/");
      await expect(page.locator(".conversation")).toContainText("下文结论");
      await expect(page.locator("#composer-textarea")).toHaveCount(0);
      await expect(page.getByRole("button", { name: en ? "Continue chatting" : "继续聊天", exact: true })).toBeEnabled();
      await expect(page.getByRole("button", { name: en ? "Reply menu" : "回复菜单", exact: true })).toHaveCount(0);
      await capture("10-imported-read-only");
    });
    await test.step("2. Inspect export preparation and failure without losing the conversation", async () => {
      await revealAndClick(page, page.getByRole("button", { name: en ? "Session menu" : "会话菜单", exact: true }));
      await page.getByRole("menuitem", { name: en ? "Export" : "导出", exact: true }).hover();
      await page.getByRole("menuitem", { name: en ? "Export conversation" : "导出会话" }).click();
      await page.getByRole("button", { name: en ? "Start export" : "开始导出" }).click();
      await expect(page.locator(".research-export-progress")).toContainText(en ? "export in progress" : "个导出进行中");
      // #2174: the server's byte count and the preview's estimate become a
      // determinate fraction in the toast that outlives the dialog.
      await expect(page.locator(".research-export-progress [role=progressbar]")).toHaveAttribute("aria-valuenow", "50");
      await expect(page.locator(".research-export-progress")).toContainText(en ? "Packing…" : "正在打包…");
      await capture("11-export-preparing");
      fail = true;
      await expect(page.locator(".research-toast.is-error")).toContainText(en ? "Operation failed" : "操作失败");
      await expect(page.getByRole("button", { name: en ? "Download" : "下载", exact: true })).toHaveCount(0);
      await capture("12-export-failed");
    });
    await info.attach("journey-report", { body: "Read-only UI, export preparing and explicit simulated failure verified. Screenshot data uses the desktop fixture control plane, not a real export failure.", contentType: "text/plain" });
  });
}

for (const { locale, phase, expected } of [
  { locale: "zh-CN", phase: "body", expected: "证据包下载长时间没有收到数据。请检查网络连接后重试。" },
  { locale: "en", phase: "body", expected: "The evidence package download stalled. Check your connection and try again." },
  { locale: "zh-CN", phase: "headers", expected: "等待证据包开始下载超时。请检查网络连接后重试。" },
  { locale: "en", phase: "headers", expected: "Timed out waiting for the evidence package download to start. Check your connection and try again." },
] as const) {
  test(`a stalled evidence package download explains how to retry (${phase}, ${locale})`, async ({ page }, info) => {
    const en = locale === "en";
    await page.addInitScript(({ language, phase }) => {
      localStorage.setItem("sciencediscovery-desktop:locale", language);
      const timeout = phase === "headers" ? 30 * 1000 : 30 * 60 * 1000;
      const schedule = window.setTimeout.bind(window);
      window.setTimeout = (callback, delay, ...args) => schedule(callback, delay === timeout ? 900 : delay, ...args);
      const fetchRequest = window.fetch.bind(window);
      window.fetch = (resource, init) => {
        const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
        if (!url.pathname.endsWith("/exports/stalled-export/download")) return fetchRequest(resource, init);
        if (phase === "headers") {
          return new Promise((_, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          });
        }
        return Promise.resolve(new Response(new ReadableStream({
          start(controller) { controller.enqueue(Uint8Array.of(1)); },
        })));
      };
    }, { language: locale, phase });
    await installMockApi(page, { sessions: [makeSession({ messages })] });
    await page.route("**/idea-tree/research", route => route.fulfill({ json: { items: [] } }));
    await page.route("**/research-package/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith("/preview")) {
        const preview = { revision: "r", estimatedBytes: 2048, files: [], omissions: [] };
        return route.fulfill({ json: isPairedPreview(url) ? previewPair(preview) : preview });
      }
      return route.fulfill({ json: { id: "stalled-export", status: "completed", filename: "research.sdresearch" } });
    });
    const journey = createJourneyReporter(page, info);
    try {
      await journey.step("1. Start exporting a conversation", "The export dialog opens and the export starts.", async () => {
        await page.goto("/");
        await expect(page.locator(".conversation")).toContainText("下文结论");
        await revealAndClick(page, page.getByRole("button", { name: en ? "Session menu" : "会话菜单", exact: true }));
        await page.getByRole("menuitem", { name: en ? "Export" : "导出", exact: true }).hover();
        await page.getByRole("menuitem", { name: en ? "Export conversation" : "导出会话" }).click();
        await page.getByRole("button", { name: en ? "Start export" : "开始导出" }).click();
      });
      await journey.step("2. Read the download timeout", "The error toast explains how to retry in the selected language.", async () => {
        await expect(page.locator(".research-toast.is-error .research-toast-text")).toHaveText(expected);
        const dir = process.env.REVIEW_SCREENSHOTS_DIR;
        if (dir && phase === "body") await page.screenshot({ path: join(dir, `desktop-timeout-${en ? "en" : "zh"}.png`), animations: "disabled" });
      });
    } finally {
      await journey.finalize();
    }
  });
}

const messages = [
  { id: "u1", role: "user", content: "上文问题", createdAt: CREATED_AT },
  { id: "a1", role: "assistant", content: "中间回复", createdAt: CREATED_AT },
  { id: "u2", role: "user", content: "下文问题", createdAt: CREATED_AT },
  { id: "a2", role: "assistant", content: "下文结论", createdAt: CREATED_AT },
];

test("session menu exports research with two scope cards", async ({ page }, info) => {
  await installMockApi(page, { sessions: [makeSession({ messages })] });
  await page.route("**/research-package/**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/preview")) {
      expect(url.searchParams.get("sessionId")).toBe("session-1");
      const files = [{ path: "results.csv", size: 123, selected: true }];
      const preview = { revision: "revision-1", estimatedBytes: 2048, files, omissions: [] };
      const complete = { ...preview, estimatedBytes: 8192 };
      await route.fulfill({ json: isPairedPreview(url)
        ? { revision: "revision-1", necessary: preview, complete, completeWithTrajectory: complete,
            completeWithMemoryGraph: complete, completeWithTrajectoryAndMemoryGraph: complete }
        : url.searchParams.get("level") === "complete" ? complete : preview });
    } else if (url.pathname.endsWith("/exports")) {
      expect(route.request().postDataJSON()).toMatchObject({ sessionId: "session-1", level: "complete", revision: "revision-1" });
      await route.fulfill({ json: { id: "export-1", status: "completed", filename: "conversation.sdresearch" } });
    } else await route.fulfill({ body: "local package bytes" });
  });
  await test.step("1. Find export between archive and delete, without a top toolbar", async () => {
    await page.goto("/");
    await expect(page.locator(".task-head-title")).toHaveText("晶体结构分析");
    await expect(page.locator(".research-package-bar")).toHaveCount(0);
    await revealAndClick(page, page.getByRole("button", { name: "会话菜单", exact: true }));
    // 移动到项目 and 归档 sit between 重命名 and 导出: they are Session actions
    // like the other three, so they belong on this menu rather than in a
    // toolbar of its own. 导出 groups the two exports, so the conversation
    // export opens from its panel. The trigger carries a chevron, so its
    // textContent ends with it.
    await expect(page.getByRole("menuitem")).toHaveText(["✎重命名", "移动到项目›", "归档", "导出›", "🗑删除"]);
    await page.getByRole("menuitem", { name: "导出", exact: true }).hover();
    await expect(page.getByRole("menuitem", { name: "导出轨迹" })).toBeVisible();
    await page.getByRole("menuitem", { name: "导出会话" }).click();
  });
  await test.step("2. Inspect both real UI cards and save the selected scope automatically", async () => {
    const dialog = page.getByRole("dialog", { name: "导出会话" });
    await expect(dialog.getByRole("button", { name: /^必要导出/ })).toContainText("2.0 KB");
    await expect(dialog.getByRole("button", { name: /^完整导出/ })).toContainText("8.0 KB");
    // The dialog says what a package is for; the per-artifact scope is the
    // two cards themselves.
    await expect(dialog).toContainText("证据包用于检查和继续研究");
    await dialog.getByRole("button", { name: /^完整导出/ }).click();
    await expect(dialog.getByText("工作区文件（1）")).toBeVisible();
    const downloaded = page.waitForEvent("download");
    await dialog.getByRole("button", { name: "开始导出" }).click();
    expect((await downloaded).suggestedFilename()).toBe("conversation.sdresearch");
    await expect(page.locator(".research-toast.is-success")).toContainText("证据包已保存");
  });
  await info.attach("journey-report", { body: "1. Session-menu placement verified.\n2. Both size cards, full research scope and automatic save with completion feedback verified.\n", contentType: "text/plain" });
});

test("the import action defaults to no project and allows an existing project", async ({ page }, info) => {
  const mock = await installMockApi(page, { sessions: [makeSession({ messages }),
    makeSession({ id: "session-2", title: "晶格对比", updatedAt: "2026-10-01T08:00:00.000Z",
      messages: [{ id: "sibling-answer", role: "assistant", content: "晶格对比独立结论：两组晶格参数不同。", createdAt: CREATED_AT }] })] });
  const targets: string[] = [];
  await page.route("**/research-package/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/inspect")) return route.fulfill({ json: { manifest: { source: { title: "恢复的研究" }, omissions: [] }, objectCount: 2, recordsBytes: 100, packageChecksum: "inspected-package" } });
    expect(new URL(route.request().url()).searchParams.get("inspectionChecksum")).toBe("inspected-package");
    expect(route.request().postData()).toBeNull();
    const projectId = path.split("/")[3]!;
    targets.push(projectId);
    mock.state.sessions.push(Object.assign(makeSession({ id: `import-${projectId}`, projectId, title: "恢复的研究", messages }), { researchSnapshot: { role: "imported_snapshot", state: "ready", continuationAvailable: true } }));
    await route.fulfill({ json: { importedSessionIds: [`import-${projectId}`] } });
  });
  await page.route("**/research-continuations", async route => {
    const source = new URL(route.request().url()).pathname.split("/")[3]!;
    const record = mock.state.sessions.find(session => session.id === source)!;
    const id = `continued-${source}`;
    mock.state.sessions.push(Object.assign({ ...record, id, title: "可继续的研究" }, { researchSnapshot: { role: "research_copy", state: "ready" } }));
    await route.fulfill({ json: { id: `op-${source}`, sourceSessionId: source, state: "ready", entrySessionId: id } });
  });
  await page.goto("/");
  await expect(page.locator(".task-head-title")).toHaveText("晶体结构分析");
  await expect(page.locator(".conversation")).toContainText("下文结论");
  await test.step("Import sits beside New chat and creates nothing by itself", async () => {
    // The import action is a button of its own now, not an option that appears
    // over the new-session arrow; it is always visible and does nothing until
    // the dialog is confirmed.
    await expect(page.getByRole("button", { name: "导入会话", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "在「默认项目」中导入会话" })).toHaveCount(0);
    await page.getByRole("button", { name: "新建会话", exact: true }).click();
    // A brand new Session has no transcript, so it is the welcome page and draws
    // no task header (#2217). Assert the settled page instead of the bar: the
    // transient header during creation made the old title assertion pass alone
    // and fail in a full run.
    await expect(page.locator(".main-area > .landing")).toBeVisible();
    await expect(page.locator("#composer-textarea")).toBeVisible();
    expect(targets).toEqual([]);
  });
  for (const project of ["inbox-1", "project-1"]) {
    await test.step(`Import and continue in ${project}`, async () => {
      await page.getByRole("button", { name: "导入会话", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "导入会话" });
      const destination = dialog.locator(".research-import-select");
      await expect(destination).toHaveValue("");
      if (project === "project-1") await destination.selectOption(project);
      // Open the picker the way a user does, so the hand-drawn trigger this PR
      // added is actually exercised instead of being bypassed by setInputFiles.
      const chooser = page.waitForEvent("filechooser");
      await dialog.locator(".research-package-upload").click();
      await (await chooser).setFiles({ name: "study.sdresearch", mimeType: "application/octet-stream", buffer: Buffer.from("fixture") });
      // The review pane describes the package, not where it came from: the
      // filename, the object count and the read-only hint. The source session's
      // title is deliberately not rendered any more.
      await expect(dialog.locator(".research-file-card")).toContainText("study.sdresearch");
      await expect(dialog.locator(".research-import-meta")).toContainText("2 个内容对象");
      await expect(dialog.locator(".research-import-meta")).toContainText("恢复的研究");
      await dialog.getByRole("button", { name: "导入", exact: true }).click();
      // The import reports what it did, so a closed dialog is never mistaken for
      // an import that silently did nothing (#1626). Clear this toast before the
      // next iteration so each import has to produce its own status element.
      const importedToast = page.getByRole("status").filter({ hasText: "研究包已导入。" });
      await expect(importedToast).toBeVisible();
      await importedToast.getByRole("button", { name: "关闭通知" }).click();
      await expect(importedToast).toHaveCount(0);
      // Import opens the read-only snapshot; it does not auto-create a writable copy.
      await expect(page.locator(".task-head-title")).toHaveText("恢复的研究");
      await expect(page.locator(".side-sub.is-active .side-session-name")).toHaveText("恢复的研究");
      await expect(page.locator("#composer-textarea")).toHaveCount(0);
      await expect(page.locator(".research-package-notice")).toContainText("只读");
      // The explicit continue action creates and opens the writable research copy.
      await page.getByRole("button", { name: "继续聊天", exact: true }).click();
      await expect(page.locator(".task-head-title")).toHaveText("可继续的研究");
      await expect(page.locator(".side-sub.is-active .side-session-name")).toHaveText("可继续的研究");
      await expect(page.locator("#composer-textarea")).toBeVisible();
      await expect(page.locator(".conversation")).toContainText("下文结论");
    });
  }
  await test.step("the copies are separate rows and the source Session is untouched", async () => {
    // #2090 P03 (mock half): the import adds a Session where it was asked to and
    // leaves every other Session exactly as it was. The API half is another PR's.
    await expect(page.locator(".side-session-name", { hasText: "恢复的研究" })).toHaveCount(2);
    await expect(page.locator(".side-session-name", { hasText: "晶格对比" })).toHaveCount(1);
    await expect(page.locator(".side-session-name", { hasText: "晶体结构分析" })).toHaveCount(1);

    // The source still opens with its own conversation, not the copy's.
    await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
    await expect(page.locator(".task-head-title")).toHaveText("晶体结构分析");
    await expect(page.locator(".conversation")).toContainText("下文结论");
    await expect(page.locator("#composer-textarea")).toBeVisible();

    // The sibling was never part of the import: opening it shows no read-only
    // notice and no imported evidence strip.
    await page.locator(".side-session-name", { hasText: "晶格对比" }).click();
    // Wait for this Session's own transcript, not a title briefly rendered with
    // the previous Session's messages during navigation.
    await expect(page.locator(".conversation")).toContainText("晶格对比独立结论：两组晶格参数不同。");
    await expect(page.locator(".conversation")).not.toContainText("下文结论");
    await expect(page.locator(".side-sub.is-active .side-session-name")).toHaveText("晶格对比");
    await expect(page.locator(".task-head-title")).toHaveText("晶格对比");
    await expect(page.locator(".research-package-notice")).toHaveCount(0);
  });

  expect(targets).toEqual(["inbox-1", "project-1"]);
  await info.attach("journey-report", { body: "Sidebar import, independent create action, no-project default and optional project assignment verified; import opens the read-only snapshot with visible success feedback and the explicit continue action creates the writable research copy.", contentType: "text/plain" });
});

test("opening an empty sibling settles on the welcome page without a task header", async ({ page }) => {
  await installMockApi(page, { sessions: [makeSession({ messages }),
    makeSession({ id: "empty-sibling", title: "空白研究", messages: [] })] });
  await page.goto("/");
  await expect(page.locator(".conversation")).toContainText("下文结论");
  await page.locator(".side-session-name", { hasText: "空白研究" }).click();
  await expect(page.locator(".side-sub.is-active .side-session-name")).toHaveText("空白研究");
  await expect(page.locator(".main-area > .landing")).toBeVisible();
  await expect(page.locator(".task-head-title")).toHaveCount(0);
  await expect(page.locator(".conversation")).toHaveCount(0);
  await expect(page.locator("#composer-textarea")).toBeVisible();
});

test("re-importing the same package opens the original session and says no copy was created", async ({ page }, info) => {
  const mock = await installMockApi(page, { sessions: [makeSession({ messages })] });
  let imports = 0;
  await page.route("**/research-package/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/inspect")) return route.fulfill({ json: { manifest: { source: { title: "恢复的研究" }, omissions: [] }, objectCount: 2, recordsBytes: 100, packageChecksum: "same-package" } });
    imports += 1;
    // Mirror the API: the first import restores the session, the second one
    // recognises the package fingerprint and reports the existing ids.
    if (imports === 1) mock.state.sessions.push(Object.assign(makeSession({ id: "import-dedupe", projectId: "inbox-1", title: "恢复的研究", messages }), { researchSnapshot: { role: "imported_snapshot", state: "ready", continuationAvailable: true } }));
    await route.fulfill({ json: { importedSessionIds: ["import-dedupe"], ...(imports > 1 ? { alreadyImported: true } : {}) } });
  });
  const importOnce = async () => {
    await page.getByRole("button", { name: "导入会话", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "导入会话" });
    const chooser = page.waitForEvent("filechooser");
    await dialog.locator(".research-package-upload").click();
    await (await chooser).setFiles({ name: "study.sdresearch", mimeType: "application/octet-stream", buffer: Buffer.from("fixture") });
    await expect(dialog.locator(".research-import-meta")).toContainText("恢复的研究");
    await dialog.getByRole("button", { name: "导入", exact: true }).click();
    await expect(page.locator(".task-head-title")).toHaveText("恢复的研究");
  };
  await page.goto("/");
  await expect(page.locator(".conversation")).toContainText("下文结论");
  await test.step("1. The first import reports that the package was imported", async () => {
    await importOnce();
    await expect(page.getByRole("status").filter({ hasText: "研究包已导入。" })).toBeVisible();
  });
  await test.step("2. The same package opens the original session and no second copy appears", async () => {
    await importOnce();
    await expect(page.getByRole("status").filter({ hasText: "该研究包已导入到此项目，已打开原有会话，未重复创建副本。" })).toBeVisible();
    expect(imports).toBe(2);
    await expect(page.locator(".side-sub .side-session-name", { hasText: "恢复的研究" })).toHaveCount(1);
    await expect(page.locator(".research-package-notice").first()).toContainText("只读");
  });
  await info.attach("journey-report", { body: "First import shows the success status; re-importing the same package opens the original read-only session, shows the already-imported status and leaves a single session row.", contentType: "text/plain" });
});

test("reply menu branches at the selected reply without its later conversation", async ({ page }, info) => {
  const mock = await installMockApi(page, { sessions: [makeSession({ messages })] });
  await page.route("**/conversation-branches", async route => {
    expect(route.request().postDataJSON().messageId).toBe("a1");
    mock.state.sessions.push(makeSession({ id: "branch-1", title: "分支会话", messages: messages.slice(0, 2) }));
    await route.fulfill({ json: { id: "branch-operation", sourceSessionId: "session-1", state: "ready", entrySessionId: "branch-1" } });
  });
  await test.step("1. Create a branch from the earlier reply's own menu", async () => {
    await page.goto("/");
    await expect(page.locator(".conversation")).toContainText("下文结论");
    await page.getByRole("button", { name: "回复菜单" }).first().click();
    await page.getByRole("menuitem", { name: "创建新分支聊天" }).click();
    const dialog = page.getByRole("dialog", { name: "创建新分支聊天" });
    // The dialog states the scope of a branch instead of echoing the reply:
    // the selection already sits in the transcript behind it, and the full
    // excerpt was removed as one of the trimmed surfaces.
    await expect(dialog).toContainText("原会话保持不变");
    await dialog.getByRole("button", { name: "创建新分支聊天" }).click();
  });
  await test.step("2. Verify the prefix, writable composer and unchanged source", async () => {
    await expect(page.locator(".task-head-title")).toHaveText("分支会话");
    await expect(page.locator(".side-sub.is-active .side-session-name")).toHaveText("分支会话");
    await expect(page.locator(".conversation")).toContainText("上文问题");
    await expect(page.locator(".conversation")).toContainText("中间回复");
    await expect(page.locator(".conversation")).not.toContainText("下文问题");
    await expect(page.locator("#composer-textarea")).toBeVisible();
    expect(mock.state.sessions.find(session => session.id === "session-1")!.messages).toHaveLength(4);
  });
  await info.attach("journey-report", { body: "Selected reply and preceding context restored; later turns absent; original unchanged.", contentType: "text/plain" });
});

// What the package declared and did not carry: one sentence the exporter wrote,
// plus the two reference rows the exporter itself pushes for immutable payload it
// could not read — `services/api/src/research-snapshots.ts` writes
// `cas:<hash>:unavailable source object` and `version:<key>:unavailable source
// object`. The importer keeps exactly those two spellings when it decides the copy
// is degraded (`isImmutableEvidenceLoss` matches them verbatim); the other
// spelling it can synthesise, `version:<pool>:<digest>:missing object`, only
// appears when a package stays silent about a version, which this one does not.
const SENTENCE_OMISSION = "未导出的审查反馈";
const CAS_OMISSION = "cas:sha256:1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f809:unavailable source object";
const VERSION_OMISSION = "version:agent-state:sha256:0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0:unavailable source object";
const IMMUTABLE_OMISSIONS = [CAS_OMISSION, VERSION_OMISSION];
const OMISSIONS = [SENTENCE_OMISSION, ...IMMUTABLE_OMISSIONS];
// The parts that tell the two rows apart, so a swapped or duplicated row fails
// instead of passing on the count alone.
const CAS_ROW = "1a2b3c4d5e6f7081";
const VERSION_ROW = "agent-state";
const LOSS_REASON = "unavailable source object";

/** The degraded strip of the copy on screen: exactly the two declared losses, each
 *  with the text that tells it apart — a swapped or doubled row has to fail here,
 *  not merely change the count. */
/** The card's list: the sentence plus the two reference rows, each named as the
 *  exporter writes it. */
async function expectDeclaredManifest(scope: Locator): Promise<void> {
  const rows: Locator = scope.locator(".research-import-omissions-list li");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toHaveText(SENTENCE_OMISSION);
  await expect(rows.nth(1)).toContainText(CAS_ROW);
  await expect(rows.nth(1)).toContainText(LOSS_REASON);
  await expect(rows.nth(2)).toContainText(VERSION_ROW);
  await expect(rows.nth(2)).toContainText(LOSS_REASON);
}

async function expectDeclaredLosses(page: Page): Promise<void> {
  const strip = page.locator(".research-package-degraded");
  await expect(strip).toContainText("缺少 2 项不可恢复的证据");
  const rows: Locator = page.locator(".research-package-degraded-list li");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText(CAS_ROW);
  await expect(rows.nth(0)).toContainText(LOSS_REASON);
  await expect(rows.nth(1)).toContainText(VERSION_ROW);
  await expect(rows.nth(1)).toContainText(LOSS_REASON);
  // The sentence is manifest text, not an immutable payload: it must not leak in.
  await expect(strip).not.toContainText(SENTENCE_OMISSION);
}

// #2090 P11: one package through the whole journey — exported from a
// conversation, downloaded, imported into a project, reopened after a reload and
// continued. Each step asserts what the reader sees, and the last one asserts the
// continuation really carries the conversation rather than an empty copy.
test("a conversation exported, downloaded, imported and continued survives a reload", async ({ page }, info) => {
  const mock = await installMockApi(page, { sessions: [makeSession({ messages })] });
  await page.route("**/research-package/**", async route => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    if (url.pathname.endsWith("/preview")) {
      // The dialog asks for the scope pair now, so both shapes have to be answered:
      // a single-object answer leaves the start button disabled (#2174).
      const files = [{ path: "results.csv", size: 123, selected: true }];
      const necessary = { revision: "revision-1", estimatedBytes: 4096, files, omissions: [] };
      const complete = { ...necessary, estimatedBytes: 8192 };
      return route.fulfill({ json: isPairedPreview(url)
        ? { revision: "revision-1", necessary, complete, completeWithTrajectory: complete,
            completeWithMemoryGraph: complete, completeWithTrajectoryAndMemoryGraph: complete }
        : complete });
    }
    if (url.pathname.endsWith("/exports")) {
      return route.fulfill({ json: { id: "export-1", status: "completed", filename: "conversation.sdresearch" } });
    }
    if (url.pathname.endsWith("/inspect")) {
      // A package that declared immutable payload it did not carry (#1532): the
      // import card has to list it, and the copy it opens has to keep saying so.
      return route.fulfill({ json: { manifest: { source: { title: "恢复的研究" }, omissions: OMISSIONS.slice() },
        objectCount: 2, recordsBytes: 100, packageChecksum: "inspected-package" } });
    }
    if (method === "POST" && url.pathname.endsWith("/import")) {
      const projectId = url.pathname.split("/")[3]!;
      // The copy the importer would build: only the rows it classifies as immutable
      // losses make it degraded, so the list here is the classified subset, not the
      // manifest's.
      mock.state.sessions.push(Object.assign(makeSession({ id: `import-${projectId}`, projectId, title: "恢复的研究", messages }),
        { researchSnapshot: { role: "imported_snapshot", state: "ready", continuationAvailable: true,
          continuationDowngraded: true, missingImmutableEvidence: IMMUTABLE_OMISSIONS.slice() } }));
      return route.fulfill({ json: { importedSessionIds: [`import-${projectId}`] } });
    }
    if (url.pathname.endsWith(".sdresearch") || url.pathname.endsWith("/download")) {
      return route.fulfill({ body: "package bytes", contentType: "application/octet-stream" });
    }
    return route.fulfill({ status: 404, json: { error: "not part of this journey" } });
  });

  // The continuation runs on its own route, outside the package prefix.
  await page.route("**/research-continuations", async route => {
    const source = new URL(route.request().url()).pathname.split("/")[3]!;
    const record = mock.state.sessions.find(session => session.id === source)!;
    const id = `continued-${source}`;
    mock.state.sessions.push(Object.assign({ ...record, id, title: "可继续的研究" },
      { researchSnapshot: { role: "research_copy", state: "ready" } }));
    return route.fulfill({ json: { id: `op-${source}`, sourceSessionId: source, state: "ready", entrySessionId: id } });
  });

  await page.goto("/");
  await expect(page.locator(".task-head-title")).toHaveText("晶体结构分析");

  await test.step("1. Export and download the conversation", async () => {
    await revealAndClick(page, page.getByRole("button", { name: "会话菜单", exact: true }));
    await page.getByRole("menuitem", { name: "导出", exact: true }).hover();
    await page.getByRole("menuitem", { name: "导出会话" }).click();
    const dialog = page.getByRole("dialog", { name: "导出会话" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: /^完整导出/ }).click();
    const downloaded = page.waitForEvent("download");
    await dialog.getByRole("button", { name: "开始导出" }).click();
    const file = (await downloaded).suggestedFilename();
    expect(file).toBe("conversation.sdresearch");
    await expect(page.locator(".research-toast.is-success")).toContainText("证据包已保存");
  });

  await test.step("2. Import the downloaded package into this project", async () => {
    await page.getByRole("button", { name: "导入会话", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "导入会话" });
    await expect(dialog).toBeVisible();
    await dialog.locator(".research-import-select").selectOption("project-1");
    const chooser = page.waitForEvent("filechooser");
    await dialog.locator(".research-package-upload").click();
    await (await chooser).setFiles({ name: "conversation.sdresearch", mimeType: "application/octet-stream", buffer: Buffer.from("package bytes") });
    await expect(dialog.locator(".research-file-card")).toContainText("conversation.sdresearch");
    // The package declared payload it did not carry: the card names how many rows
    // there are and shows each one before anything is imported.
    await expect(dialog.locator(".research-import-omissions summary")).toContainText("未包含 3 项");
    await expectDeclaredManifest(dialog);
    await dialog.getByRole("button", { name: "导入", exact: true }).click();
    // The imported copy opens read-only, with the conversation it carried and the
    // declared losses still named. Only the two rows the importer classifies as
    // immutable losses degrade it, so the strip counts two while the card listed
    // three: the sentence is manifest text, not an immutable payload.
    await expect(page.locator(".task-head-title")).toHaveText("恢复的研究");
    await expect(page.locator(".research-package-notice").first()).toContainText("只读");
    await expectDeclaredLosses(page);
    await expect(page.locator(".conversation")).toContainText("下文结论");
  });

  await test.step("2b. Import the same package into a new project", async () => {
    await page.getByRole("button", { name: "导入会话", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "导入会话" });
    await expect(dialog).toBeVisible();
    // No project chosen: the default target, so the two copies land in two
    // projects and neither replaces the other.
    await expect(dialog.locator(".research-import-select")).toHaveValue("");
    const chooser = page.waitForEvent("filechooser");
    await dialog.locator(".research-package-upload").click();
    await (await chooser).setFiles({ name: "conversation.sdresearch", mimeType: "application/octet-stream", buffer: Buffer.from("package bytes") });
    await expect(dialog.locator(".research-file-card")).toContainText("conversation.sdresearch");
    await expectDeclaredManifest(dialog);
    await dialog.getByRole("button", { name: "导入", exact: true }).click();
    await expect(page.locator(".task-head-title")).toHaveText("恢复的研究");
    await expect(page.locator(".research-package-notice").first()).toContainText("只读");
    await expectDeclaredLosses(page);
    await expect(page.locator(".side-session-name", { hasText: "恢复的研究" })).toHaveCount(2);
  });

  await test.step("3. Both imported copies are still there after a reload", async () => {
    await page.reload();
    // Both copies, not merely one: a reload that listed only the default project's
    // copy would otherwise still pass.
    await expect(page.locator(".side-session-name", { hasText: "恢复的研究" })).toHaveCount(2);
    await page.locator(".side-session-name", { hasText: "恢复的研究" }).first().click();
    await expect(page.locator(".task-head-title")).toHaveText("恢复的研究");
    await expect(page.locator(".research-package-notice").first()).toContainText("只读");
    await expectDeclaredLosses(page);
    await expect(page.locator(".conversation")).toContainText("下文结论");
  });

  await test.step("4. Continue it, and the writable copy carries the conversation", async () => {
    await page.getByRole("button", { name: "继续聊天", exact: true }).click();
    await expect(page.locator(".task-head-title")).toHaveText("可继续的研究");
    await expect(page.locator("#composer-textarea")).toBeVisible();
    await expect(page.locator(".conversation")).toContainText("下文结论");
    await expect(page.locator(".research-package-notice")).toHaveCount(0);
  });

  await info.attach("journey-report", { body: "1. Exported and downloaded the conversation.\n2. Imported the downloaded package into a project; the card listed the two declared omissions, and the read-only copy showed its conversation with the degraded notice still naming them.\n2b. Imported it again with no target, so two copies sit in two projects.\n3. Reloaded: the copy, its content and the degraded notice were still there.\n4. Continued it: the writable copy carried the conversation and offered the composer.\n", contentType: "text/plain" });
});
