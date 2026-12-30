// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { ScientificArtifact, ScientificArtifactVersion, SessionRun } from "../../packages/schema/src/index.js";
import { waitFor } from "../../services/api/src/native-artifact.fixture.js";
import { modelToolText } from "../helpers/swarm-model-result.fixture.js";
import { createTest } from "../support/tagged/compat.mjs";
import { swarmArtifactFixture, verifySwarmRuntime } from "./swarm-runtime.fixture.js";

const { test, before } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "swarm:required", "status:external", "fixture:sdk"],
});
before(verifySwarmRuntime);

type Published = {
  artifact_id: string;
  name: string;
  version: number;
  version_id: string;
  content: { hash: string };
  continuedFrom?: { sessionId: string; sessionTitle: string; version: number };
};
type PublicationRow = { path: string; name?: string; ok: boolean; error?: string; version_id?: string };
type Message = { role: string; content: string; tool_call_id?: string };
const hash = (content: string) => createHash("sha256").update(content).digest("hex");

async function read<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: Parameters<typeof swarmArtifactFixture>[0]) {
  const f = await swarmArtifactFixture(t);
  let declarationCount = 0;
  const at = (session: string) => `/api/sessions/${session}`;
  const upload = async (path: string, text: string, session = f.sessionId) => {
    const body = new FormData();
    body.append("files", new Blob([text], { type: "text/plain" }), path);
    await read(await f.api.request(`${at(session)}/workspace/upload?conflict=overwrite`, { method: "POST", body }), 201);
    return path;
  };
  const sibling = async (title: string) => (await read<{ id: string }>(await f.api.json(`/api/projects/${f.project.id}/sessions`, {
    title, reviewMode: "manual",
  }, "POST"), 201)).id;
  const invoke = async (args: Record<string, unknown>, session = f.sessionId) => {
    const id = `owned-artifact-declare-${++declarationCount}`;
    const prompt = `Publish the selected calibration files in ${id}.`;
    f.planned.push({ id, name: "declare_artifact", arguments: args, prompt, session });
    const runs = `${at(session)}/runs`;
    const run = await read<SessionRun>(await f.api.json(runs, { content: prompt }, "POST"), 201);
    const settled = await waitFor(() => f.api.request(`${runs}/${run.id}`).then(response => read<SessionRun>(response)),
      item => !["queued", "running", "blocked"].includes(item.status));
    assert.equal(settled.status, "completed", settled.error ?? "");
    const message = f.modelRequestsFor(session).flatMap(request => request.messages as Message[])
      .find(row => row.role === "tool" && row.tool_call_id === id);
    assert.ok(message, id);
    return modelToolText(message.content);
  };
  const declare = async (args: Record<string, unknown>, session = f.sessionId) => JSON.parse(await invoke(args, session)) as Published;
  const versions = (artifact: string, session = f.sessionId) => f.api.request(`${at(session)}/artifacts/${artifact}/versions`)
    .then(response => read<ScientificArtifactVersion[]>(response));
  const artifacts = () => f.api.request(`/api/projects/${f.project.id}/artifacts`).then(response => read<ScientificArtifact[]>(response));
  const file = async (path: string, session = f.sessionId) => {
    const reply = await f.api.request(`${at(session)}/file?${new URLSearchParams({ path })}`);
    assert.equal(reply.status, 200);
    return reply.text();
  };
  return { ...f, upload, sibling, declare, invoke, versions, artifacts, file };
}

test("declaring identical workspace bytes in two Swarm turns reuses the published version after Control restart", async t => {
  const f = await setup(t);
  const text = "Stable reading α = 0.14";
  const path = await f.upload("stable-input.txt", text);
  const args = { path, name: "stable-report.txt" };
  const first = await f.declare(args);
  await f.api.stop();
  await f.api.start();
  const second = await f.declare(args);
  assert.equal(second.artifact_id, first.artifact_id);
  assert.equal(second.version_id, first.version_id);
  assert.equal(second.content.hash, hash(text));
  assert.deepEqual((await f.versions(first.artifact_id)).map(row => row.id), [first.version_id]);
});

