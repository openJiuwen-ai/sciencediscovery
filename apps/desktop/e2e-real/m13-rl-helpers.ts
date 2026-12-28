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
 * Shared helpers for the M13 real-model journeys that drive the desktop entry
 * against a real stack.
 *
 * The gates here only observe and report; they never replace the real model or
 * the real Hyperbot service with a local fixture. A missing capability is a
 * `skipReal` with a BLOCKED annotation, so the result cannot be mistaken for a
 * passing real-LLM case.
 */
import { expect, type Browser, type BrowserContext, type Page, type Request, type TestInfo } from "@playwright/test";

import { API_ORIGIN, api, type DesktopFixture } from "../../../test/helpers/desktop-evolve.ts";
import { authorizationHeader } from "../../../test/e2e-auth.ts";
import { seedToken, skipReal, type RealSession } from "./support.ts";

export const HYPERBOT_PROPOSE_RESOURCE = "hyperbot:propose_bot_memory";
export const HYPERBOT_REVISE_RESOURCE = "hyperbot:revise_bot_memory";

export interface HyperbotConnectionStatus {
  configured: boolean;
  enabled: boolean;
  error?: string;
  hasGatewayToken: boolean;
  hasOwnerToken: boolean;
  hasToken: boolean;
  missing: string[];
  source: string | null;
  url?: string;
  botId?: string;
  modelRoute?: string;
  model?: string;
}

export interface PermissionRequestRow {
  action: string;
  createdAt: string;
  decision?: "allowed" | "denied";
  description?: { detail?: string; kind?: string; toolName?: string };
  id: string;
  resource: string;
  sessionId?: string;
  state: "allowed" | "cancelled" | "denied" | "expired" | "pending";
  summary: string;
  toolCallId?: string;
}

export interface RunRow {
  assistantMessageId?: string;
  blockedReason?: { kind: string; requestId?: string };
  error?: string;
  id: string;
  status: string;
}

export interface ArtifactRow {
  createdInSessionId?: string;
  id: string;
  kind: string;
  logicalName?: string;
  name: string;
  updatedAt: string;
}

export interface ArtifactVersionRow {
  content?: { hash?: string };
  id: string;
  references?: Array<{ id: string; kind: string; label: string; sessionId?: string; version?: number }>;
  version: number;
}

export interface McpRecordRow {
  identifier: string;
  title: string;
  url: string;
  [key: string]: unknown;
}

export interface SessionDetail {
  id: string;
  messages?: Array<{ content?: string; id: string; role: string }>;
  projectId: string;
  title: string;
}

export interface DecisionPost {
  body: unknown;
  id: string;
}

export interface PermissionDecisionWatcher {
  dispose: () => void;
  posts: DecisionPost[];
}

/** Report a missing prerequisite as a blocked real-LLM case, never a pass. */
export function skipBlocked(info: TestInfo, reason: string): never {
  return skipReal(info, "BLOCKED", reason);
}

/**
 * Gate the Bot-memory journeys on a real Hyperbot backend whose connection is
 * usable and whose owner credential and Bot binding are present. A stack on
 * another executor is a blocked precondition, not a mocked run.
 */
export async function requireHyperbotMemoryCapability(
  page: Page,
  info: TestInfo,
): Promise<HyperbotConnectionStatus> {
  const status = await api<HyperbotConnectionStatus>(page, "/api/hyperbot/connection");
  if (!status.enabled) skipBlocked(info, "Hyperbot executor is not enabled on this stack");
  if (status.error) skipBlocked(info, `Hyperbot connection is invalid: ${status.error}`);
  if (!status.configured) {
    skipBlocked(info, `Hyperbot connection is incomplete: missing ${status.missing.join(", ") || "unknown fields"}`);
  }
  if (!status.hasOwnerToken) {
    skipBlocked(info, "Hyperbot owner token is not configured, so Bot memory approvals cannot be bridged");
  }
  if (!status.botId) skipBlocked(info, "Hyperbot Bot binding (botId) is not configured");
  return status;
}

export async function setSessionApprovalMode(
  page: Page,
  sessionId: string,
  approvalMode: "always_allow" | "ask_for_dangerous" | "auto",
): Promise<void> {
  await api(page, `/api/sessions/${encodeURIComponent(sessionId)}`, {
    data: { approvalMode },
    method: "PATCH",
  });
}

/** Create another Session in the same owned Project, for cross-Session recall. */
export async function createSessionInProject(
  page: Page,
  project: Pick<DesktopFixture["project"], "id">,
  modelId: string,
  title: string,
  sessionSettings: Record<string, unknown> = {},
): Promise<RealSession> {
  const created = await api<RealSession>(page, `/api/projects/${encodeURIComponent(project.id)}/sessions`, {
    data: { approvalMode: "ask_for_dangerous", modelId, title },
    method: "POST",
  });
  return await api<RealSession>(page, `/api/sessions/${encodeURIComponent(created.id)}`, {
    data: { ...sessionSettings, modelId, title },
    method: "PATCH",
  });
}

export async function listPermissionRequests(page: Page, sessionId: string): Promise<PermissionRequestRow[]> {
  return await api<PermissionRequestRow[]>(
    page,
    `/api/permission-requests?sessionId=${encodeURIComponent(sessionId)}`,
  );
}

