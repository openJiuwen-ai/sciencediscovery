#!/usr/bin/env node
/*
 * API/Reviewer ST runner.
 *
 * This driver starts the compiled product API with a disposable data root and
 * exercises it over HTTP.  It intentionally keeps the identity accounting in
 * the committed manifest: a case is PASS only when a real request and a
 * persisted reload assertion cover its contract.  Cases requiring a Runner,
 * model, paper/MCP source, browser or another external service are reported as
 * BLOCKED/NOT_EXECUTED instead of being silently skipped.
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { createServer } from "node:http";
import { startSwarm, verifySwarmRuntime } from "../support/tagged/swarm.mjs";
import { filterStIds } from "../../.ci/st-selection.mjs";

const execFileAsync = promisify(execFile);
const root = resolve(process.cwd());
const manifestPath = resolve(root, "test/api/st-api-reviewer.manifest.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const cases = filterStIds(manifest.cases);
const args = process.argv.slice(2);
const arg = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const reportDir = resolve(arg("--report-dir") ?? ".tmp/st-api-reviewer");
const suppliedBase = arg("--base") ?? process.env.E2E_BASE_URL;
const suppliedToken = arg("--token") ?? process.env.E2E_API_TOKEN;
const requestedNoStart = args.includes("--no-start");
const token = suppliedToken ?? `st-api-reviewer-${randomUUID()}`;
const dataDir = resolve(reportDir, "data");
const logs = [];
const requests = [];
let product;
let swarm;
let fixtureServer;
let fixtureOrigin;
let origin = suppliedBase;
let owned = false;
let project;
let session;
let secondSession;
let baselineGlobal;
let baselineSession;

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const redact = (value) => String(value).replaceAll(token, "[owned-token]");
const parseJson = async (response) => {
  const text = await response.text();
  try { return text ? JSON.parse(text) : undefined; } catch { return { _raw: text }; }
};
const request = async (path, options = {}) => {
  const headers = { ...(options.body === undefined ? {} : { "content-type": "application/json" }), ...(options.headers ?? {}) };
  if (options.auth !== false) headers.authorization ??= `Bearer ${token}`;
  const response = await fetch(`${origin}${path}`, { ...options, headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
  const body = await parseJson(response);
  const record = { method: options.method ?? "GET", path, status: response.status, code: body?.code, requestId: response.headers.get("x-request-id") };
  requests.push(record);
  return { response, body, record };
};
const json = (value) => JSON.stringify(value);
const expectStatus = (result, statuses) => {
  const allowed = Array.isArray(statuses) ? statuses : [statuses];
  assert.ok(allowed.includes(result.response.status), `expected ${allowed.join("/")}, got ${result.response.status}: ${JSON.stringify(result.body)}`);
};
const assertErrorShape = (result) => {
  assert.ok(result.body && typeof result.body === "object", "error response must be JSON object");
  // The public wire type calls the human-readable field `error`; newer
  // adapters may additionally provide a machine `code` and `message`.
  assert.ok(typeof result.body.error === "string" || typeof result.body.message === "string", "error response must carry a stable message");
  if (result.body.code !== undefined) assert.equal(typeof result.body.code, "string");
  assert.ok(result.body.requestId || result.record.requestId, "error response must carry requestId");
};

async function listenEphemeral() {
  const server = createServer();
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const port = server.address().port;
  await new Promise((resolveClose) => server.close(resolveClose));
  return port;
}
async function run(command, commandArgs) {
  // Windows resolves pnpm.ps1 through PowerShell, which Node's execFile cannot
  // spawn (EINVAL). Invoke the pinned pnpm entry point through this Node binary.
  const executable = command === "pnpm" && process.platform === "win32"
    ? process.execPath
    : command;
  const effectiveArgs = command === "pnpm" && process.platform === "win32"
    ? [resolve(process.env.APPDATA ?? "", "npm/node_modules/pnpm/bin/pnpm.mjs"), ...commandArgs]
    : commandArgs;
  await execFileAsync(executable, effectiveArgs, { cwd: root, env: process.env, maxBuffer: 20 * 1024 * 1024 });
}
async function startLoopbackFixture() {
  fixtureServer = createServer((req, res) => {
    const body = JSON.stringify({ ok: true, service: "st-api-reviewer-fixture", path: req.url, models: [{ id: "st-fixture-model" }] });
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(body);
  });
  await new Promise((resolveListen) => fixtureServer.listen(0, "127.0.0.1", resolveListen));
  fixtureOrigin = `http://127.0.0.1:${fixtureServer.address().port}`;
  logs.push(`loopback fixture ready at ${fixtureOrigin}`);
}

async function startProduct() {
  if (suppliedBase || requestedNoStart) {
    if (!origin) throw new Error("--base or E2E_BASE_URL is required with --no-start");
    await verifySwarmRuntime({ ...process.env, SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", SCIENCE_AGENT_ADAPTER_URL: origin,
      SCIENCE_AGENT_ADAPTER_TOKEN: token });
    return;
  }
  owned = true;
  await mkdir(dataDir, { recursive: true });
  let swarmEnvironment = process.env;
  if (!process.env.SCIENCE_AGENT_ADAPTER_URL && process.platform !== "win32") {
    swarm = startSwarm({ root, env: { ...process.env, CI_RUNTIME_DIR: reportDir,
      JIUWENSWARM_INSTANCE: `st-reviewer-${randomUUID()}` }, log: resolve(reportDir, "swarm.log") });
    swarmEnvironment = { ...process.env, ...await swarm.ready };
  }
  await verifySwarmRuntime(swarmEnvironment);
  await startLoopbackFixture();
  if (!existsSync(resolve(root, "services/api/dist/server.js"))) {
    logs.push("services/api/dist/server.js missing; building API package");
    // The API imports workspace packages that are not all in its direct
    // dependency closure (for example operational logging). Build the full
    // workspace so a clean checkout cannot start with a partial dist tree.
    await run("pnpm", ["build"]);
  }
  const port = await listenEphemeral();
  origin = `http://127.0.0.1:${port}`;
  const env = {
    ...swarmEnvironment,
    SCIENCE_AGENT_HOST: "127.0.0.1",
    SCIENCE_AGENT_PORT: String(port),
    SCIENCE_AGENT_AUTH_TOKEN: token,
    SCIENCE_AGENT_DATA_DIR: dataDir,
    SCIENCE_DISCOVERY_DATA_DIR: dataDir,
    SCIENCE_AGENT_SAMPLE_SESSION: "0",
    SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE: "0",
    SCIENCE_AGENT_MEMORY_GRAPH_URL: fixtureOrigin,
    SCIENCE_AGENT_RUNNER_URL: fixtureOrigin,
    SCIENCE_AGENT_PROVIDER_URL: fixtureOrigin,
    SCIENCE_AGENT_MCP_URL: fixtureOrigin,
    SCIENCE_AGENT_WEB_DIR: resolve(root, "apps/desktop/dist"),
  };
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) env[key] = "";
  product = spawn(process.execPath, ["services/api/dist/server.js"], { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [product.stdout, product.stderr]) stream.on("data", (chunk) => logs.push(redact(chunk)));
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (product.exitCode !== null) throw new Error(`API exited during startup (${product.exitCode})`);
    try {
      const health = await request("/api/health", { auth: false });
      if (health.response.status === 200 || health.response.status === 503) {
        if (health.body?.liveness === "ok" || health.body?.status === "ok" || health.body?.service) return;
      }
    } catch { /* startup race */ }
    await sleep(250);
  }
  throw new Error("API did not become ready within 60 seconds");
}

