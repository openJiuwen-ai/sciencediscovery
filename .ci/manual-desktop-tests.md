# Manual Desktop test entry points

The PR owner explicitly deferred native-platform CI integration. These suites
remain manual-only; they are not included in PR, merge-queue, nightly or release
gates, and this PR does not claim automatic protection for their coverage.
Dedicated native CI and host provisioning will be a separate follow-up.

The documentation-only `manualTestCases` export in `test-catalog.mjs` inventories
the commands. It is separate from `testCases`, which the automatic selector reads.

| Mode | Configuration | Required host |
| --- | --- | --- |
| `round2-native` | `apps/desktop/e2e/native.config.ts` | Real Windows graphical desktop and Electron |
| `round2-macos` | `apps/desktop/e2e/macos.config.ts` | Disposable, unprivileged macOS graphical desktop and Electron, with Accessibility/Automation permissions |
| `round2-store-ui` | `apps/desktop/e2e/store-ui.config.ts` | Linux Chromium host and compiled production API selected by `ROUND2_API_ROOT` |

Install/build the workspace, install/build the Electron application for native
tests, and synchronize/install the `.e2e` Playwright dependencies before use.
The suites require the pinned JiuwenSwarm runtime; Windows needs an accessible
adapter through `SCIENCE_AGENT_EXECUTOR=jiuwenswarm`, `SCIENCE_AGENT_ADAPTER_URL`
and its matching authentication/runtime environment. The existing runner
starts its managed runtime on supported non-Windows hosts when no adapter is
provided. Runtime verification failures remain errors, not successful skips.

Run exactly one mode on the corresponding host:

```sh
node .ci/run-desktop-e2e.mjs round2-native
node .ci/run-desktop-e2e.mjs round2-macos
node .ci/run-desktop-e2e.mjs round2-store-ui
```

Native tests interact with real application lifecycle, files and OS dialogs.
In particular, the macOS offline uninstall case requires an explicitly opted-in
disposable host (`ROUND2_MAC_DISPOSABLE_HOST=1`) and no existing installation.
Do not run that suite against a personal installation.

Each mode records its plan, Playwright report and accounting under
`.ci-results/desktop-runs/<mode>/` and `.ci-results/desktop-<mode>.json`.
Only an actual run on a compatible host is test evidence; registration in this
inventory is not a passing result.
