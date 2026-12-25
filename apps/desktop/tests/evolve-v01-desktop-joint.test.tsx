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
 * V01: one session talks from the desktop panels to local synthetic HTTP.
 *
 * Channel switches and degradation are shown by the real history panel.
 * Restart reuse counts come from the real continue receipt. HTTP-only
 * equivalents already live in v01-joint-http.test.ts and v01-synthetic.test.ts.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import React from "react";
import type { EvolveRun } from "@sciencediscovery/schema";

import { setLanguage, TEXT } from "../src/text.js";
import { EvolveContinuePanel } from "../src/views/evolve/EvolveContinuePanel.js";
import { EvolveDetail } from "../src/views/evolve/EvolveDetail.js";
import { HistoryChannelStatus } from "../src/views/HistoryChannelStatus.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";
import { startV01Helper } from "../../../scripts/evolve-memory/v01-helper-process.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

const runFile = promisify(execFile);
const helper = fileURLToPath(new URL("../../../services/api/src/evolution/v01-desktop-http.fixture.ts", import.meta.url));

async function waitFor(check: () => boolean, label: string, detail?: () => string): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (check()) return;
    await act(async () => { await new Promise((resolveWait) => setTimeout(resolveWait, 25)); });
  }
  throw new Error(`timed out waiting for ${label}${detail ? `: ${detail()}` : ""}`);
}

async function startHelper(root: string, mode = "none"): Promise<{ origin: string; stop: () => Promise<void> }> {
  return await startV01Helper({ helperPath: helper, root, mode });
}

test("the same session shows desktop channel degradation and reuses counts after restart", async () => {
  setLanguage("zh-CN");
  const root = await mkdtemp(resolve(tmpdir(), "v01-desktop-joint-"));
  let server = await startHelper(root, "none");
  const receipts: Array<{
    reused: string[];
    recomputed: string[];
    executionCounts: Record<string, number>;
    childRun: { id: string };
  }> = [];
  let lastRequest = "no request yet";
  const client = {
    request: async (path: string, init: RequestInit = {}) => {
      const response = await fetch(`${server.origin}${path}`, {
        ...init,
        signal: AbortSignal.timeout(15_000),
        headers: {
          authorization: "Bearer test-token",
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
      });
      const text = await response.text();
      lastRequest = `${path}: ${response.status} ${text.slice(0, 240)}`;
      if (!response.ok) {
        const error = new Error(lastRequest) as Error & { status: number };
        error.status = response.status;
        throw error;
      }
      const body = text ? JSON.parse(text) : undefined;
      if (path.endsWith("/continue") && init.body) receipts.push(body);
      return body;
    },
  };

  let history: ReactTestRenderer | undefined;
  let panel: ReactTestRenderer | undefined;
  try {
    const created = await client.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: "v01-desktop-joint" }),
    }) as { id: string; firstSession: { id: string } };
    const sessionId = created.firstSession.id;
    const seeded = await runFile(process.execPath, [
      "--import", "tsx", helper, "seed", root, sessionId, created.id,
    ]);
    const runId = (JSON.parse(seeded.stdout) as { runId: string }).runId;
    await server.stop();
    const historySeed = await runFile(process.execPath, [
      "--import", "tsx", helper, "seed-history", root, sessionId,
    ]);
    server = await startHelper(root, "none");
    const versionId = (JSON.parse(historySeed.stdout) as { versionId: string; sha256: string }).versionId;
    const sha256 = (JSON.parse(historySeed.stdout) as { versionId: string; sha256: string }).sha256;
    const saved = await client.request(`/api/sessions/${sessionId}/research-cases`, {
      method: "POST",
      body: JSON.stringify({
        goal: "align", action: "search", outcome: "hit", conditions: "batch A",
        limitations: "one sequence", evidenceVersionIds: [versionId],
      }),
    }) as { caseId: string };
    await client.request(`/api/sessions/${sessionId}/research-history/import`, {
      method: "POST",
      body: JSON.stringify({
        mappings: [{
          channel: "sequence",
          externalId: "mmseqs-1",
          versionId,
          sourceId: "source-a",
          caseId: saved.caseId,
          evidenceVersionId: versionId,
          sha256,
        }],
      }),
    });

    await act(async () => {
      history = create(<HistoryChannelStatus client={client as never} sessionId={sessionId} />);
    });
    await waitFor(
      () => Boolean(history?.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.researchHistory.query)[0]),
      "history query button",
    );
    const selectSeq = async () => {
      await waitFor(
        () => history!.root.findAll((node) => node.type === "option")
          .some((node) => String(node.props.children) === "seq.fa"),
        "seq.fa option",
      );
      const artifactSelect = history!.root.findAll((node) => node.type === "select")[0]!;
      const seq = artifactSelect.findAll((node) => node.type === "option")
        .find((node) => String(node.props.children) === "seq.fa");
      assert.ok(seq);
      await act(async () => { artifactSelect.props.onChange({ target: { value: seq.props.value } }); });
      await waitFor(
        () => Boolean(history?.root.findAll((node) =>
          node.type === "button" && String(node.props.children) === TEXT.researchHistory.query)[0]
          && !history.root.findAll((node) =>
            node.type === "button" && String(node.props.children) === TEXT.researchHistory.query)[0]!.props.disabled),
        "seq.fa versions ready",
      );
    };
    await selectSeq();
    let html = JSON.stringify(history!.toJSON());
    assert.ok(html.includes(TEXT.researchHistory.nativeUnverified));
    assert.ok(html.includes("序列通道不可用") || html.includes(TEXT.researchHistory.unavailable(
      TEXT.researchHistory.sequence, "native MMseqs2 is unverified",
    )));
    await act(async () => {
      history!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.researchHistory.query)[0]!.props.onClick();
    });
    await waitFor(() => JSON.stringify(history!.toJSON()).includes(TEXT.researchHistory.noHits)
      || JSON.stringify(history!.toJSON()).includes("已关闭"), "degraded query");
    html = JSON.stringify(history!.toJSON());
    assert.ok(html.includes(TEXT.researchHistory.noHits));
    assert.equal(html.includes(TEXT.researchHistory.citation("seq.fa", 1, sha256)), false);
    assert.ok(html.includes("已关闭") || html.includes("不可用"));

    await act(async () => history!.unmount());
    history = undefined;
    await server.stop();
    server = await startHelper(root, "sequence");

    await act(async () => {
      history = create(<HistoryChannelStatus client={client as never} sessionId={sessionId} />);
    });
    await waitFor(
      () => Boolean(history?.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.researchHistory.query)[0]),
      "history query button after channel switch",
      () => `${lastRequest}; html=${JSON.stringify(history?.toJSON())}`,
    );
    await selectSeq();
    const probed = await client.request(`/api/sessions/${sessionId}/research-history/query`, {
      method: "POST",
      body: JSON.stringify({ object: { versionId }, channels: ["sequence", "structure"] }),
    }) as { hits: Array<{ caseId: string }>; channels: Array<{ channel: string; status: string }> };
    assert.equal(probed.hits[0]?.caseId, saved.caseId);
    assert.equal(probed.channels.find((item) => item.channel === "sequence")?.status, "hits");
    assert.equal(probed.channels.find((item) => item.channel === "structure")?.status, "closed");
    await act(async () => {
      history!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.researchHistory.query)[0]!.props.onClick();
    });
    await waitFor(
      () => history!.root.findAll((node) => node.props.className === "history-hit-case")
        .some((node) => String(node.props.children) === saved.caseId),
      "verified sequence hit",
    );
    html = JSON.stringify(history!.toJSON());
    assert.ok(html.includes(saved.caseId));
    assert.ok(html.includes("结构通道已关闭") || html.includes("已关闭"));
    assert.equal(html.includes("已通过"), false);

    const run = (await client.request(`/api/evolve/runs?sessionId=${sessionId}`) as EvolveRun[])
      .find((item) => item.id === runId);
    assert.ok(run);
    await act(async () => {
      panel = create(<EvolveContinuePanel
        client={client as never}
        onError={(message) => { throw new Error(message); }}
        onRunChanged={() => {}}
        run={run}
      />);
    });
    await waitFor(
      () => Boolean(panel?.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]),
      "continue button",
    );
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
    });
    await waitFor(() => receipts.length === 1, "first continue receipt");
    const added = receipts[0]!.recomputed[0]!;
    assert.equal(receipts[0]!.executionCounts[added], 1);
    const childId = receipts[0]!.childRun.id;

    await act(async () => panel!.unmount());
    panel = undefined;
    await server.stop();
    server = await startHelper(root, "sequence");

    const child = (await client.request(`/api/evolve/runs?sessionId=${sessionId}`) as EvolveRun[])
      .find((item) => item.id === childId);
    assert.ok(child);
    await act(async () => {
      panel = create(<EvolveContinuePanel
        client={client as never}
        onError={(message) => { throw new Error(message); }}
        onRunChanged={() => {}}
        run={child}
      />);
    });
    await waitFor(
      () => Boolean(panel?.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]),
      "continue button after restart",
    );
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
    });
    await waitFor(() => receipts.length === 2, "restart continue receipt");
    for (const itemId of receipts[1]!.reused) assert.equal(receipts[1]!.executionCounts[itemId], 0);
    assert.equal(receipts[1]!.recomputed.length, 1);
    assert.equal(receipts[1]!.executionCounts[receipts[1]!.recomputed[0]!], 1);
  } finally {
    if (history) await act(async () => history!.unmount());
    if (panel) await act(async () => panel!.unmount());
    await server.stop();
    await rm(root, { force: true, recursive: true });
  }
});

