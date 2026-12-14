---
name: science-research-team
description: Coordinate retrieval, evidence, analysis, independent evaluation and reporting. Use only for explicitly requested research teams, systematic research workflows or iterative analysis with independent evaluation; not Q&A, literature scans, evidence briefs, single analyses or report formatting.
metadata:
  execution_profiles:
    version: 1
    profiles:
      knowledge:
        description: Literature retrieval and structured evidence extraction; omit when supplied data suffices.
        execution_contract:
          version: 1
          required_specialist_ids: [builtin-literature-searcher, builtin-evidence-extractor]
          after:
            builtin-evidence-extractor: [builtin-literature-searcher]
      data:
        description: Code-based analysis with independent result evaluation; no preliminary scientific grouping review.
        execution_contract:
          version: 1
          required_specialist_ids: [builtin-code-engineer, builtin-result-evaluator]
          after:
            builtin-result-evaluator: [builtin-code-engineer]
      comparative-data:
        description: Compare or summarize study estimates across exposure, population, metric, units or time horizon; independently review comparable grouping before coding. Choose instead of data.
        execution_contract:
          version: 1
          required_specialist_ids: [builtin-evidence-extractor, builtin-code-engineer, builtin-result-evaluator]
          after:
            builtin-result-evaluator: [builtin-code-engineer]
          analysis_preflight:
            engineer_id: builtin-code-engineer
            reviewer_id: builtin-result-evaluator
      report:
        description: Produce requested final reports from the active upstream stages; omit when no report is requested.
        execution_contract:
          version: 1
          required_specialist_ids: [builtin-report-writer]
    after:
      builtin-code-engineer: [builtin-evidence-extractor]
      builtin-report-writer: [builtin-evidence-extractor, builtin-result-evaluator]
---

# Science Research Team Skill

## Overview

A research-and-analysis orchestrator: takes a research question, runs the right combination of literature search, evidence extraction, code-based analysis, and report synthesis, then delivers reports. The skill handles sub-task decomposition, sub-agent dispatch, iteration with revision, file persistence, and reports assembly end-to-end — the user provide the research question, the skill runs the workflow.

## When to Use This Skill

**Use this skill when the user explicitly requests:**

- A research team or a systematic workflow with specialist work and verification.
- Iterative analysis with independent evaluation and revision before final reporting.
- A coordinated literature/evidence and data-analysis workflow.

Select only the requested domains. A knowledge-only or data-only workflow is valid when explicitly requested.

When the task tool advertises workflow profiles, declare only the stages the user requested in the first dispatch: `workflow: {skillId: "science-research-team", profiles: ["knowledge", "comparative-data", "report"]}` is an example for a comparative literature-and-analysis report, not a default. Use `data` for ordinary computation, transformations or plots; use `comparative-data` only when scientific comparability of study estimates requires prior review. Do not activate the team for a standalone lightweight task. Include the same declaration on each task in an initial parallel batch. The host fixes the stages for this request, enforces only active dependencies, and preserves them across continuations. Do not expand scope to fill inactive stages. For comparative-data using supplied data, first delegate evidence inspection/extraction to the evidence specialist; when no literature search is requested, deliver its files without adding a search stage.

**Do NOT use this skill for:**

- Ordinary scientific Q&A, gene/protein summaries, literature scans, or short cited evidence briefs. Use `life-science-evidence-brief` when its source scope fits.
- A single retrieval, extraction, analysis, evaluation, or report-formatting task. Use the matching individual skill.
- A request described as "rigorous", "research", or "report" without a request for this coordinated workflow.
- Planning or reasoning that does not need execution or evidence gathering.

Do not upgrade a lightweight request into a team workflow merely because team tools are available.

## Core Principle

Three principles govern the team:

1. **User-centric** — remember the user's requirements and execute tasks centered on them. Do NOT add scope, change the assignment, or substitute your own preferences for what the user asked.
2. **Workflow adherence** — follow the specified workflow. Do NOT plan independently, re-design the topology, or skip steps.
3. **Domain separation** — each sub-agent stays in its lane. Knowledge sub-agents do NOT run code analysis; code-engineer does NOT do literature search; report-writer does NOT re-run analysis.

## Python Package Installation

If you need to install new Python packages, install them through the Tsinghua PyPI mirror for reliability:

```bash
pip install [python package] -i https://pypi.tuna.tsinghua.edu.cn/simple
```

## Methodology

The team runs in 5 high-level steps. **You MUST read [references/workflow.md](references/workflow.md) in full before executing any step** using the runtime's Skill resource loader (Hyperbot: `read_skill` with the same name and each continuation path in order). Use filesystem reads only when the runtime explicitly offers that Skill-loading route; never guess a package path. The workflow owns each step's detailed execution flow, input formats, validation rules, and iteration rules, and the overview below is not a substitute. Read other attached references only when the task needs them; do not reload pages already present in the current context.

1. **Coarse-grained intent parsing** — identify active domains (knowledge, data, report), capture scope constraints, and verify sub-agents + skills are present (pause and ask the user for any missing). Knowledge runs first when both data and knowledge are activated.
2. **Knowledge domain** (if activated) — you plan sub-tasks → dispatches `literature-searcher` / `evidence-extractor` → integrates outputs and applies the schema + content rules as integration principles in one step.
3. **Data domain** (if activated) — you dispatches `code-engineer` ↔ `result-evaluator` iteration loop with `max_engineer_evaluator_iterations` cap. Revision guidance flows verbatim between rounds.
4. **Report writing** — you dispatch `report-writer` with Domain Summaries; `report-writer` produces the user's required outputs (or default outputs if none specified). You do NOT write the report.
5. **Final delivery** — deliver whatever the report-writer produced, with execution summaries.

## Quality Bar

The team run is sound when:

- [ ] Coarse intent parsing correctly identified which domains to activate and in what order.
- [ ] Data iteration stopped at host `ACCEPT`, an unresolved blocker, `ACCEPT_AND_PROCEED` or `max_engineer_evaluator_iterations`, whichever came first.
- [ ] Analysis Summary carried no fabricated data, no off-scope analysis, no self-evaluation by code-engineer.
- [ ] Report: every finding traces to its source role; no new claims introduced; contradictions surfaced verbatim.
- [ ] No new scope was injected by you across iterations; only revision guidance changed between data rounds.
- [ ] report-writer did NOT re-run analysis, did NOT add claims, did NOT resolve contradictions on its own.
- [ ] report-writer produced and declared the exact user-requested filename/path (never renamed or prefixed).
- [ ] You never wrote code, evaluated results, or produced user-required outputs — all were delegated to the respective sub-agents / report-writer.

## Common Mistakes to Avoid

- ❌ Activating both knowledge and data when the user only needs one.
- ❌ Running knowledge and data in parallel — knowledge must complete first when used as feed-forward.
- ❌ Paraphrasing or summarizing revision guidance between data rounds.
- ❌ Raising `max_engineer_evaluator_iterations` mid-loop to keep iterating past the cap.
- ❌ Modifying evaluation criteria between data rounds.

## Output

You deliver whatever the `report-writer` produced to the user, with:
- Which domains ran and which round finalized each
- Any unresolved issues
- The iteration trail (`accepted` / iteration cap / format error / kick-back retry)
