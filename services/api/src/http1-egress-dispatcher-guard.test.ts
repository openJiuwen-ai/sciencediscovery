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
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../../..", import.meta.url));
const sourceRoots = ["packages", "services"].map((name) => join(repositoryRoot, name));

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await sourceFiles(path));
    } else if ((entry.name.endsWith(".ts") || entry.name.endsWith(".mjs")) && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".test.mjs")) {
      files.push(path);
    }
  }
  return files;
}

const DISPATCHER_EXPORTS = ["Agent", "ProxyAgent", "EnvHttpProxyAgent"] as const;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Local names a file can use to construct an undici dispatcher: the literal
 * constructor names, aliases from static imports (`Agent as UndiciAgent`),
 * namespace imports, and the namespace assigned from `await import("undici")`.
 * Deriving aliases keeps an imported `Agent as X` inside the guard instead of
 * slipping past a regex that only knows the literal exports.
 */
function constructorNames(source: string): Set<string> {
  const names = new Set<string>(DISPATCHER_EXPORTS);
  for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']undici["']/g)) {
    for (const raw of (match[1] ?? "").split(",")) {
      const spec = raw.trim().replace(/^type\s+/, "");
      if (!spec) continue;
      const alias = spec.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
      const imported = alias ? alias[1] : spec;
      const local = alias ? alias[2] : spec;
      if ((DISPATCHER_EXPORTS as readonly string[]).includes(imported ?? "")) names.add(local ?? "");
    }
  }
  for (const match of source.matchAll(/import\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*["']undici["']/g)) {
    for (const name of DISPATCHER_EXPORTS) names.add(`${match[1]}.${name}`);
  }
  for (const match of source.matchAll(/([A-Za-z_$][\w$]*)\s*=\s*await\s+import\(\s*["']undici["']\s*\)/g)) {
    for (const name of DISPATCHER_EXPORTS) names.add(`${match[1]}.${name}`);
  }
  names.delete("");
  return names;
}

test("every production undici dispatcher is constructed HTTP/1.1-only", async () => {
  const offenders: string[] = [];
  const matchedNames = new Set<string>();
  let constructors = 0;
  for (const root of sourceRoots) {
    for (const file of await sourceFiles(root)) {
      const source = await readFile(file, "utf8");
      const names = [...constructorNames(source)].map(escapeRegExp);
      const pattern = new RegExp(`new\\s+(${names.join("|")})\\s*\\(([^)]*)\\)`, "g");
      for (const match of source.matchAll(pattern)) {
        constructors += 1;
        matchedNames.add(match[1] ?? "");
        if (!/allowH2\s*:\s*false/.test(match[2] ?? "")) {
          const relative = file.slice(repositoryRoot.length + 1).replaceAll("\\", "/");
          const line = source.slice(0, match.index).split("\n").length;
          offenders.push(`${relative}:${line}: ${match[0]}`);
        }
      }
    }
  }
  assert.ok(constructors >= 8, `expected to find at least 8 dispatcher constructors, found ${constructors}`);
  assert.ok(matchedNames.has("UndiciAgent"), "aliased undici Agent constructor was not scanned");
  assert.deepEqual(offenders, []);
});
