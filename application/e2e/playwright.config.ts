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

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");

export default defineConfig({
  testDir: here,
  testMatch: "*.spec.ts",
  testIgnore: ["research-package-path/**", "idea-tree-state/**", "research-package-race/**", "research-package-auth/**", "research-package-data/**"],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 300_000,
  expect: { timeout: 20_000 },
  outputDir: resolve(repoRoot, ".e2e/electron-packaged-results"),
  reporter: [
    ["list"],
    [
      "json",
      {
        outputFile:
          process.env.CI_RESULT_FILE ||
          resolve(repoRoot, ".e2e/electron-packaged-results/playwright-results.json"),
      },
    ],
  ],
});
