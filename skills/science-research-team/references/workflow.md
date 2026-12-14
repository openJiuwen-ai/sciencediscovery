# Workflow: multi-domain team orchestration

## Overview

```mermaid
graph TD
    A[Step 1: Coarse-grained intent parsing] --> B{Activated?}

    B -- knowledge --> D[Step 2: Knowledge domain]
    D --> D1[2.1 Plan the knowledge sub-tasks]
    D1 --> D2[2.2 Dispatch literature-searcher]
    D2 --> D3[2.3 Dispatch evidence-extractor]
    D3 --> D4[2.4 Integrate the Knowledge Summary]

    B -- data --> E[Step 3: Data domain]
    D4 -- data also active --> E
    E --> E1[3.1 Dispatch code-engineer]
    E1 --> E2[3.2 Dispatch result-evaluator]
    E2 --> E3{Evaluation Decision}
    E3 -- ACCEPT_AND_PROCEED --> E4[Finalize as Analysis Summary]
    E3 -- REVISE_AND_RETRY, round < max --> E5[Pass revision_guidance verbatim → next round]
    E5 --> E1
    E3 -- REVISE_AND_RETRY, round >= max --> E6[Finalize with latest, mark DATA INCOMPLETE]
    E4 --> E7[3.4 Integrate the Analysis Summary]
    E6 --> E7

    B -- single-domain data only --> E

    D4 -- knowledge-only --> I[Step 5: Report writing]
    E7 --> I
    I --> I1[5.1 Dispatch report-writer]
    I1 --> I2[5.2 Validate the Reports]
    I2 --> H[Step 6: Final delivery]
```

## Detailed Steps

### Step 1 — Coarse-grained intent parsing

1. Parse the user's request to identify which domains to activate — knowledge research, data analysis, and/or reports — and capture the scope constraints for each activated domain. If both knowledge and data are needed, knowledge runs first so its report can be passed as feed-forward to the data domain.
   - When advertised by the host, declare these active stages in `task.workflow` with the first dispatch. Choose `knowledge`, `data` or `comparative-data`, and `report` only as needed. `comparative-data` includes evidence inspection and the independent pre-coding grouping review; ordinary computation uses `data`. Never choose both data profiles. A supplied-data comparative analysis does not need a literature search: dispatch evidence-extractor to inspect the supplied data, then plan/review/implement. The host orders only the selected stages and retains them across continuation; do not add stages merely because their tools exist.
2. Verify that every required sub-agent and its supporting skill actually exist. Each role is a built-in specialist; dispatch it by passing its `specialistId` to the `task` tool so its fixed instructions, skills, and connectors are applied.

| Domain | Required Sub-agent | specialistId | Required skill |
|---|---|---|---|
| Knowledge | `literature-searcher` | `builtin-literature-searcher` | `skills/literature-searcher/` |
| Knowledge | `evidence-extractor` | `builtin-evidence-extractor` | `skills/evidence-extractor/` |
| Data | `code-engineer` | `builtin-code-engineer` | `skills/code-engineer/` |
| Data | `result-evaluator` | `builtin-result-evaluator` | `skills/result-evaluator/` |
| Report | `report-writer` | `builtin-report-writer` | `skills/report-writer/` |

**Existence check only** — for each required skill, confirm two things and stop: (1) the skill directory exists, (2) it contains a `SKILL.md`. Do NOT read the skill's contents here; that is the sub-agent's own job when it runs, and reading it now wastes context.

**Dispatching** — when launching a role, always pass its `specialistId` (from the table above) to the `task` tool. The specialist carries the role's fixed system prompt; the brief and prompt you pass are the task-specific goal and inputs. Do not rely on `subagent_type` alone.

**On missing sub-agent or skill** — pause the task and tell the user which one is missing, then wait for the user to configure it before continuing. Do NOT silently fall back to writing the missing piece yourself.

**Requirements**:
- The activation plan must be explicit and unambiguous
- All required sub-agents and skills must be available
- If the request is too vague, surface to the user before activating any domain

