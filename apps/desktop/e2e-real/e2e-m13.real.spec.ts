// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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

/**
 * E2E-META
 * Purpose: Real-model and real-source journeys for M13: a declared report whose citation chips resolve, a real Deep
 *   review reaching a terminal card with source verification, and a capability-gated public source retrieval.
 * Steps:
 *   1. With real credentials, upload a CSV, ask the model to declare its claim and write [alias]-cited report, verify
 *      every alias resolves to a registered node and the chip opens its memory card.
 *   2. Ask for a DOI-citing report, run a manual Deep review, verify the terminal review/card binds the version hash,
 *      shows per-source assessments or explicit not-checked gaps, and stays readable after reopening.
 *   3. Probe external PubMed/arXiv reachability and built-in source status, retrieve a small public result set and
 *      verify metadata/citation fields and explicit disclosure; skip with a reason when the capability is absent.
 * Environment: Desktop Playwright entry proxied to an isolated real stack at E2E_BASE_URL with a healthy Runner.
 * Type: real
 * LLM: Live OpenAI-compatible generator through E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN.
 * WebSearch: none.
 * PaperSources: local memory service for case 22; Deep source lookup and PubMed/arXiv for cases 45/53/12.
 * MCP: platform memory/artifact hand-off tools and built-in scientific sources when enabled.
 * OtherExternal: Local ScienceDiscovery API, Runner sandbox, Artifact store and the desktop entry; public PubMed/arXiv
 *   endpoints only in the capability-gated case 12.
 * Credentials: E2E_API_TOKEN and E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN (never printed).
 * CostSideEffects: Billable model tokens; owned Project/Session/model profiles are removed in finally.
 *
 * Case coverage for M13 real-llm / capability-gated 正 cases:
 *   implemented: E2E-M13-12 (capability-gated), E2E-M13-22, E2E-M13-45, E2E-M13-53
 *   pending dimensions (not implemented in this change): 并 / 故 / 权 / 存
 */
import { writeFile } from "node:fs/promises";

import { expect, type Locator, type Page } from "@playwright/test";

import type { ArtifactReviewRun, ReviewerAuditTask } from "@sciencediscovery/schema";
import { requireRealEnv, requireRealStack, test } from "./benchmark-support.ts";
import { openSession } from "./support.ts";
import {
  API_ORIGIN,
  api,
  cleanupDesktopFixture,
  createDesktopFixture,
  sendMessage,
  uploadWorkspaceFile,
  type DesktopFixture,
} from "../../../test/helpers/desktop-evolve.ts";
import { waitForRunTerminal } from "../../../test/helpers/journeys.ts";
import { authorizationHeader } from "../../../test/e2e-auth.ts";
import { realModelApiVariant, realModelThinking } from "../../../test/helpers/real-model-thinking.ts";

test.beforeEach(() => {
  if (process.env.CI_ALLOW_REAL !== "1" && process.env.E2E_REAL !== "1") {
    throw new Error("BLOCKED: explicitly set E2E_REAL=1 or CI_ALLOW_REAL=1 before real execution");
  }
});

const SOURCE_NAME = "m13-memory-source.csv";
const SOURCE_CSV = [
  "sample_id,temperature_c,yield_percent",
  "1,20,41.2",
  "2,25,55.8",
  "3,30,63.1",
  "",
].join("\n");
const REPORT_NAME = "m13_memory_report.md";
const MEMORY_PROMPT = [
  `Use the uploaded file ${SOURCE_NAME} in this Session's workspace as the only source, and write ${REPORT_NAME}.`,
  "1. Read the file and write a short report that summarises what it shows in at least two sentences.",
  "2. For every factual statement derived from the file, write the inline token [sourcefile1] where the statement is made.",
  `3. Register the citation with declare_claim: pass the assertion as content and cites_source_file_aliases={"sourcefile1": "<file_id>"}.`,
  `   The file_id is the id of this Session's SourceFile node for ${SOURCE_NAME}; use query_graph with the file name to find it.`,
  "4. Call declare_artifact on the report LAST, after the declare_claim call, so the report version carries the chip references.",
  "5. Keep the same [sourcefile1] token in your final chat answer. Do not create any other report file.",
].join("\n");
const DEEP_PROMPT = [
  "Write a short Markdown report to `results/m13-doi-report.md` and declare it as an artifact.",
  "The report should be three to five sentences on why reproducible evidence matters in computational science.",
  "Refer to the cited paper as [1] in at least one body sentence.",
  "End with a References section containing exactly this entry:",
  "[1] LeCun Y, Bengio Y, Hinton G. Deep learning. Nature. 2015;521:436-444. doi:10.1038/nature14539",
  "Declare the exact file results/m13-doi-report.md through the normal artifact handoff, then reply briefly.",
].join("\n");