test("the Swarm annotation-only override creates a new Artifact revision with the same immutable content", async t => {
  const f = await setup(t);
  const path = await f.upload("annotation-input.txt", "Retain the exact measurements");
  const args = { path, name: "annotated-report.txt" };
  const first = await f.declare(args);
  const updated = await f.declare({ ...args, force_new_version: true, description: "Updated explanation only" });
  const saved = await f.versions(first.artifact_id);
  assert.equal(updated.artifact_id, first.artifact_id);
  assert.notEqual(updated.version_id, first.version_id);
  assert.equal(updated.version, first.version + 1);
  assert.deepEqual(saved.map(row => [row.id, row.content.hash]), [[first.version_id, first.content.hash], [updated.version_id, first.content.hash]]);
});

test("a changed path-only Swarm publication records a predecessor while leaving its unread input list empty", async t => {
  const f = await setup(t);
  const name = "calibration-series.md";
  const a = await f.declare({ path: await f.upload("previous-series.md", "First independent set"), name });
  const b = await f.declare({ path: await f.upload("new-series.md", "Second independent set"), name });
  assert.equal(b.artifact_id, a.artifact_id);
  const saved = (await f.versions(a.artifact_id)).at(-1);
  assert.equal(saved?.id, b.version_id);
  assert.equal(saved?.baseVersionId, a.version_id);
  assert.equal(saved?.sourcePath, "new-series.md");
  assert.deepEqual(saved?.inputArtifactVersionIds, []);
  assert.equal(saved?.content.hash, hash("Second independent set"));
});

test("Swarm cannot append to one Artifact using the base version of an independent Artifact", async t => {
  const f = await setup(t);
  const first = await f.declare({ path: await f.upload("reference.md", "Reference A"), name: "first-calibration.md" });
  const other = await f.declare({ path: await f.upload("independent.md", "Reference B"), name: "other-calibration.md" });
  const path = await f.upload("next-reference.md", "New reference for A");
  const refused = await f.invoke({ path, artifact_id: first.artifact_id, base_version_id: other.version_id });
  assert.match(refused, /Artifact base version not found/u);
  assert.deepEqual((await f.versions(first.artifact_id)).map(version => version.id), [first.version_id]);
  assert.deepEqual((await f.versions(other.artifact_id)).map(version => version.id), [other.version_id]);
  const accepted = await f.declare({ path, artifact_id: first.artifact_id, base_version_id: first.version_id });
  const saved = (await f.versions(first.artifact_id)).at(-1);
  assert.equal(saved?.id, accepted.version_id);
  assert.deepEqual(saved?.inputArtifactVersionIds, [first.version_id]);
});

test("Swarm receives a specific rejection for conflicting new and revision intents and can retry the same prepared file", async t => {
  const f = await setup(t);
  const source = await f.declare({ path: await f.upload("baseline-intent.md", "Original baseline"), name: "intent-checked.md" });
  const path = await f.upload("prepared-intent.md", "Revised baseline");
  const revision = { path, artifact_id: source.artifact_id, base_version_id: source.version_id };
  assert.match(await f.invoke({ ...revision, new_artifact: true }), /new_artifact cannot be combined/u);
  assert.deepEqual((await f.versions(source.artifact_id)).map(version => version.id), [source.version_id]);
  assert.equal(await f.file(path), "Revised baseline");
  const committed = await f.declare(revision);
  assert.equal(committed.artifact_id, source.artifact_id);
  assert.equal(committed.version, source.version + 1);
  assert.equal(committed.content.hash, hash("Revised baseline"));
});

