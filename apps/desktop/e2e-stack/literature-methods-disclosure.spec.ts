// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { expect, type Page } from "@playwright/test";
import { test, openProjectSession, sendUserMessage, desktopArtifacts } from "./benchmark-support.ts";
import { requireLiteratureFixture } from "../../../test/helpers/task-delegation.ts";
import { apiBaseUrl, authorizationHeader } from "../../../test/e2e-auth.ts";
import { cleanupJourney, createProjectAndSession, waitForRunTerminal, type JourneyFixture } from "../../../test/helpers/journeys.ts";
import { drbArticle } from "../../../test/helpers/deepresearchbench.ts";
import { researchModel, type ResearchScriptStep, type ResearchRequest } from "../../../test/helpers/research-model.ts";

/** Unwrap actual MCP/tool envelopes, never invent runtime invocation/job IDs. */
function objects(value: unknown): Array<Record<string, any>> {
  if (typeof value === "string") {
    try { return objects(JSON.parse(value)); } catch {
      // Swarm puts platform JSON inside a Python-repr {'result': '...'}
      // envelope. Decode only this known string wrapper; never evaluate it.
      const wrapped = /^\{'result': (['"])([\s\S]*)\1\}$/.exec(value);
      if (!wrapped) return [];
      const decoded = wrapped[2]!.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[\\'"nrt])/g, (_all, escape: string) => {
        if (escape.startsWith("x") || escape.startsWith("u")) return String.fromCharCode(parseInt(escape.slice(1), 16));
        return ({ n: "\n", r: "\r", t: "\t" } as Record<string, string>)[escape] ?? escape;
      });
      return objects(decoded);
    }
  }
  if (!value || typeof value !== "object") return [];
  return [value as Record<string, any>, ...Object.values(value).flatMap(objects)];
}
const find = (results: string[], field: string) => {
  const result = [...results].reverse().flatMap(objects).find(o => typeof o[field] === "string");
  if (!result) throw new Error(`Actual tool output is missing ${field}`);
  return result;
};
async function api<T>(page: Page, path: string, data?: unknown): Promise<T> {
  const response = await page.request.fetch(`${apiBaseUrl()}${path}`, { headers: authorizationHeader(), ...(data === undefined ? {} : { method: "PUT", data }) });
  expect(response.ok(), path).toBe(true);
  return response.json();
}

const BRIEF_SCAN_PROMPT = "Do a brief literature scan on CRISPR base editing for sickle cell disease. Summarize 3-5 key recent findings with citations, then write a short markdown report artifact. Keep it focused.";
const REPORT_FILE = "crispr-scd-brief-scan.md";
const EXPLICIT_CHINESE_REQUEST = "请用中文撰写报告。";
const DISCLOSURE_FIELDS = [
  "- Sources used:",
  "- Fallback sources used:",
  "- Skipped or failed sources:",
  "- Provider failures and coverage limitations:",
  "- Search date:",
  "- Queries:",
  "- Filters:",
  "- Counts:",
  "- Preprint, grey-literature and non-English policy:",
  "- Screening criteria:",
  "- Output language and basis:",
] as const;

type DisclosureCase = {
  id: string;
  uiLocale: "zh-CN" | "en";
  prompt: string;
  localeRule: RegExp;
  language: "Chinese" | "English";
  basis: "interface language" | "explicit request";
  heading: string;
  body: string;
  summary: string;
};

const cases: DisclosureCase[] = [
  {
    id: "zh-ui",
    uiLocale: "zh-CN",
    prompt: BRIEF_SCAN_PROMPT,
    localeRule: /Otherwise write in Simplified Chinese \(zh-CN\), the interface language for this run\./,
    language: "Chinese",
    basis: "interface language",
    heading: "# 镰刀型贫血 CRISPR 碱基编辑简要文献扫描",
    body: "离线夹具文献记录显示出一个合成效应值，仅用于确定性验证，不是真实科学证据。",
    summary: `报告已生成并声明为 ${REPORT_FILE}。这是离线夹具内容。`,
  },
  {
    id: "en-ui-explicit-zh",
    uiLocale: "en",
    prompt: `${EXPLICIT_CHINESE_REQUEST}\n\n${BRIEF_SCAN_PROMPT}`,
    localeRule: /Otherwise write in English \(en\), the interface language for this run\./,
    language: "Chinese",
    basis: "explicit request",
    heading: "# 镰刀型贫血 CRISPR 碱基编辑简要文献扫描",
    body: "离线夹具文献记录显示出一个合成效应值，仅用于确定性验证，不是真实科学证据。",
    summary: `报告已生成并声明为 ${REPORT_FILE}。这是离线夹具内容。`,
  },
  {
    id: "en-ui",
    uiLocale: "en",
    prompt: BRIEF_SCAN_PROMPT,
    localeRule: /Otherwise write in English \(en\), the interface language for this run\./,
    language: "English",
    basis: "interface language",
    heading: "# CRISPR base editing for sickle cell disease: brief literature scan",
    body: "Offline fixture records report one synthetic effect value for deterministic verification only, not real scientific evidence.",
    summary: `The report was written and declared as ${REPORT_FILE}. This is deterministic fixture content.`,
  },
];

function reportFor(item: DisclosureCase): string {
  return [
    item.heading,
    "",
    "## Methods/Search",
    "- Sources used: PubMed and arXiv offline fixture connectors",
    "- Fallback sources used: arXiv after PubMed was unavailable",
    "- Skipped or failed sources: PubMed (synthetic provider failure LR_RATE_LIMIT)",
    "- Provider failures and coverage limitations: PubMed failed during the scan; arXiv supplied the fallback record, so coverage is limited to the fallback source and must not be described as broader coverage.",
    "- Search date: 2026-12-22",
    '- Queries: PubMed "CRISPR base editing sickle cell disease LR_FAIL"; arXiv "CRISPR base editing sickle cell disease"; PubMed "LR_EMPTY"',
    "- Filters: none",
    "- Counts: retrieved: 1; screened: not computed; included: not computed",
    "- Preprint, grey-literature and non-English policy: out of scope",
    "- Screening criteria: not applied",
    `- Output language and basis: ${item.language} — ${item.basis}`,
    "",
    "## Key findings",
    item.body,
    "",
    "## Limitations",
    item.language === "Chinese"
      ? "这是离线夹具验证内容，不是系统综述，也不构成真实科学结论。"
      : "This is deterministic fixture verification content, not a systematic review or a real scientific conclusion.",
  ].join("\n");
}

function modelContext(messages: ResearchRequest["messages"]): string {
  return messages.map((message) => {
    const content = message.content;
    return typeof content === "string" ? content : JSON.stringify(content ?? "");
  }).join("\n");
}

for (const item of cases) {
/**
 * E2E-META
 * Purpose: A brief CRISPR/SCD literature scan discloses methods, fallback and provider failure in the saved and visible report and follows the report language policy.
 * Steps:
 *   1. Set the desktop interface locale and submit the brief scan prompt through the desktop UI.
 *   2. Run deterministic offline PubMed failure, arXiv fallback and empty-result fixture calls, then write and declare the report artifact.
 *   3. Inspect the model-visible language policy, saved artifact, visible report and fixture events.
 * Environment: Dedicated offline literature API fixture stack using test/fixtures/literature-api.mjs; E2E_LITERATURE_FIXTURE=1.
 * Type: mocked
 * LLM: Local scripted OpenAI-compatible model; no live provider calls.
 * WebSearch: none
 * PaperSources: Offline PubMed/arXiv-shaped fixture records at the external source transport seam; no live requests.
 * MCP: Real connector catalog and platform bridge; external literature transport is stubbed by the fixture.
 * OtherExternal: Local API, Runner, browser and shell only.
 * Credentials: E2E_API_TOKEN; local model fixture token only.
 * CostSideEffects: Temporary project, session and model removed in finally; no paid calls.
 */
test(`brief literature scan discloses methods and language (${item.id})`, { tag: ["@mocked","@category:e2e","@os:linux","@arch:amd64","@arch:arm64","@model:mock","@sandbox:bubblewrap","@fixture:literature"] }, async ({ page, journey }, info) => {
  requireLiteratureFixture("BLOCKED: requires dedicated offline literature API fixture and task delegation");
  test.setTimeout(180_000);
  journey.scenario({ goal: `Brief scan methods disclosure and ${item.language} report (${item.basis})`,
    preconditions: ["offline source transport", "local scripted model", "desktop UI locale"] });
  expect((await api<{ fixture: string }>(page, "/e2e/literature-fixture")).fixture).toBe("offline-literature-v1");
  await page.addInitScript((locale) => {
    localStorage.setItem("sciencediscovery-desktop:locale", locale);
  }, item.uiLocale);

  const report = reportFor(item);
  const steps: ResearchScriptStep[] = [
    ({ messages }) => {
      const context = modelContext(messages);
      expect(context).toContain("Output language policy:");
      expect(context).toContain("In every report artifact, state the output language and its basis");
      expect(context).toMatch(item.localeRule);
      if (item.basis === "explicit request") expect(context).toContain(EXPLICIT_CHINESE_REQUEST);
      return { tools: [{ name: "mcp__pubmed__search", arguments: { query: "CRISPR base editing sickle cell disease LR_FAIL" } }] };
    },
    ({ results }) => {
      expect(results.at(-1)).toMatch(/LR_RATE_LIMIT|unavailable|error|fail/i);
      return { tools: [{ name: "mcp__arxiv__search", arguments: { query: "CRISPR base editing sickle cell disease" } }] };
    },
    ({ results }) => {
      expect(results.at(-1)).toContain("LR_SOURCE_A");
      return { tools: [{ name: "mcp__pubmed__search", arguments: { query: "LR_EMPTY" } }] };
    },
    ({ results }) => {
      expect(find(results, "invocationId").records).toHaveLength(0);
      return { tools: [{ name: "run_shell", arguments: { command: `printf '%s' '${report}' > '${REPORT_FILE}'` } }] };
    },
    { tools: [{ name: "declare_artifact", arguments: { path: REPORT_FILE, name: REPORT_FILE } }] },
    { text: item.summary },
  ];
  const stub = await researchModel({ main: steps });
  let fixture: JourneyFixture | undefined;
  try {
    fixture = await createProjectAndSession(page, { approvalMode: "always_allow", model: {
      apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `Brief disclosure ${item.id} ${Date.now()}` },
      projectName: `Brief disclosure ${item.id} ${Date.now()}`, sessionTitle: `Brief scan ${item.id}` });
    const settingsPath = `/api/sessions/${fixture.session.id}/settings`;
    const settings = await api<{ overrides: Record<string, unknown> }>(page, settingsPath);
    await api(page, settingsPath, { ...settings.overrides, modelId: fixture.model!.id, enabledConnectorIds: ["arxiv", "pubmed"] });
    await openProjectSession(page, fixture);

    const messageRequest = page.waitForRequest((candidate) =>
      candidate.method() === "POST" && /\/api\/sessions\/[^/]+\/messages$/.test(candidate.url()));
    const run = await sendUserMessage(page, fixture.session.id, item.prompt);
    const posted = (await messageRequest).postDataJSON() as { content?: string; uiLocale?: string };
    expect(posted.uiLocale).toBe(item.uiLocale);
    expect(posted.content).toContain("CRISPR base editing for sickle cell disease");
    if (item.basis === "explicit request") expect(posted.content).toContain(EXPLICIT_CHINESE_REQUEST);

    const terminal = await waitForRunTerminal(page, fixture.session.id, run.id, 120_000);
    expect(terminal.status, terminal.error).toBe("completed");
    expect(stub.errors).toEqual([]);

    const persisted = await drbArticle(page, fixture.session.id, REPORT_FILE);
    expect(persisted.article).toBe(report);
    for (const field of DISCLOSURE_FIELDS) expect(persisted.article).toContain(field);
    expect(persisted.article).toContain("Provider failures and coverage limitations: PubMed failed during the scan; arXiv supplied the fallback record");
    expect(persisted.article).toContain("screened: not computed; included: not computed");
    expect(persisted.article).toContain("Preprint, grey-literature and non-English policy: out of scope");
    expect(persisted.article).toContain("Screening criteria: not applied");
    expect(persisted.article).toContain(`Output language and basis: ${item.language} — ${item.basis}`);
    expect(persisted.article).toContain(item.body);

    const panel = await desktopArtifacts(page);
    const artifactButton = panel.locator("button[data-artifact-id]").filter({ hasText: REPORT_FILE });
    await expect(artifactButton).toBeVisible({ timeout: 20_000 });
    await artifactButton.click({ timeout: 20_000 });
    const doc = panel.locator(".doc-body");
    for (const text of [
      "Methods/Search",
      "Provider failures and coverage limitations",
      "screened: not computed; included: not computed",
      "Preprint, grey-literature and non-English policy: out of scope",
      "Screening criteria: not applied",
      `Output language and basis: ${item.language} — ${item.basis}`,
      item.body,
    ]) await expect(doc).toContainText(text);
    await expect(page.locator(".message.assistant").last()).toContainText(item.summary);

    const fixtureState = await api<{ events: Array<{ kind: string; source?: string; input?: { query?: string }; outcome?: string; recordCount?: number }> }>(page, "/e2e/literature-fixture");
    const invokes = fixtureState.events.filter((event) => event.kind === "invoke");
    expect(invokes).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "pubmed", outcome: "provider_failure", recordCount: 0, input: expect.objectContaining({ query: expect.stringContaining("LR_FAIL") }) }),
      expect.objectContaining({ source: "arxiv", outcome: "records", recordCount: 1, input: expect.objectContaining({ query: expect.stringContaining("CRISPR base editing") }) }),
      expect.objectContaining({ source: "pubmed", outcome: "empty", recordCount: 0, input: expect.objectContaining({ query: expect.stringContaining("LR_EMPTY") }) }),
    ]));
  } finally {
    await info.attach("model-contexts", { body: JSON.stringify(stub.calls), contentType: "application/json" });
    await info.attach("fixture-errors", { body: JSON.stringify(stub.errors), contentType: "application/json" });
    try { if (fixture) await cleanupJourney(page, fixture); } finally { await stub.stop(); }
  }
});
}
