import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { importResearchPackage } from "@sciencediscovery/research-package";
import { CasStore } from "@sciencediscovery/cas";
import { researchHistoryFixture } from "../../../test/support/research-package.fixture.js";
import { apiFixture } from "./http.fixture.js";
import { waitFor } from "./native-artifact.fixture.js";

async function project(api: Awaited<ReturnType<typeof apiFixture>>, name: string) {
  const response = await api.json("/api/projects", { name }, "POST"); assert.equal(response.status, 201);
  return await response.json() as { id: string; firstSession: { id: string } };
}

test("R2-CAPI-004 interrupted HTTP package uploads clean actual staging bytes and a full retry restores exact objects", async context => {
  const api = await apiFixture(context);
  const data = randomBytes(512 * 1024);
  const pkg = researchHistoryFixture([{ path: "owned-payload.bin", bytes: data }]);
  const uploadRoot = join(api.root, "research-package-uploads");
  const staged = async () => await readdir(uploadRoot).catch(error => { if (error.code === "ENOENT") { return []; } throw error; });
  for (const operation of ["inspect", "import"]) {
    const p = await project(api, `owned abort ${operation}`);
    const base = `/api/projects/${p.id}/research-package`;
    const path = `${base}/${operation}${operation === "import" ? `?sessionId=${p.firstSession.id}` : ""}`;
    const baseline = await (await api.request(`/api/projects/${p.id}/sessions`)).json();
    const request = httpRequest(`${api.origin}${path}`, { method: "POST", headers: { authorization: `Bearer ${api.config.authToken}`, "content-type": "application/octet-stream", "transfer-encoding": "chunked" } });
    request.on("error", () => undefined); request.on("response", response => response.resume());
    request.write(Buffer.from(pkg.bytes.subarray(0, 8192)));
    await waitFor(async () => {
      for (const name of await staged()) {
        const file = await stat(join(uploadRoot, name, "package.sdresearch")).catch(() => undefined);
        if (file && file.size >= 8192) return true;
      }
      return false;
    }, Boolean);
    request.destroy(new Error("owned client disconnect after persisted first chunk"));
    await waitFor(staged, names => names.length === 0);
    assert.deepEqual(await (await api.request(`/api/projects/${p.id}/sessions`)).json(), baseline);
    const inspected = await api.request(`${base}/inspect`, { method: "POST", body: Buffer.from(pkg.bytes) }); assert.equal(inspected.status, 200, await inspected.clone().text());
    const receipt = await inspected.json() as { packageChecksum: string };
    const imported = await api.request(`${base}/import?sessionId=${p.firstSession.id}&inspectionChecksum=${receipt.packageChecksum}`, { method: "POST", body: Buffer.alloc(0) });
    assert.equal(imported.status, 201, await imported.clone().text());
    const restored = await imported.json() as { importedSessionIds: string[] }; assert.ok(restored.importedSessionIds.includes(p.firstSession.id));
    const downloaded = await api.request(`${base}?sessionId=${p.firstSession.id}&level=complete`); assert.equal(downloaded.status, 200, await downloaded.clone().text());
    const roundtrip = importResearchPackage(new Uint8Array(await downloaded.arrayBuffer()));
    assert.ok([...roundtrip.objects.values()].some(bytes => Buffer.from(bytes).equals(data)), "the complete retry preserved the original payload bytes");
    await waitFor(staged, names => names.length === 0);
  }
});

test("R2-CAPI-005 inspection receipts cannot cross Projects or outlive their actual TTL and reupload restores the same package", async context => {
  const api = await apiFixture(context);
  const a = await project(api, "owned receipt A"); const b = await project(api, "owned receipt B");
  const pkg = researchHistoryFixture();
  const base = (id: string) => `/api/projects/${id}/research-package`;
  const inspect = async () => {
    const response = await api.request(`${base(a.id)}/inspect`, { method: "POST", body: Buffer.from(pkg.bytes) }); assert.equal(response.status, 200);
    return await response.json() as { packageChecksum: string };
  };
  const receipt = await inspect();
  const originalB = await (await api.request(`/api/projects/${b.id}/sessions`)).json();
  const foreign = await api.request(`${base(b.id)}/import?sessionId=${b.firstSession.id}&inspectionChecksum=${receipt.packageChecksum}`, { method: "POST", body: Buffer.alloc(0) });
  assert.equal(foreign.status, 409); assert.deepEqual(await (await api.request(`/api/projects/${b.id}/sessions`)).json(), originalB);
  const valid = await api.request(`${base(a.id)}/import?sessionId=${a.firstSession.id}&inspectionChecksum=${receipt.packageChecksum}`, { method: "POST", body: Buffer.alloc(0) });
  assert.equal(valid.status, 201, await valid.clone().text());
  const expiredReceipt = await inspect();
  const sessionResponse = await api.json(`/api/projects/${a.id}/sessions`, { title: "owned expired receipt target" }, "POST"); assert.equal(sessionResponse.status, 201);
  const target = await sessionResponse.json() as { id: string };
  const prior = await (await api.request(`/api/sessions/${target.id}`)).json();
  // Advance only the test-owned process Date. The production 10-minute TTL,
  // comparator and HTTP cache/import implementation remain unchanged.
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  context.mock.timers.tick(10 * 60000 + 1);
  const expired = await api.request(`${base(a.id)}/import?sessionId=${target.id}&inspectionChecksum=${expiredReceipt.packageChecksum}`, { method: "POST", body: Buffer.alloc(0) });
  assert.equal(expired.status, 409); assert.deepEqual(await (await api.request(`/api/sessions/${target.id}`)).json(), prior);
  context.mock.timers.reset();
  const retried = await api.request(`${base(a.id)}/import?sessionId=${target.id}`, { method: "POST", body: Buffer.from(pkg.bytes) }); assert.equal(retried.status, 201, await retried.clone().text());
  const result = await retried.json() as { importedSessionIds: string[] }; assert.ok(result.importedSessionIds.includes(target.id));
  const downloaded = await api.request(`${base(a.id)}?sessionId=${target.id}&level=complete`); assert.equal(downloaded.status, 200);
  const imported = importResearchPackage(new Uint8Array(await downloaded.arrayBuffer())) as { manifest: { source: { projectId: string } } };
  assert.equal(imported.manifest.source.projectId, a.id);
  await api.stop(); await api.start(); assert.equal((await api.request(`/api/sessions/${target.id}`)).status, 200);
});

