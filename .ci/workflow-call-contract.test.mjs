// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTest } from '../test/support/tagged/compat.mjs';

const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64', 'arch:arm64'] });

const callers = ['nightly.yml', 'release.yml', 'package.yml'];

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
    const called = uses.value.match(/^\.\/\.github\/workflows\/([^/\s]+\.yml)$/);
    if (!called) continue;
    const withArgs = [];
    const withKey = child(lines, job, 4, 'with');
    if (withKey) {
      const values = indentedBlock(lines, withKey.index);
      for (let lineIndex = values.start + 1; lineIndex < values.end; lineIndex += 1) {
        const value = lines[lineIndex];
        if (!isContent(value) || indentation(value) !== 6) continue;
        const arg = value.match(/^ {6}([A-Za-z0-9_-]+):\s*(.*)$/);
        if (arg) withArgs.push({ key: arg[1], value: arg[2].trim() });
      }
    }
    calls.push({ job: match[1], workflow: called[1], withArgs });
  }
  return calls;
}

/**
 * A raw `needs.*.outputs.*` / `steps.*.outputs.*` reference is always a string.
 * Comparing it (`== 'true'`) produces the boolean a boolean input requires.
 */
const rawOutputExpression = /^\$\{\{\s*(?:needs|steps)\.[A-Za-z0-9_-]+\.outputs\.[A-Za-z0-9_-]+\s*\}\}$/;

function workflowCallProblems(file, text, readWorkflow) {
  const problems = [];
  for (const call of localWorkflowCalls(text)) {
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
      if ((type === 'boolean' || type === 'choice') && rawOutputExpression.test(arg.value)) {
        problems.push(`${file}: job '${call.job}' passes with.${arg.key}: ${arg.value} (always a string) to ${call.workflow}'s ${type} input; compare the output instead`);
      }
    }
  }
  return problems;
}

test('every reusable-workflow call matches the called workflow_call input contract', () => {
  const read = (file) => readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8');
  const problems = callers.flatMap((file) => workflowCallProblems(file, read(file), (called) => {
    try {
      return read(called);
    } catch {
      return null;
    }
  }));
  assert.deepEqual(problems, [], `reusable-workflow calls violate their called workflow's inputs:\n${problems.join('\n')}`);
});

test('the contract reports a raw output passed to a boolean input and accepts a comparison', () => {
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
  const caller = (value, key = 'signed') => `name: Caller
on:
  workflow_dispatch:
jobs:
  gate:
    uses: ./.github/workflows/called.yml
    with:
      ${key}: ${value}
`;
  const read = (file) => (file === 'called.yml' ? called : null);

  assert.deepEqual(workflowCallProblems('caller.yml', caller('${{ needs.stamp.outputs.signed }}'), read),
    ["caller.yml: job 'gate' passes with.signed: ${{ needs.stamp.outputs.signed }} (always a string) to called.yml's boolean input; compare the output instead"]);
  assert.deepEqual(workflowCallProblems('caller.yml', caller('${{ needs.stamp.outputs.signed == \'true\' }}'), read), []);
  assert.deepEqual(workflowCallProblems('caller.yml', caller('${{ needs.stamp.outputs.missing }}', 'missing'), read),
    ["caller.yml: job 'gate' passes with.missing, which called.yml does not declare under on.workflow_call.inputs"]);
});
