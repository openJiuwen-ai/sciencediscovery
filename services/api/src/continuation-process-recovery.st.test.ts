import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createResearchPackage, importResearchPackage } from "@sciencediscovery/research-package";
import type { ResearchContinuationOperation, Session } from "@sciencediscovery/schema";
import { researchHistoryFixture } from "../../../test/support/research-package.fixture.js";
import { apiFixture } from "./http.fixture.js";
import { startRound2ApiProcess } from "./api-process.fixture.js";
import { waitFor } from "./native-artifact.fixture.js";

test("R2-EVR-002 a real API crash after research copies are published but before the operation receipt recovers one durable continuation entry", { timeout: 240000 }, async context => {
  const api = await apiFixture(context);
  const response = await api.json("/api/projects", { name: "owned interrupted continuation" }, "POST"); assert.equal(response.status, 201);
  const project = await response.json() as { id: string; firstSession: { id: string } };
  const sourceId = project.firstSession.id;
  const history = importResearchPackage(researchHistoryFixture().bytes);
  // This scenario owns no graph dependency: export a valid history package
  // without the optional Science Memory snapshot, rather than accepting a
  // partial graph restore as a resumable source.
  const { memoryGraph: _memoryGraph, ...records } = history.records as Record<string, unknown>;
  const pkg = createResearchPackage({ source: history.manifest.source, records, objects: [...history.objects].map(([path, bytes]) => ({ path, bytes })) });
  assert.notEqual(sourceId, "fixture-session");
  const imported = await api.request(`/api/projects/${project.id}/research-package/import?sessionId=${sourceId}`, { method: "POST", body: Buffer.from(pkg.bytes) }); assert.equal(imported.status, 201, await imported.clone().text());
  const beforeSource = await (await api.request(`/api/sessions/${sourceId}`)).json() as Session;
  assert.equal(beforeSource.researchSnapshot?.role, "imported_snapshot"); assert.equal(beforeSource.researchSnapshot.state, "ready");
  await api.stop();
  const marker = join(api.root, "owned-ready-receipt-barrier.json");
  let child = await startRound2ApiProcess(api.root, "http://127.0.0.1:1", api.config, marker);
  const requestId = randomUUID(); const body = JSON.stringify({ requestId });
  const continuation = (processApi: typeof child) => processApi.request(`/api/sessions/${sourceId}/research-continuations`, { method: "POST", headers: { "content-type": "application/json" }, body });
  const readCatalog = () => {
    const db = new DatabaseSync(join(api.root, "catalog.sqlite"), { readOnly: true });
    try { return JSON.parse((db.prepare("SELECT json FROM catalog_state WHERE id=1").get() as { json: string }).json) as { sessions: Session[] }; } finally { db.close(); }
  };
  try {
    const started = await continuation(child); assert.equal(started.status, 202, `${await started.clone().text()}; snapshot=${JSON.stringify(beforeSource.researchSnapshot)}`); const operation = await started.json() as ResearchContinuationOperation; assert.equal(operation.state, "copying");
    await waitFor(async () => await readFile(marker, "utf8").catch(error => { if (error.code === "ENOENT") { return ""; } throw error; }), text => Boolean(text), 45000);
    const finalReceipt = JSON.parse(await readFile(marker, "utf8")) as ResearchContinuationOperation;
    const savedOperation = JSON.parse(await readFile(join(api.root, "research-continuations", `${operation.id}.json`), "utf8")) as ResearchContinuationOperation; assert.equal(savedOperation.state, "copying");
    const published = readCatalog().sessions.filter(session => session.researchSnapshot?.operationId === operation.id);
    assert.ok(published.length > 0); assert.ok(published.every(session => session.researchSnapshot?.state === "ready")); assert.ok(published.every(session => session.researchSnapshot?.sourceSnapshotSessionId !== sourceId));
    const oldPid = child.pid; await child.stop(); child = await startRound2ApiProcess(api.root, "http://127.0.0.1:1", api.config); assert.notEqual(child.pid, oldPid);
    const recoveredResponse = await child.request(`/api/sessions/${sourceId}/research-continuations/${operation.id}`); assert.equal(recoveredResponse.status, 200);
    const recovered = await recoveredResponse.json() as ResearchContinuationOperation;
    assert.equal(recovered.state, "ready", JSON.stringify(recovered)); assert.equal(recovered.entrySessionId, finalReceipt.entrySessionId);
    assert.deepEqual(recovered.sessionIds?.slice().sort(), finalReceipt.sessionIds?.slice().sort());
    const retry = await continuation(child); assert.equal(retry.status, 202); assert.deepEqual(await retry.json(), recovered);
    assert.deepEqual(readCatalog().sessions.filter(session => session.researchSnapshot?.operationId === operation.id).map(session => session.id).sort(), published.map(session => session.id).sort());
    const source = await (await child.request(`/api/sessions/${sourceId}`)).json() as Session; assert.deepEqual(source.researchSnapshot, beforeSource.researchSnapshot);
    const copy = await (await child.request(`/api/sessions/${recovered.entrySessionId}`)).json() as Session; assert.equal(copy.researchSnapshot?.role, "research_copy"); assert.equal(copy.researchSnapshot.state, "ready");
    assert.equal((await child.request(`/api/sessions/${sourceId}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"content":"Cannot mutate the source evidence"}' })).status, 409);
  } finally { await child.stop(); }
});
