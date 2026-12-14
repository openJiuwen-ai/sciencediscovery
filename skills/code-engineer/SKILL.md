---
name: code-engineer
description: Write and run reproducible Python/R analyses with code, methodology and structured results. Always load this skill for data processing, statistics or visualization.
---

# Code Engineer Skill

## Overview

This skill writes and executes Python/R code to process, transform, and analyze data, delivering reproducible computational results with complete code-level methodology documentation. It focuses on code-level fidelity, computational result completeness, and methodology transparency.

## Core Capabilities

When the host requires a file manifest, publish the requested artifacts and return only the host JSON manifest. Every summary item must be an existing relative file path. Put any requested prose, validation counts or artifact IDs in notes, never in the path lists. Include scripts, inputs, structured results and a regenerated summary from the same successful run. Save a checkpoint before further edits. If retained work is supplied, repair and validate it before publication.

When the host assigns a read-only grouping-plan phase, return only its compact JSON proposal. Inspect representative evidence rows and define source or explicitly proposed normalized fields, their derivations, comparable groups and the intended statistics. Skip environment setup, implementation and execution in this phase. The host unlocks implementation only after an independent plan review; use the accepted `grouping_plan.json` unchanged and retain the later full result evaluation.

## Python Package Installation

If you need to install new Python packages, install them through the Tsinghua PyPI mirror for reliability:

```bash
pip install [python package] -i https://pypi.tuna.tsinghua.edu.cn/simple
```

## Workflow

### Step 1: Understand Requirements

Identify what the analysis task requires:

- **Analysis objectives**: What computational results are expected
- **Available data**: File paths, data descriptions, format details

### Step 2: Use the Bundled Executor

The complete frozen package is already available read-only at
`$SCIENCEDISCOVERY_SKILLS_DIR/code-engineer` when the execution sandbox starts. Invoke
`scripts/execute.py` directly from that fixed package path and pass requested data paths and options as arguments. Do not load this large script into context, copy or rewrite it, search the filesystem for another copy, or execute it until the workflow requires an explicit inspect or run action.

### Step 3: Inspect Available Data

Before writing analysis code, inspect the data to understand its schema and characteristics:

```bash
python "$SCIENCEDISCOVERY_SKILLS_DIR/code-engineer/scripts/execute.py" \
  --action inspect \
  --files /path/to/data.xlsx
```

This returns:
- Sheet names (for Excel) or filename (for CSV)
- Column names, data types, and non-null counts
- Row count per sheet/file
- Sample data (first 5 rows)

### Step 4: Write and Execute Analysis Code

Before writing the full analysis script for grouped comparisons or descriptive statistics, first inspect representative rows and lock the grouping keys so only genuinely comparable observations are grouped together:
- Separate distinct metric types (`measure`), distinct exposures or interventions (e.g., risk-reducing surgery vs oral contraceptives), distinct populations, and distinct time horizons (e.g., 5-year vs 10-year risk).
- Print a small sample of the proposed grouping keys and row counts first to verify comparability before building or running the full pipeline.
- Save `grouping_plan.json` with `group_by` (the actual aggregation keys), `comparability_fields` (all fields that must stay constant within a group), and a `dimensions` mapping. Each of `measure`, `exposure`, `population`, `time_horizon`, `units` must map to `{"fields": ["actual_column"]}` included in `comparability_fields`, or `{"not_applicable": "scientific reason"}`. Exposure means the actual intervention/modifier and contrast, not a broad label such as "within-carrier"; population means comparable study conditions, not gene scope alone. Extra dimensions such as outcome or study design may also be declared. Normalize equivalent labels/units explicitly first; unknown conditions are evidence gaps, not interchangeable values. Use a small normalization/projection step and run the preflight on all rows to be aggregated BEFORE implementing the full analysis:

```bash
python "$SCIENCEDISCOVERY_SKILLS_DIR/code-engineer/scripts/check_groups.py" --input grouping_input.csv --plan grouping_plan.json --output grouping_check.json --require-dimensions
```

An exit code of 2 or `ok: false` requires correcting the grouping/data or excluding incomparable rows with an explicit reason before aggregation. A legacy `validation_scope: legacy_fields_only` result is not the strict preflight. Check every grouping family, not only ratio rows while leaving absolute risks unchecked. The check detects mixed or missing declared conditions; choosing scientifically adequate fields, reviewing inapplicable-dimension justifications and accounting for repeated/overlapping studies remain the engineer's and evaluator's responsibility. Pass the plan and check result alongside the analysis package and regenerate them in the one-command pipeline before its aggregation step. For non-grouped work, omit this step with a brief reason; do not add another specialist solely for a mechanical check.

