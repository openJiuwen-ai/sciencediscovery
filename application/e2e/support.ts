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

/**
 * Shared harness for driving the packaged ScienceDiscovery Electron client
 * (Windows NSIS install or macOS .app bundle) via Playwright's `_electron`.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { _electron as electron, errors, expect, type ElectronApplication, type Page, type TestInfo } from "@playwright/test";

import type { ModelProfile } from "../../packages/schema/src/index.ts";
import { healthUrlForPorts, portsForEpoch, uiUrlForPorts, type StackPorts } from "../src/ports.ts";
import { portAvailability, portOccupant } from "../../scripts/lib/stack-platform.mjs";

const here = dirname(fileURLToPath(import.meta.url));

export function createPackagedTestDirectory(prefix: string): string {
  const configuredRoot = process.platform === "win32" ? process.env.SD_E2E_TEMP_ROOT?.trim() : undefined;
  return mkdtempSync(join(configuredRoot || tmpdir(), prefix));
}

// Adjacent epochs can collide across services. parallelIndex stays stable
// when Playwright replaces a worker after a failure.
const windowsL5Epochs = [8, 16] as const;

function windowsL5PortEpoch(info: TestInfo): number {
  const epoch = windowsL5Epochs[info.parallelIndex];
  if (epoch === undefined) throw new Error("Windows packaged L5 supports at most two parallel workers");
  return epoch;
}

function installedBackend(executablePath: string): "hyperbot" | "jiuwenswarm" {
  const executableDir = dirname(executablePath);
  const resources = process.platform === "darwin" ? join(executableDir, "..", "Resources") : join(executableDir, "resources");
  const manifestPath = join(resources, "version.json");
  if (!existsSync(manifestPath)) return "jiuwenswarm";
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { agentBackend?: string };
  return manifest.agentBackend === "hyperbot" ? "hyperbot" : "jiuwenswarm";
}

/**
 * Packaged Electron's renderer does not receive status/headers from
 * Playwright's route.fulfill (the page sees status 0 / Request failed). Route
 * controlled fulfill replies through a per-page loopback HTTP responder so the
 * real renderer fetch path keeps its status, headers and body.
 */
function installPackagedRouteResponder(page: Page): void {
  const pending = new Map<string, { status: number; headers: Record<string, string>; body: Buffer }>();
  const server = createServer((request, response) => {
    const key = (request.url ?? "").replace(/^\/+/, "").split("?")[0] ?? "";
    const reply = pending.get(key);
    if (reply === undefined) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end("{}");
      return;
    }
    pending.delete(key);
    response.writeHead(reply.status, reply.headers);
    response.end(reply.body);
  });
  server.unref();
  let basePromise: Promise<string> | undefined;
  const ensureBase = (): Promise<string> => {
    if (basePromise !== undefined) return basePromise;
    basePromise = new Promise<string>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (address === null || typeof address === "string") {
          rejectListen(new Error("packaged route responder did not bind a TCP port"));
          return;
        }
        resolveListen(`http://127.0.0.1:${address.port}`);
      });
    });
    return basePromise;
  };
  page.on("close", () => {
    server.close(() => undefined);
  });
  const routeHandlers = new WeakMap<object, (...args: unknown[]) => unknown>();
  const mutable = page as unknown as {
    route: (url: unknown, handler: (route: any, request: any) => unknown, options?: unknown) => unknown;
    unroute: (...args: any[]) => unknown;
  };
  const originalRoute = mutable.route.bind(page as unknown as object);
  const originalUnroute = mutable.unroute.bind(page as unknown as object);
  mutable.route = (url, handler, options) => {
    const wrapped = async (route: any, request: any): Promise<unknown> => {
      const base = await ensureBase();
      const proxy = {
        request: () => route.request(),
        abort: (...args: any[]) => route.abort(...args),
        continue: (...args: any[]) => route.continue(...args),
        fallback: (...args: any[]) => route.fallback?.(...args),
        fetch: async (options: { headers?: Record<string, string>; method?: string; postData?: string; url?: string } = {}) => {
          const original = route.request();
          const headers: Record<string, string> = { ...(original.headers() as Record<string, string>), ...(options.headers ?? {}) };
          const target = options.url === undefined ? original.url() : new URL(String(options.url), original.url()).href;
          const response = await fetch(target, {
            method: options.method ?? original.method(),
            headers,
            ...(options.postData === undefined && original.postData() === null ? {} : { body: options.postData ?? original.postData() ?? undefined }),
          });
          const bytes = Buffer.from(await response.arrayBuffer());
          const text = bytes.toString("utf8");
          const responseHeaders: Record<string, string> = {};
          response.headers.forEach((value, key) => { responseHeaders[key] = value; });
          return {
            status: () => response.status,
            statusText: () => response.statusText,
            ok: () => response.ok,
            headers: () => responseHeaders,
            body: async () => bytes,
            text: async () => text,
            json: async () => JSON.parse(text) as unknown,
            dispose: async () => undefined,
          };
        },
        fulfill: async (fulfillOptions: {
          body?: string | Buffer;
          contentType?: string;
          headers?: Record<string, string>;
          json?: unknown;
          path?: string;
          status?: number;
        } = {}) => {
          const key = randomUUID();
          const headers: Record<string, string> = {
            "access-control-allow-origin": "*",
            "access-control-allow-headers": "*",
            "access-control-allow-methods": "*",
            "content-type": "application/json",
          };
          for (const [name, value] of Object.entries(fulfillOptions.headers ?? {})) {
            headers[name.toLowerCase()] = String(value);
          }
          if (fulfillOptions.contentType !== undefined) headers["content-type"] = String(fulfillOptions.contentType);
          let body: Buffer;
          if (fulfillOptions.body !== undefined) body = Buffer.isBuffer(fulfillOptions.body) ? fulfillOptions.body : Buffer.from(String(fulfillOptions.body));
          else if (fulfillOptions.json !== undefined) body = Buffer.from(JSON.stringify(fulfillOptions.json));
          else if (fulfillOptions.path !== undefined) body = readFileSync(String(fulfillOptions.path));
          else body = Buffer.alloc(0);
          pending.set(key, { status: Number(fulfillOptions.status ?? 200), headers, body });
          await route.continue({ url: `${base}/${key}` });
        },
      };
      return await handler(proxy, request);
    };
    routeHandlers.set(handler as object, wrapped);
    return originalRoute(url, wrapped, options);
  };
  mutable.unroute = (...args: any[]) => {
    if (args.length >= 2 && typeof args[1] === "function") {
      const wrapped = routeHandlers.get(args[1] as object);
      if (wrapped !== undefined) {
        const next = [...args];
        next[1] = wrapped;
        return originalUnroute(...next);
      }
    }
    return originalUnroute(...args);
  };
}

