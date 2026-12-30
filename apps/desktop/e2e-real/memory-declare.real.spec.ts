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

import { writeFile } from "node:fs/promises";

import { expect } from "@playwright/test";

import { authorizationHeader } from "../../../test/e2e-auth.ts";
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
  type DesktopRun,
} from "../../../test/helpers/desktop-evolve.ts";

/** The file the model has to cite. It is small on purpose: the case is the
 *  citation chain, not data processing. */
const SOURCE_NAME = "memory-source.csv";
const SOURCE_CSV = [
  "sample_id,temperature_c,yield_percent",
  "1,20,41.2",
  "2,25,55.8",
  "3,30,63.1",
  "4,35,60.4",
  "",
].join("\n");

/** The report the model has to write, named so the case can pick it out of the
 *  Session's artifact list even when the model also publishes a dataset. */
const REPORT_NAME = "memory_report.md";

/**
 * What the real model is asked to do. It names the tools, the alias and the
 * order of the two declarations, because the order is what makes the chips
 * land on the report version: `declare_artifact` drains the aliases that the
 * preceding `declare_claim` buffered. `declare_evidence` is mentioned so the
 * model does not reach for it for a CSV (only a PDF or a Paper can be an
 * Evidence source; a CSV supports a Claim directly), and the prompt never
 * dictates wording, alias count or a particular tool sequence beyond that
 * dependency.
 */
const PROMPT = [
  `Use the uploaded file ${SOURCE_NAME} in this Session's workspace as the only source, and write ${REPORT_NAME}.`,
  "",
  "1. Read the file and write a short report that summarises what it shows in at least two sentences.",
  `2. For every factual statement derived from the file, write the inline token [sourcefile1] where the statement is made.`,
  `3. Register the citation with declare_claim: pass the assertion as content and cites_source_file_aliases={"sourcefile1": "<file_id>"}.`,
  `   The file_id is the id of this Session's SourceFile node for ${SOURCE_NAME}; use query_graph with the file name to find it.`,
  "   Do not use declare_evidence for a CSV: only a PDF or a Paper can be an Evidence source, and a data file is cited directly by declare_claim.",
  `4. Call declare_artifact on ${REPORT_NAME} LAST, after the declare_claim call, so the report version carries the chip references.`,
  `   Also keep the same [sourcefile1] token in your final chat answer.`,
  "",
  "Do not create any other report file, and do not narrate this citation bookkeeping.",
].join("\n");

interface ComposerReference {
  id: string;
  kind: string;
  label: string;
  sessionId?: string;
  version?: number;
}

interface ArtifactRow {
  createdInSessionId: string;
  id: string;
  kind: string;
  name: string;
  updatedAt: string;
}

interface ArtifactVersionRow {
  id: string;
  references?: ComposerReference[];
  version: number;
}

interface MemoryMatch {
  hits: Array<{ extra?: Record<string, unknown>; id: string; label: string }>;
  reason?: string;
}

interface TraceResult {
  broken: boolean;
  chain: unknown[];
  reason?: string;
  startNode: unknown;
  truncated: boolean;
}

interface MemorySettings {
  backend: string;
  enabled: boolean;
  memoryGraphStatus: string;
}

const MEMORY_LABEL: Record<string, string> = {
  artifact: "Artifact",
  dbrecord: "DbRecord",
  evidence: "Evidence",
  sourcefile: "SourceFile",
};

/** The aliases a report writes that name a memory-graph chip. Scholarly
 *  markers such as `[1]` are deliberately not matched: they belong to the
 *  report's reference list, not to the platform's citation chain. */
function platformAliases(body: string): string[] {
  return [...new Set([...body.matchAll(/\[((?:evidence|artifact|sourcefile|dbrecord)\d+)\]/g)].map((match) => match[1]!))];
}

/** Wait on the persisted Run, so a transient UI state cannot pass for an
 *  outcome. A non-completed terminal state is reported with the server's own
 *  error text. */
