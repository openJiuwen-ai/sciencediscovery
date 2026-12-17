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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import type { ArtifactReviewRun, PermissionRequest, RunStreamEvent, Subagent } from "@sciencediscovery/schema";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { renderToStaticMarkup } from "react-dom/server";

import { LocaleProvider } from "../src/i18n/index.js";
import { reduceRunTimeline, RunTimeline, skillDraftNameFromTrace, type RunTimelineEntry } from "../src/RunTimeline.js";

function apply(events: RunStreamEvent[]): RunTimelineEntry[] {
  return events.reduce(reduceRunTimeline, [] as RunTimelineEntry[]);
}

function timelineSubagent(id: string, createdAt: string, overrides: Partial<Subagent> = {}): Subagent {
  return {
    createdAt,
    id,
    input: { description: `Research lane ${id}`, prompt: `Investigate ${id}` },
    maxTurns: 12,
    parentTurnId: "run-1",
    sessionId: "session-1",
    status: "running",
    steps: [],
    timeoutSeconds: 300,
    turnCount: 0,
    ...overrides,
  };
}

test("keeps reasoning, tools, and answers in start order", () => {
  const entries = apply([
    {
      model: { id: "model-1", model: "test-model", name: "Test model" },
      runId: "run-1",
      settings: { enabledConnectorIds: [], enabledSkillIds: [], modelId: "model-1", semanticReviewEnabled: false },
      type: "run.started",
    },
    { phase: "thinking", turn: 1, type: "agent.phase" },
    { delta: "I should inspect the data.", turn: 1, type: "assistant.thinking.delta" },
    { trace: { id: "tool-1", name: "run_python", status: "running" }, type: "tool.started" },
    { trace: { id: "tool-1", name: "run_python", status: "completed", summary: "3 rows" }, type: "tool.completed" },
    { phase: "thinking", turn: 2, type: "agent.phase" },
    { delta: "The calculation is complete.", turn: 2, type: "assistant.thinking.delta" },
    { delta: "The result is ", type: "assistant.delta" },
    { delta: "three rows.", type: "assistant.delta" },
  ]);

  assert.deepEqual(entries.map((entry) => entry.type), ["thinking", "tool", "thinking", "assistant"]);
  assert.equal(entries[0]?.type === "thinking" && entries[0].content, "I should inspect the data.");
  assert.equal(entries[0]?.type === "thinking" && entries[0].expanded, false);
  assert.equal(entries[1]?.type === "tool" && entries[1].trace.status, "completed");
  assert.equal(entries[1]?.type === "tool" && entries[1].trace.summary, "3 rows");
  assert.equal(entries[2]?.type === "thinking" && entries[2].expanded, false);
  assert.equal(entries[3]?.type === "assistant" && entries[3].content, "The result is three rows.");
});

test("anchors overlapping SubAgents independently and updates each in place", () => {
  const laneA = timelineSubagent("lane-a", "2026-01-01T00:00:01.000Z");
  const laneB = timelineSubagent("lane-b", "2026-01-01T00:00:02.000Z");
  const entries = apply([
    { phase: "thinking", turn: 1, type: "agent.phase" },
    { delta: "Delegate the evidence checks.", turn: 1, type: "assistant.thinking.delta" },
    { subagent: laneA, type: "subagent.updated" },
    { subagent: laneB, type: "subagent.updated" },
    {
      step: { content: "A started", createdAt: "2026-01-01T00:00:03.000Z", id: "step-a", kind: "assistant" },
      subagentId: laneA.id,
      type: "subagent.step",
    },
    {
      step: { content: "B result", createdAt: "2026-01-01T00:00:03.500Z", id: "step-b", kind: "assistant" },
      subagentId: laneB.id,
      type: "subagent.step",
    },
    {
      step: { content: "A final result", createdAt: "2026-01-01T00:00:03.000Z", id: "step-a", kind: "assistant" },
      subagentId: laneA.id,
      type: "subagent.step",
    },
    {
      subagentId: laneB.id,
      type: "subagent.usage",
      usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
    },
    {
      subagent: {
        ...laneA,
        finishedAt: "2026-01-01T00:00:04.000Z",
        status: "completed",
        turnCount: 2,
      },
      type: "subagent.updated",
    },
    { delta: "Both checks are complete.", type: "assistant.delta" },
  ]);

  assert.deepEqual(entries.map((entry) => entry.type), ["thinking", "subagents", "subagents", "assistant"]);
  const group = entries[1];
  assert.equal(group?.type, "subagents");
  if (group?.type !== "subagents") return;
  assert.deepEqual(group.subagents.map((subagent) => subagent.id), [laneA.id]);
  const second = entries[2];
  assert.equal(second?.type, "subagents");
  if (second?.type !== "subagents") return;
  assert.equal(group.subagents[0]?.steps[0]?.content, "A final result");
  assert.equal(second.subagents[0]?.steps[0]?.content, "B result", "lane A updates do not overwrite lane B");
  assert.equal(group.subagents[0]?.status, "completed");
  assert.equal(second.subagents[0]?.usage?.totalTokens, 50);

  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    isRunning: false,
    onOpenSubagent: () => undefined,
    onToggle: () => undefined,
  }));
  assert.doesNotMatch(html, /<strong>Subagents<\/strong>/);
  assert.match(html, /class="subagent-list process-subagents timeline-subagents"/);
  assert.doesNotMatch(html, /timeline-subagents parallel/);
  assert.doesNotMatch(html, /A final result/);
  assert.match(html, /B result/);
  assert.doesNotMatch(html, /aria-expanded=/);
});

test("a reasoning-only SubAgent usage update is not discarded", () => {
  const child = timelineSubagent("reasoning", "2026-01-01T00:00:01.000Z", {
    usage: { inputTokens: 3, outputTokens: 4, reasoningTokens: null, totalTokens: 7 },
  });
  const entries = apply([
    { subagent: child, type: "subagent.updated" },
    { subagentId: child.id, type: "subagent.usage", usage: { inputTokens: 3, outputTokens: 4, reasoningTokens: 2, totalTokens: 7 } },
  ]);

  const group = entries.at(-1);
  assert.equal(group?.type, "subagents");
  assert.equal(group?.type === "subagents" && group.subagents[0]?.usage?.reasoningTokens, 2);
});

test("places non-overlapping SubAgents in separate timeline groups", () => {
  const laneA = timelineSubagent("lane-a", "2026-01-01T00:00:01.000Z");
  const completedA = {
    ...laneA,
    finishedAt: "2026-01-01T00:00:02.000Z",
    status: "completed" as const,
  };
  const laneB = timelineSubagent("lane-b", "2026-01-01T00:00:03.000Z");
  const entries = apply([
    { subagent: laneA, type: "subagent.updated" },
    { subagent: completedA, type: "subagent.updated" },
    { content: "Between delegated tasks", type: "assistant.snapshot" },
    { subagent: laneB, type: "subagent.updated" },
  ]);

  assert.deepEqual(entries.map((entry) => entry.type), ["subagents", "assistant", "subagents"]);
});

test("keeps streamed SubAgent steps when a terminal snapshot omits its process", () => {
  const lane = timelineSubagent("lane-a", "2026-01-01T00:00:01.000Z");
  const entries = apply([
    { subagent: lane, type: "subagent.updated" },
    {
      step: {
        content: "Evidence search completed",
        createdAt: "2026-01-01T00:00:02.000Z",
        id: "search-step",
        kind: "tool",
        status: "completed",
        toolName: "search_papers",
      },
      subagentId: lane.id,
      type: "subagent.step",
    },
    {
      subagent: {
        ...lane,
        finishedAt: "2026-01-01T00:00:03.000Z",
        status: "completed",
        steps: [],
      },
      type: "subagent.updated",
    },
  ]);

  const group = entries[0];
  assert.equal(group?.type === "subagents" && group.subagents[0]?.status, "completed");
  assert.equal(group?.type === "subagents" && group.subagents[0]?.steps[0]?.content, "Evidence search completed");
});

test("Idea Tree phases are ordered, deduplicated, rendered, and closed at terminal events", () => {
  const entries = apply([
    { phase: "preflight_research", treeId: "tree-1", type: "idea_tree.phase" },
    { phase: "preflight_research", treeId: "tree-1", type: "idea_tree.phase" },
    { nodeId: "node-2", phase: "executing_leaf", treeId: "tree-1", type: "idea_tree.phase" },
    { reason: "Run cancelled by test", type: "run.cancelled" },
  ]);

  assert.deepEqual(entries.map((entry) => entry.type), ["idea-tree-phase", "idea-tree-phase"]);
  assert.deepEqual(entries.map((entry) => entry.type === "idea-tree-phase" && entry.status), ["completed", "completed"]);
  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    isRunning: false,
    onToggle: () => undefined,
  }));
  assert.match(html, /Researching literature/);
  assert.match(html, /Executing leaf/);
  assert.match(html, /node-2/);
  assert.equal((html.match(/idea-tree-phase completed/g) ?? []).length, 2);
});

