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
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { setLanguage, TEXT } from "../src/text.js";
import { EvolveNodeList } from "../src/views/evolve/EvolveNodeList.js";
import { EvolveTree } from "../src/views/evolve/EvolveTree.js";

test("an empty node list stays inside its own container", async () => {
  setLanguage("zh-CN");
  const list = renderToStaticMarkup(
    <EvolveNodeList candidates={[]} onSelect={() => {}} />,
  );
  assert.match(list, /evolve-node-list-empty/);
  assert.equal(list.includes("evolve-tree-empty"), false);
  assert.match(list, new RegExp(TEXT.evolve.detail.treeEmpty));

  const tree = renderToStaticMarkup(
    <EvolveTree candidates={[]} onSelect={() => {}} />,
  );
  assert.match(tree, /evolve-tree-empty/);
  assert.equal(tree.includes("evolve-node-list-empty"), false);

  const css = await readFile(fileURLToPath(new URL("../src/styles/evolve.css", import.meta.url)), "utf8");
  const listEmpty = css.slice(css.indexOf(".evolve-node-list-empty"), css.indexOf(".evolve-node-list-head"));
  assert.equal(listEmpty.includes("position: absolute"), false);
  assert.equal(listEmpty.includes("inset: 0"), false);
  const treeEmpty = css.slice(css.indexOf(".evolve-tree-empty"), css.indexOf(".evolve-tree-edge"));
  assert.match(treeEmpty, /position:\s*absolute/);
  assert.match(treeEmpty, /inset:\s*0/);
  const nodeList = css.slice(css.indexOf(".evolve-node-list {"), css.indexOf(".evolve-node-list-empty"));
  assert.match(nodeList, /position:\s*relative/);
  assert.match(nodeList, /overflow:\s*hidden/);
});
