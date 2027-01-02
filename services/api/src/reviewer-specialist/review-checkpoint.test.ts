// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";


import type {
  ArtifactReviewRun,
  ScientificArtifact,
  ScientificArtifactVersion,
  Subagent,
} from "@sciencediscovery/schema";

import type { CasStore } from "@sciencediscovery/cas";
import type { SessionStore } from "../store.js";
import { auditReviewContext, sessionRequiredDeliverables } from "./required-deliverables.js";
import {
  cancelReviewerCheckpoints,
  citationReviewClaim,
  isReviewerReportCandidate,
  reviewerCheckpointPromptContent,
  reviewerLog,
  runReviewerCheckpoint,
} from "@sciencediscovery/provenance";

function fixture(contentText = "分析结果支持该结论 [1].\n[1] Study. arXiv:1706.03762") {
  const content = Buffer.from(contentText);
  const artifact: ScientificArtifact = {
    createdAt: "2026-08-03T00:00:00.000Z",
    createdInSessionId: "session-1",
    createdInSessionTitle: "Session 1",
    currentVersion: 1,
    id: "artifact-1",
    kind: "markdown",
    logicalName: "analysis.md",
    name: "analysis.md",
    origin: "llm_declared",
    projectId: "project-1",
    sessionId: "session-1",
    updatedAt: "2026-08-03T00:00:00.000Z",
  };
  const version: ScientificArtifactVersion = {
    artifactId: artifact.id,
    content: { hash: "content-hash-1", size: content.length },
    createdAt: artifact.createdAt,
    executionRunIds: [],
    id: "artifact-version-1",
    inputArtifactVersionIds: [],
    mediaType: "text/markdown",
    projectId: artifact.projectId,
    sessionId: artifact.sessionId,
    turnId: "run-1",
    version: 1,
  };
  const saved: ArtifactReviewRun[] = [];
  let casReads = 0;
  const store = {
    appendArtifactReview: async (review: ArtifactReviewRun) => { saved.push(review); },
    getArtifact: () => artifact,
    getArtifactVersion: () => version,
    listArtifactReviews: async () => saved,
    listArtifacts: () => [artifact],
    listArtifactVersions: () => [version],
  } as unknown as SessionStore;
  const cas = {
    read: async () => {
      casReads += 1;
      return content;
    },
    verify: async () => true,
  } as unknown as CasStore;
  return { artifact, cas, casReadCount: () => casReads, content, saved, store, version };
}

test("report candidate policy requires an approved report extension and matching media type", () => {
  const { artifact, version } = fixture();
  const reportFiles: Array<readonly [string, string]> = [
    ["analysis.md", "text/markdown"],
    ["report.html", "text/html"],
    ["paper.tex", "application/x-tex"],
    ["methods.qmd", "text/markdown"],
    ["report.json", "application/json"],
  ];
  for (const [name, mediaType] of reportFiles) {
    artifact.logicalName = name;
    version.mediaType = mediaType;
    assert.equal(isReviewerReportCandidate(artifact, version), true, `${name} is a report candidate`);
  }
  const nonReportFiles: Array<readonly [string, string]> = [
    ["execution.log", "text/plain"],
    ["appendix.txt", "text/plain"],
    ["GSEA_gmt.gmt", "text/plain"],
    ["g2m_enrichment_analysis.py", "text/x-python"],
    ["enrichment_results.csv", "text/csv"],
    ["summary.md", "text/plain"],
    ["report.json", "text/markdown"],
  ];
  for (const [name, mediaType] of nonReportFiles) {
    artifact.logicalName = name;
    version.mediaType = mediaType;
    assert.equal(isReviewerReportCandidate(artifact, version), false, `${name} is not a report candidate`);
  }
  artifact.logicalName = "report.json";
  version.mediaType = "application/json";
  for (const origin of ["user_upload", "mcp_download", "server_generated", "legacy_auto"] as const) {
    artifact.origin = origin;
    assert.equal(isReviewerReportCandidate(artifact, version), false,
      `${origin} JSON is not a declared report candidate`);
  }
});

test("citation claim planner requires E3 evidence for exact numeric results", () => {
  const { content, version } = fixture("The response rate was 42% [1].\n[1] Example et al. (2024). PMID: 12345678");
  const claim = citationReviewClaim(content.toString("utf8"), version, {
    key: "pmid:12345678", label: "PMID: 12345678", marker: "[1]", reference: "[1] Example et al. (2024). PMID: 12345678",
  });
  assert.equal(claim.requiredEvidenceLevel, "E3");
});

test("Quick checkpoint normalizes media type parameters before narrative checks", async () => {
  const { cas, saved, store, version } = fixture("The study reports a result. DOI: 10.1234/example");
  version.mediaType = "text/markdown; charset=utf-8";
  const result = await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Quick review",
    sessionId: "session-1",
    store,
  });

  assert.equal(saved.length, 1);
  assert.ok(result.reviews[0]?.checks?.includes("citation"));
  assert.ok(result.reviews[0]?.findings.some((finding) => finding.code === "CITATION_MARKER_MISSING"));
});

test("Quick checkpoint combines Citation and Artifact computation checks", async () => {
  const { cas, saved, store, version } = fixture();
  const result = await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Quick review",
    sessionId: "session-1",
    store,
    toolCallId: "tool-1",
    traceArtifactProvenance: async (reference) => {
      assert.equal(reference.provenanceRef, "artifact-1#v1");
      return {
        broken: false,
        chain: [{
          hop: 1,
          isTerminal: true,
          node: { excerpt: "Goal", id: "goal-1", label: "ResearchGoal" },
          viaEdge: "next",
        }],
        reason: "reached terminal node ResearchGoal",
        startNode: {
          contentHash: version.content.hash,
          excerpt: "analysis.md",
          id: "artifact-1#v1",
          label: "Artifact",
        },
        truncated: false,
      };
    },
  });

  assert.equal(result.checkpoint.status, "completed");
  assert.deepEqual(result.checkpoint.reviewedArtifactVersionIds, [version.id]);
  assert.equal(result.reviews[0]?.decision, "ACCEPT_AND_PROCEED");
  assert.deepEqual(result.reviews[0]?.checks, ["citation", "computation"]);
  assert.deepEqual(result.reviews[0]?.provenanceRefs, ["artifact-1#v1"]);
  assert.equal(result.reviews[0]?.reviewLevel, "quick");
  assert.equal(saved.length, 1);
});

test("Quick checkpoint skips graph-linked checks when the graph is disabled", async () => {
  const { cas, store } = fixture();
  const result = await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Quick review",
    sessionId: "session-1",
    store,
  });

  assert.equal(result.checkpoint.status, "completed");
  assert.equal(result.reviews[0]?.decision, "ACCEPT_AND_PROCEED");
  assert.deepEqual(result.reviews[0]?.checks, ["citation"]);
  assert.deepEqual(result.reviews[0]?.findings, []);
  // #669 C1: the pass is a format pass, and the record says which claim check it
  // did not run rather than leaving "No findings" to be read as verification.
  const gaps = result.reviews[0]?.notChecked ?? [];
  assert.deepEqual(gaps.map((gap) => gap.check), ["claim_support", "computation"]);
  assert.match(gaps[0]!.reason, /no source was read to confirm the claims/u);
  assert.match(gaps[1]!.reason, /memory graph is disabled/u);
  const record = reviewerCheckpointPromptContent(result.reviews);
  assert.match(record, /Not checked: claim support —/u);
  assert.doesNotMatch(record, /^Status: PASSED$/mu);
});

test("a narrative report with no citation at all still declares the claim gap", async () => {
  // #669's own failure mode: nothing about claim support was examined, and this
  // is precisely the case where the citation precheck returns SKIPPED. Keeping
  // the gap conditional on a parsed citation would leave the worst case silent.
  const { cas, store } = fixture("分析结果支持该结论。\n");
  const result = await runReviewerCheckpoint({ cas, parentRunId: "run-1", reason: "Quick review", sessionId: "session-1", store });

  const review = result.reviews[0];
  assert.equal(review?.decision, "SKIPPED", "nothing applicable ran, so the review claims nothing");
  assert.deepEqual(review?.checks, []);
  const claimGap = review?.notChecked?.find((gap) => gap.check === "claim_support");
  assert.ok(claimGap, "an uncited narrative report declares what was not checked");
  assert.match(claimGap.reason, /no citation this review could parse/u);
  assert.match(reviewerCheckpointPromptContent(result.reviews), /Not checked: claim support —/u);
});

test("a Deep review that issued no citation task keeps the claim gap", async () => {
  // #669 review F9: `completed` does not mean a claim was compared with a
  // source. A report with no parsable citation runs zero citation tasks, both
  // inconclusive flags stay false, and the stage still reports `completed` — so
  // dropping the gap there would make an uncited report read as claim-checked.
  const { cas, store } = fixture("分析结果支持该结论。\n");
  const result = await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Deep review",
    reviewLevel: "deep",
    semanticReview: {
      citationSkillHash: "citation-v1",
      computationSkillHash: "computation-v1",
      modelIdentity: "model-1",
      execute: async () => JSON.stringify({ citation: { findings: [], status: "COMPLETED" }, computation: { findings: [], status: "COMPLETED" } }),
    },
    sessionId: "session-1",
    store,
  });

  const review = result.reviews[0];
  assert.equal(review?.reviewLevel, "deep");
  assert.deepEqual(review?.citationTasks ?? [], [], "no citation produced a task");
  const claimGap = review?.notChecked?.find((gap) => gap.check === "claim_support");
  assert.ok(claimGap, "a Deep review that compared nothing still declares the claim gap");
  assert.match(reviewerCheckpointPromptContent(result.reviews), /Not checked: claim support —/u);
});

test("Reviewer checkpoint excludes Artifacts and versions created by another Session in the same Project", async () => {
  const { artifact, cas, store, version } = fixture();
  const foreignArtifact: ScientificArtifact = {
    ...artifact,
    createdInSessionId: "session-2",
    createdInSessionTitle: "Session 2",
    id: "artifact-2",
    logicalName: "other-session.md",
    name: "other-session.md",
    sessionId: "session-2",
  };
  const foreignVersion: ScientificArtifactVersion = {
    ...version,
    artifactId: foreignArtifact.id,
    id: "artifact-version-2",
    sessionId: "session-2",
  };
  const scopedStore = {
    ...store,
    getArtifact: (_sessionId: string, artifactId: string) => artifactId === artifact.id ? artifact : foreignArtifact,
    getArtifactVersion: (_sessionId: string, versionId: string) => versionId === version.id ? version : foreignVersion,
    listArtifacts: () => [artifact, foreignArtifact],
    listArtifactVersions: (_sessionId: string, artifactId: string) => artifactId === artifact.id ? [version] : [foreignVersion],
  } as unknown as SessionStore;

  const result = await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Review current Session only",
    sessionId: "session-1",
    store: scopedStore,
  });

  assert.deepEqual(result.checkpoint.candidateArtifactVersionIds, [version.id]);
  assert.deepEqual(result.checkpoint.reviewedArtifactVersionIds, [version.id]);
  await assert.rejects(
    runReviewerCheckpoint({
      artifactVersionIds: [foreignVersion.id],
      cas,
      parentRunId: "run-1",
      reason: "Reject another Session Artifact",
      sessionId: "session-1",
      store: scopedStore,
    }),
    /Artifact version not found in this Session: artifact-version-2/,
  );

  // When session-1 continues an Artifact originally created in session-2, the
  // session-1 version itself must be reviewable, while session-2's version stays excluded.
  const continuedVersion: ScientificArtifactVersion = {
    ...version,
    artifactId: foreignArtifact.id,
    baseVersionId: foreignVersion.id,
    id: "artifact-version-continued",
    sessionId: "session-1",
    turnId: "run-1",
    version: 2,
  };
  const continuedStore = {
    ...store,
    getArtifact: (_sessionId: string, artifactId: string) => artifactId === foreignArtifact.id ? foreignArtifact : artifact,
    getArtifactVersion: (_sessionId: string, versionId: string) =>
      versionId === continuedVersion.id ? continuedVersion : versionId === foreignVersion.id ? foreignVersion : version,
    listArtifacts: () => [foreignArtifact],
    listArtifactVersions: () => [foreignVersion, continuedVersion],
  } as unknown as SessionStore;

  const continued = await runReviewerCheckpoint({
    artifactVersionIds: [continuedVersion.id],
    cas,
    parentRunId: "run-1",
    reason: "Review continued version owned by current Session",
    sessionId: "session-1",
    store: continuedStore,
  });
  assert.deepEqual(continued.checkpoint.candidateArtifactVersionIds, [continuedVersion.id]);
  assert.deepEqual(continued.checkpoint.reviewedArtifactVersionIds, [continuedVersion.id]);
});

test("Quick checkpoint keeps Citation findings available when the graph is disabled", async () => {
  const { cas, store } = fixture("The result supports this claim [1].");
  const result = await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Citation-only review",
    sessionId: "session-1",
    store,
  });

  assert.deepEqual(result.reviews[0]?.checks, ["citation"]);
  assert.ok(result.reviews[0]?.findings.some(
    (finding) => finding.code === "CITATION_REFERENCE_MISSING",
  ));
});

test("Quick checkpoint reuses an unchanged complete review without running checks again", async () => {
  const { cas, casReadCount, saved, store, version } = fixture();
  let provenanceTraces = 0;
  const traceArtifactProvenance = async () => {
    provenanceTraces += 1;
    return {
      broken: false,
      chain: [],
      reason: "reached terminal node ResearchGoal",
      startNode: {
        contentHash: version.content.hash,
        excerpt: "analysis.md",
        id: "artifact-1#v1",
        label: "Artifact" as const,
      },
      truncated: false,
    };
  };
  const first = await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "First review",
    sessionId: "session-1",
    store,
    toolCallId: "tool-1",
    traceArtifactProvenance,
  });
  const second = await runReviewerCheckpoint({
    artifactVersionIds: [version.id],
    cas,
    parentRunId: "run-2",
    reason: "Repeat review",
    sessionId: "session-1",
    store,
    toolCallId: "tool-2",
    traceArtifactProvenance,
  });

  assert.equal(casReadCount(), 1);
  assert.equal(provenanceTraces, 1);
  assert.deepEqual(second.checkpoint.reviewedArtifactVersionIds, []);
  assert.deepEqual(second.checkpoint.skippedArtifactVersionIds, [version.id]);
  assert.equal(second.reviews[0]?.reusedFromReviewId, first.reviews[0]?.id);
  assert.equal(second.reviews[0]?.toolCallId, "tool-2");
  assert.equal(saved.length, 2);
});