test("keeps an autonomous Idea Tree research card in the conversation timeline", () => {
  const entries = apply([
    { researchId: "research-1", type: "idea_research.created" },
    { researchId: "research-1", type: "idea_research.created" },
    { content: "The research continues in the background.", type: "assistant.snapshot" },
  ]);
  assert.deepEqual(entries.map(entry => entry.type), ["idea-research", "assistant"]);
  const timeline = createElement(RunTimeline, { entries, isRunning: false, onToggle: () => undefined });
  assert.match(renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: "en" as const }, timeline)), /Idea Tree research started/);
  assert.match(renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: "zh-CN" as const }, timeline)), /研究思路树已启动/);
});

test("renders completed activity as collapsible disclosures", () => {
  const entries = apply([
    { phase: "thinking", turn: 1, type: "agent.phase" },
    { delta: "Use the local calculator.", turn: 1, type: "assistant.thinking.delta" },
    { trace: { id: "tool-1", name: "run_python", status: "running" }, type: "tool.started" },
    { trace: { id: "tool-1", name: "run_python", status: "completed", summary: "42" }, type: "tool.completed" },
    { delta: "**Answer:** 42", type: "assistant.delta" },
  ]);
  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    isRunning: false,
    modelName: "Test model",
    onToggle: () => undefined,
  }));

  // Two top-level disclosures (thinking + tool card), both closed after
  // completion, plus the tool card's I/O section disclosures which default closed.
  assert.match(html, /<details class="timeline-disclosure thinking completed process-record">/);
  assert.match(html, /<details class="timeline-disclosure tool completed process-record">/);
  assert.equal((html.match(/<details/g) ?? []).length, 4);
  assert.match(html, /<details class="tool-io-section">/);
  assert.match(html, /Thought process · turn 1/);
  assert.match(html, /run_python/);
  assert.match(html, /<strong>Answer:<\/strong> 42/);
});

test("tool cards render labeled I/O sections, each with its own copy control", () => {
  const input = "{\n  \"code\": \"print(42)\"\n}";
  const entries = apply([
    { trace: { id: "tool-1", input, name: "run_python", status: "running" }, type: "tool.started" },
    {
      trace: {
        id: "tool-1",
        name: "run_python",
        output: "stdout:\n42\nstderr:\nDeprecationWarning: x\ncreated files: out.csv",
        status: "completed",
      },
      type: "tool.completed",
    },
  ]);
  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    isRunning: false,
    onToggle: () => undefined,
  }));

  const sections = html.match(/<details class="tool-io-section">/g) ?? [];
  assert.equal(sections.length, 4);
  for (const label of ["Input", "stdout", "stderr", "Created files"]) {
    assert.match(html, new RegExp(`<span class="tool-io-label">${label}</span>`));
    assert.match(html, new RegExp(`aria-label="Copy ${label}"`));
  }
  assert.match(html, /print\(42\)/);
  assert.match(html, /42/);
  assert.match(html, /DeprecationWarning: x/);
  assert.match(html, /out\.csv/);
});

test("empty runner placeholder sections are omitted from the tool card", () => {
  const entries = apply([
    { trace: { id: "tool-1", input: "{}", name: "run_python", status: "running" }, type: "tool.started" },
    {
      trace: {
        id: "tool-1",
        name: "run_python",
        output: "stdout:\n42\nstderr: (empty)\ncreated files: none",
        status: "completed",
      },
      type: "tool.completed",
    },
  ]);
  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    isRunning: false,
    onToggle: () => undefined,
  }));

  assert.match(html, /<span class="tool-io-label">stdout<\/span>/);
  assert.doesNotMatch(html, /<span class="tool-io-label">stderr<\/span>/);
  assert.doesNotMatch(html, /Created files/);
});

test("a failed tool card shows Input and a separate Error section", () => {
  const entries = apply([
    { trace: { id: "tool-1", input: "{\n  \"code\": \"1/0\"\n}", name: "run_python", status: "running" }, type: "tool.started" },
    {
      trace: {
        id: "tool-1",
        name: "run_python",
        output: "{\"error\": \"ZeroDivisionError: division by zero\"}",
        status: "failed",
      },
      type: "tool.completed",
    },
  ]);
  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    isRunning: false,
    onToggle: () => undefined,
  }));

  assert.match(html, /<span class="tool-io-label">Input<\/span>/);
  assert.match(html, /<span class="tool-io-label">Error<\/span>/);
  assert.match(html, /ZeroDivisionError: division by zero/);
  // The error content must not leak into the Input section.
  const inputBody = html.slice(html.indexOf(">Input<"), html.indexOf(">Error<"));
  assert.doesNotMatch(inputBody, /ZeroDivisionError/);
});

test("unstructured tool output stays whole in a residual Result section", () => {
  const entries = apply([
    { trace: { id: "tool-1", name: "web_fetch", status: "running" }, type: "tool.started" },
    {
      trace: {
        id: "tool-1",
        name: "web_fetch",
        output: "HTTP 200 OK\nPage body without any labels",
        status: "completed",
      },
      type: "tool.completed",
    },
  ]);
  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    isRunning: false,
    onToggle: () => undefined,
  }));

  assert.match(html, /<span class="tool-io-label">Result<\/span>/);
  assert.match(html, /HTTP 200 OK/);
  assert.match(html, /Page body without any labels/);
  assert.match(html, /aria-label="Copy Result"/);
});

test("a stopped run closes the tool that was still in flight", () => {
  const entries = apply([
    { phase: "thinking", turn: 1, type: "agent.phase" },
    { delta: "Fetching the file.", turn: 1, type: "assistant.thinking.delta" },
    { trace: { id: "tool-1", name: "run_python", status: "running" }, type: "tool.started" },
    { reason: "Run cancelled by the user", type: "run.cancelled" },
  ]);

  assert.equal(entries[0]?.type === "thinking" && entries[0].status, "completed");
  assert.equal(entries[1]?.type === "tool" && entries[1].trace.status, "failed");
  assert.equal(entries[1]?.type === "tool" && entries[1].trace.summary, "Run cancelled by the user");
});

test("cancelling a parallel batch preserves completed tools and closes every started tool", () => {
  const entries = apply([
    { trace: { id: "tool-completed", name: "web_search", status: "running" }, type: "tool.started" },
    { trace: { id: "tool-running-a", name: "web_search", status: "running" }, type: "tool.started" },
    { trace: { id: "tool-running-b", name: "task", status: "running" }, type: "tool.started" },
    {
      trace: { id: "tool-completed", name: "web_search", status: "completed", summary: "Found 3 results" },
      type: "tool.completed",
    },
    { reason: "Run cancelled by the user", type: "run.cancelled" },
  ]);

  const tools = entries.filter((entry): entry is Extract<RunTimelineEntry, { type: "tool" }> => entry.type === "tool");
  assert.deepEqual(tools.map((entry) => entry.trace.id), ["tool-completed", "tool-running-a", "tool-running-b"]);
  assert.equal(tools[0]?.trace.status, "completed");
  assert.equal(tools[0]?.trace.summary, "Found 3 results");
  for (const tool of tools.slice(1)) {
    assert.equal(tool.trace.status, "failed");
    assert.equal(tool.trace.summary, "Run cancelled by the user");
    assert.equal(tool.expanded, false);
  }
  assert.equal(tools.some((entry) => entry.trace.id === "tool-not-started"), false);
});

test("replay snapshots replace text and permission decisions stay in timeline order", () => {
  const pending = {
    action: "code" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    id: "permission-1",
    resource: "workspace-code",
    sessionId: "session-1",
    state: "pending" as const,
    summary: "Run Python in the Session workspace",
  };
  const entries = apply([
    { content: "First persisted thought", turn: 1, type: "assistant.thinking.snapshot" },
    { content: "Complete persisted thought", turn: 1, type: "assistant.thinking.snapshot" },
    { request: pending, type: "permission.required" },
    {
      request: {
        ...pending,
        decidedAt: "2026-01-01T00:00:05.000Z",
        decision: "allowed",
        state: "allowed",
      },
      type: "permission.resolved",
    },
    { content: "Persisted answer", type: "assistant.snapshot" },
  ]);
  assert.deepEqual(entries.map((entry) => entry.type), ["thinking", "permission", "assistant"]);
  assert.equal(entries[0]?.type === "thinking" && entries[0].content, "Complete persisted thought");
  assert.equal(entries[1]?.type === "permission" && entries[1].request.state, "allowed");

  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    isRunning: false,
    modelName: "Test model",
    onPermissionDecision: async () => undefined,
    onToggle: () => undefined,
  }));
  assert.doesNotMatch(html, /Permission granted/);
  assert.doesNotMatch(html, /Run Python in the Session workspace/);
  assert.doesNotMatch(html, /Allow once/);
  assert.match(html, /Persisted answer/);
});

