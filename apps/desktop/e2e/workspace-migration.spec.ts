/**
 * E2E-META
 * Purpose: Preserve Desktop workspace preview, approval, upload, and Runner behavior covered by retired browser journeys.
 * Steps:
 *   1. Load the Desktop renderer with fixture-owned files, run receipts, or Runner inventory.
 *   2. Open the relevant surface, make the user choice, and verify its visible result and API scope.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture token only
 * CostSideEffects: none
 */
import { readFile } from "node:fs/promises";
import { expect, test, type Locator, type Page } from "@playwright/test";

import {
  CREATED_AT, TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSessionWithTranscript,
  type JsonRecord, type ReplayRecord,
} from "./fixtures.js";

const SESSION = "session-1";

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(([key, token]) => {
    localStorage.setItem(key, token);
    localStorage.setItem("sciencediscovery-desktop:locale", "en");
  }, [TOKEN_STORAGE_KEY, TOKEN] as const);
});

async function openPanel(page: Page, tab: "Workspace" | "Artifacts"): Promise<Locator> {
  await page.getByRole("button", { name: "Workspace panel", exact: true }).click();
  const panel = page.locator(".workspace-panel");
  await panel.getByRole("tab", { name: tab, exact: true }).click();
  return panel;
}

async function downloadDocument(page: Page, panel: Locator) {
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    panel.locator(".doc-tabs-actions").getByRole("button", { name: "Download", exact: true }).click(),
  ]);
  const path = await download.path();
  if (path === null) throw new Error("Desktop did not save a download");
  return { name: download.suggestedFilename(), bytes: await readFile(path, "utf8") };
}

test("a long JSON artifact value wraps in the reader and downloads unchanged bytes", async ({ page }) => {
  const name = "calibration.json";
  const value = "instrument_0123456789".repeat(1200) + "_end";
  const bytes = JSON.stringify({ calibrationId: value, checksum: "footer-marker" });
  const artifact = {
    createdAt: CREATED_AT, createdInSessionId: SESSION, createdInSessionTitle: "Calibration",
    currentVersion: 1, id: "calibration-artifact", kind: "json", logicalName: name, name,
    origin: "run", projectId: "project-1", sessionId: SESSION, updatedAt: CREATED_AT,
  };
  const version = {
    artifactId: artifact.id, content: { hash: "sha256:fixture", size: Buffer.byteLength(bytes) },
    createdAt: CREATED_AT, executionRunIds: [], id: "calibration-v1", inputArtifactVersionIds: [],
    mediaType: "application/json", projectId: "project-1", sessionId: SESSION, sourcePath: name, version: 1,
  };
  await installMockApi(page, {
    sessions: [makeSessionWithTranscript({ title: "Calibration" })],
    artifactsBySession: { [SESSION]: [{ artifact, version }] },
    artifactVersions: { [`${SESSION}|${artifact.id}`]: [version] },
    artifactContents: { [version.id]: bytes },
  });
  await page.goto("/");
  const panel = await openPanel(page, "Artifacts");
  await panel.getByRole("button", { name, exact: true }).click();

  const source = panel.locator(".tab-content-source");
  await expect(source).toBeVisible();
  await expect.poll(() => source.textContent()).toBe(JSON.stringify(JSON.parse(bytes), null, 2));
  for (const width of [1440, 1180]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => source.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  }
  expect(await downloadDocument(page, panel)).toEqual({ name, bytes });
});

