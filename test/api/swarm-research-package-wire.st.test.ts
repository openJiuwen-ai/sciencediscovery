// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import type { ResearchContinuationOperation, ScientificArtifact, ScientificArtifactVersion, SessionDetail, SessionRun } from "../../packages/schema/src/index.js";
import type { ResearchPackageExportStatus } from "../../services/api/src/research-package-exports.js";
import { nativeArtifactFixture, waitFor } from "../../services/api/src/native-artifact.fixture.js";
import { modelToolText } from "../helpers/swarm-model-result.fixture.js";
import { createTest } from "../support/tagged/compat.mjs";
import { verifySwarmRuntime } from "./swarm-runtime.fixture.js";

const { test, before } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "swarm:required", "status:external", "fixture:sdk"],
});
before(verifySwarmRuntime);

const markdown = "# Calibration\n\nReadings from the owned sample: 体积 7.25 β.\n";
const filename = "owned-calibration.md";
type Project = { id: string; firstSession: { id: string } };
type ImportReceipt = { importedSessionIds: string[]; artifactCount: number; sessionMapping: Record<string, string> };

async function json<T>(response: Response, status: number): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function byteResponse(response: Response): Promise<Buffer<ArrayBuffer>> {
  assert.equal(response.status, 200, await response.clone().text());
  return Buffer.from(await response.arrayBuffer());
}

async function setup(t: TestContext) {
  const f = await nativeArtifactFixture(t);
  const uploaded = await f.upload(filename, markdown);
  const published = await f.declare(uploaded, "Calibration evidence");
  assert.equal(uploaded, filename);
  const base = (id: string) => `/api/projects/${id}/research-package`;
  const source = base(f.project.id);
  const session = `sessionId=${f.sessionId}`;
  const options = { sessionId: f.sessionId, level: "complete", includeFullTrajectory: false, includeFullMemoryGraph: false };
  const query = `${session}&level=complete&includeFullTrajectory=0&includeFullMemoryGraph=0`;
  const archive = async (extra = "") => byteResponse(await f.api.request(`${source}?${query}${extra}`));
  const revision = async () => (await json<{ revision: string }>(await f.api.request(`${source}/preview?${query}`), 200)).revision;
  const startExport = async (rev?: string) => {
    const task = await json<ResearchPackageExportStatus>(await f.api.json(`${source}/exports`, { ...options, revision: rev ?? await revision() }, "POST"), 202);
    return `${source}/exports/${task.id}`;
  };
  const settleExport = async (path: string) => waitFor(async () => json<ResearchPackageExportStatus>(await f.api.request(path), 200),
    task => !["queued", "running"].includes(task.status));
  const target = async (name: string) => json<Project>(await f.api.json("/api/projects", { name }, "POST"), 201);
  const inspect = async (project: Project, body: Buffer<ArrayBuffer>) => json<{ packageChecksum: string; valid: boolean }>(
    await f.api.request(`${base(project.id)}/inspect`, { method: "POST", body }), 200);
  const importInto = (project: Project, body: Buffer<ArrayBuffer>, checksum?: string) => f.api.request(
    `${base(project.id)}/import?sessionId=${project.firstSession.id}${checksum ? `&inspectionChecksum=${encodeURIComponent(checksum)}` : ""}`,
    { method: "POST", body },
  );
  const detail = async (id: string) => json<SessionDetail>(await f.api.request(`/api/sessions/${id}`), 200);
  const sourceArtifacts = () => f.api.request(`/api/sessions/${f.sessionId}/artifacts`).then(response => json<ScientificArtifact[]>(response, 200));
  const assertImported = async (project: Project, response: Response, expectedArtifacts?: ScientificArtifact[]) => {
    const id = project.firstSession.id;
    const receipt = await json<ImportReceipt>(response, 201);
    assert.deepEqual(receipt.importedSessionIds, [id]);
    const original = expectedArtifacts ?? await sourceArtifacts();
    const artifacts = await json<ScientificArtifact[]>(await f.api.request(`/api/sessions/${id}/artifacts`), 200);
    assert.equal(receipt.artifactCount, original.length);
    assert.deepEqual(artifacts.map(artifact => artifact.logicalName).sort(), original.map(artifact => artifact.logicalName).sort());
    const publication = artifacts.find(artifact => artifact.logicalName === "Calibration evidence");
    assert.ok(publication);
    const versions = await json<ScientificArtifactVersion[]>(await f.api.request(`/api/sessions/${id}/artifacts/${publication.id}/versions`), 200);
    assert.equal(versions.length, 1);
    assert.equal(versions[0]?.content.hash, published.version.content.hash);
    const restored = await f.api.request(`/api/sessions/${id}/file?path=${filename}`);
    assert.equal(restored.status, 200);
    assert.equal(await restored.text(), markdown);
    const transcript = await detail(id);
    assert.ok(transcript.messages.some(message => message.content.includes(published.artifact.logicalName)));
    return publication;
  };
  return { ...f, base, archive, revision, startExport, settleExport, target, inspect, importInto, detail, assertImported, sourceArtifacts };
}

