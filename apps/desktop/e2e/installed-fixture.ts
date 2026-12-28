// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * Installed ScienceDiscovery.exe + CDP Playwright fixture.
 *
 * Launches the real packaged desktop client in an isolated userData/dataDir
 * with `--remote-debugging-port`, lets the installer-packaged backend & Hyperbot
 * start naturally, and attaches Playwright via `chromium.connectOverCDP`.
 */
import { test as base, chromium, expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY, TOKEN_STORAGE_KEY } from "../src/state/storage.js";
import type { Language } from "../src/text.js";

export { expect };

type InstalledState = {
  browser: Browser;
  child: ChildProcess;
  cdpPort: number;
  dataDir: string;
  directory: string;
  model: Server;
  modelPort: number;
  page: Page;
  product: InstalledProduct;
  userData: string;
};

export type InstalledProduct = {
  origin: string;
  desktop: string;
  data: string;
  token: string;
  model: { id: string; baseUrl: string };
  calls: string[];
  api: (path: string, body?: unknown, method?: string, status?: number) => Promise<any>;
  restartApp: () => Promise<Page>;
  protocol: {
    hold: boolean;
    release: () => void;
    streamFailureStatus?: number;
    toolCalls: { name: string; arguments: Record<string, unknown> }[];
  };
};

function findInstalledExe(): string {
  const candidates = [
    process.env.SD_INSTALLED_EXE?.trim(),
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Programs", "ScienceDiscovery", "ScienceDiscovery.exe") : undefined,
  ].filter((item): item is string => Boolean(item));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`ScienceDiscovery.exe not found. Checked: ${candidates.join(", ")}. Set SD_INSTALLED_EXE.`);
}

async function reserveFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((done, reject) => server.close((err) => (err ? reject(err) : done())));
  return port;
}

async function waitForCdp(cdpPort: number, child: ChildProcess, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`ScienceDiscovery.exe exited early with code ${child.exitCode}`);
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return;
    } catch { /* retry */ }
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error(`Timed out waiting for ScienceDiscovery.exe CDP on port ${cdpPort}`);
}