test("Reviewer checkpoint feedback exposes findings to the next model context", async () => {
  const { cas, store } = fixture();
  const result = await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Quick review",
    sessionId: "session-1",
    store,
  });
  const content = reviewerCheckpointPromptContent(result.reviews);

  assert.match(content, /Reviewer Specialist feedback \(internal review record\)/);
  // A Session that declared no structured deliverable cannot be reported as an
  // overall pass: the scope is limited to the listed checks.
  assert.match(content, /Status: SCOPE_LIMITED/);
  assert.match(content, /Delivery completeness: UNCONFIRMED/);
  assert.match(content, /Artifact: analysis\.md/);
  assert.match(content, /No findings\./);
  assert.match(content, /read-only diagnostic context/);
  const partial = reviewerCheckpointPromptContent(result.reviews, undefined, true);
  assert.match(partial, /Status: PARTIAL/);
  assert.match(partial, /available for the next main-Agent action/);
});

test("Reviewer checkpoint sends only source contradictions to the main-Agent context", () => {
  const review = {
    artifactContentHash: "hash",
    artifactId: "artifact-1",
    artifactLogicalName: "analysis.md",
    artifactVersionId: "version-1",
    checkpointId: "checkpoint-1",
    createdAt: "2026-08-05T00:00:00.000Z",
    decision: "ACCEPT_AND_PROCEED",
    findings: [],
    finishedAt: "2026-08-05T00:00:01.000Z",
    id: "review-1",
    reviewerSpecialistVersion: "deep",
    reviewLevel: "deep" as const,
    sessionId: "session-1",
    sourceAssessments: [
      {
        assessment: { assessment: "SUPPORTED" as const, claimId: "claim-supported", locatorIds: ["locator-supported"], policyVersion: "2", rationale: "Supported." },
        claim: { artifactVersionId: "version-1", citationKeys: ["pmid:1"], id: "claim-supported", kind: "citation" as const, requiredEvidenceLevel: "E1" as const, text: "Supported claim" },
        locators: [],
        snapshots: [],
      },
      {
        assessment: { assessment: "INCONCLUSIVE" as const, claimId: "claim-inconclusive", locatorIds: [], policyVersion: "2", rationale: "Abstract was unavailable." },
        claim: { artifactVersionId: "version-1", citationKeys: ["pmid:2"], id: "claim-inconclusive", kind: "citation" as const, requiredEvidenceLevel: "E1" as const, text: "Unverified claim" },
        locators: [],
        snapshots: [],
      },
    ],
    status: "completed" as const,
  } satisfies ArtifactReviewRun;

  const content = reviewerCheckpointPromptContent([review]);
  assert.doesNotMatch(content, /Source verification notes/);
  assert.doesNotMatch(content, /pmid:2 is INCONCLUSIVE/);
  assert.doesNotMatch(content, /pmid:1/);
});

test("Reviewer checkpoint failure is context, not an Artifact defect", () => {
  const content = reviewerCheckpointPromptContent([], "memory graph unavailable");
  assert.match(content, /Status: FAILED/);
  assert.match(content, /memory graph unavailable/);
  assert.match(content, /Do not treat this failure as an Artifact defect/);
});

test("a citation-format Quick review declares the claim check it did not perform", () => {
  // #669 workstream C1: a format/provenance-only Quick review must present
  // itself as partial and disclose the skipped claim checks with a reason. The
  // record used to say only "No findings", which the main Agent read as "the
  // claims were verified".
  const review = {
    artifactContentHash: "hash",
    artifactId: "artifact-1",
    artifactLogicalName: "literature-report.md",
    artifactVersionId: "version-1",
    checkpointId: "checkpoint-1",
    checks: ["citation" as const],
    createdAt: "2026-08-05T00:00:00.000Z",
    decision: "ACCEPT_AND_PROCEED" as const,
    findings: [],
    finishedAt: "2026-08-05T00:00:01.000Z",
    id: "review-1",
    notChecked: [{ check: "claim_support" as const, reason: "Quick review parses citation format only." }],
    reviewerSpecialistVersion: "quick",
    reviewLevel: "quick" as const,
    sessionId: "session-1",
    status: "completed" as const,
  } satisfies ArtifactReviewRun;
  const content = reviewerCheckpointPromptContent([review]);
  assert.match(content, /Not checked: claim support — Quick review parses citation format only\./u);
  // The pass must not be reported as an unqualified PASSED alongside it.
  assert.doesNotMatch(content, /^Status: PASSED$/mu);
  assert.match(content, /^Status: SCOPE_LIMITED$/mu);
});

test("a review that performed every check still reports a plain pass", () => {
  const review = {
    artifactContentHash: "hash",
    artifactId: "artifact-1",
    artifactLogicalName: "analysis.json",
    artifactVersionId: "version-1",
    checkpointId: "checkpoint-1",
    checks: ["structure" as const],
    completeness: { required: [], source: "brief" as const, status: "complete" as const },
    createdAt: "2026-08-05T00:00:00.000Z",
    decision: "ACCEPT_AND_PROCEED" as const,
    findings: [],
    finishedAt: "2026-08-05T00:00:01.000Z",
    id: "review-1",
    reviewerSpecialistVersion: "quick",
    reviewLevel: "quick" as const,
    sessionId: "session-1",
    status: "completed" as const,
  } satisfies ArtifactReviewRun;
  const content = reviewerCheckpointPromptContent([review]);
  assert.doesNotMatch(content, /Not checked:/u);
  assert.match(content, /^Status: PASSED$/mu);
});

test("Reviewer checkpoint keeps an operationally incomplete Deep stage out of main-Agent feedback", () => {
  const review = {
    artifactContentHash: "hash",
    artifactId: "artifact-1",
    artifactLogicalName: "analysis.md",
    artifactVersionId: "version-1",
    checkpointId: "checkpoint-1",
    checks: ["citation", "computation"],
    createdAt: "2026-08-05T00:00:00.000Z",
    decision: "ACCEPT_AND_PROCEED",
    findings: [],
    finishedAt: "2026-08-05T00:00:01.000Z",
    id: "review-1",
    reviewerSpecialistVersion: "smart",
    reviewLevel: "deep" as const,
    sessionId: "session-1",
    smartStatus: "inconclusive",
    status: "completed",
  } satisfies ArtifactReviewRun;
  const content = reviewerCheckpointPromptContent([review]);

  // A review without a delivery verdict cannot be reported as an overall pass.
  assert.match(content, /Status: SCOPE_LIMITED/);
  assert.doesNotMatch(content, /semantically verified/i);
});

test("Deep computation accepts a generated Artifact claim only with issued E4 locators", async () => {
  const { cas, store, version } = fixture("Response rate was 42% [artifact1].");
  version.references = [{ id: "generated-data-1", kind: "artifact", label: "artifact1", version: 1 }];
  let issuedLocators: string[] = [];
  const result = await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Deep computation evidence",
    reviewLevel: "deep",
    semanticReview: {
      citationSkillHash: "citation-v1",
      computationSkillHash: "computation-v1",
      execute: async (request) => {
        if (request.prompt.includes("Issued E4 computation evidence")) {
          issuedLocators = [...request.prompt.matchAll(/locator:[a-f0-9]+/gu)].map((match) => match[0]);
          return JSON.stringify({ computation: {
            assessment: "SUPPORTED", findings: [], locatorIds: issuedLocators, rationale: "The output data records 42%.", status: "COMPLETED",
          } });
        }
        return JSON.stringify({ computation: { findings: [], status: "COMPLETED" } });
      },
      modelIdentity: "model-1",
      probeComputation: async () => ({
        materials: [
          { content: "response_rate,42%", locator: { executionId: "execution-1", field: "artifact_content", outputPath: "outputs/result.csv" }, sourceId: "artifact-version:data-1", sourceType: "artifact" },
          { content: "print('42%')", locator: { executionId: "execution-1", field: "source_code" }, sourceId: "execution:execution-1", sourceType: "code" },
          { content: "42%", locator: { executionId: "execution-1", field: "stdout" }, sourceId: "execution:execution-1", sourceType: "execution" },
        ],
        status: "available" as const,
      }),
    },
    sessionId: "session-1",
    store,
  });
  assert.equal(issuedLocators.length, 3);
  assert.equal(result.reviews[0]?.smartStatus, "completed");
  assert.equal(result.reviews[0]?.sourceAssessments?.[0]?.assessment.assessment, "SUPPORTED");
  assert.equal(result.reviews[0]?.sourceAssessments?.[0]?.claim.requiredEvidenceLevel, "E4");
  // The Deep stages read the source; the Quick pass's claim gap must not be
  // inherited, or a review that did the work is reported as partial.
  const gaps = result.reviews[0]?.notChecked ?? [];
  assert.equal(gaps.some((gap) => gap.check === "claim_support"), false);
});

test("a Deep review that only recorded a source assessment still closes the claim gap", async () => {
  // The relaxation that followed F9: `completed` alone proves nothing, but a persisted
  // source assessment does — the computation stage compared a numeric claim with its E4
  // evidence while the report issued no citation task at all. Closing the gap here is
  // what keeps a Deep review that did the work from being reported as partial.
  const { cas, store, version } = fixture("Response rate was 42% [artifact1].");
  version.references = [{ id: "generated-data-1", kind: "artifact", label: "artifact1", version: 1 }];
  const result = await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Deep computation evidence",
    reviewLevel: "deep",
    semanticReview: {
      citationSkillHash: "citation-v1",
      computationSkillHash: "computation-v1",
      execute: async (request) => JSON.stringify({ computation: {
        assessment: "SUPPORTED",
        findings: [],
        locatorIds: [...request.prompt.matchAll(/locator:[a-f0-9]+/gu)].map((match) => match[0]),
        rationale: "The output data records 42%.",
        status: "COMPLETED",
      } }),
      modelIdentity: "model-1",
      probeComputation: async () => ({
        materials: [
          { content: "response_rate,42%", locator: { executionId: "execution-1", field: "artifact_content", outputPath: "outputs/result.csv" }, sourceId: "artifact-version:data-1", sourceType: "artifact" },
          { content: "print('42%')", locator: { executionId: "execution-1", field: "source_code" }, sourceId: "execution:execution-1", sourceType: "code" },
          { content: "42%", locator: { executionId: "execution-1", field: "stdout" }, sourceId: "execution:execution-1", sourceType: "execution" },
        ],
        status: "available" as const,
      }),
    },
    sessionId: "session-1",
    store,
  });

  const review = result.reviews[0];
  assert.equal(review?.smartStatus, "completed");
  assert.deepEqual(review?.citationTasks ?? [], [], "the report produced no citation task");
  assert.equal(review?.sourceAssessments?.[0]?.assessment.assessment, "SUPPORTED", "the assessment is the comparison");
  assert.equal(review?.notChecked?.some((gap) => gap.check === "claim_support"), false,
    "a claim was compared with a source, so the Quick gap is closed");
});

test("Deep checkpoint reuses an identical locked Artifact without rereading CAS or graph", async () => {
  const { cas, casReadCount, saved, store, version } = fixture();
  let executions = 0;
  let provenanceQueries = 0;
  const semanticReview = {
    citationSkillHash: "citation-v1",
    computationSkillHash: "computation-v1",
    execute: async (request: { prompt: string; stage: "computation" | "citation" }) => {
      executions += 1;
      if (request.stage === "computation") {
        assert.match(request.prompt, /before citation review/i);
        return JSON.stringify({ computation: { findings: [], status: "COMPLETED" } });
      }
      assert.match(request.prompt, /verify paper identity, then \(2\) check whether the nearby Artifact claim is supported/i);
      assert.match(request.prompt, /CITATION_CLAIM_NOT_SUPPORTED/i);
      const locatorId = request.prompt.match(/locator:[a-f0-9]+/u)?.[0];
      assert.ok(locatorId);
      return JSON.stringify({ citation: {
        assessment: "CONTRADICTED",
        findings: [{
          code: "CITATION_CLAIM_NOT_SUPPORTED",
          evidenceAliases: [],
          message: "The cited paper metadata does not establish the stated measurement.",
          severity: "warning",
        }],
        locatorIds: [locatorId],
        rationale: "The issued source snapshot does not support the stated measurement.",
        status: "COMPLETED",
      } });
    },
    modelIdentity: "model-1",
    probeCitation: async () => ({ content: "Verified source metadata.", sourceId: "arxiv:1706.03762", status: "available" as const }),
  };
  const traceArtifactProvenance = async () => {
    provenanceQueries += 1;
    return {
      broken: false,
      chain: [],
      startNode: {
        contentHash: version.content.hash,
        excerpt: "analysis.md",
        id: "artifact-1#v1",
        label: "Artifact" as const,
      },
      truncated: false,
    };
  };
  const first = await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Deep review",
    reviewLevel: "deep",
    sessionId: "session-1",
    semanticReview,
    store,
    traceArtifactProvenance,
  });
  const second = await runReviewerCheckpoint({
    artifactVersionIds: [version.id],
    cas,
    parentRunId: "run-2",
    reason: "Repeat Deep review",
    reviewLevel: "deep",
    sessionId: "session-1",
    semanticReview,
    store,
    traceArtifactProvenance,
  });

  assert.equal(executions, 1);
  assert.equal(casReadCount(), 1);
  assert.equal(provenanceQueries, 1);
  assert.equal(first.reviews[0]?.reviewLevel, "deep");
  assert.equal(first.reviews[0]?.smartStatus, "completed");
  assert.equal(first.reviews[0]?.findings.at(-1)?.code, "CITATION_CLAIM_NOT_SUPPORTED");
  assert.equal(second.reviews[0]?.reusedFromReviewId, first.reviews[0]?.id);
  assert.deepEqual(second.checkpoint.skippedArtifactVersionIds, [version.id]);
  assert.equal(saved.length, 2);
});