type PackageFixture = Awaited<ReturnType<typeof setup>>;

async function assertUnchangedDestination(f: PackageFixture, project: Project, before: SessionDetail) {
  const id = project.firstSession.id;
  const after = await f.detail(id);
  assert.deepEqual(after.messages, before.messages);
  assert.deepEqual(after.researchSnapshot, before.researchSnapshot);
  assert.deepEqual(await json<unknown[]>(await f.api.request(`/api/sessions/${id}/artifacts`), 200), []);
  assert.equal((await f.api.request(`/api/sessions/${id}/file?path=${filename}`)).status, 404);
}

test("a corrupt replacement archive leaves the current Swarm package inspection redeemable", async t => {
  const f = await setup(t);
  const bytes = await f.archive();
  const target = await f.target("Keep the valid calibration review");
  const before = await f.detail(target.firstSession.id);
  const entry = await f.inspect(target, bytes);
  const staging = resolve(f.api.root, "research-package-uploads");
  const ready = await readdir(staging);
  assert.equal(ready.length, 1);

  const damaged = Buffer.from(bytes);
  const crc = damaged.length - 8;
  damaged.writeUInt32LE((damaged.readUInt32LE(crc) ^ 1) >>> 0, crc);
  const refused = await f.api.request(`${f.base(target.id)}/inspect`, { method: "POST", body: damaged });
  const body = await json<{ code: string; error: string }>(refused, 400);
  assert.equal(body.code, "RESEARCH_PACKAGE_INVALID");
  assert.match(body.error, /archive is corrupt/u);
  assert.deepEqual(await readdir(staging), ready);
  await assertUnchangedDestination(f, target, before);
  await f.assertImported(target, await f.importInto(target, Buffer.alloc(0), entry.packageChecksum));
  await waitFor(() => readdir(staging), entries => entries.length === 0);
});

test("a direct restore rejects changed Swarm object bytes despite valid gzip and preserves the destination for retry", async t => {
  const f = await setup(t);
  const bytes = await f.archive();
  const target = await f.target("Reject a damaged calibration object");
  const before = await f.detail(target.firstSession.id);
  const archive = gunzipSync(bytes);
  const objectStart = archive.indexOf(Buffer.from(markdown));
  assert.ok(objectStart >= 512);
  assert.equal(archive.indexOf(Buffer.from(markdown), objectStart + 1), -1);
  const marker = archive.indexOf(Buffer.from("7.25"), objectStart);
  assert.ok(marker >= objectStart && marker < objectStart + Buffer.byteLength(markdown));
  archive[marker] = "8".charCodeAt(0);

  const refused = await f.importInto(target, gzipSync(archive));
  const body = await json<{ code: string; error: string }>(refused, 400);
  assert.equal(body.code, "RESEARCH_PACKAGE_INVALID");
  assert.match(body.error, /Package checksum mismatch: objects\/[a-f0-9]{64}/u);
  const staging = resolve(f.api.root, "research-package-uploads");
  assert.deepEqual(await readdir(staging), []);
  await assertUnchangedDestination(f, target, before);
  await f.assertImported(target, await f.importInto(target, bytes));
  await waitFor(() => readdir(staging), entries => entries.length === 0);
});

