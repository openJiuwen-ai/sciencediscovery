// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { rename, utimes, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import type { ArtifactReadResult, ScientificArtifact, ScientificArtifactVersion, Session, SessionRunEvent, WorkspaceFileProvenance, WorkspaceUploadResult } from "../../packages/schema/src/index.js";
import { modelToolText } from "../helpers/swarm-model-result.fixture.js";
import { createTest } from "../support/tagged/compat.mjs";
import { currentTest } from "../support/tagged/context.mjs";
import { agentArtifactFixture } from "../helpers/agent-artifact-fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "agent:required", "status:external", "fixture:sdk"],
});

type InputArtifact = { artifact: ScientificArtifact; version: ScientificArtifactVersion };
type Receipt = { artifact_id: string; version: number; version_id: string; path: string; sha256: string; size: number };

async function json<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: TestContext, respond?: Parameters<typeof agentArtifactFixture>[2]) {
  const f = await agentArtifactFixture(t, {}, respond);
  await json(await f.api.json("/api/memory/settings", { enabled: false }));
  const scope = `/api/sessions/${f.sessionId}`;
  const sibling = () => f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "Upstream measurements" }, "POST")
    .then(response => json<Session>(response, 201));
  const upload = async (session: string, name: string, input: string | Blob): Promise<InputArtifact> => {
    const form = new FormData();
    form.append("files", typeof input === "string" ? new Blob([input], { type: "text/plain" }) : input, name);
    await json(await f.api.request(`/api/sessions/${session}/workspace/upload?conflict=overwrite`, { method: "POST", body: form }), 201);
    const path = `/api/sessions/${session}/artifacts`;
    const artifact = (await json<ScientificArtifact[]>(await f.api.request(path))).find(row => row.logicalName === name);
    assert.ok(artifact);
    const version = (await json<ScientificArtifactVersion[]>(await f.api.request(`${path}/${artifact.id}/versions`))).at(-1);
    assert.ok(version);
    return { artifact, version };
  };
  const tool = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const id = randomUUID();
    f.planned.push({ id, name, arguments: args });
    const run = await f.settle(await f.start(`Use ${name} for the selected calibration input.`));
    assert.equal(run.status, "completed", JSON.stringify(run));
    const events = await json<SessionRunEvent[]>(await f.api.request(`${scope}/runs/${run.id}/events`));
    assert.equal(events.filter(row => row.event.type === "tool.completed" && row.event.trace?.name === name).length, 1);
    const messages = f.modelRequests.at(-1)?.messages as Array<{ role: string; tool_call_id?: string; content: string }>;
    const matches = messages.filter(row => row.role === "tool" && row.tool_call_id === id);
    assert.equal(matches.length, 1);
    return modelToolText(matches[0]!.content);
  };
  const readTool = currentTest()?.entry.backend === "hyperbot" ? "read_project_artifact" : "read_artifact";
  const read = async (args: Record<string, unknown>) => JSON.parse(await tool(readTool, args)) as ArtifactReadResult;
  const copy = (item: InputArtifact, path: string) => tool("materialize_artifact", {
    artifact_id: item.artifact.id, version: item.version.version, path,
  });
  const file = (path: string) => f.api.request(`${scope}/file?${new URLSearchParams({ path })}`);
  const provenance = (path: string) => f.api.request(`${scope}/workspace/provenance?${new URLSearchParams({ path })}`)
    .then(response => json<WorkspaceFileProvenance>(response));
  const inspect = async (path: string) => JSON.parse(await tool("get_file_provenance", { path })) as WorkspaceFileProvenance;
  const uploadBatch = (files: Record<string, string>, conflict: "rename" | "reject") => {
    const form = new FormData();
    for (const [name, text] of Object.entries(files)) form.append("files", new Blob([text], { type: "text/plain" }), name);
    return f.api.request(`${scope}/workspace/upload?conflict=${conflict}`, { method: "POST", body: form })
      .then(response => json<WorkspaceUploadResult>(response, 201));
  };
  const workspacePath = (name: string) => resolve(f.api.root, "projects", f.project.id, "sessions", f.sessionId, "workspace", name);
  return { ...f, copy, file, inspect, provenance, read, scope, sibling, tool, upload, uploadBatch, workspacePath };
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

test("Swarm can page a shared CAS artifact through a CRLF blank row with the returned continuation offset", async t => {
  const f = await setup(t);
  const source = await f.sibling();
  const item = await f.upload(source.id, "blank-readings.txt", "first position\r\n\r\nlast position");
  const first = await f.read({ name: "blank-readings.txt", limit: 1, offset: 2 });
  assert.equal(first.version.id, item.version.id);
  assert.equal(first.content, "\r\n");
  assert.ok(first.page);
  assert.deepEqual(first.page, { bytes: 2, endLine: 2, hasMore: true, nextOffset: 3, partialLine: false, startLine: 2, totalLines: 3 });
  const second = await f.read({ name: "blank-readings.txt", offset: first.page.nextOffset });
  assert.equal(second.content, "last position");
  assert.equal(second.page?.hasMore, false);
  assert.equal(second.page?.nextOffset, undefined);
});