test("Declared JSON report Artifacts run the Quick structure check even at Deep level", async () => {
  const { artifact, cas, store, version } = fixture(JSON.stringify({
    claim: "TP53 mutation frequency was 39.7% [ev1].",
    references: ["[1] Study. arXiv:1706.03762"],
  }));
  artifact.logicalName = "sources.json";
  version.mediaType = "application/json";
  version.references = [{ id: "evidence-1", kind: "evidence", label: "ev1" }];
  let executions = 0;
  const result = await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Deep review",
    reviewLevel: "deep",
    semanticReview: {
      citationSkillHash: "citation-v1",
      computationSkillHash: "computation-v1",
      execute: async () => {
        executions += 1;
        return JSON.stringify({});
      },
      modelIdentity: "model-1",
    },
    sessionId: "session-1",
    store,
  });

  assert.equal(executions, 0, "a declared JSON report never spends a Deep model call");
  assert.deepEqual(result.checkpoint.reviewedArtifactVersionIds, [version.id]);
  assert.equal(result.reviews.length, 1);
  const review = result.reviews[0]!;
  assert.equal(review.artifactVersionId, version.id);
  assert.equal(review.artifactLogicalName, "sources.json");
  assert.equal(review.reviewLevel, "quick");
  assert.deepEqual(review.checks, ["structure"]);
  assert.equal(review.decision, "ACCEPT_AND_PROCEED");
  assert.deepEqual(review.findings, []);
  assert.equal(review.smartStatus, undefined);
});

test("Declared malformed JSON reports ARTIFACT_JSON_INVALID at Quick", async () => {
  const { artifact, cas, store, version } = fixture("{ not-json");
  artifact.logicalName = "sources.json";
  version.mediaType = "application/json";
  let executions = 0;
  const result = await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Quick source-list review",
    reviewLevel: "deep",
    semanticReview: {
      citationSkillHash: "citation-v1",
      computationSkillHash: "computation-v1",
      execute: async () => {
        executions += 1;
        return JSON.stringify({});
      },
      modelIdentity: "model-1",
    },
    sessionId: "session-1",
    store,
  });

  assert.equal(executions, 0);
  assert.deepEqual(result.checkpoint.reviewedArtifactVersionIds, [version.id]);
  assert.equal(result.reviews.length, 1);
  const review = result.reviews[0]!;
  assert.equal(review.reviewLevel, "quick");
  assert.deepEqual(review.checks, ["structure"]);
  assert.equal(review.decision, "REVISE_AND_RETRY");
  assert.equal(review.findings.length, 1);
  assert.equal(review.findings[0]?.code, "ARTIFACT_JSON_INVALID");
  assert.equal(review.findings[0]?.severity, "critical");
});

test("Mixed review keeps narrative Deep and declared JSON Quick with separate attribution", async () => {
  const narrativeBody = Buffer.from("The intervention improved the endpoint [1].\n[1] Example et al. (2024). PMID: 12345678");
  const jsonBody = Buffer.from(JSON.stringify({ summary: "ok", values: [1, 2] }));
  const narrativeArtifact: ScientificArtifact = {
    createdAt: "2026-08-03T00:00:00.000Z",
    createdInSessionId: "session-1",
    createdInSessionTitle: "Session 1",
    currentVersion: 1,
    id: "artifact-report",
    kind: "markdown",
    logicalName: "report.md",
    name: "report.md",
    origin: "llm_declared",
    projectId: "project-1",
    sessionId: "session-1",
    updatedAt: "2026-08-03T00:00:00.000Z",
  };
  const jsonArtifact: ScientificArtifact = {
    ...narrativeArtifact,
    id: "artifact-json",
    kind: "json",
    logicalName: "results.json",
    name: "results.json",
  };
  const narrativeVersion: ScientificArtifactVersion = {
    artifactId: narrativeArtifact.id,
    content: { hash: "hash-report", size: narrativeBody.length },
    createdAt: "2026-08-03T00:00:00.000Z",
    executionRunIds: [],
    id: "version-report",
    inputArtifactVersionIds: [],
    mediaType: "text/markdown",
    projectId: narrativeArtifact.projectId,
    sessionId: narrativeArtifact.sessionId,
    turnId: "run-1",
    version: 1,
  };
  const jsonVersion: ScientificArtifactVersion = {
    ...narrativeVersion,
    artifactId: jsonArtifact.id,
    content: { hash: "hash-json", size: jsonBody.length },
    createdAt: "2026-08-03T00:00:01.000Z",
    id: "version-json",
    mediaType: "application/json",
    sourcePath: "results.json",
  };
  const artifacts = [narrativeArtifact, jsonArtifact];
  const versions = [narrativeVersion, jsonVersion];
  const saved: ArtifactReviewRun[] = [];
  const store = {
    appendArtifactReview: async (review: ArtifactReviewRun) => { saved.push(review); },
    getArtifact: (_sessionId: string, artifactId: string) => artifacts.find((item) => item.id === artifactId),
    getArtifactVersion: (_sessionId: string, versionId: string) => versions.find((item) => item.id === versionId),
    listArtifactReviews: async () => saved,
    listArtifacts: () => artifacts,
    listArtifactVersions: (_sessionId: string, artifactId: string) =>
      versions.filter((item) => item.artifactId === artifactId),
  } as unknown as SessionStore;
  const cas = {
    read: async (hash: string) => hash === narrativeVersion.content.hash ? narrativeBody : jsonBody,
    verify: async () => true,
  } as unknown as CasStore;
  const requests: string[] = [];
  const result = await runReviewerCheckpoint({
    artifactVersionIds: [narrativeVersion.id, jsonVersion.id],
    cas,
    parentRunId: "run-1",
    reason: "Mixed Deep review",
    reviewLevel: "deep",
    semanticReview: {
      citationSkillHash: "citation-v2",
      computationSkillHash: "computation-v2",
      execute: async (request) => {
        requests.push(`${request.stage}:${request.artifactLogicalName}`);
        const locatorId = request.prompt.match(/locator:[a-f0-9]+/u)?.[0];
        assert.ok(locatorId, "the model receives only issued source locators");
        return JSON.stringify({ citation: {
          assessment: "SUPPORTED",
          findings: [],
          locatorIds: [locatorId],
          rationale: "The governed metadata identifies the cited record.",
          status: "COMPLETED",
        } });
      },
      modelIdentity: "model-1",
      probeCitation: async () => ({
        content: JSON.stringify({ abstract: "The intervention improved the endpoint.", identifier: "12345678", title: "Example study" }),
        sourceId: "pmid:12345678",
        sourceType: "abstract",
        status: "available",
      }),
    },
    sessionId: "session-1",
    store,
  });

  const narrativeReview = result.reviews.find((review) => review.artifactVersionId === narrativeVersion.id);
  const jsonReview = result.reviews.find((review) => review.artifactVersionId === jsonVersion.id);
  assert.equal(narrativeReview?.artifactLogicalName, "report.md");
  assert.equal(narrativeReview?.reviewLevel, "deep");
  assert.equal(narrativeReview?.smartStatus, "completed");
  assert.ok(narrativeReview?.completeness, "the narrative report carries the delivery verdict");
  assert.equal(jsonReview?.artifactLogicalName, "results.json");
  assert.equal(jsonReview?.reviewLevel, "quick");
  assert.deepEqual(jsonReview?.checks, ["structure"]);
  assert.equal(jsonReview?.smartStatus, undefined);
  assert.equal(jsonReview?.completeness, undefined);
  assert.deepEqual(requests, ["citation:report.md"], "Deep runs only for the narrative report");
  assert.deepEqual(result.checkpoint.reviewedArtifactVersionIds, [narrativeVersion.id, jsonVersion.id]);
});

test("Deep review runs Computation for an Evidence-backed report without a bibliography", async () => {
  const { cas, store, version } = fixture("TP53 mutation frequency was 39.7% [ev1].");
  version.references = [{ id: "evidence-1", kind: "evidence", label: "ev1" }];
  let executions = 0;
  const result = await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Deep Evidence review",
    reviewLevel: "deep",
    semanticReview: {
      citationSkillHash: "citation-v1",
      computationSkillHash: "computation-v1",
      execute: async (request) => {
        executions += 1;
        assert.equal(request.stage, "computation");
        return JSON.stringify({ computation: { findings: [], status: "COMPLETED" } });
      },
      modelIdentity: "model-1",
    },
    sessionId: "session-1",
    store,
    traceArtifactProvenance: async () => ({
      broken: false,
      chain: [],
      startNode: { contentHash: version.content.hash, excerpt: "analysis.md", id: "artifact-1#v1", label: "Artifact" },
      truncated: false,
    }),
    traceEvidenceReference: async () => ({
      evidence: { content: "TP53 mutation frequency was 39.7%." },
      evidenceFound: true,
      sourceLinked: true,
    }),
  });

  assert.equal(executions, 1);
  assert.equal(result.reviews[0]?.reviewLevel, "deep");
  assert.equal(result.reviews[0]?.smartStatus, "completed");
});

test("Deep Citation remains independently verifiable when ScienceMemory is disabled", async () => {
  const { cas, store, version } = fixture([
    "The reported intervention improved the endpoint [1].",
    "[1] Example et al. (2024). PMID: 12345678",
  ].join("\n"));
  const result = await runReviewerCheckpoint({
    artifactVersionIds: [version.id],
    cas,
    parentRunId: "run-1",
    reason: "Citation review without ScienceMemory",
    reviewLevel: "deep",
    semanticReview: {
      citationSkillHash: "citation-v2",
      computationSkillHash: "computation-v2",
      execute: async (request) => {
        assert.equal(request.stage, "citation");
        const locatorId = request.prompt.match(/locator:[a-f0-9]+/u)?.[0];
        assert.ok(locatorId, "the model receives only issued source locators");
        return JSON.stringify({ citation: {
          assessment: "SUPPORTED",
          findings: [],
          locatorIds: [locatorId],
          rationale: "The governed metadata identifies the cited record; available abstract text is consistent with the bounded claim.",
          status: "COMPLETED",
        } });
      },
      modelIdentity: "model-1",
      probeCitation: async () => ({
        content: JSON.stringify({ abstract: "The intervention improved the endpoint.", identifier: "12345678", title: "Example study" }),
        sourceId: "pmid:12345678",
        sourceType: "abstract",
        status: "available",
      }),
    },
    sessionId: "session-1",
    store,
    // Deliberately omit graph tracers: Citation must not depend on ScienceMemory.
  });

  const record = result.reviews[0]?.sourceAssessments?.[0];
  assert.equal(result.reviews[0]?.smartStatus, "completed");
  assert.equal(record?.assessment.assessment, "SUPPORTED");
  assert.equal(record?.assessment.locatorIds.length, 1);
  assert.equal(record?.snapshots[0]?.sourceId, "pmid:12345678");
  assert.equal(record?.snapshots[0]?.availability, "available");
});

test("Deep Citation discards a strong model verdict without an issued locator", async () => {
  const { cas, store, version } = fixture("The claim is contradicted [1].\n[1] Example et al. (2024). PMID: 12345678");
  const result = await runReviewerCheckpoint({
    artifactVersionIds: [version.id],
    cas,
    parentRunId: "run-1",
    reason: "Reject unanchored citation verdict",
    reviewLevel: "deep",
    semanticReview: {
      citationSkillHash: "citation-v2",
      computationSkillHash: "computation-v2",
      execute: async () => JSON.stringify({ citation: {
        assessment: "CONTRADICTED",
        findings: [{ code: "CITATION_CLAIM_NOT_SUPPORTED", evidenceAliases: [], message: "The model says this is contradicted.", severity: "warning" }],
        locatorIds: ["locator:not-issued"],
        rationale: "Untrusted locator.",
        status: "COMPLETED",
      } }),
      modelIdentity: "model-1",
      probeCitation: async () => ({ content: "Verified metadata.", sourceId: "pmid:12345678", status: "available" }),
    },
    sessionId: "session-1",
    store,
  });

  assert.equal(result.reviews[0]?.smartStatus, "inconclusive");
  assert.deepEqual(result.reviews[0]?.smartFindings, []);
  assert.equal(result.reviews[0]?.sourceAssessments?.[0]?.assessment.assessment, "INCONCLUSIVE");
});

test("Deep Citation rejects an E1 verdict for a numeric claim that requires E3 evidence", async () => {
  const { cas, store, version } = fixture("The response rate was 42% [1].\n[1] Example et al. (2024). PMID: 12345678");
  let executions = 0;
  const result = await runReviewerCheckpoint({
    artifactVersionIds: [version.id], cas, parentRunId: "run-1", reason: "Numeric evidence gate", reviewLevel: "deep",
    semanticReview: {
      citationSkillHash: "citation-v2", computationSkillHash: "computation-v2", modelIdentity: "model-1",
      execute: async () => { executions += 1; return JSON.stringify({}); },
      probeCitation: async () => ({ content: "Verified abstract metadata.", sourceId: "pmid:12345678", status: "available" }),
    },
    sessionId: "session-1", store,
  });
  const record = result.reviews[0]?.sourceAssessments?.[0];
  assert.equal(record?.claim.requiredEvidenceLevel, "E3");
  assert.equal(record?.assessment.assessment, "INCONCLUSIVE");
  assert.match(record?.assessment.rationale ?? "", /No issued E3 source locator/u);
  // The other half of the same rule: an assessment that compared nothing must not close
  // the gap, or a Deep review that read no usable source would read as claim-checked.
  assert.equal(result.reviews[0]?.notChecked?.some((gap) => gap.check === "claim_support"), true);
  assert.equal(executions, 0);
});

test("Deep review does not duplicate Quick missing Evidence mapping as semantic unavailable", async () => {
  const { cas, store, version } = fixture("The rate was 39.7% [ev1].");
  let executions = 0;
  const result = await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Deep Evidence review",
    reviewLevel: "deep",
    semanticReview: {
      citationSkillHash: "citation-v1",
      computationSkillHash: "computation-v1",
      execute: async () => { executions += 1; return JSON.stringify({}); },
      modelIdentity: "model-1",
    },
    sessionId: "session-1",
    store,
    traceArtifactProvenance: async () => ({
      broken: false, chain: [],
      startNode: { contentHash: version.content.hash, excerpt: "analysis.md", id: "artifact-1#v1", label: "Artifact" },
      truncated: false,
    }),
  });

  assert.equal(executions, 0);
  assert.deepEqual(result.reviews[0]?.smartFindings, []);
  assert.deepEqual(result.reviews[0]?.findings.map((finding) => finding.code), ["CITATION_EVIDENCE_ALIAS_UNRESOLVED"]);
});