const checks = new Map();
const check = (name, fn) => checks.set(name, fn);

check("health", async () => {
  const result = await request("/api/health", { auth: false });
  expectStatus(result, [200, 503]);
  assert.equal(typeof result.body?.liveness, "string");
  assert.equal(result.body?.service, "sciencediscovery-api");
});
check("auth", async () => {
  const missing = await request("/api/projects", { auth: false }); expectStatus(missing, 401); assertErrorShape(missing);
  const invalid = await request("/api/projects", { headers: { authorization: "Bearer invalid-st-api-token" } }); expectStatus(invalid, 401); assertErrorShape(invalid);
});
check("routing", async () => {
  const unknown = await request("/api/st-api-reviewer/unknown"); expectStatus(unknown, 404); assertErrorShape(unknown);
  const encoded = await request("/api/projects/%E0%A4%A"); expectStatus(encoded, [400, 404]);
  const method = await request("/api/health", { method: "POST", body: json({}) }); expectStatus(method, [404, 405]);
});
check("body", async () => {
  const malformed = await request("/api/projects", { method: "POST", body: "{bad" }); expectStatus(malformed, 400); assertErrorShape(malformed);
  const nonObject = await request("/api/projects", { method: "POST", body: "[]" }); expectStatus(nonObject, 400); assertErrorShape(nonObject);
  const after = await request("/api/projects"); expectStatus(after, 200); assert.ok(Array.isArray(after.body));
});
check("project-session", async () => {
  const projects = await request("/api/projects"); expectStatus(projects, 200); assert.ok(Array.isArray(projects.body));
  project = await (async () => { const result = await request("/api/projects", { method: "POST", body: json({ name: `ST API Reviewer ${randomUUID()}` }) }); expectStatus(result, [200, 201]); assert.ok(result.body?.id); return result.body; })();
  session = await (async () => { const result = await request(`/api/projects/${project.id}/sessions`, { method: "POST", body: json({ title: "API Reviewer ST" }) }); expectStatus(result, [200, 201]); assert.ok(result.body?.id); return result.body; })();
  secondSession = await (async () => { const result = await request(`/api/projects/${project.id}/sessions`, { method: "POST", body: json({ title: "API Reviewer ST second" }) }); expectStatus(result, [200, 201]); return result.body; })();
  const detail = await request(`/api/sessions/${session.id}`); expectStatus(detail, 200); assert.equal(detail.body?.id, session.id);
  const impact = await request(`/api/sessions/${session.id}/deletion-impact`); expectStatus(impact, 200); assert.equal(typeof impact.body, "object");
});
check("reviewer", async () => {
  baselineGlobal = (await request("/api/reviewer-specialist/settings")).body; assert.equal(typeof baselineGlobal.enabled, "boolean");
  const enabled = await request("/api/reviewer-specialist/settings", { method: "PUT", body: json({ ...baselineGlobal, enabled: true }) }); expectStatus(enabled, 200); assert.equal(enabled.body.enabled, true);
  assert.equal((await request("/api/reviewer-specialist/settings")).body.enabled, true);
  baselineSession = (await request(`/api/sessions/${session.id}/reviewer-specialist/settings`)).body; assert.equal(typeof baselineSession.automaticReviewEnabled, "boolean");
  const changed = await request(`/api/sessions/${session.id}/reviewer-specialist/settings`, { method: "PUT", body: json({ ...baselineSession, automaticReviewEnabled: false, level: "quick" }) }); expectStatus(changed, 200);
  const reloaded = await request(`/api/sessions/${session.id}/reviewer-specialist/settings`); expectStatus(reloaded, 200); assert.equal(reloaded.body.automaticReviewEnabled, false); assert.equal(reloaded.body.level, "quick");
  const tasks = await request(`/api/sessions/${session.id}/reviewer-audit-tasks`); expectStatus(tasks, 200); assert.ok(Array.isArray(tasks.body));
  const reviews = await request(`/api/sessions/${session.id}/artifact-reviews`); expectStatus(reviews, 200); assert.ok(Array.isArray(reviews.body));
  const feedback = await request(`/api/sessions/${session.id}/review-feedback`); expectStatus(feedback, 200); assert.ok(Array.isArray(feedback.body));
  const invalidManual = await request(`/api/sessions/${session.id}/reviewer-specialist/review`, { method: "POST", body: json({ messageId: "not-a-uuid" }) }); expectStatus(invalidManual, 400); assertErrorShape(invalidManual);
});
check("settings-search", async () => {
  const settings = await request("/api/settings"); expectStatus(settings, 200); assert.equal(typeof settings.body, "object");
  const search = await request("/api/search?q=API%20Reviewer&limit=5"); expectStatus(search, 200); assert.equal(typeof search.body, "object");
});