function killIsolatedTree(userData: string, dataDir: string, pid?: number): void {
  if (process.platform === "win32") {
    try {
      const ps = `Get-CimInstance Win32_Process | Where-Object { ($_.CommandLine -like '*${userData.replace(/'/g, "''")}*') -or ($_.CommandLine -like '*${dataDir.replace(/'/g, "''")}*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
      execFileSync("powershell", ["-NoProfile", "-Command", ps], { stdio: "ignore", timeout: 10_000 });
    } catch { /* best effort */ }
    if (pid) {
      try { execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 5_000 }); } catch { /* ignore */ }
    }
  }
}

async function findMainPage(browser: Browser, timeoutMs = 120_000): Promise<{ context: BrowserContext; page: Page }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const context of browser.contexts()) {
      for (const page of context.pages()) {
        const url = page.url();
        if (url.startsWith("http://127.0.0.1:") || url.startsWith("http://localhost:") || url.endsWith("wizard.html")) {
          return { context, page };
        }
      }
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error("Could not find ScienceDiscovery main or wizard page over CDP");
}

async function completeWizardIfPresent(page: Page, timeoutMs = 120_000): Promise<void> {
  if (!page.url().endsWith("wizard.html")) return;
  const confirmBtn = page.locator("button.wizard-primary, button[type='submit'], button").filter({ hasText: /继续|下一步|完成|开始|Continue|Next/i }).first();
  await expect(confirmBtn).toBeVisible({ timeout: 30_000 });
  await confirmBtn.click();
  await expect.poll(() => page.url().startsWith("http://127.0.0.1:") || page.url().startsWith("http://localhost:"), { timeout: timeoutMs }).toBe(true);
}

async function readAuthToken(page: Page, dataDir: string): Promise<string> {
  const fromStorage = await page.evaluate((key) => window.localStorage.getItem(key), TOKEN_STORAGE_KEY).catch(() => null);
  if (fromStorage?.trim()) return fromStorage.trim();
  const tokenFile = join(dataDir, "secrets", "auth-token");
  if (existsSync(tokenFile)) {
    const raw = (await readFile(tokenFile, "utf8")).trim();
    if (raw) return raw;
  }
  throw new Error("Could not locate auth token from installed ScienceDiscovery client");
}

export const test = base.extend<{
  desktopLanguage: Language;
  page: Page;
  workspace: { id: string; sessionId: string };
}, {
  installedState: {
    browser: Browser;
    child: ChildProcess;
    cdpPort: number;
    dataDir: string;
    directory: string;
    model: Server;
    modelPort: number;
    page: Page;
    product: InstalledProduct;
    userData: string;
  };
}>({
  desktopLanguage: ["zh-CN", { option: true }],

  installedState: [async ({}, use) => {
    const exe = findInstalledExe();
    const directory = await mkdtemp(resolve(tmpdir(), "sd-installed-e2e-"));
    const userData = join(directory, "userData");
    const appData = join(directory, "AppData");
    const localAppData = join(directory, "LocalAppData");
    const dataDir = join(directory, "data");
    await Promise.all([
      mkdir(userData, { recursive: true }),
      mkdir(appData, { recursive: true }),
      mkdir(localAppData, { recursive: true }),
      mkdir(dataDir, { recursive: true }),
    ]);

    // Local OpenAI-compatible protocol fixture for deterministic model assertions inside the installed client.
    const calls: string[] = [];
    const pending = new Set<() => void>();
    const protocol: InstalledProduct["protocol"] = {
      hold: false,
      toolCalls: [],
      release: () => { protocol.hold = false; for (const done of pending) done(); pending.clear(); },
    };
    const modelServer = createServer(async (request, response) => {
      calls.push(`${request.method} ${request.url}`);
      let raw = "";
      for await (const chunk of request) raw += String(chunk);
      const body = raw ? JSON.parse(raw) : {};
      if (body.stream) {
        if (protocol.streamFailureStatus !== undefined && protocol.toolCalls.length === 0) {
          response.writeHead(protocol.streamFailureStatus, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { message: "Owned provider temporarily unavailable" } }));
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const tool = protocol.toolCalls.shift();
        if (tool) {
          response.write(`data: ${JSON.stringify({ id: "owned-tool-stream", object: "chat.completion.chunk", model: "installed-local", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: randomUUID(), type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] }, finish_reason: "tool_calls" }] })}\n\n`);
          response.end("data: [DONE]\n\n");
          return;
        }
        response.write(`data: ${JSON.stringify({ id: "owned-stream", object: "chat.completion.chunk", model: "installed-local", choices: [{ index: 0, delta: { role: "assistant", content: "Owned partial answer. " }, finish_reason: null }] })}\n\n`);
        if (protocol.hold) {
          await new Promise<void>((done) => { pending.add(done); response.once("close", () => { pending.delete(done); done(); }); });
        }
        if (!response.destroyed) {
          response.write(`data: ${JSON.stringify({ id: "owned-stream", object: "chat.completion.chunk", model: "installed-local", choices: [{ index: 0, delta: { content: "Owned final answer." }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } })}\n\n`);
          response.end("data: [DONE]\n\n");
        }
        return;
      }
      response.setHeader("content-type", "application/json");
      if (request.url?.endsWith("/models")) {
        response.end(JSON.stringify({ data: [{ id: "installed-local" }] }));
      } else {
        response.end(JSON.stringify({ id: "owned-completion", choices: [{ message: { role: "assistant", content: "Owned protocol fixture answer." }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } }));
      }
    });
    await new Promise<void>((done) => modelServer.listen(0, "127.0.0.1", done));
    const modelPort = (modelServer.address() as { port: number }).port;

    let cdpPort = await reserveFreePort();
    let child: ChildProcess | undefined;
    let browser: Browser | undefined;

    const launchInstalled = async (): Promise<{ child: ChildProcess; browser: Browser; page: Page }> => {
      cdpPort = await reserveFreePort();
      const spawned = spawn(exe, [`--remote-debugging-port=${cdpPort}`, `--user-data-dir=${userData}`], {
        env: {
          ...process.env,
          APPDATA: appData,
          LOCALAPPDATA: localAppData,
          SCIENCE_DISCOVERY_DATA_DIR: dataDir,
          HTTP_PROXY: "",
          HTTPS_PROXY: "",
          ALL_PROXY: "",
        },
        windowsHide: false,
        stdio: "ignore",
      });
      await waitForCdp(cdpPort, spawned, 90_000);
      const connected = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
      const found = await findMainPage(connected, 90_000);
      await completeWizardIfPresent(found.page, 120_000);
      await found.page.waitForSelector(".app-shell, .boot-page, main", { timeout: 90_000 });
      return { child: spawned, browser: connected, page: found.page };
    };

    try {
      const launched = await launchInstalled();
      child = launched.child;
      browser = launched.browser;
      let currentPage = launched.page;

      let desktop = new URL(currentPage.url()).origin;
      let token = await readAuthToken(currentPage, dataDir);

      const api: InstalledProduct["api"] = async (path, body, method = body === undefined ? "GET" : "POST", status) => {
        const res = await fetch(`${desktop}${path}`, {
          method,
          signal: AbortSignal.timeout(15_000),
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const text = await res.text();
        if (status !== undefined ? res.status !== status : !res.ok) {
          throw new Error(`${method} ${path}: ${res.status} ${text}`);
        }
        return text ? JSON.parse(text) : undefined;
      };

      // Register real LLM from env (E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN) if provided; otherwise fall back to local protocol fixture.
      const realBaseUrl = process.env.E2E_LLM_BASE_URL?.trim();
      const realModel = process.env.E2E_LLM_MODEL?.trim();
      const realToken = process.env.E2E_LLM_TOKEN?.trim();
      const usingRealLlm = Boolean(realBaseUrl && realModel && realToken);
      console.log(`[installed-fixture] desktop=${desktop}, usingRealLlm=${usingRealLlm}`);

      const profile = await api("/api/models", {
        apiToken: usingRealLlm ? realToken! : "installed-fixture-key",
        apiVariant: "openai",
        baseUrl: usingRealLlm ? realBaseUrl! : `http://127.0.0.1:${modelPort}/v1`,
        model: usingRealLlm ? realModel! : "installed-local",
        name: usingRealLlm ? `Real ${realModel}` : "Installed local model",
      });
      await api("/api/settings", { modelId: profile.id }, "PUT");
      console.log(`[installed-fixture] model registered & set default: ${profile.id}`);

      // Dismiss onboarding / login gate and first-run guide on the installed window.
      await currentPage.evaluate(([guideKey, localeKey]) => {
        window.localStorage.setItem(guideKey, "1");
        window.localStorage.setItem(localeKey, "zh-CN");
      }, [GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY] as const);
      await currentPage.reload();
      await currentPage.waitForSelector(".app-shell, .boot-page, .login-page, main", { timeout: 60_000 }).catch(() => {});
      const skipLoginBtn = currentPage.getByRole("button", { name: /暂不登录|Skip.*sign.*in/i });
      if (await skipLoginBtn.isVisible().catch(() => false)) {
        await skipLoginBtn.click();
      }
      await currentPage.waitForSelector(".app-shell, .boot-page", { timeout: 60_000 });
      console.log(`[installed-fixture] ready: app-shell=${await currentPage.locator(".app-shell").count()}, boot-page=${await currentPage.locator(".boot-page").count()}`);

      let state: InstalledState;
      const product: InstalledProduct = {
        origin: desktop,
        desktop,
        data: dataDir,
        token,
        model: { id: profile.id, baseUrl: `http://127.0.0.1:${modelPort}/v1` },
        calls,
        api,
        protocol,
        restartApp: async () => {
          await browser?.close().catch(() => {});
          killIsolatedTree(userData, dataDir, child?.pid);
          const next = await launchInstalled();
          child = next.child;
          browser = next.browser;
          currentPage = next.page;
          if (state) {
            state.child = next.child;
            state.browser = next.browser;
            state.page = next.page;
          }
          desktop = new URL(currentPage.url()).origin;
          token = await readAuthToken(currentPage, dataDir).catch(() => token);
          product.desktop = desktop;
          product.origin = desktop;
          product.token = token;
          return currentPage;
        },
      };

      state = { browser, child, cdpPort, dataDir, directory, model: modelServer, modelPort, page: currentPage, product, userData };
      await use(state);
    } finally {
      await browser?.close().catch(() => {});
      killIsolatedTree(userData, dataDir, child?.pid);
      protocol.release();
      modelServer.closeAllConnections();
      await new Promise<void>((done) => modelServer.close(() => done()));
      await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }, { scope: "worker", timeout: 300_000 }],

  page: async ({ installedState }, use) => {
    const page = installedState.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    page.setDefaultTimeout(30_000);
    await use(page);
  },

  workspace: async ({ installedState }, use) => {
    const product = installedState.product;
    const created = await product.api("/api/projects", { name: `Installed ${randomUUID().slice(0, 6)}` });
    const id = (created.project?.id ?? created.id) as string;
    const sessionId = created.firstSession.id as string;
    await use({ id, sessionId });
  },
});
