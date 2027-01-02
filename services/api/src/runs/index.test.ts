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
import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";


import type { PermissionRequest, ReviewFeedback, RunStreamEvent, ScientificArtifact, ScientificArtifactVersion, SessionRun } from "@sciencediscovery/schema";
import { DEFAULT_WEB_SETTINGS, lookupModelCatalog } from "@sciencediscovery/schema";

import { installApiTestModelCatalog } from "../model-catalog.fixture.js";
import { SessionStore } from "../store.js";
import {
  appendToolProgress,
  artifactDeclarationBindingOptions,
  publishResolvedPermissions,
  publishRunEvent,
  buildCompletedToolTrace,
  buildSubagentToolStep,
  canUseJiuwenSwarmApproval,
  cloneRunEventDetails,
  computeSettingsSnapshot,
  firstUserAuthoredMessage,
  formatReviewFeedbackContext,
  productWebSearchReady,
  queuedRunMessage,
  reportUiLocale,
  resolveRunModelFacts,
  resolveSpecialistCapabilities,
  hasConversation,
  resolveArtifactCitations,
  skillAuthoringCommandPrompt,
  modelUsageRunEvent,
  splitArtifactVersionSuffix,
  webSearchReadyForRun,
} from "./index.js";

test("JiuwenSwarm shell approval does not cover the nested PTC connector", () => {
  assert.equal(canUseJiuwenSwarmApproval("code", "workspace-code"), true);
  assert.equal(canUseJiuwenSwarmApproval("connector", "ptc:0123456789abcdef01234567"), false);
  assert.equal(canUseJiuwenSwarmApproval("connector", "arxiv:get_paper"), true);
});

test("uiLocale accepts the two interface locales and rejects anything else", () => {
  assert.equal(reportUiLocale(undefined), undefined);
  assert.equal(reportUiLocale("zh-CN"), "zh-CN");
  assert.equal(reportUiLocale("en"), "en");
  assert.throws(() => reportUiLocale("fr"), /uiLocale must be "zh-CN" or "en"/);
});

const feedbackFinding = (code: string, severity: "critical" | "warning"): ReviewFeedback["findings"][number] => ({
  code,
  evidenceRefs: [],
  message: `Message ${code}`,
  severity,
});

const feedbackRecord = (findings: ReviewFeedback["findings"], summary: ReviewFeedback["summary"]): ReviewFeedback => ({
  artifactVersionIds: ["version-1"],
  createdAt: "2026-12-25T00:00:00.000Z",
  feedbackFingerprint: "fingerprint",
  findings,
  id: "feedback-1",
  policy: "record",
  reviewIds: ["review-1"],
  sessionId: "session-1",
  status: "ready",
  summary,
  taskId: "task-1",
});

test("rendered review feedback shows at most 12 findings critical-first and reports omitted counts", () => {
  const findings = [
    ...Array.from({ length: 12 }, (_, index) => feedbackFinding(`W-${index}`, "warning")),
    feedbackFinding("C-13", "critical"),
    ...Array.from({ length: 8 }, (_, index) => feedbackFinding(`W-LATE-${index}`, "warning")),
  ];
  const context = formatReviewFeedbackContext([
    feedbackRecord(findings, { critical: 1, inconclusive: 2, warning: 20 }),
  ]);
  assert.match(context, /^Audit task-1: 1 critical, 20 warning, 2 inconclusive review\(s\)\.$/mu);
  assert.match(context, /^- \[critical\/C-13\] Message C-13$/mu, "critical finding reaches the prompt");
  const detailLines = context.split("\n").filter((line) => line.startsWith("- ["));
  assert.equal(detailLines.length, 12, "rendered detail list stays capped");
  assert.equal(detailLines.filter((line) => line.startsWith("- [critical/")).length, 1);
  assert.equal(detailLines.filter((line) => line.startsWith("- [warning/")).length, 11);
  assert.ok(context.includes("Showing 12 of 21 findings; omitted: 0 critical, 9 warning."));
});

test("legacy pre-capped review feedback still discloses the omitted critical", () => {
  const findings = Array.from({ length: 12 }, (_, index) => feedbackFinding(`W-${index}`, "warning"));
  const context = formatReviewFeedbackContext([
    feedbackRecord(findings, { critical: 1, inconclusive: 0, warning: 20 }),
  ]);
  assert.match(context, /^Audit task-1: 1 critical, 20 warning, 0 inconclusive review\(s\)\.$/mu);
  assert.equal(context.split("\n").filter((line) => line.startsWith("- [critical/")).length, 0);
  assert.ok(context.includes("Showing 12 of 21 findings; omitted: 1 critical, 8 warning."));
});

test("rendered review feedback lists every finding without an omission line within the budget", () => {
  const context = formatReviewFeedbackContext([
    feedbackRecord([feedbackFinding("C-1", "critical"), feedbackFinding("W-1", "warning")], { critical: 1, inconclusive: 0, warning: 1 }),
  ]);
  assert.ok(context.includes("- [critical/C-1] Message C-1"));
  assert.ok(context.includes("- [warning/W-1] Message W-1"));
  assert.equal(context.includes("Showing "), false, "no omission notice when nothing was omitted");
});

test("a queued run keeps its interface locale when scheduled", () => {
  const next = {
    id: "run-locale", sessionId: "session-locale", prompt: "Write the report",
    annotationIds: [], references: [], status: "queued", uiLocale: "zh-CN",
  } as unknown as SessionRun;
  assert.equal(queuedRunMessage(next).uiLocale, "zh-CN");
  const withoutLocale = { ...next, uiLocale: undefined } as unknown as SessionRun;
  assert.equal(queuedRunMessage(withoutLocale).uiLocale, undefined);
});

test("a later run backfills the first real user goal, not a wake notice", () => {
  const first = { id: "first", role: "user", kind: "message", content: "Research the initial question", createdAt: "2026-07-01T00:00:00Z" } as const;
  const wake = { id: "wake", role: "user", kind: "wake_notice", content: "", createdAt: "2026-07-01T00:01:00Z" } as const;
  const later = { id: "later", role: "user", kind: "message", content: "Write a report", createdAt: "2026-07-01T00:02:00Z" } as const;
  assert.equal(firstUserAuthoredMessage([wake, first], later)?.id, "first");
  assert.equal(firstUserAuthoredMessage([], wake), undefined);
  assert.equal(firstUserAuthoredMessage([wake], later)?.id, "later");
});

