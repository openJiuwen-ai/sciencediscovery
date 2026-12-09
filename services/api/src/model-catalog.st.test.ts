import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { join } from "node:path";
import { fetchModelsDevCatalog } from "@sciencediscovery/model";
import { getModelCatalogSnapshot, setModelCatalogSnapshot, type ModelCatalogDetails, type ModelsDevPayload } from "@sciencediscovery/schema";
import { apiFixture, ownedHttp } from "./http.fixture.js";

function payload(context: number): ModelsDevPayload {
  return { openai: { id: "openai", models: { "gpt-5.5": { id: "gpt-5.5", name: "GPT-5.5", limit: { context, output: 128000 }, modalities: { input: ["text"], output: ["text"] } } } } };
}

test("R2-CAPI-023 real catalog download preserves installed profiles and snapshots through failures, proxy routing and restart", async context => {
  const previous = getModelCatalogSnapshot();
  context.after(() => setModelCatalogSnapshot(previous));
  let mode: "valid" | "json" | "shape" | "http" | "timeout" = "valid";
  let current = payload(200000);
  let downloads = 0;
  const source = await ownedHttp((_request, response) => {
    downloads++;
    if (mode === "timeout") return;
    response.writeHead(mode === "http" ? 503 : 200, { "content-type": "application/json" });
    response.end(mode === "json" ? "{broken" : mode === "shape" ? '{"error":"owned"}' : JSON.stringify(current));
  });
  context.after(source.close);
  const proxiedUrl = `http://catalog.round2.invalid:${new URL(source.url).port}`;
  const sockets = new Set<Duplex>();
  let tunnels = 0;
  const proxy = await ownedHttp((request, response) => {
    assert.equal(new URL(request.url!).host, new URL(proxiedUrl).host);
    tunnels++;
    const forwarded = httpRequest(source.url, { headers: { accept: request.headers.accept } }, upstream => {
      response.writeHead(upstream.statusCode!, upstream.headers); upstream.pipe(response);
    });
    forwarded.on("error", () => response.destroy());
    response.on("close", () => forwarded.destroy());
    forwarded.end();
  });
  proxy.server.on("connect", (request, client, head) => {
    // Only this owned source is reachable through the fixture proxy.
    assert.equal(request.url, new URL(proxiedUrl).host);
    tunnels++;
    const upstream = connect(Number(new URL(source.url).port), "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client); client.pipe(upstream);
    });
    for (const socket of [upstream, client]) {
      sockets.add(socket); socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => { upstream.destroy(); client.destroy(); });
    }
  });
  context.after(async () => { for (const socket of sockets) socket.destroy(); await proxy.close(); });
  const api = await apiFixture(context, {}, {
    // The seam replaces only the URL. Production Undici download, timeout,
    // proxy dispatcher, parser, mapper and atomic disk persistence all run.
    // Loopback is deliberately direct in production routing. A reserved DNS
    // name, resolved only by the owned proxy, exercises actual inherited proxy
    // transport; the direct control uses the same source on loopback.
    fetchModelCatalog: ({ proxy }) => fetchModelsDevCatalog({ proxy, url: proxy?.mode === "url" ? proxiedUrl : source.url }),
  });
  const refresh = () => api.request("/api/model-catalog/refresh", { method: "POST", signal: AbortSignal.timeout(90000) });
  assert.equal((await refresh()).status, 200);
  const cache = join(api.root, "model-catalog", "models-dev.json");
  const oldBytes = await readFile(cache, "utf8");
  const oldDetails = await (await api.request("/api/model-catalog")).json() as ModelCatalogDetails;
  assert.equal(oldDetails.snapshot?.records.length, 1);
  const profileBefore = await (await api.request("/api/models")).json();
  const created = await api.json("/api/proxy/servers", { kind: "custom_url", name: "Owned catalog proxy", url: proxy.url }, "POST");
  assert.equal(created.status, 201);
  const { id } = await created.json() as { id: string };
  assert.equal((await api.json("/api/proxy/settings", { defaultPolicy: `proxy:${id}`, noProxy: "localhost" })).status, 200);
  for (const failure of ["json", "shape", "http", "timeout"] as const) {
    mode = failure;
    const routedBefore = tunnels;
    const failed = await refresh();
    const failureBody = await failed.json() as { error: string };
    assert.equal(failed.status, 502, `${failure}: ${JSON.stringify(failureBody)}`);
    assert.ok(failureBody.error.length > 0);
    assert.ok(tunnels > routedBefore, `${failure} actually traversed the selected proxy: ${JSON.stringify(failureBody)}`);
    assert.equal(await readFile(cache, "utf8"), oldBytes);
    assert.deepEqual(await (await api.request("/api/model-catalog")).json(), oldDetails);
    assert.deepEqual(await (await api.request("/api/models")).json(), profileBefore);
    await api.stop(); await api.start();
    assert.deepEqual(await (await api.request("/api/model-catalog")).json(), oldDetails);
  }
  mode = "valid"; current = payload(900000);
  const proxiedBefore = tunnels;
  assert.equal((await refresh()).status, 200); assert.ok(tunnels > proxiedBefore);
  assert.deepEqual(JSON.parse(await readFile(cache, "utf8")).payload, current);
  const updated = await (await api.request("/api/model-catalog")).json();
  assert.notDeepEqual(updated, oldDetails);
  await api.stop(); mode = "http"; await api.start();
  const beforeOfflineRead = downloads;
  assert.deepEqual(await (await api.request("/api/model-catalog")).json(), updated);
  assert.equal(downloads, beforeOfflineRead, "reopen reads the persisted snapshot offline");
  assert.equal((await api.json("/api/proxy/settings", { defaultPolicy: "none" })).status, 200);
  mode = "valid"; current = payload(1000000);
  const directBefore = tunnels;
  assert.equal((await refresh()).status, 200); assert.equal(tunnels, directBefore);
  assert.deepEqual(JSON.parse(await readFile(cache, "utf8")).payload, current);
  assert.deepEqual(await (await api.request("/api/models")).json(), profileBefore);
});
