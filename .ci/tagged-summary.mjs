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
 * Report what a job's slices of the shared plan actually executed.
 *
 * The gather/render step lives in `summary-report.mjs` so `pnpm ci:summary`
 * prints exactly this table instead of maintaining a second reader.
 */

import { appendFile } from "node:fs/promises";

import { collectPlanSummaries, renderSummaryMarkdown, resolveResultsRoot } from "./summary-report.mjs";

const resultsRoot = resolveResultsRoot(process.env.CI_RESULTS_DIR ?? ".ci-results");
const { rows, problems, affectedSelection } = await collectPlanSummaries(resultsRoot);
const report = renderSummaryMarkdown(rows, problems, affectedSelection);

process.stdout.write(report);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, report);
process.exitCode = problems.length > 0 ? 1 : 0;
