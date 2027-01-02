// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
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
before(async () => { python = await prepareResearchPython('gateway', process.env.SCIENCE_ST_GATEWAY_PYTHON, [], []); }, { timeout: 300000 });
for (const [id, purpose] of Object.entries({
  'R2-BPY-005': 'Wiki Windows page identifiers survive actual stdio and bounded batch retrieval',
  'R2-BPY-006': 'Wiki actual streamed body cap fails without poisoning the next stdio call',
})) {
  test(`${id} ${purpose}`, { timeout: 60000 }, async () => {
    let result;
    try { result = await execute(python, [fileURLToPath(new URL('../test/api/wiki-source-journey.py', import.meta.url)), '--case', id], { timeout: 55000, maxBuffer: 512 * 1024 }); }
    catch (error) { result = error; }
    const report = result.stdout?.trim() ? JSON.parse(result.stdout.trim()) : { id, status: 'BLOCKED', error: result.message, steps: [] };
    if (process.env.SCIENCE_ST_JOURNEY_REPORT) appendFileSync(process.env.SCIENCE_ST_JOURNEY_REPORT, JSON.stringify(report) + '\n');
    assert.equal(report.status, 'PASS', JSON.stringify(report, null, 2));
    assert.ok(report.steps.length > 1);
  });
}
