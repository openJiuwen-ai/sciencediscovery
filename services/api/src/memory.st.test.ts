import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { apiFixture, ownedHttp } from "./http.fixture.js";

// A protocol fixture owns only the external graph boundary. The product's HTTP
// routes, client, encrypted credential store and restart lifecycle run unchanged.
async function graphFixture(context: { after(fn: () => Promise<unknown>): void }) {
  let backend = "local";
  let credential: Record<string, unknown> = {};
  let refuseCredential = false;
  const pushes: Array<{ path: string; body: Record<string, unknown> }> = [];
  const graph = await ownedHttp(async (request, response) => {
    response.setHeader("content-type", "application/json");
    const path = new URL(request.url!, "http://fixture").pathname;
    if (path === "/health") { response.end(JSON.stringify({ backend, status: backend === "local" || credential.password ? "healthy" : "needs-password" })); return; }
    if (request.headers.authorization !== "Bearer owned-graph-token") { response.writeHead(401); response.end('{}'); return; }
    if (request.method === "POST") {
      let bytes = ""; for await (const chunk of request) bytes += chunk;
      const body = bytes ? JSON.parse(bytes) : {};
      if (path === "/internal/backend" || path === "/internal/neo4j-password") pushes.push({ path, body });
      if (path === "/internal/backend") backend = body.backend;
      if (path === "/internal/neo4j-password") {
        if (refuseCredential) { response.writeHead(503); response.end('{}'); return; }
        credential = { ...credential, ...body };
      }
    }
    if (path === "/subgraph") {
      response.end(JSON.stringify({ nodes: [{ id: "owned-evidence", labels: ["Evidence"], properties: { target: credential.http_uri, user: credential.user } }], edges: [], total: 1, truncated: false }));
    } else response.end('{"ok":true}');
  });
  context.after(graph.close);
  return { ...graph, pushes, reset() { backend = "local"; credential = {}; }, get credential() { return credential; }, get refuseCredential() { return refuseCredential; }, set refuseCredential(value: boolean) { refuseCredential = value; } };
}

test("R2-CAPI-007 graph restart recovery uses the persisted connection and credential as one group", async context => {
  const graph = await graphFixture(context);
  const api = await apiFixture(context, { memoryGraph: { url: graph.url, internalToken: "owned-graph-token" } });
  const selected = { enabled: true, backend: "neo4j", neo4jHttp: "http://127.0.0.1:17474", neo4jUser: "owned-science-user", neo4jPassword: "owned-graph-password" };
  assert.equal((await api.json("/api/memory/settings", selected)).status, 200);
  const project = await (await api.json("/api/projects", { name: "memory recovery" }, "POST")).json() as { firstSession: { id: string } };
  await api.stop(); graph.reset(); await api.start();
  // Reset after startup too: this is a sidecar restart while the API is live.
  graph.reset(); graph.refuseCredential = true;
  const degraded = await (await api.request("/api/memory/settings")).json() as { memoryGraphStatus: string };
  assert.notEqual(degraded.memoryGraphStatus, "healthy");
  graph.refuseCredential = false;
  const recovered = await (await api.request("/api/memory/settings")).json() as { memoryGraphStatus: string; hasNeo4jPassword: boolean };
  assert.equal(recovered.memoryGraphStatus, "healthy"); assert.equal(recovered.hasNeo4jPassword, true);
  assert.deepEqual(graph.credential, { password: selected.neo4jPassword, http_uri: selected.neo4jHttp, user: selected.neo4jUser });
  const query = await api.request(`/api/memory/subgraph?session_id=${project.firstSession.id}`);
  assert.equal(query.status, 200);
  const result = await query.json() as { nodes: Array<{ properties: { target: string; user: string } }> };
  assert.equal(result.nodes[0]?.properties.target, selected.neo4jHttp); assert.equal(result.nodes[0]?.properties.user, selected.neo4jUser);
  await api.json("/api/memory/settings", { enabled: false }); graph.reset(); const count = graph.pushes.length;
  const disabled = await (await api.request("/api/memory/settings")).json() as { memoryGraphStatus: string };
  assert.equal(disabled.memoryGraphStatus, "disabled"); assert.equal(graph.pushes.length, count);
  assert.ok(!JSON.stringify(recovered).includes(selected.neo4jPassword));
});

test("R2-CAPI-008 connection-only edits reuse the saved password and clearing it preserves the enable choice across reopen", async context => {
  const graph = await graphFixture(context);
  const api = await apiFixture(context, { memoryGraph: { url: graph.url, internalToken: "owned-graph-token" } });
  for (const enabled of [false, true]) {
    const password = randomUUID();
    const saved = await api.json("/api/memory/settings", { enabled, backend: "neo4j", neo4jPassword: password });
    assert.equal(saved.status, 200); assert.ok(!(await saved.text()).includes(password));
    const edited = await api.json("/api/memory/settings", { neo4jHttp: "http://127.0.0.1:27474", neo4jUser: "owned-edited-user" });
    assert.equal(edited.status, 200);
    assert.deepEqual(graph.credential, { password, http_uri: "http://127.0.0.1:27474", user: "owned-edited-user" });
    const cleared = await api.json("/api/memory/settings", { neo4jPassword: null });
    assert.equal(cleared.status, 200); const details = await cleared.json() as { enabled: boolean; hasNeo4jPassword: boolean };
    assert.equal(details.enabled, enabled); assert.equal(details.hasNeo4jPassword, false); assert.equal(graph.credential.password, null);
    await api.stop(); await api.start();
    const reopened = await (await api.request("/api/memory/settings")).json() as { enabled: boolean; hasNeo4jPassword: boolean; neo4jHttp: string; neo4jUser: string };
    assert.equal(reopened.enabled, enabled); assert.equal(reopened.hasNeo4jPassword, false);
    assert.equal(reopened.neo4jHttp, "http://127.0.0.1:27474"); assert.equal(reopened.neo4jUser, "owned-edited-user");
  }
});