test("replay preserves assistant and thinking segments separated by a tool", () => {
  const started = { id: "tool-1", name: "run_python", status: "running" as const };
  const completed = { ...started, status: "completed" as const, summary: "42" };
  const live = apply([
    { phase: "thinking", turn: 1, type: "agent.phase" },
    { delta: "Plan it.", turn: 1, type: "assistant.thinking.delta" },
    { delta: "Let me check the file.", type: "assistant.delta" },
    { trace: started, type: "tool.started" },
    { trace: completed, type: "tool.completed" },
    { phase: "thinking", turn: 2, type: "agent.phase" },
    { delta: "Now answer.", turn: 2, type: "assistant.thinking.delta" },
    { delta: "The answer is 42.", type: "assistant.delta" },
  ]);
  const replay = apply([
    { phase: "thinking", turn: 1, type: "agent.phase" },
    { content: "Plan it.", turn: 1, type: "assistant.thinking.snapshot" },
    { content: "Let me check the file.", type: "assistant.snapshot" },
    { trace: started, type: "tool.started" },
    { trace: completed, type: "tool.completed" },
    { phase: "thinking", turn: 2, type: "agent.phase" },
    { content: "Now answer.", turn: 2, type: "assistant.thinking.snapshot" },
    { content: "The answer is 42.", type: "assistant.snapshot" },
  ]);

  assert.deepEqual(replay, live);
  assert.deepEqual(
    replay.map((entry) => entry.type === "assistant" || entry.type === "thinking"
      ? `${entry.type}:${entry.content}`
      : `${entry.type}:${entry.trace.status}`),
    [
      "thinking:Plan it.",
      "assistant:Let me check the file.",
      "tool:completed",
      "thinking:Now answer.",
      "assistant:The answer is 42.",
    ],
  );
});

test("thinking snapshots start a new same-turn segment after an interruption", () => {
  const started = { id: "tool-1", name: "run_python", status: "running" as const };
  const live = apply([
    { delta: "First thought.", turn: 1, type: "assistant.thinking.delta" },
    { trace: started, type: "tool.started" },
    { delta: "Second thought.", turn: 1, type: "assistant.thinking.delta" },
  ]);
  const replay = apply([
    { content: "First thought.", turn: 1, type: "assistant.thinking.snapshot" },
    { trace: started, type: "tool.started" },
    { content: "Second thought.", turn: 1, type: "assistant.thinking.snapshot" },
  ]);

  assert.deepEqual(replay, live.map((entry) => entry.type === "thinking"
    ? { ...entry, expanded: false, status: "completed" as const }
    : entry));
  assert.deepEqual(replay.map((entry) => entry.id), ["thinking-1", "tool-tool-1", "thinking-1-2"]);
});

test("pending permissions are actionable only while the run is active", () => {
  const entries = apply([{
    request: {
      action: "code",
      createdAt: "2026-01-01T00:00:00.000Z",
      id: "permission-1",
      resource: "workspace-code",
      sessionId: "session-1",
      state: "pending",
      summary: "Run Python",
    },
    type: "permission.required",
  }]);
  const render = (isRunning: boolean) => renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    isRunning,
    onPermissionDecision: async () => undefined,
    onToggle: () => undefined,
  }));

  assert.doesNotMatch(render(false), /Allow once/);
  const activeHtml = render(true);
  assert.equal(activeHtml.match(/class="secondary-button"/g)?.length, 2);
  assert.match(activeHtml, /class="danger-button"[^>]*>Deny</);
});

test("a replay truncation marker is visible to the user", () => {
  const entries = apply([
    { droppedEvents: 12, type: "run.history.truncated" },
    { content: "Retained answer", truncated: true, type: "assistant.snapshot" },
  ]);
  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    isRunning: false,
    onToggle: () => undefined,
  }));
  assert.match(html, /12 run event\(s\) were removed/);
  assert.match(html, /approval records are kept/);
  assert.match(html, /retention policy/);
});

test("the dedicated Reviewer card replaces routine review_checkpoint tool chrome", () => {
  const render = (status: "failed" | "running") => renderToStaticMarkup(createElement(RunTimeline, {
    entries: apply([{
      trace: {
        id: "review-tool",
        name: "review_checkpoint",
        status,
        ...(status === "failed" ? { summary: "Reviewer model is unavailable" } : {}),
      },
      type: status === "running" ? "tool.started" : "tool.completed",
    }]),
    isRunning: status === "running",
    onToggle: () => undefined,
  }));

  assert.doesNotMatch(render("running"), /review_checkpoint/);
  assert.match(render("failed"), /review_checkpoint/);
  assert.match(render("failed"), /Reviewer model is unavailable/);
});

test("Reviewer Specialist renders at its review_checkpoint timeline position", () => {
  const entries = apply([
    { content: "Before reviewer.", type: "assistant.snapshot" },
    { trace: { id: "review-call", name: "review_checkpoint", status: "running" }, type: "tool.started" },
    { trace: { id: "review-call", name: "review_checkpoint", status: "completed" }, type: "tool.completed" },
    { content: "After reviewer.", type: "assistant.snapshot" },
  ]);
  const review: ArtifactReviewRun = {
    artifactContentHash: "a".repeat(64),
    artifactId: "artifact-1",
    artifactLogicalName: "report.md",
    artifactVersionId: "version-1",
    checkpointId: "checkpoint-1",
    createdAt: "2026-07-30T00:00:00.000Z",
    decision: "ACCEPT_AND_PROCEED",
    findings: [],
    finishedAt: "2026-07-30T00:00:01.000Z",
    id: "review-1",
    reviewerSpecialistVersion: "1.0.0-offline-mvp",
    sessionId: "session-1",
    status: "completed",
    toolCallId: "review-call",
  };
  const html = renderToStaticMarkup(createElement(RunTimeline, {
    artifactReviews: [review],
    entries,
    isRunning: false,
    onToggle: () => undefined,
  }));

  const before = html.indexOf("Before reviewer.");
  const specialist = html.indexOf("Reviewer Specialist");
  const after = html.indexOf("After reviewer.");
  assert.ok(before >= 0 && specialist > before && after > specialist);
  assert.match(html, /report\.md/);
  // This review carries no delivery verdict, so it is not counted as a pass: the
  // summary says the delivery was not verified instead of claiming one passed.
  assert.match(html, />1 artifact · 1 delivery not verified</);
  assert.doesNotMatch(html, /1 passed/);
});

test("tool cards replay their input and full result", () => {
  const input = "{\n  \"code\": \"print(123457 * 987654)\"\n}";
  const entries = apply([
    { trace: { id: "tool-1", input, name: "run_python", status: "running" }, type: "tool.started" },
    {
      trace: {
        id: "tool-1",
        input,
        name: "run_python",
        output: "stdout:\n121932799878\n\nstderr: (empty)",
        outputTruncated: true,
        status: "completed",
        summary: "stdout:\n121932799878",
      },
      type: "tool.completed",
    },
  ]);
  assert.equal(entries[0]?.type === "tool" && entries[0].trace.input, input);
  assert.equal(entries[0]?.type === "tool" && entries[0].trace.output, "stdout:\n121932799878\n\nstderr: (empty)");

  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    isRunning: false,
    onToggle: () => undefined,
  }));
  assert.match(html, /Input/);
  assert.match(html, /print\(123457 \* 987654\)/);
  assert.match(html, /121932799878/);
  assert.match(html, /The result was truncated by the retention policy/);
});

test("a run that ends cancels pending approval in data and removes its card", () => {
  const pending = {
    action: "code" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    id: "permission-1",
    resource: "workspace-code",
    sessionId: "session-1",
    state: "pending" as const,
    summary: "Run Python in the Session workspace",
  };
  const cancelled = apply([
    { request: pending, type: "permission.required" },
    { reason: "Run cancelled", runId: "run-1", type: "run.cancelled" },
  ]);
  assert.equal(cancelled[0]?.type === "permission" && cancelled[0].request.state, "cancelled");

  const failed = apply([
    { request: pending, type: "permission.required" },
    { error: "terminated", type: "run.failed" },
  ]);
  assert.equal(failed[0]?.type === "permission" && failed[0].request.state, "cancelled");

  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries: cancelled,
    isRunning: false,
    onPermissionDecision: async () => undefined,
    onToggle: () => undefined,
  }));
  assert.doesNotMatch(html, /Permission cancelled/);
  assert.doesNotMatch(html, /Permission required/);
  assert.doesNotMatch(html, /Allow once/);
});

test("a decided approval keeps its terminal state and decision time through a terminal status", () => {
  const decided = {
    action: "code" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    decidedAt: "2026-01-01T00:00:05.000Z",
    decision: "denied" as const,
    id: "permission-1",
    resource: "workspace-code",
    sessionId: "session-1",
    state: "denied" as const,
    summary: "Run Python in the Session workspace",
  };
  const entries = apply([
    { request: { ...decided, decidedAt: undefined, decision: undefined, state: "pending" }, type: "permission.required" },
    { request: decided, type: "permission.resolved" },
    { error: "terminated", type: "run.failed" },
  ]);
  assert.equal(entries[0]?.type === "permission" && entries[0].request.state, "denied");
  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    isRunning: false,
    onToggle: () => undefined,
  }));
  assert.doesNotMatch(html, /Permission denied/);
  assert.doesNotMatch(html, /Decided/);
});