test("Malformed semantic output is retryable and does not invent a finding", async () => {
  const { cas, store, version } = fixture();
  let executions = 0;
  const options = {
    artifactVersionIds: [version.id],
    cas,
    parentRunId: "run-1",
    reason: "Deep review",
    reviewLevel: "deep" as const,
    semanticReview: {
      citationSkillHash: "citation-v1",
      computationSkillHash: "computation-v1",
      execute: async () => {
        executions += 1;
        return "not-json";
      },
      modelIdentity: "model-1",
    },
    sessionId: "session-1",
    store,
    traceArtifactProvenance: async () => ({
      broken: false,
      chain: [],
      startNode: {
        contentHash: version.content.hash,
        excerpt: "analysis.md",
        id: "artifact-1#v1",
        label: "Artifact" as const,
      },
      truncated: false,
    }),
  };
  const result = await runReviewerCheckpoint(options);
  const retried = await runReviewerCheckpoint({ ...options, parentRunId: "run-2" });

  assert.equal(result.reviews[0]?.smartStatus, "inconclusive");
  assert.equal(result.reviews[0]?.smartDetail?.code, "SMART_AGENT_OUTPUT_INVALID");
  assert.deepEqual(result.reviews[0]?.smartFindings, []);
  // Each malformed citation result receives one bounded automatic retry; a
  // later manual run retries that single reference again.
  assert.equal(executions, 4);
  assert.equal(retried.reviews[0]?.reusedFromReviewId, undefined);
});

test("Deep Citation timeout preserves completed local Computation findings", async () => {
  const { cas, store, version } = fixture("The value was 13.7 mg/L [ev1] [1].\n[1] Study. arXiv:1706.03762");
  version.references = [{ id: "evidence-1", kind: "evidence", label: "ev1" }];
  const result = await runReviewerCheckpoint({
    artifactVersionIds: [version.id],
    cas,
    parentRunId: "run-1",
    reason: "Deep review with a Citation timeout",
    reviewLevel: "deep",
    semanticReview: {
      citationSkillHash: "citation-v1",
      computationSkillHash: "computation-v1",
      execute: async (request) => {
        if (request.stage === "computation") {
          return JSON.stringify({ computation: {
            findings: [{
              code: "COMPUTATION_EVIDENCE_VALUE_MISMATCH",
              evidenceAliases: [],
              message: "The reported value conflicts with the local Evidence Bundle.",
              severity: "warning",
            }],
            status: "COMPLETED",
          } });
        }
        throw new Error("Agent run timeout: gateway turn exceeded 90000 ms");
      },
      modelIdentity: "model-1",
    },
    sessionId: "session-1",
    store,
    traceEvidenceReference: async () => ({
      evidenceFound: true,
      evidence: { content: "The observed concentration was 12.0 mg/L." },
      sourceLinked: true,
    }),
    traceArtifactProvenance: async () => ({
      broken: false,
      chain: [],
      startNode: { contentHash: version.content.hash, excerpt: "analysis.md", id: "artifact-1#v1", label: "Artifact" },
      truncated: false,
    }),
  });

  assert.equal(result.reviews[0]?.smartStatus, "inconclusive");
  assert.equal(result.reviews[0]?.smartDetail?.code, "SMART_EXECUTION_FAILED");
  assert.match(result.reviews[0]?.smartDetail?.message ?? "", /Deep Citation could not complete/);
  assert.equal(result.reviews[0]?.smartFindings?.[0]?.code, "COMPUTATION_EVIDENCE_VALUE_MISMATCH");
  assert.equal(result.reviews[0]?.citationTasks?.[0]?.attempts, 2);
});

test("Deep Citation queues every identifiable reference and retries only the failed one", async () => {
  const { cas, store, version } = fixture([
    "The first claim uses [1]; the second claim uses [2].",
    "[1] Alpha et al. (2020). PMID: 11111111",
    "[2] Beta et al. (2021). PMID: 22222222",
  ].join("\n"));
  const seen: string[] = [];
  const progress: Array<{ completed: number; failed: number; queued: number; running?: string; total: number }> = [];
  const attempts = new Map<string, number>();
  const result = await runReviewerCheckpoint({
    artifactVersionIds: [version.id],
    cas,
    onProgress: (item) => { progress.push(item); },
    parentRunId: "run-1",
    reason: "Queued citation review",
    reviewLevel: "deep",
    semanticReview: {
      citationSkillHash: "citation-v1",
      computationSkillHash: "computation-v1",
      execute: async (request) => {
        if (request.stage === "computation") return JSON.stringify({ computation: { findings: [], status: "COMPLETED" } });
        const key = request.citation!.key;
        const count = (attempts.get(key) ?? 0) + 1;
        attempts.set(key, count);
        seen.push(`${key}:${count}`);
        if (key === "pmid:11111111" && count === 1) throw new Error("temporary gateway error");
        const locatorId = request.prompt.match(/locator:[a-f0-9]+/u)?.[0];
        assert.ok(locatorId);
        return JSON.stringify({ citation: {
          assessment: "SUPPORTED",
          findings: [],
          locatorIds: [locatorId],
          rationale: "The governed metadata matches the bounded citation claim.",
          status: "COMPLETED",
        } });
      },
      modelIdentity: "model-1",
      probeCitation: async (request) => ({ content: `Verified source ${request.citation?.key}.`, sourceId: request.citation?.key, status: "available" as const }),
    },
    sessionId: "session-1",
    store,
  });

  assert.deepEqual(seen, ["pmid:11111111:1", "pmid:11111111:2", "pmid:22222222:1"]);
  assert.equal(result.reviews[0]?.citationTasks?.length, 2);
  assert.equal(result.reviews[0]?.citationTasks?.[0]?.attempts, 2);
  assert.equal(progress.at(-1)?.completed, 2);
  assert.equal(progress.at(-1)?.failed, 0);
});

test("Deep Citation opens one provider cooldown circuit after a 429", async () => {
  const { cas, store, version } = fixture([
    "The first claim uses [1]; the second claim uses [2].",
    "[1] Alpha et al. (2020). PMID: 11111111",
    "[2] Beta et al. (2021). PMID: 22222222",
  ].join("\n"));
  let probes = 0;
  const result = await runReviewerCheckpoint({
    artifactVersionIds: [version.id],
    cas,
    parentRunId: "run-1",
    reason: "Citation provider cooldown",
    reviewLevel: "deep",
    semanticReview: {
      citationSkillHash: "citation-v1",
      computationSkillHash: "computation-v1",
      execute: async (request) => request.stage === "computation"
        ? JSON.stringify({ computation: { findings: [], status: "COMPLETED" } })
        : assert.fail("citation model must not run while provider is rate-limited"),
      modelIdentity: "model-1",
      probeCitation: async () => {
        probes += 1;
        throw new Error("Brave returned HTTP 429 Retry after the provider cooldown.");
      },
    },
    sessionId: "session-1",
    store,
  });

  assert.equal(probes, 1);
  assert.equal(result.reviews[0]?.smartStatus, "inconclusive");
  assert.deepEqual(result.reviews[0]?.citationTasks?.map((task) => task.status), ["inconclusive", "inconclusive"]);
  assert.deepEqual(result.reviews[0]?.citationTasks?.map((task) => task.attempts), [1, 0]);
});

test("Deep checkpoints serialize per Session and avoid concurrent duplicate model calls", async () => {
  const { cas, store, version } = fixture();
  let active = 0;
  let maximumActive = 0;
  let executions = 0;
  const semanticReview = {
    citationSkillHash: "citation-v1",
    computationSkillHash: "computation-v1",
    execute: async () => {
      executions += 1;
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active -= 1;
      return JSON.stringify({
        citation: { findings: [], status: "COMPLETED" },
        computation: { findings: [], status: "COMPLETED" },
      });
    },
    modelIdentity: "model-1",
  };
  const options = {
    artifactVersionIds: [version.id],
    cas,
    parentRunId: "run-1",
    reason: "Concurrent Deep review",
    reviewLevel: "deep" as const,
    sessionId: "session-1",
    semanticReview,
    store,
    traceArtifactProvenance: async () => ({
      broken: false,
      chain: [],
      startNode: {
        contentHash: version.content.hash,
        excerpt: "analysis.md",
        id: "artifact-1#v1",
        label: "Artifact" as const,
      },
      truncated: false,
    }),
  };
  const [first, second] = await Promise.all([
    runReviewerCheckpoint(options),
    runReviewerCheckpoint({ ...options, parentRunId: "run-2" }),
  ]);

  assert.equal(executions, 1);
  assert.equal(maximumActive, 1);
  assert.equal(second.reviews[0]?.reusedFromReviewId, first.reviews[0]?.id);
});

test("Session cancellation aborts an active Deep Reviewer", async () => {
  const { cas, store, version } = fixture();
  let resolveStarted!: () => void;
  const started = new Promise<void>((resolve) => { resolveStarted = resolve; });
  const review = runReviewerCheckpoint({
    artifactVersionIds: [version.id],
    cas,
    parentRunId: "run-1",
    reason: "Cancellable Deep review",
    reviewLevel: "deep",
    sessionId: "session-1",
    semanticReview: {
      citationSkillHash: "citation-v1",
      computationSkillHash: "computation-v1",
      execute: async (_input, signal) => {
        resolveStarted();
        return await new Promise<string>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("Review cancelled", "AbortError")), { once: true });
        });
      },
      modelIdentity: "model-1",
    },
    store,
    traceArtifactProvenance: async () => ({
      broken: false,
      chain: [],
      startNode: {
        contentHash: version.content.hash,
        excerpt: "analysis.md",
        id: "artifact-1#v1",
        label: "Artifact" as const,
      },
      truncated: false,
    }),
  });
  await started;
  assert.equal(cancelReviewerCheckpoints("session-1"), true);
  await assert.rejects(review, (error: unknown) => error instanceof DOMException && error.name === "AbortError");
  assert.equal(cancelReviewerCheckpoints("session-1"), false);
});

/** Report review plus an optional declared deliverable that the Session may or may not hold. */
function deliverableFixture(deliverable?: { logicalName?: string; sourcePath?: string; size: number }) {
  const reportText = "The study reports a result [1].\n[1] Study. arXiv:1706.03762";
  const reportContent = Buffer.from(reportText);
  const report: ScientificArtifact = {
    createdAt: "2026-10-20T00:00:00.000Z",
    createdInSessionId: "session-1",
    createdInSessionTitle: "Session 1",
    currentVersion: 1,
    id: "artifact-report",
    kind: "markdown",
    logicalName: "REPRODUCTION_REPORT.md",
    name: "REPRODUCTION_REPORT.md",
    origin: "llm_declared",
    projectId: "project-1",
    sessionId: "session-1",
    updatedAt: "2026-10-20T00:00:00.000Z",
  };
  const reportVersion: ScientificArtifactVersion = {
    artifactId: report.id,
    content: { hash: "report-hash", size: reportContent.length },
    createdAt: report.createdAt,
    executionRunIds: [],
    id: "artifact-report-v1",
    inputArtifactVersionIds: [],
    mediaType: "text/markdown",
    projectId: report.projectId,
    sessionId: report.sessionId,
    turnId: "run-1",
    version: 1,
  };
  const artifacts: ScientificArtifact[] = [report];
  const versions: ScientificArtifactVersion[] = [reportVersion];
  if (deliverable) {
    const logicalName = deliverable.logicalName ?? "power_predictions.npy";
    const data: ScientificArtifact = {
      createdAt: report.createdAt,
      createdInSessionId: "session-1",
      createdInSessionTitle: "Session 1",
      currentVersion: 1,
      id: "artifact-deliverable",
      kind: "dataset",
      logicalName,
      name: logicalName,
      origin: "llm_declared",
      projectId: "project-1",
      sessionId: "session-1",
      updatedAt: report.createdAt,
    };
    artifacts.push(data);
    versions.push({
      artifactId: data.id,
      content: { hash: "deliverable-hash", size: deliverable.size },
      createdAt: "2026-10-20T00:01:00.000Z",
      executionRunIds: [],
      id: "artifact-deliverable-v1",
      inputArtifactVersionIds: [],
      mediaType: "application/octet-stream",
      projectId: data.projectId,
      sessionId: data.sessionId,
      ...(deliverable.sourcePath ? { sourcePath: deliverable.sourcePath } : {}),
      turnId: "run-1",
      version: 1,
    });
  }
  const saved: ArtifactReviewRun[] = [];
  const store = {
    appendArtifactReview: async (review: ArtifactReviewRun) => { saved.push(review); },
    getArtifact: (_sessionId: string, artifactId: string) => artifacts.find((artifact) => artifact.id === artifactId),
    getArtifactVersion: (_sessionId: string, versionId: string) => versions.find((version) => version.id === versionId),
    listArtifactReviews: async () => saved,
    listArtifacts: () => artifacts,
    listArtifactVersions: (_sessionId: string, artifactId: string) => versions.filter((version) => version.artifactId === artifactId),
  } as unknown as SessionStore;
  const cas = {
    read: async () => reportContent,
    verify: async () => true,
  } as unknown as CasStore;
  return { artifacts, reportVersion, saved, store, cas, versions };
}

test("Quick review rejects a report when a declared deliverable file is missing", async () => {
  const { cas, saved, store } = deliverableFixture();
  const result = await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Quick review",
    requiredDeliverables: { paths: ["output/cl3/predictions.npy"], source: "brief" },
    sessionId: "session-1",
    store,
  });

  const review = saved[0]!;
  assert.equal(review.decision, "REVISE_AND_RETRY", "a missing deliverable cannot be accepted");
  assert.equal(review.completeness?.status, "incomplete");
  assert.deepEqual(review.completeness?.required.map((entry) => [entry.path, entry.state]), [["output/cl3/predictions.npy", "missing"]]);
  assert.ok(review.checks?.includes("completeness"));
  assert.ok(review.findings.some((finding) => finding.code === "DELIVERABLE_MISSING" && finding.severity === "critical"));
  assert.match(reviewerCheckpointPromptContent(result.reviews), /REVISION_REQUIRED/u);
  assert.doesNotMatch(reviewerCheckpointPromptContent(result.reviews), /^PASSED$/mu);
});

test("Quick review treats an empty declared deliverable as incomplete", async () => {
  const { cas, saved, store } = deliverableFixture({
    logicalName: "predictions.npy",
    size: 0,
    sourcePath: "output/cl3/predictions.npy",
  });
  await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Quick review",
    requiredDeliverables: { paths: ["output/cl3/predictions.npy"], source: "brief" },
    sessionId: "session-1",
    store,
  });

  const review = saved[0]!;
  assert.equal(review.decision, "REVISE_AND_RETRY");
  assert.equal(review.completeness?.required[0]?.state, "empty");
  assert.ok(review.findings.some((finding) => finding.code === "DELIVERABLE_EMPTY"));
});

