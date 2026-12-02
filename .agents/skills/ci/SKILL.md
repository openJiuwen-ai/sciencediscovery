---
name: ci
description: Maintain the ScienceDiscovery CI policy and Desktop test gates
---

# CI

Use the repository entry points for tagged L1, UT, and ST and for Desktop
Playwright. [CI operations](../../../.ci/README.md) documents the complete
profiles, runner routing, packaging, and artifacts.

```bash
export CI_RESULTS_DIR=.tmp/ci-results CI_RUNTIME_DIR=.tmp/ci-runtime
pnpm ci:l1
pnpm ci:ut
pnpm ci:st
pnpm ci:summary
pnpm ci:e2e
node .ci/run-desktop-e2e.mjs ui-st
```

`pnpm ci:e2e` runs Desktop against a per-page API fixture. The isolated Desktop
smoke uses `CI_ALLOW_REAL=1 pnpm ci:e2e:real` and requires live-model
credentials. The Desktop Playwright entry points collect and reconcile their
own plans.

## Profiles and workflow changes

- On PRs, L1 runs for drafts and ready-for-review changes. L2 adds hermetic
  UT/ST, Linux binary and Docker gates, and changed-path Desktop checks.
- Merge queue adds the Desktop browser and basic real gates on the group SHA.
- Nightly and Release add scheduled real cases and distributions, and each
  calls the Linux external ST workflow. Scheduled Nightly starts at 00:00 UTC+8
  and signs and notarizes the macOS build. Manual Nightly opts in with
  `sign-macos`. Reusable CI limits that input to `daily` and `release`.
  Direct **CI** dispatch with `profile=release` exercises the reusable L5 jobs.
  Both manual L5 entries
  collect UT/ST coverage. Version-tag runs skip coverage.
- **Package** runs L1 and the selected targets. `macos-signed` and `all` use
  Developer ID signing and notarization.
- Package dispatches can publish to a selected GitCode release after the package
  gate. Nightly publishes to GitCode's `daily` release after the gate and Linux
  external ST pass. Scheduled runs publish by default. Manual dispatches opt in
  with `push-to-gitcode`. See
  [GitCode artifact publishing](../../../.ci/README.md#gitcode-artifact-publishing)
  for asset names and replacement behavior.

Keep workflow job IDs synchronized with `.ci/tier-policy.mjs`. Verify that
selected jobs succeed and out-of-profile jobs skip. Documentation-only
changes run the L1 docs check and the merge gate. Review
[the runner and Environment setup](../../../.ci/README.md#merge-queue-and-credentials-repository-setup)
when a change affects trust or job routing.

Set `include-hidden-files: true` for uploads from hidden directories and
preserve the failing test exit code when uploading evidence.

## Failure review

Read artifacts for the exact commit. Compare each tagged `summary.json` with
its frozen plan. For Desktop, inspect the mode summary, Playwright plan and
report, then use traces and screenshots to diagnose the failing case.
Missing prerequisites block a run. Missing or duplicate results fail case
accounting. See [GitHub Actions evidence](references/github.md).
