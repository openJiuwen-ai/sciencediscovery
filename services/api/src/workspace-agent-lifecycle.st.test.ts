// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import { requireValue } from "../../../test/helpers/st-assertions.js";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { ArtifactReadResult, ScientificArtifact, ScientificArtifactVersion, Session, WorkspaceFileProvenance } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { currentTest } from "../../../test/support/tagged/context.mjs";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { modelToolText } from "../../../test/helpers/swarm-model-result.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "agent:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Tool = Exclude<Fixture["planned"][number], unknown[]>;

async function read<T>(response: Response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function tools(f: Fixture, ...calls: Tool[]) {
  const firstRequest = f.modelRequests.length;
  const tagged = calls.map(entry => ({ ...entry, id: entry.id ?? randomUUID() }));
  f.planned.push(...tagged);
  const run = await f.start("Inspect the owned workspace and report the visible evidence.");
  assert.equal((await f.settle(run)).status, "completed");
  assert.equal(f.planned.length, 0);
  const finalRequest = f.modelRequests.slice(firstRequest).at(-1);
  assert.ok(finalRequest);
  const messages = finalRequest.messages as Array<{ role: string; content: string; tool_call_id?: string }>;
  const results = tagged.map(entry => requireValue(
    messages.find(message => message.role === "tool" && message.tool_call_id === entry.id),
    `tool receipt for ${entry.name}`,
  ));
  return Promise.all(results.map(message =>
    modelToolText(f.pagedResults.get(message.tool_call_id ?? "") ?? message.content)));
}

const call = (name: string, args: Record<string, unknown>): Tool => ({ name, arguments: args });
const readArtifact = (args: Record<string, unknown>): Tool =>
  call(currentTest()?.entry.backend === "hyperbot" ? "read_project_artifact" : "read_artifact", args);

async function upload(f: Fixture, owner: string, filename: string, blob: Blob) {
  const form = new FormData();
  form.append("files", blob, filename);
  await read(await f.api.request(`/api/sessions/${owner}/workspace/upload?conflict=overwrite`, { method: "POST", body: form }), 201);
}

async function published(f: Fixture, owner: string, filename: string, blob: Blob) {
  await upload(f, owner, filename, blob);
  const target = `/api/sessions/${owner}/artifacts`;
  const artifacts = await read<ScientificArtifact[]>(await f.api.request(target));
  const artifact = artifacts.find(item => item.logicalName === filename);
  assert.ok(artifact);
  const versions = await read<ScientificArtifactVersion[]>(await f.api.request(`${target}/${artifact.id}/versions`));
  const version = versions.at(-1);
  assert.ok(version);
  return { artifact, version };
}

async function sibling(f: Fixture) {
  return read<Session>(await f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "Owned upstream session" }, "POST"), 201);
}

function materialize(artifact: ScientificArtifact, version: ScientificArtifactVersion, path: string) {
  // `materialize_artifact` is deferred on this base: the planned call has to
  // discover it first, or the bridge answers with the promotion prompt.
  return { ...call("materialize_artifact", { artifact_id: artifact.id, version: version.version, path }), discover: true };
}

function file(f: Fixture, path: string) {
  return f.api.request(`/api/sessions/${f.sessionId}/file?` + new URLSearchParams({ path }));
}

async function fixture(t: Parameters<typeof agentArtifactFixture>[0], followPages = false) {
  const pagedResults = new Map<string, string>();
  let reading: { id: string; firstCall: string; pages: string[] } | undefined;
  const f = await agentArtifactFixture(t, {}, followPages && currentTest()?.entry.backend === "hyperbot" ? (request, response) => {
    if (!request.stream || !Array.isArray(request.messages)) return false;
    const message = request.messages.findLast(row => row.role === "tool" && typeof row.content === "string"
      && (row.tool_call_id?.startsWith("workspace-page-") || row.content.startsWith('{"status":"partial","result_id":')));
    if (!message) return false;
    const receipt = JSON.parse(message.content) as { result_id: string; text: string; next_offset: number | null };
    if (pagedResults.has(message.tool_call_id)) return false;
    assert.equal(typeof receipt.result_id, "string");
    assert.equal(typeof receipt.text, "string");
    reading ??= { id: receipt.result_id, firstCall: message.tool_call_id, pages: [] };
    assert.equal(receipt.result_id, reading.id);
    reading.pages.push(receipt.text);
    if (receipt.next_offset === null) {
      pagedResults.set(reading.firstCall, reading.pages.join(""));
      pagedResults.set(message.tool_call_id, receipt.text);
      reading = undefined;
      return false;
    }
    assert.equal(receipt.next_offset, reading.pages.join("").length);
    const call = { index: 0, id: `workspace-page-${receipt.next_offset}`, type: "function", function: {
      name: "read_tool_result", arguments: JSON.stringify({ result_id: reading.id, offset: receipt.next_offset }),
    } };
    response.setHeader("content-type", "text/event-stream");
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
    return true;
  } : undefined);
  return { ...f, pagedResults };
}