test("Quick review records a present deliverable and says presence is not correctness", async () => {
  const { cas, saved, store } = deliverableFixture({
    logicalName: "predictions.npy",
    size: 2_048,
    sourcePath: "output/cl3/predictions.npy",
  });
  const result = await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Quick review",
    requiredDeliverables: { paths: ["output/cl3/predictions.npy"], source: "brief" },
    sessionId: "session-1",
    store,
  });

  const review = saved[0]!;
  assert.equal(review.decision, "ACCEPT_AND_PROCEED");
  assert.equal(review.completeness?.status, "complete");
  assert.deepEqual(review.completeness?.required.map((entry) => entry.state), ["present"]);
  assert.ok(review.checks?.includes("completeness"));
  assert.match(reviewerCheckpointPromptContent(result.reviews), /Delivery completeness: COMPLETE/u);
  assert.match(reviewerCheckpointPromptContent(result.reviews), /Presence only/u);
});

test("a bare file name cannot stand in for an instance-scoped deliverable path", async () => {
  // The report claims output/cl3/predictions.npy, but the Session only holds an
  // Artifact called predictions.npy with no recorded path. One instance's output
  // must never satisfy another's requirement, so the delivery stays incomplete.
  const { cas, saved, store } = deliverableFixture({ logicalName: "predictions.npy", size: 2_048 });
  await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Quick review",
    requiredDeliverables: { paths: ["output/cl3/predictions.npy"], source: "brief" },
    sessionId: "session-1",
    store,
  });

  const review = saved[0]!;
  assert.equal(review.decision, "REVISE_AND_RETRY");
  assert.deepEqual(
    review.completeness?.required.map((entry) => [entry.path, entry.state]),
    [["output/cl3/predictions.npy", "missing"]],
  );
});

test("Quick review reports unconfirmed delivery scope instead of an overall pass", async () => {
  const { cas, saved, store } = deliverableFixture();
  const result = await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Quick review",
    sessionId: "session-1",
    store,
  });

  const review = saved[0]!;
  assert.equal(review.completeness?.status, "unconfirmed");
  assert.equal(review.completeness?.source, "none");
  assert.equal(review.checks?.includes("completeness"), false, "an unconfirmed check must not claim it ran");
  assert.equal(review.decision, "ACCEPT_AND_PROCEED", "citation outcome is unchanged");
  const prompt = reviewerCheckpointPromptContent(result.reviews);
  assert.match(prompt, /SCOPE_LIMITED/u);
  assert.match(prompt, /UNCONFIRMED/u);
  assert.doesNotMatch(prompt, /^PASSED$/mu);
});

test("a reused Quick review re-derives delivery completeness from live Artifacts", async () => {
  const { artifacts, cas, saved, store } = deliverableFixture({
    logicalName: "predictions.npy",
    size: 2_048,
    sourcePath: "output/cl3/predictions.npy",
  });
  const requiredDeliverables = { paths: ["output/cl3/predictions.npy"], source: "brief" as const };

  await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Quick review",
    requiredDeliverables,
    sessionId: "session-1",
    store,
  });
  assert.equal(saved[0]?.completeness?.status, "complete");

  // The deliverable goes away while the report itself is untouched: the report
  // version id and hash still match, so the next run reuses this review.
  const deliverable = artifacts.find((artifact) => artifact.id === "artifact-deliverable");
  assert.ok(deliverable);
  deliverable.deletedAt = "2026-10-27T01:00:00.000Z";

  const result = await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Quick review",
    requiredDeliverables,
    sessionId: "session-1",
    store,
  });

  const reused = saved.at(-1)!;
  assert.equal(reused.reusedFromReviewId !== undefined, true, "the review itself was reused");
  assert.equal(reused.decision, "REVISE_AND_RETRY", "a delivery pass cannot outlive its deliverable");
  assert.equal(reused.completeness?.status, "incomplete");
  assert.ok(reused.findings.some((finding) => finding.code === "DELIVERABLE_MISSING"));
  assert.doesNotMatch(reviewerCheckpointPromptContent(result.reviews), /^Status: PASSED$/mu);
});

test("a reused Quick review returns to a pass once the deliverable is back", async () => {
  const { artifacts, cas, saved, store, versions } = deliverableFixture();
  const requiredDeliverables = { paths: ["output/cl3/predictions.npy"], source: "brief" as const };
  const run = () => runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Quick review",
    requiredDeliverables,
    sessionId: "session-1",
    store,
  });

  await run();
  assert.equal(saved[0]?.completeness?.status, "incomplete");

  const delivered: ScientificArtifact = {
    createdAt: "2026-10-27T00:05:00.000Z",
    createdInSessionId: "session-1",
    createdInSessionTitle: "Session 1",
    currentVersion: 1,
    id: "artifact-late-deliverable",
    kind: "dataset",
    logicalName: "predictions.npy",
    name: "predictions.npy",
    origin: "llm_declared",
    projectId: "project-1",
    sessionId: "session-1",
    updatedAt: "2026-10-27T00:05:00.000Z",
  };
  artifacts.push(delivered);
  versions.push({
    artifactId: delivered.id,
    content: { hash: "late-hash", size: 4_096 },
    createdAt: delivered.createdAt,
    executionRunIds: [],
    id: "artifact-late-deliverable-v1",
    inputArtifactVersionIds: [],
    mediaType: "application/octet-stream",
    projectId: delivered.projectId,
    sessionId: delivered.sessionId,
    sourcePath: "output/cl3/predictions.npy",
    turnId: "run-1",
    version: 1,
  });

  const result = await run();
  const reused = saved.at(-1)!;
  assert.equal(reused.decision, "ACCEPT_AND_PROCEED");
  assert.equal(reused.completeness?.status, "complete");
  assert.match(reviewerCheckpointPromptContent(result.reviews), /Delivery completeness: COMPLETE/u);
});

test("an Artifact label cannot stand in for the declared file path", async () => {
  // The model may name a scratch file exactly like the requirement; only the
  // recorded source path proves the file exists where the task asked for it.
  const { cas, saved, store } = deliverableFixture({
    logicalName: "output/cl3/predictions.npy",
    size: 2_048,
    sourcePath: "scratch/whatever.npy",
  });
  await runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Quick review",
    requiredDeliverables: { paths: ["output/cl3/predictions.npy"], source: "brief" },
    sessionId: "session-1",
    store,
  });

  const review = saved[0]!;
  assert.equal(review.completeness?.required[0]?.state, "missing");
  assert.equal(review.decision, "REVISE_AND_RETRY");
});

test("a caller without requirements re-decides instead of replaying the old verdict", async () => {
  const { cas, saved, store } = deliverableFixture();
  const run = (required?: { paths: string[]; source: "brief" | "session-fallback" }) => runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Quick review",
    sessionId: "session-1",
    store,
    ...(required ? { requiredDeliverables: required } : {}),
  });

  await run({ paths: ["output/cl3/predictions.npy"], source: "brief" });
  assert.equal(saved[0]?.decision, "REVISE_AND_RETRY");

  // The caller now knows no requirement: the delivery verdict is withdrawn rather
  // than replaying "cl3 missing" for a set that no longer applies, and the record
  // says the scope is unconfirmed instead of reporting a pass.
  const result = await run();
  const review = saved.at(-1)!;
  assert.equal(review.completeness?.status, "unconfirmed");
  assert.deepEqual(review.findings.filter((finding) => finding.code === "DELIVERABLE_MISSING"), []);
  assert.doesNotMatch(reviewerCheckpointPromptContent(result.reviews), /^Status: PASSED$/mu);
});

test("a subagent workspace prefix is stripped before matching, a stray archive prefix is not", async () => {
  const { evaluateDeliverableCompleteness } = await import("@sciencediscovery/provenance");
  const artifact = (id: string, name: string): ScientificArtifact => ({
    createdAt: "2026-10-27T00:00:00.000Z",
    createdInSessionId: "session-1",
    createdInSessionTitle: "Session 1",
    currentVersion: 1,
    id,
    kind: "dataset",
    logicalName: name,
    name,
    origin: "llm_declared",
    projectId: "project-1",
    sessionId: "session-1",
    updatedAt: "2026-10-27T00:00:00.000Z",
  });
  const version = (artifactId: string, sourcePath: string): ScientificArtifactVersion => ({
    artifactId,
    content: { hash: `${artifactId}-hash`, size: 10 },
    createdAt: "2026-10-27T00:00:00.000Z",
    executionRunIds: [],
    id: `${artifactId}-v1`,
    inputArtifactVersionIds: [],
    mediaType: "application/octet-stream",
    projectId: "project-1",
    sessionId: "session-1",
    sourcePath,
    version: 1,
  });
  const artifacts = [
    artifact("a-sub", "predictions.npy"),
    artifact("a-archive", "predictions.npy"),
    artifact("a-root", "REPRODUCTION_REPORT.md"),
  ];
  const versions = [
    version("a-sub", "subagents/sub-1/output/cl3/predictions.npy"),
    version("a-archive", "archive/2026-10-01/output/cl3/predictions.npy"),
    version("a-root", "REPRODUCTION_REPORT.md"),
  ];
  const store = {
    listArtifacts: () => artifacts,
    listArtifactVersions: (_sessionId: string, artifactId: string) => versions.filter((entry) => entry.artifactId === artifactId),
  };

  const scoped = evaluateDeliverableCompleteness(store, "session-1", {
    paths: ["output/cl3/predictions.npy", "REPRODUCTION_REPORT.md"],
    source: "brief",
  });
  assert.deepEqual(scoped.required.map((entry) => [entry.path, entry.state]), [
    ["output/cl3/predictions.npy", "present"],
    ["REPRODUCTION_REPORT.md", "present"],
  ], "the subagent prefix is removed and a root-level deliverable still matches");
});

function declaringSubagent(paths: string[], parentTurnId = "run-1"): Subagent {
  return {
    createdAt: "2026-10-20T00:00:00.000Z",
    id: `subagent-${parentTurnId}`,
    input: { brief: {
      collaborationRules: [],
      constraints: [],
      goal: "Reproduce the paper",
      outputRequirements: paths,
    }, description: "Reproduce", prompt: "Reproduce the paper" },
    maxTurns: 10,
    parentTurnId,
    sessionId: "session-1",
    status: "completed",
    steps: [],
  } as unknown as Subagent;
}

async function auditReview(
  sessionId: string,
  artifactVersionIds: string[],
  toolCallId: string,
  options: { store: SessionStore; cas: CasStore; subagents?: Subagent[]; versionTurns?: Record<string, string> },
) {
  const store = options.store;
  const context = auditReviewContext(store, { artifactVersionIds, sessionId, toolCallId });
  const result = await runReviewerCheckpoint({
    artifactVersionIds,
    cas: options.cas,
    reason: toolCallId.startsWith("manual-review:") ? "Manual Reviewer Specialist request" : "Automatic Artifact evidence audit",
    sessionId,
    store,
    toolCallId,
    ...context,
  });
  return { context, result };
}

test("an automatic audit reads the reviewed run from the Artifact version and enforces its Brief", async () => {
  const { cas, reportVersion, saved, store } = deliverableFixture();
  Object.assign(store, {
    listSubagents: () => [declaringSubagent(["output/cl3/predictions.npy"])],
  });

  const { context, result } = await auditReview("session-1", [reportVersion.id], "automatic-review:task-1", { cas, store });
  assert.equal(context.parentRunId, "run-1", "the synthetic task id never becomes a run id");
  assert.deepEqual(context.requiredDeliverables, {
    paths: ["output/cl3/predictions.npy"],
    scope: "run",
    source: "brief",
  });

  const review = saved.at(-1)!;
  assert.equal(review.completeness?.source, "brief");
  assert.equal(review.completeness?.scope, "run");
  assert.equal(review.completeness?.status, "incomplete", "the declared file only exists in an earlier run's workspace");
  assert.equal(review.decision, "REVISE_AND_RETRY");
  assert.ok(review.findings.some((finding) => finding.code === "DELIVERABLE_MISSING"));
  assert.match(reviewerCheckpointPromptContent(result.reviews), /^Status: REVISION_REQUIRED$/mu);
});

test("the manual re-review enforces the same Brief as the automatic audit", async () => {
  const { cas, reportVersion, saved, store } = deliverableFixture();
  Object.assign(store, {
    listSubagents: () => [declaringSubagent(["output/cl3/predictions.npy"])],
  });

  // The manual path only differs by its synthetic id, which is not a run id either.
  const { context } = await auditReview("session-1", [reportVersion.id], "manual-review:message-1", { cas, store });
  assert.deepEqual(context.requiredDeliverables, {
    paths: ["output/cl3/predictions.npy"],
    scope: "run",
    source: "brief",
  });
  const review = saved.at(-1)!;
  assert.equal(review.completeness?.status, "incomplete");
  assert.equal(review.decision, "REVISE_AND_RETRY");
  assert.doesNotMatch(reviewerCheckpointPromptContent([review]), /declares no structured required file/iu);
});

test("a run that cannot be resolved never turns a missing delivery into a pass", async () => {
  const { cas, reportVersion, saved, store } = deliverableFixture();
  // Same Session, but the reviewed version records no run at all.
  const realVersion = store.getArtifactVersion.bind(store);
  Object.assign(store, {
    getArtifactVersion: (sessionId: string, versionId: string) => {
      const version = realVersion(sessionId, versionId);
      if (!version) return undefined;
      const { turnId: _turnId, ...withoutRun } = version;
      return withoutRun;
    },
    listSubagents: () => [declaringSubagent(["output/cl3/predictions.npy"])],
  });
  const unresolved = await auditReview("session-1", [reportVersion.id], "automatic-review:task-1", { cas, store });
  // The Session fallback still finds the declaration, and says so.
  assert.deepEqual(unresolved.context.requiredDeliverables, {
    paths: ["output/cl3/predictions.npy"],
    scope: "session",
    source: "session-fallback",
  });
  assert.equal(saved.at(-1)?.decision, "REVISE_AND_RETRY");
  assert.equal(saved.at(-1)?.completeness?.scope, "session");
  // The fallback is spelled out in the main-Agent feedback, not hidden.
  assert.match(
    reviewerCheckpointPromptContent(unresolved.result.reviews),
    /Declarations come from the Session/u,
  );
});

