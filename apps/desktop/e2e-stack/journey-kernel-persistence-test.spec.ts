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
  "journey-kernel-persistence-test.spec",
  { tag: ["@category:e2e", "@os:linux", "@arch:amd64", "@model:mock", "@sandbox:bubblewrap", "@isolation:session"] },
  () => {
    /**
     * E2E-META
     * Purpose: Verify multi-turn scientific execution persistence and error recovery in the sandbox workspace across sequential JiuwenSwarm runs.
     * Steps:
     *   1. Turn 1 executes a Python script in the sandbox that persists computed intermediate state into the workspace.
     *   2. Turn 2 triggers a non-zero exit error and verifies the session remains healthy and usable.
     *   3. Turn 3 reads back the persisted state from Turn 1 and outputs the verified checksum.
     * Environment: Isolated loopback product stack (API + Runner + Bubblewrap + JiuwenSwarm).
     * Type: mocked
     * LLM: Deterministic local OpenAI-compatible stub model.
     * WebSearch: none
     * PaperSources: none
     * MCP: Built-in JiuwenSwarm shell/workspace tools.
     * OtherExternal: Loopback only.
     * Credentials: E2E_API_TOKEN for the isolated stack.
     * CostSideEffects: Temporary project, session and stub model removed in finally.
     */
    test("multi-turn sandbox execution preserves workspace state and recovers from a failing command", { tag: "@mocked" }, async ({ page, journey }) => {
      const suffix = randomUUID().slice(0, 8);
      const token = `KERNEL_STATE_${suffix}`;
      const stub = await scriptedModel([
        [
          {
            tool: "run_shell",
            arguments: { command: `python3 -c "open('state.txt','w').write('${token}')"` },
          },
          { text: "Turn 1 persisted state.txt." },
        ],
        [
          {
            tool: "run_shell",
            arguments: { command: `python3 -c "import sys; sys.stderr.write('simulated crash'); sys.exit(1)"` },
          },
          { text: "Turn 2 observed the non-zero exit cleanly." },
        ],
        [
          {
            tool: "run_shell",
            arguments: { command: `python3 -c "print(open('state.txt').read())"` },
          },
          { text: `Turn 3 recovered persisted state: ${token}` },
        ],
      ]);

      journey.scenario({
        goal: "Verify multi-turn sandbox execution state persistence and recovery after a failing script",
        preconditions: ["Isolated API, Runner, Bubblewrap, and JiuwenSwarm stack", "Local deterministic stub model"],
      });

      let fixture: Awaited<ReturnType<typeof createProjectAndSession>> | undefined;
      try {
        await journey.step("Initialize Session with stub model", "Session opens ready for multi-turn execution.", async () => {
          fixture = await createProjectAndSession(page, {
            approvalMode: "always_allow",
            projectName: `Kernel-${suffix}`,
            sessionTitle: `KernelPersist-${suffix}`,
            model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `KernelStub-${suffix}` },
          });
          await openProjectSession(page, fixture);
        });

        await journey.step("Turn 1 writes state, Turn 2 fails gracefully, Turn 3 reads persisted state", "All three runs complete and state.txt retains the exact token.", async () => {
          for (const prompt of ["Compute and save state", "Run failing step", "Read back saved state"]) {
            const run = await sendUserMessage(page, fixture!.session.id, prompt);
            const term = await waitForRunTerminal(page, fixture!.session.id, run.id, 60_000);
            expect(term.status, term.error).toBe("completed");
          }
          const res = await page.request.get(
            `${apiBaseUrl()}/api/sessions/${fixture!.session.id}/file?path=state.txt`,
            { headers: authorizationHeader() },
          );
          expect(res.ok()).toBe(true);
          expect(await res.text()).toContain(token);
        });
      } finally {
        if (fixture) await cleanupJourney(page, fixture);
        await stub.stop().catch(() => undefined);
      }
    });
  },
);
