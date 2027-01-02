# ScienceDiscovery Issue Triage & Priority Policy

Machine-readable label catalog & constraints: [`.github/labels.json`](./labels.json)
Label overview & migration runbook: [`.github/LABELS.md`](./LABELS.md)

This policy defines how maintainers and triage bots assign `priority:P0..P2`, `area:*`, `source:*`, and `channel:*` on `openJiuwen-ai/sciencediscovery`.

---

## 1. Execution Scope & Guardrails

1. **Unassigned open issues only**: Triage bots only modify open issues with no assignee (`assignee == null`). Already-assigned issues are skipped.
2. **Never overwrite human labels**: Bots only fill missing dimensions. If a human-applied label appears inaccurate, leave a comment with evidence instead of overwriting it.
3. **Human-only gates (bots MUST NEVER auto-apply)**:
   - `bot-develop` (explicit maintainer approval for bot auto-development)
   - `bot:ignore` (manual pause switch)
   - `confirmed`, `ready`, `duplicate` (suggest only; never auto-close), `invalid`, `wontfix`, `good first issue`, `help wanted`, `release/*`
4. **Type-scoped triage**:
   - `bug`, `regression`, `performance`, `feature`: assign `priority:P0..P2` + `area:*` + evidenced `source:*`/`channel:*`, then clear `needs-triage` once complete.
   - `rfc`: assign `area:*` and evidenced `channel:*` only — **never** force a dev `priority:*` or auto-dispatch.
   - `documentation`, `question`, `dependencies`: fill `area:*` / `source:*` / `channel:*` when evidenced; only assign `priority:*` when user impact or release blockage is explicit.

---

## 2. Priority Rubric (`priority:P0` – `priority:P2`)

Every triaged `bug`, `regression`, `performance`, or `feature` issue gets **exactly one** `priority:*` label. No level quotas apply.

### `priority:P0` — Release Gate / Core Workflow Blocker / Security Invariant
Fix immediately. Assign `priority:P0` when **any** of the following holds on a default or primary path with no reliable workaround:

- **Release or merge gate blocked**: `Gate / merge-gate`, `Release L5 real E2E`, or required platform packaging (Windows NSIS, macOS signed DMG, Linux binary release) fails deterministically and blocks landing PRs or shipping a release.
- **Core research workflow completely broken**:
  - Desktop app (`apps/desktop` / `application`) opens to a white screen or crashes on startup, or backend stack (`services/launcher`, `services/api`, `services/runner`) fails to boot or `/health` fails.
  - Core agent execution / sandbox (`run_shell`, macOS Seatbelt path mapping, Linux sandbox) breaks standard commands so research tasks cannot run.
  - Primary model invocation or account authentication completely fails for normal users.
- **Data loss, artifact corruption, or security invariant violation**:
  - Irreversible loss or corruption of research packages, trajectories, or memory graph state (`packages/provenance`, `packages/research-package`, `services/memory-graph`).
  - Sandbox escape, unauthorized host file access, or credential/secret exposure (also direct reporters to the security policy).

### `priority:P1` — Severe User or Product Impact
Fix with high priority in the current cycle. Assign `priority:P1` when:

- **Core capability severely degraded with a costly workaround** (e.g., requires restarting the app, logging out and back in, or editing config):
  - Auth token fails after sleep (`401 invalid_token`) until restart/re-login.
  - `PermissionEngine` falsely blocks common shell commands and aborts tool calls.
  - Imported research snapshot cannot become writable due to integrity mismatch.
  - Sandboxed agent cannot read a legitimate user-specified path within expected workflow.
- **Severe performance or startup degradation**: major boot-chain regression, preview/loading timeouts surfacing raw `AbortError`s, or sustained memory leaks / OOM risks.
- **Confirmed `regression`** from a previous working release that impacts a real workflow (escalate to `priority:P0` if it completely blocks the primary path).
- **Release-pillar `feature` / `source:goal`** directly required by an active release milestone.

### `priority:P2` — Standard Defect, UX Friction, Regular Feature, or Minor Polish
Schedule in normal backlog order or batch opportunistically. Assign `priority:P2` when:

- A functional defect occurs only under specific edge conditions or secondary flows, and has a low-friction workaround (no app restart or re-login required).
- Moderate UI/UX friction that does not block completing the research task (e.g., side panel opens empty by default, modal dialog fails to restore keyboard focus on close, non-blocking layout overlap).
- Standard `feature` request with clear user value that does not block an active release gate.
- Minor visual, copy, i18n, or consistency polish with no impact on correctness or task completion (e.g., native `<select>` styling mismatch, inconsistent toggle button wording, untranslated English label in Chinese UI, inactive settings page on a non-default backend), or nice-to-have ergonomics / long-tail cleanup.

---

## 3. Edge-Case Rules (Preventing Bot Drift)

1. **Workaround boundary**:
   - Having a workaround does **not** automatically drop an issue to `P2`.
   - If the workaround requires restarting the desktop app, re-authenticating, manually patching files, or repeatedly interrupting a research run → keep **`priority:P1`**.
   - Only drop to **`priority:P2`** when the user can bypass the issue in-place with minimal friction.
2. **Insufficient information**:
   - Triage based on the strongest concrete symptom available and state **Observed facts**, **Inference**, **Confidence (high / medium / low)**, and **Missing info** in the triage comment.
   - If impact cannot be inferred at all, assign a provisional **`priority:P2`**, explicitly mark it as *provisional / low confidence pending reproduction or impact details*, and do **not** fabricate severity or default to `P0`.
   - Prefix every statement that cites a repository rule or an implementation default with `policy:` or `default:` as defined in §6.3.
3. **CI / Nightly / Real-E2E failures**:
   - Classify the failure evidence (`runUrl`, `commit`, `testCase`) into: **product defect**, **stale test/assertion**, **infra/environment flake**, or **undetermined**.
   - A deterministic failure that keeps `Gate / merge-gate` or release publishing red is **`priority:P0`** even if the root cause is a stale test assertion.
   - Isolated nightly flakes or external API hiccups do **not** automatically get `priority:P0`; label `source:nightly` (or `source:ci-gate`) and grade by actual release/user impact.

---

## 4. `area:*` Mapping (Repository-Grounded)

Assign 1 (at most 2 for true cross-cutting issues) based on where the failing behavior or change boundary lives:

| Label | Primary Repository Paths |
| --- | --- |
| `area:desktop` | `apps/desktop`, `application` (Electron shell & desktop workbench) |
| `area:web` | Historical standalone Web UI issues. Use `area:desktop` for the Desktop workbench, including HTTP access. |
| `area:api` | `services/api`, `services/gateway`, `services/launcher` |
| `area:runner` | `services/runner`, `packages/runtime-core`, `packages/executor`, `packages/sandbox-capability`, `packages/scheduler` |
| `area:adapter-jw` | `services/adapter`, `jiuwen_swarm`, `packages/execution-router` |
| `area:mcp` | `packages/mcp`, `packages/mcp-sources`, `packages/tools` |
| `area:evolve` | `services/evolve`, `packages/evolve` |
| `area:provenance` | `packages/provenance`, `packages/trajectory`, `packages/research-package` |
| `area:memory` | `services/memory-graph`, `packages/memory`, `packages/context` |
| `area:packaging` | `scripts/binary-release`, installer/signing/update workflows (`package.yml`, NSIS, macOS DMG) |
| `area:ci` | `.github`, `.ci`, test selection & CI infrastructure |

---

## 5. `source:*` × `channel:*` Evidence Rules

- **`source:*`** records *how the issue was discovered* (at most 1): `source:user-feedback`, `source:manual-test`, `source:ci-gate`, `source:nightly`, `source:goal`.
- **`channel:*`** records *where the report entered* (at most 1): `channel:github`, `channel:in-app`, `channel:feishu`, `channel:slack`, `channel:bot-relay`.
- The two dimensions are **independent**: if only one has clear evidence, set that one and **leave the other empty** (never guess or invent an `unknown` label).
- `author_association` (`MEMBER`/`COLLABORATOR`) alone does **not** prove `source:manual-test`; a bot-relayed issue with `<!-- dept-bot-write:... -->` gets `channel:bot-relay` rather than `bot`.
- Preserve earliest verifiable discovery source: later reproduction in CI or manual testing does not overwrite `source:user-feedback`.

---