test("desktop preview then continue drops one revoked source and replays the same child", async () => {
  setLanguage("zh-CN");
  const root = await mkdtemp(resolve(tmpdir(), "v01-desktop-preview-joint-"));
  let server = await startHelper(root, "none");
  const continueBodies: unknown[] = [];
  const receipts: Array<{
    childRun: { id: string };
    reused: string[];
    recomputed: string[];
    executionCounts: Record<string, number>;
    retrieval?: {
      nativeVerified: boolean;
      hits: Array<{ caseId: string }>;
      channels: Array<{ channel: string; status: string }>;
    };
  }> = [];
  const client = {
    request: async (path: string, init: RequestInit = {}) => {
      const response = await fetch(`${server.origin}${path}`, {
        ...init,
        signal: AbortSignal.timeout(15_000),
        headers: {
          authorization: "Bearer test-token",
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`${path}: ${response.status} ${text.slice(0, 240)}`);
      const body = text ? JSON.parse(text) : undefined;
      if (path.endsWith("/continue") && init.body) {
        continueBodies.push(JSON.parse(String(init.body)));
        receipts.push(body);
      }
      return body;
    },
  };
  let panel: ReactTestRenderer | undefined;
  try {
    const created = await client.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: "v01-desktop-preview-joint" }),
    }) as { id: string; firstSession: { id: string } };
    const sessionId = created.firstSession.id;
    const seeded = await runFile(process.execPath, [
      "--import", "tsx", helper, "seed", root, sessionId, created.id,
    ]);
    const runId = (JSON.parse(seeded.stdout) as { runId: string }).runId;
    await server.stop();
    const historySeed = await runFile(process.execPath, [
      "--import", "tsx", helper, "seed-history", root, sessionId,
    ]);
    server = await startHelper(root, "sequence");
    const versionId = (JSON.parse(historySeed.stdout) as { versionId: string; sha256: string }).versionId;
    const sha256 = (JSON.parse(historySeed.stdout) as { versionId: string; sha256: string }).sha256;
    const kept = await client.request(`/api/sessions/${sessionId}/research-cases`, {
      method: "POST",
      body: JSON.stringify({
        goal: "align", action: "search", outcome: "hit", conditions: "batch A",
        limitations: "one sequence", evidenceVersionIds: [versionId],
      }),
    }) as { caseId: string };
    assert.ok(kept.caseId, `kept case missing: ${JSON.stringify(kept)}`);
    const revoked = await client.request(`/api/sessions/${sessionId}/research-cases`, {
      method: "POST",
      body: JSON.stringify({
        goal: "align", action: "search", outcome: "hit", conditions: "batch B",
        limitations: "one sequence", evidenceVersionIds: [versionId],
      }),
    }) as { caseId: string };
    assert.ok(revoked.caseId, `revoked case missing: ${JSON.stringify(revoked)}`);
    await client.request(`/api/sessions/${sessionId}/research-history/import`, {
      method: "POST",
      body: JSON.stringify({
        mappings: [{
          channel: "sequence", externalId: "mmseqs-1", versionId, sourceId: "source-a",
          caseId: kept.caseId, evidenceVersionId: versionId, sha256,
        }, {
          channel: "sequence", externalId: "mmseqs-2", versionId, sourceId: "source-b",
          caseId: revoked.caseId, evidenceVersionId: versionId, sha256,
        }],
      }),
    });
    const previewProbe = await client.request(`/api/sessions/${sessionId}/research-history/query`, {
      method: "POST",
      body: JSON.stringify({ object: { versionId }, channels: ["sequence", "structure"] }),
    }) as { hits: Array<{ caseId: string }> };
    assert.deepEqual(previewProbe.hits.map((hit) => hit.caseId).sort(), [kept.caseId, revoked.caseId].sort());

    const snapshotRuns = await client.request(`/api/evolve/runs?sessionId=${sessionId}`) as EvolveRun[];
    const parent = snapshotRuns.find((item) => item.id === runId);
    assert.ok(parent);
    await act(async () => {
      panel = create(<EvolveContinuePanel
        client={client as never}
        onError={(message) => { throw new Error(message); }}
        onRunChanged={() => {}}
        run={parent}
      />);
    });
    await waitFor(
      () => Boolean(panel?.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]),
      "continue button",
    );
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "input" && node.props.type === "checkbox")[0]!.props.onChange({ target: { checked: true } });
    });
    await waitFor(
      () => panel!.root.findAll((node) => node.type === "option")
        .some((node) => String(node.props.children) === "seq.fa"),
      "seq.fa option",
    );
    const artifactSelect = panel!.root.findAll((node) => node.type === "select")[0]!;
    const seq = artifactSelect.findAll((node) => node.type === "option")
      .find((node) => String(node.props.children) === "seq.fa");
    assert.ok(seq);
    await act(async () => { artifactSelect.props.onChange({ target: { value: seq.props.value } }); });
    await waitFor(
      () => Boolean(panel?.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.preview)[0]),
      "preview button",
    );
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.preview)[0]!.props.onClick();
    });
    const textOf = (node: { children: Array<unknown> } | string): string =>
      typeof node === "string" ? node : node.children.map((child) => textOf(child as { children: Array<unknown> } | string)).join("");
    const sectionText = (className: string) => panel!.root.findAll((node) => node.props.className === className)
      .map((node) => textOf(node)).join("");
    const previewHtml = () => sectionText("evolve-continue-preview");
    const receiptHtml = () => sectionText("evolve-continue-retrieval");
    await waitFor(
      () => previewHtml().includes(kept.caseId) && previewHtml().includes(revoked.caseId),
      "preview of both authorised sources",
    );
    let html = JSON.stringify(panel!.toJSON());
    assert.ok(previewHtml().includes(TEXT.evolve.continueRound.retrievalNative));
    assert.equal(html.includes("已通过"), false);

    await client.request(`/api/sessions/${sessionId}/research-history/sources/source-b`, { method: "DELETE" });
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
    });
    await waitFor(() => receipts.length === 1, "continue receipt after one source revoke");
    html = JSON.stringify(panel!.toJSON());
    assert.equal(receipts[0]!.retrieval?.nativeVerified, false);
    assert.equal(receipts[0]!.retrieval?.channels.find((item) => item.channel === "structure")?.status, "closed");
    assert.deepEqual(receipts[0]!.retrieval?.hits.map((hit) => hit.caseId), [kept.caseId]);
    assert.equal(previewHtml(), "");
    assert.ok(receiptHtml().includes(kept.caseId));
    assert.equal(receiptHtml().includes(revoked.caseId), false);
    for (const itemId of receipts[0]!.reused) assert.equal(receipts[0]!.executionCounts[itemId], 0);
    assert.equal(receipts[0]!.recomputed.length, 1);
    assert.equal(receipts[0]!.executionCounts[receipts[0]!.recomputed[0]!], 1);
    const childId = receipts[0]!.childRun.id;

    const replay = await client.request(`/api/evolve/runs/${runId}/continue`, {
      method: "POST",
      body: JSON.stringify(continueBodies[0]),
    }) as { childRun: { id: string }; executionCounts: Record<string, number>; retrieval?: { hits: Array<{ caseId: string }> } };
    assert.equal(replay.childRun.id, childId);
    for (const itemId of receipts[0]!.reused) assert.equal(replay.executionCounts[itemId], 0);
    assert.equal(replay.executionCounts[receipts[0]!.recomputed[0]!], 1);
  } finally {
    if (panel) await act(async () => panel!.unmount());
    await server.stop();
    await rm(root, { force: true, recursive: true });
  }
});

type ContinueReceipt = {
  childRun: {
    id: string;
    sessionId?: string;
    resumedFromRunId?: string;
    researchScopeId?: string;
  };
  reused: string[];
  recomputed: string[];
  executionCounts: Record<string, number>;
  retrieval?: {
    nativeVerified: boolean;
    elapsedMs?: number;
    hits: Array<{
      caseId: string;
      citations?: Array<{ versionId: string; sha256?: string }>;
      channels?: Array<{ channel: string; basis: { metric: string; value: number; unit: string } }>;
    }>;
    channels: Array<{ channel: string; status: string; called?: boolean; hits?: number }>;
  };
};

async function retryAfterLostReceipt(restartHelper: boolean): Promise<void> {
  setLanguage("zh-CN");
  const root = await mkdtemp(resolve(tmpdir(), restartHelper ? "v01-desktop-retry-restart-" : "v01-desktop-retry-joint-"));
  let server = await startHelper(root, "none");
  let dropFirstContinue = true;
  const continueBodies: unknown[] = [];
  const receipts: ContinueReceipt[] = [];
  const plans: string[] = [];
  const errors: string[] = [];
  let dropped: ContinueReceipt | undefined;
  const client = {
    request: async (path: string, init: RequestInit = {}) => {
      const response = await fetch(`${server.origin}${path}`, {
        ...init,
        signal: AbortSignal.timeout(15_000),
        headers: {
          authorization: "Bearer test-token",
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`${path}: ${response.status} ${text.slice(0, 240)}`);
      const body = text ? JSON.parse(text) : undefined;
      if (path.endsWith("/round") && body?.lastRound?.commitId) plans.push(body.lastRound.commitId);
      if (path.endsWith("/continue") && init.body) {
        continueBodies.push(JSON.parse(String(init.body)));
        if (dropFirstContinue) {
          dropFirstContinue = false;
          dropped = body as ContinueReceipt;
          throw new Error("continue receipt lost");
        }
        receipts.push(body);
      }
      return body;
    },
  };
  let panel: ReactTestRenderer | undefined;
  try {
    const created = await client.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: restartHelper ? "v01-desktop-retry-restart" : "v01-desktop-retry-joint" }),
    }) as { id: string; firstSession: { id: string } };
    const sessionId = created.firstSession.id;
    const seeded = await runFile(process.execPath, [
      "--import", "tsx", helper, "seed", root, sessionId, created.id,
    ]);
    const runId = (JSON.parse(seeded.stdout) as { runId: string }).runId;
    await server.stop();
    const historySeed = await runFile(process.execPath, [
      "--import", "tsx", helper, "seed-history", root, sessionId,
    ]);
    server = await startHelper(root, "sequence");
    const versionId = (JSON.parse(historySeed.stdout) as { versionId: string; sha256: string }).versionId;
    const sha256 = (JSON.parse(historySeed.stdout) as { versionId: string; sha256: string }).sha256;
    const kept = await client.request(`/api/sessions/${sessionId}/research-cases`, {
      method: "POST",
      body: JSON.stringify({
        goal: "align", action: "search", outcome: "hit", conditions: "batch A",
        limitations: "one sequence", evidenceVersionIds: [versionId],
      }),
    }) as { caseId: string };
    const revoked = await client.request(`/api/sessions/${sessionId}/research-cases`, {
      method: "POST",
      body: JSON.stringify({
        goal: "align", action: "search", outcome: "hit", conditions: "batch B",
        limitations: "one sequence", evidenceVersionIds: [versionId],
      }),
    }) as { caseId: string };
    await client.request(`/api/sessions/${sessionId}/research-history/import`, {
      method: "POST",
      body: JSON.stringify({
        mappings: [{
          channel: "sequence", externalId: "mmseqs-1", versionId, sourceId: "source-a",
          caseId: kept.caseId, evidenceVersionId: versionId, sha256,
        }, {
          channel: "sequence", externalId: "mmseqs-2", versionId, sourceId: "source-b",
          caseId: revoked.caseId, evidenceVersionId: versionId, sha256,
        }],
      }),
    });

    let parent = (await client.request(`/api/evolve/runs?sessionId=${sessionId}`) as EvolveRun[])
      .find((item) => item.id === runId);
    assert.ok(parent);
    const originalSeq = parent.lastSeq;
    const render = (run: EvolveRun) => (
      <EvolveContinuePanel
        client={client as never}
        onError={(message) => { errors.push(message); }}
        onRunChanged={() => {}}
        run={run}
      />
    );
    await act(async () => { panel = create(render(parent!)); });
    await waitFor(
      () => Boolean(panel?.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]),
      "continue button",
    );
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "input" && node.props.type === "checkbox")[0]!.props.onChange({ target: { checked: true } });
    });
    await waitFor(
      () => panel!.root.findAll((node) => node.type === "option")
        .some((node) => String(node.props.children) === "seq.fa"),
      "seq.fa option",
    );
    const artifactSelect = panel!.root.findAll((node) => node.type === "select")[0]!;
    const seq = artifactSelect.findAll((node) => node.type === "option")
      .find((node) => String(node.props.children) === "seq.fa");
    assert.ok(seq);
    await act(async () => { artifactSelect.props.onChange({ target: { value: seq.props.value } }); });
    await waitFor(
      () => Boolean(panel?.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.preview)[0]),
      "preview button",
    );
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.preview)[0]!.props.onClick();
    });
    const textOf = (node: { children: Array<unknown> } | string): string =>
      typeof node === "string" ? node : node.children.map((child) => textOf(child as { children: Array<unknown> } | string)).join("");
    const previewHtml = () => panel!.root.findAll((node) => node.props.className === "evolve-continue-preview")
      .map((node) => textOf(node)).join("");
    const receiptHtml = () => panel!.root.findAll((node) => node.props.className === "evolve-continue-retrieval")
      .map((node) => textOf(node)).join("");
    await waitFor(
      () => previewHtml().includes(kept.caseId) && previewHtml().includes(revoked.caseId),
      "preview of both sources before lost receipt",
    );
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
    });
    await waitFor(
      () => Boolean(panel?.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.retry)[0]),
      "retry after lost receipt",
    );
    assert.equal(continueBodies.length, 1);
    assert.equal(errors.length, 1);
    assert.ok(dropped);
    assert.deepEqual(dropped.retrieval?.hits.map((hit) => hit.caseId).sort(), [kept.caseId, revoked.caseId].sort());

    await client.request(`/api/sessions/${sessionId}/research-history/sources/source-b`, { method: "DELETE" });
    if (restartHelper) {
      await server.stop();
      server = await startHelper(root, "sequence");
    }
    parent = { ...parent, lastSeq: originalSeq + 1 };
    await act(async () => { panel!.update(render(parent!)); });
    await waitFor(() => plans.length >= 2, "second same-round plan read");
    assert.equal(plans.every((commitId) => commitId === plans[0]), true);
    assert.equal(parent.lastSeq, originalSeq + 1);
    await waitFor(
      () => Boolean(panel?.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.retry)[0]),
      "retry after same-round refresh",
    );
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.retry)[0]!.props.onClick();
    });
    await waitFor(() => receipts.length === 1, "retry receipt");
    assert.equal(continueBodies.length, 2);
    assert.deepEqual(continueBodies[0], continueBodies[1]);
    assert.equal(receipts[0]!.retrieval?.nativeVerified, false);
    assert.equal(receipts[0]!.retrieval?.channels.find((item) => item.channel === "structure")?.status, "closed");
    assert.deepEqual(receipts[0]!.retrieval?.hits.map((hit) => hit.caseId), [kept.caseId]);
    assert.ok(receiptHtml().includes(kept.caseId));
    assert.equal(receiptHtml().includes(revoked.caseId), false);
    for (const itemId of ["A", "B"]) assert.equal(receipts[0]!.executionCounts[itemId], 0);
    assert.equal(receipts[0]!.recomputed.length, 1);
    assert.equal(receipts[0]!.executionCounts[receipts[0]!.recomputed[0]!], 1);
    const childId = receipts[0]!.childRun.id;
    assert.equal(dropped.childRun.id, childId);
    const children = (await client.request(`/api/evolve/runs?sessionId=${sessionId}`) as EvolveRun[])
      .filter((item) => item.resumedFromRunId === runId);
    assert.equal(children.length, 1);
    assert.equal(children[0]!.id, childId);

    const replay = await client.request(`/api/evolve/runs/${runId}/continue`, {
      method: "POST",
      body: JSON.stringify(continueBodies[1]),
    }) as ContinueReceipt;
    assert.equal(replay.childRun.id, childId);
    for (const itemId of ["A", "B"]) assert.equal(replay.executionCounts[itemId], 0);
    assert.equal(replay.executionCounts[receipts[0]!.recomputed[0]!], 1);
    assert.deepEqual(replay.retrieval?.hits.map((hit) => hit.caseId) ?? [], [kept.caseId]);
  } finally {
    if (panel) await act(async () => panel!.unmount());
    await server.stop();
    await rm(root, { force: true, recursive: true });
  }
}

