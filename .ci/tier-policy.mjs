// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { backendName } from '../test/support/tagged/execution.mjs';
import { changedPaths, documentationOnly } from './changed-paths.mjs';
import { assessVersionChange, VERSION_FILE, versionOf } from './release-version.mjs';

import { webUiStSelection } from './web-ui-st.mjs';

const distributionProfiles = ['pr', 'daily', 'release'];
const desktopSharedTestFiles = new Set([
  'apps/desktop/e2e/fixtures.ts',
  'apps/desktop/e2e/playwright.config.ts',
  'apps/desktop/e2e-real/support.ts',
  'apps/desktop/e2e-real/playwright.config.ts',
]);
const desktopProfiles = ['daily', 'release'];
// One entry per dispatch choice. The name states the target and, for macOS,
// whether the build is Developer ID signed and notarized, so nobody has to
// infer "signed" from a separate option or from which combination was picked.
//
// `runner-sea` exists so Windows no longer rides on `binary`: the Node SEA
// artifacts are Linux-only (build-binary.mjs resolveSeaRuntimePlan throws off
// Linux), and the Windows installer refuses to build without both
// `services/runner/dist/sea/linux-*` files. Before this split the `binary` job
// produced them as a side effect, which forced every Windows dispatch to also
// ship two Linux binaries. The job now builds the SEA pair on its own.
const packageTargets = new Map([
  ['Linux', { jobs: ['binary'], macosSigned: false }],
  ['Windows', { jobs: ['runner-sea', 'windows-desktop'], macosSigned: false }],
  // Ad-hoc signed, not notarized: for build verification, not distribution.
  ['MacUnsigned', { jobs: ['macos-desktop'], macosSigned: false }],
  // Developer ID sign + notarize via the SD_MAC_* repo secrets. Adds ~35-45 min
  // of codesign + notary wait on a macOS runner, so it is never a default.
  ['MacSigned', { jobs: ['macos-desktop'], macosSigned: true }],
  ['All-Unsigned', { jobs: ['binary', 'runner-sea', 'windows-desktop', 'macos-desktop'], macosSigned: false }],
  // A single dispatch that produces distributable installers; needs the
  // SD_MAC_* secrets or the macOS job fails its preflight.
  ['All-Signed', { jobs: ['binary', 'runner-sea', 'windows-desktop', 'macos-desktop'], macosSigned: true }],
]);
const defaultPackageTarget = 'Windows';
const testJobs = ['ut', 'st', 'e2e-plan', 'e2e', 'desktop-mocked', 'real-merge', 'real-scheduled'];
const distributionJobs = ['binary', 'docker', 'runner-sea', 'windows-desktop', 'macos-desktop'];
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
  backend = 'jiuwenswarm',
  paths = null,
  packagePlatform = defaultPackageTarget,
  { selfHostedMergeQueue = false, trustedPr = false } = {},
) {
  if (!['pr', 'merge', 'daily', 'release', 'package'].includes(requested)) throw new Error(`Unknown CI profile: ${requested}`);
  // A fork cannot obtain credentials by changing a profile input. Queue
  // candidates always receive L3, even when there is just one queued PR.
  const profile = event === 'pull_request' ? 'pr' : event === 'merge_group' ? 'merge' : requested;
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
  const target = packaging ? packageTargets.get(packagePlatform) : null;
  if (packaging && !target) {
    throw new Error(`Unknown package target: ${packagePlatform} (choose one of ${[...packageTargets.keys()].join(', ')})`);
  }
  const selected = target?.jobs ?? [];
  const docs_only = !packaging && ['pull_request', 'push', 'merge_group'].includes(event) && documentationOnly(paths);
  // Shared harness changes require the full mocked suite even in PRs.
  const fullDesktop = profile !== 'pr' || paths?.some(path => desktopSharedTestFiles.has(path));
  const desktopChangedSpecs = profile === 'pr' ? paths?.filter(path =>
    /^apps\/desktop\/e2e\/[\w-]+\.spec\.ts$/u.test(path) && existsSync(path)) : [];
  const desktop_specs = packaging || docs_only ? 'none' : fullDesktop ? 'all'
    : desktopChangedSpecs?.length ? JSON.stringify([...new Set(desktopChangedSpecs)].sort()) : 'none';
  const web_ui_st_specs = packaging || docs_only || profile !== 'pr' ? 'none' : webUiStSelection(paths);
  const distribution = distributionProfiles.includes(profile);
  const desktop = desktopProfiles.includes(profile);
  return {
    profile, backend: backendName(backend), test_layers: !packaging,
    desktop_specs, web_ui_st_specs,
    mocked: !packaging && (profile !== 'pr' || web_ui_st_specs !== 'none'), real: !packaging && profile !== 'pr',
    package_platform: packaging ? packagePlatform : '',
    macos_signed: packaging && target.macosSigned === true,
    binary: distribution || selected.includes('binary'), distribution,
    runner_sea: desktop || selected.includes('windows-desktop'),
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
  };
}

export function gate(profile, needs) {
  if (profile === 'package') {
    const platform = needs.policy?.outputs?.package_platform;
    const target = packageTargets.get(platform);
    if (!target) return [`policy: invalid or missing package target (${platform ?? 'missing'})`];
    const selected = target.jobs;
    const required = ['policy', 'l1', ...selected];
    const inactive = [...testJobs, ...distributionJobs.filter(name => !selected.includes(name))];
    return [
      ...required.filter(name => needs[name]?.result !== 'success')
        .map(name => `${name}: ${needs[name]?.result ?? 'missing'}`),
      ...inactive.filter(name => needs[name]?.result !== 'skipped')
        .map(name => `${name}: expected skipped in package/${platform} policy`),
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
  const expectsDesktop = profile !== 'pr' || (needs.policy?.outputs?.desktop_specs ?? 'none') !== 'none';
  if (expectsDesktop) required.push('desktop-mocked');
  const realJob = profile === 'merge' ? 'real-merge' : profile === 'pr' ? null : 'real-scheduled';
  if (realJob) required.push(realJob);
  // Linux and Docker distributions run on PRs and nightly/release. Both
  // desktop installers are required for nightly and release gates.
  if (distributionProfiles.includes(profile)) required.push('binary', 'docker');
  // The SEA pair is only an input to the Windows installer, so it follows that
  // installer's profile rather than the Linux distribution one.
  if (desktopProfiles.includes(profile)) required.push('runner-sea', 'windows-desktop', 'macos-desktop');
  const problems = required.filter(name => needs[name]?.result !== 'success').map(name => `${name}: ${needs[name]?.result ?? 'missing'}`);
  // A scheduled job may not quietly run (or fail) outside the selected policy.
  const inactive = ['real-merge', 'real-scheduled'].filter(name => name !== realJob);
  if (profile === 'pr') {
    if (!expectsWeb) inactive.push('e2e-plan', 'e2e');
    if (!expectsDesktop) inactive.push('desktop-mocked');
  }
  if (!distributionProfiles.includes(profile)) inactive.push('binary', 'docker');
  if (!desktopProfiles.includes(profile)) inactive.push('runner-sea', 'windows-desktop', 'macos-desktop');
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
    } catch { /* Unreadable event data keeps the full profile. */ }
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
      process.env.CI_REQUESTED_BACKEND || 'jiuwenswarm',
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