async function waitForRunTerminal(
  page: import("@playwright/test").Page,
  sessionId: string,
  runId: string,
  timeout: number,
): Promise<DesktopRun & { error?: string }> {
  let current: (DesktopRun & { error?: string }) | undefined;
  await expect.poll(async () => {
    current = (await api<Array<DesktopRun & { error?: string }>>(
      page,
      `/api/sessions/${encodeURIComponent(sessionId)}/runs`,
    )).find((run) => run.id === runId);
    return current?.status;
  }, { message: `Run ${runId} should reach a terminal state`, timeout })
    .toMatch(/^(cancelled|completed|failed|interrupted)$/);
  if (current?.status !== "completed") {
    throw new Error(`Run ${runId} ended ${current?.status ?? "unknown"}: ${current?.error ?? "see the trajectory"}`);
  }
  return current;
}

test.beforeEach(({}, testInfo) => {
  if (process.env.CI_ALLOW_REAL !== "1" && process.env.E2E_REAL !== "1") {
    testInfo.annotations.push({ type: "BLOCKED", description: "requires CI_ALLOW_REAL=1 or E2E_REAL=1" });
    test.skip(true, "BLOCKED: explicitly set E2E_REAL=1 or CI_ALLOW_REAL=1 before real execution");
  }
});

