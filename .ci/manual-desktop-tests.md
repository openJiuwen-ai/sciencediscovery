# Manual Desktop test entry points

Some Desktop entry points need a host the Linux CI jobs do not have: a
particular platform, a compiled production backend or a disposable machine.
This page says which of them CI runs, where, and which are still run by hand.

## Scheduled by CI

`.github/workflows/desktop-native-e2e.yml` runs the native Desktop journeys
every Nightly (Nightly calls it) on GitHub-hosted runners. It can also be
dispatched by hand. Both modes are entries of `testCases` in
`test-catalog.mjs`, so `pnpm ci:list` and `pnpm ci:run --case` reach them, and
running one on another platform is `BLOCKED` before its command starts.

| Mode | Catalogue entry | Runner | Cases | Evidence artifact |
| --- | --- | --- | --- | --- |
| `round2-native` | `e2e.desktop-native-windows` | `windows-latest` | every `native-*.spec.ts` case | `desktop-native-e2e-windows` |
| `round2-macos` | `e2e.desktop-native-macos` | `macos-15` | `macos-seatbelt`, `macos-direct-execution` and `macos-offline-uninstall` | `desktop-native-e2e-macos` |

Each platform job uploads its plan, Playwright report and summary. The
workflow's summary job reconciles them with `.ci/desktop-report.mjs` and lists
the cases the host did not schedule, so a passing slice never hides what was
left out. A missing capability, such as no Electron build or no reachable
JiuwenSwarm runtime, is reported as `BLOCKED` and fails the job; it is never a
pass or a quiet skip.

The Nightly summary states the result of this workflow. The night's packages do
not depend on it yet: the suites had not run in CI before, so they report first
and gate once they have been green for a run of nights.

## Still run by hand

On a hosted macOS runner nobody can grant Accessibility permission, so the
journeys that click menus and dialog buttons through System Events are not
scheduled there: `macos-window-menu.spec.ts` and `macos-cleanup.spec.ts`. They
need a disposable, unprivileged macOS graphical desktop with that permission.
Until a self-hosted host provides one, run the whole `round2-macos` mode by hand
on such a machine.

`round2-store-ui` is the one entry that stays documentation-only, in
`manualTestCases`: it needs a Linux Chromium host and a compiled production API
selected by `ROUND2_API_ROOT`.

## Running a mode by hand

Install and build the workspace, install and build the Electron application
(`application`) for the native tests, and synchronize and install the `.e2e`
Playwright dependencies before use.

Run exactly one mode on the corresponding host:

```sh
node .ci/run-desktop-e2e.mjs round2-native
node .ci/run-desktop-e2e.mjs round2-macos
node .ci/run-desktop-e2e.mjs round2-store-ui
```

The suites require a reachable JiuwenSwarm adapter. When
`SCIENCE_AGENT_ADAPTER_URL` is not provided, the runner starts an instance and
an adapter of its own: on Linux through `scripts/jiuwenswarm.sh`, on Windows
(Git Bash) and macOS through `scripts/jiuwenswarm.mjs`. To use one that is
already running, set `SCIENCE_AGENT_EXECUTOR=jiuwenswarm`,
`SCIENCE_AGENT_ADAPTER_URL` and its matching authentication and runtime
environment. Runtime verification failures remain errors, not successful skips.

Native tests interact with real application lifecycle, files and OS dialogs. In
particular, the macOS offline uninstall case requires an explicitly opted-in
disposable host (`ROUND2_MAC_DISPOSABLE_HOST=1`) and no existing installation.
Do not run that suite against a personal installation.

Each mode records its plan, Playwright report and accounting under
`.ci-results/desktop-runs/<mode>/` and `.ci-results/desktop-<mode>.json`. Only
an actual run on a compatible host is test evidence; being listed in the
catalogue is not a passing result.