test("a wide single-record CAS artifact warns Swarm about its unreachable tail without offering another page", async t => {
  const hyperbot = currentTest()?.entry.backend === "hyperbot";
  const pages: string[] = [];
  let resultId: string | undefined;
  const f = await setup(t, hyperbot ? (request, response) => {
    const messages = request.messages as Array<{ role: string; content: string; tool_call_id?: string }>;
    const message = messages.findLast(row => row.role === "tool");
    if (!message) return false;
    const receipt = JSON.parse(message.content) as { status?: string; result_id?: string; text?: string; next_offset?: number | null };
    if (receipt.status !== "partial" && !message.tool_call_id?.startsWith("artifact-page-")) return false;
    assert.equal(typeof receipt.result_id, "string");
    assert.equal(typeof receipt.text, "string");
    resultId ??= receipt.result_id;
    assert.equal(receipt.result_id, resultId);
    pages.push(receipt.text!);
    if (receipt.next_offset === null) return false;
    const offset = pages.join("").length;
    assert.equal(receipt.next_offset, offset);
    const offered = request.tools as Array<{ function: { name: string } }>;
    assert.ok(offered.some(row => row.function.name === "read_tool_result"));
    const call = { index: 0, id: `artifact-page-${offset}`, type: "function", function: {
      name: "read_tool_result", arguments: JSON.stringify({ result_id: resultId, offset }),
    } };
    response.setHeader("content-type", "text/event-stream");
    response.end(`data: ${JSON.stringify({ id: "artifact-page", object: "chat.completion.chunk", model: "owned-native", choices: [
      { index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: null },
    ] })}\n\ndata: ${JSON.stringify({ id: "artifact-page", object: "chat.completion.chunk", model: "owned-native", choices: [
      { index: 0, delta: {}, finish_reason: "tool_calls" },
    ] })}\n\ndata: [DONE]\n\n`);
    return true;
  } : undefined);
  const source = await f.sibling();
  const body = `${"x".repeat(40_958)}🧪unreachable tail`;
  const item = await f.upload(source.id, "wide-reading.txt", body);
  const first = await f.read({ artifact_id: item.artifact.id });
  // Hyperbot fits results up to hostInlineLimit (56 KiB) inline; only assert
  // multi-page follow-up when it actually returned a partial receipt.
  if (hyperbot && pages.length > 0) assert.ok(pages.length > 1, "The model must follow the Hyperbot receipt for the full response");
  const viewed = hyperbot && pages.length > 0 ? JSON.parse(pages.join("")) as ArtifactReadResult : first;
  assert.equal(viewed.page?.partialLine, true);
  assert.equal(viewed.page?.hasMore, false);
  assert.equal(viewed.page?.nextOffset, undefined);
  assert.equal(viewed.content, "x".repeat(40_958));
  assert.match(viewed.note ?? "", /Line offsets cannot address the rest/u);
  const raw = await f.api.request(`${f.scope}/artifact-versions/${item.version.id}/content`);
  assert.equal(raw.status, 200);
  assert.equal(await raw.text(), body);
});

test("an ordinary UTF-8 scientific file is readable through Swarm even when uploaded without a text media type", async t => {
  const f = await setup(t);
  const source = await f.sibling();
  const body = "sample β\r\nposition 12";
  const item = await f.upload(source.id, "transmittance.opaque", new Blob([body], { type: "application/octet-stream" }));
  const read = await f.read({ artifact_id: item.artifact.id });
  assert.equal(read.mediaType, "application/octet-stream");
  assert.equal(read.binary, false);
  assert.equal(read.encoding, "utf8");
  assert.equal(read.content, body);
  assert.equal(read.size, Buffer.byteLength(body));
});

test("Swarm cannot materialize a live artifact from another project and can correct the selection without a partial file", async t => {
  const f = await setup(t);
  const foreign = await json<{ firstSession: Session }>(await f.api.json("/api/projects", { name: "Separate calibration" }, "POST"), 201);
  const foreignItem = await f.upload(foreign.firstSession.id, "measurement.txt", "Separate calibration value");
  const owned = await f.upload(f.sessionId, "measurement.txt", "Active calibration value");
  const target = "input-copy.txt";
  assert.match(await f.copy(foreignItem, target), /Artifact not found in this Project/u);
  assert.equal((await f.file(target)).status, 404);
  const copy = JSON.parse(await f.copy(owned, target)) as Receipt;
  assert.equal(copy.version_id, owned.version.id);
  assert.equal((await f.provenance(target)).currentRevision.contentHash, owned.version.content.hash);
  assert.equal(await (await f.file(target)).text(), "Active calibration value");
});