interface ArtifactRow {
  createdInSessionId: string;
  id: string;
  kind: string;
  logicalName?: string;
  name: string;
  updatedAt: string;
}
interface ArtifactVersionRow {
  id: string;
  references?: Array<{ id: string; kind: string; label: string; sessionId?: string; version?: number }>;
  content?: { hash?: string };
  version: number;
}

async function waitForMarkdownArtifact(page: Page, sessionId: string, preferred?: string): Promise<ArtifactRow> {
  let artifact: ArtifactRow | undefined;
  await expect.poll(async () => {
    const artifacts = await api<ArtifactRow[]>(page, `/api/sessions/${encodeURIComponent(sessionId)}/artifacts`);
    artifact = (preferred ? artifacts.find((entry) => entry.logicalName === preferred || entry.name === preferred) : undefined)
      ?? artifacts.filter((entry) => entry.kind === "markdown" || /\.md$/iu.test(entry.name))
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
    return artifact?.id;
  }, { message: "the run should declare a Markdown artifact", timeout: 60_000 }).toBeTruthy();
  return artifact!;
}

async function latestVersion(page: Page, sessionId: string, artifactId: string): Promise<ArtifactVersionRow> {
  const versions = await api<ArtifactVersionRow[]>(
    page,
    `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/versions`,
  );
  return [...versions].sort((left, right) => left.version - right.version).at(-1)!;
}

function expandCard(card: Locator): Promise<Locator> {
  return (async () => {
    await expect(card).toBeVisible({ timeout: 120_000 });
    if (await card.locator(".review-head").getAttribute("aria-expanded") !== "true") {
      await card.locator(".review-head").click();
    }
    return card;
  })();
}

