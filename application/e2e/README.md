# Packaged Electron Desktop Client E2E (`tier:l4`)

Automated end-to-end smoke tests for the real packaged ScienceDiscovery Electron client
(`application/`, `sd-shell`) on **Windows x64** and **macOS arm64**.

## Tags (reusing closed vocabulary in `test/support/tagged/schema.json`)

- **Windows x64**: `@category:e2e @tier:l4 @os:windows @arch:amd64 @model:mock @sandbox:none`
- **macOS arm64**: `@category:e2e @tier:l4 @os:macos @arch:arm64 @model:mock @sandbox:seatbelt`

Windows L4 runs after installation of the current build in the PR/merge,
daily/release and Windows package jobs. Desktop UI Mock keeps its existing
changed-path selection; Desktop Stack Mock runs as a separate Linux L2 job.
Windows real-model L5 runs only in daily (Nightly) and release, after the L4
installer job succeeds. The final gate requires those jobs to pass. macOS
packaged E2E runs in the client workflow.

The Windows L5 job reuses repository variables `E2E_LLM_BASE_URL`,
`E2E_LLM_MODEL`, `E2E_JUDGE_BASE_URL`, `E2E_JUDGE_MODEL`, and secrets
`E2E_LLM_TOKEN`, `E2E_JUDGE_TOKEN`, `HF_TOKEN`. HF access must be authorized
for the pinned BiomniBench dataset. Missing configuration fails the job.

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

# L5 real-model Windows Electron journeys (adapted from J5 / Idea Tree L5 / SRBench Evolve):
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
Both suites must pass for the gate to pass. Windows L5 runs seven cases with two
workers, plus GAIA when its fixture is prepared.

The **Client E2E** workflow runs Desktop UI Mock and Desktop Stack Mock and can
be dispatched separately. The PR and merge profiles keep this mock coverage.
Standalone Package runs build the installers.

Windows L5 uses the `nightly-research` GitHub Environment for model and Judge
credentials and benchmark access.

### GAIA PDF scoring

The Windows L5 job uses `HF_TOKEN` from `nightly-research` to fetch the pinned
GAIA validation task. The preparation step writes only the question and PDF to
`GAIA_INPUT_DIR`. The score step retrieves the reference after Electron has
closed and uploads `gaia-scorecard.json` with the L5 results.

The score is reported by default. Set `E2E_GAIA_REQUIRE_CORRECT=true` in the
GitHub environment to make a missing result, grading error, or score below 1
fail the job. If preparation fails during report-only operation, the seven
existing Windows L5 cases still run and the workflow summary reports GAIA as
unavailable.

To run only this case locally, prepare the input into a fresh directory with
`windows_gaia.py prepare --input-dir <dir>`, then point `GAIA_INPUT_DIR` at that
directory and run `run-packaged-smoke.mjs --gaia --installer <setup.exe>`.
After the client exits, use `windows_gaia.py score --input-dir <dir>
--scorecard <file> --enforce` to require a correct answer.
