// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { buildFeedbackRecord, buildFeedbackStatusPatch, createFeedbackOpenHook, createFeedbackStore, fetchFeedbackStatus, submitFeedbackFollowUp } from "./feedback-client.js";
import { deriveFeedbackTitle } from "./feedback.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"],
});

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

test("feedback store persists drafts, caps history and removes one receipt", () => {
  const store = createFeedbackStore("test-feedback");
  const local = storage();
  const install = store.readFeedbackInstallId(local);
  assert.equal(install, store.readFeedbackInstallId(local));
  const draft = { ...store.emptyFeedbackDraft(), body: "draft", includeDiagnostics: false };
  store.saveFeedbackDraft(local, draft);
  assert.deepEqual(store.loadFeedbackDraft(local), draft);
  store.saveFeedbackDraft(local, { ...draft, kind: "idea" });
  assert.equal(store.loadFeedbackDraft(local).kind, "idea");
  for (let index = 0; index < 55; index += 1) {
    store.saveFeedbackRecord(local, { receipt: `FB-${index}`, kind: "bug", title: String(index), submittedAt: String(index), status: "submitted" });
  }
  assert.equal(store.loadFeedbackHistory(local).length, 50);
  assert.equal(store.loadFeedbackHistory(local)[0]?.receipt, "FB-54");
  assert.equal(store.removeFeedbackRecord(local, "FB-54").some((item) => item.receipt === "FB-54"), false);
});

test("feedback history keeps the excerpt and still loads records written before it existed", () => {
  const store = createFeedbackStore("test-feedback");
  const local = storage();
  store.saveFeedbackRecord(local, {
    receipt: "FB-AAAA-1111",
    kind: "bug",
    title: "Title",
    excerpt: "What I actually sent",
    submittedAt: "2026-11-03T10:00:00.000Z",
    status: "submitted",
  });
  assert.equal(store.loadFeedbackHistory(local)[0]?.excerpt, "What I actually sent");

  // A record written before the excerpt field existed, and one with nothing
  // but the identity fields: both still load, the row falls back to the receipt.
  local.setItem("test-feedback-history", JSON.stringify([
    { receipt: "FB-BBBB-2222", kind: "bug", title: "Old title", submittedAt: "2026-11-03T10:00:00.000Z", status: "submitted" },
    { receipt: "FB-CCCC-3333", submittedAt: "2026-11-03T10:00:00.000Z" },
  ]));
  const history = store.loadFeedbackHistory(local);
  assert.equal(history.length, 2);
  assert.equal(history[0]?.excerpt, undefined);
  assert.equal(history[1]?.title, undefined);
});

test("a submitted record keeps the description without repeating its derived title", () => {
  const derived = buildFeedbackRecord({
    receipt: "FB-AAAA-2345",
    kind: "bug",
    title: "导出流程卡住",
    body: "导出流程卡住\n\n运行到第三步时卡住",
    submittedAt: "2026-12-02T03:34:53.398Z",
  });
  assert.equal(derived.title, "导出流程卡住");
  assert.equal(derived.excerpt, "运行到第三步时卡住");

  // A seeded title did not come from the body, so nothing is stripped.
  const seeded = buildFeedbackRecord({
    receipt: "FB-AAAA-2345",
    kind: "bug",
    title: "Connection refused",
    body: "导出流程卡住\n\n运行到第三步时卡住",
    submittedAt: "2026-12-02T03:34:53.398Z",
  });
  assert.equal(seeded.excerpt, "导出流程卡住 运行到第三步时卡住");

  // The offline/error-diagnostic seeders put the title into the body as its
  // first line too; it must be stripped like a derived one.
  const seededSame = buildFeedbackRecord({
    receipt: "FB-AAAA-2345",
    kind: "bug",
    title: "无法连接本地服务",
    body: "无法连接本地服务\n\n启动日志显示 4410 端口未监听",
    submittedAt: "2026-12-02T03:34:53.398Z",
  });
  assert.equal(seededSame.excerpt, "启动日志显示 4410 端口未监听");

  // A single line longer than the title cap: the stored excerpt must not start
  // with the truncated title.
  const longLine = `导出流程卡住${"很长的描述".repeat(30)}`;
  const longRecord = buildFeedbackRecord({
    receipt: "FB-AAAA-2345",
    kind: "bug",
    title: deriveFeedbackTitle(longLine),
    body: longLine,
    submittedAt: "2026-12-02T03:34:53.398Z",
  });
  assert.ok(!longRecord.excerpt?.startsWith(longRecord.title!));

  // A one-line description identical to the title stores no excerpt at all.
  const same = buildFeedbackRecord({
    receipt: "FB-AAAA-2345",
    kind: "bug",
    title: "导出流程卡住",
    body: "导出流程卡住",
    submittedAt: "2026-12-02T03:34:53.398Z",
  });
  assert.equal(same.excerpt, undefined);
});