test("fresh Swarm evidence replaces an older unredeemed inspection within the same project", async t => {
  const f = await setup(t);
  const target = await f.target("Use the latest archive review");
  const first = await f.inspect(target, await f.archive());
  const staging = resolve(f.api.root, "research-package-uploads");
  const [oldDirectory] = await readdir(staging);
  assert.ok(oldDirectory);
  const path = await f.upload("second-reading.txt", "The second calibration was confirmed.");
  const second = await f.inspect(target, await f.archive());
  assert.notEqual(second.packageChecksum, first.packageChecksum);
  const [only] = await waitFor(() => readdir(staging), directories => directories.length === 1 && !directories.includes(oldDirectory));
  assert.ok(only);

  const before = await f.detail(target.firstSession.id);
  const stale = await json<{ error: string }>(await f.importInto(target, Buffer.alloc(0), first.packageChecksum), 409);
  assert.match(stale.error, /upload it again/u);
  await assertUnchangedDestination(f, target, before);
  assert.deepEqual(await readdir(staging), [only]);
  await f.assertImported(target, await f.importInto(target, Buffer.alloc(0), second.packageChecksum));
  const added = await f.api.request(`/api/sessions/${target.firstSession.id}/file?path=${path}`);
  assert.equal(added.status, 200);
  assert.equal(await added.text(), "The second calibration was confirmed.");
});

test("a refused restore into a used destination consumes the staged Swarm review and a new session can import the original bytes", async t => {
  const f = await setup(t);
  const target = await f.target("Choose a different calibration destination");
  const id = target.firstSession.id;
  const runPath = `/api/sessions/${id}/runs`;
  const used = await json<SessionRun>(await f.api.json(runPath, { content: "Record this separate calibration before import." }, "POST"), 201);
  await waitFor(() => f.api.request(`${runPath}/${used.id}`).then(response => json<SessionRun>(response, 200)), run => run.status === "completed");
  const before = await f.detail(id);
  const bytes = await f.archive();
  const review = await f.inspect(target, bytes);

  const refused = await json<{ error: string }>(await f.importInto(target, Buffer.alloc(0), review.packageChecksum), 409);
  assert.match(refused.error, /only available for a new empty session/u);
  assert.deepEqual((await f.detail(id)).messages, before.messages);
  const staging = resolve(f.api.root, "research-package-uploads");
  await waitFor(() => readdir(staging), entries => entries.length === 0);
  const destination = await json<{ id: string }>(await f.api.json(`/api/projects/${target.id}/sessions`, { title: "New calibration destination" }, "POST"), 201);
  const next = { ...target, firstSession: destination };
  const stale = await json<{ error: string }>(await f.importInto(next, Buffer.alloc(0), review.packageChecksum), 409);
  assert.match(stale.error, /upload it again/u);
  await f.assertImported(next, await f.importInto(next, bytes));
  assert.deepEqual((await f.detail(id)).messages, before.messages);
});

test("a project-wide Swarm export restores separate session transcripts and files without reusing the ambient empty session", async t => {
  const f = await setup(t);
  const sibling = await json<{ id: string }>(await f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "Independent instrument" }, "POST"), 201);
  const payload = "Independent calibration: 14 μm.";
  const form = new FormData();
  form.append("files", new Blob([payload], { type: "text/markdown" }), filename);
  const uploaded = await f.api.request(`/api/sessions/${sibling.id}/workspace/upload`, { method: "POST", body: form });
  assert.equal(uploaded.status, 201, await uploaded.clone().text());
  const callId = "read-sibling-calibration";
  f.planned.push({ name: "read_file", arguments: { path: filename }, id: callId });
  const prompt = "Read the independent instrument calibration.";
  const runPath = `/api/sessions/${sibling.id}/runs`;
  const run = await json<SessionRun>(await f.api.json(runPath, { content: prompt }, "POST"), 201);
  await waitFor(() => f.api.request(`${runPath}/${run.id}`).then(result => json<SessionRun>(result, 200)), current => current.status === "completed");
  const history = f.modelRequests.at(-1)?.messages as Array<{ role: string; tool_call_id?: string; content: string }>;
  const observed = history.find(message => message.role === "tool" && message.tool_call_id === callId);
  assert.ok(observed);
  assert.match(await modelToolText(observed.content), /14 μm/u);

  const archive = await byteResponse(await f.api.request(`${f.base(f.project.id)}?level=complete&includeFullTrajectory=0&includeFullMemoryGraph=0`));
  const target = await f.target("Independent project import");
  const ambient = await f.detail(target.firstSession.id);
  const imported = await json<ImportReceipt>(await f.api.request(`${f.base(target.id)}/import`, { method: "POST", body: archive }), 201);
  const main = imported.sessionMapping[f.sessionId];
  const copy = imported.sessionMapping[sibling.id];
  assert.ok(main && copy && main !== copy);
  assert.deepEqual(new Set(imported.importedSessionIds), new Set([main, copy]));
  assert.ok(!imported.importedSessionIds.includes(target.firstSession.id));

  for (const [id, text] of [[main, markdown], [copy, payload]] as const) {
    const file = await f.api.request(`/api/sessions/${id}/file?path=${filename}`);
    assert.equal(file.status, 200);
    assert.equal(await file.text(), text);
    assert.equal((await f.detail(id)).researchSnapshot?.state, "ready");
  }
  const mainMessages = (await f.detail(main)).messages;
  const copyMessages = (await f.detail(copy)).messages;
  assert.ok(!mainMessages.some(message => message.content === prompt));
  assert.equal(copyMessages.filter(message => message.role === "user" && message.content === prompt).length, 1);
  await assertUnchangedDestination(f, target, ambient);
});

