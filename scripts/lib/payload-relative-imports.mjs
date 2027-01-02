// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Static relative import/export specifiers in emitted JS. */
const RELATIVE_IMPORT = /(?:\bfrom|\bimport)\s*(?:\(\s*)?["'](\.\.?\/[^"']+)["']/gu;

/**
 * Find relative module specifiers in a packaged JavaScript tree that do not
 * resolve to a file inside the payload. A static import of a file the
 * packager forgot to stage only fails when Node loads the module at runtime,
 * so the build checks the emitted graph before shipping.
 */
export async function unresolvedRelativeImports(directory, root = directory) {
  const missing = [];
  let entries;
  try {
    entries = await readdir(directory, { recursive: true, withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return missing;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !/\.[cm]?js$/u.test(entry.name)) continue;
    const file = join(entry.parentPath ?? directory, entry.name);
    const source = await readFile(file, "utf8");
    for (const match of source.matchAll(RELATIVE_IMPORT)) {
      const specifier = match[1];
      const target = resolve(dirname(file), specifier);
      if (!existsSync(target)) {
        missing.push(`${relative(root, file).replaceAll("\\", "/")} -> ${specifier}`);
      }
    }
  }
  return missing;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [directory, root = directory] = process.argv.slice(2);
  if (!directory) {
    console.error("Usage: node scripts/lib/payload-relative-imports.mjs <directory> [root]");
    process.exit(2);
  }
  const missing = await unresolvedRelativeImports(resolve(directory), resolve(root));
  if (missing.length > 0) {
    console.error(`Unresolved relative imports in payload:\n  ${missing.join("\n  ")}`);
    process.exit(1);
  }
}
