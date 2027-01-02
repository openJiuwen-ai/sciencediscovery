/**
 * E2E-META
 * Purpose: Exercise the Desktop structure viewer journey against the deterministic API fixture.
 * Steps:
 *   1. Open a structure file in the workspace panel and wait for Mol* to draw it.
 *   2. Assert the box's corners, badge, mouse hint, reset button and both ways into full screen.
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
 * The three-dimensional view a structure file opens into.
 *
 * It cannot be a static case: the component imports Mol*'s stylesheet and
 * starts a second React root, neither of which runs under the test runner's
 * Node module loader. What is worth proving is the box around it — which files
 * get one, what the badge says, the two ways into the full-screen view, and the
 * two controls the box carries itself (#2465): the hint that says what the
 * mouse does, and the button that puts the camera back.
 */
import assert from "node:assert/strict";

import { expect, test, type Locator, type Page } from "@playwright/test";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSessionWithTranscript, type JsonRecord } from "./fixtures.js";

/** Two atoms of alanine, enough for Mol* to recognise a PDB. */
const PDB = [
  "ATOM      1  CA  ALA A   1      11.104  13.207   8.783  1.00 20.00           C",
  "ATOM      2  CB  ALA A   1      12.560  13.600   8.783  1.00 20.00           C",
  "END",
  "",
].join("\n");

/**
 * Five atoms of alanine, deliberately lopsided.
 *
 * `PDB` above is symmetric about the z axis — both atoms sit at the same y and
 * z — so it looks the same from either side and a camera left on the far side
 * of the model would still pass a frame comparison. The reset case needs a
 * structure whose two sides differ, or it cannot tell the opening view from its
 * mirror (#2465).
 */
const ASYMMETRIC_PDB = [
  "ATOM      1  N   ALA A   1      11.104  13.207   8.783  1.00 20.00           N",
  "ATOM      2  CA  ALA A   1      12.560  13.600   8.783  1.00 20.00           C",
  "ATOM      3  C   ALA A   1      13.100  12.300   9.500  1.00 20.00           C",
  "ATOM      4  O   ALA A   1      12.500  11.300   9.900  1.00 20.00           O",
  "ATOM      5  CB  ALA A   1      13.000  15.000   8.100  1.00 20.00           C",
  "END",
  "",
].join("\n");

/**
 * Mol* refuses a WebGL context that comes with a "major performance caveat",
 * which is exactly what a headless browser without a GPU offers. SwiftShader is
 * the software rasteriser the browser ships for this, and asking for it by name
 * is what gives these cases a model to look at instead of Mol*'s notice that
 * WebGL is missing. Without it the page still renders, so every case that does
 * not need a frame keeps working.
 */
test.use({ launchOptions: { args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] } });

function file(path: string, content: string = PDB): JsonRecord {
  return { modifiedAt: "2026-10-01T09:30:00.000Z", path, size: content.length };
}

/** The labels this spec drives, per interface language. */
const LABELS = {
  "zh-CN": { locale: "zh-CN", panel: "工作区面板", tab: "工作区" },
  en: { locale: "en", panel: "Workspace panel", tab: "Workspace" },
} as const;

type Locale = keyof typeof LABELS;