## 6. Policy vs Implementation Defaults (策略与实现参数)

This section is the single source of truth for **how each triage parameter is attributed**. It answers one question: is this parameter a repository rule, or a choice an implementation made?

- `policy:` — a repository rule that every triage (human or automated) MUST follow. Changing it requires a policy change and, when the value is executable, the matching field in [`.github/labels.json`](./labels.json) `triagePolicy` or [`config.json`](../.agents/skills/sciencediscovery-issue-triage/config.json).
- `default:` — an implementation choice with **no authoritative repository value**. An implementation MAY choose another value, but its output MUST state the value it actually used and MUST NOT present it as a repository rule.

This section registers provenance; it does not duplicate executable values. The authoritative executable values remain in `labels.json` `triagePolicy` (enforced by `apply-triage.mjs`) and the triage skill's `config.json`, and the triage-comment fields remain §3.2.

### 6.1 Policy parameters (mandatory)

| Parameter | Attribution | Source of truth |
| --- | --- | --- |
| Unassigned open issues only; never touch closed issues or pull requests | `policy:` | §1.1; `triagePolicy.unassignedOnly` |
| Never overwrite human-applied dimensions | `policy:` | §1.2; `triagePolicy.neverOverwriteHumanLabels` |
| Human-only gates are never auto-applied: `bot-develop`, `bot:ignore`, `confirmed`, `ready`, `duplicate`, `invalid`, `wontfix`, `good first issue`, `help wanted`, `release/*` | `policy:` | §1.3; `triagePolicy.humanOnlyLabels` |
| Dimension count and order: exactly one `priority:*`; `area:*` 1 (at most 2, §4); at most one `source:*` and one `channel:*`; determine `priority`, then `area`, then `source`/`channel`, then clear `needs-triage` | `policy:` | §1.4, §2, §4, §5; `config.json` `priorityPolicy.targetCount`; `triagePolicy.clearOnTriageComplete`; skill workflow |
| `rfc` issues get `area:*` and evidenced `channel:*` only | `policy:` | §1.4; `triagePolicy.rfcTriageDimensions` |
| Evidence rules: `source:*` and `channel:*` are independent, at most one each; leave unknown evidence empty; never invent `unknown` | `policy:` | §5; `triagePolicy.leaveUnknownEmpty` |
| Insufficient-impact fallback: provisional `priority:P2`, explicitly marked provisional / low confidence | `policy:` | §3.2; `config.json` `priorityPolicy.defaultWhenNoImpactEvidence` |
| Triage comment fields: **Observed facts**, **Inference**, **Confidence**, **Missing info** | `policy:` | §3.2 |

### 6.2 Implementation defaults (tunable, must be declared)

| Parameter | Attribution | Registered value / status |
| --- | --- | --- |
| Secondary-area threshold: add a second `area:*` only when the secondary area reaches **≥25% of changed lines and ≥2 files** | `default:` | **This repository has no authoritative value.** An automated triage implementation chose 25% / ≥2 files on 2026-12-12; it is an implementation choice, **not a repository rule**. It does not change §4's 1–2 `area:*` cap. |
| Path weighting algorithm (how changed lines/files are attributed when a change spans several mapped paths) | `default:` | No algorithm is defined in this repository. Implementers must state the weighting they used and must not cite this table as a rule. |
| Conflict resolution order when several candidate `area:*` values compete | `default:` | No repository order is defined beyond §4. Implementers choose and must state their order (for example failing-behavior boundary first, then release impact). |
| Confidence cutoff for a borderline `source:*` / `channel:*` label | `default:` | No numeric cutoff exists. Implementers choose and must state it. |

An implementation that uses a different value for any `default:` row is compliant, provided its output records the actual value. Registering a value here does not make it a rule; only a `policy:` row (or its executable field) binds.

### 6.3 Output requirement

Every automated triage output that cites a parameter MUST prefix that statement with `policy:` or `default:`, and every `default:` statement MUST say it is an implementation choice, not a repository rule. The triage helper's `formatDecisionNote()` renders and validates these prefixes; an entry without an attribution is rejected rather than silently published. Put the prefixed statements in the §3.2 **Inference** / **Confidence** part of the comment; keep **Observed facts** as raw evidence and use **Missing info** for values no one has established.
