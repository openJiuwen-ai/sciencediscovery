/**
 * E2E-META
 * Purpose: A researcher writes a formula on the composer's sketchpad, has it read, corrects the text and inserts it into the message; reads an attached photo the same way; and is told plainly when no model reads images or reading is not installed.
 * Steps:
 *   1. Open a conversation whose model list holds a model marked as reading images, and open the sketchpad from the composer's pen button.
 *   2. Draw two strokes with the mouse and one with a pen that reports pressure, undo the last, and read; the request carries the strokes in their full shape.
 *   3. Check the reading (image shown, kind, editable LaTeX), correct it, insert it: the draft holds the text and the keyboard focus, and the drawing becomes an attachment card.
 *   4. Upload a PNG and use its card's Read: the pad reads it by its path in the files.
 *   5. Beside the button that adds local context: the pen closes that button's open menu, and a chosen file and an inserted drawing stay in the message together.
 *   6. With only a text model, the pad names the problem and does not read; with the library absent, it shows the server's sentence.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks; the two ink routes are answered by this spec.
 * Type: mocked
 * LLM: none; the reading is deterministic fixture data.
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

/**
 * The composer's sketchpad: drawing, reading, correcting, inserting, and the
 * two ways it says it cannot read. The ink routes are answered here, after the
 * shared mock is installed, so they take precedence over its 404.
 */
import { expect, test, type Page, type Route } from "@playwright/test";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession, type ModelRecord } from "./fixtures.js";

const VISION: ModelRecord & { vision: boolean } = { id: "vision-1", model: "vl-max", name: "Vision Max", providerId: "provider-1", vision: true };
const TEXT_ONLY: ModelRecord & { vision: boolean } = { id: "model-1", model: "qwen-max", name: "Qwen Max", providerId: "provider-1", vision: false };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

interface InkRoutes {
  reads: Array<Record<string, any>>;
}

async function answerInk(page: Page, status: Record<string, unknown> = { available: true, profiles: [{ description: "Formulas", id: "mathematics", label: "Mathematics" }] }): Promise<InkRoutes> {
  const recorded: InkRoutes = { reads: [] };
  const json = (route: Route, code: number, body: unknown) => route.fulfill({ body: JSON.stringify(body), contentType: "application/json", status: code });
  await page.route("**/api/ink", (route) => json(route, 200, status));
  await page.route("**/api/sessions/*/ink/read", (route) => {
    const body = route.request().postDataJSON() as Record<string, any>;
    recorded.reads.push(body);
    const image = body.source?.kind === "workspace-file";
    return json(route, 200, {
      durationMs: 900, kind: image ? "diagram" : "expression", modelId: VISION.id, modelName: VISION.name, ok: true,
      png: PNG.toString("base64"), profile: "mathematics",
      text: image ? "A right triangle with legs a and b." : "$a^2 + b^2 = c^2$",
    });
  });
  return recorded;
}

/** A stroke across the pad with the mouse, from (x0, y) to (x1, y) in the pad's own pixels. */
async function mouseStroke(page: Page, x0: number, x1: number, y: number): Promise<void> {
  const box = (await page.locator(".sketch-canvas").boundingBox())!;
  await page.mouse.move(box.x + x0, box.y + y);
  await page.mouse.down();
  for (let x = x0; x <= x1; x += 10) await page.mouse.move(box.x + x, box.y + y + (x % 20 === 0 ? 2 : 0));
  await page.mouse.up();
}

/** A pen stroke, with pressure, as a tablet sends it. */
async function penStroke(page: Page, y: number): Promise<void> {
  const canvas = page.locator(".sketch-canvas");
  const box = (await canvas.boundingBox())!;
  const at = (x: number) => ({ bubbles: true, button: 0, buttons: 1, clientX: box.x + x, clientY: box.y + y, isPrimary: true, pointerId: 9, pointerType: "pen", pressure: 0.7, tiltX: 10, tiltY: -5 });
  await canvas.dispatchEvent("pointerdown", at(40));
  for (const x of [60, 80, 100]) await canvas.dispatchEvent("pointermove", at(x));
  await canvas.dispatchEvent("pointerup", { ...at(100), buttons: 0, pressure: 0 });
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [TOKEN_STORAGE_KEY, TOKEN] as const);
});

