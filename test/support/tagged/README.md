# Deterministic, source-tagged tests

The tagged runner owns the repository's L1, UT, and ST plans. A test declares
its metadata beside its implementation, the runner freezes a plan, checks the
requirements, executes the selected identities, and reconciles every result.

Desktop browser coverage has a separate lifecycle. `apps/desktop/e2e` and
`apps/desktop/e2e-real` run through the Desktop Playwright wrappers documented
in `.ci/README.md`. They do not participate in this runner's service setup or
result files.

## Contract

Profiles and slices are fixed queries in `profiles.mjs`. Selection uses source
tags and explicit targets. It does not read credentials, installed services,
or the host environment to change the selected set.

A selected plan fails on zero identities, unavailable required capabilities,
collection drift, focused tests, runtime skips, missing or duplicate results,
failed teardown, or a mismatching target. A zero process exit code does not
replace result reconciliation.

## Tags

The closed vocabulary is defined by `schema.json`. The required dimensions are
`tier`, `category`, `os`, and `arch`. Optional dimensions describe NPU,
model, judge, sandbox, Agent runtime, swarm, and review status. A group with a
default is materialized into the complete identity even when a source omits it.

Declare `agent:required` on Node tests that start real Agent runs. Select
`--backend hyperbot` or `--backend jiuwenswarm` to choose the runtime.
The fixture verifies the running backend and reports it for the case.
`swarm:required` still identifies tests that depend on JiuwenSwarm itself.

## Node and Python declarations

Node tests import `compat.mjs`, which uses the tagged adapter during a shared
run and plain `node:test` during a package test. Python service suites are
collected from the project-specific paths in `profiles.mjs` with explicit
pytest plugins and isolated virtual environments.

## Commands

```bash
pnpm test:shared
pnpm test:list
pnpm ci:l1
pnpm ci:ut
pnpm ci:st
```

Use `--slice l1`, `--slice ut`, or `--slice st` to select one shared layer.
Use `pnpm test:policy` to inspect the cumulative policies.
PR and merge ST runs use `CI_ST_PATHS` when CI supplies changed paths.
The opt-in `pnpm ci:st:npu` command uses the `npu` profile and writes evidence under `st-npu`.

Use `pnpm ci:e2e` or `pnpm ci:e2e:real`.

The tagged CLI defaults to the host architecture. Use `--target-arch amd64`
or `--target-arch arm64` with a profile to inspect a different target. ST may
run several isolated JiuwenSwarm instances, one per concurrent Swarm lane.

## Evidence

Each run writes its catalog, plan, preflight result, timing data, and summary
under `.test-runs` locally or under `CI_RESULTS_DIR` in CI. Generated JSON is
run evidence and must not be checked in as a second test registry.
