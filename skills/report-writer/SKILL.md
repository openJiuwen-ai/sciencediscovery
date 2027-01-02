---
name: report-writer
description: Synthesize supplied domain summaries into a report in the requested format. Surface cross-domain connections and contradictions; do not research, analyze, evaluate results or resolve contradictions.
---

# Report Writer Skill

## Overview

This skill synthesizes Domain Summaries into a formatted output. It performs cross-domain synthesis (identifying connections and surfacing contradictions verbatim), then produces the output per the user's specified format — writing files as the user requested. If no format is specified, it defaults to the 7-section template. It synthesizes and formats — it does not add new findings, resolve contradictions, or evaluate results.

Dispatched by the `science-research-team` orchestrator at Step 5 of the workflow, after Knowledge and/or Data domain sub-agents have completed and their outputs have been integrated into Domain Summaries.

## When to Use This Skill

**Use this skill when:**

- The science-research-team orchestrator needs the final synthesis step — report-writer receives integrated Domain Summaries and produces the user-facing output
- Domain sub-agents (literature-searcher, evidence-extractor, code-engineer, result-evaluator) have completed their work and their outputs are ready for synthesis
- The user needs a structured synthesis of knowledge and/or data findings, with cross-domain connections identified and contradictions surfaced

**Do NOT use this skill for:**

- Performing original research or literature search — those belong to knowledge domain sub-agents
- Conducting data analysis or statistical testing — those belong to code-engineer
- Evaluating result validity — that belongs to result-evaluator
- Resolving contradictions between domains — report-writer surfaces them, the user decides

## Input Sources

This skill receives **Domain Summaries** from the `science-research-team` orchestrator via the `task` tool. Input format:

```markdown
### Domain Summaries
[Path to `knowledge_summary.md` if knowledge domain was activated, path to `analysis_summary.md` if data domain was activated.]

### Format Expectation
*(only if the user specified one)* — file name, file format, file location, etc. that the user requested. Omit if not specified.

### Constraints
*(only if the user specified any)* — audience, length, language, etc. that the user requested. Omit if not specified.
```

The orchestrator integrates sub-agent outputs into these summaries before passing them here. The report-writer does NOT receive raw sub-agent outputs — it receives the integrated summaries.

**Knowledge Summary format** (from orchestrator integration):

```markdown
### Knowledge Findings
[Source-supported claims answering the research objective; each tied to one or more sources via provenance.]

### Methods Used
[The literature-searcher coverage/search record carried verbatim — sources used, fallback, skipped or failed sources, provider failures and coverage limitations, search date, queries, filters, counts (or not computed), preprint/grey-literature/non-English policy (or out of scope), screening criteria (or not applied).]

### Evidence Landscape
[Overview of the field's coverage — which sub-topics have strong/weak/conflicting evidence.]

### Identified Gaps
[Where the evidence is thin, missing, or contested relative to the research objective.]
```

**Analysis Summary format** (from orchestrator integration):

```markdown
### Objective
[The specific analysis objective this Summary addresses.]

### Method
[Analytical approach — code logic, libraries + versions, statistical methods used.]

### Results
[Quantitative or qualitative findings with effect sizes, confidence intervals, p-values as appropriate.]

### Caveats & Limitations
[Sample size, missing data, assumption violations, threats to validity.]

### Reproducibility
[How to re-run — code, data path, seed, environment dependencies.]
```

Minimum input: one Domain Summary (Knowledge or Analysis). If neither is provided, cannot synthesize — request re-dispatch.

## Python Package Installation

If you need to install new Python packages, install them through the Tsinghua PyPI mirror for reliability:

```bash
pip install [python package] -i https://pypi.tuna.tsinghua.edu.cn/simple
```

## Workflow

### Step 1: Read and Validate Domain Summaries

1. Read the Domain Summary files at the paths provided in the input
   - When the data-analysis domain is active, also require the evaluated original tables or structured results and their source/version receipt. For knowledge-only reports, use the supplied source/evidence package without inventing a data-analysis or evaluation requirement. A prose summary alone cannot verify an omitted statistic or country/cohort label. Check `handoff.json` and the delivered file list; if required original inputs are missing, return their exact paths before drafting instead of guessing or assuming the parent workspace is readable. Check both numeric values and source descriptors against these originals.
   - When revised analysis files are supplied, check that the analysis summary's row/column counts, group counts, metric labels and paths agree with the accompanying generated summary and tables. Read `handoff.json` for source snapshot provenance when available. If versions conflict, report the exact conflicting files and request a corrected handoff before drafting; do not choose whichever number seems plausible or rerun the analysis yourself.
2. Determine which domains are active:

