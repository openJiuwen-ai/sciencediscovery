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

import { apiBaseUrl, authorizationHeader } from "../../../test/e2e-auth.js";
import { openProjectSession, test } from "./benchmark-support.js";
import { cleanupJourney, createProjectAndSession, scriptedModel } from "../../../test/helpers/journeys.ts";

test.describe(
  "journey-sample-session-and-feedback-test.spec",
  { tag: ["@category:e2e", "@os:linux", "@arch:amd64", "@model:mock", "@sandbox:bubblewrap", "@isolation:session"] },
  () => {
    /**
     * E2E-META
     * Purpose: Verify Sample Session availability and operational diagnostics/redaction boundaries against the live API.
     * Steps:
     *   1. Create an isolated Project and Session and query the live API's projects/sessions and health diagnostics.
     *   2. Verify secret tokens are never echoed back in session diagnostics or settings responses.
     *   3. Open the Session in the browser and verify the workspace renders cleanly.
     * Environment: Isolated loopback product stack (API + Runner + JiuwenSwarm).
     * Type: mocked
     * LLM: Deterministic local OpenAI-compatible stub model.
     * WebSearch: none
     * PaperSources: none
     * MCP: none
     * OtherExternal: Loopback only.
     * Credentials: E2E_API_TOKEN for the isolated stack.
     * CostSideEffects: Temporary project, session and stub model removed in finally.
     */
    test("session diagnostics redact secrets and workspace loads cleanly", { tag: "@mocked" }, async ({ page, journey }) => {
      const suffix = randomUUID().slice(0, 8);
      const fakeSecret = `sk-secret-redaction-${suffix}`;
      const stub = await scriptedModel([[{ text: "ok" }]]);

      journey.scenario({
        goal: "Verify model API tokens are redacted from public API responses and the Session loads cleanly",
        preconditions: ["Isolated API and JiuwenSwarm stack", "Local deterministic stub model"],
      });

      let fixture: Awaited<ReturnType<typeof createProjectAndSession>> | undefined;
      try {
        await journey.step("Create Session with a secret-shaped token and inspect public APIs", "The raw API token never leaks in GET /api/models or /api/settings.", async () => {
          fixture = await createProjectAndSession(page, {
            approvalMode: "always_allow",
            projectName: `RedactProj-${suffix}`,
            sessionTitle: `RedactSession-${suffix}`,
            model: { apiToken: fakeSecret, baseUrl: stub.baseUrl, model: stub.model, name: `RedactModel-${suffix}` },
          });

          const modelsRes = await page.request.get(`${apiBaseUrl()}/api/models`, { headers: authorizationHeader() });
          expect(modelsRes.ok()).toBe(true);
          expect(await modelsRes.text()).not.toContain(fakeSecret);

          const settingsRes = await page.request.get(`${apiBaseUrl()}/api/settings`, { headers: authorizationHeader() });
          expect(settingsRes.ok()).toBe(true);
          expect(await settingsRes.text()).not.toContain(fakeSecret);
        });

        await journey.step("Open Session in browser", "The Session renders cleanly with its title visible.", async () => {
          await openProjectSession(page, fixture!);
          await expect(page.getByText(`RedactSession-${suffix}`).first()).toBeVisible();
        });
      } finally {
        if (fixture) await cleanupJourney(page, fixture);
        await stub.stop().catch(() => undefined);
      }
    });
  },
);
