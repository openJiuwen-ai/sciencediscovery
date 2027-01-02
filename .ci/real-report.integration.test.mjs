import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createPlan } from "../test/support/tagged/plan.mjs";
import { applyRealSuiteInvalidation, reconcile } from "./real-report.mjs";
import { createTest } from "../test/support/tagged/compat.mjs";
import { PROVIDER_FAULT } from "../test/support/tagged/provider-fault.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

function fixturePlan() {
  return createPlan([{
    id: "journey-real-1",
    source: "test/journey-basic-real-api.spec.ts",
    sourceHash: "a".repeat(64),
    runner: "playwright",
    tags: ["category:e2e", "tier:l3", "os:linux", "arch:amd64", "arch:arm64", "fixture:standard", "isolation:fresh"],
  }], {
    revision: "fixture-revision",
    profile: "release",
    selector: "",
    targets: [{ os: "linux", arch: "amd64" }],
    execution: { backend: "jiuwenswarm", model: null, judge: null },
  });
}

async function writeShard(root, plan, results, overrides = {}) {
  const shardRoot = join(root, "real-e2e-results-basic", "e2e-real", "tagged");
  await mkdir(shardRoot, { recursive: true });
  await writeFile(join(shardRoot, "plan.json"), JSON.stringify(plan));
  await writeFile(join(shardRoot, "summary.json"), JSON.stringify({
    planDigest: plan.digest,
    status: "PASS",
    providerFaults: 0,
    results,
    ...overrides,
  }));
}