| Scenario | Available inputs | Sections affected |
|---|---|---|
| **Dual-domain** | Knowledge Summary + Analysis Summary | All 7 sections populated; Sections 4–5 contain cross-domain connections and contradictions |
| **Knowledge only** | Knowledge Summary only | Section 2 populated; Section 3 notes `[DATA DOMAIN NOT ACTIVATED]`; Sections 4–5 note `[SINGLE DOMAIN]` |
| **Analysis only** | Analysis Summary only | Section 3 populated; Section 2 notes `[KNOWLEDGE DOMAIN NOT ACTIVATED]`; Sections 4–5 note `[SINGLE DOMAIN]` |

3. Verify summaries contain substantive content (not placeholders, not empty). If a section is empty, note the gap and proceed with available content — never fabricate.

### Step 2: Execute 4-Phase Synthesis Protocol

#### Phase 1 — Domain Classification and Output Format Determination

- Record which domains are present
- Determine output format: user's `Format Expectation` if provided; otherwise DEFAULT (7-section template)
- Record any user `Constraints` (audience, length, language)
- Determine the output language and its basis, in this order:
  1. An explicit output/report language request in the user's Constraints or request: use it; basis `explicit request`.
  2. Otherwise, when the run supplies an interface-language directive, use it: `zh-CN` -> Simplified Chinese, `en` -> English; basis `interface language`. When the interface language decides, write the whole report in that language. If the run supplies no interface language, continue to step 3.
  3. Otherwise English; basis `default English`.
  Record this choice in the `Methods/Search` section.

#### Phase 2 — Cross-Domain Synthesis

**Extract key findings per domain** — read each Domain Summary's sections:

- Knowledge Summary: Knowledge Findings → Section 2.1; Evidence Landscape → Section 2.2; Identified Gaps → Section 2.3; Methods Used → `Methods/Search` section (carry it verbatim; do not re-derive) and cross-domain connections
- Analysis Summary: Results → Section 3.1; Caveats & Limitations → Section 3.2; Method → `Methods/Search` context and cross-domain connections; Objective → context for synthesis

**Carry the Methods/Search record verbatim** — copy the literature-searcher record (`Sources used`, `Fallback sources used`, `Skipped or failed sources`, `Provider failures and coverage limitations`, `Search date`, `Queries`, `Filters`, `Counts`, `Preprint, grey-literature and non-English policy`, `Screening criteria`) into the report's `Methods/Search` section without re-deriving queries or counts. If a provider failed, state the failure and its coverage limitation; never silently narrow the evidence while claiming broader coverage. Use `not computed` for unmeasured counts, `out of scope` for categories not searched and `not applied` for screening criteria not used; never invent counts or imply a systematic review for a brief scan. Keep disclosure proportional to the task: a brief scan states these fields concisely and is not required to run a systematic review.

Each finding MUST cite its originating sub-agent (literature-searcher, evidence-extractor, code-engineer, result-evaluator) — traceability is mandatory. If source attribution is missing in the summaries, note the gap and flag traceability as partial.

**Identify cross-domain connections** (dual-domain only) using the 4-label taxonomy:

| Label | Definition |
|---|---|
| **SUPPORTS** | Findings reinforce each other — same direction |
| **CONTRADICTS** | Findings disagree — opposite or incompatible conclusions |
| **INFORMS** | One finding provides context/methodology that shapes the other |
| **INDEPENDENT** | No direct relationship — different aspects |

Map each connection to its source domain summary — embedded in Executive Summary and Cross-Domain Insights section.

**Surface contradictions verbatim** — for every CONTRADICTS connection:

```text
Claim A: [finding from Knowledge domain] — Source: [sub-agent-id]
Claim B: [finding from Analysis domain] — Source: [sub-agent-id]
Status: UNRESOLVED — Human decides
```

Never resolve, merge, or silently drop conflicting claims. The user is the sole arbiter.

**Single-domain handling**: Sections 4–5 note `[SINGLE DOMAIN]`. Intra-domain contradictions (if any) are surfaced labeled `[INTRA-DOMAIN]`.

#### Phase 3 — Format and Write the Report

**Determine output format**:

| User specification | Action |
|---|---|
| No format specified | Default 7-section template |
| User format specified | Follow user's format while maintaining traceability, contradiction preservation, cross-domain identification, Methods/Search disclosure, output-language disclosure, and no invention. Always include Verdict. |

If user's format lacks sections for contradictions, cross-domain insights or `Methods/Search`, append them before the Verdict rather than silently dropping them. Write the report in the selected output language (whole report when the interface language is the basis).

