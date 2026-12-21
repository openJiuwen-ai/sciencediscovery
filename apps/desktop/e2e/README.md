# apps/desktop E2E

A browser entry for the desktop front end. Each spec owns an isolated workspace
and starts from the desktop states it needs, including no token, no project and no
model.

This is the **L2** entry: every `/api/**` response is mocked, so it runs on a
PR without credentials. The real-model counterpart lives in
[`../e2e-real`](../e2e-real/README.md) and is tagged `tier:l3`; the two must not
be counted as each other's evidence.

The [MCP stack journey](../e2e-stack/README.md) uses a real local API, Runner,
and SDK MCP server with a deterministic local model. It covers creation,
editing, chat invocation, and deletion through the desktop UI.

In PR CI, a changed Desktop E2E spec runs the affected spec. Changes to the
shared Desktop mock fixture or Playwright configuration run the full mocked
suite. Desktop source changes are covered by the full Desktop UI-ST and mocked
suites on merge candidates and scheduled profiles, so they do not select a
Desktop browser job in the PR profile. Merge, nightly and release also run the
continuous `@ui-st` subset via `.ci/run-desktop-e2e.mjs ui-st`. Both modes
collect a Playwright plan before execution and reconcile identities from the
execution report before the gate accepts the run.

## What runs

`playwright.config.ts` starts the desktop Vite app on port 4175. `fixtures.ts`
answers every `/api/**` request from memory, so no Python service is needed and
two specs cannot see each other's writes. The mock is stateful for the writes
the specs exercise: rename, delete, create, settings, provider/model setup and
upload. An endpoint the mock does not know answers `404 not mocked` rather than
an empty success, so a new call cannot silently pass.

## Running it

From the repository root:

```bash
PLAYWRIGHT_BROWSERS_PATH="$PWD/.e2e/browsers" \
  apps/desktop/e2e/node_modules/.bin/playwright test \
  --config apps/desktop/e2e/playwright.config.ts
```

`apps/desktop/e2e/node_modules` is a local symlink to `.e2e/node_modules`,
because `@playwright/test` is installed only for the shared suite. The browsers
are the shared `.e2e/browsers` set. Neither is committed.

Run one file by appending its name, for example `boot.spec.ts`.

## CI entry

This suite is catalogued as `e2e.desktop-mocked`. CI invokes it through
`.ci/run-desktop-e2e.mjs mocked`, using the shared pinned Chromium preparation
and recording a blocked result when that preparation is missing. The real
counterpart is the separate `e2e.desktop-real` entry, so real evidence can
never be counted as mock evidence.

## Native platform journeys

`native-*.spec.ts` and `macos-*.spec.ts` drive the real Electron shell
(`application`) on the platform each was written for, against a real local API
and a JiuwenSwarm instance. Only the model protocol is a local stub. Each suite
has its own Playwright configuration: `native.config.ts` runs on Windows and
`macos.config.ts` on macOS.

Both configurations run their whole selection in one worker, and the
worker-scoped product stack in `system-fixture.ts` serves every journey in that
worker until a journey fails or a spec file redefines `productEnvironment`. A
journey that runs after another one therefore starts from the earlier one's
leftover projects and sessions. Compare a listing with what the same API
returned earlier in the journey, as `native-lifecycle.spec.ts` does, instead of
expecting an empty workspace.

Nightly runs both on GitHub-hosted runners through
`.github/workflows/desktop-native-e2e.yml`: every Windows case, and the macOS
cases that need no Accessibility permission. The two macOS journeys that click
menus and dialog buttons through System Events still need a self-hosted host.
[`.ci/manual-desktop-tests.md`](../../../.ci/manual-desktop-tests.md) lists what
runs where, and how to run a mode by hand.

## Specs

| File | Journey |
|---|---|
| `boot.spec.ts` | credential gate, offline screen, rejected token, empty workspace, resume |
| `setup.spec.ts` | first run with no model: test, then continue |
| `failure-cards.spec.ts` | timeout cards, keyboard diagnostics, narrow layout, persisted replay, repeated failures, recovery and language switch |
| `failed-skill-cards.spec.ts` | a skipped bundled skill stays visible as a failed card in 设置 › 技能, and is offered by neither the `/` palette nor the specialist picker, in Chinese and English |
| `conversation.spec.ts` | compose, Enter vs Shift+Enter, SSE answer, persisted transcript |
| `run-progress.spec.ts` | a live turn's stage line, elapsed-vs-expected idle budget, overdue notice, and reopening a quiet run in zh-CN and en |
| `sessions.spec.ts` | rename and delete, both proved across a reload |
| `settings.spec.ts` | default model and interface language surviving a reload |
| `workspace.spec.ts` | file picker upload, and the health-reported size ceiling |
| `uploaded-artifacts.spec.ts` | an uploaded Artifact without a turn appears in 产物 and opens from its citation chip, in Chinese and English |
| `session-environment.spec.ts` | a Session follows the global environment by default and pins an external environment from its settings |
| `sketch-reading.spec.ts` | write on the composer's sketchpad, read it, correct and insert it; read an attached photo; no model that reads images, and reading not installed |

`failure-cards.spec.ts` uses the same per-page API isolation and shares only the
step reporter with `test/helpers/journey-report.ts`. It requires no API server,
model stub or global timeout changes. The main journey’s five steps check Desktop rendering of
mocked SSE failures and replay; they do not verify real backend timeout
classification or persistence. Run it with the Desktop config above, appending
`failure-cards.spec.ts`. It is part of the standalone Desktop E2E suite.

Three additional cases cover standalone tool, kernel and untyped timeout notices
beside a later completed answer. Each reloads in Chinese and English, checks the
operation-specific or neutral title, and opens the unchanged raw diagnostic.
