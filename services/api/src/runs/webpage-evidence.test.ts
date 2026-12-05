// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { CasStore } from "@sciencediscovery/cas";
import type { DeclareEvidenceInput, MemoryGraphMatchResponse } from "@sciencediscovery/schema";
import { WebPageEvidenceGate } from "./webpage-evidence.js";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const input: DeclareEvidenceInput = { content: "Finding", locator: "Abstract", evidenceType: "text", confidence: "high", strength: "direct", sourceWebpageLink: "https://pnas.example/paper" };
const challenge = "URL: https://pnas.example/paper\nStatus: 200\nContent:\nTitle: Just a moment...\nWarning: This page maybe requiring CAPTCHA, please make sure you are authorized to access this page.";

test("legacy content_hash cannot authorize CAPTCHA evidence; query metadata is corrected without mutating history", async t => {
  const dir = await mkdtemp(join(tmpdir(), "web-evidence-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const cas = new CasStore(dir, "data"); const ref = await cas.put(challenge);
  const gate = new WebPageEvidenceGate(dir); let declarations = 0;
  const client = { getWebPageContentHash: async () => ({ contentHash: ref.hash }),
    declareEvidence: async () => { declarations++; return { status: "ok" as const, evidenceId: "ev" }; } };
  const result = await gate.declare(input, "own-session", client);
  assert.equal(result.status, "error");
  if (result.status === "error") assert.equal(result.code, "source_webpage_content_unavailable");
  assert.equal(declarations, 0);
  const graph: MemoryGraphMatchResponse = { total: 1, truncated: false, hits: [{ label: "WebPage", id: "url:https://pnas.example/paper", excerpt: "Paper title", createdAt: "now", extra: { has_full_content: true, content_hash: ref.hash } }] };
  const sanitized = await gate.annotate(graph);
  assert.equal(sanitized.hits[0]?.extra.has_full_content, false);
  assert.equal(sanitized.hits[0]?.extra.content_unavailable_reason, "access_challenge");
  assert.equal(graph.hits[0]?.extra.has_full_content, true);
  assert.equal((await cas.read(ref.hash)).toString(), challenge, "audit content is preserved");
});

test("valid recorded text remains eligible, other source kinds bypass webpage lookup", async t => {
  const dir = await mkdtemp(join(tmpdir(), "web-evidence-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const ref = await new CasStore(dir, "data").put("A short scientific abstract.");
  const gate = new WebPageEvidenceGate(dir); const lookups: string[] = []; let declarations = 0;
  const client = { getWebPageContentHash: async (sid: string, id: string) => { assert.equal(sid, "own-session"); lookups.push(id); return { contentHash: ref.hash }; },
    declareEvidence: async () => { declarations++; return { status: "ok" as const }; } };
  assert.equal((await gate.declare({ ...input, sourceWebpageLink: "HTTP://PNAS.EXAMPLE/Paper/?tracking=1#abstract" }, "own-session", client)).status, "ok");
  assert.deepEqual(lookups, ["url:https://pnas.example/paper"]);
  await gate.declare({ ...input, sourceWebpageLink: undefined, sourcePaperLink: "https://paper.example" }, "own-session", client);
  assert.equal(lookups.length, 1); assert.equal(declarations, 2);
  const graph: MemoryGraphMatchResponse = { total: 1, truncated: false, hits: [{ label: "WebPage", id: "url:https://pnas.example/paper", excerpt: "Abstract", createdAt: "now", extra: { has_full_content: true, content_hash: ref.hash } }] };
  assert.equal((await gate.annotate(graph)).hits[0]?.extra.has_full_content, true, "a genuine short abstract must not be downgraded");
});

test("missing or unreadable CAS bodies fail closed before Evidence is created", async t => {
  const dir = await mkdtemp(join(tmpdir(), "web-evidence-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const gate = new WebPageEvidenceGate(dir);
  for (const contentHash of [null, "a".repeat(64)]) {
    const result = await gate.declare(input, "own-session", { getWebPageContentHash: async () => ({ contentHash }), declareEvidence: async () => { throw new Error("must not persist"); } });
    assert.equal(result.status, "error");
  }
});