test("tool completion without repeated input keeps the started arguments", () => {
  const input = "{\n  \"code\": \"print(1)\"\n}";
  const entries = apply([
    { trace: { id: "tool-1", input, name: "run_python", status: "running" }, type: "tool.started" },
    { trace: { id: "tool-1", name: "run_python", output: "stdout:\n1", status: "completed", summary: "stdout:\n1" }, type: "tool.completed" },
  ]);
  assert.equal(entries[0]?.type === "tool" && entries[0].trace.input, input);
  assert.equal(entries[0]?.type === "tool" && entries[0].trace.output, "stdout:\n1");
  assert.equal(entries[0]?.type === "tool" && entries[0].trace.status, "completed");
});

test("a stream-backed tool result renders a loading placeholder until fetched", () => {
  const entries = apply([
    { trace: { id: "tool-1", input: "{}", name: "run_python", status: "running" }, type: "tool.started" },
    {
      trace: { id: "tool-1", name: "run_python", outputChars: 20, outputStream: "tool-tool-1", status: "completed" },
      type: "tool.completed",
    },
  ]).map((entry) => entry.type === "tool" ? { ...entry, expanded: true } : entry);
  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    isRunning: false,
    onToggle: () => undefined,
  }));
  assert.match(html, /Loading the full result…/);
});

test("permission cards expose their full request in an expandable details block", () => {
  const entries = apply([{
    request: {
      action: "code",
      createdAt: "2026-01-01T00:00:00.000Z",
      executionId: "run-1",
      id: "permission-1",
      resource: "workspace-code",
      sessionId: "session-1",
      state: "pending",
      toolCallId: "call-9",
      summary: "Run Python in the Session workspace",
    },
    type: "permission.required",
  }]);
  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    isRunning: true,
    onToggle: () => undefined,
  }));
  assert.match(html, /Permission required/);
  assert.match(html, /Details/);
  assert.match(html, /Action/);
  assert.match(html, /workspace-code/);
  assert.match(html, /call-9/);
  assert.match(html, /run-1/);
});

test("the timeline approval card composes the same localized sentence as the permission panel", () => {
  const render = (request: PermissionRequest, locale: "en" | "zh-CN") => {
    const entries = apply([{ request, type: "permission.required" }]);
    return renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: locale }, createElement(RunTimeline, {
      entries,
      isRunning: true,
      onPermissionDecision: async () => undefined,
      onToggle: () => undefined,
    })));
  };
  const shell: PermissionRequest = {
    action: "code", createdAt: "2026-01-01T00:00:00.000Z", description: { kind: "shell" }, id: "permission-shell",
    resource: "workspace-code", sessionId: "session-1", state: "pending",
    summary: "Run a shell script in the Session workspace",
  };
  const chinese = render(shell, "zh-CN");
  // This card, not the permission panel, is what a running Session shows
  // (App.tsx excludes timeline requests from PermissionCards), so it has to
  // compose the sentence instead of printing the API's English `summary`.
  assert.match(chinese, /在会话工作区中运行 Shell 脚本/);
  assert.doesNotMatch(chinese, /Run a shell script/);
  assert.match(render(shell, "en"), /Run a shell script in the Session workspace/);

  const direct: PermissionRequest = {
    ...shell,
    action: "direct_code",
    description: {
      account: "user", command: "printf a\nprintf b", cwd: "", kind: "direct-host",
      runnerId: "local", target: "machine", workspaceRoot: "/workspace",
    },
    id: "permission-direct",
    summary: "DIRECT HOST EXECUTION: Runner local",
  };
  const directChinese = render(direct, "zh-CN");
  assert.match(directChinese, /直接在主机上执行/);
  assert.match(directChinese, /white-space:pre-wrap/);
  assert.match(directChinese, /命令：\nprintf a\nprintf b/, "the direct-host command keeps its newlines");
  assert.doesNotMatch(directChinese, /DIRECT HOST EXECUTION/);
});

test("a tool approval card shows the command or arguments being approved", () => {
  const render = (locale: "en" | "zh-CN") => {
    const entries = apply([{
      request: {
        action: "code" as const, createdAt: "2026-01-01T00:00:00.000Z",
        description: { detail: "rm -rf out", kind: "tool-call" as const, toolName: "run_shell" },
        id: "permission-tool", resource: "workspace-code", sessionId: "session-1", state: "pending" as const,
        summary: "run_shell: rm -rf out",
      },
      type: "permission.required" as const,
    }]);
    return renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: locale }, createElement(RunTimeline, {
      entries, isRunning: true, onPermissionDecision: async () => undefined, onToggle: () => undefined,
    })));
  };
  // run_shell approves the fixed workspace-code resource, so the command exists
  // nowhere on the request except the description detail.
  assert.match(render("zh-CN"), /在本会话中运行工具 run_shell\nrm -rf out/);
  assert.match(render("en"), /Run tool run_shell in this Session\nrm -rf out/);
});

test("structured tool arguments render as raw input text without a JSON wrapper", () => {
  const entries = apply([
    { trace: { args: { code: "print(6 * 7)" }, id: "tool-1", name: "run_python", status: "running" }, type: "tool.started" },
    { trace: { id: "tool-1", name: "run_python", outputChars: 2, outputStream: "tool-tool-1", status: "completed" }, type: "tool.completed" },
  ]).map((entry) => entry.type === "tool" ? { ...entry, expanded: true } : entry);
  assert.equal(entries[0]?.type === "tool" && entries[0].trace.args?.code, "print(6 * 7)");
  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    isRunning: false,
    onToggle: () => undefined,
  }));
  // The Input body is the code itself — no decorative {"code": ...} envelope.
  assert.match(html, />print\(6 \* 7\)<\/pre>/);
  assert.doesNotMatch(html, /&quot;code&quot;/);
  assert.match(html, /Loading the full result…/);
});

test("completed create_skill calls expose a visible review shortcut in the conversation", () => {
  const entries = apply([
    { trace: { id: "tool-1", name: "create_skill", status: "running" }, type: "tool.started" },
    { trace: { id: "tool-1", name: "create_skill", status: "completed", summary: "Draft created" }, type: "tool.completed" },
    { delta: "The Skill draft is ready.", type: "assistant.delta" },
  ]);
  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    footer: createElement("small", null, "Usage summary"),
    isRunning: false,
    onOpenSkillReviews: () => undefined,
    onToggle: () => undefined,
  }));

  assert.match(html, /skill-review-timeline-cta/);
  assert.match(html, /Skill draft ready for review/);
  assert.match(html, />Review Skill</);
  assert.ok(html.indexOf("Review Skill") > html.indexOf("The Skill draft is ready."));
  assert.ok(html.indexOf("Review Skill") > html.indexOf("Usage summary"));
});

test("create_skill review shortcuts retain the generated Skill identity", () => {
  assert.equal(skillDraftNameFromTrace({
    args: { name: "ppt-analyzer" },
    id: "tool-1",
    name: "create_skill",
    status: "completed",
  }), "ppt-analyzer");
  assert.equal(skillDraftNameFromTrace({
    id: "tool-2",
    input: JSON.stringify({ name: "historical-skill" }),
    name: "create_skill",
    status: "completed",
  }), "historical-skill");
});

test("an approval policy switch stays on the timeline between the steps it separates", () => {
  const entries = apply([
    { trace: { id: "tool-1", name: "run_python", status: "running" }, type: "tool.started" },
    { trace: { id: "tool-1", name: "run_python", status: "completed", summary: "step 1" }, type: "tool.completed" },
    {
      approvalMode: "always_allow",
      permissionEpochId: "epoch-2",
      previousApprovalMode: "ask_for_dangerous",
      type: "session.approval_mode.changed",
    },
    { trace: { id: "tool-2", name: "run_python", status: "running" }, type: "tool.started" },
    { trace: { id: "tool-2", name: "run_python", status: "completed", summary: "step 2" }, type: "tool.completed" },
  ]);

  assert.deepEqual(entries.map((entry) => entry.type), ["tool", "approval-mode", "tool"]);
  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    isRunning: false,
    onToggle: () => undefined,
  }));
  assert.match(html, /Approval policy changed from “Ask for dangerous actions” to “Always allow”/);
});

test("replaying the same approval switch does not stack duplicate timeline records", () => {
  const change: RunStreamEvent = {
    approvalMode: "ask_for_dangerous",
    permissionEpochId: "epoch-3",
    previousApprovalMode: "always_allow",
    type: "session.approval_mode.changed",
  };
  const entries = apply([change, change]);

  assert.deepEqual(entries.map((entry) => entry.type), ["approval-mode"]);
  assert.equal(entries[0]?.type === "approval-mode" && entries[0].approvalMode, "ask_for_dangerous");
});

test("an auto-approved sandbox network grant is one replayed record that names its hosts", () => {
  const event: RunStreamEvent = {
    agentId: "main",
    authorizationId: "authorization-1",
    executionId: "run-1",
    hosts: ["pubmed.ncbi.nlm.nih.gov:443", "eutils.ncbi.nlm.nih.gov:443"],
    purpose: "Retrieve requested PubMed records",
    runId: "run-1",
    runnerId: "local",
    scope: "execution",
    source: "always_allow",
    type: "permission.auto_authorized",
  };
  // A live event and its replay are the same authorization, not two grants.
  const entries = apply([event, event]);
  assert.deepEqual(entries.map((entry) => entry.type), ["network-authorization"]);
  assert.equal(entries[0]?.type === "network-authorization" && entries[0].hosts.length, 2);

  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    isRunning: false,
    onToggle: () => undefined,
  }));
  assert.match(html, /Full access auto-approved sandbox network access/);
  assert.match(html, /pubmed\.ncbi\.nlm\.nih\.gov:443/);
  assert.match(html, /eutils\.ncbi\.nlm\.nih\.gov:443/);
  assert.match(html, /this execution only/);
  // The wrap lives in the stylesheet, so the markup is what has to carry its
  // class: without it the generic single-line boundary note ellipsises the
  // hosts and the scope away, and every other assertion here still passes.
  assert.match(html, /class="boundary-note process-notice network-authorization"/);
});

