import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CasStore } from "@sciencediscovery/cas";
import { SessionStore } from "./store.js";
import { round2Config } from "./http.fixture.js";
const exec = promisify(execFile);

test("R2-STORE-001 real API startup bounds exhausted version repair and preserves catalog bytes and version identity", async context => {
  for (const values of [[1, 1, 1], [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER - 1], [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]]) {
    const root = await mkdtemp(resolve(tmpdir(), "round2-api-version-startup-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const store = new SessionStore(root); await store.load();
    const project = await store.createProject("owned startup fixture");
    const session = await store.createSession(project.id, "legacy versions", {}, {}, { allowUnconfiguredModel: true });
    const published = [];
    for (let index = 0; index < values.length; index++) published.push(await store.createArtifactVersion({
      sessionId: session.id, logicalName: "counts.csv", kind: "dataset", mediaType: "text/csv",
      content: await new CasStore(root).put(`owned,version,${index}\n`),
    }));
    store.close();
    const db = new DatabaseSync(resolve(root, "catalog.sqlite"));
    const readCatalog = () => (db.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string }).json;
    const catalog = JSON.parse(readCatalog()); catalog.artifactVersions.forEach((entry: { version: number }, index: number) => { assert.ok(index < values.length); entry.version = values[index]!; });
    db.prepare("UPDATE catalog_state SET json = ? WHERE id = 1").run(JSON.stringify(catalog));
    const before = readCatalog(); db.close();
    const program = `import { createApiServer, closeApiServer } from ${JSON.stringify(new URL("./http/index.ts", import.meta.url).href)};
      import { offlineMcpTransport } from ${JSON.stringify(new URL("./mcp/offline-transport.fixture.ts", import.meta.url).href)};
      const server = createApiServer(${JSON.stringify(round2Config(root))}, { mcpTransport: offlineMcpTransport });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      try {
        const origin = 'http://127.0.0.1:' + server.address().port;
        const request = path => fetch(origin+path, { headers: {authorization:'Bearer owned-control-token'}, signal: AbortSignal.timeout(6000) });
        const response = await request(${JSON.stringify(`/api/sessions/${session.id}/artifacts/${published[0]!.artifact.id}/versions`)});
        const body = await response.json(); const contents = [];
        if(response.status===200) for(const version of body) contents.push({id:version.id, text:await (await request('/api/sessions/${session.id}/artifact-versions/'+version.id+'/content')).text()});
        const health = await request('/health');
        console.log('ROUND2_RESULT='+JSON.stringify({status:response.status, body, contents, health:await health.json()}));
      } finally { await closeApiServer(server); }`;
    const run = async () => {
      const { stdout } = await exec(process.execPath, ["--import", "tsx", "--input-type=module", "-e", program], { timeout: 15_000 });
      return JSON.parse(stdout.split("\n").find(line => line.startsWith("ROUND2_RESULT="))!.slice("ROUND2_RESULT=".length));
    };
    const result = await run();
    if (values[0] === Number.MAX_SAFE_INTEGER) {
      assert.equal(result.status, 503); assert.equal(result.health.liveness, "unavailable");
      const disk = new DatabaseSync(resolve(root, "catalog.sqlite"));
      assert.equal((disk.prepare("SELECT json FROM catalog_state WHERE id=1").get() as { json: string }).json, before); disk.close();
      // The public API reports availability; the precise migration cause is
      // checked by the supporting storage regression, without leaking internals.
    } else {
      assert.equal(result.status, 200);
      const rows = result.body as Array<{ id: string; version: number; content: { hash: string } }>;
      assert.equal(new Set(rows.map(row => row.version)).size, values.length);
      assert.ok(rows.every(row => Number.isSafeInteger(row.version) && row.version > 0));
      assert.deepEqual(rows.map(row => [row.id, row.content.hash]).sort(), published.map(row => [row.version.id, row.version.content.hash]).sort());
      assert.deepEqual(result.contents.map((row: { id: string; text: string }) => [row.id, row.text]).sort(), published.map((row, index) => [row.version.id, `owned,version,${index}\n`]).sort());
      assert.deepEqual((await run()).body, result.body, "second real API startup does not renumber again");
    }
  }
});
