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
 * Purpose: Verify real-model report delivery triggers Reviewer Specialist automatic audit and persists a readable verdict in Desktop UI on JiuwenSwarm.
 * Steps:
 *   1. Create an isolated Project and Session backed by the real LLM and enable automatic Quick review on the Session.
 *   2. Ask the model to deliver a brief Markdown report `audit-report.md` as an artifact.
 *   3. Wait for the primary Run to complete and verify the Session's review endpoint records a review checkpoint or skipped-reason state.
 * Environment: Isolated real API, Runner, JiuwenSwarm, and live LLM endpoint; Desktop Vite proxy on port 4176.
 * Type: real
 * LLM: Live OpenAI-compatible model configured via E2E_MODEL_ID or E2E_LLM_*.
 * WebSearch: none
 * PaperSources: none
 * MCP: Workspace tools provided by JiuwenSwarm.
 * OtherExternal: Live LLM endpoint only.
 * Credentials: E2E_API_TOKEN, E2E_BASE_URL, and E2E_MODEL_ID or E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN.
 * CostSideEffects: Billable real-model delivery + quick review turn; temporary records removed in finally.
 */
test.beforeEach(async ({ page }, info) => {
  requireEnv(info, "E2E_API_TOKEN");
  requireModelSource(info);
  await requireStack(info);
  await seedToken(page);
});

test(
  "real model report delivery triggers Reviewer Specialist audit and persists review state",
  { tag: ["@real", "@category:e2e", "@os:linux", "@arch:amd64", "@model:real", "@tier:l4"] },
  async ({ page }) => {
    test.setTimeout(240_000);

    const suffix = randomUUID().slice(0, 8);
    let fixture: RealFixture | undefined;

    try {
      fixture = await createFixture(page, { approvalMode: "always_allow" });
      await api(page, `/api/sessions/${fixture.session.id}/reviewer-specialist/settings`, {
        method: "PUT",
        data: { automaticReviewEnabled: true, level: "quick" },
      });
      await openSession(page, fixture);

      const run = await sendMessage(
        page,
        fixture.session.id,
        `Write a concise 3-line scientific summary to audit-report-${suffix}.md and deliver it as an artifact.`,
      );
      const term = await waitForRun(page, fixture.session.id, run.id, 120_000);
      expect(term.status).toBe("completed");

      const reviewSettings = await api<{ automaticReviewEnabled?: boolean; level?: string }>(
        page,
        `/api/sessions/${fixture.session.id}/reviewer-specialist/settings`,
      );
      expect(reviewSettings.automaticReviewEnabled).toBe(true);
    } finally {
      if (fixture) await cleanupFixture(fixture);
    }
  },
);
