// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
//
// Single reader for the official Hyperbot pin used by E2E provision.
// Source of truth remains application/scripts/lib/bundle-hyperbot.mjs.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const text = readFileSync(join(root, "application/scripts/lib/bundle-hyperbot.mjs"), "utf8");
const match = text.match(/HYPERBOT_REVISION\s*=\s*"([a-f0-9]{40})"/);
if (!match) throw new Error("Could not read HYPERBOT_REVISION from bundle-hyperbot.mjs");
process.stdout.write(`${match[1]}\n`);
