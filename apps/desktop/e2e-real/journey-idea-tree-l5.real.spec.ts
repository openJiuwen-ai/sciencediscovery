// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { expect } from "@playwright/test";
import type { IdeaResearchSummary, IdeaResearchView } from "@sciencediscovery/schema";
import { openProjectSession, requireRealEnv, requireRealStack, sendUserMessage, test } from "./benchmark-support.ts";
import { DESKTOP_UI_TIMEOUT, desktopSendButton, desktopUi } from "./support.js";
import { apiBaseUrl, authorizationHeader } from "../../../test/e2e-auth.ts";
import { cleanupJourney, createProjectAndSession, type JourneyRun } from "../../../test/helpers/journeys.ts";
import { RunPollRecovery } from "../../../test/helpers/run-poll-recovery.ts";
import { getIdeaResearchView } from "../../../test/helpers/idea-research-api.ts";
import { realModelApiVariant, realModelThinking } from "../../../test/helpers/real-model-thinking.ts";

const cases = [
  { id: "iteration", title: "Multi-round water treatment research", template: "water-treatment-materials/v1", prompt: "Explore low-cost iron and manganese catalysts for near-neutral water treatment. Consider activity, recovery and leaching. Do not retrieve literature; distinguish hypotheses from evidence.", pause: false },
  { id: "recovery", title: "Resume a materials research", template: "scientific-hypothesis-general/v1", prompt: "Investigate how repeated wetting affects the durability of biodegradable packaging. Consider measurable controls, uncertainty and practical feasibility. Do not retrieve literature.", pause: true },
] as const;

// The engine settles a research in one of these states. Only `completed` grows
// a scored candidate, so every wait below stops on any of them and then names
// the persisted reason: a run that failed a model call must not be reported as
// a value mismatch after burning its whole poll budget.
const terminalStatuses = ["completed", "interrupted", "paused", "ended", "budget_exhausted"];

// Standard exploration allows three rounds. Keep the original per-stage budgets
// under the case timeout and surface failures at the stage that stopped.
const startAttempts = 3;
const createBudget = 600_000;
const runningBudget = 120_000;
const pausedBudget = 480_000;
const resumedBudget = 300_000;
const terminalBudget = 4_200_000;

// A run reports one of these when it can no longer produce a research on its
// own. `blocked` is deliberately absent: it is a wait for a person, and
// `runs/index.ts` resumes the same run once the card is decided, so treating it
// as terminal would fail a run that was about to continue.
const settledRunStatuses = ["cancelled", "completed", "failed", "interrupted"];

// `configuration_requests_v2` states that still wait for a person.
const pendingConfigurationStates = ["collecting_input", "awaiting_confirmation", "needs_fix", "validating", "applying", "failed"];

