# Issue & PR Label Taxonomy

Single source of truth: [`.github/labels.json`](./labels.json) (RFC: [openJiuwen-ai/sciencediscovery#2059](https://github.com/openJiuwen-ai/sciencediscovery/issues/2059)).

## Dimensions

| Dimension | Labels | Semantics & Ownership |
| --- | --- | --- |
| **Priority** (1 per issue) | `priority:P0`, `priority:P1`, `priority:P2` | Cross-type severity applied by maintainers or triage bots (`P0` = blocks release gate, core research workflow, or security invariant). |
| **Type** (1 per issue) | `bug`, `feature`, `rfc`, `documentation`, `performance`, `regression`, `question`, `dependencies`, `UI` (PR gate) | Applied by issue templates or maintainers. `UI` remains a PR human-review gate separate from `area:*`. |
| **Triage / Lifecycle** | `needs-triage`, `needs info`, `confirmed`, `ready`, `duplicate`, `invalid`, `wontfix`, `good first issue`, `help wanted` | `needs-triage` is applied automatically to external/in-app issues and cleared once triage completes. |
| **Source** (how found) | `source:user-feedback`, `source:manual-test`, `source:ci-gate`, `source:nightly`, `source:goal` | Separates real researcher pain from CI flakes and internal validation; triage bots fill from evidence and leave unknown empty. |
| **Channel** (where filed) | `channel:github`, `channel:in-app`, `channel:feishu`, `channel:slack`, `channel:bot-relay` | Captures intake channel; `channel:bot-relay` prevents bot-relayed human reports from being mislabelled as `bot`. |
| **Area** (repo boundary) | `area:desktop`, `area:web`, `area:api`, `area:runner`, `area:adapter-jw`, `area:mcp`, `area:evolve`, `area:provenance`, `area:memory`, `area:packaging`, `area:ci` | Grounded in repository directories (`apps/*`, `services/*`, `packages/*`); triage bots or maintainers assign based on evidence. |
| **Bot / Human-in-the-Loop** | `bot`, `bot-develop`, `bot-developing`, `bot-developed`, `bot-reviewed`, `bot-needs-human`, `bot:ignore` | `bot` = autonomous CI/nightly only; `bot-develop` = **human-only** approval for bot auto-development; `bot-needs-human` = sole issue-level human decision gate. |
| **CI / PR Mechanics** | `needs-human` (PR-only), `merge-conflict`, `ci-running`, `ci-successful`, `ci-failed`, `check-successful`, `merged`, `sync-managed` | Managed by CI and merge automation. |
| **Release** (untouched) | `release:breaking`, `release:feature`, `release:fix`, `release:performance`, `release:docs`, `release:dependency`, `release:internal`, `release:skip`, `release/0.3.0`, `release/0.4.0-rc1`, `release/remain` | Consumed by [`.github/release.yml`](./release.yml) and milestone tracking. |
| **Intake Compat (Phase 1 frozen)** | `source:in-app`, `kind:bug`, `kind:idea`, `kind:other`, `contact:email`, `contact:github` | `kind:*` and `contact:*` are hardcoded in `packages/feedback-worker/src/github.ts`; `source:in-app` has been removed from source and remains frozen until the deployed Cloudflare Worker is updated to avoid GitHub `422` silent label stripping. |

## Bot Triage & Label Governance Policy

Full priority rubric (`priority:P0` – `priority:P2`), edge-case rules, and `area:*` path mapping: [`.github/triage-policy.md`](./triage-policy.md).

Aligned with DigitalMate's triage guardrails and adapted to ScienceDiscovery (machine-readable in `triagePolicy` inside [`.github/labels.json`](./labels.json)):

1. **Human-only gates (bots must never auto-apply)**: `bot-develop`, `bot:ignore`, `confirmed`, `ready`, `duplicate` (suggest only; never auto-close), `invalid`, `wontfix`, `good first issue`, `help wanted`, `release/*`.
2. **Never overwrite human labels**: Triage bots only fill missing dimensions on unassigned issues. If an existing human label looks wrong, comment with evidence instead of overwriting it.
3. **Bot-allowed triage dimensions**: On unassigned issues of type `bug`, `regression`, `performance`, or `feature`, triage bots may apply `priority:P0..P2`, `area:*`, `source:*`, and `channel:*` based on evidence (leaving `source:*`/`channel:*` empty when evidence is missing rather than guessing), and remove `needs-triage` once triaged.
4. **RFC handling**: For `rfc` issues, triage bots may only fill `area:*` and `channel:*` — never assign dev priority or trigger auto-development.

## Hard Automation Contracts

1. **`packages/feedback-worker/src/github.ts`**: Hardcodes `kind:bug|idea|other`, `needs-triage`, and `contact:email|github` (and older deployed workers still send `source:in-app` until redeployed). Missing any of these causes GitHub `422` and triggers an unlabelled retry.
2. **`.github/workflows/issue-source.yml`** (tested by `.ci/issue-source.test.mjs`): Classifies opened issues into `source:*` / `channel:*` / `bot` / `needs-triage`.
3. **`.github/release.yml`**: Consumes all 8 `release:*` labels.
4. **`.github/ISSUE_TEMPLATE/`**: `001-bug-report.yml` (`bug`), `002-feature-request.yml` (`feature`), `003-rfc.yml` (`rfc`).
5. **External CI / dev bots**: Consume `bot-*`, `ci-*`, `merged`, `sync-managed`, `UI`, and PR-only `needs-human`.

## `old -> new` Migration Summary (62 Legacy Labels + `priority:P3`)

| Legacy Label | Action | Target | Phase |
| --- | --- | --- | --- |
| `bug/P0` | Migrate & retire | `priority:P0` | Phase 2 |
| `bug/P1`, `priority/major` | Migrate & retire | `priority:P1` | Phase 2 |
| `bug/P2` | Migrate & retire | `priority:P2` | Phase 2 |
| `bug/P3`, `priority:P3` | Migrate & retire | `priority:P2` | Phase 2 |
| `priority/unspecified` | Retire | *(remove; rely on `needs-triage`)* | Phase 2 |
| `enhancement` | Merge & retire | `feature` | Phase 2 |
| `needs triage` | Merge & retire | `needs-triage` | Phase 2 |
| `need-human` | Merge & retire | `bot-needs-human` | Phase 2 |
| `needs-human` | Restrict to PRs | Keep label; strip from open issues | Phase 2 |
| `agent-ready` | Merge & retire | `bot-develop` | Phase 2 |
| `agent-working` | Merge & retire | `bot-developing` | Phase 2 |
| `conflicted` | Merge & retire | `merge-conflict` | Phase 2 |
| `user_feedback` | Migrate & retire | `source:user-feedback` | Phase 2 |
| `source:in-app`, `kind:*`, `contact:*` | Freeze in Phase 1 | Migrate after deployed `feedback-worker` update | Phase 3 |
| Remaining 42 labels (`release:*`, `release/*`, core types/triage/bot/CI) | Keep | *(same)* | — |

## Rollout Runbook

- **Saved views cutover at merge time**: Once `.github/workflows/issue-source.yml` switches to `source:user-feedback`, newly opened external issues stop receiving `user_feedback`. Update saved views from `label:user_feedback` to `label:source:user-feedback` at merge time (or filter on both `label:source:user-feedback,user_feedback` until Phase 2 `migrate --apply` completes).
- **Additive auto-sync vs explicit retirement**: Pushing `.github/labels.json` to `main` automatically runs `--mode sync --apply` (additive-only: creates missing labels and updates colors/descriptions). Removing a label from `.github/labels.json` does **not** delete it from GitHub automatically; deleting deprecated labels always requires an explicit `--mode retire --apply` (or `workflow_dispatch` with `mode: retire`, `dry_run: false`) after zero open issues still carry it.

All mutating modes default to `--dry-run`; pass `--apply` (or set `dry_run: false` in the `Label Taxonomy Sync` workflow) to write changes.

```bash
# Offline catalog validation
node scripts/sync-labels.mjs --mode audit

# Phase 1: create new labels & sync descriptions/colors (zero breakage)
node scripts/sync-labels.mjs --mode sync --repo openJiuwen-ai/sciencediscovery --dry-run
node scripts/sync-labels.mjs --mode sync --repo openJiuwen-ai/sciencediscovery --apply

# Phase 2a: migrate OPEN issues only by default (add `--state all` to also migrate closed issues without reopening)
node scripts/sync-labels.mjs --mode migrate --repo openJiuwen-ai/sciencediscovery --dry-run
node scripts/sync-labels.mjs --mode migrate --repo openJiuwen-ai/sciencediscovery --apply
# Optional: preserve historical priority/source labels on closed issues before retiring old labels
node scripts/sync-labels.mjs --mode migrate --state all --repo openJiuwen-ai/sciencediscovery --dry-run

# Phase 2b: retire deprecated labels (blocked automatically if any open issue still uses one)
node scripts/sync-labels.mjs --mode retire --repo openJiuwen-ai/sciencediscovery --dry-run
node scripts/sync-labels.mjs --mode retire --repo openJiuwen-ai/sciencediscovery --apply
```
