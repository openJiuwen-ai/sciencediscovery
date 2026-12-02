---
name: e2e-testing
description: Run and review ScienceDiscovery Desktop browser and API journey evidence
---

# End-to-end testing

Use the Desktop browser suites for user-facing UI coverage. The shared tagged
runner covers Node and Python unit or service tests. Desktop browser tests have
their own Playwright configuration and result accounting.

## Desktop browser suites

- `apps/desktop/e2e` is the mocked suite. Its fixture owns the `/api/**` state
  for each page and does not require a running API stack.
- `apps/desktop/e2e-real` is the credentialed suite. It uses `E2E_BASE_URL`,
  `E2E_API_TOKEN`, and either `E2E_MODEL_ID` or the `E2E_LLM_*` variables.
- `.ci/run-desktop-e2e.mjs mocked` runs the mocked suite.
- `.ci/run-desktop-e2e.mjs ui-st` runs the continuous UI-ST subset.
- `.ci/run-desktop-real-isolated.mjs` provisions an isolated API and Runner
  pair before running the real suite.

Prepare Playwright and Chromium using the commands documented in `.ci/README.md`.
The link step makes the Desktop suites and shared helpers resolve the same
Playwright installation from `.e2e/node_modules`.

A browser run must collect its Playwright plan before execution. The result
file must account for every collected test. Missing prerequisites are reported
as `BLOCKED`, skipped planned tests are not passes, and a report from another
run must never be reused.

## Isolated stacks

A journey that exercises the real API, Runner, model, scientific environment,
or a destructive lifecycle needs a dedicated data directory and loopback ports.
Use the same committed revision for the services and the browser suite. Set
`E2E_BASE_URL` and `E2E_API_TOKEN` explicitly. Do not point a destructive
journey at a personal instance.

`CI_RESULTS_DIR` and `CI_RUNTIME_DIR` identify the evidence and runtime roots.
Keep them separate from persistent development data. Preserve Playwright traces,
screenshots, plan files, result files, and service logs when diagnosing a
failure.

## Non-browser journeys

API, CLI, and service journeys live under `test/api`, `test/fixtures`, and
workspace service tests. They must use the documented isolated stack and their
normal `pnpm ci:*` or package test entry point. A test that only exercises an
API contract does not need a browser wrapper.
