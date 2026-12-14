/**
 * E2E-META
 * Purpose: Keep authorization titles and actions readable in narrow chat columns.
 * Steps:
 *   1. Render the real PermissionCard with shipped styles in a 1280px viewport.
 *   2. Check five card widths in Chinese and English for overlap and clipped actions.
 * Environment: Headless Chromium; isolated React server-rendered component.
 * Type: mocked
 * LLM: none
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: none
 * CostSideEffects: none
 */
// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
// http://www.apache.org/licenses/LICENSE-2.0

import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const styles = ["tokens.css", "conversation.css", "design.css"]
  .map(name => readFileSync(new URL(`../src/styles/${name}`, import.meta.url), "utf8")).join("\n");

for (const language of ["zh-CN", "en"] as const) {
  for (const width of [252, 300, 332, 416, 768]) {
    test(`permission title stays clear of actions at ${width}px (${language})`, { tag: "@ui-st" }, async ({ page }) => {
      // Compile the real component with the app's JSX runtime, rather than
      // Playwright's component-testing JSX transform.
      const html = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
        import React from 'react';
        import {renderToStaticMarkup} from 'react-dom/server';
        import {PermissionCard} from './src/views/PermissionCard.tsx';
        import {setLanguage} from './src/text.ts';
        setLanguage(${JSON.stringify(language)});
        process.stdout.write(renderToStaticMarkup(React.createElement(PermissionCard, {
          busy: false, interactive: true, count: 2, onDecision: () => {},
          request: {id: 'permission-2', action: 'code', resource: 'workspace-code', state: 'pending',
            createdAt: '2026-12-17T00:00:00Z', summary: 'Run a shell script', description: {kind: 'shell'}}
        })));
      `], { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8" });
      await page.setViewportSize({ width: 1280, height: 1000 });
      await page.setContent(`<style>${styles}</style><main style="width:${width}px;margin:20px">${html}</main>`);
      const title = await page.locator(".permission-eyebrow").boundingBox();
      const actions = await page.locator(".permission-actions").boundingBox();
      expect(title).not.toBeNull();
      expect(actions).not.toBeNull();
      const textRight = await page.locator(".permission-eyebrow").evaluate(element => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return range.getBoundingClientRect().right;
      });
      expect(textRight).toBeLessThanOrEqual(title!.x + title!.width + 1);
      expect(title!.x + title!.width <= actions!.x || actions!.x + actions!.width <= title!.x
        || title!.y + title!.height <= actions!.y || actions!.y + actions!.height <= title!.y).toBe(true);
      const card = (await page.locator(".permission-card").boundingBox())!;
      for (const button of await page.locator(".permission-actions button").all()) {
        const box = (await button.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(card.x);
        expect(box.x + box.width).toBeLessThanOrEqual(card.x + card.width);
      }
      await expect(page.locator(".permission-eyebrow")).not.toContainText("(1)");
    });
  }
}
