# Windows BiomniBench L5

`da-13-3` is temporarily disabled in Windows L5 due to unstable artifact
delivery (`trace.md` / `answer.txt` missing after run completion). The harness
remains in place for `da-14-1` and `da-5-1` (PRs 5/8 and 6/8) and for
re-enabling `da-13-3` once stabilized. Original Linux specs are unchanged. Run
from the repository root on Windows with an installer built with the bundled
HyperBot backend.

Prepare authorized data using `test/benchmarks/biomnibench-da/prepare.py download`
for `da-13-3` (Hugging Face access conditions apply). Set `BIOMNI_DATA_ROOT` to
the directory containing that task directory. Verification checks the
original instruction, input files and rubric against the manifest before any
paid model calls. Only `environment/data/` inputs are uploaded to the client;
rubrics and retained historical answers are never supplied to the generator.

Set these environment variables through your local secret mechanism:

- `CI_ALLOW_REAL=1`
- `E2E_LLM_BASE_URL`, `E2E_LLM_MODEL`, `E2E_LLM_TOKEN`
- `BIOMNI_DATA_ROOT`
- `BIOMNI_JUDGE_BASE_URL`, `BIOMNI_JUDGE_MODEL`, `BIOMNI_JUDGE_API_KEY`
- Optional `BIOMNI_PYTHON` (defaults to `python`, requires Python 3.11+).
- Optional `E2E_BIOMNI_RUN_TIMEOUT_MS` (per task, defaults to one hour).
- Optional `SD_E2E_SLOW_MO=400`.

```powershell
node application/e2e/run-packaged-smoke.mjs --biomni --exe "D:\software\sd\ScienceDiscovery\ScienceDiscovery.exe"
```

`--biomni` currently returns `BLOCKED` (exit `2`) without running Playwright
while `da-13-3` is disabled; `--l5` selects all enabled packaged L5 cases
(expected count: `3` on Windows), running with `--workers=2`. Missing
credentials are BLOCKED, not a passing run.
Playwright must resolve `@playwright/test` from this checkout, with its CLI at
`.e2e/node_modules/playwright/cli.js`, as required by the packaged runner.

Each case starts with zero models, configures the model through first-run UI,
uploads source files through the composer (waiting for `.attach-card.is-uploaded`),
sets full access and sends the original instruction (matching the Linux
BiomniBench baseline, without a Skill prefix). The delivery appendix maps the
original paths to uploaded workspace filenames. All background activity must
settle before declared `trace.md` and `answer.txt` are accepted.

Both reports must be nonempty, open in the workspace panel, and download with
bytes identical to the declared versions. Reload must retain the app shell
and artifact version identities. Official rubric evaluation must return a
valid score, but there is no numeric quality threshold for this client gate:
`da-13-3` has documented same-answer judge variation. This is a Windows client
L5 check, not a full benchmark resource/quality certification.

Workers run with isolated epochs `8` and `16` (per `application/e2e/support.ts`).
Isolated temporary userData/data directories isolate the everyday client at
epoch 0. Only the test-owned Electron application is closed. Isolated
directories are retained and their paths attached for local diagnosis; they
contain credentials and must not be published. Do not enable Playwright tracing
during credential entry. Reports, screenshots, downloads, run evidence and
scorecards go to the configured Playwright output directory.

Before pushing changes, run the real Windows suite twice consecutively and
require passes each time. Static collection or blocked/skipped runs do not meet
this requirement.
