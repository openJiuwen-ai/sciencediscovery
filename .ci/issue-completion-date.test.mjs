// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createTest } from '../test/support/tagged/compat.mjs';

const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64'] });

const workflow = readFileSync(
  new URL('../.github/workflows/issue-completion-date.yml', import.meta.url),
  'utf8',
).replaceAll('\r\n', '\n');

const catalog = JSON.parse(
  readFileSync(new URL('../.github/labels.json', import.meta.url), 'utf8'),
);

/** The contents of the first `script: |` scalar, dedented. */
function scriptBlock(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => /^\s+script: \|\s*$/.test(line));
  assert.notEqual(start, -1, 'the script literal block is missing');
  const base = lines[start].search(/\S/);
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') {
      body.push('');
      continue;
    }
    if (line.search(/\S/) <= base) break;
    body.push(line.slice(base + 2));
  }
  return `${body.join('\n').replace(/\n+$/, '')}\n`;
}

const script = scriptBlock(workflow);

function issue({
  number = 42,
  labels = [],
  body = '### Background Description\n\nDetails.',
  created_at = '2026-12-07T10:00:00Z', // 2026-12-07 18:00:00 UTC+8
} = {}) {
  return { number, labels, body, created_at };
}

/** Run the workflow script against one payload, recording every issue body update. */
async function run(subject, { payloadIssue = subject } = {}) {
  const calls = [];
  const getCalls = [];
  await runInNewContext(`(async () => {\n${script}\n})()`, {
    context: {
      payload: { issue: payloadIssue },
      repo: { owner: 'openJiuwen-ai', repo: 'sciencediscovery' },
    },
    github: {
      rest: {
        issues: {
          get: async (args) => {
            getCalls.push(args);
            return { data: subject };
          },
          update: async (args) => {
            calls.push(args);
          },
        },
      },
    },
    core: { info: () => {} },
  });
  assert.equal(getCalls.length, 1, 'workflow must fetch the live issue via issues.get');
  return JSON.parse(JSON.stringify(calls));
}

test('an issue without any priority label is left untouched until triaged (Option A)', async () => {
  assert.deepEqual(await run(issue({ labels: [{ name: 'bug' }, { name: 'needs-triage' }] })), []);
});

for (const [label, expectedDate] of [
  ['priority:P0', '2026-12-08'],
  ['priority:P1', '2026-12-09'],
  ['priority:P2', '2026-12-10'],
]) {
  test(`${label} appends created_at + SLA days (${expectedDate}) with auto marker`, async () => {
    const calls = await run(issue({ labels: [{ name: 'bug' }, { name: label }] }));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].issue_number, 42);
    assert.match(
      calls[0].body,
      new RegExp(`### Target Completion Date \\(完成时间\\)\\n\\n${expectedDate} <!-- auto-completion-date:${label} -->$`),
    );
  });
}

test('legacy priority labels (bug/P0, priority/major, priority:P3) map to canonical SLA days', async () => {
  const p0Calls = await run(issue({ labels: [{ name: 'bug/P0' }] }));
  assert.equal(p0Calls.length, 1);
  assert.match(p0Calls[0].body, /2026-12-08 <!-- auto-completion-date:priority:P0 -->$/);

  const p1Calls = await run(issue({ labels: [{ name: 'priority/major' }] }));
  assert.equal(p1Calls.length, 1);
  assert.match(p1Calls[0].body, /2026-12-09 <!-- auto-completion-date:priority:P1 -->$/);

  const p3Calls = await run(issue({ labels: [{ name: 'priority:P3' }] }));
  assert.equal(p3Calls.length, 1);
  assert.match(p3Calls[0].body, /2026-12-10 <!-- auto-completion-date:priority:P2 -->$/);
});

test('rfc issues are skipped even if a priority label is present', async () => {
  assert.deepEqual(
    await run(issue({ labels: [{ name: 'rfc' }, { name: 'priority:P0' }] })),
    [],
  );
});

test('a human-entered Target Completion Date is never overwritten when priority label changes', async () => {
  const humanBody =
    '### Background Description\n\nDetails.\n\n### Target Completion Date (完成时间)\n\n2026-12-25';
  assert.deepEqual(
    await run(issue({ labels: [{ name: 'priority:P0' }], body: humanBody })),
    [],
  );
});

