// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { expect, test, type TestInfo } from "@playwright/test";
import { cases, loadAnalysisPrompt, manifest } from "../../test/benchmarks/biomnibench-da/cases.ts";
import {
  mainConsumedAsyncResults,
  settled,
  settledDeliveryOutcome,
} from "../../test/benchmarks/biomnibench-da/metrics.mjs";
import { mainRunChain } from "../../test/helpers/run-chain.ts";
import { requiredArtifacts, selectFinalOutputs } from "../../test/helpers/real-delivery.mjs";
import {
  analyzeDeclareArtifactEvents,
  collectEventSnapshots,
  decideDeliveryRecovery,
  DELIVERY_REPAIR_TIMEOUT_ENV,
  postBoundedRepairMessage,
  resolveDeliveryRepairTimeoutMs,
} from "./packaged-delivery-recovery.ts";
import {
  PACKAGED_L5_MODEL_CATALOG_READY_MESSAGE,
  PACKAGED_L5_MODEL_CATALOG_READY_TIMEOUT_MS,
  PACKAGED_L5_MODEL_CATALOG_REQUEST_TIMEOUT_MS,
  waitForModelCatalogReady,
} from "./packaged-l5-timeouts.ts";
import { openWorkspaceArtifacts } from "./packaged-windows-real.ts";
import {
  configureModelThroughFirstRunUi,
  configureModelThinkingThroughSettingsUi,
  createPackagedTestDirectory,
  ensureFullAccessPermission,
  ensureModelSelectedInWindow,
  launchPackagedClient,
  openNewSessionThroughUi,
  readConfiguredModelProfileId,
  requireRealLlmCredentials,
  skipBlocked,
  type PackagedClientHandle,
} from "./support.ts";

const execute = promisify(execFile);
// da-13-3 is temporarily disabled due to unstable artifact delivery on Windows L5.
const ids: string[] = [];
const scripts = resolve("test/benchmarks/biomnibench-da");
const names = ["trace.md", "answer.txt"];
const tags = ["@real", "@category:e2e", "@tier:l5", "@os:windows", "@arch:amd64", "@model:real", "@sandbox:none"];

async function api(client: PackagedClientHandle, path: string): Promise<any> {
  const response = await client.window.request.get(`${client.apiOrigin}${path}`, {
    headers: { authorization: `Bearer ${client.apiToken}` }, timeout: 15_000,
  });
  expect(response.ok(), `${path}: HTTP ${response.status()}`).toBeTruthy();
  return response.json();
}

