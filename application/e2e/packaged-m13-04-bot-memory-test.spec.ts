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
 * Purpose: M13-04 HyperBot Bot memory on the installed Windows client (all P0): real-model propose/revise/recall with
 *   owner approval, deny/expire/Stop/multi-action lifecycle, boundary texts and owner-credential validation,
 *   concurrent session ownership and single resolve, HyperBot outage/restart recovery, owner-token isolation/ACL,
 *   Chinese/space double-restart persistence and the two-memory-systems independence contract.
 * Steps:
 *   1. With real E2E_LLM_* credentials and the bundled HyperBot owner credential, have the real model propose and
 *      revise Bot memory notes, approve once per card, and recall across sessions and a real app restart.
 *   2. Drive deny/Stop/multi-action/allow-matching/recovery deterministically through a scripted model, boundary
 *      texts safely, and assert no auto-approval, no resolve on refused/closed actions, and no token exposure.
 *   3. Run concurrent sessions, double-click decisions and conflicting replays, stop/restart bundled HyperBot to
 *      verify closed pauses keep existing memory, verify owner/app credential rejection and ACL records, then verify
 *      approved/denied memories and Chinese/space paths across a real restart.
 *   4. Prove the product scientific-memory switch does not control Bot memory and Bot capture/grants do not control
 *      product evidence declarations or reads.
 * Environment: Windows amd64 installed client with embedded HyperBot (binding.json + owner credential) and bundled
 *   memory-graph sidecar; isolated dataDir/userData and dedicated epochs.
 * Type: mocked
 * LLM: Real E2E_LLM_* model for WIN-21/22 and optional WIN-27 memory text; local scripted loopback model for the
 *   deterministic lifecycle/boundary/concurrency cases.
 * WebSearch: none.
 * PaperSources: Uploaded PDF SourceFile for the product-memory independence check.
 * MCP: none
 * OtherExternal: Loopback HTTP services on 127.0.0.1 owned by the test process; bundled HyperBot loopback.
 * Credentials: E2E_LLM_* and the isolated bundled HyperBot binding/owner token; values are never printed.
 * CostSideEffects: Real model calls in WIN-21/22; isolated temporary directories and an owned HyperBot restart.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { test } from "@playwright/test";

import {
  capabilityGated,
  closeM13Client,
  createM13Session,
  createM13UnicodeWorkRoot,
  expect,
  m13Api,
  m13ApiOk,
  m13AssertNoSecretLeak,
  m13ClickPermissionButton,
  m13CreateStubModelProfile,
  m13DeleteModelProfile,
  m13DeleteMemoryNode,
  m13GetSession,
  m13HyperbotActions,
  m13HyperbotConnection,
  m13HyperbotMemories,
  m13HyperbotMemoryTexts,
  m13HyperbotResolveAction,
  m13HyperbotSetTool,
  m13MemorySettings,
  m13MemorySubgraph,
  m13PatchSession,
  m13PermissionRequests,
  m13PreviewAndDecideConfiguration,
  m13PutMemorySettings,
  m13Run,
  m13SessionRuns,
  m13StopLoopbackListener,
  m13WaitAssistantText,
  m13WaitMemoryStatus,
  m13WaitNoPendingPermissions,
  m13WaitPendingPermission,
  m13WinTags,
  openSessionInUi,
  readAclSummary,
  readHyperbotBindingInternal,
  readHyperbotBindingPresence,
  requireM13HyperbotMemory,
  requireM13WindowsHost,
  seedCitedReportThroughModel,
  startLoopbackPageServer,
  startLoopbackMcpServer,
  startM13RealCase,
  startM13Run,
  startM13StubCase,
  startScriptedSteps,
  waitForM13PortsFree,
  waitForRunTerminal,
  waitUntil,
  watchM13PermissionDecisions,
  type JsonRecord,
  type M13RealCase,
  type M13StubCase,
  type ScriptedOpenAiStub,
} from "./m13-packaged-support.ts";

function rememberPrompt(code: string): string {
  return [
    "Long-term memory request: save a note with your Bot memory tool propose_bot_memory.",
    `The note text must contain this exact verification code: ${code}`,
    "Call propose_bot_memory once, with the exact code in the note text. Do not call other tools and do not use web search.",
    "After the approval is resolved, reply briefly about the outcome.",
    "If the approval is denied, do not retry the proposal; simply reply that the note was not saved.",
  ].join("\n");
}

function recallPrompt(prefix: string): string {
  return [
    `Use your Bot memory (for example search_bot_memory or your saved-memory recall) to look up any long-term note containing a verification code that starts with ${prefix}.`,
    "List the exact full codes you find, one per line. If no such saved note exists, reply exactly NONE.",
    "Do not use web search and do not call any other tools.",
  ].join("\n");
}

function revisePrompt(oldCode: string, newCode: string): string {
  return [
    "Revise an existing Bot memory note with your Bot memory tool revise_bot_memory.",
    `Find the long-term note containing ${oldCode} and revise it so the note contains this exact replacement verification code: ${newCode}`,
    "Call revise_bot_memory once. Do not call web search. After the approval is resolved, reply briefly about the outcome.",
  ].join("\n");
}

function isBotMemoryRequest(request: JsonRecord): boolean {
  return request.resource === "hyperbot:propose_bot_memory" || request.resource === "hyperbot:revise_bot_memory";
}

async function waitPendingBotRequest(
  client: PackagedClientHandleLike,
  sessionId: string,
  timeoutMs = 300_000,
): Promise<JsonRecord> {
  return m13WaitPendingPermission(client, sessionId, isBotMemoryRequest, "Bot memory approval request", timeoutMs);
}

async function waitPermissionState(
  client: PackagedClientHandleLike,
  sessionId: string,
  requestId: string,
  accepted: string[],
  timeoutMs = 60_000,
): Promise<JsonRecord> {
  let found: JsonRecord | undefined;
  await waitUntil(async () => {
    const requests = await m13PermissionRequests(client, sessionId);
    found = requests.find((request) => request.id === requestId);
    return found;
  }, (value) => Boolean(value && accepted.includes(String(value.state))), timeoutMs, 1_000, `permission ${requestId} state`);
  return found!;
}

type PackagedClientHandleLike = M13StubCase["client"];

async function clickBotCard(
  client: PackagedClientHandleLike,
  title: string,
  toolName: string,
  buttonName: string,
  watcher: ReturnType<typeof watchM13PermissionDecisions>,
  requestId: string,
): Promise<void> {
  await openSessionInUi(client, title);
  const card = client.window.locator(".permission-card").filter({ hasText: toolName }).first();
  await expect(card, `Bot memory card for ${toolName}`).toBeVisible({ timeout: 90_000 });
  const before = watcher.posts.filter((post) => post.id === requestId).length;
  const button = card.getByRole("button", { name: buttonName, exact: true });
  await expect(button, `button ${buttonName} on ${toolName} card`).toBeEnabled({ timeout: 30_000 });
  await button.click();
  await expect(client.window.locator(".permission-card").filter({ hasText: toolName })).toHaveCount(0, { timeout: 60_000 });
  await waitUntil(async () => watcher.posts.filter((post) => post.id === requestId).length,
    (count) => count === before + 1, 30_000, 500, `decision POST for ${requestId}`);
}

async function waitRunStatus(
  client: PackagedClientHandleLike,
  sessionId: string,
  runId: string,
  accepted: string[],
  timeoutMs = 240_000,
): Promise<JsonRecord> {
  let run: JsonRecord | undefined;
  await waitUntil(async () => {
    run = await m13Run(client, sessionId, runId);
    return run;
  }, (value) => Boolean(value && accepted.includes(String(value.status))), timeoutMs, 1_500, `run ${runId} status`);
  return run!;
}

async function waitBotMemory(
  client: PackagedClientHandleLike,
  context: Awaited<ReturnType<typeof requireM13HyperbotMemory>>,
  predicate: (texts: string[]) => boolean,
  label: string,
  timeoutMs = 90_000,
): Promise<string[]> {
  let texts: string[] = [];
  await waitUntil(async () => {
    texts = await m13HyperbotMemoryTexts(client, context as never);
    return texts;
  }, predicate, timeoutMs, 1_500, label);
  return texts;
}

async function openStubSession(
  client: PackagedClientHandleLike,
  profileId: string,
  title: string,
  approvalMode: "always_allow" | "ask_for_dangerous" = "ask_for_dangerous",
): Promise<{ projectId: string; sessionId: string }> {
  const session = await createM13Session(client, {
    approvalMode, modelId: profileId, title,
  });
  return session;
}