async function openFile(page: Page, name: string, locale: Locale = "zh-CN"): Promise<Locator> {
  const labels = LABELS[locale];
  if (locale !== "zh-CN") {
    await page.addInitScript(
      ([key, value]) => localStorage.setItem(key, value),
      ["sciencediscovery-desktop:locale", labels.locale] as const,
    );
  }
  await page.goto("/");
  await page.getByRole("button", { name: labels.panel }).click();
  const panel = page.locator(".workspace-panel");
  // The panel opens on 产物; a structure in the workspace is one tab away.
  await panel.getByRole("tab", { name: labels.tab }).click();
  await panel.getByRole("button", { name: new RegExp(name.replace(".", "\\."), "u") }).click();
  return panel;
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("a structure file opens the viewer, and the box is the way into full screen", async ({ page }) => {
  await installMockApi(page, {
    fileContents: { "crystal.pdb": PDB },
    files: [file("crystal.pdb")],
    sessions: [makeSessionWithTranscript()],
  });
  const panel = await openFile(page, "crystal.pdb");

  const viewer = panel.getByRole("group", { name: "crystal.pdb 的三维结构" });
  // Mol* is loaded on first use and is an order of magnitude larger than the
  // rest of the app, so the first structure in a dev server takes a while.
  await expect(viewer).toBeVisible({ timeout: 30_000 });
  // The badge names the format it read and, once the plugin is up, how many
  // atoms it holds. The count depends on Mol* finishing its load.
  await expect(viewer.locator(".molstar-badge")).toContainText("PDB");
  // Square corners (#2465): the box is a plate, not a card.
  await expect(viewer).toHaveCSS("border-radius", "0px");

  // A click on the model is a request for the whole window; a drag is a
  // rotation and must not be mistaken for one.
  await viewer.click({ position: { x: 4, y: 4 } });

  const full = panel.locator(".molstar-shell.is-fullscreen");
  await expect(full).toBeVisible();
  await expect(full).toContainText("crystal.pdb");
  const close = full.getByRole("button", { name: "退出全屏" });
  await expect(close).toBeVisible();

  // Escape is the second way out, beside the ✕.
  await page.keyboard.press("Escape");

  await expect(panel.locator(".molstar-shell.is-fullscreen")).toHaveCount(0);
  await expect(viewer).toBeVisible();
});

/** The model itself, out of the way of the badge and the new controls. */
async function modelFrame(page: Page, viewer: Locator): Promise<Buffer> {
  const box = await viewer.boundingBox();
  assert.ok(box !== null, "the structure box has no box");
  return page.screenshot({
    clip: { height: Math.round(box.height * 0.6), width: Math.round(box.width * 0.6), x: box.x, y: box.y },
  });
}

/** Whether the canvas has anything but the page's own paper on it yet. */
async function modelDrawn(canvas: Locator): Promise<boolean> {
  return canvas.evaluate((element) => {
    const source = element as HTMLCanvasElement;
    const scratch = document.createElement("canvas");
    scratch.width = source.width;
    scratch.height = source.height;
    const context = scratch.getContext("2d");
    if (context === null) return false;
    context.drawImage(source, 0, 0);
    const { data } = context.getImageData(0, 0, scratch.width, scratch.height);
    // Mol* paints onto white, so anything darker than the paper is the model.
    // A transparent pixel is the unpainted WebGL canvas (Mol* asks for an alpha
    // channel), not a model: reading only the red byte would treat it as dark.
    for (let index = 0; index < data.length; index += 4 * 53) {
      const alpha = data[index + 3] ?? 0;
      if (alpha !== 0 && (data[index] ?? 255) < 240) return true;
    }
    return false;
  });
}

/**
 * The frame the camera has come to rest on.
 *
 * Mol* draws in an animation loop and every camera change is a transition, so a
 * screenshot taken too early is either an empty box or a frame nobody ever sees
 * again. The answer is a poll, not a sleep: a drawn canvas whose last two grabs
 * match is a still picture, and how long the transition takes is the machine's
 * business, not this file's.
 */
async function settledFrame(page: Page, viewer: Locator, canvas: Locator): Promise<Buffer> {
  let previous: Buffer | undefined;
  let settled: Buffer | undefined;
  await expect.poll(async () => {
    if (!(await modelDrawn(canvas))) {
      previous = undefined;
      return false;
    }
    const next = await modelFrame(page, viewer);
    const still = previous !== undefined && next.equals(previous);
    previous = next;
    if (still) settled = next;
    return still;
  }, { message: "Mol* never came to rest on a drawn frame", timeout: 20_000 }).toBe(true);
  assert.ok(settled !== undefined);
  return settled;
}

test("the reset button puts the model back where it opened, without opening full screen", async ({ page }) => {
  await installMockApi(page, {
    fileContents: { "alanine.pdb": ASYMMETRIC_PDB },
    files: [file("alanine.pdb", ASYMMETRIC_PDB)],
    sessions: [makeSessionWithTranscript()],
  });
  const panel = await openFile(page, "alanine.pdb");

  const viewer = panel.getByRole("group", { name: "alanine.pdb 的三维结构" });
  const reset = viewer.getByRole("button", { name: "还原初始位置" });
  await expect(reset).toBeVisible({ timeout: 30_000 });

  // The frames are the evidence, so this case needs a drawn model: without a
  // WebGL context Mol* shows its notice instead and there is nothing to compare.
  const canvas = viewer.locator(".molstar-canvas canvas");
  if (await canvas.count() === 0) test.skip(true, "BLOCKED: this browser gave Mol* no WebGL context, so there is no frame to compare");

  // The component settles the view twice after the load, and each settle is a
  // camera transition: wait for a frame instead of guessing how long one takes.
  const opening = await settledFrame(page, viewer, canvas);

  // Turn the model the way a reader does: a left-button drag across it. The
  // distance has to leave the view direction past 90 degrees, because that is
  // where the camera crosses to the far side of the model — the case a reset
  // that only re-frames the scene gets wrong. Mol*'s trackball turns a few
  // degrees per pixel, so a sixth of this canvas is well past the crossing and
  // still short of a full turn; the cap keeps a wider box from spinning further.
  const box = await canvas.boundingBox();
  assert.ok(box !== null, "the canvas has no box");
  const drag = Math.min(40, Math.round(box.width * 0.16));
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + drag, startY + Math.round(drag / 3), { steps: 12 });
  await page.mouse.up();
  await expect
    .poll(async () => (await modelFrame(page, viewer)).equals(opening), { message: "the drag did not turn the model, so the reset below would prove nothing" })
    .toBe(false);

  await reset.click();

  // Back to the opening frame, whenever the camera transition finishes.
  await expect
    .poll(async () => (await modelFrame(page, viewer)).equals(opening), { message: "the reset did not put the camera back where the file opened", timeout: 20_000 })
    .toBe(true);

  // The button sits inside the box, and the box is one big "open full screen"
  // target: the click must reach the button and stop there.
  await expect(panel.locator(".molstar-shell.is-fullscreen")).toHaveCount(0);
  await expect(viewer).toBeVisible();

  // The hint explains the mouse; it must not sit over the model as a target.
  await expect(viewer.locator(".molstar-hint")).toHaveCSS("pointer-events", "none");
});

