// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Project, ScientificArtifact, Session, WorkbenchSearchResponse } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { apiFixture } from "./http.fixture.js";

const { test } = createTest(import.meta.url, { runtimeCaseTags: true,
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

type Api = Awaited<ReturnType<typeof apiFixture>>;
type CreatedProject = Project & { firstSession: Session };

async function json<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function project(api: Api, name: string) {
  return json<CreatedProject>(await api.json("/api/projects", { name }, "POST"), 201);
}

async function search(api: Api, q: string, options: Record<string, string> = {}) {
  return json<WorkbenchSearchResponse>(await api.request("/api/search?" + new URLSearchParams({ q, ...options })));
}

async function upload(api: Api, sessionId: string, name: string, contents: string) {
  const form = new FormData();
  form.append("files", new Blob([contents], { type: "text/markdown" }), name);
  const response = await api.request(`/api/sessions/${sessionId}/workspace/upload?conflict=overwrite`, { method: "POST", body: form });
  assert.equal(response.status, 201, await response.text());
}

async function artifacts(api: Api, projectId: string) {
  return json<ScientificArtifact[]>(await api.request(`/api/projects/${projectId}/artifacts`));
}

function byKind(result: WorkbenchSearchResponse, kind: "project" | "session" | "artifact") {
  return result.results.filter(row => row.kind === kind);
}

async function reopen(api: Api) {
  await api.stop();
  await api.start();
}

test("renaming a project changes inherited search matches without changing stable artifact and session identities", async t => {
  const api = await apiFixture(t);
  const owner = await project(api, "Sundial research workspace");
  await upload(api, owner.firstSession.id, "constraints.md", "Keep the persistent reference.");
  const before = await search(api, "sundial");
  assert.equal(before.total, 3);
  await json(await api.json(`/api/projects/${owner.id}`, { name: "Equinox research workspace" }, "PATCH"));
  await reopen(api);
  assert.equal((await search(api, "sundial")).total, 0);
  const after = await search(api, "equinox");
  assert.deepEqual(after.results.map(row => row.id), before.results.map(row => row.id));
  assert.ok(after.results.every(row => row.projectName === "Equinox research workspace"));
  assert.equal(byKind(after, "artifact")[0]?.detail, "Equinox research workspace / " + owner.firstSession.title + " · user_upload");
});

test("artifact search retains its recorded origin title when the live session title is changed", async t => {
  const api = await apiFixture(t);
  const owner = await project(api, "Project for search projection");
  const session = owner.firstSession.id;
  await json(await api.json(`/api/sessions/${session}`, { title: "Archived observing rubric" }, "PATCH"));
  await upload(api, session, "instrument.md", "Exposure notes.");
  const artifactId = byKind(await search(api, "observing rubric"), "artifact")[0]?.id;
  assert.ok(artifactId);
  await json(await api.json(`/api/sessions/${session}`, { title: "Current instrument calibration" }, "PATCH"));
  const byOldTitle = await search(api, "observing rubric");
  assert.deepEqual(byOldTitle.results.map(row => row.id), [artifactId]);
  assert.equal(byOldTitle.results[0]?.sessionTitle, "Current instrument calibration");
  assert.deepEqual((await search(api, "current instrument calibration")).results.map(row => row.id), [`session:${session}`]);
});

test("search keeps a surviving project artifact findable after the creating session is deleted", async t => {
  const api = await apiFixture(t);
  const owner = await project(api, "Project for a surviving appendix");
  const session = owner.firstSession.id;
  await upload(api, session, "retained-appendix.md", "Stored appendix.");
  const row = byKind(await search(api, "retained-appendix"), "artifact")[0];
  assert.equal(row?.sessionId, session);
  await json(await api.json(`/api/sessions/${session}`, { confirmationId: session }, "DELETE"));
  await reopen(api);
  const retained = byKind(await search(api, "retained-appendix"), "artifact");
  assert.deepEqual(retained.map(value => value.id), [row?.id]);
  assert.equal(retained[0]?.sessionId, undefined);
  assert.match(retained[0]?.detail ?? "", /Deleted Session/);
});

test("deleting one same-named artifact preserves search navigation and downloadable bytes in the other project", async t => {
  const api = await apiFixture(t);
  const left = await project(api, "Project for left measurement");
  const right = await project(api, "Project for right measurement");
  await upload(api, left.firstSession.id, "scope-calibration.md", "Left calibration.");
  await upload(api, right.firstSession.id, "scope-calibration.md", "Right calibration.");
  const [leftArtifact, rightArtifact] = await Promise.all([artifacts(api, left.id), artifacts(api, right.id)]);
  assert.deepEqual(new Set(byKind(await search(api, "scope-calibration"), "artifact").map(row => row.id)),
    new Set([`artifact:${leftArtifact[0]!.id}`, `artifact:${rightArtifact[0]!.id}`]));
  await json(await api.request(`/api/projects/${left.id}/artifacts/${leftArtifact[0]!.id}`, { method: "DELETE" }));
  await reopen(api);
  const results = byKind(await search(api, "scope-calibration"), "artifact");
  assert.deepEqual(results.map(row => [row.id, row.projectId]), [[`artifact:${rightArtifact[0]!.id}`, right.id]]);
  const versions = await json<Array<{ id: string }>>(await api.request(`/api/projects/${right.id}/artifacts/${rightArtifact[0]!.id}/versions`));
  const content = await api.request(`/api/projects/${right.id}/artifact-versions/${versions[0]!.id}/content`);
  assert.equal(content.status, 200);
  assert.equal(await content.text(), "Right calibration.");
});

test("overwriting upload bytes maintains one search row and resolves the new version after restart", async t => {
  const api = await apiFixture(t);
  const owner = await project(api, "Persistent observation site");
  const session = owner.firstSession.id;
  await upload(api, session, "revision-appendix.md", "Initial observations.");
  const before = await search(api, "revision-appendix");
  assert.equal(before.total, 1);
  await upload(api, session, "revision-appendix.md", "Revised observations.");
  await reopen(api);
  const after = await search(api, "revision-appendix");
  assert.deepEqual(after.results.map(row => row.id), before.results.map(row => row.id));
  const artifact = (await artifacts(api, owner.id))[0]!;
  const versions = await json<Array<{ id: string }>>(await api.request(`/api/projects/${owner.id}/artifacts/${artifact.id}/versions`));
  const bytes = await Promise.all(versions.map(async version => {
    const content = await api.request(`/api/projects/${owner.id}/artifact-versions/${version.id}/content`);
    assert.equal(content.status, 200);
    return content.text();
  }));
  assert.deepEqual(new Set(bytes), new Set(["Initial observations.", "Revised observations."]));
});

test("an archive hides real transcript-body hits while the restored conversation makes its original snippet visible again", { tags: ["agent:required"] }, async t => {
  const fixture = await agentArtifactFixture(t);
  const { api, sessionId } = fixture;
  await json(await api.json(`/api/sessions/${sessionId}`, { title: "Owned workbench session" }, "PATCH"));
  const submitted = await fixture.start("The interior waypoint is Juniper Meridian.");
  assert.equal((await fixture.settle(submitted)).status, "completed");
  const query = "juniper meridian";
  const live = await search(api, query);
  assert.deepEqual(live.results.map(row => row.sessionId), [sessionId]);
  assert.match(live.results[0]?.snippet ?? "", /Juniper Meridian/);
  await json(await api.json(`/api/sessions/${sessionId}/archive`, {}, "POST"));
  assert.deepEqual((await search(api, query)).results, []);
  const archived = byKind(await search(api, sessionId), "session")[0];
  assert.equal(archived?.archived, true);
  assert.equal(archived?.snippet, undefined);
  await reopen(api);
  assert.deepEqual((await search(api, query)).results, []);
  await json(await api.json(`/api/sessions/${sessionId}/restore`, {}, "POST"));
  const restored = await search(api, query);
  assert.deepEqual(restored.results.map(row => [row.sessionId, row.snippet, row.archived]), [[sessionId, live.results[0]?.snippet, undefined]]);
});

test("a damaged transcript leaves workbench search usable and reappears after an on-disk repair without an API restart", { tags: ["agent:required"] }, async t => {
  const fixture = await agentArtifactFixture(t);
  const { api, sessionId } = fixture;
  const other = await project(api, "Vernal compass visible project");
  const run = await fixture.start("Exactly this transcript has a vernal compass note.");
  assert.equal((await fixture.settle(run)).status, "completed");
  const transcript = resolve(api.root, "messages", `${sessionId}.json`);
  const original = await readFile(transcript);
  const query = "vernal compass";
  const before = await search(api, query);
  assert.ok(before.results.some(row => row.sessionId === sessionId && row.snippet?.includes(query)));
  await writeFile(transcript, Buffer.from('{"incomplete":'));
  const during = await search(api, query);
  assert.ok(during.results.some(row => row.id === `project:${other.id}`));
  assert.ok(!during.results.some(row => row.sessionId === sessionId));
  const recoveredPath = transcript + ".test-recovered";
  await writeFile(recoveredPath, original);
  await rename(recoveredPath, transcript);
  assert.deepEqual((await search(api, query)).results, before.results);
});

test("only exact id lookups bypass other live transcript reads, even when a related partial id matches", { tags: ["agent:required"] }, async t => {
  const fixture = await agentArtifactFixture(t);
  const { api, sessionId } = fixture;
  const target = await project(api, "Unrelated searchable item");
  const id = target.firstSession.id;
  const run = await fixture.start(`We recorded the reference number ${id} in the signed log.`);
  assert.equal((await fixture.settle(run)).status, "completed");
  const exact = await search(api, id.toUpperCase());
  assert.deepEqual(exact.results.map(row => row.id), [`session:${id}`]);
  const partial = await search(api, id.slice(0, -4));
  assert.deepEqual(new Set(partial.results.map(row => row.sessionId)), new Set([sessionId, id]));
  assert.ok(partial.results.find(row => row.sessionId === sessionId)?.snippet?.includes(id));
});

test("search pages from the persistent catalog agree on the total and do not repeat results across the terminal offset", async t => {
  const api = await apiFixture(t);
  const owner = await project(api, "Polar route chronology");
  await upload(api, owner.firstSession.id, "polar-logbook.md", "Arrival within two hours.");
  const first = await search(api, "polar", { limit: "2" });
  await reopen(api);
  const last = await search(api, "polar", { limit: "2", offset: "2" });
  const exhausted = await search(api, "polar", { limit: "2", offset: "3" });
  assert.deepEqual(first.results.map(row => row.kind), ["project", "session"]);
  assert.deepEqual(last.results.map(row => row.kind), ["artifact"]);
  assert.deepEqual([first.total, last.total, exhausted.total], [3, 3, 3]);
  assert.deepEqual([first.hasMore, last.hasMore, exhausted.hasMore], [true, false, false]);
  assert.deepEqual(exhausted.results, []);
  assert.equal(new Set([...first.results, ...last.results].map(row => row.id)).size, 3);
});

test("form-encoded query punctuation and non-ASCII case folding identify only the complete title", async t => {
  const api = await apiFixture(t);
  const match = await project(api, "实验室 Δ calibration A+B & final");
  await project(api, "实验室 δ calibration A B & final");
  await project(api, "实验室 Δ calibration A+B and final");
  const result = await search(api, "   实验室 δ calibration a+b & final   ");
  assert.deepEqual(result.results.map(row => row.id), [`project:${match.id}`, `session:${match.firstSession.id}`]);
  assert.equal(result.total, 2);
});

test("searching a title across the two-hundred-character query boundary uses the entire supported prefix", async t => {
  const api = await apiFixture(t);
  const owner = await project(api, "Project for long filenames");
  const prefix = "a".repeat(199) + "x";
  await upload(api, owner.firstSession.id, prefix + "c.md", "Matching local report.");
  await upload(api, owner.firstSession.id, "a".repeat(199) + "yc.md", "Keep distinct.");
  const result = await search(api, prefix + " not part of the query prefix");
  assert.deepEqual(byKind(result, "artifact").map(row => row.path), [prefix + "c.md"]);
});

test("a text-file body alone yields a scoped workbench artifact hit and remains available through project artifact content", async t => {
  const api = await apiFixture(t);
  const owner = await project(api, "Measurement isolation workspace");
  const contents = "Opaque worksheet observation marker x81.";
  await upload(api, owner.firstSession.id, "operating-notes.md", contents);
  const artifact = (await artifacts(api, owner.id))[0]!;
  const contentSearch = await search(api, "observation marker x81");
  assert.deepEqual(contentSearch.results.map(row => [row.id, row.kind, row.projectId, row.snippet]), [
    [`artifact:${artifact.id}`, "artifact", owner.id, contents],
  ]);
  const hits = byKind(await search(api, "operating-notes"), "artifact");
  assert.equal(hits.length, 1);
  const versions = await json<Array<{ id: string }>>(await api.request(`/api/projects/${owner.id}/artifacts/${artifact.id}/versions`));
  const content = await api.request(`/api/projects/${owner.id}/artifact-versions/${versions[0]!.id}/content`);
  assert.equal(content.status, 200);
  assert.equal(await content.text(), contents);
});
