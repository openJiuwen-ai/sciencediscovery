/**
 * E2E-META
 * Purpose: Exercise an answer's workspace image, file link and long code block against the deterministic API fixture.
 * Steps:
 *   1. Open a Session whose finished run answers with a relative image, a file link and a long fenced block.
 *   2. Assert the image is drawn from the workspace bytes, not as a broken app-relative image.
 *   3. Assert the file link is a file link and opens the file in the right panel.
 *   4. Assert the long block renders in full, in a card with its language header.
 *   5. Assert a path the workspace does not hold says the image was not found.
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

import { expect, test } from "@playwright/test";

import { CREATED_AT, installMockApi, makeSession, TOKEN, TOKEN_STORAGE_KEY } from "./fixtures.js";

const SESSION = "session-1";
const RUN = "run-media";
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200" fill="#eef5ff"/><text x="200" y="105" font-size="28" font-family="sans-serif" text-anchor="middle" fill="#0f63d8">pillars</text></svg>`;

const CODE = Array.from({ length: 40 }, (_, index) => `value_${index} = ${index}`).join("\n");
const ANSWER = [
  "架构图如下：",
  "",
  "![五大架构竞争力支柱](figures/架构图.svg)",
  "",
  "脚本见 [gen_pillars.py](gen_pillars.py)。",
  "",
  "```python",
  CODE,
  "```",
  "",
  "![不存在的图](figures/missing.png)",
].join("\n");

const FILES = [
  { modifiedAt: CREATED_AT, path: "figures/架构图.svg", size: SVG.length },
  { modifiedAt: CREATED_AT, path: "gen_pillars.py", size: 2_048 },
];

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("an answer shows a workspace image, a file link and a long block in full", async ({ page }) => {
  const session = makeSession({
    title: "支柱",
    messages: [
      { content: "生成架构图和脚本", createdAt: CREATED_AT, id: "user-1", role: "user" },
      { content: ANSWER, createdAt: CREATED_AT, id: "assistant-1", role: "assistant" },
    ],
  });
  const run = {
    id: RUN, sessionId: SESSION, userMessageId: "user-1", createdAt: CREATED_AT, finishedAt: CREATED_AT,
    prompt: "生成架构图和脚本", queueOrder: 0, status: "completed", assistantMessageId: "assistant-1",
  };
  await installMockApi(page, {
    files: FILES,
    runsBySession: {
      [SESSION]: [{
        run,
        events: [
          { run: { ...run, status: "running" }, type: "run.queued" },
          { model: { name: "Qwen Max" }, runId: RUN, settings: {}, type: "run.started" },
          { responseId: "response-1", turn: 1, type: "assistant.response.started" },
          { delta: ANSWER, responseId: "response-1", turn: 1, type: "assistant.delta" },
          { files: FILES, message: { id: "assistant-1", role: "assistant", content: ANSWER, createdAt: CREATED_AT }, type: "run.completed" },
          { run, status: "completed", type: "run.status" },
        ],
      }],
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
  const held = new Set(FILES.map((file) => file.path));
  await page.route(`**/api/sessions/${SESSION}/file?*`, async route => {
    const path = new URL(route.request().url()).searchParams.get("path") ?? "";
    if (!held.has(path)) {
      await route.fulfill({
        body: JSON.stringify({ error: "File not found" }),
        contentType: "application/json; charset=utf-8",
        status: 404,
      });
      return;
    }
    await route.fulfill({
      body: path.endsWith(".svg") ? SVG : `# ${path}\n`,
      contentType: path.endsWith(".svg") ? "image/svg+xml" : "text/markdown; charset=utf-8",
      status: 200,
    });
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  const project = page.locator(".side-project-toggle").filter({ hasText: "默认项目" });
  await expect(project).toBeVisible();
  if (await project.getAttribute("aria-expanded") === "false") await project.click();
  await page.locator(".side-project").filter({ has: project }).locator("..")
    .locator(".side-session").filter({ hasText: session.title }).click();
  await expect(page.locator("#composer-textarea")).toBeEnabled();

  // The image is drawn from the workspace bytes, not requested as an
  // app-relative URL.
  const image = page.locator(".md-image").first();
  await expect(image).toBeVisible();
  await expect(image).toHaveAttribute("src", /^data:image\/svg\+xml;base64,/u);

  // The file link is a file link, and pressing it opens the file in the panel.
  const link = page.locator(".md-file-link").filter({ hasText: "gen_pillars.py" });
  await expect(link).toHaveCount(1);
  await link.click();
  await expect(page.locator(".workspace-panel")).toContainText("gen_pillars.py");

  // Forty lines render in full inside a card: the header names the language,
// and the last line is in the document rather than behind a summary.
  const block = page.locator(".md-code-block").filter({ hasText: "value_39 = 39" });
  await expect(block).toHaveCount(1);
  await expect(block.locator(".md-code-lang")).toHaveText("python");
  await expect(block.getByRole("button", { name: "自动换行" })).toBeVisible();
  await expect(block.getByRole("button", { name: "复制代码" })).toBeVisible();

  // A path the workspace does not hold says so instead of leaving a broken image.
  await expect(page.getByText("图片未找到：figures/missing.png")).toBeVisible();
});