test("desktop continue retries the same request after a lost receipt and same-round refresh", async () => {
  await retryAfterLostReceipt(false);
});

test("desktop continue retries after a lost receipt, source revoke and helper restart", async () => {
  await retryAfterLostReceipt(true);
});

function helperClient(
  server: { origin: string },
  hooks: {
    continueBodies?: unknown[];
    receipts?: ContinueReceipt[];
    queries?: HistoryQueryResult[];
    dropFirstContinue?: { value: boolean };
    writes?: string[];
  } = {},
) {
  return {
    request: async (path: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      if (method !== "GET") hooks.writes?.push(`${method} ${path}`);
      const response = await fetch(`${server.origin}${path}`, {
        ...init,
        signal: AbortSignal.timeout(15_000),
        headers: {
          authorization: "Bearer test-token",
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`${path}: ${response.status} ${text.slice(0, 240)}`);
      const body = text ? JSON.parse(text) : undefined;
      if (path.endsWith("/research-history/query")) hooks.queries?.push(body);
      if (path.endsWith("/continue") && init.body) {
        hooks.continueBodies?.push(JSON.parse(String(init.body)));
        if (hooks.dropFirstContinue?.value) {
          hooks.dropFirstContinue.value = false;
          throw new Error("continue receipt lost");
        }
        hooks.receipts?.push(body);
      }
      return body;
    },
    fetchStream: async (path: string, init: RequestInit = {}) => {
      const response = await fetch(`${server.origin}${path}`, {
        ...init,
        headers: {
          authorization: "Bearer test-token",
          accept: "text/event-stream",
          ...(init.headers ?? {}),
        },
      });
      if (!response.ok) throw new Error(`${path}: ${response.status}`);
      return response;
    },
    raw: async (path: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      if (method !== "GET") hooks.writes?.push(`${method} ${path}`);
      return await fetch(`${server.origin}${path}`, {
        ...init,
        signal: AbortSignal.timeout(60_000),
        headers: {
          authorization: "Bearer test-token",
          ...(init.headers ?? {}),
        },
      });
    },
  };
}

async function seedContinueSession(root: string, name: string) {
  let server = await startHelper(root, "none");
  const bootstrap = helperClient(server);
  const created = await bootstrap.request("/api/projects", {
    method: "POST",
    body: JSON.stringify({ name }),
  }) as { id: string; firstSession: { id: string } };
  const sessionId = created.firstSession.id;
  const seeded = await runFile(process.execPath, [
    "--import", "tsx", helper, "seed", root, sessionId, created.id,
  ]);
  const runId = (JSON.parse(seeded.stdout) as { runId: string }).runId;
  await server.stop();
  const historySeed = await runFile(process.execPath, [
    "--import", "tsx", helper, "seed-history", root, sessionId,
  ]);
  server = await startHelper(root, "sequence");
  const versionId = (JSON.parse(historySeed.stdout) as { versionId: string; sha256: string }).versionId;
  const sha256 = (JSON.parse(historySeed.stdout) as { versionId: string; sha256: string }).sha256;
  return { server, sessionId, runId, versionId, sha256 };
}

async function enableCopySeqPreview(panel: ReactTestRenderer): Promise<void> {
  await waitFor(
    () => Boolean(panel.root.findAll((node) =>
      node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]),
    "continue button",
  );
  await act(async () => {
    panel.root.findAll((node) =>
      node.type === "input" && node.props.type === "checkbox")[0]!.props.onChange({ target: { checked: true } });
  });
  await waitFor(
    () => panel.root.findAll((node) => node.type === "option")
      .some((node) => String(node.props.children).startsWith("seq.fa")),
    "copy seq.fa option",
  );
  const artifactSelect = panel.root.findAll((node) => node.type === "select")[0]!;
  const seq = artifactSelect.findAll((node) => node.type === "option")
    .find((node) => String(node.props.children).startsWith("seq.fa"));
  assert.ok(seq);
  await act(async () => { artifactSelect.props.onChange({ target: { value: seq.props.value } }); });
  await waitFor(
    () => Boolean(panel.root.findAll((node) =>
      node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.preview)[0]),
    "preview button",
  );
  await act(async () => {
    panel.root.findAll((node) =>
      node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.preview)[0]!.props.onClick();
  });
}

async function enableSeqPreview(panel: ReactTestRenderer): Promise<void> {
  await waitFor(
    () => Boolean(panel.root.findAll((node) =>
      node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]),
    "continue button",
  );
  await act(async () => {
    panel.root.findAll((node) =>
      node.type === "input" && node.props.type === "checkbox")[0]!.props.onChange({ target: { checked: true } });
  });
  await waitFor(
    () => panel.root.findAll((node) => node.type === "option")
      .some((node) => String(node.props.children) === "seq.fa"),
    "seq.fa option",
  );
  const artifactSelect = panel.root.findAll((node) => node.type === "select")[0]!;
  const seq = artifactSelect.findAll((node) => node.type === "option")
    .find((node) => String(node.props.children) === "seq.fa");
  assert.ok(seq);
  await act(async () => { artifactSelect.props.onChange({ target: { value: seq.props.value } }); });
  await waitFor(
    () => Boolean(panel.root.findAll((node) =>
      node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.preview)[0]),
    "preview button",
  );
  await act(async () => {
    panel.root.findAll((node) =>
      node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.preview)[0]!.props.onClick();
  });
}

test("EvolveDetail continues a synthetic round to a receipt without recomputing A or B", async () => {
  setLanguage("zh-CN");
  const root = await mkdtemp(resolve(tmpdir(), "v01-desktop-detail-continue-"));
  const continueBodies: unknown[] = [];
  const receipts: ContinueReceipt[] = [];
  let panel: ReactTestRenderer | undefined;
  let server: { origin: string; stop: () => Promise<void> } | undefined;
  try {
    const seeded = await seedContinueSession(root, "v01-desktop-detail-continue");
    server = seeded.server;
    const client = helperClient(server, { continueBodies, receipts });
    const kept = await client.request(`/api/sessions/${seeded.sessionId}/research-cases`, {
      method: "POST",
      body: JSON.stringify({
        goal: "align", action: "search", outcome: "hit", conditions: "batch A",
        limitations: "one sequence", evidenceVersionIds: [seeded.versionId],
      }),
    }) as { caseId: string };
    await client.request(`/api/sessions/${seeded.sessionId}/research-history/import`, {
      method: "POST",
      body: JSON.stringify({
        mappings: [{
          channel: "sequence", externalId: "mmseqs-1", versionId: seeded.versionId, sourceId: "source-a",
          caseId: kept.caseId, evidenceVersionId: seeded.versionId, sha256: seeded.sha256,
        }],
      }),
    });
    const parent = (await client.request(`/api/evolve/runs?sessionId=${seeded.sessionId}`) as EvolveRun[])
      .find((item) => item.id === seeded.runId);
    assert.ok(parent);
    await act(async () => {
      panel = create(<EvolveDetail
        client={client as never}
        onError={(message) => { throw new Error(message); }}
        onRunChanged={() => {}}
        run={parent}
      />);
    });
    await enableSeqPreview(panel!);
    const textOf = (node: { children: Array<unknown> } | string): string =>
      typeof node === "string" ? node : node.children.map((child) => textOf(child as { children: Array<unknown> } | string)).join("");
    await waitFor(
      () => panel!.root.findAll((node) => node.props.className === "evolve-continue-preview")
        .map((node) => textOf(node)).join("").includes(kept.caseId),
      "detail preview hit",
    );
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
    });
    await waitFor(() => receipts.length === 1, "detail continue receipt");
    assert.equal(continueBodies.length, 1);
    assert.equal(receipts[0]!.retrieval?.nativeVerified, false);
    assert.deepEqual(receipts[0]!.retrieval?.hits.map((hit) => hit.caseId), [kept.caseId]);
    for (const itemId of ["A", "B"]) assert.equal(receipts[0]!.executionCounts[itemId], 0);
    assert.equal(receipts[0]!.recomputed.length, 1);
    assert.equal(receipts[0]!.executionCounts[receipts[0]!.recomputed[0]!], 1);
    const replay = await client.request(`/api/evolve/runs/${seeded.runId}/continue`, {
      method: "POST",
      body: JSON.stringify(continueBodies[0]),
    }) as ContinueReceipt;
    assert.equal(replay.childRun.id, receipts[0]!.childRun.id);
    for (const itemId of ["A", "B"]) assert.equal(replay.executionCounts[itemId], 0);
    assert.equal(replay.executionCounts[receipts[0]!.recomputed[0]!], 1);
  } finally {
    if (panel) await act(async () => panel!.unmount());
    await server?.stop();
    await rm(root, { force: true, recursive: true });
  }
});

