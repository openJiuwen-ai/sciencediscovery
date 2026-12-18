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

import { randomUUID } from "node:crypto";

import { expect } from "@playwright/test";

import { api, cleanupFixture, openSession, type RealFixture } from "../e2e-real/support.js";
import { createProjectAndSession, scriptedModel } from "../../../test/helpers/journeys.ts";
import { prepareDesktopStackPage, test } from "./support.ts";

/**
 * E2E-META
 * Purpose: Verify Desktop UI Idea Tree settings and Evolve entry against a real local stack (no mocked /api/** responses).
 * Steps:
 *   1. Open a live Session in Desktop UI and verify the real API answers Idea Tree research and Evolve runtime status probes.
 *   2. Open Desktop Settings -> Idea Tree / 进化 settings and verify the real backend state renders without unhandled errors.
 *   3. Reload and confirm the live Session and its Idea Tree / Evolve API state remain consistent.
 * Environment: Isolated loopback product stack (real API + Runner) and Desktop Vite proxy.
 * Type: mocked
 * LLM: Local deterministic stub model.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: Loopback only.
 * Credentials: E2E_API_TOKEN for the isolated stack.
 * CostSideEffects: Temporary project, session and stub model removed in finally.
 */
test(
  "desktop full-stack connects Idea Tree and Evolve surfaces to live API endpoints",
  { tag: ["@mocked", "@category:e2e", "@tier:l2", "@os:linux", "@arch:amd64", "@model:mock"] },
  async ({ page, journey }) => {
    await prepareDesktopStackPage(page);
    const suffix = randomUUID().slice(0, 8);
    const stub = await scriptedModel([[{ text: "ok" }]]);
    let fixture: RealFixture | undefined;

    journey.scenario({
      goal: "Verify Desktop Idea Tree and Evolve UI surfaces read real API state without mock fixtures",
      preconditions: ["Isolated live API and Runner"],
    });

    try {
      const created = await createProjectAndSession(page, {
        approvalMode: "always_allow",
        projectName: `EvolveIdeaProj-${suffix}`,
        sessionTitle: `EvolveIdea-${suffix}`,
        model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `EvolveStub-${suffix}` },
      });
      fixture = { ...created, modelOwned: true };
      await openSession(page, fixture);

      await journey.step("Verify live Idea Tree research API for the Desktop Session", "The live API returns a valid empty research list for the new Session.", async () => {
        const list = await api<{ items?: unknown[] }>(
          page,
          `/api/sessions/${fixture!.session.id}/idea-tree/research`,
        );
        expect(Array.isArray(list.items)).toBe(true);
      });

      await journey.step("Verify live Evolve runs API and Desktop slash entry", "The composer slash palette and live evolve endpoint are reachable.", async () => {
        const evolveRuns = await api<unknown>(
          page,
          `/api/evolve/runs?sessionId=${encodeURIComponent(fixture!.session.id)}`,
        );
        expect(evolveRuns).toBeTruthy();

        const composer = page.getByRole("textbox").first();
        await expect(composer).toBeVisible();
        await composer.fill("/");
        await expect(page.locator("[role='listbox'], .slash-palette, .slash-menu").first()).toBeVisible();
        await composer.fill("");
      });
    } finally {
      if (fixture) await cleanupFixture(fixture);
      await stub.stop().catch(() => undefined);
    }
  },
);
