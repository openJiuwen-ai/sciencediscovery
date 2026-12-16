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

import type { ChildProcess } from "node:child_process";

import type { ArtifactReviewRun, ReviewerAuditTask } from "@sciencediscovery/schema";
import { expect, type Locator, type Page } from "@playwright/test";

import { requireRealEnv, requireRealStack, test } from "./helpers/e2e.ts";
import {
  api,
  cleanupDesktopFixture,
  createDesktopFixture,
  openDesktopSession,
  seedDesktopOrigin,
  sendMessage,
  startDesktopEntry,
  stopDesktopEntry,
  type DesktopFixture,
} from "./helpers/desktop-evolve.ts";
import { waitForRunTerminal } from "./helpers/journeys.ts";
import { realModelApiVariant, realModelThinking } from "./helpers/real-model-thinking.ts";

/**
 * One Vite entry for the whole file. It is started from the first step that got
 * past the real-environment gates, so a run without a stack or credentials
 * reports BLOCKED instead of failing to start a browser server it never used.
 */
let desktop: ChildProcess | undefined;
let desktopEntry: Promise<ChildProcess> | undefined;

async function ensureDesktopEntry(): Promise<void> {
  desktopEntry ??= startDesktopEntry();
  try {
    desktop = await desktopEntry;
  } catch (error) {
    desktopEntry = undefined;
    throw error;
  }
}

test.afterAll(async () => {
  await stopDesktopEntry(desktop);
  desktop = undefined;
  desktopEntry = undefined;
});

interface SessionArtifact {
  logicalName: string;
}

/** The live model chooses the exact name only after the run starts; read it back instead of pinning one. */
async function markdownArtifact(page: Page, sessionId: string): Promise<SessionArtifact> {
  let artifact: SessionArtifact | undefined;
  await expect.poll(async () => {
    const artifacts = await api<SessionArtifact[]>(page, `/api/sessions/${encodeURIComponent(sessionId)}/artifacts`);
    artifact = artifacts.find((entry) => /\.md$/iu.test(entry.logicalName));
    return artifact?.logicalName;
  }, { message: "the live run should declare a Markdown artifact", timeout: 60_000 }).toBeTruthy();
  return artifact!;
}

function readAuditTasks(page: Page, sessionId: string): Promise<ReviewerAuditTask[]> {
  return api<ReviewerAuditTask[]>(page, `/api/sessions/${encodeURIComponent(sessionId)}/reviewer-audit-tasks`);
}

function readReviews(page: Page, sessionId: string): Promise<ArtifactReviewRun[]> {
  return api<ArtifactReviewRun[]>(page, `/api/sessions/${encodeURIComponent(sessionId)}/artifact-reviews`);
}

/** Expand a verdict card and return it, so its own rows are readable. */
async function expandCard(card: Locator): Promise<Locator> {
  await expect(card).toBeVisible({ timeout: 120_000 });
  if (await card.locator(".review-head").getAttribute("aria-expanded") !== "true") {
    await card.locator(".review-head").click();
  }
  return card;
}

const QUICK_PROMPT = [
  "Write a short Markdown report to `results/reviewer-report.md` and declare it as an artifact.",
  "The report should have a title and three to five sentences arguing why reproducibility matters in computational science.",
  "Declare the exact file results/reviewer-report.md through the normal artifact handoff, then reply briefly that it is ready.",
].join(" ");

/**
 * A real Deep review only has source claims when the report is cited in a form
 * the deterministic planner recognises: a numbered marker in the body and a
 * References entry carrying a stable identifier. The DOI is a well-known paper
 * so a source lookup has a fair chance, while a failed lookup still has to be
 * recorded as inconclusive rather than left blank.
 */
const DEEP_PROMPT = [
  "Write a short Markdown report to `results/doi-report.md` and declare it as an artifact.",
  "The report should be three to five sentences on why reproducible evidence matters in computational science.",
  "Refer to the cited paper as [1] in at least one body sentence.",
  "End with a References section containing exactly this entry:",
  "[1] LeCun Y, Bengio Y, Hinton G. Deep learning. Nature. 2015;521:436-444. doi:10.1038/nature14539",
  "Declare the exact file results/doi-report.md through the normal artifact handoff, then reply briefly.",
].join("\n");