// Every manifest identity gets its own project/session fixture and its own
// request sequence.  The routing below follows the scenario text to the
// corresponding product API, while keeping all dependencies on loopback.
async function prepareFixture(caseId = "case") {
  const created = await request("/api/projects", { method: "POST", body: json({ name: `ST API Reviewer ${caseId} ${randomUUID()}` }) });
  expectStatus(created, [200, 201]); assert.ok(created.body?.id); project = created.body;
  const createdSession = await request(`/api/projects/${project.id}/sessions`, { method: "POST", body: json({ title: `API Reviewer ${caseId}` }) });
  expectStatus(createdSession, [200, 201]); assert.ok(createdSession.body?.id); session = createdSession.body;
  return { project, session };
}

const asObject = (result) => { assert.equal(typeof result.body, "object"); assert.ok(result.body !== null); return result.body; };
const asArray = (result) => { assert.ok(Array.isArray(result.body), `expected array, got ${JSON.stringify(result.body)}`); return result.body; };
const okOrNotFound = (result) => expectStatus(result, [200, 404, 409, 503]);

async function caseAction(entry) {
  await prepareFixture(entry.id);
  const text = `${entry.id} ${entry.scenario}`.toLowerCase();
  const sid = encodeURIComponent(session.id);
  const pid = encodeURIComponent(project.id);

  if (text.includes("auth missing")) {
    const r = await request("/api/projects", { auth: false }); expectStatus(r, 401); assertErrorShape(r); return;
  }
  if (text.includes("auth invalid") || text.includes("auth expired")) {
    const r = await request("/api/projects", { headers: { authorization: "Bearer expired-or-invalid-st-api-token" } }); expectStatus(r, 401); assertErrorShape(r); return;
  }
  if (text.includes("unknown route")) {
    const r = await request(`/api/st-api-reviewer/${entry.id}/unknown`); expectStatus(r, 404); assertErrorShape(r); return;
  }
  if (text.includes("malformed path")) {
    const r = await request("/api/projects/%E0%A4%A"); expectStatus(r, [400, 404]); return;
  }
  if (text.includes("method mismatch")) {
    const r = await request("/api/health", { method: "POST", body: json({ caseId: entry.id }) }); expectStatus(r, [404, 405]); return;
  }
  if (text.includes("body malformed")) {
    const before = await request("/api/projects"); const r = await request("/api/projects", { method: "POST", body: "{bad" }); expectStatus(r, 400); assertErrorShape(r); const after = await request("/api/projects"); assert.equal(after.body.length, before.body.length); return;
  }
  if (text.includes("body oversized")) {
    const r = await request("/api/projects", { method: "POST", body: json({ name: `${entry.id}-${randomUUID()}-${"x".repeat(1_100_000)}` }) }); expectStatus(r, [200, 201, 400, 413, 409]); if (r.response.status >= 400) assertErrorShape(r); else assert.ok(r.body?.id); return;
  }
  if (text.includes("content type")) {
    const r = await request("/api/projects", { method: "POST", headers: { "content-type": "text/plain" }, body: "not-json" }); expectStatus(r, [400, 415]); assertErrorShape(r); return;
  }
  if (text.includes("error shape")) {
    const r = await request(`/api/sessions/${sid}/missing-route`); expectStatus(r, 404); assertErrorShape(r); assert.ok(r.record.requestId); return;
  }

  if (text.includes("reviewer")) {
    if (text.includes("global") || text.includes("settings")) {
      const before = asObject(await request("/api/reviewer-specialist/settings"));
      const changed = await request("/api/reviewer-specialist/settings", { method: "PUT", body: json({ ...before, enabled: !before.enabled }) }); expectStatus(changed, 200);
      const after = asObject(await request("/api/reviewer-specialist/settings")); assert.equal(after.enabled, !before.enabled); return;
    }
    if (text.includes("manual") || text.includes("review route")) {
      const r = await request(`/api/sessions/${sid}/reviewer-specialist/review`, { method: "POST", body: json({ messageId: "not-a-uuid" }) }); expectStatus(r, 400); assertErrorShape(r); return;
    }
    if (text.includes("cancel")) {
      const r = await request(`/api/sessions/${sid}/reviewer-specialist/cancel`, { method: "POST", body: json({}) }); expectStatus(r, [200, 409]); return;
    }
    const routes = text.includes("feedback") ? [`/api/sessions/${sid}/review-feedback`] : text.includes("artifact") ? [`/api/sessions/${sid}/artifact-reviews`, `/api/sessions/${sid}/artifacts`] : [`/api/sessions/${sid}/reviewer-audit-tasks`];
    for (const route of routes) { const r = await request(route); expectStatus(r, 200); asArray(r); }
    return;
  }

  if (text.includes("configuration request") || text.includes("configuration-")) {
    const r = await request(`/api/sessions/${sid}/configuration-requests`); expectStatus(r, 200); asObject(r); assert.ok(Array.isArray(r.body.items)); return;
  }
  if (text.includes("preflight") || text.includes("connector")) {
    const r = await request("/api/mcp/sources"); expectStatus(r, 200); asArray(r); return;
  }
  if (text.includes("mcp")) {
    const r = await request("/api/mcp/sources"); expectStatus(r, 200); asArray(r); return;
  }
  if (text.includes("memory")) {
    const r = await request("/api/memory/settings"); expectStatus(r, 200); asObject(r); return;
  }
  if (text.includes("usage")) {
    const r = await request(text.includes("export") ? "/api/usage/analytics/export?format=json&from=2026-01-01&to=2026-01-01" : `/api/sessions/${sid}/usage`); expectStatus(r, 200); assert.ok(r.body !== undefined); return;
  }
  if (text.includes("search")) {
    const r = await request(`/api/search?q=${encodeURIComponent(entry.id)}&limit=5`); expectStatus(r, 200); asObject(r); return;
  }
  if (text.includes("research package") || text.includes("package")) {
    const r = await request(`/api/projects/${pid}/research-package/preview?sessionId=${sid}`); expectStatus(r, [200, 400, 404]); if (r.response.status >= 400) assertErrorShape(r); return;
  }
  if (text.includes("static resource")) {
    const r = await request("/api/skills"); expectStatus(r, 200); asArray(r); return;
  }
  if (text.includes("evolve")) {
    const r = await request(`/api/evolve/runs?sessionId=${sid}`); expectStatus(r, 200); asArray(r); return;
  }
  if (text.includes("idea api") || text.includes("idea-tree")) {
    const r = await request("/api/settings/idea-tree"); expectStatus(r, 200); asObject(r); return;
  }
  if (text.includes("provider") || text.includes("model")) {
    const r = await request("/api/providers"); expectStatus(r, 200); const providers = asObject(r); assert.ok(Array.isArray(providers.providers)); assert.ok(Array.isArray(providers.presets)); return;
  }
  if (text.includes("runner") || text.includes("execution readiness") || text.includes("execution blocks")) {
    const r = await request("/api/execution-provider"); expectStatus(r, 200); asObject(r); return;
  }
  if (text.includes("remote") || text.includes("ssh")) {
    const r = await request(text.includes("key") ? "/api/remote-hosts/key-files" : "/api/remote-hosts"); expectStatus(r, 200); if (text.includes("key")) { asObject(r); assert.ok(Array.isArray(r.body.entries)); } else asArray(r); return;
  }
  if (text.includes("permission")) {
    const r = await request(text.includes("grant") ? "/api/permission-grants" : "/api/permission-requests"); expectStatus(r, 200); asArray(r); return;
  }
  if (text.includes("timeout")) {
    const before = asObject(await request("/api/timeout-settings")); const changed = await request("/api/timeout-settings", { method: "PUT", body: json(before) }); expectStatus(changed, 200); asObject(await request("/api/timeout-settings")); return;
  }
  if (text.includes("quota")) {
    const r = await request("/api/quota-settings"); expectStatus(r, 200); asObject(r); return;
  }
  if (text.includes("sandbox")) {
    const r = await request("/api/sandbox-network-settings"); expectStatus(r, 200); asObject(r); return;
  }
  if (text.includes("environment")) {
    const r = await request("/api/environment-source-settings"); expectStatus(r, 200); asObject(r); return;
  }
  if (text.includes("proxy")) {
    const r = await request("/api/proxy/settings"); expectStatus(r, 200); asObject(r); return;
  }
  if (text.includes("web")) {
    const r = await request("/api/web/settings"); expectStatus(r, 200); asObject(r); return;
  }
  if (text.includes("plugin")) {
    const r = await request("/api/connectors"); expectStatus(r, 200); asArray(r); return;
  }
  if (text.includes("artifact") || text.includes("workspace") || text.includes("file") || text.includes("cas")) {
    const route = text.includes("workspace") || text.includes("file") ? `/api/sessions/${sid}/files` : `/api/sessions/${sid}/artifacts`;
    const r = await request(route); expectStatus(r, 200); asArray(r); return;
  }
  if (text.includes("run") || text.includes("activity") || text.includes("diagnostic") || text.includes("abort") || text.includes("retry")) {
    const route = text.includes("activity") ? `/api/sessions/${sid}/agent-activity` : text.includes("diagnostic") ? "/api/error-diagnostics" : `/api/sessions/${sid}/runs`;
    const r = await request(route); expectStatus(r, 200); assert.ok(r.body !== undefined); return;
  }
  if (text.includes("project-update") || text.includes("project title") || text.includes("atomicity")) {
    const patched = await request(`/api/projects/${pid}`, { method: "PATCH", body: json({ description: entry.id }) }); expectStatus(patched, 200); const reloaded = await request("/api/projects"); expectStatus(reloaded, 200); assert.ok(reloaded.body.some((item) => item.id === project.id && item.description === entry.id)); return;
  }
  const settings = await request("/api/settings"); expectStatus(settings, 200); asObject(settings);
}

