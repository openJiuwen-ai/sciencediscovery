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

/**
 * Remove the @openai/codex vendored native toolchain from a Linux release
 * payload. The Linux payload keeps pnpm deploy's `.pnpm` store layout, so the
 * vendor directory lives under
 * node_modules/.pnpm/@openai+codex@<version>/node_modules/@openai/codex/vendor/
 * rather than the flattened tree application/scripts/assemble-backend.mjs
 * sweeps. Find it by the `codex-package.json` content marker so renamed alias
 * directories cannot hide it, and never remove the JS `@openai/codex-sdk`.
 */

import { existsSync, realpathSync, rmSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { leftoverCodexVendorDirs } from "../../application/scripts/lib/payload-slim.mjs";

export function sweepCodexVendorToolchains(root) {
  const absolute = resolve(root);
  if (!existsSync(absolute)) throw new Error(`Payload root does not exist: ${absolute}`);
  const removed = [];
  for (const vendorDir of leftoverCodexVendorDirs(absolute)) {
    const targets = new Set([vendorDir]);
    try {
      targets.add(realpathSync(vendorDir));
    } catch {
      // The path itself is removed below; a missing link target needs no extra cleanup.
    }
    for (const target of targets) rmSync(target, { recursive: true, force: true });
    removed.push(relative(absolute, vendorDir).replaceAll("\\", "/"));
  }
  const leftovers = leftoverCodexVendorDirs(absolute);
  if (leftovers.length > 0) {
    throw new Error(
      "Codex vendor sweep left toolchains marked by codex-package.json:\n"
      + leftovers.map((dir) => `  ${relative(absolute, dir)}`).join("\n"),
    );
  }
  return removed;
}

function parseArguments(argv) {
  if (argv.length !== 1 || argv[0].startsWith("-")) {
    throw new Error("Usage: node sweep-codex-vendor.mjs <payload root>\n");
  }
  return resolve(argv[0]);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isMainModule()) {
  try {
    const removed = sweepCodexVendorToolchains(parseArguments(process.argv.slice(2)));
    process.stdout.write(
      removed.length > 0
        ? `Swept ${removed.length} codex vendor toolchain(s): ${removed.join(", ")}\n`
        : "Codex vendor sweep: no vendored toolchains found.\n",
    );
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