/**
 * E2E-META
 * Purpose: A real model delivers a small report in a new Session whose automatic review is on; the main run completes
 *   without interruption and an independently completed Quick review record and card appear afterwards.
 * Steps:
 *   1. Gate the real stack and live model credentials, enable the Reviewer, create a desktop Session whose automatic
 *      review is on at Quick, and open it.
 *   2. Ask the live model for a short Markdown report declared as an artifact, and wait for the main Run to complete.
 *   3. Wait for the independent automatic audit to finish, then verify the recorded Quick review and its read-only card.
 * Environment: Opt-in isolated real stack at E2E_BASE_URL with a healthy Runner, plus the desktop Vite entry on 4178
 *   proxied to that stack.
 * Type: real
 * LLM: Live OpenAI-compatible generator through E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN. The automatic Quick
 *   review itself makes no model call; the main run is the model cost.
 * WebSearch: none.
 * PaperSources: none.
 * MCP: none; the run uses the platform's workspace and artifact handoff tools.
 * OtherExternal: Local ScienceDiscovery API, Runner sandbox, Artifact store and the desktop entry.
 * Credentials: E2E_API_TOKEN and E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN.
 * CostSideEffects: Billable main-run tokens; a temporary Project/Session/model profile is removed and the global
 *   Reviewer switch is restored in finally.
 */
