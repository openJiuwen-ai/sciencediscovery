// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { backendName } from '../test/support/tagged/execution.mjs';
import { changedPaths, documentationOnly } from './changed-paths.mjs';
import { assessVersionChange, VERSION_FILE, versionOf } from './release-version.mjs';

import { webUiStSelection } from './web-ui-st.mjs';
import { selectDesktopSt, selectLegacySt } from './st-selection.mjs';
import inventory from '../test/st-case-registry/st-inventory.json' with { type: 'json' };
import assignments from '../test/st-case-registry/st-branch-map.json' with { type: 'json' };

const distributionProfiles = ['pr', 'daily', 'release'];
const desktopProfiles = ['daily', 'release'];
const packageJobs = new Map([
  ['linux-windows', ['binary', 'windows-desktop']],
  ['macos', ['macos-desktop']],
  // Same jobs as 'macos' but routes the macos-desktop job into the signed +
  // notarized mode (SD_MAC_SIGN=1, Developer ID + notary via repo secrets).
  // Opt-in dispatch profiles: the signed chain adds ~35-45 min of codesign +
  // notarization on a 10x-rate macOS runner, so it is never the default.
  ['macos-signed', ['macos-desktop']],
  // 'all' covers every target and routes macOS through the signed + notarized
  // mode, so one dispatch produces distributable installers. This requires the
  // SD_MAC_* repo secrets, otherwise the macOS job fails its preflight.
  ['all', ['binary', 'windows-desktop', 'macos-desktop']],
]);
const testJobs = ['ut', 'st', 'st-legacy', 'desktop-system', 'st-real', 'e2e-plan', 'e2e', 'desktop-mocked', 'real-merge', 'real-scheduled'];
const distributionJobs = ['binary', 'docker', 'windows-desktop', 'macos-desktop'];
export const SELF_HOSTED_RUNNER = Object.freeze(['self-hosted', 'Linux', 'X64', 'sciencediscovery']);
export const SELF_HOSTED_LIGHT_RUNNER = Object.freeze(['self-hosted', 'Linux', 'X64', 'sciencediscovery-light']);
// Trusted pull requests use a disjoint pool so PR runs never share
// `/runner-state` or `/ci-cache` with the merge-queue pools.
export const SELF_HOSTED_PR_RUNNER = Object.freeze(['self-hosted', 'Linux', 'X64', 'sciencediscovery-pr']);
export const TRUSTED_PR_ASSOCIATIONS = Object.freeze(['OWNER', 'MEMBER', 'COLLABORATOR']);

/**
 * Whether a pull_request event may run on the self-hosted PR pool.
 *
 * All three must hold, otherwise the PR stays on GitHub-hosted runners:
 * - the author is an owner, member or collaborator of this repository;
 * - the head branch lives in the author's own fork (or this repository when
 *   the author owns it), not in somebody else's fork;
 * - the push that triggered this run was made by the author. A collaborator
 *   of the author's fork, or a maintainer editing the branch, pushes as
 *   another actor and drops the run back to hosted runners.
 *
 * Anything missing (a deleted head fork, an unreadable event) is untrusted.
 */
export function pullRequestTrust(payload, actor) {
  const pr = payload?.pull_request;
  const author = pr?.user?.login;
  if (typeof author !== 'string' || !author) return { trusted: false, reason: 'no pull request author in the event' };
  if (!TRUSTED_PR_ASSOCIATIONS.includes(pr.author_association)) {
    return { trusted: false, reason: `author association ${pr.author_association ?? 'missing'} is not ${TRUSTED_PR_ASSOCIATIONS.join('/')}` };
  }
  const headOwner = pr.head?.repo?.owner?.login;
  if (headOwner !== author) return { trusted: false, reason: `head repository owner ${headOwner ?? 'missing'} is not the author ${author}` };
  if (actor !== author) return { trusted: false, reason: `triggering actor ${actor || 'missing'} is not the author ${author}` };
  return { trusted: true, reason: `${author} (${pr.author_association}) pushed to their own fork` };
}

