# ScienceDiscovery CI test image

This directory defines a source-free CI toolchain image and the repository
entry points for unit tests (UT), hermetic system tests (ST), and browser E2E.
Local hosts can set `SCIENCE_AGENT_BWRAP_PATH` and `SCIENCE_TEST_DASH` when
those binaries are outside their usual paths. Research Python checks and the
Evolve distribution journey honor `SCIENCE_AGENT_PYPI_INDEX`; the distribution
journey also honors `BINARY_CACHE_DIR` for checksum-verified runtime archives
and `evolve-<pinned-commit>.tar.gz` release sources; the installer verifies the
source's pinned size and hash before using cached bytes.
To use package mirrors in disposable real E2E stacks, set `CI_E2E_PIP_SOURCE`
and/or `CI_E2E_CONDA_SOURCE` to an environment source preset (for example,
`tsinghua`). The fixture saves and reads back the application settings before
starting journeys. Omit a setting to keep that package manager's preset.
Here the `e2e` layer is the mocked browser subset, not the definition of all
E2E: public API, CLI and local-stack user journeys also qualify when they use
the real product entry path and assert user outcomes. Their separate driver
commands are not automatically run by `pnpm ci:e2e`; see
[CONTRIBUTING](../CONTRIBUTING.md#user-perspective-e2e). The existing layer
names and pipeline entry points are unchanged.

The image contains Node.js 22.19, pnpm 11.1.2, Python 3.12, uv, bubblewrap,
build tools, and Playwright's Chromium system libraries. Product source and
test dependencies are supplied only by the checkout mounted at `/src`.

## Five cumulative tiers, one source catalog

`test/support/tagged/profiles.mjs` owns every policy. `tier:l1` through
`tier:l5` declare the first tier that needs a case; the default is `tier:l2`.
Category (UT/ST/E2E), model/judge cost and execution backend remain independent.
No workflow maintains its own list of case titles.

| Tier | Event / authorization | Workflow jobs | Gate / job ceiling |
| --- | --- | --- | --- |
| L1 | PR opened, synchronized or reopened (including drafts), or marked ready for review | Architecture, docs, test catalog and E2E metadata checks; no service or browser startup | Required before L2; 10 minutes |
| L2 (`pr`) | Non-draft PR opened, synchronized, reopened or marked ready for review, after L1; default manual dispatch | L1 + reviewed hermetic UT/ST + Linux binary and Docker distribution gates; selected mocked browser checks run based on the diff, with no external model credentials | Required before enqueue; UT 60, ST 90 minutes |
| L3 (`merge`) | Maintainer reviews the current head and selects **Merge when ready**; `merge_group: checks_requested` | L1/UT/ST rerun on the group SHA + mocked E2E + nine short real API journeys (including Runner wait/finish decisions); Linux binary, Windows desktop and Docker jobs are skipped | Required before automatic merge. ST 90 minutes, mock E2E 90 minutes, basic worker 60 minutes including setup, target 10–15 minutes of test time |
| L4 (`daily`) | Nightly workflow at 00:00 UTC+8, or explicit dispatch | L3 + Linux binary, Windows desktop installer and Docker distribution gates + eleven nightly cases: DRB-58/59/62/64/75, PUCT compression, J5 statistics, two provenance/card journeys, Biomni DA-13-3/DA-14-1 | Daily failure signal; each research worker 300 minutes including setup |
| L5 (`release`) | Version release tag push or explicit dispatch | Current L4 set + TC-E2E-01 (research team) + 45 active BiomniBench-DA tasks with score, tool rounds, RSS, time and token metrics; five retired cases are excluded; the result is an unapproved baseline candidate | Blocks creating the draft Release and its assets, not the already-created tag; a person publishes the draft from the Releases page; Biomni workers 360 minutes, other research workers 300 minutes |

`l1` through `l5` are also explicit local profile names. `pr`, `merge`, `daily`
and `release` alias L2, L3, L4 and L5. The release policy now includes paid
research; it is no longer equal to the hermetic PR policy. Release failures
must not be worked around by moving the tag.

The local test profiles remain cumulative. In the `pr` profile, Desktop unit
tests run in UT. The dedicated Desktop
browser job runs changed mocked specs when the diff selects them. Changes to the
mocked fixture or Playwright config, or to the real suite's support module or
Playwright config, select the full Desktop mocked suite. Merge candidates,
nightly, and release run both the full Desktop UI-ST and mocked suites. The real
Desktop suite still runs in the credentialed merge profile. The merge queue
runs E2E without distribution builds. The nightly (`daily`), version release (`release`), and
on-demand `package` profiles can build the Windows desktop installer.
`pnpm ci:e2e` still runs the mocked slice locally with the default `pr` profile.

Run only the desired slice, or the complete cumulative profile:

```bash
export CI_RESULTS_DIR=.tmp/ci-results
pnpm ci:l1
pnpm ci:ut
pnpm ci:st
pnpm ci:e2e -- --backend jiuwenswarm
pnpm ci:summary
CI_ALLOW_REAL=1 pnpm ci:e2e:real -- --profile merge --backend legacy
CI_ALLOW_REAL=1 pnpm test:run --profile daily --backend jiuwenswarm
pnpm test:list --profile release --slice e2e-real --backend jiuwenswarm
```

`pnpm ci:summary` prints the same per-slice accounting table (and its
`Problems` list) that `tagged-summary.mjs` gives CI, ready to paste into a pull
request body. It reads `CI_RESULTS_DIR` and defaults to `.tmp/ci-results`.

The disjoint slices are `l1`, `ut` (excluding L1 commands), `st`, `e2e`
(mocked), and `e2e-real`. Their union is the selected cumulative profile.
`ci:e2e:real` defaults to `daily`; it always needs `CI_ALLOW_REAL=1` and live
credentials. `ci:st:real` remains a separate native-agent compatibility smoke;
it does not add a native E2E run. Adapter live UT is also accounted separately.

### Backend selection and exact accounting

For a targeted reliability check, set `CI_E2E_SPEC` and optionally
`CI_E2E_GREP`, then run `.ci/run-e2e.sh real` with `CI_E2E_REPEAT_EACH=10`.
This repeats each selected case ten times (not ten retries); the browser
configuration uses one worker and zero retries. Real runs require
`CI_ALLOW_REAL=1` and the `E2E_LLM_BASE_URL`, `E2E_LLM_MODEL`, and
`E2E_LLM_TOKEN` credentials, and every repetition incurs model usage.
Omitting `CI_E2E_REPEAT_EACH` leaves normal gate execution unchanged.

Use `--backend jiuwenswarm|legacy|hyperbot` or `CI_E2E_BACKEND` locally.
`legacy` selects the native loop. The local test CLI defaults to JiuwenSwarm.
An explicit CLI backend wins over the environment. In GitHub Actions, an
explicit `backend` input takes precedence over the `CI_E2E_BACKEND` repository
variable, followed by the Hyperbot default. The repository variable can restore
JiuwenSwarm validation in automatic CI and Nightly runs. Version-tag Release
gates explicitly select Hyperbot. Each run selects one test backend.

The test backend sets execution identity while preserving the case selection.
Run each backend explicitly to obtain evidence for both. Distribution binaries
and installers default to Hyperbot regardless of the test backend. To build
JiuwenSwarm installers, use the Package workflow's `package-backend` input.

A browser identity contains case ID, OS/architecture and backend. The plan also
records candidate SHA, model and judge names and an evaluator/input fingerprint.
Capabilities such as `swarm-task` are execution requirements, not selector tags.
An unsupported required capability fails preflight without dropping the case.
Mock fixtures (`standard`, `research`, `literature`) still own separate stacks;
no fake research fixture is injected into real tests.

For Hyperbot, set `SCIENCE_E2E_HYPERBOT_HOME` to an unpacked, compatible
deployment on the test host. Set `SCIENCE_E2E_HYPERBOT_PYTHON` when using a
separate Worker environment. The E2E launcher checks the Worker, model-route,
catalog and claim contracts and uses an isolated Hyperbot database for each
batch. Playwright checks the authenticated API's configured executor before
reporting Hyperbot results. Plans retain cases that require the Swarm-specific
research and literature fixtures, and preflight reports those requirements.

```bash
pnpm test:list --profile pr --slice e2e --backend hyperbot
pnpm ci:e2e -- --backend hyperbot --shard standard-journeys
```

Use **Full Hyperbot E2E** in Actions to dispatch the full platform journeys.
Hyperbot Real E2E search uses repository `JINA_API_KEY` through the SD gateway
(before DeepSeek's process-key relay). Hyperbot's DeepResearchBench citation
reader still uses `DEEPSEEK_API_KEY`; the Hyperbot CI launcher reuses
`E2E_LLM_TOKEN` when a separate DeepSeek key is omitted.

The real matrix is generated from the frozen catalog: one serialized worker holds
all L3 cases; each research case gets a separate job, with at most two workers
running concurrently by default. Manual runs can explicitly select 1, 2, 4, or 8
via `max-parallel`; other values fail planning before any worker starts.
The aggregate compares every shard to the parent plan's
SHA, configuration and exact identities, then requires
`planned == executed == passed`. Missing, cancelled, skipped, duplicate or
wrong-backend results fail. Existing quarantined cases are excluded by policy
before freezing the plan and are never counted as passed.

### Parallel UT processes inside one job

`pnpm ci:ut` runs a pool of four child processes, locally and in the GitHub
Actions UT job alike. The number is `UT_WORKERS` in
`test/support/tagged/scheduler.mjs`, sized for the public GitHub-hosted
`ubuntu-latest` runner the job uses (four vCPUs, 16 GB RAM), never for the host
running it; the workflow sets no second value. `CI_UT_WORKERS` can narrow it
(`1` for serial diagnosis) but not exceed it. This does not create additional
Actions jobs.

Each Node file is a process of its own, with serial tests inside it, and each
Python project is one pytest process. These groups start independently and
share the pool. A test that needs a real JiuwenSwarm declares
`swarm:required` on itself; its directory or file is never a declaration. The
runner then starts the instance and its adapter through
`scripts/with-jiuwenswarm.sh`, beside the other groups rather than ahead of
them, and only a run whose plan holds such a test starts it. A file's
declaring tests get a process of their own that holds one slot of the
JiuwenSwarm lane, so they run one at a time per instance, while the same file's
other tests run in the pool without it. Only declaring processes receive
`SCIENCE_AGENT_EXECUTOR`, `SCIENCE_AGENT_ADAPTER_URL` and the endpoints of the
instance they hold; every other worker has them removed, even if the calling
shell exported them, so a test that boots `createApiServer` without declaring
stays on the built-in loop. Every group has its own product-data directory and
reports. Dependency preparation, collection, command checks and coverage
aggregation remain outside the pool. The `st` slice runs a pool of its own
(below); the other slices retain serial execution.

The frozen plan and exact result/coverage checks are unchanged. A failed
group does not discard remaining groups; cancellation stops queued groups and
terminates running worker process groups. `ut/tagged/timing.json` records the
worker limit, peak active groups, CPU/memory information, each group's
duration, and how many tests declared JiuwenSwarm and how long the instance
took to be ready; the instance's startup log is `ut/tagged/swarm-1.log`. If it
cannot start, the declaring tests fail with `SWARM_UNAVAILABLE` and the rest
still run. Worker logs and timing records stay in their original group folders.
The recorded host memory is capacity, not measured peak usage.

### Parallel ST processes, one JiuwenSwarm instance each

`pnpm ci:st` runs the same kind of pool: `ST_WORKERS` in
`test/support/tagged/scheduler.mjs` is one fixed default for both x86 and
arm64, with `CI_ST_WORKERS` able to narrow it (`1` for serial diagnosis) but
not to exceed it. CI explicitly uses six ST workers in self-hosted pools and
two on GitHub-hosted runners, including nightly/daily and release. Both use
isolated JiuwenSwarm instances; this does not create additional Actions jobs.

An instance has one tool server, so it serves one adapter and the adapter one
test at a time: concurrency comes from several instances, never from several
adapters on one. The runner starts one instance per concurrent worker — and
never more than the plan's declaring groups can hold — each with its own
`JIUWENSWARM_INSTANCE`, state directory, registry (`JIUWENSWARM_HOME`), adapter
and adapter port, and a declaring group takes whichever instance is free. The
wrappers share one pinned installation and one host, so
`scripts/with-jiuwenswarm.sh` serializes their provisioning and start-up on
`CI_SWARM_START_LOCK`. Each Adapter also owns its loopback socket from
allocation through shutdown, so parallel starts cannot reuse its port. The instances' registries, workspaces and
adapter environments live under the layer's runtime root, which the layer
deletes when it finishes. Groups that need no instance start straight away, so
instance start-up overlaps them rather than idling every worker. An instance
that cannot start fails the groups that hold it with `SWARM_UNAVAILABLE` and
the rest still run.
`st/tagged/timing.json` records every instance's readiness and exit code, and
each instance's start-up log is `st/tagged/swarm-<n>.log`.

### Parallel mocked browser workers

The mocked matrix is frozen from the same `e2e` slice, with up to five
independent jobs (`max-parallel: 5`, `fail-fast: false`). In CI, the two long
standard shards (`standard-config` and `standard-journeys`) set
`CI_E2E_LOCAL_CONCURRENCY=2`; when the merge queue routes `standard-journeys`
to a self-hosted runner (which is not limited to 4 vCPU) it uses `4`.
`standard-config` keeps `2` there too: its JiuwenSwarm supplemental checks run
on lane 0 after that lane's journeys and still depend on state those journeys
leave on the stack, and with four lanes the `skills` check failed. So each job
runs two or four fully isolated local stacks
(disjoint loopback ports, runtime directories, `JIUWENSWARM_HOME` roots, and
Vite cache directories, each keeping Playwright `workers: 1` and serializing
JiuwenSwarm port allocation via `CI_E2E_SWARM_START_LOCK`) in parallel without
splitting any spec file. No case list lives in the workflow:

| Worker | Fixture | Existing browser cases | Supplemental checks |
| --- | --- | ---: | --- |
| `standard-config` | `standard` | 19 | 9 JiuwenSwarm checks, once |
| `standard-journeys` | `standard` | 25 | None |
| `research` | `research` | 20 | None |
| `literature` | `literature` | 6 | None |

Standard mocked specs declare `isolation:global` for shared configuration,
`isolation:session` for independent session journeys, or `isolation:fresh` for
a journey that requires a pristine Skill library. Missing classifications fail
planning. The fresh-library file stays first among global-state files; the
reporter rejects a different order or multiple Playwright workers. Every file
and its steps retain their serial execution order. Each CI job has its own
checkout, service ports, runtime data, JiuwenSwarm home and reports; both
standard workers still use the **standard fixture**, not a research fixture.
Backend selection is independent and does not change the 70 browser identities.

`pnpm ci:e2e -- --shard standard-config` runs one evidence partition. Its
fresh-library cases execute first in a dedicated pristine stack, followed by
the global configuration cases and the single supplemental pass in a second
stack. Without `--shard`, the local entry point retains the full serial suite
and the same isolation boundary.

Managed scientific-environment readiness is a prerequisite of the journeys
that use it, rather than a gate before every browser batch. J3 and other
short journeys poll the existing setup status for at most 180 seconds; J5
allows 600 seconds so a retried managed Python bootstrap can finish. Each
request is limited to 10 seconds and the remaining total budget. A failed,
disabled or expired setup cannot satisfy the journey's ready precondition;
unrelated journeys can still run and report their own results.

Concurrent local invocations must use prepared dependencies and distinct
`CI_RESULTS_DIR`, `CI_RUNTIME_DIR`, API/legacy/Runner/evolve/memory-graph ports.
On one host, let each JiuwenSwarm instance finish binding its automatically
allocated ports before starting the next stack; separate CI runners do not
share this port allocator. Browser runs can then overlap.
The driver writes HTML into the worker's results directory, so reports cannot
overwrite each other. Leave Playwright `workers: 1` and `retries: 0` unchanged.

The existing `merge-gate` reconciles all four artifacts against the parent
plan, requires exactly one PASS for every identity and verifies all nine
supplemental checks, including their order (`skills` before `skill-switch`).
Missing artifacts, changed identities/backends, skips or failed drivers fail
the gate. The reusable `real-e2e.yml` owns real planning, workers and accounting.
Its L3 (`merge`) caller waits only for `policy` and L1, then runs beside UT, ST,
mocked E2E and Desktop instead of after them, because waiting for the slowest
mocked shard put the real suite on the merge queue's critical path. `merge-gate`
still requires every one of those jobs and reconciles the mocked artifacts
itself, so nothing merges without them; the cost is that a candidate whose
UT/ST/L2 fails still spends its L3 model calls. Its L4/L5 (`daily`/`release`)
caller depends only on `policy`: real planning starts alongside L1, and real
workers start as soon as their own plan is ready. Neither caller downloads or
reconciles mocked results as a prerequisite for real planning.
The two callers are mutually exclusive, so each run executes the real suite once.
A separate credential-free `policy` job selects the profile/backend before L1,
so a failed L1 check cannot hide the requested real suite. It also enforces one
content rule, because it is the only job that checks out the pull request's
history: a change to `application/package.json`'s `version` must be a release
change — the title starts with `chore(release):` and the new value is a SemVer
shape. The version field is the single source of truth: the installer name
expands `${version}` from it, the README badge is a dynamic latest-release
badge, and the NSIS syntax-check stub mirrors no number. A violation fails
`policy`, which every other
job depends on, so the run stops before L1 with the reason in the log. Pull
requests only: a push and the merge queue re-verify a commit whose pull request
already answered. The rule is `.ci/release-version.mjs`; its cases carry
`category:ut` and run in the UT slice like every other `.ci` case. Real workers still
require a successfully frozen real plan and respect workflow cancellation.
This changes execution eligibility, not the final verdict: `merge-gate` still
requires every selected job and complete mocked/real accounting; any failure
continues to block creating the draft Release and its assets, which become
public only after a person publishes the draft from the Releases page.
No extra accounting job or human approval is added. The combined `e2e-results`
artifact preserves worker HTML/image links and the suite-level plan/summary.

### Documentation-only changes

For direct PR, push and merge-group events, `policy` checks the complete Git
diff. Only the root `AGENTS.md`, `README.md`, `README_zh.md`,
`CONTRIBUTING.md`, `LICENSE`, `Third_Party_Open_Source_Software_Notice.txt`,
paths under `docs/`, and paths under `.agents/skills/` ending in `.md` qualify.
The skill path prefix and extension are case-sensitive; other `.agents/` paths
and non-Markdown files under `.agents/skills/` keep the full profile, as does
`apps/web/AGENTS.md`.
Renames check both paths. Empty or unavailable diffs keep the full profile;
Markdown elsewhere (including `skills/`) also keeps it. PR diffs use the merge
base; push and merge-group diffs use the event's base and head SHAs.

For a documentation-only change, L1 runs only `pnpm docs:check` (`check:docs`).
UT, ST, mocked planning/E2E, coverage, real E2E, Linux binary, Windows desktop and Docker are skipped.
The stable `merge-gate` still requires successful policy and documentation
checks on non-draft PRs, pushes and merge groups, without downloading E2E
artifacts. Drafts still check documentation and keep their existing gate skip.
Manual dispatch and reusable workflow calls always run their requested profile,
even when the caller's event is a documentation-only push. All other diffs
retain the profile's existing job and artifact requirements.

### On-demand package artifacts

In **Actions → Package → Run workflow**, select the branch and choose
`package-platform`. The Package workflow calls CI with `profile: package`.

| Platform | Artifacts |
| --- | --- |
| `linux-windows` (default) | Native Linux single-file packages for x86_64 and ARM64, then a Windows x64 NSIS installer |
| `macos` | Apple Silicon DMG with ad-hoc signing |
| `macos-signed` | Apple Silicon DMG signed with Developer ID and notarized; requires the `SD_MAC_*` repo secrets |
| `all` | Both sets of packages, with macOS built in the signed and notarized mode; requires the `SD_MAC_*` repo secrets. macOS builds in parallel with Linux. Windows starts after the Linux binaries and Runner SEA artifacts pass their checks. |

The profile runs L1 and the selected builds. The **package-gate** check requires
successful packaging for every selected target. Artifacts carry the revision
in their names and are retained for seven days. The `macos` files are for build
verification and use ad-hoc signing without notarization; `macos-signed` and
`all` use Developer ID signing and notarization. This profile is also
available to `workflow_call` with `profile: package` and the same platform input.

```bash
gh workflow run package.yml --ref <branch> -f package-platform=all
gh workflow run package.yml --ref <branch> -f package-platform=macos-signed
```

### OBS archive: repository setup

`publish-obs.yml` archives the four packages of a nightly build and of a version
to Huawei Cloud OBS, and points the release notes at them. It runs after
`publish-gitcode.yml` in Nightly, so it runs on the nights that mirror, and after
`publish-gitcode` in Release, so it runs on a version tag push or a dispatch that
ticked `push-to-gitcode`. Whenever `publish` ran (a version tag push, or a
signed version-tag dispatch) it waits for `publish` and updates both the GitHub
release Note and the GitCode note; a dispatch whose `publish` was skipped updates
only the GitCode note and never creates or edits the GitHub Release Note. The notes link
to objects anonymously, so every upload sets a public-read ACL on the object;
the bucket itself may stay private. Uploading needs the key.

| Setting | Kind | Value |
| --- | --- | --- |
| `OBS_BUCKET` | variable | bucket name, e.g. `sciencediscovery-releases` |
| `OBS_ENDPOINT` | variable | `obs.<region>.myhuaweicloud.com` |
| `OBS_PUBLIC_BASE_URL` | variable | optional; defaults to `https://<bucket>.<endpoint>` |
| `OBS_ACCESS_KEY_ID` | secret | an IAM user that may write the bucket |
| `OBS_SECRET_ACCESS_KEY` | secret | its secret key |
| `GITCODE_TOKEN` | secret | already required by `publish-gitcode.yml` |

`.ci/obs-setup.sh` creates the bucket (public-read, standard storage), checks
that an anonymous reader can download from it, and prints these settings. The key
needs to write and read objects under `<bucket>/daily/` and `<bucket>/release/`
only; an account-wide administrator key works but is not needed. A bucket created
in the console works with a private bucket ACL as long as the key may write the
bucket: the upload's object ACL is what makes each link download without a key.
The IAM user has to belong to the account that owns the bucket, or be granted
access through the bucket ACL with that team's account ID.

Object keys are `daily/<YYYYMMDD>/<file>` and `release/<version>/<file>`, where
`<file>` is `ScienceDiscovery-<label>-<platform>` plus a `.sha256` sidecar.
Nothing in CI deletes from OBS; retention, if it is wanted, is a bucket lifecycle
rule. `obsutil` is downloaded from Huawei's `current` path and pinned by SHA-256
in the workflow: when Huawei publishes a new build the install step fails with
the name of the pin to update, and nothing is uploaded.

The dates published before OBS existed keep their GitCode links until their
packages are in OBS. `.ci/obs-backfill.mjs` copies them — one file at a time, tens
of gigabytes — and repoints both notes from what OBS serves. `.ci/obs-release-note.mjs`
is the part both that script and the workflow share: it edits a release note body,
and its cases run with the rest of `.ci`.

A release's DMG follows the dispatch's `sign-macos` switch, exactly as it does on
GitCode: signed and notarized it is archived and listed as `mac-arm64.dmg`, and
ad-hoc signed as `mac-arm64-unsigned.dmg`; a version tag push does not sign. On a
version tag push or a signed version-tag dispatch the GitHub release Note is
created by `publish` and then updated with the OBS table; a dispatch whose
`publish` was skipped never creates or edits the GitHub Release Note.

### Merge queue and credentials: repository setup

The workflow defines a stable **merge-gate** check. In the default branch
ruleset, enable **Require status checks to pass**, add **merge-gate** from
GitHub Actions, and enable **Require merge queue**. Enabling the queue alone
does not make CI required; without required checks, it need not wait for L3.
Require approval of the current PR head and dismiss stale approvals. Start
with queue build concurrency 1 and **Only merge non-failing pull requests**.
Allow enough queue status-check time for L1/UT/ST + mocked and real setup/testing.
Linux binary and Docker distribution jobs run in PR and daily/release profiles.
Docker checks the shipped JiuwenSwarm image independently of the selected test
backend and verifies JiuwenSwarm through the authenticated health endpoint.
The `daily` and `release` gates also build and verify the ad-hoc signed macOS
ARM64 DMG and updater ZIP. The Actions installer artifact contains only the DMG.
The Windows desktop installer runs in `daily`, `release`, and the
`linux-windows` and `all` package selections. It uses
the checked-in `application` NSIS build on `windows-latest`, provisioning the
shared Python environment, the pinned JiuwenSwarm runtime and the verified
Windows micromamba before uploading the installer. Its Linux Runner SEA inputs
come from the two architecture-specific artifacts produced by the `binary`
jobs; the installer assembly uses `--expect-runner-sea` and fails if either
remote Runner binary is absent. The Windows job uses uv `0.13.7` and installs
CPython from [`windows-packaging-python.json`](windows-packaging-python.json),
which pins the Windows x64 distribution and its archive SHA-256. Packaging
normalizes each shipped venv launcher to the bundled CPython interpreter
(`python.exe` is required and `pythonw.exe` is optional). The job checks the
staged `python/BUILD` against the pin before uploading the installer. If the job
fails or is cancelled and the runner can execute the upload step, it uploads any
available packaging log, Electron Builder debug file, and staged version or
build metadata to `windows-desktop-diagnostics-<sha>`.
Do not require a queue-only check on the PR before
it can enqueue: the same aggregate requires L1/L2 on PR and full L3 on the group.
Even a one-PR merge group receives its own run and candidate-SHA results.

L3, L4 and L5 reuse the existing **nightly-research** Environment, with **no required
reviewers and no final approval job**, as agreed in
[issue #248](https://github.com/openJiuwen-ai/sciencediscovery/issues/248):

- Variables: `E2E_LLM_BASE_URL`, `E2E_LLM_MODEL`, `E2E_JUDGE_BASE_URL`,
  `E2E_JUDGE_MODEL`.
- Secrets: `E2E_LLM_TOKEN`, `E2E_JUDGE_TOKEN`, `JINA_API_KEY`, `HF_TOKEN`.
- If deployment branch restrictions are configured, allow the default branch,
  intended `gh-readonly-queue/main/*` refs, version tags and explicitly trusted
  dispatch refs. No production or publication credential belongs here.

Keep model credentials in this Environment, not repository secrets.
The credential-isolation regression checks every job that references a
model token: it must declare an Environment and exclude pull-request events.
The check intentionally does not pin Environment names. To change research
endpoints, configure an Environment with the same variable/secret names and
update the research Environment in both real-plan and real-e2e in `real-e2e.yml`.

Environment variables are also used by the credential-free real-plan job so
its frozen configuration matches its workers. API secrets are injected only
into real workers. Fork PR runs remain L1/L2 even if an input requests another
profile. There is no `pull_request_target` checkout of PR code. The maintainer's
review and enqueue action are the trust decision: queued code can read the
credentials injected into its job. Repository rules and Environment settings
are administrative configuration, not created by committing workflow YAML.
After L3 and the existing review requirements pass, the queue merges without
another button. Post-merge pushes to `main` do not re-trigger `ci.yml`;
Nightly and Release cover `main` and version tags via `workflow_call`.

An optional repository variable `CI_SELF_HOSTED_MERGE_QUEUE` (default unset /
off) routes only `merge_group` runs of `UT`, `ST`, all five L2 mocked E2E
shards (`standard-config`, `standard-journeys`, `research`, `governed`,
`literature`) and `Desktop UI-ST and mocked E2E` to self-hosted Docker runners
labelled `[self-hosted, Linux, X64, sciencediscovery]` or
`[self-hosted, Linux, ARM64, sciencediscovery-light]`. The `policy` job samples
the pool without an architecture label, and its `runner.arch` pins every
execution job to the matching architecture, so one run never mixes the two. The
heavy `[self-hosted, Linux, X64, sciencediscovery]` pool retains the x86
UT/ST and mocked E2E workloads. ARM64 execution uses `sciencediscovery-light`;
policy and control jobs use the light pool on both architectures. Credentialed
L3 workers remain controlled by `CI_SELF_HOSTED_REAL_E2E`. When enabled, those
jobs skip cross-region GitHub Actions caches and rely on the container's local
`/ci-cache` volume (pnpm store, uv cache, pre-warmed Chromium, the verified
CPython archive for ST in `/ci-cache/binary-cache`, and
`.ci/use-local-swarm-cache.sh` for a read-only shared JiuwenSwarm tree with
per-job `JIUWENSWARM_HOME` isolation). They also skip `sudo`: bubblewrap
provisioning is skipped when `bwrap` already works, and the Desktop job installs
only the pinned Chromium because the runner image already carries its system
libraries. A second, separate opt-in variable, `CI_SELF_HOSTED_REAL_E2E`
(default unset / off), additionally routes the credentialed merge-queue L3
workers, `Real E2E (basic)` and `L3 Desktop real smoke`, to that heavy pool
when both variables are `true`, with the same cache and no-sudo adaptations and
the local JiuwenSwarm cache; it can be cleared on its own to move only them back
to GitHub-hosted runners. They still take their
credentials from the `nightly-research` Environment; because these runners keep
their workspace between jobs, each of them removes what it wrote there
(`.ci-runtime`, `.ci-results`, `.ci-desktop-real`, `.tmp`) after uploading its
evidence, and the runner's job-completed hook clears `RUNNER_TEMP` and `/tmp`.
Real planning and accounting, which hold no credentials, stay on the light
slots; no credentialed job targets them. `pull_request` runs (except trusted
pull requests on their own `sciencediscovery-pr` pool, below), `workflow_dispatch`,
`schedule`, `push`, the long real research shards and
distribution jobs (binaries, Docker, Windows and macOS installers) always stay
on GitHub-hosted runners. Clearing or
changing `CI_SELF_HOSTED_MERGE_QUEUE` returns newly created merge-queue runs to
`ubuntu-latest`.

GitHub's behavior is documented in
[Managing a merge queue](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue).

#### Light runner slots for merge-queue jobs

`Desktop System Chromium ST (main)` runs four file-sharded Playwright processes
inside one self-hosted runner job (`CI_DESKTOP_SYSTEM_CONCURRENCY=4`). GitHub-hosted runners use one lane. Each process retains
one worker and owns its Swarm instance, adapter port, runtime HOME, product
services and evidence directory. Build self-hosted Desktop runners from the
toolchain image with `bwrap`, `xvfb-run`, `xauth` and `openbox` installed.
Swarm provisioning/startup takes a shared lock;
the tests then run concurrently. `git` and `skills` retain one process each.
The main job reconciles all four shard plans against the complete plan and fails
on missing/duplicate identities, missing results or any lane failure. Evidence
is stored under `desktop-runs/round2-system/lane-1` through `lane-4`, alongside
the combined plan and report. Runtime environments are removed after cleanup.

When the repository variable `CI_SELF_HOSTED_MERGE_QUEUE` is set to `'true'`
(default unset / off), the `merge_group` runs of `policy`, `l1`, `e2e-plan`,
`coverage` and `merge-gate` in `ci.yml`, `real-plan` and `real-report` in
`real-e2e.yml` route to self-hosted slots labelled `sciencediscovery-light`.
The test jobs `UT`, `ST`, the five L2 mocked E2E shards and
`Desktop UI-ST and mocked E2E` retain `sciencediscovery` for X64 and use
`sciencediscovery-light` for ARM64. `policy` itself samples `[self-hosted, Linux,
sciencediscovery-light]` without an architecture label; every other job pins
the architecture that `policy` sampled, and passes it to the plan as
`--target-arch`, so the same case set runs on `X64` or `ARM64` rather than once
per architecture. `pull_request` (including forks), `workflow_dispatch`,
`schedule`, `push`, all credentialed jobs and the distribution builds never
match `sciencediscovery-light`.

Because `policy` is a prerequisite of every other job in `ci.yml` and both the
light pool (`sciencediscovery-light`) and heavy merge-queue pool share the same
`CI_SELF_HOSTED_MERGE_QUEUE` repository variable, deploy and verify the light
runners **before** setting `CI_SELF_HOSTED_MERGE_QUEUE=true`:

1. **Container image and local cache environment**: Build a Linux x64 GitHub
   Actions runner container image with `git` and `pnpm` `11.1.2`. To let
   `actions/setup-node@v4` reuse a pre-installed Node.js `22.19.0` without
   downloading it on every job, export `RUNNER_TOOL_CACHE=/opt/hostedtoolcache`
   and populate `/opt/hostedtoolcache/node/22.19.0/x64` with its
   `/opt/hostedtoolcache/node/22.19.0/x64.complete` marker (as GitHub-hosted
   images do); otherwise ensure outbound egress so `setup-node` can download
   the pinned version. Mount a persistent host cache directory at `/ci-cache`
   and export `pnpm_config_store_dir=/ci-cache/pnpm-store` and
   `npm_config_cache=/ci-cache/npm-cache` inside the container.
2. **Register dedicated light slots**: Obtain a repository runner registration
   token under **Settings → Actions → Runners → New self-hosted runner** and
   register at least two containers (for example with a `4 GiB` memory limit
   each and separate persistent runner state directories) using
   `--labels sciencediscovery-light`. Confirm the runners appear as **Idle**
   with labels `self-hosted, Linux, X64, sciencediscovery-light` or
   `self-hosted, Linux, ARM64, sciencediscovery-light` (kept disjoint from any
   heavy `sciencediscovery` runner labels). ARM64 slots also carry `UT`,
   `ST` and the mocked E2E shards, so size those for test load. X64 execution
   retains the existing heavy `sciencediscovery` pool.
3. **Warm `/ci-cache` before enabling**: When routed to a light slot, `l1`,
   `e2e-plan`, and `real-plan` disable the remote `actions/setup-node` `pnpm`
   cache to avoid cross-region cache transfers and reuse `/ci-cache` directly.
   Run a one-time warm-up inside the runner image against `/ci-cache`
   (`pnpm install --frozen-lockfile`, `node test/sync-e2e.mjs --write`,
   `npm ci --prefix .e2e`) before flipping the variable; a cold cache volume
   falls back to fetching packages from the public registry inside `l1`'s
   unchanged 10-minute timeout.
4. **Enable in order**: Confirm both the `sciencediscovery-light` runners and
   any other runner pool gated by `CI_SELF_HOSTED_MERGE_QUEUE` are online and
   warm, then set repository variable `CI_SELF_HOSTED_MERGE_QUEUE=true`.

**Rollback and outage recovery**: GitHub Actions evaluates `runs-on` when a job
is queued, not retroactively. Unsetting or changing
`CI_SELF_HOSTED_MERGE_QUEUE` returns all **newly created** `merge_group` runs
to `ubuntu-latest`, while jobs already queued waiting for
`sciencediscovery-light` continue waiting for that label. During a light-runner
outage, clear `CI_SELF_HOSTED_MERGE_QUEUE` first, then cancel and re-run the
affected `merge_group` runs (or re-enqueue any PR ejected by the merge queue).

#### Self-hosted routing for trusted pull requests

Because GitHub Actions blanks out `vars.*` on `pull_request` events from fork
repositories, trusted pull requests route directly in `tier-policy.mjs` without
a repository variable, targeting the dedicated PR pool labelled
`[self-hosted, Linux, X64, sciencediscovery-pr]` or
`[self-hosted, Linux, ARM64, sciencediscovery-pr]`. The `policy` job decides
from the event (`pullRequestTrust` in `tier-policy.mjs`): a trusted pull
request samples `[self-hosted, Linux, sciencediscovery-pr]` without an
architecture label and pins every execution job to the architecture it sampled,
while every other pull request keeps `policy` and all other jobs on
GitHub-hosted runners. A pull request is trusted only when
all three hold:

1. its author's `author_association` is `OWNER`, `MEMBER` or `COLLABORATOR`;
2. its head branch is in the author's own fork (`head.repo.owner.login` is the
   author);
3. the push that triggered the run was made by the author (`GITHUB_ACTOR` is
   the author). A push by a collaborator of the author's fork, or by a
   maintainer through "Allow edits by maintainers", runs on GitHub-hosted
   runners.

Everything else, including every contributor and first-time contributor pull
request, stays on GitHub-hosted runners. The `policy` log prints the decision
and its reason (`self-hosted PR routing: ON|OFF (...)`). An organization member
whose membership is private may be reported as `CONTRIBUTOR`; that pull request
simply stays hosted. Keep the repository's **Settings → Actions → General →
Fork pull request workflows** set to **Require approval for all external
contributors** so untrusted fork PRs require maintainer approval before running
a workflow that edits `.github/workflows/ci.yml` or `.ci/tier-policy.mjs`.

For a trusted pull request, `l1`, `e2e-plan`, `coverage`, `merge-gate`, `UT`,
`ST`, `Desktop UI-ST and mocked E2E` and the selected mocked E2E shards use
`[self-hosted, Linux, X64, sciencediscovery-pr]` or
`[self-hosted, Linux, ARM64, sciencediscovery-pr]`, with the same local-cache
and no-sudo adaptations as the merge-queue pool. Distribution jobs (`Binary
release` for `x86_64` and `aarch64`, `Docker image`, and outside the PR profile
the Windows and macOS installers) always stay on GitHub-hosted runners.

Deployment rules for `sciencediscovery-pr`:

- Register PR runners with `--labels sciencediscovery-pr` only (never
  `sciencediscovery` or `sciencediscovery-light`).
- Keep at least one PR runner online before opening a trusted pull request: its
  `policy` job waits for the pool and has no GitHub-hosted fallback.
- Mount a dedicated `/ci-cache-pr` host directory into `/ci-cache` and dedicated
  `/runner-state` directories (`docker-runner-pr`) so PR runs never share
  persistent cache or runner state with the merge-queue pools.
- Keep `tmpfs` for `_work` and `/tmp` with the `job-completed.sh` hook so
  per-job workspaces and temporary files are cleared between runs.
- If the `sciencediscovery-pr` pool goes offline, pause or revert the PR
  routing in `tier-policy.mjs` and re-run affected PRs.

### Isolated JiuwenSwarm state

Every test entry sets `JIUWENSWARM_HOME` under its own `CI_RUNTIME_DIR`:
browser E2E uses `<fixture-runtime>/jiuwenswarm`, the shared runner's wrapper
uses `<runtime>/swarm/<instance>/home` — one per instance it starts — and the
SDK contract uses `<runtime>/swarm-contract`. Set an explicit
`JIUWENSWARM_HOME` to choose another test-owned root. Relative values resolve
against the repository root.

That root contains `.jiuwenswarm/instances.yaml`,
`.jiuwenswarm-instances/<instance>/` (config, skills, sessions and process
state), and `jiuwenswarm-<instance>.log`. `setup`, `start`, `status`, `env` and
`stop`, including the research fixture, use the same root. The process-wide
`HOME` is unchanged. `JIUWENSWARM_ROOT` / `JIUWENSWARM_SRC` still select the
pinned installation and may be shared; they do not isolate runtime state.

Parallel runs need distinct runtime roots and API/Runner port blocks (and
separate worktrees for browser reports). Do not point two concurrent runs at
the same `JIUWENSWARM_HOME`. Reusing an instance name in different roots is
supported; choose the same root again when stopping or inspecting that run.

### Real cases, prerequisites and usage

`journey-basic-real-api.spec.ts` adapts seven short scenarios from
[DeepSeek Harness's real-provider tests](https://github.com/deepseek-ai/deepseek-harness/tree/d743267388641bc76f17c45ce8b4c231aed1d32c/packages/llm/llm-deepseek/tests)
and [agent journeys](https://github.com/deepseek-ai/deepseek-harness/tree/d743267388641bc76f17c45ce8b4c231aed1d32c/apps/cli/tests/profiles/headless/tests).
The implementation drives ScienceDiscovery's running product through the browser
and public APIs; it does not import either backend's agent internals.

| L3 case | User goal and independently checked result | External calls |
| --- | --- | --- |
| `response` | Receive a short answer; observe real content deltas, a provider stop marker and a completed Run | Real LLM |
| `tool` | Execute `cat command-input.txt`; a marker absent from the prompt must appear in an actual tool result and the final answer | Real LLM + local sandboxed shell |
| `files` | Read and edit a file; download the exact changed contents and verify a neighbouring file remains byte-identical | Real LLM + workspace tools |
| `memory` | Reopen the Session, inspect persisted history and ask the model to recall the previous code | Two real-model turns; client reconnection, not a server restart |
| `artifact` | Deliver an artifact, continue the conversation, reopen the Session and retrieve the same immutable version | Real LLM + workspace/artifact tools |
| `workspace` | Write a relative filename in one Session; another Session in the same Project keeps its same-named file unchanged | Real LLM + workspace tools |
| `cancel` | Cancel after actual streamed output begins; reach cancelled state, complete another request and leave no active Run | Real LLM, including a cancelled request |

Every completed Run must have nonzero product-reported input/output token usage and retains
the provider usage ledger, including on failure. These replace the former MCP
echo, ordered-addition and numeric-argument probes; there is no external MCP
server or AI judge. Each case owns its Project, Session, model and files. The
basic Project disables optional skill, planning and delegation plugins through
the public API. `--backend jiuwenswarm|legacy` changes execution only; the case
list and assertions remain identical. L4/L5 inherit these seven cases and keep
the ten existing nightly cases unchanged.

`journey-runner-recovery-real.spec.ts` adds two real API cases: the Agent chooses
to wait after Runner execution is blocked, or explains the failure and finishes
without waiting, according to the user's request. The waiting case also checks
card recovery after a browser reload and cancellation returned to the model.

The basic worker has no suite request or token budget and does not override
per-request model token settings. Its ledger records forwarded requests,
payload bytes and provider-reported input/output tokens across worker restarts.
Cancelled calls or responses without usage stay in `unreportedCalls`; measured
totals are incomplete when that count is nonzero. No token count is inferred
from payload bytes. A fresh isolated run uses a fresh runtime root.
Transport buffer guards and request timeouts remain. The seven basic cases have
three-minute deadlines; the two Runner-recovery cases have four-minute deadlines.
These are failure bounds, not monetary limits.

Research cost is separate and has not yet been measured. DRB-58/62/75 allow 90
minutes generation; DRB-59/64 allow 120 minutes. Nightly judge timeout is 10
minutes. Team generation allows 55 minutes; PUCT generation 120 minutes.
Its optional AI audit allows up to 65 more minutes when explicitly enabled
locally; both daily and release leave that audit disabled. Job setup counts toward the four-hour worker
ceiling. `fail-fast: false` retains evidence from independent workers; automatic
retry behavior is gated by the `daily` and `release` profiles and is described
below. Rebuilding a merge group repeats its model calls.
Monthly usage is the sum of actual provider usage across queue attempts,
approximately 30 daily runs and version candidates; provider rates and actual
call counts, not timeout ceilings, determine money spent.

`prepare-real-research.sh` runs only for research workers. Biomni workers
prepare one task selected by the frozen plan, at dataset revision
`e1c8ca5e11a620087bc48d97888eb69176a1f235`, using approved `HF_TOKEN` access.
The DRB evaluator remains pinned to `852f4022d1f98fb707222e395405136e8f0e8d52`.
Missing prerequisites fail before model calls; they do not filter selection.

`observe-real-shard.sh` wraps the shard command of every real worker. It
writes a host baseline, the system journal lines that name privilege use,
memory exhaustion or a shutdown, and a memory, disk and load sample every five
minutes to the step log. They are the only record left when GitHub stops a
hosted runner before a worker finishes, because that job's upload steps never
run. The observation is best effort and never changes the shard's exit status.

Research preparation and `run-research-python.sh unit` share the exact pins in
`research-requirements.txt` and require binary wheels, including on Python 3.14.
Both default to Python 3.14 independently of the product service environments;
`SCIENCE_RESEARCH_PYTHON` overrides only the benchmark interpreter. The existing
offline research UT check therefore exercises the same dependencies as real
workers without model calls or gated dataset downloads. The shared runner runs
`run-research-python.sh prepare` before the UT slice, so the evaluator checkout,
the interpreter and the wheels are downloaded there, not inside a UT case's time
budget.

### Transient model-gateway faults in the real-model suite

A real-model case can fail because the configured provider answered with a
server error, not because the product ran and did not deliver. The suite
tells the two apart. A failure that carries a gateway status (500, 502,
503, 504) together with a provider marker — the gateway's own `181001`
model-call code, `new_api_error`, `model_not_found`, "no available channel" —
is recorded as `PROVIDER_FAULT` rather than `FAIL`. So is a stream that
answered `200` and then broke on the wire: `read ECONNRESET`, `other side
closed`, `socket hang up` or `UND_ERR_SOCKET` together with the same gateway
marker carries no status at all, and is recorded as `PROVIDER_FAULT:
provider-transport`:

- the provider's own text is kept unchanged in the failure record;
- the case counts as executed, and the cases that passed in the same job stay
  `PASS`;
- the accounting reports `PROVIDER_FAULT: <case>` instead of `FAIL: <case>`,
  and the suite's status is `PROVIDER_FAULT` rather than `FAIL`;
- the fault stays visible in the verdict, the step summary and the artifacts.

**A soft classification is not a soft pass.** A planned case that only faulted
is an unverified case: the product was never checked in it. It remains
unverified until the profile's allowed attempts produce a `PASS`. The required
real-E2E check therefore does **not** pass while a provider fault remains after
those attempts:

| Outcome | Status | Exit code |
| --- | --- | --- |
| Every planned case passed | `PASS` | 0 |
| A provider fault remains (no product failure) | `PROVIDER_FAULT` | non-zero |
| A product failure | `FAIL` | non-zero |

The two failure kinds stay apart in the accounting — a provider fault is never
reported as a product `FAIL`, and a product failure is never softened into an
outage. Neither one is a first-attempt pass. The paid `daily` and `release`
profiles may retry either kind once, and a retry `PASS` makes that case green in
the final result while retaining the first-attempt record. The `pr` and `merge`
profiles keep the first failure as the final result. The same accounting floor
is applied in the worker, the shard summary, the suite reconcile and the
shared-plan summary.

An authentication (401/403) or rate-limit (429) answer is a decision, not an
outage, and a delivery miss or the product's stalled-run wording is the run's
own verdict; none of those four is ever soft-classified, even when another text
in the same case names the gateway. A semantic failure is not one of the four:
it records what one step printed, so a sibling text that names the gateway
outvotes it — see the four-verdict rule below. The provider context has to name
the gateway itself: a product delivery failure that merely quotes a provider
status — the words "provider", "llm", "gateway" or "upstream" beside a `500` —
is the product's own failure and stays a `FAIL`.

A delivery miss outranks the gateway: it is the product's own verdict, so it
stays a `FAIL` even when it carries the provider's words with it. An assertion
diff is not that verdict — Playwright appends the failed `expect()` to the
error it saw, so a gateway outage reaches the accounting with the assertion
block attached. Four shapes therefore stay apart:

- a delivery miss, with or without the gateway's words, is a `FAIL`;
- a status-less transport break is checked before that product report, because
  the failed case text wraps the provider's words in `delivery_status=failed`,
  which is the product restating a run that died on the wire, not evidence it
  mishandled a complete answer;
- an assertion diff that carries the gateway's own status and context — the
  `181001` model-call code, `model call failed`, `openai api`,
  `chat/completions` beside a 5xx — is the outage and becomes `PROVIDER_FAULT`;
- an assertion that only quotes a bare provider word beside a status is the
  product's own failure and stays a `FAIL`.

A verdict recorded beside the outage outranks it. A case records one text per
failed `expect()` or hook, so four kinds of text keep the case a `FAIL` even
when a sibling text names the gateway: a delivery miss, a 401/403 answer, a 429
answer, and the product's stalled-run wording. A timeout whose own text also
names the gateway's status and context — the `181001` code, `model call failed`,
`openai api` or `chat/completions` beside a 5xx, e.g. `Error code: 504 - Gateway
Timeout` — or the gateway's routing failure is the outage, not the stalled run,
so it is not one of the four. A bare `504 Gateway Timeout` that names no gateway
context is a status the product's text quotes, stays a `FAIL`, and vetoes the
case like the other stalled-run wording. Every other text — an assertion
wrapper, a thrown API error, a semantic verdict — records what one step printed
rather than a verdict on the run, so a sibling text that names the gateway
outvotes it.

The "a soft classification is not a soft pass" floor above applies to each
attempt. A `daily` or `release` retry can produce a final pass only when the
rerun itself passes; the first-attempt fault remains in the artifacts and
summary.

Failed-case retrying is enabled only for the paid `daily` and `release`
profiles. In those profiles, every executed `FAIL` or `PROVIDER_FAULT` case is
run once more in its own evidence directory. The first attempt remains in the
artifacts and in `firstAttempt` / `retryHistory`, while the second attempt
supplies the final case result. A retry that passes is counted as
`passed_after_retry` and shown in the shared-plan summary. A failed or missing
retry report keeps the case and the layer failed. The PR `pr` and merge-queue
`merge` profiles do not retry a failed case, so their first failure remains the
final result.

The retry worktree is created from the committed `HEAD`. CI checkouts are clean by contract, while a local daily or release run refuses to retry when the parent checkout has uncommitted changes, so the retry cannot silently test a different tree.

The retry policy intentionally includes product `FAIL` results in `daily` and
`release` because those profiles validate paid live-model journeys against
intermittent external conditions. The retry evidence makes recovered failures
visible without changing the final gate semantics for cases that remain failed.

### L5 active-public benchmark and baseline candidate

For a full L5 CI run, open **Actions → Release → Run workflow** and select
the branch to validate. The workflow uses `application/package.json` from
that branch to stamp the binary artifacts. Both the Nightly and Release
workflows require the `standard`, `sdk`, and `privileged` Linux external ST groups.
**Actions → CI → Run workflow** with `profile=release` runs the reusable
L5 gates and records UT/ST coverage. It does not invoke the separate Linux
external ST workflow. Use **Release** to verify the entire release gate.
Version tag pushes also create a
draft Release after the gate passes. Release validation uses its own
concurrency group, independent of the branch's ordinary CI.

The release profile runs the cumulative CI gates and complete real E2E suite,
including the L3/L4 cases and all 45 active public BiomniBench-DA tasks.
The shared real E2E workflow defaults to two concurrent workers across the
whole matrix. Manual runs accept `max-parallel` values of 1, 2, 4, or 8.
Invalid reusable-workflow inputs fail planning before any worker starts.
Merge queue, nightly and release-tag runs use two workers.

The real case counts are L3 **9**, L4 **20**, L5 **66**. L5 includes 45 active
public BiomniBench-DA tasks, with one task per isolated worker, sharing the
selected concurrency limit and a six-hour worker ceiling including preparation. The
other 50 upstream tasks remain private. The seeded literature-review journey
remains quarantined pending its saved models, connector and skill setup.

Biomni measures each task's rubric score, tool-call count and rounds, sampled
worker RSS, end-to-end time and generation/Judge tokens. Every field is required;
missing, duplicate or mismatched metrics fail the aggregate. All original data
formats and nested paths are retained; large inputs are streamed into local
fixtures rather than sent through the buffered HTTP upload endpoint.

`SCIENCE_AGENT_EVOLVE_INHERIT_THINKING=1` pins Evolve budget previews and launches
to the parent run's thinking mode and effort, ignoring agent-proposed overrides.
The real E2E workflows enable it so candidate generation retains the configured
`enabled` / `low` policy. Leave it unset to permit explicit search overrides.
Evolve completion logs include per-attempt wire budgets, thinking controls and
compatibility-stripped field names, without prompts, responses or credentials.

Biomni workers in both real-E2E workflows, and the serial driver including
recovery, pin generator and judge thinking to `enabled` + `low` as the requested
L5 budget policy. They ignore the repository variables
`E2E_LLM_THINKING_MODE`, `E2E_LLM_THINKING_EFFORT`,
`BIOMNI_JUDGE_THINKING_MODE` and `BIOMNI_JUDGE_THINKING_EFFORT`;
other real workers retain these overrides. A Biomni A/B experiment therefore
requires a separate configuration change. No A/B capability conclusion is
claimed; #817's validation remains open. The five exclusions are submitter-requested
scope retirements without per-case invalidity/flake evidence; see the benchmark
README for the policy record.

The checked-in `biomni-gate.json` retains historical **50-case** observations
from two complete A3 diagnostic runs: mean score 67.7, total tokens 195,099,712,
tool rounds 2,042, research time 1,312.753472 minutes and task-peak RSS P95
11.201639801 GiB. Its explicit population policy scales the summed research
time budget by 45/50 before applying warning/block ratios: effective research
time is 1,181.478125 minutes. Total tokens and tool rounds are collected and
reported as diagnostics, with no warning or blocking regression thresholds in
temporary or approved compare mode.
Mean and P95 remain unscaled historical references, not measured 45-case
figures; population-shift calibration is still required. All 45 active valid
results are required. A score drop of 3 points warns and 5 points blocks;
research time and memory have independent configured limits.
Per-task status and metrics appear in JSON, Markdown and the GitHub step summary.
The resumable serial driver finishes all first-pass tasks before classified
evaluation-only/end-to-end recovery, with at most three additional retries per
task. Failed attempts remain in diagnostic records and separate known-cost
accounting. All reported official Judge usage, including failed attempts and
evaluation-only recovery, counts toward the unchanged token thresholds.
Only proven transport failures may leave usage unknown after scoring succeeds:
the known total is a lower bound and always warns; reaching the known-cost
blocking threshold still blocks. Missing usage from scored or malformed responses
remains blocking. Temporary success is not approved capability non-regression.
Explicit candidate and approved compare modes remain available; no run
automatically approves or replaces a baseline.

Set `CI_BIOMNI_RUNNER` to a Linux x64 runner with adequate storage and RAM.
The public data total is approximately 83 GB counting copies across tasks;
workers download only their selected task and reserve room for a separate
workspace copy. Ordinary runners can fail disk preflight on large tasks.
See [BiomniBench-DA gate](../test/benchmarks/biomnibench-da/README.md) for exact
metric scopes, runtime prerequisites, baseline approval and retained artifacts.

### Results and dashboard compatibility

Each worker always uploads score-only `real-e2e-results-<shard>` and complete
`real-e2e-evidence-<shard>` separately (seven-day retention). The score staging
allowlist remains exact `benchmark-metrics.json`, `team-metrics.json`,
`evolve-metrics.json`, `case-metrics.json` plus tagged plan/summary/preflight
JSON. Raw prompts, model text, traces and credentials never belong in a score
artifact.

The aggregator retains the existing **real-e2e-results** artifact for dashboard
consumers, with a single suite-level plan/summary and namespaced per-case scores.
`real-e2e-verdict` carries the aggregate failure reasons. Mock `e2e-results`
continues to contain complete HTML, linked screenshots and results. Keep large
diagnostic traces separate if that artifact exceeds the dashboard limit.

For `merge` (L3), `daily` (L4) and `release` (L5), real accounting also publishes a **case execution**
table in its job summary and in `case-execution-details.md`. Nightly copies the
same Markdown into its outcome summary. The combined `real-e2e-results` artifact
contains both that file and `dashboard-summary.json`, whose optional generic
`table` declares ordered columns, producer-formatted string cells and a generic
`group: {key, label}` identifying the frozen profile (for example,
`{"key":"daily","label":"L4 · daily"}`). Its count
fields partition the selected plan; cases without a verified pass or skip count
as failed. The existing gate verdict, slice summary, PUCT review and Biomni
suite report remain separate. Each table contains only its own profile's
selected identities and counts; L3, L4 and L5 are never added together.
`pr` does not run real E2E and does not publish this table.

Rows include every selected identity, ordered by recorded `started_at`, then
untimed cases by case ID. Score uses only `evaluation.overall_score`,
`evaluation.total_score`, or `evaluation.score`, in that order. Duration uses
only `generation_duration_ms / 60000`; it never falls back to end-to-end or
worker wall time. Evaluation duration uses only `evaluation.duration_seconds / 60`
(`evaluation min`). Generated tokens use recorded completion/output tokens,
judge tokens and totals retain their recorded scopes, and no split is inferred
from a total. Peak RSS bytes are divided by `1024 ** 3` for the fixed memory
column. Missing optional measurements display `n/a` and do not affect gating.
Biomni Judge and total token cells with incomplete accounting show `≥` and the
total cell includes the number of attempts with unknown usage.
Only identity cells and numeric measurements enter the table and summary.

The table reads the staged projection, whose `execution_metrics` keep only
these numbers, so every measurement is computed before staging. Judge tokens
fall back to the sum of `evaluation.judge_calls[].usage.total_tokens` only when
every recorded call reports one. Real cases with a Session collect shared
`measurements` before cleanup through `test/helpers/case-measurements.ts`:
generated and total tokens from `GET /api/sessions/:id/usage` when every
invocation is reported with all three token counts, and tool calls as distinct
`trace.id`/`toolCallId` values in the Session's run, subagent and evolve event
streams (0 when every stream was read and none had a tool call; omitted when a
stream is missing or truncated). Invocation count is never a tool call count.
These fields join the case's existing benchmark, team or evolve metrics; other
cases write `case-metrics.json` with their plan `case` id and tagged `key`.
A case matched by two metrics documents shows no measurements, so each case
keeps exactly one. Collection never fails a case or spends its time budget.

## Coverage reporting

Coverage is recorded by the runs that gate, not by a second one. The `UT` and
`ST` jobs run their layer with `--coverage` — `pnpm ci:ut -- --profile <profile>
--coverage`, and the same for `ci:st` — which measures exactly that execution
and changes nothing about which cases are selected. Each job uploads what its
run wrote, `<CI_RESULTS_DIR>/<layer>/tagged/coverage/`, as `ut-coverage` or
`st-coverage`, including when the run failed.

What a run records:

- **Node.** Each worker keeps its one-file-per-process isolation and adds V8
  coverage, which the Node processes a test starts inherit — a Runner a test
  launches from `services/runner/dist/server.js` is measured too. Much of what
  a test executes arrives through built output, so a coverage run re-emits the
  build with source maps and records built code against the TypeScript it came
  from. Each test file leaves one lcov whose records name that test file and a
  repository-relative source.
- **Python.** Every interpreter the run starts imports
  `test/support/tagged/python/coverage-hook` and measures itself: the pytest
  worker, and any Python a test launches — `services/api`'s paper tests start
  `services/paper/paper_worker.py`, which is product code no pytest run
  reaches. The data is combined into one coverage.py report over the product
  roots (`services/*/src`, the paper worker, Runner workloads, bundled
  skills), so a product file nothing imported counts as 0% rather than
  disappearing. Every start is logged with whether it could be measured; an
  interpreter without `coverage`, or a sandbox that cannot write the data
  directory, is reported rather than silently missing. Today the only
  unmeasured starts are the Runner asking the system `python3` where its
  standard library lives, which runs no product code. Python the Runner
  executes inside bubblewrap starts from `--clearenv` and so never loads the
  hook — by design, since what runs there is a test's snippet, not the
  product.
- **`manifest.json`** records the plan digest, the run's planned, executed and
  passed counts, how many Node test files owed coverage, and the Python
  process census.

The `Coverage` job `needs` UT and ST, downloads both artifacts and runs
`node scripts/coverage-report.mjs` (`pnpm coverage:report`), which only reads
and merges files: it executes no test and starts no process. It credits a
source file with everything any layer executed in it — a unit test of its own
package, another package's test reaching it through a dependency, the system
test driving it end to end — and merges records for one file line by line.
Built output, installed dependencies, the test harness and the tests
themselves are not attributed. The run page shows the merged figure for Node.js
and Python, then what each layer contributed on its own, its job result and
counts, and any Python process that could not be measured. The coverage report
reflects the plan that executed, including affected ST selection on PR and merge
queue runs. Nightly and both manual release-profile entries run the full eligible
plan in the reusable CI workflow. The mocked browser E2E is not measured.
Tag-triggered release validation skips both coverage recording and reporting.

A case the plan leaves out is missing from coverage for one reason, the
selector: a `status:external` case — `services/memory-graph` has 77, all
needing a live Neo4j — is absent from coverage because it is absent from the
gate's run.

Reproduce CI locally with:

```bash
export CI_RESULTS_DIR=$PWD/.ci-results CI_RUNTIME_DIR=$PWD/.ci-runtime
pnpm ci:ut -- --profile pr --coverage
pnpm ci:st -- --profile pr --coverage
pnpm coverage:report -- --layer ut=.ci-results/ut/tagged/coverage \
  --layer st=.ci-results/st/tagged/coverage
```

If a layer's job passed, every test file it ran must have left coverage and
its measured Python must have a report; the merge step fails when one did not,
because that is a pipeline defect, not a partial result. If a layer's job
failed, its upload is summarised as far as it goes and labelled partial, and
the step succeeds: nothing is re-run to fill the gap, and the job's own
failure stays the signal. Coverage percentages are informational — there is no
threshold. CI uploads separate SHA-qualified Node.js and Python artifacts
containing the merged and per-group `summary.json` files.

## Test tags and CI selection

`.ci/test-catalog.mjs` classifies every repository CI test family as a stable
case, for the CI scheduler and the merge-request result table. It is metadata
over the layer entry points above, not a second test suite and not the list of
cases a layer runs — that list is the plan. Cases inherit the environment
envelope of their layer; when one child needs a stricter capability, split it
into a separate case instead of weakening the tag. Each case has tags for all
required environment dimensions:

- `arch:amd64|arm64`
- `llm:none|stub|real|unreviewed`
- `npu:none|required|unreviewed`
- `sandbox:none|bubblewrap|seatbelt|host|unreviewed`
- `layer:ut|st|e2e`, `container:*`, and runtime `network:*`

No case carries `sandbox:seatbelt` today: the macOS Seatbelt tests live in
`services/runner/src/macos-seatbelt.test.ts` and carry `os:macos`, so the
Linux/amd64 target this repository's CI plans against never selects them. They
no longer skip themselves off macOS — a Linux run simply does not contain them,
and a macOS plan would.

List the vocabulary or cases without executing tests:

```bash
pnpm ci:tags
pnpm ci:tags -- --json
pnpm ci:list
pnpm ci:list -- --tag layer:e2e --tag llm:stub --tag arch:amd64
pnpm ci:list -- --tag llm:none,llm:stub --exclude npu:required
pnpm ci:list -- --tag arch:arm64 --json
```

Repeated `--tag` clauses are AND conditions. Commas inside one clause are OR,
and every `--exclude` removes a match. `--case <id>` selects exact case IDs and
can be combined with tags. JSON output is intended for CI matrix generation.

Run the selected existing entry points with the same filters:

```bash
pnpm ci:run -- --tag layer:st --tag llm:stub --tag arch:amd64
pnpm ci:run -- --case e2e.mocked
```

`ci:run` requires at least one positive `--tag` or `--case`, verifies the
native architecture, and preflights every selected case before starting any
of them. Live cases additionally require `CI_ALLOW_REAL=1` and their documented
credential variables.

The NPU layer is the tagged plan too. `pnpm ci:st:npu` runs
`node test/support/tagged/shared.mjs run --profile npu --slice st`, the `npu`
policy of `test/support/tagged/profiles.mjs`: every `npu:required` ST case on
Linux/amd64, instead of a hand-written script list. Today
`services/runner/workloads/npu-smoke-test.py` is the only source that carries the
tag, so the plan holds one case; the evolve NPU scoring chain joins the layer
when #2237 lands it with the same tag. It fails closed rather than skipping: the
layer needs `CI_ALLOW_NPU=1` and an explicit `SCIENCE_AGENT_NPU_PYTHON` from the
dedicated NPU environment, and its preflight runs that interpreter to prove
MindSpore selects an Ascend target — an exported variable cannot answer for a
host without a device, and a host without the device or the variable fails the
layer with `UNVERIFIED_CAPABILITY`/`BLOCKED` instead of reporting a pass.
`services/runner/workloads/npu-smoke-test.py` asserts `device_target=Ascend` and
`result=[4,4,4]` itself and exits non-zero otherwise, so a CPU build cannot
leave the layer green.

The strictness differs by entry point. The layer requires
`SCIENCE_AGENT_NPU_PYTHON`; the probe and the workload argv fall back to
`python3`, which is what the raw tag query uses on a prepared host:

```bash
node test/support/tagged/shared.mjs run --npu required
```

Its catalog entry (`st.npu-smoke`, Linux/amd64) explains the host requirement;
the generic image has no device, driver or MindSpore runtime, so it remains
blocked there.

E2E agent turns run on JiuwenSwarm behind the adapter, `run-e2e.sh`'s
default and the backend the product ships; after the journeys the layer runs
the JiuwenSwarm checks (`test/contract/jw-only/live.mjs`) against the same
stack, and their outcome is part of the layer's exit code.
`CI_E2E_BACKEND=legacy` runs the same journeys on the built-in loop while it
still exists, with reports under `e2e[-group]-legacy`. The layer installs and
starts JiuwenSwarm itself (`scripts/jiuwenswarm.sh setup` then `start`) before
the stack comes up, so nothing needs to be running beforehand; cache
`.sciencediscovery-data/jiuwenswarm` to avoid repeating the ~1.5 GB install on
every run. UT's tests that declare `swarm:required` run their agent turns on
JiuwenSwarm too: the shared runner starts one instance and one adapter through
`scripts/with-jiuwenswarm.sh` and gives it to them one at a time (see
[Parallel UT processes inside one job](#parallel-ut-processes-inside-one-job)),
while the ST slice starts one instance per concurrent worker (see
[Parallel ST processes, one JiuwenSwarm instance each](#parallel-st-processes-one-jiuwenswarm-instance-each)).

## The sandbox capability

UT is one layer. A test that drives a real bubblewrap sandbox says so with
`sandbox:bubblewrap`, and that is the whole mechanism: the plan turns the tag
into a preflight, and a host that cannot create the user namespaces bubblewrap
needs fails the entire run rather than quietly running the rest.

```bash
bwrap --ro-bind / / --dev /dev true && echo sandbox ok
```

On Ubuntu 24.04 a failure here is usually the AppArmor restriction on
unprivileged user namespaces, which every job that needs the sandbox clears
with `sudo sysctl --write kernel.apparmor_restrict_unprivileged_userns=0`.

When adding a UT test, put it in the package or suite that already matches its
requirements, and never weaken an isolation assertion so a test can run without
the sandbox; see [.agents/skills/ci/SKILL.md](../.agents/skills/ci/SKILL.md).

`pnpm ci:catalog:check` is the guard. It fails when a scheduler case has an
unknown tag or the wrong number of values for a dimension, when a workspace
package's test file sits outside the shared runner's collection patterns and so
would be run by no layer at all, when a package has a test script but no test
file, when a layer runs something that is not a slice of the shared plan, or
when an entry point drifts off that slice. `pnpm ci:selftest` runs the
regression tests for that guard, and the UT layer runs it.

## Build

Build the current host architecture. Using `.ci` as the build context makes it
impossible for the Dockerfile to copy the product checkout into a layer.

```bash
docker build --file .ci/Dockerfile --tag sciencediscovery-ci:test .ci
```

Build both supported Linux architectures and publish a manifest:

```bash
docker buildx build \
  --platform linux/amd64,linux/arm64 \
  --file .ci/Dockerfile \
  --tag <registry>/sciencediscovery-ci:<tag> \
  --push \
  .ci
```

For a local, non-pushed multi-architecture artifact, replace `--push` with
`--output type=oci,dest=sciencediscovery-ci.oci`. Docker cannot `--load` a
multi-platform manifest into its classic local image store.

## Source and result mounts

The repository has no submodules, so a plain checkout is enough. Mount a real
checkout rather than a linked Git worktree: a worktree's `.git` file points at
the main repository and is not portable into the container.

All commands use the same mounts. `<host-results>` should be a new or empty
directory for the run, and it must already exist and be owned by the invoking
identity: Docker creates a missing bind-mount source as root, and the container
then cannot write its reports.

Mount the checkout at `/src`, which is also the image's `WORKDIR`. Do not mount
it at `/workspace`: the Runner's bubblewrap sandbox mounts the Session
workspace over that exact path, so a checkout there is shadowed inside the
sandbox. Five Runner tests fail that way — the two `scientific-execution`
subcases lose their fake managed interpreter and exit 127, and the three NPU
Broker cases see their `/workspace`-prefixed arguments re-anchored into
doubled paths.

```text
-v <repo>:/src
-v <host-results>:/ci-results
```

The container installs into the mounted checkout, so `node_modules` ends up
bound to the container's pnpm store. The next host command then aborts with
`ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`, because pnpm wants to purge the
modules directory and refuses to do so without a TTY. Rebind it with
`CI=1 pnpm install --frozen-lockfile` before working on the host again, or give
the container a checkout of its own.

Run with the checkout owner's numeric identity so generated dependencies,
build output, and reports remain writable on the host and permission-sensitive
tests do not acquire root's bypass privileges:

```text
--user "$(id -u):$(id -g)"
```

The image also defaults to its unprivileged `node` user (UID/GID 1000), but the
explicit flag is portable to Linux agents whose checkout owner uses another
numeric identity.

Runner tests and mocked journeys execute bubblewrap inside Docker. Use the same
non-privileged sandbox allowances as the product's checked-in Compose file:

```text
--security-opt seccomp=unconfined
--security-opt apparmor=unconfined
--security-opt systempaths=unconfined
```

Do not add `--privileged` or mount the Docker socket. A host that denies
unprivileged user namespaces still blocks the real sandbox; see
[Known limits](#known-limits).

Optional cache volumes speed up repeated dependency and browser installs:

```text
--mount type=volume,source=sciencediscovery-ci-cache,target=/ci-cache
```

That volume is not only a cache: CI points `CI_RUNTIME_DIR` below it, so it also
holds the E2E stack's `data/envs`. (Without that variable — a laptop run — the
E2E layer falls back to the repository-local, gitignored `.e2e-data/` instead of
the data directory a personal instance uses.) Those service environments are *editable*
installs whose `.pth` files record the absolute source path, so a volume
populated from one checkout location is unusable from another. After changing
the mount path, drop `/ci-cache/sciencediscovery-e2e` and
`/ci-cache/sciencediscovery-tests` (or the whole volume); otherwise the stack
starts and the service dies with `ModuleNotFoundError`, and the E2E layer
reports BLOCKED because it never became healthy.

## One command per layer

From the repository root, substitute absolute host paths for `<repo>` and
`<host-results>`.

UT:

```bash
docker run --rm \
  --user "$(id -u):$(id -g)" \
  --security-opt seccomp=unconfined \
  --security-opt apparmor=unconfined \
  --security-opt systempaths=unconfined \
  -v <repo>:/src \
  -v <host-results>:/ci-results \
  sciencediscovery-ci:test pnpm ci:ut
```

ST:

```bash
docker run --rm \
  --user "$(id -u):$(id -g)" \
  --security-opt seccomp=unconfined \
  --security-opt apparmor=unconfined \
  --security-opt systempaths=unconfined \
  -v <repo>:/src \
  -v <host-results>:/ci-results \
  sciencediscovery-ci:test pnpm ci:st
```

E2E (mocked only):

```bash
docker run --rm \
  --user "$(id -u):$(id -g)" \
  --env E2E_COMMIT_SHA="$(git rev-parse HEAD)" \
  --security-opt seccomp=unconfined \
  --security-opt apparmor=unconfined \
  --security-opt systempaths=unconfined \
  -v <repo>:/src \
  -v <host-results>:/ci-results \
  sciencediscovery-ci:test pnpm ci:e2e
```

The selector can replace the final command on capability-driven workers. For
example, this runs only hermetic ST cases compatible with amd64 and no NPU:

```bash
docker run --rm \
  --user "$(id -u):$(id -g)" \
  -v <repo>:/src \
  -v <host-results>:/ci-results \
  sciencediscovery-ci:test \
  pnpm ci:run -- --tag layer:st --tag llm:stub --tag arch:amd64 --exclude npu:required
```

Set `CI_RESULTS_DIR` only when the result mount uses a different in-container
path. The default E2E invocation chooses internal loopback ports, generates an ephemeral
local API token, builds and starts its own stack, installs the pinned Chromium,
and always stops the stack while collecting reports. It never reads
`E2E_LLM_*` and cannot select the `real` Playwright project.

For local E2E, both `CI_RUNTIME_DIR` and `CI_RESULTS_DIR` accept relative paths,
for example `CI_RESULTS_DIR=.tmp/ci-results CI_RUNTIME_DIR=.tmp/ci-runtime pnpm ci:e2e`.
The E2E entry resolves them against the repository root before starting services
or Playwright. Direct `bash .ci/run-e2e.sh mocked` invocations follow the same
rule, so npm's `.e2e` working directory cannot move the data or journey reports.
Absolute paths retain their existing locations. The browser-free path regression
checks are included in `node --test .ci/ci-contract.test.mjs`.

`E2E_COMMIT_SHA` gives journey reports an immutable revision even when the
mounted checkout is a linked worktree whose external Git metadata is not
visible in the container. A regular clone can still resolve its own SHA, but
passing the value explicitly keeps the command identical across both layouts.

The first E2E run downloads the Chromium revision pinned by
`test/e2e.package-lock.json`. The raw launcher defaults `SCIENTIFIC_ENVS=0` and
does not invoke managed-environment setup by itself. The tagged mocked runner
sets `E2E_SCIENTIFIC_ENVS=1` only for a batch whose entries include
`test/journey-prepare-environment.spec.ts` (J3), so that lane provisions the
managed Python base (~330 MB on a cold cache) and J3 asserts it is ready. Every
other mocked lane runs with `0` and never accesses conda channels. A J3 setup
failure still reports BLOCKED, never a pass. A separate, explicitly
network-enabled job may also set `E2E_SCIENTIFIC_ENVS=1` and reuse a pre-seeded
`CI_RUNTIME_DIR`.

## Results

The host directory mounted at `/ci-results` receives:

```text
ut/
  run.log                          # the layer entry point's own log
  summary.json                     # the layer's exit code and per-step timings
  tagged/                          # the frozen plan and its accounting
    plan.json
    preflight.json
    summary.json                   # planned / executed / passed / failed / skipped
st/
  run.log
  summary.json
  tagged/
e2e/
  run.log
  stack.log
  summary.txt
  playwright-report/
  test-results/                  # results.json, failure screenshots/traces
  journey-reports/               # report.md/html and step screenshots
selection/
  run.log                         # selected case commands and combined output
  summary.json                    # selection, tags, result paths and outcomes
```

`run-layer.mjs` stops at the first failing UT/ST command and records every
attempted command, exit code, and duration. It gives each run a unique
`SCIENCE_AGENT_DATA_DIR` below `CI_RUNTIME_DIR` (default
`/ci-cache/sciencediscovery-tests`) and removes it afterward, so tests cannot
leave generated logs or bootstrap tokens in the source mount. The E2E entry propagates
Playwright's exit code after copying the HTML report. Everything else is written
into the results while the run is still going: `test-results/` (through
`E2E_OUTPUT_DIR`) and `journey-reports/` as each journey ends, and `run.log`
and `stack.log` line by line. A run that is cancelled or killed therefore
keeps the evidence of every journey that finished, and a failed journey's
first error lines follow its `journey report (FAIL)` line in `run.log`.

The default mocked suite passes today: 8 passed and 2 skipped against an
isolated local stack. Both skips are preconditions, not coverage — J3 is
BLOCKED because the generic command keeps `SCIENTIFIC_ENVS=0`, and the
connector case is skipped for the same class of reason. Playwright exits 0 on
a skip, so a job that only reads the exit code reports a blocked journey as a
pass; read the counts and the not-passed titles as well.

The earlier note here claimed J4 must stay red because only the main
artifact reached the Project catalog. That is no longer the failure: J4 was
red because it still drove the SubAgent card as an inline disclosure, which
`fix(web): open SubAgent runs in a dedicated view` replaced, and it never
reached the artifact assertions. With the journey following the card into its
own conversation, both declared artifacts do appear.

## Known limits

The default image is intentionally hermetic with respect to models and external
services. The following checks need capabilities that a generic repository CI
container cannot safely or reliably provide.

| Test or capability | Missing generic-container capability | Recommended execution |
|---|---|---|
| `test/api/run_real_smoke.sh` | Live model endpoint, credential, outbound network, billable/rate-limited calls | Separate secret-bearing job with `CI_ALLOW_REAL=1` and `SCIENCE_AGENT_LLM_BASE_URL`, `SCIENCE_AGENT_LLM_MODEL`, `SCIENCE_AGENT_LLM_API_TOKEN`; select `st.agent-loop-real` |
| `npm --prefix .e2e run test:real` and `journey-real-request.spec.ts` | Live OpenAI-compatible endpoint and `E2E_LLM_*`; the real project is deliberately absent by default | Dedicated job with `CI_ALLOW_REAL=1` and the three `E2E_LLM_*` variables; select `e2e.real`, never add it to `pnpm ci:e2e` |
| Real NPU workloads such as `services/runner/workloads/npu-smoke-test.py` | Vendor device nodes, drivers, runtime libraries, model/data assets, and a dedicated Linux/amd64 NPU host | Hardware-specific runner with explicit device mounts and its own acceptance record; select the opt-in `st-npu` layer (`CI_ALLOW_NPU=1 pnpm ci:st:npu`), which runs the `npu` profile of the tagged plan |
| Full bubblewrap execution when the host denies unprivileged user namespaces | Docker flags cannot override a host kernel/AppArmor policy that rejects user namespace creation | Run on a Linux worker with user namespaces enabled; record UT/E2E as BLOCKED if the bwrap preflight fails |
| Host-only sandbox fallback/full-profile validation | A container cannot reproduce every host `/proc/sys`, AppArmor, LXC, and distribution-specific bwrap combination | Keep the existing stubbed capability/unit tests in UT; run real preflight/fallback checks on representative native hosts |
| Docker Desktop on macOS/Windows | The product runner requires Linux user/mount namespaces and bubblewrap | Use a native Linux CI worker or VM |

The tag catalog keeps unsupported generic-container capabilities discoverable
instead of silently dropping them. For example,
`pnpm ci:list -- --tag npu:required` lists `st.npu-smoke` with its limitation.
On a dedicated Linux/amd64 NPU environment, set `CI_ALLOW_NPU=1` and point
`SCIENCE_AGENT_NPU_PYTHON` at the MindSpore-enabled interpreter, then run
`pnpm ci:st:npu`: the layer runs the tagged `npu` policy — every `npu:required`
ST case, which today means the smoke workload until #2237 adds the evolve chain
— and its preflight fails the whole run unless that interpreter reports an
Ascend device target. An arm64 NPU host needs a wider policy and wider source
tags first, because the policy targets Linux/amd64.

The shared runner prepares the workspace itself (`pnpm install
--frozen-lockfile`, `pnpm build`), so the host needs a package registry or a
warm pnpm store and network access; it does not install the Python services on
the ST slice, so a case that starts a sidecar (the evolve chain starts
`services/evolve` with `uv run --frozen`) also needs a warm `uv` cache. The
generic image has none of these dependencies and remains blocked.

The hermetic `test/api/run_m1_smoke.sh` is supported and is the ST entry. A
missing historical/example command such as `test/gateway/run_m0_smoke.sh` is
not classified as unsupported; it simply is not part of this revision.

### Ubuntu sources for real E2E

The bubblewrap installer isolates both APT commands to the signed Ubuntu
sources in `/etc/apt/sources.list.d/ubuntu.sources`. On older or self-hosted
Ubuntu runners set `SCIENCE_APT_UBUNTU_SOURCES` to the absolute path of an
Ubuntu-only source file, such as a verified `/etc/apt/sources.list`. A missing,
empty or unreadable file blocks setup before either command runs.