test("a Swarm revision cannot change an Artifact from Markdown to tabular data", async t => {
  const f = await setup(t);
  const first = await f.declare({ path: await f.upload("kind-v1.md", "# Calibration"), name: "kind-stays.md" });
  const table = await f.upload("reading.csv", "sensor,value\nA,5\n");
  const args = { artifact_id: first.artifact_id, base_version_id: first.version_id };
  assert.match(await f.invoke({ ...args, path: table }), /Artifact kind cannot change across versions/u);
  assert.deepEqual((await f.versions(first.artifact_id)).map(version => version.id), [first.version_id]);
  const separate = await f.declare({ path: table, name: "calibration-table.csv" });
  assert.notEqual(separate.artifact_id, first.artifact_id);
  assert.equal((await f.versions(separate.artifact_id))[0]?.content.hash, hash("sensor,value\nA,5\n"));
  assert.equal((await f.artifacts()).find(row => row.id === first.artifact_id)?.kind, "markdown");
});

test("an unchanged Swarm republication from a different source path preserves the version's original source and description", async t => {
  const f = await setup(t);
  const body = "One reading with known source";
  const name = "same-reading.md";
  const first = await f.declare({ path: await f.upload("first-source.md", body), name, description: "Original explanation" });
  const again = await f.declare({ path: await f.upload("second-source.md", body), name, description: "A newer explanation without a new version" });
  assert.equal(again.version_id, first.version_id);
  assert.deepEqual((await f.versions(first.artifact_id)).map(version => version.sourcePath), ["first-source.md"]);
  assert.equal((await f.artifacts()).find(row => row.id === first.artifact_id)?.description, "Original explanation");
});

test("repeating an existing workspace path in a Swarm declaration batch returns a receipt for each item and one version", async t => {
  const f = await setup(t);
  const path = await f.upload("batch-repeated-source.md", "One stable measurement, two batch entries.");
  const receipt = JSON.parse(await f.invoke({ paths: [path, path] })) as { artifacts: Array<PublicationRow & { artifact_id: string }> };
  assert.deepEqual(receipt.artifacts.map(row => [row.path, row.ok]), [[path, true], [path, true]]);
  const [first, second] = receipt.artifacts;
  assert.ok(first?.version_id && second?.version_id);
  assert.equal(first.artifact_id, second.artifact_id);
  assert.equal(first.version_id, second.version_id);
  assert.deepEqual((await f.versions(first.artifact_id)).map(version => version.id), [first.version_id]);
});

test("publishing new bytes under a deleted Artifact's name creates a distinct Swarm version chain", async t => {
  const f = await setup(t);
  const name = "replaceable-notes.md";
  const old = await f.declare({ path: await f.upload("deleted-source.md", "Superseded notes"), name });
  const route = `/api/projects/${f.project.id}/artifacts/${old.artifact_id}`;
  assert.deepEqual(await read(await f.api.request(route, { method: "DELETE" })), { deleted: old.artifact_id });
  await f.api.stop();
  await f.api.start();
  const replacement = await f.declare({ path: await f.upload("replacement-source.md", "Fresh notes"), name });
  assert.notEqual(replacement.artifact_id, old.artifact_id);
  assert.equal(replacement.version, 1);
  assert.deepEqual((await f.artifacts()).filter(row => row.logicalName === name).map(row => row.id), [replacement.artifact_id]);
  const saved = (await f.versions(replacement.artifact_id))[0];
  assert.equal(saved?.baseVersionId, undefined);
  assert.equal(saved?.content.hash, hash("Fresh notes"));
});

