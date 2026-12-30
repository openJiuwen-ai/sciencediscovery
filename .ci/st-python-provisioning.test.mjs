// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTest } from '../test/support/tagged/compat.mjs';
import { prepareResearchPython } from '../test/api/research-python-runtime.mjs';
import { prepareSteps, stPythonEnv, ST_EVOLVE_REQUIREMENTS } from '../test/support/tagged/shared.mjs';

const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64', 'arch:arm64'] });
const repository = resolve(fileURLToPath(new URL('..', import.meta.url)));
const evolveVenv = resolve(repository, 'services/evolve/.venv');
const evolvePython = resolve(evolveVenv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');

const isEvolveSync = ([command, args, env]) => command === 'uv' && args[0] === 'sync'
  && args.includes('services/evolve') && env?.UV_PROJECT_ENVIRONMENT === evolveVenv;
const isEvolveInstall = ([command, args]) => command === 'uv' && args[0] === 'pip'
  && args[1] === 'install' && args[2] === '--python' && args[3] === evolvePython;

test('ST prepare syncs evolve before installing the pinned journey packages', () => {
  const steps = prepareSteps({ categories: ['st'], pythonSuites: [] });
  const syncIndex = steps.findIndex(isEvolveSync);
  const installIndex = steps.findIndex(isEvolveInstall);
  assert.ok(syncIndex >= 0, 'ST prepare must sync services/evolve');
  assert.deepEqual(steps[syncIndex][1], [
    'sync', '--project', 'services/evolve', '--locked', '--extra', 'test', '--extra', 'candidates',
  ]);
  assert.ok(installIndex > syncIndex, 'pinned packages must install after the locked sync');
  assert.deepEqual(ST_EVOLVE_REQUIREMENTS, ['duckdb==2.0.1', 'openpyxl==3.1.5']);
  assert.deepEqual(steps[installIndex][1], [
    'pip', 'install', '--python', evolvePython, 'duckdb==2.0.1', 'openpyxl==3.1.5',
  ]);
});

test('ST prepare does not duplicate evolve sync when the Python suite already selects it', () => {
  const steps = prepareSteps({
    categories: ['st'],
    pythonSuites: [{ project: 'evolve', sources: ['services/evolve/tests/test_one.py'] }],
  });
  const syncs = steps.filter(isEvolveSync);
  assert.equal(syncs.length, 1);
  assert.ok(steps.findIndex(isEvolveInstall) > steps.indexOf(syncs[0]));
});

test('non-ST prepare does not provision the ST evolve runtime', () => {
  const steps = prepareSteps({ categories: ['ut'], pythonSuites: [] });
  assert.equal(steps.some(isEvolveSync), false);
  assert.equal(steps.some(isEvolveInstall), false);
});

test('ST worker environments default to the prepared evolve interpreter and keep overrides', () => {
  assert.deepEqual(stPythonEnv({}, ['st']), {
    SCIENCE_ST_PYTHON: evolvePython,
    SCIENCE_ST_EVOLVE_PYTHON: evolvePython,
  });
  assert.deepEqual(stPythonEnv({}, ['ut']), {});
  assert.deepEqual(stPythonEnv({ SCIENCE_ST_PYTHON: '/caller/python' }, ['st']), {
    SCIENCE_ST_PYTHON: '/caller/python',
    SCIENCE_ST_EVOLVE_PYTHON: evolvePython,
  });
  assert.deepEqual(stPythonEnv({ SCIENCE_ST_EVOLVE_PYTHON: '/caller/evolve' }, ['st']), {
    SCIENCE_ST_PYTHON: evolvePython,
    SCIENCE_ST_EVOLVE_PYTHON: '/caller/evolve',
  });
});

test('prepareResearchPython with an override performs no uv invocation', async t => {
  const root = join(repository, '.tmp', 'st-python-provisioning-tests');
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'override-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  const marker = join(directory, 'uv-ran');
  const uv = join(bin, 'uv');
  writeFileSync(uv, `#!/bin/sh\n: > ${JSON.stringify(marker)}\nexit 1\n`);
  chmodSync(uv, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${previousPath ?? ''}`;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });
  const override = join(directory, 'prepared-python');
  const prepared = await prepareResearchPython('evolve', override, ['test', 'candidates'], ['duckdb==2.0.1', 'openpyxl==3.1.5']);
  assert.equal(prepared, override);
  assert.equal(existsSync(marker), false, 'prepareResearchPython must not run uv when an override is supplied');
});