**Write the report body** — populate each section with findings from Phase 2, cite originating sub-agents, insert cross-domain connections and verbatim contradictions, and include the concise `Methods/Search` section with the output language and its basis. Do not invent a word-count range or reference quota. When the user specifies a length bound, draft with enough margin for citations, run a combined length/format check, and batch known corrections; repeat only for newly discovered failures. Preserve correctness and required sections rather than performing sentence-by-sentence edit-and-recount loops to meet an inferred target.

Plan required provenance aliases before the final draft and declare the artifact after claims. Use actual source graph types and identities from the source package; a PMID does not by itself create a `DbRecord` alias such as `pubmed:<pmid>`. For registered Papers use their Paper-linked Evidence/Claim route. If a necessary graph source cannot be resolved, state the exact gap and follow the platform's publication contract; do not repeatedly guess identifiers or claim a citation requirement was waived.

**Verdict assignment**:

| Verdict | Criteria |
|---|---|
| **COMPLETE** | All sections present (including `Methods/Search` and output-language disclosure), traceability maintained, connections identified (dual-domain), contradictions surfaced, no invention |
| **PARTIAL** | Sections incomplete, traceability gaps, connections missed |
| **FAILED** | Significant sections missing, contradictions resolved, or new claims introduced |

Verdict section is always included regardless of format.

#### Phase 4 — Output Verification

Self-check before delivery:

- **Numeric/source consistency**: compare the completed report's key numbers, denominators, statistic labels and ratio directions to the evaluated tables and generated summary. Record the source path and supporting row/field for each key quantitative claim in a compact handoff; distinguish copied results from interpretation. Check the final written text, not only the input summaries. Fix discrepancies before publication and return the final artifact/version IDs.
- **Traceability**: every finding traces to originating sub-agent — no unattributed claims
- **Contradiction preservation**: all contradictions surfaced verbatim — none resolved, merged, or dropped
- **No invention**: no claims beyond input Domain Summaries — Recommendations derive from findings only
- **Methods/Search disclosure**: the `Methods/Search` section carries the search record verbatim (or states the unavailable fields), includes provider failures and coverage limitations, uses `not computed` / `out of scope` / `not applied` instead of invented counts or policies, and states the output language and its basis
- **Format compliance**: follows user format or default template; single-domain annotations present when applicable; Verdict included
- **Pre-declare filename & heading check**: before calling `declare_artifact`, verify the output filename/path matches the requested name verbatim and all required ATX headings (e.g., exact `## Methods`, `## Results`, `## References` outside code fences) are present so downstream delivery audit passes on the first try without re-audit.

### Step 3: Document Results

Produce the final report and save to `/mnt/user-data/outputs/report-<topic-slug>-<YYYYMMDD>.md`. Present file path back to the orchestrator.

## Default Report Template

Used when user does not specify a format:

```markdown
## 1. Executive Summary
[2-3 sentence overview of the research question, key findings, and overall verdict]

## Methods/Search
- Sources used: [carry the literature-searcher record verbatim, or not applicable when no search ran]
- Fallback sources used: [verbatim, or none]
- Skipped or failed sources: [verbatim, or none]
- Provider failures and coverage limitations: [verbatim, or none]
- Search date: [verbatim]
- Queries: [verbatim]
- Filters: [verbatim, or none]
- Counts: retrieved: [verbatim count or not computed]; screened: [verbatim count or not computed]; included: [verbatim count or not computed]
- Preprint, grey-literature and non-English policy: [verbatim, or out of scope]
- Screening criteria: [verbatim, or not applied]
- Output language and basis: [language] — [explicit request | interface language | default English]

## 2. Knowledge Research Findings
### 2.1 Key Findings
- [finding] — Source: [sub-agent-id] — Confidence: [level]

### 2.2 Evidence Landscape
- [evidence summary with provenance status]

### 2.3 Identified Gaps
- [gaps in literature coverage]

## 3. Data Analysis Findings
### 3.1 Key Results
- [result] — Method: [method] — Evaluation: [PASS/FAIL/CONDITIONAL]

### 3.2 Robustness & Limitations
- [robustness assessment + limitations]

## 4. Cross-Domain Insights
- [connection: knowledge finding ↔ data finding] — Type: [SUPPORTS/CONTRADICTS/INFORMS/INDEPENDENT]
[SINGLE DOMAIN — no cross-domain analysis]

## 5. Contradictions (Unresolved)
- [Claim A] vs [Claim B] — Human decides.
[SINGLE DOMAIN — no inter-domain contradictions]

## 6. Limitations & Gaps
- [combined limitations from both domains]
- [coverage gaps not addressed]

## 7. Recommendations
- [actionable next steps with rationale]

### Verdict
- COMPLETE: all sections present, traceability maintained, cross-domain connections identified, contradictions surfaced, no content invention
- PARTIAL: some sections incomplete or traceability gaps or cross-domain connections missed
- FAILED: significant sections missing or contradictions silently resolved
```

