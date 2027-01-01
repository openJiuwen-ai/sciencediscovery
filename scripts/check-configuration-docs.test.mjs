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

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { createTest } from "../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"],
});

import {
  checkConfigurationDocs,
  configurationDocFailures,
  evaluateConfigurationDocs,
  extractSourceVariables,
  extractTableVariables,
} from "./check-configuration-docs.mjs";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

function table(...variables) {
  return ["| Variable | Default | Purpose |", "|---|---|---|", ...variables.map((name) => `| \`${name}\` | \`x\` | purpose |`)].join("\n");
}

test("configuration documentation check accepts documented variables and explicit exemptions", () => {
  const envExampleSource = "DOCUMENTED_ENV=1\nEXEMPT_ENV=2\n";
  const configSource = "const value = env.DOCUMENTED_CONFIG;\n";
  const docs = table("DOCUMENTED_ENV", "DOCUMENTED_CONFIG");
  const result = evaluateConfigurationDocs({
    envExampleSource,
    configSource,
    englishDoc: docs,
    chineseDoc: docs,
    exemptions: { EXEMPT_ENV: "internal build-only input" },
  });
  assert.deepEqual(result.englishMissing, []);
  assert.deepEqual(result.chineseMissing, []);
  assert.deepEqual(result.englishOnly, []);
  assert.deepEqual(result.chineseOnly, []);
  assert.deepEqual(result.missingExemptionReasons, []);
  assert.deepEqual(result.staleExemptions, []);
  assert.deepEqual(configurationDocFailures(result), []);
});

test("configuration documentation check detects the original omission from both language tables", () => {
  const envExampleSource = "SCIENCE_AGENT_LEGACY_PORT=4410\n";
  const configSource = 'parseTimeoutMilliseconds("SCIENCE_AGENT_PUBLIC_PORT", 1000);\n';
  const docs = table("SCIENCE_AGENT_HOST");
  const result = evaluateConfigurationDocs({
    envExampleSource,
    configSource,
    englishDoc: `${docs}\nProse mentioning \`SCIENCE_AGENT_LEGACY_PORT\` only.\n`,
    chineseDoc: docs,
    exemptions: {},
  });
  assert.deepEqual(result.englishMissing, ["SCIENCE_AGENT_LEGACY_PORT", "SCIENCE_AGENT_PUBLIC_PORT"]);
  assert.deepEqual(result.chineseMissing, ["SCIENCE_AGENT_LEGACY_PORT", "SCIENCE_AGENT_PUBLIC_PORT"]);
  assert.equal(configurationDocFailures(result).length, 4);
});

test("configuration documentation check detects en/zh table drift", () => {
  const envExampleSource = "ONLY_EN_VAR=1\nONLY_ZH_VAR=2\n";
  const result = evaluateConfigurationDocs({
    envExampleSource,
    configSource: "",
    englishDoc: table("ONLY_EN_VAR"),
    chineseDoc: table("ONLY_ZH_VAR"),
    exemptions: {},
  });
  assert.deepEqual(result.englishMissing, ["ONLY_ZH_VAR"]);
  assert.deepEqual(result.chineseMissing, ["ONLY_EN_VAR"]);
  assert.deepEqual(result.englishOnly, ["ONLY_EN_VAR"]);
  assert.deepEqual(result.chineseOnly, ["ONLY_ZH_VAR"]);
});

test("configuration documentation check requires exemption reasons and rejects stale exemptions", () => {
  const result = evaluateConfigurationDocs({
    envExampleSource: "REAL_VAR=1\n",
    configSource: "",
    englishDoc: table("REAL_VAR"),
    chineseDoc: table("REAL_VAR"),
    exemptions: { REAL_VAR: "   ", STALE_VAR: "reason" },
  });
  assert.deepEqual(result.missingExemptionReasons, ["REAL_VAR"]);
  assert.deepEqual(result.staleExemptions, ["STALE_VAR"]);
  assert.equal(configurationDocFailures(result).length, 2);
});

test("source and table extraction read only variable names, not incidental mentions", () => {
  assert.deepEqual(
    extractSourceVariables("# COMMENTED_VAR=1\nLIVE_VAR=2\n", 'env.DIRECT_VAR;\nparseByteLimit("PARSED_VAR", 1);\n'),
    ["COMMENTED_VAR", "DIRECT_VAR", "LIVE_VAR", "PARSED_VAR"],
  );
  assert.deepEqual(
    [...extractTableVariables(table("TABLE_VAR").replace("purpose", "mentions `PROSE_VAR`"))],
    ["TABLE_VAR"],
  );
});

test("repository configuration docs cover .env.example and config.ts in both languages", async () => {
  const result = await checkConfigurationDocs(repositoryRoot);
  assert.deepEqual(configurationDocFailures(result), []);
});
