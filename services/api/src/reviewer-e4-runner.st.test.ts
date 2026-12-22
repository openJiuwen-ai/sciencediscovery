// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { requireValue } from "../../../test/helpers/st-assertions.js";
import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentApiFixture } from "../../../test/helpers/agent-api-fixture.js";
import { runnerReviewFixture } from "./runner-review.fixture.js";
const createAgentApi = (ctx: Parameters<typeof agentApiFixture>[0], overrides?: Parameters<typeof agentApiFixture>[2]) =>
  agentApiFixture(ctx, { model: "owned-review-model", token: "owned-review-token" }, overrides);
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap"] });

test("R2-REV-006 real Runner data code and stdout CAS require all issued E4 locator classes before a persisted supported assessment", { timeout: 180_000 }, async context => {
  const f = await runnerReviewFixture(context, { createApi: createAgentApi });
  const data = await f.publish("outputs/rates.csv", "metric,rate\nresponse,42%\n", { stdout: "42%\n" });
  assert.equal(data.execution.status, "succeeded"); assert.deepEqual(data.version.executionRunIds, [data.execution.id]);
  const issuedByMode = new Map<string, string[]>();
  for (const [index, mode] of (["data-only", "forged", "all"] as const).entries()) {
    f.control.mode = mode;
    const report = await f.publish("report.md", `# Owned generated report\nResponse rate was 42% [artifact1].\n\nPolicy control: ${mode}.\n`, { reference: data });
    assert.equal(f.claimInputs.length, index + 1, "each report registers its evidence before publication");
    assert.deepEqual(report.version.references?.map(item => ({ id: item.id, kind: item.kind, label: item.label, version: item.version })),
      [{ id: data.artifact.id, kind: "artifact", label: "artifact1", version: data.version.version }]);
    const task = await f.review(); assert.deepEqual(task.artifactVersionIds, [report.version.id]);
    const row = (await f.reviews()).find(item => task.reviewIds.includes(item.id)); assert.ok(row);
    const evidence = row.sourceAssessments?.filter(item => item.claim.kind === "computation" && item.claim.requiredEvidenceLevel === "E4");
    assert.equal(evidence?.length, 1, JSON.stringify(row)); const current = requireValue(requireValue(evidence, "evidence")[0], "evidence[0]");
    assert.deepEqual([...new Set(current.snapshots.map(item => item.sourceType))].sort(), ["artifact", "code", "execution"]);
    assert.ok(current.snapshots.some(item => item.sourceId === `artifact-version:${data.version.id}`));
    const model = f.semanticCalls.findLast(item => item.mode === mode); assert.ok(model, JSON.stringify(f.semanticCalls));
    assert.equal(model.issued.length, 3); assert.ok(model.issued.some(item => item.locator.field === "source_code")); assert.ok(model.issued.some(item => item.locator.field === "stdout"));
    issuedByMode.set(mode, model.issued.map(item => item.id));
    if (mode === "all") {
      assert.equal(current.assessment.assessment, "SUPPORTED", JSON.stringify(current));
      assert.deepEqual(current.assessment.locatorIds.slice().sort(), model.issued.map(item => item.id).sort());
    } else {
      assert.equal(current.assessment.assessment, "INCONCLUSIVE", JSON.stringify(current)); assert.deepEqual(current.assessment.locatorIds, []);
      assert.match(current.assessment.rationale, mode === "forged" ? /omitted an issued evidence locator/u : /Artifact, code, and execution locators together/u);
      if (mode === "forged") assert.ok(model.returned.every(id => !model.issued.some(item => item.id === id)));
      else assert.equal(model.returned.length, 1);
    }
    const feedback = (await f.feedback()).find(item => item.taskId === task.id); assert.ok(feedback); assert.deepEqual(feedback.reviewIds, task.reviewIds);
    await f.api.stop(); await f.api.start();
    const reopened = (await f.reviews()).find(item => item.id === row.id); assert.deepEqual(reopened, row);
  }
  assert.equal(issuedByMode.size, 3);
  assert.ok(f.claimInputs.every(input => input.cites_artifact_aliases.artifact1 === data.artifact.id && input.cites_artifact_versions.artifact1 === data.version.version));
  assert.equal(f.semanticCalls.length, 3, "each control reached the actual reviewer model exactly once with its issued evidence");
});