test("a complete direct Swarm package upload works with a stale inspection hint after another review supersedes it", async t => {
  const f = await setup(t);
  const target = await f.target("Re-upload with stale review metadata");
  const previous = await f.archive();
  const previousArtifacts = await f.sourceArtifacts();
  const previousReview = await f.inspect(target, previous);
  const extra = await f.upload("independent-check.txt", "This check belongs only to the later package.");
  const latestReview = await f.inspect(target, await f.archive());
  assert.notEqual(previousReview.packageChecksum, latestReview.packageChecksum);

  await f.assertImported(target, await f.importInto(target, previous, previousReview.packageChecksum), previousArtifacts);
  assert.equal((await f.api.request(`/api/sessions/${target.firstSession.id}/file?path=${extra}`)).status, 404);
  const firstSession = await json<{ id: string }>(await f.api.json(`/api/projects/${target.id}/sessions`, { title: "Later package destination" }, "POST"), 201);
  const next = { ...target, firstSession };
  await f.assertImported(next, await f.importInto(next, Buffer.alloc(0), latestReview.packageChecksum));
  const latest = await f.api.request(`/api/sessions/${firstSession.id}/file?path=${extra}`);
  assert.equal(latest.status, 200);
  assert.equal(await latest.text(), "This check belongs only to the later package.");
});

test("restoring an archived empty target reopens its eligibility for the same Swarm archive", async t => {
  const f = await setup(t);
  const target = await f.target("Restore archived empty calibration target");
  const path = `/api/sessions/${target.firstSession.id}`;
  const bytes = await f.archive();
  await json(await f.api.json(`${path}/archive`, {}, "POST"), 200);
  const before = await f.detail(target.firstSession.id);
  const refused = await json<{ error: string }>(await f.importInto(target, bytes), 409);
  assert.match(refused.error, /archived and read-only/u);
  await assertUnchangedDestination(f, target, before);
  await json(await f.api.json(`${path}/restore`, {}, "POST"), 200);
  await f.assertImported(target, await f.importInto(target, bytes));
});

test("resubmitting a Swarm archive to its sealed destination preserves the first snapshot identity across Control restart", async t => {
  const f = await setup(t);
  const target = await f.target("Do not replace sealed calibration evidence");
  const id = target.firstSession.id;
  const original = await f.archive();
  const publication = await f.assertImported(target, await f.importInto(target, original));
  const before = await f.detail(id);
  assert.ok(before.researchSnapshot?.packageChecksum);
  await f.api.stop();
  await f.api.start();

  const duplicate = await json<{ code: string }>(await f.importInto(target, original), 409);
  assert.equal(duplicate.code, "SESSION_EVIDENCE_LOCKED");
  const after = await f.detail(id);
  assert.deepEqual(after.researchSnapshot, before.researchSnapshot);
  assert.deepEqual(after.messages, before.messages);
  const restoredArtifacts = await json<ScientificArtifact[]>(await f.api.request(`/api/sessions/${id}/artifacts`), 200);
  assert.deepEqual(restoredArtifacts.filter(artifact => artifact.logicalName === publication.logicalName).map(artifact => artifact.id), [publication.id]);
});