function provenance(f: Fixture, path: string) {
  return f.api.request(`/api/sessions/${f.sessionId}/workspace/provenance?` + new URLSearchParams({ path }))
    .then(response => read<WorkspaceFileProvenance>(response));
}

test("a whole small text file reaches the Native Agent's next model request with its original mixed line endings and Unicode", async t => {
  const f = await fixture(t);
  const source = "first\r\n实验\nlast no terminator";
  const path = await f.upload("line-endings.txt", source);
  const [model] = await tools(f, call("read_file", { path }));
  assert.equal(model, source);
  const actual = await file(f, path);
  assert.equal(actual.status, 200);
  assert.equal(await actual.text(), source);
});

test("a paginated workspace read tells the model exactly where to resume and an EOF page omits a next request", async t => {
  const f = await fixture(t);
  const path = await f.upload("ordered.txt", "owned line one\nowned line two\nowned line three\nowned line four");
  const [first, last] = await tools(f, call("read_file", { path, limit: 2 }), call("read_file", { path, offset: 3 }));
  assert.match(first ?? "", /lines 1-2.*\nContinue with read_file.*offset=3/s);
  assert.ok(first?.endsWith("owned line one\nowned line two\n"));
  assert.doesNotMatch(first ?? "", /owned line three/);
  assert.match(last ?? "", /lines 3-4 of 4.*This is the end of the file\./s);
  assert.ok(last?.endsWith("owned line three\nowned line four"));
});

test("reading an uploaded binary through the Native Agent sends a typed size summary while the user's download retains the bytes", async t => {
  const f = await fixture(t);
  const bytes = Uint8Array.from([0, 1, 2, 3, 255, 0, 65]);
  const path = "opaque.bin";
  await upload(f, f.sessionId, path, new Blob([bytes], { type: "application/octet-stream" }));
  const [model] = await tools(f, call("read_file", { path }));
  const result = JSON.parse(model ?? "{}");
  assert.equal(result.binary, true);
  assert.equal(result.size, bytes.byteLength);
  assert.equal(result.path, path);
  assert.equal(result.content, undefined);
  assert.deepEqual(new Uint8Array(await (await file(f, path)).arrayBuffer()), bytes);
});

test("an unreadable workspace directory gives the model a corrective error and the next read of the real file succeeds", async t => {
  const f = await fixture(t);
  const path = await f.upload("real.txt", "corrected workspace read");
  const [wrong, right] = await tools(f, call("read_file", { path: "." }), call("read_file", { path }));
  assert.match(wrong ?? "", /Not a readable file/i);
  assert.equal(right, "corrected workspace read");
});

test("the same Project agent obtains both an explicitly selected old artifact version and the newer default version from CAS", async t => {
  const f = await fixture(t);
  const source = await sibling(f);
  const name = "shared-versions.md";
  const first = await published(f, source.id, name, new Blob(["old reference measurements"], { type: "text/markdown" }));
  const latest = await published(f, source.id, name, new Blob(["new reference measurements"], { type: "text/markdown" }));
  const [oldBody, newBody] = await tools(f,
    readArtifact({ artifact_id: first.artifact.id, version: first.version.version }),
    readArtifact({ artifact_id: first.artifact.id }),
  );
  const oldRead = JSON.parse(oldBody ?? "{}") as ArtifactReadResult;
  const newRead = JSON.parse(newBody ?? "{}") as ArtifactReadResult;
  assert.equal(latest.artifact.id, first.artifact.id);
  assert.equal(oldRead.version.id, first.version.id);
  assert.equal(newRead.version.id, latest.version.id);
  assert.equal(oldRead.content, "old reference measurements");
  assert.equal(newRead.content, "new reference measurements");
});

test("an unavailable version gives the model an explicit error and a later valid cross-session read keeps its CAS identity", async t => {
  const f = await fixture(t);
  const source = await sibling(f);
  const item = await published(f, source.id, "lookup.md", new Blob(["Owned metadata"], { type: "text/markdown" }));
  const [missing, recovered] = await tools(f,
    readArtifact({ artifact_id: item.artifact.id, version: item.version.version + 10 }),
    readArtifact({ artifact_id: item.artifact.id, version: item.version.version }),
  );
  assert.match(missing ?? "", /Artifact version not found/);
  const result = JSON.parse(recovered ?? "{}") as ArtifactReadResult;
  assert.equal(result.version.content.hash, item.version.content.hash);
  assert.equal(result.content, "Owned metadata");
});