test("a reported model usage carries the turn context budget onto the persisted event", () => {
  const usage = { inputTokens: 42_000, outputTokens: 120, totalTokens: 42_120, cacheReadTokens: null, cacheWriteTokens: null };
  const contextBudget = {
    actualInputTokens: 42_000,
    deviationRatio: 42_000 / 30_000,
    deviationTokens: 12_000,
    estimatedInputTokens: 30_000,
    maxInputTokens: 65_536,
    modelContextTokens: 81_920,
    outputReserveTokens: 16_384,
    windowTokens: 65_536,
    sources: { modelContextTokens: "model-config" as const, outputReserveTokens: "default" as const, windowTokens: "env" as const },
  };
  const reported = {
    type: "model_usage" as const,
    usageReported: true,
    usage,
    contextBudget,
  };
  assert.deepEqual(modelUsageRunEvent(reported, 2), {
    type: "model.usage",
    turn: 2,
    usage,
    contextBudget,
  });
  assert.equal(modelUsageRunEvent({ ...reported, usageReported: false }, 2), undefined);
  const withoutBudget = modelUsageRunEvent({ type: "model_usage", usageReported: true, usage }, 3);
  assert.equal(withoutBudget?.type, "model.usage");
  assert.equal(withoutBudget !== undefined && "contextBudget" in withoutBudget, false);
});

// Regression for the artifact-chip failure: some models collapse the
// artifact_id and version into one string ("uuid#v1") inside
// cites_artifact_aliases. The splitter must recover the bare UUID (so the
// sidecar's composite-key MATCH on a bare artifact_id hits the node) and the
// encoded version (so the cite pins the exact version, not the latest).
test("splitArtifactVersionSuffix strips a #vN suffix into bare id + version", () => {
  assert.deepEqual(
    splitArtifactVersionSuffix("67c0ce25-f5c1-474c-bda3-2dd73865a29a#v1"),
    { id: "67c0ce25-f5c1-474c-bda3-2dd73865a29a", version: 1 },
  );
  assert.deepEqual(
    splitArtifactVersionSuffix("ed2265a4-9638-4b51-a95e-13bf5c1770ac#v2"),
    { id: "ed2265a4-9638-4b51-a95e-13bf5c1770ac", version: 2 },
  );
  assert.deepEqual(
    splitArtifactVersionSuffix("ABC#V12"),
    { id: "ABC", version: 12 },
    "the suffix is case-insensitive and supports multi-digit versions",
  );
});

test("a bare id with no suffix returns version undefined", () => {
  assert.deepEqual(
    splitArtifactVersionSuffix("67c0ce25-f5c1-474c-bda3-2dd73865a29a"),
    { id: "67c0ce25-f5c1-474c-bda3-2dd73865a29a", version: undefined },
  );
  assert.deepEqual(splitArtifactVersionSuffix("plain"), { id: "plain", version: undefined });
});

test("a malformed #v suffix is left whole rather than mis-parsed", () => {
  // Non-numeric version after #v: the whole string stays the id, version
  // undefined — the caller then falls back to the store's latest version.
  assert.deepEqual(
    splitArtifactVersionSuffix("abc#vxyz"),
    { id: "abc#vxyz", version: undefined },
  );
  // An empty version after #v likewise falls through unchanged.
  assert.deepEqual(splitArtifactVersionSuffix("abc#v"), { id: "abc#v", version: undefined });
});

test("an id that merely contains #v mid-string is not split", () => {
  // Only a trailing #vN is stripped; an embedded #v stays part of the id.
  assert.deepEqual(
    splitArtifactVersionSuffix("name#v1/segment"),
    { id: "name#v1/segment", version: undefined },
  );
});

// #1660: `declare_artifact` advertises `force_new_version` for a single path as
// well as for an explicit revision, but the run binding forwarded it only when
// an artifact_id was present. A path-only declaration could therefore never
// override the store's unchanged-bytes no-op, which made the documented opt-out
// a silent no-op itself.
test("a path-only declaration forwards force_new_version to the recorder", () => {
  assert.deepEqual(
    artifactDeclarationBindingOptions({ forceNewVersion: true }, "run-1"),
    { forceNewVersion: true },
    "the path-only opt-out reaches the recorder without an artifact id",
  );
  // Without the flag nothing changes: the no-op stays the default.
  assert.deepEqual(artifactDeclarationBindingOptions({}, "run-1"), {});
  // An explicit revision keeps its identity, publication id and CAS base.
  assert.deepEqual(
    artifactDeclarationBindingOptions(
      { artifactId: "artifact-1", baseVersionId: "version-1", forceNewVersion: true, toolCallId: "call-1" },
      "run-1",
    ),
    {
      artifactId: "artifact-1",
      baseVersionId: "version-1",
      forceNewVersion: true,
      publicationId: "run-1:call-1",
    },
  );
  // A path-only declaration never gets a publication id (nothing to dedupe).
  assert.deepEqual(
    artifactDeclarationBindingOptions({ toolCallId: "call-1", forceNewArtifact: true }, "run-1"),
    { forceNewArtifact: true },
  );
});

function artifactFixture(overrides: Partial<ScientificArtifact> = {}): ScientificArtifact {
  return {
    createdAt: "2026-12-01T00:00:00Z",
    createdInSessionId: "sess-owner",
    createdInSessionTitle: "Owner",
    currentVersion: 4,
    id: "art-cross",
    kind: "figure",
    logicalName: "figure.svg",
    name: "figure.svg",
    origin: "llm_declared",
    projectId: "proj-1",
    sessionId: "sess-owner",
    updatedAt: "2026-12-02T00:00:00Z",
    ...overrides,
  };
}

function versionFixture(version: number, overrides: Partial<ScientificArtifactVersion> = {}): ScientificArtifactVersion {
  return {
    artifactId: "art-cross",
    content: { hash: `hash-${version}`, size: 10 },
    createdAt: `2026-12-0${version}T00:00:00Z`,
    executionRunIds: [`exec-${version}`],
    id: `version-${version}`,
    inputArtifactVersionIds: [],
    mediaType: "image/svg+xml",
    projectId: "proj-1",
    sessionId: version === 1 ? "sess-owner" : "sess-owner",
    sourcePath: `figures/figure-v${version}.svg`,
    turnId: `turn-${version}`,
    version,
    ...overrides,
  };
}