test("one checkpoint that covers two runs judges both runs' declarations", async () => {
  const { artifacts, cas, reportVersion, saved, store, versions } = deliverableFixture();
  // The coordinator merges a newly registered version into the pending checkpoint,
  // so this audit covers a run-A report and a run-B report at once.
  versions.push({
    ...reportVersion,
    createdAt: "2026-10-20T00:05:00.000Z",
    id: "artifact-report-v2",
    turnId: "run-B",
    version: 2,
  });
  // run-B's declared deliverable exists; run-A's does not.
  const runBDeliverable: ScientificArtifact = {
    createdAt: "2026-10-20T00:05:00.000Z",
    createdInSessionId: "session-1",
    createdInSessionTitle: "Session 1",
    currentVersion: 1,
    id: "artifact-run-b-results",
    kind: "dataset",
    logicalName: "results.json",
    name: "results.json",
    origin: "llm_declared",
    projectId: "project-1",
    sessionId: "session-1",
    updatedAt: "2026-10-20T00:05:00.000Z",
  };
  artifacts.push(runBDeliverable);
  versions.push({
    artifactId: runBDeliverable.id,
    content: { hash: "run-b-results-hash", size: 12 },
    createdAt: "2026-10-20T00:05:00.000Z",
    executionRunIds: [],
    id: "artifact-run-b-results-v1",
    inputArtifactVersionIds: [],
    mediaType: "application/json",
    projectId: "project-1",
    sessionId: "session-1",
    sourcePath: "output/b/results.json",
    turnId: "run-B",
    version: 1,
  });
  Object.assign(store, {
    listSubagents: () => [
      declaringSubagent(["output/a/predictions.npy"], "run-1"),
      declaringSubagent(["output/b/results.json"], "run-B"),
    ],
  });

  const { context } = await auditReview(
    "session-1",
    [reportVersion.id, "artifact-report-v2"],
    "automatic-review:task-2",
    { cas, store },
  );
  assert.deepEqual(context.parentRunIds, ["run-B", "run-1"], "the report's own run stays in the set");
  // The batch-wide set is still the union of the reviewed runs' Briefs; delivery
  // itself is decided per report (see below).
  assert.deepEqual(context.requiredDeliverables?.paths, ["output/a/predictions.npy", "output/b/results.json"]);
  assert.equal(context.requiredDeliverables?.scope, "run");
  // Reading only the newest run would drop run-A's requirement entirely.
  assert.deepEqual(sessionRequiredDeliverables(store, "session-1", ["run-B"])?.paths, ["output/b/results.json"]);

  // Each report answers only for its own run: the run-1 report is not judged
  // against run-B's file, and the run-B report is not judged against run-1's.
  const target = saved.find((review) => review.artifactVersionId === reportVersion.id)!;
  assert.equal(target.completeness?.scope, "run");
  assert.deepEqual(target.completeness?.required.map((entry) => [entry.path, entry.state]), [
    ["output/a/predictions.npy", "missing"],
  ]);
  const second = saved.find((review) => review.artifactVersionId === "artifact-report-v2")!;
  assert.deepEqual(second.completeness?.required.map((entry) => [entry.path, entry.state]), [
    ["output/b/results.json", "present"],
  ]);
  assert.equal(target.decision, "REVISE_AND_RETRY");
  assert.ok(target.findings.some((finding) => finding.code === "DELIVERABLE_MISSING"
    && finding.message.includes("output/a/predictions.npy")));
});

test("a subagent's report is judged against the run that started the subagent", async () => {
  const { cas, reportVersion, saved, store } = deliverableFixture();
  // A subagent writes its report into its private workspace: the version's turn is
  // the subagent id, not the root run, so the Brief has to be found through the
  // subagent record instead of falling back to the whole Session.
  reportVersion.turnId = "subagent-abc";
  const worker = declaringSubagent(["output/cl3/predictions.npy"], "run-1");
  worker.id = "subagent-abc";
  Object.assign(store, { listSubagents: () => [worker] });

  const { context } = await auditReview("session-1", [reportVersion.id], "automatic-review:task-4", { cas, store });
  assert.equal(context.parentRunId, "run-1", "the subagent's turn is mapped back to its run");
  assert.deepEqual(context.requiredDeliverables, {
    paths: ["output/cl3/predictions.npy"],
    scope: "run",
    source: "brief",
  });
  const review = saved.at(-1)!;
  assert.equal(review.completeness?.status, "incomplete");
  assert.equal(review.decision, "REVISE_AND_RETRY");
});

test("a Session fallback is judged on its own, never by inheriting a verdict", async () => {
  const { cas, saved, store } = deliverableFixture();
  const run = (required: { paths: string[]; source: "brief" | "session-fallback"; scope?: "run" | "session" }) =>
    runReviewerCheckpoint({
      cas,
      parentRunId: "run-1",
      reason: "Quick review",
      sessionId: "session-1",
      store,
      requiredDeliverables: required,
    });

  await run({ paths: ["output/cl3/predictions.npy"], source: "brief", scope: "run" });
  assert.equal(saved[0]?.decision, "REVISE_AND_RETRY");

  const result = await run({ paths: ["REPORTS/other.md"], source: "session-fallback", scope: "session" });
  const review = saved.at(-1)!;
  assert.equal(review.completeness?.source, "session-fallback");
  // A fallback set that differs from the one the verdict was computed against must
  // not decide: the review withdraws to unconfirmed rather than pass or revive cl3.
  assert.equal(review.completeness?.status, "unconfirmed");
  assert.doesNotMatch(reviewerCheckpointPromptContent(result.reviews), /^Status: PASSED$/mu);
});

test("a review with no declaration anywhere reads as a limited scope, never PASSED", async () => {
  const { cas, reportVersion, saved, store } = deliverableFixture();
  Object.assign(store, { listSubagents: () => [] });

  const { context } = await auditReview("session-1", [reportVersion.id], "manual-review:message-2", { cas, store });
  assert.equal(context.requiredDeliverables, undefined);
  const review = saved.at(-1)!;
  assert.equal(review.completeness?.status, "unconfirmed");
  assert.equal(review.decision, "ACCEPT_AND_PROCEED", "the checks themselves passed");
  const prompt = reviewerCheckpointPromptContent([review]);
  assert.match(prompt, /Delivery completeness: UNCONFIRMED/u);
  assert.match(prompt, /^Status: SCOPE_LIMITED$/mu);
  assert.doesNotMatch(prompt, /^Status: PASSED$/mu);
});

test("every report in a merged batch carries its own delivery verdict", async () => {
  // One checkpoint can cover two reports from two runs (the coordinator merges a
  // newly registered version into the pending one). Only the first narrative
  // version used to get a verdict, so the other read as "nothing to check" and the
  // batch came out as PASSED while its own required file was missing.
  const reportContent = Buffer.from("The study reports a result [1].\n[1] Study. arXiv:1706.03762");
  const report = (id: string, turnId: string): ScientificArtifact => ({
    createdAt: "2026-10-27T00:00:00.000Z",
    createdInSessionId: "session-1",
    createdInSessionTitle: "Session 1",
    currentVersion: 1,
    id,
    kind: "markdown",
    logicalName: `${id}.md`,
    name: `${id}.md`,
    origin: "llm_declared",
    projectId: "project-1",
    sessionId: "session-1",
    updatedAt: "2026-10-27T00:00:00.000Z",
  });
  const version = (artifactId: string, turnId: string, createdAt: string): ScientificArtifactVersion => ({
    artifactId,
    content: { hash: `${artifactId}-hash`, size: reportContent.length },
    createdAt,
    executionRunIds: [],
    id: `${artifactId}-v1`,
    inputArtifactVersionIds: [],
    mediaType: "text/markdown",
    projectId: "project-1",
    sessionId: "session-1",
    turnId,
    version: 1,
  });
  const artifacts = [report("report-a", "run-a"), report("report-b", "run-b")];
  // run-b produced its report later, so it is the second version of the batch.
  const versions = [
    version("report-a", "run-a", "2026-10-27T00:00:00.000Z"),
    version("report-b", "run-b", "2026-10-27T00:01:00.000Z"),
  ];
  const saved: ArtifactReviewRun[] = [];
  const store = {
    appendArtifactReview: async (review: ArtifactReviewRun) => { saved.push(review); },
    getArtifact: (_sessionId: string, artifactId: string) => artifacts.find((artifact) => artifact.id === artifactId),
    getArtifactVersion: (_sessionId: string, versionId: string) => versions.find((entry) => entry.id === versionId),
    listArtifactReviews: async () => saved,
    listArtifacts: () => artifacts,
    listArtifactVersions: (_sessionId: string, artifactId: string) => versions.filter((entry) => entry.artifactId === artifactId),
  } as unknown as SessionStore;
  const cas = { read: async () => reportContent, verify: async () => true } as unknown as CasStore;

  const result = await runReviewerCheckpoint({
    artifactVersionIds: ["report-a-v1", "report-b-v1"],
    cas,
    parentRunId: "run-b",
    reason: "Merged automatic audit",
    requiredDeliverablesFor: (entry) => entry.turnId === "run-a"
      // run-a declared a file it never produced.
      ? { paths: ["output/cl3/predictions.npy"], source: "brief", scope: "run" }
      // run-b declared and produced its own file.
      : { paths: ["report-b.md"], source: "brief", scope: "run" },
    sessionId: "session-1",
    store,
  });

  assert.equal(saved.length, 2);
  const runA = saved.find((review) => review.artifactLogicalName === "report-a.md")!;
  const runB = saved.find((review) => review.artifactLogicalName === "report-b.md")!;
  assert.equal(runA.decision, "REVISE_AND_RETRY", "the report whose deliverable is missing cannot pass");
  assert.equal(runA.completeness?.status, "incomplete");
  assert.ok((runB.completeness !== undefined), "the other report must still carry a verdict");
  assert.equal(runB.decision, "ACCEPT_AND_PROCEED");
  assert.doesNotMatch(reviewerCheckpointPromptContent(result.reviews), /^Status: PASSED$/mu);
});

test("a declaration that omits a leading directory reads as missing", async () => {
  // Tolerance here would be indistinguishable from an archived earlier attempt
  // (`old/output/cl3/…`), so the rule stays exact and the requirement must name the
  // path the task actually writes.
  const { evaluateDeliverableCompleteness } = await import("@sciencediscovery/provenance");
  const artifact: ScientificArtifact = {
    createdAt: "2026-10-27T00:00:00.000Z",
    createdInSessionId: "session-1",
    createdInSessionTitle: "Session 1",
    currentVersion: 1,
    id: "a",
    kind: "dataset",
    logicalName: "predictions.npy",
    name: "predictions.npy",
    origin: "llm_declared",
    projectId: "project-1",
    sessionId: "session-1",
    updatedAt: "2026-10-27T00:00:00.000Z",
  };
  const version: ScientificArtifactVersion = {
    artifactId: "a",
    content: { hash: "h", size: 12 },
    createdAt: artifact.createdAt,
    executionRunIds: [],
    id: "a-v1",
    inputArtifactVersionIds: [],
    mediaType: "application/octet-stream",
    projectId: "project-1",
    sessionId: "session-1",
    sourcePath: "output/cl3/predictions.npy",
    version: 1,
  };
  const store = { listArtifacts: () => [artifact], listArtifactVersions: () => [version] };
  assert.equal(
    evaluateDeliverableCompleteness(store, "session-1", { paths: ["output/cl3/predictions.npy"], source: "brief" }).required[0]?.state,
    "present",
  );
  assert.equal(
    evaluateDeliverableCompleteness(store, "session-1", { paths: ["cl3/predictions.npy"], source: "brief" }).required[0]?.state,
    "missing",
  );
});

test("a changed requirement set is re-decided and the new requirement is enforced", async () => {
  const { cas, saved, store } = deliverableFixture();
  const run = (required: { paths: string[]; source: "brief" }) => runReviewerCheckpoint({
    cas,
    parentRunId: "run-1",
    reason: "Quick review",
    requiredDeliverables: required,
    sessionId: "session-1",
    store,
  });

  await run({ paths: ["output/cl3/predictions.npy"], source: "brief" });
  assert.equal(saved[0]?.decision, "REVISE_AND_RETRY");

  // The Brief gained a file that is not there: the new set decides, and the stale
  // "cl3 missing" of the previous set is not carried over.
  const result = await run({ paths: ["output/cl9/extra.npy"], source: "brief" });
  const review = saved.at(-1)!;
  assert.equal(review.decision, "REVISE_AND_RETRY");
  assert.deepEqual(review.completeness?.required.map((entry) => [entry.path, entry.state]), [["output/cl9/extra.npy", "missing"]]);
  assert.doesNotMatch(reviewerCheckpointPromptContent(result.reviews), /^Status: PASSED$/mu);
});

test("a report from a cancelled run is not judged with another run's declaration", async () => {
  // run-A completed and produced cl3; run-B was cancelled, so its own declarations
  // are unusable ("this run may not borrow another run's list"). Filling the gap
  // with the batch-wide set would certify run-B's report as complete with run-A's
  // file — a false complete, which is exactly what #435 forbids.
  const content = Buffer.from("The study reports a result [1].\n[1] Study. arXiv:1706.03762");
  const artifact = (id: string, name: string): ScientificArtifact => ({
    createdAt: "2026-10-27T00:00:00.000Z",
    createdInSessionId: "session-1",
    createdInSessionTitle: "Session 1",
    currentVersion: 1,
    id,
    kind: "markdown",
    logicalName: name,
    name,
    origin: "llm_declared",
    projectId: "project-1",
    sessionId: "session-1",
    updatedAt: "2026-10-27T00:00:00.000Z",
  });
  const version = (artifactId: string, turnId: string, createdAt: string): ScientificArtifactVersion => ({
    artifactId,
    content: { hash: `${artifactId}-hash`, size: content.length },
    createdAt,
    executionRunIds: [],
    id: `${artifactId}-v1`,
    inputArtifactVersionIds: [],
    mediaType: "text/markdown",
    projectId: "project-1",
    sessionId: "session-1",
    turnId,
    version: 1,
  });
  const artifacts = [artifact("report-a", "report-a.md"), artifact("report-b", "report-b.md")];
  const versions = [
    version("report-a", "run-a", "2026-10-27T00:00:00.000Z"),
    version("report-b", "run-b", "2026-10-27T00:01:00.000Z"),
  ];
  const cl3: ScientificArtifact = {
    ...artifact("cl3", "predictions.npy"),
    kind: "dataset",
  };
  artifacts.push(cl3);
  versions.push({
    artifactId: "cl3",
    content: { hash: "cl3-hash", size: 32 },
    createdAt: "2026-10-27T00:00:05.000Z",
    executionRunIds: [],
    id: "cl3-v1",
    inputArtifactVersionIds: [],
    mediaType: "application/octet-stream",
    projectId: "project-1",
    sessionId: "session-1",
    sourcePath: "output/cl3/predictions.npy",
    turnId: "run-a",
    version: 1,
  });
  const saved: ArtifactReviewRun[] = [];
  const store = {
    appendArtifactReview: async (review: ArtifactReviewRun) => { saved.push(review); },
    getArtifact: (_sessionId: string, artifactId: string) => artifacts.find((entry) => entry.id === artifactId),
    getArtifactVersion: (_sessionId: string, versionId: string) => versions.find((entry) => entry.id === versionId),
    listArtifactReviews: async () => saved,
    listArtifacts: () => artifacts,
    listArtifactVersions: (_sessionId: string, artifactId: string) => versions.filter((entry) => entry.artifactId === artifactId),
  } as unknown as SessionStore;
  const cas = { read: async () => content, verify: async () => true } as unknown as CasStore;
  const runAPaths = { paths: ["output/cl3/predictions.npy", "report-a.md"], scope: "run" as const, source: "brief" as const };

  const result = await runReviewerCheckpoint({
    artifactVersionIds: ["report-a-v1", "report-b-v1"],
    cas,
    parentRunId: "run-b",
    reason: "Merged automatic audit",
    // run-b's resolver answers undefined: its Briefs cannot be used, and that must
    // not fall back to the batch-wide set.
    requiredDeliverables: runAPaths,
    requiredDeliverablesFor: (entry) => (entry.turnId === "run-a" ? runAPaths : undefined),
    sessionId: "session-1",
    store,
  });

  const runB = saved.find((review) => review.artifactLogicalName === "report-b.md")!;
  assert.equal(runB.completeness?.status, "unconfirmed", "a cancelled run's report must not be certified with another run's file");
  assert.notEqual(runB.completeness?.status, "complete");
  assert.doesNotMatch(reviewerCheckpointPromptContent(result.reviews), /^Status: PASSED$/mu);
});