### Step 2 — Knowledge domain (if activated)

Run knowledge discovery and evidence extraction, then integrate findings into a Knowledge Summary. The report flows downstream as feed-forward to data analysis or as input to the report-writer.

#### Step 2.1 — Plan the knowledge sub-tasks

1. Decompose the knowledge objective into sub-tasks, each scoped to exactly one sub-agent. **Each sub-agent supports multiple parallel instances** — the plan decides how to partition the work across them:
   - **Search sub-tasks** for `literature-searcher` — partition the source space along one or more axes: by database (PubMed, arXiv, clinical trials registry), by query variant, by time window, by source type (peer-reviewed, preprints, conference proceedings). Multiple search sub-tasks can run in parallel.
   - **Extract sub-tasks** for `evidence-extractor` — partition the search results along one or more axes: by source cluster, by aspect (methods, results, limitations), by relevance tier. When there are 2+ search sub-tasks or >= 12 candidate sources, **always dispatch 2+ `evidence-extractor` instances in parallel** (paired 1:1 with each searcher or split by source batch) as soon as each upstream search completes, rather than funneling all sources into one sequential extractor.
2. Map chained-input references (e.g., evidence-extractor needs literature-searcher's output before it can start). Chaining flows: search → extract (extract waits for search to finish).
3. Schedule the sub-tasks:
   - **Independent sub-tasks** (no shared inputs) → run in parallel
   - **Chained sub-tasks** → run sequentially after their upstream completes
   - The plan is a DAG (directed acyclic graph) of sub-tasks grouped by execution stage

   **Worked Example** — objective: "summarize recent advances in mRNA vaccines":
   - 3 searcher→extractor chains run in parallel. Within each chain the extractor is sequenced after its paired searcher, but chains do NOT wait on each other — as soon as one searcher returns, its paired extractor can fire without waiting for the other searchers to finish:
      - Chain A — `literature-searcher` against PubMed: query "mRNA vaccine efficacy", years 2020–2024 → `evidence-extractor` on PubMed results → clinical efficacy findings
      - Chain B — `literature-searcher` against bioRxiv: query "mRNA vaccine", years 2023–2024 → `evidence-extractor` on bioRxiv results → mechanism-of-action findings
      - Chain C — `literature-searcher` against clinical trials registry: query "mRNA vaccine" → `evidence-extractor` on trials registry results → ongoing trial data

**Requirements**:
- Every sub-task has a non-empty description and an explicit sub-agent role
- Chained-input references are complete (no sub-task depends on an output that hasn't been planned)
- Independent sub-tasks are dispatched in parallel; chained sub-tasks wait for their upstream
- The plan covers the full knowledge objective or explicitly excludes parts with rationale
- Define the required evidence coverage before dispatch (subquestions, conditions/populations, time horizons, source types and contradictions to resolve). Preserve user-requested source minima and systematic-search requirements; otherwise use source counts as planning estimates, not per-branch quotas or caps. Stop when required cells have suitable evidence or a documented search gap and further sources would duplicate existing coverage. Expand only for a named gap.
- Give parallel searches distinct coverage cells and identify overlap explicitly; a second database often indexes the same papers. Do not turn an inferred source target into a new acceptance minimum. Preserve all required specialist roles, but do not multiply search branches just to fill a quota.

#### Step 2.2 — Dispatch literature-searcher

1. Launch literature-searcher via the `task` tool, setting `specialistId=builtin-literature-searcher`, with the sub-task brief (see input format below) — inputs are passed in the task prompt directly
   - Input Format

   ```markdown
   ### Research Topic
   [required — research question or topic]

   ### Domain
   [required — BIOMEDICINE | CHEMISTRY | MATERIALS | FINANCE | COMPUTER_SCIENCE | GENERAL]

   ### Python Environment
   [required — conda env name, venv path, or uv environment identifier to execute under.]

   ### Time Range  *(optional)*
   - Start: YYYY-MM-DD or no limit
   - End: YYYY-MM-DD or no limit

   ### Language  *(optional)*
   [preferred languages, for example en or en+zh]

   ### Source Type  *(optional)*
   [academic_paper, preprint, report, clinical_study, etc.]

   ### Minimum Sources  *(optional)*
   [number, default 5; keep focused on evidence coverage rather than inflating to large fixed quotas per branch]

   ### Scope Constraints  *(optional)*
   [additional inclusion/exclusion criteria]

   ### Output Directory  *(optional)*
   [directory for JSON artifacts; default /mnt/user-data/outputs/literature-searcher]
   ```

2. Receive literature-searcher's output directly from the task result
3. Validate the output according to the following rules:
   - **Source relevance** — every source addresses the research objective; titles and abstracts align with the question
   - **Authoritative provenance** — sources carry author(s), year, title, venue/journal, and a stable identifier (DOI/PMID/URL)
   - **Coverage diversity** — sources span multiple perspectives, methods, or populations rather than a single lab or view

   **On failure** — retry this sub-task with sub-task brief, last try's output, and a modified suggestion. (max 1 retry)

#### Step 2.3 — Dispatch evidence-extractor

1. Launch evidence-extractor via the `task` tool, setting `specialistId=builtin-evidence-extractor`, with the sub-task brief (see input format below) — inputs are passed in the task prompt directly
   - Input Format

   ```markdown
   ### Evidence Extraction Assignment
   [required — research objectives and questions that drive extraction]

   ### Source Package
   [required — path to literature_sources.json, or embedded source list from literature-searcher]

   ### Python Environment
   [required — conda env name, venv path, or uv environment identifier to execute under.]

   ### Domain Context  *(optional)*
   [BIOMEDICINE | CHEMISTRY | MATERIALS | FINANCE | COMPUTER_SCIENCE | GENERAL; defaults to GENERAL if omitted]

   ### Extraction Strategy Hint  *(optional)*
   [full | statistical | mechanistic | theoretical]

   ### Source Content  *(optional)*
   [full text, abstracts, snippets, uploaded PDFs, or accessible source excerpts]

   ### Output Directory  *(optional)*
   [directory for evidence JSON artifacts]
   ```

2. Receive evidence-extractor's output directly from the task result
3. Validate the output according to the following rules:
   - **Evidence relevance** — each extracted finding directly addresses the research objective
   - **Provenance** — every finding has an author + year + DOI/URL/source, not vague "studies show"
   - **Resolvable citations** — citation chains are traceable to a primary source, or flagged as untraceable

   **On failure** — retry this sub-task with sub-task brief, last try's output, and a modified suggestion. (max 1 retry)

**Requirements**:
- literature-searcher's output must already be in hand before launching evidence-extractor

#### Step 2.4 — Integrate the Knowledge Summary

Keep the summary concise and pointer-based: stitch sub-agent findings into `knowledge_summary.md` by referencing workspace data paths (`literature_sources.json`, `evidence.json`) rather than copying raw tables or long abstracts, so downstream handoffs stay fast.

Stitch sub-agent outputs into a single Knowledge Summary(see summary format below) according to the following rules:
   1. **Schema rule** — all required sections present, no placeholder text
   2. **Content rule** — addresses the scoped objective, no off-topic content, no new claims outside the knowledge domain, provenance for every finding

**Knowledge Summary Format**

```markdown
### Knowledge Findings
[Source-supported claims that answer the research objective; each tied to one or more sources via provenance.]

### Methods Used
[How the evidence was gathered — databases queried, search terms, screening criteria, time window.]

### Evidence Landscape
[Overview of the field's coverage — which sub-topics have strong evidence, which have weak or conflicting evidence.]

### Identified Gaps
[Where the evidence is thin, missing, or contested relative to the research objective.]
```

**Requirements**:
- Do Not change anything you recieved from sub-agents, you only need to integrate the report.
- Save the integrated Knowledge Summary as a readable file (e.g., `knowledge_summary.md`).

### Step 3 — Data domain (if activated)

Run computational analysis through an evaluate-and-revise loop, then finalize the result as an Analysis Summary. The report flows downstream to the report-writer. **You MUST read [analysis-principles.md](analysis-principles.md) before performing any data analysis**.

#### Step 3.1 — Dispatch code-engineer (round 1)

1. Launch code-engineer via the `task` tool, setting `specialistId=builtin-code-engineer`, with the analysis sub-task brief (see input format below) — inputs are passed in the task prompt directly
   - Derive deliverables from the user's request. For a small descriptive task, prefer input data, one reproducible script, compact structured results and a short generated summary. Do not add figures, sensitivity analyses, a full Markdown rendering of every table, or extra statistics unless requested or needed to establish correctness. Do not expand the task merely to satisfy a default output example.
   - For grouping, require a small normalization/projection step plus `grouping_plan.json` and a successful `check_groups.py --require-dimensions` result BEFORE writing the full analysis. The plan must map metric, actual exposure/contrast, population, time horizon and units to checked fields (or justify a scientifically inapplicable dimension explicitly). Gene scope and ratio units alone are not enough. Check every grouping family, not just one selected table. Missing conditions remain gaps or separately reported rows; never invent equivalence to obtain a multi-observation group.
   - If the host advertises `analysis_preflight`, first dispatch the configured engineer with `analysisPhase: "plan"` and evidence in parent `inputPaths`, task `inputSources`, or both. The host can infer omitted phases and unique task references. Resolve ambiguity with exact IDs from `analysis_handoff`. This phase returns a read-only JSON proposal. Dispatch the configured evaluator with `analysisPhase: "review-plan"` and `planTaskId`; only ACCEPT with every check PASS permits `analysisPhase: "implement"` with `planReviewTaskId`. The host pins evidence versions and supplies the plan. Save the approved object as `grouping_plan.json` and use it in the code; a changed plan requires another review. Planning stages do not replace implementation or the later full result evaluation. Limit revisions to the concrete failed checks. Copy the exact task references from the host analysis_handoff; never re-review an unchanged plan. After full evaluation, repair narrative, metadata or reproducibility defects in the existing implementation package and evaluate the repaired outputs. Return to planning only when scientific grouping or evidence changes. The host plan digest binds the plan, task scope and evidence; it is not a file-byte SHA-256.
   - Input Format

   ```markdown
   ### Analysis Objective
   [required — what this code-engineer run should answer]

   ### Available Data
   [required — file path(s), data description, format details, known quality issues]

   ### Python Environment
   [required — conda env name, venv path, or uv environment identifier to execute under.]

   ### Evaluation Criteria  *(optional)*
   [dimensions that matter (correctness, methodology, robustness, etc.); when grouping observations, require locking and spot-checking grouping keys on representative rows — separating distinct exposures/interventions and distinct time horizons such as 5-year vs 10-year risk — before writing the full script]

   ### Knowledge Summary  *(optional — include only if dual-domain)*
   [Knowledge Summary from Step 2]

   ### Revision Guidance  *(optional — include only if round > 1)*
   [Revision Guidance from result-evaluator]
   ```

2. Receive code-engineer's output directly from the task result
3. Validate the output:
   - **Code executed** — actual executed code is present, not a bare "code ran" claim
   - **Artifacts produced** — concrete outputs (numbers, plots, tables, files) are saved, not abstract descriptions

   **On failure** — ask code-engineer to re-emit (max 1 retry)

#### Step 3.2 — Dispatch result-evaluator

**Host-managed package**. When `analysis_handoff.snapshot_id` is present, use the following procedure in place of manual package transfer and verdict parsing in Steps 3.2–3.4. Dispatch the full evaluator without duplicate analysis inputs. Use the host's `disposition` and `findings`. Only ACCEPT permits reporting. For REPAIR, pass findings verbatim to the engineer with the same approval, then evaluate the new package. REPLAN requires a changed scientific plan and independent review. For BLOCKED or an exhausted iteration budget, explain the blocker. The host supplies the reviewed summary and files directly to the writer. Do not create a separate parent summary. Use the manual procedure below for workflows without a sealed package.

1. Launch result-evaluator via the `task` tool, setting `specialistId=builtin-result-evaluator`, with the evaluation sub-task brief (see input format below) — inputs are passed in the task prompt directly
   - Input Format

   ```markdown
   ### Analysis Result
   [required — the code-engineer output package from Step 3.1, presented as the following sub-sections]

   #### Structured Results
   [required — JSON / CSV / MD export of the numerical/tabular findings from code-engineer]

   #### Methodology Documentation
   [required — libraries and statistical methods used; method justification; key transformations and function calls]

   #### Data Traceability
   [required — source file names, sheet/column names, row counts, transformations applied to the data]

   #### Analysis Code
   [required — the full code used to produce the results, passed for the Phase-3 reproducibility audit]

   #### Analysis Plan Context  *(optional)*
   [domain, background information, and any other context that shapes how the result should be interpreted]

   ### Python Environment
   [required — conda env name, venv path, or uv environment identifier to execute under.]

   ### Evaluation Criteria  *(optional)*
   [criteria to apply to this round's result]
   ```

2. Deliver the code-engineer's code, data, results, execution log and generated analysis summary with explicit `inputSources`. Receive result-evaluator's output directly from the task result. Require the evaluator to identify the source task, snapshot ID and reviewed paths from `handoff.json`; missing or inconsistent files require correction before acceptance.
3. Validate the output:
   - **Decision present** — use result-evaluator's `verdict` (`decision` is accepted for compatibility). Preserve `CONDITIONAL` and its limitations; do not silently promote it to unconditional acceptance.
   - **Revision guidance when REVISE** — if `REVISE_AND_RETRY`, revision guidance is present and actionable

   **On failure** — ask for re-emit (max 1 retry).

#### Step 3.3 — Iterate or finalize

1. If the decision is `ACCEPT_AND_PROCEED` (or `CONDITIONAL` with its stated limitations retained):
   - go to Step 3.4
2. If the decision is `REVISE_AND_RETRY` and the current round is below `max_engineer_evaluator_iterations`(default as 3):
   - Increment the round
   - Re-launch code-engineer via the `task` tool with the original objective + data description + evaluation criteria + revision guidance passed verbatim
   - When supported, use `inputSources` with the preceding engineer task ID and explicit paths to its existing code, data, results and generated summary. Repair that package rather than rebuilding it from the original evidence alone.
3. If the decision is `REVISE_AND_RETRY` and the cap is hit:
   - Finalize with the latest output from code-engineer and mark `[DATA INCOMPLETE — iteration cap]`

**Requirements**:
- revision guidance MUST be passed verbatim — no paraphrase, no summary, no omission
- The evaluation criteria stay fixed across rounds
- You must not add new scope, change the assignment, or inject new constraints beyond what revision guidance says
- If a task stops before finishing publication, first call `subagent_files` with `operation="inspect"` and its task ID to discover retained paths and checkpoints. Prefer the saved successful package using `inputSources[].checkpointId` when current files were overwritten; otherwise inspect the retained current files. Dispatch a focused repair/validation/publication task with those explicit files. A checkpoint is not proof of success: inspect the saved execution log and results, fix genuine errors, and rerun only when needed. Missing files or unknown process outcomes require investigation, not an automatic replacement implementation. A publication-only repair is not another scientific evaluation round.

#### Step 3.4 — Integrate the Analysis Summary

Stitch the accepted output from code-engineer into a single Analysis Summary (see summary format below) according to the following rules:
   1. **Schema rule** — all required sections present, no placeholder text
   2. **Content rule** — addresses the scoped objective, no fabricated data, no off-scope analysis

**Analysis Summary Format**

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

**Requirements**:
- Do Not change anything you recieved from code-engineer, you only need to integrate into the Summary format.
- Save the integrated Analysis Summary as a readable file (e.g., `analysis_summary.md`).
- Regenerate this summary from the accepted revision's actual results after every substantive revision. Check row/column counts, group counts, metric labels and file paths against that revision's generated summary and tables; do not reuse the previous round's summary. Keep the accepted engineer task ID and the exact supporting paths with the handoff.
- Prefer the engineer's evaluated, generated summary directly when it already provides the required content. If integration introduces new wording or numbers, retain the evaluated summary as the source and include the integrated summary in the report consistency check; integration alone does not confer evaluation approval.
- Keep generated numeric results as the authoritative input to report tables. Do not manually transcribe a second copy of each statistic or country/cohort label into a coordinator summary; this loses values such as IQRs and can introduce factual errors. A compact result file should carry denominators, units, metric/contrast definitions and observation/source IDs next to the values.

### Step 5 — Report writing

Always dispatch the report-writer to produce outputs. If the user specified output files, formats, or content constraints in their original request, pass them through to the report-writer; otherwise dispatch with no additional requirements and let the report-writer apply its defaults.

#### Step 5.1 — Dispatch report-writer

1. Launch report-writer via the `task` tool, setting `specialistId=builtin-report-writer`, with the dispatch brief (see input format below) — inputs are passed in the task prompt directly
   - Deliver actual inputs as tool arguments, not merely path names in prose. Use `inputSources` for the evaluated compact results and generated summary, pinned with `snapshotFromTaskId`, and explicit `inputPaths` for additional parent files. Put these same child-local paths in `brief.inputRequirements` so an incomplete handoff fails before the writer starts. Saying that supporting files exist in the parent/project workspace is not file delivery.
   - For example, for an engineer package that produced `analysis_results.json` and `results_summary.md`, use `inputSources: [{subagentId: "<engineer-task>", snapshotFromTaskId: "<evaluator-task>", paths: ["analysis_results.json", "results_summary.md"]}]`, `inputPaths: ["knowledge_summary.md"]`, and `brief.inputRequirements: ["analysis_results.json", "results_summary.md", "knowledge_summary.md"]`. Substitute the actual produced/reviewed filenames; do not assume these names exist. After a repair, obtain the appropriate verification/version receipt rather than pinning changed files to the old evaluation.
   - Input Format

   ```markdown
   ### Domain Summaries
   [required — path to `knowledge_summary.md` if knowledge domain was activated, path to `analysis_summary.md` if data domain was activated; at least one Domain Summary is required]

   ### Python Environment
   [required — conda env name, venv path, or uv environment identifier to execute under.]

   ### Format Expectation  *(optional — only if the user specified one)*
   — copy any user-requested file name, path, heading rule, and file format verbatim (never rename or add topic prefixes such as `<topic>_evidence_brief.md` when the user requested `evidence_brief.md`). Omit the section entirely if the user did not specify any.

   ### Constraints  *(optional — only if the user specified any)*
   — audience, length, language, etc. that the user requested. Omit the section entirely if the user did not specify any.
   ```

2. Receive report-writer's output file paths directly from the task result

**Requirements**:
- The output files are produced by the report-writer, not by you
- Do NOT invent, rename, or add prefixes to user-requested output filenames — forward the exact filename/path verbatim
- Keep coordinator handoffs lightweight: pass workspace summary and data file paths (`knowledge_summary.md`, `analysis_summary.md`, `evidence/*.csv`) directly to downstream subagents instead of re-reading every supporting table and copying large excerpts into task prompts
- For host-managed packages, omit analysis sources and provide only additional non-overlapping material such as a knowledge summary. For other revised analyses, use `inputSources` to deliver matching data, code, results and generated summary from the accepted engineer task together. Set `snapshotFromTaskId` to the evaluator task ID to reuse exactly its delivered source version, rather than taking a fresh snapshot of the engineer's current files. Select only paths that evaluator received. Use explicit `inputPaths` for additional parent files such as the knowledge summary; do not also forward an older parent analysis summary. Check the evaluation verdict separately: snapshot provenance is not scientific acceptance. If snapshot reuse is unavailable, use the exact immutable artifact/version IDs reviewed by the evaluator, or request a corrected handoff; never silently substitute current files.
- When evaluation or repair must rerun a pipeline, hand over the complete runnable package: entrypoint, scripts, configuration, original inputs, baseline outputs and summary. `inputSources.paths` accepts directory prefixes ending in `/`, e.g. `["scripts/", "data/", "results/", "grouping_plan.json", "analysis_summary.md"]`; substitute actual paths. Directory packages use the same snapshot and size limits as individual files. With `snapshotFromTaskId`, they include only files that the evaluator actually received. The host rejects references to existing source files omitted from delivery even when `inputRequirements` was not declared. If only wording needs correction and no rerun is necessary, do not add a full-chain rerun as an extra task requirement.
- Omit `brief.outputJsonSchema` for prose or artifact-ID responses. An empty `{}` is rejected before execution; an explicit JSON schema requires the final response itself to be JSON, independently of published artifacts.
- Do NOT impose your own format or scope preferences — only forward what the user requested (or nothing, if the user requested nothing)
- Do not invent a word-count range, a requirement to cite every screened record, or a language constraint. Preserve the user's actual headings and requested language. Keep the report focused on the requested findings and cite the sources it uses; do not trigger a shortening loop solely to satisfy a coordinator-created bound.

#### Step 5.2 — Validate the Reports

Keep review responsibilities strictly separated across stages:
- **Scientific method & statistical correctness** belong to Step 3.2 (`result-evaluator`).
- **Numeric/source consistency between the report and upstream artifacts** requires author self-checks AND one focused independent check of the completed report. Give that check the final report version, the evaluated input versions, and any integrated summary. Check key numbers, denominators, statistic labels (for example median vs range), ratio direction (for example observed/expected), and source support for the report's claims. Return concrete discrepancies with report locations and source paths. Do not repeat the scientific methods audit or reopen the full literature search. Use the same checker task for these related consistency checks; do not create separate reviewers for each number.
- **Deliverable format & deterministic signoff** use the designated checker. When the user configured a custom reviewer to call only `deliverable_check`, preserve that scope verbatim. Run the independent report consistency check separately rather than expanding the custom reviewer's role.
- Follow the checker's declared input contract. If it requires full `report_text` and artifact/version identity, supply the exact full final text and IDs in the reviewer task; do not substitute a path or tell it to pass a filename. The scoped reviewer should call its MCP checker directly, without duplicating heading checks in shell commands. Supply only the final version after any required factual correction.
- On report correction, recheck the changed claims and dependent passages against the same evaluated inputs; reopen scientific evaluation only if data, code or methods change. A deterministic `ok: true` certifies only the checker's stated rules, not numeric/source consistency. Final acceptance requires both consistency and format checks to pass, or explicit unresolved gaps.

Run the validations on the report:
   - **Match User's Requirements** — if the user specified an exact filename, path, or format, verify the declared artifact matches it verbatim before accepting
   - **Traceability** — every finding traces to a source role
   - **No new claims** — the report cites, formats, and synthesizes without introducing claims absent from the domain reports
   - **Contradictions surfaced** — inter-domain contradictions are listed verbatim, not silently resolved

   **On failure** — ask for re-emit (max 1 retry).
- Do NOT edit or rewrite `report-writer`'s deliverable yourself once format/delivery validation passes (`ok: true`) — post-audit edits invalidate the audit and force a redundant re-audit round.

### Step 6 — Final delivery

Keep the final reply concise (do not paste the entire report body into chat). Deliver whatever the report-writer produced to the user, with:
   - Which domains ran, which round finalized each
   - Any unresolved issues
   - The iteration trail (`accepted` / iteration cap / format error / kick-back retry)