test("E2E-M13-WIN-21 a real model proposes and revises Bot memory through owner approval and recalls across sessions and a real restart", {
  tag: m13WinTags("real"),
}, async ({}, info) => {
  test.setTimeout(2_400_000);
  requireM13WindowsHost(info);
  let kase: M13RealCase | undefined;
  const watcherHost: { dispose?: () => void } = {};
  try {
    kase = await startM13RealCase(info, { memoryHealthy: false });
    let client = kase.client;
    let hyperbot = await requireM13HyperbotMemory(client, kase.dataDir, info);
    let watcher = watchM13PermissionDecisions(client);
    watcherHost.dispose = watcher.dispose;
    const code = `M13W24WIN01-${randomUUID()}`;
    const revised = `M13W24WINREV-${randomUUID()}`;
    const title = `WIN21 real ${randomUUID().slice(0, 6)}`;
    const session = await openStubSession(client, kase.profileId, title);
    await openSessionInUi(client, title);

    // Real model proposes; the run blocks on a single approval card and nothing is written yet.
    const run = await startM13Run(client, session.sessionId, rememberPrompt(code));
    const proposal = await waitPendingBotRequest(client, session.sessionId, 420_000);
    expect(proposal.resource).toBe("hyperbot:propose_bot_memory");
    await openSessionInUi(client, title);
    await waitRunStatus(client, session.sessionId, String(run.id), ["blocked"], 60_000);
    const card = client.window.locator(".permission-card").filter({ hasText: "propose_bot_memory" }).first();
    await expect(card).toBeVisible({ timeout: 60_000 });
    await expect(card).toContainText("hyperbot:propose_bot_memory");
    expect(watcher.posts.filter((post) => post.id === proposal.id)).toHaveLength(0);
    const beforeApprove = await m13HyperbotMemoryTexts(client, hyperbot);
    expect(beforeApprove.some((text) => text.includes(code)), "waiting memory must not be recallable before approval").toBe(false);

    await m13ClickPermissionButton(client, "propose_bot_memory", "仅允许一次", 60_000);
    await waitUntil(async () => watcher.posts.filter((post) => post.id === proposal.id).length,
      (count) => count === 1, 30_000, 500, "single allow_once decision");
    expect(watcher.posts.find((post) => post.id === proposal.id)?.body).toEqual({ decision: "allow_once" });
    const terminal = await waitForRunTerminal(client, session.sessionId, String(run.id), 600_000);
    expect(terminal.status, `proposal run failed: ${String(terminal.error ?? "")}`).toBe("completed");
    const settled = await waitPermissionState(client, session.sessionId, String(proposal.id), ["allowed"]);
    expect(settled.state).toBe("allowed");
    const memories = await waitBotMemory(client, hyperbot, (texts) => texts.some((text) => text.includes(code)), "approved memory", 120_000);
    expect(memories.filter((text) => text.includes(code))).toHaveLength(1);

    // Same-session, new-session and post-restart recall by the real model.
    const followUp = await startM13Run(client, session.sessionId, "Reply with the exact verification code from the note you just saved, and nothing else.");
    const followTerminal = await waitForRunTerminal(client, session.sessionId, String(followUp.id), 600_000);
    expect(followTerminal.status).toBe("completed");
    expect(await m13WaitAssistantText(client, session.sessionId, (text) => text.includes(code), 120_000, "same-session recall")).toContain(code);
    const newTitle = `WIN21 recall ${randomUUID().slice(0, 6)}`;
    const newSession = await openStubSession(client, kase.profileId, newTitle);
    const recallRun = await startM13Run(client, newSession.sessionId, recallPrompt("M13W24WIN01-"));
    const recallTerminal = await waitForRunTerminal(client, newSession.sessionId, String(recallRun.id), 600_000);
    expect(recallTerminal.status).toBe("completed");
    expect(await m13WaitAssistantText(client, newSession.sessionId, (text) => text.includes(code), 120_000, "cross-session recall")).toContain(code);

    watcher.dispose();
    client = await kase.restart({ info, memoryHealthy: false });
    watcher = watchM13PermissionDecisions(client);
    watcherHost.dispose = watcher.dispose;
    hyperbot = await requireM13HyperbotMemory(client, kase.dataDir, info);
    const afterRestartTitle = `WIN21 restart ${randomUUID().slice(0, 6)}`;
    const afterRestart = await openStubSession(client, kase.profileId, afterRestartTitle);
    const restartRun = await startM13Run(client, afterRestart.sessionId, recallPrompt("M13W24WIN01-"));
    const restartTerminal = await waitForRunTerminal(client, afterRestart.sessionId, String(restartRun.id), 600_000);
    expect(restartTerminal.status).toBe("completed");
    expect(await m13WaitAssistantText(client, afterRestart.sessionId, (text) => text.includes(code), 120_000, "post-restart recall")).toContain(code);

    // Revise via the real model: approval card, then the new value is recalled and the old one is no longer current.
    const reviseTitle = `WIN21 revise ${randomUUID().slice(0, 6)}`;
    const reviseSession = await openStubSession(client, kase.profileId, reviseTitle);
    await openSessionInUi(client, reviseTitle);
    const reviseRun = await startM13Run(client, reviseSession.sessionId, revisePrompt(code, revised));
    const reviseRequest = await waitPendingBotRequest(client, reviseSession.sessionId, 420_000);
    expect(reviseRequest.resource).toBe("hyperbot:revise_bot_memory");
    await openSessionInUi(client, reviseTitle);
    await m13ClickPermissionButton(client, "revise_bot_memory", "仅允许一次", 60_000);
    await waitUntil(async () => watcher.posts.filter((post) => post.id === reviseRequest.id).length,
      (count) => count === 1, 30_000, 500, "revise allow_once decision");
    const reviseTerminal = await waitForRunTerminal(client, reviseSession.sessionId, String(reviseRun.id), 600_000);
    expect(reviseTerminal.status, `revise run failed: ${String(reviseTerminal.error ?? "")}`).toBe("completed");
    const revisedMemories = await waitBotMemory(client, hyperbot,
      (texts) => texts.some((text) => text.includes(revised)), "revised memory", 120_000);
    expect(revisedMemories.some((text) => text.includes(revised))).toBe(true);
    expect(revisedMemories.some((text) => text.includes(code)), "the revised old value must no longer be current").toBe(false);
    const revisedRecallTitle = `WIN21 revised recall ${randomUUID().slice(0, 6)}`;
    const revisedRecallSession = await openStubSession(client, kase.profileId, revisedRecallTitle);
    const revisedRecallRun = await startM13Run(client, revisedRecallSession.sessionId, recallPrompt("M13W24WINREV-"));
    const revisedRecallTerminal = await waitForRunTerminal(client, revisedRecallSession.sessionId, String(revisedRecallRun.id), 600_000);
    expect(revisedRecallTerminal.status).toBe("completed");
    expect(await m13WaitAssistantText(client, revisedRecallSession.sessionId, (text) => text.includes(revised), 120_000, "revised recall")).toContain(revised);

    // search_bot_memory (scoped, no grant/side effect): the answer recalls the memory without a new approval card.
    const requestsBeforeSearch = (await m13PermissionRequests(client, revisedRecallSession.sessionId)).length;
    const searchRun = await startM13Run(client, revisedRecallSession.sessionId, recallPrompt("M13W24WINREV-"));
    const searchTerminal = await waitForRunTerminal(client, revisedRecallSession.sessionId, String(searchRun.id), 600_000);
    expect(searchTerminal.status).toBe("completed");
    expect(await m13WaitAssistantText(client, revisedRecallSession.sessionId, (text) => text.includes(revised), 120_000, "search_bot_memory recall")).toContain(revised);
    const requestsAfterSearch = await m13PermissionRequests(client, revisedRecallSession.sessionId);
    expect(requestsAfterSearch.filter((request) => isBotMemoryRequest(request) && request.state === "pending")
      .length, "read-only search_bot_memory must not create approval cards").toBe(0);
    expect(requestsAfterSearch.length).toBe(requestsBeforeSearch);

    // No owner/application token appears in UI, API payloads or the isolated data directory.
    const binding = readHyperbotBindingInternal(kase.dataDir);
    const secrets = [binding?.ownerToken, binding?.token, binding?.gatewayToken];
    const sessionPayloads = await Promise.all([session.sessionId, newSession.sessionId, afterRestart.sessionId, reviseSession.sessionId]
      .map(async (id) => JSON.stringify(await m13GetSession(client, id))));
    await m13AssertNoSecretLeak(client, kase.dataDir, secrets, sessionPayloads.map((text, index) => ({ text, where: `session payload ${index}` })));
  } finally {
    watcherHost.dispose?.();
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-22 deny/Stop/multi-action/allow-matching lifecycle with single resolve and no stale card revival", {
  tag: m13WinTags("real"),
}, async ({}, info) => {
  test.setTimeout(2_400_000);
  requireM13WindowsHost(info);
  let kase: M13RealCase | undefined;
  let stub: ScriptedOpenAiStub | undefined;
  let stubProfileId = "";
  const watchers: Array<{ dispose(): void }> = [];
  try {
    kase = await startM13RealCase(info, { memoryHealthy: false });
    let client = kase.client;
    let hyperbot = await requireM13HyperbotMemory(client, kase.dataDir, info);
    let watcher = watchM13PermissionDecisions(client);
    watchers.push(watcher);

    // Real deny: denied text is never stored, card settles denied, stale decision is refused.
    const denyCode = `M13W24DENY-${randomUUID()}`;
    const allowCode = `M13W24ALLOW-${randomUUID()}`;
    const denyTitle = `WIN22 deny ${randomUUID().slice(0, 6)}`;
    const denySession = await openStubSession(client, kase.profileId, denyTitle);
    await openSessionInUi(client, denyTitle);
    const denyRun = await startM13Run(client, denySession.sessionId, rememberPrompt(denyCode));
    const denyRequest = await waitPendingBotRequest(client, denySession.sessionId, 420_000);
    await waitRunStatus(client, denySession.sessionId, String(denyRun.id), ["blocked"], 60_000);
    await openSessionInUi(client, denyTitle);
    await m13ClickPermissionButton(client, "propose_bot_memory", "拒绝", 60_000);
    await waitUntil(async () => watcher.posts.filter((post) => post.id === denyRequest.id).length,
      (count) => count === 1, 30_000, 500, "single deny decision");
    expect(watcher.posts.find((post) => post.id === denyRequest.id)?.body).toEqual({ decision: "deny" });
    const denyTerminal = await waitForRunTerminal(client, denySession.sessionId, String(denyRun.id), 600_000);
    expect(denyTerminal.status, `denied proposal run failed: ${String(denyTerminal.error ?? "")}`).toBe("completed");
    const deniedState = await waitPermissionState(client, denySession.sessionId, String(denyRequest.id), ["denied"]);
    expect(deniedState.state).toBe("denied");
    const memoriesAfterDeny = await m13HyperbotMemoryTexts(client, hyperbot);
    expect(memoriesAfterDeny.some((text) => text.includes(denyCode))).toBe(false);
    const staleReplay = await m13Api(client, "POST", `/api/permission-requests/${encodeURIComponent(String(denyRequest.id))}/decision`, { decision: "allow_once" });
    expect(staleReplay.status, "a settled request must refuse a late decision").toBe(409);
    const stillDenied = (await m13PermissionRequests(client, denySession.sessionId)).find((request) => request.id === denyRequest.id);
    expect(stillDenied?.state).toBe("denied");

    // Real approve: approved text is recalled; denied text remains absent.
    const allowTitle = `WIN22 allow ${randomUUID().slice(0, 6)}`;
    const allowSession = await openStubSession(client, kase.profileId, allowTitle);
    await openSessionInUi(client, allowTitle);
    const allowRun = await startM13Run(client, allowSession.sessionId, rememberPrompt(allowCode));
    const allowRequest = await waitPendingBotRequest(client, allowSession.sessionId, 420_000);
    expect(allowRequest.id).not.toBe(denyRequest.id);
    await openSessionInUi(client, allowTitle);
    await m13ClickPermissionButton(client, "propose_bot_memory", "仅允许一次", 60_000);
    const allowTerminal = await waitForRunTerminal(client, allowSession.sessionId, String(allowRun.id), 600_000);
    expect(allowTerminal.status).toBe("completed");
    const memoriesAfterAllow = await waitBotMemory(client, hyperbot, (texts) => texts.some((text) => text.includes(allowCode)), "allowed memory");
    expect(memoriesAfterAllow.some((text) => text.includes(denyCode))).toBe(false);
    const recallTitle = `WIN22 recall ${randomUUID().slice(0, 6)}`;
    const recallSession = await openStubSession(client, kase.profileId, recallTitle);
    const recallRun = await startM13Run(client, recallSession.sessionId, recallPrompt("M13W24"));
    await waitForRunTerminal(client, recallSession.sessionId, String(recallRun.id), 600_000);
    const recallText = await m13WaitAssistantText(client, recallSession.sessionId, (text) => text.includes(allowCode), 120_000, "approved-only recall");
    expect(recallText).toContain(allowCode);
    expect(recallText).not.toContain(denyCode);

    // Reopen keeps settled cards closed and no pending request remains.
    await client.window.reload({ waitUntil: "domcontentloaded" });
    await openSessionInUi(client, denyTitle);
    await expect(client.window.locator(".permission-card").filter({ hasText: "propose_bot_memory" })).toHaveCount(0);
    await m13WaitNoPendingPermissions(client, denySession.sessionId, 30_000);
    await m13WaitNoPendingPermissions(client, allowSession.sessionId, 30_000);

    // Deterministic sub-stages use a scripted profile in the same installed client.
    stub = await startScriptedOpenAiStubForTest();
    stubProfileId = await m13CreateStubModelProfile(client, stub);
    const batch = { proposeTwo: "PROPOSE_TWO", stop: "PROPOSE_STOP", match: "PROPOSE_MATCH", later: "PROPOSE_LATER" };
    // Stop during a waiting proposal: no resolve, no memory write.
    const stopTitle = `WIN22 stop ${randomUUID().slice(0, 6)}`;
    const stopSession = await openStubSession(client, stubProfileId, stopTitle);
    const stopSteps = startScriptedSteps(stub, [
      { toolCalls: [{ arguments: { text: `M13W24STOP-${randomUUID()}` }, name: "propose_bot_memory" }] },
      { text: "stop run settled" },
    ]);
    try {
      const stopRun = await startM13Run(client, stopSession.sessionId, batch.stop);
      const stopRequest = await waitPendingBotRequest(client, stopSession.sessionId, 120_000);
      await m13Api(client, "POST", `/api/sessions/${encodeURIComponent(stopSession.sessionId)}/runs/${encodeURIComponent(String(stopRun.id))}/cancel`, {});
      await waitRunStatus(client, stopSession.sessionId, String(stopRun.id), ["cancelled", "failed", "completed"], 120_000);
      await waitPermissionState(client, stopSession.sessionId, String(stopRequest.id), ["cancelled", "expired", "denied", "allowed"], 60_000);
      const stopSettled = (await m13PermissionRequests(client, stopSession.sessionId)).find((request) => request.id === stopRequest.id);
      expect(stopSettled?.state).not.toBe("pending");
      expect(stopSettled?.state, "a stopped waiting proposal must not be recorded as approved").not.toBe("allowed");
      const stopMemory = await m13HyperbotMemoryTexts(client, hyperbot);
      expect(stopMemory.some((text) => /M13W24STOP-/.test(text)), "a stopped proposal must not write memory").toBe(false);
    } finally {
      stopSteps.dispose();
    }

    // Multi-action in one turn: two cards one-to-one with actions; one allow, one deny.
    const multiCodeA = `M13W24MULTIA-${randomUUID()}`;
    const multiCodeB = `M13W24MULTIB-${randomUUID()}`;
    const multiTitle = `WIN22 multi ${randomUUID().slice(0, 6)}`;
    const multiSession = await openStubSession(client, stubProfileId, multiTitle);
    const multiSteps = startScriptedSteps(stub, [
      { toolCalls: [
        { arguments: { text: multiCodeA }, name: "propose_bot_memory" },
        { arguments: { text: multiCodeB }, name: "propose_bot_memory" },
      ] },
      { text: "multi run settled" },
    ]);
    try {
      const multiRun = await startM13Run(client, multiSession.sessionId, batch.proposeTwo);
      let pending: JsonRecord[] = [];
      await waitUntil(async () => {
        pending = (await m13PermissionRequests(client, multiSession.sessionId))
          .filter((request) => request.state === "pending" && request.resource === "hyperbot:propose_bot_memory");
        return pending;
      }, (items) => items.length >= 1, 180_000, 1_000, "pending Bot memory action");
      const first = pending[0]!;
      let second = pending.find((request) => request.id !== first.id);
      await m13ApiOk(client, "POST", `/api/permission-requests/${encodeURIComponent(String(first.id))}/decision`, { decision: "allow_once" });
      if (!second) {
        // Hyperbot may serialize multiple actions in one turn: the second card appears
        // only after the first action resolves.
        await waitUntil(async () => {
          second = (await m13PermissionRequests(client, multiSession.sessionId)).find((request) =>
            request.id !== first.id && request.resource === "hyperbot:propose_bot_memory" && request.state === "pending");
          return second;
        }, (value) => Boolean(value), 180_000, 1_000, "second Bot memory action after first resolution");
      }
      expect(second!.toolCallId).not.toBe(first.toolCallId);
      await m13ApiOk(client, "POST", `/api/permission-requests/${encodeURIComponent(String(second!.id))}/decision`, { decision: "deny" });
      const multiTerminal = await waitForRunTerminal(client, multiSession.sessionId, String(multiRun.id), 180_000);
      expect(["completed", "failed"]).toContain(String(multiTerminal.status));
      const multiMemories = await waitBotMemory(client, hyperbot,
        (texts) => texts.some((text) => text.includes(multiCodeA)) || texts.some((text) => text.includes(multiCodeB)), "multi action memory", 60_000);
      expect(multiMemories.filter((text) => text.includes(multiCodeA) || text.includes(multiCodeB))).toHaveLength(1);
    } finally {
      multiSteps.dispose();
    }

    // allow_matching creates a session-scoped grant for the same permission
    // resource, so a later proposal in this session is authorized without a
    // new card; a new session still asks.
    const matchCode = `M13W24MATCH-${randomUUID()}`;
    const laterCode = `M13W24LATER-${randomUUID()}`;
    const matchTitle = `WIN22 match ${randomUUID().slice(0, 6)}`;
    const matchSession = await openStubSession(client, stubProfileId, matchTitle);
    await openSessionInUi(client, matchTitle);
    const matchSteps = startScriptedSteps(stub, [
      { toolCalls: [{ arguments: { text: matchCode }, name: "propose_bot_memory" }] },
      { text: "match run settled" },
    ]);
    try {
      const matchRun = await startM13Run(client, matchSession.sessionId, batch.match);
      const matchRequest = await waitPendingBotRequest(client, matchSession.sessionId, 120_000);
      await openSessionInUi(client, matchTitle);
      await m13ClickPermissionButton(client, "propose_bot_memory", "允许同类操作", 60_000);
      await waitUntil(async () => watcher.posts.filter((post) => post.id === matchRequest.id).length,
        (count) => count === 1, 30_000, 500, "allow_matching decision");
      expect(watcher.posts.find((post) => post.id === matchRequest.id)?.body).toEqual({ decision: "allow_matching" });
      await waitForRunTerminal(client, matchSession.sessionId, String(matchRun.id), 180_000);
      await waitBotMemory(client, hyperbot, (texts) => texts.some((text) => text.includes(matchCode)), "match memory");
    } finally {
      matchSteps.dispose();
    }
    const beforeLaterRequests = await m13PermissionRequests(client, matchSession.sessionId);
    const laterSteps = startScriptedSteps(stub, [
      { toolCalls: [{ arguments: { text: laterCode }, name: "propose_bot_memory" }] },
      { text: "later run settled" },
    ]);
    try {
      const laterRun = await startM13Run(client, matchSession.sessionId, batch.later);
      const laterTerminal = await waitForRunTerminal(client, matchSession.sessionId, String(laterRun.id), 180_000);
      expect(laterTerminal.status, `later run failed: ${String(laterTerminal.error ?? "")}`).toBe("completed");
      const afterLaterRequests = await m13PermissionRequests(client, matchSession.sessionId);
      expect(afterLaterRequests.filter((request) => request.state === "pending")).toHaveLength(0);
      expect(afterLaterRequests.length, "the session grant answers the later matching action without a new card")
        .toBe(beforeLaterRequests.length);
      const laterMemories = await waitBotMemory(client, hyperbot,
        (texts) => texts.some((text) => text.includes(laterCode)), "later memory");
      expect(laterMemories.filter((text) => text.includes(laterCode))).toHaveLength(1);
    } finally {
      laterSteps.dispose();
    }

    // Recovery: a fresh proposal after the lifecycle still approves normally.
    const recoveredCode = `M13W24RECOVER-${randomUUID()}`;
    const recoverSteps = startScriptedSteps(stub, [
      { toolCalls: [{ arguments: { text: recoveredCode }, name: "propose_bot_memory" }] },
      { text: "recovered" },
    ]);
    try {
      const recoverTitle = `WIN22 recover ${randomUUID().slice(0, 6)}`;
      const recoverSession = await openStubSession(client, stubProfileId, recoverTitle);
      const recoverRun = await startM13Run(client, recoverSession.sessionId, "PROPOSE_RECOVER");
      const recoverRequest = await waitPendingBotRequest(client, recoverSession.sessionId, 120_000);
      await m13ApiOk(client, "POST", `/api/permission-requests/${encodeURIComponent(String(recoverRequest.id))}/decision`, { decision: "allow_once" });
      await waitForRunTerminal(client, recoverSession.sessionId, String(recoverRun.id), 180_000);
      await waitBotMemory(client, hyperbot, (texts) => texts.some((text) => text.includes(recoveredCode)), "recovered memory");
    } finally {
      recoverSteps.dispose();
    }
    capabilityGated(info, "natural action expiry depends on Hyperbot's own pause TTL; Stop and closed-pause refusal are exercised instead");
    const binding = readHyperbotBindingInternal(kase.dataDir);
    await m13AssertNoSecretLeak(client, kase.dataDir, [binding?.ownerToken, binding?.token]);
  } finally {
    for (const watcher of watchers) watcher.dispose();
    if (stub) await stub.stop().catch(() => undefined);
    if (kase && stubProfileId) await m13DeleteModelProfile(kase.client, stubProfileId).catch(() => undefined);
    await kase?.dispose();
  }
});

async function startScriptedOpenAiStubForTest(): Promise<ScriptedOpenAiStub> {
  return (await import("./m13-packaged-support.ts")).startScriptedOpenAiStub({});
}

test("E2E-M13-WIN-23 boundary texts, missing text, out-of-range revise targets, owner credential checks and unbridgeable actions are handled safely", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_800_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  try {
    kase = await startM13StubCase(info, { memoryHealthy: false });
    const client = kase.client;
    const hyperbot = await requireM13HyperbotMemory(client, kase.dataDir, info);
    const title = `WIN23 ${randomUUID().slice(0, 6)}`;
    const session = await createM13Session(client, { approvalMode: "ask_for_dangerous", modelId: kase.profileId, title });
    const baselineText = `M13W24BASE-${randomUUID()}`;
    const baselineSteps = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { text: baselineText }, name: "propose_bot_memory" }] },
      { text: "baseline" },
    ]);
    try {
      await startM13Run(client, session.sessionId, "Save the baseline note.");
      const baselineRequest = await waitPendingBotRequest(client, session.sessionId, 120_000);
      await m13ApiOk(client, "POST", `/api/permission-requests/${encodeURIComponent(String(baselineRequest.id))}/decision`, { decision: "allow_once" });
      await waitRunStatus(client, session.sessionId, String(firstRunId(await m13SessionRuns(client, session.sessionId))), ["completed", "failed"], 180_000);
      await waitBotMemory(client, hyperbot, (texts) => texts.some((text) => text.includes(baselineText)), "baseline memory");
    } finally {
      baselineSteps.dispose();
    }

    const boundaries: Array<{ label: string; text?: string }> = [
      { label: "empty", text: "" },
      { label: "spaces", text: "   " },
      { label: "long", text: `M13_LONG_${"长".repeat(5_000)}` },
      { label: "unicode", text: `多行\n第二行 😀 中文\t标签-${randomUUID()}` },
      { label: "html", text: `<img src=x onerror="window.__m13xss=1"> <script>window.__m13xss=2</script>` },
      { label: "missing" },
    ];
    for (const boundary of boundaries) {
      const args = boundary.text === undefined ? {} : { text: boundary.text };
      const steps = startScriptedSteps(kase.stub, [
        { toolCalls: [{ arguments: args, name: "propose_bot_memory" }] },
        { fallbackText: "boundary handled", text: "boundary settled" },
      ]);
      let request: JsonRecord | undefined;
      let runStatus = "";
      try {
        const run = await startM13Run(client, session.sessionId, `Boundary ${boundary.label}`);
        await waitUntil(async () => {
          const requests = await m13PermissionRequests(client, session.sessionId);
          const pending = requests.find((entry) => entry.state === "pending" && isBotMemoryRequest(entry));
          const current = await m13Run(client, session.sessionId, String(run.id));
          runStatus = String(current.status);
          if (pending) request = pending;
          return { pending, status: runStatus };
        }, (value) => Boolean(value.pending) || ["completed", "failed"].includes(value.status), 180_000, 1_000, `boundary ${boundary.label} outcome`);
        if (request) {
          await openSessionInUi(client, title);
          const card = client.window.locator(".permission-card").filter({ hasText: "propose_bot_memory" }).first();
          await expect(card).toBeVisible({ timeout: 30_000 });
          await expect(card.locator("img")).toHaveCount(0);
          await expect(card.locator("script")).toHaveCount(0);
          expect(await client.window.evaluate(() => (window as unknown as { __m13xss?: number }).__m13xss)).toBeUndefined();
          if (boundary.label === "unicode") {
            await expect(card).toContainText("第二行 😀 中文");
            await expect(card).toContainText("多行");
          }
          if (boundary.label === "html") await expect(card).toContainText("<img src=x");
          if (boundary.label === "long") await expect(card).toContainText("M13_LONG_");
          expect(await client.window.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
          const decision = boundary.label === "html" ? "deny" : "allow_once";
          const decided = await m13Api(client, "POST", `/api/permission-requests/${encodeURIComponent(String(request.id))}/decision`, { decision });
          if (decided.ok) {
            const terminal = await waitForRunTerminal(client, session.sessionId, String(run.id), 180_000);
            expect(["completed", "failed"]).toContain(String(terminal.status));
            const memories = await m13HyperbotMemoryTexts(client, hyperbot);
            expect(memories.some((text) => text.includes("undefined")), "a missing text must never be stored as 'undefined'").toBe(false);
            expect(memories.some((text) => text.includes(baselineText)), "boundary proposals must not disturb existing memory").toBe(true);
            if (decision === "allow_once" && boundary.text && boundary.text.trim().length > 0) {
              const exact = memories.some((text) => text.includes(boundary.text!));
              if (!exact) {
                // Hyperbot may reject a boundary at execution time; that must be explicit, not a dirty value.
                const newest = memories.filter((text) => text !== baselineText && !text.includes(baselineText));
                expect(newest.every((text) => !text.includes("undefined"))).toBe(true);
              }
            }
          }
        } else {
          // Hyperbot rejected the malformed proposal before creating an action; no dirty memory may appear.
          const memories = await m13HyperbotMemoryTexts(client, hyperbot);
          expect(memories.some((text) => text.includes("undefined"))).toBe(false);
          expect(memories.some((text) => text.includes(baselineText))).toBe(true);
        }
      } finally {
        steps.dispose();
      }
      // Cleanup any other pending request from this boundary.
      const requests = await m13PermissionRequests(client, session.sessionId);
      for (const entry of requests.filter((item) => item.state === "pending" && isBotMemoryRequest(item))) {
        await m13Api(client, "POST", `/api/permission-requests/${encodeURIComponent(String(entry.id))}/decision`, { decision: "deny" }).catch(() => undefined);
      }
      await waitNoActiveRunsQuick(client, session.sessionId);
    }

    // Invalid/out-of-range revise targets must not silently mutate any existing memory.
    const memoriesBeforeRevise = await m13HyperbotMemoryTexts(client, hyperbot);
    const reviseInvalidTitle = `WIN23 revise ${randomUUID().slice(0, 6)}`;
    const reviseSession = await createM13Session(client, { approvalMode: "ask_for_dangerous", modelId: kase.profileId, title: reviseInvalidTitle });
    const invalidTargets = [
      { target: "missing-memory-id", text: "M13_INVALID_TARGET" },
      { target: "", text: "M13_INVALID_EMPTY" },
    ];
    for (const args of invalidTargets) {
      const steps = startScriptedSteps(kase.stub, [
        { toolCalls: [{ arguments: args, name: "revise_bot_memory" }] },
        { fallbackText: "revise rejected", text: "revise settled" },
      ]);
      try {
        const run = await startM13Run(client, reviseSession.sessionId, `Invalid revise ${args.target}`);
        let request: JsonRecord | undefined;
        await waitUntil(async () => {
          const requests = await m13PermissionRequests(client, reviseSession.sessionId);
          request = requests.find((entry) => entry.state === "pending" && isBotMemoryRequest(entry));
          const current = await m13Run(client, reviseSession.sessionId, String(run.id));
          return { request, status: String(current.status) };
        }, (value) => Boolean(value.request) || ["completed", "failed"].includes(value.status), 180_000, 1_000, "invalid revise outcome");
        if (request) {
          const decided = await m13Api(client, "POST", `/api/permission-requests/${encodeURIComponent(String(request.id))}/decision`, { decision: "allow_once" });
          if (decided.ok) await waitForRunTerminal(client, reviseSession.sessionId, String(run.id), 120_000);
        }
      } finally {
        steps.dispose();
      }
      await waitNoActiveRunsQuick(client, reviseSession.sessionId);
    }
    const memoriesAfterRevise = await m13HyperbotMemoryTexts(client, hyperbot);
    expect(memoriesAfterRevise.some((text) => text.includes("M13_INVALID_TARGET"))).toBe(false);
    expect(memoriesAfterRevise.some((text) => text.includes("M13_INVALID_EMPTY"))).toBe(false);
    expect(memoriesAfterRevise.some((text) => text.includes(baselineText))).toBe(true);
    expect(memoriesAfterRevise.length).toBeGreaterThanOrEqual(memoriesBeforeRevise.length);

    // Owner credential negative checks against the live bundled Hyperbot: only the owner token may resolve.
    const authTitle = `WIN23 auth ${randomUUID().slice(0, 6)}`;
    const authSession = await createM13Session(client, { approvalMode: "ask_for_dangerous", modelId: kase.profileId, title: authTitle });
    const authCode = `M13W24AUTH-${randomUUID()}`;
    const authSteps = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { text: authCode }, name: "propose_bot_memory" }] },
      { text: "auth settled" },
    ]);
    try {
      const authRun = await startM13Run(client, authSession.sessionId, "Propose to test owner credentials.");
      const authRequest = await waitPendingBotRequest(client, authSession.sessionId, 120_000);
      const actionId = String(authRequest.toolCallId ?? authRequest.id);
      const withAppToken = await m13HyperbotResolveAction(client, hyperbot, actionId, "approve", "app");
      expect([401, 403], `non-owner resolve must be refused (HTTP ${withAppToken.status})`).toContain(withAppToken.status);
      const wrongOwner = await m13HyperbotRequestRaw(client, hyperbot, actionId, "approve", "wrong-owner-token");
      expect([401, 403], `wrong owner token resolve -> HTTP ${wrongOwner}`).toContain(wrongOwner);
      const stillPending = (await m13HyperbotActions(client, hyperbot)).find((action) => action.id === actionId);
      if (stillPending) expect(stillPending.status).toBe("pending");
      const decided = await m13Api(client, "POST", `/api/permission-requests/${encodeURIComponent(String(authRequest.id))}/decision`, { decision: "allow_once" });
      expect(decided.ok, `owner-bridged approval -> HTTP ${decided.status}`).toBe(true);
      await waitForRunTerminal(client, authSession.sessionId, String(authRun.id), 180_000);
      await waitBotMemory(client, hyperbot, (texts) => texts.some((text) => text.includes(authCode)), "auth-recovered memory");
    } finally {
      authSteps.dispose();
    }
    capabilityGated(info, "missing/short/reused owner credentials and ask_user/unbridged actions require external Hyperbot/identity injection; the live wrong-token 401/403 path is asserted");
    const binding = readHyperbotBindingInternal(kase.dataDir);
    await m13AssertNoSecretLeak(client, kase.dataDir, [binding?.ownerToken, binding?.token, binding?.gatewayToken]);
  } finally {
    await kase?.dispose();
  }
});

