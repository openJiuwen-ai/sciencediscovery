// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { findCaseNotes, saveCaseNote, verifyCaseNote } from "../src/api/case-notes.js";
import { ApiRequestError } from "../src/api/client.js";
import { json, split, StubClient } from "./api-stub.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const caseId = "a".repeat(64);
const note = {
  goal: "Count files", action: "Read the listing", outcome: "Three files",
  conditions: "At noon", limitations: "Top level only",
};
const input = { ...note, evidenceVersionIds: ["note-v2"] };
const citation = {
  caseId, artifactId: "local-file", versionId: "local-v2", name: "note.txt", version: 2, sha256: "b".repeat(64),
};
const verified = { status: "usable", caseId, ...note, citations: [citation] };

test("saving a note sends only the text and the chosen evidence versions to the current session", async () => {
  const receipt = { caseId, artifactId: "note", versionId: "note-record" };
  const stub = new StubClient().reply(receipt);
  const draft = { ...input, scopeId: "other", caseId, citations: [citation] };
  assert.deepEqual(await saveCaseNote(stub.asClient(), "s/1", draft), receipt);
  assert.equal(stub.calls.length, 1);
  const call = stub.calls[0]!;
  assert.equal(call.path, "/api/sessions/s%2F1/research-cases");
  assert.equal(call.init.method, "POST");
  assert.deepEqual(json(call), input);
});

test("search keeps the server's counts and degradation but does not publish unverified sources", async () => {
  const hit = { ...note, caseId };
  const summary = { total: 8, unavailable: 2, degraded: "index offline" };
  const stub = new StubClient().reply({
    ...summary, hits: [{ ...hit, evidence: [{ versionId: "before-import" }], citations: [citation] }],
  }).reply({ hits: [], total: 0, unavailable: 0 });
  const query = "文件 A+B & limit=10? #";
  assert.deepEqual(await findCaseNotes(stub.asClient(), "s/1", query), { ...summary, hits: [hit] });
  const call = stub.calls[0]!;
  const parts = split(call);
  assert.equal(parts.pathname, "/api/sessions/s%2F1/research-cases");
  assert.deepEqual([...parts.query], [["query", query]]);
  assert.equal(call.init.method ?? "GET", "GET");
  assert.equal(call.init.body, undefined);
  assert.deepEqual(await findCaseNotes(stub.asClient(), "s/1", ""), { hits: [], total: 0, unavailable: 0 });
  assert.equal(split(stub.calls[1]!).query.get("query"), "");
  assert.equal(stub.calls.length, 2);
});

test("verify resolves the pinned version in each session and preserves negative verification results", async () => {
  const mapped = { ...verified, citations: [{ ...citation, artifactId: "copy-file", versionId: "copy-v2" }] };
  const stub = new StubClient().reply(verified).reply(mapped);
  const client = stub.asClient();
  assert.deepEqual(await verifyCaseNote(client, "snapshot", caseId), verified);
  assert.deepEqual(await verifyCaseNote(client, "copy/1", caseId), mapped);
  assert.deepEqual(stub.calls.map(call => [call.init.method ?? "GET", call.path]), [
    ["GET", "/api/sessions/snapshot/research-cases/" + caseId + "/verify"],
    ["GET", "/api/sessions/copy%2F1/research-cases/" + caseId + "/verify"],
  ]);
  for (const status of ["out-of-scope", "unavailable", "unreadable"]) {
    const refusal = { caseId, status, reason: "evidence unavailable" };
    stub.reply({ ...verified, ...refusal });
    assert.deepEqual(await verifyCaseNote(client, "copy/1", caseId), refusal);
  }
});

test("a mismatched or incomplete verification cannot yield a usable citation", async () => {
  const stub = new StubClient();
  await assert.rejects(verifyCaseNote(stub.asClient(), "s", "../other"), /Invalid case ID/);
  assert.equal(stub.calls.length, 0);
  const other = "c".repeat(64);
  stub.reply({ ...verified, caseId: other });
  await assert.rejects(verifyCaseNote(stub.asClient(), "s", caseId), /different case/);
  for (const citations of [[], [{ ...citation, caseId: other }], [{ ...citation, sha256: "" }], [{ ...citation, version: 0 }]]) {
    stub.reply({ ...verified, citations });
    await assert.rejects(verifyCaseNote(stub.asClient(), "s", caseId), /Invalid case citation/);
  }
});

test("the three explicit operations forward cancellation and never retry a rejected write", async () => {
  const denied = new ApiRequestError("read-only", 403);
  const stub = new StubClient().fail(denied);
  const client = stub.asClient();
  await assert.rejects(saveCaseNote(client, "snapshot", input), error => error === denied);
  assert.equal(stub.calls.length, 1);
  for (const operation of [
    (signal: AbortSignal) => saveCaseNote(client, "s", input, signal),
    (signal: AbortSignal) => findCaseNotes(client, "s", "note", signal),
    (signal: AbortSignal) => verifyCaseNote(client, "s", caseId, signal),
  ]) {
    const controller = new AbortController();
    stub.reply(new Promise<never>(() => {}));
    const pending = operation(controller.signal);
    assert.equal(stub.calls.at(-1)?.init.signal, controller.signal);
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
  }
  assert.equal(stub.calls.length, 4);
});