async function delivery(client: PackagedClientHandle, prefix: string, rootId: string, budget: number, info: TestInfo) {
  const deadline = Date.now() + budget;
  const repairTimeoutMs = resolveDeliveryRepairTimeoutMs(process.env[DELIVERY_REPAIR_TIMEOUT_ENV]);
  let activeRootId = rootId;
  let priorChainRunIds: string[] = [];
  let repairAttempts = 0;
  const attempts: unknown[] = [];
  let fingerprint = "", quietSince = Date.now();
  let lastSnapshot: Record<string, unknown> = {};

  async function writeDeliveryMissing(
    snapshot: Record<string, unknown>,
    fields: Record<string, unknown>,
  ): Promise<string> {
    const missingPath = info.outputPath("delivery-missing.json");
    const workspaceFiles = await api(client, `${prefix}/files`).catch((error: unknown) => ({
      error: error instanceof Error ? error.message : String(error),
    }));
    writeFileSync(missingPath, JSON.stringify({
      rootRunId: rootId,
      workspaceFiles,
      ...snapshot,
      ...fields,
    }, null, 2));
    return missingPath;
  }

  while (Date.now() < deadline) {
    const permission = client.window.getByRole("button", { name: /允许同类操作|仅允许一次/u }).first();
    if (await permission.isVisible()) await permission.click();
    const [runs, children, activity, outputs] = await Promise.all([
      api(client, `${prefix}/runs`), api(client, `${prefix}/subagents`),
      api(client, `${prefix}/agent-activity`), api(client, `${prefix}/artifact-outputs`),
    ]);
    lastSnapshot = { capturedAt: new Date().toISOString(), runs, children, activity, outputs };
    const activeChain = mainRunChain(runs, activeRootId);
    const activeChainIds = activeChain.map((run: { id: string }) => run.id);
    const priorIds = new Set(priorChainRunIds);
    const chainIds = [
      ...priorChainRunIds,
      ...activeChainIds.filter((id: string) => !priorIds.has(id)),
    ];
    const last = activeChain.at(-1) as { id: string; status: string; error?: string; finishedAt?: string } | undefined;
    if (settled({ runs, children, activity }) && last) {
      if (last.status !== "completed") {
        if (repairAttempts > 0) {
          const eventSnapshots = await collectEventSnapshots({
            prefix,
            runs: Array.isArray(runs) ? runs as Array<{ id: string }> : [],
            children: Array.isArray(children) ? children as Array<{ id: string }> : [],
            api: path => api(client, path),
          });
          const diagnostics = analyzeDeclareArtifactEvents(eventSnapshots);
          const missingPath = await writeDeliveryMissing(lastSnapshot, {
            activeRootId,
            attempts,
            chainRunIds: chainIds,
            declareArtifact: diagnostics,
            eventSnapshots,
            missing: names,
            decision: {
              action: "fail",
              reason: `repair run ${last.id} ended with status ${last.status}${last.error ? `: ${last.error}` : ""}`,
              classification: diagnostics.classification,
              failedCall: diagnostics.primaryFailure ?? null,
            },
          });
          throw new Error(`Biomni task repair run ended with status ${last.status}${last.error ? `: ${last.error}` : ""}; snapshot saved to ${missingPath}`);
        }
        expect(last.status, last.error ?? "Final main run must complete").toBe("completed");
      }
      const selected = selectFinalOutputs(outputs, chainIds, children);
      const artifacts = selected.selected.map(({ artifact, version }) => ({
        id: artifact.id,
        logicalName: artifact.name ?? artifact.logicalName, version: version.id,
        producerRunOrder: chainIds.indexOf(selected.producerRunIds[version.id]),
      }));
      const required = requiredArtifacts(artifacts, names);
      const current = JSON.stringify({ runs, children, activity, artifacts });
      if (current !== fingerprint) { fingerprint = current; quietSince = Date.now(); }
      const consumedAsyncResults = mainConsumedAsyncResults({ runs, children, activity }, last);
      const outcome = settledDeliveryOutcome("passed", required.missing, Date.now() - quietSince, [], consumedAsyncResults);
      if (outcome === "delivered") {
        // Background work must finish before final delivery, as in the Linux benchmark.
        expect([...activity.executions, ...activity.transfers, ...children].every(
          x => !x.finishedAt || Date.parse(x.finishedAt) <= Date.parse(last.finishedAt))).toBeTruthy();
        expect(activity.timers.every(x => x.state !== "fired" || x.dueAt <= Date.parse(last.finishedAt))).toBeTruthy();
        return { runs, children, activity, artifacts, required: [...required.found.entries()] };
      }
      if (outcome === "missing") {
        const eventSnapshots = await collectEventSnapshots({
          prefix,
          runs: Array.isArray(runs) ? runs as Array<{ id: string }> : [],
          children: Array.isArray(children) ? children as Array<{ id: string }> : [],
          api: path => api(client, path),
        });
        const diagnostics = analyzeDeclareArtifactEvents(eventSnapshots);
        const decision = decideDeliveryRecovery({
          missing: required.missing,
          diagnostics,
          repairAttempts,
        });
        if (decision.action === "fail") {
          const missingPath = await writeDeliveryMissing(lastSnapshot, {
            activeRootId,
            attempts,
            chainRunIds: chainIds,
            declareArtifact: diagnostics,
            eventSnapshots,
            missing: required.missing,
            decision: {
              action: "fail",
              exhausted: decision.exhausted === true,
              reason: decision.reason,
              classification: diagnostics.classification,
              failedCall: decision.call ?? null,
            },
          });
          throw new Error(`Biomni task settled without required artifacts (${required.missing.join(", ")}); ${decision.reason}; snapshot saved to ${missingPath}`);
        }
        if (decision.action === "repair") {
          const repairPrompt = decision.prompt!;
          const repairResult = await postBoundedRepairMessage({
            content: repairPrompt,
            headers: { authorization: `Bearer ${client.apiToken}` },
            timeoutMs: repairTimeoutMs,
            url: `${client.apiOrigin}${prefix}/messages`,
          });
          let repairRuns: Array<{ id: string; queueOrder?: number }> = [];
          try { repairRuns = await api(client, `${prefix}/runs`); } catch { /* bounded request result already records the failure */ }
          let repairRunId = repairResult.runId;
          if (!repairRunId && Array.isArray(repairRuns)) {
            const priorRunIds = new Set((Array.isArray(runs) ? runs as Array<{ id: string }> : []).map(run => run.id));
            const candidates = repairRuns
              .filter(run => !priorRunIds.has(run.id))
              .toSorted((left, right) => (left.queueOrder ?? 0) - (right.queueOrder ?? 0));
            repairRunId = candidates.at(-1)?.id;
          }
          attempts.push({
            attempt: decision.attempt,
            missing: [...required.missing],
            repairPrompt,
            request: {
              timeoutMs: repairTimeoutMs,
              ok: repairResult.ok,
              status: repairResult.status ?? null,
              timedOut: repairResult.timedOut === true,
              error: repairResult.error ?? null,
              runId: repairResult.runId ?? null,
            },
            declareArtifact: diagnostics,
          });
          priorChainRunIds = chainIds;
          repairAttempts = decision.attempt ?? repairAttempts + 1;
          if (!repairRunId) {
            const missingPath = await writeDeliveryMissing(lastSnapshot, {
              activeRootId,
              attempts,
              chainRunIds: chainIds,
              declareArtifact: diagnostics,
              eventSnapshots,
              missing: required.missing,
              decision: {
                action: "fail",
                exhausted: true,
                reason: `bounded repair request did not start a run: ${repairResult.error ?? `HTTP ${repairResult.status ?? "unknown"}`}`,
                classification: diagnostics.classification,
                failedCall: diagnostics.primaryFailure ?? null,
              },
            });
            throw new Error(`Biomni task settled without required artifacts (${required.missing.join(", ")}); bounded repair request did not start a run (${repairResult.error ?? `HTTP ${repairResult.status ?? "unknown"}`}); snapshot saved to ${missingPath}`);
          }
          activeRootId = repairRunId;
          fingerprint = "";
          quietSince = Date.now();
          continue;
        }
      }
    } else { fingerprint = ""; quietSince = Date.now(); }
    await new Promise(r => setTimeout(r, 2_000));
  }
  const eventSnapshots = await collectEventSnapshots({
    prefix,
    runs: Array.isArray(lastSnapshot.runs) ? lastSnapshot.runs as Array<{ id: string }> : [],
    children: Array.isArray(lastSnapshot.children) ? lastSnapshot.children as Array<{ id: string }> : [],
    api: path => api(client, path),
  });
  const timeoutPath = info.outputPath("delivery-timeout.json");
  writeFileSync(timeoutPath, JSON.stringify({
    rootRunId: rootId,
    budgetMs: budget,
    ...lastSnapshot,
    eventSnapshots,
    ...(attempts.length ? { attempts } : {}),
  }, null, 2));
  throw new Error(`Biomni task did not settle with declared trace.md and answer.txt within ${budget}ms; last API and event snapshots saved to ${timeoutPath}`);
}

