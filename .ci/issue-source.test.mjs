// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createTest } from '../test/support/tagged/compat.mjs';

const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64', 'arch:arm64'] });

const workflow = readFileSync(
  new URL('../.github/workflows/issue-source.yml', import.meta.url),
  'utf8',
).replaceAll('\r\n', '\n');

/** The contents of the first `script: |` scalar, dedented. */
function scriptBlock(text) {
  const lines = text.split('\n');
  const start = lines.findIndex(line => /^\s+script: \|\s*$/.test(line));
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

function issue({ association = 'NONE', type = 'User', labels = [], body = '', number = 42, login = 'reporter' } = {}) {
  return { number, user: { login, type }, author_association: association, labels, body };
}

/** Run the workflow script against one payload, recording every label write. */
async function run(subject) {
  const calls = [];
  await runInNewContext(`(async () => {\n${script}\n})()`, {
    context: {
      payload: { issue: subject },
      repo: { owner: 'openJiuwen-ai', repo: 'sciencediscovery' },
    },
    github: {
      rest: {
        issues: {
          addLabels: async (args) => {
            calls.push(args);
          },
        },
      },
    },
    core: { info: () => {} },
  });
  // The call is built in the sandbox realm and its objects carry that realm's
  // prototypes, which strict deep equality rejects. Compare plain data.
  return JSON.parse(JSON.stringify(calls));
}

const names = (labels) => labels.map((label) => (typeof label === 'string' ? label : label.name));

for (const association of ['OWNER', 'MEMBER', 'COLLABORATOR']) {
  test(`an issue opened by ${association} is left unlabelled`, async () => {
    assert.deepEqual(await run(issue({ association })), []);
  });
}

for (const association of ['NONE', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR']) {
  test(`an issue opened by ${association} receives source:user-feedback, channel:github, and needs-triage`, async () => {
    assert.deepEqual(await run(issue({ association })), [
      {
        owner: 'openJiuwen-ai',
        repo: 'sciencediscovery',
        issue_number: 42,
        labels: ['source:user-feedback', 'channel:github', 'needs-triage'],
      },
    ]);
  });
}

test('a bot issue without a feedback or relay marker is labelled bot', async () => {
  const calls = await run(issue({ type: 'Bot', labels: [{ name: 'bug' }] }));
  assert.deepEqual(names(calls[0].labels), ['bot']);
});

test('a triage classification alone does not make a bot issue feedback', async () => {
  const calls = await run(issue({ type: 'Bot', labels: [{ name: 'kind:bug' }] }));
  assert.deepEqual(names(calls[0].labels), ['bot']);
});

test('an autonomous nightly bot issue is labelled bot', async () => {
  const calls = await run(issue({ type: 'Bot', labels: [{ name: 'source:nightly' }] }));
  assert.deepEqual(names(calls[0].labels), ['bot']);
});

test('a relay bot issue carrying source:in-app receives source:user-feedback, channel:in-app, and needs-triage', async () => {
  const calls = await run(issue({ type: 'Bot', labels: [{ name: 'source:in-app' }] }));
  assert.deepEqual(names(calls[0].labels), ['source:user-feedback', 'channel:in-app', 'needs-triage']);
});

test('a relay bot issue carrying the sd-feedback body marker receives source:user-feedback, channel:in-app, and needs-triage', async () => {
  const calls = await run(
    issue({
      type: 'Bot',
      labels: [{ name: 'kind:bug' }],
      body: '<!-- sd-feedback:v1 -->\n\n### 用户描述\n...',
    }),
  );
  assert.deepEqual(names(calls[0].labels), ['source:user-feedback', 'channel:in-app', 'needs-triage']);
});

test('a relay bot issue carrying needs-triage receives channel:bot-relay instead of bot', async () => {
  const calls = await run(issue({ type: 'Bot', labels: [{ name: 'needs-triage' }] }));
  assert.deepEqual(names(calls[0].labels), ['channel:bot-relay']);
});

test('a bot-relayed human RFC carrying dept-bot-write marker receives channel:bot-relay instead of bot', async () => {
  const calls = await run(
    issue({
      type: 'Bot',
      labels: [],
      body: '## 背景\n...\n<!-- dept-bot-write:1ba5ae6d4e686a1bfc4fd505 -->',
    }),
  );
  assert.deepEqual(names(calls[0].labels), ['channel:bot-relay']);
});

test('a bot-relayed issue already carrying channel:feishu receives no duplicate channel or bot label', async () => {
  const calls = await run(
    issue({
      type: 'Bot',
      labels: [{ name: 'channel:feishu' }, { name: 'source:user-feedback' }],
    }),
  );
  assert.deepEqual(calls, []);
});

test('the workflow runs on opened issues with issues: write', () => {
  assert.match(workflow, /on:\n  issues:\n    types: \[opened\]/);
  assert.match(workflow, /permissions:\n  issues: write/);
});