test("a truncated Swarm-created archive releases its inspection staging directory and accepts the complete retry", async t => {
  const f = await setup(t);
  const bytes = await f.archive();
  const target = await f.target("Calibration inspection retry");
  const staging = resolve(f.api.root, "research-package-uploads");
  const failed = await f.api.request(`${f.base(target.id)}/inspect`, { method: "POST", body: bytes.subarray(0, Math.floor(bytes.length / 2)) });
  assert.equal(failed.status, 400, await failed.clone().text());
  assert.deepEqual(await readdir(staging), []);
  assert.deepEqual((await f.detail(target.firstSession.id)).messages, []);
  const inspection = await f.inspect(target, bytes);
  assert.ok(inspection.valid && inspection.packageChecksum);
  await f.assertImported(target, await f.importInto(target, Buffer.alloc(0), inspection.packageChecksum));
  assert.deepEqual(await readdir(staging), []);
});

test("one inspected receipt can be redeemed only once by concurrent destinations in its project", async t => {
  const f = await setup(t);
  const target = await f.target("Calibration concurrent redemptions");
  const second = await json<{ id: string }>(await f.api.json(`/api/projects/${target.id}/sessions`, { title: "Second empty destination" }, "POST"), 201);
  const destinations = [target, { ...target, firstSession: second }];
  const bytes = await f.archive();
  const inspection = await f.inspect(target, bytes);
  const imports = await Promise.all(destinations.map(destination => f.importInto(destination, Buffer.alloc(0), inspection.packageChecksum)));
  assert.deepEqual(imports.map(response => response.status).sort(), [201, 409]);
  const winnerIndex = imports.findIndex(response => response.status === 201);
  const winner = await f.assertImported(destinations[winnerIndex]!, imports[winnerIndex]!);
  const retry = destinations[1 - winnerIndex]!;
  assert.deepEqual((await f.detail(retry.firstSession.id)).messages, []);
  const restored = await f.assertImported(retry, await f.importInto(retry, bytes));
  assert.notEqual(winner.id, restored.id);
});

test("a completed background archive keeps stable bytes after restart and cannot be downloaded or cancelled from a sibling project", async t => {
  const f = await setup(t);
  const target = await f.target("Separate archive scope");
  const task = await f.startExport();
  const settled = await f.settleExport(task);
  assert.equal(settled.status, "completed", JSON.stringify(settled));
  const bytes = await byteResponse(await f.api.request(`${task}/download`));
  await f.api.stop();
  await f.api.start();
  const foreign = `${f.base(target.id)}/exports/${settled.id}`;
  assert.equal((await f.api.request(foreign)).status, 404);
  assert.equal((await f.api.request(`${foreign}/download`)).status, 404);
  assert.equal((await f.api.json(`${foreign}/cancel`, {}, "POST")).status, 404);
  assert.deepEqual(await json<ResearchPackageExportStatus>(await f.api.json(`${task}/cancel`, {}, "POST"), 200), settled);
  assert.deepEqual(await byteResponse(await f.api.request(`${task}/download`)), bytes);
  await f.assertImported(target, await f.importInto(target, bytes));
});

test("a missing completed archive is refused on restart and a new task can export the same Swarm evidence", async t => {
  const f = await setup(t);
  const target = await f.target("Regenerated calibration archive");
  const original = await f.startExport();
  const saved = await f.settleExport(original);
  assert.equal(saved.status, "completed", JSON.stringify(saved));
  await f.api.stop();
  await rm(resolve(f.api.root, "research-package-exports", `${saved.id}.sdresearch`));
  await f.api.start();
  const recovered = await json<ResearchPackageExportStatus>(await f.api.request(original), 200);
  assert.equal(recovered.status, "failed");
  assert.match(recovered.error ?? "", /导出文件已过期/u);
  assert.equal((await f.api.request(`${original}/download`)).status, 404);
  const replacement = await f.startExport();
  assert.notEqual(replacement, original);
  assert.equal((await f.settleExport(replacement)).status, "completed");
  await f.assertImported(target, await f.importInto(target, await byteResponse(await f.api.request(`${replacement}/download`))));
});

