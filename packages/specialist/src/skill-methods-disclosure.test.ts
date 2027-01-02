// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const SKILLS = ["literature-searcher", "report-writer", "life-science-evidence-brief"] as const;

const SEARCH_RECORD_FIELDS = [
  "Sources used",
  "Fallback sources used",
  "Skipped or failed sources",
  "Provider failures and coverage limitations",
  "Search date",
  "Queries",
  "Filters",
  "Counts",
  "Preprint, grey-literature and non-English policy",
  "Screening criteria",
] as const;

async function skillSource(id: string): Promise<string> {
  return await readFile(new URL(`../../../skills/${id}/SKILL.md`, import.meta.url), "utf8");
}

async function teamWorkflowSource(): Promise<string> {
  return await readFile(new URL("../../../skills/science-research-team/references/workflow.md", import.meta.url), "utf8");
}

test("literature skills share the required Methods/Search record fields", async () => {
  for (const id of SKILLS) {
    const source = await skillSource(id);
    for (const field of SEARCH_RECORD_FIELDS) {
      assert.ok(source.includes(`${field}:`), `${id} is missing the "${field}:" field`);
    }
    for (const marker of ["not computed", "out of scope", "not applied"]) {
      assert.ok(source.includes(marker), `${id} is missing "${marker}"`);
    }
  }
});

test("report-writer carries the search record verbatim and discloses output language", async () => {
  const source = await skillSource("report-writer");
  assert.match(source, /^## Methods\/Search$/mu);
  assert.match(source, /verbatim/u);
  assert.match(source, /brief scan/u);
  assert.match(source, /systematic review/u);
  assert.match(source, /Output language and basis:/u);
  for (const basis of ["explicit request", "interface language", "default English"]) {
    assert.ok(source.includes(basis), `report-writer is missing the language basis "${basis}"`);
  }
});

test("life-science-evidence-brief discloses methods, coverage and output language without systematic review", async () => {
  const source = await skillSource("life-science-evidence-brief");
  assert.match(source, /^- Methods\/Search:/mu);
  assert.match(source, /Output language and basis:/u);
  assert.match(source, /brief scan/u);
  assert.match(source, /systematic review/u);
  for (const basis of ["explicit request", "interface language", "default English"]) {
    assert.ok(source.includes(basis), `life-science-evidence-brief is missing the language basis "${basis}"`);
  }
});

test("science-research-team Knowledge Summary carries the search record verbatim", async () => {
  const source = await teamWorkflowSource();
  assert.match(source, /^### Methods Used$/mu);
  assert.match(source, /copy the literature-searcher Methods\/Search record verbatim/u);
  for (const field of SEARCH_RECORD_FIELDS) {
    assert.ok(source.includes(`${field}:`), `workflow.md is missing the "${field}:" field`);
  }
  for (const marker of ["not computed", "out of scope", "not applied", "not provided"]) {
    assert.ok(source.includes(marker), `workflow.md is missing "${marker}"`);
  }
});

test("literature-searcher builds on existing coverage sections", async () => {
  const source = await skillSource("literature-searcher");
  assert.match(source, /^### Coverage Assessment$/mu);
  assert.match(source, /^### Search Methodology$/mu);
  assert.match(source, /Skipped or failed sources/u);
});