test("a stale Swarm edit leaves its proposed bytes local until the current Artifact revision is supplied", async t => {
  const f = await setup(t);
  const path = await f.upload("series-one.txt", "Initial measurement");
  const first = await f.declare({ path, name: "series-report.txt" });
  const laterPath = await f.upload("series-two.txt", "Later confirmed measurement");
  const later = await f.declare({ path: laterPath, artifact_id: first.artifact_id, base_version_id: first.version_id });
  const proposed = "Reviewed value 0.039";
  const reviewPath = await f.upload("series-three.txt", proposed);
  const stale = await f.invoke({ path: reviewPath, artifact_id: first.artifact_id, base_version_id: first.version_id });
  assert.match(stale, /ARTIFACT_VERSION_CONFLICT/u);
  assert.equal(await f.file(reviewPath), proposed);
  assert.deepEqual((await f.versions(first.artifact_id)).map(row => row.id), [first.version_id, later.version_id]);
  const recovered = await f.declare({ path: reviewPath, artifact_id: first.artifact_id, base_version_id: later.version_id });
  const saved = (await f.versions(first.artifact_id)).at(-1);
  assert.equal(saved?.id, recovered.version_id);
  assert.equal(saved?.baseVersionId, later.version_id);
  assert.equal(saved?.content.hash, hash(proposed));
});

test("Swarm needs an explicit cross-session continuation and records the source of the new Artifact revision", async t => {
  const f = await setup(t);
  const originalPath = await f.upload("initial-shared.txt", "Original source value");
  const first = await f.declare({ path: originalPath, name: "shared-report.txt" });
  const editor = await f.sibling("Retrospective correction");
  const path = await f.upload("editor-draft.txt", "Revised source value", editor);
  const implicit = await f.invoke({ path, name: "shared-report.txt" }, editor);
  assert.match(implicit, /ARTIFACT_SESSION_CONFLICT/u);
  assert.ok(implicit.includes(first.artifact_id) && implicit.includes(first.version_id));
  assert.deepEqual((await f.versions(first.artifact_id)).map(row => row.id), [first.version_id]);
  const next = await f.declare({ path, artifact_id: first.artifact_id, base_version_id: first.version_id }, editor);
  assert.equal(next.continuedFrom?.sessionId, f.sessionId);
  assert.equal(next.continuedFrom?.version, first.version);
  const versions = await f.versions(first.artifact_id, editor);
  assert.deepEqual(versions.map(row => [row.id, row.sessionId]), [[first.version_id, f.sessionId], [next.version_id, editor]]);
});

test("an explicit separate Swarm publication keeps same-spelling results from two sessions on distinct Artifact chains", async t => {
  const f = await setup(t);
  const name = "two-observations.txt";
  const first = await f.declare({ path: await f.upload("stage-a.txt", "First sample"), name });
  const peer = await f.sibling("Independent reading");
  const second = await f.declare({ path: await f.upload("stage-b.txt", "Second sample", peer), name, new_artifact: true }, peer);
  assert.notEqual(second.artifact_id, first.artifact_id);
  assert.equal(second.version, 1);
  assert.equal(second.continuedFrom, undefined);
  assert.deepEqual(new Set((await f.artifacts()).filter(row => row.name === name).map(row => row.id)), new Set([first.artifact_id, second.artifact_id]));
  assert.deepEqual((await f.versions(first.artifact_id)).map(row => row.content.hash), [hash("First sample")]);
  assert.deepEqual((await f.versions(second.artifact_id, peer)).map(row => row.content.hash), [hash("Second sample")]);
});

test("the Swarm publisher rejects equivalent case and Unicode spellings even when asked to create a separate Artifact", async t => {
  const f = await setup(t);
  const name = "Café observations.txt";
  const original = await f.declare({ path: await f.upload("cafe-a.txt", "Café observation A"), name });
  const candidate = name.toLowerCase().normalize("NFD");
  const other = await f.upload("cafe-b.txt", "Café observation B");
  const refused = await f.invoke({ path: other, name: candidate, new_artifact: true });
  assert.match(refused, /ARTIFACT_NAME_COLLISION/u);
  assert.ok(refused.includes(original.artifact_id));
  const listed = await f.artifacts();
  assert.equal(listed.filter(row => row.name === name).length, 1);
  assert.equal(listed.some(row => row.name === candidate), false);
  assert.equal(await f.file(other), "Café observation B");
});

