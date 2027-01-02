// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { ArtifactAnnotation, ArtifactVersionDiff, ScientificArtifact, ScientificArtifactVersion, Session, SessionDetail, SessionRun } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { apiFixture } from "./http.fixture.js";

const { test } = createTest(import.meta.url, { runtimeCaseTags: true,
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

type Api = Awaited<ReturnType<typeof apiFixture>>;
type Owner = { id: string; firstSession: Session };
type ModelFixture = Awaited<ReturnType<typeof agentArtifactFixture>>;
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><text x="0" y="20">Owned label</text></svg>';

async function readJson<T>(response: Response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function owner(api: Api, name = "Owned versioned artifact project") {
  return readJson<Owner>(await api.json("/api/projects", { name }, "POST"), 201);
}

function session(id: string) {
  return `/api/sessions/${id}`;
}

function resource(id: string, versionId: string, operation: string) {
  return `${session(id)}/artifact-versions/${versionId}/${operation}`;
}

async function put(api: Api, sessionId: string, filename: string, content: string, type: string) {
  const form = new FormData();
  form.append("files", new Blob([content], { type }), filename);
  await readJson(await api.request(session(sessionId) + "/workspace/upload?conflict=overwrite", { method: "POST", body: form }), 201);
  const artifacts = await readJson<ScientificArtifact[]>(await api.request(session(sessionId) + "/artifacts"));
  const artifact = artifacts.find(item => item.name === filename);
  assert.ok(artifact, JSON.stringify(artifacts));
  const versions = await readJson<ScientificArtifactVersion[]>(
    await api.request(`${session(sessionId)}/artifacts/${artifact.id}/versions`),
  );
  const version = versions.find(item => item.version === artifact.currentVersion);
  assert.ok(version);
  return { artifact, version };
}

function mark(api: Api, id: string, version: string, input: Record<string, unknown>) {
  return api.json(resource(id, version, "annotations"), input, "POST");
}

function annotations(api: Api, id: string, version: string) {
  return api.request(resource(id, version, "annotations")).then(response => readJson<ArtifactAnnotation[]>(response));
}

function diff(api: Api, id: string, to: string, from?: string) {
  const endpoint = resource(id, to, "diff") + (from ? "?against=" + encodeURIComponent(from) : "");
  return api.request(endpoint).then(response => readJson<ArtifactVersionDiff>(response));
}

async function reopen(api: Api) {
  await api.stop();
  await api.start();
}

async function submit(f: ModelFixture, input: { content: string; annotationIds: string[] }) {
  return readJson<SessionRun>(await f.api.json(session(f.sessionId) + "/runs", input, "POST"), 201);
}

test("a boundary point normalizes the note and retains its exact coordinates and pending status across API restart", async t => {
  const api = await apiFixture(t);
  const id = (await owner(api)).firstSession.id;
  const { version } = await put(api, id, "owned-mark.svg", svg, "image/svg+xml");
  const created = await readJson<ArtifactAnnotation>(await mark(api, id, version.id, { note: "  检查边界 ✅  ", x: 1, y: 0 }), 201);
  assert.equal(created.note, "检查边界 ✅");
  assert.equal(created.status, "pending");
  assert.deepEqual([created.x, created.y, created.width, created.height], [1, 0, undefined, undefined]);
  await reopen(api);
  assert.deepEqual(await annotations(api, id, version.id), [created]);
});

test("an annotation at the exact right and bottom boundaries of an HTML version reaches the real model as a rectangle", {
  tags: ["agent:required"],
}, async t => {
  const f = await agentArtifactFixture(t);
  const { version } = await put(f.api, f.sessionId, "chart.html", "<h1>Owned chart</h1><p>Observation</p>", "text/html");
  const pin = await readJson<ArtifactAnnotation>(await mark(f.api, f.sessionId, version.id, { note: "Review this area", x: 0.5, y: 0.75, width: 0.5, height: 0.25 }), 201);
  const run = await submit(f, { content: "Review my pinned region.", annotationIds: [pin.id] });
  const settled = await f.settle(run);
  assert.equal(settled.status, "completed", settled.error ?? "The annotated run did not complete");
  const detail = await readJson<SessionDetail>(await f.api.request(session(f.sessionId)));
  const user = detail.messages.find(item => item.role === "user");
  assert.deepEqual(user?.annotations?.map(item => [item.id, item.attachedMessageId, item.status]), [[pin.id, user?.id, "attached"]]);
  assert.ok(f.modelRequests.some(request => JSON.stringify(request.messages).includes("region x=0.5000, y=0.7500, width=0.5000, height=0.2500")));
});

test("publishing another version leaves a saved figure annotation pinned to the first immutable bytes", async t => {
  const api = await apiFixture(t);
  const id = (await owner(api)).firstSession.id;
  const first = await put(api, id, "versioned-plot.svg", svg, "image/svg+xml");
  const pin = await readJson<ArtifactAnnotation>(await mark(api, id, first.version.id, { note: "Old label only", x: 0.2, y: 0.3 }), 201);
  const later = await put(api, id, "versioned-plot.svg", svg.replace("Owned label", "Updated label"), "image/svg+xml");
  assert.equal(first.artifact.id, later.artifact.id);
  assert.notEqual(first.version.id, later.version.id);
  await reopen(api);
  assert.deepEqual(await annotations(api, id, first.version.id), [pin]);
  assert.deepEqual(await annotations(api, id, later.version.id), []);
  assert.equal(await (await api.request(resource(id, first.version.id, "content"))).text(), svg);
});

test("a figure region extending beyond its edge fails without replacing an earlier valid annotation", async t => {
  const api = await apiFixture(t);
  const id = (await owner(api)).firstSession.id;
  const { version } = await put(api, id, "boundary-chart.svg", svg, "image/svg+xml");
  const valid = await readJson<ArtifactAnnotation>(await mark(api, id, version.id, { note: "Prior valid location", x: 0, y: 0 }), 201);
  const refused = await readJson<{ error: string }>(
    await mark(api, id, version.id, { note: "Does not fit", x: 0.9, y: 0.5, width: 0.5, height: 0.3 }), 400,
  );
  assert.match(refused.error, /region must stay inside/);
  await reopen(api);
  assert.deepEqual(await annotations(api, id, version.id), [valid]);
});

test("archive allows reading historical annotations but accepts a new pin only after restoring the session", async t => {
  const api = await apiFixture(t);
  const id = (await owner(api)).firstSession.id;
  const { version } = await put(api, id, "archived-figure.svg", svg, "image/svg+xml");
  const first = await readJson<ArtifactAnnotation>(await mark(api, id, version.id, { note: "Written before archiving", x: 0.1, y: 0.2 }), 201);
  await readJson(await api.request(session(id) + "/archive", { method: "POST" }));
  await reopen(api);
  const next = { note: "Written after restoring", x: 0.3, y: 0.4 };
  assert.deepEqual(await annotations(api, id, version.id), [first]);
  assert.equal((await mark(api, id, version.id, next)).status, 409);
  await readJson(await api.request(session(id) + "/restore", { method: "POST" }));
  const second = await readJson<ArtifactAnnotation>(await mark(api, id, version.id, next), 201);
  assert.deepEqual(await annotations(api, id, version.id), [first, second]);
});

test("submitting the same pending pin twice in one request attaches it once to the durable conversation message", {
  tags: ["agent:required"],
}, async t => {
  const f = await agentArtifactFixture(t);
  const { version } = await put(f.api, f.sessionId, "deduplicated-plot.svg", svg, "image/svg+xml");
  const pin = await readJson<ArtifactAnnotation>(await mark(f.api, f.sessionId, version.id, { note: "Deduplicate this marked location", x: 0.2, y: 0.3 }), 201);
  const run = await submit(f, { content: "Use the same reference twice.", annotationIds: [pin.id, pin.id] });
  const settled = await f.settle(run);
  assert.equal(settled.status, "completed", settled.error ?? "The annotated run did not complete");
  await reopen(f.api);
  const details = await readJson<SessionDetail>(await f.api.request(session(f.sessionId)));
  const user = details.messages.find(message => message.role === "user");
  assert.deepEqual(user?.annotations?.map(item => item.id), [pin.id]);
  const [stored] = await annotations(f.api, f.sessionId, version.id);
  assert.equal(stored?.attachedMessageId, user?.id);
  assert.equal(stored?.status, "attached");
  const userWire = f.modelRequests.flatMap(request => request.messages as Array<{ role: string; content: unknown }>)
    .filter(message => message.role === "user");
  const note = "Deduplicate this marked location";
  const carryingNote = userWire.filter(message => JSON.stringify(message.content).includes(note));
  assert.equal(carryingNote.length, 1);
  const { content } = carryingNote[0]!;
  // Hyperbot appends a protected copy of the request as a run contract.
  // The annotation must occur once in each copy of the request.
  const copies = typeof content === "string" ? content.split("\n\n<run_contract>\n") : [JSON.stringify(content)];
  assert.ok(copies.length <= 2, "The request included more than one run contract");
  for (const copy of copies) assert.equal(copy.split(note).length - 1, 1);
});

test("a missing marker in a mixed annotation batch leaves the valid marker pending for a real later turn", {
  tags: ["agent:required"],
}, async t => {
  const f = await agentArtifactFixture(t);
  const { version } = await put(f.api, f.sessionId, "mixed-annotation-plot.svg", svg, "image/svg+xml");
  const pin = await readJson<ArtifactAnnotation>(await mark(f.api, f.sessionId, version.id, { note: "Keep this valid marker", x: 0.2, y: 0.3 }), 201);
  const bad = await submit(f, { content: "This batch contains a missing marker.", annotationIds: [pin.id, "owned-unknown-pin"] });
  assert.equal((await f.settle(bad)).status, "failed");
  assert.deepEqual(await annotations(f.api, f.sessionId, version.id), [pin]);
  assert.equal(f.modelRequests.length, 0);
  const valid = await submit(f, { content: "Retry using the valid marker.", annotationIds: [pin.id] });
  const settled = await f.settle(valid);
  assert.equal(settled.status, "completed", settled.error ?? "The annotated run did not complete");
  assert.equal((await annotations(f.api, f.sessionId, version.id))[0]?.status, "attached");
  assert.ok(f.modelRequests.some(request => JSON.stringify(request.messages).includes("Keep this valid marker")));
});

test("a version comparison accepts a nonadjacent base and still identifies the immediately preceding version by default", async t => {
  const api = await apiFixture(t);
  const id = (await owner(api)).firstSession.id;
  const name = "scoped-report.md";
  const first = await put(api, id, name, "Heading\nOld reading\nFootnote", "text/markdown");
  const second = await put(api, id, name, "Heading\nIntermediate reading\nFootnote", "text/markdown");
  const third = await put(api, id, name, "Heading\nFinal reading\nFootnote", "text/markdown");
  await reopen(api);
  const explicit = await diff(api, id, third.version.id, first.version.id);
  assert.deepEqual([explicit.fromVersionId, explicit.toVersionId], [first.version.id, third.version.id]);
  assert.deepEqual(explicit.lines, [
    { kind: "context", text: "Heading" }, { kind: "removed", text: "Old reading" },
    { kind: "added", text: "Final reading" }, { kind: "context", text: "Footnote" },
  ]);
  const sequential = await diff(api, id, third.version.id);
  assert.equal(sequential.fromVersionId, second.version.id);
  assert.ok(sequential.lines.some(line => line.kind === "removed" && line.text === "Intermediate reading"));
});

test("a line-ending-only revision keeps version identities while reporting unchanged comparison lines", async t => {
  const api = await apiFixture(t);
  const id = (await owner(api)).firstSession.id;
  const first = await put(api, id, "line-endings.md", "Header\r\n实验记录\r\n", "text/markdown");
  const second = await put(api, id, "line-endings.md", "Header\n实验记录\n", "text/markdown");
  assert.notEqual(first.version.content.hash, second.version.content.hash);
  assert.notEqual(first.version.id, second.version.id);
  const comparison = await diff(api, id, second.version.id);
  assert.deepEqual(comparison.lines, ["Header", "实验记录", ""].map(text => ({ kind: "context", text })));
  assert.deepEqual([comparison.fromVersionId, comparison.toVersionId], [first.version.id, second.version.id]);
});

test("large diff responses include the edit at the last supported line without reading later lines into the comparison", async t => {
  const api = await apiFixture(t);
  const id = (await owner(api)).firstSession.id;
  const prefix = Array.from({ length: 4999 }, (_, index) => `Row ${index + 1}`).join("\n") + "\n";
  const first = await put(api, id, "bounded-record.md", prefix + "Old visible\nOld beyond range", "text/markdown");
  const second = await put(api, id, "bounded-record.md", prefix + "New visible\nNew beyond range", "text/markdown");
  const comparison = await diff(api, id, second.version.id);
  assert.equal(comparison.fromVersionId, first.version.id);
  assert.equal(comparison.lines.length, 5001);
  assert.deepEqual(comparison.lines.slice(-3), [
    { kind: "context", text: "Row 4999" }, { kind: "removed", text: "Old visible" }, { kind: "added", text: "New visible" },
  ]);
  assert.ok(!comparison.lines.some(line => line.text.includes("beyond range")));
});

test("a comparison against the version of a different artifact is rejected without exposing that artifact's text", async t => {
  const api = await apiFixture(t);
  const id = (await owner(api)).firstSession.id;
  const target = await put(api, id, "one-report.md", "Report contents", "text/markdown");
  const other = await put(api, id, "other-report.md", "Owned other artifact marker", "text/markdown");
  const denied = await api.request(resource(id, target.version.id, "diff") + "?against=" + other.version.id);
  assert.equal(denied.status, 404);
  assert.doesNotMatch(await denied.text(), /Owned other artifact marker/);
  const same = await diff(api, id, target.version.id, target.version.id);
  assert.deepEqual(same.lines, [{ kind: "context", text: "Report contents" }]);
});