test.describe("memory-declare-real.spec", {
  tag: ["@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:real", "@tier:l4", "@sandbox:bubblewrap"],
}, () => {
  /**
   * E2E-META
   * Purpose: A real model declares the uploaded source in scientific memory and
   *          writes a report whose citation chips resolve to registered nodes.
   * Steps:
   *   1. Gate on the real model credentials and the real stack, and use the
   *      stack's local scientific-memory backend.
   *   2. Create an owned Project and Session and upload a small CSV source.
   *   3. Ask the model to declare the file as the claim's source, write a
   *      report with [alias] tokens, and declare that report last.
   *   4. Read the report version, its chip references and body through the
   *      public API; every [alias] must resolve and name a registered node.
   *   5. Open the report, press a citation chip, and trace provenance from the
   *      cited record and from the report.
   * Environment: Linux Swarm stack selected by E2E_BASE_URL, with the local
   *              scientific-memory service, plus the Desktop Playwright entry.
   * Type: real
   * LLM: Real configured model writes the report and calls the memory tools.
   * WebSearch: none required; the uploaded CSV is the only cited source.
   * PaperSources: none.
   * MCP: memory-graph declare/query tools when the model chooses them; no
   *      scripted model and no mocked execution.
   * OtherExternal: Configured model endpoint and the local memory service only.
   * Credentials: E2E_API_TOKEN and E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN.
   * CostSideEffects: Billable model calls; an owned Project, Session and model
   *                  profile are removed in finally. If the case has to switch
   *                  the installation-wide memory settings to enabled/local,
   *                  their previous values are restored in finally.
   */
  test("a real model declares its source and the report's citation chips resolve", {
    tag: "@real",
  }, async ({ page, journey }, info) => {
    // one task, a small report and at most a handful of memory tool calls;
    // 20 minutes is generous for a real endpoint and still bounds a stuck one.
    const budget = 20 * 60_000;
    test.setTimeout(budget + 120_000);

    let fixture: DesktopFixture | undefined;
    let runId: string | undefined;
    let report: ArtifactRow | undefined;
    let reportVersion: ArtifactVersionRow | undefined;
    let references: ComposerReference[] = [];
    let body = "";
    let chipAlias = "";
    let settingsBefore: Pick<MemorySettings, "backend" | "enabled"> | undefined;
    let settingsChanged = false;

    const sessionPrefix = () => `/api/sessions/${encodeURIComponent(fixture!.session.id)}`;

    journey.scenario({
      goal: "Have a real model cite an uploaded file and write a report whose [alias] chips open a registered record.",
      preconditions: ["Real model", "Scientific memory enabled on the local backend", "Desktop Playwright entry"],
    });

    try {
      await journey.step("Bring up a real stack with scientific memory", "The model endpoint, the stack and the local memory service are all usable.", async () => {
        await requireRealStack(info);
        requireRealEnv(info, "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");

        // A new data directory already defaults to enabled/local; an older one
        // may have been switched off. The case needs the graph, so it selects
        // the local backend explicitly rather than silently reading nothing.
        const settings = await api<MemorySettings>(page, "/api/memory/settings");
        settingsBefore = { backend: settings.backend, enabled: settings.enabled };
        if (!settings.enabled || settings.backend !== "local") {
          await api<MemorySettings>(page, "/api/memory/settings", {
            data: { backend: "local", enabled: true },
            method: "PUT",
          });
          settingsChanged = true;
        }
        const ready = await api<MemorySettings>(page, "/api/memory/settings");
        expect(ready.enabled, "Scientific memory must be enabled for this case").toBe(true);
        expect(ready.backend, "The case runs against the local memory backend").toBe("local");
        expect(
          ready.memoryGraphStatus,
          "The scientific-memory service must be healthy; the stack reports "
          + `memoryGraphStatus=${ready.memoryGraphStatus}. Start services/memory-graph and retry.`,
        ).toBe("healthy");
      });

      await journey.step("Create an owned Session and upload the source file", "The CSV is in this Session's workspace before the model is asked to cite it.", async () => {
        fixture = await createDesktopFixture(page, { name: "Memory declare" });
        await openSession(page, fixture);

        const sourcePath = info.outputPath(SOURCE_NAME);
        await writeFile(sourcePath, SOURCE_CSV, "utf8");
        await uploadWorkspaceFile(page, fixture.session.id, {
          mimeType: "text/csv",
          name: SOURCE_NAME,
          path: sourcePath,
        });

        // Read the upload back through the route the UI opens a workspace file
        // with: a 200 upload that landed somewhere else would leave the model
        // reading a workspace without the source.
        const stored = await page.request.get(
          `${API_ORIGIN}${sessionPrefix()}/file?path=${encodeURIComponent(SOURCE_NAME)}`,
          { headers: authorizationHeader() },
        );
        expect(stored.ok(), `the seeded source must be readable back (HTTP ${stored.status()})`).toBe(true);
        expect(await stored.text(), "the seeded source must be the CSV the case uploaded").toContain("sample_id,temperature_c");
      });

      await journey.step("Ask the model to declare the source and write the cited report", "The run reaches completed with the file cited and the report declared.", async () => {
        const run = await sendMessage(page, fixture!.session.id, PROMPT);
        runId = run.id;
        const terminal = await waitForRunTerminal(page, fixture!.session.id, run.id, budget);
        expect(terminal.status).toBe("completed");
      });

      await journey.step("Every alias in the report resolves to a registered node", "The report version carries chip references, and each [alias] it writes has one.", async () => {
        // Declaration back-fill runs after the run's report write, so read
        // until the newest report version carries references. The wait is for
        // the product, not for the model: a report with no references is the
        // failure this case exists to catch, and it is reported below.
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline) {
          const artifacts = await api<ArtifactRow[]>(page, `${sessionPrefix()}/artifacts`);
          report = artifacts.find((artifact) => artifact.name === REPORT_NAME)
            ?? artifacts
              .filter((artifact) => artifact.createdInSessionId === fixture!.session.id && artifact.kind === "markdown")
              .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
          if (report !== undefined) {
            const versions = await api<ArtifactVersionRow[]>(
              page,
              `${sessionPrefix()}/artifacts/${encodeURIComponent(report.id)}/versions`,
            );
            reportVersion = [...versions].sort((left, right) => left.version - right.version).at(-1);
            references = reportVersion?.references ?? [];
            if (references.length > 0 && reportVersion !== undefined) break;
          }
          await page.waitForTimeout(2_000);
        }

        expect(report, `The run must declare a report artifact (${REPORT_NAME})`).toBeDefined();
        expect(reportVersion, "The report artifact must have a version").toBeDefined();
        // This is the required failure, not a skip: a model that wrote a plain
        // report without declaring any citation has not done the task.
        expect(
          references.length,
          `The report version carries no chip references. The model wrote ${REPORT_NAME} `
          + "without registering a source: declare_claim must run before declare_artifact, "
          + "and its cites_source_file_aliases must name the uploaded file's SourceFile id.",
        ).toBeGreaterThan(0);

        const content = await page.request.get(
          `${API_ORIGIN}${sessionPrefix()}/artifact-versions/${encodeURIComponent(reportVersion!.id)}/content`,
          { headers: authorizationHeader() },
        );
        expect(content.ok(), `the report content must be readable (HTTP ${content.status()})`).toBe(true);
        body = await content.text();

        const aliases = platformAliases(body);
        expect(
          aliases.length,
          `The report body has no [sourcefileN]/[evidenceN]/[artifactN]/[dbrecordN] token, so there is no chip to resolve:\n${body.slice(0, 800)}`,
        ).toBeGreaterThan(0);

        for (const alias of aliases) {
          const reference = references.find((entry) => entry.label === alias || entry.id === alias);
          expect(reference, `[${alias}] appears in the report but has no chip reference on its version`).toBeDefined();
        }

        // The references came from declare_claim's chip_map; confirm the nodes
        // those references name are readable through the public graph query, so
        // a chip is not pointing at an id the graph never recorded.
        for (const reference of references) {
          const label = MEMORY_LABEL[reference.kind];
          expect(label, `unknown chip kind ${reference.kind} on [${reference.label}]`).toBeDefined();
          if (label === undefined) throw new Error(`unknown chip kind ${reference.kind} on [${reference.label}]`);
          const read = await api<MemoryMatch>(page, "/api/memory/query/by-node-type", {
            data: { node_types: [label], session_id: reference.sessionId ?? fixture!.session.id },
            method: "POST",
          });
          expect(read.reason, `the graph must answer the node read (reason=${read.reason ?? "none"})`).toBeUndefined();
          const found = read.hits.some((hit) => hit.id === reference.id
            || (reference.kind === "artifact"
              && hit.extra?.artifact_id === reference.id
              && (reference.version === undefined || hit.extra?.version === reference.version)));
          expect(
            found,
            `[${reference.label}] names ${reference.id}, but no ${label} node with that identity is registered in this Session`,
          ).toBe(true);
        }

        chipAlias = aliases.find((alias) => {
          const reference = references.find((entry) => entry.label === alias);
          return reference !== undefined && reference.kind !== "artifact";
        }) ?? "";
        expect(
          chipAlias,
          "The report must cite at least one node that opens the memory card (sourcefile/evidence/dbrecord), not only an artifact",
        ).not.toBe("");
      });

      await journey.step("Open the report and press a citation chip", "The chip opens a card for the registered record, not a not-found state.", async () => {
        // Reload through the product so the artifact list is the persisted one.
        await openSession(page, fixture!);

        // The panel may already be open; its toggle is only drawn while closed.
        const panel = page.locator("aside.workspace-panel");
        const toggle = page.getByRole("button", { name: "工作区面板" });
        if (await toggle.isVisible().catch(() => false)) await toggle.click();
        const artifactsTab = panel.getByRole("tab", { name: "产物" });
        await expect(artifactsTab).toBeVisible({ timeout: 60_000 });
        if (await artifactsTab.getAttribute("aria-selected") !== "true") await artifactsTab.click();

        const row = panel.locator(".panel-list-row", { hasText: report!.name });
        await expect(row.first(), `the report ${report!.name} should be listed in the workspace panel`).toBeVisible({ timeout: 120_000 });
        await row.first().click();

        const reportBody = panel.locator(".doc-body");
        await expect(reportBody, `the report body should render its [${chipAlias}] citation token`)
          .toContainText(chipAlias, { timeout: 60_000 });
        const chip = reportBody.getByRole("button", { name: chipAlias, exact: true }).first();
        await expect(chip, `the [${chipAlias}] token should render as a pressed citation chip`).toBeVisible({ timeout: 60_000 });
        await chip.click();

        const card = page.getByRole("dialog", { name: "科学记忆" });
        await expect(card, "the citation chip should open the memory card").toBeVisible({ timeout: 60_000 });
        await expect(card, "a registered citation must not report itself missing").not.toContainText("没有找到这条记忆");
        await expect(card, "a registered citation must not report itself unlocatable").not.toContainText("暂时无法定位");
        await expect(card.locator(".memory-facts, .evidence-detail").first(), "the card must show the record's own fields").toBeVisible({ timeout: 60_000 });
        if (chipAlias.startsWith("sourcefile")) {
          await expect(card, "a File chip must name the uploaded file").toContainText(SOURCE_NAME, { timeout: 60_000 });
          // E2E-M07-16: the card exposes the SourceFile's own fields (name,
          // path, media type, recorded time) and offers no delete action.
          const facts = card.locator(".memory-facts");
          await expect(facts, "the SourceFile card names the uploaded file").toContainText(SOURCE_NAME, { timeout: 60_000 });
          await expect(facts, "the SourceFile card records its media type").toContainText(/text\/csv|CSV/u);
          await expect(facts.locator(".memory-fact").filter({ hasText: "记录时间" })).toContainText(/\S/u);
          await expect(card.getByRole("button", { name: "删除这条记忆" })).toHaveCount(0);
        } else if (chipAlias.startsWith("evidence")) {
          // Evidence meta fields: each present field is rendered, absent ones
          // are omitted; 溯源 shows its upstream source card.
          await expect(card.locator(".evidence-content-text").first(), "the Evidence claim is shown").toBeVisible({ timeout: 60_000 });
          await expect(card.locator(".evidence-meta-prop").first(), "the Evidence metadata strip is rendered").toBeVisible();
          await card.getByRole("button", { name: "溯源" }).click();
          await expect(card.locator(".evidence-source-paper").first(), "a source card is rendered").toBeVisible({ timeout: 60_000 });
          if (await card.getByText(SOURCE_NAME, { exact: true }).count() > 0) {
            const sourceCard = card.locator(".evidence-source-paper").filter({ hasText: SOURCE_NAME });
            await expect(sourceCard.locator("a.evidence-source-paper-link"), "a CSV source offers a download link").toHaveAttribute("download", SOURCE_NAME);
          }
        }
      });

      await journey.step("Reopen the report after a reload and verify the citation still resolves", "The persisted chip resolves to the same registered node after the page reloads.", async () => {
        // Reload through the product so both the report version and the
        // citation map are read from the persisted Store again.
        await openSession(page, fixture!);
        const panel = page.locator("aside.workspace-panel");
        const toggle = page.getByRole("button", { name: "工作区面板" });
        if (await toggle.isVisible().catch(() => false)) await toggle.click();
        const artifactsTab = panel.getByRole("tab", { name: "产物" });
        await expect(artifactsTab).toBeVisible({ timeout: 60_000 });
        if (await artifactsTab.getAttribute("aria-selected") !== "true") await artifactsTab.click();
        const row = panel.locator(".panel-list-row", { hasText: report!.name });
        await expect(row.first()).toBeVisible({ timeout: 120_000 });
        await row.first().click();
        const reportBody = panel.locator(".doc-body");
        const chip = reportBody.getByRole("button", { name: chipAlias, exact: true }).first();
        await expect(chip, "the persisted citation chip renders after reload").toBeVisible({ timeout: 60_000 });
        await chip.click();
        const card = page.getByRole("dialog", { name: "科学记忆" });
        await expect(card, "the persisted citation still resolves after reload").toBeVisible({ timeout: 60_000 });
        await expect(card).not.toContainText("没有找到这条记忆");
        await expect(card).not.toContainText("暂时无法定位");
        await page.keyboard.press("Escape");
        await expect(card).toHaveCount(0);
      });

      await journey.step("Trace provenance from the cited record and from the report", "The trace answers with a chain or an explicit reason, never a blank body.", async () => {
        const cited = references.find((entry) => entry.label === chipAlias)!;
        const citedTrace = await api<TraceResult>(page, "/api/memory/trace/provenance", {
          data: { max_hops: 8, node_id: cited.id, session_id: cited.sessionId ?? fixture!.session.id },
          method: "POST",
        });
        expect(citedTrace, "the provenance trace must answer a body").toBeTruthy();
        expect(Array.isArray(citedTrace.chain), "the provenance trace must carry a chain array").toBe(true);
        if (chipAlias.startsWith("sourcefile")) {
          // The sidecar's start-node match covers task/code/artifact/link/
          // goal/evidence/claim ids, not a SourceFile's file_id. A File citation
          // therefore has to be the explicit "cannot start" body, not a chain
          // and not a degraded-service reason.
          expect(citedTrace.startNode, "a SourceFile is not a trace start").toBeNull();
          // The sidecar names this start_node_not_found, but POST
          // /trace/provenance answers 404 with code not_found and the Node
          // client surfaces that code as reason. Assert what the product
          // returns, not the sidecar-private string.
          expect(citedTrace.reason, "the proxy collapses the sidecar code to not_found").toBe("not_found");
          expect(citedTrace.broken, "a start the graph cannot walk is a broken chain").toBe(true);
        } else {
          expect(citedTrace.startNode, `the [${chipAlias}] record must be a traceable start`).not.toBeNull();
          if (chipAlias.startsWith("evidence")) {
            expect(citedTrace.chain.length, `the trace from [${chipAlias}] must walk at least one hop`).toBeGreaterThan(0);
          } else {
            // DbRecord has no upstream hop preset yet; pin the honest outcome:
            // a located start plus either a walk or an explicit severed reason.
            expect(
              citedTrace.broken || citedTrace.chain.length > 0,
              "a DbRecord trace must either walk or say it is severed",
            ).toBe(true);
          }
        }

        // The report artifact is always a valid trace start; its own chain is
        // the one that shows whether this Session's work can be walked back.
        let reportTrace: TraceResult | undefined;
        await expect.poll(async () => {
          reportTrace = await api<TraceResult>(page, "/api/memory/trace/provenance", {
            data: { max_hops: 8, node_id: report!.id, session_id: fixture!.session.id },
            method: "POST",
          });
          return reportTrace.startNode !== null;
        }, {
          intervals: [1_000, 2_000, 5_000],
          message: "the report artifact should be a traceable memory-graph node",
          timeout: 60_000,
        }).toBe(true);
        expect(Array.isArray(reportTrace!.chain), "the report trace must carry a chain array").toBe(true);
        expect(reportTrace!.chain.length, "the report trace must walk at least one hop").toBeGreaterThan(0);
        expect(
          reportTrace!.broken === false || String(reportTrace!.reason ?? "").trim() !== "",
          "the report trace must either reach the target or state why it cannot",
        ).toBe(true);
        journey.note(`Report provenance: broken=${reportTrace!.broken}, truncated=${reportTrace!.truncated}, `
          + `hops=${reportTrace!.chain.length}, reason=${reportTrace!.reason ?? "none"}.`);
      });
    } finally {
      if (fixture !== undefined && runId !== undefined) {
        // A completed run needs no cancel, but a failed one may still own work.
        await page.request.post(`${API_ORIGIN}${sessionPrefix()}/runs/${encodeURIComponent(runId)}/cancel`, {
          headers: authorizationHeader(),
        }).catch(() => undefined);
      }
      if (settingsChanged && settingsBefore !== undefined) {
        // The switch is installation-wide, so putting it back keeps later
        // sessions and specs on the backend the operator had chosen.
        await api(page, "/api/memory/settings", {
          data: { backend: settingsBefore.backend, enabled: settingsBefore.enabled },
          method: "PUT",
        }).catch(() => undefined);
      }
      await cleanupDesktopFixture(fixture);
    }
  });
});
