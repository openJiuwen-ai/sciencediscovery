# PUCT compression evaluation records

The benchmark task, compression records, and scorecard tooling remain available for service-level evaluation. Its browser journey runs through `apps/desktop/e2e-real/evolve-compression.real.spec.ts`, and the LLM-SRBench Desktop journey runs through `apps/desktop/e2e-real/evolve-srbench.real.spec.ts`.

The task is documented in the Chinese [tutorial](../../../docs/zh/domains/evolve-a-solution.md). Score extraction regressions remain ordinary UT through `scripts/evolve-scorecard.test.mjs`.

## Optional supplementary LLM audit

Set `E2E_PUCT_LLM_EVALUATION=1` to additionally review the delivered code and
retained search evidence. Configure `PUCT_JUDGE_MODEL`, `PUCT_JUDGE_BASE_URL` and
`PUCT_JUDGE_API_KEY` (fallbacks: `RACE_MODEL`, `OPENAI_BASE_URL`, `OPENAI_API_KEY`).
`PUCT_JUDGE_PYTHON` optionally selects the Python interpreter.

This local, non-official audit writes `llm-scorecard.json` separately from the
native held-out performance score. It weights correctness 40%, constraints 20%,
evidence 25% and reusability 15%, rating each dimension 0–4. It does not execute
code, replace measured algorithm performance or change delivery success.

Each request allows 65,536 output tokens and 900 seconds. Transient errors,
truncation and invalid scores receive at most three retries with identical
inputs. The first valid score is accepted; no best-score selection occurs.
Permanent HTTP errors (including insufficient balance) stop immediately.
`E2E_PUCT_EVAL_TIMEOUT_MS` defaults to 3,900,000 (65 minutes), separate from the
Agent run budget. Enable this audit only with a model supporting this output
budget; it adds model calls. `llm-scorecard.attempts/` retains requests without
credentials, returned responses and attempt status/usage/timing. A rerun must
use a new output path to preserve prior evidence.