test("R2-CAPI-006 a concurrent new inspection cannot evict the directory already owned by an actual cached import", async context => {
  const api = await apiFixture(context); const p = await project(api, "owned pinned import");
  const payloadA = randomBytes(128 * 1024), payloadB = randomBytes(64 * 1024);
  const a = researchHistoryFixture([{ path: "owned-a.bin", bytes: payloadA }]);
  const b = researchHistoryFixture([{ path: "owned-b.bin", bytes: payloadB }]);
  const base = `/api/projects/${p.id}/research-package`;
  const inspect = async (bytes: Uint8Array) => {
    const response = await api.request(`${base}/inspect`, { method: "POST", body: Buffer.from(bytes) }); assert.equal(response.status, 200);
    return await response.json() as { packageChecksum: string };
  };
  const receiptA = await inspect(a.bytes);
  const uploadRoot = join(api.root, "research-package-uploads");
  const [directoryA] = await readdir(uploadRoot); assert.ok(directoryA);
  const hashes = new Set(importResearchPackage(a.bytes).objects.keys());
  const originalPut = CasStore.prototype.put;
  let reached = false; let release!: () => void;
  const held = new Promise<void>(done => { release = done; });
  // A scheduling-only rendezvous: the first genuine imported CAS write pauses
  // after one object was read, before the remaining directory-backed reads.
  // Every byte still passes to the original production CAS implementation.
  CasStore.prototype.put = async function(value) {
    const hash = createHash("sha256").update(value).digest("hex");
    if (!reached && hashes.has(hash)) { reached = true; await held; }
    return originalPut.call(this, value);
  };
  context.after(() => { release(); CasStore.prototype.put = originalPut; });
  const importingA = api.request(`${base}/import?sessionId=${p.firstSession.id}&inspectionChecksum=${receiptA.packageChecksum}`, { method: "POST", body: Buffer.alloc(0), signal: AbortSignal.timeout(45000) });
  try {
    await waitFor(async () => reached, Boolean);
    const receiptB = await inspect(b.bytes); assert.notEqual(receiptB.packageChecksum, receiptA.packageChecksum);
    assert.ok((await readdir(uploadRoot)).includes(directoryA), "A owns its staging until its final real read");
    const bDirectories = (await readdir(uploadRoot)).filter(name => name !== directoryA); assert.equal(bDirectories.length, 1);
    release(); const importedA = await importingA; assert.equal(importedA.status, 201, await importedA.clone().text());
    CasStore.prototype.put = originalPut;
    await waitFor(async () => await readdir(uploadRoot), names => !names.includes(directoryA));
    assert.ok((await readdir(uploadRoot)).includes(bDirectories[0]!), "A cleanup preserves B's inspection");
    const second = await api.json(`/api/projects/${p.id}/sessions`, { title: "owned B destination" }, "POST"); assert.equal(second.status, 201);
    const { id } = await second.json() as { id: string };
    const importedB = await api.request(`${base}/import?sessionId=${id}&inspectionChecksum=${receiptB.packageChecksum}`, { method: "POST", body: Buffer.alloc(0) }); assert.equal(importedB.status, 201, await importedB.clone().text());
    for (const [sessionId, payload] of [[p.firstSession.id, payloadA], [id, payloadB]] as const) {
      const response = await api.request(`${base}?sessionId=${sessionId}&level=complete`); assert.equal(response.status, 200);
      const restored = importResearchPackage(new Uint8Array(await response.arrayBuffer()));
      assert.ok([...restored.objects.values()].some(bytes => Buffer.from(bytes).equals(payload)), "each immutable snapshot has its own exact payload");
    }
    await waitFor(async () => await readdir(uploadRoot), names => names.length === 0);
  } finally { release(); CasStore.prototype.put = originalPut; await importingA.catch(() => undefined); }
});