test("workspace source keeps its tail in one in-app tab and downloads the full file", async ({ page, context }) => {
  const name = "calibration-notes.log";
  const bytes = "calibration record\n".repeat(6000) + "FULL_FILE_END\n";
  const mock = await installMockApi(page, {
    fileContents: { [name]: { body: bytes, contentType: "text/plain" } },
    files: [{ modifiedAt: CREATED_AT, path: name, size: Buffer.byteLength(bytes) }],
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  const panel = await openPanel(page, "Workspace");
  const row = panel.locator(".panel-list-row").filter({ hasText: name });
  const firstInteraction = mock.calls.length;
  await row.click();
  await expect(panel.locator(".doc-body")).toContainText("FULL_FILE_END");
  await row.click();
  await expect(panel.getByRole("tab", { name, exact: true })).toHaveCount(1);
  expect(context.pages()).toEqual([page]);
  expect(await downloadDocument(page, panel)).toEqual({ name, bytes });
  expect(mock.calls.slice(firstInteraction).filter(call => call.method !== "GET")).toEqual([]);
});

test("an oversized CSV leaves the workspace reader usable for the next table", async ({ page }) => {
  const largeName = "oversized.csv";
  const smallName = "calibration.csv";
  const large = "id,value\n" + "sample,1048576\n".repeat(1_800_000);
  const small = "id,value\nA,3\nB,6\n";
  await installMockApi(page, {
    fileContents: {
      [largeName]: { body: large, contentType: "text/csv" },
      [smallName]: { body: small, contentType: "text/csv" },
    },
    files: [
      { modifiedAt: CREATED_AT, path: largeName, size: Buffer.byteLength(large) },
      { modifiedAt: CREATED_AT, path: smallName, size: Buffer.byteLength(small) },
    ],
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  const panel = await openPanel(page, "Workspace");
  await panel.locator(".panel-list-row").filter({ hasText: largeName }).click();
  await expect(panel.locator(".doc-placeholder")).toContainText("too large to preview here");
  await expect(panel.locator(".data-table")).toHaveCount(0);

  await panel.locator(".panel-list-row").filter({ hasText: smallName }).click();
  await expect(panel.getByRole("tab", { name: smallName, exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(panel.locator(".data-table tbody tr")).toHaveCount(2);
  await expect(panel.getByRole("cell", { name: "6", exact: true })).toBeVisible();
  await expect(panel.locator(".doc-placeholder")).toHaveCount(0);
});

test("a rejected PDF in a mixed drop leaves its successful CSV sibling available", async ({ page }) => {
  const mock = await installMockApi(page, {
    sessions: [makeSessionWithTranscript()],
    uploadRejects: ["notes.PDF"],
  });
  await page.goto("/");
  await expect(page.locator("main")).toHaveAttribute("data-session-id", SESSION);
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  const dataTransfer = await page.evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["fixture bytes"], "notes.PDF", { type: "application/pdf" }));
    transfer.items.add(new File(["id,value\nA,3\n"], "measurements.csv", { type: "text/csv" }));
    return transfer;
  });
  await page.dispatchEvent("body", "dragenter", { dataTransfer });
  await expect(page.locator(".drop-overlay")).toBeVisible();
  await page.dispatchEvent("body", "drop", { dataTransfer });
  await dataTransfer.dispose();

  const failed = page.locator(".attach-card.is-failed");
  await expect(failed).toContainText("notes.PDF");
  await expect(page.locator(".attach-card.is-uploaded")).toContainText("measurements.csv");
  await expect(page.locator(".toast.toast-error")).toContainText("notes.PDF");
  expect(mock.state.files).toEqual([expect.objectContaining({ path: "measurements.csv" })]);

  mock.state.uploadRejects.length = 0;
  await failed.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(failed).toHaveCount(0);
  await expect(page.locator(".attach-card.is-uploaded .attach-name")).toHaveText(["notes.PDF", "measurements.csv"]);
  const uploads = mock.calls.filter(call => call.method === "POST" && call.path.endsWith("/workspace/upload"));
  expect(uploads).toHaveLength(2);
  expect(uploads[0]?.body).toContain("measurements.csv");
  expect(uploads[1]?.body).toContain("notes.PDF");
  expect(uploads[1]?.body).not.toContain("measurements.csv");
});

function replay(status: "blocked" | "completed", events: JsonRecord[]): ReplayRecord {
  const run = {
    createdAt: CREATED_AT, id: "owned-run", prompt: "Review the calibration record",
    queueOrder: 0, sessionId: SESSION, status,
  };
  return {
    run,
    events: [
      { type: "run.queued", run },
      { type: "run.started", runId: run.id, settings: {}, model: { name: "Fixture" } },
      ...events,
      { type: "run.status", run, status },
    ],
  };
}

test("Auto approval history explains a read separately from a denied workspace write", async ({ page }) => {
  const reason = "The command only reads files in the session workspace.";
  const request = {
    action: "code", createdAt: CREATED_AT, decidedAt: CREATED_AT, id: "owned-write",
    resource: "Save a calibration note to the workspace", sessionId: SESSION, state: "denied",
  };
  const read = {
    type: "permission.auto_authorized", action: "code", agentId: "main",
    authorizationId: "owned-read", executionId: "owned-execution", reason,
  };
  await installMockApi(page, {
    sessions: [makeSessionWithTranscript({ approvalMode: "auto", title: "Calibration record" })],
    runsBySession: { [SESSION]: [replay("completed", [
      read,
      { type: "permission.required", request: { ...request, state: "pending" } },
      { type: "permission.resolved", request },
      read,
    ])] },
  });
  await page.goto("/");
  await expect(page.locator(".composer-permission")).toHaveText("Auto approve");
  const receipt = page.getByText("Auto approve allowed 1 action without a card", { exact: true });
  await expect(receipt).toBeVisible();
  await receipt.click();
  await expect(page.locator(".auto-approved-strip li")).toHaveText([`Run local code: ${reason}`]);
  await page.getByText("Refused this turn (1 request)", { exact: true }).click();
  await expect(page.locator(".permission-refused")).toContainText(request.resource);
  await expect(page.locator(".permission-card")).toHaveCount(0);
});

for (const [label, decision, state] of [
  ["Allow once", "allow_once", "allowed"],
  ["Deny", "deny", "denied"],
] as const) {
  test(`sandbox network ${label.toLowerCase()} targets the displayed request and preserves saved settings`, async ({ page }) => {
    const host = "calibration.example.test:443";
    const resource = "sandbox-network:owned-request";
    const request = {
      action: "sandbox_network", createdAt: CREATED_AT,
      description: { kind: "network", hosts: [host], purpose: "Read the fixture's calibration status", runnerId: "local" },
      executionId: "owned-execution", id: "owned-network", resource, sessionId: SESSION, state: "pending",
      summary: "Sandbox network access",
    };
    const sandboxNetwork = { allowedDomains: ["stored.example.test"], mode: "domain-allowlist" as const };
    const entry = replay("blocked", [{ type: "permission.required", request }]);
    const mock = await installMockApi(page, {
      sessions: [makeSessionWithTranscript({ title: "Calibration record" })],
      runsBySession: { [SESSION]: [entry] },
      sandboxNetwork,
    });
    const decisions: unknown[] = [];
    // The existing mock serves a finite SSE body. Keep this one live while
    // the run is blocked so a real Desktop card remains actionable.
    await page.addInitScript((eventsPath) => {
      const fetchResponse = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const response = await fetchResponse(input, init);
        if (!response.url.includes(eventsPath) || response.body === null) return response;
        if (!response.headers.get("content-type")?.includes("text/event-stream")) return response;
        const head = await response.arrayBuffer();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(head));
            init?.signal?.addEventListener("abort", () => controller.close(), { once: true });
          },
        });
        return new Response(stream, { headers: response.headers, status: response.status });
      };
    }, `/api/sessions/${SESSION}/runs/${entry.run.id}/events`);
    await page.route(`**/api/permission-requests/${request.id}/decision`, async route => {
      expect(route.request().method()).toBe("POST");
      decisions.push(route.request().postDataJSON());
      const catalog = { ...request, state, decidedAt: CREATED_AT, decision: state };
      await route.fulfill({ json: { request: catalog, resolvedRequests: [catalog] } });
    });
    await page.goto("/");
    const card = page.locator(".permission-card");
    await expect(card).toHaveCount(1);
    const description = card.getByRole("heading");
    await expect(description).toContainText("Sandbox network on local for this Agent run");
    await expect(description).toContainText(host);
    await expect(description).toContainText(request.description.purpose);
    await expect(description).toContainText("single execution");
    await expect(description).toContainText("configured allowlist");
    await card.getByRole("button", { name: label, exact: true }).click();
    await expect(card).toHaveCount(0);
    expect(decisions).toEqual([{ decision }]);
    expect(mock.calls.filter(call => call.method === "PUT" && call.path === "/api/sandbox-network-settings")).toEqual([]);
    expect(mock.state.sandboxNetwork).toEqual(sandboxNetwork);
  });
}

