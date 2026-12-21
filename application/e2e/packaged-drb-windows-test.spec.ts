// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { rmSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import type {
  McpInvocation, McpSourceManifest, McpSourceStatus, RunStreamEvent, RuntimeSettingsDetails,
  SessionArtifactOutput, SessionDetail, Subagent,
} from "../../packages/schema/src/index.ts";
import {
  drbOutput, drbPrompt, drbQuestion, evaluateReport, evaluationConfig, evaluationPreflight, positiveNumber,
} from "../../test/helpers/deepresearchbench.ts";
import {
  finalAnswer, requiredArtifacts, selectFinalOutputs,
} from "../../test/helpers/real-delivery.mjs";
import { waitForRunChainSettled, type RunChainPollRead } from "../../test/helpers/run-chain-poll.ts";
import type { RunChainRun } from "../../test/helpers/run-chain.ts";
import { runTestCleanup } from "../../test/helpers/test-failure.ts";
import { openNewDraftAndSubmit, openWorkspaceArtifacts, prepareElectronRealSession } from "./packaged-windows-real.ts";

interface ResearchRun extends RunChainRun {
  error?: string;
  settingsSnapshot?: { modelId?: string; thinkingMode?: string; thinkingEffort?: string; enabledConnectorIds?: string[] };
}

interface LiteratureSource {
  manifest: Pick<McpSourceManifest, "id" | "displayName" | "kinds">;
  status: Pick<McpSourceStatus, "status" | "availableTools">;
}

function summarizeInvocation({ sourceId, toolId, status, resultCount, error }: McpInvocation) {
  return { sourceId, toolId, status, resultCount, errorCode: error?.code };
}

function summarizeEvents(records: Array<{ event: RunStreamEvent }>) {
  return records.map(({ event }) => {
    switch (event.type) {
      case "tool.started":
      case "tool.completed": {
        const { id, name, status, paperCount } = event.trace;
        return { type: event.type, id, name, status, paperCount };
      }
      case "permission.required":
      case "permission.resolved": {
        const { id, action, state, decision, description, toolCallId } = event.request;
        const toolName = description?.kind === "tool-call" ? description.toolName : undefined;
        return { type: event.type, id, action, state, decision, toolCallId, toolName };
      }
      case "permission.auto_authorized":
        return { type: event.type, action: event.action, source: event.source };
      case "run.history.truncated":
        return { type: event.type, droppedEvents: event.droppedEvents };
      default:
        return undefined;
    }
  }).filter(entry => entry !== undefined);
}

