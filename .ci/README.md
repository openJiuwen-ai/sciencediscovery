# ScienceDiscovery CI

Current CI policy defaults the selected test backend to Hyperbot; individual workflows may explicitly select JiuwenSwarm where required. Desktop browser journeys use the migrated Desktop runners, not the retired web UI.

The shared tagged runner freezes the L1, UT, and ST plan from source
declarations. Desktop Playwright entry points collect and reconcile their own
plans. Distribution jobs build and validate the deliverable artifacts.

## Five cumulative tiers, one source catalog

| Profile | Trigger and coverage |
| --- | --- |
| L1 | Every PR, including drafts, runs architecture, typecheck, catalog, metadata, and documentation checks. Documentation-only changes use the documentation fast path. |
| L2 / `pr` | Non-draft PRs add hermetic UT/ST and Linux binary and Docker gates. Changed paths can also select Desktop browser checks and manifest-driven ST groups. |
| L3 / `merge` | The merge queue reruns L1, UT, and ST on the group SHA and adds Desktop mocked checks, UI-ST, the basic real shard, and the isolated Desktop smoke. Changed paths also select applicable system ST. |
| L4 / `daily` | Nightly runs when dispatched by the project schedule or manually and adds the full scheduled real plan, Linux binary, Windows installer, macOS ARM64 DMG/ZIP, and Docker gates. Nightly also requires native real ST and Linux external ST. |
| L5 / `release` | Release adds the active public release benchmark cases and requires Linux external ST. A passing version-tag run prepares the draft Release and its assets for maintainer publication. |
| `package` | Manual packaging runs L1 and the selected distribution builds. |

`ci.yml` accepts `pr`, `merge`, and `release` for direct dispatch. Use the
**Nightly** workflow for a manual full L4 run and **Release** for a manual full
L5 run. Direct **CI** dispatch with `profile=release` runs the reusable L5 jobs.
Nightly and Release separately call `external-st.yml` for its three Linux
fixture groups (`standard`, `sdk`, and `privileged`). Both manual L5 entry points
collect UT/ST coverage. Version-tag runs skip coverage.

### Local entry points

Run from the repository root. Use a writable results and scratch directory in
a local shell.

```bash
export CI_RESULTS_DIR=.tmp/ci-results CI_RUNTIME_DIR=.tmp/ci-runtime
pnpm ci:l1
pnpm ci:ut
pnpm ci:st
pnpm ci:summary
pnpm ci:e2e
node .ci/run-desktop-e2e.mjs ui-st
```

`pnpm test:shared` runs the combined tagged L1/UT/ST plan. `pnpm ci:summary`
defaults to `.tmp/ci-results` and reports tagged plans. Use the Desktop result
files below for browser counts. Direct tagged runs default to
`.test-runs/<slice>`, the UT/ST layer wrappers default to `/ci-results`, and
Desktop browser runs default to `.ci-results`.

`pnpm test:policy` prints the source-tag selection. Use `pnpm test:list --profile
merge --slice st` for the selected ST plan. The opt-in NPU ST layer requires a
dedicated Linux/amd64 host with Ascend support and a MindSpore-enabled
interpreter. Its preflight checks that MindSpore reports an Ascend device.

```bash
CI_ALLOW_NPU=1 SCIENCE_AGENT_NPU_PYTHON=/path/to/npu/python pnpm ci:st:npu
```

### Desktop browser setup

The Playwright dependency manifest and lockfile live in `test/e2e.package.json`
and `test/e2e.package-lock.json`.

```bash
node test/sync-e2e.mjs --write
npm ci --prefix .e2e
node test/sync-e2e.mjs --link
pnpm --filter '@sciencediscovery/desktop^...' build
node .e2e/node_modules/playwright/cli.js install chromium
```

The mocked suite serves Desktop Vite on port 4175 and answers API routes from
a per-page fixture. UI-ST selects the `@ui-st` subset. The Desktop System Chromium job runs the selected system ST slices.
See [the ST suite inventory](../test/st-legacy.md) for manifest-driven coverage.