test("an Auto approval without a card is one replayed line naming the action and reason", () => {
  const event: RunStreamEvent = {
    action: "code",
    agentId: "main",
    authorizationId: "authorization-auto-1",
    executionId: "run-2",
    reason: "The command only reads files in the session workspace.",
    resource: "workspace-code",
    runId: "run-2",
    scope: "execution",
    source: "auto",
    type: "permission.auto_authorized",
  };
  const entries = apply([event, event]);
  assert.deepEqual(entries.map((entry) => entry.type), ["auto-approved"]);
  assert.equal(entries[0]?.type === "auto-approved" && entries[0].action, "code");
  assert.equal(entries[0]?.type === "auto-approved" && entries[0].reason,
    "The command only reads files in the session workspace.");

  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    isRunning: false,
    onToggle: () => undefined,
  }));
  assert.match(html, /class="boundary-note process-notice auto-approved"/);
  assert.match(html, /Auto approve allowed/);
  assert.match(html, /The command only reads files in the session workspace\./);
  // `workspace-code` is the resource every shell decision carries; printing it
  // would show an internal class name instead of telling the reader anything.
  assert.doesNotMatch(html, /workspace-code/);
});

test("an Auto-approved public fetch names its origin", () => {
  const entries = apply([{
    action: "host",
    agentId: "main",
    authorizationId: "authorization-auto-2",
    executionId: "run-3",
    reason: "Public web fetch; private and metadata addresses are rejected before the request.",
    resource: "https://pubmed.ncbi.nlm.nih.gov",
    runId: "run-3",
    scope: "execution",
    source: "auto",
    type: "permission.auto_authorized",
  }]);
  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    isRunning: false,
    onToggle: () => undefined,
  }));
  assert.match(html, /<code>https:\/\/pubmed\.ncbi\.nlm\.nih\.gov<\/code>/);
});

test("an approval switch between deltas of one response keeps a single markdown container", () => {
  // Issue #76 方式 B：同一次模型响应的两个 delta 之间插入审批切换。
  const entries = apply([
    { responseId: "response-1", turn: 1, type: "assistant.response.started" },
    { delta: "3. **", responseId: "response-1", type: "assistant.delta" },
    {
      approvalMode: "always_allow",
      permissionEpochId: "epoch-2",
      previousApprovalMode: "ask_for_dangerous",
      type: "session.approval_mode.changed",
    },
    { delta: "科研脚本** — 完成", responseId: "response-1", type: "assistant.delta" },
  ]);

  const answers = entries.filter((entry) => entry.type === "assistant");
  assert.equal(answers.length, 1, "identity-carrying deltas of one response never split");
  assert.equal(answers[0]?.type === "assistant" && answers[0].content, "3. **科研脚本** — 完成");
  assert.equal(answers[0]?.type === "assistant" && answers[0].id, "answer-1");
  assert.deepEqual(entries.map((entry) => entry.type), ["assistant", "approval-mode"],
    "the audit card stays after the container it interrupted");

  const html = renderToStaticMarkup(createElement(RunTimeline, {
    entries,
    isRunning: true,
    onToggle: () => undefined,
  }));
  assert.equal((html.match(/message assistant streaming/g) ?? []).length, 1);
  assert.match(html, /<strong>科研脚本<\/strong>/);
  assert.match(html, /Approval policy changed/);
});

test("bypass events between identity deltas never split the response container", () => {
  // 第 7 节矩阵：同一 responseId 的正文间插入权限请求、未知 resolved、
  // 新子任务和审批切换，正文仍是一个 entry，旁路卡片都保留。
  const entries = apply([
    { delta: "Before ", responseId: "response-7", type: "assistant.delta" },
    {
      request: {
        action: "code",
        createdAt: "2026-01-01T00:00:00.000Z",
        id: "permission-1",
        resource: "workspace-code",
        sessionId: "session-1",
        state: "pending",
        summary: "Run Python",
      },
      type: "permission.required",
    },
    { subagent: timelineSubagent("lane-a", "2026-01-01T00:00:01.000Z"), type: "subagent.updated" },
    {
      approvalMode: "always_allow",
      permissionEpochId: "epoch-2",
      previousApprovalMode: "ask_for_dangerous",
      type: "session.approval_mode.changed",
    },
    { delta: "after", responseId: "response-7", type: "assistant.delta" },
  ]);

  const answers = entries.filter((entry) => entry.type === "assistant");
  assert.equal(answers.length, 1);
  assert.equal(answers[0]?.type === "assistant" && answers[0].content, "Before after");
  assert.equal(answers[0]?.type === "assistant" && answers[0].responseId, "response-7",
    "the container keeps the position of its first delta");
  assert.deepEqual(entries.map((entry) => entry.type), ["assistant", "permission", "subagents", "approval-mode"]);
});

test("different response identities stay separate answers in one run", () => {
  const entries = apply([
    { delta: "First answer.", responseId: "response-1", type: "assistant.delta" },
    { responseId: "response-1", turn: 1, type: "assistant.response.settled" },
    { trace: { id: "tool-1", name: "run_python", status: "running" }, type: "tool.started" },
    { trace: { id: "tool-1", name: "run_python", status: "completed", summary: "42" }, type: "tool.completed" },
    { responseId: "response-2", turn: 2, type: "assistant.response.started" },
    { delta: "Second answer.", responseId: "response-2", type: "assistant.delta" },
  ]);

  const answers = entries.filter((entry) => entry.type === "assistant");
  assert.equal(answers.length, 2);
  assert.equal(answers[0]?.type === "assistant" && answers[0].content, "First answer.");
  assert.equal(answers[1]?.type === "assistant" && answers[1].content, "Second answer.");
  assert.deepEqual(entries.map((entry) => entry.type), ["assistant", "tool", "assistant"]);
});

test("a snapshot replaces the response container instead of concatenating", () => {
  const entries = apply([
    { delta: "Partial", responseId: "response-1", type: "assistant.delta" },
    { content: "Full answer.", responseId: "response-1", type: "assistant.snapshot" },
    { delta: " Continued.", responseId: "response-1", type: "assistant.delta" },
    { responseId: "response-1", turn: 1, type: "assistant.response.settled" },
  ]);

  const answers = entries.filter((entry) => entry.type === "assistant");
  assert.equal(answers.length, 1);
  assert.equal(answers[0]?.type === "assistant" && answers[0].content, "Full answer. Continued.");
  assert.equal(answers[0]?.type === "assistant" && answers[0].streaming, false,
    "settled clears the streaming cursor even while the run continues");
});

test("an identity thinking card survives bypass events and closes on the response lifecycle", () => {
  const streamingEvents: RunStreamEvent[] = [
    { phase: "thinking", turn: 1, type: "agent.phase" },
    { responseId: "response-1", turn: 1, type: "assistant.response.started" },
    { delta: "Reasoning so far", responseId: "response-1", turn: 1, type: "assistant.thinking.delta" },
    {
      approvalMode: "always_allow",
      permissionEpochId: "epoch-2",
      previousApprovalMode: "ask_for_dangerous",
      type: "session.approval_mode.changed",
    },
    { delta: "More reasoning", responseId: "response-1", turn: 1, type: "assistant.thinking.delta" },
  ];
  const entries = apply(streamingEvents);

  const thinking = entries.filter((entry) => entry.type === "thinking");
  assert.equal(thinking.length, 1, "the approval switch does not split same-response thinking");
  assert.equal(thinking[0]?.type === "thinking" && thinking[0].status, "running",
    "the switch does not fake the reasoning's end either");
  assert.equal(thinking[0]?.type === "thinking" && thinking[0].content, "Reasoning so farMore reasoning");
  assert.equal(thinking[0]?.type === "thinking" && thinking[0].responseId, "response-1",
    "response.started adopted the agent.phase placeholder");

  const settled = apply([...streamingEvents, {
    responseId: "response-1",
    turn: 1,
    type: "assistant.response.settled",
  }]);
  const settledThinking = settled.filter((entry) => entry.type === "thinking");
  assert.equal(settledThinking.length, 1);
  assert.equal(settledThinking[0]?.type === "thinking" && settledThinking[0].status, "completed",
    "the response lifecycle closes its own thinking");
});