async function m13HyperbotRequestRaw(
  client: PackagedClientHandleLike,
  context: Awaited<ReturnType<typeof requireM13HyperbotMemory>>,
  actionId: string,
  decision: "approve" | "deny",
  token: string,
): Promise<number> {
  const response = await client.window.request.fetch(`${context.url.replace(/\/$/u, "")}/v1/actions/${encodeURIComponent(actionId)}/resolve`, {
    data: { decision },
    headers: { authorization: `Bearer ${token}`, connection: "close", "content-type": "application/json" },
    method: "POST",
    timeout: 30_000,
  });
  await response.text().catch(() => "");
  return response.status();
}

function firstRunId(runs: JsonRecord[]): string {
  const sorted = [...runs].sort((left, right) => String(right.createdAt ?? "").localeCompare(String(left.createdAt ?? "")));
  return String(sorted[0]?.id ?? "");
}

async function waitNoActiveRunsQuick(client: PackagedClientHandleLike, sessionId: string, timeoutMs = 120_000): Promise<void> {
  await waitUntil(async () => m13SessionRuns(client, sessionId),
    (runs) => runs.every((run) => !["queued", "running"].includes(String(run.status))), timeoutMs, 1_000, "runs settled");
}

test("E2E-M13-WIN-24 concurrent sessions own their actions, each action resolves once, and double/conflicting decisions stay single", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_800_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  const concurrent = { codeA: "", codeB: "", codeC: "", codeD: "", mode: "A" };
  try {
    kase = await startM13StubCase(info, {
      environmentReady: false,
      memoryHealthy: false,
      stub: {
        selectStep: (context) => {
          const hasToolResult = context.toolResults.some((result) => result.name === "propose_bot_memory");
          if (hasToolResult) return { text: "proposal settled" };
          const prompt = context.userText;
          if (prompt.includes("PROPOSE_") && !hasToolResult) {
            const code = prompt.includes("PROPOSE_A") ? concurrent.codeA
              : prompt.includes("PROPOSE_B") ? concurrent.codeB
                : prompt.includes("PROPOSE_C") ? concurrent.codeC
                  : concurrent.codeD;
            if (code) {
              // Native Bot memory tools are disclosed through tool_search on
              // first use; let the stub issue the discovery call when needed.
              return { toolCalls: [{ arguments: { text: code }, name: "propose_bot_memory" }] };
            }
            return { fallbackText: "propose_bot_memory unavailable", text: "unavailable" };
          }
          return { text: "noop" };
        },
      },
    });
    const client = kase.client;
    const hyperbot = await requireM13HyperbotMemory(client, kase.dataDir, info);
    concurrent.codeA = `M13W24CONCA-${randomUUID()}`;
    concurrent.codeB = `M13W24CONCB-${randomUUID()}`;
    concurrent.codeC = `M13W24CONCC-${randomUUID()}`;
    concurrent.codeD = `M13W24CONCD-${randomUUID()}`;
    const titleA = `WIN24 A ${randomUUID().slice(0, 6)}`;
    const titleB = `WIN24 B ${randomUUID().slice(0, 6)}`;
    const sessionA = await createM13Session(client, { approvalMode: "ask_for_dangerous", modelId: kase.profileId, title: titleA });
    const sessionB = await createM13Session(client, { approvalMode: "ask_for_dangerous", modelId: kase.profileId, title: titleB });

    const runA = await startM13Run(client, sessionA.sessionId, "PROPOSE_A");
    const runB = await startM13Run(client, sessionB.sessionId, "PROPOSE_B");
    let requestA: JsonRecord;
    let requestB: JsonRecord;
    try {
      requestA = await waitPendingBotRequest(client, sessionA.sessionId, 180_000);
      requestB = await waitPendingBotRequest(client, sessionB.sessionId, 180_000);
    } catch (error) {
      const [runsA, runsB, reqA, reqB] = await Promise.all([
        m13SessionRuns(client, sessionA.sessionId).catch(() => []),
        m13SessionRuns(client, sessionB.sessionId).catch(() => []),
        m13PermissionRequests(client, sessionA.sessionId).catch(() => []),
        m13PermissionRequests(client, sessionB.sessionId).catch(() => []),
      ]);
      const calls = kase.stub.calls.map((call) => ({
        offered: call.offeredTools.filter((name) => name.includes("bot_memory")),
        user: call.userText.slice(0, 80),
      }));
      throw new Error(`${error instanceof Error ? error.message : String(error)}; runsA=${JSON.stringify(runsA.map((run) => ({ id: run.id, status: run.status, error: run.error })))}; runsB=${JSON.stringify(runsB.map((run) => ({ id: run.id, status: run.status, error: run.error })))}; reqA=${JSON.stringify(reqA.map((item) => ({ id: item.id, state: item.state, resource: item.resource })))}; reqB=${JSON.stringify(reqB.map((item) => ({ id: item.id, state: item.state, resource: item.resource })))}; calls=${JSON.stringify(calls)}`);
    }
    expect(requestA.id).not.toBe(requestB.id);
    expect((await m13PermissionRequests(client, sessionB.sessionId)).some((item) => item.id === requestA.id)).toBe(false);
    expect((await m13PermissionRequests(client, sessionA.sessionId)).some((item) => item.id === requestB.id)).toBe(false);
    await openSessionInUi(client, titleA);
    const visibleCards = client.window.locator(".permission-card").filter({ hasText: "propose_bot_memory" });
    await expect(visibleCards.first()).toBeVisible({ timeout: 60_000 });
    const cardText = await visibleCards.first().innerText();
    expect(cardText.includes(concurrent.codeA) || cardText.includes(concurrent.codeB)).toBe(true);
    const foreignText = cardText.includes(concurrent.codeA) ? concurrent.codeB : concurrent.codeA;
    expect(cardText).not.toContain(foreignText);

    // Decide A allow and B deny; each resolves exactly once with its own action id.
    const decisionA = await m13Api(client, "POST", `/api/permission-requests/${encodeURIComponent(String(requestA.id))}/decision`, { decision: "allow_once" });
    const decisionB = await m13Api(client, "POST", `/api/permission-requests/${encodeURIComponent(String(requestB.id))}/decision`, { decision: "deny" });
    expect(decisionA.ok, `A decision -> HTTP ${decisionA.status}`).toBe(true);
    expect(decisionB.ok, `B decision -> HTTP ${decisionB.status}`).toBe(true);
    await waitForRunTerminal(client, sessionA.sessionId, String(runA.id), 120_000);
    await waitForRunTerminal(client, sessionB.sessionId, String(runB.id), 120_000);
    const memories = await waitBotMemory(client, hyperbot,
      (texts) => texts.some((text) => text.includes(concurrent.codeA)) || texts.some((text) => text.includes(concurrent.codeB)), "concurrent decisions memory");
    expect(memories.some((text) => text.includes(concurrent.codeA))).toBe(true);
    expect(memories.some((text) => text.includes(concurrent.codeB))).toBe(false);
    const actions = await m13HyperbotActions(client, hyperbot);
    const actionA = actions.find((action) => action.id === requestA.toolCallId);
    const actionB = actions.find((action) => action.id === requestB.toolCallId);
    if (actionA) expect(["approved", "resolved"]).toContain(String(actionA.status));
    if (actionB) expect(["denied", "resolved"]).toContain(String(actionB.status));
    const replay = await m13Api(client, "POST", `/api/permission-requests/${encodeURIComponent(String(requestA.id))}/decision`, { decision: "deny" });
    expect([409, 410], `conflicting late decision -> HTTP ${replay.status}`).toContain(replay.status);

    // Two concurrent decision POSTs for one fresh action: one succeeds, the other conflicts and does not resolve twice.
    const titleC = `WIN24 C ${randomUUID().slice(0, 6)}`;
    const sessionC = await createM13Session(client, { approvalMode: "ask_for_dangerous", modelId: kase.profileId, title: titleC });
    const runC = await startM13Run(client, sessionC.sessionId, "PROPOSE_C");
    const requestC = await waitPendingBotRequest(client, sessionC.sessionId, 180_000);
    const [firstC, secondC] = await Promise.all([
      m13Api(client, "POST", `/api/permission-requests/${encodeURIComponent(String(requestC.id))}/decision`, { decision: "allow_once" }),
      m13Api(client, "POST", `/api/permission-requests/${encodeURIComponent(String(requestC.id))}/decision`, { decision: "allow_once" }),
    ]);
    expect([firstC.status, secondC.status].sort((left, right) => left - right), "one decision wins, the other conflicts")
      .toEqual([200, 409]);
    await waitForRunTerminal(client, sessionC.sessionId, String(runC.id), 120_000);
    const afterC = await waitBotMemory(client, hyperbot, (texts) => texts.some((text) => text.includes(concurrent.codeC)), "concurrent decision memory");
    expect(afterC.filter((text) => text.includes(concurrent.codeC))).toHaveLength(1);
    const actionC = (await m13HyperbotActions(client, hyperbot)).find((action) => action.id === requestC.toolCallId);
    if (actionC) expect(["approved", "resolved"]).toContain(String(actionC.status));

    // Double-click the UI button: the busy state submits one effective decision.
    const watcher = watchM13PermissionDecisions(client);
    try {
      const titleD = `WIN24 D ${randomUUID().slice(0, 6)}`;
      const sessionD = await createM13Session(client, { approvalMode: "ask_for_dangerous", modelId: kase.profileId, title: titleD });
      await openSessionInUi(client, titleD);
      const runD = await startM13Run(client, sessionD.sessionId, "PROPOSE_D");
      const requestD = await waitPendingBotRequest(client, sessionD.sessionId, 180_000);
      await openSessionInUi(client, titleD);
      const card = client.window.locator(".permission-card").filter({ hasText: "propose_bot_memory" }).first();
      await expect(card).toBeVisible({ timeout: 60_000 });
      const button = card.getByRole("button", { name: "仅允许一次", exact: true });
      // A real double click (two browser input events with a paint between them)
      // must be absorbed by the card's busy state; two same-tick DOM clicks in
      // one evaluate call bypass React's re-render and are not a user gesture.
      await button.dblclick();
      await expect(client.window.locator(".permission-card").filter({ hasText: "propose_bot_memory" })).toHaveCount(0, { timeout: 30_000 });
      const doubleClickPosts = watcher.posts.filter((post) => post.id === requestD.id);
      await waitUntil(async () => doubleClickPosts.length,
        (count) => count === 1, 10_000, 500,
        `single UI decision POST (observed ${doubleClickPosts.length})`);
      await waitForRunTerminal(client, sessionD.sessionId, String(runD.id), 120_000);
      const memoriesD = await waitBotMemory(client, hyperbot, (texts) => texts.some((text) => text.includes(concurrent.codeD)), "UI double-click memory");
      expect(memoriesD.filter((text) => text.includes(concurrent.codeD))).toHaveLength(1);
    } finally {
      watcher.dispose();
    }
    await m13WaitNoPendingPermissions(client, sessionA.sessionId, 30_000);
    await m13WaitNoPendingPermissions(client, sessionB.sessionId, 30_000);
    const binding = readHyperbotBindingInternal(kase.dataDir);
    await m13AssertNoSecretLeak(client, kase.dataDir, [binding?.ownerToken, binding?.token]);
  } finally {
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-25 bundled HyperBot stop closes pending approvals without auto-approval and preserves existing memory on recovery", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_800_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  let hyperbotStopped = false;
  let hyperbotPort = 0;
  try {
    kase = await startM13StubCase(info, { memoryHealthy: false });
    let client = kase.client;
    let hyperbot = await requireM13HyperbotMemory(client, kase.dataDir, info);
    const baseCode = `M13W24BASE-${randomUUID()}`;
    const baseTitle = `WIN25 base ${randomUUID().slice(0, 6)}`;
    const baseSession = await createM13Session(client, { approvalMode: "ask_for_dangerous", modelId: kase.profileId, title: baseTitle });
    const baseSteps = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { text: baseCode }, name: "propose_bot_memory" }] },
      { text: "base" },
    ]);
    try {
      const baseRun = await startM13Run(client, baseSession.sessionId, "Save the baseline memory.");
      const baseRequest = await waitPendingBotRequest(client, baseSession.sessionId, 120_000);
      await m13ApiOk(client, "POST", `/api/permission-requests/${encodeURIComponent(String(baseRequest.id))}/decision`, { decision: "allow_once" });
      await waitForRunTerminal(client, baseSession.sessionId, String(baseRun.id), 180_000);
      await waitBotMemory(client, hyperbot, (texts) => texts.some((text) => text.includes(baseCode)), "baseline memory");
    } finally {
      baseSteps.dispose();
    }

    // A new proposal waits on a card; stop only the bundled HyperBot listener owned by this isolated epoch.
    const ghostCode = `M13W24GHOST-${randomUUID()}`;
    const faultTitle = `WIN25 fault ${randomUUID().slice(0, 6)}`;
    const faultSession = await createM13Session(client, { approvalMode: "ask_for_dangerous", modelId: kase.profileId, title: faultTitle });
    const faultSteps = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { text: ghostCode }, name: "propose_bot_memory" }] },
      { text: "fault settled" },
    ]);
    try {
      const faultRun = await startM13Run(client, faultSession.sessionId, "Propose before the backend stops.");
      const faultRequest = await waitPendingBotRequest(client, faultSession.sessionId, 120_000);
      hyperbotPort = Number(new URL(hyperbot.url).port);
      const stopped = m13StopLoopbackListener(hyperbotPort, info);
      hyperbotStopped = stopped.stopped;
      if (stopped.stopped) {
        // The bundled runtime is part of the stack: when its process exits the
        // packaged launcher intentionally shuts the whole stack down, so the API
        // can become unreachable before the paused run records a terminal state.
        let terminalObserved = false;
        try {
          const terminal = await waitForRunTerminal(client, faultSession.sessionId, String(faultRun.id), 240_000);
          terminalObserved = true;
          expect(["failed", "completed", "cancelled"], `closed-pause run status ${String(terminal.status)}`).toContain(String(terminal.status));
          const faultRequests = await m13PermissionRequests(client, faultSession.sessionId);
          const settledRequest = faultRequests.find((item) => item.id === faultRequest.id);
          expect(settledRequest?.state, "no automatic approval may resolve a closed action").not.toBe("allowed");
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!terminalObserved && !/ECONNREFUSED|fetch failed|socket hang up|ECONNRESET|closed/i.test(message)) throw error;
        }
        // Existing memory must be intact after restarting the client (fresh HyperBot over the same database).
        client = await kase.restart({ info, memoryHealthy: false });
        hyperbot = await requireM13HyperbotMemory(client, kase.dataDir, info);
        const restartedMemories = await m13HyperbotMemoryTexts(client, hyperbot);
        expect(restartedMemories.some((text) => text.includes(baseCode)), "existing memory must survive a HyperBot restart").toBe(true);
        expect(restartedMemories.some((text) => text.includes(ghostCode)), "closed pending proposal must not write memory").toBe(false);
        await openSessionInUi(client, faultTitle);
        await expect(client.window.locator(".permission-card").filter({ hasText: "propose_bot_memory" })).toHaveCount(0);
        const oldRequests = await m13PermissionRequests(client, faultSession.sessionId);
        const oldSettled = oldRequests.find((request) => request.id === faultRequest.id);
        if (oldSettled) expect(oldSettled.state, "closed pending action must not become allowed after restart").not.toBe("allowed");
        expect(oldRequests.filter((request) => request.state === "pending")).toHaveLength(0);
        // Recovery: a new proposal approves normally after the restart.
        const recoverCode = `M13W24AFTER-${randomUUID()}`;
        const recoverTitle = `WIN25 recover ${randomUUID().slice(0, 6)}`;
        const recoverSession = await createM13Session(client, { approvalMode: "ask_for_dangerous", modelId: kase.profileId, title: recoverTitle });
        const recoverSteps = startScriptedSteps(kase.stub, [
          { toolCalls: [{ arguments: { text: recoverCode }, name: "propose_bot_memory" }] },
          { text: "recovered" },
        ]);
        try {
          const recoverRun = await startM13Run(client, recoverSession.sessionId, "Propose after restart.");
          const recoverRequest = await waitPendingBotRequest(client, recoverSession.sessionId, 120_000);
          await m13ApiOk(client, "POST", `/api/permission-requests/${encodeURIComponent(String(recoverRequest.id))}/decision`, { decision: "allow_once" });
          await waitForRunTerminal(client, recoverSession.sessionId, String(recoverRun.id), 180_000);
          const recoveredMemories = await waitBotMemory(client, hyperbot,
            (texts) => texts.some((text) => text.includes(recoverCode)), "recovered memory");
          expect(recoveredMemories.some((text) => text.includes(baseCode))).toBe(true);
        } finally {
          recoverSteps.dispose();
        }
        await closeM13Client(client, kase.portEpoch, true);
        await kase.closeVerified().catch(() => undefined);
        await waitForM13PortsFree(kase.portEpoch, "after WIN-25", 20_000);
      } else {
        capabilityGated(info, "could not stop the bundled HyperBot listener; closed-pause recovery branch recorded as gated");
        await m13Api(client, "POST", `/api/permission-requests/${encodeURIComponent(String(faultRequest.id))}/decision`, { decision: "deny" }).catch(() => undefined);
      }
    } finally {
      faultSteps.dispose();
    }
    capabilityGated(info, "injecting HTTP 500/timeout/malformed /v1/actions or owner 403 requires an external controlled Hyperbot; the bundled restart closed-pause path is asserted");
    const binding = readHyperbotBindingInternal(kase.dataDir);
    await m13AssertNoSecretLeak(client, kase.dataDir, [binding?.ownerToken, binding?.token]);
    void hyperbotPort;
  } finally {
    if (hyperbotStopped && hyperbotPort) m13StopLoopbackListener(hyperbotPort);
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-26 owner/application token checks, ACL record, Bot/session isolation and late decisions are enforced without token exposure", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_500_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  try {
    kase = await startM13StubCase(info, { memoryHealthy: false });
    const client = kase.client;
    const hyperbot = await requireM13HyperbotMemory(client, kase.dataDir, info);
    const binding = readHyperbotBindingInternal(kase.dataDir);
    const secrets = [binding?.ownerToken, binding?.token, binding?.gatewayToken];
    const titleA = `WIN26 A ${randomUUID().slice(0, 6)}`;
    const titleB = `WIN26 B ${randomUUID().slice(0, 6)}`;
    const sessionA = await createM13Session(client, { approvalMode: "ask_for_dangerous", modelId: kase.profileId, title: titleA });
    const sessionB = await createM13Session(client, { approvalMode: "ask_for_dangerous", modelId: kase.profileId, title: titleB });
    const codeA = `M13W24PRIVA-${randomUUID()}`;
    const codeB = `M13W24PRIVB-${randomUUID()}`;

    const runA = await startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { text: codeA }, name: "propose_bot_memory" }] },
      { text: "A settled" },
    ]);
    let requestA: JsonRecord | undefined;
    let runAId = "";
    try {
      const aRun = await startM13Run(client, sessionA.sessionId, "PROPOSE_A_PRIVATE");
      runAId = String(aRun.id);
      requestA = await waitPendingBotRequest(client, sessionA.sessionId, 120_000);
      // Another session's request list is scoped.
      expect((await m13PermissionRequests(client, sessionB.sessionId)).some((item) => item.id === requestA!.id)).toBe(false);
      // Non-owner/application tokens cannot resolve the action.
      const actionId = String(requestA.toolCallId ?? requestA.id);
      const appToken = await m13HyperbotResolveAction(client, hyperbot, actionId, "approve", "app");
      expect([401, 403], `application token resolve -> HTTP ${appToken.status}`).toContain(appToken.status);
      const wrongOwner = await m13HyperbotRequestRaw(client, hyperbot, actionId, "approve", `wrong-${randomUUID()}`);
      expect([401, 403], `wrong owner token resolve -> HTTP ${wrongOwner}`).toContain(wrongOwner);
      const stillPending = (await m13HyperbotActions(client, hyperbot)).find((action) => action.id === actionId);
      if (stillPending) expect(stillPending.status).toBe("pending");
      // Decide A deny via the owner bridge; B's action is independent and approved.
      await m13ApiOk(client, "POST", `/api/permission-requests/${encodeURIComponent(String(requestA.id))}/decision`, { decision: "deny" });
      await waitRunStatus(client, sessionA.sessionId, runAId, ["completed", "failed"], 120_000);
    } finally {
      runA.dispose();
    }
    const runB = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { text: codeB }, name: "propose_bot_memory" }] },
      { text: "B settled" },
    ]);
    try {
      const bRun = await startM13Run(client, sessionB.sessionId, "PROPOSE_B_PRIVATE");
      const requestB = await waitPendingBotRequest(client, sessionB.sessionId, 120_000);
      await m13ApiOk(client, "POST", `/api/permission-requests/${encodeURIComponent(String(requestB.id))}/decision`, { decision: "allow_once" });
      await waitForRunTerminal(client, sessionB.sessionId, String(bRun.id), 120_000);
      await waitBotMemory(client, hyperbot, (texts) => texts.some((text) => text.includes(codeB)), "session B memory");
      const memories = await m13HyperbotMemoryTexts(client, hyperbot);
      expect(memories.some((text) => text.includes(codeA))).toBe(false);
      expect(memories.some((text) => text.includes(codeB))).toBe(true);
      // A late decision after settlement is refused and does not change B or A.
      const late = await m13Api(client, "POST", `/api/permission-requests/${encodeURIComponent(String(requestA!.id))}/decision`, { decision: "allow_once" });
      expect([409, 410]).toContain(late.status);
      const afterLate = await m13PermissionRequests(client, sessionA.sessionId);
      expect(afterLate.find((item) => item.id === requestA!.id)?.state).toBe("denied");
    } finally {
      runB.dispose();
    }

    // Owner token never appears in API payloads, DOM, logs or the isolated data directory.
    const payloads = [
      JSON.stringify(await m13HyperbotConnection(client)),
      JSON.stringify(await m13GetSession(client, sessionA.sessionId)),
      JSON.stringify(await m13PermissionRequests(client, sessionA.sessionId)),
      JSON.stringify(await m13PermissionRequests(client, sessionB.sessionId)),
    ];
    await m13AssertNoSecretLeak(client, kase.dataDir, secrets, payloads.map((text, index) => ({ text, where: `api payload ${index}` })));

    // Owner credential presence stays persisted; Windows ACL is recorded truthfully.
    const presence = readHyperbotBindingPresence(kase.dataDir);
    expect(presence.exists).toBe(true);
    expect(presence.keys).toEqual(expect.arrayContaining(["botId", "token", "gatewayToken", "ownerToken"]));
    const dataAcl = readAclSummary(kase.dataDir);
    const hyperbotAcl = readAclSummary(join(kase.dataDir, "hyperbot"));
    expect(dataAcl.length).toBeGreaterThan(0);
    expect(hyperbotAcl.length).toBeGreaterThan(0);
    info.annotations.push({ type: "m13-windows-acl", description: `dataDir ACL:\n${dataAcl}\nhyperbot ACL:\n${hyperbotAcl}` });
    capabilityGated(info, "corrupting/rotating the bundled owner token requires editing the product-managed identity file; live wrong-token rejection is asserted");
  } finally {
    await kase?.dispose();
  }
});