For the isolated real smoke, build the workspace with `pnpm build` and supply `E2E_LLM_BASE_URL`, `E2E_LLM_MODEL`, and `E2E_LLM_TOKEN` and run
`CI_ALLOW_REAL=1 pnpm ci:e2e:real` on a Linux host with the required sandbox
and stack dependencies. Its Vite server runs on 4176 with the isolated
`E2E_BASE_URL` as its API target. See the
[Desktop suite instructions](../apps/desktop/e2e-real/README.md) for the
real and [stack-backed suites](../apps/desktop/e2e-stack/README.md) for the
deterministic service-backed journeys.

### Real cases, prerequisites and usage

The reusable Real E2E workflow collects Desktop Playwright cases and freezes
their identities from the real tier profile before it starts a worker.
TC-E2E-01 (Research Team) starts at L5 and retains its Release case identity.

| Profile | Planned identities | Shards |
| --- | ---: | --- |
| L3 / `merge` | 10 | `basic` |
| L4 / `daily` | 27 | `basic` and 17 research workers (`research-1` through `research-17`) |
| L5 / `release` | 75 | `basic` and 65 research workers (`research-1` through `research-65`) |

The `basic` shard runs its cases serially. Each research worker runs one
planned identity. The merge profile also runs the isolated Desktop smoke and
reports it separately from the frozen matrix. Real E2E uses the
`nightly-research` Environment. Scheduled profiles also run native real ST
through `CI_ALLOW_REAL=1 pnpm ci:st:real`.

The matrix workers start a fresh stack through `.ci/run-desktop-research.sh`.
Daily and Release retry eligible failed cases once on a fresh stack. The case
accounting job reconciles the frozen plan and reported results. Desktop UI setup
failures skip the live-model retry. If a worker stops before its final summary,
the collector retains completed results and marks started cases without a result
as `INTERRUPTED`. The missing final summary still fails the gate.

The worker limit includes setup and retry time. It is 60 minutes for `basic`,
300 minutes for other research workers, and 360 minutes for Biomni workers.

Manual **CI** and **Release** dispatches offer `max-parallel` values of 1, 2,
or 4. The default is 2. Merge queue, Nightly, and version-tag Release runs
use the default. Keep backend selection independent of tier selection.

Journeys that require managed Python poll the existing setup status. The
default readiness budget is 180 seconds. Desktop J5 allows 600 seconds to
cover the Runner bootstrap retries. Each status request has a 10-second
limit capped by the remaining readiness budget. If setup fails, is disabled,
or is still pending at the deadline, J5 reports the failed prerequisite as
BLOCKED with the available retry and error details.

### Runner architecture and ST isolation

Trusted PR and opted-in merge-queue runs can use x86_64 or ARM64 runner pools.
The policy job publishes the chosen architecture for L1, UT and ST. Real
Desktop E2E keeps its Linux x86_64 plan and worker pools.

The shared ST job uses two workers on GitHub-hosted runners and six on
self-hosted runners. JiuwenSwarm-dependent groups use isolated instances with
separate state and adapter ports. The startup lock serializes provisioning and
port allocation. The Desktop System Chromium main slice uses four isolated
lanes on self-hosted runners and one on hosted runners. The git and skills
slices retain their own jobs.

### Documentation-only changes

PR and merge-group changes classified as documentation-only run
`pnpm docs:check` in L1. The merge gate checks the L1 result for non-draft PRs
and merge groups. Heavy test and distribution jobs skip. The same command runs Markdown lint and checks repository-local
link and image targets.

### On-demand package artifacts

In **Actions → Package → Run workflow**, select the branch and the
`package-platform` input.

