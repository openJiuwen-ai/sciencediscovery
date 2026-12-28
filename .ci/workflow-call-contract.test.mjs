// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createTest } from '../test/support/tagged/compat.mjs';

const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64', 'arch:arm64'] });

const workflowDirectory = new URL('../.github/workflows/', import.meta.url);
const callerFiles = readdirSync(workflowDirectory).filter((file) => file.endsWith('.yml')).sort();

const indentation = (line) => line.length - line.trimStart().length;
const isContent = (line) => line.trim() !== '' && !line.trimStart().startsWith('#');

/** The lines from `start + 1` up to the next content line indented no deeper. */
function indentedBlock(lines, start) {
  const indent = indentation(lines[start]);
  let end = start + 1;
  while (end < lines.length && (!isContent(lines[end]) || indentation(lines[end]) > indent)) end += 1;
  return { start, end };
}

/** A direct child mapping key of a block, by exact indentation. */
function child(lines, block, indent, key) {
  for (let index = block.start + 1; index < block.end; index += 1) {
    const line = lines[index];
    if (!isContent(line) || indentation(line) !== indent) continue;
    const text = line.trimStart();
    if (text === `${key}:` || text.startsWith(`${key}: `)) {
      return { index, value: text.slice(key.length + 1).trim() };
    }
  }
  return null;
}

/**
 * Remove a YAML comment from a scalar, keeping a `#` that is inside quotes or
 * part of the value. A comment starts only at a `#` preceded by whitespace.
 */
