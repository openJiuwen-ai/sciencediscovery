import { responseJson } from "../../../test/helpers/st-assertions.js";
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { PermissionAuthorization, SessionRun } from "@sciencediscovery/schema";
import { builtinMcpSourcePlugins } from "@sciencediscovery/mcp-sources/plugin";
import { apiFixture, ownedHttp, sandboxedRunnerFixture } from "./http.fixture.js";

test("R2-STORE-003 a Swarm MCP authorization storage failure denies the tool and the same run recovers after repair", { timeout: 90_000 }, async context => {
  let sequence = 0; const observed: Array<{ marker: string; tools: string[]; tail: unknown }> = [];
  let reportFirst!: () => void, permitSecond!: () => void; let firstError = "", reported = false;
  const firstFailed = new Promise<void>(done => { reportFirst = done; });
  const secondPermitted = new Promise<void>(done => { permitSecond = done; });
  const model = await ownedHttp(async (request, response) => {
    let input = ""; for await (const chunk of request) input += chunk;
    const body = JSON.parse(input) as { stream?: boolean; messages: Array<{ role: string; content?: unknown }>; tools?: Array<{ function: { name: string } }> };
    if (body.stream === false) { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: '{"title":"Owned permission recovery"}' }, finish_reason: "stop" }] })); return; }
    const firstResult = body.messages.findLast(row => row.role === "tool" && JSON.stringify(row).includes("owned-echo-first"));
    const second = Boolean(firstResult); const marker = second ? "owned-auth-second" : "owned-auth-first";
    if (firstResult && !reported) { firstError = JSON.stringify(firstResult); reported = true; reportFirst(); await secondPermitted; }
    const callId = second ? "owned-echo-second" : "owned-echo-first";
    const finished = body.messages.some(row => row.role === "tool" && JSON.stringify(row).includes("owned-echo-second"));
    const echo = body.tools?.find(row => /__echo(?:_[0-9a-f]{8})?$/u.test(row.function.name))?.function.name;
    const discovered = /mcp__[A-Za-z0-9_-]+__echo(?:_[0-9a-f]{8})?/u.exec(JSON.stringify(body.messages))?.[0];
    observed.push({ marker, tools: body.tools?.map(row => row.function.name) ?? [], tail: body.messages.slice(-2) });
    const tool = finished || observed.filter(row => row.marker === marker).length > 8 ? undefined : echo ? { name: echo, arguments: { text: second ? "SECOND_OWNED" : "FIRST_OWNED" }, id: callId } : { name: "tool_search", arguments: { query: discovered ? `select:${discovered}` : "echo" }, id: `owned-search-${++sequence}` };
    const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: tool.id, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] } : { role: "assistant", content: "Owned permission attempt finished." };
    response.setHeader("content-type", "text/event-stream");
    response.end(`data: ${JSON.stringify({ id: "owned-permission", object: "chat.completion.chunk", model: "owned-permission", choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  }); context.after(model.close);
  // F16: this case creates an `always_allow` Session, so the Runner must prove
  // a usable sandbox; a bubblewrap capability stub keeps the Linux semantics.
  const runner = await sandboxedRunnerFixture(context);
  const api = await apiFixture(context, { runnerUrl: runner.url }, { mcpTransport: undefined, disabledConnectorPlugins: builtinMcpSourcePlugins.map(plugin => plugin.manifest.id) });
  assert.equal((await api.request("/api/projects")).status, 200);
  const journal = resolve(api.root, "owned-mcp-executions.ndjson"), state = resolve(api.root, "owned-mcp-state.json");
  await writeFile(journal, ""); await writeFile(state, JSON.stringify({ journal, statusCode: 0 }));
  const saved = await api.json("/api/mcp/servers", { name: "Owned authority echo", transport: "stdio", command: process.execPath, args: [fileURLToPath(new URL("../../../test/fixtures/mcp-echo.mjs", import.meta.url))], env: { MCP_FIXTURE_SOURCE_HEALTH_FILE: state }, enabled: true }, "POST");
  assert.equal(saved.status, 201, await saved.clone().text()); const server = await saved.json() as { id: string };
  const checked = await api.request(`/api/mcp/servers/${server.id}/test`, { method: "POST" }); assert.equal(checked.status, 200); assert.equal((await checked.json() as { status: string }).status, "ready");
  const configured = await api.json("/api/models", { name: "owned permission protocol", model: "owned-permission", apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: "owned-permission-token", baseUrl: `${model.url}/v1` }, "POST"); assert.equal(configured.status, 201, await configured.clone().text());
  const projectResponse = await api.json("/api/projects", { name: "owned permission recovery" }, "POST"); assert.equal(projectResponse.status, 201);
  const project = await projectResponse.json() as { id: string; firstSession: { id: string } };
  const sessionResponse = await api.json(`/api/projects/${project.id}/sessions`, { title: "owned authorizations", modelId: (await configured.json() as { id: string }).id, approvalMode: "always_allow" }, "POST"); assert.equal(sessionResponse.status, 201, await sessionResponse.clone().text());
  const session = await sessionResponse.json() as { id: string };
  assert.equal((await api.json(`/api/sessions/${session.id}/settings`, { enabledConnectorIds: [server.id], semanticReviewEnabled: false })).status, 200);
  const readRun = async (id: string) => responseJson<SessionRun>(await api.request(`/api/sessions/${session.id}/runs/${id}`));
  const settle = async (created: SessionRun) => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const current = await readRun(created.id);
      if (!["queued", "running", "blocked"].includes(current.status)) {
        return current;
      }
      await new Promise(done => setTimeout(done, 30));
    }
    throw new Error("owned permission run did not settle");
  };
  const database = new DatabaseSync(resolve(api.root, "catalog.sqlite"));
  database.exec("CREATE TRIGGER owned_auth_fail BEFORE INSERT ON permission_authorizations BEGIN SELECT RAISE(FAIL,'owned authorization INSERT fault'); END");
  let createdRun: SessionRun | undefined;
  try {
    const started = await api.json(`/api/sessions/${session.id}/runs`, { content: "Call the owned echo tool, then retry once after the test-owned storage fault is removed." }, "POST"); assert.equal(started.status, 201, await started.clone().text()); createdRun = await started.json() as SessionRun;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([firstFailed, new Promise<never>((_done, reject) => { timer = setTimeout(() => reject(new Error(JSON.stringify(observed.slice(-3)))), 20_000); })]); } finally { clearTimeout(timer); }
    assert.match(firstError, /拒绝|denied/i);
    assert.equal((await (await api.request(`/api/sessions/${session.id}/runs/${createdRun.id}`)).json() as SessionRun).status, "running");
    assert.equal(await readFile(journal, "utf8"), "", "failed authorization cannot execute the external MCP tool");
    assert.equal((database.prepare("SELECT COUNT(*) AS n FROM permission_authorizations WHERE session_id=?").get(session.id) as { n: number }).n, 0);
    database.exec("DROP TRIGGER owned_auth_fail");
  } finally {
    database.close(); permitSecond();
    if (createdRun) {
      await settle(createdRun);
    }
  }
  // Both authorization attempts occur inside one actual Swarm run. In particular no
  // new run/catalog save can accidentally heal the rejected authorization queue.
  assert.ok(createdRun);
  const finalRun = await readRun(createdRun.id);
  assert.equal(finalRun.status, "completed", JSON.stringify(finalRun));
  const physicalCalls = (await readFile(journal, "utf8")).trim().split("\n").filter(Boolean); assert.equal(physicalCalls.length, 1);
  const authorizations = await (await api.request(`/api/sessions/${session.id}/permission-authorizations`)).json() as PermissionAuthorization[];
  assert.equal(authorizations.length, 1); assert.equal(authorizations[0]?.outcome, "allowed"); assert.equal(authorizations[0]?.source, "always_allow");
  const invocations = await (await api.request(`/api/sessions/${session.id}/mcp/invocations`)).json() as Array<{ status: string; normalizedResult?: { hash: string } }>;
  const successful = invocations.filter(row => row.status === "succeeded" || row.status === "completed"); assert.equal(successful.length, 1, JSON.stringify(invocations));
  const hash = successful[0]?.normalizedResult?.hash;
  assert.ok(hash);
  const normalized = await api.request(`/api/cas/${hash}`);
  assert.equal(normalized.status, 200);
  assert.ok((await normalized.text()).includes("SECOND_OWNED"));
  await api.stop(); await api.start();
  assert.deepEqual(await (await api.request(`/api/sessions/${session.id}/permission-authorizations`)).json(), authorizations);
  assert.equal((await readFile(journal, "utf8")).trim().split("\n").filter(Boolean).length, 1);
});