test("Swarm materialization normalizes an equivalent relative destination and links the same revision in model and HTTP views", async t => {
  const f = await setup(t);
  const source = await f.sibling();
  const item = await f.upload(source.id, "source.txt", "Calibrated coefficient 0.8");
  const path = "observations/reading.txt";
  const copied = JSON.parse(await f.copy(item, "observations/./reading.txt")) as Receipt;
  assert.equal(copied.path, path);
  const fromTool = JSON.parse(await f.tool("get_file_provenance", { path })) as WorkspaceFileProvenance;
  const fromApi = await f.provenance(path);
  assert.equal(fromTool.currentRevision.id, fromApi.currentRevision.id);
  assert.deepEqual(fromApi.currentRevision.originMeta, { kind: "artifact-materialization", artifactId: item.artifact.id, versionId: item.version.id });
  assert.equal(fromApi.currentRevision.contentHash, copied.sha256);
  assert.equal(await (await f.file(path)).text(), "Calibrated coefficient 0.8");
});

test("Swarm stops making new copies of a deleted artifact while the existing workspace copy survives a restart", async t => {
  const f = await setup(t);
  const owner = await f.sibling();
  const item = await f.upload(owner.id, "old-source.txt", "Sourced before deletion");
  const prior = JSON.parse(await f.copy(item, "prior.txt")) as Receipt;
  assert.equal(prior.version_id, item.version.id);
  const remove = `/api/projects/${f.project.id}/artifacts/${item.artifact.id}`;
  assert.deepEqual(await json(await f.api.request(remove, { method: "DELETE" })), { deleted: item.artifact.id });
  await f.api.stop();
  await f.api.start();
  assert.match(await f.copy(item, "new.txt"), /Artifact not found in this Project/u);
  assert.equal((await f.file("new.txt")).status, 404);
  assert.equal((await f.provenance("prior.txt")).currentRevision.contentHash, prior.sha256);
  assert.equal(await (await f.file("prior.txt")).text(), "Sourced before deletion");
});

test("a missing CAS object leaves no materialization and restoring the stored bytes lets Swarm retry the same version", async t => {
  const f = await setup(t);
  const owner = await f.sibling();
  const item = await f.upload(owner.id, "recoverable-source.txt", "Observed corrected baseline 0.46");
  const hash = item.version.content.hash;
  const directory = resolve(f.api.root, "versioning", "data", "blobs", "sha256");
  const object = resolve(directory, hash);
  const parked = resolve(directory, `${hash}.saved`);
  await rename(object, parked);
  const path = "recovered.txt";
  try {
    assert.match(await f.copy(item, path), /CAS object not found/u);
    assert.equal((await f.file(path)).status, 404);
  } finally {
    await rename(parked, object);
  }
  const receipt = JSON.parse(await f.copy(item, path)) as Receipt;
  assert.equal(receipt.sha256, hash);
  assert.equal(receipt.version_id, item.version.id);
  assert.equal(await (await f.file(path)).text(), "Observed corrected baseline 0.46");
});

test("Swarm provenance links an overwritten upload to the new Artifact version while preserving the first same-size reading", async t => {
  const f = await setup(t);
  const path = "direct-calibration.txt";
  const first = await f.upload(f.sessionId, path, "0.25 mV");
  const baseline = await f.provenance(path);
  const second = await f.upload(f.sessionId, path, "0.42 mV");
  await f.api.stop();
  await f.api.start();
  const observed = await f.inspect(path);
  assert.equal(second.artifact.id, first.artifact.id);
  assert.notEqual(first.version.id, second.version.id);
  assert.equal(observed.file.id, baseline.file.id);
  assert.equal(observed.currentRevision.size, baseline.currentRevision.size);
  assert.equal(observed.currentRevision.contentHash, digest("0.42 mV"));
  assert.deepEqual(observed.artifacts.map(row => row.versionId), [second.version.id]);
  assert.ok(observed.revisions.some(row => row.id === baseline.currentRevision.id && row.contentHash === digest("0.25 mV")));
  assert.equal((await f.read({ artifact_id: first.artifact.id, version: first.version.version })).content, "0.25 mV");
});

