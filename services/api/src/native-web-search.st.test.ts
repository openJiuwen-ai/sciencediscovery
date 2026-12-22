import { requireValue } from "../../../test/helpers/st-assertions.js";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { currentTest } from "../../../test/support/tagged/context.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "tier:l2", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { CasStore } from "@sciencediscovery/cas";
import type { PermissionAuthorization, PermissionRequest, SessionRun, SessionUsageSummary, WebInvocation, WebSettings, WebUsageSummary } from "@sciencediscovery/schema";
import { waitFor } from "./native-artifact.fixture.js";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { modelToolText } from "../../../test/helpers/swarm-model-result.fixture.js";
import { ownedNativeSearch, readNativeWebAudit, readNativeWebCache } from "./native-web.fixture.js";

test("R2-CAPI-024 Swarm with ScienceDiscovery web tools preserves HTTP fallback, consent, cache and usage across reopen and force refresh", { timeout: 180_000 }, async context => {
  const previousTools = process.env.SCIENCE_AGENT_JIUWENSWARM_TOOLS;
  process.env.SCIENCE_AGENT_JIUWENSWARM_TOOLS = "ours";
  context.after(() => {
    if (previousTools === undefined) delete process.env.SCIENCE_AGENT_JIUWENSWARM_TOOLS;
    else process.env.SCIENCE_AGENT_JIUWENSWARM_TOOLS = previousTools;
  });
  const upstream = await ownedNativeSearch(context);
  const f = await agentArtifactFixture(context);
  const { api, sessionId } = f;
  const query = "owned native durable search";
  const json = async <T>(path: string): Promise<T> => { const response = await api.request(path); assert.equal(response.status, 200, await response.clone().text()); return await response.json() as T; };
  assert.equal((await api.json(`/api/sessions/${sessionId}/settings`, { enabledConnectorIds: ["web"] })).status, 200);
  // DuckDuckGo is the only free engine served by the local fixture.
  const freeSearchEngines = { keenable: false, duckduckgo: true, bing: false, "brave-html": false } satisfies WebSettings["freeSearchEngines"];
  const updatedSettings = await api.json("/api/web/settings", {
    paidSearchProviders: ["tavily", "exa", "brave"], providerApiKeys: { tavily: "owned-native-paid-key", exa: null, brave: null },
    freeSearchEngines, proxyPolicy: "none", searchCacheTtlSeconds: 3600,
  });
  assert.equal(updatedSettings.status, 200, await updatedSettings.text());
  const settings = await json<{ backend: string; providers: Array<{ provider: string; hasApiKey: boolean }> }>("/api/web/settings");
  assert.equal(settings.backend, currentTest()?.entry.backend); assert.equal(settings.providers.find(row => row.provider === "tavily")!.hasApiKey, true);
  const usage = () => json<WebUsageSummary>("/api/web/usage");
  const authorizations = () => json<PermissionAuthorization[]>(`/api/sessions/${sessionId}/permission-authorizations`);
  const cas = new CasStore(api.root);
  const successful: WebInvocation[] = [];
  const runIds: string[] = [];
  const search = async (decision: "allow_once" | "deny", forceRefresh = false) => {
    const beforeWire = upstream.wire.length; const beforeAudit = readNativeWebAudit(api.root);
    const beforeUsage = await usage(); const beforeAuthorization = (await authorizations()).length;
    const modelCallId = randomUUID();
    const requestStart = f.modelRequests.length;
    f.planned.push({ id: modelCallId, name: "web_search", arguments: { query } });
    const started = await api.json(`/api/sessions/${sessionId}/runs`, { content: "Search the owned public observation.", webForceRefresh: forceRefresh }, "POST");
    assert.equal(started.status, 201, await started.clone().text()); const run = await started.json() as SessionRun; runIds.push(run.id);
    const status = () => json<SessionRun>(`/api/sessions/${sessionId}/runs/${run.id}`);
    const observation = await waitFor(async () => {
      const permissions = await json<PermissionRequest[]>(`/api/permission-requests?sessionId=${sessionId}`);
      return { request: permissions.find(row => row.executionId === run.id && row.state === "pending"), run: await status() };
    }, value => Boolean(value.request) || ["completed", "failed", "cancelled"].includes(value.run.status));
    const request = observation.request;
    assert.ok(request, `Expected web consent for ${run.id}, got ${observation.run.status} after ${upstream.wire.length - beforeWire} new upstream requests`);
    assert.equal(request.action, "connector"); assert.equal(request.resource, "web:search"); assert.ok(request.toolCallId);
    assert.deepEqual(request.description, { kind: "web", operation: "search", query });
    assert.equal(upstream.wire.length, beforeWire, "each invocation waits for connector consent, including cached/forced calls");
    assert.deepEqual(readNativeWebAudit(api.root), beforeAudit); assert.deepEqual(await usage(), beforeUsage);
    const decided = await api.json(`/api/permission-requests/${request.id}/decision`, { decision }, "POST"); assert.equal(decided.status, 200, await decided.clone().text());
    const settled = await waitFor(status, value => !["queued", "running", "blocked"].includes(value.status));
    assert.equal(settled.status, "completed", JSON.stringify(settled)); assert.equal(f.planned.length, 0);
    const allowed = (await authorizations()).filter(row => row.executionId === run.id && row.toolCallId === request.toolCallId);
    assert.equal((await authorizations()).length, beforeAuthorization + 1); assert.equal(allowed.length, 1);
    assert.equal(allowed[0]!.outcome, decision === "deny" ? "denied" : "allowed"); assert.equal(allowed[0]!.action, "connector"); assert.equal(allowed[0]!.resource, "web:search");
    type ToolEnd = { event: { type: string; trace?: { name: string; id: string; status: string; preview?: string; details?: { invocation?: WebInvocation } }; message?: { modelContext: Array<{ role: string; tool_call_id?: string; content: string }> } } };
    const events = await json<ToolEnd[]>(`/api/sessions/${sessionId}/runs/${run.id}/events`);
    const output = events.filter(row => row.event.type === "tool.completed" && row.event.trace?.name === "web_search"); assert.equal(output.length, 1);
    const messages = f.modelRequests.slice(requestStart).flatMap(request =>
      request.messages as Array<{ role: string; tool_call_id?: string; content: string }>);
    const toolMessage = messages.findLast(row => row.role === "tool" && row.tool_call_id === modelCallId);
    assert.ok(toolMessage, "The provider must receive the receipt for its original tool call ID");
    if (decision === "deny") {
      assert.equal(requireValue(requireValue(output[0], "output[0]").event.trace, "output[0].event.trace").status, "failed"); assert.match(toolMessage.content, /Permission denied|rejected|拒绝/i);
      assert.equal(upstream.wire.length, beforeWire); assert.deepEqual(readNativeWebAudit(api.root), beforeAudit); assert.deepEqual(await usage(), beforeUsage);
      return;
    }
    assert.equal(requireValue(requireValue(output[0], "output[0]").event.trace, "output[0].event.trace").status, "completed");
    const result = JSON.parse(await modelToolText(toolMessage.content)) as { content: string; invocation: WebInvocation };
    assert.deepEqual(requireValue(requireValue(requireValue(output[0], "output[0]").event.trace, "output[0].event.trace").details, "output[0].event.trace.details").invocation, result.invocation);
    const invocation = result.invocation;
    assert.equal(invocation.sessionId, sessionId); assert.equal(invocation.projectId, f.project.id); assert.equal(invocation.turnId, run.id); assert.equal(invocation.toolCallId, request.toolCallId);
    assert.equal(invocation.operation, "search"); assert.deepEqual(invocation.request, { query }); assert.equal(invocation.status, "succeeded"); assert.equal(invocation.forceRefresh, forceRefresh);
    const document = JSON.parse(result.content) as { query: string; total_results: number; results: Array<{ url: string; title: string; content: string }> };
    assert.equal(document.query, query); assert.equal(document.total_results, 1); assert.deepEqual(document.results, [{ url: upstream.resultUrl, title: "Owned public observation", content: `Observed revision ${forceRefresh ? 2 : 1} & retained provenance.` }]);
    assert.equal(invocation.casObjectId, createHash("sha256").update(result.content).digest("hex")); assert.equal((await cas.read(invocation.casObjectId!)).toString(), result.content);
    assert.deepEqual(readNativeWebAudit(api.root).at(-1), invocation); successful.push(invocation);
  };
  const assertUsage = async (searches: number, cacheHits: number, fallbacks: number) => assert.deepEqual(await usage(), { searches, cacheHits, fallbacks, failures: 0, fetches: 0 });
  await assertUsage(0, 0, 0);
  await search("allow_once");
  assert.deepEqual(upstream.wire.map(row => row.engine), ["tavily", "duckduckgo"]);
  assert.equal(upstream.wire[0]!.method, "POST"); assert.equal(upstream.wire[0]!.authorization, "Bearer owned-native-paid-key"); assert.deepEqual(JSON.parse(upstream.wire[0]!.body), { max_results: 5, query });
  assert.equal(upstream.wire[1]!.method, "POST"); assert.equal(new URLSearchParams(upstream.wire[1]!.body).get("q"), query); assert.equal(upstream.wire[1]!.authorization, undefined);
  assert.deepEqual(successful[0]!.attempts.map(row => [row.provider, row.tier, row.status]), [["tavily", "paid", "server-error"], ["duckduckgo", "free", "succeeded"]]);
  assert.equal(successful[0]!.cacheHit, false); await assertUsage(1, 0, 1);
  await search("allow_once"); assert.equal(upstream.wire.length, 2); assert.equal(successful[1]!.cacheHit, true); assert.equal(successful[1]!.casObjectId, successful[0]!.casObjectId);
  assert.deepEqual(successful[1]!.attempts.map(row => [row.provider, row.status]), [["duckduckgo", "cache-hit"]]); await assertUsage(2, 1, 1);
  const beforeReopen = { audit: readNativeWebAudit(api.root), cache: readNativeWebCache(api.root), authorizations: await authorizations(), models: await json<SessionUsageSummary>(`/api/sessions/${sessionId}/usage`) };
  assert.equal(beforeReopen.cache.length, 1);
  await api.stop(); await api.start();
  assert.deepEqual(readNativeWebAudit(api.root), beforeReopen.audit); assert.deepEqual(readNativeWebCache(api.root), beforeReopen.cache); assert.deepEqual(await authorizations(), beforeReopen.authorizations); assert.deepEqual(await json(`/api/sessions/${sessionId}/usage`), beforeReopen.models); assert.equal(upstream.wire.length, 2); await assertUsage(2, 1, 1);
  await search("deny"); assert.deepEqual(readNativeWebCache(api.root), beforeReopen.cache); await assertUsage(2, 1, 1);
  await search("allow_once"); assert.equal(upstream.wire.length, 2); assert.equal(successful[2]!.cacheHit, true); assert.equal(successful[2]!.casObjectId, successful[0]!.casObjectId); await assertUsage(3, 2, 1);
  await search("allow_once", true); assert.deepEqual(upstream.wire.map(row => row.engine), ["tavily", "duckduckgo", "tavily", "duckduckgo"]);
  assert.equal(successful[3]!.cacheHit, false); assert.notEqual(successful[3]!.casObjectId, successful[0]!.casObjectId); assert.deepEqual(successful[3]!.attempts.map(row => [row.provider, row.status]), [["tavily", "server-error"], ["duckduckgo", "succeeded"]]); await assertUsage(4, 2, 2);
  const models = await json<SessionUsageSummary>(`/api/sessions/${sessionId}/usage`);
  assert.equal(f.modelRequests.length, 10, "five Swarm tasks each execute a tool turn and a completion turn over actual model HTTP");
  assert.equal(models.invocations.filter(row => row.invocationKind === "task" && runIds.includes(row.runId ?? "")).length, 5);
  assert.equal(models.invocations.filter(row => row.invocationKind === "session-naming").length, 1);
  assert.equal(models.invocations.length, 6, "the model ledger records five task invocations plus naming, independently of four successful web searches");
  assert.equal(models.totals.reportedInvocationCount, 0); assert.equal(models.totals.totalTokens, null);
  assert.equal((await authorizations()).filter(row => row.action === "connector" && row.resource === "web:search").length, 5);
  assert.deepEqual(readNativeWebAudit(api.root).map(row => row.turnId), runIds.filter((_, index) => index !== 2));
  const finalAudit = readNativeWebAudit(api.root); const finalCache = readNativeWebCache(api.root); const finalPermissions = await authorizations();
  await api.stop(); await api.start(); await assertUsage(4, 2, 2);
  assert.deepEqual(readNativeWebAudit(api.root), finalAudit); assert.deepEqual(readNativeWebCache(api.root), finalCache); assert.deepEqual(await authorizations(), finalPermissions); assert.deepEqual(await json(`/api/sessions/${sessionId}/usage`), models); assert.equal(upstream.wire.length, 4);
});