test("EvolveDetail retries the same continue request after a lost receipt", async () => {
  setLanguage("zh-CN");
  const root = await mkdtemp(resolve(tmpdir(), "v01-desktop-detail-retry-"));
  const continueBodies: unknown[] = [];
  const receipts: ContinueReceipt[] = [];
  const dropFirstContinue = { value: true };
  const errors: string[] = [];
  let panel: ReactTestRenderer | undefined;
  let server: { origin: string; stop: () => Promise<void> } | undefined;
  try {
    const seeded = await seedContinueSession(root, "v01-desktop-detail-retry");
    server = seeded.server;
    const client = helperClient(server, { continueBodies, receipts, dropFirstContinue });
    const kept = await client.request(`/api/sessions/${seeded.sessionId}/research-cases`, {
      method: "POST",
      body: JSON.stringify({
        goal: "align", action: "search", outcome: "hit", conditions: "batch A",
        limitations: "one sequence", evidenceVersionIds: [seeded.versionId],
      }),
    }) as { caseId: string };
    await client.request(`/api/sessions/${seeded.sessionId}/research-history/import`, {
      method: "POST",
      body: JSON.stringify({
        mappings: [{
          channel: "sequence", externalId: "mmseqs-1", versionId: seeded.versionId, sourceId: "source-a",
          caseId: kept.caseId, evidenceVersionId: seeded.versionId, sha256: seeded.sha256,
        }],
      }),
    });
    let parent = (await client.request(`/api/evolve/runs?sessionId=${seeded.sessionId}`) as EvolveRun[])
      .find((item) => item.id === seeded.runId);
    assert.ok(parent);
    const originalSeq = parent.lastSeq;
    const render = (run: EvolveRun) => (
      <EvolveDetail
        client={client as never}
        onError={(message) => { errors.push(message); }}
        onRunChanged={() => {}}
        run={run}
      />
    );
    await act(async () => { panel = create(render(parent!)); });
    await enableSeqPreview(panel!);
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
    });
    await waitFor(
      () => Boolean(panel?.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.retry)[0]),
      "detail retry after lost receipt",
    );
    assert.equal(continueBodies.length, 1);
    assert.equal(errors.length, 1);
    parent = { ...parent, lastSeq: originalSeq + 1 };
    await act(async () => { panel!.update(render(parent!)); });
    await waitFor(
      () => Boolean(panel?.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.retry)[0]),
      "detail retry after same-round refresh",
    );
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.retry)[0]!.props.onClick();
    });
    await waitFor(() => receipts.length === 1, "detail retry receipt");
    assert.equal(continueBodies.length, 2);
    assert.deepEqual(continueBodies[0], continueBodies[1]);
    for (const itemId of ["A", "B"]) assert.equal(receipts[0]!.executionCounts[itemId], 0);
    assert.equal(receipts[0]!.recomputed.length, 1);
    assert.equal(receipts[0]!.executionCounts[receipts[0]!.recomputed[0]!], 1);
    const children = (await client.request(`/api/evolve/runs?sessionId=${seeded.sessionId}`) as EvolveRun[])
      .filter((item) => item.resumedFromRunId === seeded.runId);
    assert.equal(children.length, 1);
    assert.equal(children[0]!.id, receipts[0]!.childRun.id);
  } finally {
    if (panel) await act(async () => panel!.unmount());
    await server?.stop();
    await rm(root, { force: true, recursive: true });
  }
});

