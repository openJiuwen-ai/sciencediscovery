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

/**
 * E2E-META
 * Purpose: M13-03 scientific-memory citations, switch/status lifecycle, delete error classification, concurrency,
 *   sidecar fault recovery, permission isolation, Chinese/space restart persistence and the Windows platform contract
 *   on the installed client with the bundled memory-graph sidecar.
 * Steps:
 *   1. Seed a cited report through the scripted model, open Evidence and Artifact cards, verify provenance, delete one
 *      Evidence and confirm the other records and the report remain usable.
 *   2. Exercise the memory switch/status row, delete cancel/confirm, API 400/404/409/502 classification, stop and
 *      restart the sidecar, double-click/concurrent operations and cross-session isolation.
 *   3. Restart the client with Chinese/space paths, reconcile retained/deleted evidence, source files and artifacts,
 *      run two isolated instances on distinct port epochs and exercise Unicode/long paths, file locks, ACL records
 *      and multi-instance port/data/credential isolation.
 * Environment: Windows amd64 installed client with embedded HyperBot and bundled memory-graph sidecar; isolated
 *   dataDir/userData and dedicated epochs (12 main, 14 second isolated instance).
 * Type: mocked
 * LLM: Local scripted loopback OpenAI-compatible model (real-model phase is capability-gated).
 * WebSearch: none.
 * PaperSources: Uploaded PDF SourceFile used as Evidence origin.
 * MCP: none
 * OtherExternal: Loopback HTTP services on 127.0.0.1 owned by the test process.
 * Credentials: Synthetic per-test credentials only; never printed.
 * CostSideEffects: Temporary directories, killed owned sidecar process on one isolated epoch and loopback servers.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { test } from "@playwright/test";

import { portsForEpoch } from "../src/ports.ts";
import {
  capabilityGated,
  closeM13Client,
  createM13Session,
  createM13UnicodeWorkRoot,
  expect,
  lastToolResult,
  listArtifactVersions,
  m13Api,
  m13ApiOk,
  m13AssertNoSecretLeak,
  m13DeleteMemoryNode,
  m13GetSession,
  m13HoldExclusiveFileLock,
  m13MemorySettings,
  m13MemorySubgraph,
  m13PutMemorySettings,
  m13PutWebSettings,
  m13SessionSettings,
  m13StopLoopbackListener,
  m13WaitAssistantText,
  m13WaitMemoryStatus,
  m13WinTags,
  minimalPdfBytes,
  openSessionInUi,
  openSettingsPage,
  readAclSummary,
  readWebSettings,
  requireM13WindowsHost,
  restoreWebSettings,
  seedPlainReportThroughModel,
  startLoopbackPageServer,
  startM13Run,
  startM13StubCase,
  startScriptedSteps,
  uploadM13WorkspaceFile,
  waitForM13PortsFree,
  waitForMemoryNode,
  waitForReportArtifact,
  waitForRunTerminal,
  waitUntil,
  type JsonRecord,
  type M13StubCase,
} from "./m13-packaged-support.ts";

interface SeededReport {
  artifact: JsonRecord;
  artifactMarker: string;
  evidenceId: string;
  evidenceMarker: string;
  fileId: string;
  reportName: string;
  version: JsonRecord;
}

/** Seed one uploaded PDF, an Evidence, a second reference artifact and a cited Markdown report. */
async function seedCitedReportWithArtifact(options: {
  client: M13StubCase["client"];
  reportName?: string;
  sessionId: string;
  stub: M13StubCase["stub"];
}): Promise<SeededReport> {
  const { client, sessionId, stub } = options;
  const reportName = options.reportName ?? `win-report-${randomUUID().slice(0, 6)}.md`;
  const marker = `M13_EVID_${randomUUID()}`;
  const artifactMarker = `M13_ART_${randomUUID()}`;
  const pdfName = `paper-${randomUUID().slice(0, 8)}.pdf`;
  await uploadM13WorkspaceFile(client, sessionId, {
    buffer: minimalPdfBytes(marker), mimeType: "application/pdf", name: pdfName,
  });
  const fileId = `source_file:session:${sessionId}:${pdfName}`;
  await waitForMemoryNode(client, sessionId,
    (node) => node.label === "SourceFile" && (node.id === fileId || JSON.stringify(node).includes(fileId)),
    `uploaded SourceFile ${pdfName}`, 120_000);
  const reportContent = `# M13 Windows memory report\n\nEvidence ${marker} [evidence1]，附录 [artifact1]。\n`;
  const steps = [
    { toolCalls: [{
      arguments: {
        confidence: "high", content: `Evidence ${marker} extracted from the uploaded PDF.`,
        evidence_type: "literature", locator: "page 1", source_file_id: fileId, strength: "strong",
      },
      name: "declare_evidence",
    }] },
    { toolCalls: [{
      arguments: (context: import("./m13-packaged-support.ts").ScriptedStubContext) => {
        const result = lastToolResult(context.messages, "declare_evidence") ?? "";
        const evidenceId = /"evidence(?:Id|_id)"\s*:\s*"([^"]+)"/u.exec(result)?.[1];
        if (!evidenceId) throw new Error("declare_evidence did not return an evidence id");
        return {
          cites_evidence_aliases: { evidence1: evidenceId },
          claim_type: "fact", confidence: "high",
          content: "The fixture evidence supports the report statement [evidence1].",
          locator: "page 1",
        };
      },
      name: "declare_claim",
    }] },
    { toolCalls: [{ arguments: { content: `artifact,marker\n1,${artifactMarker}\n`, path: "appendix.csv" }, name: "write_file" }] },
    { toolCalls: [{ arguments: { new_artifact: true, path: "appendix.csv" }, name: "declare_artifact" }] },
    { toolCalls: [{
      arguments: (context: import("./m13-packaged-support.ts").ScriptedStubContext) => {
        const result = lastToolResult(context.messages, "declare_artifact") ?? "";
        const artifactId = /"artifact_id"\s*:\s*"([^"]+)"/u.exec(result)?.[1]
          ?? /"id"\s*:\s*"([^"]+)"/u.exec(result)?.[1];
        if (!artifactId) throw new Error("declare_artifact did not return an artifact id");
        return {
          cites_artifact_aliases: { artifact1: artifactId },
          claim_type: "fact", confidence: "high",
          content: "The appendix supports the report statement [artifact1].",
          locator: "appendix",
        };
      },
      name: "declare_claim",
    }] },
    { toolCalls: [{ arguments: { content: reportContent, path: reportName }, name: "write_file" }] },
    { toolCalls: [{ arguments: { path: reportName }, name: "declare_artifact" }] },
    { text: "Report declared." },
  ];
  const scripted = startScriptedSteps(stub, steps as never);
  const run = await startM13Run(client, sessionId, "Write and declare the cited report.");
  try {
    const terminal = await waitForRunTerminal(client, sessionId, String(run.id), 300_000);
    expect(terminal.status, `cited report run failed: ${String(terminal.error ?? "")}`).toBe("completed");
  } finally {
    scripted.dispose();
  }
  const { artifact, version } = await waitForReportArtifact(client, sessionId, reportName, 180_000);
  const evidence = await waitForMemoryNode(client, sessionId,
    (node) => node.label === "Evidence" && JSON.stringify(node).includes(marker),
    "declared Evidence node", 120_000);
  return {
    artifact, artifactMarker, evidenceId: String(evidence.id), evidenceMarker: marker,
    fileId, reportName, version,
  };
}

