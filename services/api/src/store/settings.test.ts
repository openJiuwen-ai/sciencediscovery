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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import { DEFAULT_IDEA_TREE_SETTINGS, DEFAULT_WEB_SETTINGS, DEFAULT_SYSTEM_QUOTA_SETTINGS, IDEA_TREE_PROMPT_MAX_LENGTH } from "@sciencediscovery/schema";

import { assertQuotaCpuLimitWithinCapacity, normalizeIdeaTreeOverride, normalizeIdeaTreeSettings, resolveIdeaTreeSettings, normalizeWebSettings, normalizeQuotaSettings, parseCpuCoreIdList, resolveQuotaSettings } from "./settings.js";

test("Runner CPU affinity quota validates count, list, mutex and catalog fallback", () => {
  for (const value of [-1, 1.5, "2", null]) {
    assert.throws(() => normalizeQuotaSettings({ ...DEFAULT_SYSTEM_QUOTA_SETTINGS, runnerMaxCpuCores: value }), /runnerMaxCpuCores/);
  }
  for (const value of [-1, 1.5, "1", [0, -1], [0, 1.5]]) {
    assert.throws(() => normalizeQuotaSettings({ ...DEFAULT_SYSTEM_QUOTA_SETTINGS, runnerCpuCoreIds: value }), /runnerCpuCoreIds/);
  }
  assert.throws(() => normalizeQuotaSettings({
    ...DEFAULT_SYSTEM_QUOTA_SETTINGS, runnerMaxCpuCores: 2, runnerCpuCoreIds: [0],
  }), /cannot both be set/);
  const count = normalizeQuotaSettings({ ...DEFAULT_SYSTEM_QUOTA_SETTINGS, runnerMaxCpuCores: 2, runnerCpuCoreIds: [] });
  assert.equal(count.runnerMaxCpuCores, 2);
  assert.deepEqual(count.runnerCpuCoreIds, []);
  const list = normalizeQuotaSettings({ ...DEFAULT_SYSTEM_QUOTA_SETTINGS, runnerMaxCpuCores: 0, runnerCpuCoreIds: [4, 2, 4] });
  assert.equal(list.runnerMaxCpuCores, 0);
  assert.deepEqual(list.runnerCpuCoreIds, [2, 4]);
  const legacy = resolveQuotaSettings({ ...DEFAULT_SYSTEM_QUOTA_SETTINGS, runnerMaxCpuCores: undefined, runnerCpuCoreIds: undefined }, {
    ...DEFAULT_SYSTEM_QUOTA_SETTINGS, runnerMaxCpuCores: 3, runnerCpuCoreIds: [],
  });
  assert.equal(legacy.runnerMaxCpuCores, 3);
  assert.deepEqual(legacy.runnerCpuCoreIds, []);
  assert.deepEqual(parseCpuCoreIdList("0-1,4"), [0, 1, 4]);
});