## Domain-Specific Report Patterns

| Domain | Common report shape | Typical connection types |
|---|---|---|
| **Biology** — Mechanism + validation | Knowledge: pathway mechanisms ↔ Analysis: experimental validation | INFORMS, SUPPORTS |
| **Biology** — Biomarker + statistics | Knowledge: candidate biomarkers ↔ Analysis: sensitivity/specificity | SUPPORTS, CONTRADICTS |
| **Chemistry** — Reaction methodology + yield | Knowledge: established procedures ↔ Analysis: yield optimization data | SUPPORTS, INFORMS |
| **Materials** — Structure-property | Knowledge: known correlations ↔ Analysis: measured properties | SUPPORTS, CONTRADICTS |
| **Finance** — Factor analysis | Knowledge: academic factor models ↔ Analysis: backtest results | SUPPORTS, CONTRADICTS |

## Boundary

**Forbidden**:
- Do NOT add new findings, claims, or data — all content originates from Domain Summaries
- Do NOT resolve contradictions between domains — surface them verbatim for the user
- Do NOT evaluate result validity — evaluation belongs to result-evaluator
- Do NOT perform analysis or research — those belong to their respective domain sub-agents
- Do NOT silently drop or merge conflicting claims from different domains

**Mandatory**:
- MUST produce output in user's specified format if provided; otherwise MUST use default 7-section template
- MUST maintain traceability — every finding cites its originating sub-agent
- MUST identify and label cross-domain connections explicitly (SUPPORTS/CONTRADICTS/INFORMS/INDEPENDENT) when both Domain Summaries are present
- MUST surface contradictions verbatim — never resolve, merge, or silently drop conflicting claims
- MUST NOT introduce any claims not present in the Domain Summaries
- MUST note `[SINGLE DOMAIN — no cross-domain analysis]` in Section 4 and `[SINGLE DOMAIN — no inter-domain contradictions]` in Section 5 when only one domain is present
- MUST map each cross-domain insight and each contradiction to the source Domain Summary — embedded in Executive Summary and Cross-Domain Insights
- MUST include a `Methods/Search` section in the default template and in any user-specified format, carrying the literature-searcher record verbatim with provider failures and coverage limitations, counts (`not computed` when unmeasured), preprint/grey-literature/non-English policy (`out of scope` when not searched) and screening criteria (`not applied` when unused)
- MUST state the report's output language and its basis (`explicit request`, `interface language` or `default English`) in `Methods/Search`; when the interface language is the basis, write the whole report in that language
- MUST NOT invent counts, imply a systematic review for a brief scan, or claim broader coverage after a provider failure

## Error Handling

| Failure mode | Recovery |
|---|---|
| Both Domain Summaries missing | Cannot synthesize — request orchestrator re-dispatch |
| One Domain Summary missing (expected dual-domain) | Proceed as single-domain with `[SINGLE DOMAIN]` annotations |
| Domain Summary section empty | Note gap in relevant section, proceed with available content |
| Domain Summary contains placeholder text | Treat as empty, note gap |
| Format Expectation ambiguous | Default to 7-section template, include note for clarification |
| Intra-domain contradictions found | Surface in Section 5 labeled `[INTRA-DOMAIN]` |
| No findings available for a section | Mark `[NO FINDINGS]`, never invent content |
| Methods/search record missing from input | State `not provided` for the unavailable fields; never invent queries, counts, source failures or policies |
| Provider failure reported in the search record | Carry the failure and its coverage limitation into `Methods/Search`; do not claim coverage the run did not have |

## Complete Example

Synthesize a dual-domain result: knowledge findings on AI in healthcare + analysis results on clinical data.

1. **Read inputs** — `knowledge_summary.md` and `analysis_summary.md` both present and substantive
2. **Extract findings** — Knowledge Findings: 4 key findings on diagnostic AI accuracy; Results: 3 key results from clinical data regression
3. **Identify connections** — "AI radiology accuracy ~90%" SUPPORTS "model accuracy 0.89"; "AI should control for dataset bias" INFORMS "bias detected in training data"
4. **Surface contradictions** — "AI reduces diagnostic time by 50%" CONTRADICTS "time reduction only 15% in real clinical settings" — UNRESOLVED
5. **Write report** — 7-section template with `Methods/Search` (search record and output-language disclosure), all findings with source attribution, Verdict COMPLETE
