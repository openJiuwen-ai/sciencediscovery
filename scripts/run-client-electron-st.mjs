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

import { runManifest } from "./client-electron-st-runner.mjs";

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const args = process.argv.slice(2);
const index = args.indexOf("--output");
const output = index >= 0 ? args[index + 1] : undefined;
const evidenceIndex = args.indexOf("--evidence");
const evidence = evidenceIndex >= 0 && args[evidenceIndex + 1]
  ? JSON.parse(readFileSync(resolve(args[evidenceIndex + 1]), "utf8"))
  : undefined;
const report = await runManifest({ output, evidence });
console.log(JSON.stringify({ branch: report.branch, planned: report.planned, executed: report.executed, ...report.counts, output: output ?? "reports/st-implementation/client-electron-st-results.json" }, null, 2));
process.exitCode = report.counts.FAIL ? 1 : 0;
