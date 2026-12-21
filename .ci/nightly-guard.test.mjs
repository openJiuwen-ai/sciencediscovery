// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTest } from '../test/support/tagged/compat.mjs';

const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64', 'arch:arm64'] });
const nightly = readFileSync(new URL('../.github/workflows/nightly.yml', import.meta.url), 'utf8');

/** The text of one job in a workflow, by job id. */
function jobBlock(workflow, name) {
  const jobs = workflow.slice(workflow.indexOf('\njobs:\n'));
  const block = jobs.split(/\n(?=  [\w-]+:\n)/).slice(1).find((candidate) => candidate.startsWith(`  ${name}:\n`));
  assert.ok(block, `${name} is missing from the workflow`);
  return block;
}

/** The contents of the first `key: |` scalar in a job, dedented. */
function blockScalar(block, key) {
  const lines = block.split('\n');
  const start = lines.findIndex((line) => new RegExp(`^\\s+${key}: \\|\\s*$`).test(line));
  assert.notEqual(start, -1, `${key} literal block is missing`);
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

const guardJob = jobBlock(nightly, 'guard');
const guardScript = blockScalar(guardJob, 'run');

const publishGitcode = readFileSync(new URL('../.github/workflows/publish-gitcode.yml', import.meta.url), 'utf8');

/** The job-level `name:` both workflows declare for one job id. */
function jobName(workflow, job) {
  const name = jobBlock(workflow, job).match(/^    name: (.+)$/m)?.[1];
  assert.ok(name, `${job} has no job-level name`);
  return name;
}

const PUBLISH_CALLER_JOB = jobName(nightly, 'publish-gitcode');
const PUBLISH_CALLED_JOB = jobName(publishGitcode, 'publish-gitcode');
// This caller/called pair has the same name on both sides, and the jobs API
// lists it under the bare name (verified on package runs 48696359450 and
// 48563611536). The composite form is the reusable-workflow shape when the
// caller wraps the name, so the guard accepts it too and the tests pin both.
const PUBLISH_JOB = PUBLISH_CALLER_JOB;
const COMPOSITE_PUBLISH_JOB = `${PUBLISH_CALLER_JOB} / ${PUBLISH_CALLED_JOB}`;

const dateStub = `#!/usr/bin/env bash
set -euo pipefail
today="\${STUB_TODAY:?}"
yesterday="\${STUB_YESTERDAY:?}"
today_boundary="\${today}T16:00:00Z"
yesterday_boundary="\${yesterday}T16:00:00Z"
if [[ "$*" == "-u +%s" ]]; then
  printf '%s\\n' "\${STUB_NOW_EPOCH:?}"
elif [[ "$*" == "-u -d 16:00 today +%s" ]]; then
  /bin/date -u -d "$today_boundary" +%s
elif [[ "$*" == "-u -d 16:00 yesterday +%s" ]]; then
  /bin/date -u -d "$yesterday_boundary" +%s
elif [[ "\${3-}" == @* && "\${4-}" == "+%Y-%m-%dT%H:%M:%SZ" ]]; then
  epoch="\${3#@}"
  if [[ "$epoch" == "$(/bin/date -u -d "$today_boundary" +%s)" ]]; then
    printf '%s\\n' "$today_boundary"
  elif [[ "$epoch" == "$(/bin/date -u -d "$yesterday_boundary" +%s)" ]]; then
    printf '%s\\n' "$yesterday_boundary"
  else
    echo "unexpected boundary epoch: $epoch" >&2
    exit 2
  fi
else
  echo "unexpected date call: $*" >&2
  exit 2
fi
`;

// The stub answers by argv, not by one shared mode: the guard now makes two
// calls, and a single-mode stub would make the second answer satisfy the first
// call's assertions. Every call is appended to the log, so the tests can name
// the call they mean. `--jq` is applied with the real jq, so the guard's own
// filter decides which jobs it sees.
const ghStub = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "\${STUB_GH_LOG:?}"
jq_filter() {
  local previous=""
  local argument
  for argument in "$@"; do
    if [[ "$previous" == "--jq" ]]; then
      printf '%s' "$argument"
      return 0
    fi
    previous="$argument"
  done
  echo "no --jq filter in: $*" >&2
  return 2
}
case "$1 $2" in
  "run list")
    if [[ "\${STUB_GH_RUN_LIST_FAIL:-}" == "1" ]]; then
      echo "gh: HTTP 500" >&2
      exit 1
    fi
    if [[ "\${STUB_GH_DISPATCH:-none}" == "none" ]]; then
      body='[]'
    else
      body=$(printf '[{"databaseId":%s}]' "\${STUB_GH_RUN_ID:-48713149546}")
    fi
    printf '%s' "$body" | jq -r "$(jq_filter "$@")"
    ;;
  "api --paginate")
    if [[ "\${STUB_GH_JOBS_FAIL:-}" == "1" ]]; then
      echo "gh: HTTP 500" >&2
      exit 1
    fi
    shopt -s nullglob
    pages=("\${STUB_GH_JOBS_DIR:?}"/page*.json)
    if (( \${#pages[@]} == 0 )); then
      echo "no job fixture pages" >&2
      exit 1
    fi
    for page in "\${pages[@]}"; do
      jq -r "$(jq_filter "$@")" "$page"
    done
    ;;
  *)
    echo "unexpected gh call: $*" >&2
    exit 2
    ;;
esac
`;

const RUN_ID = '48713149546';

/** One job as the jobs API renders it, reduced to the fields the guard reads. */
function job(name, conclusion) {
  return { name, status: 'completed', conclusion };
}

function jobsPage(jobs, totalCount) {
  return `${JSON.stringify({ total_count: totalCount, jobs }, null, 2)}\n`;
}

function ordinaryJobs(count, offset = 0) {
  return Array.from({ length: count }, (_, index) => job(`Gate / L1 (${offset + index + 1})`, 'success'));
}

// A real nightly run has 52 jobs, which arrives in one page at per_page=100;
// these two 30-job pages still exercise --paginate and keep the publish job
// (queued last) on a later page, so a single-page read cannot stand in.
function publishedJobPages(uploadName = PUBLISH_JOB) {
  return [
    jobsPage(ordinaryJobs(30), 52),
    jobsPage([...ordinaryJobs(21, 30), job(uploadName, 'success')], 52),
  ];
}

function unpublishedJobPages(conclusion, uploadName = PUBLISH_JOB) {
  return [
    jobsPage([...ordinaryJobs(29), job(uploadName, conclusion)], 52),
    jobsPage(ordinaryJobs(22, 29), 52),
  ];
}

/**
 * Run the guard job's actual shell with a fixed clock and a stubbed `gh`.
 * Only `gh` and the boundary clock are replaced; the workflow text is the
 * script that runs here.
 */
function runGuard(t, {
  event,
  dispatch = 'none',
  runId = RUN_ID,
  runListFails = false,
  jobsFail = false,
  jobPages = [],
  now = '2026-11-19T20:00:00Z',
  refName = 'main',
}) {
  const root = mkdtempSync(join(tmpdir(), 'nightly-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'date'), dateStub, { mode: 0o755 });
  writeFileSync(join(bin, 'gh'), ghStub, { mode: 0o755 });
  const jobDir = join(root, 'jobs');
  mkdirSync(jobDir);
  jobPages.forEach((page, index) => writeFileSync(join(jobDir, `page${index + 1}.json`), page));
  const script = join(root, 'guard.sh');
  writeFileSync(script, guardScript);
  const output = join(root, 'output.txt');
  const summary = join(root, 'summary.md');
  const ghLog = join(root, 'gh-args.txt');
  writeFileSync(output, '');
  writeFileSync(summary, '');
  const today = new Date(`${now.slice(0, 10)}T00:00:00Z`);
  const yesterday = new Date(today);
  yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  const result = spawnSync('bash', ['-e', script], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_EVENT_NAME: event,
      GITHUB_REF_NAME: refName,
      GITHUB_REPOSITORY: 'openJiuwen-ai/sciencediscovery',
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      STUB_GH_LOG: ghLog,
      STUB_GH_DISPATCH: dispatch,
      STUB_GH_RUN_ID: runId,
      STUB_GH_RUN_LIST_FAIL: runListFails ? '1' : '',
      STUB_GH_JOBS_FAIL: jobsFail ? '1' : '',
      STUB_GH_JOBS_DIR: jobDir,
      STUB_NOW_EPOCH: String(Date.parse(now) / 1000),
      STUB_TODAY: today.toISOString().slice(0, 10),
      STUB_YESTERDAY: yesterday.toISOString().slice(0, 10),
    },
    encoding: 'utf8',
    timeout: 10_000,
  });
  return {
    result,
    output: readFileSync(output, 'utf8'),
    summary: readFileSync(summary, 'utf8'),
    ghArgs: existsSync(ghLog) ? readFileSync(ghLog, 'utf8').trim() : '',
  };
}

function ghCalls(ghArgs) {
  return ghArgs === '' ? [] : ghArgs.split('\n');
}

/** The one recorded `gh` call that starts with `prefix`, with its arguments. */
function ghCall(ghArgs, prefix) {
  const call = ghCalls(ghArgs).find((line) => line.startsWith(prefix));
  assert.ok(call, `no ${prefix} call in: ${ghArgs}`);
  return call;
}

/** The value that follows a flag in one recorded `gh` argv. */
function ghFlag(call, flag) {
  const argv = call.split(/\s+/);
  const index = argv.indexOf(flag);
  assert.notEqual(index, -1, `${flag} is missing from: ${call}`);
  assert.ok(index + 1 < argv.length, `${flag} has no value in: ${call}`);
  return argv[index + 1];
}

test('a scheduled fallback runs when no successful dispatch exists since 16:00 UTC', (t) => {
  const { result, output, summary, ghArgs } = runGuard(t, {
    event: 'schedule',
    dispatch: 'none',
    now: '2026-11-19T20:00:00Z',
  });
  assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
  assert.equal(output, 'run=true\n');
  const runList = ghCall(ghArgs, 'run list');
  assert.equal(ghFlag(runList, '-b'), 'main');
  assert.match(runList, /-w nightly\.yml/);
  assert.match(runList, /-e workflow_dispatch/);
  assert.match(runList, /-s success/);
  assert.match(runList, /--created >=2026-11-19T16:00:00Z/);
  assert.match(runList, /--limit 1/);
  // No dispatch means no jobs read at all.
  assert.equal(ghCalls(ghArgs).length, 1);
  assert.match(summary, /Boundary: 2026-11-19T16:00:00Z/);
  assert.match(summary, /no successful workflow_dispatch since 2026-11-19T16:00:00Z/);
});

test('a scheduled fallback on another branch scopes the dispatch lookup to that ref', (t) => {
  const { result, output, ghArgs } = runGuard(t, {
    event: 'schedule',
    dispatch: 'none',
    now: '2026-11-19T20:00:00Z',
    refName: 'ci/l5-biomnibench-da',
  });
  assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
  assert.equal(output, 'run=true\n');
  const runList = ghCall(ghArgs, 'run list');
  assert.equal(ghFlag(runList, '-b'), 'ci/l5-biomnibench-da');
  assert.match(runList, /-w nightly\.yml/);
  assert.match(runList, /-e workflow_dispatch/);
  assert.match(runList, /-s success/);
  assert.match(runList, /--created >=2026-11-19T16:00:00Z/);
  assert.match(runList, /--limit 1/);
});

test('a successful dispatch that published suppresses the fallback, including a publish job past page 1', (t) => {
  const { result, output, summary, ghArgs } = runGuard(t, {
    event: 'schedule',
    dispatch: 'success',
    jobPages: publishedJobPages(),
    now: '2026-11-19T20:00:00Z',
  });
  assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
  assert.equal(output, 'run=false\n');
  const jobsCall = ghCall(ghArgs, 'api --paginate');
  assert.match(jobsCall, /repos\/openJiuwen-ai\/sciencediscovery\/actions\/runs\/48713149546\/jobs\?per_page=100/);
  // The summary is the only explanation the suppressed night gets, because
  // `report` is skipped when run=false.
  assert.match(summary, /successful dispatch 48713149546 published the night's build/);
  assert.match(summary, /Upload packages to GitCode: success/);
  assert.match(summary, /Boundary: 2026-11-19T16:00:00Z/);
});

test('the guard also accepts the composite reusable-workflow shape', (t) => {
  // The current caller/called pair is listed bare; this keeps the contract's
  // composite alternative covered instead of leaving it silently untested.
  const { result, output, summary } = runGuard(t, {
    event: 'schedule',
    dispatch: 'success',
    jobPages: publishedJobPages(COMPOSITE_PUBLISH_JOB),
    now: '2026-11-19T20:00:00Z',
  });
  assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
  assert.equal(output, 'run=false\n');
  assert.match(summary, /Upload packages to GitCode: success/);
});

for (const conclusion of ['skipped', 'failure', 'cancelled']) {
  test(`a successful dispatch whose publish job is ${conclusion} leaves the fallback to build`, (t) => {
    const { result, output, summary, ghArgs } = runGuard(t, {
      event: 'schedule',
      dispatch: 'success',
      jobPages: unpublishedJobPages(conclusion),
      now: '2026-11-19T20:00:00Z',
    });
    assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
    assert.equal(output, 'run=true\n');
    const jobsCall = ghCall(ghArgs, 'api --paginate');
    assert.match(jobsCall, /actions\/runs\/48713149546\/jobs\?per_page=100/);
    assert.match(summary, /successful dispatch 48713149546 did not publish/);
    assert.match(summary, new RegExp(`Upload packages to GitCode: ${conclusion}`));
    assert.match(summary, /this scheduled run builds the night/);
  });
}

test('a successful dispatch with no publish job is inconclusive and keeps the old suppression', (t) => {
  // A run created before #2434 has no `Upload packages to GitCode` job. That is
  // not evidence that it did not publish, so the guard keeps suppressing as it
  // does today instead of starting a duplicate night.
  const { result, output, summary } = runGuard(t, {
    event: 'schedule',
    dispatch: 'success',
    jobPages: [jobsPage(ordinaryJobs(30), 52), jobsPage(ordinaryJobs(22, 30), 52)],
    now: '2026-11-19T20:00:00Z',
  });
  assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
  assert.equal(output, 'run=false\n');
  assert.match(summary, /has no 'Upload packages to GitCode' job, which is inconclusive/);
});

test('a delayed run before 16:00 UTC looks back to yesterday 16:00 UTC', (t) => {
  const { result, output, summary, ghArgs } = runGuard(t, {
    event: 'schedule',
    dispatch: 'none',
    now: '2026-11-19T10:00:00Z',
  });
  assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
  assert.equal(output, 'run=true\n');
  const runList = ghCall(ghArgs, 'run list');
  assert.equal(ghFlag(runList, '-b'), 'main');
  assert.match(runList, /--created >=2026-11-18T16:00:00Z/);
  assert.match(summary, /Boundary: 2026-11-18T16:00:00Z/);
});

test('a failed run list query fails the guard instead of choosing an answer', (t) => {
  const { result, output, summary } = runGuard(t, { event: 'schedule', runListFails: true });
  assert.notEqual(result.status, 0);
  assert.equal(output, '');
  assert.equal(summary, '');
  assert.match(result.stderr, /gh: HTTP 500/);
});

test('a failed jobs query fails the guard instead of choosing an answer', (t) => {
  const { result, output, summary } = runGuard(t, {
    event: 'schedule',
    dispatch: 'success',
    jobsFail: true,
  });
  assert.notEqual(result.status, 0);
  assert.equal(output, '');
  assert.equal(summary, '');
  assert.match(result.stderr, /gh: HTTP 500/);
});

test('an unparsable jobs response fails the guard instead of choosing an answer', (t) => {
  const { result, output, summary } = runGuard(t, {
    event: 'schedule',
    dispatch: 'success',
    jobPages: ['not json\n'],
  });
  assert.notEqual(result.status, 0);
  assert.equal(output, '');
  assert.equal(summary, '');
  assert.match(result.stderr, /parse error/i);
});

test('a workflow_dispatch always runs and never queries dispatch history', (t) => {
  const { result, output, summary, ghArgs } = runGuard(t, { event: 'workflow_dispatch', runListFails: true });
  assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
  assert.equal(output, 'run=true\n');
  assert.equal(ghArgs, '');
  assert.match(summary, /a workflow_dispatch runs the build directly/);
});

test('the publish job name is pinned to the workflow declarations', () => {
  // The guard's match is only as good as the names the two workflows declare.
  // These constants are read from those declarations at load time, so renaming
  // either side reds this suite instead of silently making every run look
  // inconclusive. The API lists this same-name pair bare; the composite form is
  // the reusable-workflow alternative the guard also accepts.
  assert.equal(PUBLISH_CALLER_JOB, 'Upload packages to GitCode');
  assert.equal(PUBLISH_CALLED_JOB, 'Upload packages to GitCode');
  assert.equal(PUBLISH_JOB, PUBLISH_CALLER_JOB);
  assert.equal(COMPOSITE_PUBLISH_JOB, `${PUBLISH_CALLER_JOB} / ${PUBLISH_CALLED_JOB}`);
});

test('the guard header records the #2434 merge order and the unsigned-DMG residual', () => {
  const header = nightly.slice(0, nightly.indexOf('\nname: Nightly\n'));
  assert.match(header, /#2434/);
  assert.match(header, /inconclusive/);
  assert.match(header, /unsigned/);
});

test('nightly keeps the cron fallback, dispatch and non-cancelling concurrency', () => {
  assert.match(nightly, /- cron: "0 16 \* \* \*"/);
  assert.match(nightly, /^on:\n  schedule:\n(?:.*\n)*?    - cron: "0 16 \* \* \*"\n  workflow_dispatch:/m);
  assert.match(nightly, /^permissions:\n  contents: read$/m);
  assert.match(nightly, /^concurrency:\n(?:  #.*\n)*  group: nightly-\$\{\{ github\.ref \}\}\n  cancel-in-progress: false$/m);
});

test('the guard uses actions:read with the workflow token and no new secret', () => {
  assert.match(guardJob, /permissions:\n      actions: read\n      contents: read/);
  assert.match(guardJob, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(guardJob, /outputs:\n      run: \$\{\{ steps\.check\.outputs\.run \}\}/);
  assert.doesNotMatch(guardJob, /\$\{\{ secrets\.|secrets: inherit/);
  // The only broad credential is the existing reusable workflow's inherit; the
  // GitCode upload is handed the one token it needs and the OBS archive the one
  // key it needs, each by name, and nothing else.
  const withoutInherit = nightly.replace('    secrets: inherit\n', '');
  const handed = [...withoutInherit.matchAll(/^ {6}([A-Z_]+): \$\{\{ secrets\.([A-Z_]+) \}\}$/gm)]
    .map(([, key, secret]) => `${key}=${secret}`);
  assert.deepEqual(handed.sort(), [
    // once for the GitCode upload, once for the OBS archive that edits its note
    'GITCODE_TOKEN=GITCODE_TOKEN',
    'GITCODE_TOKEN=GITCODE_TOKEN',
    'OBS_ACCESS_KEY_ID=OBS_ACCESS_KEY_ID',
    'OBS_SECRET_ACCESS_KEY=OBS_SECRET_ACCESS_KEY',
  ]);
  assert.doesNotMatch(withoutInherit.replace(/^ {6}[A-Z_]+: \$\{\{ secrets\.[A-Z_]+ \}\}$/gm, ''),
    /\$\{\{ secrets\./);
});

test('stamp, gate, external ST and report obey the nightly guard', () => {
  const stamp = jobBlock(nightly, 'stamp');
  const gate = jobBlock(nightly, 'gate');
  const external = jobBlock(nightly, 'st-external');
  const report = jobBlock(nightly, 'report');
  assert.match(stamp, /needs: guard\n    if: needs\.guard\.outputs\.run == 'true'/);
  assert.match(stamp, /date=\$\(TZ=Asia\/Shanghai date \+%Y%m%d\)/);
  assert.match(stamp, /version=nightly-\$\{date\}-\$\{GITHUB_SHA::7\}/);
  assert.match(gate, /needs: \[guard, stamp\]\n    if: needs\.guard\.outputs\.run == 'true'/);
  assert.match(gate, /profile: daily/);
  assert.match(gate, /release-version: \$\{\{ needs\.stamp\.outputs\.version \}\}/);
  assert.match(external, /needs: \[guard, stamp\]\n    if: needs\.guard\.outputs\.run == 'true'/);
  assert.match(report, /needs: \[guard, stamp, gate, st-external, desktop-native, publish-gitcode, publish-obs\]\n    if: always\(\) && needs\.guard\.outputs\.run == 'true'/);
  assert.match(report, /OBS_RESULT: \$\{\{ needs\.publish-obs\.result \}\}/);
  assert.match(report, /\[\[ "\$\{RESULT\}" == "success" && "\$\{EXTERNAL_ST_RESULT\}" == "success" \]\]/);
});

test('the native Desktop journeys run every night and are reported without gating the upload', () => {
  const native = jobBlock(nightly, 'desktop-native');
  assert.match(native, /needs: \[guard, stamp\]\n    if: needs\.guard\.outputs\.run == 'true'\n    uses: \.\/\.github\/workflows\/desktop-native-e2e\.yml\n/);
  const report = jobBlock(nightly, 'report');
  assert.match(report, /NATIVE_DESKTOP_RESULT: \$\{\{ needs\.desktop-native\.result \}\}/);
  assert.match(report, /Native Desktop E2E \(Windows and macOS\): \*\*\$\{NATIVE_DESKTOP_RESULT\}\*\*/);
  // Report-only, said twice: the upload does not wait for it, and a failed
  // native run does not fail the night. Flipping either is a maintainer
  // decision made in nightly.yml, and this is where it shows.
  const publish = jobBlock(nightly, 'publish-gitcode');
  assert.ok(!publish.includes('desktop-native'), 'the upload must not depend on the native Desktop journeys yet');
  const verdict = report.split("\n").find(line => line.includes('[[ "${RESULT}"'));
  assert.ok(!verdict.includes("NATIVE_DESKTOP_RESULT"), "a failed native run must not fail the night yet");
});

test('the GitCode upload runs on the schedule, on request, and behind the gate', () => {
  // A dispatch starts from off: mirroring puts binaries on a public download
  // page, and a dispatch is a person choosing to build.
  assert.match(nightly, /push-to-gitcode:\n\s+description: .*\n\s+type: boolean\n\s+default: false/);
  // A schedule carries no inputs at all, so the event is the only thing that can
  // turn it on there; the decide step is what reads the event.
  const stamp = jobBlock(nightly, 'stamp');
  assert.match(stamp, /publish: \$\{\{ steps\.decide\.outputs\.publish \}\}/);
  assert.match(stamp, /INPUT_PUBLISH: \$\{\{ inputs\['push-to-gitcode'\] \}\}/);
  assert.match(stamp, /if \[\[ "\$\{EVENT\}" == "schedule" \]\]; then\n\s+publish=true\n\s+sign_macos=true/,
    'a scheduled night has to mirror by itself: no input exists to ask it to');
  const publish = jobBlock(nightly, 'publish-gitcode');
  // Both halves of the gate, not just the build. A download page cannot take a
  // binary back, so a nightly whose own external ST failed must not reach one.
  assert.match(publish, /needs: \[guard, stamp, gate, st-external\]\n/);
  assert.match(publish, /if: \$\{\{ needs\.stamp\.outputs\.publish == 'true' && needs\.guard\.outputs\.run == 'true' && needs\.gate\.result == 'success' && needs\.st-external\.result == 'success' \}\}/);
  assert.match(publish, /uses: \.\/\.github\/workflows\/publish-gitcode\.yml/);
  // A nightly has no version of its own to release: it writes the date-labelled
  // daily release and the date it was stamped with, never a versioned one.
  assert.match(publish, /gitcode-tag: daily\n/);
  assert.match(publish, /build-label: \$\{\{ needs\.stamp\.outputs\.date \}\}/);
  assert.match(publish, /require-unified-version: false/);
  // A nightly writes the release's own names, the same a Package build of that
  // date writes: no qualifier, no `nightly` in the published file names.
  assert.ok(!publish.includes("artifact-qualifier"), 'the nightly must not prefix the published names');
  // The unsigned suffix follows whether this run signed. A constant here would
  // mislabel a signed DMG (or reserve the signed name for a build that never
  // signed it), so the value has to be an expression over the run's decision.
  assert.match(publish, /macos-dmg-unsigned: \$\{\{ needs\.stamp\.outputs\.sign_macos != 'true' \}\}/,
    "the DMG name must follow the run's signing decision, not a constant");
});

test('the OBS archive runs after the GitCode upload, and points the daily table at OBS', () => {
  // OBS is an archive, not a second download page with a switch of its own: a
  // night that mirrored is a night that archives, and a night that did not
  // mirror has no rows for this build to repoint. The GitCode upload is what
  // writes the night's rows, so the archive has to follow it, not race it.
  const obs = jobBlock(nightly, 'publish-obs');
  assert.match(obs, /needs: \[guard, stamp, gate, st-external, publish-gitcode\]\n/);
  assert.match(obs, /if: \$\{\{ needs\.stamp\.outputs\.publish == 'true' && needs\.guard\.outputs\.run == 'true' && needs\.gate\.result == 'success' && needs\.st-external\.result == 'success' && needs\.publish-gitcode\.result == 'success' \}\}/);
  assert.match(obs, /uses: \.\/\.github\/workflows\/publish-obs\.yml/);
  // The same label and the same DMG name the GitCode upload used: the archive
  // holds the release's own names, and a night that did not sign says so.
  assert.match(obs, /kind: daily\n/);
  assert.match(obs, /build-label: \$\{\{ needs\.stamp\.outputs\.date \}\}/);
  assert.match(obs, /gitcode-tag: daily\n/);
  assert.match(obs, /github-tag: daily\n/);
  assert.match(obs, /require-unified-version: false/);
  assert.match(obs, /macos-dmg-unsigned: \$\{\{ needs\.stamp\.outputs\.sign_macos != 'true' \}\}/);
  // Editing the body of the `daily` release on GitHub is the only write.
  assert.match(obs, /permissions:\n(?:      #.*\n)*      contents: write/);
});

test('the macOS signing choice is on for the schedule, off for a dispatch, and reaches the build', () => {
  // Off for a dispatch: the signed chain needs the repo's Developer ID and
  // notary secrets and adds ~35-45 min of codesign and notarization to the
  // macOS job, so a dispatch pays it only when it asks.
  assert.match(nightly, /sign-macos:\n\s+description: .*\n\s+type: boolean\n\s+default: false/);
  // On for a scheduled night, which has no inputs to ask with.
  const stamp = jobBlock(nightly, 'stamp');
  assert.match(stamp, /sign_macos: \$\{\{ steps\.decide\.outputs\.sign_macos \}\}/);
  assert.match(stamp, /if \[\[ "\$\{EVENT\}" == "schedule" \]\]; then\n\s+publish=true\n\s+sign_macos=true/,
    'a scheduled night has to sign by itself: no input exists to ask it to');
  assert.match(stamp, /INPUT_SIGN: \$\{\{ inputs\['sign-macos'\] \}\}/);
  // It has to reach the reusable workflow as a boolean, or the decision is
  // decoration: `needs.*.outputs.*` is a string and ci.yml declares the input
  // as `type: boolean`, so the raw form makes the Gate job fail to start.
  const gate = jobBlock(nightly, 'gate');
  assert.match(gate, /macos-signed: \$\{\{ needs\.stamp\.outputs\.sign_macos == 'true' \}\}/,
    'the boolean input must receive a comparison, not the output string');
  assert.doesNotMatch(gate, /macos-signed: \$\{\{ needs\.stamp\.outputs\.sign_macos \}\}/,
    'the raw output is a string, so the Gate workflow_call never starts');
  // ci.yml must declare it and hand it to the policy step: macos_signed is the
  // only thing the macOS job reads to decide whether it signs.
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.match(jobBlock(ci, 'policy'), /CI_REQUESTED_MACOS_SIGN: \$\{\{ inputs\['macos-signed'\] \}\}/);
  assert.match(ci, /\n      macos-signed:\n        description: >-\n[\s\S]*?\n        type: boolean\n        default: false/);
});