test("materializing an immutable sibling artifact publishes exact bytes with a provenance link retained across restart", async t => {
  const f = await fixture(t);
  const source = await sibling(f);
  const text = "Reference 替代\r\n";
  const item = await published(f, source.id, "reference.md", new Blob([text], { type: "text/markdown" }));
  const path = "work/input copy.md";
  const [receipt] = await tools(f, materialize(item.artifact, item.version, path));
  const body = JSON.parse(receipt ?? "{}");
  assert.equal(body.version_id, item.version.id);
  assert.equal(body.path, path);
  assert.equal(body.sha256, createHash("sha256").update(text).digest("hex"));
  assert.equal(await (await file(f, path)).text(), text);
  const before = await provenance(f, path);
  assert.equal(before.currentRevision.origin, "system");
  assert.ok(before.currentRevision.artifactVersionIds.includes(item.version.id));
  await f.api.stop();
  await f.api.start();
  assert.equal((await provenance(f, path)).currentRevision.id, before.currentRevision.id);
});

test("reusing an identical materialized file preserves its exact stored content hash and modification time", async t => {
  const f = await fixture(t);
  const source = await sibling(f);
  const item = await published(f, source.id, "repeatable.md", new Blob(["repeatable input"], { type: "text/markdown" }));
  const path = "repeat.md";
  const first = await tools(f, materialize(item.artifact, item.version, path));
  const before = await provenance(f, path);
  const second = await tools(f, materialize(item.artifact, item.version, path));
  const after = await provenance(f, path);
  assert.deepEqual(second.map(value => JSON.parse(value)), first.map(value => JSON.parse(value)));
  assert.equal(after.currentRevision.contentHash, before.currentRevision.contentHash);
  assert.equal(after.currentRevision.modifiedAt, before.currentRevision.modifiedAt);
  assert.equal(await (await file(f, path)).text(), "repeatable input");
});

test("a conflicting materialization preserves the user's existing file and permits a later copy to a free destination", async t => {
  const f = await fixture(t);
  const source = await sibling(f);
  const item = await published(f, source.id, "proposed.md", new Blob(["Version from upstream"], { type: "text/markdown" }));
  const kept = await f.upload("keep.md", "User retained original");
  const before = await provenance(f, kept);
  const [conflict, accepted] = await tools(f,
    materialize(item.artifact, item.version, kept), materialize(item.artifact, item.version, "separate.md"));
  assert.match(conflict ?? "", /Workspace file already exists/);
  assert.equal(JSON.parse(accepted ?? "{}").version_id, item.version.id);
  assert.equal(await (await file(f, kept)).text(), "User retained original");
  assert.equal(await (await file(f, "separate.md")).text(), "Version from upstream");
  assert.deepEqual((await provenance(f, kept)).currentRevision, before.currentRevision);
});

test("the Agent can copy binary artifact bytes without inlining those bytes into its next model request", async t => {
  const f = await fixture(t);
  const source = await sibling(f);
  const bytes = Uint8Array.from([0, 254, 0, 13, 6, 97]);
  const item = await published(f, source.id, "source.bin", new Blob([bytes], { type: "application/octet-stream" }));
  const path = "materialized.bin";
  const [asText, copied] = await tools(f, readArtifact({ artifact_id: item.artifact.id }), materialize(item.artifact, item.version, path));
  const result = JSON.parse(asText ?? "{}") as ArtifactReadResult;
  assert.equal(result.binary, true);
  assert.equal(result.content, undefined);
  assert.equal(JSON.parse(copied ?? "{}").sha256, item.version.content.hash);
  assert.deepEqual(new Uint8Array(await (await file(f, path)).arrayBuffer()), bytes);
});

test("a UTF-8 character split by the sniff boundary survives the workspace-to-model round trip", async t => {
  const f = await fixture(t);
  const text = `${"x".repeat(8191)}🧪\r\nMeasured value`;
  const path = await f.upload("split-codepoint.log", text);
  const [result] = await tools(f, call("read_file", { path }));
  assert.equal(result, text);
  assert.equal(Buffer.byteLength(requireValue(result, "result"), "utf8"), Buffer.byteLength(text, "utf8"));
});