| Target | Artifacts and signing |
| --- | --- |
| `linux-windows` (default) | Native x86_64 and ARM64 Linux binaries, then a Windows x64 NSIS installer. |
| `macos` | Apple Silicon DMG and ZIP with ad-hoc signing for build verification. |
| `macos-signed` | Apple Silicon DMG and ZIP with Developer ID signing and notarization. Requires the `SD_MAC_*` repository secrets. |
| `all` | Linux and Windows builds, plus signed and notarized macOS artifacts. Requires the same macOS secrets. |

The `package-gate` job checks the selected builds. Artifacts carry the revision
and are retained for seven days. The macOS upload includes the DMG, updater
ZIP, `latest-mac.yml`, and ZIP blockmap. Signed builds also upload the uninstaller.
Scheduled Nightly builds use Developer ID signing and notarization. Manual Nightly
dispatches use ad-hoc signing unless `sign-macos` is enabled. Release dispatches
also support `sign-macos`. The reusable CI workflow accepts the `macos-signed`
input for `daily` and `release`, and uses the target selection for `package`.
See the [signed macOS release instructions](../application/scripts/README-signed-release.md).

Both desktop installer jobs (Windows NSIS and macOS) wait for the `binary`
job's two Linux Runner SEA artifacts (`runner-sea-x64` / `runner-sea-arm64`)
and require them during backend assembly — the SEA is Linux-built, and both
desktop payloads ship it for remote Linux Runner deployment (#2940). The
macOS `package` targets therefore include `binary` alongside `macos-desktop`;
the Windows job uses uv 0.13.7 and the Windows x64 CPython
archive and checksum in [windows-packaging-python.json](windows-packaging-python.json).
Packaging normalizes shipped venv launchers to the bundled interpreter and
checks the staged `python/BUILD`. Look for `windows-desktop-diagnostics-<sha>`
when the job uploads failure or cancellation evidence.

```bash
gh workflow run package.yml --ref <branch> -f package-platform=macos-signed
```

### GitCode artifact publishing

Package, Nightly, and Release call `publish-gitcode.yml` to verify artifact checksums and
upload the packages. A Package dispatch opts in by setting `gitcode-repo` and
`gitcode-tag`, and publishes to the selected release after `package-gate` passes.
Scheduled Nightly runs publish to `openJiuwen/sciencediscovery` under the `daily`
tag after the gate and all Linux external ST groups pass. Manual Nightly runs
publish there only when `push-to-gitcode` is enabled.

Both workflows use `ScienceDiscovery-<date>-<platform>` asset names for `daily`.
A Package run targeting that tag can replace a Nightly asset for the same date.
Nightly publishes ad-hoc signed and Developer ID signed DMGs under
`ScienceDiscovery-<date>-mac-arm64-unsigned.dmg` and
`ScienceDiscovery-<date>-mac-arm64.dmg`, respectively.

A version tag push or a Release dispatch with `push-to-gitcode` publishes after
the release gate and Linux external ST pass. The version tag identifies the
GitCode release `v<version> Release Note`, with verified
`ScienceDiscovery-<version>-<platform>` assets. Release dispatches opt in to
Developer ID signing with `sign-macos`. Version tag pushes use ad-hoc signing.
Nightly and Release runs that mirror to GitCode also archive the packages to OBS.

### OBS archive: repository setup

`publish-obs.yml` archives the four packages of a nightly build and of a version
to Huawei Cloud OBS, and points the release notes at them. It runs after
`publish-gitcode.yml` in Nightly, so it runs on the nights that mirror, and after
`publish-gitcode` in Release, so it runs on a version tag push or a dispatch that
ticked `push-to-gitcode`. Whenever `publish` ran (a version tag push, or a
signed version-tag dispatch) it waits for `publish` and updates both the GitHub
release Note and the GitCode note; a dispatch whose `publish` was skipped updates
only the GitCode note and never creates or edits the GitHub Release Note. It
also maintains the desktop updater manifest at the bucket root (see below). The
notes link to objects anonymously, so every upload sets a public-read ACL on the
object; the bucket itself may stay private. Uploading needs the key.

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
needs to write and read the root object `<bucket>/release.yaml` and objects under
`<bucket>/daily/` and `<bucket>/release/`; an account-wide administrator key
works but is not needed. A bucket created in the console works with a private
bucket ACL as long as the key may write the bucket: the upload's object ACL is
what makes each link download without a key.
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

The updater manifest is `release.yaml` at the bucket root
(`obs://<bucket>/release.yaml`, public at `<OBS_PUBLIC_BASE_URL>/release.yaml`).
`publish-obs.yml` updates it through `.ci/obs-release-manifest.mjs` after the
uploaded packages passed the public-link check and before the release notes are
edited. It keeps the hand-created file's shape: `schema_version: 1`,
`updated_at` as ISO-8601 with `+08:00`, `default_channel`, and the `release` and
`daily` channels. A run replaces only the channel it published and leaves the
other channel, `schema_version`, `default_channel` and the leading comments as
they were:

- `release` gets `latest_version` = the version, and `packages` from the upload
  directory (`release/<version>/<file>`).
- `daily` gets `build_date` = `YYYYMMDD`, and `packages` from the upload
  directory (`daily/<date>/<file>`).
- Each package entry carries `file`, `path` and the `sha256` from its `.sha256`
  sidecar. The platform keys are `mac-arm64` (both `mac-arm64.dmg` and
  `mac-arm64-unsigned.dmg`), `win-x64`, `linux-x86_64` and `linux-aarch64`;
  `latest_package` is always the `mac-arm64` file. A build without a macOS
  package fails instead of writing a partial manifest.

A channel never moves backwards. `release` is replaced only when the new
`x.y.z` is strictly greater than the existing `latest_version`, and `daily`
only when the new `YYYYMMDD` is strictly later than `build_date`; a missing
channel is initialized. An equal or older build prints `skipped ...` and exits 0
without uploading, so re-running an old tag cannot downgrade the manifest.
Because the guard is strict, republishing a version or date with different
bytes does not change the manifest; repair that channel by hand as described
below. The script reads the current manifest from the public URL, re-reads it
just before the upload, uploads with `obsutil cp ... -f -acl=public-read`, and
reads it back anonymously; a read-back that does not match fails the job. OBS
has no conditional PUT, so two runs that truly overlap can still race; the
monotonic guard, the pre-upload re-read and the read-back limit that, and
Nightly and Release runs do not normally overlap.

#### Manual updates and backfill

The live `release.yaml` was created by hand before this automation, and manual
edits remain supported — and are the way to change an entry that the strict
guard would skip. Download it, edit only the channel you mean to change, keep
the schema, quoting and two-space indentation, then upload it public-read and
read it back:

```bash
base="${OBS_PUBLIC_BASE_URL:-https://${OBS_BUCKET}.${OBS_ENDPOINT}}"
curl -fsSL "${base}/release.yaml" -o release.yaml
"${EDITOR:-vi}" release.yaml
obsutil cp release.yaml "obs://${OBS_BUCKET}/release.yaml" -f -acl=public-read \
  -i="$OBS_ACCESS_KEY_ID" -k="$OBS_SECRET_ACCESS_KEY" -e="$OBS_ENDPOINT"
curl -fsSL "${base}/release.yaml" | diff -u release.yaml -
```

To generate the merged YAML from an existing `upload/` directory instead of
editing by hand, run the script without `--dry-run` (or with
`--dry-run --output` to inspect it first). Omit `--existing` when the public
manifest is reachable so the current copy is the merge base; a local
`--existing` file is for offline or backfill work, and a missing one
initializes the manifest when OBS has none:

```bash
node .ci/obs-release-manifest.mjs --channel release --label 0.4.4 \
  --upload-dir upload --existing release.yaml --dry-run --output release.generated.yaml
diff -u release.yaml release.generated.yaml
```

`.ci/obs-backfill.mjs` copies historical packages into OBS and repoints the
notes; it does not edit `release.yaml`. After backfilling packages for a channel,
merge that channel with the same command (for the latest build) or edit the
manifest by hand. The root object has to stay public-read for the updater to
read it, and the IAM key needs write access to `release.yaml` at the bucket root.
The script's cases (`.ci/obs-release-manifest.test.mjs`) run with the rest of `.ci`.

A release's DMG follows the dispatch's `sign-macos` switch, exactly as it does on
GitCode: signed and notarized it is archived and listed as `mac-arm64.dmg`, and
ad-hoc signed as `mac-arm64-unsigned.dmg`; a version tag push does not sign. On a
version tag push or a signed version-tag dispatch the GitHub release Note is
created by `publish` and then updated with the OBS table; a dispatch whose
`publish` was skipped never creates or edits the GitHub Release Note.

### Merge queue and credentials: repository setup

In the default-branch ruleset, enable **Require status checks to pass** with
`merge-gate` from GitHub Actions and enable **Require merge queue**.
Require approval of the current PR head and dismiss stale approvals.
Review the current head before choosing **Merge when ready**. The queue reruns the gate on the merged
candidate and merges automatically when required checks and reviews pass.
Configure `nightly-research` as the Environment holding real-model secrets.
The queue's maintainer review is the authorization for running the candidate
with those credentials. Planning reads non-secret Environment variables. Real workers receive the
secrets after planning.

- Variables include `E2E_LLM_BASE_URL`, `E2E_LLM_MODEL`, `E2E_JUDGE_BASE_URL`,
  and `E2E_JUDGE_MODEL`.
- Secrets include `E2E_LLM_TOKEN`, `E2E_JUDGE_TOKEN`, `JINA_API_KEY`, and
  `HF_TOKEN`.
- If the Environment restricts branches and tags, allow the default branch,
  intended queue refs, version tags, and trusted dispatch refs.

The `policy` job runs on this fork's self-hosted `sciencediscovery-light` pool, so
routing waits for that pool like any other self-hosted job. The availability probe
is disabled repo-wide (`CI_PROBE_SELF_HOSTED: 'false'`): routing is by label only,
so a self-hosted job waits in `Queued` when its pool has no runner instead of
falling back to `ubuntu-latest`. `self_hosted` therefore implies `/ci-cache` exists.
The router no longer injects `RUNNER_PROBE_TOKEN`: with the probe disabled the
token was unused, so the policy job stays credential-free like every other light
job.

An opt-in `CI_SELF_HOSTED_MERGE_QUEUE=true` routes merge-queue UT, ST, and
Desktop mocked checks to the `sciencediscovery` pool. L1, coverage, gate, and real
plan/accounting jobs remain credential-free and use `sciencediscovery-light`.
`CI_SELF_HOSTED_REAL_E2E=true` additionally routes credentialed L3 workers in
`real-e2e.yml` to `sciencediscovery` when both variables are enabled and
`ci.yml`'s policy passes `allow-self-hosted: true`. `daily` and `release`
profiles (`schedule`, tag `push`, `workflow_call`, and `workflow_dispatch`)
use the persistent `sciencediscovery` and `sciencediscovery-light` pools without
requiring `CI_SELF_HOSTED_MANUAL`. `external-st` sends `standard` and `sdk`
shards to the `sciencediscovery` (X64) pool with no hosted fallback, while keeping
`privileged` on `ubuntu-24.04` with `runner.temp` for its binary cache. The
`nightly-research` Environment still supplies credentials. Distribution jobs
use GitHub-hosted runners.

Turn on merge-queue routing after the light and heavy runner pools are
available and warm. The self-hosted jobs reuse the local `/ci-cache` and
require working Bubblewrap and Chromium system dependencies. Clearing
`CI_SELF_HOSTED_MERGE_QUEUE` only affects newly queued merge-queue runs; to
roll back `daily`, `release`, or `external-st` self-hosted routing, revert the
corresponding routing change in `.ci/tier-policy.mjs` and the workflow files.
Requeue runs waiting on an unavailable pool. The job-completed hook clears
temporary run data.

#### Self-hosted routing for trusted pull requests

The `policy` job itself runs on this fork's self-hosted `sciencediscovery-light`
pool and routes a PR to that same shared pool when the PR's author has association
`OWNER`, `MEMBER`, or `COLLABORATOR`, the head branch lives in either the author's
own fork or the base repository itself, and the triggering GitHub actor is that
author. The policy log records the trust decision. `client-e2e.yml` stays
credential-free and receives the resolved runner JSON from `ci.yml` via
`workflow_call` inputs. Trusted PR runs share the light pool's `/ci-cache` and
`/runner-state` with the other light jobs. Use the job-completed hook to clear
temporary state. Distribution jobs use GitHub-hosted runners. Keep fork
approval configured in **Settings -> Actions -> General -> Fork pull request
workflows -> Require approval for all external contributors**.
## Results and artifacts

| Result | Evidence |
| --- | --- |
| `<CI_RESULTS_DIR>/<layer>/tagged/` | Tagged `plan.json`, `preflight.json`, and `summary.json` with planned, executed, passed, failed, and skipped counts. |
| `desktop-mocked-results` | `desktop-mocked.json` and `desktop-ui-st.json` for the modes CI selected. Each mode writes its raw `plan.json`, `playwright-results.json`, and test outputs under `desktop-runs/<mode>/`. |
| `desktop-real-results` | `desktop-real.json` plus isolated Desktop smoke evidence. |
| `real-e2e-plan`, `real-e2e-results-*`, `real-e2e-verdict` | Frozen real matrix, per-worker evidence, and reconciled suite verdict. |
| `desktop-system-results-*` | Desktop System Chromium report and evidence per selected slice. |
| `st-external-results-*` | Linux external ST evidence for each fixture group. |

The merge gate uses `.ci/desktop-report.mjs` to check Desktop summaries.
Uploads of hidden result directories set `include-hidden-files: true`.

## Coverage reporting

UT and ST collect coverage on the same execution that produced their summaries.
CI uploads the manifests and data as `ut-coverage` and `st-coverage`.
`pnpm coverage:report` merges those layers without executing tests. The
report reflects the affected ST selection for PR and merge-queue runs.
Desktop browser evidence is reported separately from Node and Python coverage.

```bash
export CI_RESULTS_DIR=$PWD/.ci-results CI_RUNTIME_DIR=$PWD/.ci-runtime
pnpm ci:ut -- --profile pr --coverage
pnpm ci:st -- --profile pr --coverage
pnpm coverage:report -- --layer ut=.ci-results/ut/tagged/coverage \
  --layer st=.ci-results/st/tagged/coverage
```

## CI image

The image provides Node.js, pnpm, Python, uv, Bubblewrap, build tools, and
Chromium dependencies. Build it with the dedicated `.ci` context. For a multi-architecture image,
use `docker buildx build` with `--platform linux/amd64,linux/arm64`.

```bash
docker build --file .ci/Dockerfile --tag sciencediscovery-ci:test .ci
```

Mount a checkout at `/src` and a writable results directory at `/ci-results`.
Use a checkout with its own `.git` directory when running inside the container.
Run as the checkout owner. Container installs bind `node_modules` to the
container store, so use a dedicated checkout for container runs or reinstall
workspace dependencies on the host before switching back. Bubblewrap tests require Linux user namespaces on
the host. See [the sandbox capability](../CONTRIBUTING.md#the-sandbox-capability).

```bash
docker run --rm --user "$(id -u):$(id -g)" \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
  --security-opt systempaths=unconfined \
  -v <repo>:/src -v <host-results>:/ci-results \
  sciencediscovery-ci:test pnpm ci:ut
```