test("Runner CPU affinity capacity validation reports upper bound and allowed core IDs", () => {
  const capacity = { availableCpuCores: 4, allowedCpuIds: [0, 1, 4, 5] };
  assert.doesNotThrow(() => assertQuotaCpuLimitWithinCapacity({ ...DEFAULT_SYSTEM_QUOTA_SETTINGS, runnerMaxCpuCores: 4 }, capacity));
  assert.doesNotThrow(() => assertQuotaCpuLimitWithinCapacity({ ...DEFAULT_SYSTEM_QUOTA_SETTINGS, runnerCpuCoreIds: [4, 5] }, capacity));
  assert.throws(() => assertQuotaCpuLimitWithinCapacity({ ...DEFAULT_SYSTEM_QUOTA_SETTINGS, runnerMaxCpuCores: 5 }, capacity),
    /cannot exceed the Runner's 4 available cores/);
  assert.throws(() => assertQuotaCpuLimitWithinCapacity({ ...DEFAULT_SYSTEM_QUOTA_SETTINGS, runnerCpuCoreIds: [2] }, capacity),
    /CPU core 2 is not available on this Runner \(allowed: 0-1,4-5\)/);
  assert.throws(() => assertQuotaCpuLimitWithinCapacity({ ...DEFAULT_SYSTEM_QUOTA_SETTINGS, runnerCpuCoreIds: [0, 1, 4, 5] },
    { availableCpuCores: 2, allowedCpuIds: [0, 1, 4, 5] }), /selects 4 cores but only 2 are available/);
  assert.throws(() => assertQuotaCpuLimitWithinCapacity({ ...DEFAULT_SYSTEM_QUOTA_SETTINGS, runnerMaxCpuCores: 1 }, {}),
    /did not report available CPU cores/);
  assert.doesNotThrow(() => assertQuotaCpuLimitWithinCapacity({ ...DEFAULT_SYSTEM_QUOTA_SETTINGS }, {}));
});

test("subagent concurrency quota validates input and survives catalog normalization", () => {
  for (const value of [0, -1, 11, 1.5, "2", null]) {
    assert.throws(() => normalizeQuotaSettings({ ...DEFAULT_SYSTEM_QUOTA_SETTINGS, maxConcurrentSubagents: value }), /maxConcurrentSubagents/);
  }
  for (const limit of [1, 2, 10]) {
    const saved = normalizeQuotaSettings({ ...DEFAULT_SYSTEM_QUOTA_SETTINGS, maxConcurrentSubagents: limit });
    assert.equal(resolveQuotaSettings(JSON.parse(JSON.stringify(saved)), DEFAULT_SYSTEM_QUOTA_SETTINGS).maxConcurrentSubagents, limit);
  }
  assert.equal(resolveQuotaSettings({}, DEFAULT_SYSTEM_QUOTA_SETTINGS).maxConcurrentSubagents, undefined);
});

const base = {
  fetchCacheTtlSeconds: 86_400,
  fetchProvider: "jina",
  proxyPolicy: "inherit",
  searchCacheTtlSeconds: 3_600,
};

test("a stored paid route migrates to that paid provider alone, free tier off", () => {
  // The old route paid Tavily and had no free fallback, so migrating it must
  // not switch on engines the operator had no way of reaching before.
  const migrated = normalizeWebSettings({
    ...base,
    ddgsBackend: "bing",
    searchFallbackProvider: null,
    searchProvider: "tavily",
  });

  assert.deepEqual(migrated.paidSearchProviders, ["tavily"]);
  assert.deepEqual(migrated.freeSearchEngines, { bing: false, "brave-html": false, duckduckgo: false, keenable: false });
});

test("a stored free route migrates to the free tier without enabling paid providers", () => {
  const migrated = normalizeWebSettings({ ...base, ddgsBackend: "bing", searchProvider: "ddgs" });

  assert.deepEqual(migrated.paidSearchProviders, []);
  assert.deepEqual(migrated.freeSearchEngines, DEFAULT_WEB_SETTINGS.freeSearchEngines);
});

test("a paid route with a free fallback keeps both tiers", () => {
  const migrated = normalizeWebSettings({
    ...base,
    ddgsBackend: "auto",
    searchFallbackProvider: "ddgs",
    searchProvider: "exa",
  });

  assert.deepEqual(migrated.paidSearchProviders, ["exa"]);
  assert.deepEqual(migrated.freeSearchEngines, DEFAULT_WEB_SETTINGS.freeSearchEngines);
});

test("paid providers are stored in the fixed attempt order regardless of input order", () => {
  const normalized = normalizeWebSettings({
    ...base,
    freeSearchEngines: { bing: true, "brave-html": true, duckduckgo: true },
    paidSearchProviders: ["brave", "tavily"],
  });

  assert.deepEqual(normalized.paidSearchProviders, ["tavily", "brave"]);
});

test("unknown engines and non-boolean switches are rejected rather than coerced", () => {
  assert.throws(
    () => normalizeWebSettings({ ...base, freeSearchEngines: { google: true } }),
    /Unknown free search engine: google/,
  );
  assert.throws(
    () => normalizeWebSettings({ ...base, freeSearchEngines: { bing: "yes" } }),
    /freeSearchEngines.bing must be a boolean/,
  );
  assert.throws(
    () => normalizeWebSettings({ ...base, paidSearchProviders: ["ddgs"] }),
    /paidSearchProviders must list supported paid search providers/,
  );
  assert.throws(() => normalizeWebSettings({ ...base, searchEngine: "bing" }), /Unknown web setting/);
});

test("an unknown free search engine is tagged as client input so the route answers 400", () => {
  assert.throws(
    () => normalizeWebSettings({ ...base, freeSearchEngines: { google: true } }),
    (error: unknown) => (error as { code?: string }).code === "INVALID_WEB_SETTINGS",
    "the status follows the code, not the wording of a message a later edit could reword",
  );
  assert.throws(
    () => normalizeWebSettings({ ...base, freeSearchEngines: { google: true } }),
    /Unknown free search engine: google/,
    "the message the client already shows is unchanged",
  );
});



test("the Idea Tree override accepts only the five exposed fields, within their ranges", () => {
  assert.deepEqual(
    normalizeIdeaTreeOverride({ maxDepth: 3, maxNodes: 20, scoreDirection: "minimize" }, true),
    { maxDepth: 3, maxNodes: 20, scoreDirection: "minimize" },
  );
  // Out of range or unknown fields are rejected in strict mode, so a typo cannot
  // silently leave the global value in place.
  for (const bad of [{ maxDepth: 0 }, { maxDepth: 21 }, { maxNodes: 1 }, { maxNodes: 10_001 }, { maxTokensPerCall: 4096 }, { templateId: "nope" }]) {
    assert.throws(() => normalizeIdeaTreeOverride(bad as never, true), /ideaTreeOverride/);
  }
  // A permissive read drops what it cannot use instead of failing the load.
  assert.equal(normalizeIdeaTreeOverride({ maxDepth: 0, maxTokensPerCall: 1 }, false), undefined);
  assert.equal(normalizeIdeaTreeOverride(undefined, true), undefined);
});
test("Idea Tree settings reject template-owned fields and discard their legacy catalog values", () => {
  const updated = normalizeIdeaTreeSettings({templateId: "water-treatment-materials/v1", explorationIntensity: "deep", maxTokens: 120000}, DEFAULT_IDEA_TREE_SETTINGS);
  const restored = resolveIdeaTreeSettings(JSON.parse(JSON.stringify(updated)));
  assert.equal(restored.maxTokens, 120000);
  assert.equal(restored.templateId, "water-treatment-materials/v1");
  assert.equal(restored.explorationIntensity, "deep");
  assert.equal(normalizeIdeaTreeSettings({maxTokens: null}, restored).maxTokens, null);
  for (const input of [{maxRounds: 6}, {candidatesPerRound: 2}, {maxSearchRounds: 10}, {assessorActivity: {weight: 1}}]) {
    assert.throws(() => normalizeIdeaTreeSettings(input as never, restored), /configured by the selected template/);
  }
  const legacy = resolveIdeaTreeSettings({maxRounds: 6, candidatesPerRound: 2, maxSearchRounds: 10, assessorActivity: {weight: 1}});
  assert.equal("maxRounds" in legacy, false);
  assert.equal("assessorActivity" in legacy, false);
  for (const input of [{maxTokens: -1}]) {
    assert.throws(() => normalizeIdeaTreeSettings(input, restored));
  }
});


test("a stored Idea Tree row that still carries the removed per-call cap loads without it", () => {
  // #1281 removed maxTokensPerCall. An upgraded deployment still has it in its
  // catalog row: reading must not throw, and the value must not come back.
  assert.equal("maxTokensPerCall" in DEFAULT_IDEA_TREE_SETTINGS, false);
  const stored = { ...DEFAULT_IDEA_TREE_SETTINGS, maxTokensPerCall: 8192, templateId: "water-treatment-materials/v1" as const };
  const resolved = resolveIdeaTreeSettings(stored);
  assert.equal("maxTokensPerCall" in resolved, false);
  assert.equal(resolved.templateId, "water-treatment-materials/v1");
  // A stale client sending it is ignored the same way, whatever the value.
  for (const stale of [255, 8192, 32769]) {
    const updated = normalizeIdeaTreeSettings({ maxTokensPerCall: stale, maxDepth: 6 } as never, DEFAULT_IDEA_TREE_SETTINGS);
    assert.equal("maxTokensPerCall" in updated, false);
    assert.equal(updated.maxDepth, 6);
  }
});

test("Idea Tree has no per-stage thinking effort: the retired field is ignored, not stored", () => {
  // A stale client may still send the retired map; the save must still work and
  // must not bring the overrides back, because every stage now follows the model.
  const updated = normalizeIdeaTreeSettings({ maxDepth: 3, roleThinkingEfforts: { assess: "high" } } as never, DEFAULT_IDEA_TREE_SETTINGS);
  assert.equal("roleThinkingEfforts" in updated, false);
  assert.equal(updated.maxDepth, 3);
  // A catalog row written before the removal drops the map when it loads.
  const restored = resolveIdeaTreeSettings({ ...DEFAULT_IDEA_TREE_SETTINGS, roleThinkingEfforts: { design: "max" } });
  assert.deepEqual(restored, DEFAULT_IDEA_TREE_SETTINGS);
});

test("Idea Tree prompts accept the shared limit and reject one character more", () => {
  const limit = "x".repeat(IDEA_TREE_PROMPT_MAX_LENGTH);
  const over = `${limit}x`;
  for (const field of ["designSystemPrompt", "aggregatorSystemPrompt", "propagateInsightSystemPrompt"] as const) {
    const accepted = normalizeIdeaTreeSettings({ [field]: limit } as never, DEFAULT_IDEA_TREE_SETTINGS);
    assert.equal(accepted[field], limit, `${field} accepts exactly ${IDEA_TREE_PROMPT_MAX_LENGTH} characters`);
    assert.throws(
      () => normalizeIdeaTreeSettings({ [field]: over } as never, DEFAULT_IDEA_TREE_SETTINGS),
      (error: unknown) => {
        assert.equal((error as Error).message, `${field} must be at most ${IDEA_TREE_PROMPT_MAX_LENGTH} characters`);
        assert.equal((error as { code?: string }).code, "INVALID_IDEA_TREE_SETTINGS");
        return true;
      },
      `${field} rejects ${IDEA_TREE_PROMPT_MAX_LENGTH + 1} characters`,
    );
  }
  // Counted before trimming, matching the UI's character counter: surrounding
  // whitespace must not let an over-limit prompt slip through a write.
  assert.throws(() => normalizeIdeaTreeSettings({ designSystemPrompt: ` ${limit} ` }, DEFAULT_IDEA_TREE_SETTINGS), /at most 1000/u);
});

test("a stored Idea Tree prompt over the limit stays readable and survives unrelated writes", () => {
  // The cap applies to new writes only. A deployment upgraded with an older,
  // over-limit prompt keeps running it until its owner edits that prompt.
  const legacy = "x".repeat(IDEA_TREE_PROMPT_MAX_LENGTH + 1);
  const stored = { ...DEFAULT_IDEA_TREE_SETTINGS, designSystemPrompt: legacy, maxDepth: 4 };
  const resolved = resolveIdeaTreeSettings(stored);
  assert.equal(resolved.designSystemPrompt, legacy, "reading does not truncate or drop the legacy prompt");
  const updated = normalizeIdeaTreeSettings({ maxDepth: 7 }, resolved);
  assert.equal(updated.designSystemPrompt, legacy, "saving an unrelated field keeps the legacy prompt");
  assert.equal(updated.maxDepth, 7);
});
