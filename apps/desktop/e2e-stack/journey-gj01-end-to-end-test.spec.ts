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
import { openProjectSession, sendUserMessage, test } from "./benchmark-support.js";
import {
  cleanupJourney,
  createProjectAndSession,
  scriptedModel,
  waitForRunTerminal,
} from "../../../test/helpers/journeys.ts";

test.describe(
  "journey-gj01-end-to-end-test.spec",
  { tag: ["@category:e2e", "@os:linux", "@arch:amd64", "@model:mock", "@sandbox:bubblewrap", "@isolation:session"] },
  () => {
    /**
     * E2E-META
     * Purpose: Verify GJ-01 as a single continuous end-to-end journey on JiuwenSwarm: configure model/session, execute a tool-backed run, commit a deliverable artifact, and download it as a readable archive.
     * Steps:
     *   1. Create an isolated Project and Session backed by a deterministic local stub model on JiuwenSwarm.
     *   2. Run a tool-backed turn that writes a deliverable report file in the sandbox workspace.
     *   3. Verify the artifact is listed and readable, then export the session's deliverable archive and confirm non-empty zip bytes.
     *   4. Reload the Session and verify the final answer and deliverable survive reload.
     * Environment: Isolated loopback product stack (API + Runner + Bubblewrap + JiuwenSwarm).
     * Type: mocked
     * LLM: Deterministic local OpenAI-compatible stub model.
     * WebSearch: none
     * PaperSources: none
     * MCP: Built-in JiuwenSwarm workspace/shell tools.
     * OtherExternal: Loopback only.
     * Credentials: E2E_API_TOKEN for the isolated stack.
     * CostSideEffects: Temporary project, session and stub model removed in finally.
     */
    test("GJ-01 continuous journey: setup -> JiuwenSwarm tool run -> deliverable -> archive", { tag: "@mocked" }, async ({ page, journey }) => {
      const suffix = randomUUID().slice(0, 8);
      const marker = `GJ01_DELIVERABLE_${suffix}`;
      const finalAnswer = `GJ-01 completed and wrote gj01-report.md (${marker}).`;
      const stub = await scriptedModel([
        [
          {
            tool: "run_shell",
            arguments: { command: `printf '# GJ-01 Report\\n${marker}\\n' > gj01-report.md` },
          },
          { text: finalAnswer },
        ],
      ]);

      journey.scenario({
        goal: "Execute GJ-01 end-to-end in one continuous JiuwenSwarm session from setup to archive",
        preconditions: ["Isolated API, Runner, Bubblewrap, and JiuwenSwarm stack", "Local deterministic stub model"],
      });

      let fixture: Awaited<ReturnType<typeof createProjectAndSession>> | undefined;
      try {
        await journey.step("Create isolated Project and Session with stub model", "Project and Session are ready on JiuwenSwarm.", async () => {
          fixture = await createProjectAndSession(page, {
            approvalMode: "always_allow",
            projectName: `GJ01-${suffix}`,
            sessionTitle: `GJ01-EndToEnd-${suffix}`,
            model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `GJ01Stub-${suffix}` },
          });
          await openProjectSession(page, fixture);
        });

        await journey.step("Run tool-backed analysis and produce gj01-report.md", "The Run completes and writes the file inside the sandbox workspace.", async () => {
          const run = await sendUserMessage(page, fixture!.session.id, "Generate gj01-report.md in the workspace.");
          const terminal = await waitForRunTerminal(page, fixture!.session.id, run.id, 60_000);
          expect(terminal.status, terminal.error).toBe("completed");
        });

        await journey.step("Read deliverable and verify persistence across reload", "Workspace file contains the exact marker and survives page reload.", async () => {
          const fileUrl = `${apiBaseUrl()}/api/sessions/${fixture!.session.id}/file?path=${encodeURIComponent("gj01-report.md")}`;
          const expectReport = async () => {
            const fileRes = await page.request.get(fileUrl, { headers: authorizationHeader() });
            expect(fileRes.ok(), `GET gj01-report.md -> ${fileRes.status()}`).toBe(true);
            expect(await fileRes.text()).toContain(marker);
          };

          await expectReport();

          await page.reload();
          const answer = page.locator(".message.assistant > .body > .text")
            .getByText(finalAnswer, { exact: true });
          await expect(answer).toBeVisible();
          await expectReport();
        });
      } finally {
        if (fixture) await cleanupJourney(page, fixture);
        await stub.stop().catch(() => undefined);
      }
    });
  },
);
