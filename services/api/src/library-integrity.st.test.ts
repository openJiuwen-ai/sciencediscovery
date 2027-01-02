import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentApiFixture } from "../../../test/helpers/agent-api-fixture.js";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ServerResponse } from "node:http";
import type { SessionRun, SkillLibraryVersion } from "@sciencediscovery/schema";
import { SessionStore } from "./store.js";
import { ownedHttp } from "./http.fixture.js";

test("R2-SVC-026 published pinned packages reject valid altered bytes on historical HTTP reads and before a queued Agent reaches its model", { timeout: 90_000 }, async context => {
  for (const changedPath of ["SKILL.md", "resources/notes.txt"]) {
    let released = false; const held: ServerResponse[] = []; const prompts: string[] = [];
    const finish = (response: ServerResponse) => { if (!response.destroyed && !response.writableEnded) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ id: "owned-library", object: "chat.completion.chunk", model: "owned-library-model", choices: [{ index: 0, delta: { role: "assistant", content: "Owned library task finished." }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    } };
    const model = await ownedHttp(async (request, response) => {
      let input = ""; for await (const chunk of request) input += chunk;
      if ((JSON.parse(input) as { stream?: boolean }).stream === false) { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: '{"title":"Owned library boundary"}' }, finish_reason: "stop" }] })); return; }
      prompts.push(input); if (released) finish(response); else held.push(response);
    }); context.after(async () => { released = true; held.forEach(finish); await model.close(); });
    const api = await agentApiFixture(context, { model: "owned-library-model", token: "owned-library-token" });
    const skillId = "owned-pinned-skill", libraryId = "owned-integrity-library";
    const packageBody = (instructions: string) => ({ files: [
      { path: "SKILL.md", content: `---\nname: ${skillId}\ndescription: Owned pinned package integrity fixture.\nmetadata:\n  version: 1.0.0\n---\n\n${instructions}\n` },
      { path: "resources/notes.txt", content: "Original owned resource bytes.\n" },
    ] });
    assert.equal((await api.json("/api/skill-libraries", { id: libraryId, name: "Owned integrity library" }, "POST")).status, 201);
    let baseVersionId: string | undefined;
    const commit = async (instructions: string) => {
      const response = await api.json(`/api/skill-libraries/${libraryId}/versions`, { baseVersionId, author: { kind: "user" }, operations: [{ type: "upsert", package: packageBody(instructions) }] }, "POST");
      assert.equal(response.status, 201, await response.clone().text()); const version = (await response.json() as { version: SkillLibraryVersion }).version; baseVersionId = version.id; return version;
    };
    const pinned = await commit("Use ORIGINAL_OWNED_PINNED_INSTRUCTIONS.");
    await commit("Use LEGITIMATE_NEW_HEAD_INSTRUCTIONS.");
    const fileUrl = `/api/skill-libraries/${libraryId}/versions/${pinned.id}/skills/${skillId}/files/${changedPath}`;
    const originalResponse = await api.request(fileUrl); assert.equal(originalResponse.status, 200); const originalPublic = await originalResponse.json();
    const projectResponse = await api.json("/api/projects", { name: "owned pinned queue" }, "POST"); assert.equal(projectResponse.status, 201);
    const project = await projectResponse.json() as { id: string; firstSession: { id: string } };
    await api.stop(); const store = new SessionStore(api.root); await store.load();
    const profile = await store.createModel({ name: "owned library model", model: "owned-library-model", apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: "owned-library-token", baseUrl: `${model.url}/v1` });
    await store.replaceGlobalSettings({ modelId: profile.id });
    await store.replaceSessionSettings(project.firstSession.id, { enabledSkillLibraries: [{ libraryId, versionId: pinned.id }] });
    assert.equal(store.getSessionSettings(project.firstSession.id).effective.enabledSkillLibraries[0]?.versionId, pinned.id);
    store.close(); await api.start();
    const runPath = `/api/sessions/${project.firstSession.id}/runs`;
    const get = async (id: string) => await (await api.request(`${runPath}/${id}`)).json() as SessionRun;
    const wait = async (predicate: () => Promise<boolean>) => { const deadline = Date.now() + 15_000; while (Date.now() < deadline) { if (await predicate()) { return; } await new Promise(done => setTimeout(done, 25)); } throw new Error("owned queue did not settle"); };
    const enqueue = async (content: string) => { const response = await api.json(runPath, { content }, "POST"); assert.equal(response.status, 201, await response.clone().text()); return await response.json() as SessionRun; };
    const blocker = await enqueue("Hold the owned library blocker"); await wait(async () => held.length > 0 && (await get(blocker.id)).status === "running");
    const needle = "owned-pinned-skill queued integrity target";
    const queued = await enqueue(needle); assert.equal(queued.status, "queued");
    assert.deepEqual(queued.skillLibraryRefs?.map(ref => [ref.libraryId, ref.versionId, ref.contentHash]), [[libraryId, pinned.id, pinned.contentHash]]);
    const hash = pinned.skills[0]!.hash;
    const file = resolve(api.root, "skill-libraries", "packages", "sha256", hash.slice(0, 2), hash, "package", changedPath);
    const original = await readFile(file); await writeFile(file, changedPath === "SKILL.md" ? original.toString().replace("ORIGINAL_OWNED_PINNED_INSTRUCTIONS", "ALTERED_OWNED_PINNED_INSTRUCTIONS") : "Altered owned resource bytes.\n");
    try {
      const changed = await api.request(fileUrl); assert.equal(changed.status, 400, await changed.clone().text()); assert.match((await changed.json() as { error: string }).error, /hash|integrity/i);
      released = true; held.forEach(finish);
      await wait(async () => !["queued", "running", "blocked"].includes((await get(queued.id)).status));
      const rejected = await get(queued.id); assert.equal(rejected.status, "failed"); assert.match(JSON.stringify(rejected), /hash|integrity/i);
      assert.ok(!prompts.some(prompt => prompt.includes(needle)), "tampered pinned task cannot reach the model");
    } finally {
      released = true; held.forEach(finish);
      await wait(async () => [blocker, queued].every(Boolean) && !(await Promise.all([get(blocker.id), get(queued.id)])).some(row => ["queued", "running", "blocked"].includes(row.status)));
      await writeFile(file, original);
    }
    assert.deepEqual(await (await api.request(fileUrl)).json(), originalPublic);
    const healthy = await enqueue("owned-pinned-skill intact retry"); await wait(async () => !["queued", "running", "blocked"].includes((await get(healthy.id)).status)); assert.equal((await get(healthy.id)).status, "completed");
    await api.stop(); await api.start(); assert.deepEqual(await (await api.request(fileUrl)).json(), originalPublic);
  }
});
