// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { CreateProjectResponse } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ArtifactDashboard, ArtifactPreviewPayload } from "./artifact-dashboard.js";
import { apiFixture } from "./http.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});

type Api = Awaited<ReturnType<typeof apiFixture>>;

async function read<T>(response: Response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function createOwner(api: Api, name = "Owned scientific previews") {
  const owner = await read<CreateProjectResponse>(await api.json("/api/projects", { name }, "POST"), 201);
  return owner.firstSession.id;
}

function dashboard(api: Api, id: string) {
  return api.request(`/api/sessions/${id}/artifact-dashboard`).then(response => read<ArtifactDashboard>(response));
}

async function upload(api: Api, id: string, filename: string, source: string, mediaType: string) {
  const form = new FormData();
  form.append("files", new Blob([source], { type: mediaType }), filename);
  await read(await api.request(`/api/sessions/${id}/workspace/upload?conflict=overwrite`, { method: "POST", body: form }), 201);
}

function preview(api: Api, id: string, version: string, params: Record<string, string> = {}) {
  return api.request(`/api/sessions/${id}/artifact-versions/${version}/preview?` + new URLSearchParams(params))
    .then(response => read<ArtifactPreviewPayload>(response));
}

async function record(api: Api, id: string, filename: string) {
  const entry = (await dashboard(api, id)).artifacts.find(item => item.artifact.logicalName === filename);
  assert.ok(entry?.latestVersionId, `Expected versioned upload for ${filename}`);
  return { ...entry, latestVersionId: entry.latestVersionId };
}

async function put(api: Api, id: string, filename: string, source: string, mediaType: string) {
  await upload(api, id, filename, source, mediaType);
  return (await record(api, id, filename)).latestVersionId;
}

function content(api: Api, id: string, version: string) {
  return api.request(`/api/sessions/${id}/artifact-versions/${version}/content`);
}

function notebook(cells: unknown[]) {
  return JSON.stringify({ cells, metadata: {}, nbformat: 4, nbformat_minor: 5 });
}

test("notebook uploads preserve unedited source while previewing only supported cells in original order", async t => {
  const api = await apiFixture(t);
  const owner = await createOwner(api);
  const source = notebook([
    { cell_type: "markdown", source: ["# Recorded", "\n观察"] },
    { cell_type: "third-party", source: ["hidden from the notebook viewer"] },
    { cell_type: "code", source: "result = 2", execution_count: null },
    { cell_type: "raw", source: "literal" },
  ]);
  const version = await put(api, owner, "measurements.ipynb", source, "application/x-ipynb+json");
  const view = await preview(api, owner, version, { maxCells: "2" });
  assert.equal(view.mode, "notebook-cells");
  assert.equal(view.editable, false);
  assert.equal(view.totalCells, 4);
  assert.equal(view.truncated, true);
  assert.deepEqual(view.cells, [
    { cell_type: "markdown", source: "# Recorded\n观察" },
    { cell_type: "code", source: "result = 2", execution_count: null },
  ]);
  assert.equal(await (await content(api, owner, version)).text(), source);
});

test("a malformed notebook version remains independently downloadable after replacement with valid cells", async t => {
  const api = await apiFixture(t);
  const owner = await createOwner(api);
  const source = '{"cells": [';
  const filename = "replaceable.ipynb";
  const prior = await put(api, owner, filename, source, "application/x-ipynb+json");
  const newest = await put(api, owner, filename, notebook([{ cell_type: "raw", source: "repaired" }]), "application/x-ipynb+json");
  assert.notEqual(prior, newest);
  await api.stop();
  await api.start();
  const entry = await record(api, owner, filename);
  assert.equal(entry.latestVersionId, newest);
  assert.deepEqual(entry.versions.map(item => item.id), [prior, newest]);
  const old = await preview(api, owner, prior);
  const current = await preview(api, owner, newest);
  assert.equal(old.mode, "notebook-cells");
  assert.deepEqual(old.cells, []);
  assert.equal(current.mode, "notebook-cells");
  assert.deepEqual(current.cells, [{ cell_type: "raw", source: "repaired" }]);
  assert.equal(await (await content(api, owner, prior)).text(), source);
});

test("oversize requested row counts remain capped on HTTP while the downloadable CSV retains every row", async t => {
  const api = await apiFixture(t);
  const owner = await createOwner(api);
  const source = "id,value\n" + Array.from({ length: 150 }, (_, index) => `${index},owned-${index}\n`).join("");
  const version = await put(api, owner, "owned-table.csv", source, "text/csv");
  const view = await preview(api, owner, version, { maxRows: "10000" });
  assert.equal(view.mode, "dataset-table");
  assert.deepEqual(view.columns, ["id", "value"]);
  assert.equal(view.rows.length, 100);
  assert.deepEqual(view.rows.at(-1), ["99", "owned-99"]);
  assert.equal(view.totalRows, 150);
  assert.equal(view.truncated, true);
  const bytes = await content(api, owner, version);
  assert.equal(bytes.status, 200);
  assert.equal(await bytes.text(), source);
});

test("tabular JSON keeps exact oversized integer text and independently budgets raw text and rows on HTTP", async t => {
  const api = await apiFixture(t);
  const owner = await createOwner(api);
  const source = '[{"n":526990254658615019,"tag":"样本"},{"other":[1,2],"n":3}]';
  const version = await put(api, owner, "counts.json", source, "application/json");
  const view = await preview(api, owner, version, { maxRows: "1", maxChars: "17" });
  assert.equal(view.mode, "dataset-table");
  assert.deepEqual(view.columns, ["n", "tag", "other"]);
  assert.deepEqual(view.rows, [["526990254658615019", "样本", ""]]);
  assert.equal(view.totalRows, 2);
  assert.ok(view.rawJson?.truncated);
  assert.equal(view.rawJson?.source.length, 17);
  assert.equal(await (await content(api, owner, version)).text(), source);
});

test("archiving a renamed project session preserves its artifact preview and downloadable version", async t => {
  const api = await apiFixture(t);
  const owner = await createOwner(api);
  const version = await put(api, owner, "retained.md", "Observation on disk", "text/markdown");
  const before = await preview(api, owner, version);
  const oldTitle = (await dashboard(api, owner)).context.sessionTitle;
  const title = "Retitled archived observation";
  await read(await api.json(`/api/sessions/${owner}`, { title }, "PATCH"));
  await read(await api.json(`/api/sessions/${owner}/archive`, {}, "POST"));
  assert.notEqual(oldTitle, title);
  assert.equal((await dashboard(api, owner)).context.sessionTitle, title);
  assert.deepEqual(await preview(api, owner, version), before);
  assert.equal(await (await content(api, owner, version)).text(), "Observation on disk");
});

test("a large HTML report preview identifies its inline cap while the same immutable version serves all bytes", async t => {
  const api = await apiFixture(t, {
    workspaceUpload: { maxFileBytes: 4_000_000, maxRequestBytes: 5_000_000, maxWorkspaceBytes: 6_000_000 },
  });
  const owner = await createOwner(api);
  const source = "<!doctype html><pre>" + "R".repeat(2 * 1024 * 1024) + "</pre>";
  const version = await put(api, owner, "large-report.html", source, "text/html");
  const view = await preview(api, owner, version);
  assert.equal(view.mode, "html-iframe");
  assert.equal(view.size, Buffer.byteLength(source));
  assert.equal(view.truncated, true);
  assert.match(view.note ?? "", /inline preview budget/);
  const bytes = await api.request(view.contentUrl);
  assert.equal(bytes.status, 200);
  assert.match(bytes.headers.get("content-type") ?? "", /^text\/html/);
  assert.equal(await bytes.text(), source);
});

test("an SVG at the large figure size receives a resolution note and its version URL remains usable", async t => {
  const api = await apiFixture(t, {
    workspaceUpload: { maxFileBytes: 6_000_000, maxRequestBytes: 7_000_000, maxWorkspaceBytes: 8_000_000 },
  });
  const owner = await createOwner(api);
  const source = '<svg xmlns="http://www.w3.org/2000/svg"><desc>' + "f".repeat(5 * 1024 * 1024) + "</desc></svg>";
  const version = await put(api, owner, "large-figure.svg", source, "image/svg+xml");
  const view = await preview(api, owner, version);
  assert.equal(view.mode, "figure-url");
  assert.equal(view.truncated, false);
  assert.match(view.note ?? "", /full-resolution/);
  assert.equal(view.contentUrl, `/api/sessions/${owner}/artifact-versions/${version}/content`);
  assert.equal(await (await api.request(view.contentUrl)).text(), source);
});

test("an unsupported artifact type is returned as an immutable binary download without an inline representation", async t => {
  const api = await apiFixture(t);
  const owner = await createOwner(api);
  const source = "Owned format octets\u0000\u0001";
  const version = await put(api, owner, "attachment.owned", source, "application/octet-stream");
  const view = await preview(api, owner, version);
  assert.equal(view.mode, "binary-fallback");
  assert.equal(view.kind, "other");
  assert.equal(view.size, Buffer.byteLength(source));
  assert.match(view.note ?? "", /No inline preview/);
  const bytes = await api.request(view.contentUrl);
  assert.equal(bytes.status, 200);
  assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), Buffer.from(source));
});

test("a malformed text limit falls back to the LaTeX default and a valid cap never splits a supplementary character", async t => {
  const api = await apiFixture(t);
  const owner = await createOwner(api);
  const source = "A🧪BC";
  const version = await put(api, owner, "analysis.tex", source, "application/x-tex");
  const fallback = await preview(api, owner, version, { maxChars: "2.1" });
  const cut = await preview(api, owner, version, { maxChars: "2" });
  assert.equal(fallback.mode, "latex-source");
  assert.equal(fallback.source, source);
  assert.equal(fallback.truncated, false);
  assert.equal(cut.mode, "latex-source");
  assert.equal(cut.source, "A");
  assert.equal(cut.totalChars, source.length);
  assert.equal(cut.truncated, true);
});