function citationStore(artifacts: ScientificArtifact[], versions: ScientificArtifactVersion[]) {
  return {
    getProjectArtifact: (projectId: string, artifactId: string) =>
      artifacts.find((candidate) => candidate.projectId === projectId && candidate.id === artifactId),
    listProjectArtifactVersions: (projectId: string, artifactId: string) =>
      versions.filter((candidate) => candidate.projectId === projectId && candidate.artifactId === artifactId),
  };
}

test("resolveArtifactCitations pins a cross-Session cite to the latest version and carries its catalog record", () => {
  const artifact = artifactFixture();
  const versions = [versionFixture(1), versionFixture(4, {
    content: { hash: "hash-4", size: 20 },
    sessionId: "sess-owner",
  })];
  const resolved = resolveArtifactCitations(citationStore([artifact], versions), "proj-1", {
    artifact1: "art-cross",
  });
  assert.ok(!("error" in resolved));
  assert.deepEqual(resolved.aliases, { artifact1: "art-cross" });
  assert.deepEqual(resolved.versions, { artifact1: 4 });
  // The record travels with the claim so the sidecar can rebuild a missing
  // Artifact node; the owning Session (not the declaring one) rides along.
  assert.deepEqual(resolved.metadata.artifact1, {
    artifactId: "art-cross",
    version: 4,
    sessionId: "sess-owner",
    projectId: "proj-1",
    path: "figures/figure-v4.svg",
    logicalName: "figure.svg",
    mediaType: "image/svg+xml",
    contentHash: "hash-4",
    turnId: "turn-4",
    executionRunId: "exec-4",
  });
});

test("resolveArtifactCitations honors an explicit #vN and falls back to the artifact name for a missing sourcePath", () => {
  const artifact = artifactFixture();
  const versions = [versionFixture(1, { sourcePath: undefined }), versionFixture(4)];
  const resolved = resolveArtifactCitations(citationStore([artifact], versions), "proj-1", {
    artifact1: "art-cross#v1",
  });
  assert.ok(!("error" in resolved));
  assert.deepEqual(resolved.versions, { artifact1: 1 });
  assert.equal(resolved.metadata.artifact1!.path, "figure.svg");
});

test("resolveArtifactCitations treats an omitted artifact alias map as empty", () => {
  const resolved = resolveArtifactCitations(citationStore([], []), "proj-1", undefined);
  assert.ok(!("error" in resolved));
  assert.deepEqual(resolved, { aliases: {}, metadata: {}, versions: {} });
});

test("resolveArtifactCitations reports a catalog miss as artifact_version_not_found before the sidecar runs", () => {
  const resolved = resolveArtifactCitations(citationStore([], []), "proj-1", {
    artifact1: "art-absent",
  });
  assert.ok("error" in resolved);
  assert.equal(resolved.error.code, "artifact_version_not_found");
  assert.match(resolved.error.message, /not in this Project/);
});

test("resolveArtifactCitations falls back an out-of-range #v suffix to the latest version", () => {
  // The observed Swarm case cites an undeclared artifact as `#v6`. Creating the
  // artifact with one version would not produce the version-specific error:
  // an out-of-range suffix deliberately falls back to the latest version.
  const resolved = resolveArtifactCitations(citationStore([artifactFixture()], [versionFixture(1)]), "proj-1", {
    artifact1: "art-cross#v6",
  });
  assert.ok(!("error" in resolved));
  assert.deepEqual(resolved.versions, { artifact1: 1 });
});

test("resolveArtifactCitations names a missing version only when the catalog has a gap", () => {
  const resolved = resolveArtifactCitations(citationStore([artifactFixture()], [versionFixture(1), versionFixture(3)]), "proj-1", {
    artifact1: "art-cross#v2",
  });
  assert.ok("error" in resolved);
  assert.equal(resolved.error.code, "artifact_version_not_found");
  assert.match(resolved.error.message, /art-cross has no version 2/);
});

test("resolveArtifactCitations refuses a deleted artifact", () => {
  const artifact = artifactFixture({ deletedAt: "2026-12-06T00:00:00Z" });
  const resolved = resolveArtifactCitations(citationStore([artifact], [versionFixture(1)]), "proj-1", {
    artifact1: "art-cross",
  });
  assert.ok("error" in resolved);
  assert.equal(resolved.error.code, "artifact_version_not_found");
});

test("Skill authoring slash commands expand into guarded Agent workflows", () => {
  const creator = skillAuthoringCommandPrompt("/skill-creator Build a reusable evidence checker");
  assert.match(creator ?? "", /skill-creator Skill as the authoritative/);
  assert.match(creator ?? "", /Build a reusable evidence checker/);
  assert.match(creator ?? "", /call create_skill exactly once/i);

  const distill = skillAuthoringCommandPrompt("/distill-session keep the validation steps");
  assert.match(distill ?? "", /complete prior Session conversation and execution history/);
  assert.match(distill ?? "", /keep the validation steps/);
  assert.equal(skillAuthoringCommandPrompt("ordinary message"), undefined);

  // #1262: an empty Session has nothing to distil. The unguarded wording sent the
  // model looking for a conversation that was never there — 28 `run_shell` calls,
  // 32 turns, ~89k tokens, no draft — so the prompt has to stop it instead.
  const empty = skillAuthoringCommandPrompt("/distill-session 把这次会话里可复用的做法总结成一个技能", { hasHistory: false });
  assert.ok(empty);
  assert.match(empty, /no prior conversation to distil/u, "it says there is nothing to distil");
  assert.match(empty, /Do not call create_skill yet/u, "it does not author a generic Skill");
  assert.match(empty, /do not run shell commands/u, "it forbids looking for the conversation");
  assert.match(empty, /application data directory/u, "it names the directory the run wandered into");
  assert.match(empty, /把这次会话里可复用的做法总结成一个技能/u, "the user's own direction is kept");
  assert.equal(/Infer the reusable workflow from the complete prior Session/u.test(empty), false,
    "the inference instruction that caused the search must be absent");

  // A caller that does not know keeps the old behaviour rather than refusing
  // every distill, and a Session with history still gets the authoring prompt.
  assert.equal(/Infer the reusable workflow/u.test(skillAuthoringCommandPrompt("/distill-session") ?? ""), true);
  const withHistory = skillAuthoringCommandPrompt("/distill-session", { hasHistory: true });
  assert.ok(withHistory);
  assert.match(withHistory, /Infer the reusable workflow from the complete prior Session conversation/u);
  assert.equal(/no prior conversation/u.test(withHistory), false);

  // A notice-only Session has no conversation either. Runtime wake and review
  // notices are stored with a user or assistant role and a `kind`, so a plain
  // role test said "has history" for a Session that had only ever been woken.
  assert.equal(hasConversation([]), false);
  assert.equal(hasConversation([
    { content: "wake", createdAt: "2026-11-20T00:00:00Z", id: "n1", kind: "wake_notice", role: "user" },
  ]), false, "a wake notice is not a conversation");
  assert.equal(hasConversation([
    { content: "notice", createdAt: "2026-11-20T00:00:00Z", id: "n2", kind: "review_notice", role: "assistant" },
  ]), false, "a review notice is not a conversation");
  assert.equal(hasConversation([
    { content: "config", createdAt: "2026-11-20T00:00:00Z", id: "n3", kind: "configuration_notice", role: "user" },
  ]), false, "a configuration notice is not a conversation");
  assert.equal(hasConversation([
    { content: "checkpoint", createdAt: "2026-11-20T00:00:00Z", id: "n4", kind: "reviewer_checkpoint", role: "assistant" },
  ]), false, "a reviewer checkpoint is not a conversation");
  assert.equal(hasConversation([
    { content: "timeout", createdAt: "2026-11-20T00:00:00Z", id: "n5", kind: "timeout_notice", role: "assistant" },
  ]), false, "a timeout notice is not a conversation");
  assert.equal(hasConversation([
    { content: "hi", createdAt: "2026-11-20T00:00:00Z", id: "m1", role: "user" },
  ]), true);
  assert.equal(hasConversation([
    { content: "hi", createdAt: "2026-11-20T00:00:00Z", id: "m2", kind: "message", role: "assistant" },
  ]), true);

  // The sibling command is untouched by the distill guard.
  const creatorEmpty = skillAuthoringCommandPrompt("/skill-creator", { hasHistory: false });
  assert.ok(creatorEmpty);
  assert.match(creatorEmpty, /Ask one concise question for the workflow goal/u);
});