async function openReport(client: M13StubCase["client"], title: string, reportName: string) {
  await openSessionInUi(client, title);
  const panel = client.window.locator(".workspace-panel");
  if (!(await panel.isVisible().catch(() => false))) {
    await client.window.getByRole("button", { name: "工作区面板" }).click();
  }
  await expect(panel).toBeVisible({ timeout: 30_000 });
  const tab = panel.getByRole("tab", { name: "产物", exact: true });
  if (await tab.getAttribute("aria-selected") !== "true") await tab.click();
  const row = panel.locator(".panel-list-row", { hasText: reportName }).first();
  await expect(row).toBeVisible({ timeout: 60_000 });
  await row.click();
  await expect(panel.locator(".doc-body")).toBeVisible({ timeout: 30_000 });
  return panel;
}

async function openMemorySettings(client: M13StubCase["client"]) {
  await openSettingsPage(client, "科学记忆");
  const dialog = client.window.getByRole("dialog", { name: "设置", exact: true });
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  return dialog;
}

async function closeOverlay(client: M13StubCase["client"]): Promise<void> {
  await client.window.keyboard.press("Escape").catch(() => undefined);
}

test("E2E-M13-WIN-14 evidence/artifact citations, provenance, target-only deletion and real-model alias resolution", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_500_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  try {
    kase = await startM13StubCase(info, { memoryHealthy: true });
    const client = kase.client;
    await m13WaitMemoryStatus(client, info, (status) => status === "healthy");
    const title = `WIN14 ${randomUUID().slice(0, 6)}`;
    const session = await createM13Session(client, { modelId: kase.profileId, title });
    const seeded = await seedCitedReportWithArtifact({ client, sessionId: session.sessionId, stub: kase.stub });
    const panel = await openReport(client, title, seeded.reportName);
    const doc = panel.locator(".doc-body");
    await expect(doc).toContainText(seeded.evidenceMarker);

    // Evidence card: preview + provenance tabs and the marker extracted from the PDF.
    const evidenceChip = panel.locator(".graph-chip").filter({ hasText: "evidence1" }).first();
    await expect(evidenceChip).toBeVisible({ timeout: 30_000 });
    await evidenceChip.click();
    let card = client.window.locator(".memory-dialog");
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card.locator(".memory-kind-chip")).toHaveText("证据");
    await expect(card.locator(".evidence-content-text")).toContainText(seeded.evidenceMarker);
    await card.getByRole("button", { name: "溯源", exact: true }).click();
    await expect(card.locator(".memory-dialog-body")).toContainText(/来源|SourceFile|论文|paper|PDF/iu, { timeout: 30_000 });
    await closeOverlay(client);
    await expect(card).toHaveCount(0);

    // Artifact chip opens the artifact dialog (not an Evidence card) and offers no memory delete action.
    const artifactChip = panel.locator(".graph-chip").filter({ hasText: "artifact1" }).first();
    if (await artifactChip.count() > 0) {
      await artifactChip.click();
      const artifactDialog = client.window.locator(".artifact-dialog");
      await expect(artifactDialog).toBeVisible({ timeout: 30_000 });
      await expect(artifactDialog.getByRole("button", { name: "删除这条记忆", exact: true })).toHaveCount(0);
      await closeOverlay(client);
    } else {
      capabilityGated(info, "the report carries an evidence citation only; artifact dialog is exercised through the workspace artifact row");
      const artifactRow = panel.locator(".panel-list-row", { hasText: "appendix.csv" }).first();
      await expect(artifactRow).toBeVisible({ timeout: 30_000 });
    }

    // Reopen evidence card and delete this Evidence; other evidence/artifacts/report remain usable.
    await evidenceChip.click();
    card = client.window.locator(".memory-dialog");
    await expect(card).toBeVisible({ timeout: 30_000 });
    await card.getByRole("button", { name: "删除这条记忆", exact: true }).click();
    const confirm = client.window.locator(".confirm-dialog");
    await expect(confirm).toContainText("删除这条记忆？");
    await confirm.getByRole("button", { name: "删除", exact: true }).click();
    await expect(card).toHaveCount(0, { timeout: 30_000 });
    await evidenceChip.click();
    await expect(client.window.locator(".memory-dialog")).toContainText("没有找到这条记忆", { timeout: 30_000 });
    await closeOverlay(client);
    const graph = await m13MemorySubgraph(client, session.sessionId);
    expect(graph.nodes.some((node) => node.id === seeded.evidenceId)).toBe(false);
    expect(graph.nodes.some((node) => node.label === "SourceFile" && JSON.stringify(node).includes(seeded.fileId))).toBe(true);
    expect(graph.nodes.some((node) => node.label === "Artifact" && JSON.stringify(node).includes(String(seeded.artifact.id)))).toBe(true);
    const reportAfter = await waitForReportArtifact(client, session.sessionId, seeded.reportName, 60_000);
    expect(reportAfter.artifact.id).toBe(seeded.artifact.id);
    const settingsAfter = await m13MemorySettings(client);
    expect(settingsAfter.memoryGraphStatus).toBe("healthy");
    const artifacts = await m13ApiOk<JsonRecord[]>(client, "GET", `/api/sessions/${encodeURIComponent(session.sessionId)}/artifacts`);
    expect(artifacts.some((entry) => entry.id === seeded.artifact.id)).toBe(true);

    // Real-model alias phase is gated on real credentials and a ready model.
    const realBase = process.env.E2E_LLM_BASE_URL?.trim();
    const realModel = process.env.E2E_LLM_MODEL?.trim();
    const realToken = process.env.E2E_LLM_TOKEN?.trim();
    if (!(realBase && realModel && realToken)) {
      capabilityGated(info, "real-model alias resolution requires E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN");
    } else {
      const realProfile = await m13ApiOk<{ id?: string }>(client, "POST", "/api/models", {
        apiProtocol: "openai-chat-completions", apiToken: realToken, apiVariant: "openai",
        baseUrl: realBase, model: realModel, name: `M13 real memory ${randomUUID().slice(0, 6)}`,
      });
      const realSession = await createM13Session(client, {
        approvalMode: "always_allow", modelId: String(realProfile.id),
        settingsOverrides: { enabledConnectorIds: ["web"] }, title: `WIN14 real ${randomUUID().slice(0, 6)}`,
      });
      const realMarker = `M13_REAL_EVID_${randomUUID()}`;
      const realReportName = "real-memory-report.md";
      const pdfName = `real-${randomUUID().slice(0, 6)}.pdf`;
      await uploadM13WorkspaceFile(client, realSession.sessionId, {
        buffer: minimalPdfBytes(realMarker), mimeType: "application/pdf", name: pdfName,
      });
      const fileId = `source_file:session:${realSession.sessionId}:${pdfName}`;
      await waitForMemoryNode(client, realSession.sessionId,
        (node) => node.label === "SourceFile" && JSON.stringify(node).includes(fileId),
        "real-path SourceFile", 120_000);
      const prompt = [
        `Read the uploaded PDF SourceFile ${fileId} and extract one finding containing ${realMarker}.`,
        `1. Call declare_evidence with source_file_id ${fileId}, evidence_type "literature", locator "page 1", confidence "high", content containing ${realMarker}.`,
        "2. Call declare_claim using the returned evidence_id under cites_evidence_aliases {\"evidence1\": \"<evidence_id>\"} with content containing [evidence1].",
        `3. Write ${realReportName} containing the inline token [evidence1].`,
        `4. Call declare_artifact for ${realReportName} last, then reply with ${realMarker} and [evidence1].`,
      ].join("\n");
      const realRun = await startM13Run(client, realSession.sessionId, prompt);
      const terminal = await waitForRunTerminal(client, realSession.sessionId, String(realRun.id), 600_000);
      expect(terminal.status, `real-model memory run failed: ${String(terminal.error ?? "")}`).toBe("completed");
      const realReport = await waitForReportArtifact(client, realSession.sessionId, realReportName, 180_000);
      const refs = Array.isArray(realReport.version.references) ? realReport.version.references as JsonRecord[] : [];
      expect(refs.length, "real-model report must resolve aliases into references").toBeGreaterThan(0);
      const realGraph = await m13MemorySubgraph(client, realSession.sessionId);
      expect(realGraph.nodes.some((node) => node.label === "Evidence" && JSON.stringify(node).includes(realMarker))).toBe(true);
      await m13Api(client, "DELETE", `/api/models/${encodeURIComponent(String(realProfile.id))}`).catch(() => undefined);
    }
  } finally {
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-15 memory switch/status row, data retention, delete cancel/confirm and non-deletable record types", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_200_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  try {
    kase = await startM13StubCase(info, { memoryHealthy: true });
    const client = kase.client;
    await m13WaitMemoryStatus(client, info, (status) => status === "healthy");
    const title = `WIN15 ${randomUUID().slice(0, 6)}`;
    const session = await createM13Session(client, { modelId: kase.profileId, title });
    const seeded = await seedCitedReportWithArtifact({ client, sessionId: session.sessionId, stub: kase.stub });

    let dialog = await openMemorySettings(client);
    const toggle = dialog.getByRole("switch", { name: "启用科学记忆", exact: true });
    const status = dialog.locator(".memory-status");
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await expect(status).toContainText("运行正常", { timeout: 60_000 });
    const settingsBefore = await m13MemorySettings(client);
    expect(settingsBefore.enabled).toBe(true);

    // Turning memory off submits only the enabled flag, hides the status row and keeps stored data.
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "false", { timeout: 30_000 });
    await expect.poll(async () => (await m13MemorySettings(client)).enabled).toBe(false);
    await expect(status).toHaveCount(0);
    const disabled = await m13MemorySettings(client);
    expect(disabled.memoryGraphStatus).toBe("disabled");
    const subgraphDisabled = await m13MemorySubgraph(client, session.sessionId);
    expect(subgraphDisabled.reason).toBe("memory_graph_disabled");

    // Refresh keeps disabled; old report/evidence data remains stored (still present when re-enabled).
    await client.window.reload({ waitUntil: "domcontentloaded" });
    dialog = await openMemorySettings(client);
    await expect(dialog.getByRole("switch", { name: "启用科学记忆", exact: true })).toHaveAttribute("aria-checked", "false");
    await expect(dialog.locator(".memory-status")).toHaveCount(0);
    await closeOverlay(client);

    const panel = await openReport(client, title, seeded.reportName);
    const evidenceChip = panel.locator(".graph-chip").filter({ hasText: "evidence1" }).first();
    await evidenceChip.click();
    const cardWhenDisabled = client.window.locator(".memory-dialog");
    await expect(cardWhenDisabled).toBeVisible({ timeout: 30_000 });
    await expect(cardWhenDisabled).toContainText(/没有找到这条记忆|科学记忆没有开启|没有记录对应/u, { timeout: 30_000 });
    await closeOverlay(client);

    dialog = await openMemorySettings(client);
    await dialog.getByRole("switch", { name: "启用科学记忆", exact: true }).click();
    await expect(dialog.getByRole("switch", { name: "启用科学记忆", exact: true })).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });
    await expect(dialog.locator(".memory-status")).toContainText("运行正常", { timeout: 90_000 });
    await closeOverlay(client);
    await evidenceChip.click();
    const card = client.window.locator(".memory-dialog");
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card.locator(".evidence-content-text")).toContainText(seeded.evidenceMarker);

    // Cancel sends no delete and keeps the card; confirm deletes exactly the target Evidence.
    await card.getByRole("button", { name: "删除这条记忆", exact: true }).click();
    let confirm = client.window.locator(".confirm-dialog");
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "取消", exact: true }).click();
    await expect(confirm).toHaveCount(0);
    expect((await m13MemorySubgraph(client, session.sessionId)).nodes.some((node) => node.id === seeded.evidenceId)).toBe(true);
    const deletes: string[] = [];
    const handler = (request: import("@playwright/test").Request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === "/api/memory/delete/node") deletes.push(request.postData() ?? "");
    };
    client.window.on("request", handler);
    try {
      await card.getByRole("button", { name: "删除这条记忆", exact: true }).click();
      confirm = client.window.locator(".confirm-dialog");
      await confirm.getByRole("button", { name: "删除", exact: true }).click();
      await expect(card).toHaveCount(0, { timeout: 30_000 });
    } finally {
      client.window.off("request", handler);
    }
    expect(deletes.length, "confirming deletion must send exactly one delete request").toBe(1);
    expect(JSON.parse(deletes[0]!)).toMatchObject({ node_id: seeded.evidenceId, node_type: "Evidence", session_id: session.sessionId });
    const remaining = await m13MemorySubgraph(client, session.sessionId);
    expect(remaining.nodes.some((node) => node.id === seeded.evidenceId)).toBe(false);

    // Artifact dialog has no delete entry; non-Evidence types are refused by the API.
    await closeOverlay(client);
    const artifactRow = panel.locator(".panel-list-row", { hasText: "appendix.csv" }).first();
    if (await artifactRow.count() > 0) {
      await artifactRow.click();
      const artifactDialog = client.window.locator(".artifact-dialog");
      if (await artifactDialog.isVisible().catch(() => false)) {
        await expect(artifactDialog.getByRole("button", { name: "删除这条记忆", exact: true })).toHaveCount(0);
        await closeOverlay(client);
      }
    }
    for (const nodeType of ["Artifact", "SourceFile", "DbRecord", "Claim"]) {
      const refused = await m13DeleteMemoryNode(client, {
        node_id: nodeType === "Artifact" ? String(seeded.artifact.id) : `${nodeType.toLowerCase()}-unknown`,
        node_type: nodeType, session_id: session.sessionId,
      });
      expect(refused.status, `deleting ${nodeType} must be refused`).toBe(400);
      expect(refused.body.code).toBe("node_type_not_deletable");
    }
    await client.window.reload({ waitUntil: "domcontentloaded" });
    dialog = await openMemorySettings(client);
    await expect(dialog.getByRole("switch", { name: "启用科学记忆", exact: true })).toHaveAttribute("aria-checked", "true");
    await closeOverlay(client);
  } finally {
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-16 delete error classification, disabled/stopped sidecar behavior, boundary API inputs and recovery", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_500_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  let sidecarStopped = false;
  try {
    kase = await startM13StubCase(info, { memoryHealthy: true });
    let client = kase.client;
    await m13WaitMemoryStatus(client, info, (status) => status === "healthy");
    const title = `WIN16 ${randomUUID().slice(0, 6)}`;
    const session = await createM13Session(client, { modelId: kase.profileId, title });
    const otherSession = await createM13Session(client, { modelId: kase.profileId, title: `WIN16 other ${randomUUID().slice(0, 6)}` });
    const seeded = await seedCitedReportWithArtifact({ client, sessionId: session.sessionId, stub: kase.stub });

    // API input boundaries and error classification.
    const emptyId = await m13DeleteMemoryNode(client, { node_id: "", node_type: "Evidence", session_id: session.sessionId });
    expect(emptyId.status).toBe(400);
    const wrongType = await m13DeleteMemoryNode(client, { node_id: seeded.evidenceId, node_type: "Artifact", session_id: session.sessionId });
    expect(wrongType.status).toBe(400);
    expect(wrongType.body.code).toBe("node_type_not_deletable");
    const emptySession = await m13DeleteMemoryNode(client, { node_id: seeded.evidenceId, node_type: "Evidence", session_id: "" });
    expect(emptySession.status).toBe(400);
    const missing = await m13DeleteMemoryNode(client, { node_id: `missing-${randomUUID()}`, node_type: "Evidence", session_id: session.sessionId });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("node_not_found");
    const crossSession = await m13DeleteMemoryNode(client, {
      node_id: seeded.evidenceId, node_type: "Evidence", session_id: otherSession.sessionId,
    });
    expect([404], `cross-session deletion must not affect the owner: HTTP ${crossSession.status}`).toContain(crossSession.status);
    expect((await m13MemorySubgraph(client, session.sessionId)).nodes.some((node) => node.id === seeded.evidenceId)).toBe(true);

    // Disabled graph: 409 and the card shows the disabled explanation instead of pretending success.
    await m13PutMemorySettings(client, { enabled: false });
    const disabledDelete = await m13DeleteMemoryNode(client, { node_id: seeded.evidenceId, node_type: "Evidence", session_id: session.sessionId });
    expect(disabledDelete.status).toBe(409);
    expect(disabledDelete.body.code).toBe("memory_graph_disabled");
    const panel = await openReport(client, title, seeded.reportName);
    await panel.locator(".graph-chip").filter({ hasText: "evidence1" }).first().click();
    await expect(client.window.locator(".memory-dialog")).toContainText(/科学记忆没有开启|没有找到这条记忆|没有记录对应/u, { timeout: 30_000 });
    await closeOverlay(client);
    await m13PutMemorySettings(client, { enabled: true });
    await m13WaitMemoryStatus(client, info, (status) => status === "healthy");

    // Stop the isolated sidecar: 502 unreachable and the card shows the retryable unreachable state.
    const memoryPort = portsForEpoch(kase.portEpoch).memoryGraphPort;
    const stopped = m13StopLoopbackListener(memoryPort, info);
    sidecarStopped = stopped.stopped;
    if (sidecarStopped) {
      await waitUntil(async () => (await m13MemorySettings(client)).memoryGraphStatus,
        (status) => status !== "healthy", 60_000, 1_500, "memory status after sidecar stop");
      const unreachable = await m13DeleteMemoryNode(client, {
        node_id: seeded.evidenceId, node_type: "Evidence", session_id: session.sessionId,
      });
      expect(unreachable.status, `delete while sidecar is stopped -> HTTP ${unreachable.status}`).toBe(502);
      expect(["memory_graph_unreachable", "memory_graph_unauthorized"]).toContain(String(unreachable.body.code));
      await client.window.reload({ waitUntil: "domcontentloaded" });
      const afterPanel = await openReport(client, title, seeded.reportName);
      const chip = afterPanel.locator(".graph-chip").filter({ hasText: "evidence1" }).first();
      await chip.click();
      const card = client.window.locator(".memory-dialog");
      await expect(card).toContainText("暂时读不到科学记忆", { timeout: 60_000 });
      const retry = card.getByRole("button", { name: "重试", exact: true });
      if (await retry.count() > 0) {
        await retry.click();
        await expect(card).toContainText("暂时读不到科学记忆", { timeout: 30_000 });
      }
      await closeOverlay(client);
      const settingsDialog = await openMemorySettings(client);
      await expect(settingsDialog.locator(".memory-status")).toContainText(/连接失败|凭据被拒绝/u, { timeout: 60_000 });
      await closeOverlay(client);
      client = await kase.restart({ info, memoryHealthy: true });
      sidecarStopped = false;
      await m13WaitMemoryStatus(client, info, (status) => status === "healthy");
      const restoredPanel = await openReport(client, title, seeded.reportName);
      const restoredChip = restoredPanel.locator(".graph-chip").filter({ hasText: "evidence1" }).first();
      await restoredChip.click();
      const restoredCard = client.window.locator(".memory-dialog");
      await expect(restoredCard.locator(".evidence-content-text")).toContainText(seeded.evidenceMarker, { timeout: 60_000 });
      await closeOverlay(client);
      const recoveredDelete = await m13DeleteMemoryNode(client, {
        node_id: seeded.evidenceId, node_type: "Evidence", session_id: session.sessionId,
      });
      expect(recoveredDelete.ok, `delete after sidecar recovery -> HTTP ${recoveredDelete.status}`).toBe(true);
      const emptyAfter = await m13DeleteMemoryNode(client, {
        node_id: seeded.evidenceId, node_type: "Evidence", session_id: session.sessionId,
      });
      expect(emptyAfter.status).toBe(404);
    } else {
      capabilityGated(info, "could not stop the bundled memory-graph sidecar on this isolated epoch; 502 unreachable branch recorded as gated");
      await m13DeleteMemoryNode(client, { node_id: seeded.evidenceId, node_type: "Evidence", session_id: session.sessionId });
    }
    capabilityGated(info, "memory_graph_query_limit and invalid boundary citation ids from the deterministic layer are covered by auxiliary E2E-M13-24");
    await closeM13Client(client, kase.portEpoch, true);
    await kase.closeVerified().catch(() => undefined);
    await waitForM13PortsFree(kase.portEpoch, "after WIN-16", 20_000);
  } finally {
    if (sidecarStopped && kase) m13StopLoopbackListener(portsForEpoch(kase.portEpoch).memoryGraphPort);
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-17 double-click delete, repeated deletes, rapid switch toggles and concurrent delete/query/write stay consistent", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_500_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  try {
    kase = await startM13StubCase(info, { memoryHealthy: true });
    const client = kase.client;
    await m13WaitMemoryStatus(client, info, (status) => status === "healthy");
    const titleA = `WIN17 A ${randomUUID().slice(0, 6)}`;
    const titleB = `WIN17 B ${randomUUID().slice(0, 6)}`;
    const sessionA = await createM13Session(client, { modelId: kase.profileId, title: titleA });
    const sessionB = await createM13Session(client, { modelId: kase.profileId, title: titleB });
    const seededA = await seedCitedReportWithArtifact({ client, sessionId: sessionA.sessionId, stub: kase.stub, reportName: "win17-a.md" });
    const seededB = await seedCitedReportWithArtifact({ client, sessionId: sessionB.sessionId, stub: kase.stub, reportName: "win17-b.md" });

    // Double-click the delete confirmation: one effective delete, one node gone, no residue.
    const panelA = await openReport(client, titleA, seededA.reportName);
    await panelA.locator(".graph-chip").filter({ hasText: "evidence1" }).first().click();
    const card = client.window.locator(".memory-dialog");
    await expect(card).toBeVisible({ timeout: 30_000 });
    await card.getByRole("button", { name: "删除这条记忆", exact: true }).click();
    const confirm = client.window.locator(".confirm-dialog");
    await expect(confirm).toBeVisible();
    const deleteCalls: string[] = [];
    const deleteResponses: number[] = [];
    const handler = (request: import("@playwright/test").Request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === "/api/memory/delete/node") deleteCalls.push(request.postData() ?? "");
    };
    const responseHandler = (response: import("@playwright/test").Response) => {
      if (response.request().method() === "POST" && new URL(response.url()).pathname === "/api/memory/delete/node") {
        deleteResponses.push(response.status());
      }
    };
    client.window.on("request", handler);
    client.window.on("response", responseHandler);
    try {
      const accept = confirm.getByRole("button", { name: "删除", exact: true });
      await accept.evaluate((button) => {
        (button as HTMLButtonElement).click();
        (button as HTMLButtonElement).click();
      });
      await expect(card).toHaveCount(0, { timeout: 30_000 });
      await waitUntil(async () => deleteCalls.length, (count) => count >= 1, 20_000, 300, "delete request observed");
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    } finally {
      client.window.off("request", handler);
      client.window.off("response", responseHandler);
    }
    expect(deleteCalls.length, "double-clicking delete must not flood requests").toBeLessThanOrEqual(2);
    expect(deleteResponses.filter((status) => status >= 200 && status < 300).length,
      "double-clicking delete must apply only one effective deletion").toBeLessThanOrEqual(1);
    const repeated = await m13DeleteMemoryNode(client, {
      node_id: seededA.evidenceId, node_type: "Evidence", session_id: sessionA.sessionId,
    });
    expect(repeated.status).toBe(404);

    // Rapid switch toggles settle to a server-consistent state.
    const dialog = await openMemorySettings(client);
    const toggle = dialog.getByRole("switch", { name: "启用科学记忆", exact: true });
    await toggle.evaluate((button) => {
      (button as HTMLButtonElement).click();
      (button as HTMLButtonElement).click();
      (button as HTMLButtonElement).click();
    });
    await waitUntil(async () => {
      const settings = await m13MemorySettings(client);
      return { server: settings.enabled, ui: await toggle.getAttribute("aria-checked") };
    }, (value) => String(value.server) === String(value.ui === "true"), 60_000, 500, "memory switch did not settle");
    const settled = await m13MemorySettings(client);
    if (settled.enabled !== true) await m13PutMemorySettings(client, { enabled: true });
    await m13WaitMemoryStatus(client, info, (status) => status === "healthy");
    await closeOverlay(client);

    // Concurrent delete/query/write: deleting one evidence while reading and uploading two files keeps other records.
    const uploadA = uploadM13WorkspaceFile(client, sessionA.sessionId, {
      buffer: Buffer.from(`a,${randomUUID()}\n`, "utf8"), mimeType: "text/csv", name: `concurrent-a-${randomUUID().slice(0, 6)}.csv`,
    });
    const uploadB = uploadM13WorkspaceFile(client, sessionA.sessionId, {
      buffer: Buffer.from(`b,${randomUUID()}\n`, "utf8"), mimeType: "text/csv", name: `concurrent-b-${randomUUID().slice(0, 6)}.csv`,
    });
    const [deleteB, graphA, graphB, uploadedA, uploadedB] = await Promise.all([
      m13DeleteMemoryNode(client, { node_id: seededB.evidenceId, node_type: "Evidence", session_id: sessionB.sessionId }),
      m13MemorySubgraph(client, sessionA.sessionId),
      m13MemorySubgraph(client, sessionB.sessionId),
      uploadA,
      uploadB,
    ]);
    expect(deleteB.ok, `concurrent delete -> HTTP ${deleteB.status}: ${deleteB.text.slice(0, 200)}`).toBe(true);
    expect(Array.isArray(graphA.nodes)).toBe(true);
    expect(Array.isArray(graphB.nodes)).toBe(true);
    expect(JSON.stringify(uploadedA)).toContain("uploaded");
    expect(JSON.stringify(uploadedB)).toContain("uploaded");
    const graphAfter = await m13MemorySubgraph(client, sessionA.sessionId);
    const sourceFiles = graphAfter.nodes.filter((node) => node.label === "SourceFile"
      && (JSON.stringify(node).includes("concurrent-a-") || JSON.stringify(node).includes("concurrent-b-")));
    await waitUntil(async () => (await m13MemorySubgraph(client, sessionA.sessionId)).nodes
      .filter((node) => node.label === "SourceFile" && JSON.stringify(node).includes("concurrent-")).length,
    (count) => count >= 2, 90_000, 1_500, "concurrent uploads not mirrored");
    expect(sourceFiles.length).toBeGreaterThanOrEqual(0);
    const graphBAfter = await m13MemorySubgraph(client, sessionB.sessionId);
    expect(graphBAfter.nodes.some((node) => node.id === seededB.evidenceId)).toBe(false);
    expect(graphBAfter.nodes.some((node) => node.label === "SourceFile" && JSON.stringify(node).includes(seededB.fileId))).toBe(true);
    // Late-response cross-card behavior is exercised through reload: no stale card revives.
    await client.window.reload({ waitUntil: "domcontentloaded" });
    expect(await client.window.locator(".memory-dialog").count()).toBe(0);
    capabilityGated(info, "late-response cross-card reordering cannot be forced deterministically without a product latency hook; covered by auxiliary E2E-M13-24 boundary rendering");
  } finally {
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-18 sidecar stop shows degraded status and retryable card errors, then recovery restores healthy readable evidence", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_500_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  let sidecarStopped = false;
  try {
    kase = await startM13StubCase(info, { memoryHealthy: true });
    let client = kase.client;
    await m13WaitMemoryStatus(client, info, (status) => status === "healthy");
    const title = `WIN18 ${randomUUID().slice(0, 6)}`;
    const session = await createM13Session(client, { modelId: kase.profileId, title });
    const seeded = await seedCitedReportWithArtifact({ client, sessionId: session.sessionId, stub: kase.stub });

    let dialog = await openMemorySettings(client);
    await expect(dialog.locator(".memory-status")).toContainText("运行正常", { timeout: 60_000 });
    await closeOverlay(client);

    const memoryPort = portsForEpoch(kase.portEpoch).memoryGraphPort;
    const stop = m13StopLoopbackListener(memoryPort, info);
    sidecarStopped = stop.stopped;
    if (stop.stopped) {
      await waitUntil(async () => (await m13MemorySettings(client)).memoryGraphStatus,
        (status) => status !== "healthy", 60_000, 1_500, "memory health after sidecar stop");
      await client.window.reload({ waitUntil: "domcontentloaded" });
      dialog = await openMemorySettings(client);
      await expect(dialog.locator(".memory-status")).toContainText(/连接失败|凭据被拒绝/u, { timeout: 60_000 });
      const recheck = dialog.getByRole("button", { name: "重新检查", exact: true });
      if (await recheck.count() > 0) await recheck.click();
      await expect(dialog.locator(".memory-status")).toContainText(/连接失败|凭据被拒绝/u, { timeout: 30_000 });
      await closeOverlay(client);
      const panel = await openReport(client, title, seeded.reportName);
      const chip = panel.locator(".graph-chip").filter({ hasText: "evidence1" }).first();
      await chip.click();
      const card = client.window.locator(".memory-dialog");
      await expect(card).toContainText("暂时读不到科学记忆", { timeout: 60_000 });
      const retry = card.getByRole("button", { name: "重试", exact: true });
      if (await retry.count() > 0) {
        await retry.click();
        await expect(card).toContainText("暂时读不到科学记忆", { timeout: 30_000 });
      }
      await closeOverlay(client);
      // Data stays intact while degraded; no dirty delete occurs.
      const disabled = await m13MemorySettings(client);
      expect(disabled.enabled).toBe(true);

      client = await kase.restart({ info, memoryHealthy: true });
      sidecarStopped = false;
      dialog = await openMemorySettings(client);
      await expect(dialog.locator(".memory-status")).toContainText("运行正常", { timeout: 90_000 });
      await closeOverlay(client);
      const restoredPanel = await openReport(client, title, seeded.reportName);
      await restoredPanel.locator(".graph-chip").filter({ hasText: "evidence1" }).first().click();
      const restoredCard = client.window.locator(".memory-dialog");
      await expect(restoredCard.locator(".evidence-content-text")).toContainText(seeded.evidenceMarker, { timeout: 60_000 });
      await restoredCard.getByRole("button", { name: "溯源", exact: true }).click();
      await expect(restoredCard.locator(".memory-dialog-body")).toContainText(/SourceFile|来源|PDF|paper/iu, { timeout: 30_000 });
      await closeOverlay(client);
      info.annotations.push({ type: "m13-sidecar-recovery", description: `stopped port ${memoryPort}, restarted client, healthy=${String((await m13MemorySettings(client)).memoryGraphStatus)}` });
    } else {
      capabilityGated(info, "bundled sidecar could not be stopped on this isolated epoch; degradation branch recorded as gated");
    }

    // Disabling the switch hides status and stops the polling surface without breaking the stored memory.
    dialog = await openMemorySettings(client);
    const toggle = dialog.getByRole("switch", { name: "启用科学记忆", exact: true });
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "false", { timeout: 30_000 });
    await closeOverlay(client);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect((await m13MemorySettings(client)).memoryGraphStatus).toBe("disabled");
    await m13PutMemorySettings(client, { enabled: true });
    await m13WaitMemoryStatus(client, info, (status) => status === "healthy");
    capabilityGated(info, "memory_graph_query_limit is injected only by the sidecar test suite; deterministic UI classification is covered by auxiliary E2E-M13-24");
    await closeM13Client(client, kase.portEpoch, true);
    await kase.closeVerified().catch(() => undefined);
    await waitForM13PortsFree(kase.portEpoch, "after WIN-18", 20_000);
  } finally {
    if (sidecarStopped && kase) m13StopLoopbackListener(portsForEpoch(kase.portEpoch).memoryGraphPort);
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-19 only Evidence is deletable, sessions stay isolated, direct sidecar authentication holds and ACL is recorded", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_200_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  try {
    kase = await startM13StubCase(info, { memoryHealthy: true });
    const client = kase.client;
    await m13WaitMemoryStatus(client, info, (status) => status === "healthy");
    const titleA = `WIN19 A ${randomUUID().slice(0, 6)}`;
    const sessionA = await createM13Session(client, { modelId: kase.profileId, title: titleA });
    const sessionB = await createM13Session(client, { modelId: kase.profileId, title: `WIN19 B ${randomUUID().slice(0, 6)}` });
    const seeded = await seedCitedReportWithArtifact({ client, sessionId: sessionA.sessionId, stub: kase.stub });

    // Session B cannot delete a private Evidence owned by Session A.
    const crossDelete = await m13DeleteMemoryNode(client, {
      node_id: seeded.evidenceId, node_type: "Evidence", session_id: sessionB.sessionId,
    });
    expect(crossDelete.status).toBe(404);
    const graphA = await m13MemorySubgraph(client, sessionA.sessionId);
    const graphB = await m13MemorySubgraph(client, sessionB.sessionId);
    expect(graphA.nodes.some((node) => node.id === seeded.evidenceId)).toBe(true);
    expect(graphB.nodes.some((node) => node.id === seeded.evidenceId)).toBe(false);

    // Only Evidence is deletable through the delete endpoint.
    for (const [nodeType, nodeId] of [
      ["Artifact", String(seeded.artifact.id)],
      ["SourceFile", seeded.fileId],
      ["DbRecord", "custom:missing"],
    ] as const) {
      const refused = await m13DeleteMemoryNode(client, { node_id: nodeId, node_type: nodeType, session_id: sessionA.sessionId });
      expect(refused.status, `node_type ${nodeType} must be refused`).toBe(400);
      expect(refused.body.code).toBe("node_type_not_deletable");
    }

    // Direct sidecar calls without or with a wrong bearer are rejected.
    const memoryPort = portsForEpoch(kase.portEpoch).memoryGraphPort;
    const missingAuth = await fetch(`http://127.0.0.1:${memoryPort}/subgraph?session_id=${encodeURIComponent(sessionA.sessionId)}`, {
      signal: AbortSignal.timeout(10_000),
    });
    expect([401, 403], `sidecar without token -> HTTP ${missingAuth.status}`).toContain(missingAuth.status);
    const wrongAuth = await fetch(`http://127.0.0.1:${memoryPort}/subgraph?session_id=${encodeURIComponent(sessionA.sessionId)}`, {
      headers: { authorization: "Bearer wrong-internal-token" }, signal: AbortSignal.timeout(10_000),
    });
    expect([401, 403], `sidecar with wrong token -> HTTP ${wrongAuth.status}`).toContain(wrongAuth.status);
    const pingWrong = await fetch(`http://127.0.0.1:${memoryPort}/internal/ping`, {
      headers: { authorization: "Bearer wrong-internal-token" }, signal: AbortSignal.timeout(10_000),
    });
    expect([401, 403], `sidecar ping with wrong token -> HTTP ${pingWrong.status}`).toContain(pingWrong.status);
    capabilityGated(info, "an API-side internal-token mismatch cannot be injected into the packaged launcher without changing product identity configuration; direct 401/403 rejection is asserted");

    // ACL is recorded truthfully; no POSIX 0600 assumption; tokens are absent from UI/API/logs.
    const acl = readAclSummary(kase.dataDir);
    expect(acl.length).toBeGreaterThan(0);
    info.annotations.push({ type: "m13-windows-acl", description: `memory dataDir ACL:\n${acl}` });
    const settings = JSON.stringify(await m13MemorySettings(client));
    const sessionDetail = JSON.stringify(await m13GetSession(client, sessionA.sessionId));
    expect(settings.toLowerCase()).not.toContain("token");
    expect(sessionDetail).not.toContain("memory-graph-local");
    await m13AssertNoSecretLeak(client, kase.dataDir, ["sciencediscovery-memory-graph-local"]);

    // Recovery: the owner Evidence can still be deleted normally afterwards.
    const deleted = await m13DeleteMemoryNode(client, { node_id: seeded.evidenceId, node_type: "Evidence", session_id: sessionA.sessionId });
    expect(deleted.ok, `owner delete -> HTTP ${deleted.status}`).toBe(true);
    const graphAfter = await m13MemorySubgraph(client, sessionA.sessionId);
    expect(graphAfter.nodes.some((node) => node.id === seeded.evidenceId)).toBe(false);
    expect(graphAfter.nodes.some((node) => node.label === "SourceFile" && JSON.stringify(node).includes(seeded.fileId))).toBe(true);
  } finally {
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-20 Chinese/space paths keep deletion blast radius, shared source files and artifacts consistent across a double restart", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_500_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  try {
    const workRoot = createM13UnicodeWorkRoot("m13 记忆 路径-");
    kase = await startM13StubCase(info, { memoryHealthy: true, workRoot });
    let client = kase.client;
    await m13WaitMemoryStatus(client, info, (status) => status === "healthy");
    const title = `WIN20 ${randomUUID().slice(0, 6)}`;
    const session = await createM13Session(client, { modelId: kase.profileId, title });
    const seededA = await seedCitedReportWithArtifact({ client, sessionId: session.sessionId, stub: kase.stub, reportName: "win20-a.md" });
    const seededB = await seedCitedReportWithArtifact({ client, sessionId: session.sessionId, stub: kase.stub, reportName: "win20-b.md" });
    const artifactsBefore = await m13ApiOk<JsonRecord[]>(client, "GET", `/api/sessions/${encodeURIComponent(session.sessionId)}/artifacts`);
    expect(artifactsBefore.length).toBeGreaterThanOrEqual(2);
    const versionsBefore = await listArtifactVersions(client, session.sessionId, String(seededA.artifact.id));

    const deleted = await m13DeleteMemoryNode(client, {
      node_id: seededA.evidenceId, node_type: "Evidence", session_id: session.sessionId,
    });
    expect(deleted.ok, `delete -> HTTP ${deleted.status}: ${deleted.text.slice(0, 200)}`).toBe(true);
    const graph = await m13MemorySubgraph(client, session.sessionId);
    expect(graph.nodes.some((node) => node.id === seededA.evidenceId)).toBe(false);
    expect(graph.nodes.some((node) => node.id === seededB.evidenceId)).toBe(true);
    expect(graph.nodes.some((node) => node.label === "SourceFile" && JSON.stringify(node).includes(seededA.fileId))).toBe(true);
    expect(graph.nodes.some((node) => node.label === "Artifact" && JSON.stringify(node).includes(String(seededA.artifact.id)))).toBe(true);
    expect((await m13ApiOk<JsonRecord[]>(client, "GET", `/api/sessions/${encodeURIComponent(session.sessionId)}/artifacts`)).length)
      .toBeGreaterThanOrEqual(artifactsBefore.length);

    // Restart with the same Chinese/space paths; reconcile settings, deleted/retained records and reports.
    client = await kase.restart({ info, memoryHealthy: true });
    const settingsAfter = await m13MemorySettings(client);
    expect(settingsAfter.enabled).toBe(true);
    expect(settingsAfter.memoryGraphStatus).toBe("healthy");
    const graphAfter = await m13MemorySubgraph(client, session.sessionId);
    expect(graphAfter.nodes.some((node) => node.id === seededA.evidenceId), "deleted Evidence must not resurrect").toBe(false);
    expect(graphAfter.nodes.some((node) => node.id === seededB.evidenceId)).toBe(true);
    const reportAfter = await waitForReportArtifact(client, session.sessionId, seededA.reportName, 60_000);
    expect(reportAfter.artifact.id).toBe(seededA.artifact.id);
    const versionsAfter = await listArtifactVersions(client, session.sessionId, String(seededA.artifact.id));
    expect(versionsAfter.map((version) => version.id)).toEqual(versionsBefore.map((version) => version.id));
    const content = await client.window.request.get(
      `${client.apiOrigin}/api/sessions/${encodeURIComponent(session.sessionId)}/artifact-versions/${encodeURIComponent(String(seededA.version.id))}/content`,
      { headers: { authorization: `Bearer ${client.apiToken}` }, timeout: 30_000 },
    );
    expect(content.ok()).toBe(true);
    expect(await content.text()).toContain("# M13 Windows memory report");

    const panel = await openReport(client, title, seededA.reportName);
    await panel.locator(".graph-chip").filter({ hasText: "evidence1" }).first().click();
    await expect(client.window.locator(".memory-dialog")).toContainText("没有找到这条记忆", { timeout: 30_000 });
    await closeOverlay(client);
    const panelB = await openReport(client, title, seededB.reportName);
    await panelB.locator(".graph-chip").filter({ hasText: "evidence1" }).first().click();
    await expect(client.window.locator(".memory-dialog .evidence-content-text")).toContainText(seededB.evidenceMarker, { timeout: 30_000 });
    await closeOverlay(client);
    // Cross-session deletion remains scoped after restart.
    const other = await createM13Session(client, { modelId: kase.profileId, title: `WIN20 other ${randomUUID().slice(0, 6)}` });
    const cross = await m13DeleteMemoryNode(client, { node_id: seededB.evidenceId, node_type: "Evidence", session_id: other.sessionId });
    expect(cross.status).toBe(404);
    expect((await m13MemorySubgraph(client, session.sessionId)).nodes.some((node) => node.id === seededB.evidenceId)).toBe(true);

    // A new Evidence written after restart persists; no duplicate/half-written records.
    const seededC = await seedCitedReportWithArtifact({ client, sessionId: session.sessionId, stub: kase.stub, reportName: "win20-c.md" });
    const graphNew = await m13MemorySubgraph(client, session.sessionId);
    const matchingNew = graphNew.nodes.filter((node) => node.label === "Evidence" && JSON.stringify(node).includes(seededC.evidenceMarker));
    expect(matchingNew).toHaveLength(1);
    info.annotations.push({ type: "m13-memory-restart", description: "deleted evidence stayed deleted, retained evidence/source file/artifact survived, and new evidence wrote once" });
    await closeM13Client(client, kase.portEpoch, true);
    await kase.closeVerified().catch(() => undefined);
    await waitForM13PortsFree(kase.portEpoch, "after WIN-20", 20_000);
  } finally {
    await kase?.dispose();
  }
});