test("the hint shortens in the panel's narrow column and loses no gesture", async ({ page }) => {
  await installMockApi(page, {
    fileContents: { "crystal.pdb": PDB },
    files: [file("crystal.pdb")],
    sessions: [makeSessionWithTranscript()],
  });
  const panel = await openFile(page, "crystal.pdb");

  const viewer = panel.getByRole("group", { name: "crystal.pdb 的三维结构" });
  await expect(viewer.locator(".molstar-hint")).toBeVisible({ timeout: 30_000 });
  const long = viewer.locator(".molstar-hint-long");
  const short = viewer.locator(".molstar-hint-short");
  // The panel's floor is 480 px, and the column the document gets out of that is
  // far narrower than the whole sentence: the short form is the one shown, and
  // it still names all three gestures.
  const panelBox = await panel.boundingBox();
  assert.ok(panelBox !== null);
  assert.ok(panelBox.width >= 480, `the panel is ${panelBox.width}px wide, below its own floor of 480`);
  await expect(short).toBeVisible();
  await expect(long).toBeHidden();
  for (const gesture of [/左键/u, /右键/u, /滚轮/u]) await expect(short).toContainText(gesture);

  // Neither the hint nor the button may leave the box at that width.
  const box = await viewer.boundingBox();
  const controls = await viewer.locator(".molstar-controls").boundingBox();
  assert.ok(box !== null && controls !== null);
  assert.ok(controls.x >= box.x && controls.x + controls.width <= box.x + box.width + 1);
  assert.ok(controls.y + controls.height <= box.y + box.height + 1);
  // The hint wraps between gestures, never inside one: the short form is three
  // unbreakable runs, so a narrow column cannot leave `滚` on one line.
  assert.equal(await short.locator(".molstar-hint-clause").count(), 3);
});

test("a wide panel gets the whole sentence", async ({ page }) => {
  // The box answers to the panel's width, not the window's: the panel is what
  // the reader drags. It opens at 720, which the 1440-wide test window cannot
  // give it beside the task column, so this case widens both.
  await page.setViewportSize({ width: 1920, height: 1000 });
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    ["sciencediscovery-desktop:panel-width", JSON.stringify(1100)] as const,
  );
  await installMockApi(page, {
    fileContents: { "crystal.pdb": PDB },
    files: [file("crystal.pdb")],
    sessions: [makeSessionWithTranscript()],
  });
  const panel = await openFile(page, "crystal.pdb");

  const viewer = panel.getByRole("group", { name: "crystal.pdb 的三维结构" });
  await expect(viewer.locator(".molstar-hint-long")).toBeVisible({ timeout: 30_000 });
  await expect(viewer.locator(".molstar-hint-short")).toBeHidden();
  for (const gesture of [/左键/u, /右键/u, /滚轮/u]) await expect(viewer.locator(".molstar-hint-long")).toContainText(gesture);
});

test("the hint speaks English when the interface does", async ({ page }) => {
  await installMockApi(page, {
    fileContents: { "crystal.pdb": PDB },
    files: [file("crystal.pdb")],
    sessions: [makeSessionWithTranscript()],
  });
  const panel = await openFile(page, "crystal.pdb", "en");

  const viewer = panel.getByRole("group", { name: "3D structure of crystal.pdb" });
  const hint = viewer.locator(".molstar-hint");
  await expect(hint).toBeVisible({ timeout: 30_000 });
  // Whichever length the column has room for, all three gestures are named in
  // English — the file the reader opens is the same one.
  for (const gesture of [/left-drag|left mouse|left button/iu, /right-drag|right mouse|right button/iu, /scroll/iu]) {
    await expect(hint).toContainText(gesture);
  }
  await expect(viewer.getByRole("button", { name: "Reset the view" })).toBeVisible();
});

test("a file that is not a structure is shown as text, with no viewer", async ({ page }) => {
  await installMockApi(page, {
    fileContents: { "notes.txt": "晶格常数是 5.43 Å。" },
    files: [file("notes.txt")],
    sessions: [makeSessionWithTranscript()],
  });
  const panel = await openFile(page, "notes.txt");

  await expect(panel.locator(".doc-body")).toContainText("晶格常数是 5.43 Å。");
  await expect(panel.getByRole("group", { name: /三维结构/u })).toHaveCount(0);
});