test("run event details clone falls back to JSON-safe values", () => {
  const details = { id: "tool-1", nested: { ok: true }, callback: () => "not cloneable" };
  assert.deepEqual(cloneRunEventDetails(details), {
    id: "tool-1",
    nested: { ok: true },
  });
});

test("run event details clone omits values that cannot be safely serialized", () => {
  const details = { callback: () => "not cloneable", value: 1n };
  assert.equal(cloneRunEventDetails(details), undefined);
});

test("completed tool traces retain cloneable details through the assembly path", () => {
  const trace = buildCompletedToolTrace({
    isError: false,
    result: {
      content: [{ type: "text", text: "ok" }],
      details: { attempt: 1, nested: { status: "ok" } },
    },
    toolCallId: "call-1",
    toolName: "run_shell",
    type: "tool_execution_end",
  });

  assert.deepEqual(trace, {
    details: { attempt: 1, nested: { status: "ok" } },
    id: "call-1",
    name: "run_shell",
    outputChars: 2,
    preview: "ok",
    outputStream: "tool-call-1",
    status: "completed",
  });
});

test("subagent tool steps retain cloneable details through the assembly path", () => {
  const step = buildSubagentToolStep({
    isError: true,
    result: {
      content: [{ type: "text", text: "failed" }],
      details: { error: { code: "TOOL_EXECUTION_FAILED" }, retryable: false },
    },
    toolCallId: "call-2",
    toolName: "mcp__papers__search",
    type: "tool_execution_end",
  }, {
    content: "papers query",
    createdAt: "2026-09-10T01:02:03.000Z",
    id: "call-2",
    input: "query: papers",
    kind: "tool",
    status: "running",
    toolCallId: "call-2",
    toolName: "mcp__papers__search",
  });

  assert.deepEqual(step, {
    content: "failed",
    createdAt: "2026-09-10T01:02:03.000Z",
    details: { error: { code: "TOOL_EXECUTION_FAILED" }, retryable: false },
    id: "call-2",
    input: "query: papers",
    kind: "tool",
    status: "failed",
    toolCallId: "call-2",
    toolName: "mcp__papers__search",
  });
});

test("a command that exited non-zero is a failed step in both transcripts", () => {
  type Ended = Parameters<typeof buildSubagentToolStep>[0];
  // #2058: the model receives a non-zero exit as a result rather than a tool
  // error, so `isError` alone would record the failed command as completed.
  const failedCommand: Ended = { isError: false, toolCallId: "shell-1", toolName: "run_shell", type: "tool_execution_end",
    result: { content: [{ type: "text", text: '{"outcome":"command-failed","exitCode":1}' }],
      details: { exitCode: 1, outcome: "command-failed", state: "completed" } } };
  assert.equal(buildCompletedToolTrace(failedCommand).status, "failed");
  assert.equal(buildSubagentToolStep(failedCommand).status, "failed");
  // The lifecycle state is kept as the Runner reported it.
  assert.deepEqual(buildSubagentToolStep(failedCommand).details, { exitCode: 1, outcome: "command-failed", state: "completed" });

  const succeeded: Ended = { ...failedCommand, result: { content: [{ type: "text", text: "ok" }],
    details: { exitCode: 0, outcome: "succeeded", state: "completed" } } };
  assert.equal(buildCompletedToolTrace(succeeded).status, "completed");
  assert.equal(buildSubagentToolStep(succeeded).status, "completed");
  // A result that carries no verdict keeps following the error flag.
  const unmarked: Ended = { ...failedCommand, result: { content: [{ type: "text", text: "ok" }] } };
  assert.equal(buildSubagentToolStep(unmarked).status, "completed");
  assert.equal(buildSubagentToolStep({ ...unmarked, isError: true }).status, "failed");
});

test("tool trace assembly omits details that cannot be cloned or serialized", () => {
  const trace = buildCompletedToolTrace({
    isError: false,
    result: {
      content: [{ type: "text", text: "ok" }],
      details: { callback: () => "not cloneable", value: 1n },
    },
    toolCallId: "call-3",
    toolName: "unstable",
    type: "tool_execution_end",
  });

  assert.equal("details" in trace, false);
  assert.equal(trace.status, "completed");
});

