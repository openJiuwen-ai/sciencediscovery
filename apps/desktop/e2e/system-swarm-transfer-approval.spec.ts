// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify swarm transfer approval through the Desktop product flow.
 * Steps:
 *   1. Verify that Desktop authorization of Swarm workspace discovery does not also authorize publication of a file.
 *   2. Also verify that Denying a Desktop file-copy request records no Swarm transfer job and leaves the source available.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import type { Page } from "@playwright/test";
import type { PermissionRequest, SessionDetail, SessionRun } from "@sciencediscovery/schema";
import { modelToolText } from "../../../test/helpers/swarm-model-result.fixture.js";
import { verifySwarmRuntime } from "../../../test/api/swarm-runtime.fixture.js";
import { expect, test, type Product } from "./system-fixture.js";

test.use({ productEnvironment: { SCIENCE_AGENT_EXECUTOR: "jiuwenswarm" } });
if (process.env.ROUND2_SYSTEM_EXECUTOR !== "hyperbot") test.beforeAll(verifySwarmRuntime);

const tag = ["@category:st", "@status:external", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked", "@swarm:required"];
const card = (page: Page) => page.locator(".permission-card");

async function setup(page: Page, product: Product, session: string, title: string) {
  const path = `/api/sessions/${session}`;
  await product.api(path, { title, enabledSkillIds: [], skillSelectionMode: "selected" }, "PATCH");
  await product.api(path, { approvalMode: "ask_for_dangerous" }, "PATCH");
  await page.reload();
  const heading = page.locator(".task-head-title");
  const row = page.locator(".side-session").filter({ hasText: title });
  const active = async () => await heading.isVisible() && await heading.textContent() === title;
  await expect.poll(async () => await active() || await row.isVisible()).toBe(true);
  if (!await active()) await row.click();
  await expect(heading).toHaveText(title);

  const source = "calibration.txt";
  const content = "Verified trial: 0.45 mV.\n";
  const body = new FormData();
  body.append("files", new Blob([content]), source);
  const auth = { authorization: `Bearer ${product.token}` };
  const uploaded = await fetch(product.origin + `${path}/workspace/upload`, { method: "POST", headers: auth, body });
  expect(uploaded.status).toBe(201);

  const send = async (args: Record<string, unknown>, prompt: string) => {
    product.protocol.toolCalls.push({ name: "workspace_transfer", arguments: args });
    await page.locator("#composer-textarea").fill(prompt);
    await page.getByRole("button", { name: "Send", exact: true }).click();
  };
  const finished = async (count: number) => {
    await expect.poll(async () => ((await product.api(`${path}/runs`)) as SessionRun[]).map(run => run.status), { timeout: 30_000 })
      .toEqual(Array.from({ length: count }, () => "completed"));
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  };
  const approvals = () => product.api(`/api/permission-requests?${new URLSearchParams({ sessionId: session })}`) as Promise<PermissionRequest[]>;
  const ask = async () => {
    await expect(card(page).getByRole("heading", { name: /Run tool workspace_transfer in this Session/u })).toBeVisible();
    const requests = (await approvals()).filter(request => request.state === "pending");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ description: { kind: "tool-call", toolName: "workspace_transfer" }, resource: "workspace_transfer" });
    return requests[0]!;
  };
  const decide = async (button: "Allow once" | "Deny") => {
    await card(page).getByRole("button", { name: button, exact: true }).click();
    await expect(card(page)).toHaveCount(0);
  };
  const receipt = async () => {
    const state = await product.api(path) as SessionDetail;
    const tool = state.messages.at(-1)?.modelContext?.findLast(message => message.role === "tool");
    expect(tool).toBeDefined();
    return await modelToolText(String(tool?.content));
  };
  const read = (file: string) => fetch(product.origin + `${path}/file?${new URLSearchParams({ path: file })}`, { headers: auth });

  await send({ operation: "workspaces" }, "Find the authorized calibration workspace.");
  const discovery = await ask();
  await decide("Allow once");
  await finished(1);
  const inventory = JSON.parse(await receipt()) as Array<{ id: string; runnerId: string }>;
  const workspaceId = inventory.find(row => row.runnerId === "local")?.id;
  expect(workspaceId).toBeTruthy();
  const issue = (target: string) => send({ operation: "start", source_workspace_id: workspaceId, target_workspace_id: workspaceId,
    files: [{ source_path: source, target_path: target }],
  }, `Copy the authorized calibration record into ${target}.`);
  return { source, content, issue, read, ask, decide, approvals, finished, send, receipt, discovery };
}

test("Desktop authorization of Swarm workspace discovery does not also authorize publication of a file", { tag }, async ({ page, product, workspace }) => {
  const transfer = await setup(page, product, workspace.sessionId, "Authorize calibration copy");
  const target = "accepted.txt";
  await transfer.issue(target);
  const publication = await transfer.ask();
  expect(publication.id).not.toBe(transfer.discovery.id);
  expect((await transfer.read(target)).status).toBe(404);
  await transfer.decide("Allow once");
  await transfer.finished(2);
  await expect.poll(async () => (await transfer.read(target)).status).toBe(200);
  expect(await (await transfer.read(target)).text()).toBe(transfer.content);
  expect(await (await transfer.read(transfer.source)).text()).toBe(transfer.content);
  expect((await transfer.approvals()).find(row => row.id === publication.id)?.state).toBe("allowed");
});

test("Denying a Desktop file-copy request records no Swarm transfer job and leaves the source available", { tag }, async ({ page, product, workspace }) => {
  const transfer = await setup(page, product, workspace.sessionId, "Keep calibration where it is");
  const target = "withheld.txt";
  await transfer.issue(target);
  const publication = await transfer.ask();
  await transfer.decide("Deny");
  await transfer.finished(2);
  expect((await transfer.approvals()).find(row => row.id === publication.id)?.state).toBe("denied");
  expect((await transfer.read(target)).status).toBe(404);
  expect(await (await transfer.read(transfer.source)).text()).toBe(transfer.content);
  await transfer.send({ operation: "list" }, "Inspect all durable calibration transfer receipts.");
  await transfer.ask();
  await transfer.decide("Allow once");
  await transfer.finished(3);
  expect(JSON.parse(await transfer.receipt())).toEqual([]);
});