Based on the analysis objectives and data schema, write Python/R code to perform the analysis.
Keep small descriptive work small: do not add plots, sensitivity studies or additional report formats unless requested or needed for correctness. Generate a compact structured result with units, denominators, grouping/contrast definitions and observation/source IDs; derive the short summary from that result. Keep full row tables in data files rather than embedding another complete report in the script. Include only the statistics needed for the objective.
Prefer `write_file` to create scripts, `edit_file` for targeted script updates, and `list_files` / `read_file` to inspect files or outputs. Short one-off shell inspections and immediately executed inline scripts in `run_shell` are fine when faster. For changes that require parsing or computing from file contents, use a transformation script in `run_shell` when simpler than many text replacements, then verify the result.
When several corrections to one file are already known, batch them with `edit_file`'s `additional_edits` if available, then validate the resulting script once. Fix newly discovered correctness failures as needed; do not use a fixed edit or execution cap that prevents completing the analysis.

For long-running Python jobs, use `python -u` (or `PYTHONUNBUFFERED=1`) when
redirecting output to a log. Print meaningful progress with `flush=True` so
progress is visible before the process exits. A quiet log alone does not prove
that a job has stalled; inspect the running process before restarting it.
Keep attempt logs and comparison baselines under workspace-relative paths such as `logs/attempt-1.log` and `baselines/v1/`; an isolated Runner's `/tmp` does not survive another `run_shell` call. Pass `environment_id` again for every call that uses installed dependencies; neither a previous selection nor `cd` persists. Avoid masking a script's exit status behind `grep`, `tail` or `echo`: save/check the script status first and distinguish a no-match inspection from an analysis failure.

Keep the last successful outputs and execution log while testing a revision: write rerun logs to a separate attempt file and replace the deliverable log only after a successful run. After the required analysis and checks pass, publish the required outputs before optional presentation or column-order changes. A real correctness issue still requires a fix, rerun, and updated publication.
When `subagent_files` is available, call it with `operation="checkpoint"` and explicit paths as soon as a useful analysis run and its required checks succeed, before later edits. Preserve the existing code, data, results and log immediately; do not delay preservation for a missing summary or optional polish. When the generated summary is ready, save an updated checkpoint containing the matching complete package, including the grouping plan/check when applicable. Return checkpoint IDs, file paths and remaining gaps; the coordinator can discover them even if this task stops without a final message. A checkpoint preserves bytes but does not declare artifacts or prove scientific acceptance. If the tool is unavailable, publish a useful immutable artifact version and retain its exact IDs; never label an unexecuted package as successful.

#### Execute Python Code

```bash
python "$SCIENCEDISCOVERY_SKILLS_DIR/code-engineer/scripts/execute.py" \
  --action run \
  --language python \
  --code-file /path/to/workspace/analysis_step1.py \
  --files /path/to/data.xlsx \
  --output-file /path/to/outputs/analysis_results.json
```

#### Execute R Code

```bash
python "$SCIENCEDISCOVERY_SKILLS_DIR/code-engineer/scripts/execute.py" \
  --action run \
  --language r \
  --code-file /path/to/workspace/analysis_step1.R \
  --files /path/to/data.xlsx \
  --output-file /path/to/outputs/analysis_results.json
```

#### Run Inline Code Snippet

```bash
python "$SCIENCEDISCOVERY_SKILLS_DIR/code-engineer/scripts/execute.py" \
  --action run \
  --language python \
  --code "import pandas as pd; df = pd.read_excel('/path/to/data.xlsx'); print(df.describe())" \
  --output-file /path/to/outputs/summary_stats.csv
```

### Step 5: Document and Return Results

Follow the assigned output contract. Ensure every result includes method justification, data traceability, assumptions, and code-level documentation.
When the task requires declared artifacts, call `declare_artifact` for the verified deliverables while tool calls remain available and return their actual artifact/version IDs. If work is interrupted, report existing file paths, completed checks, and the specific unfinished step so a successor can repair or publish the existing work instead of rebuilding it.
Keep the generated summary synchronized with the delivered data and results, including row/column counts, grouping rules and metric labels. In a revision task, inspect the delivered existing script, outputs and execution log first; preserve usable work and apply the requested corrections. Return the exact paths of code, data, results, log and updated summary together so the coordinator can transfer that revision using `inputSources`.