async function waitUntilReady(
  read: () => Promise<{ state: string; error?: string; entrySessionId?: string }>,
  label: string,
): Promise<{ state: string; error?: string; entrySessionId?: string }> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const current = await read();
    if (current.state !== "copying") return current;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("EvolveDetail keeps an imported snapshot read-only and continues a writable copy", async () => {
  setLanguage("zh-CN");
  const root = await mkdtemp(resolve(tmpdir(), "v01-desktop-import-joint-"));
  const writes: string[] = [];
  const continueBodies: unknown[] = [];
  const receipts: ContinueReceipt[] = [];
  let panel: ReactTestRenderer | undefined;
  let server = await startHelper(root, "diagnostic");
  try {
    const client = helperClient(server, { continueBodies, receipts, writes });
    const source = await client.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: "v01-desktop-import-source" }),
    }) as { id: string; firstSession: { id: string } };
    const seeded = await runFile(process.execPath, [
      "--import", "tsx", helper, "seed-diagnostic", root, source.firstSession.id, source.id,
    ]);
    const sourceRunId = (JSON.parse(seeded.stdout) as { runId: string }).runId;
    const sourcePlan = await client.request(`/api/evolve/runs/${sourceRunId}/round`) as {
      lastRound: { engineRound: number; commitId: string };
      nextItems: Array<{ itemId: string }>;
    };
    const sourceContinue = await client.request(`/api/evolve/runs/${sourceRunId}/continue`, {
      method: "POST",
      body: JSON.stringify({
        requestId: "v01-desktop-import-n3",
        sessionId: source.firstSession.id,
        engineRound: sourcePlan.lastRound.engineRound,
        commitId: sourcePlan.lastRound.commitId,
        retrievalEnabled: false,
        items: sourcePlan.nextItems,
      }),
    }) as ContinueReceipt;
    assert.equal(sourceContinue.executionCounts.A, 0);
    assert.equal(sourceContinue.executionCounts.B, 0);
    assert.equal(sourceContinue.executionCounts.n3, 1);
    const sourceChildId = sourceContinue.childRun.id;
    const sourceRunsBefore = await client.request(`/api/evolve/runs?sessionId=${source.firstSession.id}`) as EvolveRun[];

    const exported = await client.raw(
      `/api/projects/${source.id}/research-package?sessionId=${source.firstSession.id}&level=complete`,
    );
    assert.equal(exported.ok, true, await exported.clone().text());
    const packageBytes = Buffer.from(await exported.arrayBuffer());
    const target = await client.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: "v01-desktop-import-target" }),
    }) as { id: string; firstSession: { id: string } };
    const imported = await client.raw(
      `/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`,
      { method: "POST", body: packageBytes },
    );
    assert.equal(imported.ok, true, await imported.text());
    const snapshotSession = await client.request(`/api/sessions/${target.firstSession.id}`) as {
      researchSnapshot?: { role: string; operationId: string };
    };
    assert.equal(snapshotSession.researchSnapshot?.role, "imported_snapshot");
    const snapshotRuns = await client.request(`/api/evolve/runs?sessionId=${target.firstSession.id}`) as EvolveRun[];
    const snapshotRun = snapshotRuns.find((item) => item.origin === "snapshot" && item.sourceRunId === sourceChildId)
      ?? snapshotRuns.find((item) => item.origin === "snapshot");
    assert.ok(snapshotRun, "imported snapshot did not restore a read-only run");
    assert.equal(snapshotRun.origin, "snapshot");
    assert.notEqual(snapshotRun.id, sourceChildId);
    const snapshotPlan = await client.request(`/api/evolve/runs/${snapshotRun.id}/round`) as {
      canContinue: boolean;
      lastRound: { engineRound: number; commitId: string } | null;
      nextItems: Array<{ itemId: string }> | null;
    };
    assert.equal(snapshotPlan.canContinue, false);

    await act(async () => {
      panel = create(<EvolveDetail
        client={client as never}
        onError={(message) => { throw new Error(message); }}
        onRunChanged={() => {}}
        run={snapshotRun}
      />);
    });
    await waitFor(
      () => JSON.stringify(panel!.toJSON()).includes(TEXT.evolve.continueRound.snapshot),
      "imported snapshot continue block",
    );
    assert.equal(panel!.root.findAll((node) =>
      node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue).length, 0);
    assert.equal(continueBodies.length, 1);
    assert.equal(writes.filter((item) => item.includes("/continue")).length, 1);

    const snapshotContinue = await client.raw(`/api/evolve/runs/${snapshotRun.id}/continue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        requestId: "v01-desktop-import-snapshot",
        sessionId: target.firstSession.id,
        engineRound: snapshotPlan.lastRound?.engineRound ?? 1,
        commitId: snapshotPlan.lastRound?.commitId ?? "c1",
        retrievalEnabled: false,
        items: snapshotPlan.nextItems ?? sourcePlan.nextItems,
      }),
    });
    assert.equal(snapshotContinue.status, 409);
    assert.match(await snapshotContinue.text(), /read-only snapshot run cannot start a continuation/);
    const snapshotRunsAfter = await client.request(`/api/evolve/runs?sessionId=${target.firstSession.id}`) as EvolveRun[];
    assert.equal(snapshotRunsAfter.length, snapshotRuns.length);
    assert.equal(snapshotRunsAfter.find((item) => item.id === snapshotRun.id)?.lastSeq, snapshotRun.lastSeq);
    const sourceRunsAfter = await client.request(`/api/evolve/runs?sessionId=${source.firstSession.id}`) as EvolveRun[];
    assert.deepEqual(sourceRunsAfter.map((item) => item.id).sort(), sourceRunsBefore.map((item) => item.id).sort());
    const replayClient = helperClient(server);
    const sourceReplay = await replayClient.request(`/api/evolve/runs/${sourceRunId}/continue`, {
      method: "POST",
      body: JSON.stringify({
        requestId: "v01-desktop-import-n3",
        sessionId: source.firstSession.id,
        engineRound: sourcePlan.lastRound.engineRound,
        commitId: sourcePlan.lastRound.commitId,
        retrievalEnabled: false,
        items: sourcePlan.nextItems,
      }),
    }) as ContinueReceipt;
    assert.equal(sourceReplay.childRun.id, sourceChildId);
    assert.equal(sourceReplay.executionCounts.A, 0);
    assert.equal(sourceReplay.executionCounts.B, 0);
    assert.equal(sourceReplay.executionCounts.n3, 1);

    await act(async () => panel!.unmount());
    panel = undefined;

    const started = await client.request(`/api/sessions/${target.firstSession.id}/research-continuations`, {
      method: "POST",
      body: JSON.stringify({ requestId: "v01-desktop-import-copy" }),
    }) as { id: string; state: string; error?: string; entrySessionId?: string };
    const copied = await waitUntilReady(async () =>
      await client.request(`/api/sessions/${target.firstSession.id}/research-continuations/${started.id}`) as {
        state: string; error?: string; entrySessionId?: string;
      },
    "writable research copy");
    assert.equal(copied.state, "ready", copied.error);
    const copySessionId = copied.entrySessionId!;
    const copySession = await client.request(`/api/sessions/${copySessionId}`) as {
      researchSnapshot?: { role: string; operationId: string };
    };
    assert.equal(copySession.researchSnapshot?.role, "research_copy");
    assert.notEqual(copySession.researchSnapshot?.operationId, snapshotSession.researchSnapshot?.operationId);
    const copyRuns = await client.request(`/api/evolve/runs?sessionId=${copySessionId}`) as EvolveRun[];
    let copyParent: EvolveRun | undefined;
    let copyPlan: {
      lastRound: { engineRound: number; commitId: string; items: Array<{ itemId: string; versionId?: string }> };
      nextItems: Array<{ itemId: string }>;
    } | undefined;
    for (const run of copyRuns) {
      const plan = await client.request(`/api/evolve/runs/${run.id}/round`) as {
        canContinue: boolean;
        lastRound: { engineRound: number; commitId: string; items: Array<{ itemId: string; versionId?: string }> } | null;
        nextItems: Array<{ itemId: string }> | null;
      };
      if (plan.canContinue && plan.lastRound?.items.some((item) => item.itemId === "n3")
        && plan.nextItems?.some((item) => item.itemId === "n4")) {
        copyParent = run;
        copyPlan = { lastRound: plan.lastRound, nextItems: plan.nextItems };
      }
    }
    assert.ok(copyParent, "writable copy did not keep the n3 round");
    assert.ok(copyPlan);
    assert.equal(copyParent.origin, undefined);
    assert.notEqual(copyParent.id, sourceChildId);
    assert.notEqual(copyParent.id, snapshotRun.id);
    assert.ok(copyParent.resumedFromRunId);
    assert.notEqual(copyParent.resumedFromRunId, sourceRunId);
    assert.equal(copyRuns.some((item) => item.id === copyParent!.resumedFromRunId), true);
    assert.equal(copyParent.researchScopeId?.startsWith("snapshot:"), true);
    assert.notEqual(copyParent.researchScopeId, snapshotRun.researchScopeId);
    const sourceChild = sourceRunsBefore.find((item) => item.id === sourceChildId);
    assert.ok(sourceChild);
    assert.notEqual(copyParent.researchScopeId, sourceChild.researchScopeId);
    const copyVersionIds = copyPlan.lastRound.items.map((item) => item.versionId).filter((versionId): versionId is string => Boolean(versionId));
    assert.ok(copyVersionIds.length >= 3);
    assert.equal(snapshotRun.sourceRunId, sourceChildId);
    assert.equal(copyParent.sourceRunId, sourceChildId);
    assert.equal(copyParent.sessionId, copySessionId);
    assert.equal(copyParent.projectId, target.id);
    const continueIdentity = JSON.stringify({
      id: copyParent.id,
      sessionId: copyParent.sessionId,
      projectId: copyParent.projectId,
      resumedFromRunId: copyParent.resumedFromRunId,
      researchScopeId: copyParent.researchScopeId,
    });
    for (const sourceId of [source.id, source.firstSession.id, sourceRunId, sourceChildId, snapshotRun.id]) {
      assert.equal(continueIdentity.includes(sourceId), false);
    }

    await act(async () => {
      panel = create(<EvolveDetail
        client={client as never}
        onError={(message) => { throw new Error(message); }}
        onRunChanged={() => {}}
        run={copyParent!}
      />);
    });
    await waitFor(
      () => Boolean(panel?.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]),
      "copy continue button",
    );
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
    });
    await waitFor(() => receipts.length === 2, "copy continue receipt");
    assert.equal(receipts[1]!.executionCounts.A, 0);
    assert.equal(receipts[1]!.executionCounts.B, 0);
    assert.equal(receipts[1]!.executionCounts.n3, 0);
    assert.equal(receipts[1]!.executionCounts.n4, 1);
    const copyChildId = receipts[1]!.childRun.id;
    assert.notEqual(copyChildId, sourceChildId);
    const copyBody = continueBodies[1] as { sessionId: string; items: Array<{ itemId: string; versionId?: string }> };
    assert.equal(copyBody.sessionId, copySessionId);
    assert.equal(receipts[1]!.childRun.resumedFromRunId, copyParent.id);
    assert.equal(receipts[1]!.childRun.sessionId, copySessionId);
    assert.equal(receipts[1]!.childRun.researchScopeId, copyParent.researchScopeId);
    const copyContinueIdentity = JSON.stringify({
      sessionId: copyBody.sessionId,
      childId: receipts[1]!.childRun.id,
      childSessionId: receipts[1]!.childRun.sessionId,
      resumedFromRunId: receipts[1]!.childRun.resumedFromRunId,
      researchScopeId: receipts[1]!.childRun.researchScopeId,
    });
    for (const sourceId of [
      source.id, source.firstSession.id, sourceRunId, sourceChildId, snapshotRun.id,
    ]) assert.equal(copyContinueIdentity.includes(sourceId), false);
    const sourceRunsAfterCopy = await client.request(`/api/evolve/runs?sessionId=${source.firstSession.id}`) as EvolveRun[];
    assert.deepEqual(sourceRunsAfterCopy.map((item) => item.id).sort(), sourceRunsBefore.map((item) => item.id).sort());

    await act(async () => panel!.unmount());
    panel = undefined;
    await server.stop();
    server = await startHelper(root, "diagnostic");
    const restarted = helperClient(server, { continueBodies, receipts, writes });
    const replay = await restarted.request(`/api/evolve/runs/${copyParent.id}/continue`, {
      method: "POST",
      body: JSON.stringify(copyBody),
    }) as ContinueReceipt;
    assert.equal(replay.childRun.id, copyChildId);
    assert.equal(replay.executionCounts.A, 0);
    assert.equal(replay.executionCounts.B, 0);
    assert.equal(replay.executionCounts.n3, 0);
    assert.equal(replay.executionCounts.n4, 1);
  } finally {
    if (panel) await act(async () => panel!.unmount());
    await server.stop();
    await rm(root, { force: true, recursive: true });
  }
});

async function readDiagnosticLog(root: string): Promise<string[]> {
  try {
    const text = (await readFile(resolve(root, "diagnostic-items.log"), "utf8")).trim();
    return text ? text.split("\n") : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function readAdapterCalls(root: string): Promise<{ sequence: number; structure: number }> {
  try {
    return JSON.parse(await readFile(resolve(root, "v01-adapter-calls.json"), "utf8")) as {
      sequence: number;
      structure: number;
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { sequence: 0, structure: 0 };
    throw error;
  }
}

function callDelta(
  before: { sequence: number; structure: number },
  after: { sequence: number; structure: number },
) {
  return { sequence: after.sequence - before.sequence, structure: after.structure - before.structure };
}

async function findCopyParent(
  client: ReturnType<typeof helperClient>,
  sessionId: string,
): Promise<EvolveRun> {
  const runs = await client.request(`/api/evolve/runs?sessionId=${sessionId}`) as EvolveRun[];
  for (const run of runs) {
    const plan = await client.request(`/api/evolve/runs/${run.id}/round`) as {
      canContinue: boolean;
      lastRound: { items: Array<{ itemId: string }> } | null;
      nextItems: Array<{ itemId: string }> | null;
    };
    if (plan.canContinue && plan.lastRound?.items.some((item) => item.itemId === "n3")
      && plan.nextItems?.some((item) => item.itemId === "n4")) {
      return run;
    }
  }
  throw new Error(`writable copy ${sessionId} did not keep the n3 round`);
}

type HistoryQueryResult = {
  nativeVerified: boolean;
  hits: Array<{
    caseId: string;
    citations?: Array<{ versionId: string; sha256?: string }>;
    channels?: Array<{ channel: string; basis: { metric: string; value: number; unit: string } }>;
  }>;
  channels: Array<{ channel: string; status: string; hits?: number }>;
};

function assertLocalCitations(
  result: HistoryQueryResult | ContinueReceipt["retrieval"] | undefined,
  caseId: string,
  versionId: string,
  sha256: string,
  stage: string,
): void {
  assert.equal(result?.nativeVerified, false, stage);
  assert.equal(result?.hits.length, 1, stage);
  assert.equal(result?.hits[0]?.caseId, caseId, stage);
  const citations = result?.hits[0]?.citations;
  assert.ok(citations && citations.length > 0, `missing citation for ${stage}`);
  assert.equal(citations.every((citation) => citation.versionId === versionId && citation.sha256 === sha256), true, stage);
}

function assertHitBasis(
  result: HistoryQueryResult | ContinueReceipt["retrieval"] | undefined,
  expected: Array<{ channel: string; metric: string; value: number; unit: string }>,
  stage: string,
): void {
  const channels = result?.hits[0]?.channels ?? [];
  assert.equal(channels.length, expected.length, stage);
  for (const item of expected) {
    assert.equal(
      channels.some((channel) =>
        channel.channel === item.channel
        && channel.basis.metric === item.metric
        && channel.basis.value === item.value
        && channel.basis.unit === item.unit),
      true,
      stage,
    );
  }
}

async function writeHistoryFlag(root: string, name: string, enabled: boolean): Promise<void> {
  await writeFile(resolve(root, name), enabled ? "1" : "0");
}

async function authorizeCopyHistory(
  client: ReturnType<typeof helperClient>,
  sessionId: string,
  versionId: string,
  sha256: string,
  channels: Array<"sequence" | "structure"> = ["sequence"],
): Promise<string> {
  const saved = await client.request(`/api/sessions/${sessionId}/research-cases`, {
    method: "POST",
    body: JSON.stringify({
      goal: "align", action: "search", outcome: "hit", conditions: "batch A",
      limitations: "one sequence", evidenceVersionIds: [versionId],
    }),
  }) as { caseId: string };
  await client.request(`/api/sessions/${sessionId}/research-history/import`, {
    method: "POST",
    body: JSON.stringify({
      mappings: channels.map((channel) => ({
        channel,
        externalId: channel === "sequence" ? "mmseqs-1" : "foldseek-1",
        versionId,
        sourceId: channel === "sequence" ? "source-a" : "source-b",
        caseId: saved.caseId,
        evidenceVersionId: versionId,
        sha256,
      })),
    }),
  });
  return saved.caseId;
}

test("imported writable copies reverse-check structure-only, sequence failure and dual-channel merge", async () => {
  setLanguage("zh-CN");
  const root = await mkdtemp(resolve(tmpdir(), "v01-desktop-import-reverse-"));
  const continueBodies: unknown[] = [];
  const receipts: ContinueReceipt[] = [];
  const queries: HistoryQueryResult[] = [];
  let panel: ReactTestRenderer | undefined;
  let server = await startHelper(root, "history");
  const report: Record<string, unknown> = { adapter: "synthetic-test", nativeVerified: false };
  try {
    let client = helperClient(server, { continueBodies, receipts, queries });
    const source = await client.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: "v01-desktop-import-reverse-source" }),
    }) as { id: string; firstSession: { id: string } };
    const seeded = await runFile(process.execPath, [
      "--import", "tsx", helper, "seed-diagnostic", root, source.firstSession.id, source.id,
    ]);
    const sourceRunId = (JSON.parse(seeded.stdout) as { runId: string }).runId;
    const sourcePlan = await client.request(`/api/evolve/runs/${sourceRunId}/round`) as {
      lastRound: { engineRound: number; commitId: string };
      nextItems: Array<{ itemId: string }>;
    };
    const sourceContinue = await client.request(`/api/evolve/runs/${sourceRunId}/continue`, {
      method: "POST",
      body: JSON.stringify({
        requestId: "v01-desktop-import-reverse-n3",
        sessionId: source.firstSession.id,
        engineRound: sourcePlan.lastRound.engineRound,
        commitId: sourcePlan.lastRound.commitId,
        retrievalEnabled: false,
        items: sourcePlan.nextItems,
      }),
    }) as ContinueReceipt;
    assert.equal(sourceContinue.executionCounts.A, 0);
    assert.equal(sourceContinue.executionCounts.B, 0);
    assert.equal(sourceContinue.executionCounts.n3, 1);
    assert.deepEqual(await readDiagnosticLog(root), ["n3"]);

    const exported = await client.raw(
      `/api/projects/${source.id}/research-package?sessionId=${source.firstSession.id}&level=complete`,
    );
    assert.equal(exported.ok, true, await exported.clone().text());
    const packageBytes = Buffer.from(await exported.arrayBuffer());
    const target = await client.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: "v01-desktop-import-reverse-target" }),
    }) as { id: string; firstSession: { id: string } };
    const imported = await client.raw(
      `/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`,
      { method: "POST", body: packageBytes },
    );
    assert.equal(imported.ok, true, await imported.text());

    const copyOnce = async (requestId: string) => {
      const started = await client.request(`/api/sessions/${target.firstSession.id}/research-continuations`, {
        method: "POST",
        body: JSON.stringify({ requestId }),
      }) as { id: string };
      const copied = await waitUntilReady(async () =>
        await client.request(`/api/sessions/${target.firstSession.id}/research-continuations/${started.id}`) as {
          state: string; error?: string; entrySessionId?: string;
        },
      requestId);
      assert.equal(copied.state, "ready", copied.error);
      return copied.entrySessionId!;
    };
    const copySessions = [
      await copyOnce("v01-desktop-import-reverse-structure"),
      await copyOnce("v01-desktop-import-reverse-seqfail"),
      await copyOnce("v01-desktop-import-reverse-merge"),
    ];
    assert.equal(new Set(copySessions).size, 3);

    await server.stop();
    const historySeeds = [];
    for (const sessionId of copySessions) {
      const seededHistory = await runFile(process.execPath, [
        "--import", "tsx", helper, "seed-history", root, sessionId,
      ]);
      historySeeds.push(JSON.parse(seededHistory.stdout) as { versionId: string; sha256: string });
    }
    server = await startHelper(root, "history");
    client = helperClient(server, { continueBodies, receipts, queries });

    const modes = ["structure", "seqfail", "merge"] as const;
    const measured: Record<string, unknown> = {};
    const replayBodies: unknown[] = [];
    const copyParents: string[] = [];
    for (const [index, mode] of modes.entries()) {
      const sessionId = copySessions[index]!;
      const history = historySeeds[index]!;
      const copyParent = await findCopyParent(client, sessionId);
      copyParents.push(copyParent.id);
      assert.equal(copyParent.sessionId, sessionId);
      assert.notEqual(copyParent.id, sourceContinue.childRun.id);
      const artifacts = await client.request(`/api/sessions/${sessionId}/artifacts`) as Array<{ id: string; logicalName?: string }>;
      assert.equal(artifacts.some((artifact) => String(artifact.logicalName ?? "").startsWith("seq.fa")), true);
      const caseId = await authorizeCopyHistory(
        client, sessionId, history.versionId, history.sha256, ["sequence", "structure"],
      );
      await writeHistoryFlag(root, "v01-structure-hit", true);
      await writeHistoryFlag(root, "v01-sequence-empty", mode === "structure");
      await writeHistoryFlag(root, "v01-fail-sequence", mode === "seqfail");
      await writeHistoryFlag(root, "v01-fail-structure", false);

      const expectedSequence = mode === "structure" ? "empty" : mode === "seqfail" ? "unavailable" : "hits";
      const expectedBasis = mode === "merge"
        ? [
          { channel: "sequence", metric: "bits", value: 42, unit: "bit" },
          { channel: "structure", metric: "tm", value: 0.8, unit: "tm-score" },
        ]
        : [{ channel: "structure", metric: "tm", value: 0.8, unit: "tm-score" }];

      const beforePreview = await readAdapterCalls(root);
      await act(async () => {
        panel = create(<EvolveDetail
          client={client as never}
          onError={(message) => { throw new Error(message); }}
          onRunChanged={() => {}}
          run={copyParent}
        />);
      });
      const previewCount = queries.length;
      await enableCopySeqPreview(panel!);
      const textOf = (node: { children: Array<unknown> } | string): string =>
        typeof node === "string" ? node : node.children.map((child) => textOf(child as { children: Array<unknown> } | string)).join("");
      await waitFor(
        () => panel!.root.findAll((node) => node.props.className === "evolve-continue-preview")
          .map((node) => textOf(node)).join("").includes(caseId),
        `${mode} preview hit`,
      );
      assert.equal(queries.length, previewCount + 1);
      const preview = queries[previewCount];
      assertLocalCitations(preview, caseId, history.versionId, history.sha256, `${mode} preview`);
      assert.equal(preview?.channels.find((channel) => channel.channel === "sequence")?.status, expectedSequence);
      assert.equal(preview?.channels.find((channel) => channel.channel === "structure")?.status, "hits");
      assertHitBasis(preview, expectedBasis, `${mode} preview basis`);
      const afterPreview = await readAdapterCalls(root);
      const previewDelta = callDelta(beforePreview, afterPreview);
      assert.deepEqual(previewDelta, { sequence: 1, structure: 1 });

      const beforeContinue = await readAdapterCalls(root);
      const receiptIndex = receipts.length;
      await act(async () => {
        panel!.root.findAll((node) =>
          node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
      });
      await waitFor(() => receipts.length === receiptIndex + 1, `${mode} continue receipt`);
      const receipt = receipts[receiptIndex]!;
      const afterContinue = await readAdapterCalls(root);
      const continueDelta = callDelta(beforeContinue, afterContinue);
      assert.equal(receipt.executionCounts.A, 0);
      assert.equal(receipt.executionCounts.B, 0);
      assert.equal(receipt.executionCounts.n3, 0);
      assert.equal(receipt.executionCounts.n4, 1);
      assert.deepEqual(continueDelta, { sequence: 2, structure: 2 });
      assertLocalCitations(receipt.retrieval, caseId, history.versionId, history.sha256, `${mode} continue`);
      assert.equal(receipt.retrieval?.channels.find((channel) => channel.channel === "sequence")?.status, expectedSequence);
      assert.equal(receipt.retrieval?.channels.find((channel) => channel.channel === "structure")?.status, "hits");
      assertHitBasis(receipt.retrieval, expectedBasis, `${mode} continue basis`);
      const continueBody = continueBodies[continueBodies.length - 1];
      replayBodies.push(continueBody);
      const childId = receipt.childRun.id;

      await client.request(`/api/sessions/${sessionId}/research-history/sources/source-a`, { method: "DELETE" });
      await client.request(`/api/sessions/${sessionId}/research-history/sources/source-b`, { method: "DELETE" });
      const beforeReplay = await readAdapterCalls(root);
      const replay = await client.request(`/api/evolve/runs/${copyParent.id}/continue`, {
        method: "POST",
        body: JSON.stringify(continueBody),
      }) as ContinueReceipt;
      const afterReplay = await readAdapterCalls(root);
      const replayDelta = callDelta(beforeReplay, afterReplay);
      assert.equal(replay.childRun.id, childId);
      assert.equal(replay.executionCounts.A, 0);
      assert.equal(replay.executionCounts.B, 0);
      assert.equal(replay.executionCounts.n3, 0);
      assert.equal(replay.executionCounts.n4, 1);
      assert.equal(replay.retrieval?.nativeVerified, false);
      assert.deepEqual(replay.retrieval?.hits, []);
      assert.deepEqual(replayDelta, { sequence: 1, structure: 1 });
      assert.deepEqual(await readDiagnosticLog(root), ["n3", ...Array(index + 1).fill("n4")]);

      measured[mode] = {
        preview: { ...previewDelta, hits: preview?.hits.length ?? 0, channels: preview?.channels },
        continue: {
          ...continueDelta,
          hits: receipt.retrieval?.hits.length ?? 0,
          channels: receipt.retrieval?.channels,
          counts: receipt.executionCounts,
        },
        replayAfterDelete: {
          ...replayDelta,
          child: replay.childRun.id,
          hits: replay.retrieval?.hits.length ?? 0,
          counts: replay.executionCounts,
        },
      };

      await act(async () => panel!.unmount());
      panel = undefined;
    }

    assert.deepEqual(await readDiagnosticLog(root), ["n3", "n4", "n4", "n4"]);
    await server.stop();
    server = await startHelper(root, "history");
    client = helperClient(server, { continueBodies, receipts, queries });
    const beforeRestart = await readAdapterCalls(root);
    const restarted = await client.request(`/api/evolve/runs/${copyParents[2]}/continue`, {
      method: "POST",
      body: JSON.stringify(replayBodies[2]),
    }) as ContinueReceipt;
    assert.equal(restarted.childRun.id, (measured.merge as { replayAfterDelete: { child: string } }).replayAfterDelete.child);
    assert.equal(restarted.executionCounts.n4, 1);
    assert.deepEqual(restarted.retrieval?.hits, []);
    assert.deepEqual(callDelta(beforeRestart, await readAdapterCalls(root)), { sequence: 1, structure: 1 });
    assert.deepEqual(await readDiagnosticLog(root), ["n3", "n4", "n4", "n4"]);
    report.groups = measured;
    report.executorLog = await readDiagnosticLog(root);
    console.log(JSON.stringify(report));
  } finally {
    if (panel) await act(async () => panel!.unmount());
    await server.stop();
    await rm(root, { force: true, recursive: true });
  }
});

test("imported writable copies compare retrieval off, both channels and one failed channel", async () => {
  setLanguage("zh-CN");
  const root = await mkdtemp(resolve(tmpdir(), "v01-desktop-import-retrieval-"));
  const continueBodies: unknown[] = [];
  const receipts: ContinueReceipt[] = [];
  const queries: HistoryQueryResult[] = [];
  let panel: ReactTestRenderer | undefined;
  let server = await startHelper(root, "history");
  const report: Record<string, unknown> = { adapter: "synthetic-test", nativeVerified: false };
  try {
    let client = helperClient(server, { continueBodies, receipts, queries });
    const source = await client.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: "v01-desktop-import-retrieval-source" }),
    }) as { id: string; firstSession: { id: string } };
    const seeded = await runFile(process.execPath, [
      "--import", "tsx", helper, "seed-diagnostic", root, source.firstSession.id, source.id,
    ]);
    const sourceRunId = (JSON.parse(seeded.stdout) as { runId: string }).runId;
    const sourcePlan = await client.request(`/api/evolve/runs/${sourceRunId}/round`) as {
      lastRound: { engineRound: number; commitId: string };
      nextItems: Array<{ itemId: string }>;
    };
    const sourceContinue = await client.request(`/api/evolve/runs/${sourceRunId}/continue`, {
      method: "POST",
      body: JSON.stringify({
        requestId: "v01-desktop-import-retrieval-n3",
        sessionId: source.firstSession.id,
        engineRound: sourcePlan.lastRound.engineRound,
        commitId: sourcePlan.lastRound.commitId,
        retrievalEnabled: false,
        items: sourcePlan.nextItems,
      }),
    }) as ContinueReceipt;
    assert.equal(sourceContinue.executionCounts.A, 0);
    assert.equal(sourceContinue.executionCounts.B, 0);
    assert.equal(sourceContinue.executionCounts.n3, 1);
    assert.deepEqual(await readDiagnosticLog(root), ["n3"]);

    const exported = await client.raw(
      `/api/projects/${source.id}/research-package?sessionId=${source.firstSession.id}&level=complete`,
    );
    assert.equal(exported.ok, true, await exported.clone().text());
    const packageBytes = Buffer.from(await exported.arrayBuffer());
    const target = await client.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: "v01-desktop-import-retrieval-target" }),
    }) as { id: string; firstSession: { id: string } };
    const imported = await client.raw(
      `/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`,
      { method: "POST", body: packageBytes },
    );
    assert.equal(imported.ok, true, await imported.text());

    const copyOnce = async (requestId: string) => {
      const started = await client.request(`/api/sessions/${target.firstSession.id}/research-continuations`, {
        method: "POST",
        body: JSON.stringify({ requestId }),
      }) as { id: string };
      const copied = await waitUntilReady(async () =>
        await client.request(`/api/sessions/${target.firstSession.id}/research-continuations/${started.id}`) as {
          state: string; error?: string; entrySessionId?: string;
        },
      requestId);
      assert.equal(copied.state, "ready", copied.error);
      return copied.entrySessionId!;
    };
    const copySessions = [
      await copyOnce("v01-desktop-import-retrieval-off"),
      await copyOnce("v01-desktop-import-retrieval-on"),
      await copyOnce("v01-desktop-import-retrieval-degrade"),
    ];
    assert.equal(new Set(copySessions).size, 3);

    await server.stop();
    const historySeeds = [];
    for (const sessionId of copySessions) {
      const seededHistory = await runFile(process.execPath, [
        "--import", "tsx", helper, "seed-history", root, sessionId,
      ]);
      historySeeds.push(JSON.parse(seededHistory.stdout) as { versionId: string; sha256: string });
    }
    server = await startHelper(root, "history");
    client = helperClient(server, { continueBodies, receipts, queries });

    const modes = ["off", "on", "degrade"] as const;
    const measured: Record<string, unknown> = {};
    const replayBodies: unknown[] = [];
    const copyParents: string[] = [];
    for (const [index, mode] of modes.entries()) {
      const sessionId = copySessions[index]!;
      const history = historySeeds[index]!;
      const copyParent = await findCopyParent(client, sessionId);
      copyParents.push(copyParent.id);
      assert.equal(copyParent.sessionId, sessionId);
      assert.notEqual(copyParent.id, sourceContinue.childRun.id);
      const artifacts = await client.request(`/api/sessions/${sessionId}/artifacts`) as Array<{ id: string; logicalName?: string }>;
      assert.equal(artifacts.some((artifact) => String(artifact.logicalName ?? "").startsWith("seq.fa")), true);
      const caseId = await authorizeCopyHistory(client, sessionId, history.versionId, history.sha256);
      if (mode === "degrade") await writeFile(resolve(root, "v01-fail-structure"), "1");
      else await writeFile(resolve(root, "v01-fail-structure"), "0");

      const beforePreview = await readAdapterCalls(root);
      await act(async () => {
        panel = create(<EvolveDetail
          client={client as never}
          onError={(message) => { throw new Error(message); }}
          onRunChanged={() => {}}
          run={copyParent}
        />);
      });
      let previewWallMs = 0;
      let preview: HistoryQueryResult | undefined;
      const previewCount = queries.length;
      if (mode !== "off") {
        const previewStarted = Date.now();
        await enableCopySeqPreview(panel!);
        const textOf = (node: { children: Array<unknown> } | string): string =>
          typeof node === "string" ? node : node.children.map((child) => textOf(child as { children: Array<unknown> } | string)).join("");
        await waitFor(
          () => panel!.root.findAll((node) => node.props.className === "evolve-continue-preview")
            .map((node) => textOf(node)).join("").includes(caseId),
          `${mode} preview hit`,
        );
        previewWallMs = Date.now() - previewStarted;
        assert.equal(queries.length, previewCount + 1);
        preview = queries[previewCount];
        assertLocalCitations(preview, caseId, history.versionId, history.sha256, `${mode} preview`);
        assert.equal(preview?.channels.find((channel) => channel.channel === "sequence")?.status, "hits");
        assert.equal(
          preview?.channels.find((channel) => channel.channel === "structure")?.status,
          mode === "on" ? "empty" : "unavailable",
        );
      } else {
        await waitFor(
          () => Boolean(panel?.root.findAll((node) =>
            node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]),
          "off continue button",
        );
        assert.equal(queries.length, previewCount);
      }
      const afterPreview = await readAdapterCalls(root);
      const previewDelta = callDelta(beforePreview, afterPreview);
      if (mode === "off") assert.deepEqual(previewDelta, { sequence: 0, structure: 0 });
      else assert.deepEqual(previewDelta, { sequence: 1, structure: 1 });

      const beforeContinue = await readAdapterCalls(root);
      const continueStarted = Date.now();
      const receiptIndex = receipts.length;
      await act(async () => {
        panel!.root.findAll((node) =>
          node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
      });
      await waitFor(() => receipts.length === receiptIndex + 1, `${mode} continue receipt`);
      const continueWallMs = Date.now() - continueStarted;
      const receipt = receipts[receiptIndex]!;
      const afterContinue = await readAdapterCalls(root);
      const continueDelta = callDelta(beforeContinue, afterContinue);
      assert.equal(receipt.executionCounts.A, 0);
      assert.equal(receipt.executionCounts.B, 0);
      assert.equal(receipt.executionCounts.n3, 0);
      assert.equal(receipt.executionCounts.n4, 1);
      assert.equal(receipt.retrieval?.nativeVerified, false);
      if (mode === "off") {
        assert.deepEqual(continueDelta, { sequence: 0, structure: 0 });
        assert.equal(receipt.retrieval?.hits.length, 0);
      } else {
        assert.deepEqual(continueDelta, { sequence: 2, structure: 2 });
        assertLocalCitations(receipt.retrieval, caseId, history.versionId, history.sha256, `${mode} continue`);
        assert.equal(receipt.retrieval?.channels.find((channel) => channel.channel === "sequence")?.status, "hits");
        assert.equal(
          receipt.retrieval?.channels.find((channel) => channel.channel === "structure")?.status,
          mode === "on" ? "empty" : "unavailable",
        );
      }
      const continueBody = continueBodies[continueBodies.length - 1];
      replayBodies.push(continueBody);
      const childId = receipt.childRun.id;

      await client.request(`/api/sessions/${sessionId}/research-history/sources/source-a`, { method: "DELETE" });
      const beforeReplay = await readAdapterCalls(root);
      const replayStarted = Date.now();
      const replay = await client.request(`/api/evolve/runs/${copyParent.id}/continue`, {
        method: "POST",
        body: JSON.stringify(continueBody),
      }) as ContinueReceipt;
      const replayWallMs = Date.now() - replayStarted;
      const afterReplay = await readAdapterCalls(root);
      const replayDelta = callDelta(beforeReplay, afterReplay);
      assert.equal(replay.childRun.id, childId);
      assert.equal(replay.executionCounts.A, 0);
      assert.equal(replay.executionCounts.B, 0);
      assert.equal(replay.executionCounts.n3, 0);
      assert.equal(replay.executionCounts.n4, 1);
      assert.equal(replay.retrieval?.nativeVerified, false);
      assert.deepEqual(replay.retrieval?.hits, []);
      assert.deepEqual(replayDelta, mode === "off" ? { sequence: 0, structure: 0 } : { sequence: 1, structure: 1 });
      assert.deepEqual(await readDiagnosticLog(root), ["n3", ...Array(index + 1).fill("n4")]);

      measured[mode] = {
        preview: { ...previewDelta, hits: preview?.hits.length ?? 0, wallMs: previewWallMs },
        continue: {
          ...continueDelta,
          hits: receipt.retrieval?.hits.length ?? 0,
          channels: receipt.retrieval?.channels,
          elapsedMs: receipt.retrieval?.elapsedMs,
          wallMs: continueWallMs,
          counts: receipt.executionCounts,
        },
        replayAfterDelete: {
          ...replayDelta,
          child: replay.childRun.id,
          hits: replay.retrieval?.hits.length ?? 0,
          wallMs: replayWallMs,
          counts: replay.executionCounts,
        },
      };

      await act(async () => panel!.unmount());
      panel = undefined;
    }

    const logAfterCopies = await readDiagnosticLog(root);
    assert.deepEqual(logAfterCopies, ["n3", "n4", "n4", "n4"]);
    await server.stop();
    server = await startHelper(root, "history");
    client = helperClient(server, { continueBodies, receipts, queries });
    const beforeRestart = await readAdapterCalls(root);
    const restarted = await client.request(`/api/evolve/runs/${copyParents[1]}/continue`, {
      method: "POST",
      body: JSON.stringify(replayBodies[1]),
    }) as ContinueReceipt;
    assert.equal(restarted.childRun.id, (measured.on as { replayAfterDelete: { child: string } }).replayAfterDelete.child);
    assert.equal(restarted.executionCounts.n4, 1);
    assert.deepEqual(restarted.retrieval?.hits, []);
    assert.deepEqual(callDelta(beforeRestart, await readAdapterCalls(root)), { sequence: 1, structure: 1 });
    assert.deepEqual(await readDiagnosticLog(root), ["n3", "n4", "n4", "n4"]);
    report.groups = measured;
    report.executorLog = await readDiagnosticLog(root);
    console.log(JSON.stringify(report));
  } finally {
    if (panel) await act(async () => panel!.unmount());
    await server.stop();
    await rm(root, { force: true, recursive: true });
  }
});

type ChildGetGate = {
  armed: boolean;
  hang: boolean;
  hold: Promise<void>;
  release: () => void;
  started: number;
  completed: ContinueReceipt[];
};

function createChildGetGate(): ChildGetGate {
  let release = (): void => {};
  const hold = new Promise<void>((resolveHold) => { release = resolveHold; });
  return { armed: false, hang: false, hold, release, started: 0, completed: [] };
}

function gatedLiveClient(
  server: { origin: string },
  hooks: { continueBodies: unknown[]; receipts: ContinueReceipt[] },
  childPath: () => string,
  gate: ChildGetGate,
) {
  const live = helperClient(server, hooks);
  return {
    live,
    client: {
      ...live,
      request: async (path: string, init: RequestInit = {}) => {
        const method = init.method ?? "GET";
        const gated = gate.armed && method === "GET" && path === childPath();
        if (gated) {
          gate.started += 1;
          if (gate.hang) await gate.hold;
        }
        const body = await live.request(path, init);
        if (gated && !gate.hang) await gate.hold;
        if (gated) gate.completed.push(body as ContinueReceipt);
        return body;
      },
    },
  };
}

function channelEmptyText(channel: "sequence" | "structure"): string {
  return TEXT.evolve.continueRound.channelCalled(
    channel === "sequence" ? TEXT.researchHistory.sequence : TEXT.researchHistory.structure,
    TEXT.evolve.continueRound.calledYes,
    "empty",
    0,
  );
}

function receiptAppliedEmpty(text: string, sha256: string): boolean {
  return text.includes(channelEmptyText("sequence"))
    && text.includes(channelEmptyText("structure"))
    && !text.includes(sha256);
}

async function runWritableCopyDualPanelRecheck(hang: boolean): Promise<void> {
  setLanguage("zh-CN");
  const root = await mkdtemp(resolve(tmpdir(), hang ? "v01-desktop-import-recheck-hang-" : "v01-desktop-import-recheck-"));
  const continueBodies: unknown[] = [];
  const receipts: ContinueReceipt[] = [];
  const gate = createChildGetGate();
  gate.hang = hang;
  let childPath = "";
  let dual: ReactTestRenderer | undefined;
  let panel: ReactTestRenderer | undefined;
  let server = await startHelper(root, "history");
  try {
    const tracked = helperClient(server, { continueBodies, receipts });
    const client = tracked;
    const source = await client.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: "v01-desktop-import-recheck-source" }),
    }) as { id: string; firstSession: { id: string } };
    const seeded = await runFile(process.execPath, [
      "--import", "tsx", helper, "seed-diagnostic", root, source.firstSession.id, source.id,
    ]);
    const sourceRunId = (JSON.parse(seeded.stdout) as { runId: string }).runId;
    const sourcePlan = await client.request(`/api/evolve/runs/${sourceRunId}/round`) as {
      lastRound: { engineRound: number; commitId: string };
      nextItems: Array<{ itemId: string }>;
    };
    const sourceContinue = await client.request(`/api/evolve/runs/${sourceRunId}/continue`, {
      method: "POST",
      body: JSON.stringify({
        requestId: "v01-desktop-import-recheck-n3",
        sessionId: source.firstSession.id,
        engineRound: sourcePlan.lastRound.engineRound,
        commitId: sourcePlan.lastRound.commitId,
        retrievalEnabled: false,
        items: sourcePlan.nextItems,
      }),
    }) as ContinueReceipt;
    assert.equal(sourceContinue.executionCounts.n3, 1);

    const exported = await client.raw(
      `/api/projects/${source.id}/research-package?sessionId=${source.firstSession.id}&level=complete`,
    );
    assert.equal(exported.ok, true, await exported.clone().text());
    const packageBytes = Buffer.from(await exported.arrayBuffer());
    const target = await client.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: "v01-desktop-import-recheck-target" }),
    }) as { id: string; firstSession: { id: string } };
    const imported = await client.raw(
      `/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`,
      { method: "POST", body: packageBytes },
    );
    assert.equal(imported.ok, true, await imported.text());
    const snapshotRuns = await client.request(`/api/evolve/runs?sessionId=${target.firstSession.id}`) as EvolveRun[];
    const snapshotRun = snapshotRuns.find((item) => item.origin === "snapshot" && item.sourceRunId === sourceContinue.childRun.id)
      ?? snapshotRuns.find((item) => item.origin === "snapshot");
    assert.ok(snapshotRun, "imported snapshot did not restore a read-only run");
    const snapshotSeq = snapshotRun.lastSeq;
    const snapshotCount = snapshotRuns.length;

    const started = await client.request(`/api/sessions/${target.firstSession.id}/research-continuations`, {
      method: "POST",
      body: JSON.stringify({ requestId: "v01-desktop-import-recheck-copy" }),
    }) as { id: string };
    const copied = await waitUntilReady(async () =>
      await client.request(`/api/sessions/${target.firstSession.id}/research-continuations/${started.id}`) as {
        state: string; error?: string; entrySessionId?: string;
      },
    "writable research copy");
    assert.equal(copied.state, "ready", copied.error);
    const copySessionId = copied.entrySessionId!;

    await server.stop();
    const historySeed = await runFile(process.execPath, [
      "--import", "tsx", helper, "seed-history", root, copySessionId,
    ]);
    server = await startHelper(root, "history");
    const { live, client: liveClient } = gatedLiveClient(
      server,
      { continueBodies, receipts },
      () => childPath,
      gate,
    );
    const history = JSON.parse(historySeed.stdout) as { versionId: string; sha256: string };
    const copyParent = await findCopyParent(liveClient, copySessionId);
    const caseId = await authorizeCopyHistory(
      liveClient, copySessionId, history.versionId, history.sha256, ["sequence", "structure"],
    );
    await writeHistoryFlag(root, "v01-structure-hit", true);

    await act(async () => {
      panel = create(<EvolveContinuePanel
        client={liveClient as never}
        onError={(message) => { throw new Error(message); }}
        onRunChanged={() => {}}
        run={copyParent}
      />);
    });
    await enableCopySeqPreview(panel!);
    const textOf = (node: { children: Array<unknown> } | string): string =>
      typeof node === "string" ? node : node.children.map((child) => textOf(child as { children: Array<unknown> } | string)).join("");
    await waitFor(
      () => panel!.root.findAll((node) => node.props?.className === "evolve-continue-preview")
        .map((node) => textOf(node)).join("").includes(caseId),
      "copy preview hit",
    );
    const receiptIndex = receipts.length;
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
    });
    await waitFor(() => receipts.length === receiptIndex + 1, "copy continue receipt");
    const receipt = receipts[receiptIndex]!;
    assertLocalCitations(receipt.retrieval, caseId, history.versionId, history.sha256, "copy continue");
    assert.equal(receipt.executionCounts.A, 0);
    assert.equal(receipt.executionCounts.B, 0);
    assert.equal(receipt.executionCounts.n3, 0);
    assert.equal(receipt.executionCounts.n4, 1);
    const childId = receipt.childRun.id;
    childPath = `/api/evolve/runs/${childId}/continue`;
    const copyRuns = await liveClient.request(`/api/evolve/runs?sessionId=${copySessionId}`) as EvolveRun[];
    const copyChild = copyRuns.find((item) => item.id === childId);
    assert.ok(copyChild, "writable copy child run missing");
    assert.equal(copyChild.resumedFromRunId, copyParent.id);
    await act(async () => panel!.unmount());
    panel = undefined;

    await act(async () => {
      dual = create(
        <>
          <HistoryChannelStatus client={liveClient as never} sessionId={copySessionId} />
          <EvolveContinuePanel
            client={liveClient as never}
            onError={(message) => { throw new Error(message); }}
            onRunChanged={() => {}}
            run={copyChild}
          />
        </>,
      );
    });
    const receiptText = () => dual!.root.findAll((node) => node.props?.className === "evolve-continue-result")
      .map((node) => textOf(node)).join("");
    await waitFor(
      () => receiptText().includes(history.sha256) && receiptText().includes("n4")
        && Boolean(dual!.root.findAll((node) =>
          node.type === "button" && String(node.props.children) === TEXT.researchHistory.retry)[0]),
      "open child receipt with verified citation",
    );
    const postsBefore = continueBodies.length;

    await liveClient.request(`/api/sessions/${copySessionId}/research-history/sources/source-a`, { method: "DELETE" });
    await liveClient.request(`/api/sessions/${copySessionId}/research-history/sources/source-b`, { method: "DELETE" });
    const revoked = await liveClient.request(`/api/evolve/runs/${childId}/continue`) as ContinueReceipt;
    assert.deepEqual(revoked.retrieval?.hits, []);
    assert.equal(revoked.executionCounts.n4, 1);
    assert.ok(receiptText().includes(history.sha256), "open child panel dropped citations before Check again");

    gate.armed = true;
    await act(async () => {
      dual!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.researchHistory.retry)[0]!.props.onClick();
    });
    await waitFor(() => gate.started > 0, "post-click child receipt GET started");
    await act(async () => { await new Promise((resolveWait) => setTimeout(resolveWait, 80)); });
    const hidden = receiptText();
    assert.equal(gate.completed.length, 0, "held child GET completed before release");
    assert.equal(hidden.includes(history.sha256), false, "recheck did not hide the old citation");
    assert.ok(hidden.includes("n4"), "local hide dropped execution facts");
    assert.equal(receiptAppliedEmpty(hidden, history.sha256), false, "held GET already looked like an applied empty receipt");
    assert.equal(continueBodies.length, postsBefore, "Check again submitted continue again");

    if (hang) {
      assert.equal(gate.completed.length, 0, "hanging child GET returned a receipt");
      assert.equal(receiptAppliedEmpty(receiptText(), history.sha256), false, "hanging child GET was treated as applied");
      return;
    }

    gate.release();
    await waitFor(
      () => gate.completed.length > 0 && receiptAppliedEmpty(receiptText(), history.sha256) && receiptText().includes("n4"),
      "history Check again applied the delayed child receipt",
      () => receiptText(),
    );
    const applied = gate.completed[0]!;
    assert.equal(applied.childRun.id, childId);
    assert.equal(applied.childRun.sessionId, copySessionId);
    assert.equal(applied.childRun.resumedFromRunId, copyParent.id);
    assert.deepEqual(applied.retrieval?.hits, []);
    assert.equal(applied.retrieval?.channels.find((channel) => channel.channel === "sequence")?.status, "empty");
    assert.equal(applied.retrieval?.channels.find((channel) => channel.channel === "structure")?.status, "empty");
    assert.equal(applied.retrieval?.channels.find((channel) => channel.channel === "sequence")?.hits, 0);
    assert.equal(applied.retrieval?.channels.find((channel) => channel.channel === "structure")?.hits, 0);
    assert.equal(applied.executionCounts.n4, 1);
    assert.equal(receiptText().includes(caseId), false, "recheck kept a revoked case");
    assert.ok(receiptText().includes(TEXT.evolve.continueRound.reused(receipt.reused.join(", ") || TEXT.evolve.continueRound.none)));
    assert.ok(receiptText().includes(TEXT.evolve.continueRound.recomputed(receipt.recomputed.join(", ") || TEXT.evolve.continueRound.none)));
    assert.equal(continueBodies.length, postsBefore, "Check again submitted continue again");

    const snapshotRunsAfter = await liveClient.request(`/api/evolve/runs?sessionId=${target.firstSession.id}`) as EvolveRun[];
    assert.equal(snapshotRunsAfter.length, snapshotCount);
    assert.equal(snapshotRunsAfter.find((item) => item.id === snapshotRun.id)?.lastSeq, snapshotSeq);
    const snapshotPlan = await liveClient.request(`/api/evolve/runs/${snapshotRun.id}/round`) as { canContinue: boolean };
    assert.equal(snapshotPlan.canContinue, false);
    const snapshotContinue = await live.raw(`/api/evolve/runs/${snapshotRun.id}/continue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        requestId: "v01-desktop-import-recheck-snapshot",
        sessionId: target.firstSession.id,
        engineRound: 1,
        commitId: "c1",
        retrievalEnabled: false,
        items: sourcePlan.nextItems,
      }),
    });
    assert.equal(snapshotContinue.status, 409);
    assert.match(await snapshotContinue.text(), /read-only snapshot run cannot start a continuation/);
  } finally {
    gate.release();
    if (dual) await act(async () => dual!.unmount());
    if (panel) await act(async () => panel!.unmount());
    await server.stop();
    await rm(root, { force: true, recursive: true });
  }
}

test("writable copy keeps the open child receipt until history Check again re-reads it", async () => {
  await runWritableCopyDualPanelRecheck(false);
});

test("hanging child receipt GET after Check again is not treated as an applied recheck", async () => {
  await runWritableCopyDualPanelRecheck(true);
});
