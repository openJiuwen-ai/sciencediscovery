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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { createBuiltinMcpSourceRegistry } from "./builtins.js";
import {
  isPtcToolAllowed,
  listPtcAllowedTools,
  PTC_READ_ONLY_ALLOWLIST,
  ptcToolKey,
} from "./ptc-allowlist.js";

test("PTC allowlist admits only reviewed read-only built-in tools and excludes every artifact-plan tool", () => {
  const registry = createBuiltinMcpSourceRegistry();
  const seenKeys = new Set<string>();
  const excludedArtifactPlans: string[] = [];

  for (const adapter of registry.list()) {
    const sourceId = adapter.manifest.id;
    for (const tool of Object.values(adapter.manifest.tools)) {
      const key = ptcToolKey(sourceId, tool.id);
      if (tool.kind === "artifact-plan" || tool.resultType === "artifact-plan") {
        excludedArtifactPlans.push(key);
        assert.equal(tool.readOnly, false, `${key} must be explicitly readOnly: false`);
        assert.equal(PTC_READ_ONLY_ALLOWLIST.has(key), false, `${key} must not be in PTC allowlist`);
        assert.equal(isPtcToolAllowed(sourceId, tool), false, `${key} must be rejected by PTC gate`);
      } else {
        assert.equal(tool.readOnly, true, `${key} should declare explicit readOnly: true`);
        assert.equal(PTC_READ_ONLY_ALLOWLIST.has(key), true, `${key} should be reviewed in PTC allowlist`);
        assert.equal(isPtcToolAllowed(sourceId, tool), true, `${key} should pass PTC gate`);
        seenKeys.add(key);
      }
    }
  }

  // Every allowlist entry must resolve to a registered built-in tool.
  assert.deepEqual([...PTC_READ_ONLY_ALLOWLIST].sort(), [...seenKeys].sort());
  assert.equal(excludedArtifactPlans.length, 8);
});

test("PTC gate fails closed for missing readOnly metadata, custom MCP tools, and non-connector permissions", () => {
  const base = {
    id: "search",
    kind: "search" as const,
    permission: { action: "connector" as const, resourceTemplate: "arxiv:search", summaryTemplate: "Search" },
  };
  assert.equal(isPtcToolAllowed("arxiv", { ...base }), false, "omitted readOnly must fail closed");
  assert.equal(isPtcToolAllowed("arxiv", { ...base, readOnly: false }), false, "readOnly: false must fail closed");
  assert.equal(isPtcToolAllowed("custom-server", { ...base, readOnly: true }), false, "custom MCP source must be rejected");
  assert.equal(
    isPtcToolAllowed("arxiv", {
      ...base,
      kind: "artifact-plan",
      readOnly: true,
    }),
    false,
    "artifact-plan kind must be rejected even if readOnly is set",
  );
  assert.equal(
    isPtcToolAllowed("arxiv", {
      ...base,
      permission: { action: "artifact_download", resourceTemplate: "arxiv:search", summaryTemplate: "Download" },
      readOnly: true,
    }),
    false,
    "non-connector permission action must be rejected",
  );
});

test("listPtcAllowedTools filters by enabled sources and sorts deterministically", () => {
  const registry = createBuiltinMcpSourceRegistry();
  const entries = listPtcAllowedTools(registry, ["pubmed", "uniprot", "custom-unknown"]);
  assert.deepEqual(
    entries.map((entry) => ptcToolKey(entry.sourceId, entry.toolId)),
    ["pubmed:search", "uniprot:lookup", "uniprot:search"],
  );
});