/** Wait for the pending Bot memory proposal the real model started. */
export async function waitForPendingBotMemoryProposal(
  page: Page,
  sessionId: string,
  timeout = 240_000,
): Promise<PermissionRequestRow> {
  let found: PermissionRequestRow | undefined;
  await expect.poll(async () => {
    const requests = await listPermissionRequests(page, sessionId);
    found = requests.find((request) =>
      request.state === "pending"
      && (request.resource === HYPERBOT_PROPOSE_RESOURCE || request.resource === HYPERBOT_REVISE_RESOURCE));
    return found?.id;
  }, {
    intervals: [1_000, 2_000, 5_000],
    message: "the real model should request Bot memory approval via propose_bot_memory",
    timeout,
  }).toBeTruthy();
  return found!;
}

export async function readRun(page: Page, sessionId: string, runId: string): Promise<RunRow> {
  const runs = await api<RunRow[]>(page, `/api/sessions/${encodeURIComponent(sessionId)}/runs`);
  const run = runs.find((candidate) => candidate.id === runId);
  if (!run) throw new Error(`Run ${runId} was not found in Session ${sessionId}`);
  return run;
}

export async function assistantAnswer(
  page: Page,
  sessionId: string,
  runId: string,
  timeout = 90_000,
): Promise<string> {
  let answer = "";
  await expect.poll(async () => {
    const run = await readRun(page, sessionId, runId);
    if (!run.assistantMessageId) return undefined;
    const detail = await api<SessionDetail>(page, `/api/sessions/${encodeURIComponent(sessionId)}`);
    const message = detail.messages?.find((candidate) =>
      candidate.id === run.assistantMessageId && candidate.role === "assistant");
    if (typeof message?.content !== "string") return undefined;
    answer = message.content;
    return answer;
  }, { message: `Run ${runId} should store an assistant answer`, timeout }).toBeTruthy();
  return answer;
}

/** Observe the desktop client's decision POSTs without intercepting them. */
export function watchPermissionDecisions(page: Page): PermissionDecisionWatcher {
  const posts: DecisionPost[] = [];
  const handler = (request: Request): void => {
    if (request.method() !== "POST") return;
    let id: string | undefined;
    try {
      const match = /\/api\/permission-requests\/([^/]+)\/decision$/u.exec(new URL(request.url()).pathname);
      if (match?.[1]) id = decodeURIComponent(match[1]);
    } catch {
      return;
    }
    if (!id) return;
    let body: unknown;
    try { body = request.postDataJSON(); } catch { body = undefined; }
    posts.push({ body, id });
  };
  page.on("request", handler);
  return { dispose: () => page.off("request", handler), posts };
}

/** A fresh browser context is a new desktop renderer process over the same stack. */
export async function openFreshDesktopPage(
  browser: Browser,
  origin: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: origin, viewport: { height: 900, width: 1440 } });
  const page = await context.newPage();
  await seedToken(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  return { context, page };
}

export async function listArtifacts(page: Page, sessionId: string): Promise<ArtifactRow[]> {
  return await api<ArtifactRow[]>(page, `/api/sessions/${encodeURIComponent(sessionId)}/artifacts`);
}

export async function latestArtifactVersion(
  page: Page,
  sessionId: string,
  artifactId: string,
): Promise<ArtifactVersionRow> {
  const versions = await api<ArtifactVersionRow[]>(
    page,
    `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/versions`,
  );
  const latest = [...versions].sort((left, right) => left.version - right.version).at(-1);
  if (!latest) throw new Error(`Artifact ${artifactId} has no versions`);
  return latest;
}

export async function artifactVersionContent(
  page: Page,
  sessionId: string,
  versionId: string,
): Promise<string> {
  const response = await page.request.get(
    `${API_ORIGIN}/api/sessions/${encodeURIComponent(sessionId)}/artifact-versions/${encodeURIComponent(versionId)}/content`,
    { headers: authorizationHeader() },
  );
  if (!response.ok()) throw new Error(`artifact version ${versionId} content -> HTTP ${response.status()}`);
  return await response.text();
}

/** Wait for the declared report artifact and its chip references (back-filled after declaration). */
export async function waitForCitedReport(
  page: Page,
  sessionId: string,
  preferredName: string,
  timeout = 180_000,
): Promise<{ artifact: ArtifactRow; version: ArtifactVersionRow }> {
  let artifact: ArtifactRow | undefined;
  await expect.poll(async () => {
    const artifacts = await listArtifacts(page, sessionId);
    artifact = artifacts.find((entry) => entry.logicalName === preferredName || entry.name === preferredName)
      ?? artifacts.filter((entry) => entry.kind === "markdown" || /\.md$/iu.test(entry.name))
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
    return artifact?.id;
  }, { message: `the run should declare the report artifact ${preferredName}`, timeout }).toBeTruthy();
  let version: ArtifactVersionRow | undefined;
  await expect.poll(async () => {
    version = await latestArtifactVersion(page, sessionId, artifact!.id);
    return version.references?.length ?? 0;
  }, { message: "the declared report should carry chip references", timeout: 90_000 }).toBeGreaterThan(0);
  return { artifact: artifact!, version: version! };
}

/**
 * Configured credentials must never reach the screen or an API payload the
 * case reads back. Only the boolean outcome is asserted; the value is never
 * printed in the failure message.
 */
export function assertNoCredentialExposure(text: string, where: string): void {
  const names = [
    "E2E_API_TOKEN",
    "E2E_LLM_TOKEN",
    "E2E_JUDGE_TOKEN",
    "SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN",
    "SCIENCE_AGENT_HYPERBOT_TOKEN",
  ];
  for (const name of names) {
    const value = process.env[name]?.trim() ?? "";
    if (value.length < 8) continue;
    expect(text.includes(value), `${where} must not expose ${name}`).toBe(false);
  }
}