test("a mixed Swarm artifact declaration batch persists its successful rows and reports the missing file in place", async t => {
  const f = await setup(t);
  const left = await f.upload("before-gap.txt", "Left observation");
  const right = await f.upload("after-gap.txt", "Right observation");
  const ignored = await f.upload("not-chosen.txt", "Unselected observation");
  const output = JSON.parse(await f.invoke({ path: ignored, paths: [left, "not-on-disk.txt", right], name: "do-not-rename.txt" })) as { artifacts: PublicationRow[] };
  assert.deepEqual(output.artifacts.map(row => [row.path, row.ok]), [[left, true], ["not-on-disk.txt", false], [right, true]]);
  assert.match(output.artifacts[1]?.error ?? "", /not found|ENOENT|does not exist/iu);
  assert.deepEqual(output.artifacts.filter(row => row.ok).map(row => row.name), [left, right]);
  assert.equal((await f.artifacts()).some(row => row.name === "do-not-rename.txt" || row.name === "not-on-disk.txt"), false);
});

test("the Swarm compatibility declaration alias validates every entry before publishing any file", async t => {
  const f = await setup(t);
  const path = await f.upload("compatibility.txt", "Controlled catalogue observation");
  const previous = await f.artifacts();
  const refused = await f.invoke({ artifacts: [{ path }, { name: "missing path" }] });
  assert.match(refused, /Invalid artifacts\[\]\.path/u);
  assert.deepEqual(await f.artifacts(), previous);
  const compatible = JSON.parse(await f.invoke({ artifacts: [{ path, name: "ignored-legacy-name.txt" }] })) as { artifacts: PublicationRow[] };
  assert.deepEqual(compatible.artifacts.map(row => [row.ok, row.path, row.name]), [[true, path, path]]);
  assert.equal((await f.artifacts()).some(row => row.name === "ignored-legacy-name.txt"), false);
});

test("two live Swarm sessions competing to extend the same Artifact base commit exactly one new revision", async t => {
  const f = await setup(t);
  const initial = await f.declare({ path: await f.upload("initial-calibration.txt", "Original observation"), name: "contended-calibration.txt" });
  const left = await f.sibling("First calibration author");
  const right = await f.sibling("Second calibration author");
  const path = "competing-revision.txt";
  await f.upload(path, "First candidate bytes", left);
  await f.upload(path, "Second candidate bytes", right);
  const args = { path, artifact_id: initial.artifact_id, base_version_id: initial.version_id };
  // The initial publication has already completed. Let each session finish
  // tool_search and consume its own declaration before starting the race.
  f.control.holdAfterFirstDeclaration = true;
  const writes = [f.invoke(args, left)];
  try {
    await waitFor(async () => f.pending.length, amount => amount === 1);
    writes.push(f.invoke(args, right));
    await waitFor(async () => f.pending.length, amount => amount === 2);
  } finally {
    f.control.holdAfterFirstDeclaration = false;
    f.release();
  }
  const replies = await Promise.all(writes);
  assert.deepEqual(f.planned, []);
  const conflicts = replies.filter(reply => reply.includes("ARTIFACT_VERSION_CONFLICT"));
  const winners = replies.filter(reply => !reply.includes("ARTIFACT_VERSION_CONFLICT"));
  assert.equal(conflicts.length, 1);
  assert.equal(winners.length, 1);
  const published = JSON.parse(winners[0]!) as Published;
  const saved = await f.versions(initial.artifact_id);
  assert.deepEqual(saved.map(row => row.id), [initial.version_id, published.version_id]);
  assert.equal(saved[1]?.baseVersionId, initial.version_id);
  assert.ok(saved[1]?.sessionId === left || saved[1]?.sessionId === right);
  assert.equal(saved[1]?.content.hash, hash(saved[1]?.sessionId === left ? "First candidate bytes" : "Second candidate bytes"));
  assert.equal(await f.file(path, left), "First candidate bytes");
  assert.equal(await f.file(path, right), "Second candidate bytes");
});