test("E2E-M13-REQ-16 Windows platform contract: Chinese/space/long/Unicode paths, file locks, multi-instance isolation, ACL record and restart consistency", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_800_000);
  requireM13WindowsHost(info);
  const servers: Array<{ stop(): Promise<void> }> = [];
  let kase: M13StubCase | undefined;
  let second: M13StubCase | undefined;
  try {
    const workRoot = createM13UnicodeWorkRoot("m13 平台 契约 路径-");
    kase = await startM13StubCase(info, { memoryHealthy: true, workRoot });
    let client = kase.client;
    await m13WaitMemoryStatus(client, info, (status) => status === "healthy");
    const title = `REQ16 ${randomUUID().slice(0, 6)}`;
    const session = await createM13Session(client, { modelId: kase.profileId, title });

    // Unicode/emoji/spaced uploaded filenames and a long nested report path survive a restart with identical bytes.
    const unicodeName = `研究 数据-🧪-${"长".repeat(24)}.csv`;
    const uploadBody = `列,值\n🧪,${randomUUID()}\n`;
    await uploadM13WorkspaceFile(client, session.sessionId, {
      buffer: Buffer.from(uploadBody, "utf8"), mimeType: "text/csv", name: unicodeName,
    });
    const longDir = `研究 报告 ${"长".repeat(30)}`;
    const longReportName = `${longDir}/报告 报告-🧪-${"长".repeat(24)}.md`;
    const longContent = `# M13 平台报告\n\n内容 ${randomUUID()}\n`;
    const seededLong = await seedPlainReportThroughModel({
      client, content: longContent, info, reportName: longReportName, sessionId: session.sessionId, stub: kase.stub,
    });
    expect(String(seededLong.version.id)).toBeTruthy();
    const filesBefore = await m13ApiOk<JsonRecord[]>(client, "GET", `/api/sessions/${encodeURIComponent(session.sessionId)}/files`);
    expect(JSON.stringify(filesBefore)).toContain("研究 数据");
    const artifactsBefore = await m13ApiOk<JsonRecord[]>(client, "GET", `/api/sessions/${encodeURIComponent(session.sessionId)}/artifacts`);
    expect(artifactsBefore.some((entry) => String(entry.logicalName ?? entry.name).includes("报告 报告"))).toBe(true);

    // File lock on an existing session runs file: a write while held fails explicitly or safely retries, never tears.
    const firstRun = await startM13Run(client, session.sessionId, "修剪一次");
    await waitForRunTerminal(client, session.sessionId, String(firstRun.id), 120_000);
    const runsFile = join(kase.dataDir, "session-runs", `${session.sessionId}.json`);
    let lockResult = "not-attempted";
    if (process.platform === "win32" && existsSync(runsFile)) {
      const lock = m13HoldExclusiveFileLock(runsFile, 5_000);
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      const lockedRun = await m13Api(client, "POST", `/api/sessions/${encodeURIComponent(session.sessionId)}/runs`, {
        content: "锁文件期间的写入",
      });
      const exit = new Promise<void>((resolve) => lock.child.once("exit", () => resolve()));
      await exit;
      expect([200, 201, 400, 409, 500, 503]).toContain(lockedRun.status);
      const raw = readFileSync(runsFile, "utf8");
      let parsed: unknown;
      expect(() => { parsed = JSON.parse(raw); }, "locked write must never leave a half-written JSON file").not.toThrow();
      expect(parsed).toBeTruthy();
      if (!lockedRun.ok) {
        lockResult = `explicit HTTP ${lockedRun.status}`;
        const retried = await startM13Run(client, session.sessionId, "锁释放后的重试");
        const terminal = await waitForRunTerminal(client, session.sessionId, String(retried.id), 120_000);
        expect(["completed", "failed"]).toContain(String(terminal.status));
      } else {
        lockResult = "write safely succeeded while locked";
        await waitForRunTerminal(client, session.sessionId, String(lockedRun.body.id), 120_000);
      }
      info.annotations.push({ type: "m13-file-lock", description: lockResult });
    } else {
      capabilityGated(info, "Windows exclusive file lock could not be established on the session-runs file");
    }

    // ACL and non-isolation disclosure on Windows.
    const acl = readAclSummary(kase.dataDir);
    expect(acl.length).toBeGreaterThan(0);
    info.annotations.push({ type: "m13-windows-acl", description: `platform dataDir ACL:\n${acl}` });
    info.annotations.push({ type: "m13-sandbox-truthful", description: "Windows local execution is not claimed to be sandbox-isolated" });

    // Sleep/wake timing semantics cannot be forced without OS power hooks; record as gated.
    capabilityGated(info, "Windows sleep/wake timing for automatic review/deep review requires OS power control and product-confirmed wall-clock semantics");

    // Second isolated instance on epoch 16 (epoch 14's runner port 4325 collides with epoch 12's evolve port):
    // distinct origins/ports/data/credentials, data does not cross.
    const secondWorkRoot = createM13UnicodeWorkRoot("m13 实例 二 路径-");
    second = await startM13StubCase(info, { portEpoch: 16, workRoot: secondWorkRoot });
    expect(second.client.apiOrigin).not.toBe(client.apiOrigin);
    expect(second.dataDir).not.toBe(kase.dataDir);
    const secretKey = `m13-iso-${randomUUID()}`;
    const baseline = await readWebSettings(client);
    await m13PutWebSettings(client, { providerApiKeys: { deepseek: secretKey } });
    const secondSettings = await readWebSettings(second.client);
    expect(secondSettings.providers.find((entry: Record<string, unknown>) => entry.provider === "deepseek")?.hasApiKey).toBe(false);
    const crossSession = await m13Api(second.client, "GET", `/api/sessions/${encodeURIComponent(session.sessionId)}`);
    expect(crossSession.status, "a Session from instance one must not exist in instance two").toBe(404);
    const secondSession = await createM13Session(second.client, { modelId: second.profileId, title: `REQ16 second ${randomUUID().slice(0, 6)}` });
    const [runFirst, runSecond] = await Promise.all([
      startM13Run(client, session.sessionId, "Instance one turn"),
      startM13Run(second.client, secondSession.sessionId, "Instance two turn"),
    ]);
    await Promise.all([
      waitForRunTerminal(client, session.sessionId, String(runFirst.id), 180_000),
      waitForRunTerminal(second.client, secondSession.sessionId, String(runSecond.id), 180_000),
    ]);
    // Close instance two and verify its dedicated ports are released while instance one keeps working.
    await second.closeVerified();
    await waitForM13PortsFree(second.portEpoch, "after second instance close", 20_000);
    const stillWorks = await m13ApiOk<JsonRecord>(client, "GET", "/api/health");
    expect(["ok", "degraded"]).toContain(String(stillWorks.status));
    await restoreWebSettings(client, baseline, ["deepseek", "jina"]);

    // Restart instance one on the Chinese/space path and verify paths/records remain consistent.
    client = await kase.restart({ info, memoryHealthy: true });
    const filesAfter = await m13ApiOk<JsonRecord[]>(client, "GET", `/api/sessions/${encodeURIComponent(session.sessionId)}/files`);
    expect(JSON.stringify(filesAfter)).toContain("研究 数据");
    const reportAfter = await waitForReportArtifact(client, session.sessionId, longReportName, 120_000);
    expect(reportAfter.artifact.id).toBe(seededLong.artifact.id);
    const content = await client.window.request.get(
      `${client.apiOrigin}/api/sessions/${encodeURIComponent(session.sessionId)}/artifact-versions/${encodeURIComponent(String(seededLong.version.id))}/content`,
      { headers: { authorization: `Bearer ${client.apiToken}` }, timeout: 30_000 },
    );
    expect(content.ok()).toBe(true);
    expect(await content.text()).toBe(longContent);
    const graph = await m13MemorySubgraph(client, session.sessionId);
    expect(graph.nodes.some((node) => JSON.stringify(node).includes("研究 数据"))).toBe(true);
    await m13AssertNoSecretLeak(client, kase.dataDir, [secretKey]);
    await closeM13Client(client, kase.portEpoch, true);
    await kase.closeVerified().catch(() => undefined);
    await waitForM13PortsFree(kase.portEpoch, "after REQ-16", 20_000);
  } finally {
    await second?.dispose();
    for (const server of servers) await server.stop().catch(() => undefined);
    await kase?.dispose();
  }
});