test("sandbox network settings name run_shell and explain one-execution consent", async ({ page }) => {
  const mock = await installMockApi(page, {
    sandboxNetwork: { allowedDomains: ["stored.example.test"], mode: "domain-allowlist" },
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("button", { name: "Sandbox network", exact: true }).click();
  await expect(dialog.getByText("Network access permissions for commands (run_shell)", { exact: true })).toBeVisible();
  const notice = dialog.getByText(/When an Agent needs a restricted domain/);
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("An authorization applies to that one execution only.");
  await expect(notice).toContainText("This policy applies only to run_shell and code inside the sandbox.");
  await expect(notice).toContainText("exactly those hosts");
  await expect(notice).toContainText("None of these authorizations change the network settings here.");
  await expect(dialog).not.toContainText(/\brun_(python|r)\b/);
  expect(mock.calls.filter(call => call.method === "PUT" && call.path === "/api/sandbox-network-settings")).toEqual([]);
});

function npuInventory(usableIndex: number, unavailableIndex: number) {
  return {
    capturedAt: CREATED_AT, supported: true,
    devices: [
      { chipName: "910B3", health: "OK", hostIndex: usableIndex, sandboxUsable: true },
      { chipName: "910B3", health: "OK", hostIndex: unavailableIndex, sandboxUsable: false, sandboxUnusableReason: "Reserved by another workload." },
    ],
  };
}

test("local and remote NPU cards keep independently saved selections and explain unavailable devices", async ({ page }) => {
  const runner = {
    alias: "calibration-runner", capabilities: { platform: "Linux" }, connectionKind: "ssh",
    createdAt: CREATED_AT, id: "remote-calibration", runnerCommand: "sciencediscovery-runner",
    runnerStatus: {
      hostId: "remote-calibration", state: "ready",
      resources: {
        capturedAt: CREATED_AT,
        cpuCores: 8,
        loadAverage1m: 0.5,
        memoryFreeBytes: 2 ** 30,
        memoryTotalBytes: 2 ** 32,
        npu: npuInventory(4, 5),
        uptimeSeconds: 3600,
        workspaceDisk: { availableBytes: 2 ** 30, path: "/fixture/workspaces", totalBytes: 2 ** 32 },
      },
    },
    status: "ready", updatedAt: CREATED_AT,
  };
  const mock = await installMockApi(page, {
    runners: [{ ...runner, alias: "local", id: "local", connectionKind: "direct", runnerStatus: undefined }, runner],
    npuDevices: { local: npuInventory(0, 2) },
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("button", { name: "Runtime environments", exact: true }).click();
  const writes = () => mock.calls.filter(call => call.method === "PUT" && call.path.endsWith("/npu-devices"));
  for (const [name, id, usable, unavailable] of [
    [/Built-in Runner/, "local", 0, 2],
    [/calibration-runner/, "remote-calibration", 4, 5],
  ] as const) {
    const machine = dialog.locator(".settings-card.is-machine").filter({ hasText: name });
    await machine.getByRole("button", { name }).click();
    const npu = machine.locator(".npu-panel");
    const allowed = npu.getByRole("checkbox", { name: new RegExp(`NPU ${usable}\\b`) });
    const disabled = npu.getByRole("checkbox", { name: new RegExp(`NPU ${unavailable}\\b`) });
    await expect(disabled).toBeDisabled();
    await expect(npu.locator(".npu-row.is-unusable")).toContainText("Reserved by another workload.");
    const previous = writes().length;
    await allowed.check();
    expect(writes()).toHaveLength(previous);
    await npu.getByRole("button", { name: "Save selection", exact: true }).click();
    await expect.poll(() => writes().length).toBe(previous + 1);
    expect(writes().at(-1)).toMatchObject({ path: `/api/runners/${id}/npu-devices`, body: JSON.stringify({ devices: [usable] }) });
    await dialog.getByRole("button", { name: "Back to runtime environments", exact: true }).click();
    await machine.getByRole("button", { name }).click();
    await expect(allowed).toBeChecked();
    await dialog.getByRole("button", { name: "Back to runtime environments", exact: true }).click();
  }
  expect(mock.state.npuSelections).toEqual({ local: [0], "remote-calibration": [4] });
});