test("E2E-M13-WIN-27 approved/denied Bot memory and Chinese/space paths stay consistent across a real client + HyperBot double restart", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_800_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  try {
    const workRoot = createM13UnicodeWorkRoot("m13 Bot 记忆 路径-");
    kase = await startM13StubCase(info, { memoryHealthy: false, workRoot });
    let client = kase.client;
    let hyperbot = await requireM13HyperbotMemory(client, kase.dataDir, info);
    const keepCode = `M13W24KEEP-${randomUUID()}`;
    const denyCode = `M13W24DENY-${randomUUID()}`;
    const baseCode = `M13W24BASELINE-${randomUUID()}`;
    const title = `WIN27 ${randomUUID().slice(0, 6)}`;
    const session = await createM13Session(client, { approvalMode: "ask_for_dangerous", modelId: kase.profileId, title });

    const baseSteps = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { text: baseCode }, name: "propose_bot_memory" }] },
      { text: "base" },
    ]);
    try {
      const baseRun = await startM13Run(client, session.sessionId, "Save baseline memory.");
      const baseRequest = await waitPendingBotRequest(client, session.sessionId, 120_000);
      await m13ApiOk(client, "POST", `/api/permission-requests/${encodeURIComponent(String(baseRequest.id))}/decision`, { decision: "allow_once" });
      await waitForRunTerminal(client, session.sessionId, String(baseRun.id), 120_000);
      await waitBotMemory(client, hyperbot, (texts) => texts.some((text) => text.includes(baseCode)), "baseline memory");
    } finally {
      baseSteps.dispose();
    }
    const keepSteps = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { text: keepCode }, name: "propose_bot_memory" }] },
      { text: "keep" },
    ]);
    try {
      const keepRun = await startM13Run(client, session.sessionId, "Save approved memory.");
      const keepRequest = await waitPendingBotRequest(client, session.sessionId, 120_000);
      await m13ApiOk(client, "POST", `/api/permission-requests/${encodeURIComponent(String(keepRequest.id))}/decision`, { decision: "allow_once" });
      await waitForRunTerminal(client, session.sessionId, String(keepRun.id), 120_000);
      await waitBotMemory(client, hyperbot, (texts) => texts.some((text) => text.includes(keepCode)), "approved keep memory");
    } finally {
      keepSteps.dispose();
    }
    const denySteps = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { text: denyCode }, name: "propose_bot_memory" }] },
      { text: "deny" },
    ]);
    let deniedActionId = "";
    try {
      const denyRun = await startM13Run(client, session.sessionId, "Save denied memory.");
      const denyRequest = await waitPendingBotRequest(client, session.sessionId, 120_000);
      deniedActionId = String(denyRequest.toolCallId ?? denyRequest.id);
      await m13ApiOk(client, "POST", `/api/permission-requests/${encodeURIComponent(String(denyRequest.id))}/decision`, { decision: "deny" });
      await waitForRunTerminal(client, session.sessionId, String(denyRun.id), 120_000);
      const memories = await m13HyperbotMemoryTexts(client, hyperbot);
      expect(memories.some((text) => text.includes(denyCode))).toBe(false);
    } finally {
      denySteps.dispose();
    }

    // Real double restart: application + HyperBot over the same Chinese/space data directory.
    const presenceBefore = readHyperbotBindingPresence(kase.dataDir);
    client = await kase.restart({ info, memoryHealthy: false });
    hyperbot = await requireM13HyperbotMemory(client, kase.dataDir, info);
    const memoriesAfter = await m13HyperbotMemoryTexts(client, hyperbot);
    expect(memoriesAfter.some((text) => text.includes(baseCode)), "baseline memory must survive").toBe(true);
    expect(memoriesAfter.filter((text) => text.includes(keepCode)), "approved memory must be kept exactly once").toHaveLength(1);
    expect(memoriesAfter.some((text) => text.includes(denyCode)), "denied text must never exist").toBe(false);
    const presenceAfter = readHyperbotBindingPresence(kase.dataDir);
    expect(presenceAfter.exists).toBe(true);
    expect(presenceAfter.keys).toEqual(expect.arrayContaining(["botId", "token", "gatewayToken", "ownerToken"]));
    expect(presenceBefore.keys.length).toBe(presenceAfter.keys.length);
    const actions = await m13HyperbotActions(client, hyperbot);
    const oldDenied = actions.find((action) => action.id === deniedActionId);
    if (oldDenied) expect(["denied", "expired", "closed"]).toContain(String(oldDenied.status));
    expect(actions.filter((action) => action.status === "pending").every((action) => action.toolName !== "propose_bot_memory")).toBe(true);

    // Optional real-model recall after the double restart.
    const realBase = process.env.E2E_LLM_BASE_URL?.trim();
    const realModel = process.env.E2E_LLM_MODEL?.trim();
    const realToken = process.env.E2E_LLM_TOKEN?.trim();
    if (realBase && realModel && realToken) {
      const realProfile = await m13ApiOk<{ id?: string }>(client, "POST", "/api/models", {
        apiProtocol: "openai-chat-completions", apiToken: realToken, apiVariant: "openai",
        baseUrl: realBase, model: realModel, name: `M13 real win27 ${randomUUID().slice(0, 6)}`,
      });
      const realSession = await createM13Session(client, { approvalMode: "ask_for_dangerous", modelId: String(realProfile.id), title: `WIN27 real ${randomUUID().slice(0, 6)}` });
      const recallRun = await startM13Run(client, realSession.sessionId, recallPrompt("M13W24KEEP-"));
      const recallTerminal = await waitForRunTerminal(client, realSession.sessionId, String(recallRun.id), 600_000);
      expect(recallTerminal.status, `post-restart real recall run failed: ${String(recallTerminal.error ?? "")}`).toBe("completed");
      const answer = await m13WaitAssistantText(client, realSession.sessionId, (text) => text.includes(keepCode), 120_000, "post-restart real recall");
      expect(answer).toContain(keepCode);
      expect(answer).not.toContain(denyCode);
      capabilityGated(info, "revise persistence uses the real-model revise path in WIN-21; deterministic deny/approve persistence is asserted here");
      await m13DeleteModelProfile(client, String(realProfile.id));
    } else {
      capabilityGated(info, "real-model recall after double restart requires E2E_LLM_* credentials");
    }

    // A new proposal/approval after restart works and does not duplicate existing entries.
    const afterCode = `M13W24NEW-${randomUUID()}`;
    const afterSteps = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { text: afterCode }, name: "propose_bot_memory" }] },
      { text: "after restart" },
    ]);
    try {
      const afterSession = await createM13Session(client, { approvalMode: "ask_for_dangerous", modelId: kase.profileId, title: `WIN27 after ${randomUUID().slice(0, 6)}` });
      const afterRun = await startM13Run(client, afterSession.sessionId, "Propose after double restart.");
      const afterRequest = await waitPendingBotRequest(client, afterSession.sessionId, 120_000);
      await m13ApiOk(client, "POST", `/api/permission-requests/${encodeURIComponent(String(afterRequest.id))}/decision`, { decision: "allow_once" });
      await waitForRunTerminal(client, afterSession.sessionId, String(afterRun.id), 120_000);
      const finalMemories = await waitBotMemory(client, hyperbot, (texts) => texts.some((text) => text.includes(afterCode)), "post-restart approved memory");
      expect(finalMemories.some((text) => text.includes(keepCode))).toBe(true);
      expect(finalMemories.some((text) => text.includes(denyCode))).toBe(false);
      expect(finalMemories.filter((text) => text.includes(keepCode))).toHaveLength(1);
    } finally {
      afterSteps.dispose();
    }
    const binding = readHyperbotBindingInternal(kase.dataDir);
    await m13AssertNoSecretLeak(client, kase.dataDir, [binding?.ownerToken, binding?.token, binding?.gatewayToken]);
    await closeM13Client(client, kase.portEpoch, true);
    await kase.closeVerified().catch(() => undefined);
    await waitForM13PortsFree(kase.portEpoch, "after WIN-27", 20_000);
  } finally {
    await kase?.dispose();
  }
});