test("a real run completes while its automatic Quick review lands afterwards", {
  tag: ["@real", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:real", "@tier:l3", "@sandbox:bubblewrap"],
}, async ({ journey, page }, info) => {
  test.setTimeout(900_000);
  journey.scenario({
    goal: "A researcher delivers a short real report and keeps working: the independent Quick audit finishes afterwards "
      + "and its verdict is readable in the conversation.",
    preconditions: [
      "E2E_REAL=1 is set and E2E_LLM_BASE_URL / E2E_LLM_MODEL / E2E_LLM_TOKEN are configured (missing values are BLOCKED)",
      "API and Runner are healthy on the configured stack",
      "The desktop Vite entry can reach that stack",
    ],
  });

  let fixture: DesktopFixture | undefined;
  let originalReviewerEnabled: boolean | undefined;

  try {
    await journey.step(
      "Enable automatic review and open a desktop Session with the real model",
      "The stack and credentials are real, the Reviewer is on, and the new Session reviews at Quick.",
      async () => {
        await requireRealStack(info);
        requireRealEnv(info, "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");
        await ensureDesktopEntry();
        await seedDesktopOrigin(page);

        const settings = await api<{ enabled: boolean }>(page, "/api/reviewer-specialist/settings");
        originalReviewerEnabled = settings.enabled;
        await api(page, "/api/reviewer-specialist/settings", { data: { enabled: true }, method: "PUT" });

        const thinking = realModelThinking();
        fixture = await createDesktopFixture(page, {
          model: { apiVariant: realModelApiVariant(), ...thinking },
          name: `Reviewer quick real ${Date.now()}`,
          session: thinking,
        });
        const sessionSettings = await api<{ automaticReviewEnabled: boolean; level: string }>(
          page,
          `/api/sessions/${encodeURIComponent(fixture.session.id)}/reviewer-specialist/settings`,
          { data: { automaticReviewEnabled: true, level: "quick" }, method: "PUT" },
        );
        expect(sessionSettings).toMatchObject({ automaticReviewEnabled: true, level: "quick" });
        await openDesktopSession(page, fixture);
      },
    );

    await journey.step(
      "Deliver a short report and let the main run finish",
      "The main Run reaches completed with its answer, so the review does not block or interrupt the researcher.",
      async () => {
        const run = await sendMessage(page, fixture!.session.id, QUICK_PROMPT);
        const terminal = await waitForRunTerminal(page, fixture!.session.id, run.id, 420_000);
        expect(terminal.status, terminal.error ?? "the main run should complete rather than be interrupted by its review").toBe("completed");
        // The artifact is what the audit reviews; a run that answered without
        // declaring one cannot schedule it, and that is a product-level failure.
        await markdownArtifact(page, fixture!.session.id);
      },
    );

    await journey.step(
      "Wait for the automatic Quick audit and read its card",
      "The coordinator finishes the independent audit, its Quick review is recorded as completed, and the card names "
        + "the reviewed report at the Quick level.",
      async () => {
        let task: ReviewerAuditTask | undefined;
        await expect.poll(async () => {
          const tasks = await readAuditTasks(page, fixture!.session.id);
          const quick = tasks.filter((entry) => entry.origin === "artifact_registered" && entry.reviewLevel === "quick");
          task = quick.find((entry) => entry.status === "completed") ?? quick.at(-1);
          return task?.status;
        }, { message: "the automatic Quick audit should complete", timeout: 180_000 }).toBe("completed");
        expect(task!.reviewIds?.length ?? 0, "a completed audit should produce a review record").toBeGreaterThan(0);

        // Follow the task's own links instead of pairing by array position:
        // a second Quick task (a re-declared report) makes "newest review"
        // a different record than "first completed task".
        const review = (await readReviews(page, fixture!.session.id))
          .find((entry) => task!.reviewIds?.includes(entry.id));
        expect(review, "the completed audit should expose the review it lists").toBeDefined();
        expect(review!.reviewLevel, "the linked record should be the Quick review the task ran").toBe("quick");
        expect(review!.toolCallId).toBe(task!.toolCallId);

        const card = await expandCard(page.getByTestId("review-card").last());
        const name = review!.artifactLogicalName.split("/").at(-1)!;
        await expect(card.locator(".review-artifact-name").last()).toContainText(name);
        await expect(card.locator(".review-pill").last()).toHaveText(/^(快速|Quick)$/u);
      },
    );
  } finally {
    if (originalReviewerEnabled !== undefined) {
      await api(page, "/api/reviewer-specialist/settings", {
        data: { enabled: originalReviewerEnabled }, method: "PUT",
      }).catch(() => undefined);
    }
    await cleanupDesktopFixture(fixture);
  }
});

/**
 * E2E-META
 * Purpose: A real Deep review of a report that cites a well-known DOI reaches a terminal state, and its source
 *   verification is either a verdict or an explicit not-checked/inconclusive statement rather than a blank.
 * Steps:
 *   1. Gate the real stack and live model credentials, disable automatic review, create a desktop Session and open it.
 *   2. Ask the live model for a short report citing the DOI, wait for the main Run, and confirm the Markdown artifact.
 *   3. Choose Deep in 会话设置 and press 立即审查, then wait for the manual audit to reach a terminal state.
 *   4. Read the review record and its card: every source is assessed, or the claim-support check records an explicit
 *      not-checked reason.
 * Environment: Opt-in isolated real stack at E2E_BASE_URL with a healthy Runner, plus the desktop Vite entry on 4178
 *   proxied to that stack.
 * Type: real
 * LLM: Live OpenAI-compatible generator for the report; the Deep stage may make further model calls through the same
 *   configured endpoint.
 * WebSearch: none requested; the Deep source lookup uses the configured paper source reader.
 * PaperSources: the DOI 10.1038/nature14539 may be looked up for source text; when no usable source is available the
 *   review must record that as inconclusive instead of leaving source verification empty.
 * MCP: none; the run uses the platform's workspace and artifact handoff tools.
 * OtherExternal: Local ScienceDiscovery API, Runner sandbox, Artifact store and the desktop entry.
 * Credentials: E2E_API_TOKEN and E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN.
 * CostSideEffects: Billable generator and Deep-review model tokens, a temporary Project/Session/model profile removed
 *   in finally, and possible paper-source traffic.
 */
test("a real Deep review reaches a terminal state with non-blank source verification", {
  tag: ["@real", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:real", "@tier:l4", "@sandbox:bubblewrap"],
}, async ({ journey, page }, info) => {
  test.setTimeout(1_500_000);
  journey.scenario({
    goal: "A researcher asks for a Deep review of a DOI-citing report; the review finishes and says what it found about "
      + "the cited source, or explicitly says that it could not check it.",
    preconditions: [
      "E2E_REAL=1 is set and E2E_LLM_BASE_URL / E2E_LLM_MODEL / E2E_LLM_TOKEN are configured (missing values are BLOCKED)",
      "API and Runner are healthy on the configured stack",
      "The desktop Vite entry can reach that stack",
    ],
  });

  let fixture: DesktopFixture | undefined;
  let originalReviewerEnabled: boolean | undefined;
  let reportName: string | undefined;

  try {
    await journey.step(
      "Open a desktop Session without automatic review",
      "The stack and credentials are real, the Reviewer is on, and the Session is prepared for a manual Deep review only.",
      async () => {
        await requireRealStack(info);
        requireRealEnv(info, "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");
        await ensureDesktopEntry();
        await seedDesktopOrigin(page);

        const settings = await api<{ enabled: boolean }>(page, "/api/reviewer-specialist/settings");
        originalReviewerEnabled = settings.enabled;
        await api(page, "/api/reviewer-specialist/settings", { data: { enabled: true }, method: "PUT" });

        const thinking = realModelThinking();
        fixture = await createDesktopFixture(page, {
          model: { apiVariant: realModelApiVariant(), ...thinking },
          name: `Reviewer deep real ${Date.now()}`,
          session: thinking,
        });
        await api(page, `/api/sessions/${encodeURIComponent(fixture.session.id)}/reviewer-specialist/settings`, {
          data: { automaticReviewEnabled: false, level: "quick" }, method: "PUT",
        });
        await openDesktopSession(page, fixture);
      },
    );

    await journey.step(
      "Deliver a report that cites the DOI",
      "The main Run completes and declares a Markdown report whose References entry carries the requested DOI.",
      async () => {
        const run = await sendMessage(page, fixture!.session.id, DEEP_PROMPT);
        const terminal = await waitForRunTerminal(page, fixture!.session.id, run.id, 420_000);
        expect(terminal.status, terminal.error ?? "the run that produces the reviewed report should complete").toBe("completed");
        reportName = (await markdownArtifact(page, fixture!.session.id)).logicalName;
      },
    );

    await journey.step(
      "Choose Deep and request the review now",
      "会话设置 persists the Deep level, 立即审查 queues a manual review at that level, and its toast confirms it started.",
      async () => {
        await page.getByRole("button", { name: /会话设置|Session settings/u }).click();
        const menu = page.locator(".session-menu");
        await menu.getByRole("button", { name: /审查档位|Review level/u }).click();
        await page.locator(".session-flyout-row")
          .filter({ has: page.locator(".session-flyout-label", { hasText: /^(深度|Deep)$/u }) })
          .click();
        await expect.poll(async () => (await api<{ level: string }>(
          page,
          `/api/sessions/${encodeURIComponent(fixture!.session.id)}/reviewer-specialist/settings`,
        )).level).toBe("deep");

        // The flyout closes the menu; the action row is one press away again.
        await page.getByRole("button", { name: /会话设置|Session settings/u }).click();
        const run = page.locator(".session-menu").getByRole("button", { name: /立即审查|Review now/u });
        await expect(run).toBeEnabled();
        await run.click();
        await expect(page.locator(".toast.toast-info")).toContainText(/已开始审查|Review started/u);
      },
    );

    await journey.step(
      "Wait for the Deep review and read its source verification",
      "The manual audit reaches a terminal state; the review is Deep and its claim support is either assessed per source "
        + "or explicitly recorded as not checked, and the card shows the same.",
      async () => {
        let task: ReviewerAuditTask | undefined;
        await expect.poll(async () => {
          const tasks = await readAuditTasks(page, fixture!.session.id);
          task = tasks.filter((entry) => entry.origin === "manual" && entry.reviewLevel === "deep").at(-1);
          return task?.status;
        }, { message: "the manual Deep review should reach a terminal state", timeout: 600_000 })
          .toMatch(/^(completed|failed|cancelled)$/u);

        const reviews = await readReviews(page, fixture!.session.id);
        const review = reviews.filter((entry) => entry.reviewLevel === "deep"
          && entry.artifactLogicalName === reportName).at(-1);
        expect(review, "the terminal Deep audit should expose its review record").toBeDefined();
        expect(review!.status, "a blank source verification is not an acceptable terminal outcome").toBe("completed");
        expect(review!.smartStatus).toMatch(/^(completed|inconclusive)$/u);

        // "Not blank" means one of the two record shapes the product uses:
        // every claimed source was assessed with a rationale, or the Deep stage
        // said why the claim-support check still counts as not performed.
        const assessments = review!.sourceAssessments ?? [];
        const assessed = assessments.length > 0
          && assessments.every((entry) => /^(SUPPORTED|PARTIALLY_SUPPORTED|CONTRADICTED|INCONCLUSIVE)$/u
            .test(entry.assessment.assessment) && entry.assessment.rationale.trim().length > 0);
        const claimGap = review!.notChecked?.find((gap) => gap.check === "claim_support");
        const declaredGap = claimGap !== undefined && claimGap.reason.trim().length > 0;
        expect(assessed || declaredGap,
          "Deep review must assess its sources or explicitly record why claim support was not checked").toBe(true);

        const card = await expandCard(page.getByTestId("review-card").last());
        const section = card.locator(".review-artifact").filter({ hasText: reportName!.split("/").at(-1)! }).last();
        await expect(section).toBeVisible();
        await expect(section.locator(".review-pill").first()).toHaveText(/^(深度|Deep)$/u);
        const sourceRow = section.locator(".review-item")
          .filter({ hasText: /来源|Source|主张与来源的对应|Claim support/u }).first();
        await expect(sourceRow).toBeVisible();
        await expect(sourceRow.locator(".review-item-body")).not.toHaveText("");
      },
    );
  } finally {
    if (originalReviewerEnabled !== undefined) {
      await api(page, "/api/reviewer-specialist/settings", {
        data: { enabled: originalReviewerEnabled }, method: "PUT",
      }).catch(() => undefined);
    }
    await cleanupDesktopFixture(fixture);
  }
});
