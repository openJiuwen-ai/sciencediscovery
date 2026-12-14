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

## When to Use This Skill

**Use this skill when the user explicitly requests:**

- A research team or a systematic workflow with specialist work and verification.
- Iterative analysis with independent evaluation and revision before final reporting.
- A coordinated literature/evidence and data-analysis workflow.

Select only the requested domains. A knowledge-only or data-only workflow is valid when explicitly requested.

When supported, set `task.workflow` on the first dispatch with `skillId: "science-research-team"` and a `profiles` array. Repeat the same declaration for every task in an initial parallel batch. The host retains these stages across continuations.

- Select `knowledge` for literature discovery and extraction.
- Select `data` for ordinary computation or `comparative-data` for study estimates requiring independent grouping review. Never select both. Supplied comparative data needs evidence inspection only before planning, without added retrieval.
- Select `report` only for requested reporting.

**Do NOT use this skill for:**

- Ordinary scientific Q&A, gene/protein summaries, literature scans, or short cited evidence briefs. Use `life-science-evidence-brief` when its source scope fits.
- A single retrieval, extraction, analysis, evaluation, or report-formatting task. Use the matching individual skill.
- A request described as "rigorous", "research", or "report" without a request for this coordinated workflow.
- Planning or reasoning that does not need execution or evidence gathering.

Do not upgrade a lightweight request into a team workflow merely because team tools are available.

## Coordination

Derive each brief from the user's question, required outputs and scientific validity checks. State which decision the work supports and what evidence will finish it. Never invent a minimum number of studies, databases, populations, metrics, branches or report sections. A missing optional detail can remain a documented limitation.

Read [references/workflow.md](references/workflow.md) in full before dispatch. For data analysis also read [references/analysis-principles.md](references/analysis-principles.md). Use the runtime Skill loader (Hyperbot `read_skill` with the same name and each continuation path in order). Only use filesystem access when explicitly supported. Never guess paths or reload pages already in context.

Delegate specialist work, integrate verified outputs and deliver the accepted version. Keep user constraints and independent review intact throughout revisions.
