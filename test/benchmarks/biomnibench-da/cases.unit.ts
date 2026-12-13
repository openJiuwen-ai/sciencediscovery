// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTest } from "../../support/tagged/compat.mjs";
import { mainConsumedAsyncResults, settled, settledDeliveryOutcome } from "./metrics.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import { analysisPrompt, loadAnalysisPrompt, researchTeamReference, selectedCases, cases, manifest, L5_EXCLUDED_CASE_IDS } from "./cases.ts";

test("BiomniBench selection rejects typos and duplicates", () => {
  assert.equal(selectedCases("da-13-3,da-14-1").length, 2);
  assert.equal(selectedCases("da-14-1")[0].id, "da-14-1");
  for (const excluded of L5_EXCLUDED_CASE_IDS) assert.throws(() => selectedCases(excluded), /unique public/);
  for (const bad of ["", "da-999-1", "da-13-3,da-13-3"]) assert.throws(() => selectedCases(bad));
});

test("the pinned corpus retains all public tasks while L5 excludes its five retired cases", () => {
  assert.equal(manifest.tasks.length, 50);
  assert.equal(cases.length, 45);
  assert.equal(new Set(cases.map(c => c.id)).size, 45);
  assert.deepEqual(manifest.tasks.filter((item: { id: string }) => L5_EXCLUDED_CASE_IDS.includes(item.id)).map((item: { id: string }) => item.id).sort(), [...L5_EXCLUDED_CASE_IDS].sort());
  assert.match(manifest.revision, /^[a-f0-9]{40}$/);
  assert.equal(manifest.tasks.flatMap((c: { files: Array<{ path: string }> }) => c.files).filter(f => f.path.startsWith("environment/data/")).length, 463);
  for (const item of manifest.tasks) {
    for (const path of ["instruction.md", "tests/rubric.txt", "task.toml", "environment/Dockerfile"]) assert.ok(item.files.some(f => f.path === path), `${item.id}/${path}`);
    assert.ok(item.files.every(f => /^[a-f0-9]{40}$/.test(f.oid) && f.bytes >= 0));
  }
});

test("research-team selection is a structured Skill reference", () => {
  assert.deepEqual(researchTeamReference, {
    id: "science-research-team",
    kind: "skill",
    label: "science-research-team",
  });
});

test("delivery appendices preserve upstream instruction without leaking rubric answers", () => {
  for (const item of cases) {
    const instruction = "Original research question and restrictions";
    const prompt = analysisPrompt(item.id, instruction);
    assert.ok(prompt.startsWith(`${instruction}\n\n<platform_delivery>`));
    assert.doesNotMatch(prompt, /Make sure to use the science-research-team skill|dispatch multiple sub-agents/);
    assert.doesNotMatch(prompt, /skill_invocation_parameters|science-research-team/);
    assert.ok(prompt.includes("data/"));
    assert.match(prompt, /trace\.md and answer\.txt/);
    assert.doesNotMatch(prompt, /analysis\.json|analysis\.py|strongest|do not create subagents|Execute reproducible Python/);
    assert.doesNotMatch(prompt, /LEP|rubric_target_scores|Criterion 1/);
  }
});

test("every public task loads its own instruction verbatim without the team Skill parameter block", async () => {
  const root = await mkdtemp(join(tmpdir(), "biomni-prompts-"));
  try {
    for (const item of cases) {
      // Distinct UTF-8 files expose cross-task reuse, lost content and whitespace normalization.
      const instruction = `# ${item.id}\r\nScientific question — 原始题目\r\n  Preserve restrictions and trailing whitespace.  \r\n`;
      await mkdir(join(root, item.id));
      await writeFile(join(root, item.id, "instruction.md"), instruction, "utf8");
      const prompt = await loadAnalysisPrompt(root, item.id);
      assert.equal(prompt.slice(0, instruction.length), instruction, item.id);
      assert.ok(prompt.startsWith(`${instruction}\n\n<platform_delivery>`), item.id);
      assert.doesNotMatch(prompt, /skill_invocation_parameters|science-research-team/, item.id);
    }
    await assert.rejects(loadAnalysisPrompt(root, "../other"), /Unknown public/);
    await rm(join(root, cases[0]!.id, "instruction.md"));
    await assert.rejects(loadAnalysisPrompt(root, cases[0]!.id), { code: "ENOENT" });
    await writeFile(join(root, cases[0]!.id, "instruction.md"), " \n\t");
    await assert.rejects(loadAnalysisPrompt(root, cases[0]!.id), /Empty BiomniBench-DA instruction/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("only da-11-1 requests incremental delivery without shortening the scientific output", () => {
  for (const item of cases) {
    const prompt = analysisPrompt(item.id, "Original scientific instruction");
    if (item.id === "da-11-1") {
      assert.match(prompt, /Write trace\.md and answer\.txt incrementally in substantive sections/);
      assert.match(prompt, /4000-6000 characters/);
      assert.match(prompt, /batch independent artifact declarations in parallel/);
      assert.match(prompt, /Preserve the full scientific analysis and required outputs/);
      assert.match(prompt, /inspect the existing file before appending only the missing content/);
    } else {
      assert.doesNotMatch(prompt, /incrementally|4000-6000 characters|replay successful writes/);
    }
  }
});

test("completed child bookkeeping can follow the main handoff while active work and late execution still gate delivery", () => {
  const main = { status: "completed", finishedAt: "2026-01-01T10:00:00Z" };
  const child = { status: "completed", finishedAt: "2026-01-01T10:00:08Z" };
  const activity = { executions: [], transfers: [], timers: [] };
  const snapshot = { runs: [main], children: [child], activity };
  assert.equal(mainConsumedAsyncResults(snapshot, main), true);
  assert.equal(settled({ ...snapshot, children: [{ status: "running" }] }), false);
  assert.equal(settled({ ...snapshot, runs: [main, { status: "queued" }] }), false);
  assert.equal(mainConsumedAsyncResults({ ...snapshot, activity: {
    ...activity, executions: [{ state: "completed", finishedAt: child.finishedAt }],
  } }, main), false);
});

test("an idle delivery reports missing files and preserves retries for unreadable versions", () => {
  assert.equal(settledDeliveryOutcome("failed", ["answer.txt"], 5_000, []), "waiting");
  assert.equal(settledDeliveryOutcome("failed", ["answer.txt"], 30_000, []), "missing");
  assert.equal(settledDeliveryOutcome("failed", ["answer.txt"], 30_000, ["No declared Artifact from this Run chain"]), "missing");
  assert.equal(settledDeliveryOutcome("partial", ["answer.txt"], 30_000, ["version: read error"]), "waiting");
  assert.equal(settledDeliveryOutcome("passed", [], 5_000, []), "delivered");
  assert.equal(settledDeliveryOutcome("passed", [], 5_000, [], false), "waiting");
  assert.equal(settledDeliveryOutcome("passed", [], 30_000, [], false), "delivered");
});
