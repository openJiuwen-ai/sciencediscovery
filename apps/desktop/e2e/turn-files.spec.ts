/**
 * E2E-META
 * Purpose: Exercise the Desktop fallback turn file list and declared artifact cards against the deterministic API fixture.
 * Steps:
 *   1. Open a Session whose finished runs wrote files; one cleanly completed run declared artifacts, one cleanly completed run declared none, one failed, and one delegated a child.
 *   2. Assert the declared completed turn hides its fallback file list and keeps its artifact cards, while the undeclared completed turn lists its files without a heading.
 *   3. Assert the failed run's file is named between the failure and the workspace listing.
 *   4. Assert a child agent's file is not listed under the turn that delegated it.
 *   5. Assert a row opens the run's change to the file in the right panel, and a binary change says so.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: none
 * CostSideEffects: none
 */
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

import assert from "node:assert/strict";
import { expect, test } from "@playwright/test";

import { CREATED_AT, installMockApi, makeSession, TOKEN, TOKEN_STORAGE_KEY } from "./fixtures.js";

const SESSION = "session-1";
const DONE = "run-pillars";
const UNDECLARED = "run-undeclared";
const FAILED = "run-retry";
const DELEGATED = "run-delegated";
const ref = { hash: "a".repeat(64), size: 96 };

function execution(id: string, turnId: string, created: string[], status = "succeeded") {
  return {
    cgroupMode: "none", code: ref, createdFiles: created, environmentRevisionId: "env-1",
    exitCode: status === "succeeded" ? 0 : 1, finishedAt: CREATED_AT, id, kernelId: "kernel-1", kernelMode: null,
    language: null, modifiedFiles: [], networkPolicy: "none", permissionEpochId: "epoch-1", runnerVersion: "1.0.0",
    sandbox: "bwrap", sessionId: SESSION, startedAt: CREATED_AT, status, stderr: ref, stdout: ref,
    tool: "run_shell", toolVersion: "1.1.0", turnId, workingDirectory: "workspace",
  };
}

function output(id: string, kind: string, path: string, description: string, mediaType: string) {
  return {
    artifact: {
      createdAt: CREATED_AT, createdInSessionId: SESSION, createdInSessionTitle: "支柱",
      currentVersion: 1, description, id: `artifact-${id}`, kind, logicalName: path, name: path,
      origin: "llm_declared", projectId: "project-1", sessionId: SESSION, updatedAt: CREATED_AT,
    },
    version: {
      artifactId: `artifact-${id}`, content: { hash: "b".repeat(64), size: 6_812 }, createdAt: CREATED_AT,
      executionRunIds: [`exec-${id}`], id: `artifact-${id}-v1`, inputArtifactVersionIds: [], mediaType,
      projectId: "project-1", sessionId: SESSION, sourcePath: path, turnId: DONE, version: 1,
    },
  };
}

const FILES = [
  { modifiedAt: CREATED_AT, path: "data/metrics.json", size: 18_432 },
  { modifiedAt: CREATED_AT, path: "figures/pillars-v2.svg", size: 9_418 },
  { modifiedAt: CREATED_AT, path: "figures/pillars.svg", size: 6_812 },
  { modifiedAt: CREATED_AT, path: "gen_pillars.py", size: 2_048 },
  { modifiedAt: CREATED_AT, path: "main-notes.md", size: 512 },
  { modifiedAt: CREATED_AT, path: "report.md", size: 12_288 },
  // `sub/notes.md` is deliberately absent: the child wrote it into its own
  // workspace, so it is not a file of this session's.
];

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200" fill="#eef5ff"/><text x="200" y="105" font-size="28" font-family="sans-serif" text-anchor="middle" fill="#0f63d8">pillars v2</text></svg>`;

function runOf(id: string, userMessageId: string, status: string, assistantMessageId?: string) {
  return {
    id, sessionId: SESSION, userMessageId, createdAt: CREATED_AT, finishedAt: CREATED_AT,
    prompt: `prompt-${id}`, queueOrder: 0, status,
    ...(assistantMessageId === undefined ? {} : { assistantMessageId }),
  };
}

