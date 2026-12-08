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
