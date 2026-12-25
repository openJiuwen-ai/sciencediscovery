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
 * Continue history lookup reports this query's adapter-entry counts from the
 * local wrap. Unconfigured or pre-dispatch failure stays zero. A throw after
 * dispatch still counts. Synthetic adapters only.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { CasStore } from "@sciencediscovery/cas";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { lookupContinueHistory } from "./continue-history-lookup.js";
import { HistoryMappingStore, type HistoryChannelAdapter } from "./research-history-query.js";
import { SessionStore } from "./store.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

class CountingMappings extends HistoryMappingStore {
  async load(): Promise<void> {}
  generation(): number {
    return 1;
  }
}

test("continue lookup counts this query and keeps pre-dispatch failure at zero", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "continue-lookup-count-"));
  const store = new SessionStore(root); store.setAvailableSkillIds([]); await store.load();
  const cas = new CasStore(root);
  try {
    const project = await store.createProject("lookup-count");
    const session = await store.createSession(project.id, "s", {}, {}, { allowUnconfiguredModel: true });
    const ref = await cas.put(">seq\nACDE");
    const version = await store.createArtifactVersion({
      sessionId: session.id, kind: "dataset", mediaType: "text/plain", logicalName: "seq.fa", content: ref,
    });
    const mappings = new CountingMappings();
    const calls = { sequence: 0, structure: 0 };

    const closed = await lookupContinueHistory({
      store, cas, sessionId: session.id, object: { versionId: version.version.id },
      historyMappings: mappings,
    });
    assert.equal(closed.channels.find((channel) => channel.channel === "sequence")?.callCount, 0);
    assert.equal(closed.channels.find((channel) => channel.channel === "structure")?.callCount, 0);
    assert.equal(closed.channels.find((channel) => channel.channel === "sequence")?.called, false);

    const sequence: HistoryChannelAdapter = {
      async search() {
        calls.sequence += 1;
        return [];
      },
    };
    const structure: HistoryChannelAdapter = {
      async search() {
        calls.structure += 1;
        throw new Error("synthetic structure adapter failed");
      },
    };
    const mixed = await lookupContinueHistory({
      store, cas, sessionId: session.id, object: { versionId: version.version.id },
      historyAdapters: { sequence, structure },
      historyMappings: mappings,
    });
    assert.equal(calls.sequence, 1);
    assert.equal(calls.structure, 1);
    assert.equal(mixed.channels.find((channel) => channel.channel === "sequence")?.callCount, 1);
    assert.equal(mixed.channels.find((channel) => channel.channel === "structure")?.callCount, 1);
    assert.equal(mixed.channels.find((channel) => channel.channel === "sequence")?.called, true);
    assert.equal(mixed.channels.find((channel) => channel.channel === "structure")?.called, true);
    assert.equal(mixed.channels.find((channel) => channel.channel === "structure")?.status, "unavailable");

    let blocked = 0;
    const blockedAdapter: HistoryChannelAdapter = {
      async search() {
        blocked += 1;
        return [];
      },
    };
    const missing = await lookupContinueHistory({
      store, cas, sessionId: session.id, object: { versionId: "missing-version" },
      historyAdapters: { sequence: blockedAdapter, structure: blockedAdapter },
      historyMappings: mappings,
    });
    assert.equal(blocked, 0);
    assert.equal(missing.channels.find((channel) => channel.channel === "sequence")?.callCount, 0);
    assert.equal(missing.channels.find((channel) => channel.channel === "structure")?.callCount, 0);
    assert.equal(missing.called, true);

    assert.equal(missing.source, "none");

    const nativeReady: HistoryChannelAdapter = {
      native: true,
      nativeReady: true,
      nativeSearched: true,
      async search() { return []; },
    };
    const native = await lookupContinueHistory({
      store, cas, sessionId: session.id, object: { versionId: version.version.id },
      historyAdapters: { sequence: nativeReady, structure: nativeReady },
      historyMappings: mappings,
    });
    assert.equal(native.source, "native-adapter");
    assert.equal(native.nativeVerified, true);

    const nativeRegistered: HistoryChannelAdapter = {
      native: true,
      nativeReady: false,
      async search() { return []; },
    };
    const registered = await lookupContinueHistory({
      store, cas, sessionId: session.id, object: { versionId: version.version.id },
      historyAdapters: { sequence: nativeRegistered, structure: nativeRegistered },
      historyMappings: mappings,
    });
    assert.equal(registered.source, "native-adapter");
    assert.equal(registered.nativeVerified, false);

    const mixedSource = await lookupContinueHistory({
      store, cas, sessionId: session.id, object: { versionId: version.version.id },
      historyAdapters: {
        sequence: { native: true, nativeSearched: true, async search() { return []; } },
        structure: { async search() { return []; } },
      },
      historyMappings: mappings,
    });
    assert.equal(mixedSource.source, "mixed-adapter");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