test("a formula drawn on the pad is read, corrected and put into the message with its drawing", async ({ page }) => {
  await installMockApi(page, { models: [TEXT_ONLY, VISION], sessions: [makeSession()] });
  const ink = await answerInk(page);
  await page.goto("/");

  const opener = page.getByRole("button", { name: "手写或草图" });
  await opener.click();
  const pad = page.getByRole("dialog", { name: "手写或草图" });
  await expect(pad).toBeVisible();
  // A modal dialog: the focus moves into it, Tab stays in it, and closing gives the focus back to the pen button.
  const focusInPad = () => pad.evaluate((node) => node.contains(document.activeElement));
  await expect(pad).toHaveAttribute("aria-modal", "true");
  await expect.poll(focusInPad).toBe(true);
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  expect(await focusInPad()).toBe(true);
  await page.keyboard.press("Escape");
  await expect(pad).toHaveCount(0);
  await expect(opener).toBeFocused();
  await opener.click();
  await expect(pad).toBeVisible();
  const read = pad.getByRole("button", { name: "识别", exact: true });
  await expect(read).toBeDisabled();
  // Only the model that reads images is offered, though the conversation's own is the text model.
  await expect(pad.locator("select").first().locator("option")).toHaveText(["Vision Max"]);

  await mouseStroke(page, 20, 120, 40);
  await penStroke(page, 90);
  await mouseStroke(page, 20, 120, 140);
  await pad.getByRole("button", { name: "撤销" }).click();
  await expect(read).toBeEnabled();
  await read.click();

  await expect(pad.locator(".sketch-shown")).toBeVisible();
  // The button that was pressed is gone with the drawing step; the focus is still in the pad.
  expect(await focusInPad()).toBe(true);
  expect(ink.reads).toHaveLength(1);
  const sent = ink.reads[0]!;
  expect(sent.modelId).toBe("vision-1");
  expect(sent.profile).toBe("mathematics");
  expect(sent.source.kind).toBe("strokes");
  expect(sent.source.strokes).toHaveLength(2);
  const [mouse, pen] = sent.source.strokes as Array<{ pointerType: string; points: number[][] }>;
  expect(mouse!.pointerType).toBe("mouse");
  expect(mouse!.points[0]![2]).toBe(0.5);
  expect(pen!.pointerType).toBe("pen");
  expect(pen!.points.every((point) => point.length === 6)).toBe(true);
  expect(pen!.points[0]![2]).toBeCloseTo(0.7, 2);

  await expect(pad.locator(".sketch-kind")).toHaveText("公式");
  const text = pad.locator("textarea.sketch-text");
  await expect(text).toHaveValue("$a^2 + b^2 = c^2$");
  await text.fill("$a^2 + b^2 = c^2$ for a right triangle");
  await pad.getByRole("button", { name: "插入消息" }).click();

  await expect(pad).toHaveCount(0);
  await expect(page.locator(".composer textarea")).toHaveValue("$a^2 + b^2 = c^2$ for a right triangle");
  // Inserting hands the keyboard to the draft, not back to the pen button: what is typed next lands in the message.
  await expect(page.locator(".composer textarea")).toBeFocused();
  await page.keyboard.type(".");
  await expect(page.locator(".composer textarea")).toHaveValue("$a^2 + b^2 = c^2$ for a right triangle.");
  await expect(page.locator(".attach-card .attach-name")).toHaveText([/^sketch-\d{8}-\d{6}\.png$/]);
});

