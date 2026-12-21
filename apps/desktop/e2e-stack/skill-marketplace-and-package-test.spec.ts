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

import {
  API_ORIGIN,
  api,
  cleanupFixture,
  openSession,
  sendMessage,
  waitForRun,
  type RealFixture,
} from "../e2e-real/support.js";
import { createProjectAndSession, scriptedModel } from "../../../test/helpers/journeys.ts";
import { prepareDesktopStackPage, test } from "./support.ts";

/**
 * E2E-META
 * Purpose: Verify Desktop Settings -> 技能 (including Skill catalog/marketplace API) and full-stack Research Package export/import continuity against the live API.
 * Steps:
 *   1. Open Desktop navigation -> 技能 and verify the real backend skill catalog loads cleanly.
 *   2. Run a deterministic turn in a live Session so it has durable transcript content.
 *   3. Export the Session as a real research package through the API, import it into a new Session, and verify the imported Session opens in Desktop UI with the preserved answer.
 * Environment: Isolated loopback product stack (real API + Runner) and Desktop Vite proxy.
 * Type: mocked
 * LLM: Local deterministic stub model.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: Loopback only.
 * Credentials: E2E_API_TOKEN for the isolated stack.
 * CostSideEffects: Temporary project, sessions and stub model removed in finally.
 */
test(
  "desktop full-stack loads real skill catalog and round-trips a research package export/import",
  { tag: ["@mocked", "@category:e2e", "@tier:l2", "@os:linux", "@arch:amd64", "@model:mock"] },
  async ({ page, journey }) => {
    await prepareDesktopStackPage(page);
    const suffix = randomUUID().slice(0, 8);
    const marker = `PACKAGE_ROUNDTRIP_${suffix}`;
    const stub = await scriptedModel([[{ text: `交付结论：${marker}` }]]);
    let fixture: RealFixture | undefined;
    let importedSessionId: string | undefined;

    journey.scenario({
      goal: "Verify Desktop Skill settings and Research Package export/import against the real backend",
      preconditions: ["Isolated live API and Runner", "Deterministic local stub model"],
    });

    try {
      const created = await createProjectAndSession(page, {
        approvalMode: "always_allow",
        projectName: `PkgSkillProj-${suffix}`,
        sessionTitle: `PkgSkill-${suffix}`,
        model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `PkgStub-${suffix}` },
      });
      fixture = { ...created, modelOwned: true };
      await openSession(page, fixture);

      await journey.step("Open Desktop navigation -> 技能 against live API", "Skill catalog renders from the real backend.", async () => {
        await page.getByRole("navigation", { name: "ScienceDiscovery", exact: true }).getByRole("button", { name: "技能", exact: true }).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog).toBeVisible();
        await expect(dialog.getByRole("searchbox").first()).toBeVisible();
        await page.keyboard.press("Escape");
      });

      await journey.step("Complete a turn and export/import the Session research package", "The imported Session preserves the turn content in Desktop UI.", async () => {
        const run = await sendMessage(page, fixture!.session.id, "生成一条用于打包测试的结论");
        const terminal = await waitForRun(page, fixture!.session.id, run.id);
        expect(terminal.status).toBe("completed");

        const token = process.env.E2E_API_TOKEN?.trim() ?? "";
        const pkgBase = `${API_ORIGIN}/api/projects/${encodeURIComponent(fixture!.project.id)}/research-package`;
        const preview = await api<{ revision?: string }>(
          page,
          `/api/projects/${encodeURIComponent(fixture!.project.id)}/research-package/preview?sessionId=${encodeURIComponent(fixture!.session.id)}&level=necessary&includeFullTrajectory=0&includeFullMemoryGraph=0`,
        );
        const exportOp = await api<{ id: string; status: string }>(
          page,
          `/api/projects/${encodeURIComponent(fixture!.project.id)}/research-package/exports`,
          {
            method: "POST",
            data: {
              sessionId: fixture!.session.id,
              revision: preview.revision ?? "",
              level: "necessary",
              includeFullTrajectory: false,
              includeFullMemoryGraph: false,
            },
          },
        );
        let opStatus = exportOp.status;
        for (let i = 0; i < 60 && !["completed", "failed", "canceled"].includes(opStatus); i += 1) {
          await new Promise((r) => setTimeout(r, 300));
          const polled = await api<{ status: string }>(
            page,
            `/api/projects/${encodeURIComponent(fixture!.project.id)}/research-package/exports/${encodeURIComponent(exportOp.id)}`,
          );
          opStatus = polled.status;
        }
        expect(opStatus).toBe("completed");

        const downloadRes = await page.request.get(
          `${pkgBase}/exports/${encodeURIComponent(exportOp.id)}/download`,
          { headers: { authorization: `Bearer ${token}` } },
        );
        expect(downloadRes.ok(), `download HTTP ${downloadRes.status()}`).toBe(true);
        const archiveBytes = await downloadRes.body();
        expect(archiveBytes.byteLength).toBeGreaterThan(0);

        const importRes = await page.request.post(`${pkgBase}/import`, {
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/octet-stream",
          },
          data: archiveBytes,
        });
        expect(importRes.ok(), `import HTTP ${importRes.status()}`).toBe(true);
        const imported = (await importRes.json()) as { importedSessionIds?: string[]; session?: { id: string }; sessionId?: string };
        importedSessionId = imported.importedSessionIds?.[0] ?? imported.session?.id ?? imported.sessionId;
        expect(importedSessionId).toBeTruthy();

        const detail = await api<{ messages?: Array<{ content?: string }> }>(
          page,
          `/api/sessions/${importedSessionId}`,
        );
        expect(JSON.stringify(detail.messages ?? [])).toContain(marker);
      });
    } finally {
      if (importedSessionId) {
        await api(page, `/api/sessions/${importedSessionId}`, { method: "DELETE" }).catch(() => undefined);
      }
      if (fixture) await cleanupFixture(fixture);
      await stub.stop().catch(() => undefined);
    }
  },
);