for (const humanValue of ['2026/12/31', '2026年12月31日']) {
  test(`a non-ISO human-entered Target Completion Date (${humanValue}) is preserved without appending a duplicate section`, async () => {
    const humanBody =
      `### Background Description\n\nDetails.\n\n### Target Completion Date (完成时间)\n\n${humanValue}`;
    assert.deepEqual(
      await run(issue({ labels: [{ name: 'priority:P0' }], body: humanBody })),
      [],
    );
  });
}

test('a same-line human value on the heading line is preserved untouched', async () => {
  const sameLineBody =
    '### Background Description\n\nDetails.\n\n### Target Completion Date (完成时间) 2026-12-31';
  assert.deepEqual(
    await run(issue({ labels: [{ name: 'priority:P1' }], body: sameLineBody })),
    [],
  );
});

test('workflow reads the live issue via issues.get instead of overwriting from a stale event payload', async () => {
  const stalePayload = issue({
    labels: [{ name: 'priority:P0' }],
    body: '### Background Description\n\nStale body without completion date.',
  });
  const liveIssue = issue({
    labels: [{ name: 'priority:P0' }],
    body: '### Background Description\n\nEdited by human.\n\n### Target Completion Date (完成时间)\n\n2026-12-25',
  });
  assert.deepEqual(await run(liveIssue, { payloadIssue: stalePayload }), []);
});

test('an existing auto-generated Target Completion Date is NOT overwritten when priority changes (one-shot fill)', async () => {
  const autoBody =
    '### Background Description\n\nDetails.\n\n### Target Completion Date (完成时间)\n\n2026-12-10 <!-- auto-completion-date:priority:P2 -->';
  assert.deepEqual(
    await run(issue({ labels: [{ name: 'priority:P0' }], body: autoBody })),
    [],
  );
});

test('re-running with the same auto-generated date and priority is a no-op', async () => {
  const autoBody =
    '### Background Description\n\nDetails.\n\n### Target Completion Date (完成时间)\n\n2026-12-08 <!-- auto-completion-date:priority:P0 -->';
  assert.deepEqual(
    await run(issue({ labels: [{ name: 'priority:P0' }], body: autoBody })),
    [],
  );
});

test('_No response_ under the heading is replaced in-place', async () => {
  const formBody =
    '### Background Description\n\nDetails.\n\n### Target Completion Date (完成时间)\n\n_No response_\n';
  const calls = await run(issue({ labels: [{ name: 'priority:P1' }], body: formBody }));
  assert.equal(calls.length, 1);
  assert.match(
    calls[0].body,
    /### Target Completion Date \(完成时间\)\n\n2026-12-09 <!-- auto-completion-date:priority:P1 -->\n$/,
  );
});