test("a settled empty thinking placeholder is dropped rather than rendering an empty card", () => {
  const entries = apply([
    { phase: "thinking", turn: 1, type: "agent.phase" },
    { responseId: "response-1", turn: 1, type: "assistant.response.started" },
    { responseId: "response-1", turn: 1, type: "assistant.response.settled" },
    { responseId: "response-2", turn: 1, type: "assistant.response.started" },
    { delta: "Recovered answer.", responseId: "response-2", type: "assistant.delta" },
  ]);

  assert.deepEqual(entries.map((entry) => entry.type), ["assistant"],
    "the overflow-retry attempt leaves no empty thinking wedge and no split text");
  assert.equal(entries[0]?.type === "assistant" && entries[0].content, "Recovered answer.");
});

test("legacy deltas around an approval switch still repair to one container", () => {
  // 旧记录无 responseId：兼容分支只跳过尾部审批提示修复已知历史缺陷。
  const entries = apply([
    { delta: "3. **", type: "assistant.delta" },
    {
      approvalMode: "always_allow",
      permissionEpochId: "epoch-2",
      previousApprovalMode: "ask_for_dangerous",
      type: "session.approval_mode.changed",
    },
    { delta: "科研脚本**", type: "assistant.delta" },
  ]);

  const answers = entries.filter((entry) => entry.type === "assistant");
  assert.equal(answers.length, 1);
  assert.equal(answers[0]?.type === "assistant" && answers[0].content, "3. **科研脚本**");
  assert.deepEqual(entries.map((entry) => entry.type), ["assistant", "approval-mode"]);
});

test("legacy deltas keep stopping at a real boundary after an approval switch", () => {
  const entries = apply([
    { delta: "First answer.", type: "assistant.delta" },
    {
      approvalMode: "always_allow",
      permissionEpochId: "epoch-2",
      previousApprovalMode: "ask_for_dangerous",
      type: "session.approval_mode.changed",
    },
    { trace: { id: "tool-1", name: "run_python", status: "completed", summary: "42" }, type: "tool.completed" },
    { delta: "Second answer.", type: "assistant.delta" },
  ]);

  const answers = entries.filter((entry) => entry.type === "assistant");
  assert.equal(answers.length, 2, "a tool card is still a real boundary for legacy events");
  assert.equal(answers[1]?.type === "assistant" && answers[1].content, "Second answer.");
});

test("response identity preserves Markdown across each kind of inserted process entry", () => {
  const inserted: RunStreamEvent[] = [
    { type: "permission.resolved", request: { action: "code", createdAt: "2026-01-01T00:00:00Z", id: "resolved", resource: "workspace", sessionId: "session-1", state: "allowed", summary: "Allowed" } },
    { type: "tool.started", trace: { id: "started", name: "run_python", status: "running" } },
    { type: "tool.completed", trace: { id: "finished", name: "run_python", status: "completed" } },
    { type: "subagent.updated", subagent: timelineSubagent("lane", "2026-01-01T00:00:00Z") },
    { type: "session.approval_mode.changed", approvalMode: "always_allow", previousApprovalMode: "ask_for_dangerous", permissionEpochId: "epoch" },
  ];
  const markdown = [
    ["1. first\n2. **", "second**", /<strong>second<\/strong>/],
    ["```python\nprint(", "42)\n```", /language-python/],
    ["| Name | Value |\n| --- | --- |\n| Test | ", "42 |", /<td>42<\/td>/],
  ] as const;
  for (const event of inserted) {
    for (const [prefix, suffix, rendered] of markdown) {
      const entries = apply([
        { type: "assistant.delta", responseId: "one", delta: prefix }, event,
        { type: "assistant.delta", responseId: "one", delta: suffix },
      ]);
      const answers = entries.filter((entry) => entry.type === "assistant");
      assert.equal(answers.length, 1, event.type);
      assert.equal(answers[0]!.content, prefix + suffix);
      assert.equal(entries.length, 2, "the process entry is retained");
      const html = renderToStaticMarkup(createElement(RunTimeline, { entries, isRunning: true, onToggle: () => undefined }));
      assert.match(html, rendered);
      assert.equal((html.match(/class="cursor"/g) ?? []).length, 1);
      const settled = reduceRunTimeline(entries, { type: "assistant.response.settled", responseId: "one", turn: 1 });
      assert.doesNotMatch(renderToStaticMarkup(createElement(RunTimeline, { entries: settled, isRunning: true, onToggle: () => undefined })), /class="cursor"/);
    }
  }
});

test("empty thinking and hidden tools do not merge different model responses", () => {
  const entries = apply([
    { type: "assistant.delta", responseId: "one", delta: "First" },
    { type: "assistant.response.settled", responseId: "one", turn: 1 },
    { type: "tool.started", trace: { id: "graph", name: "query_graph", status: "running" } },
    { type: "tool.completed", trace: { id: "graph", name: "query_graph", status: "completed" } },
    { type: "agent.phase", turn: 2, phase: "thinking" },
    { type: "assistant.response.started", responseId: "two", turn: 2 },
    { type: "assistant.delta", responseId: "two", delta: "Second" },
    { type: "assistant.response.settled", responseId: "two", turn: 2 },
  ]);
  assert.deepEqual(entries.map((entry) => entry.type), ["assistant", "assistant"]);
  assert.deepEqual(entries.flatMap((entry) => entry.type === "assistant" ? [entry.content] : []), ["First", "Second"]);
});

test("declare_claims_batch is hidden from the timeline like declare_claim", () => {
  const entries = apply([
    { type: "tool.started", trace: { id: "batch", name: "declare_claims_batch", status: "running" } },
    { type: "tool.completed", trace: { id: "batch", name: "declare_claims_batch", status: "completed" } },
  ]);
  assert.deepEqual(entries, []);
});

test("legacy continuation never overwrites an identified response", () => {
  const entries = apply([
    { type: "assistant.delta", responseId: "one", delta: "Identified" },
    { type: "session.approval_mode.changed", approvalMode: "always_allow", previousApprovalMode: "ask_for_dangerous", permissionEpochId: "epoch" },
    { type: "assistant.snapshot", content: "Legacy" },
    { type: "assistant.delta", delta: " continued" },
  ]);
  assert.deepEqual(entries.flatMap((entry) => entry.type === "assistant" ? [entry.content] : []), ["Identified", "Legacy continued"]);
});

test("legacy snapshots keep one answer and a cursor across repeated approval switches", () => {
  const change: RunStreamEvent = { type: "session.approval_mode.changed", approvalMode: "always_allow", previousApprovalMode: "ask_for_dangerous", permissionEpochId: "epoch" };
  const entries = apply([
    { type: "assistant.snapshot", content: "Partial" }, change, change,
    { ...change, permissionEpochId: "epoch-2", approvalMode: "ask_for_dangerous", previousApprovalMode: "always_allow" },
    { type: "assistant.snapshot", content: "Complete" },
  ]);
  assert.deepEqual(entries.map((entry) => entry.type), ["assistant", "approval-mode", "approval-mode"]);
  assert.equal(entries[0]?.type === "assistant" && entries[0].content, "Complete");
  assert.match(renderToStaticMarkup(createElement(RunTimeline, { entries, isRunning: true, onToggle: () => undefined })), /class="cursor"/);
});

test("MCP omissions remain visible on timeline replay without an agent tool call", () => {
  const entries = apply([{ type: "mcp.readiness", agentId: "literature-child", summary: "arxiv unavailable; omitted tools: search" },
    { type: "assistant.snapshot", content: "Continuing unrelated work" }]);
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.type, "mcp-readiness");
  assert.match(JSON.stringify(entries), /literature-child.*arxiv unavailable/);
});

test("MCP warning JSX preserves main and child source diagnostics after assistant snapshots", () => {
  const entries = apply([
    {type: "mcp.readiness", summary: "arxiv: unavailable; omitted tools: search.\npubmed: degraded; omitted tools: download."},
    {type: "mcp.readiness", agentId: "child", summary: "custom: unavailable; no tools injected."},
    {type: "assistant.snapshot", content: "Continuing unrelated work"},
  ]);
  const html = renderToStaticMarkup(createElement(RunTimeline, {entries, isRunning: false, onToggle: () => undefined}));
  assert.equal((html.match(/class="boundary-note process-notice"/g) ?? []).length, 2);
  assert.match(html, /white-space:pre-line/);
  assert.match(html, /MCP \(main\): arxiv: unavailable; omitted tools: search\./);
  assert.match(html, /pubmed: degraded; omitted tools: download\./);
  assert.match(html, /MCP \(child\): custom: unavailable; no tools injected\./);
  assert.match(html, /Continuing unrelated work/);
});