export function route(
  event,
  requested = 'pr',
  backend = 'hyperbot',
  paths = null,
  packagePlatform = 'linux-windows',
  { selfHostedMergeQueue = false, trustedPr = false, desktopSpecFiles, signMacos = false, skipTests: requestedSkipTests = false } = {},
) {
  if (!['pr', 'merge', 'daily', 'release', 'package'].includes(requested)) throw new Error(`Unknown CI profile: ${requested}`);
  // A fork cannot obtain credentials by changing a profile input. Queue
  // candidates always receive L3, even when there is just one queued PR.
  const profile = event === 'pull_request' ? 'pr' : event === 'merge_group' ? 'merge' : requested;
  // Verification branch only: keep the distribution builds, skip every test
  // job. Clamped to the profiles that build desktop installers, like signing.
  const skipTests = requestedSkipTests === true && desktopProfiles.includes(profile);
  // Self-hosted Docker runners are strictly limited to trusted merge_group runs
  // when explicitly opted in via the CI_SELF_HOSTED_MERGE_QUEUE repo variable.
  const self_hosted_merge_queue = event === 'merge_group' && selfHostedMergeQueue === true;
  // Trusted pull requests route directly without a repo variable: GitHub
  // blanks out `vars.*` on pull_request events from forks.
  const self_hosted_pr = event === 'pull_request' && trustedPr === true;
  const self_hosted = self_hosted_merge_queue || self_hosted_pr;
  const pool = mergeQueueRunner => JSON.stringify(
    self_hosted_merge_queue ? mergeQueueRunner : self_hosted_pr ? SELF_HOSTED_PR_RUNNER : 'ubuntu-latest');
  const ut_runner = pool(SELF_HOSTED_RUNNER);
  const light_runner = pool(SELF_HOSTED_LIGHT_RUNNER);
  const packaging = profile === 'package';
  const selected = packaging ? packageJobs.get(packagePlatform) : [];
  if (!selected) throw new Error(`Unknown package platform: ${packagePlatform}`);
  const docs_only = !packaging && ['pull_request', 'push', 'merge_group'].includes(event) && documentationOnly(paths);
  const usesDiff = ['pull_request', 'merge_group'].includes(event) && paths !== null;
  const stPaths = packaging || docs_only ? [] : usesDiff ? paths : null;
  const { mocked: desktop_specs, system } = selectDesktopSt(stPaths, desktopSpecFiles);
  const stSuites = selectLegacySt(stPaths, inventory.entries, assignments);
  const desktop_ui_st = !docs_only && !skipTests && ['merge', 'daily', 'release'].includes(profile);
  const web_ui_st_specs = packaging || docs_only || skipTests || profile !== 'pr' ? 'none' : webUiStSelection(paths);
  const distribution = distributionProfiles.includes(profile);
  const desktop = desktopProfiles.includes(profile);
  const selectedBackend = backendName(backend);
  // The shipped Docker image uses JiuwenSwarm and has its own distribution
  // contract, independent of the backend selected for the E2E cases.
  // A signed desktop build needs the Developer ID and notary credentials, and
  // only the repo holds them. `desktop` is the clamp: a pull_request or
  // merge_group event is routed to pr/merge above, where desktop is false, so
  // asking for a signed build on a fork PR cannot switch the credential chain
  // on. A package build keeps its platform-driven answer (macos-signed / all),
  // which is how Package has always signed.
  const macos_signed = packaging
    ? packagePlatform === 'macos-signed' || packagePlatform === 'all'
    : signMacos === true && desktop;
  return {
    profile, backend: selectedBackend, test_layers: !packaging && !skipTests,
    desktop_specs: skipTests ? 'none' : desktop_specs, desktop_ui_st, web_ui_st_specs,
    st_paths: skipTests ? '[]' : JSON.stringify(stPaths),
    st_suites: skipTests ? '[]' : JSON.stringify(stSuites),
    desktop_system: skipTests ? '[]' : JSON.stringify(system),
    mocked: !packaging && !skipTests && (profile !== 'pr' || web_ui_st_specs !== 'none'),
    real: !packaging && !skipTests && profile !== 'pr',
    skip_tests: skipTests,
    package_platform: packaging ? packagePlatform : '',
    macos_signed,
    binary: distribution || selected.includes('binary'), distribution, docker: distribution,
    windows_desktop: desktop || selected.includes('windows-desktop'),
    macos_desktop: desktop || selected.includes('macos-desktop'), docs_only,
    self_hosted_merge_queue, self_hosted_pr, self_hosted, ut_runner, light_runner,
  };
}

/**
 * A version bump is a release change (#1254).
 *
 * Kept here because the policy job is the only one that checks out the pull
 * request's history: the version it moved *from* lives in a commit a shallow
 * clone does not have. The rule itself is `release-version.mjs`, and its cases
 * run in the UT slice with the rest of `.ci`.
 *
 * Only a pull request is checked. A push to `main` and the merge queue re-verify
 * a commit whose pull request already answered this.
 */
