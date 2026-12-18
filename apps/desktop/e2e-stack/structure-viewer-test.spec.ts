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
import { prepareDesktopStackPage, test, uploadWorkspaceTextFile } from "./support.ts";

const MINIMAL_PDB = [
  "ATOM      1  CA  ALA A   1      11.104  13.207   8.783  1.00 20.00           C",
  "ATOM      2  CB  ALA A   1      12.560  13.600   8.783  1.00 20.00           C",
  "END",
  "",
].join("\n");

/**
 * E2E-META
 * Purpose: Verify the Desktop 3D protein structure viewer (Mol*) opens real PDB files uploaded to a live Session workspace and keeps non-structure files as plain text.
 * Steps:
 *   1. Create an isolated Project and Session, upload a valid .pdb and .txt file to the real Runner workspace, and open the Session.
 *   2. Complete one deterministic stub-model turn in the Desktop UI so the empty-session welcome page transitions to the conversation view.
 *   3. Open the workspace panel, click the .pdb file, and verify the Mol* 3D structure viewer group mounts.
 *   4. Click the plain .txt file and verify it renders as text without mounting a 3D structure viewer.
 * Environment: Isolated loopback product stack (real API + Runner) and Desktop Vite proxy.
 * Type: mocked
 * LLM: Local deterministic stub model (no model completion; workspace upload and preview are real).
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: Loopback only.
 * Credentials: E2E_API_TOKEN for the isolated stack.
 * CostSideEffects: Temporary project, session and stub model removed in finally.
 */
test(
  "desktop full-stack uploads a real PDB file and renders it in the Mol* 3D structure viewer",
  { tag: ["@mocked", "@category:e2e", "@tier:l2", "@os:linux", "@arch:amd64", "@model:mock"] },
  async ({ page, journey }) => {
    await prepareDesktopStackPage(page);
    const suffix = randomUUID().slice(0, 8);
    const stub = await scriptedModel([[{ text: "ok" }]]);
    let fixture: RealFixture | undefined;

    journey.scenario({
      goal: "Verify real PDB upload -> workspace listing -> Mol* 3D viewer rendering in Desktop UI",
      preconditions: ["Isolated live API and Runner"],
    });

    try {
      const created = await createProjectAndSession(page, {
        approvalMode: "always_allow",
        projectName: `StructureProj-${suffix}`,
        sessionTitle: `Structure-${suffix}`,
        model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `StructStub-${suffix}` },
      });
      fixture = { ...created, modelOwned: true };

      await journey.step("Upload PDB and plain text files to the live workspace", "Both files are persisted on the real Runner.", async () => {
        await uploadWorkspaceTextFile(page, fixture!.session.id, "alanine.pdb", MINIMAL_PDB, "chemical/x-pdb");
        await uploadWorkspaceTextFile(page, fixture!.session.id, "readme.txt", "plain text payload\n", "text/plain");
        const files = await api<Array<{ path: string }>>(page, `/api/sessions/${fixture!.session.id}/files`);
        expect(files.map((file) => file.path)).toEqual(expect.arrayContaining(["alanine.pdb", "readme.txt"]));
        await openSession(page, fixture!);
      });

      await journey.step("Create a conversation turn so the session workspace controls are available", "The session leaves its empty welcome state and exposes the conversation header.", async () => {
        const prompt = `Inspect uploaded structure ${suffix}`;
        const composer = page.locator("#composer-textarea");
        await expect(composer).toBeVisible();
        await expect(composer).toBeEnabled();
        await composer.fill(prompt);
        await composer.press("Enter");
        await expect(page.getByText("ok", { exact: true })).toBeVisible({ timeout: 30_000 });
        await expect(page.getByRole("button", { name: "工作区面板", exact: true })).toBeVisible();
      });

      await journey.step("Open alanine.pdb in the Desktop workspace panel", "The Mol* 3D structure viewer group renders for the real PDB bytes.", async () => {
        const panel = page.locator(".workspace-panel");
        if (!(await panel.isVisible())) {
          await page.getByRole("button", { name: "工作区面板", exact: true }).click();
        }
        await panel.getByRole("tab", { name: "工作区" }).click();
        await panel.getByRole("button", { name: /alanine\.pdb/u }).click();
        const viewer = panel.getByRole("group", { name: "alanine.pdb 的三维结构" });
        await expect(viewer).toBeVisible();
      });

      await journey.step("Open readme.txt in the workspace panel", "Non-structure files render as text without a 3D viewer.", async () => {
        const panel = page.locator(".workspace-panel");
        await panel.getByRole("button", { name: /readme\.txt/u }).click();
        await expect(panel.getByText("plain text payload")).toBeVisible();
        await expect(panel.getByRole("group", { name: /三维结构/u })).toHaveCount(0);
      });
    } finally {
      if (fixture) await cleanupFixture(fixture);
      await stub.stop().catch(() => undefined);
    }
  },
);
