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
 * Preview history queries count adapter entries for this request only.
 * Closed or unconfigured channels stay at zero. A throw or timeout after
 * dispatch still counts. elapsedMs is the query duration, including zero.
 * Synthetic adapters only.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { CasStore } from "@sciencediscovery/cas";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import {
  queryResearchHistory,
  type HistoryChannelAdapter,
} from "./research-history-query.js";
import { SessionStore, SessionStoreHttpError } from "./store.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

async function fixture() {
  const root = await mkdtemp(resolve(tmpdir(), "history-query-count-"));
  const store = new SessionStore(root); store.setAvailableSkillIds([]); await store.load();
  const cas = new CasStore(root);
  const project = await store.createProject("history-count");
  return { root, store, cas, project };
}

let published = 0;
async function publish(context: Awaited<ReturnType<typeof fixture>>, sessionId: string, content: string) {
  const ref = await context.cas.put(content);
  const version = await context.store.createArtifactVersion({
    sessionId, kind: "dataset", mediaType: "text/plain", logicalName: `seq-${published++}.fa`, content: ref,
  });
  return { versionId: version.version.id };
}

function channelOf(
  channels: Array<{ channel: string; called?: boolean; callCount?: number; status: string }>,
  name: "sequence" | "structure",
) {
  return channels.find((item) => item.channel === name);
}

test("preview counts dispatch entries and keeps a zero duration", async () => {
  const context = await fixture();
  const originalNow = Date.now;
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, ">seq\nACDE");
    const calls = { sequence: 0, structure: 0, closedThrow: 0, timeout: 0 };
    Date.now = () => 1_700_000_000_000;

    const closed = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: evidence.versionId }, channels: ["sequence", "structure"],
    });
    assert.equal(closed.elapsedMs, 0);
    assert.equal(channelOf(closed.channels, "sequence")?.callCount, 0);
    assert.equal(channelOf(closed.channels, "sequence")?.called, false);
    assert.equal(channelOf(closed.channels, "structure")?.callCount, 0);
    assert.equal(channelOf(closed.channels, "structure")?.called, false);

    const empty: HistoryChannelAdapter = {
      async search() {
        calls.sequence += 1;
        return [];
      },
    };
    const emptyHistory = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: evidence.versionId }, channels: ["sequence"],
    }, { adapters: { sequence: empty }, generation: 1 });
    assert.equal(calls.sequence, 1);
    assert.equal(emptyHistory.elapsedMs, 0);
    assert.equal(emptyHistory.channels[0]?.callCount, 1);
    assert.equal(emptyHistory.channels[0]?.called, true);
    assert.equal(emptyHistory.channels[0]?.status, "empty");
    assert.equal(emptyHistory.hits.length, 0);

    const closedThrow: HistoryChannelAdapter = {
      async search() {
        calls.closedThrow += 1;
        throw new Error("channel closed");
      },
    };
    const thrown = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: evidence.versionId }, channels: ["structure"],
    }, { adapters: { structure: closedThrow }, generation: 1 });
    assert.equal(calls.closedThrow, 1);
    assert.equal(thrown.channels[0]?.callCount, 1);
    assert.equal(thrown.channels[0]?.called, true);
    assert.equal(thrown.channels[0]?.status, "unavailable");

    let blockedCalls = 0;
    const blocked: HistoryChannelAdapter = {
      async search() {
        blockedCalls += 1;
        return [];
      },
    };
    await assert.rejects(
      () => queryResearchHistory(store, cas, session.id, {
        object: { versionId: "missing-version" }, channels: ["sequence"],
      }, { adapters: { sequence: blocked }, generation: 1 }),
      (error: unknown) => error instanceof SessionStoreHttpError && error.statusCode === 404,
    );
    assert.equal(blockedCalls, 0);
  } finally {
    Date.now = originalNow;
    await rm(context.root, { force: true, recursive: true });
  }
});

test("preview timeout after dispatch still counts once", async () => {
  const context = await fixture();
  try {
    const { store, cas, project } = context;
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const evidence = await publish(context, session.id, ">seq\nACDE");
    let timeoutCalls = 0;
    const timeout: HistoryChannelAdapter = {
      async search() {
        timeoutCalls += 1;
        return await new Promise(() => undefined);
      },
    };
    const timedOut = await queryResearchHistory(store, cas, session.id, {
      object: { versionId: evidence.versionId }, channels: ["sequence"],
    }, { adapters: { sequence: timeout }, generation: 1 });
    assert.equal(timeoutCalls, 1);
    assert.equal(timedOut.channels[0]?.callCount, 1);
    assert.equal(timedOut.channels[0]?.called, true);
    assert.equal(timedOut.channels[0]?.status, "unavailable");
    assert.equal(timedOut.channels[0]?.reason, "history channel timed out");
    assert.equal(typeof timedOut.elapsedMs, "number");
    assert.equal(timedOut.elapsedMs >= 0, true);
  } finally {
    await rm(context.root, { force: true, recursive: true });
  }
});