test("a file added by the user after preview invalidates that revision and a fresh export captures bytes observed by Swarm", async t => {
  const f = await setup(t);
  const oldRevision = await f.revision();
  const note = "Calibration drift β = 0.125.";
  const path = await f.upload("calibration-drift.txt", note);
  const toolId = "read-calibration-drift";
  f.planned.push({ name: "read_file", arguments: { path }, id: toolId });
  assert.equal((await f.settle(await f.start("Read the uploaded drift observation."))).status, "completed");
  const last = f.modelRequests.at(-1)?.messages as Array<{ role: string; tool_call_id?: string; content: string }>;
  const tool = last.find(message => message.role === "tool" && message.tool_call_id === toolId);
  assert.ok(tool);
  assert.match(await modelToolText(tool.content), /Calibration drift β = 0\.125/u);
  const stale = await f.startExport(oldRevision);
  const rejected = await f.settleExport(stale);
  assert.equal(rejected.status, "failed");
  assert.match(rejected.error ?? "", /会话内容已更新/u);
  assert.equal((await f.api.request(`${stale}/download`)).status, 404);
  const fresh = await f.startExport();
  assert.equal((await f.settleExport(fresh)).status, "completed");
  const target = await f.target("Fresh calibration observation");
  await f.assertImported(target, await f.importInto(target, await byteResponse(await f.api.request(`${fresh}/download`))));
  const copied = await f.api.request(`/api/sessions/${target.firstSession.id}/file?path=${encodeURIComponent(path)}`);
  assert.equal(copied.status, 200);
  assert.equal(await copied.text(), note);
});

test("the background export restores only the requested Unicode file selection alongside a Swarm publication", async t => {
  const f = await setup(t);
  const picked = await f.upload("选定校准 β.txt", "Retain only the selected calibration note.");
  const unrelated = await f.upload("unselected.txt", "Exclude the other note from the archive.");
  const files = [filename, picked, picked];
  const selection = new URLSearchParams({ sessionId: f.sessionId, level: "complete", customFiles: "1", includeFullTrajectory: "0", includeFullMemoryGraph: "0" });
  for (const path of files) selection.append("filePath", path);
  const root = f.base(f.project.id);
  const preview = await json<{ revision: string; files: Array<{ path: string; selected?: boolean }> }>(
    await f.api.request(`${root}/preview?${selection}`), 200);
  assert.equal(preview.files.filter(row => row.path === picked && row.selected).length, 1);
  assert.equal(preview.files.find(row => row.path === unrelated)?.selected, false);
  const queued = await json<ResearchPackageExportStatus>(await f.api.json(`${root}/exports`, {
    sessionId: f.sessionId, level: "complete", revision: preview.revision, filePaths: files,
  }, "POST"), 202);
  const path = `${root}/exports/${queued.id}`;
  assert.equal((await f.settleExport(path)).status, "completed");
  const target = await f.target("Only selected calibration files");
  await f.assertImported(target, await f.importInto(target, await byteResponse(await f.api.request(`${path}/download`))));
  const restored = (name: string) => f.api.request(`/api/sessions/${target.firstSession.id}/file?path=${encodeURIComponent(name)}`);
  assert.equal(await (await restored(picked)).text(), "Retain only the selected calibration note.");
  assert.equal((await restored(unrelated)).status, 404);
});

test("a completed Swarm conversation in the selected import destination survives a refused restore and stays writable", async t => {
  const f = await setup(t);
  const target = await f.target("Calibration destination already in use");
  const id = target.firstSession.id;
  const prompt = "Keep this destination's independently acquired reading.";
  const run = await json<SessionRun>(await f.api.json(`/api/sessions/${id}/runs`, { content: prompt }, "POST"), 201);
  assert.equal((await waitFor(async () => json<SessionRun>(await f.api.request(`/api/sessions/${id}/runs/${run.id}`), 200),
    row => row.status === "completed")).id, run.id);
  const before = await f.detail(id);
  const result = await f.importInto(target, await f.archive());
  assert.equal(result.status, 409, await result.clone().text());
  assert.match(await result.text(), /only available for a new empty session/u);
  assert.deepEqual((await f.detail(id)).messages, before.messages);
  assert.equal((await f.detail(id)).researchSnapshot, before.researchSnapshot);
  const next = await json<SessionRun>(await f.api.json(`/api/sessions/${id}/runs`, { content: "Confirm the destination still accepts independent work." }, "POST"), 201);
  await waitFor(async () => json<SessionRun>(await f.api.request(`/api/sessions/${id}/runs/${next.id}`), 200), row => row.status === "completed");
  assert.deepEqual((await f.detail(id)).messages.filter(message => message.role === "user").map(message => message.content),
    [prompt, "Confirm the destination still accepts independent work."]);
});

