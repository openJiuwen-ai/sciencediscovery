# Research team workflow

## Dispatch

Identify active stages, dependencies and the exact requested deliverables. Resolve material ambiguity before dispatch. Verify required specialists and skills are available. If one is missing, pause and tell the user what needs configuration. Never substitute your own work.

Use `task` with the matching `specialistId` for each active role.

| Domain | Required Sub-agent | specialistId | Required skill |
|---|---|---|---|
| Knowledge | `literature-searcher` | `builtin-literature-searcher` | `skills/literature-searcher/` |
| Knowledge | `evidence-extractor` | `builtin-evidence-extractor` | `skills/evidence-extractor/` |
| Data | `code-engineer` | `builtin-code-engineer` | `skills/code-engineer/` |
| Data | `result-evaluator` | `builtin-result-evaluator` | `skills/result-evaluator/` |
| Report | `report-writer` | `builtin-report-writer` | `skills/report-writer/` |

Give each specialist the relevant question, constraints, inputs, acceptance criteria and output paths. Preserve required methods, source restrictions, filenames, language, headings and review instructions verbatim. Omit `brief.outputJsonSchema` for prose. Run independent tasks in parallel only when they cover distinct required work. Finish knowledge before dependent analysis and evaluation before reporting.

Pass files via `inputPaths` (parent) or `inputSources` (task outputs). Use exact paths, with a trailing slash for directories. Pin versions when available. Send short coverage notes and file references instead of copying tables, abstracts or transcripts. For a rerun include the entrypoint, configuration, inputs and baseline outputs. After interruption, inspect `subagent_files` and available `checkpointId` values. Transfer usable scripts, data and logs. Resume from the last verified result and delegate only missing repairs, validation and publication.

## Knowledge

1. For discovery, start with the question and its explicit inclusion criteria. Ask for verified sources covering the required claims. A query variant or database is a search tactic, not a separate research question. Follow an explicit systematic protocol or source minimum when supplied.
2. Once sources are available, give the extractor the verified package and the fields needed for the requested findings or analysis. For comparative analysis on supplied evidence, send that evidence directly for inspection. Keep source IDs stable across files.
3. Integrate findings, methods, provenance, limitations and unresolved contradictions into a concise Knowledge Summary. Reference source and evidence files. Validate coverage against the original question. Request further retrieval only for a specific unmet requirement with a plausible new route. If evidence remains unavailable, report the gap. Sparse groups alone do not justify broadening eligibility.

## Data

Pass exact filters, methods, expected outputs and any Knowledge Summary. Keep descriptive work to reproducible code, inputs, structured results and a generated summary unless additional outputs are required.

### Comparative analysis

When the host advertises `analysis_preflight`, follow these phases. Use exact task references from `analysis_handoff` when ambiguous.

1. Dispatch the engineer with `analysisPhase: "plan"` and evidence files. Obtain a read-only proposal with field derivations and representative rows.
2. Dispatch the evaluator with `analysisPhase: "review-plan"` and `planTaskId`. Require ACCEPT and every check PASS. Revise only failed checks. Never resubmit an unchanged rejected plan.
3. Dispatch the engineer with `analysisPhase: "implement"` and `planReviewTaskId`. Use the pinned evidence and save the approved object as `grouping_plan.json`. The host digest covers scope, plan and evidence. Preserve it unchanged.

Before full analysis of grouped estimates, require the engineer to validate every grouping family on normalized rows with `check_groups.py --require-dimensions`. Check metric, exposure or contrast, population, time horizon and units, justifying inapplicable dimensions. Keep unknown or incomparable observations separate. Revisit the approved plan only for changed grouping or evidence.

### Implementation and full evaluation

Require executed code and verified outputs from the engineer. Publish the first validated package promptly. In a host manifest, use file path arrays for `code`, `data`, `results`, `summary` and optional `supporting`. Keep prose in notes and files. After changes regenerate dependent outputs and the summary together.

Always dispatch a separate full result evaluation after implementation. Limit engineer/evaluator rounds to `max_engineer_evaluator_iterations` (default 3). Never interpret the cap as approval.

- With `analysis_handoff.snapshot_id`, let the host supply the sealed package without duplicate inputs or a parent-written summary. Follow the evaluator's `disposition` and `findings`. Only ACCEPT allows reporting. For REPAIR pass findings verbatim to the engineer with the existing approval and evaluate the repaired package. For REPLAN repeat planning and independent review. For BLOCKED or exhausted rounds disclose the blocker.
- Without a sealed package, give the evaluator the original structured results, code, inputs, methods, logs and summary. Read `verdict` or legacy `decision`. For REVISE_AND_RETRY relay `revision_guidance` verbatim and reevaluate. Mark unaccepted results DATA INCOMPLETE. For ACCEPT_AND_PROCEED or CONDITIONAL (retain all limitations) pass the evaluated version unchanged to the writer via `inputSources` with `snapshotFromTaskId` referencing the evaluator receipt.

## Report (if active)

Give the writer the active domain summaries, evaluated originals and exact output contract. Verify the declared path and format. Request at most one re-emission for malformed output.

After author self-checks, obtain one independent consistency check against the same inputs. Check key numbers, denominators, statistic labels, ratio direction, citations and unsupported claims. Request precise discrepancies with report locations and source paths. Recheck changed claims and dependent passages after correction. Reopen scientific evaluation only if data, code or methods change.

Keep designated format review separate. For a checker-only reviewer, request only `deliverable_check`. Supply exact full `report_text` and artifact/version identity when required. An `ok: true` covers only the declared rules. Require both consistency and required signoff for acceptance. Never rewrite the accepted report.

## Delivery

Deliver the requested artifacts with a brief account of active stages, rounds, outcomes and unresolved issues. Avoid pasting a saved report into chat.
