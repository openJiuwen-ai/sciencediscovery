# Contributing to ScienceDiscovery

Thanks for your interest in contributing. This document covers the development setup, the test commands, and the end-to-end environment. For what the project is and how to run it, start with the [README](README.md).

## Prerequisites

Everything listed under [README → Requirements](README.md#requirements): Linux x86_64/aarch64 or macOS x64/arm64, Node.js 22.19+, pnpm 11.1.2, Python 3, uv 0.9+, and Git. Linux additionally needs Bubblewrap 0.6+ (0.8+ recommended); macOS uses the built-in `/usr/bin/sandbox-exec` Seatbelt launcher.

Run the stack once before running the full check suite — the API agent-path tests spawn the gateway and need its Python environment:

```bash
./scripts/start-stack.sh --mode local   # provisions .sciencediscovery-data/envs/{gateway,paper}
```

Alternatively, provide a standalone `services/gateway/.venv`.

The agent loop runs on [JiuwenSwarm](https://gitcode.com/openJiuwen/jiuwenswarm); set it up once before working on
anything agent-path related — a chat turn, tools, permissions, skills, or context assembly:

```bash
scripts/jiuwenswarm.sh setup                          # once: clone the pinned tag, install it, create the instance
./scripts/start-stack.sh --mode local --jiuwenswarm    # starts JiuwenSwarm if needed, then the stack
```

See the [launcher CLI reference](docs/en/reference/cli.md) for launch options and
[JiuwenSwarm migration status](docs/en/reference/jiuwenswarm-migration-status.md) for backend support.

## Development commands

```bash
pnpm test:shared  # freeze and run the combined tagged L1, UT, and ST plan
pnpm test:list    # freeze and print that plan without running a single test body
pnpm ci:e2e       # Desktop mocked browser suite
pnpm test:policy  # what each CI profile selects, as the dimensions themselves
pnpm check        # typecheck, paper tests, build, and package unit tests
pnpm test         # build + recursive package unit tests
pnpm smoke        # build + @sciencediscovery/api unit tests only
pnpm paper:setup  # locked PDF parser venv (project-local; app runtime uses .sciencediscovery-data/envs/paper)
pnpm paper:test   # PDF extraction tests
pnpm dev          # API watch (after build; does not start runner/gateway by itself)
pnpm --filter @sciencediscovery/desktop dev  # Desktop hot reload on 5174, proxy to 4310
```

Test sources are not part of the product build. `tsconfig.base.json` excludes
`**/*.test.ts` and `**/*.test.tsx`, so no package compiles a test into `dist/`
and the Docker image needs nothing from `test/`. They are still type-checked:
the root `tsconfig.tests.json` owns exactly those files, and `pnpm typecheck`
runs it after the per-package pass. A package's own `pnpm test` therefore runs
the sources, `node --import tsx --test "src/**/*.test.ts"`, and the quotes have
to stay — Node's test runner does that matching itself, and a pattern the shell
ate would leave the command passing with nothing run.

### The runner D1 mount suite needs a scratch root outside the guard trees

`services/runner/src/directory-mounts.test.ts` passes every fixture it creates
through the same guards that validate a real host-directory grant, so the
directory its fixtures live in must be outside the denied roots (`/etc`,
`/var`, `/usr`, ...), the sandbox-reserved paths (`/tmp`, `/workspace`, ...)
and the account home running the tests. On a stock Linux dev box all of
`/tmp`, `$HOME` and often nothing else is writable, which is why the suite
picks a root the same way CI does and fails with one actionable message when
no candidate passes:

```bash
sudo mkdir -p /srv/sd-test-mounts && sudo chown "$(id -un):$(id -gn)" /srv/sd-test-mounts
pnpm --filter @sciencediscovery/runner test
```

Or point `SD_TEST_MOUNT_ROOT` at any writable directory outside those trees
(the variable is validated the same way — a value inside a guard tree is
refused with the same message, never silently accepted).

In CI, the UT job picks that root in the same order: `/srv/sd-test-mounts`
when it is already writable or passwordless `sudo` can create it (GitHub-hosted
runners and root containers), otherwise `${SD_CI_CACHE_DIR:-/ci-cache}/sd-test-mounts`
on self-hosted runners, which grant no `sudo` and keep `/srv` root-owned. The
step exports the chosen path as `SD_TEST_MOUNT_ROOT` and fails if neither is
writable, so the suite never runs without a valid root.

## Agent-loop smoke tests

Targeted adapter/integration smokes, not wired into `pnpm smoke`; run from the
repository root. These do not test the product startup and public client path,
so they are not E2E:

```bash
./test/api/run_m1_smoke.sh       # Node adapter (hermetic)
./test/api/run_real_smoke.sh     # live model → tool callbacks
```

Against a running JiuwenSwarm stack, `test/contract/jw-only/live.mjs` checks
what only that backend does — conversation continuity, todo planning, context
compression, history-restart:

```bash
./scripts/start-stack.sh --mode local --jiuwenswarm
node test/contract/jw-only/live.mjs
```

Desktop browser E2E: `pnpm ci:e2e` runs the isolated mocked Desktop suite. Credentialed smoke journeys use `CI_ALLOW_REAL=1 pnpm ci:e2e:real`.

## User-perspective E2E

E2E simulates how a user actually uses the product, from a recognizable goal
through its observable outcome. Browser, public HTTP API, CLI, and local-stack
journeys can all qualify. A type check, package test, direct call to an internal
function, or assertion that a request was merely sent cannot replace that
journey.

When changing user-observable behavior, add or improve the relevant journey
with the implementation; if an existing journey covers the changed contract,
identify and rerun it. Do not leave coverage to PR preparation. Run outcomes,
tool execution, queryable versioned state, artifacts, permissions and failure
feedback count even without a new page. Select success, failure, repeat,
cancellation and recovery scenarios according to the risk. Only changes with
no affected user-observable product path (such as documentation-only edits)
may report **E2E: not applicable**, with a reason. “Backend-only / no UI” is
not such a reason; unavailable prerequisites are BLOCKED, not an exemption.

### Desktop browser journeys (Playwright)

Desktop browser specs live in `apps/desktop/e2e` and `apps/desktop/e2e-real`.

The mocked suite serves the Vite app with a deterministic per-page API fixture.
The real suite uses an isolated API and Runner stack. Both suites share the
pinned Playwright installation in `.e2e`.

```bash
node test/sync-e2e.mjs --write
npm ci --prefix .e2e
node test/sync-e2e.mjs --link
pnpm --filter "@sciencediscovery/desktop^..." build
node .e2e/node_modules/playwright/cli.js install chromium
pnpm ci:e2e
```

Use `node .ci/run-desktop-e2e.mjs ui-st` for continuous Desktop UI-ST.
After building the full workspace and setting the real-model prerequisites,
run `CI_ALLOW_REAL=1 pnpm ci:e2e:real`. See [CI browser setup](.ci/README.md#desktop-browser-setup).
Each mode writes a frozen plan and a JSON report under `.ci-results` by default.

### API / CLI / local-stack journeys

Start the real product from the assigned worktree at the committed SHA, using
run-specific data, ports and service URLs:

```bash
./scripts/start-stack.sh --mode local
# Only when this SHA has already been built:
./scripts/start-stack.sh --mode local --no-build
```

These are alternative startup commands, not two stacks to launch together.
In a separate client terminal, set `E2E_BASE_URL` to this API and
`E2E_API_TOKEN` to its generated token. Verify API/Runner and other required
service health first. Follow the E2E skill's isolation table; do not reuse
another run's data or ports. An equivalent documented product entry point is
allowed when testing that entry, but directly constructing an internal server
or Agent in the test process is not equivalent.

Drive the supported HTTP API or documented CLI as a user would: for example,
create a Project/Session, submit a request, handle permission feedback, wait
for its Run to finish, retrieve the resulting artifact or queryable state,
and check the Session remains usable. Health alone or a successful submission
without the final outcome is not sufficient. UI changes still need browser
coverage; an API journey is not a substitute for layout/interaction assertions.

Keep reusable non-browser journey drivers in `test/api/`, with goal-based
names and an exact invocation documented beside the driver. Inspect the
chosen script before running it: this directory also contains the in-process
smokes above, and there is no universal non-browser E2E runner today. Add the
missing journey when needed rather than renaming a smoke or claiming the
browser CI command covers it.

Default to a journey-owned local stub model registered through the API;
real models/services require explicit opt-in and declared credentials/costs.
The browser's network guard does not intercept backend or CLI traffic.
Non-browser drivers declare the same E2E-META information and enforce their
own precondition gates. Write numbered user steps and a `report.md` containing
SHA, startup/driver commands, environment, expected/actual outcomes, verdict
(PASS/FAIL/BLOCKED), redacted API responses or CLI output/exit codes, and
failure evidence. Preserve reports for all outcomes; no page screenshots are
required for a non-browser journey. Clean up only this run's records/processes
after saving evidence. See the [E2E skill](.agents/skills/e2e-testing/SKILL.md#api--cli--local-stack-journeys)
for the full contract.

Integration/E2E tests under `test/` are **not** part of `pnpm check`.

## CI layers

The shared tagged plan has five cumulative tiers. `pnpm test:shared` runs
the default L1, UT, and ST selection. Desktop Playwright runs separately.

```bash
pnpm ci:l1    # static checks, without stack preparation
pnpm ci:ut    # category:ut excluding L1
pnpm ci:st    # category:st
pnpm ci:e2e   # Desktop mocked browser suite
```

The tagged selector freezes cases from their source declarations and
[profiles.mjs](test/support/tagged/profiles.mjs) before checking capabilities.
Each plan must execute all selected cases successfully. A missing required
capability fails preflight. See [the tagged migration notes](test/support/tagged/MIGRATION.md)
for external, real-model, NPU, and macOS cases.

Set writable result and scratch directories for local layer runs.

```bash
CI_RESULTS_DIR=.tmp/ci-results CI_RUNTIME_DIR=.tmp/ci-runtime pnpm ci:st
```

Tagged outputs include `plan.json`, `preflight.json`, and `summary.json` under
`<CI_RESULTS_DIR>/<layer>/tagged/` or `.test-runs/<slice>/` for raw local runs.
Desktop writes its own plan, Playwright report, and summary. Record API and
CLI journeys with their actual commands.

Coverage comes from the same run, never from a second one. `--coverage` makes a
layer record it while it executes the plan — `pnpm ci:ut -- --coverage` writes
it to `<CI_RESULTS_DIR>/ut/tagged/coverage/`, `ci:st` likewise — and
`pnpm coverage:report -- --layer ut=<dir> --layer st=<dir>` merges the layers
into `coverage/` without running anything. CI's Coverage job does exactly that
with the UT and ST jobs' uploads; see
[.ci/README.md](.ci/README.md#coverage-reporting).

Live and hardware layers (`ci:st:real`, `ci:st:npu) fail

closed behind their `CI_ALLOW_*` variables and are never part of a default
command. See [.ci/README.md](.ci/README.md) for the toolchain
image, the Docker invocation, and the tag catalog used to select cases
(`pnpm ci:tags`, `pnpm ci:list`, `pnpm ci:run`).

### The sandbox capability

UT is one layer. A test that drives a real bubblewrap sandbox declares
`sandbox:bubblewrap`, and the plan turns that tag into a preflight: a host that
cannot create the user namespaces bubblewrap needs fails the whole run instead
of quietly running the rest.

```bash
bwrap --ro-bind / / --dev /dev true && echo sandbox ok
```

On Ubuntu 24.04 a failure here is usually the AppArmor restriction on
unprivileged user namespaces:

```bash
sudo sysctl --write kernel.apparmor_restrict_unprivileged_userns=0
```

Every CI job that needs the sandbox clears it the same way before using it.

When you add a unit test it inherits the tags of the file it lives in. Two
rules keep that honest: a test may not depend on a capability it does not
declare, and an isolation assertion may not be weakened so a test can run
without the sandbox — isolation and the sandbox's `/workspace` view are the
point of those tests.

`services/runner/src/macos-seatbelt.test.ts` carries `os:macos`, so a Linux
plan does not contain it at all — it no longer skips itself at run time. To
exercise Seatbelt, run `pnpm --filter @sciencediscovery/runner test` natively on
macOS.

`.ci/ci-contract.mjs` is the guard behind `pnpm ci:catalog:check`. It fails when
a package's test file sits outside the shared runner's collection patterns and
so would be run by no layer at all, when a package has a test script but no test
file, when a layer runs something that is not a slice of the shared plan, or
when an entry point drifts off that slice. `pnpm ci:selftest` runs that guard's
own regression tests, and the UT layer runs it.

### What the pipeline covers

**GitHub Actions is the only CI, and it is the gate.** It runs on the pull
request and decides whether a change is ready. gitcode.com is a read-only
mirror: nothing runs there.

| Tier / profile | Trigger and added coverage |
| --- | --- |
| L1 | Every PR, including drafts, on open, update, reopen and ready for review: light static/catalog/document checks |
| L2 / `pr` | Non-draft PR opened, updated, reopened or marked ready for review, after L1: hermetic UT/ST and Linux binary/Docker distribution gates and Desktop checks selected by changed paths |
| L3 / `merge` | Reviewed PR enters merge queue: rerun L1/UT on group SHA, run full main `st` unless a verified `st-pr-proof` matches the exact candidate tree, plus Desktop browser checks, the basic real shard, and isolated Desktop smoke |
| L4 / `daily` | **Nightly** dispatched by the project schedule or manually: L3 plus Linux external ST, Linux binary, Windows desktop installer, macOS ARM64 DMG/ZIP, Docker distribution gates, and the full scheduled real plan. The project-scheduled run signs and notarizes macOS artifacts; manual runs opt in with `sign-macos` |
| L5 / `release` | Version tag push or manual **Release** dispatch. Runs L4 gates plus the active public BiomniBench-DA cases, with no historical baseline gate |
| `package` | Manual Package workflow: L1 and builds for `linux-windows`, `macos`, `macos-signed`, or `all`; the `package-gate` check covers the selected builds |

`nightly.yml`, `release.yml`, and `package.yml` reuse `ci.yml`. Nightly and Release
also require the three groups in `external-st.yml`. The stable required
check for PRs and merge groups is `merge-gate`. Queue success merges automatically
without Environment approval or a final approval job.

Package dispatches can mirror binaries to GitCode after `package-gate` passes
by setting `gitcode-repo` and `gitcode-tag`. Nightly publishes to GitCode's
`daily` release after its gate and Linux external ST pass. The
project-scheduled Nightly run publishes automatically; manual dispatches opt
in with `push-to-gitcode`.
Package dispatches to `daily` can replace same-date Nightly assets.

Release publishes to the GitCode version release on a version tag push or a
dispatch with `push-to-gitcode`. A version tag push creates a GitHub draft
Release with the ad-hoc signed macOS DMG and uninstaller. A Release dispatch
at the version tag with `sign-macos` publishes the GitHub Release and its
[signed macOS update feed](application/docs/self-hosted-update-feed.md). See
[GitCode artifact publishing](.ci/README.md#gitcode-artifact-publishing) for asset naming.

Nightly and Release runs that mirror to GitCode also archive the packages to
Huawei Cloud OBS and update the download links. When the Release `publish` job
succeeds, the OBS step updates both the GitHub and GitCode release notes. When
`publish` is skipped, it updates the GitCode note only. See the
[OBS repository setup](.ci/README.md#obs-archive-repository-setup).

The same OBS job also maintains the bucket-root `release.yaml` the desktop
updater reads: after every link verifies it replaces only the channel this run
published (`release` or `daily`), keeps the other channel and the schema, and
refuses to move a channel backwards. The hand-created initial manifest can
still be edited by hand for repairs or backfill; the commands are in the same
README section.

The `policy` job also enforces one content rule, and it is the only thing that
can fail a pull request before L1: a change to `application/package.json`'s
`version` must be a release change — the title starts with `chore(release):` and
the new value is a SemVer shape. The version field is the single source of
truth: the installer name expands `${version}` from it and the README badge is
dynamic, so nothing else is edited by hand. A functional change must not touch
the version at all.

Configure branch rules and scoped Environments as
specified in [.ci/README.md](.ci/README.md#merge-queue-and-credentials-repository-setup).
Manual **Release** dispatch runs the full L5 gate. Manual **CI** dispatch with
`profile=release` runs the reusable L5 jobs and leaves the separate Linux
external ST groups to the Release workflow. Both dispatches report UT/ST
coverage from the reusable workflow. A passing version tag run creates the
draft Release and its assets and skips coverage. A person with write access
reviews and publishes the draft from the Releases page.

Desktop browser suites own their test selection. For the separately scheduled
manifest-driven ST suites, see [Desktop, service and CI ST suites](test/st-legacy.md).

## Repositories

GitCode and GitHub host **separate repositories**, and GitHub syncs to GitCode
periodically. They are not two remotes of one history: the same change lands
under a different SHA on each host.

| Host | Repository | Role |
| --- | --- | --- |
| github.com | `openJiuwen-ai/sciencediscovery` | where changes are proposed and reviewed |
| gitcode.com | `openJiuwen/sciencediscovery` | synced mirror |

This direction is the reverse of what it was: changes used to be proposed on
GitCode and mirrored to GitHub, and GitCode ran a CodeArts pipeline on the
merge request. Neither is true now — the mirror has no pipeline, and older
merge requests and any documentation that has not caught up describe the old
arrangement. Read a pairing from the direction in this table, not from which
number is lower.

Two consequences. A commit id is only meaningful alongside the host it came
from — `refactor: move domain capabilities into packages` is `c151f58` on
GitCode and `625d7e0` on GitHub, and neither resolves on the other. And a GitHub
remote can look diverged when the trees are identical, so compare trees
(`git diff --stat`) rather than SHAs before concluding that work is missing.

## Working on an issue

When you start implementing an existing issue, try to assign it to your current
GitHub account without removing other assignees; skip assignment only if you
are already an assignee. If others are assigned, add yourself and say in a
comment that you are also working on it. Post an English comment with the
plan and completion criteria even if assignment does not persist. In that
case, do not retry or report it as assigned; say you are working on it and
ask a maintainer to assign you. Add progress comments when a PR opens, work
is blocked or the plan changes. Leave other people's titles, bodies and
comments unchanged. Reading, a brief reply or creating an issue does not
require assignment. Follow
[the GitHub skill](.agents/skills/github/SKILL.md#work-on-an-existing-issue)
for commands and assignee verification.

## Opening a pull request

Run the tagged layers and Desktop mocked checks locally before opening a PR.

```bash
export CI_RESULTS_DIR=.tmp/ci-results CI_RUNTIME_DIR=.tmp/ci-runtime
pnpm ci:l1
pnpm ci:ut
pnpm ci:st
pnpm ci:summary
pnpm ci:e2e
```

Include planned, executed, passed, failed, and skipped counts in the PR.
Use `pnpm ci:summary` for tagged counts and `desktop-mocked.json` for the
Desktop counts in the same results directory.

Which tests a CI profile takes is stated once, as dimensions rather than as a
selector string, in
[test/support/tagged/profiles.mjs](test/support/tagged/profiles.mjs).
`pnpm test:policy` prints them, each as the command that would ask the same
question by hand:

`--profile l1|l2|l3|l4|l5` names a cumulative tier. The aliases are `pr` (L2,
the default), `merge` (L3), `daily` (L4) and `release` (L5). Higher tiers contain
all lower cases and can add their own. L5 adds the active public
BiomniBench-DA cases. Real calls require explicit opt-in and
credentials after the source plan is frozen. See
[the tier contract](.ci/README.md#five-cumulative-tiers-one-source-catalog),
including backend identity, usage accounting and the initial release scope.

CI names it as an argument (`pnpm ci:ut -- --profile release`) rather than an
environment variable, so the same commit and the same command always mean the
same plan and a tagged run's failure reproduces by copying the command.

`pnpm test:run` / `pnpm test:list` take one `--<group> <value>` per tag
dimension (`--category`, `--os`, `--arch`, `--npu`, `--model`, `--judge`,
`--status`, `--sandbox`) when you want something the shared plan excludes on
purpose, such as external ST or a macOS target.
Repeating a group is OR within it, different groups are AND, and the flags come
from the tag schema rather than a hand-written list. That is a developer query,
not a CI entry point: CI uses `--slice`, which can only ever name a subset of
the shared plan.

In addition to those existing CI gates, report a user-perspective E2E
conclusion for affected product paths, including API/CLI/stack journeys when
appropriate. A green browser subset does not certify untested non-browser
behavior. Include the tested SHA, interface, scenario/expected/actual table,
commands and passed/failed/blocked/skipped counts. Only a change with no
affected user-observable product path may say **E2E: not applicable** and give
the reason; that statement does not turn an unrun CI layer into a pass.

Linux UT and service-backed journeys that exercise sandboxed execution require working Bubblewrap.

```bash
bwrap --ro-bind / / --dev /dev true && echo sandbox ok
```

On Ubuntu 24.04 a failure here is usually the AppArmor restriction on
unprivileged user namespaces, cleared with
`sudo sysctl --write kernel.apparmor_restrict_unprivileged_userns=0`. Inside a
container it is normally unfixable for a process using that same host kernel;
a full-system VM can instead provide an independent guest kernel.

Then branch from an up-to-date `main`, **push the branch to your own GitHub
fork**, and open the pull request against `openJiuwen-ai/sciencediscovery`.
Never push task branches to an upstream repository on either host; never push
to `main`. Rebase rather than merge when `main` moves, so the diff stays
readable — and rebase onto the host's own `main`, since a branch based on one
host's history does not belong on the other.

Each contributor forks the upstream repo under their own GitHub login and keeps
that fork updated. Do not hard-code anyone's login; resolve it from
`gh api user --jq .login`. Note that `origin` here is GitCode, so it is not the
personal fork and not the host the pull request goes to.

```bash
git fetch github && git checkout -b <type>/<short-topic> github/main
git push -u github-fork <branch>
gh pr create --repo openJiuwen-ai/sciencediscovery \
  --head <github-login>:<branch> --base main \
  --draft --title "<type>: <what changed>" --body-file <file>
```

Apply exactly one `release:*` label so the release note can group the change;
[.github/release.yml](.github/release.yml) lists the categories and
[the create-github-pr skill](.agents/skills/create-github-pr/SKILL.md) covers
choosing one and what to do without the access to apply it.

State in the body what was verified, with the numbers each layer reported.
"Tests pass" is not reviewable. If the change cannot pass a layer, say which and
why — do not weaken an assertion to get a green run.

Check `git status` before committing: no `.tmp/`, no local editor or tooling
config, no private notes.

### UI changes need screenshots

A change a reader can see in the product is not reviewable from a diff. Put
frames in the pull request body — not only in a review comment, where the next
push detaches them from the lines they explain — and keep them out of the
repository:

- **Before and after, same view.** Same window, viewport and crop in both
  frames, so everything that differs between them is the change. A surface that
  did not exist before has no "before": show it next to the closest state that
  did, and say that is what it is.
- **Both languages.** `zh-CN` and `en` are separate dictionaries, so a rename
  reaches one and misses the other unless both are captured; the pair is what
  proves it did not.
- **Outside the repository.** Frames are review evidence, not artifacts, so they
  are not committed: host them on a branch in your own fork, or at another URL
  that does not change, and embed them in the body from there. When that URL
  comes from a git branch, pin it to a commit SHA rather than the branch name —
  a branch moves and the body silently starts showing something else. Earlier
  changes committed frames under `docs/screenshots/`; those files have been
  removed, so what is left of them is a commit in the repository's history —
  history, not the rule — and a frame committed by mistake stays in that history
  even after the pull request that added it is reverted.
- **Self-describing.** Under each frame, say what it shows, the viewport and
  device scale, the harness, what is mocked, and which part of the copy on
  screen comes from this diff rather than from a fixture. While frames were
  committed under `docs/screenshots/`, some of those directories described them
  in a `README.md` and the rest left that description in the pull request that
  added them; with the frames outside the tree, it is a caption under each frame
  in the pull request body.
- **Redacted.** A frame of a real stack shows what the stack shows: keys on the
  settings page, bearer tokens in a log panel, `/home/<user>` and
  `C:\Users\<name>` paths, hostnames, other people's session titles. Journey
  reports already have to be redacted; the frames are the same evidence and get
  the same treatment.

Screenshots are evidence for review, not a CI gate: no check reads them. A
change with no rendered surface states that in one line and skips the section.
A state you cannot reproduce — someone else's data, a stack you do not have —
is stated as such next to the frame you do have; a fixture-backed frame labelled
as one is honest, an unlabelled one is not.

### From pull request to merge

The `gh pr create` above opens the pull request as a draft (`--draft`); keep
it a draft until it is ready. From there, the path into `main` is:

1. Opening or pushing to a draft runs L1 for lightweight static feedback;
   L2 / `pr` (UT/ST and Linux binary/Docker builds) waits until the PR is ready.
   GitHub Actions runs L1 and then those jobs, without E2E, on the PR head
   when a PR is opened as non-draft, marked ready for review,
   pushed to after becoming ready, or reopened as non-draft (see
   [What the pipeline covers](#what-the-pipeline-covers)).
2. When the pull request is ready, mark it ready for review
   (`gh pr ready <number>`). This is the step that requests review from the
   code owners listed in [.github/CODEOWNERS](.github/CODEOWNERS). While you
   wait, an automated review also runs on the pull request.
3. Ask a maintainer to add the pull request to the merge queue, or use
   GitHub's **Merge when ready** (auto-merge). A pull request enters the
   queue only when its gates have passed, a code owner has approved the
   current head, and no code review comments are still open. Pushing new
   commits dismisses stale approvals; see the
   [merge queue requirements](.ci/README.md#merge-queue-and-credentials-repository-setup).
4. The merge queue runs L3 / `merge` on the group SHA — the "Reviewed PR
   enters merge queue" row in [What the pipeline covers](#what-the-pipeline-covers).
5. When L3 passes, the pull request merges into `main` automatically.
6. If L3 does not pass, the pull request is removed from the merge queue.
   Address the failure, push the fix, and request review again.

The queue's branch rules, required checks and Environment credentials are
administrator configuration, not contributor steps; they are documented in
[.ci/README.md](.ci/README.md#merge-queue-and-credentials-repository-setup).

## License headers

Every source file starts with the Apache-2.0 header below, written in that
file's comment syntax:

```text
Copyright (C) 2026-2026 Huawei Technologies Co., Ltd

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```

Comment markers, matching what is already in the tree:

| Files | Marker | Reference |
| --- | --- | --- |

| `.ts`, `.tsx`, `.js`, `.mjs` | `//` on every line | [apps/desktop/src/App.tsx](apps/desktop/src/App.tsx) |

| `.py`, `.sh`, `.yml`, `.toml`, `Dockerfile` | `#` on every line | [.ci/run-desktop-e2e.mjs](.ci/run-desktop-e2e.mjs) |

| `.css` | `/*` block with ` * ` continuation lines | [apps/desktop/src/styles/conversation.css](apps/desktop/src/styles/conversation.css) |

| `.html` | one `<!-- -->` block | [apps/desktop/index.html](apps/desktop/index.html) |

The header is the first thing in the file, except where the format demands
something earlier — a shebang (`#!/usr/bin/env bash`) or a doctype
(`<!doctype html>`) — in which case it follows on the next line. Blank lines
inside the header stay commented (`//` or `#` with nothing after it), and one
uncommented blank line separates the header from the code.

### Exceptions

These do not carry a header:

- **Documentation and plain text** — `.md`, `.txt`, `LICENSE`, `CODEOWNERS`.
- **Formats with no comment syntax** — `.json` (including `package.json` and
  `tsconfig*.json`), `.python-version`, and similar. Do not invent a `//`
  comment to work around strict JSON.
- **Files generated in full by a script** — lockfiles such as `pnpm-lock.yaml`,
  and any artifact a generator writes end to end. Put the header in the
  generator instead, and have it emit one only when the output format supports
  comments. A file that is merely scaffolded and then edited by hand is not
  generated: it needs the header.
- **Binary assets** — images, fonts, PDFs.

## Architecture and docs

Module boundaries, the agent backend, and connector internals are documented under [docs/](docs/) in English and Chinese. Start with [docs/README.md](docs/README.md).

Before submitting documentation changes, run:

```bash
pnpm docs:check
```

The same command runs in L1. It checks heading progression,
blank-line and fenced-code structure, image alternative text, and the existence
of repository-local link and image targets. External URLs are deliberately not
requested by the gate, so an unavailable third-party site cannot make an
otherwise unrelated pull request fail.
