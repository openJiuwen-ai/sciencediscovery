# Packaged Electron Desktop Client E2E (`tier:l4`)

Automated end-to-end smoke tests for the real packaged ScienceDiscovery Electron client
(`application/`, `sd-shell`) on **Windows x64** and **macOS arm64**.

## Tags (reusing closed vocabulary in `test/support/tagged/schema.json`)

- **Windows x64**: `@category:e2e @tier:l4 @os:windows @arch:amd64 @model:mock @sandbox:none`
- **macOS arm64**: `@category:e2e @tier:l4 @os:macos @arch:arm64 @model:mock @sandbox:seatbelt`

Windows L4 runs in the `daily` (Nightly) and `release` pipelines after the
`windows-desktop` installer job succeeds, followed by Windows real-model L5
(currently 4 active cases: `J5-statistical-analysis-and-report`,
`idea-tree-water-treatment-catalyst-research`,
`evolve-srbench-symbolic-regression`, and `E2E-M07-RL-01`; `Windows
BiomniBench-da-13-3` is temporarily disabled due to instability).
The remaining L5 cases are tracked in follow-up PRs (5/8–8/8).
Desktop UI Mock keeps its existing workflow in `.github/workflows/ci.yml`;
Desktop Stack Mock runs as a separate Linux L2 job in `client-e2e.yml`.

The Windows L5 job uses repository variables `E2E_LLM_BASE_URL`,
`E2E_LLM_MODEL`, and secret `E2E_LLM_TOKEN` from the `nightly-research`
GitHub Environment. Missing configuration blocks or fails the job.

## What is covered

1. **Silent install & uninstall** (`run-packaged-smoke.mjs`):
   - Windows: NSIS `/S /D=<tmp>` silent install → Electron smoke → silent uninstall `/S`.
   - macOS: `hdiutil attach -nobrowse` → copy `.app` → Electron smoke → `hdiutil detach`.
2. **Cold-start wizard & `userData` isolation**: verifies `SD_SHELL_USER_DATA_DIR` isolates
   Electron `userData` (and single-instance lock) without touching host user data.
3. **Embedded stack lifecycle & stub-model turn**: boots the bundled API/Runner/JiuwenSwarm
   stack, completes a deterministic stub-model conversation turn, verifies main-process native
   `dialog.showSaveDialog` stubbing, and asserts clean backend shutdown with no orphan processes.

## Running locally

```bash
# Against an already-unpacked build (L4 mock smoke, free & fast):
node application/e2e/run-packaged-smoke.mjs --exe application/release/win-unpacked/ScienceDiscovery.exe

# Slow-motion visual demo on your desktop (e.g. 800ms pause between clicks/keystrokes):
SD_E2E_SLOW_MO=800 node application/e2e/run-packaged-smoke.mjs --exe "D:\software\sd\ScienceDiscovery\ScienceDiscovery.exe"

# M08 PATH packaged journeys (W-l, live model: PKG-POS-01 and PKG-POS-02):
CI_ALLOW_REAL=1 E2E_LLM_BASE_URL=... E2E_LLM_MODEL=... E2E_LLM_TOKEN=... \
  node application/e2e/run-packaged-smoke.mjs --m08-path --exe "D:\software\sd\ScienceDiscovery\ScienceDiscovery.exe"

# M08 PATH packaged journey (W-d, local deterministic model: PKG-POS-02 only, no live-model credentials):
node application/e2e/run-packaged-smoke.mjs --m08-path-local --exe "D:\software\sd\ScienceDiscovery\ScienceDiscovery.exe"

# M11 STATE packaged journeys (W-d, local deterministic model: IDEA-LIFE-01 and IDEA-LIFE-03, no live-model credentials):
node application/e2e/run-packaged-smoke.mjs --m11-state --exe "D:\software\sd\ScienceDiscovery\ScienceDiscovery.exe"

# M08 RACE packaged journey (W-d, local deterministic model: PKG-RACE-01 only, no live-model credentials):
node application/e2e/run-packaged-smoke.mjs --m08-race-local --exe "D:\software\sd\ScienceDiscovery\ScienceDiscovery.exe"

# M08 AUTH packaged malicious-package rejection on Windows (local deterministic model, real
# HyperBot tool loop, 1 case, no live LLM credentials):
node application/e2e/run-packaged-smoke.mjs --m08-auth --exe "D:\\software\\sd\\ScienceDiscovery\\ScienceDiscovery.exe"

# M08 DATA packaged import/restart persistence on Windows (local deterministic model, real
# HyperBot tool loop, 2 cases, no live LLM credentials):
node application/e2e/run-packaged-smoke.mjs --m08-data --exe "D:\software\sd\ScienceDiscovery\ScienceDiscovery.exe"

# L5 real-model Windows Electron journeys (PR 4/8: J5, Idea Tree, SRBench & Biomni da-13-3):
CI_ALLOW_REAL=1 E2E_LLM_BASE_URL=... E2E_LLM_MODEL=... E2E_LLM_TOKEN=... \
  node application/e2e/run-packaged-smoke.mjs --l5 --exe "D:\software\sd\ScienceDiscovery\ScienceDiscovery.exe"

# Against a Windows NSIS installer:
node application/e2e/run-packaged-smoke.mjs --installer application/release/ScienceDiscovery-0.4.0-win-x64-setup.exe

# Against a macOS DMG:
node application/e2e/run-packaged-smoke.mjs --installer application/release/ScienceDiscovery-0.4.0-arm64.dmg
```

## Client validation in CI

Nightly and Release run the Windows installed-client suites after the Windows
desktop installer job succeeds. The L4 Mock smoke suite and then the real-model
L5 suite download the same `windows-desktop-installer` artifact from that run.
Both suites must pass for the gate to pass. Windows L5 currently runs
`J5-statistical-analysis-and-report`,
`idea-tree-water-treatment-catalyst-research`,
`evolve-srbench-symbolic-regression`, and `E2E-M07-RL-01`
(`Windows BiomniBench-da-13-3` is temporarily disabled).

The **Client E2E** workflow runs Desktop Stack Mock (`desktop-stack`) on Linux.
Desktop UI Mock remains in `.github/workflows/ci.yml`.
Standalone Package runs build the installers.

Windows L5 uses the `nightly-research` GitHub Environment for live model
credentials.