async function waitForStackPortsFree(ports: StackPorts, timeoutMs: number, phase: string): Promise<void> {
  const listeners = [
    ["adapter", ports.publicPort],
    ["runner", ports.runnerPort],
    ["control API", ports.legacyPort],
    ["memory graph", ports.memoryGraphPort],
    ["evolve", ports.evolvePort],
  ] as const;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const checks = await Promise.all(listeners.map(async ([name, port]) => ({
      name, port, ...await portAvailability("127.0.0.1", port),
    })));
    const blocked = checks.filter(check => !check.ok);
    if (blocked.length === 0) return;
    if (Date.now() >= deadline || blocked.some(check => check.code !== "EADDRINUSE")) {
      const details = blocked.map(({ name, port, code }) => {
        const owner = code === "EADDRINUSE" ? portOccupant(port) : null;
        return name + " 127.0.0.1:" + port + " (" + (owner ? code + ", " + owner : code) + ")";
      });
      throw new Error("Windows L5 epoch " + ports.epoch + " (" + phase + "): " + details.join("; "));
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 500));
  }
}

export interface PackagedClientHandle {
  app: ElectronApplication;
  window: Page;
  userDataDir: string;
  dataDir: string;
  apiOrigin: string;
  apiToken: string;
  close(): Promise<void>;
  cleanup(): void;
}

export function resolvePackagedExecutable(): string | null {
  const explicit = process.env.SD_E2E_ELECTRON_EXE?.trim();
  if (explicit) return existsSync(explicit) ? explicit : null;
  if (process.platform === "win32") {
    const candidates = [
      resolve("application/release/win-unpacked/ScienceDiscovery.exe"),
      join(process.env.LOCALAPPDATA ?? "", "Programs", "ScienceDiscovery", "ScienceDiscovery.exe"),
    ];
    return candidates.find((p) => p && existsSync(p)) ?? null;
  }
  if (process.platform === "darwin") {
    const candidates = [
      resolve("application/release/mac-arm64/ScienceDiscovery.app/Contents/MacOS/ScienceDiscovery"),
      resolve("application/release/mac/ScienceDiscovery.app/Contents/MacOS/ScienceDiscovery"),
      "/Applications/ScienceDiscovery.app/Contents/MacOS/ScienceDiscovery",
    ];
    return candidates.find((p) => existsSync(p)) ?? null;
  }
  return null;
}

export function skipBlocked(info: TestInfo, reason: string): never {
  info.annotations.push({ type: "BLOCKED", description: reason });
  info.skip(true, reason);
  throw new Error(reason);
}

/**
 * Seed wizard-state.json so cold-start smoke can either test the wizard itself
 * (`skipWizard: false`) or jump straight into embedded-backend startup (`skipWizard: true`).
 */
function seedWizardState(userDataDir: string, dataDir: string): void {
  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(userDataDir, "wizard-state.json"),
    JSON.stringify({ step: "done", dataDir, completedAt: new Date().toISOString() }, null, 2),
    "utf8",
  );
}

function readTokenFromDataDir(dataDir: string): string {
  const candidates = [
    join(dataDir, "secrets", "auth-token"),
    join(dataDir, "local-access-token"),
    join(dataDir, "api-token"),
    join(dataDir, "token"),
  ];
  for (const file of candidates) {
    if (existsSync(file)) {
      const value = readFileSync(file, "utf8").trim();
      if (value) return value;
    }
  }
  return process.env.SD_SHELL_TOKEN?.trim() ?? "";
}

