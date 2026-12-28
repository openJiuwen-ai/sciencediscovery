import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { createServer, type RequestListener, type Server } from "node:http";
import { closeApiServer, createApiServer, type ServerConfig, type ApiServerDependencies } from "./http/index.js";
import { offlineMcpTransport } from "./mcp/offline-transport.fixture.js";
import type { SessionStore } from "./store.js";

export async function ownedHttp(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: async () => {
    server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()));
  } };
}

/** A Runner stub that reports a usable sandbox capability (the Linux bubblewrap
 *  semantics these suites run under). approvalMode `always_allow` requires the
 *  execution provider to prove a working sandbox (F16 / issue #1690), so a
 *  fixture that creates or switches to `always_allow` points the API at this
 *  Runner instead of the unreachable default `127.0.0.1:1`. */
export async function sandboxedRunnerFixture(context: { after(fn: () => Promise<unknown>): void }) {
  const capability = {
    checkedAt: new Date().toISOString(), dependencyAvailable: true, instanceId: "sandboxed-runner-fixture",
    ready: true, reason: "ready", sandbox: "bubblewrap", sandboxUsable: true,
  };
  const runner = await ownedHttp((request, response) => {
    const url = new URL(request.url ?? "/", "http://runner.test");
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (url.pathname === "/execution-capability") return send(200, capability);
    if (url.pathname === "/health") return send(200, { status: "ok", sandbox: "bubblewrap", scientificEnvs: { available: false, enabled: false } });
    send(404, {});
  });
  context.after(runner.close);
  return runner;
}

export function ownedModelToolNames(request: Record<string, unknown>): string[] {
  return ((request.tools ?? []) as Array<{ function: { name: string } }>).map(tool => tool.function.name);
}

/** A scripted model must request a deferred tool before calling it. */
export function discoverOwnedModelTool(request: Record<string, unknown>, planned: { name: string }, attempts: WeakSet<object>) {
  const visible = ownedModelToolNames(request);
  if (visible.includes(planned.name) || !visible.includes("tool_search") || attempts.has(planned)) return;
  attempts.add(planned);
  return { name: "tool_search", arguments: { query: `select:${planned.name}` } };
}

export function round2Config(root: string, overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    sampleSession: false, authToken: "owned-control-token", dataDir: root, host: "127.0.0.1", port: 0,
    gatewayIdleTimeoutMs: 240_000, gatewayTurnTimeoutMs: 0, kernelIdleTimeoutMs: 0,
    modelCatalogPath: resolve(root, "absent.json"), paperPythonPath: resolve(root, "no-python"), paperWorkerPath: resolve(root, "no-worker"),
    permissionWaitTimeoutMs: 0, runnerExecTimeoutMs: 0, runnerMaxOutputBytes: 1_000_000, runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "owned-runner-token", runnerUrl: "http://127.0.0.1:1", sshConfigPath: resolve(root, "ssh-config"), staticDir: resolve(root, "no-web"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
    memoryGraph: { url: "http://127.0.0.1:1", internalToken: "owned-graph-token" },
    evolve: { url: "http://127.0.0.1:1", internalToken: "owned-evolve-token" }, ...overrides,
  };
}

export async function apiFixture(
  context: { after(fn: () => Promise<unknown>): void },
  overrides: Partial<ServerConfig> = {},
  dependencies: ApiServerDependencies = {},
  options: {
    createServer?: typeof createApiServer;
    createSessionStore?: (root: string, config: ServerConfig) => SessionStore;
  } = {},
) {
  const createServerImpl = options.createServer ?? createApiServer;
  const root = await mkdtemp(resolve(tmpdir(), "round2-http-"));
  const config = round2Config(root, overrides);
  const allocateCallbackPort = config.port === 0 && process.env.SCIENCE_AGENT_EXECUTOR?.trim() === "jiuwenswarm";
  let server: Server | undefined;
  let origin = "";
  const stop = async () => { if (server) { const current = server; server = undefined; await closeApiServer(current); } };
  const startDependencies = () => {
    const sessionStore = options.createSessionStore?.(root, config);
    return { mcpTransport: offlineMcpTransport,
      measureResearchPackageCapacity: async () => ({ freeDiskBytes: Infinity, freeMemoryBytes: Infinity }),
      ...dependencies, ...(sessionStore ? { sessionStore } : {}) };
  };
  const start = async () => {
    if (!allocateCallbackPort) {
      server = createServerImpl(config, startDependencies());
      await new Promise<void>(done => server!.listen(config.port, "127.0.0.1", done));
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      return;
    }
    // createApiServer eagerly captures apiOrigin from config.port during
    // construction, so reserve an ephemeral port before creating the server and
    // retry on EADDRINUSE if another process claims it before listen() binds.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const reservation = await ownedHttp((_req, res) => { res.statusCode = 503; res.end(); });
      const candidatePort = (reservation.server.address() as AddressInfo).port;
      await reservation.close();
      config.port = candidatePort;
      const candidate = createServerImpl(config, startDependencies());
      try {
        await new Promise<void>((resolve, reject) => {
          candidate.once("error", reject);
          candidate.listen(candidatePort, "127.0.0.1", () => {
            candidate.off("error", reject);
            resolve();
          });
        });
        server = candidate;
        origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        return;
      } catch (error) {
        await closeApiServer(candidate);
        if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || attempt === 9) throw error;
      }
    }
  };
  context.after(async () => {
    await stop();
    // Recursive removal can see a transient ENOTEMPTY while closed handles unwind.
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  await start();
  const request = (path: string, init: RequestInit = {}) => fetch(`${origin}${path}`, { ...init,
    headers: { authorization: `Bearer ${config.authToken}`, ...(init.headers ?? {}) }, signal: init.signal ?? AbortSignal.timeout(15_000) });
  const json = (path: string, body: unknown, method = "PUT") => request(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { root, config, request, json, start, stop, get origin() { return origin; } };
}