test("research task headers stay concise, collapsed, and retain explicit expansion", () => {
  const trace = { id: "clinical", name: "task", status: "running" as const,
    args: { description: "PubMed search: CRISPR SCD clinical", prompt: "PRIVATE_LONG_PROMPT subagents/uuid" } };
  const entries = apply([{ type: "tool.started", trace }]);
  assert.equal(entries[0]?.type === "tool" && entries[0].expanded, false);
  const html = renderToStaticMarkup(createElement(RunTimeline, { entries, isRunning: true, onToggle() {} }));
  const header = html.match(/<summary[^>]*>([\s\S]*?)<\/summary>/)?.[1] ?? "";
  assert.match(header, /PubMed search: CRISPR SCD clinical/);
  assert.doesNotMatch(header, /PRIVATE_LONG_PROMPT|subagents/);
  const expanded = entries.map(entry => entry.type === "tool" ? { ...entry, expanded: true, userExpanded: true } : entry);
  const failed = reduceRunTimeline(expanded, { type: "tool.completed",
    trace: { id: trace.id, name: trace.name, status: "failed", summary: "PubMed source unavailable: network denied" } });
  assert.equal(failed[0]?.type === "tool" && failed[0].expanded, true);
  const failedHtml = renderToStaticMarkup(createElement(RunTimeline, { entries: failed, isRunning: false, onToggle() {} }));
  assert.match(failedHtml, /timeline-failure-summary">PubMed source unavailable: network denied/);
  assert.match(failedHtml, /PubMed search: CRISPR SCD clinical/);
});


test("live output is bounded and failures remain visible before tool completion", () => {
  let entries = apply([{ type: "tool.started", trace: { id: "shell", name: "run_shell", args: { command: "collect papers" }, status: "running" } }]);
  entries = reduceRunTimeline(entries, { type: "tool.output", toolCallId: "shell", chunk: "first\nsecond\n" + "middle\n".repeat(100) + "Error: source unavailable\n" });
  entries = reduceRunTimeline(entries, { type: "tool.output", toolCallId: "shell", chunk: "Trying another source" });
  const tool = entries[0];
  assert.ok(tool?.type === "tool");
  assert.equal(tool.trace.status, "running");
  assert.equal(tool.trace.outputStream, "tool-shell");
  assert.ok(tool.trace.outputChars! > tool.preview!.length);
  assert.ok(tool.preview!.split("\n").length <= 5);
  assert.match(tool.preview!, /first/);
  assert.match(tool.preview!, /Trying another source/);
  const html = renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: "en" }, createElement(RunTimeline, { entries, isRunning: true, onToggle() {} })));
  const summary = html.slice(html.indexOf('<summary>'), html.indexOf('</summary>'));
  assert.match(summary, /Error: source unavailable/);
  assert.match(summary, /collect papers/);
  assert.doesNotMatch(html, /<details[^>]* open/);
});

test("reasoning status changes headings without expanding the full deliberation", () => {
  let entries = apply([{ type: "assistant.thinking.delta", turn: 1, delta: "**Searching PubMed**\nPrivate reasoning text" }]);
  entries = reduceRunTimeline(entries, { type: "assistant.thinking.delta", turn: 1, delta: "\n**Synthesizing 5 papers**\nMore reasoning" });
  const entry = entries[0];
  assert.ok(entry?.type === "thinking");
  assert.equal(entry.expanded, false);
  assert.match(entry.content, /Private reasoning text/);
  const html = renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: "en" }, createElement(RunTimeline, { entries, isRunning: true, onToggle() {} })));
  const summary = html.slice(html.indexOf('<summary>'), html.indexOf('</summary>'));
  assert.match(summary, /Synthesizing 5 papers/);
  assert.doesNotMatch(summary, /Private reasoning|More reasoning/);
});

test("exploration bursts coalesce while failures and narrative keep their own positions", () => {
  const entries = apply([
    { type: "tool.started", trace: { id: "a", name: "search_pubmed", args: { query: "clinical CRISPR" }, status: "running" } },
    { type: "tool.completed", trace: { id: "a", name: "search_pubmed", status: "completed", summary: "5 papers found" } },
    { type: "tool.started", trace: { id: "b", name: "read_file", status: "running" } },
    { type: "tool.started", trace: { id: "c", name: "search_arxiv", status: "running" } },
    { type: "tool.completed", trace: { id: "c", name: "search_arxiv", status: "failed", summary: "Network unavailable" } },
    { type: "assistant.delta", delta: "Synthesizing the available evidence" },
  ]);
  const html = renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: "en" }, createElement(RunTimeline, { entries, isRunning: true, onToggle() {} })));
  assert.match(html, /Exploring · 2 activities/);
  assert.equal((html.match(/timeline-exploration/g) ?? []).length, 1);
  assert.ok(html.indexOf('Network unavailable') > html.indexOf('timeline-exploration'));
  assert.match(html, /Synthesizing the available evidence/);
  assert.match(html, /5 papers found/);
});


test("expanded live tools load the full child transcript and refresh it on completion", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let entries = apply([
    { type: "tool.started", trace: { id: "live", name: "run_shell", status: "running" } },
    { type: "tool.output", toolCallId: "live", chunk: "short preview" },
  ]).map(entry => entry.type === "tool" ? { ...entry, expanded: true, userExpanded: true } : entry);
  const loads: string[] = [];
  const onLoadToolOutput = async (trace: { status: string }) => {
    loads.push(trace.status);
    return trace.status === "running" ? "full live transcript" : "full final transcript";
  };
  const view = () => createElement(LocaleProvider, { initialLocale: "en" }, createElement(RunTimeline, { entries, isRunning: true, onToggle() {}, onLoadToolOutput }));
  let renderer: ReactTestRenderer;
  await act(async () => { renderer = create(view()); });
  assert.deepEqual(loads, ["running"]);
  assert.match(JSON.stringify(renderer!.toJSON()), /full live transcript/);
  entries = reduceRunTimeline(entries, { type: "tool.completed", trace: { id: "live", name: "run_shell", status: "completed", outputStream: "tool-live", outputChars: 100 } });
  await act(async () => { renderer!.update(view()); });
  assert.deepEqual(loads, ["running", "completed"]);
  assert.match(JSON.stringify(renderer!.toJSON()), /full final transcript/);
  await act(async () => { renderer!.unmount(); });
});


test("successful tools clear output keyword warnings and rejoin exploration", () => {
  for (const name of ["read_file", "search_pubmed", "run_shell"]) {
    let entries = apply([
      { type: "tool.started", trace: { id: "a", name: "read_file", status: "running" } },
      { type: "tool.completed", trace: { id: "a", name: "read_file", status: "completed" } },
      { type: "tool.started", trace: { id: "b", name, status: "running" } },
      { type: "tool.output", toolCallId: "b", chunk: "Error: quoted log contents" },
      { type: "tool.completed", trace: { id: "b", name, status: "completed" } },
    ]);
    // Late output must not override a successful terminal status either.
    entries = reduceRunTimeline(entries, { type: "tool.output", toolCallId: "b", chunk: "\nFailed to converge: quoted paper" });
    const html = renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: "en" }, createElement(RunTimeline, { entries, isRunning: false, onToggle() {} })));
    assert.doesNotMatch(html, /timeline-failure-summary/);
    assert.match(html, /quoted log contents/);
    if (name !== "run_shell") assert.match(html, /Explored · 2 activities/);
    const failed = reduceRunTimeline(entries, { type: "tool.completed", trace: { id: "b", name, status: "failed", summary: "Source unavailable" } });
    const failedHtml = renderToStaticMarkup(createElement(RunTimeline, { entries: failed, isRunning: false, onToggle() {} }));
    assert.match(failedHtml, /timeline-failure-summary">Source unavailable/);
  }
});

test("plain reasoning uses a finished fallback after its response closes", () => {
  for (const locale of ["en", "zh-CN"] as const) {
    let entries = apply([{ type: "assistant.thinking.delta", turn: 2, delta: "Plain private reasoning" }]);
    const render = () => renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: locale }, createElement(RunTimeline, { entries, isRunning: true, onToggle() {} })));
    assert.match(render(), locale === "en" ? /Thinking/ : /思考中/);
    entries = reduceRunTimeline(entries, { type: "assistant.delta", delta: "Research complete" });
    const html = render();
    assert.match(html, locale === "en" ? /Thought process · turn 2/ : /思考过程 · 第 2 轮/);
    assert.doesNotMatch(html, locale === "en" ? />Thinking</ : /思考中/);
    assert.doesNotMatch(html, /<details[^>]* open/);
  }
});


test("expanded streaming transcripts coalesce bursts, flush trailing output and cancel on collapse", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let entries = apply([
    { type: "tool.started", trace: { id: "burst", name: "run_shell", status: "running" } },
    { type: "tool.output", toolCallId: "burst", chunk: "first" },
  ]).map(entry => entry.type === "tool" ? { ...entry, expanded: true } : entry);
  const loads: number[] = [];
  const onLoadToolOutput = async (trace: { outputChars?: number }) => { loads.push(trace.outputChars ?? 0); return "transcript"; };
  const view = () => createElement(RunTimeline, { entries, isRunning: true, onToggle() {}, onLoadToolOutput });
  let renderer: ReactTestRenderer;
  await act(async () => { renderer = create(view()); });
  for (let i = 0; i < 20; i++) {
    entries = reduceRunTimeline(entries, { type: "tool.output", toolCallId: "burst", chunk: "x" });
    await act(async () => { renderer!.update(view()); });
  }
  assert.deepEqual(loads, [5]);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1100)); });
  assert.deepEqual(loads, [5, 25], "last revision loads even after the producer goes quiet");
  entries = reduceRunTimeline(entries, { type: "tool.output", toolCallId: "burst", chunk: "pending" });
  await act(async () => { renderer!.update(view()); });
  entries = entries.map(entry => entry.type === "tool" ? { ...entry, expanded: false } : entry);
  await act(async () => { renderer!.update(view()); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1100)); });
  assert.equal(loads.length, 2);
  await act(async () => { renderer!.unmount(); });
});