test("real CI reconciliation accepts a complete shard and preserves identity accounting", async () => {
  const root = await mkdtemp(join(tmpdir(), "real-report-integration-"));
  try {
    const plan = fixturePlan();
    await writeShard(root, plan, [{ key: plan.entries[0].key, outcome: "PASS", actualTarget: plan.entries[0].target, actualBackend: "jiuwenswarm" }]);
    const verdict = reconcile(plan, root);
    assert.equal(verdict.exitCode, 0);
    assert.equal(verdict.planned, 1);
    assert.equal(verdict.executed, 1);
    assert.equal(verdict.passed, 1);
    assert.deepEqual(verdict.problems, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("real CI reconciliation preserves a product failure as executed evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "real-report-failure-"));
  try {
    const plan = fixturePlan();
    await writeShard(root, plan, [{ key: plan.entries[0].key, outcome: "FAIL", actualTarget: plan.entries[0].target, actualBackend: "jiuwenswarm" }], { status: "FAIL" });
    const verdict = reconcile(plan, root);
    assert.equal(verdict.exitCode, 1);
    assert.equal(verdict.executed, 1);
    assert.equal(verdict.failed, 1);
    assert.equal(verdict.notRun, 0);
    assert.ok(verdict.problems.some((problem) => problem.startsWith("FAIL:")));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("real CI reconciliation reports blocked execution separately from not-run cases", async () => {
  const root = await mkdtemp(join(tmpdir(), "real-report-blocked-"));
  try {
    const plan = fixturePlan();
    await writeShard(root, plan, [{ key: plan.entries[0].key, outcome: "BLOCKED", actualTarget: plan.entries[0].target, actualBackend: "jiuwenswarm" }], { status: "FAIL" });
    const verdict = reconcile(plan, root);
    assert.equal(verdict.exitCode, 1);
    assert.equal(verdict.executed, 0);
    assert.equal(verdict.blocked, 1);
    assert.equal(verdict.notRun, 0);
    assert.ok(verdict.problems.some((problem) => problem.startsWith("BLOCKED:")));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("real CI reconciliation preserves provider faults without relabeling them as product failures", async () => {
  const root = await mkdtemp(join(tmpdir(), "real-report-provider-fault-"));
  try {
    const plan = fixturePlan();
    await writeShard(root, plan, [{ key: plan.entries[0].key, outcome: PROVIDER_FAULT, actualTarget: plan.entries[0].target, actualBackend: "jiuwenswarm" }], { status: "PROVIDER_FAULT", providerFaults: 1 });
    const verdict = reconcile(plan, root);
    assert.equal(verdict.exitCode, 1);
    assert.equal(verdict.executed, 1);
    assert.equal(verdict.failed, 0);
    assert.equal(verdict.providerFaults, 1);
    assert.equal(verdict.status, "PROVIDER_FAULT");
    assert.ok(verdict.problems.some((problem) => problem.startsWith(`${PROVIDER_FAULT}:`)));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a real-suite failure invalidates Biomni certification without rewriting its gate status", () => {
  // #1695: a complete Biomni suite (45/45, all gates passed) was printed as
  // `failed` beside BIOMNI_EXECUTION_ACCOUNTING_FAILED because a case from
  // another suite failed. The certification is what a real failure invalidates.
  const gate = { status: "baseline_candidate", non_regression_certified: true, problems: [] };
  applyRealSuiteInvalidation(gate, ["FAIL: TC-E2E-01@linux/amd64/jiuwenswarm"]);
  assert.equal(gate.status, "baseline_candidate", "the gate status now reports a failure its own evidence does not show");
  assert.equal(gate.non_regression_certified, false, "a real failure must still invalidate the certification");
  assert.deepEqual(gate.problems, ["BIOMNI_NON_REGRESSION_NOT_CERTIFIED: FAIL: TC-E2E-01@linux/amd64/jiuwenswarm"]);

  // A provider fault is not a product regression: nothing about the gate moves.
  const faultOnly = { status: "baseline_candidate", non_regression_certified: true, problems: [] };
  applyRealSuiteInvalidation(faultOnly, ["PROVIDER_FAULT: research-1: PROVIDER_FAULT_RETRY_REPORT_MISSING"]);
  assert.deepEqual(faultOnly, { status: "baseline_candidate", non_regression_certified: true, problems: [] });
});

test("the invalidation names the suite once instead of echoing every problem", () => {
  // The invalidation used to re-publish each problem under its own prefix, so a
  // suite with 45 SHARD_EVIDENCE_MISSING problems printed 90 lines carrying that
  // code and the .ci accounting test counted 90. The problems are already in the
  // verdict; this line only has to say that the certification went with them.
  const gate = { status: "failed", non_regression_certified: true, problems: [] };
  applyRealSuiteInvalidation(
    gate,
    Array.from({ length: 45 }, (_, index) => `research-${index + 1}: SHARD_EVIDENCE_MISSING`),
  );
  assert.deepEqual(gate.problems, ["BIOMNI_NON_REGRESSION_NOT_CERTIFIED: 45 real-suite problems"]);
  assert.equal(gate.non_regression_certified, false);
  assert.equal(gate.problems.filter((problem) => problem.includes("SHARD_EVIDENCE_MISSING")).length, 0);

  // The boundary: two problems already lose the name, so the line never embeds
  // a problem twice and a code in it can never be counted twice.
  const pair = { status: "failed", non_regression_certified: true, problems: [] };
  applyRealSuiteInvalidation(pair, ["FAIL: a", "FAIL: b"]);
  assert.deepEqual(pair.problems, ["BIOMNI_NON_REGRESSION_NOT_CERTIFIED: 2 real-suite problems"]);
});

test("real CI reconciliation rejects a missing shard and a duplicate result", async () => {
  const root = await mkdtemp(join(tmpdir(), "real-report-missing-"));
  try {
    const plan = fixturePlan();
    const missing = reconcile(plan, root);
    assert.equal(missing.exitCode, 1);
    assert.ok(missing.problems.some((problem) => problem.includes("SHARD_EVIDENCE_MISSING")));
    await writeShard(root, plan, [
      { key: plan.entries[0].key, outcome: "PASS", actualTarget: plan.entries[0].target, actualBackend: "jiuwenswarm" },
      { key: plan.entries[0].key, outcome: "PASS", actualTarget: plan.entries[0].target, actualBackend: "jiuwenswarm" },
    ]);
    const duplicate = reconcile(plan, root);
    assert.equal(duplicate.exitCode, 1);
    assert.ok(duplicate.problems.some((problem) => problem.startsWith("DUPLICATE_RESULT:")));
  } finally { await rm(root, { recursive: true, force: true }); }
});