test('a body ending on the bare heading with no trailing newline fills in-place without duplicating the heading', async () => {
  const bareBody = '### Background Description\n\nDetails.\n\n### Target Completion Date (完成时间)';
  const calls = await run(issue({ labels: [{ name: 'priority:P0' }], body: bareBody }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.match(/### Target Completion Date \(完成时间\)/g)?.length, 1);
  assert.match(
    calls[0].body,
    /### Target Completion Date \(完成时间\)\n\n2026-12-08 <!-- auto-completion-date:priority:P0 -->$/,
  );
});

test('a blank value followed immediately by another heading inserts the date without corrupting the next heading', async () => {
  const blankBody =
    '### Target Completion Date (完成时间)\n\n### Additional Information\n\nExtra details.';
  const calls = await run(issue({ labels: [{ name: 'priority:P1' }], body: blankBody }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.match(/### Target Completion Date \(完成时间\)/g)?.length, 1);
  assert.equal(
    calls[0].body,
    '### Target Completion Date (完成时间)\n\n2026-12-09 <!-- auto-completion-date:priority:P1 -->\n\n### Additional Information\n\nExtra details.',
  );
});

test('SLA days, skip types, and legacy priority migrations stay in sync with .github/labels.json', async () => {
  const expected = catalog.triagePolicy.completionDateSlaDays;
  assert.deepEqual(expected, {
    'priority:P0': 1,
    'priority:P1': 2,
    'priority:P2': 3,
  });
  for (const [label, days] of Object.entries(expected)) {
    const calls = await run(
      issue({ labels: [{ name: label }], created_at: '2026-12-07T00:00:00Z' }),
    );
    const expectedDate = new Date(Date.parse('2026-12-07T00:00:00Z') + (8 + days * 24) * 3600 * 1000)
      .toISOString()
      .slice(0, 10);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].body.includes(`${expectedDate} <!-- auto-completion-date:${label} -->`));
  }

  // Every skip type in labels.json must be skipped even when paired with priority:P0.
  const skipTypes = catalog.triagePolicy.completionDateSkipTypes;
  assert.ok(Array.isArray(skipTypes) && skipTypes.length > 0);
  for (const skipLabel of skipTypes) {
    assert.deepEqual(
      await run(issue({ labels: [{ name: skipLabel }, { name: 'priority:P0' }] })),
      [],
    );
  }

  // Every legacy priority migration in labels.json must map to its target priority's SLA.
  const legacyMigrations = (catalog.migrations ?? [])
    .map((m) => ({
      from: m.from,
      action: m.action,
      target: (m.to ?? []).find((t) => Object.hasOwn(expected, t)),
    }))
    .filter((m) => m.action === 'migrate' && m.target);
  assert.ok(legacyMigrations.length > 0);
  for (const m of legacyMigrations) {
    const days = expected[m.target];
    const expectedDate = new Date(Date.parse('2026-12-07T00:00:00Z') + (8 + days * 24) * 3600 * 1000)
      .toISOString()
      .slice(0, 10);
    const calls = await run(
      issue({ labels: [{ name: m.from }], created_at: '2026-12-07T00:00:00Z' }),
    );
    assert.equal(calls.length, 1, `legacy label ${m.from} should trigger an update`);
    assert.ok(
      calls[0].body.includes(`${expectedDate} <!-- auto-completion-date:${m.target} -->`),
      `legacy label ${m.from} should map to ${m.target} (${expectedDate})`,
    );
  }

  // Prose copies of the SLA in both issue forms and the GitHub skill must match labels.json.
  for (const formRel of [
    '../.github/ISSUE_TEMPLATE/001-bug-report.yml',
    '../.github/ISSUE_TEMPLATE/002-feature-request.yml',
  ]) {
    const formText = readFileSync(new URL(formRel, import.meta.url), 'utf8');
    const formSla = Object.fromEntries(
      [...formText.matchAll(/(priority:P\d+)\s*=\s*\+(\d+)d/g)].map((m) => [m[1], Number(m[2])]),
    );
    assert.deepEqual(formSla, expected, `${formRel} SLA description should match labels.json`);
  }

  const policyText = readFileSync(new URL('../.github/triage-policy.md', import.meta.url), 'utf8');
  const policySla = Object.fromEntries(
    [...policyText.matchAll(/`(priority:P\d+)`\s*=\s*\*\*\+(\d+)\s*days?\*\*/g)].map((m) => [
      m[1],
      Number(m[2]),
    ]),
  );
  assert.deepEqual(policySla, expected, '.github/triage-policy.md SLA line should match labels.json');
});

test('multiple simultaneous priority labels pick the highest urgency (fewest SLA days)', async () => {
  // Lower-urgency label listed first to ensure sort picks fewest days, not first/last element.
  const mixedCalls = await run(
    issue({
      labels: [{ name: 'bug/P3' }, { name: 'priority:P1' }],
      created_at: '2026-12-07T00:00:00Z',
    }),
  );
  assert.equal(mixedCalls.length, 1);
  assert.match(mixedCalls[0].body, /2026-12-09 <!-- auto-completion-date:priority:P1 -->/);

  const canonicalCalls = await run(
    issue({
      labels: [{ name: 'priority:P2' }, { name: 'priority:P0' }, { name: 'priority:P1' }],
      created_at: '2026-12-07T00:00:00Z',
    }),
  );
  assert.equal(canonicalCalls.length, 1);
  assert.match(canonicalCalls[0].body, /2026-12-08 <!-- auto-completion-date:priority:P0 -->/);
});
