// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0

/**
 * IDEA-LIFE-02 (R layer): a research whose token budget is spent ends
 * terminally, keeps its nodes, never resumes itself, and survives a reopen and
 * an isolated stack restart. Only the model provider is simulated; the API,
 * Runner, HyperBot tool loop, Python research engine and persistence are real.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { expect, type Page, type TestInfo } from "@playwright/test";
import type { IdeaResearchView, IdeaTreeSettingsDetails, SessionRun } from "@sciencediscovery/schema";

import { apiBaseUrl, authorizationHeader } from "../../../test/e2e-auth.ts";
import { restartRealApi } from "../../../test/helpers/desktop-real-stack.ts";
import {
  getIdeaResearchView,
  ideaResearchEndpoint,
  listIdeaResearches,
} from "../../../test/helpers/idea-research-api.ts";
import {
  cleanupJourney,
  createProjectAndSession,
  type JourneyFixture,
} from "../../../test/helpers/journeys.ts";
import { ideaResearchStub, type IdeaResearchStub } from "../../../application/e2e/idea-tree-state/model-stub.ts";
import { api, openProjectSession, requireRealEnv, requireRealStack, sendUserMessage, test } from "./benchmark-support.ts";
import { DESKTOP_UI_TIMEOUT, desktopSendButton, desktopUi, skipReal } from "../e2e-real/support.js";

const SETTINGS_PATH = "/api/settings/idea-tree";
const BUDGET = 100_000;
const CREATE_BUDGET_MS = 600_000;
const TERMINAL_BUDGET_MS = 180_000;
const REASON_TEXT = /已用 1000000 tokens，上限 100000 tokens|1000000 tokens used, limit 100000 tokens/;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function record(info: TestInfo, relative: string, data: unknown, attachmentName: string): Promise<string> {
  const path = info.outputPath("evidence", relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
  await info.attach(attachmentName, { path, contentType: "application/json" });
  return path;
}

async function screenshot(info: TestInfo, page: Page, name: string, attachmentName: string): Promise<string> {
  const path = info.outputPath("evidence", "screenshots", name);
  mkdirSync(dirname(path), { recursive: true });
  await page.screenshot({ path });
  await info.attach(attachmentName, { path, contentType: "image/png" });
  return path;
}

test.describe("Idea Tree state under a spent token budget", () => {
  test.use({ locale: "zh-CN" });

  /**
   * E2E-META
   * Purpose: Exhaust a low Idea Tree token budget with a local deterministic model and verify the terminal state, preserved tree, single completion wake, refused continue and persistence across reopen and stack restart.
   * Steps:
   *   1. Gate the isolated Linux stack (agentExecutor=hyperbot, configured Bot/tool catalog, skills backend, ready Runner), set a low global Idea Tree token budget and start a research from the composer.
   *   2. Wait for the budget-exhausted terminal state, verify the spent usage, stopped design activity and preserved candidate, then verify exactly one automatic notification wake.
   *   3. Verify continue is refused, the UI exposes no continue controls and the same terminal state survives reopen, stack restart and a second reopen with no new research or run.
   * Environment: R layer: Linux real service stack with Hyperbot executor, Bot binding/tool catalog and ready Runner, plus a local deterministic OpenAI-compatible model stub on 127.0.0.1; Desktop Vite entry on 4176.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible HTTP stub; no external model or API key.
   * WebSearch: none requested
   * PaperSources: none requested
   * MCP: none requested
   * OtherExternal: Local API, Runner, evolve service, sandbox and browser only.
   * Credentials: E2E_API_TOKEN for the isolated stack; no external model credentials.
   * CostSideEffects: No billable model calls; temporary Project, Session and model are removed and the global Idea Tree maxTokens is restored in finally; the isolated stack is restarted on the same data directory.
   */
  test("budget exhaustion is terminal and stays stopped across reopen and restart", {
    tag: ["@mocked", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap", "@fixture:research"],
  }, async ({ page, journey }, testInfo) => {
    test.setTimeout(1_200_000);
    journey.scenario({
      goal: "Exhaust a low Idea Tree token budget, verify the terminal state and preserved nodes, and confirm the research never resumes on its own across reopen and stack restart.",
      preconditions: [
        "Isolated Linux product stack with agentExecutor=hyperbot, a configured HyperBot Bot/tool catalog and a ready Runner",
        "Wrapper-provided E2E_BASE_URL, E2E_API_TOKEN, E2E_STACK_PID_FILE and E2E_STARTUP_COMMAND from .ci/run-desktop-research.sh",
        "Local deterministic model stub reachable from the stack on 127.0.0.1",
      ],
    });

    const stamp = Date.now();
    const objective = "Explore low-cost iron catalysts for near-neutral water treatment, considering recovery and metal leaching.";
    const prompt = `/idea-tree ${objective}`;
    const headers = authorizationHeader();

    if (!process.env.E2E_API_TOKEN?.trim()) {
      await record(testInfo, "environment/execution-environment.json", {
        at: new Date().toISOString(),
        apiBaseUrl: apiBaseUrl(),
        env: {
          E2E_API_TOKEN: "missing",
          E2E_BASE_URL: process.env.E2E_BASE_URL ?? null,
          E2E_STACK_PID_FILE: process.env.E2E_STACK_PID_FILE?.trim() ? "present" : "missing",
          E2E_STARTUP_COMMAND: process.env.E2E_STARTUP_COMMAND?.trim() ? "present" : "missing",
        },
        blocked: "requires E2E_API_TOKEN",
      }, "execution-environment-token-missing");
      skipReal(testInfo, "BLOCKED", "requires E2E_API_TOKEN");
    }
    requireRealEnv(testInfo, "E2E_API_TOKEN");

    const probe = async (path: string) => {
      const response = await page.request.get(`${apiBaseUrl().replace(/\/+$/u, "")}${path}`, {
        headers: { ...headers, connection: "close" },
        timeout: 15_000,
        maxRetries: 0,
      });
      const raw = await response.text();
      let parsed: unknown = null;
      if (raw) {
        try { parsed = JSON.parse(raw); } catch { parsed = null; }
      }
      return { path, at: new Date().toISOString(), httpStatus: response.status(), body: raw.slice(0, 8000), parsed };
    };

    const health = await probe("/health");
    const healthDetail = health.parsed !== null && typeof health.parsed === "object"
      ? health.parsed as Record<string, any>
      : undefined;
    let sessionsProbe: Awaited<ReturnType<typeof probe>> | undefined;
    if (health.httpStatus === 200 && (healthDetail?.liveness !== undefined || healthDetail?.runner === undefined)) {
      sessionsProbe = await probe("/api/sessions");
    }
    const connectionProbe = await probe("/api/hyperbot/connection");
    const skillsProbe = await probe("/api/jiuwenswarm/skills");

    const rejected = [health, connectionProbe, skillsProbe, sessionsProbe]
      .filter((entry): entry is NonNullable<typeof entry> =>
        entry !== undefined && (entry.httpStatus === 401 || entry.httpStatus === 403));
    if (rejected.length > 0) {
      const issue = `E2E_API_TOKEN was rejected: ${rejected.map((entry) => `${entry.path} -> HTTP ${entry.httpStatus}`).join(", ")}`;
      await record(testInfo, "environment/execution-environment.json", {
        at: new Date().toISOString(),
        apiBaseUrl: apiBaseUrl(),
        issues: [issue],
        probes: {
          health,
          connection: connectionProbe,
          skills: skillsProbe,
          ...(sessionsProbe ? { sessions: sessionsProbe } : {}),
        },
      }, "execution-environment-auth-failed");
      throw new Error(issue);
    }

    const connectionDetail = connectionProbe.parsed !== null && typeof connectionProbe.parsed === "object"
      ? connectionProbe.parsed as Record<string, any>
      : undefined;
    const skillsDetail = skillsProbe.parsed !== null && typeof skillsProbe.parsed === "object"
      ? skillsProbe.parsed as Record<string, any>
      : undefined;
    const issues: string[] = [];
    if (health.httpStatus !== 200) {
      issues.push(`/health returned HTTP ${health.httpStatus}`);
    } else if (!healthDetail) {
      issues.push("/health did not return a JSON object");
    } else {
      if (healthDetail.service !== "sciencediscovery-api") {
        issues.push(`/health service=${String(healthDetail.service)} (expected sciencediscovery-api)`);
      }
      if (healthDetail.status !== "ok") {
        issues.push(`/health status=${String(healthDetail.status)} (expected ok)`);
      }
      if (healthDetail.agentExecutor !== "hyperbot") {
        issues.push(`/health agentExecutor=${String(healthDetail.agentExecutor)} (expected hyperbot)`);
      }
      if (healthDetail.hyperbotConfigured !== true) {
        issues.push(`/health hyperbotConfigured=${String(healthDetail.hyperbotConfigured)} (expected true)`);
      }
      const runner = healthDetail.runner !== null && typeof healthDetail.runner === "object"
        ? healthDetail.runner as Record<string, any>
        : undefined;
      if (!runner || runner.status === "unavailable") {
        issues.push("runner status=unavailable");
      } else {
        if (runner.platform !== "linux") {
          issues.push(`runner.platform=${String(runner.platform)} (expected linux)`);
        }
        if (!runner.execution) {
          issues.push("runner.execution missing");
        } else if (runner.execution.ready === false) {
          issues.push(`runner.execution.ready=false (${String(runner.execution.reason ?? runner.execution.error ?? "not ready")})`);
        }
      }
    }
    if (connectionProbe.httpStatus !== 200) {
      issues.push(`/api/hyperbot/connection returned HTTP ${connectionProbe.httpStatus}`);
    } else if (!connectionDetail) {
      issues.push("/api/hyperbot/connection did not return a JSON object");
    } else {
      if (connectionDetail.configured !== true) {
        issues.push(`hyperbot connection configured=${String(connectionDetail.configured)} (expected true)`);
      }
      if (connectionDetail.enabled !== true) {
        issues.push(`hyperbot connection enabled=${String(connectionDetail.enabled)} (expected true)`);
      }
      if (!connectionDetail.botId) issues.push("hyperbot connection botId missing");
      if (!connectionDetail.toolCatalog?.id) issues.push("hyperbot connection toolCatalog.id missing");
      if (!connectionDetail.toolCatalog?.version) issues.push("hyperbot connection toolCatalog.version missing");
    }
    if (skillsProbe.httpStatus !== 200) {
      issues.push(`/api/jiuwenswarm/skills returned HTTP ${skillsProbe.httpStatus}`);
    } else if (!skillsDetail) {
      issues.push("/api/jiuwenswarm/skills did not return a JSON object");
    } else {
      if (skillsDetail.backend !== "hyperbot") {
        issues.push(`skills backend=${String(skillsDetail.backend)} (expected hyperbot)`);
      }
      if (!Array.isArray(skillsDetail.skills)) {
        issues.push("skills payload is not an array");
      }
    }

    const skillIds: string[] = Array.isArray(skillsDetail?.skills)
      ? skillsDetail.skills.slice(0, 100).map((skill: any) =>
          typeof skill === "string" ? skill : String(skill?.id ?? skill?.name ?? "?"))
      : [];
    const environment = {
      at: new Date().toISOString(),
      apiBaseUrl: apiBaseUrl(),
      node: process.version,
      platform: process.platform,
      env: {
        E2E_API_TOKEN: "present",
        E2E_STACK_PID_FILE: process.env.E2E_STACK_PID_FILE?.trim() ? "present" : "missing",
        E2E_STARTUP_COMMAND: process.env.E2E_STARTUP_COMMAND?.trim() ? "present" : "missing",
        E2E_HYPERBOT_BUILD: process.env.E2E_HYPERBOT_BUILD ?? null,
        E2E_SOURCE_HEAD: process.env.E2E_SOURCE_HEAD ?? null,
      },
      probes: {
        health,
        connection: connectionProbe,
        skills: skillsProbe,
        ...(sessionsProbe ? { sessions: sessionsProbe } : {}),
      },
      health: healthDetail ?? null,
      issues,
      skillIds,
      ideaTreeTeamSkillPresent: skillIds.some((id) => /idea-tree-team/iu.test(id)),
      hyperbotBuild: process.env.E2E_HYPERBOT_BUILD ?? null,
      sourceHead: process.env.E2E_SOURCE_HEAD ?? null,
    };
    await record(testInfo, "environment/execution-environment.json", environment, "execution-environment");
    if (issues.length > 0) {
      const reason = `R stack prerequisites are not met: ${issues.join("; ")}`;
      await record(testInfo, "environment/execution-environment.json", {
        ...environment,
        blocked: reason,
      }, "execution-environment-blocked");
      skipReal(testInfo, "BLOCKED", reason);
    }
    await requireRealStack(testInfo);

    if (!process.env.E2E_STACK_PID_FILE?.trim() || !process.env.E2E_STARTUP_COMMAND?.trim()) {
      const reason = "restart evidence requires E2E_STACK_PID_FILE and E2E_STARTUP_COMMAND; run through .ci/run-desktop-research.sh with an isolated stack";
      await record(testInfo, "environment/execution-environment.json", {
        ...environment,
        restart: {
          canRestart: false,
          reason,
          pidFile: process.env.E2E_STACK_PID_FILE?.trim() ? "present" : "missing",
          startupCommand: process.env.E2E_STARTUP_COMMAND?.trim() ? "present" : "missing",
        },
      }, "execution-environment-restart-blocked");
      skipReal(testInfo, "BLOCKED", reason);
    }

    let fixture: JourneyFixture | undefined;
    let stub: IdeaResearchStub | undefined;
    let submitted: Awaited<ReturnType<typeof sendUserMessage>> | undefined;
    let researchId = "";
    let settingsBefore: IdeaTreeSettingsDetails | undefined;
    let settingsAfter: IdeaTreeSettingsDetails | undefined;
    let settingsRestored = false;
    let terminalView: IdeaResearchView | undefined;
    let terminalNodeIds: string[] = [];
    let terminalStubCounts: Record<string, number> = {};
    let wakeRunId = "";
    const sequence: Array<Record<string, unknown>> = [];
    const cleanupErrors: string[] = [];
    let flowError: unknown;

    const stubKindCounts = (instance: IdeaResearchStub): Record<string, number> => {
      const counts: Record<string, number> = {};
      for (const request of instance.requests) {
        counts[request.kind] = (counts[request.kind] ?? 0) + 1;
      }
      return counts;
    };
    const stubEvidence = (instance: IdeaResearchStub) => ({
      at: new Date().toISOString(),
      counts: stubKindCounts(instance),
      requests: instance.requests.map((request) => ({
        at: request.at,
        kind: request.kind,
        systemLength: request.system.length,
        payload: request.payload,
      })),
    });
    const runSummary = (runs: SessionRun[]) => ({
      total: runs.length,
      automaticWake: runs.filter((run) => run.automaticWake === true).length,
      nonAutomatic: runs.filter((run) => run.automaticWake !== true).length,
      runs: runs.map((run) => ({
        id: run.id,
        createdAt: run.createdAt,
        prompt: run.prompt,
        status: run.status,
        automaticWake: run.automaticWake === true,
        assistantMessageId: run.assistantMessageId ?? null,
        error: run.error ?? null,
        notificationDelivery: run.notificationDelivery ?? null,
      })),
    });
    const snapshotView = (view: IdeaResearchView, extra: Record<string, unknown> = {}) => {
      const research = view.research;
      const nodes = view.graph.nodes;
      return {
        researchId: research.id,
        status: research.status,
        phase: research.phase,
        round: research.round,
        batch: research.batch,
        batchCompleted: research.batchCompleted,
        tokens: research.tokens,
        usageKnown: research.usageKnown,
        pendingStop: research.pendingStop ?? null,
        reason: research.reason,
        modelId: research.modelId,
        currentNodeId: research.currentNodeId,
        settings: research.settings,
        createdAt: research.createdAt ?? null,
        updatedAt: research.updatedAt ?? null,
        graph: {
          treeId: view.graph.treeId,
          revision: view.graph.revision,
          objective: view.graph.objective,
          updatedAt: view.graph.updatedAt,
          nodeCount: nodes.length,
          nodeIds: nodes.map((node) => node.id),
          edges: view.graph.edges,
          nodes: nodes.map((node) => ({
            id: node.id,
            parentId: node.parentId,
            kind: node.kind,
            depth: node.depth,
            status: node.status,
            score: node.score ?? null,
            attemptCount: node.attemptCount,
          })),
        },
        activities: (research.activities ?? []).map((activity) => ({
          role: activity.role,
          nodeId: activity.nodeId,
          round: activity.round,
          status: activity.status,
          startedAt: activity.startedAt,
          finishedAt: activity.finishedAt,
          error: activity.error ?? null,
        })),
        ...extra,
      };
    };
    const expectSameNodeSet = (actual: string[]) => {
      expect(actual).toHaveLength(terminalNodeIds.length);
      expect([...actual].sort()).toEqual([...terminalNodeIds].sort());
    };

    try {
      await journey.step("Set a low token budget and start a stub-model research", "The global budget is lowered and the composer command starts exactly one research with the local deterministic model", async () => {
        settingsBefore = await api<IdeaTreeSettingsDetails>(page, SETTINGS_PATH, { timeout: 15_000 });
        await record(testInfo, "settings-before.json", {
          at: new Date().toISOString(),
          settings: settingsBefore,
        }, "settings-before");
        const updated = await api<IdeaTreeSettingsDetails>(page, SETTINGS_PATH, {
          method: "PUT",
          data: { maxTokens: BUDGET },
          timeout: 15_000,
        });
        expect(updated.maxTokens).toBe(BUDGET);
        settingsAfter = await api<IdeaTreeSettingsDetails>(page, SETTINGS_PATH, { timeout: 15_000 });
        expect(settingsAfter.maxTokens).toBe(BUDGET);
        await record(testInfo, "settings-after.json", {
          at: new Date().toISOString(),
          requested: { maxTokens: BUDGET },
          updated,
          readBack: settingsAfter,
        }, "settings-after");

        stub = await ideaResearchStub({ usageTotal: 1_000_000 });
        fixture = await createProjectAndSession(page, {
          approvalMode: "always_allow",
          model: {
            apiToken: stub.apiToken,
            baseUrl: stub.baseUrl,
            model: stub.model,
            name: `Idea Tree STATE local ${stamp}`,
          },
          projectName: `Idea Tree STATE ${stamp}`,
          sessionTitle: "Budget exhaustion",
        });
        await openProjectSession(page, fixture);
        expect(await listIdeaResearches(page.request, fixture.session.id, { headers, timeout: 10_000, maxRetries: 2 })).toHaveLength(0);
        await desktopUi("confirm Idea Tree parameters and seed the research draft", async () => {
          const timeout = DESKTOP_UI_TIMEOUT;
          const box = page.locator("#composer-textarea");
          await box.fill(prompt, { timeout });
          await desktopSendButton(page).click({ timeout });
          const parameters = page.getByRole("dialog", { name: /^(Idea Tree parameters|研究思路树参数)$/ });
          await parameters.getByRole("button", { name: /^(Confirm|确定)$/, exact: true }).click({ timeout });
          await expect(parameters).toBeHidden({ timeout });
          await expect(page.locator(".composer-command-text")).toHaveText("/idea-tree", { timeout });
          await expect(box).toHaveValue(objective, { timeout });
        });
        submitted = await sendUserMessage(page, fixture.session.id, prompt, { seeded: true });
      });

      await journey.step("Wait for the research and its lead run", "One research is created by the command and the submitting run completes", async () => {
        let started: Awaited<ReturnType<typeof listIdeaResearches>> = [];
        let lastRuns: SessionRun[] = [];
        try {
          await expect.poll(async () => {
            started = await listIdeaResearches(page.request, fixture!.session.id, { headers, timeout: 10_000, maxRetries: 2 });
            if (started.length > 0) return started.length;
            lastRuns = await api<SessionRun[]>(page, `/api/sessions/${encodeURIComponent(fixture!.session.id)}/runs`, { timeout: 15_000 });
            const run = lastRuns.find((entry) => entry.id === submitted!.id);
            if (run && ["failed", "cancelled", "blocked"].includes(run.status)) {
              throw new Error(`run ${run.id} ended as "${run.status}"${run.error ? `: ${run.error}` : ""} before starting a research`);
            }
            return 0;
          }, { timeout: CREATE_BUDGET_MS, intervals: [250, 500, 1000], message: "the command should create exactly one research" }).toBe(1);
        } catch (error) {
          const runs = await api<SessionRun[]>(page, `/api/sessions/${encodeURIComponent(fixture!.session.id)}/runs`, { timeout: 15_000 }).catch(() => lastRuns);
          throw new Error(`no single research was created in ${CREATE_BUDGET_MS / 1000}s: ${describe(error)}; runs=${JSON.stringify(runSummary(runs))}`, { cause: error });
        }
        expect(started).toHaveLength(1);
        researchId = started[0]!.research.id;
        const createdView = await getIdeaResearchView(page.request, fixture!.session.id, researchId, { headers, timeout: 10_000, maxRetries: 2 });
        await record(testInfo, "api/created.json", {
          at: new Date().toISOString(),
          researchId,
          summary: started[0],
          view: createdView,
        }, "api-created");

        let lastStatus = "absent";
        let finalRun: SessionRun | undefined;
        try {
          await expect.poll(async () => {
            lastRuns = await api<SessionRun[]>(page, `/api/sessions/${encodeURIComponent(fixture!.session.id)}/runs`, { timeout: 15_000 });
            const run = lastRuns.find((entry) => entry.id === submitted!.id);
            lastStatus = run?.status ?? "absent";
            if (!run) return "absent";
            if (["failed", "cancelled", "interrupted", "blocked"].includes(run.status)) {
              throw new Error(`submitting run ${run.id} ended as "${run.status}"${run.error ? `: ${run.error}` : ""}`);
            }
            finalRun = run;
            return run.status;
          }, { timeout: TERMINAL_BUDGET_MS, intervals: [500, 1000, 2000], message: "the lead run should complete" }).toBe("completed");
        } catch (error) {
          throw new Error(`lead run did not complete: status=${lastStatus}: ${describe(error)}`, { cause: error });
        }
        expect(finalRun?.prompt).toBe(prompt);
        expect(finalRun?.prompt).toContain(objective);
        expect(submitted!.prompt).toBe(prompt);
        const runs = await api<SessionRun[]>(page, `/api/sessions/${encodeURIComponent(fixture!.session.id)}/runs`, { timeout: 15_000 });
        await record(testInfo, "runs.json", {
          at: new Date().toISOString(),
          submittedRun: submitted,
          runs: runSummary(runs),
        }, "runs-after-lead");
      });

      await journey.step("Wait for the terminal budget-exhausted state", "The research stops at budget_exhausted with the spent usage, a stopped design activity and a preserved candidate node", async () => {
        let view: IdeaResearchView | undefined;
        let lastStatus = "";
        try {
          await expect.poll(async () => {
            const current = await getIdeaResearchView(page.request, fixture!.session.id, researchId, { headers, timeout: 10_000, maxRetries: 2 });
            view = current;
            lastStatus = current.research.status;
            if (["interrupted", "completed", "ended", "paused"].includes(current.research.status)) {
              throw new Error(`research ended as "${current.research.status}"${current.research.reason ? `: ${current.research.reason}` : ""}`);
            }
            return current.research.status;
          }, { timeout: TERMINAL_BUDGET_MS, intervals: [250, 500, 1000], message: "the research should reach budget_exhausted" }).toBe("budget_exhausted");
        } catch (error) {
          throw new Error(`research did not reach budget_exhausted: lastStatus=${lastStatus}: ${describe(error)}`, { cause: error });
        }
        const finalView = view!;
        const { research, graph } = finalView;
        expect(research.status).toBe("budget_exhausted");
        expect(research.tokens).toBe(1_000_000);
        expect(research.usageKnown).toBe(true);
        expect(research.settings.maxTokens).toBe(BUDGET);
        expect(research.reason).toBe(`Remaining token budget cannot fund the next stage. Used 1000000 of ${BUDGET} tokens`);
        expect(research.pendingStop ?? null).toBeNull();
        expect(research.phase).toBe("design");
        expect(research.currentNodeId).toBeTruthy();
        const current = graph.nodes.find((node) => node.id === research.currentNodeId);
        expect(current, `current node ${String(research.currentNodeId)} should be in the graph`).toBeDefined();
        expect(current!.kind).toBe("candidate");
        expect(current!.status).toBe("running");
        expect(current!.score ?? null).toBeNull();
        expect(current!.attemptCount).toBeGreaterThanOrEqual(1);
        expect(graph.nodes.filter((node) => node.kind === "candidate").length).toBeGreaterThanOrEqual(1);
        const nodeIds = graph.nodes.map((node) => node.id);
        expect(new Set(nodeIds).size).toBe(nodeIds.length);
        const activities = research.activities ?? [];
        expect(activities.some((activity) => activity.status === "running")).toBe(false);
        const designActivities = activities.filter((activity) => activity.role === "design");
        expect(designActivities.length).toBeGreaterThanOrEqual(1);
        expect(designActivities.at(-1)!.status).toBe("stopped");
        expect(designActivities.at(-1)!.nodeId).toBe(research.currentNodeId);

        terminalView = finalView;
        terminalNodeIds = nodeIds;
        await record(testInfo, "api/budget-exhausted.json", {
          at: new Date().toISOString(),
          research,
          graph,
        }, "api-budget-exhausted");
        const list = await listIdeaResearches(page.request, fixture!.session.id, { headers, timeout: 10_000, maxRetries: 2 });
        const runs = await api<SessionRun[]>(page, `/api/sessions/${encodeURIComponent(fixture!.session.id)}/runs`, { timeout: 15_000 });
        sequence.push({
          label: "budget-exhausted",
          at: new Date().toISOString(),
          ...snapshotView(finalView),
          stubCounts: stubKindCounts(stub!),
          researchCount: list.length,
          runs: runSummary(runs),
        });
        await record(testInfo, "state-sequence.json", {
          at: new Date().toISOString(),
          steps: sequence,
        }, "state-sequence-1");
      });

      await journey.step("Assert the stub saw only the first stage", "One ideate call and no design/assessment/aggregate/propagate calls occurred; the lead created one research", async () => {
        const counts = stubKindCounts(stub!);
        expect(counts.ideate ?? 0).toBe(1);
        expect(counts.design ?? 0).toBe(0);
        expect(counts.assessment ?? 0).toBe(0);
        expect(counts.aggregate ?? 0).toBe(0);
        expect(counts.propagate ?? 0).toBe(0);
        expect(counts.lead ?? 0).toBeGreaterThanOrEqual(1);
        expect(counts.notification ?? 0).toBeGreaterThanOrEqual(0);
        await record(testInfo, "stub-requests.json", stubEvidence(stub!), "stub-requests");
      });

      await journey.step("Wait for the single automatic notification wake", "The budget-exhausted research delivers exactly one background notification wake and a completed assistant reply", async () => {
        let wakes: SessionRun[] = [];
        let lastRuns: SessionRun[] = [];
        await expect.poll(async () => {
          lastRuns = await api<SessionRun[]>(page, `/api/sessions/${encodeURIComponent(fixture!.session.id)}/runs`, { timeout: 15_000 });
          wakes = lastRuns.filter((run) => run.automaticWake === true);
          if (wakes.length > 1) {
            throw new Error(`expected one automatic wake, found ${wakes.length}`);
          }
          if (wakes.length === 0) return "none";
          const wake = wakes[0]!;
          if (["failed", "cancelled", "interrupted"].includes(wake.status)) {
            throw new Error(`automatic wake run ${wake.id} ended as "${wake.status}"${wake.error ? `: ${wake.error}` : ""}`);
          }
          return wake.status;
        }, { timeout: TERMINAL_BUDGET_MS, intervals: [500, 1000, 2000], message: "the spent-budget research should deliver exactly one automatic wake run" }).toBe("completed");

        expect(wakes).toHaveLength(1);
        const wake = wakes[0]!;
        wakeRunId = wake.id;
        expect(wake.status).toBe("completed");
        expect(wake.error ?? null).toBeNull();
        expect(wake.prompt.startsWith("[Execution notifications]")).toBe(true);
        expect(wake.prompt).toContain(researchId);
        expect(wake.prompt).toContain("finished with status budget_exhausted");
        expect(wake.assistantMessageId).toBeTruthy();
        const notifications = wake.notificationDelivery?.notifications ?? [];
        const background = notifications.filter((notice) => notice.kind === "background" && notice.sourceId === researchId);
        expect(background).toHaveLength(1);
        expect(background[0]!.message).toContain("finished with status budget_exhausted");
        const allRuns = await api<SessionRun[]>(page, `/api/sessions/${encodeURIComponent(fixture!.session.id)}/runs`, { timeout: 15_000 });
        expect(allRuns.filter((run) => run.automaticWake === true)).toHaveLength(1);
        expect(allRuns.filter((run) => run.automaticWake !== true)).toHaveLength(1);
        expect(allRuns).toHaveLength(2);
        const list = await listIdeaResearches(page.request, fixture!.session.id, { headers, timeout: 10_000, maxRetries: 2 });
        expect(list).toHaveLength(1);
        expect(list[0]!.research.id).toBe(researchId);
        const afterView = await getIdeaResearchView(page.request, fixture!.session.id, researchId, { headers, timeout: 10_000, maxRetries: 2 });
        expect(afterView.research.status).toBe("budget_exhausted");
        expectSameNodeSet(afterView.graph.nodes.map((node) => node.id));
        const counts = stubKindCounts(stub!);
        expect(counts.notification ?? 0).toBeGreaterThanOrEqual(1);
        expect(counts.ideate ?? 0).toBe(1);
        expect(counts.design ?? 0).toBe(0);
        terminalStubCounts = counts;
        await record(testInfo, "runs.json", {
          at: new Date().toISOString(),
          submittedRun: submitted,
          runs: runSummary(allRuns),
          automaticWake: wake,
        }, "runs-after-notification");
        sequence.push({
          label: "notification-wake",
          at: new Date().toISOString(),
          ...snapshotView(afterView),
          stubCounts: counts,
          researchCount: list.length,
          runs: runSummary(allRuns),
        });
        await record(testInfo, "state-sequence.json", {
          at: new Date().toISOString(),
          steps: sequence,
        }, "state-sequence-2");
      });

      await journey.step("Verify continue is refused for a budget-exhausted research", "Continuing the spent research returns HTTP 400 without creating a new run or research", async () => {
        const url = ideaResearchEndpoint(fixture!.session.id, apiBaseUrl());
        const response = await page.request.post(url, {
          headers: { ...headers, "content-type": "application/json", connection: "close" },
          data: { operation: "continue", researchId },
          timeout: 15_000,
          maxRetries: 0,
        });
        const raw = await response.text();
        let body: unknown = raw;
        try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
        expect(response.status(), `continue response: ${raw.slice(0, 500)}`).toBe(400);
        const errorText = body !== null && typeof body === "object" && "error" in body
          ? String((body as { error: unknown }).error)
          : raw;
        expect(errorText).toContain("Research exhausted its token budget");
        const viewAfter = await getIdeaResearchView(page.request, fixture!.session.id, researchId, { headers, timeout: 10_000, maxRetries: 2 });
        const runs = await api<SessionRun[]>(page, `/api/sessions/${encodeURIComponent(fixture!.session.id)}/runs`, { timeout: 15_000 });
        const list = await listIdeaResearches(page.request, fixture!.session.id, { headers, timeout: 10_000, maxRetries: 2 });
        expect(list).toHaveLength(1);
        expect(list[0]!.research.id).toBe(researchId);
        expect(viewAfter.research.status).toBe("budget_exhausted");
        expectSameNodeSet(viewAfter.graph.nodes.map((node) => node.id));
        expect(runs).toHaveLength(2);
        expect(runs.filter((run) => run.automaticWake === true)).toHaveLength(1);
        expect(runs.filter((run) => run.automaticWake !== true)).toHaveLength(1);
        expect(stubKindCounts(stub!)).toEqual(terminalStubCounts);
        await record(testInfo, "api/continue-refused.json", {
          at: new Date().toISOString(),
          request: { method: "POST", url, data: { operation: "continue", researchId } },
          status: response.status(),
          body,
          errorText,
          researchStatus: viewAfter.research.status,
          nodeIds: viewAfter.graph.nodes.map((node) => node.id),
          runs: runSummary(runs),
          stubCounts: stubKindCounts(stub!),
        }, "api-continue-refused");
      });

      await journey.step("Verify the UI shows the spent budget without continue controls", "The budget-exhausted card and panel report the reason, hide footer actions and still draw the preserved tree", async () => {
        const card = page.locator(".idea-run-card.is-budget_exhausted");
        await expect(card).toHaveCount(1, { timeout: DESKTOP_UI_TIMEOUT });
        await card.locator(".idea-run-open").click({ timeout: DESKTOP_UI_TIMEOUT });
        const panel = page.locator("section.idea-panel");
        await expect(panel).toHaveCount(1, { timeout: DESKTOP_UI_TIMEOUT });
        await expect(panel).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });
        await expect(panel).toHaveAttribute("aria-label", /^(Idea Tree research|研究思路树)$/, { timeout: DESKTOP_UI_TIMEOUT });
        await expect(panel.locator('.idea-panel-progress[data-research-status="budget_exhausted"]')).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });
        const reason = panel.locator(".idea-panel-reason");
        await expect(reason).toHaveCount(1, { timeout: DESKTOP_UI_TIMEOUT });
        await expect(reason).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });
        await expect(reason).toContainText(REASON_TEXT, { timeout: DESKTOP_UI_TIMEOUT });
        await expect(panel.locator("footer.idea-panel-actions button")).toHaveCount(0, { timeout: DESKTOP_UI_TIMEOUT });
        await expect(panel).not.toHaveClass(/\bhas-footer-actions\b/);
        await expect(panel.locator(".idea-panel-confirm")).toHaveCount(0);
        await expect(panel.locator(".idea-panel-pending")).toHaveCount(0);
        await expect.poll(async () => panel.locator(".idea-tree-node-head").count(), {
          timeout: 30_000,
          message: "the panel should draw the preserved candidate nodes",
        }).toBeGreaterThan(0);
        const uiNodeCount = await panel.locator(".idea-tree-node-head").count();
        const view = await getIdeaResearchView(page.request, fixture!.session.id, researchId, { headers, timeout: 10_000, maxRetries: 2 });
        const screenshotPath = await screenshot(testInfo, page, "01-budget-exhausted.png", "screenshot-01-budget-exhausted");
        await record(testInfo, "api/ui-budget-exhausted.json", {
          at: new Date().toISOString(),
          panelClass: await panel.getAttribute("class"),
          panelAriaLabel: await panel.getAttribute("aria-label"),
          reasonText: await reason.innerText(),
          footerButtonCount: await panel.locator("footer.idea-panel-actions button").count(),
          hasFooterActionsClass: ((await panel.getAttribute("class")) ?? "").includes("has-footer-actions"),
          confirmCount: await panel.locator(".idea-panel-confirm").count(),
          pendingCount: await panel.locator(".idea-panel-pending").count(),
          uiNodeCount,
          apiNodeCount: view.graph.nodes.length,
          screenshotPath,
        }, "api-ui-budget-exhausted");
      });

      await journey.step("Confirm the terminal state stays stable", "No new run, research or stage request appears during the stability window", async () => {
        await page.waitForTimeout(4_000);
        const view = await getIdeaResearchView(page.request, fixture!.session.id, researchId, { headers, timeout: 10_000, maxRetries: 2 });
        const runs = await api<SessionRun[]>(page, `/api/sessions/${encodeURIComponent(fixture!.session.id)}/runs`, { timeout: 15_000 });
        const list = await listIdeaResearches(page.request, fixture!.session.id, { headers, timeout: 10_000, maxRetries: 2 });
        const counts = stubKindCounts(stub!);
        expect(view.research.status).toBe("budget_exhausted");
        expect(view.research.reason).toBe(terminalView!.research.reason);
        expect(view.research.tokens).toBe(1_000_000);
        expect(view.research.usageKnown).toBe(true);
        expect(view.research.phase).toBe("design");
        expect(view.research.currentNodeId).toBe(terminalView!.research.currentNodeId);
        expectSameNodeSet(view.graph.nodes.map((node) => node.id));
        expect(list).toHaveLength(1);
        expect(list[0]!.research.id).toBe(researchId);
        expect(runs).toHaveLength(2);
        expect(runs.filter((run) => run.automaticWake === true)).toHaveLength(1);
        expect(runs.filter((run) => run.automaticWake !== true)).toHaveLength(1);
        expect(counts).toEqual(terminalStubCounts);
        sequence.push({
          label: "stable",
          at: new Date().toISOString(),
          ...snapshotView(view),
          stubCounts: counts,
          researchCount: list.length,
          runs: runSummary(runs),
        });
        await record(testInfo, "state-sequence.json", {
          at: new Date().toISOString(),
          steps: sequence,
        }, "state-sequence-3");
      });

      await journey.step("Reopen the session and verify the research does not revive", "After reload the same terminal research, nodes and single notification run remain, with no continue controls", async () => {
        await openProjectSession(page, fixture!);
        const card = page.locator(".idea-run-card.is-budget_exhausted");
        await expect(card).toHaveCount(1, { timeout: DESKTOP_UI_TIMEOUT });
        await card.locator(".idea-run-open").click({ timeout: DESKTOP_UI_TIMEOUT });
        const panel = page.locator("section.idea-panel");
        await expect(panel).toHaveCount(1, { timeout: DESKTOP_UI_TIMEOUT });
        await expect(panel).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });
        await expect(panel).toHaveAttribute("aria-label", /^(Idea Tree research|研究思路树)$/, { timeout: DESKTOP_UI_TIMEOUT });
        await expect(panel.locator('.idea-panel-progress[data-research-status="budget_exhausted"]')).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });
        const reason = panel.locator(".idea-panel-reason");
        await expect(reason).toHaveCount(1, { timeout: DESKTOP_UI_TIMEOUT });
        await expect(reason).toContainText(REASON_TEXT, { timeout: DESKTOP_UI_TIMEOUT });
        await expect(panel.locator("footer.idea-panel-actions button")).toHaveCount(0, { timeout: DESKTOP_UI_TIMEOUT });
        await expect(panel).not.toHaveClass(/\bhas-footer-actions\b/);
        await expect(panel.locator(".idea-panel-confirm")).toHaveCount(0);
        await expect(panel.locator(".idea-panel-pending")).toHaveCount(0);
        await expect.poll(async () => panel.locator(".idea-tree-node-head").count(), {
          timeout: 30_000,
          message: "the reopened panel should draw the preserved candidate nodes",
        }).toBeGreaterThan(0);
        const view = await getIdeaResearchView(page.request, fixture!.session.id, researchId, { headers, timeout: 10_000, maxRetries: 2 });
        const runs = await api<SessionRun[]>(page, `/api/sessions/${encodeURIComponent(fixture!.session.id)}/runs`, { timeout: 15_000 });
        const list = await listIdeaResearches(page.request, fixture!.session.id, { headers, timeout: 10_000, maxRetries: 2 });
        const counts = stubKindCounts(stub!);
        expect(view.research.status).toBe("budget_exhausted");
        expect(view.research.reason).toBe(terminalView!.research.reason);
        expect(view.research.tokens).toBe(1_000_000);
        expect(view.research.usageKnown).toBe(true);
        expect(view.research.pendingStop ?? null).toBeNull();
        expect(view.research.phase).toBe("design");
        expect(view.research.currentNodeId).toBe(terminalView!.research.currentNodeId);
        expectSameNodeSet(view.graph.nodes.map((node) => node.id));
        expect(list).toHaveLength(1);
        expect(list[0]!.research.id).toBe(researchId);
        expect(runs).toHaveLength(2);
        expect(runs.filter((run) => run.automaticWake === true)).toHaveLength(1);
        expect(runs.filter((run) => run.automaticWake !== true)).toHaveLength(1);
        expect(counts).toEqual(terminalStubCounts);
        const uiNodeCount = await panel.locator(".idea-tree-node-head").count();
        const screenshotPath = await screenshot(testInfo, page, "02-reopened.png", "screenshot-02-reopened");
        await record(testInfo, "api/reopened.json", {
          at: new Date().toISOString(),
          research: view.research,
          nodeIds: view.graph.nodes.map((node) => node.id),
          researchCount: list.length,
          uiNodeCount,
          apiNodeCount: view.graph.nodes.length,
          panelAriaLabel: await panel.getAttribute("aria-label"),
          reasonText: await reason.innerText(),
          footerButtonCount: await panel.locator("footer.idea-panel-actions button").count(),
          screenshotPath,
        }, "api-reopened");
        await record(testInfo, "runs-after-reload.json", {
          at: new Date().toISOString(),
          runs: runSummary(runs),
        }, "runs-after-reload");
        await record(testInfo, "stub-requests-after-reload.json", stubEvidence(stub!), "stub-requests-after-reload");
        sequence.push({
          label: "reopened",
          at: new Date().toISOString(),
          ...snapshotView(view),
          stubCounts: counts,
          researchCount: list.length,
          runs: runSummary(runs),
        });
        await record(testInfo, "state-sequence.json", {
          at: new Date().toISOString(),
          steps: sequence,
        }, "state-sequence-4");
      });

      await journey.step("Restart the isolated stack and verify the terminal state persists", "The same budget-exhausted research, tree and runs remain after API/Runner restart; continue stays refused and the UI stays stopped", async () => {
        const healthBefore = await probe("/health");
        const viewBefore = await getIdeaResearchView(page.request, fixture!.session.id, researchId, { headers, timeout: 10_000, maxRetries: 2 });
        const runsBefore = await api<SessionRun[]>(page, `/api/sessions/${encodeURIComponent(fixture!.session.id)}/runs`, { timeout: 15_000 });
        const countsBefore = stubKindCounts(stub!);
        const healthKey = (probeResult: Awaited<ReturnType<typeof probe>>) => {
          const parsed = probeResult.parsed as Record<string, any> | null;
          return {
            httpStatus: probeResult.httpStatus,
            status: parsed?.status ?? null,
            agentExecutor: parsed?.agentExecutor ?? null,
            hyperbotConfigured: parsed?.hyperbotConfigured ?? null,
            runner: parsed?.runner
              ? {
                  status: parsed.runner.status ?? null,
                  platform: parsed.runner.platform ?? null,
                  executionReady: parsed.runner.execution?.ready ?? null,
                }
              : null,
          };
        };

        const restarted = await restartRealApi({ timeoutMs: 120_000 });
        await expect.poll(async () => {
          try {
            const current = await probe("/health");
            return current.httpStatus === 200 && (current.parsed as Record<string, any> | null)?.status === "ok";
          } catch {
            return false;
          }
        }, { timeout: 120_000, intervals: [500, 1000, 2000], message: "the restarted stack should report health ok" }).toBe(true);
        const healthAfter = await probe("/health");
        const parsedAfter = healthAfter.parsed as Record<string, any> | null;
        expect(healthAfter.httpStatus).toBe(200);
        expect(parsedAfter?.status).toBe("ok");
        expect(parsedAfter?.agentExecutor).toBe("hyperbot");

        const viewAfter = await getIdeaResearchView(page.request, fixture!.session.id, researchId, { headers, timeout: 10_000, maxRetries: 2 });
        const runsAfter = await api<SessionRun[]>(page, `/api/sessions/${encodeURIComponent(fixture!.session.id)}/runs`, { timeout: 15_000 });
        const listAfter = await listIdeaResearches(page.request, fixture!.session.id, { headers, timeout: 10_000, maxRetries: 2 });
        const countsAfter = stubKindCounts(stub!);

        const url = ideaResearchEndpoint(fixture!.session.id, apiBaseUrl());
        const response = await page.request.post(url, {
          headers: { ...headers, "content-type": "application/json", connection: "close" },
          data: { operation: "continue", researchId },
          timeout: 15_000,
          maxRetries: 0,
        });
        const raw = await response.text();
        let body: unknown = raw;
        try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
        expect(response.status(), `restart continue response: ${raw.slice(0, 500)}`).toBe(400);
        const errorText = body !== null && typeof body === "object" && "error" in body
          ? String((body as { error: unknown }).error)
          : raw;
        expect(errorText).toContain("Research exhausted its token budget");

        expect(viewAfter.research.status).toBe("budget_exhausted");
        expect(viewAfter.research.reason).toBe(terminalView!.research.reason);
        expect(viewAfter.research.tokens).toBe(1_000_000);
        expect(viewAfter.research.usageKnown).toBe(true);
        expect(viewAfter.research.settings.maxTokens).toBe(BUDGET);
        expect(viewAfter.research.pendingStop ?? null).toBeNull();
        expect(viewAfter.research.phase).toBe("design");
        expect(viewAfter.research.currentNodeId).toBe(terminalView!.research.currentNodeId);
        expectSameNodeSet(viewAfter.graph.nodes.map((node) => node.id));
        expect(listAfter).toHaveLength(1);
        expect(listAfter[0]!.research.id).toBe(researchId);
        expect(runsAfter).toHaveLength(2);
        expect(runsAfter.filter((run) => run.automaticWake === true)).toHaveLength(1);
        expect(runsAfter.filter((run) => run.automaticWake !== true)).toHaveLength(1);
        expect(runsAfter.find((run) => run.id === wakeRunId)?.status).toBe("completed");
        expect(countsAfter).toEqual(terminalStubCounts);

        await openProjectSession(page, fixture!);
        const card = page.locator(".idea-run-card.is-budget_exhausted");
        await expect(card).toHaveCount(1, { timeout: DESKTOP_UI_TIMEOUT });
        await card.locator(".idea-run-open").click({ timeout: DESKTOP_UI_TIMEOUT });
        const panel = page.locator("section.idea-panel");
        await expect(panel).toHaveCount(1, { timeout: DESKTOP_UI_TIMEOUT });
        await expect(panel).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });
        await expect(panel).toHaveAttribute("aria-label", /^(Idea Tree research|研究思路树)$/, { timeout: DESKTOP_UI_TIMEOUT });
        await expect(panel.locator('.idea-panel-progress[data-research-status="budget_exhausted"]')).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });
        const reason = panel.locator(".idea-panel-reason");
        await expect(reason).toHaveCount(1, { timeout: DESKTOP_UI_TIMEOUT });
        await expect(reason).toContainText(REASON_TEXT, { timeout: DESKTOP_UI_TIMEOUT });
        await expect(panel.locator("footer.idea-panel-actions button")).toHaveCount(0, { timeout: DESKTOP_UI_TIMEOUT });
        await expect(panel).not.toHaveClass(/\bhas-footer-actions\b/);
        await expect(panel.locator(".idea-panel-confirm")).toHaveCount(0);
        await expect(panel.locator(".idea-panel-pending")).toHaveCount(0);
        await expect.poll(async () => panel.locator(".idea-tree-node-head").count(), {
          timeout: 30_000,
          message: "the restarted panel should draw the preserved candidate nodes",
        }).toBeGreaterThan(0);
        const uiNodeCount = await panel.locator(".idea-tree-node-head").count();
        const screenshotPath = await screenshot(testInfo, page, "03-after-restart.png", "screenshot-03-after-restart");

        await record(testInfo, "restart.json", {
          at: new Date().toISOString(),
          restarted,
          before: {
            health: healthKey(healthBefore),
            research: viewBefore.research,
            runs: runSummary(runsBefore),
            stubCounts: countsBefore,
          },
          after: {
            health: healthKey(healthAfter),
            research: viewAfter.research,
            runs: runSummary(runsAfter),
            stubCounts: countsAfter,
            researchCount: listAfter.length,
          },
          continueRefusal: {
            status: response.status(),
            body,
            errorText,
          },
          ui: {
            panelAriaLabel: await panel.getAttribute("aria-label"),
            reasonText: await reason.innerText(),
            footerButtonCount: await panel.locator("footer.idea-panel-actions button").count(),
            hasFooterActionsClass: ((await panel.getAttribute("class")) ?? "").includes("has-footer-actions"),
            confirmCount: await panel.locator(".idea-panel-confirm").count(),
            pendingCount: await panel.locator(".idea-panel-pending").count(),
            uiNodeCount,
            apiNodeCount: viewAfter.graph.nodes.length,
          },
          screenshotPath,
        }, "restart");
        sequence.push({
          label: "after-restart",
          at: new Date().toISOString(),
          ...snapshotView(viewAfter),
          stubCounts: countsAfter,
          researchCount: listAfter.length,
          runs: runSummary(runsAfter),
        });
        await record(testInfo, "state-sequence.json", {
          at: new Date().toISOString(),
          steps: sequence,
        }, "state-sequence-5");
      });
    } catch (error) {
      flowError = error;
    } finally {
      if (settingsBefore) {
        try {
          const expected = settingsBefore.maxTokens ?? null;
          const restored = await api<IdeaTreeSettingsDetails>(page, SETTINGS_PATH, {
            method: "PUT",
            data: { maxTokens: expected },
            timeout: 15_000,
          });
          const readBack = await api<IdeaTreeSettingsDetails>(page, SETTINGS_PATH, { timeout: 15_000 });
          settingsRestored = (restored.maxTokens ?? null) === expected && (readBack.maxTokens ?? null) === expected;
          if (!settingsRestored) {
            cleanupErrors.push(`settings restore mismatch: expected maxTokens=${String(expected)}, PUT=${String(restored.maxTokens)}, GET=${String(readBack.maxTokens)}`);
          }
        } catch (error) {
          cleanupErrors.push(`settings restore failed: ${describe(error)}`);
        }
      }
      if (fixture) {
        try {
          await cleanupJourney(page, fixture);
        } catch (error) {
          cleanupErrors.push(`journey cleanup failed: ${describe(error)}`);
        }
      }
      if (stub) {
        try {
          await stub.stop();
        } catch (error) {
          cleanupErrors.push(`stub stop failed: ${describe(error)}`);
        }
      }
      try {
        await record(testInfo, "cleanup.json", {
          at: new Date().toISOString(),
          settingsRestored,
          settingsExpectedMaxTokens: settingsBefore?.maxTokens ?? null,
          cleanupErrors,
          flowError: flowError === undefined ? null : describe(flowError),
          wakeRunId: wakeRunId || null,
          researchId: researchId || null,
        }, "cleanup");
      } catch (error) {
        cleanupErrors.push(`cleanup evidence write failed: ${describe(error)}`);
      }
    }

    if (flowError !== undefined) throw flowError;
    if (cleanupErrors.length > 0) throw new Error(`cleanup failed: ${cleanupErrors.join("; ")}`);
  });
});