test("feedback open hook delivers the latest seed and unsubscribes cleanly", () => {
  const hook = createFeedbackOpenHook();
  const received: unknown[] = [];
  const unsubscribe = hook.subscribeFeedbackOpen((seed) => received.push(seed));
  const seed = { kind: "bug" as const, title: "Broken", body: "details" };
  hook.openFeedback(seed);
  assert.deepEqual(received, [seed]);
  unsubscribe();
  hook.openFeedback({ title: "ignored" });
  assert.deepEqual(received, [seed]);
});

test("status lookup sends both halves of the key and parses the answer", async () => {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    calls.push(String(input));
    return new Response(JSON.stringify({
      receipt: "FB-AAAA-2345",
      status: "resolved",
      result: "已在最新版本修复。",
      updatedAt: "2026-11-03T10:00:00Z",
    }), { status: 200 });
  }) as typeof fetch;

  const result = await fetchFeedbackStatus("FB-AAAA-2345", "inst-1", { fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.ok && result.status.status, "resolved");
  assert.ok(calls[0]?.includes("/api/feedback/status?"));
  assert.ok(calls[0]?.includes("receipt=FB-AAAA-2345"));
  assert.ok(calls[0]?.includes("installId=inst-1"));
});

test("status lookup keeps no-record apart from a failed request", async () => {
  const respond = (status: number) => (async () => new Response("{}", { status })) as typeof fetch;

  const missing = await fetchFeedbackStatus("FB-AAAA-2345", "inst-1", { fetchImpl: respond(404) });
  assert.deepEqual(missing, { ok: false, failure: "no_record" });
  const limited = await fetchFeedbackStatus("FB-AAAA-2345", "inst-1", { fetchImpl: respond(429) });
  assert.deepEqual(limited, { ok: false, failure: "rate_limited" });
  const bad = await fetchFeedbackStatus("FB-AAAA-2345", "inst-1", { fetchImpl: respond(400) });
  assert.deepEqual(bad, { ok: false, failure: "invalid" });
  const broken = await fetchFeedbackStatus("FB-AAAA-2345", "inst-1", { fetchImpl: respond(502) });
  assert.deepEqual(broken, { ok: false, failure: "http" });
  const offline = await fetchFeedbackStatus("FB-AAAA-2345", "inst-1", {
    fetchImpl: (async () => { throw new Error("offline"); }) as typeof fetch,
  });
  assert.deepEqual(offline, { ok: false, failure: "network" });
});

test("status lookup rejects a malformed key before making a request", async () => {
  let called = false;
  const fetchImpl = (async () => { called = true; return new Response("{}", { status: 200 }); }) as typeof fetch;
  assert.deepEqual(await fetchFeedbackStatus("FB-1234-5678", "inst-1", { fetchImpl }), { ok: false, failure: "invalid" });
  assert.deepEqual(await fetchFeedbackStatus("FB-AAAA-2345", "", { fetchImpl }), { ok: false, failure: "invalid" });
  assert.equal(called, false);
});

test("updateFeedbackRecord patches one record without moving or duplicating it", () => {
  const store = createFeedbackStore("test-feedback");
  const local = storage();
  store.saveFeedbackRecord(local, { receipt: "FB-AAAA-1111", kind: "bug", title: "Old", submittedAt: "1", status: "submitted" });
  store.saveFeedbackRecord(local, { receipt: "FB-BBBB-2222", kind: "bug", title: "New", submittedAt: "2", status: "submitted" });

  const updated = store.updateFeedbackRecord(local, "FB-AAAA-1111", {
    status: "resolved",
    result: "已修复",
    statusCheckedAt: "2026-12-08T10:00:00Z",
  });
  assert.equal(updated.length, 2);
  assert.equal(updated[0]?.receipt, "FB-BBBB-2222");
  assert.equal(updated[1]?.receipt, "FB-AAAA-1111");
  assert.equal(updated[1]?.status, "resolved");
  assert.equal(updated[1]?.result, "已修复");
  assert.equal(store.loadFeedbackHistory(local)[1]?.status, "resolved");
});


