import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { ProvenanceRecorder } from "@sciencediscovery/provenance";
import { proxyFetch } from "@sciencediscovery/data-source";
import type { ArtifactJob } from "@sciencediscovery/schema";
import { apiFixture, ownedHttp } from "./http.fixture.js";
import { seedInterruptedDownload } from "./download.fixture.js";
import { waitFor } from "./native-artifact.fixture.js";

test("R2-SVC-022 cancelling across the real file rename and artifact registration barrier never reverses an acknowledged terminal outcome", async context => {
  const bytes = Buffer.from(`%PDF-1.4\n${"owned commit bytes\n".repeat(2000)}`);
  let holdBody = false, requestSeen = false, releaseBody: (() => void) | undefined;
  const source = await ownedHttp((request, response) => {
    const offset = Number(request.headers.range?.match(/bytes=(\d+)-/)?.[1] ?? 0); requestSeen = true;
    response.writeHead(offset ? 206 : 200, { "content-type": "application/pdf", "content-length": bytes.length - offset, ...(offset ? { "content-range": `bytes ${offset}-${bytes.length - 1}/${bytes.length}` } : {}) });
    const finish = () => { if (!response.destroyed) response.end(bytes.subarray(offset)); };
    if (holdBody) { response.flushHeaders(); releaseBody = finish; } else finish();
  }); context.after(source.close);
  const api = await apiFixture(context, {}, { connectorFetch: (_input, init) => proxyFetch(source.url, init) });
  await api.stop(); const seeded = await seedInterruptedDownload(api.root, bytes, "running", 128);
  const original = ProvenanceRecorder.prototype.registerWorkspaceArtifact;
  let arrived = false; let release!: () => void; const held = new Promise<void>(done => { release = done; });
  ProvenanceRecorder.prototype.registerWorkspaceArtifact = async function(input) {
    if (input.sessionId === seeded.session.id) { arrived = true; await held; }
    return original.call(this, input);
  };
  context.after(() => { release(); ProvenanceRecorder.prototype.registerWorkspaceArtifact = original; });
  try {
    await api.start(); await waitFor(async () => arrived, Boolean);
    assert.deepEqual(await readFile(seeded.final), bytes, "rename committed actual final bytes before the real provenance write");
    const path = `/api/sessions/${seeded.session.id}/mcp/artifact-jobs/${seeded.job.id}`;
    const cancelled = await api.json(`${path}/cancel`, {}, "POST"); const responseBody = await cancelled.json() as ArtifactJob;
    release();
    const terminal = await waitFor(async () => await (await api.request(path)).json() as ArtifactJob, value => ["completed", "failed"].includes(value.state));
    if (responseBody.state === "cancelled") assert.equal(terminal.state, "cancelled", "an acknowledged cancellation cannot later become completed");
    else { assert.equal(cancelled.status, 409); assert.equal(terminal.state, "completed"); }
    assert.equal(terminal.state, "completed");
    const artifacts = await (await api.request(`/api/sessions/${seeded.session.id}/artifacts`)).json() as unknown[]; assert.equal(artifacts.length, 1);
    assert.equal((await (await api.json(`${path}/cancel`, {}, "POST")).json() as ArtifactJob).state, "completed");
    await api.stop(); await api.start(); assert.equal((await (await api.request(path)).json() as ArtifactJob).state, "completed");
    assert.equal((await (await api.request(`/api/sessions/${seeded.session.id}/artifacts`)).json() as unknown[]).length, 1);
  } finally { release(); ProvenanceRecorder.prototype.registerWorkspaceArtifact = original; }
  await api.stop(); holdBody = true; requestSeen = false;
  const before = await seedInterruptedDownload(api.root, bytes, "running", 128); await api.start(); await waitFor(async () => requestSeen, Boolean);
  const path = `/api/sessions/${before.session.id}/mcp/artifact-jobs/${before.job.id}`;
  const cancel = await api.json(`${path}/cancel`, {}, "POST"); assert.equal(cancel.status, 200); assert.equal((await cancel.json() as ArtifactJob).state, "cancelled");
  releaseBody?.(); await assert.rejects(access(before.final), { code: "ENOENT" });
  assert.deepEqual(await (await api.request(`/api/sessions/${before.session.id}/artifacts`)).json(), []);
  await api.stop(); await api.start(); assert.equal((await (await api.request(path)).json() as ArtifactJob).state, "cancelled");
});
