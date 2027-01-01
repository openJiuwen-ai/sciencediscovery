import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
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

async function uploadDirectories(api: Awaited<ReturnType<typeof apiFixture>>): Promise<string[]> {
  try {
    return await readdir(join(api.root, "research-package-uploads"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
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


test("R2-CAPI-007 cancelling an inspection while it is parsing deletes the staged upload and leaves no receipt", async context => {
  const api = await apiFixture(context);
  const p = await project(api, "owned cancel during inspection");
  const base = `/api/projects/${p.id}/research-package`;
  const uploadRoot = join(api.root, "research-package-uploads");
  // Many real object entries make the parser yield at its per-object writes, so
  // the client can close the dialog while inspection is genuinely still parsing.
  const extras = Array.from({ length: 1024 }, (_, index) => ({ path: `owned-cancel-${index}.bin`, bytes: randomBytes(6 * 1024) }));
  const pkg = researchHistoryFixture(extras);
  const baseline = await (await api.request(`/api/projects/${p.id}/sessions`)).json();
  const request = httpRequest(`${api.origin}${base}/inspect`, { method: "POST", headers: {
    authorization: `Bearer ${api.config.authToken}`, "content-type": "application/octet-stream", "content-length": pkg.bytes.length,
  } });
  request.on("error", () => undefined); request.on("response", response => response.resume());
  request.end(Buffer.from(pkg.bytes));
  const deadline = performance.now() + 15000;
  let parsing = false;
  while (performance.now() < deadline) {
    for (const name of await uploadDirectories(api)) {
      const objects = await stat(join(uploadRoot, name, "objects")).catch(() => undefined);
      if (objects?.isDirectory()) { parsing = true; break; }
    }
    if (parsing) break;
    await new Promise(done => setTimeout(done, 2));
  }
  assert.equal(parsing, true, "inspection reached its parsing stage before the client cancelled");
  request.destroy(new Error("owned dialog closed during inspection"));
  await waitFor(async () => await uploadDirectories(api), names => names.length === 0);
  assert.deepEqual(await (await api.request(`/api/projects/${p.id}/sessions`)).json(), baseline);
  // The cancelled inspection cached no receipt for its exact compressed bytes.
  const cancelledChecksum = createHash("sha256").update(pkg.bytes).digest("hex");
  const stale = await api.request(`${base}/import?sessionId=${p.firstSession.id}&inspectionChecksum=${cancelledChecksum}`, { method: "POST", body: Buffer.alloc(0) });
  assert.equal(stale.status, 409);
  // A fresh inspection and import still work end to end.
  const retry = researchHistoryFixture();
  const inspected = await api.request(`${base}/inspect`, { method: "POST", body: Buffer.from(retry.bytes) });
  assert.equal(inspected.status, 200, await inspected.clone().text());
  const receipt = await inspected.json() as { packageChecksum: string };
  assert.equal((await uploadDirectories(api)).length, 1);
  const imported = await api.request(`${base}/import?sessionId=${p.firstSession.id}&inspectionChecksum=${encodeURIComponent(receipt.packageChecksum)}`, { method: "POST", body: Buffer.alloc(0) });
  assert.equal(imported.status, 201, await imported.clone().text());
  await waitFor(async () => await uploadDirectories(api), names => names.length === 0);
});

test("R2-CAPI-008 discarding an inspection removes only its owning project's staged upload and is idempotent", async context => {
  const api = await apiFixture(context);
  const a = await project(api, "owned discard A"); const b = await project(api, "owned discard B");
  const base = (id: string) => `/api/projects/${id}/research-package`;
  const pkgA = researchHistoryFixture();
  const pkgB = researchHistoryFixture([{ path: "owned-discard-b.bin", bytes: randomBytes(2048) }]);
  const inspect = async (id: string, bytes: Uint8Array) => {
    const response = await api.request(`${base(id)}/inspect`, { method: "POST", body: Buffer.from(bytes) });
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as { packageChecksum: string };
  };
  const receiptA = await inspect(a.id, pkgA.bytes);
  const receiptB = await inspect(b.id, pkgB.bytes);
  assert.notEqual(receiptA.packageChecksum, receiptB.packageChecksum);
  assert.equal((await uploadDirectories(api)).length, 2);
  const missing = await api.request(`${base(a.id)}/inspect`, { method: "DELETE" });
  assert.equal(missing.status, 400);
  const foreign = await api.request(`${base(a.id)}/inspect?inspectionChecksum=${encodeURIComponent(receiptB.packageChecksum)}`, { method: "DELETE" });
  assert.equal(foreign.status, 200); assert.deepEqual(await foreign.json(), { discarded: false });
  assert.equal((await uploadDirectories(api)).length, 2);
  const own = await api.request(`${base(a.id)}/inspect?inspectionChecksum=${encodeURIComponent(receiptA.packageChecksum)}`, { method: "DELETE" });
  assert.equal(own.status, 200); assert.deepEqual(await own.json(), { discarded: true });
  await waitFor(async () => await uploadDirectories(api), names => names.length === 1);
  const repeated = await api.request(`${base(a.id)}/inspect?inspectionChecksum=${encodeURIComponent(receiptA.packageChecksum)}`, { method: "DELETE" });
  assert.equal(repeated.status, 200); assert.deepEqual(await repeated.json(), { discarded: false });
  const stale = await api.request(`${base(a.id)}/import?sessionId=${a.firstSession.id}&inspectionChecksum=${encodeURIComponent(receiptA.packageChecksum)}`, { method: "POST", body: Buffer.alloc(0) });
  assert.equal(stale.status, 409);
  // A successful replacement inspection of B consumes B's previous staged upload.
  const replacement = await inspect(b.id, pkgA.bytes);
  assert.notEqual(replacement.packageChecksum, receiptB.packageChecksum);
  assert.equal((await uploadDirectories(api)).length, 1);
  const discardReplacement = await api.request(`${base(b.id)}/inspect?inspectionChecksum=${encodeURIComponent(replacement.packageChecksum)}`, { method: "DELETE" });
  assert.equal(discardReplacement.status, 200); assert.deepEqual(await discardReplacement.json(), { discarded: true });
  await waitFor(async () => await uploadDirectories(api), names => names.length === 0);
  const replaced = await api.request(`${base(b.id)}/import?sessionId=${b.firstSession.id}&inspectionChecksum=${encodeURIComponent(receiptB.packageChecksum)}`, { method: "POST", body: Buffer.alloc(0) });
  assert.equal(replaced.status, 409);
});

test("R2-CAPI-011 a corrupt replacement leaves the project's valid inspection redeemable", async context => {
  const api = await apiFixture(context);
  const p = await project(api, "owned corrupt replacement");
  const base = `/api/projects/${p.id}/research-package`;
  const pkg = researchHistoryFixture();
  const inspected = await api.request(`${base}/inspect`, { method: "POST", body: Buffer.from(pkg.bytes) });
  assert.equal(inspected.status, 200, await inspected.clone().text());
  const receipt = await inspected.json() as { packageChecksum: string };
  const staged = await uploadDirectories(api);
  assert.equal(staged.length, 1);
  const damaged = Buffer.from(pkg.bytes);
  const crc = damaged.length - 8;
  damaged.writeUInt32LE((damaged.readUInt32LE(crc) ^ 1) >>> 0, crc);
  const refused = await api.request(`${base}/inspect`, { method: "POST", body: damaged });
  assert.equal(refused.status, 400, await refused.clone().text());
  assert.equal((await refused.json() as { code: string }).code, "RESEARCH_PACKAGE_INVALID");
  assert.deepEqual(await uploadDirectories(api), staged, "the rejected replacement left the valid staged upload in place");
  const imported = await api.request(`${base}/import?sessionId=${p.firstSession.id}&inspectionChecksum=${encodeURIComponent(receipt.packageChecksum)}`, { method: "POST", body: Buffer.alloc(0) });
  assert.equal(imported.status, 201, await imported.clone().text());
  await waitFor(async () => await uploadDirectories(api), names => names.length === 0);
});

test("R2-CAPI-009 startup sweeps leftover research-package uploads and leaves unrelated directories alone", async context => {
  const api = await apiFixture(context);
  const p = await project(api, "owned startup upload sweep");
  const uploadRoot = join(api.root, "research-package-uploads");
  const base = `/api/projects/${p.id}/research-package`;
  await api.stop();
  await mkdir(join(uploadRoot, "research-package-inspect-crashed"), { recursive: true });
  await mkdir(join(uploadRoot, "research-package-import-crashed"), { recursive: true });
  await mkdir(join(uploadRoot, "owned-unrelated"), { recursive: true });
  await writeFile(join(uploadRoot, "research-package-inspect-crashed", "package.sdresearch"), Buffer.from("partial inspection"));
  await writeFile(join(uploadRoot, "research-package-import-crashed", "package.sdresearch"), Buffer.from("partial import"));
  await api.start();
  await waitFor(async () => await uploadDirectories(api), names => !names.includes("research-package-inspect-crashed") && !names.includes("research-package-import-crashed"));
  assert.deepEqual(await uploadDirectories(api), ["owned-unrelated"]);
  const pkg = researchHistoryFixture();
  const inspected = await api.request(`${base}/inspect`, { method: "POST", body: Buffer.from(pkg.bytes) });
  assert.equal(inspected.status, 200, await inspected.clone().text());
  const receipt = await inspected.json() as { packageChecksum: string };
  const imported = await api.request(`${base}/import?sessionId=${p.firstSession.id}&inspectionChecksum=${encodeURIComponent(receipt.packageChecksum)}`, { method: "POST", body: Buffer.alloc(0) });
  assert.equal(imported.status, 201, await imported.clone().text());
  await waitFor(async () => await uploadDirectories(api), names => names.filter(name => name !== "owned-unrelated").length === 0);
  assert.deepEqual(await uploadDirectories(api), ["owned-unrelated"]);
});

test("R2-CAPI-010 HTTP shutdown sweeps staged uploads and invalidates their cached inspection receipts", async context => {
  const api = await apiFixture(context);
  const p = await project(api, "owned shutdown upload sweep");
  const base = `/api/projects/${p.id}/research-package`;
  const pkg = researchHistoryFixture();
  const inspected = await api.request(`${base}/inspect`, { method: "POST", body: Buffer.from(pkg.bytes) });
  assert.equal(inspected.status, 200, await inspected.clone().text());
  const receipt = await inspected.json() as { packageChecksum: string };
  assert.equal((await uploadDirectories(api)).length, 1);
  await api.stop();
  assert.deepEqual(await uploadDirectories(api), [], "server shutdown removes staged inspection and import uploads");
  await api.start();
  const stale = await api.request(`${base}/import?sessionId=${p.firstSession.id}&inspectionChecksum=${encodeURIComponent(receipt.packageChecksum)}`, { method: "POST", body: Buffer.alloc(0) });
  assert.equal(stale.status, 409);
  await waitFor(async () => await uploadDirectories(api), names => names.length === 0);
  const retried = await api.request(`${base}/inspect`, { method: "POST", body: Buffer.from(pkg.bytes) });
  assert.equal(retried.status, 200, await retried.clone().text());
  const fresh = await retried.json() as { packageChecksum: string };
  const imported = await api.request(`${base}/import?sessionId=${p.firstSession.id}&inspectionChecksum=${encodeURIComponent(fresh.packageChecksum)}`, { method: "POST", body: Buffer.alloc(0) });
  assert.equal(imported.status, 201, await imported.clone().text());
  await waitFor(async () => await uploadDirectories(api), names => names.length === 0);
});
