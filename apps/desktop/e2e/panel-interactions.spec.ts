/**
 * E2E-META
 * Purpose: Exercise the Desktop panel interactions journey against the deterministic API fixture.
 * Steps:
 *   1. Open the Desktop browser entry and drive the user-facing interaction.
 *   2. Assert the resulting UI state and fixture-side request or persistence effect.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: deterministic fixture responses only where the journey requires them.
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

/**
 * The right column after it is open: the artifact list across Sessions, the two
 * searches, the version picker, a failed read, and the list divider.
 *
 * These are all states a render alone cannot prove. A group folds, a search
 * changes what the list holds, a picker replaces the document in a tab that
 * stays where it is, and a divider is driven by keys as well as the pointer.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { RIGHT_PANEL_STORAGE_KEY } from "../src/state/storage.js";
import {
  CREATED_AT,
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSession,
  makeSessionWithTranscript,
  type JsonRecord,
  type Mock,
  type MockOptions,
} from "./fixtures.js";

const SESSION = "session-1";
const OTHER_SESSION = "session-2";
/** The title `makeSessionWithTranscript()` gives the open Session; the artifact records below
 *  are headed by it unless a case says otherwise. */
const SESSION_TITLE = "晶体结构分析";


/** One artifact and one of its versions, in the shape the API answers with. */
function output(
  artifactId: string,
  version: number,
  over: {
    name?: string; path?: string; sessionId?: string; sessionTitle?: string; title?: string;
    /** The Session whose turn wrote this version, when it is not the one the
     *  Artifact was created in. The picker names it on the row. */
    versionSessionId?: string;
  } = {},
): JsonRecord {
  const name = over.name ?? `${artifactId}.md`;
  return {
    artifact: {
      createdAt: "2026-10-01T08:00:00.000Z",
      // The Session that created the Artifact, as the server records it. The
      // picker falls back to it when the creating Session is not in the
      // sidebar's listing, so a row still names its producer.
      createdInSessionId: over.sessionId ?? SESSION,
      // The heading a group falls back to when the Session is not in the
      // sidebar's listing: the server records the title the artifact was
      // written under, which is the Session's — never the artifact's own.
      createdInSessionTitle: over.sessionTitle ?? SESSION_TITLE,
      id: artifactId,
      kind: "document",
      logicalName: name,
      name,
      origin: "run",
      projectId: "project-1",
      sessionId: over.sessionId ?? SESSION,
      title: over.title ?? artifactId,
      updatedAt: "2026-10-01T09:30:00.000Z",
    },
    version: {
      artifactId,
      content: { hash: `sha256:${artifactId}` },
      createdAt: "2026-10-01T09:30:00.000Z",
      executionRunIds: [],
      id: `${artifactId}-v${version}`,
      inputArtifactVersionIds: [],
      mediaType: "text/markdown",
      projectId: "project-1",
      sessionId: over.versionSessionId ?? over.sessionId ?? SESSION,
      sourcePath: over.path ?? `reports/${name}`,
      version,
    },
  };
}

function calls(mock: Mock, path: string): JsonRecord[] {
  return mock.calls.filter((entry) => entry.method === "GET" && entry.path === path);
}

async function openPanel(page: Page): Promise<Locator> {
  await page.goto("/");
  await page.getByRole("button", { name: "工作区面板" }).click();
  const panel = page.locator(".workspace-panel");
  await expect(panel).toBeVisible();
  return panel;
}

