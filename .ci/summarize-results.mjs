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
 * Print the local CI accounting as the Markdown table a pull request body can
 * paste.
 *
 * The table is the same one the CI gate (`tagged-summary.mjs`) renders: both
 * read the frozen plan's `<layer>/tagged/summary.json` through
 * `summary-report.mjs`, so the local report and the gate cannot disagree. The
 * default results directory matches the flow CONTRIBUTING documents, where the
 * hermetic layers export `CI_RESULTS_DIR=.tmp/ci-results`.
 */

import { appendFile } from "node:fs/promises";

import { collectPlanSummaries, renderSummaryMarkdown, resolveResultsRoot } from "./summary-report.mjs";

const configuredRoot = process.env.CI_RESULTS_DIR?.trim() || ".tmp/ci-results";
const resultsRoot = resolveResultsRoot(configuredRoot);
const { rows, problems, affectedSelection } = await collectPlanSummaries(resultsRoot);

if (rows.length === 0) {
  process.stderr.write(
    `No CI layer results found under ${resultsRoot}.\n` +
    `Run the layer commands with CI_RESULTS_DIR=${configuredRoot}, then rerun pnpm ci:summary.\n`,
  );
}

const report = renderSummaryMarkdown(rows, problems, affectedSelection);
process.stdout.write(report);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, report);
process.exitCode = problems.length > 0 ? 1 : 0;