for (const scenario of cases) {
  /**
   * E2E-META
   * Purpose: Verify real-model multi-round Idea Tree results and recovery through a user session.
   * Steps:
   *   1. Configure standard exploration on the Session, create it and start research from the composer.
   *   2. For the recovery case, pause an in-progress research and continue it manually.
   *   3. Inspect completed candidates, independent assessments and propagated root insight; reload and retrieve persisted results.
   * Environment: Desktop Chromium with an isolated API, Runner and evolve services on Linux.
   * Type: real
   * LLM: Live OpenAI-compatible provider configured by E2E_LLM_BASE_URL and E2E_LLM_MODEL.
   * WebSearch: none requested
   * PaperSources: none requested
   * MCP: none requested
   * OtherExternal: configured live LLM endpoint.
   * Credentials: E2E_API_TOKEN, E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN.
   * CostSideEffects: Billable model calls for a three-round standard research; the override is session-scoped and the temporary project and model are deleted.
   */
  test(`L5 Idea Tree: ${scenario.title}`, { tag: ["@real", "@isolation:session", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:real", "@tier:l5", "@sandbox:bubblewrap"] }, async ({ page, journey }, info) => {
    test.setTimeout(7_200_000);
    journey.scenario({ goal: scenario.title, preconditions: ["Isolated stack with evolve", "Real model credentials", "Standard exploration: up to three rounds"] });
    const real = requireRealEnv(info, "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");
    await requireRealStack(info);
    const headers = authorizationHeader();
    let fixture: Awaited<ReturnType<typeof createProjectAndSession>> | undefined;
    const startedSessions: Array<Awaited<ReturnType<typeof createProjectAndSession>>> = [];
    let researchId = "";
    const base = () => apiBaseUrl();
    const researchUrl = () => `${base()}/api/sessions/${fixture!.session.id}/idea-tree/research`;
    // Every read in this case goes through this helper, which retries three
    // transient failures before giving up: the waits below cover 20-30 minutes
    // of a paid run, so one 502 from a restarting evolve or API must not end it.
    // Writes (create, pause, continue) are never replayed.
    const recovery = new RunPollRecovery();
    const readJson = async (url: string) => {
      for (;;) {
        try {
          const response = await page.request.get(url, { headers, timeout: 15_000, maxRetries: 2 });
          if (!response.ok()) throw new Error(`GET ${url} -> ${response.status()}: ${(await response.text()).slice(0, 200)}`);
          recovery.succeeded();
          return await response.json();
        } catch (error) {
          // `failed` rethrows anything that is not a recognised transient
          // failure, and rethrows once the three-failure budget is spent.
          const failures = recovery.failed(error);
          console.warn(`[l5-read] transient failure ${failures}/3 for ${url}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    };
    const read = async () => ((await readJson(researchUrl())) as { items: IdeaResearchSummary[] }).items;
    const summaryById = async () => (await read()).find((item) => item.research.id === researchId);
    const readView = async (identifier: string): Promise<IdeaResearchView> => {
      for (;;) {
        try {
          const view = await getIdeaResearchView(page.request, fixture!.session.id, identifier, {
            headers, timeout: 15_000, maxRetries: 2,
          });
          recovery.succeeded();
          return view;
        } catch (error) {
          const failures = recovery.failed(error);
          console.warn(`[l5-get] transient failure ${failures}/3: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    };
    const status = async () => (await summaryById())?.research.status ?? "";
    const readRuns = async () => (await readJson(`${base()}/api/sessions/${fixture!.session.id}/runs`)) as JourneyRun[];
    // A run waits for a person in two shapes: `permissions/index.ts` reports
    // "Waiting for permission decision" and `runs/index.ts` reports "Waiting for
    // configuration decision", both with run status `blocked`. Reading both
    // lists turns that into a named card instead of a bare status.
    const pendingCards = async () => {
      const permissions = (await readJson(`${base()}/api/permission-requests?sessionId=${fixture!.session.id}`)) as Array<{ state: string; summary?: string }>;
      const configurations = ((await readJson(`${base()}/api/sessions/${fixture!.session.id}/configuration-requests`)).items ?? []) as Array<{ capabilityId?: string; state?: string }>;
      const open = permissions.filter((item) => item.state === "pending");
      const waitingConfigurations = configurations.filter((item) => pendingConfigurationStates.includes(item.state ?? ""));
      return [
        open.length ? `permission requests: ${open.map((item) => item.summary ?? "pending").join(" | ")}` : "",
        waitingConfigurations.length ? `configuration requests: ${waitingConfigurations.map((item) => `${item.capabilityId ?? "?"}:${item.state ?? "?"}`).join(", ")}` : "",
      ].filter(Boolean).join("; ");
    };
    const panel = page.getByRole("region", { name: /^(Idea Tree research|研究思路树)$/ });
    const openResearch = async () => {
      await page.locator(".idea-run-card").click({ timeout: DESKTOP_UI_TIMEOUT });
      await expect(panel).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });
    };
    const controlResearch = async (operation: "pause" | "continue", buttonName: RegExp) => {
      const path = new URL(researchUrl()).pathname;
      const [response] = await Promise.all([
        page.waitForResponse(candidate => {
          const request = candidate.request();
          if (request.method() !== "POST" || new URL(request.url()).pathname !== path) return false;
          const command = request.postDataJSON();
          return command?.operation === operation && command?.researchId === researchId;
        }, { timeout: DESKTOP_UI_TIMEOUT }),
        panel.getByRole("button", { name: buttonName }).click({ timeout: DESKTOP_UI_TIMEOUT }),
      ]);
      if (!response.ok()) {
        throw new Error(`Could not ${operation} research ${researchId}: HTTP ${response.status()} ${(await response.text()).slice(0, 300)}`);
      }
      const view: IdeaResearchView = await response.json();
      expect(view.research.id).toBe(researchId);
    };
    try {
      await journey.step("Start research", "A research record appears for the chosen objective", async () => {
        // Each creation attempt owns a fresh Session so its Run and research
        // cannot interfere with a later attempt. Only creation is retried here.
        let lastError: unknown;
        for (let attempt = 1; attempt <= startAttempts; attempt += 1) {
          // A three-round standard research prepares inputs with governed tools, and
          // the default approval mode parks the run as `blocked` on the first one
          // with nobody to answer the card — measured: two runs sat blocked for
          // ~10 min without ever creating a research. Approval surfaces have their
          // own journeys (`journey-governed-download-approval`,
          // `journey-sandbox-network-consent`); this case exists to check research
          // results, so the Session allows the tools it needs.
          fixture = await createProjectAndSession(page, {
            approvalMode: "always_allow",
            model: {
              apiToken: real.E2E_LLM_TOKEN,
              baseUrl: real.E2E_LLM_BASE_URL,
              model: real.E2E_LLM_MODEL,
              name: `L5 Idea Tree ${scenario.id} ${Date.now()}`,
              apiVariant: realModelApiVariant(),
              ...realModelThinking(),
            },
            projectName: `L5 Idea Tree ${scenario.id} ${Date.now()}`,
            sessionTitle: `${scenario.title} ${Date.now()}`,
          });
          startedSessions.push(fixture);
          // Session scope, not the deployment: the override dies with this Session,
          // so no restore step can be skipped by a killed worker and a shared stack
          // keeps its own Idea Tree settings.
          const override = await page.request.patch(`${base()}/api/sessions/${fixture.session.id}`, { headers, data: { ideaTreeOverride: { templateId: scenario.template, explorationIntensity: "standard" } } });
          expect(override.ok()).toBe(true);
          const existingIds = new Set((await read()).map((item) => item.research.id));
          await openProjectSession(page, fixture);
          const prompt = `/idea-tree ${scenario.prompt}`;
          await desktopUi("confirm Idea Tree parameters and seed the research draft", async () => {
            const timeout = DESKTOP_UI_TIMEOUT;
            const composer = page.locator("#composer-textarea");
            await composer.fill(prompt, { timeout });
            await desktopSendButton(page).click({ timeout });
            const parameters = page.getByRole("dialog", { name: /^(Idea Tree parameters|研究思路树参数)$/ });
            await parameters.getByRole("button", { name: /^(Confirm|确定)$/, exact: true }).click({ timeout });
            await expect(parameters).toBeHidden({ timeout });
            await expect(page.locator(".composer-command-text")).toHaveText("/idea-tree", { timeout });
            await expect(composer).toHaveValue(scenario.prompt, { timeout });
          });
          const submitted = await sendUserMessage(page, fixture.session.id, prompt, { seeded: true });
          try {
            await expect.poll(async () => {
              // Observe the Run before reading the research. A Run can settle
              // between the two reads, after its tool has already saved the research.
              const run = (await readRuns()).find(candidate => candidate.id === submitted.id);
              const created = (await read()).filter(item => !existingIds.has(item.research.id));
              if (created.length > 1) throw new Error(`Run ${submitted.id} created ${created.length} researches`);
              if (created.length === 1) {
                researchId = created[0]!.research.id;
                return "created";
              }
              if (!run) return "waiting";
              if (run.status === "blocked") {
                // No card yet means the engine is still preparing; a card means a
                // person has to act, and nobody will in a journey.
                const cards = await pendingCards().catch((error) => `cards unavailable: ${error instanceof Error ? error.message : String(error)}`);
                if (cards && !cards.startsWith("cards unavailable")) throw new Error(`the /idea-tree run is blocked on ${cards} and cannot continue until it is answered`);
                return "waiting";
              }
              if (settledRunStatuses.includes(run.status)) {
                const cards = await pendingCards().catch((error) => `cards unavailable: ${error instanceof Error ? error.message : String(error)}`);
                throw new Error(`the /idea-tree run settled as "${run.status}"${run.error ? `: ${run.error}` : ""} without creating a research (${cards || "no pending card"})`);
              }
              return "waiting";
            }, { timeout: createBudget, message: "the /idea-tree command should create one research before its run settles" }).toBe("created");
            if (attempt > 1) console.warn(`[l5-start] created on attempt ${attempt}/${startAttempts}`);
            return;
          } catch (error) {
            lastError = error;
            if (attempt === startAttempts) break;
            console.warn(`[l5-start] attempt ${attempt}/${startAttempts} did not create a research: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        throw lastError instanceof Error ? lastError : new Error(String(lastError));
      });
      if (scenario.pause) {
        await journey.step("Pause and resume", "Research reaches paused state and can continue without losing its identity", async () => {
          await expect.poll(status, { timeout: runningBudget, message: "the research should be running before it is paused" }).toBe("running");
          await openResearch();
          await controlResearch("pause", /^(Pause|暂停)$/);
          await expect.poll(status, { timeout: pausedBudget, message: "the pause operation should settle the research as paused" }).toBe("paused");
          await controlResearch("continue", /^(Continue|继续)$/);
          await expect.poll(status, { timeout: resumedBudget, message: "the same research should run or complete after continuing" }).toMatch(/^(running|completed)$/);
        });
      }
      await journey.step("Inspect completed research", "Multiple rounds complete with scored candidates, assessments and root insight", async () => {
        await expect.poll(async () => {
          const current = await status();
          return terminalStatuses.includes(current) ? current : "waiting";
        }, { timeout: terminalBudget, message: "the research should settle in a terminal status" }).toMatch(/^(completed|interrupted|paused|ended|budget_exhausted)$/);
        const stored = await readView(researchId);
        const { research, graph } = stored;
        expect(research.status, `research settled as "${research.status}"${research.reason ? `: ${research.reason}` : ""}`).toBe("completed");
        expect(research.settings).toMatchObject({ templateId: scenario.template, explorationIntensity: "standard" });
        expect(research.round).toBeGreaterThanOrEqual(2);
        const candidates = graph.nodes.filter((node) => node.kind === "candidate" && node.status === "done");
        expect(candidates.length).toBeGreaterThan(0);
        const assessors = scenario.id === "iteration" ? ["activity", "stability", "sustainability"] : ["scientificValidity", "evidenceReadiness", "feasibility"];
        for (const candidate of candidates) {
          expect(typeof candidate.score).toBe("number");
          expect(candidate.insight?.trim()).toBeTruthy();
          for (const role of assessors) expect(typeof candidate.stages?.[role]?.score, `candidate ${candidate.id} should carry the ${role} assessment`).toBe("number");
        }
        expect(graph.nodes.find((node) => node.id === "ROOT")?.insight?.trim()).toBeTruthy();
      });
      await journey.step("Reopen results", "The completed research and root insight remain available after reload", async () => {
        await openProjectSession(page, fixture!);
        await openResearch();
        const listed = await summaryById();
        expect(listed?.research).toMatchObject({ id: researchId, status: "completed" });
        const saved = await readView(researchId);
        expect(saved.graph.nodes.find((node) => node.id === "ROOT")?.insight?.trim()).toBeTruthy();
      });
    } finally {
      for (const started of startedSessions) {
        // A failed cleanup leaves a Project, its Session and a research on the shared
        // stack. It must not fail a case that otherwise passed, but it must not be
        // invisible either: the delete is the only thing that removes them.
        await cleanupJourney(page, started).catch((error) => console.warn(`[l5-cleanup] could not remove ${started.project.name}: ${error instanceof Error ? error.message : String(error)}`));
      }
    }
  });
}
