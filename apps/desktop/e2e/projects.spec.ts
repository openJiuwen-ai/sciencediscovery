/**
 * E2E-META
 * Purpose: Exercise the Desktop projects journey against the deterministic API fixture.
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
 * The two writes a reader makes on a Project: rename and delete. A Project is
 * the user's own container, so it takes the same gestures a Session does — a
 * double-click on its name, a `⋯` menu — and the same gate before it goes.
 * Both writes are proved against the mock's state and against a reload, so
 * neither can pass on local React state alone.
 */
import { expect, test, type Page } from "@playwright/test";
import assert from "node:assert/strict";

import { DEFAULT_PROJECT, TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession, makeSessionWithTranscript } from "./fixtures.js";

const SECOND_PROJECT = { ...DEFAULT_PROJECT, id: "project-2", name: "蛋白质组学" };

/** The composer publishes its draft in an effect, so a navigation a test makes
 *  in the same tick can outrun the write. Wait for the record before leaving
 *  the page, the way a reader's next click would. */
async function expectDraftPersisted(page: Page, sentence: string) {
  await expect.poll(() => page.evaluate((text) => {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.startsWith("sciencediscovery-desktop:composer-draft")
        && (localStorage.getItem(key) ?? "").includes(text)) return true;
    }
    return false;
  }, sentence)).toBe(true);
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("a Project renamed by double-clicking its name is written through", async ({ page }) => {
  const mock = await installMockApi(page, { projects: [DEFAULT_PROJECT] });
  await page.goto("/");

  const fold = page.locator(".side-project-toggle", { hasText: "默认项目" });
  await expect(fold).toBeVisible();

  await fold.dblclick();
  const field = page.locator(".side-rename-input");
  await expect(field).toBeVisible();
  await field.fill("脓毒症研究");
  await field.press("Enter");

  // The column shows the server's answer, not the typed text, so a refusal
  // would leave the old name in place.
  await expect(page.locator(".side-project-toggle .label")).toHaveText("脓毒症研究");
  await expect.poll(() => mock.state.projects[0]?.name).toBe("脓毒症研究");
  expect(
    mock.calls.some(
      (call) =>
        call.method === "PATCH" &&
        call.path === "/api/projects/project-1" &&
        call.body?.includes("脓毒症研究") === true,
    ),
  ).toBe(true);

  await page.reload();

  await expect(page.locator(".side-project-toggle .label")).toHaveText("脓毒症研究");
});

test("a Project name too long for the column ends in … and still leaves room for its controls", async ({ page }) => {
  const name = "超长项目名称".repeat(12);
  await installMockApi(page, { projects: [{ ...DEFAULT_PROJECT, name }] });
  await page.goto("/");

  const row = page.locator(".side-row.side-project");
  const label = row.locator(".side-project-toggle .label");
  await expect(label).toBeVisible();

  // The name is clipped inside its own label, not laid out past the row: a
  // button's automatic minimum size is the whole name, which is how the fold
  // used to grow wider than the column and carry its `+` and `⋯` out of view.
  const clip = await label.evaluate((node) => ({
    ellipsis: getComputedStyle(node).textOverflow === "ellipsis",
    truncated: node.scrollWidth > node.clientWidth,
  }));
  assert.deepEqual(clip, { ellipsis: true, truncated: true });

  const add = page.getByRole("button", { name: `在「${name}」中新建会话` });
  const menu = page.getByRole("button", { name: "项目菜单" });
  const strip = row.locator(".side-actions");
  // At rest the fold is quiet, like a Session row. The hidden thing is the strip
  // the two controls sit in: `opacity` is a group property, so the buttons' own
  // computed opacity stays 1 under it while the group paints nothing. Hiding is
  // `opacity` + `pointer-events`, not `display: none`, so both controls stay in
  // the tab order — and Playwright's visibility check does not look at opacity at
  // all. Assert the mechanism, then, rather than the word.
  await expect(strip).toHaveCSS("opacity", "0");
  await expect(strip).toHaveCSS("pointer-events", "none");
  assert.equal(await label.evaluate((node) => getComputedStyle(node).maskImage), "none");

  // Hovering brings both back, inside the row rather than beyond the column,
  // which clips its horizontal overflow.
  await row.hover();
  await expect(strip).toHaveCSS("opacity", "1");
  await expect(strip).toHaveCSS("pointer-events", "auto");
  // The strip floats over the last 50px of the name, so on that same reveal the
  // name is masked out under it instead of being read through two transparent
  // buttons. It is a mask and not extra padding: no glyph moves, so the name
  // does not re-truncate as the pointer arrives.
  assert.match(await label.evaluate((node) => getComputedStyle(node).maskImage), /linear-gradient/u);
  const rowBox = await row.boundingBox();
  assert.ok(rowBox, "the Project row has no box");
  for (const control of [add, menu]) {
    await expect(control).toBeVisible();
    const box = await control.boundingBox();
    assert.ok(box, "a Project control has no box");
    assert.ok(
      box.x >= rowBox.x && box.x + box.width <= rowBox.x + rowBox.width + 1,
      "a Project control escaped its row",
    );
  }
});

