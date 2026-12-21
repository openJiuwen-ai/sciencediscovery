// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { expect, test } from "@playwright/test";
import type { RunStreamEvent, SessionDetail, SessionRun, WorkspaceUploadResult } from "../../packages/schema/src/index.ts";
import { finalAnswer } from "../../test/helpers/real-delivery.mjs";
import { waitForRunChainSettled, type RunChainPollRead } from "../../test/helpers/run-chain-poll.ts";
import { runTestCleanup } from "../../test/helpers/test-failure.ts";
import { openNewDraftAndSubmit, prepareElectronRealSession } from "./packaged-windows-real.ts";
import { skipBlocked } from "./support.ts";

const taskId = "e9a2c537-8232-4c3f-85b0-b52de6bcba99";
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/**
 * E2E-META
 * Purpose: Verify the Windows Electron client uses an uploaded multi-page PDF to answer a GAIA validation question.
 * Steps:
 *   1. Configure and test the real model from an empty catalog in the first-run UI and set thinking to enabled/low.
 *   2. Upload the PDF through the composer, verify the stored bytes, and submit the question in the same session.
 *   3. Wait for the Run chain, check the answer is visible, and hand the final reply to a separate deterministic scoring step.
 * Environment: Windows NSIS install with an isolated HyperBot stack.
 * Type: real
 * LLM: Live OpenAI-compatible endpoint configured for Windows L5.
 * WebSearch: None requested.
 * PaperSources: None requested.
 * MCP: Bundled workspace and file-reading tools.
 * OtherExternal: The GitHub runner prepares the authorized GAIA validation fixture.
 * Credentials: E2E_LLM_BASE_URL, E2E_LLM_MODEL and E2E_LLM_TOKEN; the preparation step uses HF_TOKEN.
 * CostSideEffects: One real benchmark submission and isolated client directories removed in teardown.
 */
test("GAIA-pdf-library-availability", {
  tag: ["@real", "@category:e2e", "@tier:l5", "@os:windows", "@arch:amd64", "@model:real", "@sandbox:none", "@benchmark:gaia"],
}, async ({}, info) => {
  test.setTimeout(720_000);
  const inputDirectory = process.env.GAIA_INPUT_DIR?.trim();
  if (!inputDirectory) skipBlocked(info, "GAIA input fixture is required");
  const input = JSON.parse(readFileSync(join(inputDirectory, "input.json"), "utf8")) as {
    taskId: string; revision: string; question: string; attachment: string; sha256: string;
  };
  expect(input.taskId).toBe(taskId);
  expect(input.attachment).toBe(basename(input.attachment));
  const pdf = join(inputDirectory, input.attachment);
  expect(digest(readFileSync(pdf))).toBe(input.sha256);

  const { client, headers, workRoot, modelProfileId } = await prepareElectronRealSession(info, { expectEmptyModels: true });
  const win = client.window;
  const get = async (path: string, timeout = 15_000) => {
    const response = await win.request.get(client.apiOrigin + path, { headers, timeout });
    if (!response.ok()) {
      const status = response.status();
      await response.dispose();
      throw new Error(`GAIA client evidence request returned HTTP ${status}`);
    }
    return response;
  };
  const json = async <T>(path: string, timeout?: number): Promise<T> => {
    const response = await get(path, timeout);
    try { return await response.json() as T; } finally { await response.dispose(); }
  };

  let primaryFailure: { error: unknown } | undefined;
  try {
    let uploadSession: string | undefined;
    let attachmentPath: string | undefined;
    const message = await openNewDraftAndSubmit(win, modelProfileId,
      input.question + "\n\nUse the attached PDF as your only source. Return only one plain-text line in the format FINAL ANSWER: <integer>.",
      async () => {
        // The response is from the real renderer upload triggered by the file input.
        const uploaded = win.waitForResponse(response =>
          response.request().method() === "POST"
            && /^\/api\/sessions\/[^/]+\/workspace\/upload$/.test(new URL(response.url()).pathname),
        { timeout: 30_000 });
        const [response] = await Promise.all([uploaded, win.locator(".composer-file-input").setInputFiles(pdf)]);
        expect(response.ok(), "Composer PDF upload must succeed").toBe(true);
        const result = await response.json() as WorkspaceUploadResult;
        const file = result.uploaded.find(item => item.originalName === input.attachment);
        if (!file?.path || file.status === "failed") throw new Error("Uploaded GAIA PDF is missing from the session workspace");
        attachmentPath = file.path;
        uploadSession = new URL(response.url()).pathname.replace(/\/workspace\/upload$/u, "");
        const contents = await get(uploadSession + "/file?path=" + encodeURIComponent(file.path));
        try {
          expect(digest(await contents.body()), "Uploaded PDF must preserve its bytes").toBe(input.sha256);
        } finally {
          await contents.dispose();
        }
      });
    const sessionPath = new URL(message.url()).pathname.replace(/\/messages$/u, "");
    expect(sessionPath, "The prompt must be submitted to the session that owns the PDF").toBe(uploadSession);
    const runs = (timeout?: number) => json<SessionRun[]>(sessionPath + "/runs", timeout);
    let rootRun: SessionRun | undefined;
    await expect.poll(async () => {
      rootRun = (await runs()).find(run => !run.automaticWake && !run.notificationDelivery);
      return rootRun?.id;
    }, { message: "Submitting the GAIA prompt must start a Run" }).toBeTruthy();
    if (!rootRun) throw new Error("Missing GAIA Run");
    expect(rootRun.settingsSnapshot).toMatchObject({ modelId: modelProfileId, thinkingMode: "enabled", thinkingEffort: "low" });

    const settled = await waitForRunChainSettled(rootRun.id, {
      timeout: 420_000,
      read: async timeout => {
        const [currentRuns, activity] = await Promise.all([
          runs(timeout), json<RunChainPollRead<SessionRun>["activity"]>(sessionPath + "/agent-activity", timeout),
        ]);
        return { runs: currentRuns, activity };
      },
    });
    expect(settled.run.status, "The GAIA Run must complete").toBe("completed");
    const session = await json<SessionDetail>(sessionPath);
    const reply = finalAnswer(settled.run, session.messages ?? []);
    expect(reply.trim().length, "The completed Run must have a final assistant message").toBeGreaterThan(0);
    await expect(win.locator(".message.assistant > .body > .text:visible").last()).toBeVisible();

    const trajectories = await Promise.allSettled(settled.runs.map(run =>
      json<Array<{ event: RunStreamEvent }>>(sessionPath + "/runs/" + encodeURIComponent(run.id) + "/events")));
    const events = trajectories.flatMap(result => result.status === "fulfilled" ? result.value.map(record => record.event) : []);
    const completed = new Set(events.flatMap(event =>
      event.type === "tool.completed" && event.trace.status === "completed" ? [event.trace.id] : []));
    const matched = events.some(event => event.type === "tool.started" && completed.has(event.trace.id)
      && attachmentPath !== undefined
      && (event.trace.input ?? JSON.stringify(event.trace.args ?? {})).includes(attachmentPath));
    writeFileSync(join(inputDirectory, "submission.json"), JSON.stringify({
      taskId: input.taskId, revision: input.revision, sha256: input.sha256, runId: settled.run.id, reply,
      attachmentEvidence: matched ? "successful_tool_referenced_pdf" : "upload_verified",
    }), "utf8");
  } catch (error) {
    primaryFailure = { error };
    throw error;
  } finally {
    await runTestCleanup(primaryFailure, async () => {
      try { await client.close(); }
      finally { rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); }
    });
  }
});