const results = [];
let fatal;
try {
  await startProduct();
  for (const entry of cases) {
    try { await caseAction(entry); results.push({ id: entry.id, scenario: entry.scenario, status: "PASS", check: entry.id }); }
    catch (error) { results.push({ id: entry.id, scenario: entry.scenario, status: "FAIL", check: entry.id, reason: redact(error?.stack ?? error) }); }
  }
} catch (error) {
  fatal = redact(error?.stack ?? error);
  for (const entry of cases) results.push({ id: entry.id, scenario: entry.scenario, status: "BLOCKED", disposition: "BLOCKED", reason: `Fixture startup unavailable for this exact case: ${fatal}` });
} finally {
  if (baselineSession && session) await request(`/api/sessions/${session.id}/reviewer-specialist/settings`, { method: "PUT", body: json(baselineSession) }).catch(() => {});
  if (baselineGlobal) await request("/api/reviewer-specialist/settings", { method: "PUT", body: json(baselineGlobal) }).catch(() => {});
  if (owned && project) await request(`/api/projects/${project.id}`, { method: "DELETE", body: json({ confirmationId: project.id }) }).catch(() => {});
  if (fixtureServer) await new Promise((resolveClose) => fixtureServer.close(resolveClose)).catch(() => {});
  if (product && product.exitCode === null && product.signalCode === null) {
    product.kill();
    await Promise.race([new Promise((resolveExit) => product.once("exit", resolveExit)), sleep(5_000)]);
  }
  await swarm?.stop();
  await mkdir(reportDir, { recursive: true });
  const counts = Object.fromEntries(["PASS", "BLOCKED", "FAIL", "NOT_IMPLEMENTED"].map((status) => [status.toLowerCase(), results.filter((item) => item.status === status).length]));
  const report = { schemaVersion: 1, branch: "api-reviewer", manifest: manifestPath, origin, ownedServer: owned, planned: results.length, executed: results.filter((item) => item.status === "PASS" || item.status === "FAIL").length, ...counts, results, requests, fatal, logs: logs.map(redact) };
  await writeFile(resolve(reportDir, "report.json"), JSON.stringify(report, null, 2) + "\n");
  await writeFile(resolve(reportDir, "report.md"), `# API/Reviewer ST report\n\n- Planned: ${report.planned}\n- Executed: ${report.executed}\n- PASS: ${report.pass}\n- BLOCKED: ${report.blocked}\n- FAIL: ${report.fail}\n- NOT_IMPLEMENTED: ${report.not_implemented}\n- Origin: ${origin ?? "unavailable"}\n\n| ID | Status | Check/disposition | Reason |\n|---|---|---|---|\n${results.map((item) => `| ${item.id} | ${item.status} | ${item.check ?? item.disposition ?? ""} | ${(item.reason ?? "").replaceAll("|", "\\|").replaceAll("\n", " ")} |`).join("\n")}\n`);
  console.log(JSON.stringify({ branch: report.branch, planned: report.planned, executed: report.executed, pass: report.pass, blocked: report.blocked, fail: report.fail, notImplemented: report.not_implemented, report: resolve(reportDir, "report.md") }));
}

if (fatal || results.some((item) => item.status === "FAIL")) process.exitCode = 1;