export function versionProblems({ baseVersion, event, headVersion, title }) {
  if (event !== 'pull_request') return [];
  const verdict = assessVersionChange({ baseVersion, headVersion, title });
  return verdict.ok ? [] : [verdict.reason];
}

/**
 * Reads what `versionProblems` needs from this checkout.
 *
 * The readers and Git command are injectable so a case can drive this without
 * a repository and pin which commit held the previous version.
 */

export function versionProblemsFromEvent({
  event,
  payload,
  git = args => execFileSync('git', args, { encoding: 'utf8' }),
  readFile = path => readFileSync(path, 'utf8'),
  showFile = (sha, path) => git(['show', `${sha}:${path}`]),
}) {
  if (event !== 'pull_request') return [];
  const head = payload?.pull_request?.head?.sha;
  if (typeof head !== 'string' || !/^[a-f\d]{40}$/i.test(head)) {
    throw new Error('release version: the event carries no usable pull_request.head.sha');
  }
  // checkout checks out the synthetic PR merge, whose first parent is the
  // target revision actually used. The event's base.sha can predate that merge;
  // comparing it to the checkout would attribute main's release to this PR.
  // Verify the other parent before trusting this relationship, so a raw branch
  // checkout or a different candidate cannot silently bypass the version gate.
  const [, base, mergedHead, ...extraParents] = git(['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(/\s+/u);
  if (!base || !/^[a-f\d]{40}$/i.test(base) || mergedHead !== head || extraParents.length) {
    throw new Error('release version: checkout must be a two-parent PR merge with pull_request.head.sha as its second parent');
  }
  const headVersion = versionOf(readFile(VERSION_FILE));
  const baseVersion = versionOf(showFile(base, VERSION_FILE));
  if (headVersion === baseVersion) return [];
  return versionProblems({
    baseVersion,
    event,
    headVersion,
    title: payload?.pull_request?.title ?? '',
  });
}

/** Routing switches for `route` from the job environment and event payload. */
export function routingOptions(env, payload) {
  const trust = pullRequestTrust(payload, env.GITHUB_ACTOR);
  return {
    selfHostedMergeQueue: env.CI_SELF_HOSTED_MERGE_QUEUE === 'true',
    trustedPr: trust.trusted,
    trustReason: trust.reason,
    // A dispatch asks for the signed chain; route() still clamps it to the
    // profiles that build a desktop installer at all.
    signMacos: env.CI_REQUESTED_MACOS_SIGN === 'true',
    // A verification dispatch keeps the distribution builds and skips the
    // test jobs; route() clamps it the same way.
    skipTests: env.CI_SKIP_TESTS === 'true',
  };
}

export function gate(profile, needs) {
  if (profile === 'package') {
    const platform = needs.policy?.outputs?.package_platform;
    const selected = packageJobs.get(platform);
    if (!selected) return [`policy: invalid or missing package platform (${platform ?? 'missing'})`];
    const required = ['policy', 'l1', ...selected];
    const inactive = [...testJobs, ...distributionJobs.filter(name => !selected.includes(name))];
    return [
      ...required.filter(name => needs[name]?.result !== 'success')
        .map(name => `${name}: ${needs[name]?.result ?? 'missing'}`),
      ...inactive.filter(name => needs[name]?.result !== 'skipped')
        .map(name => `${name}: expected skipped in package/${platform} policy`),
    ];
  }
  if (needs.policy?.outputs?.skip_tests === 'true') {
    // Verification mode: every test job is skipped, the distribution builds
    // still run and are the only jobs that must succeed.
    const required = ['policy', 'l1'];
    if (distributionProfiles.includes(profile)) required.push('binary', 'docker');
    if (desktopProfiles.includes(profile)) required.push('windows-desktop', 'macos-desktop');
    const inactive = ['ut', 'st', 'st-legacy', 'st-real', 'e2e-plan', 'e2e', 'desktop-mocked', 'desktop-system', 'real-merge', 'real-scheduled'];
    for (const name of ['binary', 'docker', 'windows-desktop', 'macos-desktop']) {
      if (!required.includes(name)) inactive.push(name);
    }
    return [
      ...required.filter(name => needs[name]?.result !== 'success')
        .map(name => `${name}: ${needs[name]?.result ?? 'missing'}`),
      ...inactive.filter(name => needs[name]?.result !== 'skipped')
        .map(name => `${name}: expected skipped in ${profile} skip-tests policy`),
    ];
  }
  if (needs.policy?.outputs?.docs_only === 'true') {
    const problems = ['policy', 'l1'].filter(name => needs[name]?.result !== 'success')
      .map(name => `${name}: ${needs[name]?.result ?? 'missing'}`);
    for (const name of [...testJobs, ...distributionJobs]) {
      if (needs[name]?.result !== 'skipped') problems.push(`${name}: expected skipped for documentation-only changes`);
    }
    return problems;
  }
  const required = ['policy', 'l1', 'ut', 'st'];
  const expectsWeb = profile !== 'pr' || (needs.policy?.outputs?.web_ui_st_specs ?? 'none') !== 'none';
  if (expectsWeb) required.push('e2e-plan', 'e2e');
  const optional = new Map([
    ['desktop-mocked', needs.policy?.outputs?.desktop_ui_st === 'true' || needs.policy?.outputs?.desktop_specs !== 'none'],
    ['st-legacy', needs.policy?.outputs?.st_suites !== '[]'],
    ['desktop-system', needs.policy?.outputs?.desktop_system !== '[]'],
  ]);
  for (const [job, selected] of optional) if (selected) required.push(job);
  const realJob = profile === 'merge' ? 'real-merge' : profile === 'pr' ? null : 'real-scheduled';
  if (realJob) required.push(realJob);
  const scheduled = desktopProfiles.includes(profile);
  if (scheduled) required.push('st-real');
  // Linux and Docker distributions run on PRs and nightly/release. Both
  // desktop installers are required for nightly and release gates.
  if (distributionProfiles.includes(profile)) required.push('binary', 'docker');
  if (scheduled) required.push('windows-desktop', 'macos-desktop');
  const problems = required.filter(name => needs[name]?.result !== 'success').map(name => `${name}: ${needs[name]?.result ?? 'missing'}`);
  // A scheduled job may not quietly run (or fail) outside the selected policy.
  const inactive = ['real-merge', 'real-scheduled'].filter(name => name !== realJob);
  if (!scheduled) inactive.push('st-real', 'windows-desktop', 'macos-desktop');
  for (const [job, selected] of optional) if (!selected) inactive.push(job);
  if (profile === 'pr') {
    if (!expectsWeb) inactive.push('e2e-plan', 'e2e');
  }
  if (!distributionProfiles.includes(profile)) inactive.push('binary', 'docker');
  for (const name of inactive) {
    if (needs[name]?.result !== 'skipped') problems.push(`${name}: expected skipped in ${profile} policy`);
  }
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'gate') {
    const problems = gate(process.env.CI_PROFILE, JSON.parse(process.env.CI_JOB_RESULTS));
    if (problems.length) throw new Error(`CI gate failed: ${problems.join('; ')}`);
    console.log(`PASS: ${process.env.CI_PROFILE} at ${process.env.GITHUB_SHA}`);
  } else {
    let paths = null;
    let event = {};
    try {
      event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
      paths = changedPaths(process.env.GITHUB_EVENT_NAME, event, { enabled: process.env.CI_DIFF_ENABLED === 'true' });
    } catch { /* Scheduled and manual runs can operate without event data. */ }
    if (process.env.CI_DIFF_ENABLED === 'true' && ['pull_request', 'merge_group'].includes(process.env.GITHUB_EVENT_NAME) && paths === null) {
      throw new Error('CI policy could not resolve the PR or merge queue diff for affected ST selection');
    }
    // Before anything is selected: a version bump that is not a release change
    // fails the policy job, and every job downstream depends on it.
    const version = versionProblemsFromEvent({ event: process.env.GITHUB_EVENT_NAME, payload: event });
    if (version.length) throw new Error(`CI policy failed: ${version.join('; ')}`);
    // Said out loud even when it passes: a gate that is only visible on failure
    // can be half-wired and still look green (#1254).
    if (process.env.GITHUB_EVENT_NAME === 'pull_request') {
      console.log(`release version OK: ${VERSION_FILE} at ${versionOf(readFileSync(VERSION_FILE, 'utf8'))}`);
    }
    const routing = routingOptions(process.env, event);
    const result = route(
      process.env.GITHUB_EVENT_NAME,
      process.env.CI_REQUESTED_PROFILE || 'pr',
      process.env.CI_REQUESTED_BACKEND || 'hyperbot',
      paths,
      process.env.CI_REQUESTED_PACKAGE_PLATFORM || undefined,
      routing,
    );
    if (process.env.GITHUB_EVENT_NAME === 'pull_request') {
      console.log(`self-hosted PR routing: ${result.self_hosted_pr ? 'ON' : 'OFF'} (${routing.trustReason})`);
    }
    for (const [key,value] of Object.entries(result)) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
  }
}