test("a failed summary without output appears only once in the collapsed card", () => {
  const entries = apply([{ type: "tool.completed", trace: { id: "failed", name: "search", status: "failed", summary: "Source unavailable" } }]);
  const html = renderToStaticMarkup(createElement(RunTimeline, { entries, isRunning: false, onToggle() {} }));
  assert.equal((html.split("</summary>")[0]!.match(/Source unavailable/g) ?? []).length, 1);
});

test("restarted and identified reasoning retain explicit disclosure choices", () => {
  const phase = { type: "agent.phase", phase: "thinking", turn: 1 } as const;
  let entries = apply([phase, { type: "assistant.thinking.delta", turn: 1, delta: "**Searching**" }]);
  entries = reduceRunTimeline(entries, phase);
  assert.equal(entries[0]?.type === "thinking" && entries[0].expanded, false);
  entries = entries.map(entry => entry.type === "thinking" ? { ...entry, expanded: true, userExpanded: true } : entry);
  entries = reduceRunTimeline(entries, phase);
  assert.equal(entries[0]?.type === "thinking" && entries[0].expanded, true);
  let identified = apply([{ type: "assistant.thinking.delta", turn: 2, responseId: "r", delta: "**Searching**" }]);
  assert.equal(identified[0]?.type === "thinking" && identified[0].expanded, false);
  identified = reduceRunTimeline(identified, { type: "assistant.thinking.delta", turn: 2, responseId: "r", delta: " more" });
  assert.equal(identified[0]?.type === "thinking" && identified[0].content, "**Searching** more");
  assert.equal(identified[0]?.type === "thinking" && identified[0].expanded, false);
});

test("cancellation retains source warnings while success alone clears them", () => {
  const running = apply([
    { type: "tool.started", trace: { id: "cancel", name: "run_shell", status: "running", args: { command: "search" } } },
    { type: "tool.output", toolCallId: "cancel", chunk: "Error: connector unavailable" },
  ]);
  let entries = reduceRunTimeline(running, { type: "run.cancelled", runId: "fixture", reason: "Cancelled by user" });
  assert.equal(entries[0]?.type === "tool" && entries[0].liveFailure, "Error: connector unavailable");
  const html = renderToStaticMarkup(createElement(RunTimeline, { entries, isRunning: false, onToggle() {} }));
  assert.match(html, /timeline-failure-summary/);
  entries = reduceRunTimeline(running, { type: "tool.completed", trace: { id: "cancel", name: "run_shell", status: "completed" } });
  assert.equal(entries[0]?.type === "tool" && entries[0].liveFailure, undefined);
});

test("exploration summaries handle empty evidence and zero returned papers", () => {
  const render = (entries: RunTimelineEntry[]) => renderToStaticMarkup(createElement(RunTimeline, { entries, isRunning: true, onToggle() {} }));
  const entries = apply([
    { type: "tool.started", trace: { id: "one", name: "read_file", status: "running" } },
    { type: "tool.started", trace: { id: "two", name: "search_pubmed", status: "running" } },
  ]);
  assert.doesNotMatch(render(entries), /timeline-evidence/);
  const count = entries.map(entry => entry.type === "tool" && entry.trace.id === "two" ? { ...entry, paperCount: 0 } : entry);
  assert.match(render(count), /0 papers returned/);
  const summary = entries.map(entry => entry.type === "tool" && entry.trace.id === "two" ? { ...entry, trace: { ...entry.trace, summary: "Search accepted" } } : entry);
  assert.match(render(summary), /Search accepted/);
  const emptyTask = apply([{ type: "tool.started", trace: { id: "task", name: "task", status: "running" } }]);
  assert.doesNotMatch(render(emptyTask), /timeline-evidence/);
});

test("an expanded stream with no recorded length tolerates an absent full transcript", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const entries: RunTimelineEntry[] = [{ id: "tool-empty", type: "tool", expanded: true,
    trace: { id: "empty", name: "run_shell", status: "running", outputStream: "tool-empty" } }];
  let loads = 0;
  let renderer: ReactTestRenderer;
  await act(async () => { renderer = create(createElement(RunTimeline, { entries, isRunning: true, onToggle() {},
    onLoadToolOutput: async () => { loads++; return undefined; },
  })); });
  assert.equal(loads, 1, "an empty result records the revision instead of creating a refetch loop");
  await act(async () => { renderer!.unmount(); });
});

test("persisted evidence and counts render identically in standalone cards and Explored groups", () => {
  const render=(entries:RunTimelineEntry[])=>renderToStaticMarkup(createElement(RunTimeline,{entries,isRunning:false,onToggle(){}}));
  const shell=apply([{type:"tool.completed",trace:{id:"shell",name:"run_shell",status:"completed",preview:"first\nsecond\n…\nlast",outputStream:"tool-shell"}}]);
  assert.match(render(shell),/first\nsecond\n…\nlast/);
  const search=(id:string,paperCount?:number,preview?:string):RunStreamEvent=>({type:"tool.completed",trace:{id,name:"search_pubmed",status:"completed",...(paperCount!==undefined?{paperCount}:{}),...(preview!==undefined?{preview}:{}),outputStream:`tool-${id}`}});
  assert.match(render(apply([search("one",0)])),/0 papers returned/);
  const grouped=render(apply([search("one",2),search("two",0)]));
  assert.match(grouped,/Explored/);
  assert.match(grouped.split("<\/summary>")[0]!,/0 papers returned/);
  assert.match(render(apply([search("one"),search("two",undefined,"Retrieved clinical evidence")])),/Retrieved clinical evidence/);
});

test("reopening a reasoning placeholder preserves earlier narrative and expansion choices", () => {
  let entries=apply([{type:"assistant.delta",delta:"Research begins"},{type:"agent.phase",phase:"thinking",turn:1},{type:"assistant.thinking.delta",turn:1,delta:"**Searching**"}]);
  entries=reduceRunTimeline(entries,{type:"agent.phase",phase:"thinking",turn:1});
  assert.equal(entries[0]?.type==="assistant"&&entries[0].content,"Research begins");
  assert.equal(entries[1]?.type==="thinking"&&entries[1].expanded,false);
});

for (const [locale, label] of [["en", "Sandbox network access"], ["zh-CN", "沙箱网络访问"]] as const) {
  test(`live timeline network permission localizes scope and keeps its digest in closed Details (${locale})`, () => {
    const resource = "sandbox-network:" + "a".repeat(64);
    const entries = apply([{ type: "permission.required", request: {
      id: "network-permission", action: "sandbox_network", resource, sessionId: "session-1", state: "pending",
      createdAt: "2026-10-18T10:00:00.000Z",
      // The API sends the consent as fields; the card composes the sentence from them in the reader's language.
      description: { hosts: ["eutils.ncbi.nlm.nih.gov:443"], kind: "network", purpose: "Retrieve requested PubMed records.", runnerId: "local" },
      summary: "Sandbox network on local for this Agent run: eutils.ncbi.nlm.nih.gov:443. Purpose: Retrieve requested PubMed records.",
    } }]);
    const html = renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: locale }, createElement(RunTimeline, {
      entries, isRunning: true, onToggle() {}, onPermissionDecision: async () => {},
    })));
    const collapsed = html.replace(/<details\b[\s\S]*?<\/details>/g, "");
    assert.match(collapsed, /eutils\.ncbi\.nlm\.nih\.gov:443/);
    assert.match(collapsed, /Retrieve requested PubMed records/);
    assert.ok(collapsed.includes(`<span class="eyebrow">${label}</span>`));
    assert.ok(!collapsed.includes(resource), "opaque scope is not exposed in the collapsed card");
    assert.match(html, /<details class="permission-details">/);
    assert.ok(html.includes(`<dd><code>${label}</code></dd>`), "Details action is localized");
    assert.equal(html.split(resource).length - 1, 1, "resource remains available once in Details");
    assert.ok(!html.includes("sandbox_network"));
  });
}

for (const [locale, allowLabel] of [["en", "Allow these hosts for this run"], ["zh-CN", "本次运行允许这些主机"]] as const) {
  test(`the live timeline network card offers its grant by host scope (${locale})`, () => {
    const entries = apply([{ type: "permission.required", request: {
      id: "network-actions", action: "sandbox_network", resource: "sandbox-network:" + "a".repeat(64),
      sessionId: "session-1", state: "pending", createdAt: "2026-10-18T10:00:00.000Z",
      summary: "Sandbox network on local for this Agent run: eutils.ncbi.nlm.nih.gov:443.",
    } }]);
    const html = renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: locale }, createElement(RunTimeline, {
      entries, isRunning: true, onToggle() {}, onPermissionDecision: async () => {},
    })));
    assert.ok(html.includes(`>${allowLabel}</button>`), "the network card names the hosts its grant covers");
    assert.ok(!html.includes("Allow same type") && !html.includes("允许同类操作"),
      "the shared same-type label would read as blanket network access");
    assert.ok(html.includes(">Allow once</button>") || html.includes(">仅允许一次</button>"));
  });
}
