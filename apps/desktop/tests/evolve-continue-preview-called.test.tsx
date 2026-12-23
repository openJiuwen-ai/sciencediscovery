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
 * P07: the continue preview shows the same per-channel called facts as HTTP.
 *
 * Local synthetic adapters only. Native MMseqs2 and Foldseek stay unverified.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import React from "react";
import type { EvolveRun } from "@sciencediscovery/schema";

import { setLanguage, TEXT } from "../src/text.js";
import { EvolveContinuePanel } from "../src/views/evolve/EvolveContinuePanel.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";
import { startV01Helper } from "../../../scripts/evolve-memory/v01-helper-process.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

const runFile = promisify(execFile);
const helper = fileURLToPath(new URL("../../../services/api/src/evolution/v01-desktop-http.fixture.ts", import.meta.url));

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (check()) return;
    await act(async () => { await new Promise((resolveWait) => setTimeout(resolveWait, 25)); });
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("continue preview called facts match the local HTTP query", async () => {
  setLanguage("zh-CN");
  const root = await mkdtemp(resolve(tmpdir(), "continue-preview-called-"));
  let server = await startV01Helper({ helperPath: helper, root, mode: "none", startTimeoutMs: 60_000 });
  const queries: Array<{
    nativeVerified: boolean;
    elapsedMs?: number;
    channels: Array<{ channel: string; called?: boolean; callCount?: number; status: string; hits: unknown[] }>;
  }> = [];
  const client = {
    request: async (path: string, init: RequestInit = {}) => {
      const response = await fetch(`${server.origin}${path}`, {
        ...init,
        headers: {
          authorization: "Bearer test-token",
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
      });
      const text = await response.text();
      assert.equal(response.ok, true, `${path}: ${response.status} ${text}`);
      const body = text ? JSON.parse(text) : undefined;
      if (path.endsWith("/research-history/query")) queries.push(body);
      return body;
    },
  };
  let panel: ReactTestRenderer | undefined;
  try {
    const created = await client.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: "continue-preview-called" }),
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
    server = await startV01Helper({ helperPath: helper, root, mode: "sequence", startTimeoutMs: 60_000 });
    const versionId = (JSON.parse(historySeed.stdout) as { versionId: string }).versionId;
    const probe = await client.request(`/api/sessions/${sessionId}/research-history/query`, {
      method: "POST",
      body: JSON.stringify({ object: { versionId }, channels: ["sequence", "structure"] }),
    }) as {
      nativeVerified: boolean;
      channels: Array<{ channel: string; called?: boolean; status: string; hits: unknown[] }>;
    };
    assert.equal(probe.nativeVerified, false);
    assert.equal(probe.channels.find((item) => item.channel === "sequence")?.called, true);
    assert.equal(probe.channels.find((item) => item.channel === "structure")?.called, false);
    assert.equal(probe.channels.find((item) => item.channel === "structure")?.status, "closed");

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
        node.type === "input" && node.props.type === "checkbox")[0]!.props.onChange({ target: { checked: true } });
    });
    await waitFor(
      () => Boolean(panel?.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.preview)[0]),
      "preview button",
    );
    const beforePreview = queries.length;
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.preview)[0]!.props.onClick();
    });
    const textOf = (node: { children: Array<unknown> } | string): string =>
      typeof node === "string" ? node : node.children.map((child) => textOf(child as { children: Array<unknown> } | string)).join("");
    const previewHtml = () => panel!.root.findAll((node) => node.props.className === "evolve-continue-preview")
      .map((node) => textOf(node)).join("");
    await waitFor(() => previewHtml().includes(TEXT.evolve.continueRound.retrievalNative), "preview channels");
    assert.equal(queries.length, beforePreview + 1);
    const preview = queries[beforePreview]!;
    const sequence = preview.channels.find((item) => item.channel === "sequence")!;
    const structure = preview.channels.find((item) => item.channel === "structure")!;
    assert.ok(typeof preview.elapsedMs === "number" && Number.isFinite(preview.elapsedMs) && preview.elapsedMs >= 0);
    assert.ok(previewHtml().includes(TEXT.evolve.continueRound.retrievalElapsed(preview.elapsedMs)));
    assert.equal(sequence.callCount, 1);
    assert.equal(structure.callCount, 0);
    assert.equal(sequence.called, probe.channels.find((item) => item.channel === "sequence")?.called);
    assert.equal(structure.called, probe.channels.find((item) => item.channel === "structure")?.called);
    assert.equal(sequence.status, probe.channels.find((item) => item.channel === "sequence")?.status);
    assert.equal(structure.status, probe.channels.find((item) => item.channel === "structure")?.status);
    assert.ok(previewHtml().includes(TEXT.evolve.continueRound.channelCalled(
      TEXT.researchHistory.sequence,
      sequence.called ? TEXT.evolve.continueRound.calledYes : TEXT.evolve.continueRound.calledNo,
      sequence.status,
      sequence.hits.length,
    ) + " · " + TEXT.evolve.continueRound.channelCallCount(1)));
    assert.ok(previewHtml().includes(TEXT.evolve.continueRound.channelCalled(
      TEXT.researchHistory.structure,
      structure.called ? TEXT.evolve.continueRound.calledYes : TEXT.evolve.continueRound.calledNo,
      structure.status,
      structure.hits.length,
    ) + " · " + TEXT.evolve.continueRound.channelCallCount(0)));
  } finally {
    if (panel) await act(async () => panel!.unmount());
    await server.stop();
    await rm(root, { force: true, recursive: true });
  }
});
