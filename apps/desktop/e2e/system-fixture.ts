// Real product API/Store and Desktop. Only the model protocol is a local fixture.
import { prepareHyperbotRuntime } from "../../../test/helpers/hyperbot-runtime.mjs";
import { replyWithDiscovery } from "../../../test/helpers/tool-discovery.mjs";
import { test as base, expect, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm, mkdir, writeFile, appendFile } from "node:fs/promises";
import { homedir, tmpdir, platform } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { verifySwarmRuntime } from "../../../test/support/tagged/swarm.mjs";
import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY, TOKEN_STORAGE_KEY } from "../src/state/storage.js";
import type { Language } from "../src/text.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const evidenceDir = process.env.ROUND2_EVIDENCE_DIR || resolve(tmpdir(), "sd-round2-client-electron");
export type Product = {
  origin: string; desktop: string; data: string; token: string; pid: number; model: { id: string; baseUrl: string }; calls: string[];
  api: (path: string, body?: unknown, method?: string, status?: number) => Promise<any>;
  restartApi: () => Promise<void>;
  migrateOfflineStore: (operation: string) => Promise<void>;
  runner?: { origin: string; token: string; pid: number; secondaryOrigin?: string; releaseSetup: () => Promise<void> };
  protocol: {
    hold: boolean;
    release: () => void;
    streamFailureStatus?: number;
    toolCalls: { name: string; arguments: Record<string, unknown> }[];
    toolResults: string[];
  };
};
async function listen(server: Server) {
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return (server.address() as { port: number }).port;
}
async function reservePort() {
  const server = createServer();
  const port = await listen(server);
  let released: Promise<void> | undefined;
  return { port, release: () => released ??= new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done())) };
}
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([new Promise(done => child.once("exit", done)), new Promise(done => setTimeout(done, 5000))]);
  if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await new Promise(done => child.once("exit", done)); }
}
async function ready(url: string, child: ChildProcess, headers: Record<string, string> = {}) {
  const end = Date.now() + 180_000;
  while (Date.now() < end) {
    if (child.exitCode !== null) throw new Error(`Owned product exited: ${child.exitCode}`);
    try { if ((await fetch(url, { signal: AbortSignal.timeout(1500), headers })).ok) return; } catch {}
    await new Promise(done => setTimeout(done, 150));
  }
  throw new Error(`Owned product readiness timed out: ${url}`);
}
export const test = base.extend<{
  desktopLanguage: Language;
  workspace: { id: string; sessionId: string };
  openSettings: (group: string) => Promise<ReturnType<Page["getByRole"]>>;
  recordExecution: void;
}, { product: Product; productEnvironment: Record<string, string> }>({
  desktopLanguage: ["en", { option: true }],
  productEnvironment: [{}, { scope: "worker", option: true }],
  recordExecution: [async ({}, use, info) => {
    await use();
    await mkdir(evidenceDir, { recursive: true });
    await appendFile(resolve(evidenceDir, "executions.jsonl"), JSON.stringify({ title: info.title, cases: info.annotations.filter(x => x.type === "case").map(x => x.description), file: info.file, line: info.line, status: info.status, actual_os: platform(), duration_ms: info.duration, error: info.error?.message }) + "\n");
  }, { auto: true }],
  product: [async ({ productEnvironment }, use) => {
    const executor = productEnvironment.SCIENCE_AGENT_EXECUTOR ?? process.env.ROUND2_SYSTEM_EXECUTOR ?? "hyperbot";
    if (executor !== "jiuwenswarm" && executor !== "hyperbot") throw new Error(`Unsupported Desktop ST executor: ${executor}`);
    // Adapter contract specs provide their own HTTP boundary fixture explicitly.
    if (executor === "jiuwenswarm" && !productEnvironment.SCIENCE_AGENT_ADAPTER_URL) {
      await verifySwarmRuntime({ ...process.env, ...productEnvironment, SCIENCE_AGENT_EXECUTOR: executor });
    }
    const directory = await mkdtemp(resolve(tmpdir(), "sd-round2-desktop-"));
    const data = resolve(directory, "data"), token = randomUUID(), calls: string[] = [], logs: string[] = [];
    const effectiveWebSearchUrl = productEnvironment.ROUND2_WEB_SEARCH_URL ?? process.env.ROUND2_WEB_SEARCH_URL;
    const effectiveWebSearch =
      (productEnvironment.SCIENCE_E2E_HYPERBOT_WEB_SEARCH ?? process.env.SCIENCE_E2E_HYPERBOT_WEB_SEARCH) === "1"
      && Boolean(effectiveWebSearchUrl);
    let hyperbotRuntime: Awaited<ReturnType<typeof prepareHyperbotRuntime>> | undefined;
    let hyperbotSidecar: Awaited<ReturnType<Awaited<ReturnType<typeof prepareHyperbotRuntime>>["start"]>> | undefined;
    if (executor === "hyperbot" && !productEnvironment.SCIENCE_AGENT_HYPERBOT_URL) {
      hyperbotRuntime = await prepareHyperbotRuntime(resolve(directory, "hyperbot"), {
        tools: true,
        webSearch: effectiveWebSearch,
        dynamicPort: true,
        dataDir: data,
      });
    }
    const pending = new Set<() => void>();
    const protocol: Product["protocol"] = { hold: false, toolCalls: [], toolResults: [], release: () => { protocol.hold = false; for (const done of pending) done(); pending.clear(); } };
    const model = createServer(async (request, response) => {
      calls.push(`${request.method} ${request.url}`);
      let raw = ""; for await (const chunk of request) raw += String(chunk);
      const body = raw ? JSON.parse(raw) : {};
      if (Array.isArray(body.messages)) {
        for (const message of body.messages) {
          if (message?.role === "tool" && typeof message.content === "string") protocol.toolResults.push(message.content);
        }
      }
      if (body.stream) {
        if (protocol.streamFailureStatus !== undefined && protocol.toolCalls.length === 0) {
          response.writeHead(protocol.streamFailureStatus, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { message: "Owned provider temporarily unavailable" } }));
          return;
        }
        const planned = protocol.toolCalls[0];
        if (planned && replyWithDiscovery(body, [planned.name], response)) return;
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const tool = protocol.toolCalls.shift();
        if (tool) {
          response.write(`data: ${JSON.stringify({ id: "owned-tool-stream", object: "chat.completion.chunk", model: "round2-local", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: randomUUID(), type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] }, finish_reason: "tool_calls" }] })}\n\n`);
          response.end("data: [DONE]\n\n"); return;
        }
        response.write(`data: ${JSON.stringify({ id: "owned-stream", object: "chat.completion.chunk", model: "round2-local", choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "Owned reasoning before the answer. ", content: "Owned partial answer. " }, finish_reason: null }] })}\n\n`);
        if (protocol.hold) await new Promise<void>(done => { pending.add(done); response.once("close", () => { pending.delete(done); done(); }); });
        if (!response.destroyed) {
          response.write(`data: ${JSON.stringify({ id: "owned-stream", object: "chat.completion.chunk", model: "round2-local", choices: [{ index: 0, delta: { content: "Owned final answer." }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } })}\n\n`);
          response.end("data: [DONE]\n\n");
        }
        return;
      }
      response.setHeader("content-type", "application/json");
      if (request.url?.endsWith("/models")) response.end(JSON.stringify({ data: [{ id: "round2-local" }, { id: "round2-other" }, { id: "round2-taken" }] }));
      else response.end(JSON.stringify({ id: "owned-completion", choices: [{ message: { role: "assistant", content: "Owned protocol fixture answer." }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } }));
    });
    const modelPort = await listen(model);
    // Keep each selected port bound until its owner launches. Closing a probe
    // immediately can hand the same port to both API and Vite; the collision
    // then appears only when offline Store migration restarts the API.
    const apiSlot = await reservePort(), uiSlot = await reservePort();
    const runnerSlot = productEnvironment.ROUND2_REAL_RUNNER === "1" ? await reservePort() : undefined;
    const apiPort = apiSlot.port, uiPort = uiSlot.port, runnerPort = runnerSlot?.port;
    const runnerOrigin = runnerPort ? `http://127.0.0.1:${runnerPort}` : undefined, runnerToken = randomUUID();
    const setupRelease = resolve(directory, "release-scientific-setup");
    const secondarySlot = productEnvironment.ROUND2_REAL_SCIENCE === "1" ? await reservePort() : undefined;
    const secondaryPort = secondarySlot?.port;
    const origin = `http://127.0.0.1:${apiPort}`, desktop = `http://127.0.0.1:${uiPort}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...(hyperbotRuntime?.env ?? {}), ...productEnvironment, SCIENCE_AGENT_HOST: "127.0.0.1", SCIENCE_AGENT_PORT: String(apiPort), SCIENCE_AGENT_AUTH_TOKEN: token,
      SCIENCE_AGENT_DATA_DIR: data, SCIENCE_DISCOVERY_DATA_DIR: data, SCIENCE_AGENT_SAMPLE_SESSION: "0",
      SCIENCE_AGENT_EXECUTOR: executor,
      SCIENCE_AGENT_ACCOUNTS_URL: productEnvironment.ROUND2_ACCOUNTS_URL ?? "http://127.0.0.1:1",
      SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE: "0", SCIENCE_AGENT_MEMORY_GRAPH_URL: "http://127.0.0.1:1", SCIENCE_AGENT_RUNNER_URL: runnerOrigin ?? "http://127.0.0.1:1", SCIENCE_AGENT_RUNNER_TOKEN: runnerToken,
      HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "", http_proxy: "", https_proxy: "", all_proxy: "" };
    const start = (args: string[], cwd = root, extra = {}) => {
      const child = spawn(process.execPath, args, { cwd, env: { ...env, ...extra }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      for (const stream of [child.stdout, child.stderr]) stream?.on("data", value => logs.push(String(value).replaceAll(token, "[owned-token]").replaceAll(runnerToken, "[owned-runner-token]")));
      return child;
    };
    const backendRoot = process.env.ROUND2_API_ROOT ? resolve(process.env.ROUND2_API_ROOT) : root;
    const launchApi = () => start([resolve(backendRoot, "services/api/dist/server.js")], backendRoot);
    let apiChild: ChildProcess | undefined;
    let uiChild: ChildProcess | undefined, runnerChild: ChildProcess | undefined;
    try {
      if (runnerOrigin && runnerPort) {
        await mkdir(data, { recursive: true });
        const bootstrap = resolve(directory, "owned-runner.mjs");
        const science = productEnvironment.ROUND2_REAL_SCIENCE === "1";
        const provisioner = resolve(directory, "owned-micromamba-barrier.sh");
        const micromamba = productEnvironment.ROUND2_MICROMAMBA ?? process.env.ROUND2_MICROMAMBA ?? resolve(homedir(), ".cache", "sd-st-micromamba");
        if (science) await writeFile(provisioner, `#!/bin/sh\ncase " $* " in *" create "*) while ! test -f "$SD_TEST_SETUP_RELEASE"; do sleep 0.1; done;; esac\nexec "$ROUND2_MICROMAMBA" "$@"\n`, { mode: 0o700 });
        const config = {
          authToken: runnerToken, dataDir: data, host: "127.0.0.1", port: runnerPort, sandboxProvider: "bubblewrap", bwrapPath: "/usr/bin/bwrap",
          scientificEnvsEnabled: science,
          ...(science ? {
            scientificAllowedChannels: ["conda-forge"], provisionerPath: provisioner,
            scientificPackageCacheDir: process.env.ROUND2_CONDA_CACHE || undefined,
          } : {}),
          execTimeoutMs: 0, maxOutputBytes: 1_000_000, maxWorkspaceBytes: 100_000_000, npuBrokerEnabled: false,
        };
        const secondary = secondaryPort ? `const secondary = await startRunnerServer(${JSON.stringify({ ...config, dataDir: resolve(directory, "second-runner"), port: secondaryPort, scientificEnvsEnabled: false })});\n` : "";
        await writeFile(bootstrap, `import { startRunnerServer } from ${JSON.stringify(pathToFileURL(resolve(root, "services/runner/dist/server.js")).href)};\nconst server = await startRunnerServer(${JSON.stringify(config)});\n${secondary}for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => { ${secondaryPort ? "secondary.closeAllConnections(); secondary.close();" : ""} server.closeAllConnections(); server.close(() => process.exit(0)); });\n`);
        await runnerSlot?.release(); await secondarySlot?.release();
        runnerChild = start([bootstrap], root, {
          ROUND2_MICROMAMBA: micromamba, SD_TEST_SETUP_RELEASE: setupRelease,
        });
        await ready(`${runnerOrigin}/health`, runnerChild, { authorization: `Bearer ${runnerToken}` });
        expect(await (await fetch(`${runnerOrigin}/health`, { headers: { authorization: `Bearer ${runnerToken}` } })).json()).toMatchObject({ sandbox: "bubblewrap" });
      }
      await apiSlot.release();
      if (hyperbotRuntime) {
        hyperbotSidecar = await hyperbotRuntime.start(origin, {
          url: `http://127.0.0.1:${modelPort}/v1`,
          token: "owned-fixture-key",
          model: "round2-local",
          ...(effectiveWebSearch && effectiveWebSearchUrl ? { webSearchUrl: effectiveWebSearchUrl } : {}),
        });
        Object.assign(env, hyperbotRuntime.env);
      }
      apiChild = launchApi();
      await ready(`${origin}/health`, apiChild);
      const api: Product["api"] = async (path, body, method = body === undefined ? "GET" : "POST", status) => {
        const response = await fetch(origin + path, { method, signal: AbortSignal.timeout(15_000), headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        const text = await response.text();
        if (status !== undefined ? response.status !== status : !response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
        return text ? JSON.parse(text) : undefined;
      };
      const health = await api("/api/health");
      expect(health.agentExecutor).toBe(executor);
      if (executor === "hyperbot") expect(health.hyperbotConfigured).toBe(true);
      const profile = await api("/api/models", { name: "Round2 local model", model: "round2-local", apiToken: "owned-fixture-key", apiVariant: "openai", baseUrl: `http://127.0.0.1:${modelPort}/v1` });
      await api("/api/settings", { modelId: profile.id }, "PUT");
      await uiSlot.release();
      uiChild = start([resolve(root, "apps/desktop/node_modules/vite/bin/vite.js"), "--host", "127.0.0.1", "--port", String(uiPort), "--strictPort"], resolve(root, "apps/desktop"), { SCIENCE_AGENT_API_URL: origin, VITE_ACCOUNTS_API: productEnvironment.ROUND2_ACCOUNTS_URL ?? `${origin}/owned-accounts`, E2E_DESKTOP_VITE_CACHE_DIR: resolve(directory, "vite-cache") });
      await ready(desktop, uiChild);
      const product: Product = { origin, desktop, data, token, pid: apiChild.pid!, model: profile, calls, api, protocol,
        ...(runnerOrigin && runnerChild ? { runner: { origin: runnerOrigin, token: runnerToken, pid: runnerChild.pid!, ...(secondaryPort ? { secondaryOrigin: `http://127.0.0.1:${secondaryPort}` } : {}), releaseSetup: async () => { await writeFile(setupRelease, "release owned actual micromamba"); } } } : {}),
        restartApi: async () => { await stop(apiChild!); apiChild = launchApi(); product.pid = apiChild.pid!; await ready(`${origin}/health`, apiChild); },
        migrateOfflineStore: async operation => {
          await stop(apiChild!);
          try {
            const source = `import { SessionStore } from ${JSON.stringify(pathToFileURL(resolve(backendRoot, "services/api/dist/store.js")).href)};\nconst store = new SessionStore(${JSON.stringify(data)}); await store.load();\ntry { ${operation}\n } finally { await store.whenWritesSettle(); store.close(); }\n`;
            const migration = resolve(directory, `owned-store-migration-${randomUUID()}.mjs`); await writeFile(migration, source);
            const child = start([migration], backendRoot);
            const code = await new Promise<number | null>((done, reject) => { child.once("error", reject); child.once("exit", done); });
            expect(code, "Owned offline migration through the actual production SessionStore").toBe(0);
          } finally { apiChild = launchApi(); product.pid = apiChild.pid!; await ready(`${origin}/health`, apiChild); }
        } };
      await use(product);
    } finally {
      await Promise.all([apiSlot, uiSlot, runnerSlot, secondarySlot].map(slot => slot?.release()));
      await writeFile(setupRelease, "release on fixture cleanup").catch(() => {});
      if (uiChild) await stop(uiChild); if (apiChild) await stop(apiChild); if (runnerChild) await stop(runnerChild);
      await hyperbotSidecar?.close();
      protocol.release(); model.closeAllConnections(); await new Promise<void>(done => model.close(() => done()));
      await mkdir(evidenceDir, { recursive: true });
      await writeFile(resolve(evidenceDir, `product-${process.pid}.log`), logs.join(""));
      await rm(directory, { recursive: true, force: true });
    }
  }, { scope: "worker", timeout: 360_000 }],
  workspace: async ({ product, page, desktopLanguage }, use, testInfo) => {
    const created = await product.api("/api/projects", { name: `Round2 ${randomUUID()}` });
    const id = created.project?.id ?? created.id, sessionId = created.firstSession.id;
    // This fixture represents an existing conversation. A renamed but empty
    // session still renders the welcome page (no task header/workspace button).
    // Seed durable history through the production Store while the API is down;
    // do not invent a model run or pollute the run/usage assertions below.
    await product.migrateOfflineStore(`await store.appendMessage(${JSON.stringify(sessionId)}, "assistant", "Owned existing conversation history.");`);
    expect((await product.api(`/api/sessions/${sessionId}`)).messages).toMatchObject([
      { role: "assistant", content: "Owned existing conversation history." },
    ]);
    await page.context().route("**/*", route => [product.origin, product.desktop].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
    await page.addInitScript(entries => {
      for (const [key, value] of entries) localStorage.setItem(key, value);
    }, [
      [TOKEN_STORAGE_KEY, product.token],
      [GUIDE_STORAGE_KEY, "1"],
      [LOCALE_STORAGE_KEY, desktopLanguage],
    ] as const);
    await page.goto(product.desktop); await expect(page.locator(".app-shell")).toBeVisible();
    await use({ id, sessionId });
    const failed = testInfo.status !== testInfo.expectedStatus;
    const attach = (name: string, value: unknown) => testInfo.attach(name, {
      body: JSON.stringify(value, null, 2), contentType: "application/json",
    });
    try {
      if (!(await product.api("/api/projects")).some((entry: any) => entry.id === id)) return;
      const projectPath = `/api/projects/${id}`;
      if (failed) {
        product.protocol.release();
        const sessions: Array<{ id: string }> = await product.api(`${projectPath}/sessions?state=all`);
        type Run = { id: string; status: string };
        const active = (run: Run) => ["queued", "running", "blocked"].includes(run.status);
        for (const session of sessions) {
          const path = `/api/sessions/${session.id}/runs`;
          const read = (): Promise<Run[]> => product.api(path);
          const runs = await read();
          const stages = await Promise.all(runs.map(async ({ id, status }) => {
            const events: Array<{ event: { type: string } }> = await product.api(`${path}/${id}/events?after=0`).catch(() => []);
            return { id, status, lastEventTypes: events.slice(-12).map(record => record.event.type) };
          }));
          await attach(`run-stages-${session.id}`, stages);
          // Cancel queued turns first so cancelling the current turn cannot
          // hand off the slot to a turn the teardown is about to cancel.
          for (const run of [...runs].reverse().filter(active)) {
            await product.api(`${path}/${run.id}/cancel`, {}, "POST");
          }
          await expect.poll(async () => (await read()).filter(active).map(run => run.id),
            { message: "all owned runs stop before project cleanup" }).toEqual([]);
        }
      }
      await product.api(projectPath, { confirmationId: id }, "DELETE");
    } catch (error) {
      if (!failed) throw error;
      // Preserve the test's original failure and retain cleanup diagnostics.
      await attach("workspace-cleanup-error", String(error));
    }
  },
  openSettings: async ({ page, workspace }, use) => {
    await use(async group => {
      // Capability management lives in the primary rail, outside Settings.
      const capability = ["Skills", "MCP servers", "Specialists"].includes(group);
      const rail = page.getByRole("navigation", { name: "ScienceDiscovery", exact: true });
      const entry = rail.getByRole("button", { name: capability ? group === "MCP servers" ? "MCP" : group : "Settings", exact: true });
      await entry.click();
      const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
      if (capability) await expect(entry).toHaveAttribute("aria-current", "page");
      else await dialog.getByRole("button", { name: group, exact: true }).click();
      await expect(dialog).toBeVisible();
      return dialog;
    });
  },
});
export async function expectOwnedPartialAnswer(page: Page) {
  const partial = page.getByText("Owned partial answer.", { exact: true });
  const fold = page.locator("details.run-fold").filter({ has: partial });
  const expanded = await fold.evaluate(details => details.hasAttribute("open"), undefined, { timeout: 30_000 });
  if (!expanded) {
    await fold.locator(":scope > summary").click();
  }
  await expect(fold.getByText("Owned partial answer.", { exact: true })).toBeVisible();
}
export { expect };
