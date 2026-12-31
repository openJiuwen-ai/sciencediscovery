#!/usr/bin/env node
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

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ENV_EXAMPLE_PATH = ".env.example";
const CONFIG_SOURCE_PATH = "services/api/src/bootstrap/config.ts";
const ENGLISH_DOC_PATH = "docs/en/reference/configuration.md";
const CHINESE_DOC_PATH = "docs/zh/reference/configuration.md";

/**
 * Source variables that intentionally do not get a row in the configuration
 * reference tables. Each entry needs a concrete reason; the checker also fails
 * when an exemption goes stale (no longer appears in either source) so the
 * table cannot silently drift behind removed variables.
 */
export const CONFIGURATION_DOC_EXEMPTIONS = Object.freeze({
  SD_BUILD_APP_VERSION:
    "Build identity injected by the desktop shell / packaged launcher from the build manifest; not user configuration.",
  SD_BUILD_COMMIT:
    "Build identity injected by the desktop shell / packaged launcher from the build manifest; not user configuration.",
  SD_BUILD_AT:
    "Build identity injected by the desktop shell / packaged launcher from the build manifest; not user configuration.",
  SD_SD_SERVICES_FREEZE:
    "Internal packaging/verification switch for the frozen sd-services rail; not a supported user setting.",
  SCIENCE_AGENT_SD_SERVICES_EXE:
    "Internal packaged-launcher override for the frozen sd-services executable; existence-checked and not a supported user setting.",
  SCIENCE_AGENT_EVOLVE_CONTROL_URL:
    "Launcher-owned loopback control channel for the bundled Evolve sidecar; operators configure SCIENCE_AGENT_EVOLVE_URL instead.",
  SCIENCE_AGENT_EVOLVE_CONTROL_TOKEN:
    "Launcher-generated credential for the bundled Evolve control channel; never user configuration.",
  SCIENCE_AGENT_LLM_BASE_URL:
    "Used only by real-model smoke tests and CI harnesses; the application takes model profiles from the Model registry.",
  SCIENCE_AGENT_LLM_MODEL:
    "Used only by real-model smoke tests and CI harnesses; the application takes model profiles from the Model registry.",
  SCIENCE_AGENT_LLM_API_TOKEN:
    "Used only by real-model smoke tests and CI harnesses; the application takes model profiles from the Model registry.",
});

const ENV_ASSIGNMENT = /^#?\s*([A-Z][A-Z0-9_]+)=/gm;
const ENV_ACCESS = /\benv\.([A-Z][A-Z0-9_]+)/g;
const PARSE_ENV_ARGUMENT = /\bparse[A-Za-z0-9_]*\(\s*"([A-Z][A-Z0-9_]+)"/g;
const TABLE_VARIABLE = /`([A-Z][A-Z0-9_]+)`/g;

/** All configuration variables named by .env.example and the API bootstrap config. */
export function extractSourceVariables(envExampleSource, configSource) {
  const variables = new Set();
  for (const match of envExampleSource.matchAll(ENV_ASSIGNMENT)) variables.add(match[1]);
  for (const match of configSource.matchAll(ENV_ACCESS)) variables.add(match[1]);
  for (const match of configSource.matchAll(PARSE_ENV_ARGUMENT)) variables.add(match[1]);
  return [...variables].sort();
}

/** Variable names documented in the first column of Markdown tables. Prose mentions do not count as a reference row. */
export function extractTableVariables(markdown) {
  const variables = new Set();
  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    const firstCell = trimmed.split("|")[1] ?? "";
    for (const match of firstCell.matchAll(TABLE_VARIABLE)) variables.add(match[1]);
  }
  return variables;
}

function difference(left, right) {
  return [...left].filter((value) => !right.has(value)).sort();
}

/** Compare source variables against both language tables and the exemption table. */
export function evaluateConfigurationDocs({
  envExampleSource,
  configSource,
  englishDoc,
  chineseDoc,
  exemptions = CONFIGURATION_DOC_EXEMPTIONS,
}) {
  const sourceVariables = extractSourceVariables(envExampleSource, configSource);
  const sourceSet = new Set(sourceVariables);
  const englishVariables = extractTableVariables(englishDoc);
  const chineseVariables = extractTableVariables(chineseDoc);
  const exemptionNames = new Set(Object.keys(exemptions));
  const missingExemptionReasons = [...exemptionNames]
    .filter((name) => typeof exemptions[name] !== "string" || exemptions[name].trim().length === 0)
    .sort();
  const staleExemptions = [...exemptionNames].filter((name) => !sourceSet.has(name)).sort();
  const englishMissing = sourceVariables.filter((name) => !exemptionNames.has(name) && !englishVariables.has(name));
  const chineseMissing = sourceVariables.filter((name) => !exemptionNames.has(name) && !chineseVariables.has(name));
  const englishOnly = difference(englishVariables, chineseVariables);
  const chineseOnly = difference(chineseVariables, englishVariables);
  return {
    sourceCount: sourceVariables.length,
    exemptionCount: exemptionNames.size,
    englishMissing,
    chineseMissing,
    englishOnly,
    chineseOnly,
    missingExemptionReasons,
    staleExemptions,
  };
}

export function configurationDocFailures(result) {
  const failures = [];
  for (const name of result.englishMissing) failures.push(`${ENGLISH_DOC_PATH}: missing variable ${name}`);
  for (const name of result.chineseMissing) failures.push(`${CHINESE_DOC_PATH}: missing variable ${name}`);
  for (const name of result.englishOnly) failures.push(`${CHINESE_DOC_PATH}: variable ${name} is in the English table but missing from the Chinese table`);
  for (const name of result.chineseOnly) failures.push(`${ENGLISH_DOC_PATH}: variable ${name} is in the Chinese table but missing from the English table`);
  for (const name of result.missingExemptionReasons) failures.push(`exemption ${name} must explain why the variable is not user configuration`);
  for (const name of result.staleExemptions) failures.push(`stale exemption ${name}: no longer present in .env.example or config.ts`);
  return failures;
}

export async function checkConfigurationDocs(repositoryRoot) {
  const [envExampleSource, configSource, englishDoc, chineseDoc] = await Promise.all([
    readFile(resolve(repositoryRoot, ENV_EXAMPLE_PATH), "utf8"),
    readFile(resolve(repositoryRoot, CONFIG_SOURCE_PATH), "utf8"),
    readFile(resolve(repositoryRoot, ENGLISH_DOC_PATH), "utf8"),
    readFile(resolve(repositoryRoot, CHINESE_DOC_PATH), "utf8"),
  ]);
  return evaluateConfigurationDocs({ envExampleSource, configSource, englishDoc, chineseDoc });
}

async function main() {
  const result = await checkConfigurationDocs(process.cwd());
  const failures = configurationDocFailures(result);
  if (failures.length > 0) {
    for (const failure of failures) console.error(failure);
    process.exitCode = 1;
    return;
  }
  console.log(
    `Configuration documentation passed (${result.sourceCount} source variables, `
    + `${result.exemptionCount} exempt, ${result.sourceCount - result.exemptionCount} documented in both languages).`,
  );
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
