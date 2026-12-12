---
name: sciencediscovery-issue-triage
description: Triage open unassigned issues on openJiuwen-ai/sciencediscovery by applying priority:P0..P2, area:*, source:*, and channel:* labels per .github/triage-policy.md and .github/labels.json, while strictly protecting human-only gates such as bot-develop.
---

# ScienceDiscovery Issue Triage

Use this skill when triaging open, unassigned issues on `openJiuwen-ai/sciencediscovery` (or a fork) as a maintainer or triage bot.

## Single Sources of Truth

Read these repository files before making any triage decision:

1. [`.github/labels.json`](../../../.github/labels.json) — canonical label catalog and machine-readable `triagePolicy`.
2. [`.github/triage-policy.md`](../../../.github/triage-policy.md) — `priority:P0..P2` rubric, edge-case rules, `area:*` path mapping, and `source:*` × `channel:*` evidence rules.
3. [`config.json`](./config.json) — skill execution scope and safety defaults.
4. [`.github/triage-policy.md` §6](../../../.github/triage-policy.md) — Policy vs Implementation Defaults: which parameters are repository rules (`policy:`) and which are implementation choices (`default:`).

## Non-Negotiable Guardrails

- **Unassigned open issues only**: Skip any issue that already has an assignee or is closed. Re-check assignees immediately before writing.
- **Never apply human-only labels**: Never add `bot-develop`, `bot:ignore`, `confirmed`, `ready`, `duplicate`, `invalid`, `wontfix`, `good first issue`, `help wanted`, or `release/*`.
- **Never overwrite human labels**: Only fill missing dimensions. If an existing `priority:*`, `source:*`, or `channel:*` label looks wrong, comment with evidence instead of replacing it.
- **Never create unauthorized labels**: If a target label is missing on the repository, abort that write and report it explicitly.
- **RFC boundary**: For `rfc` issues, only fill `area:*` and evidenced `channel:*` — never assign `priority:*` or trigger auto-development.
- **Evidence over guessing**: Leave `source:*` or `channel:*` empty when there is no verifiable evidence. When impact evidence is insufficient on an in-scope bug, assign provisional `priority:P2` and state low confidence plus missing fields in the comment.

## Workflow

1. Inspect the open issue (`title`, `body`, `labels`, `assignees`, `author_association`).
2. Skip immediately if `state !== "open"`, `pull_request` is present, or `assignees.length > 0`.
3. Determine `priority:*`, `area:*`, `source:*`, and `channel:*` using `.github/triage-policy.md`.
4. Preview the mutation with `--dry-run`, then execute with `--apply` through the guardrailed helper script:

```bash
node .agents/skills/sciencediscovery-issue-triage/scripts/apply-triage.mjs \
  --repo openJiuwen-ai/sciencediscovery \
  --issue <number> \
  --priority priority:P1 \
  --area area:desktop \
  --source source:manual-test \
  --channel channel:github \
  --clear-needs-triage \
  --dry-run
```

Pass `--apply` after reviewing the dry-run output to write labels and read back the updated issue state.

## Output: Policy vs Implementation Defaults

Every triage comment — including the comment the helper posts — must separate repository rules from implementation choices using the attributions defined in [`.github/triage-policy.md` §6](../../../.github/triage-policy.md):

- `policy:` for a rule the repository mandates (dimension count and order, human-only gates, evidence rules).
- `default:` for a value the implementation chose (quantitative thresholds, path weighting, conflict order). Append that it is an implementation choice, **not a repository rule**, and state the value actually used.

Put the prefixed lines in the §3.2 **Inference** / **Confidence** part of the comment; keep **Observed facts** as raw evidence and **Missing info** for values no one has established. When using the helper, pass `--decision-policy "<rule>"` and `--decision-default "<choice>"`: `formatDecisionNote()` renders the note, and an entry without an attribution is rejected instead of silently published.

```bash
node .agents/skills/sciencediscovery-issue-triage/scripts/apply-triage.mjs \
  --repo openJiuwen-ai/sciencediscovery \
  --issue <number> \
  --priority priority:P1 \
  --area area:ci \
  --decision-policy "exactly one priority:* label per in-scope issue" \
  --decision-default "second area:* only at >=25% changed lines and >=2 files (implementation choice, not a repository rule)" \
  --dry-run
```