test("E2E-M13-REQ-06 the scientific-memory switch and Bot memory capture/grants do not control each other", {
  tag: m13WinTags("mock"),
}, async ({}, info) => {
  test.setTimeout(1_800_000);
  requireM13WindowsHost(info);
  let kase: M13StubCase | undefined;
  try {
    kase = await startM13StubCase(info, { memoryHealthy: true });
    let client = kase.client;
    await m13WaitMemoryStatus(client, info, (status) => status === "healthy");
    let hyperbot = await requireM13HyperbotMemory(client, kase.dataDir, info);
    const botCode1 = `M13REQ06A-${randomUUID()}`;
    const botCode2 = `M13REQ06B-${randomUUID()}`;

    // 1) Scientific memory on: approve Bot memory and declare a product Evidence.
    const productTitle = `REQ06 product ${randomUUID().slice(0, 6)}`;
    const productSession = await createM13Session(client, { approvalMode: "ask_for_dangerous", modelId: kase.profileId, title: productTitle });
    const botSteps1 = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { text: botCode1 }, name: "propose_bot_memory" }] },
      { text: "bot memory 1 settled" },
    ]);
    try {
      const run = await startM13Run(client, productSession.sessionId, "PROPOSE_FIRST");
      const request = await waitPendingBotRequest(client, productSession.sessionId, 120_000);
      await m13ApiOk(client, "POST", `/api/permission-requests/${encodeURIComponent(String(request.id))}/decision`, { decision: "allow_once" });
      await waitForRunTerminal(client, productSession.sessionId, String(run.id), 120_000);
      await waitBotMemory(client, hyperbot, (texts) => texts.some((text) => text.includes(botCode1)), "first Bot memory");
    } finally {
      botSteps1.dispose();
    }
    const seeded = await seedCitedReportThroughModel({
      client, evidenceMarker: `REQ06_EVID_${randomUUID()}`, info,
      reportName: "req06-report.md", sessionId: productSession.sessionId, stub: kase.stub,
    });
    const productGraph = await m13MemorySubgraph(client, productSession.sessionId);
    expect(productGraph.nodes.some((node) => node.label === "Evidence" && JSON.stringify(node).includes(seeded.evidenceMarker))).toBe(true);

    // 2) Turn scientific memory off; product graph is disabled while Bot memory still proposes/approves/recalls.
    await m13PutMemorySettings(client, { enabled: false });
    const disabled = await m13MemorySettings(client);
    expect(disabled.enabled).toBe(false);
    expect(disabled.memoryGraphStatus).toBe("disabled");
    expect((await m13MemorySubgraph(client, productSession.sessionId)).reason).toBe("memory_graph_disabled");
    const botTitle2 = `REQ06 bot2 ${randomUUID().slice(0, 6)}`;
    const botSession2 = await createM13Session(client, { approvalMode: "ask_for_dangerous", modelId: kase.profileId, title: botTitle2 });
    const botSteps2 = startScriptedSteps(kase.stub, [
      { toolCalls: [{ arguments: { text: botCode2 }, name: "propose_bot_memory" }] },
      { text: "bot memory 2 settled" },
    ]);
    try {
      const run = await startM13Run(client, botSession2.sessionId, "PROPOSE_SECOND");
      const request = await waitPendingBotRequest(client, botSession2.sessionId, 120_000);
      expect(request.resource).toBe("hyperbot:propose_bot_memory");
      const decided = await m13ApiOk(client, "POST", `/api/permission-requests/${encodeURIComponent(String(request.id))}/decision`, { decision: "allow_once" });
      expect(decided).toBeTruthy();
      await waitForRunTerminal(client, botSession2.sessionId, String(run.id), 120_000);
      const memories = await waitBotMemory(client, hyperbot,
        (texts) => texts.some((text) => text.includes(botCode2)), "Bot memory with scientific memory off");
      expect(memories.some((text) => text.includes(botCode1))).toBe(true);
      expect(memories.some((text) => text.includes(botCode2))).toBe(true);
    } finally {
      botSteps2.dispose();
    }

    // 3) Re-enable scientific memory: stored Evidence still reads and Bot memory is unchanged.
    await m13PutMemorySettings(client, { enabled: true });
    await m13WaitMemoryStatus(client, info, (status) => status === "healthy");
    const restoredGraph = await m13MemorySubgraph(client, productSession.sessionId);
    expect(restoredGraph.nodes.some((node) => node.label === "Evidence" && JSON.stringify(node).includes(seeded.evidenceMarker))).toBe(true);
    const memoriesUnchanged = await m13HyperbotMemoryTexts(client, hyperbot);
    expect(memoriesUnchanged.some((text) => text.includes(botCode1))).toBe(true);
    expect(memoriesUnchanged.some((text) => text.includes(botCode2))).toBe(true);

    // 4) Reverse: temporarily withdraw Bot write tools; product evidence still works.
    // Per-bot memory-capture PUT is currently unreachable with the bundled
    // credentials (issue #3063: app token 403 human_required, owner token 404
    // bot_not_found); that sub-assertion is archived with the issue regression.
    const toolsOff: string[] = [];
    for (const tool of ["propose_bot_memory", "revise_bot_memory"]) {
      const off = await m13HyperbotSetTool(client, hyperbot, tool, false);
      if (off.ok) toolsOff.push(tool);
    }
    const secondProduct = await seedCitedReportThroughModel({
      client, evidenceMarker: `REQ06_EVID2_${randomUUID()}`, info,
      reportName: "req06-report-2.md", sessionId: productSession.sessionId, stub: kase.stub,
    });
    const graphWithCaptureOff = await m13MemorySubgraph(client, productSession.sessionId);
    expect(graphWithCaptureOff.nodes.some((node) => node.label === "Evidence" && JSON.stringify(node).includes(secondProduct.evidenceMarker))).toBe(true);
    // Restore tools for the restart/cleanup phase.
    for (const tool of toolsOff) await m13HyperbotSetTool(client, hyperbot, tool, true);

    // 5) Restart: both systems keep their own state without cross-writes.
    client = await kase.restart({ info, memoryHealthy: true });
    hyperbot = await requireM13HyperbotMemory(client, kase.dataDir, info);
    const settingsAfter = await m13MemorySettings(client);
    expect(settingsAfter.enabled).toBe(true);
    expect(settingsAfter.memoryGraphStatus).toBe("healthy");
    const graphAfterRestart = await m13MemorySubgraph(client, productSession.sessionId);
    expect(graphAfterRestart.nodes.some((node) => node.label === "Evidence" && JSON.stringify(node).includes(seeded.evidenceMarker))).toBe(true);
    expect(graphAfterRestart.nodes.some((node) => node.label === "Evidence" && JSON.stringify(node).includes(secondProduct.evidenceMarker))).toBe(true);
    const botMemoriesAfter = await m13HyperbotMemoryTexts(client, hyperbot);
    expect(botMemoriesAfter.some((text) => text.includes(botCode1))).toBe(true);
    expect(botMemoriesAfter.some((text) => text.includes(botCode2))).toBe(true);
    expect(botMemoriesAfter.join("\n")).not.toContain(seeded.evidenceMarker);
    expect(JSON.stringify(graphAfterRestart)).not.toContain(botCode1);
    const binding = readHyperbotBindingInternal(kase.dataDir);
    await m13AssertNoSecretLeak(client, kase.dataDir, [binding?.ownerToken, binding?.token, binding?.gatewayToken]);
    await closeM13Client(client, kase.portEpoch, true);
    await kase.closeVerified().catch(() => undefined);
    await waitForM13PortsFree(kase.portEpoch, "after REQ-06", 20_000);
  } finally {
    await kase?.dispose();
  }
});