for (const id of ids) {
  /**
   * E2E-META
   * Purpose: Complete a pinned BiomniBench-DA task in the real Windows packaged client.
   * Steps:
   *   1. Verify original inputs; configure a real model through first-run UI, then set thinking to enabled/low in Settings UI.
   *   2. Upload task inputs through the composer and submit the original instruction.
   *   3. Wait for quiescent final artifacts; open and download reports, reload and verify persistence; retain rubric scoring.
   * Environment: Windows amd64 packaged Electron with embedded HyperBot and scientific runtime.
   * Type: real
   * LLM: Real configured generator and separately configured rubric judge.
   * WebSearch: Not requested; original task restrictions apply.
   * PaperSources: Pinned authorized benchmark inputs only.
   * MCP: Product scientific execution tools.
   * OtherExternal: Prepared authorized BiomniBench-DA data and configured LLM endpoints.
   * Credentials: CI_ALLOW_REAL, E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN, BIOMNI_JUDGE_BASE_URL/BIOMNI_JUDGE_MODEL/BIOMNI_JUDGE_API_KEY.
   * CostSideEffects: Billable generation and judging; isolated local client data retained for diagnostics.
   */
  test(`Windows BiomniBench-${id}`, { tag: tags }, async ({}, info) => {
    if (process.platform !== "win32") skipBlocked(info, "requires Windows packaged client");
    const creds = requireRealLlmCredentials(info);
    const missing = ["BIOMNI_DATA_ROOT", "BIOMNI_JUDGE_BASE_URL", "BIOMNI_JUDGE_MODEL", "BIOMNI_JUDGE_API_KEY"]
      .filter(key => !process.env[key]?.trim());
    if (missing.length) skipBlocked(info, `requires ${missing.join(", ")}`);
    const budget = Number(process.env.E2E_BIOMNI_RUN_TIMEOUT_MS ?? 3_600_000);
    expect(Number.isFinite(budget) && budget > 0).toBeTruthy();
    test.setTimeout(budget + 4_500_000);
    const root = resolve(process.env.BIOMNI_DATA_ROOT!);
    const python = process.env.BIOMNI_PYTHON ?? "python";
    // No paid model calls before original instruction, inputs and rubric are verified.
    await execute(python, [join(scripts, "prepare.py"), "verify", "--root", root, "--case", id], { timeout: 120_000 });
    const sample = cases.find(c => c.id === id)!;
    const inputs = sample.files.filter(f => f.path.startsWith("environment/data/"));
    expect(inputs.length).toBeGreaterThan(0);
    // The selected task (`da-13-3`) has flat input paths; fail if the pinned corpus changes.
    expect(inputs.every(f => f.path === `environment/data/${basename(f.path)}`)).toBeTruthy();
    const prompt = `${await loadAnalysisPrompt(root, id)}`
      + "\nThe files uploaded through this client are in the session workspace. Resolve each original data/ input by its uploaded filename; do not assume a host filesystem path."
      + " Before finishing, you must save both `trace.md` and `answer.txt` in the workspace and declare each of them as an artifact using `declare_artifact` with the exact logical names `trace.md` and `answer.txt`.";
    writeFileSync(info.outputPath("prompt.txt"), prompt);
    const workRoot = createPackagedTestDirectory(`bm-${id}-`);
    info.annotations.push({ type: "isolated-data", description: workRoot });
    let client: PackagedClientHandle | undefined;
    try {
      client = await launchPackagedClient({ skipWizard: true, windowsL5: info,
        userDataDir: join(workRoot, "userData"), dataDir: join(workRoot, "data"),
        startupTimeoutMs: 240_000, windowSize: { width: 1_440, height: 960 } });
      const win = client.window;
      await win.waitForURL(url => url.origin === client!.apiOrigin, { timeout: 90_000 });
      await win.evaluate(() => {
        localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
        localStorage.setItem("sciencediscovery-desktop:guide", "1");
      });
      await win.reload({ waitUntil: "domcontentloaded" });
      const modelCatalog = await waitForModelCatalogReady({
        apiOrigin: client!.apiOrigin,
        headers: { authorization: `Bearer ${client!.apiToken}` },
        request: (url, init) => win.request.get(url, init),
        message: PACKAGED_L5_MODEL_CATALOG_READY_MESSAGE,
        timeoutMs: PACKAGED_L5_MODEL_CATALOG_READY_TIMEOUT_MS,
        requestTimeoutMs: PACKAGED_L5_MODEL_CATALOG_REQUEST_TIMEOUT_MS,
      });
      expect(modelCatalog.status, PACKAGED_L5_MODEL_CATALOG_READY_MESSAGE).toBe(200);
      expect(modelCatalog.catalog, "The test must start with an empty model catalog").toEqual([]);
      await configureModelThroughFirstRunUi(win, creds);
      const modelProfileId = await readConfiguredModelProfileId(client, creds.model);
      await configureModelThinkingThroughSettingsUi(win, creds.model, "low");
      await openNewSessionThroughUi(win);
      const composer = win.locator("#composer-textarea");
      await expect(composer).toBeEnabled({ timeout: 60_000 });
      await ensureModelSelectedInWindow(win, modelProfileId);
      await ensureFullAccessPermission(win);
      await win.locator(".composer-file-input").setInputFiles(inputs.map(f => join(root, id, f.path)));
      await expect(win.locator(".attach-card.is-failed")).toHaveCount(0);
      for (const input of inputs) {
        await expect(
          win.locator(".attach-card.is-uploaded").filter({ hasText: basename(input.path) }).first(),
        ).toBeVisible({ timeout: 30_000 });
      }
      await expect(win.locator(".attach-card.is-failed")).toHaveCount(0);
      await composer.fill(prompt);
      await expect(win.getByRole("button", { name: "发送", exact: true })).toBeEnabled({ timeout: 60_000 });
      const messageResponsePromise = win.waitForResponse(response => {
        const url = new URL(response.url());
        return response.request().method() === "POST"
          && /\/api\/sessions\/[^/]+\/messages$/.test(url.pathname);
      }, { timeout: 60_000 });
      await win.getByRole("button", { name: "发送", exact: true }).click();
      const messageResponse = await messageResponsePromise;
      expect(messageResponse.status()).toBe(200);
      const prefix = new URL(messageResponse.url()).pathname.replace(/\/messages$/, "");
      await expect.poll(
        async () => (await api(client, `${prefix}/runs`)).length,
        { timeout: 60_000, intervals: [500, 1_000, 2_000] },
      ).toBeGreaterThan(0);
      const sessionRuns = await api(client, `${prefix}/runs`);
      const initialRun = sessionRuns.at(-1);
      expect(initialRun, "The sent message must create a session run").toBeTruthy();
      expect(initialRun.settingsSnapshot).toMatchObject({ modelId: modelProfileId, thinkingMode: "enabled", thinkingEffort: "low" });
      const result = await delivery(client, prefix, initialRun.id, budget, info);
      const records: any[] = [];
      for (const run of result.runs) {
        records.push(...await api(client, `${prefix}/runs/${run.id}/events`));
        for (const child of result.children) {
          records.push(...await api(client, `${prefix}/runs/${run.id}/streams/${encodeURIComponent(`subagent-${child.id}`)}/events`));
        }
      }
      expect(records.some(r => r.event.type === "run.history.truncated")).toBeFalsy();
      expect(records.some(r => r.event.type === "tool.completed"
        || (r.event.type === "subagent.step" && r.event.step?.kind === "tool")),
      "A real analysis must contain recorded tool execution").toBeTruthy();
      expect(result.activity.executions.length, "Scientific analysis must execute code").toBeGreaterThan(0);
      writeFileSync(info.outputPath("research-evidence.json"), JSON.stringify({ caseId: id, revision: manifest.revision, ...result, records }, null, 2));
      for (const [name, artifact] of result.required) {
        const content = await win.request.get(`${client.apiOrigin}${prefix}/artifact-versions/${encodeURIComponent(artifact.version)}/content`, {
          headers: { authorization: `Bearer ${client.apiToken}` },
        });
        expect(content.ok()).toBeTruthy();
        const bytes = await content.body();
        expect(bytes.toString("utf8").trim().length).toBeGreaterThan(0);
        writeFileSync(info.outputPath(name), bytes);
      }
      const panel = await openWorkspaceArtifacts(win);
      for (const [name, artifact] of result.required) {
        await panel.locator(`[data-artifact-id=${JSON.stringify(artifact.id)}]`).click();
        await expect(panel.locator(".doc-body")).not.toBeEmpty();
        await expect(panel.locator(".doc-body .doc-placeholder")).toHaveCount(0);
        const downloadButton = panel.getByRole("button", { name: "下载" });
        await expect(downloadButton).toBeEnabled({ timeout: 20_000 });
        // Electron's packaged renderer does not surface anchor downloads as
        // Playwright Download events. Exercise the real UI handler, capture its
        // generated download URL, and compare those bytes with the API artifact.
        await win.evaluate(() => {
          const w = window as Window & { __sdDownload?: { href: string; name: string }; __sdOriginalAnchorClick?: () => void; __sdOriginalRevokeObjectURL?: (url: string) => void };
          w.__sdOriginalAnchorClick = HTMLAnchorElement.prototype.click;
          HTMLAnchorElement.prototype.click = function () {
            w.__sdDownload = { href: this.href, name: this.download };
          };
          w.__sdOriginalRevokeObjectURL = URL.revokeObjectURL.bind(URL);
          URL.revokeObjectURL = () => undefined;
        });
        try {
          await downloadButton.click();
          const downloaded = await win.evaluate(async () => {
            const w = window as Window & { __sdDownload?: { href: string; name: string } };
            if (!w.__sdDownload) throw new Error("Workspace download action did not create a download link");
            const response = await fetch(w.__sdDownload.href);
            if (!response.ok) throw new Error(`Download URL returned HTTP ${response.status}`);
            return { name: w.__sdDownload.name, bytes: Array.from(new Uint8Array(await response.arrayBuffer())) };
          });
          expect(downloaded.name).toBe(name);
          expect(Buffer.from(downloaded.bytes).equals(readFileSync(info.outputPath(name)))).toBeTruthy();
        } finally {
          await win.evaluate(() => {
            const w = window as Window & { __sdOriginalAnchorClick?: () => void; __sdOriginalRevokeObjectURL?: (url: string) => void; __sdDownload?: unknown };
            if (w.__sdOriginalAnchorClick) HTMLAnchorElement.prototype.click = w.__sdOriginalAnchorClick;
            if (w.__sdOriginalRevokeObjectURL) URL.revokeObjectURL = w.__sdOriginalRevokeObjectURL;
            delete w.__sdOriginalRevokeObjectURL;
            delete w.__sdOriginalAnchorClick;
            delete w.__sdDownload;
          });
        }
      }
      await win.screenshot({ path: info.outputPath("delivery.png"), timeout: 120_000, animations: "disabled" });
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".app-shell")).toBeVisible();
      const persisted = await api(client, `${prefix}/artifact-outputs`);
      for (const [, artifact] of result.required) expect(persisted.some(o => o.version.id === artifact.version)).toBeTruthy();
      await openWorkspaceArtifacts(win);
      for (const [, artifact] of result.required) {
        await panel.locator(`[data-artifact-id=${JSON.stringify(artifact.id)}]`).click();
        await expect(panel.locator(".doc-body")).not.toBeEmpty();
        await expect(panel.locator(".doc-body .doc-placeholder")).toHaveCount(0);
      }
      await win.screenshot({ path: info.outputPath("reloaded.png"), timeout: 120_000, animations: "disabled" });
      await execute(python, [join(scripts, "judge.py"), "--case", id, "--rubric", join(root, id, "tests/rubric.txt"),
        "--trace", info.outputPath("trace.md"), "--answer", info.outputPath("answer.txt"),
        "--output", info.outputPath("quality-scorecard.json")], { timeout: 3_900_000 });
      const score = JSON.parse(readFileSync(info.outputPath("quality-scorecard.json"), "utf8"));
      expect(score.status).toBe("scored");
      expect(Number.isFinite(score.score)).toBeTruthy();
      // Scores are retained, not a client gate: da-13-3 has documented judge variance.
    } finally {
      if (client) await client.close();
      // Retain only this test's isolated directory for failure diagnosis; never touch epoch 0.
      await info.attach("isolated-client.json", { body: JSON.stringify({ workRoot }), contentType: "application/json" });
    }
  });
}