async function waitForEmbeddedHealth(
  healthUrl: string,
  timeoutMs: number,
  fatalStartupError: () => string | null,
): Promise<{ status?: string; liveness?: string }> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "no response";
  while (Date.now() < deadline) {
    const fatal = fatalStartupError();
    if (fatal) throw new Error(`Electron reported a fatal startup error before backend health: ${fatal}`);
    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(3_000) });
      if (res.ok) {
        const body = (await res.json()) as { status?: string; liveness?: string };
        if (body.status === "ok" || body.liveness === "ok") return body;
        lastError = JSON.stringify(body);
      } else {
        lastError = `HTTP ${res.status}`;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((r) => setTimeout(r, 1_500));
  }
  throw new Error(`Embedded backend at ${healthUrl} did not become healthy within ${timeoutMs}ms: ${lastError}`);
}

export async function launchPackagedClient(options: {
  skipWizard?: boolean;
  portEpoch?: number;
  windowsL5?: TestInfo;
  startupTimeoutMs?: number;
  userDataDir?: string;
  dataDir?: string;
  windowSize?: { width: number; height: number };
} = {}): Promise<PackagedClientHandle> {
  const executablePath = resolvePackagedExecutable();
  if (!executablePath) {
    throw new Error("BLOCKED: packaged Electron executable not found (set SD_E2E_ELECTRON_EXE)");
  }

  const backend = installedBackend(executablePath);
  if (options.windowsL5 && backend !== "hyperbot") throw new Error("Windows packaged L5 requires a HyperBot installer");
  const portEpoch = options.windowsL5 ? windowsL5PortEpoch(options.windowsL5) : options.portEpoch ?? 5;
  const ports = portsForEpoch(portEpoch);
  const apiOrigin = uiUrlForPorts(ports);
  const healthEndpoint = healthUrlForPorts(ports, backend === "jiuwenswarm");
  if (process.platform === "win32") await waitForStackPortsFree(ports, options.windowsL5 ? 0 : 30_000, "before launch");

  const ownedRoot = options.userDataDir ? null : createPackagedTestDirectory("e2e-");
  const userDataDir = options.userDataDir ?? join(ownedRoot!, "userData");
  const dataDir = options.dataDir ?? join(ownedRoot!, "data");
  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  if (options.skipWizard) {
    seedWizardState(userDataDir, dataDir);
  }

  const startupTimeoutMs = options.startupTimeoutMs ?? 180_000;

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("ELECTRON_")) {
      env[key] = value;
    }
  }
  env.SD_SHELL_USER_DATA_DIR = userDataDir;
  env.SD_SHELL_PORT_EPOCH = String(portEpoch);
  env.SD_SHELL_STARTUP_TIMEOUT_MS = String(startupTimeoutMs);
  env.SCIENCE_AGENT_ACCOUNTS_URL = "";
  env.SCIENCE_AGENT_SKILL_HUB_URL = "";

  const slowMo = Number(process.env.SD_E2E_SLOW_MO || "0");
  const app = await electron.launch({
    executablePath,
    args: [`--user-data-dir=${userDataDir}`],
    env,
    timeout: 60_000,
    ...(Number.isFinite(slowMo) && slowMo > 0 ? { slowMo } : {}),
  });

  const diagnosticDir = options.windowsL5
    ? options.windowsL5.outputPath("electron")
    : resolve(process.env.CI_RESULTS_DIR || ".ci-results", "electron", "epoch-" + portEpoch);
  const output: string[] = [];
  const capture = (chunk: Buffer) => { output.push(chunk.toString()); };
  app.process().stdout?.on("data", capture);
  app.process().stderr?.on("data", capture);
  const saveDiagnostics = () => {
    try {
      mkdirSync(diagnosticDir, { recursive: true });
      writeFileSync(join(diagnosticDir, "process.log"), output.join(""));
      for (const file of [join(userDataDir, "shell.log"), join(userDataDir, "logs/shell.log"), join(dirname(executablePath), "logs/shell.log")]) {
        if (!existsSync(file)) continue;
        writeFileSync(join(diagnosticDir, "shell.log"), readFileSync(file));
        break;
      }
    } catch (error) { console.error("Could not save Electron diagnostics:", error); }
  };
  try {
    const window = await app.firstWindow({ timeout: 60_000 });
    installPackagedRouteResponder(window);
    if (options.windowSize) {
      await app.evaluate(({ BrowserWindow }, size) => {
        const mainWindow = BrowserWindow.getAllWindows()[0];
        if (!mainWindow) throw new Error("Packaged Electron main window was not created");
        if (mainWindow.isMaximized()) mainWindow.unmaximize();
        mainWindow.setMinimumSize(1_280, 800);
        mainWindow.setSize(size.width, size.height);
        mainWindow.center();
      }, options.windowSize);
      await window.waitForFunction(
        minWidth => window.innerWidth >= minWidth,
        Math.min(options.windowSize.width - 80, 1_280),
        { timeout: 30_000 },
      ).catch(async (error) => {
        const diagnostics = await app.evaluate(({ BrowserWindow, screen }) => {
          const current = BrowserWindow.getAllWindows()[0];
          const display = current ? screen.getDisplayMatching(current.getBounds()).workArea : null;
          return { bounds: current?.getBounds(), maximized: current?.isMaximized(), workArea: display };
        }).catch(() => null);
        const viewport = await window.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })).catch(() => null);
        throw new Error(`Packaged client viewport did not reach ${Math.min(options.windowSize!.width - 80, 1_280)}px; viewport=${JSON.stringify(viewport)} window=${JSON.stringify(diagnostics)}: ${String(error)}`);
      });
      const viewport = await window.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
      const windowMetrics = await app.evaluate(({ BrowserWindow, screen }) => {
        const current = BrowserWindow.getAllWindows()[0];
        return current ? { bounds: current.getBounds(), workArea: screen.getDisplayMatching(current.getBounds()).workArea } : null;
      });
      console.log(`Packaged client window metrics: ${JSON.stringify({ viewport, window: windowMetrics })}`);
    }
    const fatalStartupError = (): string | null => {
      const combined = output.join("");
      if (options.windowsL5) {
        const conflict = combined.match(/(?:Cannot bind the ports this stack needs:|error while attempting to bind on address)[^\r\n]*(?:\r?\n[^\r\n]* - [a-z-]+ 127\.0\.0\.1:\d+[^\r\n]*)*/iu);
        if (conflict) return conflict[0];
        if (app.process().exitCode !== null || app.process().signalCode !== null) {
          return "Electron exited during startup; see the per-test process.log";
        }
      }
      // A stack that exits before health (including an explicit dataDir
      // lock/busy refusal) is a fatal startup diagnostic on every packaged
      // launch path, not only the Windows L5 profile. Without this the harness
      // waits out the full startup timeout and reports a generic health timeout.
      const marker = combined.includes("backend stack exited early: ")
        ? "backend stack exited early: "
        : "startup flow failed: ";
      const at = combined.lastIndexOf(marker);
      if (at < 0) return null;
      const line = combined.slice(at + marker.length).split(/\r?\n/u, 1)[0]?.trim();
      return line || "startup flow failed (no detail in Electron output)";
    };
    if (options.skipWizard) {
      await waitForEmbeddedHealth(healthEndpoint, startupTimeoutMs, fatalStartupError);
    }

    const apiToken = readTokenFromDataDir(dataDir);
    if (options.skipWizard) {
      // Unauthenticated health returns 200 even when the bundled worker is unavailable.
      const readinessPath = backend === "hyperbot" ? "/api/health" : "/agent/skills";
      const agentDeadline = Date.now() + Math.min(startupTimeoutMs, 120_000);
      let agentReady = false;
      let lastError = "no response";
      while (Date.now() < agentDeadline) {
        const fatal = fatalStartupError();
        if (fatal) throw new Error("Electron reported a fatal startup error before agent readiness: " + fatal);
        try {
          const res = await fetch(apiOrigin + readinessPath, {
            headers: apiToken ? { authorization: "Bearer " + apiToken } : undefined,
            signal: AbortSignal.timeout(3_000),
          });
          if (res.ok && backend === "jiuwenswarm") {
            agentReady = true;
            break;
          }
          if (res.ok) {
            const health = await res.json() as { agentExecutor?: string; hyperbotConfigured?: boolean; status?: string };
            agentReady = health.agentExecutor === "hyperbot" && health.hyperbotConfigured === true
              && (!options.windowsL5 || health.status === "ok");
            if (agentReady) break;
            lastError = "executor=" + (health.agentExecutor ?? "unknown") + ", configured="
              + String(health.hyperbotConfigured === true) + ", health=" + (health.status ?? "unknown");
          } else {
            lastError = "HTTP " + res.status;
          }
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
        }
        await new Promise((r) => setTimeout(r, 1_500));
      }
      if ((options.windowsL5 || backend === "hyperbot") && !agentReady) {
        throw new Error("Embedded " + backend + " did not become ready at " + apiOrigin + readinessPath + ": " + lastError);
      }
    }

    // Isolate the fresh dataDir from any Windows host proxy mirrored into the
    // embedded stack so loopback stubs and the configured model endpoint are
    // reached directly by the first-run model probe.
    if (apiToken) {
      try {
        const proxyResponse = await fetch(apiOrigin + "/api/proxy/settings", {
          method: "PUT",
          headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
          body: JSON.stringify({ defaultPolicy: "none" }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!proxyResponse.ok) {
          console.log(`[packaged-client] proxy isolation returned HTTP ${proxyResponse.status}`);
        }
      } catch (error) {
        console.log(`[packaged-client] proxy isolation skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    let closed = false;
    return {
      app,
      window,
      userDataDir,
      dataDir,
      apiOrigin,
      apiToken,
      async close() {
        if (closed) return;
        closed = true;
        try {
          await closeOwnedElectron(app);
          if (process.platform === "win32") await waitForStackPortsFree(ports, 30_000, "after shutdown");
        } finally {
          saveDiagnostics();
        }
      },
      cleanup() {
        if (ownedRoot) {
          rmSync(ownedRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
        }
      },
    };
  } catch (error) {
    try {
      await closeOwnedElectron(app);
      if (process.platform === "win32") await waitForStackPortsFree(ports, 30_000, "after failed startup");
    } catch (cleanupError) {
      console.error("Electron startup cleanup:", cleanupError);
    } finally {
      saveDiagnostics();
    }
    throw error;
  }
}

async function closeOwnedElectron(app: ElectronApplication): Promise<void> {
  const child = app.process();
  const wait = (ms: number) => new Promise<boolean>(resolveWait => {
    if (child.exitCode !== null || child.signalCode !== null) return resolveWait(true);
    const done = () => { clearTimeout(timer); resolveWait(true); };
    const timer = setTimeout(() => { child.off("exit", done); resolveWait(false); }, ms);
    child.once("exit", done);
  });
  // Bound the evaluate call too: a stuck main process cannot acknowledge quit.
  const graceful = (async () => {
    await app.evaluate(({ BrowserWindow, app: electronApp }) => {
      for (const window of BrowserWindow.getAllWindows()) window.removeAllListeners("close");
      electronApp.quit();
    }).catch(() => undefined);
    await app.close().catch(() => undefined);
  })();
  await Promise.race([graceful, new Promise(resolveWait => {
    const timer = setTimeout(resolveWait, 15_000); timer.unref();
  })]);
  if (child.exitCode === null && child.signalCode === null) {
    if (process.platform === "win32" && child.pid) {
      // Only the Electron process launched by this handle, including its children.
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { timeout: 15_000, windowsHide: true });
    } else child.kill("SIGKILL");
  }
  if (!(await wait(10_000))) throw new Error("Owned Electron process did not exit after cleanup deadline");
}

/**
 * Stub Electron's native save dialog in the main process so E2E tests can
 * exercise `export-sink.ts` and `export-history.ts` without blocking on OS UI.
 */
export async function stubSaveDialog(
  app: ElectronApplication,
  targetFilePath: string,
): Promise<void> {
  await app.evaluate(async ({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, targetFilePath);
}

export type LocalOpenAiStubFailure = "none" | "http-500" | "http-503" | "abort";

export interface LocalOpenAiStub {
  baseUrl: string;
  model: string;
  apiToken: string;
  /** Hold streaming turn replies until `release()` is called. */
  setHold(held: boolean): void;
  /** Release every held streaming reply and stop holding new ones. */
  release(): void;
  streamRequestCount(): number;
  waitForStreamRequest(count?: number, timeoutMs?: number): Promise<void>;
  stop(): Promise<void>;
  /** Control the next chat-completion responses; "none" restores normal replies. */
  setFailure(mode: LocalOpenAiStubFailure): void;
  /** Number of completion requests rejected while a failure mode was active. */
  failureRequests(): number;
  /** Delay every normal chat-completion response by this many milliseconds. */
  setDelay(ms: number): void;
}

/**
 * Lightweight local OpenAI-compatible mock server that properly handles BOTH:
 * - non-streaming `POST /v1/chat/completions` (`stream: false` / omitted), used
 *   by the Desktop onboarding "测试并继续" (`POST /api/models/:id/test`) probe,
 * - streaming `POST /v1/chat/completions` (`stream: true`), used by packaged agent
 *   conversation turns, and
 * - `GET /v1/models` for model discovery.
 */
export async function startLocalOpenAiStub(options: {
  replyText?: string;
  model?: string;
  apiToken?: string;
  holdStream?: boolean;
  streamDelayMs?: number;
} = {}): Promise<LocalOpenAiStub> {
  const replyText = options.replyText ?? "PACKAGED_ELECTRON_SMOKE_OK";
  const model = options.model ?? "packaged-smoke-model";
  const apiToken = options.apiToken ?? "packaged-smoke-stub-token";
  let seq = 0;
  let failureMode: LocalOpenAiStubFailure = "none";
  let failureCount = 0;
  let responseDelayMs = 0;
  let streamRequests = 0;
  let holding = options.holdStream === true;
  const streamWaiters: Array<() => void> = [];
  const requestWaiters: Array<{ count: number; resolve: () => void }> = [];
  let gate: Array<() => void> = [];
  const notifyRequestWaiters = () => {
    for (let index = requestWaiters.length - 1; index >= 0; index -= 1) {
      if (streamRequests >= requestWaiters[index]!.count) {
        requestWaiters[index]!.resolve();
        requestWaiters.splice(index, 1);
      }
    }
  };
  const releaseGate = () => {
    const waiting = gate;
    gate = [];
    for (const resolveGate of waiting) resolveGate();
  };

  const server: Server = createServer((req, res) => {
    const url = req.url ?? "/";
    if (req.method === "GET" && url.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", async () => {
      let body: { stream?: boolean; model?: string } = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        body = {};
      }
      if (failureMode !== "none") {
        failureCount += 1;
        if (failureMode === "abort") {
          req.socket.destroy();
          return;
        }
        const status = failureMode === "http-500" ? 500 : 503;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({
          error: { message: `stub injected ${status}`, type: "server_error", code: `stub_${status}` },
        }));
        return;
      }
      if (responseDelayMs > 0) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, responseDelayMs));
      }
      if (res.destroyed) return;
      seq += 1;
      const id = `chatcmpl-packaged-smoke-${seq}`;
      const created = Math.floor(Date.now() / 1000);
      const activeModel = body.model || model;
      if (body.stream) {
        streamRequests += 1;
        notifyRequestWaiters();
        for (const waiter of streamWaiters.splice(0)) waiter();
        if (holding) {
          await new Promise<void>((resolveGate) => { gate.push(resolveGate); });
        }
        if (options.streamDelayMs && options.streamDelayMs > 0) {
          await new Promise((resolveDelay) => setTimeout(resolveDelay, options.streamDelayMs));
        }
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { "cache-control": "no-cache", "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            id,
            object: "chat.completion.chunk",
            created,
            model: activeModel,
            choices: [{ index: 0, delta: { role: "assistant", content: replyText }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id,
            object: "chat.completion.chunk",
            created,
            model: activeModel,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 },
          })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id,
          object: "chat.completion",
          created,
          model: activeModel,
          choices: [{ index: 0, message: { role: "assistant", content: replyText }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 },
        }),
      );
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    model,
    apiToken,
    setHold(held: boolean) {
      holding = held;
      if (!held) releaseGate();
    },
    release() {
      holding = false;
      releaseGate();
    },
    streamRequestCount: () => streamRequests,
    waitForStreamRequest(count = 1, timeoutMs = 30_000) {
      if (streamRequests >= count) return Promise.resolve();
      return new Promise<void>((resolveWait, rejectWait) => {
        const timer = setTimeout(() => {
          const at = requestWaiters.findIndex((entry) => entry.resolve === resolveWait);
          if (at >= 0) requestWaiters.splice(at, 1);
          rejectWait(new Error(`local model stub did not receive ${count} streaming request(s) within ${timeoutMs}ms`));
        }, timeoutMs);
        requestWaiters.push({
          count,
          resolve: () => { clearTimeout(timer); resolveWait(); },
        });
      });
    },
    stop: () =>
      new Promise<void>((resolveClose) => {
        releaseGate();
        server.close(() => resolveClose());
        server.closeAllConnections();
      }),
    setFailure: (mode: LocalOpenAiStubFailure) => { failureMode = mode; },
    failureRequests: () => failureCount,
    setDelay: (ms: number) => { responseDelayMs = Math.max(0, Math.floor(ms)); },
  };
}

export interface RealLlmCredentials {
  baseUrl: string;
  model: string;
  token: string;
}

const REAL_LLM_ENV_KEYS = [
  "CI_ALLOW_REAL",
  "E2E_REAL",
  "E2E_LLM_BASE_URL",
  "E2E_LLM_MODEL",
  "E2E_LLM_TOKEN",
  "E2E_LLM_API_VARIANT",
  "E2E_LLM_VARIANT",
] as const;

/**
 * Fill missing real-model variables from the repository root `.env`.
 *
 * Values already set in the process environment win, so CI secrets are never
 * shadowed. Credential values are only placed into `process.env`; nothing is
 * logged, returned or attached to a test report.
 */
export function loadRealLlmEnvFromDotEnv(env: NodeJS.ProcessEnv = process.env): void {
  const configured = env.SD_E2E_ENV_FILE?.trim();
  const candidates = [configured, resolve(here, "../../.env")].filter((value): value is string => Boolean(value));
  const file = candidates.find((candidate) => existsSync(candidate));
  if (!file) return;
  let contents: string;
  try {
    contents = readFileSync(file, "utf8");
  } catch {
    return;
  }
  const allowed = new Set<string>(REAL_LLM_ENV_KEYS);
  for (const rawLine of contents.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const assignment = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const separator = assignment.indexOf("=");
    if (separator <= 0) continue;
    const key = assignment.slice(0, separator).trim();
    if (!allowed.has(key) || env[key]?.trim()) continue;
    let value = assignment.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (value) env[key] = value;
  }
}

export function requireRealLlmCredentials(info: TestInfo): RealLlmCredentials {
  loadRealLlmEnvFromDotEnv();
  const missing: string[] = [];
  if (process.env.CI_ALLOW_REAL !== "1" && process.env.E2E_REAL !== "1") {
    missing.push("CI_ALLOW_REAL=1");
  }
  const baseUrl = process.env.E2E_LLM_BASE_URL?.trim() ?? "";
  const model = process.env.E2E_LLM_MODEL?.trim() ?? "";
  const token = process.env.E2E_LLM_TOKEN?.trim() ?? "";
  if (!baseUrl) missing.push("E2E_LLM_BASE_URL");
  if (!model) missing.push("E2E_LLM_MODEL");
  if (!token) missing.push("E2E_LLM_TOKEN");
  if (missing.length) {
    skipBlocked(info, `requires ${missing.join(", ")}`);
  }
  return { baseUrl, model, token };
}

/**
 * Complete the real first-run Desktop UI model configuration flow from scratch
 * (no POST /api/models shortcut):
 *   1. If the sign-in step ("账号登录") is shown, click "暂不登录，配置自定义模型".
 *   2. Fill 基础URL, API key, and model ID on "自定义模型配置".
 *   3. Click "测试并继续" and wait for "✓ 基础检查通过".
 *   4. Click "保存并进入工作台" and wait for ".app-shell" ("科研会话").
 */
export async function configureModelThroughFirstRunUi(
  win: Page,
  creds: RealLlmCredentials,
): Promise<void> {
  const skipSignIn = win.getByRole("button", { name: "暂不登录，配置自定义模型" });
  const customHeading = win.getByRole("heading", { name: "自定义模型配置" });
  const appShell = win.locator(".app-shell");

  // Wait until either the onboarding gate or app shell renders
  await Promise.race([
    skipSignIn.waitFor({ state: "visible", timeout: 30_000 }).catch(() => undefined),
    customHeading.waitFor({ state: "visible", timeout: 30_000 }).catch(() => undefined),
    appShell.waitFor({ state: "visible", timeout: 30_000 }).catch(() => undefined),
  ]);

  if (await skipSignIn.isVisible().catch(() => false)) {
    await skipSignIn.click();
  }

  await customHeading.waitFor({ state: "visible", timeout: 20_000 });
  await win.getByLabel("基础URL").fill(creds.baseUrl);
  await win.getByPlaceholder("请输入 API key").fill(creds.token);
  await win.getByPlaceholder("例如 deepseek-chat").fill(creds.model);

  // The shell can render before the inbox is initialized. A session-list
  // response from the renderer proves bootstrap reached the inbox, even if it is empty.
  const sessionList = win.waitForResponse(response =>
    response.request().method() === "GET"
      && /^\/api\/projects\/[^/]+\/sessions$/.test(new URL(response.url()).pathname),
  { timeout: 90_000 }).catch(() => undefined);

  let verdict: { ok?: boolean; category?: string; providerStatus?: number } = {};
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const probe = win.waitForResponse(response => {
      const path = new URL(response.url()).pathname;
      return response.request().method() === "POST"
        && (path === "/api/providers/test-connection" || /^\/api\/models\/[^/]+\/test$/u.test(path));
    }, { timeout: 90_000 });
    const [connection] = await Promise.all([probe, win.getByRole("button", { name: "测试并继续" }).click()]);
    expect(connection.ok(), `First-run model probe returned HTTP ${connection.status()}`).toBe(true);
    verdict = await connection.json() as { ok?: boolean; category?: string; providerStatus?: number };
    if (verdict.ok) break;
    const transient = (verdict.category === "provider_error" && [429, 502, 503, 504].includes(Number(verdict.providerStatus)))
      || verdict.category === "network" || verdict.category === "timeout";
    if (!transient || attempt === 5) break;
    await win.waitForTimeout(5_000);
  }
  expect(verdict.ok, `First-run model probe: ${verdict.category ?? "unknown"} (provider HTTP ${verdict.providerStatus ?? "n/a"})`)
    .toBe(true);

  // Wait for either the explicit "保存并进入工作台"/"进入工作台" confirmation button
  // (current source) or direct transition into ".app-shell" (earlier packaged builds).
  const finish = win.getByRole("button", { name: /保存并进入工作台|进入工作台|开始使用/u }).first();
  await Promise.race([
    finish.waitFor({ state: "visible", timeout: 60_000 }).catch(() => undefined),
    appShell.waitFor({ state: "visible", timeout: 60_000 }).catch(() => undefined),
  ]);
  if (await finish.isVisible().catch(() => false)) {
    await finish.click();
  }

  await appShell.waitFor({ state: "visible", timeout: 30_000 });
  await win.getByText("科研会话", { exact: true }).waitFor({ state: "visible", timeout: 20_000 });
  const sessions = await sessionList;
  expect(sessions, "Desktop bootstrap must request the session list").toBeDefined();
  expect(sessions!.ok(), `Desktop session list returned HTTP ${sessions!.status()}`).toBe(true);
}

export async function openNewSessionThroughUi(win: Page): Promise<void> {
  await win.getByRole("button", { name: "新建会话", exact: true }).click();
  await expect(win.locator("main[data-session-id]"), "New Session must open in Desktop")
    .toHaveAttribute("data-session-id", /.+/, { timeout: 20_000 });
}

/** Read the profile created by first-run setup without changing the model catalog. */
export async function readConfiguredModelProfileId(client: PackagedClientHandle, apiModel: string): Promise<string> {
  const response = await client.window.request.get(`${client.apiOrigin}/api/models`, {
    headers: { authorization: `Bearer ${client.apiToken}` },
    timeout: 15_000,
  });
  try {
    expect(response.ok(), `GET /api/models returned HTTP ${response.status()}`).toBe(true);
    const profiles = await response.json() as ModelProfile[];
    const matches = profiles.filter(profile => profile.model === apiModel);
    expect(matches.length, `Expected one profile for API model ${apiModel}`).toBe(1);
    const id = matches[0]?.id;
    if (!id) throw new Error(`Configured profile for ${apiModel} has no ID`);
    return id;
  } finally {
    await response.dispose();
  }
}

/** Set and verify the configured model profile thinking mode and effort through Settings UI. */
export async function configureModelThinkingThroughSettingsUi(
  win: Page,
  modelId: string,
  effort: "low",
): Promise<void> {
  const settingsButton = win.getByRole("button", { name: "设置", exact: true });
  await settingsButton.click();
  const settings = win.getByRole("dialog", { name: "设置" });
  await settings.waitFor({ state: "visible", timeout: 20_000 });
  await settings.getByTitle("模型档案与服务商凭据").click();

  const rows = settings.locator(".model-row");
  let targetRow = rows.first();
  let matched = false;
  for (let i = 0; i < await rows.count(); i += 1) {
    const row = rows.nth(i);
    if ((await row.locator(".model-row-name").textContent())?.trim() === modelId) {
      targetRow = row;
      matched = true;
      break;
    }
  }
  expect(matched, `Configured model profile ${modelId} must be present in model settings`).toBeTruthy();
  await targetRow.locator(".model-row-main").click();

  // #2691 replaced the mode and effort selects with one slider whose effort
  // stops write thinkingMode "enabled" together with the provider's own effort
  // string. The stop buttons carry the untranslated effort as their name.
  const slider = targetRow.getByRole("slider", { name: "思考强度", exact: true });
  await expect(slider).toBeVisible({ timeout: 10_000 });
  const stop = targetRow.getByRole("button", { name: effort, exact: true });
  await expect(stop, `Model profile ${modelId} must support thinking effort ${effort}`).toBeVisible();
  if (await stop.getAttribute("aria-pressed") !== "true") await stop.click();
  // The row disables its controls while the PUT is in flight and clears the
  // draft on failure, so the settled state must still show the chosen stop.
  await expect(stop).toBeEnabled({ timeout: 20_000 });
  await expect(stop).toHaveAttribute("aria-pressed", "true", { timeout: 20_000 });
  await expect(slider).toHaveAttribute("aria-valuetext", effort);
  await expect(slider).toBeEnabled({ timeout: 20_000 });

  await win.keyboard.press("Escape");
  await expect(settings).toBeHidden({ timeout: 10_000 });
}

/** Select the client UI's explicit full-access approval mode when it is not already active. */
export async function ensureFullAccessPermission(win: Page): Promise<void> {
  const permissionButton = win.locator(".composer-permission");
  await permissionButton.waitFor({ state: "visible", timeout: 20_000 });
  const fullAccess = /^(完全访问|full access)$/iu;
  const fullAccessOption = win.locator(".composer-dropdown.is-permission").getByRole("button", { name: fullAccess });
  const label = () => permissionButton.getAttribute("aria-label", { timeout: 2_000 });

  await expect.poll(async () => {
    try {
      if (fullAccess.test((await label()) ?? "")) return true;
      if (await permissionButton.getAttribute("aria-expanded", { timeout: 2_000 }) !== "true") {
        await permissionButton.click({ timeout: 2_000 });
      }
      await fullAccessOption.click({ timeout: 2_000 });
      return fullAccess.test((await label()) ?? "");
    } catch (error) {
      if (!(error instanceof errors.TimeoutError)) throw error;
      return false;
    }
  }, {
    message: "The Electron composer must show Full access as its active permission mode",
    timeout: 20_000,
    intervals: [250, 500, 1_000],
  }).toBe(true);
}

/**
 * Ensure the specified model profile is selected in the Desktop composer's
 * model picker inside the live Electron window.
 */
export async function ensureModelSelectedInWindow(win: Page, modelProfileId: string): Promise<void> {
  const modelPicker = win.getByRole("button", { name: "选择模型", exact: true });
  await modelPicker.waitFor({ state: "visible", timeout: 20_000 });
  const menu = win.locator(".composer-dropdown.is-models");
  const option = menu.locator(`.model-option[data-model-id=${JSON.stringify(modelProfileId)}]`);
  await expect.poll(async () => {
    if (await option.isVisible().catch(() => false)) return true;
    if (await menu.isVisible().catch(() => false)) {
      await win.locator("body").click({ position: { x: 4, y: 4 } }).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    await modelPicker.click().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 500));
    return option.isVisible().catch(() => false);
  }, {
    message: "The configured model profile must be available in the composer",
    timeout: 20_000,
    intervals: [250, 500, 1_000],
  }).toBe(true);
  if (await option.getAttribute("aria-current") === "true") {
    await win.locator("body").click({ position: { x: 4, y: 4 } });
  } else {
    await option.click();
  }
  await expect(menu).toBeHidden({ timeout: 10_000 });
  await expect(modelPicker).toHaveAttribute("data-model-id", modelProfileId, { timeout: 10_000 });
}