test("Windows DeepResearchBench DRB-59", {
  tag: ["@real", "@category:e2e", "@tier:l5", "@os:windows", "@arch:amd64", "@model:real", "@sandbox:none", "@benchmark:drb59"],
}, async ({}, info) => {
  const runBudget = positiveNumber("E2E_DRB_59_RUN_TIMEOUT_MS", 7_200_000);
  const evaluationRequested = Boolean(process.env.E2E_DRB_EVALUATION && process.env.E2E_DRB_EVALUATION !== "off");
  const judgeBudget = evaluationRequested ? positiveNumber("E2E_DRB_EVAL_TIMEOUT_MS", 3_600_000) : 0;
  test.setTimeout(runBudget + judgeBudget + 600_000);
  const { client, headers, workRoot, modelProfileId } = await prepareElectronRealSession(info, { expectEmptyModels: true });
  const win = client.window;
  const request = async (path: string, timeout = 15_000, data?: unknown) => {
    const response = await win.request.fetch(client.apiOrigin + path, {
      headers, timeout, ...(data !== undefined && { method: "PUT", data }),
    });
    if (!response.ok()) {
      const status = response.status();
      await response.dispose();
      throw new Error(path + " returned HTTP " + status);
    }
    return response;
  };
  const json = async <T>(path: string, timeout?: number): Promise<T> => {
    const response = await request(path, timeout);
    try {
      return await response.json() as T;
    } finally {
      await response.dispose();
    }
  };

  const evidence: Record<string, unknown> = {};
  let prefix: string | undefined;
  let primaryFailure: { error: unknown } | undefined;
  try {
    let connector: LiteratureSource | undefined;
    await expect.poll(async () => {
      const sources = (await json<LiteratureSource[]>("/api/mcp/sources", 5_000))
        .filter(({ manifest }) => manifest.kinds?.includes("literature"));
      evidence.literatureSources = sources.map(({ manifest, status }) => ({
        id: manifest.id, status: status.status, availableTools: status.availableTools,
      }));
      const ready = sources.filter(({ status }) => status.status === "ready" && status.availableTools.includes("search"));
      connector = ready.find(({ manifest }) => manifest.id === "pubmed") ?? ready[0];
      return connector?.manifest.id;
    }, { timeout: 30_000, message: "DRB-59 requires a ready literature connector with a search tool" }).toBeTruthy();
    if (!connector) throw new Error("DRB-59 requires a ready literature connector exposing a search tool");
    const { id: sourceId, displayName } = connector.manifest;
    evidence.connectorId = sourceId;
    const settings = await json<RuntimeSettingsDetails>("/api/settings");
    if (!settings.effective.enabledConnectorIds.includes(sourceId)) {
      // The install instance has its own settings. Seed only the connector prerequisite.
      const updated = await request("/api/settings", 15_000, {
        ...settings.overrides,
        enabledConnectorIds: [...settings.effective.enabledConnectorIds, sourceId],
      });
      await updated.dispose();
      await win.reload({ waitUntil: "domcontentloaded" });
    }
    const enabled = (await json<RuntimeSettingsDetails>("/api/settings")).effective.enabledConnectorIds;
    evidence.enabledConnectorIds = enabled;
    expect(enabled).toContain(sourceId);

    const searchTool = "mcp__" + sourceId.replace(/[^A-Za-z0-9_-]/g, "_") + "__search";
    const messageResponse = await openNewDraftAndSubmit(win, modelProfileId, [
      drbPrompt,
      "Begin with a live " + displayName + " literature search using the " + searchTool
        + " connector tool. Use the matching registered tool name if the runtime adds a prefix.",
      "If the first query has no results, refine it using the same connector. Use the returned sources in the report.",
      "Write the complete report to " + drbOutput + " and call declare_artifact on that path before sending the final reply.",
    ].join("\n"));
    const sessionPath = new URL(messageResponse.url()).pathname.replace(/\/messages$/u, "");
    prefix = sessionPath;
    const runs = (timeout?: number) => json<ResearchRun[]>(sessionPath + "/runs", timeout);
    let rootRun: ResearchRun | undefined;
    await expect.poll(async () => {
      rootRun = (await runs()).find(run => !run.automaticWake && !run.notificationDelivery);
      return rootRun?.id;
    }, { message: "The Electron submission must create the initial research Run" }).toBeTruthy();
    if (!rootRun) throw new Error("No initial research Run");
    evidence.rootRunId = rootRun.id;
    evidence.runConnectorIds = rootRun.settingsSnapshot?.enabledConnectorIds;
    expect(rootRun.settingsSnapshot).toMatchObject({ modelId: modelProfileId, thinkingMode: "enabled", thinkingEffort: "low" });
    expect(rootRun.settingsSnapshot?.enabledConnectorIds, "The research Run must enable " + sourceId).toContain(sourceId);

    const finished = await waitForRunChainSettled(rootRun.id, {
      timeout: runBudget,
      read: async timeout => {
        const [currentRuns, activity] = await Promise.all([
          runs(timeout),
          json<RunChainPollRead<ResearchRun>["activity"]>(sessionPath + "/agent-activity", timeout),
        ]);
        return { runs: currentRuns, activity };
      },
    });
    evidence.runs = finished.runs.map(({ id, status }) => ({ id, status }));
    expect(finished.run.status, finished.run.error ?? "The main research Run must complete").toBe("completed");

    const [session, outputs, children, invocations] = await Promise.all([
      json<SessionDetail>(sessionPath), json<SessionArtifactOutput[]>(sessionPath + "/artifact-outputs"),
      json<Subagent[]>(sessionPath + "/subagents"), json<McpInvocation[]>(sessionPath + "/mcp/invocations"),
    ]);
    const searches = invocations.filter(row => row.sourceId === sourceId && row.toolId === "search");
    const selected = selectFinalOutputs(outputs, finished.runs.map(run => run.id), children);
    const declared = selected.selected.map(({ artifact, version }) => ({
      id: artifact.id,
      logicalName: artifact.name ?? artifact.logicalName,
      version: version.id,
      producerRunOrder: finished.runs.findIndex(run => run.id === selected.producerRunIds[version.id]),
    }));
    evidence.invocations = invocations.map(summarizeInvocation);
    evidence.declared = declared;
    expect(searches.some(search => search.status === "succeeded" && search.resultCount > 0),
      "A live " + sourceId + " MCP search must succeed and return sources").toBeTruthy();

    const report = requiredArtifacts(declared, [drbOutput]).found.get(drbOutput);
    if (!report) throw new Error("The main Run chain must declare one unambiguous " + drbOutput);
    const producer = finished.runs.find(run => run.id === selected.producerRunIds[report.version]);
    if (!producer) throw new Error("The report has no producer in the main Run chain");
    expect(finalAnswer(producer, session.messages ?? []), "The report handoff must name the final report").toContain(drbOutput);

    const content = await request(sessionPath + "/artifact-versions/" + encodeURIComponent(report.version) + "/content");
    const markdown = await content.text().finally(() => content.dispose());
    expect(markdown.trim()).not.toBe("");
    writeFileSync(info.outputPath(drbOutput), markdown, "utf8");

    const panel = await openWorkspaceArtifacts(win);
    const artifactRow = panel.locator(`[data-artifact-id=${JSON.stringify(report.id)}]`);
    await expect(artifactRow.locator(".label")).toHaveText(drbOutput);
    await artifactRow.click();
    const body = panel.locator(".doc-body");
    await expect(body).not.toBeEmpty();
    await expect(body.locator(".doc-placeholder")).toHaveCount(0);
    await expect(body.locator('a[href^="http://"], a[href^="https://"]').first()).toBeVisible();

    if (evaluationRequested) {
      const input = info.outputPath("deepresearchbench-59.json");
      writeFileSync(input, JSON.stringify({ id: 59, prompt: drbQuestion, article: markdown }));
      let evaluation: Record<string, unknown> = { status: "error" };
      try {
        const config = evaluationConfig();
        await evaluationPreflight(config);
        evaluation = await evaluateReport(config, input, info.outputPath("evaluation"), judgeBudget);
      } catch {
        evaluation = { status: "error", reason: "DRB evaluator setup or execution failed" };
      }
      writeFileSync(info.outputPath("quality-scorecard.json"), JSON.stringify({ ...evaluation, gating: false }, null, 2));
    }
  } catch (error) {
    primaryFailure = { error };
    throw error;
  } finally {
    await runTestCleanup(primaryFailure, async () => {
      try {
        if (primaryFailure && prefix) {
          const sessionPath = prefix;
          const runs = await json<ResearchRun[]>(sessionPath + "/runs", 5_000).catch(() => []);
          evidence.runs = runs.map(({ id, status }) => ({ id, status }));
          const [trajectory, children, invocations, outputs] = await Promise.allSettled([
            Promise.all(runs.map(async ({ id }) => {
              const records = await json<Array<{ event: RunStreamEvent }>>(
                sessionPath + "/runs/" + encodeURIComponent(id) + "/events", 5_000,
              ).catch(() => undefined);
              return { runId: id, events: records && summarizeEvents(records), available: records !== undefined };
            })),
            json<Subagent[]>(sessionPath + "/subagents", 5_000),
            json<McpInvocation[]>(sessionPath + "/mcp/invocations", 5_000),
            json<SessionArtifactOutput[]>(sessionPath + "/artifact-outputs", 5_000),
          ]);
          if (trajectory.status === "fulfilled") evidence.trajectory = trajectory.value;
          if (children.status === "fulfilled") evidence.subagents = children.value.map(({ id, status, steps }) => ({
            id, status,
            tools: steps?.filter(step => step.kind === "tool").map(({ toolCallId, toolName, status }) => ({ toolCallId, toolName, status })),
          }));
          if (invocations.status === "fulfilled") evidence.invocations = invocations.value.map(summarizeInvocation);
          if (outputs.status === "fulfilled") evidence.artifactOutputs = outputs.value.map(({ artifact, version }) => ({
            id: artifact.id, name: artifact.name ?? artifact.logicalName, version: version.id,
          }));
        }
        writeFileSync(info.outputPath("research-evidence.json"), JSON.stringify(evidence, null, 2));
      } finally {
        try {
          await client.close();
        } finally {
          rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
        }
      }
    });
  }
});
