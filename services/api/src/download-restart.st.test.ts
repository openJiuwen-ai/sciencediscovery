import { requireValue, responseJson } from "../../../test/helpers/st-assertions.js";
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { CasStore } from "@sciencediscovery/cas";
import type { ArtifactJob, ScientificArtifact, ScientificArtifactVersion } from "@sciencediscovery/schema";
import { ownedHttp } from "./http.fixture.js";
import { seedInterruptedDownload } from "./download.fixture.js";
import { startRound2ApiProcess } from "./api-process.fixture.js";
import { waitFor } from "./native-artifact.fixture.js";

test("R2-SVC-011 independent restarted API processes resume partial PDF bytes through real HTTP206 and ignored Range200", { timeout: 240000 }, async context => {
  const bytes = Buffer.from(`%PDF-1.4\n${"owned source bytes\n".repeat(20000)}`), prefix = 3072;
  for (const [state, range] of [["running", true], ["verifying", false]] as const) {
    const root = await mkdtemp(join(tmpdir(), "round2-download-restart-"));
    const seen: Array<string | undefined> = [];
    const http = await ownedHttp((request, response) => {
      seen.push(request.headers.range);
      const offset = range && request.headers.range ? Number(request.headers.range.match(/bytes=(\d+)-/)?.[1]) : 0;
      response.writeHead(offset ? 206 : 200, { "content-type": "application/pdf", "content-length": bytes.length - offset, ...(offset ? { "content-range": `bytes ${offset}-${bytes.length - 1}/${bytes.length}` } : {}) }); response.end(bytes.subarray(offset));
    });
    let processApi: Awaited<ReturnType<typeof startRound2ApiProcess>> | undefined;
    try {
      // The first independent API writes its installation; it is then terminated.
      const initial = await startRound2ApiProcess(root, http.url); const initialPid = initial.pid;
      assert.equal((await initial.request("/api/projects")).status, 200); await initial.stop();
      const seeded = await seedInterruptedDownload(root, bytes, state, prefix);
      processApi = await startRound2ApiProcess(root, http.url); assert.notEqual(processApi.pid, initialPid);
      const path = `/api/sessions/${seeded.session.id}/mcp/artifact-jobs/${seeded.job.id}`;
      const job = await waitFor(async () => await responseJson<ArtifactJob>((await requireValue(processApi, "processApi").request(path))), value => ["completed", "failed"].includes(value.state), 30000);
      assert.equal(job.state, "completed", JSON.stringify(job)); assert.equal(job.actualChecksum, `sha256:${createHash("sha256").update(bytes).digest("hex")}`);
      assert.deepEqual(seen, range ? [`bytes=${prefix}-`] : [`bytes=${prefix}-`, undefined]);
      assert.deepEqual(await readFile(seeded.final), bytes); await assert.rejects(access(seeded.staging), { code: "ENOENT" });
      const artifacts = await (await processApi.request(`/api/sessions/${seeded.session.id}/artifacts`)).json() as ScientificArtifact[]; assert.equal(artifacts.length, 1);
      const versions = await (await processApi.request(`/api/sessions/${seeded.session.id}/artifacts/${artifacts[0]!.id}/versions`)).json() as ScientificArtifactVersion[]; assert.equal(versions.length, 1); assert.deepEqual(await new CasStore(root).read(versions[0]!.content.hash), bytes);
      await processApi.stop(); processApi = await startRound2ApiProcess(root, http.url);
      assert.equal((await (await processApi.request(path)).json() as ArtifactJob).state, "completed"); assert.equal(seen.length, range ? 1 : 2);
    } finally { await processApi?.stop(); await http.close(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  }
});
