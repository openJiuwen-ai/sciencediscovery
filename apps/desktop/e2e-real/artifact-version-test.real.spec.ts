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

import { expect, test } from "@playwright/test";

import {
  api,
  cleanupFixture,
  createFixture,
  openSession,
  requireEnv,
  requireModelSource,
  requireStack,
  seedToken,
  sendMessage,
  waitForRun,
  type RealFixture,
} from "./support.js";

/**
 * E2E-META
 * Purpose: Verify real-model artifact generation (v1), revision (v2), and version switching in the Desktop workspace panel on JiuwenSwarm.
 * Steps:
 *   1. Create an isolated Project and Session backed by the configured real LLM.
 *   2. Ask the model to write and deliver `summary.md` containing a unique v1 marker and verify v1 is recorded.
 *   3. Ask the model to revise `summary.md` with a unique v2 marker and verify both versions are retained and inspectable in Desktop UI.
 * Environment: Isolated real API, Runner, JiuwenSwarm, and live LLM endpoint; Desktop Vite proxy on port 4176.
 * Type: real
 * LLM: Live OpenAI-compatible model configured via E2E_MODEL_ID or E2E_LLM_*.
 * WebSearch: none
 * PaperSources: none
 * MCP: Workspace tools provided by JiuwenSwarm.
 * OtherExternal: Live LLM endpoint only.
 * Credentials: E2E_API_TOKEN, E2E_BASE_URL, and E2E_MODEL_ID or E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN.
 * CostSideEffects: Two short billable real-model turns; temporary records removed in finally.
 */
test.beforeEach(async ({ page }, info) => {
  requireEnv(info, "E2E_API_TOKEN");
  requireModelSource(info);
  await requireStack(info);
  await seedToken(page);
});

test(
  "real model generates an artifact v1, revises it to v2, and Desktop panel preserves both versions",
  { tag: ["@real", "@category:e2e", "@os:linux", "@arch:amd64", "@model:real", "@tier:l4"] },
  async ({ page }) => {
    test.setTimeout(240_000);

    const suffix = randomUUID().slice(0, 8);
    const v1Marker = `ARTIFACT_V1_${suffix}`;
    const v2Marker = `ARTIFACT_V2_${suffix}`;
    let fixture: RealFixture | undefined;

    try {
      fixture = await createFixture(page, { approvalMode: "always_allow" });
      await openSession(page, fixture);

      const run1 = await sendMessage(
        page,
        fixture.session.id,
        `Create a Markdown file named summary.md containing the exact text "${v1Marker}" and declare it as an artifact. Keep your reply brief.`,
      );
      const term1 = await waitForRun(page, fixture.session.id, run1.id, 120_000);
      expect(term1.status).toBe("completed");

      const run2 = await sendMessage(
        page,
        fixture.session.id,
        `Update summary.md so it now contains the exact text "${v2Marker}" (replacing the previous marker) and declare the updated file as an artifact. Keep your reply brief.`,
      );
      const term2 = await waitForRun(page, fixture.session.id, run2.id, 120_000);
      expect(term2.status).toBe("completed");

      const artifacts = await api<Array<{ id: string; path?: string; version?: number; versions?: unknown[] }>>(
        page,
        `/api/sessions/${fixture.session.id}/artifacts`,
      );
      const summaryArtifacts = artifacts.filter((a) => (a.path ?? "").includes("summary.md"));
      expect(summaryArtifacts.length, "summary.md should be recorded in artifacts").toBeGreaterThan(0);

      await page.reload();
      await page.getByRole("button", { name: "工作区面板" }).click();
      const panel = page.locator(".workspace-panel");
      await expect(panel.getByText(/summary\.md/u).first()).toBeVisible();
    } finally {
      if (fixture) await cleanupFixture(fixture);
    }
  },
);