test("a follow-up posts to its own route and maps the plugin failures", async () => {
  const calls: string[] = [];
  const okFetch = (async (input: string | URL | Request) => {
    calls.push(String(input));
    return new Response(JSON.stringify({ receipt: "FB-AAAA-2345", commentId: "77", createdAt: "2026-12-09T10:00:00Z" }), { status: 201 });
  }) as typeof fetch;
  const ok = await submitFeedbackFollowUp({
    v: 1, receipt: "FB-AAAA-2345", installId: "inst-1", body: "补充", clientTs: "2026-12-09T09:00:00Z",
  }, { fetchImpl: okFetch });
  assert.equal(ok.ok, true);
  assert.ok(calls[0]?.endsWith("/api/feedback/follow-up"));

  const respond = (status: number) => (async () => new Response("{}", { status })) as typeof fetch;
  const base = { v: 1 as const, receipt: "FB-AAAA-2345", installId: "inst-1", body: "补充", clientTs: "2026-12-09T09:00:00Z" };
  assert.deepEqual(await submitFeedbackFollowUp(base, { fetchImpl: respond(404) }), { ok: false, failure: "not_found" });
  assert.deepEqual(await submitFeedbackFollowUp(base, { fetchImpl: respond(409) }), { ok: false, failure: "duplicate" });
  const replay = await submitFeedbackFollowUp(base, {
    fetchImpl: (async () => new Response(JSON.stringify({ error: "duplicate", commentId: "77", createdAt: "2026-12-09T10:00:00Z" }), { status: 409 })) as typeof fetch,
  });
  assert.deepEqual(replay, { ok: true, commentId: "77", createdAt: "2026-12-09T10:00:00Z", replayed: true });
  const processing = await submitFeedbackFollowUp(base, {
    fetchImpl: (async () => new Response(JSON.stringify({ error: "processing" }), { status: 503 })) as typeof fetch,
  });
  assert.deepEqual(processing, { ok: false, failure: "processing" });
  const unverified = await submitFeedbackFollowUp(base, {
    fetchImpl: (async () => new Response(JSON.stringify({ error: "delivery_unverified" }), { status: 503 })) as typeof fetch,
  });
  assert.deepEqual(unverified, { ok: false, failure: "unverified" });
  const unavailable = await submitFeedbackFollowUp(base, {
    fetchImpl: (async () => new Response(JSON.stringify({ error: "unavailable" }), { status: 503 })) as typeof fetch,
  });
  assert.deepEqual(unavailable, { ok: false, failure: "unavailable" });
  assert.deepEqual(await submitFeedbackFollowUp(base, { fetchImpl: respond(429) }), { ok: false, failure: "rate_limited" });
  assert.deepEqual(await submitFeedbackFollowUp(base, {
    fetchImpl: (async () => { throw new Error("offline"); }) as typeof fetch,
  }), { ok: false, failure: "network" });
});

test("a follow-up updates lastReplyAt without adding a record", () => {
  const store = createFeedbackStore("test-feedback");
  const local = storage();
  store.saveFeedbackRecord(local, { receipt: "FB-AAAA-2345", kind: "bug", title: "Title", submittedAt: "1", status: "submitted" });
  const updated = store.updateFeedbackRecord(local, "FB-AAAA-2345", { lastReplyAt: "2026-12-09T10:00:00Z" });
  assert.equal(updated.length, 1);
  assert.equal(updated[0]?.lastReplyAt, "2026-12-09T10:00:00Z");
});

test("a failed comment read leaves the stored notes alone while [] retracts them", () => {
  const checkedAt = "2026-12-10T10:00:00Z";
  const stored = {
    receipt: "FB-AAAA-2345",
    kind: "bug" as const,
    submittedAt: "2026-12-02T03:34:53.398Z",
    status: "received" as const,
    notes: [{ id: "1", body: "请补充日志。", createdAt: "2026-12-09T10:00:00Z" }],
    notesTruncated: true,
    issueUrl: "https://github.com/openJiuwen-ai/sciencediscovery/issues/1",
  };
  const base = { receipt: "FB-AAAA-2345", status: "in-progress" as const, updatedAt: checkedAt };

  const patchWithoutNotes = buildFeedbackStatusPatch(base, checkedAt);
  assert.equal("notes" in patchWithoutNotes, false, "an absent notes field must not become a patch key");
  assert.equal("notesTruncated" in patchWithoutNotes, false);

  const kept = { ...stored, ...patchWithoutNotes };
  assert.equal(kept.notes.length, 1, "a failed read keeps what the user already sees");
  assert.equal(kept.notesTruncated, true);
  assert.equal(kept.issueUrl, undefined, "no marker in the issue body clears the link");

  const stillLinked = { ...stored, ...buildFeedbackStatusPatch({ ...base, issueUrl: stored.issueUrl }, checkedAt) };
  assert.equal(stillLinked.issueUrl, stored.issueUrl, "the link itself is part of the issue-body read");

  const retracted = { ...stored, ...buildFeedbackStatusPatch({ ...base, notes: [] }, checkedAt) };
  assert.deepEqual(retracted.notes, [], "only an empty list retracts a note");
  assert.equal(retracted.notesTruncated, undefined, "a full list clears a stale truncation flag");
});
