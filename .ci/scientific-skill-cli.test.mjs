// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/** Offline user CLI journeys. SCIENCE_ST_PYTHON selects a prepared interpreter.
 * CI=1 node --test .ci/scientific-skill-cli.test.mjs
 * Missing dependencies fail as BLOCKED; no installation or paid model traffic.
 */
import assert from 'node:assert/strict';
import { prepareResearchPython } from '../test/api/research-python-runtime.mjs';
import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createTest } from '../test/support/tagged/compat.mjs';

const { test, before } = createTest(import.meta.url, { tags: ['category:st', 'tier:l2', 'os:linux', 'arch:amd64', 'arch:arm64', 'model:none', 'sandbox:none', 'status:reviewed'] });
const driver = fileURLToPath(new URL('../test/api/scientific-skill-cli-journey.py', import.meta.url));
const execute = promisify(execFile);
let python;
before(async () => { python = await prepareResearchPython('evolve', process.env.SCIENCE_ST_PYTHON, ['test', 'candidates'], ['duckdb==2.0.1', 'openpyxl==3.1.5']); }, { timeout: 300000 });
const cases = {
  'R2-PY-001': 'inspect ligand pocket residues and provenance',
  'R2-PY-002': 'inspect first model and accepted alternate locations',
  'R2-PY-003': 'reject cutoff before reading input; accept the upper bound',
  'R2-PY-004': 'missing ligand returns failure without an output',
  'R2-PY-005': 'convert matched designs to input JSON and residue maps',
  'R2-PY-006': 'empty conversion directory fails without output',
  'R2-PY-007': 'compatibility entry forwards argv without editing inference',
  'R2-PY-008': 'missing inference returns a concrete diagnostic',
  'R2-PY-009': 'requirements validator names the unsupported line',
  'R2-PY-010': 'requirements validator reports a missing distribution',
  'R2-PY-011': 'inspect preserves same-named CSVs and reuses its cache',
  'R2-PY-012': 'analysis exports list-of-dictionaries to CSV',
  'R2-PY-013': 'failed analysis preserves child exit code in raw JSON',
  'R2-PY-014': 'missing R produces a diagnostic without a result file',
  'R2-PY-015': 'initialize owned workspace and exact initial configuration',
  'R2-PY-016': 'validate rejects traversal without touching outside files',
  'R2-PY-017': 'status identifies the first incomplete stage',
  'R2-PY-018': 'status requires design counts and a screening report',
  'R2-PY-019': 'artifact manifest lists extant files once',
  'R2-PY-020': 'partial ProteinMPNN output refuses without force',
  'R2-PY-021': 'partial RF output refuses without force',
  'R2-PY-022': 'empty predictions retain an empty report and fail',
  'R2-PY-023': 'best ranked sample passes using real NumPy contacts',
  'R2-PY-024': 'mapping failures retain CSV and fail with exit three',
    'R2-PY-026': 'missing HMMER checksum refuses before extraction',
  'R2-PY-027': 'existing executables only produce a discoverability marker',
  'R2-PY-028': 'managed dependency entry refuses sourcing host environment',
  'R2-PY-029': 'environment preflight requires hmmscan only with MSA',
  'R2-PY-030': 'ligand matching ignores ATOM protein residues and accepts HETATM free amino acids',
};
for (const [id, purpose] of Object.entries(cases)) {
  test(`${id} ${purpose}`, { timeout: 120_000 }, async () => {
    let output;
    try {
      output = await execute(python, [driver, '--case', id], { timeout: 110_000, maxBuffer: 512 * 1024 });
    } catch (error) {
      output = error;
    }
    const report = output.stdout?.trim() ? JSON.parse(output.stdout.trim()) : {
      id, status: 'BLOCKED', error: output.message ?? output.stderr ?? 'Python driver produced no journey report', steps: [],
    };
    if (process.env.SCIENCE_ST_JOURNEY_REPORT) appendFileSync(process.env.SCIENCE_ST_JOURNEY_REPORT, JSON.stringify(report) + '\n');
    assert.equal(report.id, id, output.stderr);
    assert.equal(report.status, 'PASS', JSON.stringify(report, null, 2));
    assert.ok(report.steps.length > 0, 'a real CLI invocation is required');
  });
}

test('R2-PY-025 sandbox validation uses selected runtime and owned scratch', { timeout: 120000, tags: ['status:external'] }, async () => {
  const id = 'R2-PY-025';
  let output;
  try { output = await execute(python, [driver, '--case', id], { timeout: 110000, maxBuffer: 512 * 1024 }); }
  catch (error) { output = error; }
  const report = output.stdout?.trim() ? JSON.parse(output.stdout.trim()) : { id, status: 'BLOCKED', error: output.message, steps: [] };
  if (process.env.SCIENCE_ST_JOURNEY_REPORT) appendFileSync(process.env.SCIENCE_ST_JOURNEY_REPORT, JSON.stringify(report) + '\n');
  assert.equal(report.status, 'PASS', JSON.stringify(report, null, 2));
});