function stripComment(raw) {
  let quote = null;
  for (let index = 0; index < raw.length; index += 1) {
    const character = raw[index];
    if (quote === "'") {
      if (character === "'") {
        if (raw[index + 1] === "'") index += 1;
        else quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (character === '\\') index += 1;
      else if (character === '"') quote = null;
      continue;
    }
    if (character === "'" || character === '"') quote = character;
    else if (character === '#' && (index === 0 || /\s/u.test(raw[index - 1]))) return raw.slice(0, index).trimEnd();
  }
  return raw;
}

/** Strip one matching pair of YAML quotes from a scalar. */
function unquote(value) {
  if (value.length >= 2 && value[0] === "'" && value.at(-1) === "'") return value.slice(1, -1).replaceAll("''", "'");
  if (value.length >= 2 && value[0] === '"' && value.at(-1) === '"') return value.slice(1, -1).replace(/\\(["\\])/gu, '$1');
  return value;
}

const blockScalar = /^[|>](?:[+-][1-9]?|[1-9][+-]?)?$/;

/** A YAML scalar after its comment, quotes and block-scalar indicator are read. */
function scalar(raw) {
  const text = stripComment(raw).trim();
  if (blockScalar.test(text)) return { value: text, block: true };
  return { value: unquote(text), block: false };
}

/** The `type:` of every input declared under `on.workflow_call.inputs`. */
function workflowCallInputs(text) {
  const lines = text.split('\n');
  const on = lines.findIndex((line) => /^on:\s*$/.test(line));
  if (on === -1) return new Map();
  const trigger = child(lines, indentedBlock(lines, on), 2, 'workflow_call');
  if (!trigger) return new Map();
  const inputs = child(lines, indentedBlock(lines, trigger.index), 4, 'inputs');
  if (!inputs) return new Map();
  const block = indentedBlock(lines, inputs.index);
  const declared = new Map();
  for (let index = block.start + 1; index < block.end; index += 1) {
    const line = lines[index];
    if (!isContent(line) || indentation(line) !== 6) continue;
    const match = line.match(/^ {6}([A-Za-z0-9_-]+):\s*$/);
    if (!match) continue;
    const type = child(lines, indentedBlock(lines, index), 8, 'type');
    declared.set(match[1], type ? type.value : '');
  }
  return declared;
}

/** Every job that calls a workflow in this repository, with its `with:` values. */
function localWorkflowCalls(text) {
  const lines = text.split('\n');
  const jobs = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  if (jobs === -1) return [];
  const block = indentedBlock(lines, jobs);
  const calls = [];
  for (let index = block.start + 1; index < block.end; index += 1) {
    const line = lines[index];
    if (!isContent(line) || indentation(line) !== 2) continue;
    const match = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (!match) continue;
    const job = indentedBlock(lines, index);
    const uses = child(lines, job, 4, 'uses');
    if (!uses) continue;
    const calledFrom = scalar(uses.value);
    if (calledFrom.block) {
      calls.push({ job: match[1], usesBlockScalar: true, workflow: null, withArgs: [] });
      continue;
    }
    const called = calledFrom.value.match(/^\.\/\.github\/workflows\/([^/\s]+\.yml)$/);
    if (!called) continue;
    const withArgs = [];
    const withKey = child(lines, job, 4, 'with');
    if (withKey) {
      const values = indentedBlock(lines, withKey.index);
      for (let lineIndex = values.start + 1; lineIndex < values.end; lineIndex += 1) {
        const value = lines[lineIndex];
        if (!isContent(value) || indentation(value) !== 6) continue;
        const arg = value.match(/^ {6}([A-Za-z0-9_-]+):\s*(.*)$/);
        if (arg) {
          const parsed = scalar(arg[2]);
          withArgs.push({ key: arg[1], value: parsed.value, block: parsed.block });
        }
      }
    }
    calls.push({ job: match[1], workflow: called[1], withArgs });
  }
  return calls;
}

/**
 * A raw `needs.*.outputs.*` / `steps.*.outputs.*` reference is always a string.
 * Comparing it (`== 'true'`) produces the boolean a boolean input requires.
 * The bracket form is how an output with a hyphen in its name is read.
 */
const rawOutputExpression = /^\$\{\{\s*(?:needs|steps)\.[A-Za-z0-9_-]+\.outputs(?:\.([A-Za-z0-9_-]+)|\[\s*(['"])([A-Za-z0-9_-]+)\2\s*\])\s*\}\}$/;

function workflowCallProblems(file, text, readWorkflow) {
  const problems = [];
  for (const call of localWorkflowCalls(text)) {
    if (call.usesBlockScalar) {
      problems.push(`${file}: job '${call.job}' has a block-scalar uses:, so the called workflow cannot be verified`);
      continue;
    }
    const calledText = readWorkflow(call.workflow);
    if (calledText === null) {
      problems.push(`${file}: job '${call.job}' calls a missing workflow ./.github/workflows/${call.workflow}`);
      continue;
    }
    const declared = workflowCallInputs(calledText);
    for (const arg of call.withArgs) {
      if (!declared.has(arg.key)) {
        problems.push(`${file}: job '${call.job}' passes with.${arg.key}, which ${call.workflow} does not declare under on.workflow_call.inputs`);
        continue;
      }
      const type = declared.get(arg.key);
      // `choice` belongs to workflow_dispatch, not workflow_call; the contract
      // covers it anyway so a future reusable caller is checked the same way.
      if (type !== 'boolean' && type !== 'choice') continue;
      if (arg.block) {
        problems.push(`${file}: job '${call.job}' passes with.${arg.key}: ${arg.value} (a block scalar, always a string) to ${call.workflow}'s ${type} input; pass a boolean expression`);
      } else if (rawOutputExpression.test(arg.value)) {
        problems.push(`${file}: job '${call.job}' passes with.${arg.key}: ${arg.value} (always a string) to ${call.workflow}'s ${type} input; compare the output instead`);
      }
    }
  }
  return problems;
}

test('every reusable-workflow call matches the called workflow_call input contract', () => {
  const read = (file) => readFileSync(new URL(file, workflowDirectory), 'utf8');
  const calls = callerFiles.flatMap((file) => localWorkflowCalls(read(file)));
  assert.ok(calls.length > 0, 'the workflow scan found no local workflow_call');
  const problems = callerFiles.flatMap((file) => workflowCallProblems(file, read(file), (called) => {
    try {
      return read(called);
    } catch {
      return null;
    }
  }));
  assert.deepEqual(problems, [], `reusable-workflow calls violate their called workflow's inputs:\n${problems.join('\n')}`);
});

test('comments, quotes and brackets do not hide a value, and block scalars fail closed', () => {
  const called = `name: Called
on:
  workflow_call:
    inputs:
      signed:
        description: Whether the build signs.
        type: boolean
        default: false
      label:
        type: string
jobs:
  build:
    runs-on: ubuntu-latest
`;
  const raw = '${{ needs.stamp.outputs.signed }}';
  const rawProblem = "caller.yml: job 'gate' passes with.signed: ${{ needs.stamp.outputs.signed }} (always a string) to called.yml's boolean input; compare the output instead";
  const caller = ({ uses = './.github/workflows/called.yml', withArgs = [`      signed: ${raw}`] } = {}) => `name: Caller
on:
  workflow_dispatch:
jobs:
  gate:
    uses: ${uses}
    with:
${withArgs.join('\n')}
`;
  const read = (file) => (file === 'called.yml' ? called : null);
  const problems = (options) => workflowCallProblems('caller.yml', caller(options), read);

  assert.deepEqual(problems(), [rawProblem], 'a plain raw output is a string');
  assert.deepEqual(problems({ withArgs: [`      signed: ${raw}  # keep`] }), [rawProblem],
    'an inline comment must not hide the raw output');
  assert.deepEqual(problems({ withArgs: [`      signed: "${raw}"`] }), [rawProblem],
    'a double-quoted raw output is still a string');
  assert.deepEqual(problems({ withArgs: [`      signed: '${raw}'`] }), [rawProblem],
    'a single-quoted raw output is still a string');

  const bracket = "${{ needs.stamp.outputs['signed'] }}";
  assert.deepEqual(problems({ withArgs: [`      signed: ${bracket}`] }), [
    "caller.yml: job 'gate' passes with.signed: ${{ needs.stamp.outputs['signed'] }} (always a string) to called.yml's boolean input; compare the output instead",
  ], 'the bracket form is the same output reference');
  const doubleBracket = '${{ needs.stamp.outputs["signed"] }}';
  assert.deepEqual(problems({ withArgs: [`      signed: ${doubleBracket}`] }), [
    "caller.yml: job 'gate' passes with.signed: ${{ needs.stamp.outputs[\"signed\"] }} (always a string) to called.yml's boolean input; compare the output instead",
  ], 'the double-quoted bracket form is the same output reference');

  assert.deepEqual(problems({ uses: './.github/workflows/called.yml  # gate' }), [rawProblem],
    'a comment on uses: must not skip the job');
  assert.deepEqual(problems({ withArgs: ['      signed: |', '        false'] }), [
    "caller.yml: job 'gate' passes with.signed: | (a block scalar, always a string) to called.yml's boolean input; pass a boolean expression",
  ], 'a block scalar is an unverifiable string');
  assert.deepEqual(problems({ uses: '|', withArgs: ['      signed: false'] }), [
    "caller.yml: job 'gate' has a block-scalar uses:, so the called workflow cannot be verified",
  ], 'a block-scalar uses: must not be skipped');

  assert.deepEqual(problems({ withArgs: ["      signed: ${{ needs.stamp.outputs.signed == 'true' }}"] }), [],
    'a comparison is a boolean');
  assert.deepEqual(problems({ withArgs: ['      missing: ${{ needs.stamp.outputs.missing }}'] }), [
    "caller.yml: job 'gate' passes with.missing, which called.yml does not declare under on.workflow_call.inputs",
  ], 'an undeclared input is still reported');
});

// Job-level env is evaluated before runner context exists. Steps may use it.
test('workflow job env never references runner context', () => {
  for (const file of ['ci.yml', 'windows-installed-e2e.yml']) {
    const workflow = readFileSync(new URL(file, workflowDirectory), 'utf8').replaceAll('\r\n', '\n');
    for (const block of workflow.split(/\n(?=  [\w-]+:\n)/)) {
      const jobEnv = block.match(/^    env:\n((?:[ ]{6}[^\n]*\n|\n)*)/m)?.[1] ?? '';
      assert.doesNotMatch(jobEnv, /\$\{\{[^}]*\brunner\./);
    }
  }
  const installed = readFileSync(new URL('windows-installed-e2e.yml', workflowDirectory), 'utf8');
  assert.match(installed, /\$env:GITHUB_ENV/);
});

test('Nightly requires installed Windows L4 and L5 using the existing installer', () => {
  const read = file => readFileSync(new URL(file, workflowDirectory), 'utf8').replaceAll('\r\n', '\n');
  const job = (workflow, id) => workflow.split('\n  ' + id + ':\n')[1]?.split(/\n  [\w-]+:/)[0] ?? '';
  const nightly = read('nightly.yml');
  const ci = read('ci.yml');
  const mocks = read('client-e2e.yml');
  const installed = read('windows-installed-e2e.yml');
  assert.doesNotMatch(nightly, /clients-only|^  clients:/m);
  assert.match(job(nightly, 'gate'), /uses: \.\/\.github\/workflows\/ci\.yml/);
  assert.match(job(nightly, 'gate'), /profile: daily/);
  assert.match(mocks, /^  desktop-stack:/m);
  assert.doesNotMatch(mocks, /^  desktop-mocked:/m);
  assert.doesNotMatch(mocks + installed, /package-sd-windows\.sh|build-runner\.mjs/);
  const installer = job(ci, 'windows-desktop');
  assert.match(installer, /bash scripts\/package-sd-windows\.sh dist/);
  assert.match(installer, /'windows-desktop-installer'/);
  const call = job(ci, 'windows-installed-e2e');
  assert.match(call, /needs: \[policy, windows-desktop\]/);
  assert.match(call, /uses: \.\/\.github\/workflows\/windows-installed-e2e\.yml/);
  assert.match(job(ci, 'merge-gate'), /needs: \[[^\]]*\bwindows-installed-e2e\b/);

  const l4 = job(installed, 'windows-l4');
  const l5 = job(installed, 'windows-l5');
  for (const suite of [l4, l5]) {
    assert.match(suite, /download-artifact@v4\n        with:\n          name: windows-desktop-installer/);
  }
  assert.match(l4, /run-packaged-smoke\.mjs --installer/);
  assert.match(l5, /needs: windows-l4/);
  assert.match(l5, /environment: nightly-research/);
  assert.match(l5, /run-packaged-smoke\.mjs --l5 --installer/);
});

test('every caller of ci.yml grants all job-level permissions requested by ci.yml', () => {
  const read = file => readFileSync(new URL(file, workflowDirectory), 'utf8').replaceAll('\r\n', '\n');
  const parsePermissions = block => {
    const section = block.match(/^(?:    )?permissions:\n((?:[ ]{2,6}[\w-]+: [\w-]+\n)+)/m)?.[1] ?? '';
    return new Map([...section.matchAll(/^\s+([\w-]+):\s*([\w-]+)$/gm)].map(([, scope, level]) => [scope, level]));
  };
  const rank = level => ({ none: 0, read: 1, write: 2 }[level] ?? 0);
  const ci = read('ci.yml');
  const required = parsePermissions(ci);
  for (const jobBlock of ci.slice(ci.indexOf('\njobs:\n')).split(/\n(?=  [\w-]+:\n)/).slice(1)) {
    const jobPerms = jobBlock.match(/^    permissions:\n((?:[ ]{6}[\w-]+: [\w-]+\n)+)/m)?.[1];
    if (!jobPerms) continue;
    for (const [, scope, level] of jobPerms.matchAll(/^      ([\w-]+):\s*([\w-]+)$/gm)) {
      if (rank(level) > rank(required.get(scope))) required.set(scope, level);
    }
  }
  assert.ok(required.get('pull-requests') === 'read', 'expected ci.yml to request pull-requests: read');
  for (const callerFile of ['nightly.yml', 'release.yml', 'package.yml']) {
    const caller = read(callerFile);
    const gateBlock = caller.split('\n  gate:\n')[1]?.split(/\n  [\w-]+:/)[0] ?? '';
    assert.match(gateBlock, /uses: \.\/\.github\/workflows\/ci\.yml/, `${callerFile} gate must call ci.yml`);
    const granted = parsePermissions(gateBlock);
    for (const [scope, level] of required) {
      assert.ok(rank(granted.get(scope)) >= rank(level),
        `${callerFile} gate job must grant ${scope}: ${level} (got ${granted.get(scope) ?? 'missing'})`);
    }
  }
});