test("run model facts prefer the user's stated window over the endpoint listing and the catalog", () => {
  installApiTestModelCatalog();
  const catalogWindow = lookupModelCatalog("gpt-5.5", "openai")?.contextWindow;
  assert.ok(catalogWindow && catalogWindow > 0);

  const both = resolveRunModelFacts({
    model: "gpt-5.5",
    endpointFacts: { contextWindow: 65_536, maxOutputTokens: 4_096 },
    facts: { contextWindow: 2_000_000 },
  }, "openai");
  assert.equal(both.contextWindow, 2_000_000);
  assert.equal(both.origins.contextWindow, "user");
  assert.equal(both.maxOutputTokens, 4_096, "a limit the user did not state still follows the endpoint listing");
  assert.equal(both.origins.maxOutputTokens, "remote");

  const endpointOnly = resolveRunModelFacts({
    model: "gpt-5.5",
    endpointFacts: { contextWindow: 65_536 },
  }, "openai");
  assert.equal(endpointOnly.contextWindow, 65_536);
  assert.equal(endpointOnly.origins.contextWindow, "remote");

  const catalogOnly = resolveRunModelFacts({ model: "gpt-5.5" }, "openai");
  assert.equal(catalogOnly.contextWindow, catalogWindow);
  assert.equal(catalogOnly.origins.contextWindow, "catalog");
});