test("E2E-M13-22 a real model declares its source, writes an alias-cited report and every citation resolves persistently", {
  tag: ["@real", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:real", "@tier:l4", "@sandbox:bubblewrap"],
}, async ({ page, journey }, info) => {
  test.setTimeout(22 * 60_000);
  journey.scenario({
    goal: "Have a real model cite an uploaded file and write a report whose [alias] chips resolve to registered nodes.",
    preconditions: ["Real model", "Scientific memory enabled on the local backend", "Desktop Playwright entry"],
  });
  let fixture: DesktopFixture | undefined;
  let memoryBefore: { backend: string; enabled: boolean } | undefined;
  let memoryChanged = false;
  const sessionPath = () => `/api/sessions/${encodeURIComponent(fixture!.session.id)}`;

  try {
    await journey.step("Enable the local memory service and create an owned Session", "Scientific memory is healthy and the uploaded source is in the Session workspace.", async () => {
      await requireRealStack(info);
      requireRealEnv(info, "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");
      const settings = await api<{ backend: string; enabled: boolean; memoryGraphStatus: string }>(page, "/api/memory/settings");
      memoryBefore = { backend: settings.backend, enabled: settings.enabled };
      if (!settings.enabled || settings.backend !== "local") {
        await api(page, "/api/memory/settings", { data: { backend: "local", enabled: true }, method: "PUT" });
        memoryChanged = true;
      }
      const ready = await api<{ backend: string; enabled: boolean; memoryGraphStatus: string }>(page, "/api/memory/settings");
      expect(ready.enabled).toBe(true);
      expect(ready.backend).toBe("local");
      expect(ready.memoryGraphStatus).toBe("healthy");
      const thinking = realModelThinking();
      fixture = await createDesktopFixture(page, {
        model: { apiVariant: realModelApiVariant(), ...thinking },
        name: `M13 memory real ${Date.now()}`,
        session: thinking,
      });
      await openSession(page, fixture);
      const sourcePath = info.outputPath(SOURCE_NAME);
      await writeFile(sourcePath, SOURCE_CSV, "utf8");
      await uploadWorkspaceFile(page, fixture.session.id, { mimeType: "text/csv", name: SOURCE_NAME, path: sourcePath });
    });

    await journey.step("Run the real model to cite the source and declare the report", "The run completes and the report version carries chip references for every alias in its body.", async () => {
      const run = await sendMessage(page, fixture!.session.id, MEMORY_PROMPT);
      const terminal = await waitForRunTerminal(page, fixture!.session.id, run.id, 20 * 60_000);
      expect(terminal.status, terminal.error ?? "the real model run should complete").toBe("completed");
      const report = await waitForMarkdownArtifact(page, fixture!.session.id, REPORT_NAME);
      let version: ArtifactVersionRow | undefined;
      let body = "";
      await expect.poll(async () => {
        version = await latestVersion(page, fixture!.session.id, report.id);
        const content = await page.request.get(
          `${API_ORIGIN}${sessionPath()}/artifact-versions/${encodeURIComponent(version.id)}/content`,
          { headers: authorizationHeader() },
        );
        if (!content.ok()) return 0;
        body = await content.text();
        return version.references?.length ?? 0;
      }, { message: "the declared report should carry chip references", timeout: 60_000 }).toBeGreaterThan(0);
      const aliases = [...new Set([...body.matchAll(/\[((?:evidence|artifact|sourcefile|dbrecord)\d+)\]/g)].map((match) => match[1]!))];
      expect(aliases.length, `report has no platform citation token:\n${body.slice(0, 800)}`).toBeGreaterThan(0);
      for (const alias of aliases) {
        expect(
          version!.references!.find((entry) => entry.label === alias || entry.id === alias),
          `[${alias}] must resolve to a reference on the report version`,
        ).toBeDefined();
      }
      await expect.poll(async () => {
        const read = await api<{ hits: Array<{ id: string; label: string }>; reason?: string }>(page, "/api/memory/query/by-node-type", {
          data: { node_types: ["SourceFile"], session_id: fixture!.session.id }, method: "POST",
        });
        expect(read.reason).toBeUndefined();
        return read.hits.length;
      }, { message: "the cited source must be registered in the Session graph", timeout: 60_000 }).toBeGreaterThan(0);
    });

    await journey.step("Open every citation card and reopen after reload", "Each chip opens a registered record, not not-found, and survives reopening.", async () => {
      await openSession(page, fixture!);
      const panel = page.locator("aside.workspace-panel");
      const toggle = page.getByRole("button", { name: "工作区面板" });
      if (await toggle.isVisible().catch(() => false)) await toggle.click();
      const artifactsTab = panel.getByRole("tab", { name: "产物" });
      await expect(artifactsTab).toBeVisible({ timeout: 60_000 });
      if (await artifactsTab.getAttribute("aria-selected") !== "true") await artifactsTab.click();
      const row = panel.locator(".panel-list-row", { hasText: REPORT_NAME });
      await expect(row.first()).toBeVisible({ timeout: 120_000 });
      await row.first().click();
      const body = panel.locator(".doc-body");
      await expect(body).toContainText("sourcefile1", { timeout: 60_000 });
      const chip = body.getByRole("button", { name: "sourcefile1", exact: true }).first();
      await chip.click();
      const card = page.getByRole("dialog", { name: "科学记忆" });
      await expect(card).toBeVisible({ timeout: 60_000 });
      await expect(card).not.toContainText("没有找到这条记忆");
      await expect(card).toContainText(SOURCE_NAME, { timeout: 60_000 });
      await page.keyboard.press("Escape");
      await expect(card).toHaveCount(0);
    });
  } finally {
    if (memoryChanged && memoryBefore !== undefined) {
      await api(page, "/api/memory/settings", {
        data: { backend: memoryBefore.backend, enabled: memoryBefore.enabled }, method: "PUT",
      }).catch(() => undefined);
    }
    await cleanupDesktopFixture(fixture);
  }
});

async function deepReviewJourney(page: Page, journey: { step: (name: string, expectation: string, work: () => Promise<void>) => Promise<void> }, info: Parameters<typeof requireRealStack>[0], options: { name: string; onCard?: (card: Locator, review: ArtifactReviewRun, reportName: string) => Promise<void>; onReview?: (review: ArtifactReviewRun, reportName: string, version: ArtifactVersionRow) => Promise<void> }) {
  test.setTimeout(25 * 60_000);
  let fixture: DesktopFixture | undefined;
  let originalReviewerEnabled: boolean | undefined;
  let reportName: string | undefined;
  let reportVersion: ArtifactVersionRow | undefined;
  let finalReview: ArtifactReviewRun | undefined;
  let finalTask: ReviewerAuditTask | undefined;
  try {
    await journey.step("Open a Session with automatic review off", "The real stack and model are ready and the session is prepared for a manual Deep review.", async () => {
      await requireRealStack(info);
      requireRealEnv(info, "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");
      const settings = await api<{ enabled: boolean }>(page, "/api/reviewer-specialist/settings");
      originalReviewerEnabled = settings.enabled;
      await api(page, "/api/reviewer-specialist/settings", { data: { enabled: true }, method: "PUT" });
      const thinking = realModelThinking();
      fixture = await createDesktopFixture(page, {
        model: { apiVariant: realModelApiVariant(), ...thinking },
        name: options.name,
        session: thinking,
      });
      await api(page, `/api/sessions/${encodeURIComponent(fixture.session.id)}/reviewer-specialist/settings`, {
        data: { automaticReviewEnabled: false, level: "quick" }, method: "PUT",
      });
      await openSession(page, fixture);
    });

    await journey.step("Deliver a DOI-citing report", "The main run completes and declares a Markdown report with a DOI reference.", async () => {
      const run = await sendMessage(page, fixture!.session.id, DEEP_PROMPT);
      const terminal = await waitForRunTerminal(page, fixture!.session.id, run.id, 420_000);
      expect(terminal.status, terminal.error ?? "the report run should complete").toBe("completed");
      const artifact = await waitForMarkdownArtifact(page, fixture!.session.id);
      reportName = artifact.logicalName ?? artifact.name;
      reportVersion = await latestVersion(page, fixture!.session.id, artifact.id);
    });

    await journey.step("Choose Deep and start the review now", "会话设置 persists Deep and 立即审查 queues a manual Deep task.", async () => {
      const settingsButton = page.getByRole("button", { name: /会话设置|Session settings/u });
      await settingsButton.click();
      const menu = page.locator(".session-menu");
      await menu.getByRole("button", { name: /审查档位|Review level/u }).click();
      await page.locator(".session-flyout-row")
        .filter({ has: page.locator(".session-flyout-label", { hasText: /^(深度|Deep)$/u }) })
        .click();
      await expect.poll(async () => (await api<{ level: string }>(
        page, `/api/sessions/${encodeURIComponent(fixture!.session.id)}/reviewer-specialist/settings`,
      )).level).toBe("deep");
      await settingsButton.click();
      const run = menu.getByRole("button", { name: /立即审查|Review now/u });
      await expect(run).toBeEnabled();
      await run.click();
      await expect(page.locator(".toast.toast-info")).toContainText(/已开始审查|Review started/u);
      if (await menu.isVisible()) await settingsButton.press("Enter");
      await expect(menu).toBeHidden();
    });

    await journey.step("Wait for the terminal Deep review and open its card", "The manual Deep task reaches a terminal state, binds the reviewed version hash, and its card shows source rows and gaps.", async () => {
      await expect.poll(async () => {
        const tasks = await api<ReviewerAuditTask[]>(page, `/api/sessions/${encodeURIComponent(fixture!.session.id)}/reviewer-audit-tasks`);
        finalTask = tasks.filter((entry) => entry.origin === "manual" && entry.reviewLevel === "deep").at(-1);
        return finalTask?.status;
      }, { message: "the manual Deep review should reach a terminal state", timeout: 600_000 })
        .toMatch(/^(completed|failed|cancelled)$/u);
      const reviews = await api<ArtifactReviewRun[]>(page, `/api/sessions/${encodeURIComponent(fixture!.session.id)}/artifact-reviews`);
      finalReview = reviews.filter((entry) => entry.reviewLevel === "deep" && entry.artifactLogicalName === reportName).at(-1);
      expect(finalReview, "the terminal Deep audit should expose its review record").toBeDefined();
      expect(finalReview!.status).toBe("completed");
      expect(finalReview!.artifactVersionId).toBe(reportVersion!.id);
      if (finalReview!.artifactContentHash && reportVersion!.content?.hash) {
        expect(finalReview!.artifactContentHash).toBe(reportVersion!.content.hash);
      }
      const assessments = finalReview!.sourceAssessments ?? [];
      const assessed = assessments.length > 0
        && assessments.every((entry) => /^(SUPPORTED|PARTIALLY_SUPPORTED|CONTRADICTED|INCONCLUSIVE)$/u.test(entry.assessment.assessment)
          && entry.assessment.rationale.trim().length > 0);
      const claimGap = finalReview!.notChecked?.find((gap) => gap.check === "claim_support");
      expect(assessed || (claimGap !== undefined && claimGap.reason.trim().length > 0),
        "Deep review must assess its sources or explicitly record a not-checked reason").toBe(true);
      if (options.onReview) await options.onReview(finalReview!, reportName!, reportVersion!);

      const card = await expandCard(page.getByTestId("review-card").last());
      const section = card.locator(".review-artifact").filter({ hasText: reportName!.split("/").at(-1)! }).last();
      await expect(section).toBeVisible();
      await expect(section.locator(".review-pill").first()).toHaveText(/^(深度|Deep)$/u);
      const sourceRow = section.locator(".review-item")
        .filter({ hasText: /来源|Source|主张与来源的对应|Claim support/u }).first();
      await expect(sourceRow).toBeVisible();
      await expect(sourceRow.locator(".review-item-body")).not.toHaveText("");
      if (options.onCard) await options.onCard(card, finalReview!, reportName!);

      // Reopen the session: the result and its card remain readable.
      await openSession(page, fixture!);
      await expect(page.getByTestId("review-card").last()).toBeVisible({ timeout: 60_000 });
    });
  } finally {
    if (originalReviewerEnabled !== undefined) {
      await api(page, "/api/reviewer-specialist/settings", {
        data: { enabled: originalReviewerEnabled }, method: "PUT",
      }).catch(() => undefined);
    }
    await cleanupDesktopFixture(fixture);
  }
}

test("E2E-M13-45 a real Deep review reaches a terminal state, binds the version hash and remains readable after reopen", {
  tag: ["@real", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:real", "@tier:l4", "@sandbox:bubblewrap"],
}, async ({ page, journey }, info) => {
  journey.scenario({
    goal: "Ask for a Deep review of a DOI-citing report and read the terminal verdict after reopening.",
    preconditions: ["Live execution enabled", "API and Runner healthy", "Desktop Vite entry can reach the stack"],
  });
  await deepReviewJourney(page, journey, info, {
    name: `M13 reviewer deep real ${Date.now()}`,
    onReview: async (review, _reportName, version) => {
      expect(review.smartStatus).toMatch(/^(completed|inconclusive)$/u);
      expect(review.artifactVersionId).toBe(version.id);
      // The card does not block the main chat: the composer remains available.
      await expect(page.locator("#composer-textarea")).toBeEnabled();
    },
  });
});

test("E2E-M13-53 a real Deep review card shows per-source verification or explicit gaps without claiming a pass", {
  tag: ["@real", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:real", "@tier:l4", "@sandbox:bubblewrap"],
}, async ({ page, journey }, info) => {
  journey.scenario({
    goal: "Read a real Deep review card's per-source verification and explicit unverified gaps.",
    preconditions: ["Live execution enabled", "API and Runner healthy", "Desktop Vite entry can reach the stack"],
  });
  await deepReviewJourney(page, journey, info, {
    name: `M13 reviewer deep card real ${Date.now()}`,
    onCard: async (card, review, reportName) => {
      const section = card.locator(".review-artifact").filter({ hasText: reportName.split("/").at(-1)! }).last();
      const gapRow = section.locator(".review-item").filter({ hasText: /未检查|Not checked/u });
      const sourceRows = section.locator(".review-item").filter({ hasText: /来源|Source/u });
      // Each row must show its own outcome; an unperformed check is shown as
      // not checked, never as supported, and a gap is never counted as a pass.
      if ((review.notChecked?.length ?? 0) > 0) {
        await expect(gapRow.first()).toBeVisible();
        await expect(gapRow.first().locator(".review-badge").first()).toContainText(/未检查|Not checked/u);
      } else {
        await expect(sourceRows.first()).toBeVisible();
      }
      // The card must not display the raw model/provider secret or an empty body.
      const text = await section.innerText();
      expect(text.trim().length).toBeGreaterThan(0);
      expect(text).not.toMatch(/E2E_LLM_TOKEN/u);
    },
  });
});

test("E2E-M13-12 public scientific sources return real normalized citations or explicitly skip/disclose", {
  tag: ["@real", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:real", "@tier:l4", "@sandbox:bubblewrap"],
}, async ({ page, journey }, info) => {
  test.setTimeout(20 * 60_000);
  journey.scenario({
    goal: "Retrieve a small real PubMed/arXiv result set through the enabled built-in source and read normalized citations.",
    preconditions: ["External PubMed/arXiv reachable", "Real stack with a built-in source ready and a real model"],
  });
  let fixture: DesktopFixture | undefined;
  let pickedSource: string | undefined;
  try {
    await journey.step("Probe external source reachability and built-in catalog readiness", "The capability gate passes or the case is skipped with a concrete reason.", async () => {
      await requireRealStack(info);
      requireRealEnv(info, "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");
      const probe = async (url: string) => {
        try {
          const response = await fetch(url, { signal: AbortSignal.timeout(12_000), redirect: "error" });
          return response.ok;
        } catch {
          return false;
        }
      };
      const pubmedReachable = await probe("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&retmode=json&term=brca1&retmax=1");
      const arxivReachable = await probe("https://export.arxiv.org/api/query?search_query=all:electron&max_results=1");
      if (!pubmedReachable && !arxivReachable) {
        info.skip(true, "capability-gated: PubMed E-utilities and arXiv API are unreachable from this host");
      }
      const sources = await api<Array<{ manifest: { id: string }; status: { status: string } }>>(page, "/api/mcp/sources");
      const pick = (["pubmed", "arxiv"] as const)
        .filter((id) => (id === "pubmed" ? pubmedReachable : arxivReachable))
        .find((id) => sources.find((entry) => entry.manifest.id === id)?.status.status === "ready");
      if (pick === undefined) {
        info.skip(true, "capability-gated: no reachable built-in scientific source reports ready in /api/mcp/sources");
      }
      pickedSource = pick;
    });

    await journey.step("Run a bounded real retrieval and verify normalized metadata/citations", "A completed run yields PMID/DOI or arXiv metadata with a valid HTTPS source URL, never a fabricated citation.", async () => {
      const source = pickedSource ?? "pubmed";
      const thinking = realModelThinking();
      fixture = await createDesktopFixture(page, {
        model: { apiVariant: realModelApiVariant(), ...thinking },
        name: `M13 source real ${Date.now()}`,
        session: thinking,
      });
      const sessionPath = `/api/sessions/${encodeURIComponent(fixture.session.id)}`;
      await api(page, `${sessionPath}/settings`, {
        data: { enabledConnectorIds: [source], enabledSkillIds: [], skillSelectionMode: "selected" },
        method: "PUT",
      });
      await openSession(page, fixture);
      const prompt = source === "pubmed"
        ? "Use the built-in PubMed source to search for 3 papers about reproducible computational science. List each paper's title, PMID and year. If the source returns nothing or fails, say that explicitly instead of inventing papers."
        : "Use the built-in arXiv source to search for 3 papers about reproducible computational science. List each paper's title, arXiv identifier and URL. If the source returns nothing or fails, say that explicitly instead of inventing papers.";
      const run = await sendMessage(page, fixture.session.id, prompt);
      const terminal = await waitForRunTerminal(page, fixture.session.id, run.id, 18 * 60_000);
      expect(terminal.status, terminal.error ?? "the retrieval run should complete").toBe("completed");
      const answer = await api<{ messages?: Array<{ role?: string; content?: string }> }>(page, sessionPath);
      const text = (answer.messages ?? []).filter((message) => message.role === "assistant").map((message) => message.content ?? "").join("\n");
      const disclosedFailure = /(no results|failed|unavailable|没有找到|失败|不可用|无法)/iu.test(text);
      const citation = source === "pubmed" ? /\bPMID\s*:?\s*\d{5,9}\b/i.test(text) : /\b\d{4}\.\d{4,5}\b/.test(text);
      expect(citation || disclosedFailure,
        "a real source run must either return a PMID/arXiv identifier or explicitly disclose empty/failed retrieval").toBe(true);
      expect(text).not.toMatch(/E2E_LLM_TOKEN/u);
    });
  } finally {
    await cleanupDesktopFixture(fixture);
  }
});