function replay(run: Record<string, unknown>, events: Record<string, unknown>[]) {
  return { run, events: [...events, { run, status: run.status, type: "run.status" }] };
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("a finished turn falls back to its file list only when needed", async ({ page }) => {
  const session = makeSession({
    title: "支柱",
    messages: [
      { content: "prompt-run-pillars", createdAt: CREATED_AT, id: "user-1", role: "user" },
      { content: "架构图和说明文档已经生成。", createdAt: CREATED_AT, id: "assistant-1", role: "assistant" },
      { content: "prompt-run-retry", createdAt: CREATED_AT, id: "user-2", role: "user" },
      { content: "prompt-run-delegated", createdAt: CREATED_AT, id: "user-3", role: "user" },
      { content: "另存了一份说明。", createdAt: CREATED_AT, id: "assistant-3", role: "assistant" },
      { content: "prompt-run-undeclared", createdAt: CREATED_AT, id: "user-4", role: "user" },
      { content: "补充分析已写入工作区。", createdAt: CREATED_AT, id: "assistant-4", role: "assistant" },
    ],
  });
  await installMockApi(page, {
    artifacts: [
      output("pillars", "figure", "figures/pillars.svg", "五大架构竞争力支柱架构图", "image/svg+xml"),
      output("report", "report", "report.md", "五大架构竞争力支柱的分析说明", "text/markdown"),
    ],
    executionRunsBySession: {
      [SESSION]: [
        {
          ...execution("exec-pillars", DONE, [
            "report.md", "figures/pillars.svg", "gen_pillars.py", "data/metrics.json",
            "__pycache__/gen_pillars.cpython-312.pyc",
          ]),
        },
        {
          ...execution("exec-undeclared", UNDECLARED, [
            "gen_pillars.py", "data/metrics.json", "__pycache__/gen_pillars.cpython-312.pyc",
          ]),
          lineChanges: {
            "data/metrics.json": { added: 4, deleted: 1 },
            "gen_pillars.py": { added: 120, deleted: 0 },
          },
        },
        {
          ...execution("exec-retry", FAILED, ["figures/pillars-v2.svg"], "failed"),
          lineChanges: { "figures/pillars-v2.svg": { added: 0, deleted: 0, binary: true } },
        },
        // A child runs in a workspace of its own, so its path is not one of the
        // session's; the delegating run wrote one of its own as well.
        execution("exec-child", "child-agent", ["sub/notes.md"]),
        execution("exec-delegated-main", DELEGATED, ["main-notes.md"]),
      ],
    },
    files: FILES,
    runsBySession: {
      [SESSION]: [
        replay(runOf(DONE, "user-1", "completed", "assistant-1"), [
          { run: { ...runOf(DONE, "user-1", "running"), status: "running" }, type: "run.queued" },
          { model: { name: "Qwen Max" }, runId: DONE, settings: {}, type: "run.started" },
          { responseId: "response-1", turn: 1, type: "assistant.response.started" },
          { delta: "架构图和说明文档已经生成。", responseId: "response-1", turn: 1, type: "assistant.delta" },
          // A child of this run: the transcript knows its parent, so the
          // runner's child-workspace paths would otherwise be walked up to
          // this turn and listed. Only the run's own execution may be.
          {
            subagent: {
              createdAt: CREATED_AT, id: "child-agent", input: { description: "写一份子笔记", prompt: "写一份子笔记。", subagentType: "general-purpose" },
              maxTurns: 12, parentTurnId: DONE, sessionId: SESSION, status: "completed", steps: [], timeoutSeconds: 600, turnCount: 1,
            },
            type: "subagent.updated",
          },
          { files: FILES, message: { id: "assistant-1", role: "assistant", content: "架构图和说明文档已经生成。", createdAt: CREATED_AT }, type: "run.completed" },
        ]),
        replay(runOf(FAILED, "user-2", "failed"), [
          { run: { ...runOf(FAILED, "user-2", "running"), status: "running" }, type: "run.queued" },
          { model: { name: "Qwen Max" }, runId: FAILED, settings: {}, type: "run.started" },
          { responseId: "response-2", turn: 1, type: "assistant.response.started" },
          { error: "Unexpected run error", files: FILES, type: "run.failed" },
        ]),
        replay(runOf(DELEGATED, "user-3", "completed", "assistant-3"), [
          { run: { ...runOf(DELEGATED, "user-3", "running"), status: "running" }, type: "run.queued" },
          { model: { name: "Qwen Max" }, runId: DELEGATED, settings: {}, type: "run.started" },
          { responseId: "response-3", turn: 1, type: "assistant.response.started" },
          { delta: "另存了一份说明。", responseId: "response-3", turn: 1, type: "assistant.delta" },
          { files: FILES, message: { id: "assistant-3", role: "assistant", content: "另存了一份说明。", createdAt: CREATED_AT }, type: "run.completed" },
        ]),
        replay(runOf(UNDECLARED, "user-4", "completed", "assistant-4"), [
          { run: { ...runOf(UNDECLARED, "user-4", "running"), status: "running" }, type: "run.queued" },
          { model: { name: "Qwen Max" }, runId: UNDECLARED, settings: {}, type: "run.started" },
          { responseId: "response-4", turn: 1, type: "assistant.response.started" },
          { delta: "补充分析已写入工作区。", responseId: "response-4", turn: 1, type: "assistant.delta" },
          { files: FILES, message: { id: "assistant-4", role: "assistant", content: "补充分析已写入工作区。", createdAt: CREATED_AT }, type: "run.completed" },
        ]),
      ],
    },
    sessions: [session],
  });
  for (const pattern of ["configuration-requests", "idea-tree/research", "idea-tree/graph*"]) {
    await page.route(`**/api/sessions/${SESSION}/${pattern}`, route => route.fulfill({
      body: JSON.stringify(pattern.startsWith("idea-tree/graph") ? { graph: null, hasIdeaTreeRun: false, treeIds: [] } : { items: [] }),
      contentType: "application/json",
      status: 200,
    }));
  }
  await page.route(`**/api/sessions/${SESSION}/file?*`, route => route.fulfill({
    body: SVG, contentType: "image/svg+xml", status: 200,
  }));
  await page.route(`**/api/sessions/${SESSION}/runs/${UNDECLARED}/file-diff?*`, route => route.fulfill({
    body: JSON.stringify({
      added: 2, before: true, deleted: 2, kind: "text", path: "gen_pillars.py",
      hunks: [{
        lines: [" import x", `-print('${"x".repeat(200)}')`, "-print('old')", "+print('new')", "+print('more')"],
        newLines: 3, newStart: 1, oldLines: 3, oldStart: 1,
      }],
    }),
    contentType: "application/json",
    status: 200,
  }));
  await page.route(`**/api/sessions/${SESSION}/runs/${FAILED}/file-diff?*`, route => route.fulfill({
    body: JSON.stringify({ added: 0, before: true, deleted: 0, kind: "binary", path: "figures/pillars-v2.svg" }),
    contentType: "application/json",
    status: 200,
  }));
  await page.route(`**/api/sessions/${SESSION}/runs/${DELEGATED}/file-diff?*`, route => route.fulfill({
    body: JSON.stringify({
      added: 2, before: false, deleted: 0, kind: "text", path: "main-notes.md",
      hunks: [{ lines: ["+first", "+second"], newLines: 2, newStart: 1, oldLines: 0, oldStart: 0 }],
    }),
    contentType: "application/json",
    status: 200,
  }));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  const project = page.locator(".side-project-toggle").filter({ hasText: "默认项目" });
  await expect(project).toBeVisible();
  if (await project.getAttribute("aria-expanded") === "false") await project.click();
  await page.locator(".side-project").filter({ has: project }).locator("..")
    .locator(".side-session").filter({ hasText: session.title }).click();
  await expect(page.locator("#composer-textarea")).toBeEnabled();

  // The cleanly completed turn that declared artifacts shows only its artifact
  // cards; its supporting files stay hidden. One fallback list remains per
  // turn that needs it: the undeclared completed one, the failed one, and the
  // turn whose own execution wrote a note. The child's file is not listed.
  const lists = page.locator(".turn-files");
  await expect(lists).toHaveCount(3);
  await expect(page.locator(".turn-files .turn-file-row")).toHaveCount(2);
  await expect(page.getByText("sub/notes.md")).toHaveCount(0);
  await expect(page.locator(".turn-artifacts")).toBeVisible();
  await expect(page.locator(".turn-artifacts")).toContainText("五大架构竞争力支柱架构图");
  await expect(page.locator(".turn-artifacts-title")).toHaveCount(0);

  // The undeclared completed turn names its two files without a heading, and
  // carries the counts the server reported per row and summed in the heading.
  const undeclared = lists.filter({ hasText: "已编辑 2 个文件" });
  await expect(undeclared).toHaveCount(1);
  await expect(undeclared).toContainText("data/metrics.json");
  await expect(undeclared).toContainText("gen_pillars.py");
  // A file the run only generated a cache for is not the reader's file.
  await expect(undeclared).not.toContainText("__pycache__");
  await expect(undeclared).toContainText("+120");
  await expect(undeclared).toContainText("+4");
  await expect(undeclared).toContainText("−1");

  // The failed run's file is named between the failure and the workspace
  // listing, and its row opens the file in the right panel.
  // A binary side has no counts to show.
  const failed = page.locator(".turn-files").filter({ hasText: "已编辑 figures/pillars-v2.svg" });
  await expect(failed).not.toContainText("+0");
  await expect(failed).toHaveCount(1);
  const failure = page.locator(".run-failure").first();
  await failure.scrollIntoViewIfNeeded();
  const order = await failed.evaluate((node) => {
    const top = (element: Element) => element.getBoundingClientRect().top;
    return {
      error: top(document.querySelector(".run-failure")!),
      list: top(node),
      workspace: top(document.querySelector(".stopped-files")!),
    };
  });
  expect(order.error).toBeLessThan(order.list);
  expect(order.list).toBeLessThan(order.workspace);
  // A row opens what the run did to the file: the comparison, not the file.
  await undeclared.locator("button.turn-file-row").filter({ hasText: "gen_pillars.py" }).click();
  const diff = page.locator(".file-diff");
  await expect(diff).toBeVisible();
  await expect(diff).toContainText("@@ -1,3 +1,3 @@");
  await expect(diff.locator(".file-diff-added")).toHaveText("+2");
  await expect(diff.locator(".file-diff-deleted")).toHaveText("−2");
  await expect(diff.locator(".file-diff-cell.is-added")).toHaveCount(2);
  await expect(diff.locator(".file-diff-cell.is-deleted")).toHaveCount(2);
  // A long line on the old side wraps inside its half of the surface; both
  // columns stay visible together and the paired rows stay aligned.
  const layout = await diff.evaluate((node) => {
    const panel = node.closest(".workspace-panel");
    const panelBox = panel === null ? null : panel.getBoundingClientRect();
    const row = [...node.querySelectorAll(".file-diff-row")].find((node) => node.textContent?.includes("xxxx"));
    const cells = row === undefined ? [] : [...row.querySelectorAll(".file-diff-cell")];
    const text = cells[0]?.querySelector(".file-diff-text");
    return {
      cells: cells.map((cell) => ({
        left: cell.getBoundingClientRect().left,
        height: cell.getBoundingClientRect().height,
        width: cell.getBoundingClientRect().width,
      })),
      panelRight: panelBox?.right ?? 0,
      whiteSpace: text === null || text === undefined ? "" : getComputedStyle(text).whiteSpace,
    };
  });
  assert.equal(layout.cells.length, 2);
  assert.ok(layout.cells.every((cell) => cell.width > 50), "each side keeps half the surface");
  assert.ok(layout.cells.every((cell) => cell.left < layout.panelRight), "the right side is not pushed off the panel");
  assert.equal(layout.whiteSpace, "pre-wrap", "the long line wraps instead of overflowing");
  assert.ok(layout.cells.some((cell) => cell.height > 22), "the wrapped line grows its row");

  // A binary change has no lines to compare, and says so.
  await page.locator(".turn-files button.turn-file-head").filter({ hasText: "pillars-v2.svg" }).click();
  await expect(page.locator(".doc-placeholder").filter({ hasText: "二进制文件有变动" })).toBeVisible();

  // The delegated turn lists its own file only.
  const delegated = page.locator(".turn-files").filter({ hasText: "已编辑 main-notes.md" });
  await expect(delegated).toHaveCount(1);

  // A created file's comparison is one-sided and stays one line per row: the
  // split view's two-column grid must not apply to the unified view.
  await delegated.locator("button.turn-file-head").click();
  const created = page.locator(".file-diff-unified");
  await expect(created).toBeVisible();
  await expect(created.locator(".file-diff-unified-line")).toHaveCount(2);
  const tops = await created.locator(".file-diff-unified-line").evaluateAll((rows) =>
    rows.map((row) => row.getBoundingClientRect().top));
  expect(new Set(tops).size).toBe(tops.length);
});