test("an archived or old prefix cannot stand in for the declared path", async () => {
  const { evaluateDeliverableCompleteness } = await import("@sciencediscovery/provenance");
  const artifact: ScientificArtifact = {
    createdAt: "2026-10-27T00:00:00.000Z",
    createdInSessionId: "session-1",
    createdInSessionTitle: "Session 1",
    currentVersion: 1,
    id: "a",
    kind: "dataset",
    logicalName: "predictions.npy",
    name: "predictions.npy",
    origin: "llm_declared",
    projectId: "project-1",
    sessionId: "session-1",
    updatedAt: "2026-10-27T00:00:00.000Z",
  };
  for (const sourcePath of ["archive/2026-10-01/output/cl3/predictions.npy", "old/output/cl3/predictions.npy"]) {
    const version: ScientificArtifactVersion = {
      artifactId: "a",
      content: { hash: "h", size: 12 },
      createdAt: artifact.createdAt,
      executionRunIds: [],
      id: "a-v1",
      inputArtifactVersionIds: [],
      mediaType: "application/octet-stream",
      projectId: "project-1",
      sessionId: "session-1",
      sourcePath,
      version: 1,
    };
    const store = { listArtifacts: () => [artifact], listArtifactVersions: () => [version] };
    const verdict = evaluateDeliverableCompleteness(store, "session-1", { paths: ["output/cl3/predictions.npy"], source: "brief" });
    assert.equal(verdict.required[0]?.state, "missing", `${sourcePath} is an earlier attempt, not this deliverable`);
  }
});

test("a checkpoint with no reviews never reads as a pass", () => {
  const content = reviewerCheckpointPromptContent([]);
  assert.match(content, /Status: NO_ARTIFACTS/);
  assert.doesNotMatch(content, /Status: PASSED/);
});

test("a checkpoint with a blank reason is refused before it saves a review", async () => {
  const { cas, saved, store } = fixture();
  await assert.rejects(
    () => runReviewerCheckpoint({ cas, parentRunId: "run-1", reason: "   ", sessionId: "session-1", store }),
    /reason is required/u,
  );
  assert.deepEqual(saved, [], "an unexplained review must not be persisted");
});

/* ------------------------------------------------------------------------- *
 * Deep Computation branches, content validation, and the semantic cache.
 * ------------------------------------------------------------------------- */

function reportArtifact(id = "artifact-1", logicalName = "analysis.md"): ScientificArtifact {
  return {
    createdAt: "2026-08-03T00:00:00.000Z",
    createdInSessionId: "session-1",
    createdInSessionTitle: "Session 1",
    currentVersion: 1,
    id,
    kind: "markdown",
    logicalName,
    name: logicalName,
    origin: "llm_declared",
    projectId: "project-1",
    sessionId: "session-1",
    updatedAt: "2026-08-03T00:00:00.000Z",
  };
}

const completeProvenance = (contentHash: string) => async () => ({
  broken: false,
  chain: [],
  startNode: { contentHash, excerpt: "analysis.md", id: "artifact-1#v1", label: "Artifact" as const },
  truncated: false,
});

test("Deep computation records unreadable Evidence as insufficient and reuses the verdict", async () => {
  const { artifact, cas, casReadCount, saved, store, version } = fixture("The response rate was 42% [ev1].");
  version.references = [{ id: "evidence-1", kind: "evidence", label: "ev1" }];
  let executions = 0;
  let evidenceTraces = 0;
  const semanticReview = {
    citationSkillHash: "citation-v1",
    computationSkillHash: "computation-v1",
    execute: async () => {
      executions += 1;
      return JSON.stringify({ computation: { findings: [], status: "COMPLETED" } });
    },
    modelIdentity: "model-1",
  };
  const options = {
    artifactVersionIds: [version.id],
    cas,
    parentRunId: "run-1",
    reason: "Deep computation without readable Evidence",
    reviewLevel: "deep" as const,
    semanticReview,
    sessionId: "session-1",
    store,
    traceArtifactProvenance: completeProvenance(version.content.hash),
    traceEvidenceReference: async () => {
      evidenceTraces += 1;
      // The node exists and is source-linked, but carries no readable body.
      return { evidenceFound: true, sourceLinked: true };
    },
  };
  const first = await runReviewerCheckpoint(options);
  const review = first.reviews[0]!;
  assert.equal(executions, 0, "an unreadable source is not sent to the model");
  assert.equal(review.smartStatus, "inconclusive");
  assert.equal(review.smartDetail?.code, "SMART_COMPUTATION_INCONCLUSIVE");
  assert.deepEqual(review.smartFindings?.map((finding) => finding.code), ["COMPUTATION_EVIDENCE_INSUFFICIENT"]);
  assert.ok(evidenceTraces > 0);

  const second = await runReviewerCheckpoint({ ...options, parentRunId: "run-2" });
  assert.equal(second.reviews[0]?.reusedFromReviewId, review.id, "an evidence-limited verdict is reused");
  assert.equal(second.checkpoint.skippedArtifactVersionIds.includes(version.id), true);
  assert.equal(executions, 0);
  assert.equal(casReadCount(), 1, "reuse does not reread the locked content");
  assert.equal(saved.length, 2);
  assert.equal(artifact.id, "artifact-1");
});

test("Deep computation records an execution failure as inconclusive without inventing a finding", async () => {
  const { cas, store, version } = fixture("The response rate was 42% [ev1].");
  version.references = [{ id: "evidence-1", kind: "evidence", label: "ev1" }];
  let executions = 0;
  const result = await runReviewerCheckpoint({
    artifactVersionIds: [version.id],
    cas,
    parentRunId: "run-1",
    reason: "Deep computation execution failure",
    reviewLevel: "deep",
    semanticReview: {
      citationSkillHash: "citation-v1",
      computationSkillHash: "computation-v1",
      execute: async () => {
        executions += 1;
        throw new Error("model gateway closed the stream");
      },
      modelIdentity: "model-1",
    },
    sessionId: "session-1",
    store,
    traceArtifactProvenance: completeProvenance(version.content.hash),
    traceEvidenceReference: async () => ({ evidence: { content: "The response rate was 42%." }, evidenceFound: true, sourceLinked: true }),
  });
  assert.equal(executions, 1);
  assert.equal(result.reviews[0]?.smartStatus, "inconclusive");
  assert.equal(result.reviews[0]?.smartDetail?.code, "SMART_EXECUTION_FAILED");
  assert.match(result.reviews[0]?.smartDetail?.message ?? "", /could not complete/u);
  assert.deepEqual(result.reviews[0]?.smartFindings, [], "an operational failure is not an Artifact defect");
});

function artifactClaimFixture() {
  const { cas, saved, store, version } = fixture("Response rate was 42% [artifact1].");
  version.references = [{ id: "generated-data-1", kind: "artifact", label: "artifact1", version: 1 }];
  return { cas, saved, store, version };
}

test("Deep computation marks a missing E4 probe as inconclusive and reuses it", async () => {
  const { cas, store, version } = artifactClaimFixture();
  const options = {
    artifactVersionIds: [version.id],
    cas,
    parentRunId: "run-1",
    reason: "Deep computation without a gateway",
    reviewLevel: "deep" as const,
    semanticReview: {
      citationSkillHash: "citation-v1",
      computationSkillHash: "computation-v1",
      execute: async () => JSON.stringify({ computation: { findings: [], status: "COMPLETED" } }),
      modelIdentity: "model-1",
    },
    sessionId: "session-1",
    store,
  };
  const first = await runReviewerCheckpoint(options);
  assert.equal(first.reviews[0]?.smartStatus, "inconclusive");
  assert.equal(first.reviews[0]?.smartDetail?.code, "SMART_COMPUTATION_INCONCLUSIVE");
  assert.equal(first.reviews[0]?.sourceAssessments, undefined);

  const second = await runReviewerCheckpoint({ ...options, parentRunId: "run-2" });
  assert.equal(second.reviews[0]?.reusedFromReviewId, first.reviews[0]?.id);
});

test("Deep computation persists an unavailable E4 source as an inconclusive assessment", async () => {
  const { cas, store, version } = artifactClaimFixture();
  let probes = 0;
  const options = {
    artifactVersionIds: [version.id],
    cas,
    parentRunId: "run-1",
    reason: "Deep computation with an unavailable gateway",
    reviewLevel: "deep" as const,
    semanticReview: {
      citationSkillHash: "citation-v1",
      computationSkillHash: "computation-v1",
      execute: async () => { throw new Error("the model must not be asked"); },
      modelIdentity: "model-1",
      probeComputation: async () => {
        probes += 1;
        return { message: "The Artifact is readable but its ExecutionRun is missing.", status: "unavailable" as const };
      },
    },
    sessionId: "session-1",
    store,
  };
  const first = await runReviewerCheckpoint(options);
  const review = first.reviews[0]!;
  assert.equal(probes, 1);
  assert.equal(review.smartStatus, "inconclusive");
  assert.equal(review.sourceAssessments?.length, 1);
  assert.equal(review.sourceAssessments?.[0]?.assessment.assessment, "INCONCLUSIVE");
  assert.equal(review.sourceAssessments?.[0]?.assessment.locatorIds.length, 0);
  assert.match(review.sourceAssessments?.[0]?.assessment.rationale ?? "", /ExecutionRun is missing/u);

  const second = await runReviewerCheckpoint({ ...options, parentRunId: "run-2" });
  assert.equal(second.reviews[0]?.reusedFromReviewId, review.id);
  assert.equal(probes, 1, "the inconclusive source outcome is reused, not probed again");
});

test("Deep computation does not turn a thrown E4 probe into a pass", async () => {
  const { cas, saved, store, version } = artifactClaimFixture();
  await assert.rejects(
    runReviewerCheckpoint({
      artifactVersionIds: [version.id],
      cas,
      parentRunId: "run-1",
      reason: "Deep computation with a broken gateway",
      reviewLevel: "deep",
      semanticReview: {
        citationSkillHash: "citation-v1",
        computationSkillHash: "computation-v1",
        execute: async () => JSON.stringify({ computation: { findings: [], status: "COMPLETED" } }),
        modelIdentity: "model-1",
        probeComputation: async () => { throw new Error("gateway exploded"); },
      },
      sessionId: "session-1",
      store,
    }),
    /gateway exploded/u,
  );
  // The coordinator records the task as failed; no review is persisted that
  // could be mistaken for a completed computation check.
  assert.deepEqual(saved, []);
});

test("Reviewer checkpoint refuses a report whose locked content fails CAS verification", async () => {
  const { cas, saved, store, version } = fixture();
  (cas as unknown as { verify: () => Promise<boolean> }).verify = async () => false;
  await assert.rejects(
    runReviewerCheckpoint({
      artifactVersionIds: [version.id],
      cas,
      parentRunId: "run-1",
      reason: "Integrity check",
      sessionId: "session-1",
      store,
    }),
    /Locked Artifact content failed CAS verification/u,
  );
  assert.deepEqual(saved, []);
});

test("a batch keeps the reports it reviewed when a later report fails its content check", async () => {
  const firstArtifact = reportArtifact("artifact-1", "first.md");
  const secondArtifact = reportArtifact("artifact-2", "second.md");
  const firstContent = Buffer.from("The first report is complete.");
  const secondContent = Buffer.from("The second report is complete.");
  const version = (artifact: ScientificArtifact, id: string, content: Buffer, number: number): ScientificArtifactVersion => ({
    artifactId: artifact.id,
    content: { hash: `${artifact.id}-hash`, size: content.length },
    createdAt: `2026-08-0${number}T00:00:00.000Z`,
    executionRunIds: [],
    id,
    inputArtifactVersionIds: [],
    mediaType: "text/markdown",
    projectId: artifact.projectId,
    sessionId: artifact.sessionId,
    version: number,
  });
  const firstVersion = version(firstArtifact, "first-v1", firstContent, 1);
  const secondVersion = version(secondArtifact, "second-v1", secondContent, 2);
  const versions = [firstVersion, secondVersion];
  const saved: ArtifactReviewRun[] = [];
  const contents = new Map([[firstVersion.content.hash, firstContent], [secondVersion.content.hash, secondContent]]);
  const store = {
    appendArtifactReview: async (review: ArtifactReviewRun) => { saved.push(review); },
    getArtifact: (_sessionId: string, id: string) => [firstArtifact, secondArtifact].find((item) => item.id === id),
    getArtifactVersion: (_sessionId: string, id: string) => versions.find((item) => item.id === id),
    listArtifactReviews: async () => saved,
    listArtifacts: () => [firstArtifact, secondArtifact],
    listArtifactVersions: (_sessionId: string, artifactId: string) => versions.filter((item) => item.artifactId === artifactId),
  } as unknown as SessionStore;
  const cas = {
    read: async (hash: string) => contents.get(hash) ?? Buffer.alloc(0),
    // The second report was replaced after the batch was queued.
    verify: async (hash: string) => hash !== secondVersion.content.hash,
  } as unknown as CasStore;

  await assert.rejects(
    runReviewerCheckpoint({
      artifactVersionIds: [firstVersion.id, secondVersion.id],
      cas,
      parentRunId: "run-1",
      reason: "Two reports, one integrity failure",
      sessionId: "session-1",
      store,
    }),
    /Locked Artifact content failed CAS verification/u,
  );
  assert.equal(saved.length, 1, "the completed review of the first report is kept");
  assert.equal(saved[0]?.artifactVersionId, firstVersion.id);
  assert.equal(saved[0]?.status, "completed");
});