test("a renamed collision upload has its own workspace provenance and Artifact identity when read by Swarm", async t => {
  const f = await setup(t);
  const path = "calibration-notes.txt";
  await f.upload(f.sessionId, path, "Original notebook header");
  await f.upload(f.sessionId, "calibration-notes-1.txt", "An unrelated prior notebook");
  const receipt = await f.uploadBatch({ [path]: "New notebook header" }, "rename");
  assert.equal(receipt.uploaded[0]?.status, "renamed");
  assert.equal(receipt.uploaded[0]?.path, "calibration-notes-2.txt");
  const copied = await f.inspect("calibration-notes-2.txt");
  const original = await f.provenance(path);
  assert.notEqual(copied.file.id, original.file.id);
  assert.notEqual(copied.artifacts[0]?.artifactId, original.artifacts[0]?.artifactId);
  assert.equal(copied.currentRevision.contentHash, digest("New notebook header"));
  assert.equal(original.currentRevision.contentHash, digest("Original notebook header"));
  assert.deepEqual(copied.lineage, []);
});

test("a rejected upload collision leaves its provenance intact and still admits the successful sibling in the multipart request", async t => {
  const f = await setup(t);
  const existing = "reported-result.txt";
  const added = "new-result.txt";
  await f.upload(f.sessionId, existing, "Previously confirmed");
  const before = await f.provenance(existing);
  const receipt = await f.uploadBatch({ [existing]: "Rejected competing result", [added]: "New confirmed result" }, "reject");
  assert.deepEqual(receipt.uploaded.map(row => row.status), ["failed", "created"]);
  const accepted = await f.inspect(added);
  assert.equal(accepted.currentRevision.contentHash, digest("New confirmed result"));
  assert.equal(accepted.artifacts.length, 1);
  const after = await f.provenance(existing);
  assert.equal(after.file.id, before.file.id);
  assert.equal(after.sourceSession.id, before.sourceSession.id);
  assert.deepEqual(after.revisions, before.revisions);
  assert.deepEqual(after.artifacts, before.artifacts);
  assert.equal(await (await f.file(existing)).text(), "Previously confirmed");
});

test("reconciling one present workspace file leaves the identity of a temporarily absent sibling intact", async t => {
  const f = await setup(t);
  const retained = "temporarily-away.txt";
  await f.upload(f.sessionId, retained, "Unchanged instrument note");
  await f.upload(f.sessionId, "available-reference.txt", "Current instrument note");
  const before = await f.provenance(retained);
  const parked = resolve(f.api.root, "owned-temporary-workspace-note");
  await rename(f.workspacePath(retained), parked);
  try {
    const other = await f.provenance("available-reference.txt");
    assert.equal(other.currentRevision.contentHash, digest("Current instrument note"));
  } finally {
    await rename(parked, f.workspacePath(retained));
  }
  const restored = await f.inspect(retained);
  assert.equal(restored.file.id, before.file.id);
  assert.equal(restored.currentRevision.id, before.currentRevision.id);
  assert.deepEqual(restored.revisions, before.revisions);
});

test("a complete workspace scan retires a missing file identity before its path is recreated and read by Swarm", async t => {
  const f = await setup(t);
  const path = "recreated-reading.txt";
  await f.upload(f.sessionId, path, "Original closed measurement");
  const before = await f.provenance(path);
  await rename(f.workspacePath(path), resolve(f.api.root, "owned-removed-workspace-reading"));
  const scanned = await json<{ path: string }[]>(await f.api.request(`${f.scope}/files`));
  assert.ok(!scanned.some(file => file.path === path));
  const replacement = await f.upload(f.sessionId, path, "Replacement measurement");
  const restored = await f.inspect(path);
  assert.notEqual(restored.file.id, before.file.id);
  assert.equal(restored.currentRevision.contentHash, replacement.version.content.hash);
  assert.ok(restored.revisions.every(row => row.fileId !== before.file.id));
  assert.deepEqual(restored.lineage, []);
});

test("concurrent HTTP provenance readers and a Swarm lookup share one reconciled external revision", async t => {
  const f = await setup(t);
  const path = "observed-external-variance.txt";
  await f.upload(f.sessionId, path, "Owned reference");
  const before = await f.provenance(path);
  const bytes = "A larger measurement edited outside the application";
  await writeFile(f.workspacePath(path), bytes, "utf8");
  const stamp = new Date(Date.parse(before.currentRevision.modifiedAt) + 5_000);
  await utimes(f.workspacePath(path), stamp, stamp);
  const [left, right, model] = await Promise.all([f.provenance(path), f.provenance(path), f.inspect(path)]);
  assert.equal(left.currentRevision.origin, "unknown");
  assert.equal(left.currentRevision.size, Buffer.byteLength(bytes));
  assert.equal(left.file.id, before.file.id);
  assert.deepEqual(left.revisions.map(row => row.id), [before.currentRevision.id, left.currentRevision.id]);
  assert.equal(right.currentRevision.id, left.currentRevision.id);
  assert.deepEqual(model.revisions, left.revisions);
  assert.equal(await (await f.file(path)).text(), bytes);
});