test("the byte budget defers a whole subsequent line even when the requested line count allows it", async t => {
  const f = await fixture(t, true);
  const firstLine = `${"abc".repeat(12_000)}\r\n`;
  const second = `${"é".repeat(4000)}\n`;
  const path = await f.upload("byte-budget.txt", `${firstLine}${second}tail`);
  const [head, tail] = await tools(f, call("read_file", { path, limit: 8 }), call("read_file", { path, offset: 2 }));
  assert.match(head ?? "", /lines 1-1 .*36002 bytes shown\)\./);
  assert.match(head ?? "", /offset=2/);
  assert.equal(head?.split("\n").slice(2).join("\n"), firstLine);
  assert.ok(tail?.endsWith(`${second}tail`));
});

test("a wide workspace line ends at a full Unicode character and a later line is still addressable", async t => {
  const f = await fixture(t, true);
  const firstLine = `${"a".repeat(40_958)}🧪hidden-suffix\n`;
  const path = await f.upload("wide-line.txt", `${firstLine}independent second line\n`);
  const [first, next] = await tools(f, call("read_file", { path }), call("read_file", { path, offset: 2 }));
  assert.match(first ?? "", /40958 bytes shown/);
  assert.match(first ?? "", /Line 1 is wider than one page and was cut/);
  assert.equal(first?.split("\n").at(-1), "a".repeat(40_958));
  assert.match(next ?? "", /lines 2-2 of 2/);
  assert.ok(next?.endsWith("independent second line\n"));
  assert.equal(await (await file(f, path)).text(), `${firstLine}independent second line\n`);
});

test("a line ending exactly at the workspace byte budget needs no pagination envelope", async t => {
  const f = await fixture(t);
  const text = `${"界".repeat(13_653)}\n`;
  const path = await f.upload("exact-byte-limit.txt", text);
  const [result] = await tools(f, call("read_file", { path }));
  assert.equal(Buffer.byteLength(text, "utf8"), 40_960);
  assert.equal(result, text);
});

test("a later page can consist of a blank row with its original Windows line terminator", async t => {
  const f = await fixture(t);
  const path = await f.upload("blank-in-middle.log", "first\n\r\nfinal");
  const [blank, final] = await tools(f, call("read_file", { path, limit: 1, offset: 2 }), call("read_file", { path, offset: 3 }));
  assert.match(blank ?? "", /lines 2-2 .*2 bytes shown\)/);
  assert.match(blank ?? "", /offset=3/);
  assert.equal(blank?.split("\n").slice(2).join("\n"), "\r\n");
  assert.ok(final?.endsWith("\nfinal"));
});

test("a file with a text extension and embedded NUL is reported as binary on the model wire", async t => {
  const f = await fixture(t);
  const bytes = new TextEncoder().encode("owned sample\0with trailing bytes");
  const path = "corrupt-metrics.CSV";
  await upload(f, f.sessionId, path, new Blob([bytes], { type: "text/csv" }));
  const [result] = await tools(f, call("read_file", { path }));
  const report = JSON.parse(result ?? "{}");
  assert.equal(report.binary, true);
  assert.equal(report.mediaType, "text/csv");
  assert.equal(report.size, bytes.length);
  assert.doesNotMatch(result ?? "", /trailing bytes/);
  assert.deepEqual(new Uint8Array(await (await file(f, path)).arrayBuffer()), bytes);
});

test("a request far beyond EOF returns a terminal workspace page without exposing earlier rows", async t => {
  const f = await fixture(t);
  const path = await f.upload("before-offset.txt", "earlier only\r\n");
  const [result] = await tools(f, call("read_file", { path, offset: 90 }));
  assert.match(result ?? "", /of 1 .*0 bytes shown\)\./);
  assert.match(result ?? "", /This is the end of the file\./);
  assert.doesNotMatch(result ?? "", /earlier only|Continue with/);
});

test("a workspace page reread after replacing the uploaded file uses the current bytes", async t => {
  const f = await fixture(t);
  const path = await f.upload("live-observations.txt", "base\noriginal reading\n");
  const [before] = await tools(f, call("read_file", { path, offset: 2 }));
  await upload(f, f.sessionId, path, new Blob(["base\ncorrected reading\nadded reading"], { type: "text/plain" }));
  const [after] = await tools(f, call("read_file", { path, offset: 2 }));
  assert.ok(before?.endsWith("original reading\n"));
  assert.match(after ?? "", /lines 2-3 of 3/);
  assert.ok(after?.endsWith("corrected reading\nadded reading"));
  assert.doesNotMatch(after ?? "", /original reading/);
});