test("run snapshots narrow legacy Responses max to the selected model wire capability", async (context) => {
  installApiTestModelCatalog();
  const tempRoot = resolve(process.cwd(), ".tmp", `settings-snapshot-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  const store = new SessionStore(tempRoot);
  context.after(async () => {
    store.close();
    await rm(tempRoot, { force: true, recursive: true });
  });
  await store.load();
  const provider = await store.createProvider({ apiToken: "test-token", presetId: "openai" });
  const model = await store.materializeProviderModel(provider.id, "gpt-5.5");
  const project = await store.createProject("Responses effort");
  const session = await store.createSession(project.id, "Responses effort", model.id);
  await store.updateSession(session.id, { thinkingEffort: "max", thinkingMode: "enabled" });

  const snapshot = computeSettingsSnapshot(store, session.id);
  assert.equal(snapshot.thinkingMode, "enabled");
  assert.equal(snapshot.thinkingEffort, "xhigh");
});

test("run snapshots preserve explicit effort for an unknown DeepSeek gateway", async (context) => {
  installApiTestModelCatalog();
  const tempRoot = resolve(process.cwd(), ".tmp", `deepseek-snapshot-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  const store = new SessionStore(tempRoot);
  context.after(async () => {
    store.close();
    await rm(tempRoot, { force: true, recursive: true });
  });
  await store.load();
  const model = await store.createModel({ name: "Gateway", model: "deepseek-flash", baseUrl: "https://example.test/v1", apiVariant: "deepseek", apiToken: "test-token" });
  const project = await store.createProject("Gateway effort");
  const session = await store.createSession(project.id, "Gateway effort", model.id);
  assert.equal(computeSettingsSnapshot(store, session.id).thinkingEffort, "high");
  for (const effort of ["low", "medium", "high", "xhigh", "max"] as const) {
    await store.updateSession(session.id, { thinkingEffort: effort, thinkingMode: "enabled" });
    const snapshot = computeSettingsSnapshot(store, session.id);
    assert.equal(snapshot.thinkingMode, "enabled");
    assert.equal(snapshot.thinkingEffort, effort);
  }
});


test("a Session's Idea Tree override is what a research created there reads", async (context) => {
  installApiTestModelCatalog();
  const tempRoot = resolve(process.cwd(), ".tmp", `idea-tree-override-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  const store = new SessionStore(tempRoot);
  context.after(async () => {
    store.close();
    await rm(tempRoot, { force: true, recursive: true });
  });
  await store.load();
  const provider = await store.createProvider({ apiToken: "test-token", presetId: "openai" });
  const model = await store.materializeProviderModel(provider.id, "gpt-5.5");
  const project = await store.createProject("Idea tree override");
  const session = await store.createSession(project.id, "Idea tree override", model.id);

  // No override: the same settings every Session had before this.
  const global = store.getIdeaTreeSettings();
  assert.deepEqual(store.resolveIdeaTreeSettings(session.id), global);

  await store.updateSession(session.id, { ideaTreeOverride: { maxDepth: 3, scoreDirection: "minimize" } });
  const overridden = store.resolveIdeaTreeSettings(session.id);
  assert.equal(overridden.maxDepth, 3);
  assert.equal(overridden.scoreDirection, "minimize");
  // The fields the Session did not override keep coming from the deployment.
  assert.equal(overridden.templateId, global.templateId);
  assert.equal(overridden.maxNodes, global.maxNodes);

  // A later global change reaches the inherited field, never the overridden one.
  await store.updateIdeaTreeSettings({ maxNodes: 42 });
  const afterGlobal = store.resolveIdeaTreeSettings(session.id);
  assert.equal(afterGlobal.maxNodes, 42);
  assert.equal(afterGlobal.maxDepth, 3);

  // Another Session in the same project sees the deployment value.
  const sibling = await store.createSession(project.id, "Sibling", model.id);
  assert.equal(store.resolveIdeaTreeSettings(sibling.id).maxDepth, global.maxDepth);
  assert.equal(store.resolveIdeaTreeSettings(sibling.id).maxNodes, 42);

  // And the way back: null drops the override and the Session inherits again.
  await store.updateSession(session.id, { ideaTreeOverride: null });
  const cleared = store.resolveIdeaTreeSettings(session.id);
  assert.equal(cleared.maxDepth, global.maxDepth);
  assert.equal(cleared.maxNodes, 42);
});

test("a bound specific Specialist replaces the Session's capability sets", async (context) => {
  installApiTestModelCatalog();
  const tempRoot = resolve(process.cwd(), ".tmp", `specialist-capabilities-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  const store = new SessionStore(tempRoot);
  context.after(async () => {
    store.close();
    await rm(tempRoot, { force: true, recursive: true });
  });
  await store.load();
  store.setAvailableSkillIds(["code-engineer", "report-writer", "literature-searcher"]);
  const provider = await store.createProvider({ apiToken: "test-token", presetId: "openai" });
  const model = await store.materializeProviderModel(provider.id, "gpt-5.5");
  const project = await store.createProject("Specialist capabilities");
  const session = await store.createSession(project.id, "Specialist capabilities", model.id);
  await store.updateSession(session.id, {
    enabledConnectorIds: ["pubmed", "arxiv", "europe-pmc"],
    enabledSkillIds: ["code-engineer", "report-writer"],
    enabledSkillLibraries: [{ libraryId: "pinned-library", versionId: "head" }],
    skillSelectionMode: "selected",
  });
  const specialist = await store.createSpecialist({
    capabilityAccess: "specific",
    connectorIds: ["pubmed"],
    description: "Only one connector and one skill",
    enabledSkillIds: ["code-engineer"],
    instructions: "Use only the selected sources.",
    name: "Specific capabilities subject",
  });
  await store.updateSession(session.id, { specialistId: specialist.id });

  const specific = computeSettingsSnapshot(store, session.id);
  assert.deepEqual(specific.enabledConnectorIds, ["pubmed"], "only the Specialist's connector is available");
  assert.deepEqual(specific.enabledSkillIds, ["code-engineer"], "only the Specialist's skill is available");
  assert.deepEqual(specific.enabledSkillLibraries, [], "pinned libraries cannot add skills behind a specific selection");

  // Specific with nothing selected means nothing, not the Session's sets.
  await store.updateSpecialist(specialist.id, { connectorIds: [], enabledSkillIds: [] });
  const empty = computeSettingsSnapshot(store, session.id);
  assert.deepEqual(empty.enabledConnectorIds, []);
  assert.deepEqual(empty.enabledSkillIds, []);

  // Full access still inherits later Session additions.
  await store.updateSpecialist(specialist.id, { capabilityAccess: "all", connectorIds: [], enabledSkillIds: [] });
  await store.updateSession(session.id, {
    enabledConnectorIds: ["pubmed", "arxiv", "europe-pmc", "biorxiv"],
    enabledSkillIds: ["code-engineer", "report-writer", "literature-searcher"],
  });
  const all = computeSettingsSnapshot(store, session.id);
  assert.deepEqual(all.enabledConnectorIds, ["pubmed", "arxiv", "europe-pmc", "biorxiv"]);
  assert.deepEqual(all.enabledSkillIds, ["code-engineer", "report-writer", "literature-searcher"]);
  assert.deepEqual(all.enabledSkillLibraries, [{ libraryId: "pinned-library", versionId: "head" }],
    "full access still applies the Session's pinned libraries");

  // A source the user disabled globally stays unavailable to the specific role.
  await store.updateSpecialist(specialist.id, {
    capabilityAccess: "specific",
    connectorIds: ["pubmed"],
    enabledSkillIds: ["code-engineer"],
  });
  await store.replaceSessionSettings(session.id, {
    ...store.getSessionSettings(session.id).overrides,
    plugins: { "connector.pubmed": { enabled: false } },
  });
  const disabled = computeSettingsSnapshot(store, session.id);
  assert.deepEqual(disabled.enabledConnectorIds, [], "a disabled connector is not granted by being listed");
  assert.deepEqual(disabled.enabledSkillIds, ["code-engineer"]);
});

test("a bound built-in Specialist is additive, not exclusive", async (context) => {
  installApiTestModelCatalog();
  const tempRoot = resolve(process.cwd(), ".tmp", `builtin-specialist-capabilities-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  const store = new SessionStore(tempRoot);
  context.after(async () => {
    store.close();
    await rm(tempRoot, { force: true, recursive: true });
  });
  await store.load();
  store.setAvailableSkillIds(["code-engineer", "report-writer", "literature-searcher"]);
  const provider = await store.createProvider({ apiToken: "test-token", presetId: "openai" });
  const model = await store.materializeProviderModel(provider.id, "gpt-5.5");
  const project = await store.createProject("Built-in capabilities");
  const session = await store.createSession(project.id, "Built-in capabilities", model.id);
  await store.updateSession(session.id, {
    enabledConnectorIds: ["pubmed", "arxiv"],
    enabledSkillIds: ["code-engineer"],
    enabledSkillLibraries: [{ libraryId: "pinned-library", versionId: "head" }],
    skillSelectionMode: "selected",
  });
  // report-writer declares no connectors: with `all` it must not empty the
  // Session, which is what a `specific` built-in would do.
  await store.updateSession(session.id, { specialistId: "builtin-report-writer" });

  const snapshot = computeSettingsSnapshot(store, session.id);
  assert.deepEqual(snapshot.enabledConnectorIds, ["pubmed", "arxiv"], "a bound built-in keeps the Session's connectors");
  assert.deepEqual(snapshot.enabledSkillIds, ["code-engineer", "report-writer"],
    "a bound built-in adds its own skill to the Session's set");
  assert.deepEqual(snapshot.enabledSkillLibraries, [{ libraryId: "pinned-library", versionId: "head" }],
    "a bound built-in keeps the Session's pinned libraries");
});

test("delegated child capabilities follow the target Specialist mode", () => {
  const installedConnectorIds = new Set(["pubmed", "arxiv", "biorxiv"]);
  const installedSkillIds = new Set(["code-engineer", "report-writer", "literature-searcher"]);
  const inherited = { connectorIds: ["pubmed", "arxiv"], skillIds: ["code-engineer", "report-writer"] };
  const specific = resolveSpecialistCapabilities({
    capabilityAccess: "specific",
    connectorIds: ["pubmed"],
    enabledSkillIds: ["code-engineer"],
  }, inherited, { extraSkillIds: ["literature-searcher"], installedConnectorIds, installedSkillIds });
  assert.deepEqual(specific.connectorIds, ["pubmed"]);
  assert.deepEqual(specific.skillIds, ["code-engineer", "literature-searcher"], "the child role skill is kept");

  const all = resolveSpecialistCapabilities({
    capabilityAccess: "all",
    connectorIds: ["biorxiv"],
    enabledSkillIds: ["report-writer"],
  }, inherited, { installedConnectorIds, installedSkillIds });
  assert.deepEqual(all.connectorIds, ["pubmed", "arxiv", "biorxiv"]);
  assert.deepEqual(all.skillIds, ["code-engineer", "report-writer"]);

  const stale = resolveSpecialistCapabilities({
    capabilityAccess: "specific",
    connectorIds: ["pubmed", "removed-connector"],
    enabledSkillIds: ["removed-skill"],
  }, inherited, { installedConnectorIds, installedSkillIds });
  assert.deepEqual(stale.connectorIds, ["pubmed"], "an uninstalled connector is not granted by a stored list");
  assert.deepEqual(stale.skillIds, [], "an uninstalled skill is not granted by a stored list");
});

test("computeSettingsSnapshot rejects a session whose effective model was deleted", async (context) => {
  installApiTestModelCatalog();
  const tempRoot = resolve(process.cwd(), ".tmp", `settings-snapshot-missing-model-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  const store = new SessionStore(tempRoot);
  context.after(async () => {
    store.close();
    await rm(tempRoot, { force: true, recursive: true });
  });
  await store.load();
  const provider = await store.createProvider({ apiToken: "test-token", presetId: "openai" });
  const model = await store.materializeProviderModel(provider.id, "gpt-5.5");
  const otherProvider = await store.createProvider({ apiToken: "test-token-2", presetId: "openai" });
  const other = await store.materializeProviderModel(otherProvider.id, "gpt-5.5");
  const project = await store.createProject("Project");
  const session = await store.createSession(project.id, "Session", model.id);
  await store.deleteModel(model.id);

  // The explicit unavailable choice persists while the effective mirror is empty.
  assert.equal(store.getSession(session.id)?.settingsOverrides.modelId, model.id);
  assert.equal(store.getSession(session.id)?.modelId, undefined);
  // The deleted model must not silently switch to the remaining one.
  assert.equal(store.resolveRuntimeSettings(session.id).effective.modelId, undefined);
  // Creating a run should fail early with a structured error.
  try {
    computeSettingsSnapshot(store, session.id);
    assert.fail("expected rejection");
  } catch (error) {
    assert.ok(error instanceof Error);
    assert.equal(error.message, "The session model is not available");
  }

  // After the user explicitly selects another model, the session works again.
  await store.updateSession(session.id, { modelId: other.id, reviewModelId: other.id });
  const snapshot = computeSettingsSnapshot(store, session.id);
  assert.equal(snapshot.modelId, other.id);
});


test("completed subagent tools retain intermediate output beside their final result", () => {
  const step = buildSubagentToolStep({ type: "tool_execution_end", toolCallId: "search", toolName: "search_pubmed", isError: false,
    result: { content: [{ type: "text", text: "5 papers" }] },
  }, { id: "search", createdAt: "2026-10-17T00:00:00Z", kind: "tool", status: "running", input: "query",
    content: "Error: retrying\n", progress: "Error: retrying\n" });
  assert.equal(step.content, "5 papers");
  assert.equal(step.progress, "Error: retrying\n");
  assert.equal(step.input, "query");
});


test("chatty subagent progress stays bounded and transient snapshots are not persisted", async () => {
  const persisted: unknown[] = [];
  const store = { appendRunStreamEvent: async (...args: unknown[]) => { persisted.push(args[3]); return { event: args[3] }; } } as unknown as SessionStore;
  let progress = "first evidence\n";
  for (let i = 0; i < 1000; i++) {
    progress = appendToolProgress(progress, `${i}: ${"x".repeat(100)}\n`);
    assert.ok(progress.length <= 16384);
    await publishRunEvent(store, "session", "run", { type: "subagent.step", subagentId: "child",
      step: { id: "tool", kind: "tool", createdAt: "now", content: progress, progress, status: "running" } }, { transient: true });
  }
  assert.equal(persisted.length, 0);
  assert.ok(progress.startsWith("first evidence"));
  assert.match(progress, /999: x/);
  const step = buildSubagentToolStep({ type: "tool_execution_end", toolCallId: "tool", toolName: "run_shell", isError: false,
    result: { content: [{ type: "text", text: "final result" }] } },
    { id: "tool", kind: "tool", createdAt: "now", input: "command", content: progress, progress, status: "running" });
  await publishRunEvent(store, "session", "run", { type: "subagent.step", subagentId: "child", step });
  assert.equal(persisted.length, 1);
  assert.ok(JSON.stringify(persisted).length < 17000);
});

test("completed traces retain bounded authoritative evidence and actual per-response paper counts", () => {
  const trace = (text?:string) => buildCompletedToolTrace({ type:"tool_execution_end",toolCallId:"search",toolName:"search_pubmed",isError:false,
    result:{content:text===undefined?[]:[{type:"text",text}]},
  });
  assert.equal(trace().preview,undefined);
  assert.equal(trace("").preview,undefined,"empty tool text is omitted by the existing text aggregator");
  assert.equal(trace("a\nb\nc\nd\ne").preview,"a\nb\nc\nd\ne");
  assert.equal(trace("a\nb\nc\nd\ne\nf").preview,"a\nb\n…\ne\nf");
  const long="h".repeat(100)+"t".repeat(100);
  assert.equal(trace(long).preview,"h".repeat(80)+"…"+"t".repeat(77));
  for(const sourceId of ["pubmed","arxiv","europe-pmc"]) {
    const value=JSON.stringify({sourceId,toolId:"search",records:[{},{}],total:10000});
    assert.equal(trace(value).paperCount,2);
    assert.equal(trace(JSON.stringify({sourceId,toolId:"search",records:[]})).paperCount,0);
  }
  for(const value of ["null","plain evidence","{}",'{"sourceId":"other","toolId":"search","records":[]}',
    '{"sourceId":"pubmed","toolId":"read","records":[]}','{"sourceId":"pubmed","toolId":"search","records":3}']) assert.equal(trace(value).paperCount,undefined);
});

/** A store whose only job is to record what reached the run stream. */
function permissionStreamStore(
  runs: SessionRun[],
  subagents: Array<{ id: string; parentTurnId: string }> = [],
): { published: Array<{ event: RunStreamEvent; runId: string }>; store: SessionStore } {
  const published: Array<{ event: RunStreamEvent; runId: string }> = [];
  const store = {
    appendSessionRunEvent: async (sessionId: string, runId: string, event: RunStreamEvent) => {
      published.push({ event, runId });
      return { createdAt: "2026-11-07T00:00:00.000Z", event, runId, sequence: published.length, sessionId };
    },
    getSubagent: (_sessionId: string, subagentId: string) => subagents.find((child) => child.id === subagentId),
    listSessionRuns: async () => runs,
  } as unknown as SessionStore;
  return { published, store };
}

const permissionRequest = (id: string, executionId?: string): PermissionRequest => ({
  action: "artifact_download",
  createdAt: "2026-11-07T00:00:00.000Z",
  ...(executionId ? { executionId } : {}),
  id,
  resource: `artifact:biorxiv:${id}`,
  state: "allowed",
  summary: `Download ${id}`,
});

const sessionRun = (id: string, status: SessionRun["status"]): SessionRun => ({ id, status } as SessionRun);

test("a decision recorded outside a run's wait is written to the run that asked", async () => {
  const { published, store } = permissionStreamStore([sessionRun("run-1", "completed")]);
  await publishResolvedPermissions(store, "session-a", [permissionRequest("request-1", "run-1")]);
  assert.deepEqual(published.map((item) => [item.runId, item.event.type]), [["run-1", "permission.resolved"]]);
});

test("a subagent's request resolves on its parent run", async () => {
  const { published, store } = permissionStreamStore(
    [sessionRun("run-1", "running")],
    [{ id: "subagent-1", parentTurnId: "run-1" }],
  );
  await publishResolvedPermissions(store, "session-b", [permissionRequest("request-2", "subagent-1")]);
  assert.deepEqual(published.map((item) => item.runId), ["run-1"]);
});

test("a request whose execution id is a tool call falls back to the run still going", async () => {
  const { published, store } = permissionStreamStore([
    sessionRun("run-old", "completed"),
    sessionRun("run-current", "running"),
  ]);
  await publishResolvedPermissions(store, "session-c", [permissionRequest("request-3", "tool-call-1")]);
  assert.deepEqual(published.map((item) => item.runId), ["run-current"]);
});

test("a request this process saw raised keeps its run after the execution id stops matching", async () => {
  const { published, store } = permissionStreamStore([sessionRun("run-1", "completed")]);
  const request = permissionRequest("request-4", "tool-call-1");
  await publishRunEvent(store, "session-d", "run-1", { request: { ...request, state: "pending" }, type: "permission.required" });
  await publishResolvedPermissions(store, "session-d", [request]);
  assert.deepEqual(published.map((item) => item.runId), ["run-1", "run-1"]);
});

test("the same resolution is written once, whichever path records it first", async () => {
  const { published, store } = permissionStreamStore([sessionRun("run-1", "running")]);
  const request = permissionRequest("request-5", "run-1");
  await publishRunEvent(store, "session-e", "run-1", { request, type: "permission.resolved" });
  await publishResolvedPermissions(store, "session-e", [request]);
  assert.equal(published.filter((item) => item.event.type === "permission.resolved").length, 1);
});

test("a request with no run to own it is skipped rather than failing the decision", async () => {
  const { published, store } = permissionStreamStore([]);
  await publishResolvedPermissions(store, "session-f", [permissionRequest("request-6", "nothing")]);
  assert.deepEqual(published, []);
});

test("default all mode inherits skills without changing explicit backend selections or expert scope", async context => {
  installApiTestModelCatalog();
  const { randomUUID } = await import("node:crypto");
  const root = resolve(process.cwd(), ".tmp", "r", `sdk-inherit-${randomUUID().slice(0, 8)}`);
  await mkdir(root, { recursive: true });
  const store = new SessionStore(root);
  context.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  await store.load();
  store.setAvailableSkillIds(["code-engineer", "report-writer"]);
  const provider = await store.createProvider({ apiToken: randomUUID(), presetId: "openai" });
  const model = await store.materializeProviderModel(provider.id, "gpt-5.5");
  const project = await store.createProject("Default Desktop selection");
  const session = await store.createSession(project.id, "Global inheritance", model.id);
  assert.deepEqual(computeSettingsSnapshot(store, session.id).enabledSkillIds, ["code-engineer", "report-writer"]);
  assert.equal(computeSettingsSnapshot(store, session.id).skillSelectionMode, "all");
  await store.updateSession(session.id, { skillSelectionMode: "selected", enabledSkillIds: ["code-engineer"] });
  assert.deepEqual(computeSettingsSnapshot(store, session.id).enabledSkillIds, ["code-engineer"]);
  assert.equal(computeSettingsSnapshot(store, session.id).skillSelectionMode, "selected");
  const expert = await store.createSpecialist({ capabilityAccess: "specific", connectorIds: [],
    enabledSkillIds: ["code-engineer"], name: "Restricted expert", description: "One skill", instructions: "Use selected skills only." });
  await store.updateSession(session.id, { specialistId: expert.id });
  assert.deepEqual(computeSettingsSnapshot(store, session.id).enabledSkillIds, ["code-engineer"]);
  await store.updateSpecialist(expert.id, { enabledSkillIds: [] });
  assert.deepEqual(computeSettingsSnapshot(store, session.id).enabledSkillIds, []);
});

test("a Hyperbot Bot without native web_search records the product Web search the run can execute", async () => {
  const webSearch = async () => [];
  const off = { ...DEFAULT_WEB_SETTINGS, freeSearchEngines: { bing: false, "brave-html": false, duckduckgo: false, keenable: false },
    paidSearchProviders: [], providers: [] };
  const freeEngine = { ...off, freeSearchEngines: { ...off.freeSearchEngines, duckduckgo: true } };
  const paidKey = { ...off, paidSearchProviders: ["deepseek" as const],
    providers: [{ hasApiKey: true, provider: "deepseek" as const }] };
  assert.equal(productWebSearchReady(undefined, () => freeEngine), false,
    "the product tool exists only when the Web connector supplies it");
  assert.equal(productWebSearchReady(webSearch, () => off), false,
    "no enabled engine or provider key means no product search");
  assert.equal(productWebSearchReady(webSearch, () => freeEngine), true);
  assert.equal(productWebSearchReady(webSearch, () => paidKey), true);
  const hyperbotConfig = { url: new URL("https://hyperbot.example/"), token: "fixture-token",
    modelRoute: "science-gateway", mode: "fixed" as const, model: "fixture", botId: "bot-1" };
  assert.equal(await webSearchReadyForRun({ hyperbotConfig, webSearch, settings: () => freeEngine,
    nativeWebSearchAvailable: async () => false }), true,
  "a Bot without web_search still has the product search this run submits");
  assert.equal(await webSearchReadyForRun({ hyperbotConfig, webSearch, settings: () => off,
    nativeWebSearchAvailable: async () => true }), true, "a native grant alone is search");
  assert.equal(await webSearchReadyForRun({ hyperbotConfig, webSearch, settings: () => off,
    nativeWebSearchAvailable: async () => false }), false);
  assert.equal(await webSearchReadyForRun({ webSearch, settings: () => freeEngine,
    nativeWebSearchAvailable: async () => { throw new Error("no Hyperbot run"); } }), true,
  "a non-Hyperbot run never probes the Bot");
});