async function openArtifacts(page: Page): Promise<Locator> {
  const panel = await openPanel(page);
  await panel.getByRole("tab", { name: "产物" }).click();
  return panel;
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test.describe("产物列表", () => {
  test("every Session's group folds on its own, the open one first and open", async ({ page }) => {
    const mock = await installMockApi(page, {
      artifactContents: {
        "artifact-1-v1": "晶格图的内容",
        "artifact-2-v1": "轨道图的内容",
      },
      artifactsBySession: {
        [SESSION]: [output("artifact-1", 1, { sessionTitle: "晶体结构分析", title: "晶格图" })],
        [OTHER_SESSION]: [output("artifact-2", 1, {
          sessionId: OTHER_SESSION,
          sessionTitle: "轨道分析",
          title: "轨道图",
        })],
      },
      sessions: [
        makeSessionWithTranscript(),
        makeSessionWithTranscript({ id: OTHER_SESSION, title: "轨道分析" }),
      ],
    });
    const panel = await openArtifacts(page);

    const current = panel.locator(".panel-output").filter({ hasText: "晶体结构分析" });
    const other = panel.locator(".panel-output").filter({ hasText: "轨道分析" });
    await expect(current).toContainText("当前会话");
    await expect(current.getByRole("button", { name: "晶格图" })).toBeVisible();
    // A Session the reader is not in starts folded; its heading is the way in.
    await expect(other.getByRole("button", { name: "轨道图" })).toHaveCount(0);

    await other.locator(".panel-output-head").click();
    await other.getByRole("button", { name: "轨道图" }).click();

    // The row opens the version it shows, through the Session that wrote it.
    await expect(panel.locator(".doc-body")).toContainText("轨道图的内容");
    expect(calls(mock, `/api/sessions/${OTHER_SESSION}/artifact-versions/artifact-2-v1/content`)).toHaveLength(1);
    // The Session the panel opened on is read by the boot listing and again by
    // the panel's own refresh; a Session the reader is not in is read once.
    expect(calls(mock, `/api/sessions/${OTHER_SESSION}/artifact-outputs`)).toHaveLength(1);
  });

  test("the search matches the name and the folder, and says when nothing does", async ({ page }) => {
    await installMockApi(page, {
      artifacts: [
        output("artifact-1", 1, { name: "plot.png", path: "figures/plot.png", title: "晶格图" }),
        output("artifact-2", 1, { name: "data.csv", path: "tables/data.csv", title: "数据表" }),
      ],
      sessions: [makeSessionWithTranscript()],
    });
    const panel = await openArtifacts(page);
    const search = panel.getByLabel("搜索产物");

    // The path is searchable: two artifacts can share a name, and the folder is
    // the only thing that tells them apart.
    await search.fill("figures");
    await expect(panel.getByRole("button", { name: "晶格图" })).toBeVisible();
    await expect(panel.getByRole("button", { name: "数据表" })).toHaveCount(0);

    await search.fill("数据");
    await expect(panel.getByRole("button", { name: "数据表" })).toBeVisible();
    await expect(panel.getByRole("button", { name: "晶格图" })).toHaveCount(0);

    await search.fill("没有这个");
    await expect(panel.locator(".panel-empty")).toHaveText("没有匹配的内容。");

    await search.fill("");
    await expect(panel.getByRole("button", { name: "晶格图" })).toBeVisible();
    await expect(panel.getByRole("button", { name: "数据表" })).toBeVisible();
  });

  test("the workspace tree narrows to the matching files and their folders", async ({ page }) => {
    await installMockApi(page, {
      files: [
        { modifiedAt: "2026-10-01T09:30:00.000Z", path: "data/a.csv", size: 16 },
        { modifiedAt: "2026-10-01T09:30:00.000Z", path: "notes.md", size: 32 },
      ],
      sessions: [makeSessionWithTranscript()],
    });
    const panel = await openPanel(page);
    // The panel opens on 产物; the file tree is a click away.
    await panel.getByRole("tab", { name: "工作区" }).click();
    const search = panel.getByLabel("搜索文件");
    await expect(panel.getByRole("button", { name: /notes\.md/u })).toBeVisible();

    await search.fill("data");
    await expect(panel.getByRole("button", { name: /a\.csv/u })).toBeVisible();
    await expect(panel.getByRole("button", { name: /notes\.md/u })).toHaveCount(0);

    await search.fill("没有这个");
    await expect(panel.locator(".panel-empty")).toHaveText("没有匹配的内容。");
  });
});

test.describe("版本", () => {
  test("a row opens the newest version and the picker replaces it in the same tab", async ({ page }) => {
    const mock = await installMockApi(page, {
      artifactContents: {
        "artifact-1-v2": "上一版本的内容",
        "artifact-1-v3": "最新版本的内容",
      },
      artifacts: [
        output("artifact-1", 1, { title: "综述", path: "reports/summary.md" }),
        output("artifact-1", 2, { title: "综述", path: "reports/summary.md" }),
        output("artifact-1", 3, { title: "综述", path: "reports/summary.md" }),
      ],
      sessions: [makeSessionWithTranscript()],
    });
    const panel = await openArtifacts(page);

    // One row per artifact, not per version: versions live behind the picker.
    await expect(panel.getByRole("button", { name: "综述" })).toHaveCount(1);
    await panel.getByRole("button", { name: "综述" }).click();
    await expect(panel.locator(".doc-body")).toContainText("最新版本的内容");
    await expect(panel.getByRole("button", { name: "版本" })).toHaveText("v3");

    await panel.getByRole("button", { name: "版本" }).click();
    const menu = panel.getByRole("menu", { name: "版本" });
    // A version number alone does not say which conversation wrote it, so each
    // row carries the producer and the clock time beside it. The time is
    // asserted as a shape, not a literal: the browser's zone is not the test's.
    // This feature guarantees the marker, so it is required here rather than
    // left optional; its own wording is also pinned below.
    await expect(menu.getByRole("menuitemradio")).toHaveText([
      /^v3当前会话 · \d{2}:\d{2}$/u,
      /^v2当前会话 · \d{2}:\d{2}$/u,
      /^v1当前会话 · \d{2}:\d{2}$/u,
    ]);
    // The provenance is its own element, so a later change cannot quietly
    // drop it back to a bare version number while the row text still matches.
    await expect(menu.locator(".doc-version-meta")).toHaveText([
      /^当前会话 · \d{2}:\d{2}$/u,
      /^当前会话 · \d{2}:\d{2}$/u,
      /^当前会话 · \d{2}:\d{2}$/u,
    ]);
    // The rows are addressed by version, since the accessible name now
    // carries both the version and its metadata.
    await expect(menu.getByRole("menuitemradio", { name: /^v3/u })).toHaveAttribute("aria-checked", "true");

    await menu.getByRole("menuitemradio", { name: /^v2/u }).click();

    await expect(panel.locator(".doc-body")).toContainText("上一版本的内容");
    await expect(panel.getByRole("button", { name: "版本" })).toHaveText("v2");
    // The version is a property of the open document: still one tab.
    await expect(panel.locator(".doc-tab-label")).toHaveCount(1);
    expect(calls(mock, `/api/sessions/${SESSION}/artifact-versions/artifact-1-v2/content`)).toHaveLength(1);
  });

  test("a version written in another Session names that Session, not the reader's", async ({ page }) => {
    // The reader is in 晶体结构分析; the Artifact was created in 轨道分析 and its
    // v2 was written here. The menu has to say which is which, or v1 reads as
    // this conversation's own work.
    await installMockApi(page, {
      artifactContents: { "artifact-1-v2": "本会话追加的内容" },
      artifactsBySession: {
        [OTHER_SESSION]: [
          output("artifact-1", 1, { sessionId: OTHER_SESSION, sessionTitle: "轨道分析", title: "综述" }),
          output("artifact-1", 2, {
            sessionId: OTHER_SESSION,
            sessionTitle: "轨道分析",
            title: "综述",
            versionSessionId: SESSION,
          }),
        ],
      },
      sessions: [makeSessionWithTranscript(), makeSessionWithTranscript({ id: OTHER_SESSION, title: "轨道分析" })],
    });
    const panel = await openArtifacts(page);

    const other = panel.locator(".panel-output").filter({ hasText: "轨道分析" });
    await other.locator(".panel-output-head").click();
    await other.getByRole("button", { name: "综述" }).click();
    await expect(panel.locator(".doc-body")).toContainText("本会话追加的内容");

    await panel.getByRole("button", { name: "版本" }).click();
    const menu = panel.getByRole("menu", { name: "版本" });
    await expect(menu.getByRole("menuitemradio")).toHaveText([
      /^v2当前会话 · \d{2}:\d{2}$/u,
      /^v1轨道分析 · \d{2}:\d{2}$/u,
    ]);
  });

  test("Escape closes the picker and hands focus back to its trigger", async ({ page }) => {
    await installMockApi(page, {
      artifacts: [
        output("artifact-1", 1, { title: "综述" }),
        output("artifact-1", 2, { title: "综述" }),
      ],
      sessions: [makeSessionWithTranscript()],
    });
    const panel = await openArtifacts(page);
    await panel.getByRole("button", { name: "综述" }).click();

    const trigger = panel.getByRole("button", { name: "版本" });
    await trigger.click();
    await expect(panel.getByRole("menu", { name: "版本" })).toBeVisible();

    await page.keyboard.press("Escape");

    await expect(panel.getByRole("menu", { name: "版本" })).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });
});

test.describe("读取失败", () => {
  test("a document that could not be read says why, and clicking the row again retries it", async ({ page }) => {
    const options: MockOptions = {
      artifactContents: { "artifact-1-v1": "综述的正文" },
      artifacts: [output("artifact-1", 1, { title: "综述" })],
      fail: {
        message: "artifact bytes are missing",
        method: "GET",
        path: /artifact-versions\/artifact-1-v1\/content/u,
      },
      sessions: [makeSessionWithTranscript()],
    };
    const mock = await installMockApi(page, options);
    const panel = await openArtifacts(page);

    await panel.getByRole("button", { name: "综述" }).click();
    await expect(panel.locator(".doc-body .panel-empty")).toContainText("artifact bytes are missing");

    // A failed tab is filled again by the next click rather than being left as
    // a dead end, and the tab itself stays where it is instead of flickering
    // between two entries.
    delete options.fail;
    await panel.getByRole("button", { name: "综述" }).click();

    await expect(panel.locator(".doc-body")).toContainText("综述的正文");
    await expect(panel.locator(".doc-tab-label")).toHaveCount(1);
    expect(calls(mock, `/api/sessions/${SESSION}/artifact-versions/artifact-1-v1/content`)).toHaveLength(2);
  });
});

test.describe("子代理的运行记录", () => {
  const RUN = "run-1";
  const CHILD = "child-1";
  const DESCRIPTION = "排序候选结构";
  const ANSWER = "前三个结构的排名是稳定的。";

  /**
   * A Session whose one finished run delegated a child.
   *
   * The two halves of the record are where the product keeps them: the run's
   * log holds the snapshot that names the task and its status, and the catalog
   * holds the steps — a run stream deliberately keeps a child without them,
   * which is what the panel's own read of `.../subagents/:childId` is for. The
   * snapshot still carries an empty `steps` array, as the server's does.
   */
  function recorded(): MockOptions {
    const snapshot = {
      createdAt: CREATED_AT,
      id: CHILD,
      input: { description: DESCRIPTION, prompt: "按能量排序。", subagentType: "general-purpose" },
      maxTurns: 12,
      parentTurnId: "turn-1",
      sessionId: SESSION,
      status: "completed",
      steps: [],
      timeoutSeconds: 600,
      turnCount: 3,
    };
    const answer = "我把候选结构交给了一个子任务。";
    const run = {
      assistantMessageId: "message-assistant",
      createdAt: CREATED_AT,
      finishedAt: CREATED_AT,
      id: RUN,
      prompt: "分析晶体结构",
      queueOrder: 0,
      sessionId: SESSION,
      status: "completed",
      userMessageId: "message-user",
    };
    return {
      runsBySession: {
        [SESSION]: [{
          // The tail is the run's own ending, and it is what makes the replay a
          // finished one: without it the folded line would read as still going.
          events: [
            { model: { name: "Qwen Max" }, runId: RUN, settings: {}, type: "run.started" },
            { responseId: "response-1", turn: 1, type: "assistant.response.started" },
            { delta: answer, responseId: "response-1", turn: 1, type: "assistant.delta" },
            { subagent: snapshot, type: "subagent.updated" },
            {
              files: [],
              message: { content: answer, createdAt: CREATED_AT, id: "message-assistant", role: "assistant" },
              type: "run.completed",
            },
            { run, status: "completed", type: "run.status" },
          ],
          run,
        }],
      },
      sessions: [makeSessionWithTranscript({
        messages: [
          { content: "分析晶体结构", createdAt: CREATED_AT, id: "message-user", role: "user" },
          { content: "存下来的回答。", createdAt: CREATED_AT, id: "message-assistant", role: "assistant" },
        ],
      })],
      subagentsBySession: {
        [SESSION]: [{
          ...snapshot,
          steps: [
            { content: "先看三组候选结构。", createdAt: CREATED_AT, id: "step-1", kind: "assistant", status: "completed" },
            { content: ANSWER, createdAt: CREATED_AT, id: "step-2", kind: "assistant", status: "completed" },
          ],
        }],
      },
    };
  }

  test("the line opens its record, a second press keeps it, and the panel's own control closes it", async ({ page }) => {
    await installMockApi(page, recorded());
    await page.goto("/");
    // The child's line is part of the run's own fold, where it was delegated.
    await page.locator(".run-fold summary").click();
    const line = page.getByRole("button", { name: `Subagent ${DESCRIPTION}` });
    await line.click();

    const panel = page.locator(".workspace-panel");
    await expect(panel).toBeVisible();
    await expect(panel.locator(".subagent-output")).toContainText(ANSWER);
    // A record is a mode of the panel, not a third tab beside the groups.
    await expect(panel.getByRole("tab")).toHaveCount(0);

    // The line is a row the reader chose to read. Pressing it again asks for the
    // same thing; taking the record away would read as a misread, not a choice.
    await line.click();
    await expect(panel.locator(".subagent-output")).toContainText(ANSWER);
    await expect(panel.getByRole("tab")).toHaveCount(0);

    await panel.getByRole("button", { name: "返回产物和文件" }).click();
    await expect(panel.getByRole("tab", { name: "产物" })).toBeVisible();
    await expect(panel.locator(".subagent-detail")).toHaveCount(0);
  });

  test("a long record opens at once, and each folded step is mounted when it is opened", async ({ page }) => {
    // A realistic long child: dozens of tool results, each far larger than a
    // screen. Parsing them all at click time is what used to freeze the page.
    const body = "x".repeat(40 * 1024);
    const toolSteps = Array.from({ length: 24 }, (_, index) => ({
      content: `result-${index} ${body}`,
      createdAt: CREATED_AT,
      id: `tool-${index}`,
      input: `{"path":"file-${index}.txt"}`,
      kind: "tool",
      status: "completed",
      toolName: "read_file",
    }));
    const options = recorded();
    // The brief comes from the run's snapshot, which is the copy the panel
    // resolves first; the catalog only fills in the steps.
    const updated = options.runsBySession![SESSION]![0]!.events
      .find((event) => event.type === "subagent.updated")!;
    updated.subagent = {
      ...(updated.subagent as JsonRecord),
      input: { description: DESCRIPTION, inputPaths: ["papers/a.pdf"], prompt: "PROMPT-BODY" },
    };
    const catalog = options.subagentsBySession![SESSION]![0]!;
    options.subagentsBySession = {
      [SESSION]: [{
        ...catalog,
        steps: [
          // The runtime's bookkeeping is not work the child did and is left
          // out even after the timeline is opened.
          { content: "TURN-MARKER", createdAt: CREATED_AT, id: "system-1", kind: "system", status: "completed" },
          ...toolSteps,
          { content: ANSWER, createdAt: CREATED_AT, id: "step-2", kind: "assistant", status: "completed" },
        ],
      }],
    };

    await installMockApi(page, options);
    await page.goto("/");
    await page.locator(".run-fold summary").click();
    await page.getByRole("button", { name: `Subagent ${DESCRIPTION}` }).click();

    const panel = page.locator(".workspace-panel");
    // A budget that a loaded CI runner can still meet on the slow path. The
    // timing is not the guard here — a wall-clock assertion on a shared runner
    // is noisy either way. What proves the panel opened cheaply is the mount
    // check below: nothing behind a closed fold is in the DOM.
    await expect(panel).toBeVisible({ timeout: 15_000 });

    // Nothing behind a closed fold is in the DOM: not the brief, not the
    // timeline's step rows, and certainly not a step's body.
    await expect(panel.locator(".subagent-step")).toHaveCount(0);
    await expect(panel.locator(".subagent-tool-output")).toHaveCount(0);
    await expect(panel.getByText("PROMPT-BODY")).toHaveCount(0);

    // Opening 任务 draws the brief and its input-file chip.
    await panel.locator("summary", { hasText: "任务" }).click();
    await expect(panel.getByText("PROMPT-BODY")).toBeVisible();
    await expect(panel.locator(".subagent-task-path")).toHaveText("papers/a.pdf");

    // Opening 执行详情 draws the step summaries, still without any body.
    await panel.locator("summary", { hasText: "执行详情" }).click();
    await expect(panel.locator(".subagent-step.is-tool")).toHaveCount(24);
    await expect(panel.locator(".subagent-tool-output")).toHaveCount(0);
    await expect(panel.getByText("TURN-MARKER")).toHaveCount(0);

    // Opening one step mounts only that step's body, boxed and labelled.
    await panel.locator(".subagent-step.is-tool summary").first().click();
    const outputs = panel.locator(".subagent-tool-output");
    await expect(outputs).toHaveCount(1);
    await expect(outputs.first()).toContainText("result-0");
    await expect(outputs.first()).not.toContainText("result-1");
    await expect(panel.locator(".subagent-step-body").first().getByText("输入")).toBeVisible();
    await expect(panel.locator(".subagent-step-body").first().getByText("输出")).toBeVisible();

    // ...and opening another leaves the first one mounted.
    await panel.locator(".subagent-step.is-tool summary").nth(1).click();
    await expect(outputs).toHaveCount(2);
  });

  test("a finished shell step shows its output once and keeps audit metadata folded", async ({ page }) => {
    // The issue's minimal reproduction: a completed `run_shell` whose captured
    // progress repeats the streamed stdout, and whose audit details carry the
    // execution/agent/runner/workspace identifiers. The panel used to draw all
    // three consecutively in one output box.
    const streamed = "batch1 written";
    const shellStep = {
      content: [
        '{"executionId":"shell:1431","state":"completed","exitCode":0,"createdFiles":["outputs/literature_sources.json"],"modifiedFiles":[],"recovery":{"schemaVersion":1,"capability":"unknown","reason":"NOT_REPORTED"}}',
        "stdout:",
        streamed,
        "stderr:",
      ].join("\n"),
      createdAt: CREATED_AT,
      details: {
        __detailsBoundary: { omittedPayloadFields: true, truncated: false },
        agentId: "subagent:example",
        executionId: "shell:1431",
        finishedAt: CREATED_AT,
        runnerId: "local",
        startedAt: CREATED_AT,
        state: "completed",
        stderr: "[omitted]",
        stdout: "[omitted]",
        workspaceId: "ws_example",
      },
      id: "tool-shell",
      kind: "tool",
      progress: `${streamed}\n`,
      status: "completed",
      toolName: "run_shell",
    };
    const options = recorded();
    const catalog = options.subagentsBySession![SESSION]![0]!;
    options.subagentsBySession = {
      [SESSION]: [{ ...catalog, steps: [shellStep] }],
    };

    await installMockApi(page, options);
    await page.goto("/");
    await page.locator(".run-fold summary").click();
    await page.getByRole("button", { name: `Subagent ${DESCRIPTION}` }).click();

    const panel = page.locator(".workspace-panel");
    await expect(panel).toBeVisible();
    await panel.locator("summary", { hasText: "执行详情" }).click();
    await panel.locator(".subagent-step.is-tool summary").first().click();

    const output = panel.locator(".subagent-tool-output").first();
    await expect(output).toContainText(streamed);
    const ordinary = await output.innerText();
    // The command's line is stdout, and it is shown once: not again as progress.
    expect(ordinary.split(streamed).length - 1).toBe(1);
    expect(ordinary).toContain("stdout");
    // The actionable subset stays; the default recovery does not.
    expect(ordinary).toContain("outputs/literature_sources.json");
    expect(ordinary).not.toContain("NOT_REPORTED");
    // No audit metadata in the ordinary output.
    for (const marker of ["executionId", "agentId", "runnerId", "workspaceId", "startedAt", "finishedAt", "[omitted]", "__detailsBoundary"]) {
      expect(ordinary).not.toContain(marker);
    }
    // Progress is not repeated after the result, so it is not shown at all here.
    await expect(panel.locator(".subagent-step-body").first()).not.toContainText("进度");

    // The complete record is one click away and starts folded; nothing was dropped.
    const audit = panel.locator(".subagent-step-audit").first();
    expect(await audit.evaluate((node) => (node as HTMLDetailsElement).open)).toBe(false);
    await audit.locator("summary").click();
    await expect(audit).toContainText("agentId");
    await expect(audit).toContainText("__detailsBoundary");
  });

  test("a running child shows the steps the catalog has flushed, not only its own stream", async ({ page }) => {
    // The run that delegated this child is over; the child is not. A wake turn
    // continues it under a run of its own, and those steps are published on
    // that run's child stream — which this panel does not tail, because it
    // follows the one the child was delegated from. The catalog is where the
    // run loop flushes them, and reading it only after the child settled left
    // the whole continuation missing while it ran.
    const options = recorded();
    const updated = options.runsBySession![SESSION]![0]!.events
      .find((event) => event.type === "subagent.updated")!;
    updated.subagent = { ...(updated.subagent as JsonRecord), status: "running" };
    const catalog = options.subagentsBySession![SESSION]![0]!;
    options.subagentsBySession = {
      [SESSION]: [{
        ...catalog,
        steps: [
          { content: "先看三组候选结构。", createdAt: CREATED_AT, id: "step-1", kind: "assistant", status: "completed" },
          { content: "续跑：第二轮又核对了剩下的结构。", createdAt: CREATED_AT, id: "step-wake", kind: "assistant", status: "completed" },
        ],
      }],
    };

    await installMockApi(page, options);
    await page.goto("/");
    await page.locator(".run-fold summary").click();
    await page.getByRole("button", { name: `Subagent ${DESCRIPTION}` }).click();

    const panel = page.locator(".workspace-panel");
    await expect(panel).toBeVisible();
    await panel.locator("summary", { hasText: "执行详情" }).click();
    // Both steps are in the catalog, and the run's own log has neither of
    // them: the milestone it persists is slim. Seeing the second one proves
    // the catalog was read while the child was still running.
    await expect(panel.getByText("先看三组候选结构。")).toBeVisible({ timeout: 10_000 });
    await expect(panel.getByText("续跑：第二轮又核对了剩下的结构。")).toBeVisible();

    // The record keeps growing while the child works, and none of it is on the
    // stream this panel tails. The panel re-reads the catalog, so a step the
    // run loop flushes after the open arrives without the child settling.
    options.subagentsBySession![SESSION]![0]!.steps.push({
      content: "第三轮：结果写进了报告。",
      createdAt: CREATED_AT,
      id: "step-late",
      kind: "assistant",
      status: "completed",
    });
    await expect(panel.getByText("第三轮：结果写进了报告。")).toBeVisible({ timeout: 15_000 });
  });

  test("an opened fold stays with its child when another record is opened", async ({ page }) => {
    // `Disclosure` remembers that a body was mounted. The panel draws whichever
    // child is open at the same position, so without a key that memory carries
    // over: opening a second child would parse its whole timeline while the
    // fold is still closed — the cost this panel exists to keep out.
    const SECOND = "复核第二组候选";
    const options = recorded();
    const events = options.runsBySession![SESSION]![0]!.events;
    const milestone = events.find((event) => event.type === "subagent.updated")!;
    const first = milestone.subagent as JsonRecord;
    const second = {
      ...first,
      id: "child-2",
      input: { ...(first.input as JsonRecord), description: SECOND },
    };
    events.splice(events.findIndex((event) => event.type === "run.completed"),
      0, { subagent: second, type: "subagent.updated" });
    // Both children keep a tool row, which is what their timelines show: the
    // trailing assistant steps become 输出, not steps of the fold.
    const catalog = options.subagentsBySession![SESSION]!;
    catalog[0] = {
      ...catalog[0]!,
      steps: [
        { content: "结果 A", createdAt: CREATED_AT, id: "tool-a", kind: "tool", status: "completed", toolName: "read_file" },
        ...(catalog[0]!.steps as JsonRecord[]),
      ],
    };
    catalog.push({
      ...second,
      steps: [
        { content: "第二组复核完成。", createdAt: CREATED_AT, id: "tool-b", kind: "tool", status: "completed", toolName: "read_file" },
        { content: "复核完成：第二组稳定。", createdAt: CREATED_AT, id: "b-1", kind: "assistant", status: "completed" },
      ],
    });

    await installMockApi(page, options);
    await page.goto("/");
    await page.locator(".run-fold summary").click();

    await page.getByRole("button", { name: `Subagent ${DESCRIPTION}` }).click();
    const panel = page.locator(".workspace-panel");
    await panel.locator("summary", { hasText: "执行详情" }).click();
    await expect(panel.locator(".subagent-step.is-tool")).toHaveCount(1);

    await page.getByRole("button", { name: `Subagent ${SECOND}` }).click();
    // The second record is on screen — its catalog-only answer is under 输出 —
    // and its timeline is still folded, so nothing behind it may be in the DOM.
    await expect(panel.getByText("复核完成：第二组稳定。")).toBeVisible({ timeout: 10_000 });
    await expect(panel.locator(".subagent-step")).toHaveCount(0);
    await expect(panel.getByText("第二组复核完成。")).toHaveCount(0);
  });

  test("a child with no steps says so once its timeline is opened", async ({ page }) => {
    const options = recorded();
    const catalog = options.subagentsBySession![SESSION]![0]!;
    options.subagentsBySession = { [SESSION]: [{ ...catalog, steps: [] }] };

    await installMockApi(page, options);
    await page.goto("/");
    await page.locator(".run-fold summary").click();
    await page.getByRole("button", { name: `Subagent ${DESCRIPTION}` }).click();

    const panel = page.locator(".workspace-panel");
    await panel.locator("summary", { hasText: "执行详情" }).click();
    await expect(panel.getByText("这个 subagent 还没有留下可展示的执行记录。")).toBeVisible();
  });
});

test.describe("列表分隔条", () => {
  test("the divider is a separator the arrow keys resize, and the way back when the document closes", async ({ page }) => {
    await installMockApi(page, {
      artifactContents: { "artifact-1-v1": "综述的内容" },
      artifacts: [output("artifact-1", 1, { title: "综述" })],
      sessions: [makeSessionWithTranscript()],
    });
    const panel = await openArtifacts(page);
    // A divider needs two columns: open a document before reaching for it.
    await panel.getByRole("button", { name: "综述" }).click();
    await expect(panel.locator(".doc-body")).toBeVisible();

    const divider = panel.getByRole("separator", { name: "调整列表宽度" });
    const value = async () => Number(await divider.getAttribute("aria-valuenow"));
    await divider.focus();

    // The list starts at whatever width the panel measured, so the case proves
    // the direction of the step rather than a fixed number.
    const start = await value();
    await page.keyboard.press("ArrowLeft");
    await expect.poll(value).toBeLessThan(start);
    await expect(panel.locator(".panel-body")).toHaveAttribute(
      "style",
      new RegExp(`--panel-list-width: ${await value()}px`, "u"),
    );

    // Past the widest the list may be, the document column snaps shut and the
    // divider becomes the way back rather than a resize handle.
    for (let step = 0; step < 20; step += 1) await page.keyboard.press("ArrowRight");
    const restore = panel.getByRole("separator", { name: "展开" });
    await expect(restore).toBeVisible();
    await restore.focus();
    await page.keyboard.press("Enter");

    // Enter on a closed column restores the default split instead of nudging.
    await expect(panel.getByRole("separator", { name: "调整列表宽度" })).toHaveAttribute(
      "aria-valuenow",
      /^[1-9]\d*$/u,
    );
  });

  test("with nothing open the list has the panel, and the reading width comes back with a document", async ({ page }) => {
    await installMockApi(page, {
      artifactContents: { "artifact-1-v1": "综述的内容" },
      artifacts: [output("artifact-1", 1, { title: "综述" })],
      sessions: [makeSession()],
    });
    // The issue's own state is a panel the reader opened once and the app
    // remembered: open it from the stored flag, so the journey does not race
    // the bar control being replaced while boot settles.
    await page.addInitScript(
      ([key, value]) => localStorage.setItem(key, value),
      [RIGHT_PANEL_STORAGE_KEY, "1"] as const,
    );
    await page.goto("/");
    const panel = page.locator(".workspace-panel");
    await expect(panel).toBeVisible();

    // #1866: no document open is one list column — no half-panel placeholder,
    // no divider against a column that is not there, no draggable edge for a
    // width the content decides.
    await expect(panel).toHaveClass(/is-compact/u);
    const compact = (await panel.boundingBox())!.width;
    expect(compact).toBeLessThanOrEqual(300);
    await expect(panel.locator(".panel-doc")).toHaveCount(0);
    await expect(panel.getByRole("separator", { name: "调整列表宽度" })).toHaveCount(0);
    await expect(panel.getByRole("separator", { name: "调整面板宽度" })).toHaveCount(0);

    // Opening a row brings back the remembered reading width and the two
    // columns; the list did not spend that width while nothing was open.
    await panel.getByRole("button", { name: "综述" }).click();
    await expect(panel).not.toHaveClass(/is-compact/u);
    await expect(panel.locator(".panel-doc")).toBeVisible();
    const reading = (await panel.boundingBox())!.width;
    expect(reading).toBeGreaterThan(compact + 100);
    await expect(panel.locator(".doc-body")).toContainText("综述的内容");

    // The group without the document goes compact again; the other group's
    // open document and its width are still there on the way back.
    await panel.getByRole("tab", { name: "工作区" }).click();
    await expect(panel).toHaveClass(/is-compact/u);
    await panel.getByRole("tab", { name: "产物" }).click();
    await expect(panel).not.toHaveClass(/is-compact/u);
    await expect(panel.locator(".doc-body")).toContainText("综述的内容");
  });
});

test.describe("三栏的窄端", () => {
  // #1634 F4/F6/F7: the three-column row needs the middle one to hold the
  // widest composer footer this build draws (English's 273px, plus the 12px the
  // job measured it over, so a 348 column). The window needed for that now
  // depends on the task column's width, which the user can drag: 1208 at the
  // default 296. Below the width the current column needs, `App` closes the
  // panel; below 1101 it cannot be on screen at all, so its control is not
  // offered.
  const LOCALE_KEY = "sciencediscovery-desktop:locale";
  const toggleName = { en: "Workspace panel", zh: "工作区面板" } as const;

  for (const locale of ["zh", "en"] as const) {
    const toggle = toggleName[locale];

    test(`${locale}: narrowing into the band keeps the panel and narrows the column`, async ({ page }) => {
      // The constraint is derived from what is open, not from how it was
      // opened: a panel that is already up keeps the column, and the column
      // gives back only the pixels the three-column budget needs (F11 on
      // #1634). The column's width is now the user's, so the budget takes it
      // from the column rather than folding the column away.
      await page.addInitScript(
        ([key, value]) => localStorage.setItem(key, value),
        [LOCALE_KEY, locale === "en" ? "en" : "zh-CN"] as const,
      );
      await page.setViewportSize({ width: 1440, height: 800 });
      await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
      await page.goto("/");
      await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
      await page.getByRole("button", { name: toggle }).click();
      await expect(page.locator(".workspace-panel")).toBeVisible();

      await page.setViewportSize({ width: 1207, height: 800 });
      await expect(page.locator(".workspace-panel")).toBeVisible();
      await expect(page.locator(".sidebar")).toBeVisible();
      // 1207 - 84 - 480 - 348 = 295: the column gives back exactly one pixel.
      const column = await page.locator(".sidebar").boundingBox();
      expect(column).not.toBeNull();
      expect(column!.width).toBeLessThan(296);
      await expect(page.locator(".app-shell")).toHaveClass(/panel-open/u);
      // The bar's toggle is gone because the panel is the one on screen.
      await expect(page.getByRole("button", { name: toggle })).toHaveCount(0);
      // The space came from the task column, not from the transcript.
      const footer = page.locator(".composer-footer").first();
      expect(await footer.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
    });

    test(`${locale}: in the band opening the panel narrows the column`, async ({ page }) => {
      await page.addInitScript(
        ([key, value]) => localStorage.setItem(key, value),
        [LOCALE_KEY, locale === "en" ? "en" : "zh-CN"] as const,
      );
      await page.setViewportSize({ width: 1207, height: 800 });
      await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
      await page.goto("/");
      await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
      await expect(page.locator(".sidebar")).toBeVisible();

      await page.getByRole("button", { name: toggle }).click();
      await expect(page.locator(".workspace-panel")).toBeVisible();
      await expect(page.locator(".sidebar")).toBeVisible();
      const column = await page.locator(".sidebar").boundingBox();
      expect(column).not.toBeNull();
      expect(column!.width).toBeLessThan(296);

      const footer = page.locator(".composer-footer").first();
      expect(await footer.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
      const mainBox = await page.locator(".main-area").boundingBox();
      const sendBox = await page.locator(".send-button-icon").first().boundingBox();
      expect(mainBox).not.toBeNull();
      expect(sendBox).not.toBeNull();
      expect(sendBox!.x).toBeGreaterThanOrEqual(mainBox!.x);
      expect(sendBox!.x + sendBox!.width).toBeLessThanOrEqual(mainBox!.x + mainBox!.width + 1);
    });

    test(`${locale}: at 1208 the three columns stand together`, async ({ page }) => {
      await page.addInitScript(
        ([key, value]) => localStorage.setItem(key, value),
        [LOCALE_KEY, locale === "en" ? "en" : "zh-CN"] as const,
      );
      await page.setViewportSize({ width: 1208, height: 800 });
      await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
      await page.goto("/");
      await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
      await page.getByRole("button", { name: toggle }).click();
      await expect(page.locator(".workspace-panel")).toBeVisible();
      await expect(page.locator(".sidebar")).toBeVisible();
      const footer = page.locator(".composer-footer").first();
      expect(await footer.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
    });

    test(`${locale}: where both columns fit, 显示侧栏 only restores the column`, async ({ page }) => {
      // F12: closing the panel here would undo exactly what #1634 added.
      await page.addInitScript(
        ([key, value]) => localStorage.setItem(key, value),
        [LOCALE_KEY, locale === "en" ? "en" : "zh-CN"] as const,
      );
      await page.setViewportSize({ width: 1280, height: 800 });
      await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
      await page.goto("/");
      await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
      await page.getByRole("button", { name: toggle }).click();
      await expect(page.locator(".workspace-panel")).toBeVisible();

      // Collapse the task column the way the reader would, then ask for it back.
      await page.getByRole("button", { name: locale === "en" ? "Collapse sidebar" : "收起侧栏" }).click();
      await expect(page.locator(".sidebar")).toBeHidden();
      await page.getByRole("button", { name: locale === "en" ? "Show sidebar" : "显示侧栏" }).click();
      await expect(page.locator(".sidebar")).toBeVisible();
      await expect(page.locator(".workspace-panel")).toBeVisible();
    });

    test(`${locale}: at 960 the panel is not offered at all`, async ({ page }) => {
      // The desktop allows 960: below 1101 the panel cannot be on screen, so the
      // control is absent rather than opening a state nothing renders (F7).
      await page.addInitScript(
        ([key, value]) => localStorage.setItem(key, value),
        [LOCALE_KEY, locale === "en" ? "en" : "zh-CN"] as const,
      );
      await page.setViewportSize({ width: 960, height: 800 });
      await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
      await page.goto("/");
      await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
      await expect(page.locator(".sidebar")).toBeVisible();
      await expect(page.getByRole("button", { name: toggle })).toHaveCount(0);
      // The panel is rendered for the whole task page and only hidden, so the
      // assertion is about visibility, not existence (F9 on #1634).
      await expect(page.locator(".workspace-panel")).toBeHidden();
    });
  }
});


// #2090 I04: the settings row seeds the Idea Tree command only when both
// preconditions hold — the parameters were actually read, and a Session is open
// to carry them. A failed read must leave the composer untouched and write
// nothing, rather than seeding a token that would run on deployment defaults.
test("研究思路树 seeds nothing and writes nothing when its settings cannot be read", async ({ page }) => {
  const mock = await installMockApi(page, { sessions: [makeSession({ messages: [] })] });
  // The card reads the global settings on open; answer that read as a failure.
  // Only the read: a later-registered route wins over installMockApi for this
  // path, so fulfilling every method here would also swallow the writes this
  // case exists to prove absent.
  await page.route("**/api/settings/idea-tree", route => {
    if (route.request().method() !== "GET") return route.fallback();
    return route.fulfill({ json: { error: "settings unavailable" }, status: 503 });
  });
  await page.route("**/api/sessions/*/settings", route => route.fulfill({ json: { settings: {} } }));

  await page.goto("/");
  const sessionsBefore = mock.state.sessions.length;
  await page.getByRole("button", { name: "会话设置", exact: true }).click();
  await page.getByRole("button", { name: "研究思路树", exact: true }).click();

  const card = page.locator(".idea-tree-card");
  await expect(card).toBeVisible();
  // The read failed, so the card says so and offers no way to confirm.
  await expect(card.locator(".evolve-create-blocked")).toBeVisible();
  await expect(card.locator(".evolve-create-submit")).toBeDisabled();

  // Nothing was seeded into the composer, and cancelling writes nothing at all.
  await expect(page.locator("#composer-textarea")).toHaveValue("");
  await card.locator(".modal-close").click();
  await expect(card).toHaveCount(0);
  await expect(page.locator("#composer-textarea")).toHaveValue("");

  // Nothing that could start the research or change settings: no message send,
  // no session create, no idea-tree write. (The shell's own reads are not writes.)
  const writes = mock.calls.filter((call) => call.method !== "GET" && call.method !== "HEAD");
  const relevant = writes.filter((call) => /\/messages$|\/api\/sessions$|settings\/idea-tree|idea-tree\/research$/.test(call.path));
  expect(relevant.map((call) => `${call.method} ${call.path}`)).toEqual([]);
  expect(mock.state.sessions.length).toBe(sessionsBefore);
});

test.describe("运行中的加入队列胶囊", () => {
  // #2271: with the right panel open the transcript column is narrow, and a
  // running turn swaps the send disc for the "Add to queue" pill. The pill used
  // to be a shrinkable flex item, so the label drew past its background and the
  // right edge of `.main-area` cut it in half. These cases run the real
  // stylesheets at 1280/1440 and the reported 1780 window, in both locales, and
  // read the layout back. The wide end proves the fix does not only work where
  // the row is tight.
  const LOCALE_KEY = "sciencediscovery-desktop:locale";
  const toggleName = { en: "Workspace panel", zh: "工作区面板" } as const;
  const queueLabel = { en: "Add to queue", zh: "加入队列" } as const;

  /** A Session whose run is still going: the mock lists it as `running` and the
   *  held event stream keeps the page in that state, the way
   *  `trajectory.spec.ts` starts a live board. */
  function running(): MockOptions {
    return {
      sessions: [makeSession()],
      runsBySession: {
        [SESSION]: [{
          events: [],
          run: {
            createdAt: CREATED_AT,
            id: "run-queue",
            prompt: "运行一个任务",
            queueOrder: 0,
            sessionId: SESSION,
            status: "running",
          },
        }],
      },
      hold: { method: "GET", path: /\/api\/sessions\/[^/]+\/runs\/[^/]+\/events$/ },
    };
  }

  async function openRunning(page: Page, locale: "en" | "zh", width: number): Promise<Mock> {
    await page.addInitScript(
      ([key, value]) => localStorage.setItem(key, value),
      [LOCALE_KEY, locale === "en" ? "en" : "zh-CN"] as const,
    );
    await page.setViewportSize({ width, height: 800 });
    const mock = await installMockApi(page, running());
    await page.goto("/");
    await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
    await page.getByRole("button", { name: toggleName[locale] }).click();
    await expect(page.locator(".workspace-panel")).toBeVisible();
    // The composer only swaps in the pill once the run is read as live.
    await expect(page.locator(".send-button-icon.is-queue")).toBeVisible();
    return mock;
  }

  for (const locale of ["zh", "en"] as const) {
    for (const width of [1280, 1440, 1780] as const) {
      test(`${locale}: at ${width} the running pill keeps its label inside the key`, async ({ page }) => {
        const mock = await openRunning(page, locale, width);
        const pill = page.locator(".send-button-icon.is-queue");
        const label = pill.locator(".send-queue-label");
        const footer = page.locator(".composer-footer").first();
        const composer = page.locator(".composer").first();
        const model = page.locator(".composer-model-pill");
        const permissionLabel = page.locator(".composer-permission-label");

        await expect(label).toHaveText(queueLabel[locale]);

        const pillBox = await pill.boundingBox();
        const labelBox = await label.boundingBox();
        const mainBox = await page.locator(".main-area").boundingBox();
        const composerBox = await composer.boundingBox();
        const modelBox = await model.boundingBox();
        expect(pillBox).not.toBeNull();
        expect(labelBox).not.toBeNull();
        expect(mainBox).not.toBeNull();
        expect(composerBox).not.toBeNull();
        expect(modelBox).not.toBeNull();
        // The label sits inside the pill's own background...
        expect(labelBox!.x).toBeGreaterThanOrEqual(pillBox!.x - 1);
        expect(labelBox!.x + labelBox!.width).toBeLessThanOrEqual(pillBox!.x + pillBox!.width + 1);
        expect(labelBox!.y).toBeGreaterThanOrEqual(pillBox!.y - 1);
        expect(labelBox!.y + labelBox!.height).toBeLessThanOrEqual(pillBox!.y + pillBox!.height + 1);
        // ...the pill sits inside the composer and the column that used to cut
        // it...
        expect(pillBox!.x).toBeGreaterThanOrEqual(composerBox!.x - 1);
        expect(pillBox!.x + pillBox!.width).toBeLessThanOrEqual(composerBox!.x + composerBox!.width + 1);
        expect(pillBox!.x).toBeGreaterThanOrEqual(mainBox!.x - 1);
        expect(pillBox!.x + pillBox!.width).toBeLessThanOrEqual(mainBox!.x + mainBox!.width + 1);
        // ...the model selector keeps a readable box instead of absorbing the
        // whole shortfall...
        expect(modelBox!.width).toBeGreaterThanOrEqual(24);
        // ...and nothing along the row is wider than the box it is drawn in.
        expect(await footer.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
        expect(await pill.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
        expect(await label.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
        // The pill is no longer a flex item that gives way: the space it needs
        // is not negotiable, so it cannot become narrower than its label.
        expect(await pill.evaluate((node) => getComputedStyle(node).flexShrink)).toBe("0");
        // The permission word is the first thing the row gives up: at 1280 it
        // would starve the pill on wider font stacks; at 1440/1780 it stays.
        if (width === 1280) await expect(permissionLabel).toBeHidden();
        else await expect(permissionLabel).toBeVisible();
        mock.release();
      });
    }

    test(`${locale}: at 1200 the running pill falls back to its icon`, async ({ page }) => {
      // At the three-column floor the footer cannot hold the words even when
      // the pill refuses to shrink, so the container query drops the label
      // instead of letting the text draw outside the key. The fallback keeps
      // the idle key's 32px square, and the 420px rule has already dropped the
      // permission word, so the row itself fits.
      const mock = await openRunning(page, locale, 1200);
      const pill = page.locator(".send-button-icon.is-queue");
      const footer = page.locator(".composer-footer").first();
      const model = page.locator(".composer-model-pill");
      await expect(pill.locator(".send-queue-glyph")).toBeVisible();
      await expect(pill.locator(".send-queue-label")).toBeHidden();
      await expect(page.locator(".composer-permission-label")).toBeHidden();
      // The name the label carried is still on the control for assistive tech.
      await expect(pill).toHaveAttribute("aria-label", queueLabel[locale]);

      const pillBox = await pill.boundingBox();
      const mainBox = await page.locator(".main-area").boundingBox();
      const modelBox = await model.boundingBox();
      expect(pillBox).not.toBeNull();
      expect(mainBox).not.toBeNull();
      expect(modelBox).not.toBeNull();
      // No wider than the idle send disc it replaces.
      expect(pillBox!.width).toBeLessThanOrEqual(32.5);
      expect(pillBox!.height).toBeLessThanOrEqual(32.5);
      expect(pillBox!.x).toBeGreaterThanOrEqual(mainBox!.x - 1);
      expect(pillBox!.x + pillBox!.width).toBeLessThanOrEqual(mainBox!.x + mainBox!.width + 1);
      expect(await footer.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
      expect(await pill.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
      expect(modelBox!.width).toBeGreaterThanOrEqual(24);
      mock.release();
    });

    if (locale === "en") {
      // The CI font stack (DejaVu) makes the English label about a third
      // wider than the local Nimbus faces (76.36px becomes ~90-103px). This
      // case proves the row has room for that without weakening any assertion:
      // a 35% larger label still stays inside the key and the footer at every
      // column the report and the three-column band use.
      for (const width of [1200, 1280, 1440, 1780] as const) {
        test(`en: a 35% wider queue label still fits at ${width}`, async ({ page }) => {
          const mock = await openRunning(page, "en", width);
          await page.addStyleTag({ content: ".send-queue-label { font-size: 16.2px; }" });
          const pill = page.locator(".send-button-icon.is-queue");
          const label = pill.locator(".send-queue-label");
          const footer = page.locator(".composer-footer").first();
          if (width === 1200) {
            await expect(label).toBeHidden();
            await expect(pill.locator(".send-queue-glyph")).toBeVisible();
          } else {
            await expect(label).toBeVisible();
            const pillBox = await pill.boundingBox();
            const labelBox = await label.boundingBox();
            expect(pillBox).not.toBeNull();
            expect(labelBox).not.toBeNull();
            expect(labelBox!.x).toBeGreaterThanOrEqual(pillBox!.x - 1);
            expect(labelBox!.x + labelBox!.width).toBeLessThanOrEqual(pillBox!.x + pillBox!.width + 1);
            expect(await label.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
          }
          expect(await footer.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
          expect(await pill.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
          mock.release();
        });
      }
    }
  }
});