test("a semantic verdict is reused for new content-identical version of the same report", async () => {
  const { artifact, cas, casReadCount, saved, store, version } = fixture("The analysis was completed without any literature reference.");
  const secondContent = Buffer.from("The analysis was completed without any literature reference.");
  const secondVersion: ScientificArtifactVersion = {
    ...version,
    createdAt: "2026-08-04T00:00:00.000Z",
    id: "artifact-version-2",
    version: 2,
  };
  const firstVersion = version;
  const versions = [firstVersion, secondVersion];
  (store as unknown as { getArtifactVersion: (sessionId: string, id: string) => ScientificArtifactVersion | undefined }).getArtifactVersion =
    (_sessionId: string, id: string) => versions.find((item) => item.id === id);
  (store as unknown as { listArtifactVersions: () => ScientificArtifactVersion[] }).listArtifactVersions = () => versions;
  let executions = 0;
  const semanticReview = {
    citationSkillHash: "citation-v1",
    computationSkillHash: "computation-v1",
    execute: async () => {
      executions += 1;
      return JSON.stringify({});
    },
    modelIdentity: "model-1",
  };
  const first = await runReviewerCheckpoint({
    artifactVersionIds: [firstVersion.id],
    cas,
    parentRunId: "run-1",
    reason: "First version",
    reviewLevel: "deep",
    semanticReview,
    sessionId: "session-1",
    store,
  });
  // The second version has a new id but byte-identical content, so the model
  // verdict is reused rather than charged again.
  const second = await runReviewerCheckpoint({
    artifactVersionIds: [secondVersion.id],
    cas,
    parentRunId: "run-2",
    reason: "Same content, new version",
    reviewLevel: "deep",
    semanticReview,
    sessionId: "session-1",
    store,
  });
  assert.equal(executions, 0);
  assert.equal(casReadCount(), 2, "each version's own locked content is still verified");
  assert.equal(second.reviews[0]?.reusedFromReviewId, first.reviews[0]?.id);
  assert.equal(second.reviews[0]?.artifactVersionId, secondVersion.id);
  assert.equal(second.reviews[0]?.reviewLevel, "deep");
  assert.equal(saved.length, 2);
  assert.equal(artifact.id, "artifact-1");
});

test("the two persisted Reviewer events are written by name with their content", async (context) => {
  const directory = await mkdtemp(resolve(tmpdir(), "sciencediscovery-reviewer-events-"));
  context.after(() => rm(directory, { force: true, recursive: true }));
  reviewerLog.setLogDir(directory);
  const { cas, store, version } = artifactClaimFixture();
  const result = await runReviewerCheckpoint({
    artifactVersionIds: [version.id],
    cas,
    parentRunId: "run-1",
    reason: "Persisted events",
    reviewLevel: "deep",
    semanticReview: {
      citationSkillHash: "citation-v1",
      computationSkillHash: "computation-v1",
      execute: async () => JSON.stringify({ computation: { findings: [], status: "COMPLETED" } }),
      modelIdentity: "model-1",
      probeComputation: async () => ({ message: "No E4 source.", status: "unavailable" as const }),
    },
    sessionId: "session-1",
    store,
  });
  const review = result.reviews[0]!;
  const entries = (await readFile(resolve(directory, "reviewer-specialist.ndjson"), "utf8"))
    .trim().split("\n").map((line) => JSON.parse(line) as { details: Record<string, unknown>; event: string });
  const persisted = entries.find((entry) => entry.event === "review.persisted");
  const metrics = entries.find((entry) => entry.event === "review.quality_metrics");
  assert.ok(persisted, "review.persisted is written");
  assert.ok(metrics, "review.quality_metrics is written");
  // The log clips every string value into `{ text, truncated }`.
  const loggedText = (value: unknown) => (value as { text: string }).text;
  assert.equal(loggedText(persisted.details.decision), review.decision);
  assert.equal(loggedText(persisted.details.smartStatus), "inconclusive");
  assert.deepEqual(
    (persisted.details.findingCodes as Array<{ text: string }>).map((entry) => entry.text),
    review.findings.map((finding) => finding.code),
  );
  assert.equal(metrics.details.deepReviewCount, 1);
  assert.equal(metrics.details.inconclusiveAssessmentCount, 1);
  assert.equal(metrics.details.locatorCoverage, 0);
  assert.ok(entries.indexOf(persisted) < entries.indexOf(metrics), "persisted is written before its metrics");
});

test("Deep Citation records an unauthorized connector as an inconclusive source, not a defect", async () => {
  const { cas, store, version } = fixture([
    "The first claim uses [1].",
    "[1] Alpha et al. (2020). PMID: 11111111",
  ].join("\n"));
  const reason = "401 Unauthorized from connector scopus";
  let modelCalls = 0;
  const result = await runReviewerCheckpoint({
    artifactVersionIds: [version.id],
    cas,
    parentRunId: "run-1",
    reason: "Citation connector authorization failure",
    reviewLevel: "deep",
    semanticReview: {
      citationSkillHash: "citation-v1",
      computationSkillHash: "computation-v1",
      execute: async () => { modelCalls += 1; return JSON.stringify({}); },
      modelIdentity: "model-1",
      probeCitation: async () => ({ message: reason, status: "unavailable" as const }),
    },
    sessionId: "session-1",
    store,
  });
  const review = result.reviews[0]!;
  assert.equal(modelCalls, 0, "an unavailable source is not sent to the model");
  assert.deepEqual(review.smartFindings, [], "a connector refusal is operational context, not an Artifact defect");
  assert.equal(review.citationTasks?.length, 1);
  assert.equal(review.citationTasks?.[0]?.status, "inconclusive");
  assert.equal(review.citationTasks?.[0]?.message, reason);
  assert.equal(review.sourceAssessments?.[0]?.assessment.assessment, "INCONCLUSIVE");
  assert.equal(review.sourceAssessments?.[0]?.assessment.rationale, reason);
  assert.equal(review.smartStatus, "inconclusive");
  assert.equal(review.smartDetail?.code, "SMART_CITATION_INCONCLUSIVE");
  // The card renders the per-claim INCONCLUSIVE verdict from this record; the
  // connector's own wording stays here as the diagnostic reason.
  assert.equal(reviewerCheckpointPromptContent([review]).includes("Reviewer Specialist feedback"), true);
});

test("Deep Citation starts one task per reference with no hidden total cap", async () => {
  // Product decision recorded here: the reviewer is bounded per attempt, not by
  // a total reference budget — every identifiable bibliography entry gets one
  // task, so a long reference list is neither silently truncated nor charged a
  // model call when its sources are unavailable.
  const count = 13;
  const lines = Array.from({ length: count }, (_value, index) =>
    `Claim ${index + 1} uses [${index + 1}].\n[${index + 1}] Author${index + 1} et al. (2020). PMID: ${10_000_000 + index}`);
  const { cas, store, version } = fixture(lines.join("\n"));
  const result = await runReviewerCheckpoint({
    artifactVersionIds: [version.id],
    cas,
    parentRunId: "run-1",
    reason: "Long reference list",
    reviewLevel: "deep",
    semanticReview: {
      citationSkillHash: "citation-v1",
      computationSkillHash: "computation-v1",
      execute: async () => JSON.stringify({}),
      modelIdentity: "model-1",
      probeCitation: async () => ({ message: "The connector is offline.", status: "unavailable" as const }),
    },
    sessionId: "session-1",
    store,
  });
  const tasks = result.reviews[0]?.citationTasks ?? [];
  assert.equal(tasks.length, count, "every identifiable reference is queued");
  assert.equal(new Set(tasks.map((task) => task.key)).size, count);
  assert.ok(tasks.every((task) => task.status === "inconclusive" && task.attempts === 1));
  assert.deepEqual(result.reviews[0]?.smartFindings, []);
});

test("declared .json is a report candidate while undeclared dataset JSON stays excluded", () => {
  const base = {
    id: "artifact-json", kind: "json", logicalName: "metrics.json", name: "metrics.json",
  } as ScientificArtifact;
  const version = {
    id: "version-json", mediaType: "application/json", sourcePath: "metrics.json",
  } as ScientificArtifactVersion;
  assert.equal(isReviewerReportCandidate({ ...base, origin: "llm_declared" }, version), true);
  for (const origin of ["user_upload", "mcp_download", "server_generated", "legacy_auto"] as const) {
    assert.equal(isReviewerReportCandidate({ ...base, origin }, version), false,
      `undeclared ${origin} JSON is not a report candidate`);
  }
});

test("Deep Citation excludes local evidence from batches and probes only missing keys individually", async () => {
  const { cas, store, version } = fixture([
    "Three references [1], [2], [3].",
    "[1] Alpha (2020). PMID: 11111111",
    "[2] Beta (2021). PMID: 22222222",
    "[3] Gamma (2022). PMID: 33333333",
  ].join("\n"));
  const batches: string[][] = [];
  const singles: string[] = [];
  const reviewed: string[] = [];
  const hit = (sourceId: string) => ({ content: `Verified metadata for ${sourceId}.`, sourceId, status: "available" as const });
  await runReviewerCheckpoint({
    artifactVersionIds: [version.id],
    cas,
    parentRunId: "run-1",
    reason: "Batch citation review",
    reviewLevel: "deep",
    semanticReview: {
      citationSkillHash: "citation-v1",
      computationSkillHash: "computation-v1",
      modelIdentity: "model-1",
      probeLocalCitation: async ({ citation }) => citation?.key === "pmid:11111111" ? hit(citation.key) : undefined,
      probeCitationBatch: async (requests) => {
        batches.push(requests.map(({ citation }) => citation!.key));
        return new Map([["pmid:33333333", hit("pmid:33333333")]]);
      },
      probeCitation: async ({ citation }) => {
        singles.push(citation!.key);
        return hit(citation!.key);
      },
      execute: async ({ citation }) => {
        if (citation) reviewed.push(citation.key);
        return JSON.stringify({ citation: { findings: [], status: "INCONCLUSIVE" } });
      },
    },
    sessionId: "session-1",
    store,
  });
  assert.deepEqual(batches, [["pmid:22222222", "pmid:33333333"]]);
  assert.deepEqual(singles, ["pmid:22222222"]);
  assert.deepEqual(reviewed, ["pmid:11111111", "pmid:22222222", "pmid:33333333"]);
});

test("Deep Citation falls back after a batch failure but stops on rate limits", async () => {
  for (const rateLimited of [false, true]) {
    const { cas, store, version } = fixture([
      "Two references [1] and [2].",
      "[1] Alpha (2020). PMID: 11111111",
      "[2] Beta (2021). PMID: 22222222",
    ].join("\n"));
    let batches = 0;
    let singles = 0;
    const result = await runReviewerCheckpoint({
      artifactVersionIds: [version.id],
      cas,
      parentRunId: "run-1",
      reason: "Batch source failure",
      reviewLevel: "deep",
      semanticReview: {
        citationSkillHash: "citation-v1",
        computationSkillHash: "computation-v1",
        modelIdentity: "model-1",
        probeCitationBatch: async () => {
          batches++;
          throw new Error(rateLimited ? "HTTP 429" : "Unsupported combined query");
        },
        probeCitation: async () => {
          singles++;
          return { status: "unavailable", message: "No matching metadata." };
        },
        execute: async () => assert.fail("No source record is available"),
      },
      sessionId: "session-1",
      store,
    });
    assert.equal(batches, 1);
    assert.equal(singles, rateLimited ? 0 : 2);
    assert.deepEqual(result.reviews[0]?.citationTasks?.map((task) => task.attempts), rateLimited ? [1, 0] : [1, 1]);
  }
});

test("Deep Citation keeps local evidence before and after a speculative batch returns HTTP 429", async () => {
  const ids = Array.from({ length: 9 }, (_, index) => String(index + 1).repeat(8));
  const { cas, store, version } = fixture([
    "References " + ids.map((_, i) => `[${i + 1}]`).join(", ") + ".",
    ...ids.map((id, i) => `[${i + 1}] Paper ${i + 1} (2020). PMID: ${id}`),
  ].join("\n"));
  const localKeys = ["pmid:11111111", "pmid:33333333", "pmid:99999999"];
  const reviewed: string[] = [];
  const batches: string[][] = [];
  let singles = 0;
  const result = await runReviewerCheckpoint({
    artifactVersionIds: [version.id],
    cas, store, sessionId: "session-1", parentRunId: "run-1",
    reason: "Local evidence during provider cooldown",
    reviewLevel: "deep",
    semanticReview: {
      citationSkillHash: "citation-v1",
      computationSkillHash: "computation-v1",
      modelIdentity: "model-1",
      probeLocalCitation: async ({ citation }) => citation && localKeys.includes(citation.key)
        ? { status: "available", sourceId: citation.key, content: `Local metadata for ${citation.key}` }
        : undefined,
      probeCitationBatch: async requests => {
        batches.push(requests.map(request => {
          assert.ok(request.citation);
          return request.citation.key;
        }));
        throw new Error("HTTP 429");
      },
      probeCitation: async () => {
        singles++;
        return { status: "unavailable" };
      },
      execute: async ({ citation, prompt }) => {
        if (!citation) return JSON.stringify({ computation: { findings: [], status: "COMPLETED" } });
        reviewed.push(citation.key);
        assert.ok(prompt.includes(`Local metadata for ${citation.key}`));
        const locatorId = prompt.match(/locator:[a-f0-9]+/u)?.[0];
        assert.ok(locatorId);
        return JSON.stringify({ citation: {
          status: "COMPLETED", assessment: "SUPPORTED", findings: [],
          locatorIds: [locatorId], rationale: "Local metadata confirms this reference.",
        } });
      },
    },
  });
  assert.deepEqual(reviewed, localKeys);
  assert.equal(singles, 0);
  assert.deepEqual(batches, [ids.slice(0, 8).map(id => `pmid:${id}`).filter(key => !localKeys.includes(key))]);
  const tasks = result.reviews[0]?.citationTasks ?? [];
  assert.equal(tasks.length, ids.length);
  assert.deepEqual(tasks.filter(t => t.status === "completed").map(t => t.key), localKeys);
  assert.deepEqual(tasks.filter(t => t.status === "inconclusive").map(t => t.attempts), [1, 0, 0, 0, 0, 0]);
});