test("an attached photo is read by its place in the files", async ({ page }) => {
  await installMockApi(page, { models: [VISION], sessions: [makeSession({ modelId: VISION.id })] });
  const ink = await answerInk(page);
  await page.goto("/");

  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "上传文件" }).click();
  await (await chooser).setFiles([{ buffer: PNG, mimeType: "image/png", name: "blackboard.png" }]);
  await page.getByRole("button", { name: "识别 blackboard.png 中的手写或图" }).click();

  const pad = page.getByRole("dialog", { name: "手写或草图" });
  await expect(pad.locator(".sketch-kind")).toHaveText("图");
  expect(ink.reads[0]!.source).toEqual({ kind: "workspace-file", path: "blackboard.png" });
  await expect(pad.locator("textarea.sketch-text")).toHaveValue("A right triangle with legs a and b.");
  await pad.getByRole("button", { name: "插入消息" }).click();
  await expect(page.locator(".composer textarea")).toHaveValue("A right triangle with legs a and b.");
  // The same after reading a file: the draft has the focus, not the card's button.
  await expect(page.locator(".composer textarea")).toBeFocused();
  // The photo is already attached: no second copy is made.
  await expect(page.locator(".attach-card")).toHaveCount(1);
});

test("the pen and the add-context button work side by side", async ({ page }) => {
  await installMockApi(page, { models: [VISION], sessions: [makeSession({ modelId: VISION.id })] });
  await answerInk(page);
  await page.addInitScript(() => {
    (window as unknown as { sdShell: unknown }).sdShell = {
      platform: "linux",
      localContext: {
        pickFiles: async () => ({ canceled: false, files: [{ kind: "file", name: "measurements.csv", path: "/data/measurements.csv", size: 18432 }] }),
        // The menu offers files only when the shell has the whole bridge.
        pickFolder: async () => ({ canceled: true }),
        listFolder: async () => ({ ok: false }),
        reveal: async () => ({ ok: true }),
      },
    };
  });
  await page.goto("/");
  const pen = page.getByRole("button", { name: "手写或草图" });
  const addContext = page.getByRole("button", { name: "添加上下文", exact: true });
  const menu = page.locator(".context-menu");
  const pad = page.getByRole("dialog", { name: "手写或草图" });

  // Each has its own place on the toolbar, on one line, the pen first.
  await expect(pen).toBeVisible();
  await expect(addContext).toBeVisible();
  const penBox = (await pen.boundingBox())!;
  const contextBox = (await addContext.boundingBox())!;
  expect(penBox.x + penBox.width).toBeLessThanOrEqual(contextBox.x);
  expect(Math.abs(penBox.y - contextBox.y)).toBeLessThan(2);

  await addContext.click();
  await expect(menu).toBeVisible();
  await pen.click();
  await expect(pad).toBeVisible();
  await expect(menu).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(pad).toHaveCount(0);

  await addContext.click();
  await menu.getByRole("menuitem", { name: /^文件 /u }).click();
  await expect(page.locator(".composer .context-chip-name")).toHaveText("measurements.csv");
  await pen.click();
  await mouseStroke(page, 20, 120, 40);
  await pad.getByRole("button", { name: "识别", exact: true }).click();
  await pad.getByRole("button", { name: "插入消息" }).click();
  await expect(pad).toHaveCount(0);
  await expect(page.locator(".composer textarea")).toHaveValue("$a^2 + b^2 = c^2$");
  await expect(page.locator(".attach-card .attach-name")).toHaveText([/^sketch-\d{8}-\d{6}\.png$/]);
  await expect(page.locator(".composer .context-chip-name")).toHaveText("measurements.csv");
});

test("without a model that reads images the pad says so; without the library it shows the server's sentence", async ({ page }) => {
  await installMockApi(page, { models: [TEXT_ONLY], sessions: [makeSession()] });
  await answerInk(page);
  await page.goto("/");
  await page.getByRole("button", { name: "手写或草图" }).click();
  const pad = page.getByRole("dialog", { name: "手写或草图" });
  await expect(pad.getByRole("alert")).toContainText("没有已配置的模型能读取图像");
  await mouseStroke(page, 20, 120, 40);
  await expect(pad.getByRole("button", { name: "识别", exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(pad).toHaveCount(0);

  await page.unroute("**/api/ink");
  await page.route("**/api/ink", (route) => route.fulfill({
    body: JSON.stringify({ available: false, profiles: [], why: "Handwriting reading is not installed in this build." }),
    contentType: "application/json", status: 200,
  }));
  await page.getByRole("button", { name: "手写或草图" }).click();
  await expect(page.getByRole("dialog", { name: "手写或草图" }).getByRole("alert")).toContainText("Handwriting reading is not installed in this build.");
});
