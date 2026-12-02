# GitHub Actions evidence

Desktop browser jobs publish these artifacts under `.ci-results`.

| Artifact | Contents |
| --- | --- |
| `desktop-mocked-results` | Mocked Desktop plan, Playwright report, summary, traces, screenshots, and logs |
| `desktop-real-results` | Isolated real Desktop plan, report, summary, traces, screenshots, and service logs |
| `e2e-results` | Merge-gate reconciliation output |
| `ut-coverage`, `st-coverage` | Coverage manifests and files from the shared tagged runner |

The `merge-gate` downloads `desktop-mocked-results` when the policy selects
Desktop browser coverage and invokes `.ci/desktop-report.mjs` for the selected
modes. It does not aggregate a separate Web or browser-matrix report.

When a job is rerun, coverage uploads use `overwrite: true` so a later job does
not read an artifact from an earlier attempt. Upload hidden result directories
with `include-hidden-files: true`.
