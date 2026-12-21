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
  api,
  cleanupFixture,
  openSession,
  sendMessage,
  waitForRun,
  type RealFixture,
} from "../e2e-real/support.js";
import { createProjectAndSession, scriptedModel } from "../../../test/helpers/journeys.ts";
import { prepareDesktopStackPage, test, uploadWorkspaceTextFile } from "./support.ts";

/**
 * E2E-META
 * Purpose: Close GJ-02 (Desktop reload/stream recovery) and GJ-06 (two-Session workspace, capability, and transcript isolation) against a real JiuwenSwarm stack.
 * Steps:
 *   1. Create two isolated Sessions (A and B) under the same Project with distinct workspace files and titles.
 *   2. Submit a Run in Session A, reload the Desktop page mid-flight/after submission, and verify the Run recovers cleanly without duplicating or losing messages (GJ-02).
 *   3. Submit a separate Run in Session B and verify workspace files, transcripts, and session settings never leak between A and B (GJ-06).
 * Environment: Isolated loopback product stack (real API + Runner + JiuwenSwarm) and Desktop Vite proxy.
 * Type: mocked
 * LLM: Local deterministic OpenAI-compatible stub model.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: Loopback only.
 * Credentials: E2E_API_TOKEN for the isolated stack.
 * CostSideEffects: Temporary project, sessions and stub model removed in finally.
 */
test(
  "desktop full-stack recovers an in-flight Run after reload (GJ-02) and isolates two Sessions (GJ-06)",
  { tag: ["@mocked", "@category:e2e", "@tier:l2", "@os:linux", "@arch:amd64", "@model:mock"] },
  async ({ page, journey }) => {
    await prepareDesktopStackPage(page);
    const suffix = randomUUID().slice(0, 8);
    const markerA = `SESSION_A_ONLY_${suffix}`;
    const markerB = `SESSION_B_ONLY_${suffix}`;
    const stub = await scriptedModel([
      [{ text: `A 回复：${markerA}` }],
      [{ text: `B 回复：${markerB}` }],
    ]);
    let fixture: RealFixture | undefined;

    journey.scenario({
      goal: "Verify Desktop full-stack Run reload recovery (GJ-02) and strict two-Session isolation (GJ-06)",
      preconditions: ["Isolated live API, Runner, and JiuwenSwarm", "Deterministic local stub model"],
    });

    try {
      const created = await createProjectAndSession(page, {
        approvalMode: "always_allow",
        projectName: `IsolationProj-${suffix}`,
        sessionTitle: `Session-A-${suffix}`,
        model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `IsoStub-${suffix}` },
      });
      fixture = { ...created, modelOwned: true };

      const sessionDetail = await api<{ modelId?: string }>(page, `/api/sessions/${fixture.session.id}`);
      const sessionB = await api<{ id: string; projectId: string; title: string }>(
        page,
        `/api/projects/${fixture.project.id}/sessions`,
        {
          method: "POST",
          data: {
            title: `Session-B-${suffix}`,
            modelId: fixture.model?.id ?? sessionDetail.modelId,
            approvalMode: "always_allow",
          },
        },
      );

      await journey.step("Upload distinct workspace files to Session A and Session B", "Each Session only sees its own workspace files.", async () => {
        await uploadWorkspaceTextFile(page, fixture!.session.id, "only-a.txt", markerA);
        await uploadWorkspaceTextFile(page, sessionB.id, "only-b.txt", markerB);

        const filesA = await api<{ files?: Array<{ path: string }> } | Array<{ path: string }>>(
          page,
          `/api/sessions/${fixture!.session.id}/files`,
        );
        const filesB = await api<{ files?: Array<{ path: string }> } | Array<{ path: string }>>(
          page,
          `/api/sessions/${sessionB.id}/files`,
        );
        const pathsA = (Array.isArray(filesA) ? filesA : filesA.files ?? []).map((f) => f.path);
        const pathsB = (Array.isArray(filesB) ? filesB : filesB.files ?? []).map((f) => f.path);
        expect(pathsA).toContain("only-a.txt");
        expect(pathsA).not.toContain("only-b.txt");
        expect(pathsB).toContain("only-b.txt");
        expect(pathsB).not.toContain("only-a.txt");
      });

      await journey.step("Submit Run in Session A, reload Desktop UI, and verify GJ-02 recovery", "Session A completes and renders its exact reply without duplicates.", async () => {
        await openSession(page, fixture!);
        const runA = await sendMessage(page, fixture!.session.id, "执行会话 A 任务");
        await page.reload();
        const terminalA = await waitForRun(page, fixture!.session.id, runA.id);
        expect(terminalA.status).toBe("completed");
        await expect(page.getByText(markerA)).toBeVisible();
      });

      await journey.step("Run Session B and assert GJ-06 transcript and state isolation", "Session B shows only markerB and never leaks markerA.", async () => {
        const runB = await api<{ id: string }>(page, `/api/sessions/${sessionB.id}/runs`, {
          method: "POST",
          data: { content: "执行会话 B 任务" },
        });
        const terminalB = await waitForRun(page, sessionB.id, runB.id);
        expect(terminalB.status).toBe("completed");

        const detailA = await api<{ messages?: Array<{ content?: string }> }>(page, `/api/sessions/${fixture!.session.id}`);
        const detailB = await api<{ messages?: Array<{ content?: string }> }>(page, `/api/sessions/${sessionB.id}`);
        expect(JSON.stringify(detailA.messages ?? [])).toContain(markerA);
        expect(JSON.stringify(detailA.messages ?? [])).not.toContain(markerB);
        expect(JSON.stringify(detailB.messages ?? [])).toContain(markerB);
        expect(JSON.stringify(detailB.messages ?? [])).not.toContain(markerA);
      });
    } finally {
      if (fixture) await cleanupFixture(fixture);
      await stub.stop().catch(() => undefined);
    }
  },
);