When results may be evaluated downstream (e.g., by the `result-evaluator` skill), present a **Result Package** that includes both structured data AND methodology documentation. The `--output-file` exports only tabular data; include the following in the delivered package. Use chat only when no file handoff is available.

- **Methodology**: libraries used, statistical methods, key function calls, and justification for method choices
- **Data traceability**: source file names, sheet/column names, row counts, and any filtering or transformation applied
- **Assumptions & limitations**: distributional assumptions, sample size considerations, known data quality issues
- **Analysis code**: the complete code that produced the results (for reproducibility verification)

### Parameters

| Parameter | Required | Description |
|-----------|----------|-------------|
| `--action` | Yes | One of: `inspect`, `run` |
| `--language` | For `run` | `python` or `r` |
| `--code` | For `run` | Inline code string to execute |
| `--code-file` | For `run` | Path to a Python/R script file to execute |
| `--files` | No | Space-separated paths to data files (loaded into execution context) |
| `--output-file` | No | Path to export results (CSV/JSON/MD). If the code assigns a DataFrame to `result`, it is exported as structured tabular data; otherwise raw stdout/stderr is exported |

> [!NOTE]
> Do NOT read or copy the Python file. Call its fixed read-only package path with the parameters.

## Variable Naming Rules

When using `--files`, each data file is automatically loaded into the execution context as a variable:

- **Excel files**: The variable name is derived from the filename without extension (e.g., `sales_2024.xlsx` → `sales_2024`), loaded via `pd.read_excel()` in Python or `read_excel()` in R
- **CSV files**: The variable name is derived from the filename without extension (e.g., `data.csv` → `data`), loaded via `pd.read_csv()` in Python or `read.csv()` in R
- **Special characters**: Filenames with spaces or special characters are auto-sanitized (spaces → underscores). Names starting with digits are prefixed with `t_` (e.g., `2024_data.csv` → `t_2024_data`)
- **Multiple files**: Each file creates a separate variable, enabling cross-file analysis

## Structured Export

When using `--output-file`, the script attempts to detect structured results automatically:

- If your code assigns a pandas DataFrame (or a list of dicts) to a variable named `result`, the script captures it as structured tabular data and exports columns + rows properly
- For CSV export: proper CSV with headers and rows
- For JSON export: array of records `[{col: val, ...}]`
- For MD export: Markdown table with `|` formatting
- If no `result` variable is found, the export falls back to raw stdout/stderr text

**Tip**: To get structured output, simply assign your final DataFrame to `result`:

```python
result = df.groupby('category').agg({'amount': 'sum'}).reset_index()
```

## Caching (inspect only)

Caching applies **only to `--action inspect`**. The script stores loaded DuckDB tables to avoid re-parsing files on every inspect call:

- On first inspect, files are loaded into a persistent DuckDB database under `<tempdir>/.code-engineer-cache/`
- The cache key is a SHA256 hash of all input file contents — if files change, a new cache is created
- Subsequent inspect calls with the same files reuse the cached database
- Cache is transparent — no extra parameters needed

Note: `--action run` does **not** use this cache. The Python (`pandas`) and R (`readxl`/`read.csv`) subprocesses re-read the data files on every invocation. If you want run-time caching for an analysis pipeline, cache results yourself and reuse them.

## Nonlinear fitting and confidence intervals (lmfit)

When the analysis needs nonlinear least-squares fits or parameter **confidence intervals** with **lmfit** (especially the pinned **1.3.4** used in science demos), read [references/lmfit-conf-interval.md](references/lmfit-conf-interval.md) **before** the first `conf_interval` / `run_python` call.

- Prefer `result.conf_interval()` after `Model.fit(...)`.
- Or `conf_interval(minimizer, result)` after `Minimizer.minimize()` — minimizer first.
- Do not guess alternate signatures; wrong calls fail under 1.3.4 and produce opaque failed cards before a later self-repair.
- Never swallow fit/CI exceptions or invent confidence-interval numbers.

## Notes

- Python execution uses the system Python environment with auto-installation of missing packages
- R execution requires R to be installed on the system (auto-detected via `Rscript` or `R`)
- For large datasets, DuckDB handles them efficiently without loading everything into memory
- Column names with spaces are accessible using double quotes in SQL: `"Column Name"`
