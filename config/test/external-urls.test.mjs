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

import { createTest } from "../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { externalUrl, externalUrlList, formatExternalUrl } from "../dist/index.js";

test("external URL configuration preserves current defaults", () => {
  assert.equal(externalUrl("package_indexes.pypi_simple"), "https://pypi.org/simple");
  assert.equal(externalUrl("downloads.micromamba_config"), "services/runner/src/micromamba-releases.json");
  assert.equal(externalUrl("downloads.runtimes_config"), "scripts/binary-release/runtimes.json");
  assert.equal(
    formatExternalUrl("data_sources.arxiv.article_template", { identifier: "2101.00001v1" }),
    "https://arxiv.org/abs/2101.00001v1",
  );
  assert.deepEqual(externalUrlList("web.jina_endpoints"), ["https://r.jinaai.cn", "https://r.jina.ai"]);
  assert.equal(externalUrl("web.jina_search_endpoint"), "https://s.jina.ai/");
});

test("the shared config and both preprint/ChEMBL consumers agree on their constants", async () => {
  // One place lists the DOI prefixes the product accepts (`PREPRINT_DOI_PREFIXES`);
  // this file and the Python gateway mirror it. A drift between them is exactly
  // what broke medRxiv's 10.64898/ lookups, so the trio is asserted here.
  const { readFile } = await import("node:fs/promises");
  const { resolve } = await import("node:path");
  const root = resolve(import.meta.dirname, "../..");
  const config = JSON.parse(await readFile(resolve(root, "config/external-urls.json"), "utf8"));
  assert.deepEqual(config.data_sources.preprints.doi_prefixes, ["10.1101/", "10.64898/"]);

  const biomed = await readFile(resolve(root, "packages/mcp-sources/src/public-biomed.ts"), "utf8");
  assert.match(biomed, /PREPRINT_DOI_PREFIXES = \["10\.1101\/", "10\.64898\/"\]/);
  assert.ok(!/\^10\\\.1101\/\.\+\$/.test(biomed), "no prefix-locked pattern remains");

  const gateway = await readFile(
    resolve(root, "services/gateway/src/sciencediscovery_gateway/public_biomed_mcp.py"), "utf8");
  assert.match(gateway, /r"10\\\.\(\?:1101\|64898\)\/\.\+"/, "the gateway accepts the same prefixes");
  assert.match(gateway, /molecule_api/, "the gateway reads the shared ChEMBL collection URL");
  assert.ok(config.data_sources.chembl.molecule_api.endsWith("/chembl/api/data/molecule.json"));
});

test("external URL configuration fails clearly for missing keys and template arguments", () => {
  assert.throws(() => externalUrl("data_sources.missing"), /missing required key/u);
  assert.throws(
    () => formatExternalUrl("data_sources.arxiv.article_template", {}),
    /requires parameter: identifier/u,
  );
});