test("deleting a Project asks first, then removes its fold", async ({ page }) => {
  const mock = await installMockApi(page, { projects: [DEFAULT_PROJECT] });
  await page.goto("/");

  // The fold's controls only take up space while the row is hovered or holds
  // the open Session; hovering is what a reader does to find them.
  await page.locator(".side-row.side-project").hover();
  await page.getByRole("button", { name: "项目菜单" }).click();
  // Click the menu's left edge: the column forms a stacking context, so the
  // part of the menu that overhangs the task pane is painted under it.
  await page.getByRole("menuitem", { name: "删除" }).click({ position: { x: 10, y: 10 } });

  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  // A Project takes its Sessions and their workspaces with it, and the body
  // says so before anything is written.
  await expect(
    dialog.getByText("删除项目「默认项目」会连同它下面的所有会话", { exact: false }),
  ).toBeVisible();

  // The name is the gate: an empty field and a partial name both leave 删除
  // disabled, so a click that lands in the wrong place cannot destroy a
  // Project and everything under it. Only the exact name enables it.
  const accept = dialog.getByRole("button", { name: "删除" });
  const nameField = dialog.getByRole("textbox", { name: /输入项目名称/u });
  await expect(accept).toBeDisabled();
  await nameField.fill("默认");
  await expect(accept).toBeDisabled();
  await nameField.fill("默认项目");
  await expect(accept).toBeEnabled();

  await dialog.locator(".secondary-button").click();
  await expect(dialog).toBeHidden();
  expect(mock.state.projects).toHaveLength(1);

  // Dismissing the dialog moves the pointer off the row, which hides the
  // controls with it.
  await page.locator(".side-row.side-project").hover();
  await page.getByRole("button", { name: "项目菜单" }).click();
  await page.getByRole("menuitem", { name: "删除" }).click({ position: { x: 10, y: 10 } });
  await page.getByRole("dialog").getByRole("textbox", { name: /输入项目名称/u }).fill("默认项目");
  await page.getByRole("dialog").getByRole("button", { name: "删除" }).click();

  await expect(page.locator(".side-project-toggle")).toHaveCount(0);
  await expect(page.getByText("还没有项目", { exact: true })).toBeVisible();
  // The menu item that opened the confirmation went away with the Project, so
  // the focus falls back to the workspace's new-session button instead of
  // <body>: the same-commit opener removal the unit layer cannot stage (#1853).
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.matches(".side-new-split > .side-new") ?? false))
    .toBe(true);
  await expect.poll(() => mock.state.projects.length).toBe(0);
  expect(
    mock.calls.some(
      (call) =>
        call.method === "DELETE" &&
        call.path === "/api/projects/project-1" &&
        call.body?.includes("project-1") === true,
    ),
  ).toBe(true);

  await page.reload();

  await expect(page.getByText("还没有项目", { exact: true })).toBeVisible();
});