test("a Swarm research copy formed from an imported package can read its restored data without changing the source transcript", async t => {
  const f = await setup(t);
  const target = await f.target("Imported evidence for a new calibration");
  const id = target.firstSession.id;
  await f.assertImported(target, await f.importInto(target, await f.archive()));
  const before = await f.detail(id);
  const path = `/api/sessions/${id}/research-continuations`;
  const request = { requestId: "owned-continue-imported-calibration" };
  const first = await json<ResearchContinuationOperation>(await f.api.json(path, request, "POST"), 202);
  const completed = await waitFor(async () => json<ResearchContinuationOperation>(await f.api.request(`${path}/${first.id}`), 200),
    operation => operation.state === "ready" || operation.state === "failed");
  assert.equal(completed.state, "ready", JSON.stringify(completed));
  assert.equal((await json<ResearchContinuationOperation>(await f.api.json(path, request, "POST"), 202)).id, first.id);
  const copy = completed.entrySessionId;
  assert.ok(copy && copy !== id);
  const callId = "continue-read-restored-calibration";
  f.planned.push({ name: "read_file", arguments: { path: filename }, id: callId });
  const prompt = "Read the archived calibration as part of this new session.";
  const runPath = `/api/sessions/${copy}/runs`;
  const run = await json<SessionRun>(await f.api.json(runPath, { content: prompt }, "POST"), 201);
  await waitFor(async () => json<SessionRun>(await f.api.request(`${runPath}/${run.id}`), 200), row => row.status === "completed");
  const history = f.modelRequests.at(-1)?.messages as Array<{ role: string; tool_call_id?: string; content: string }>;
  const receipt = history.find(row => row.role === "tool" && row.tool_call_id === callId);
  assert.ok(receipt);
  assert.match(await modelToolText(receipt.content), /体积 7\.25 β/u);
  assert.deepEqual((await f.detail(id)).messages, before.messages);
  assert.equal((await f.detail(copy)).messages.filter(message => message.content === prompt).length, 1);
});

test("an expired background export removes both the Swarm archive and its durable receipt during initialization", async t => {
  const f = await setup(t);
  const path = await f.startExport();
  const completed = await f.settleExport(path);
  assert.equal(completed.status, "completed");
  await f.api.stop();
  const directory = resolve(f.api.root, "research-package-exports");
  const journal = resolve(directory, `${completed.id}.json`);
  const saved = JSON.parse(await readFile(journal, "utf8")) as ResearchPackageExportStatus;
  await writeFile(journal, JSON.stringify({ ...saved, updatedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() }));
  await f.api.start();
  assert.equal((await f.api.request(`${path}/download`)).status, 404);
  assert.equal((await f.api.request(path)).status, 404);
  assert.ok((await readdir(directory)).every(file => !file.startsWith(completed.id)));
  const target = await f.target("Archived evidence after export expiry");
  await f.assertImported(target, await f.importInto(target, await f.archive()));
});

test("a fresh export can replace an interrupted background export without adopting its partial archive after restart", async t => {
  const f = await setup(t);
  const path = await f.startExport();
  const completed = await f.settleExport(path);
  assert.equal(completed.status, "completed");
  await f.api.stop();
  const directory = resolve(f.api.root, "research-package-exports");
  const journal = resolve(directory, `${completed.id}.json`);
  const saved = JSON.parse(await readFile(journal, "utf8")) as ResearchPackageExportStatus;
  await writeFile(journal, JSON.stringify({ ...saved, status: "running" }));
  await writeFile(resolve(directory, `${completed.id}.sdresearch`), "incomplete export frame");
  await f.api.start();
  const recovered = await json<ResearchPackageExportStatus>(await f.api.request(path), 200);
  assert.equal(recovered.status, "failed");
  assert.match(recovered.error ?? "", /服务重启时导出尚未完成/u);
  assert.equal((await f.api.request(`${path}/download`)).status, 404);
  const replacement = await f.startExport();
  assert.notEqual(replacement, path);
  assert.equal((await f.settleExport(replacement)).status, "completed");
  const target = await f.target("Restarted background export");
  await f.assertImported(target, await f.importInto(target, await byteResponse(await f.api.request(`${replacement}/download`))));
  const stable = JSON.parse(await readFile(journal, "utf8")) as ResearchPackageExportStatus;
  assert.equal(stable.status, "failed");
});
