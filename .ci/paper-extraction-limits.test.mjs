// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/** Actual PDF CLI terminal outcomes. SCIENCE_ST_PAPER_PYTHON selects the prepared
 * paper service interpreter (pdfplumber + test fixture dependency reportlab).
 */
import assert from 'node:assert/strict';
import { prepareResearchPython } from '../test/api/research-python-runtime.mjs';
import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createTest } from '../test/support/tagged/compat.mjs';
const { test, before } = createTest(import.meta.url, { tags: ['category:st', 'tier:l2', 'os:linux', 'arch:amd64', 'arch:arm64', 'model:none', 'sandbox:none', 'status:reviewed'] });
const execute = promisify(execFile);
let python;
before(async () => { python = await prepareResearchPython('paper', process.env.SCIENCE_ST_PAPER_PYTHON, [], []); }, { timeout: 300000 });
for (const [id, purpose] of Object.entries({
  'R2-BPY-001': 'oversize PDF refuses before publishing extraction',
  'R2-BPY-002': '201 real pages refuse without a manifest',
  'R2-BPY-003': '24 previews retain text and provenance for page 25',
  'R2-BPY-004': 'nonempty output is preserved on repeat extraction',
})) {
  test(`${id} ${purpose}`, { timeout: 120_000 }, async () => {
    let result;
    try { result = await execute(python, [fileURLToPath(new URL('../test/api/paper-extraction-limits-journey.py', import.meta.url)), '--case', id], { timeout: 110_000, maxBuffer: 512 * 1024 }); }
    catch (error) { result = error; }
    const report = result.stdout?.trim() ? JSON.parse(result.stdout.trim()) : { id, status: 'BLOCKED', error: result.message, steps: [] };
    if (process.env.SCIENCE_ST_JOURNEY_REPORT) appendFileSync(process.env.SCIENCE_ST_JOURNEY_REPORT, JSON.stringify(report) + '\n');
    assert.equal(report.status, 'PASS', JSON.stringify(report, null, 2));
    assert.ok(report.steps.length > 0);
  });
}