test("deleting the Project of the open Session leaves a draft in the inbox", async ({ page }) => {
  // The title the delete is about is drawn only for a conversation with content
  // (#2217).
  const mock = await installMockApi(page, {
    projects: [DEFAULT_PROJECT],
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");

  // Open the Project's Session, so the conversation on screen is one the
  // delete is about to remove.
  await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
  await expect(page.locator(".task-head-title")).toHaveText("晶体结构分析");

  await page.locator(".side-row.side-project").hover();
  await page.getByRole("button", { name: "项目菜单" }).click();
  await page.getByRole("menuitem", { name: "删除" }).click({ position: { x: 10, y: 10 } });
  await page.getByRole("dialog").getByRole("textbox", { name: /输入项目名称/u }).fill("默认项目");
  await page.getByRole("dialog").getByRole("button", { name: "删除" }).click();

  // A draft, not a conversation that no longer exists: the bar is nameless and
  // the column has nothing left to list.
  await expect(page.locator(".task-head")).toHaveCount(0);
  await expect(page.getByText("还没有会话", { exact: true })).toBeVisible();
  await expect.poll(() => mock.state.sessions.length).toBe(0);
});

test("a sentence on the welcome page survives choosing another Project", async ({ page }) => {
  const mock = await installMockApi(page, { projects: [DEFAULT_PROJECT, SECOND_PROJECT] });
  await page.goto("/");

  // The reported journey starts from a Session 新建会话 has already written:
  // the welcome page is drawn over it, so switching Project has to leave that
  // Session behind without taking the sentence with it.
  await page.getByRole("button", { name: "新建会话", exact: true }).click();
  // A fresh draft is the welcome page and has no header at all (#2217).
  await expect(page.locator(".task-head")).toHaveCount(0);
  const composer = page.locator("#composer-textarea");
  const sentence = "帮我查一下钙钛矿的带隙";
  await composer.fill(sentence);
  await expectDraftPersisted(page, sentence);

  await page.getByRole("button", { name: "选择项目" }).click();
  await page.getByRole("menuitem", { name: SECOND_PROJECT.name }).click();

  await expect(composer).toHaveValue(sentence);

  // The first send now creates the Session in the Project just chosen, not in
  // the one the empty Session behind the page was made for.
  await page.getByRole("button", { name: "发送" }).click();
  await expect.poll(() => mock.state.sessions.some(
    (session) => session.projectId === SECOND_PROJECT.id
      && (session.messages ?? []).some((message) => (message as { content?: string }).content === sentence),
  )).toBe(true);
  // The sentence left the composer with the message: the draft was consumed,
  // not merely copied into the Session that now shows it.
  await expect(page.locator("#composer-textarea")).toHaveValue("");
});

test("switching Projects during attachment session creation releases the draft upload", async ({ page }) => {
  const mock = await installMockApi(page, { projects: [DEFAULT_PROJECT, SECOND_PROJECT] });
  let creating = false;
  const release = Promise.withResolvers<void>();
  await page.route("**/api/projects/*/sessions", async (route) => {
    if (route.request().method() === "POST" && route.request().url().includes(`/projects/${DEFAULT_PROJECT.id}/`)) {
      creating = true;
      await release.promise;
    }
    await route.fallback();
  });
  try {
    await page.goto("/");
    await page.getByRole("button", { name: "选择项目" }).click();
    await page.getByRole("menuitem", { name: DEFAULT_PROJECT.name }).click();
    const picker = page.locator(".composer-file-input");
    const upload = page.getByRole("button", { name: "上传文件" });
    await expect(upload).toBeEnabled();
    await picker.setInputFiles({ name: "old.csv", mimeType: "text/csv", buffer: Buffer.from("n\n1\n") });
    await expect.poll(() => creating).toBe(true);
    await expect(upload).toBeDisabled();

    await page.getByRole("button", { name: "选择项目" }).click();
    await page.getByRole("menuitem", { name: SECOND_PROJECT.name }).click();
    await expect(upload).toBeEnabled();
    release.resolve();
    await expect(page.locator(".attach-card")).toHaveCount(0);
    await expect(upload).toBeEnabled();

    await picker.setInputFiles({ name: "new.csv", mimeType: "text/csv", buffer: Buffer.from("n\n2\n") });
    await expect(page.locator(".attach-card.is-uploaded")).toContainText("new.csv");
    await expect.poll(() => mock.state.sessions.some((session) => session.projectId === SECOND_PROJECT.id)).toBe(true);
  } finally {
    release.resolve();
  }
});

test("a new Session's sentence comes back when the reader switches away and returns", async ({ page }) => {
  const mock = await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
  await page.goto("/");
  await expect(page.locator(".task-head-title")).toHaveText("晶体结构分析");

  await page.getByRole("button", { name: "新建会话", exact: true }).click();
  await expect(page.locator(".task-head")).toHaveCount(0);
  const composer = page.locator("#composer-textarea");
  await composer.fill("新会话里的草稿");
  await expectDraftPersisted(page, "新会话里的草稿");

  // Leave for the conversation that was already there. The new Session stays
  // on the server, unnamed and unlisted, which is why 新建会话 is the way back.
  await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
  await expect(page.locator(".task-head-title")).toHaveText("晶体结构分析");
  await expect(composer).toHaveValue("");

  // The existing conversation keeps a draft of its own, so the two surfaces
  // cannot overwrite each other on the way back.
  await composer.fill("已有会话里的草稿");
  await expectDraftPersisted(page, "已有会话里的草稿");

  await page.getByRole("button", { name: "新建会话", exact: true }).click();
  await expect(page.locator(".task-head")).toHaveCount(0);
  await expect(composer).toHaveValue("新会话里的草稿");

  await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
  await expect(composer).toHaveValue("已有会话里的草稿");

  // The unnamed Session is still the one the button reuses; nothing was
  // written into it.
  assert.equal(mock.state.sessions.filter((session) => session.title === "Untitled session").length, 1);
});

test("a sentence saved for a conversation survives a reload", async ({ page }) => {
  await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
  await page.goto("/");
  await expect(page.locator(".task-head-title")).toHaveText("晶体结构分析");

  const composer = page.locator("#composer-textarea");
  await composer.fill("刷新之后还要看到这句话");
  await expectDraftPersisted(page, "刷新之后还要看到这句话");

  await page.reload();

  await expect(page.locator(".task-head-title")).toHaveText("晶体结构分析");
  await expect(composer).toHaveValue("刷新之后还要看到这句话");
});

/**
 * #2213: the two things the column got wrong about its own hierarchy. A
 * Project's name names the block its Sessions hang under, so it must start on
 * the same guide as theirs; and the `+` beside 项目 is the same control as the
 * other two add buttons, so it has to be drawn the same way. Measured on the
 * rendered column — a static read of the stylesheet is what predicted the
 * offset, and it was off by a pixel.
 */
test("a Project name and its child Session names share one text guide, and 项目's + is the shared icon", async ({ page }) => {
  const longProject = "超长项目名称".repeat(8);
  const longSession = "超长会话名称".repeat(6);
  await installMockApi(page, {
    projects: [{ ...DEFAULT_PROJECT, name: longProject }],
    // Both Sessions carry a transcript: this case measures the column against a
    // conversation that has content, not against the welcome page an empty
    // Session now draws (#2217).
    sessions: [
      makeSessionWithTranscript({ id: "s1", title: "晶体结构分析" }),
      makeSessionWithTranscript({ id: "s2", title: longSession }),
    ],
  });
  await page.goto("/");

  const projectToggle = page.getByRole("button", { name: longProject, exact: true });
  const projectLabel = projectToggle.locator(".label");
  await expect(projectLabel).toBeVisible();
  if (await projectToggle.getAttribute("aria-expanded") === "false") {
    await projectToggle.click();
  }
  await expect(projectToggle).toHaveAttribute("aria-expanded", "true");
  const sessionLabel = page.locator(".side-session-name").first();
  await expect(sessionLabel).toBeVisible();

  const edges = () =>
    page.evaluate(() => {
      const left = (selector: string) => {
        const node = document.querySelector(selector);
        return node === null ? null : node.getBoundingClientRect().left;
      };
      return {
        project: left(".side-row.side-project .side-project-toggle .label"),
        session: left(".side-session-name"),
      };
    });

  const assertSharedGuide = async (state: string) => {
    const { project, session } = await edges();
    expect(project, `${state}: the Project name is rendered`).not.toBeNull();
    expect(session, `${state}: a child Session name is rendered`).not.toBeNull();
    assert.ok(
      Math.abs((project as number) - (session as number)) <= 1,
      `${state}: the Project name starts at ${project}, its child Session at ${session}`,
    );
  };

  await assertSharedGuide("at rest");

  // The long names are what the report asked to hold too: a name that truncates
  // keeps the same start, because the edge belongs to the row, not the text.
  const clipping = await projectLabel.evaluate((node) => ({
    ellipsis: getComputedStyle(node).textOverflow === "ellipsis",
    truncated: node.scrollWidth > node.clientWidth,
  }));
  assert.deepEqual(clipping, { ellipsis: true, truncated: true });

  await page.locator(".side-row.side-project").first().hover();
  await assertSharedGuide("hovered");

  await sessionLabel.click();
  await page.mouse.move(5, 5);
  await assertSharedGuide("with the child Session selected");

  // 项目's `+`: the same 16px / 1.8 stroke glyph as 新建会话 and the Project
  // row's own `+`, in the same 26px target, still revealed only on hover.
  const add = page.locator(".side-label-row .side-mini-button.is-add");
  const box = await add.boundingBox();
  assert.deepEqual(box === null ? null : { height: box.height, width: box.width }, { height: 26, width: 26 });
  const glyph = add.locator("svg");
  await expect(glyph).toHaveCount(1);
  assert.deepEqual(
    await glyph.evaluate((node) => ({
      stroke: node.getAttribute("stroke-width"),
      viewBox: node.getAttribute("viewBox"),
      width: node.getBoundingClientRect().width,
    })),
    { stroke: "1.8", viewBox: "0 0 24 24", width: 16 },
  );
  assert.equal(await add.evaluate((node) => getComputedStyle(node).opacity), "0", "quiet until the heading is pointed at");
  await page.locator(".side-label-row").hover();
  await expect
    .poll(() => add.evaluate((node) => getComputedStyle(node).opacity))
    .toBe("1");
  await add.click();
  await expect(page.getByRole("dialog")).toBeVisible();
});
