#!/usr/bin/env node
// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

/**
 * Embed the Hyperbot headless runtime into a Linux binary-release payload.
 * Must run on the target architecture (same constraint as the desktop bundler).
 */
import { access, chmod, mkdir, copyFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bundleDesktopHyperbot, linuxHyperbotPlatform } from "../../application/scripts/lib/bundle-hyperbot.mjs";
import { collectWorkerPycStats, formatWorkerPycStats, workerPycVerdict } from "../../application/scripts/lib/hyperbot-pyc.mjs";

function option(name) {
  const index = process.argv.indexOf(name);
  if (index < 0 || index + 1 >= process.argv.length) {
    throw new Error(`${name} is required`);
  }
  return process.argv[index + 1];
}

const architecture = option("--arch");
const destination = resolve(option("--destination"));
const cache = resolve(option("--cache"));
const python = resolve(option("--python"));
const repositoryRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const platform = linuxHyperbotPlatform(architecture);

await access(python);
await mkdir(dirname(destination), { recursive: true });
await bundleDesktopHyperbot({ platform, destination, cache, python, precompileWorker: true });
const workerPyc = collectWorkerPycStats(join(destination, "worker"));
const workerPycVerdictResult = workerPycVerdict(workerPyc);
console.log(`Bundled Worker bytecode: ${formatWorkerPycStats(workerPyc, workerPycVerdictResult)}`);
if (!workerPycVerdictResult.ok) {
  throw new Error(`Bundled Hyperbot Worker bytecode gate failed: ${workerPycVerdictResult.reason}`);
}
await chmod(join(destination, "bin", "node"), 0o755);

// Identity provisioning runs under the bundled Node against the Hyperbot server tree.
const helpers = join(destination, "scripts");
await mkdir(helpers, { recursive: true });
for (const name of ["hyperbot-identity.mjs", "hyperbot-desktop.mjs"]) {
  await copyFile(join(repositoryRoot, "scripts", "lib", name), join(helpers, name));
}

process.stdout.write(`Bundled Hyperbot runtime for ${platform} at ${destination}\n`);
