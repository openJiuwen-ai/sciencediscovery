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

import { expect } from "@playwright/test";
import { test } from "./helpers/e2e.ts";
import { apiBaseUrl, authorizationHeader } from "./e2e-auth.js";
import {
  cleanupJourney, createProjectAndSession, openProjectSession, scriptedModel, sendUserMessage, sessionExecutionRuns, waitForRunTerminal,
} from "./helpers/journeys.ts";

/**
 * E2E-META
 * Purpose: A researcher runs a small study under Auto and sees which actions ran without a card.
 * Steps:
 *   1. Run a read-only shell command under Auto; no permission card appears.
 *   2. Run a command that writes a workspace file; the card appears and Allow once runs it.
 *   3. Run rm -rf; the card appears and Deny stops it; the timeline names the one Auto decision.
 * Environment: Isolated local API/Runner/JiuwenSwarm stack; Auto approval mode.
 * Type: mocked
 * LLM: Journey-owned scripted model on 127.0.0.1; no live model.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none; commands only touch the offline sandbox workspace.
 * Credentials: E2E_API_TOKEN for the isolated stack only.
 * CostSideEffects: Temporary local Project/model removed in finally; no paid calls.
 */
test("a researcher sees Auto approve read-only work and ask for writes", {
  tag: ["@mocked", "@isolation:session", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap"],
}, async ({ page, journey }) => {
  await page.addInitScript(() => localStorage.setItem("sciencediscovery-locale", "en-US"));
  const stub = await scriptedModel([
    { tool: "run_shell", arguments: { command: "ls" } },
    { tool: "run_shell", arguments: { command: "printf 'auto' > notes-auto.txt" } },
    { tool: "run_shell", arguments: { command: "rm -rf notes-auto.txt" } },
    { text: "The write ran and the removal was denied." },
  ], undefined, {
    captureContext: true,
    // No shell-completion polling: the denied command never produces an
    // execution state, and this journey only checks which calls were asked
    // about and what the transcript records.
    waitForShellCompletion: false,
  });
  const fixture = await createProjectAndSession(page, {
    approvalMode: "auto",
    model: { ...stub, name: `Auto approval ${Date.now()}` },
    projectName: `Auto approval ${Date.now()}`,
    sessionTitle: "Auto approval journey",
  });
  const card = page.locator("article.permission-card").filter({ has: page.locator(".permission-decision-actions") }).first();
  const autoLine = page.locator(".auto-approved").first();
  let runId = "";
  const get = async (path: string) => {
    const response = await page.request.get(`${apiBaseUrl()}${path}`, { headers: authorizationHeader() });
    expect(response.ok()).toBeTruthy();
    return response.json();
  };
  journey.scenario({
    goal: "Run a read-only command, a write and a destructive command under Auto, and see the boundary hold.",
    preconditions: ["Isolated stack", "Auto approval mode", "Local scripted model and offline sandbox"],
  });
  try {
    await journey.step("1. Read-only command runs without a card", "The first shell call is recorded as an Auto decision in the transcript.", async () => {
      await openProjectSession(page, fixture);
      const run = await sendUserMessage(page, fixture.session.id, "Inspect the workspace, write one note, then try to remove it.");
      await expect(autoLine).toContainText("Auto approve allowed");
      runId = run.id;
    });
    await journey.step("2. A write asks and Allow once runs it", "The write creates one card; allowing it executes the command.", async () => {
      await expect(card).toBeVisible();
      await expect(card).toContainText("printf 'auto' > notes-auto.txt");
      await card.getByRole("button", { name: "Allow once", exact: true }).click();
      await expect(card).toHaveCount(0);
      expect((await sessionExecutionRuns(page, fixture.session.id)).length).toBeGreaterThanOrEqual(1);
    });
    await journey.step("3. rm -rf asks and Deny stops it", "The destructive command raises its own card and the run continues without executing it.", async () => {
      await expect(card).toBeVisible();
      await expect(card).toContainText("rm -rf notes-auto.txt");
      await card.getByRole("button", { name: "Deny", exact: true }).click();
      await waitForRunTerminal(page, fixture.session.id, runId);
      await expect(page.getByText("The write ran and the removal was denied.")).toBeVisible();
    });
    await journey.step("4. The transcript and the audit record prove the boundary", "The timeline has one Auto line, and the Session recorded exactly the two asking commands, never the read-only one.", async () => {
      await expect(autoLine).toContainText("Auto approve allowed");
      await expect(autoLine).toContainText("The command only reads files in the session workspace.");
      await expect(page.locator(".auto-approved")).toHaveCount(1);
      const authorizations = await get(`/api/sessions/${fixture.session.id}/permission-authorizations`);
      const auto = authorizations.filter((entry: { source: string }) => entry.source === "auto");
      expect(auto).toHaveLength(1);
      expect(auto[0].reason).toContain("read");
      // The card's DOM cannot carry this proof: a shell permission request's
      // resource is the fixed `workspace-code`, and the command lives only in
      // the card's description. The stored requests do carry it, and only an
      // asked action creates one.
      const requests = await get(`/api/permission-requests?sessionId=${fixture.session.id}`);
      expect(requests).toHaveLength(2);
      // The native backend stores `{ kind: "shell", command }`; the Swarm
      // backend stores `{ kind: "tool-call", toolName: "run_shell", detail }`.
      // This journey runs on Swarm, but read both so the assertion says the
      // same thing whichever backend the lane selects.
      const commandOf = (request: { description?: { command?: string; detail?: string; kind: string; toolName?: string } }) => {
        const description = request.description;
        if (description?.kind === "tool-call" && description.toolName === "run_shell") return description.detail;
        return description?.kind === "shell" ? description.command : undefined;
      };
      const commands = requests.map(commandOf);
      expect(commands).toEqual(expect.arrayContaining(["printf 'auto' > notes-auto.txt", "rm -rf notes-auto.txt"]));
      expect(commands).not.toContain("ls");
      const states = requests.map((request: { state: string }) => request.state);
      expect(states).toEqual(expect.arrayContaining(["allowed", "denied"]));
    });
  } finally {
    await cleanupJourney(page, fixture);
  }
});
