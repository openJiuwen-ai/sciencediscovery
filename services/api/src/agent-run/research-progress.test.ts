// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { committedWorkspaceSnapshot, VersionStore } from "@sciencediscovery/cas";
import type { SubagentStep } from "@sciencediscovery/schema";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { assertPlanningEvidence, deliveredReferences, evidenceConflict, evidenceIndex, researchProgress } from "./research-progress.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const engineer = "builtin-code-engineer";
const extractor = "builtin-evidence-extractor";
const searcher = "builtin-literature-searcher";
const contract = { required: [engineer, extractor, searcher], after: new Map() };
const input = { description: "Analyze", prompt: "Review sources" };
function tool(toolName: string, details: unknown = {}, args: Record<string, unknown> = {}): SubagentStep {
  return { kind: "tool", toolName, details, args, id: "step", content: "", status: "completed", createdAt: new Date().toISOString() };
}

test("search notices distinguish fresh identifiers from overlap and never claim sufficient coverage", async () => {
  const progress = researchProgress(contract, searcher, input);
  assert.ok(progress);
  const batch = tool("mcp__index__search", { records: Array.from({ length: 5 }, (_, i) => ({ identifier: String(i) })) });
  progress.observe(batch);
  assert.match(await progress.take() ?? "", /Candidate count alone/);
  progress.observe(batch);
  progress.observe(tool("mcp__index__search", { records: [{ identifier: "6" }] }));
  assert.equal(await progress.take(), undefined);
  progress.observe(batch);
  progress.observe(batch);
  assert.match(await progress.take() ?? "", /no new indexed/);
  progress.observe(batch);
  assert.equal(await progress.take(), undefined);
});

test("only active engineering milestones prompt checkpoint and publication without changing task scope", async () => {
  assert.equal(researchProgress(undefined, engineer, input), undefined);
  assert.equal(researchProgress(contract, engineer, { ...input, analysisPhase: "plan" }), undefined);
  const progress = researchProgress(contract, engineer, input);
  assert.ok(progress);
  const success = tool("run_shell", { exitCode: 0, outcome: "succeeded", createdFiles: ["data.csv"] });
  progress.observe({ ...success, status: "failed" });
  progress.observe(tool("run_shell", { exitCode: 1, createdFiles: ["partial.csv"] }));
  progress.observe(tool("run_shell", { exitCode: 0, createdFiles: ["out.log"] }));
  assert.equal(await progress.take(), undefined);
  progress.observe(success);
  assert.match(await progress.take() ?? "", /save a checkpoint/);
  progress.observe(success);
  assert.equal(await progress.take(), undefined);
  progress.observe(tool("subagent_files", {}, { operation: "checkpoint" }));
  assert.match(await progress.take() ?? "", /Publish remaining/);
  const published = researchProgress(contract, engineer, input);
  published?.observe(success);
  published?.observe(tool("declare_artifact"));
  assert.equal(await published?.take(), undefined);
});

test("only unambiguous explicit source identifiers trigger conflicts, including excluded studies", () => {
  const ref = { id: "A1", pmid: 1234, doi: "https://doi.org/10.1234/EXAMPLE" };
  const check = evidenceIndex([{ sources: [ref] }]);
  assert.ok(check);
  assert.equal(check({ observations: [{ source_id: "A1", citation: "PMID: 1234, doi:10.1234/example." }] }), undefined);
  const mismatch = { observations: [{ source_id: "A1", doi: "10.1234/different" }] };
  assert.match(check(mismatch) ?? "", /A1.*DOI/);
  assert.equal(evidenceIndex([{ sources: [ref, { ...ref, pmid: 4444 }] }])?.(mismatch), undefined);
  assert.equal(check({ observations: [{ source_id: "A2", pmid: 5555 }, { source_id: "A1", citation: "year 2026" }] }), undefined);
  assert.equal(check({ observations: [{ source_id: "A1", citation: "PMID 1234 and PMID 8888" }] }), undefined);
});

test("extraction checks corrections against delivered CAS bytes and never reads unselected references", async context => {
  const dir = await mkdtemp(join(tmpdir(), "sd-evidence-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const versions = new VersionStore(dir);
  const original = join(dir, "source");
  const root = join(dir, "extract");
  await mkdir(original);
  await mkdir(root);
  const sources = JSON.stringify({ sources: [{ ref: "S05", pmid: "34042955" }, { ref: "S11", pmid: "33630024" }] });
  await writeFile(join(original, "sources.json"), sources);
  await writeFile(join(original, "hidden.json"), sources);
  const snapshot = await committedWorkspaceSnapshot(versions, original);
  await writeFile(join(original, "sources.json"), "{}");
  const handoff = { inputPaths: [], privateWorkspacePath: "private", manifestPath: "handoff.json",
    sourceSnapshots: [{ snapshot, paths: ["sources.json"], workspaceId: "src", subagentId: "search" }] };
  const check = await deliveredReferences(versions, handoff);
  const verify = () => evidenceConflict(versions, root, check);
  const progress = researchProgress(contract, extractor, input, check, verify);
  assert.ok(progress);
  for (let i = 0; i < 5; i++) progress.observe(tool("read_file"));
  assert.match(await progress.take() ?? "", /incrementally/);
  progress.observe(tool("write_file", {}, { path: "evidence.json", content: '{"observations":[' }));
  assert.match(await progress.take() ?? "", /syntax/);
  const contents = JSON.stringify({ observations: [], sources_without_usable_estimates: [{ source_id: "S05", citation: "PMID 33630024" }] });
  const path = join(root, "evidence.json");
  await writeFile(path, contents);
  progress.observe(tool("edit_file", {}, { path: "evidence.json" }));
  assert.match(await progress.take() ?? "", /S05.*33630024.*34042955/);
  assert.match(await verify() ?? "", /S05/);
  const stale = await committedWorkspaceSnapshot(versions, root);
  await writeFile(path, contents.replace("33630024", "34042955"));
  progress.observe(tool("run_shell", { exitCode: 0, modifiedFiles: ["evidence.json"] }));
  assert.equal(await progress.take(), undefined);
  assert.equal(await verify(), undefined);
  const source = { id: "extract", sessionId: "session", parentTurnId: "request", specialistId: extractor,
    input, createdAt: new Date().toISOString(), turnCount: 1, timeoutSeconds: 60, maxTurns: 80, steps: [], status: "completed" as const, handoff };
  const selected = (tree: typeof stale) => assertPlanningEvidence(versions, { ...handoff, sourceSnapshots: [
    { workspaceId: "child", subagentId: source.id, paths: ["evidence.json"], snapshot: tree },
  ] }, () => source);
  await assert.rejects(selected(stale), /corrected extraction/);
  await selected(await committedWorkspaceSnapshot(versions, root));
});
