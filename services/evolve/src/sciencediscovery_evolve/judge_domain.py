# Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
# http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""Scoring by a model against a rubric — the mode that needs no dataset.

This is what makes `/evolve-design` work on things that are not programs over tables:
a prompt, an abstract, a protocol, a plan. There is nothing to execute and
nothing to measure, so a judge model reads the candidate against a frozen rubric
and gives it a number.

It is also the only **non-deterministic** mode, and five things follow from
that. None of them is optional, and each is here because leaving it out fails
quietly:

1. **Blind.** The judge is shown the rubric and the candidate, and nothing else
   — no index, no iteration, no parent's score. Tell a judge that this is
   "version 7, the previous scored 0.8" and "newer is better" becomes a
   self-fulfilling ranking.
2. **Median of several gradings, not one.** A single sample of a noisy scorer is
   a coin flip that the tree will treat as a measurement.
3. **Spread over the threshold is *undecidable*, not zero.** Zero says "this
   candidate is bad"; the truth is "this scorer could not tell". Recording the
   first turns noise into a ranking signal and poisons the denominator.
4. **The rubric is frozen and out of reach.** The candidate is never executed
   here, so it cannot rewrite the thing grading it — but the rubric also has to
   be in the goal's frozen set, or a later mutation of the *goal* could.
5. **A lower solved threshold.** A graded scorer rarely reaches 0.999, and at
   that default every rollout asks for a proposal and the run reports
   `below-threshold` — which reads as the reflector failing when in fact nothing
   was ever counted as solved.

A shard here is one independent grading. For a dataset a shard is a group of
rows; for a judge there is one artifact and the independence has to come from
repetition, so the split's shard counts are how many times each role grades.
"""

from __future__ import annotations

import re
import statistics
from concurrent.futures import ThreadPoolExecutor
from threading import BoundedSemaphore
from typing import Any, Callable, Dict, Mapping, MutableMapping, Optional, Sequence, Tuple

from .cancellation import cancelled_text, mark_cancelled, stop_reason_of
from .logging_config import get_logger
from .outcome import GRADINGS_KEY, SCORE_KEY, SPREAD_KEY, UNDECIDABLE_KEY, VIOLATED_KEY, build_outcome
from .prompt import mutation_prompt
from .scorecard import evaluate_constraints, score_candidate
from .vendor.puct.domain import Domain
from .vendor.puct.program import Program
from .vendor.puct.tree import finite as _finite

log = get_logger("judge")

#: Below this many gradings a spread is not a measurement of anything. The
#: design's own floor, and the same argument as four gate shards.
MIN_GRADINGS = 3

# Shared by all candidate evaluations within a domain, including worker calls.
GRADING_CONCURRENCY = 4


class JudgeUnavailable(RuntimeError):
    """No judge model was configured for a scorecard that needs one."""


def judge_domain(
    *,
    scorecard: Mapping[str, Any],
    rubric: str,
    grade: Callable[[str, int], Optional[float]],
    statement: str = "",
    baseline_text: str = "",
    baseline: Optional[MutableMapping[str, float]] = None,
    should_stop: Optional[Callable[[], bool]] = None,
    concurrency: int = 1,
) -> Domain:
    """Build a domain that scores text by asking a model.

    ``grade`` is ``(candidate, seed) -> raw score or None``; the seed is what
    makes repeated gradings independent rather than the same call three times.
    ``None`` means the judge did not answer, which is different from a low
    score and is carried through as such. ``concurrency`` bounds all in-flight
    gradings across candidate evaluations sharing this domain; when
    ``concurrency > 1``, ``grade`` is called from a shared thread pool and must
    be thread-safe. Replies keep seed order regardless of completion order.

    Legacy scorecards use the range; new cards can opt into population standard
    deviation with ``dispersion: "stddev"``. Both operate on normalized scores,
    but their thresholds have different meanings; an explicit ``0`` means zero
    tolerance, while an omitted or ``null`` ``varianceThreshold`` defaults to
    ``0.15``.
    """
    reference: MutableMapping[str, float] = {} if baseline is None else baseline
    criteria = list(scorecard.get("criteria") or [])
    if not criteria:
        raise JudgeUnavailable("this scorecard has no criteria")
    criterion = criteria[0]
    measure = criterion.get("measure") or {}
    scale = measure.get("scale") or {"max": 10, "min": 0}
    raw_threshold = measure.get("varianceThreshold")
    variance_threshold = 0.15 if raw_threshold is None else float(raw_threshold)
    dispersion = measure.get("dispersion", "range")
    if dispersion not in ("range", "stddev"):
        raise JudgeUnavailable(f"unsupported judge dispersion: {dispersion}")
    permits = BoundedSemaphore(max(1, concurrency))
    samples = max(1, int(measure.get("samplesPerCandidate") or 1))

    def evaluate(text: str, shards: Sequence[int]) -> Tuple[bool, Dict[str, Any], str]:
        if not text.strip():
            return False, {SCORE_KEY: float("-inf")}, "the candidate is empty"

        seeds = [shard * 1000 + repeat for shard in shards for repeat in range(samples)]

        def ask(seed: int) -> Optional[float]:
            # A domain is shared across search workers: bound the total, not
            # just each candidate's fan-out. Check cancellation after waiting.
            with permits:
                if should_stop is not None and should_stop():
                    return None
                return grade(text, seed)

        if concurrency > 1 and len(seeds) > 1:
            with ThreadPoolExecutor(max_workers=min(concurrency, len(seeds))) as pool:
                replies = list(pool.map(ask, seeds))
        else:
            replies = [ask(seed) for seed in seeds]
        gradings = [_normalise(value, scale) for value in replies if value is not None]

        # A stored single-shard card with `samplesPerCandidate: 1` intentionally
        # accepts one grading (where dispersion is 0.0 and cannot fail spread);
        # production proposals enforce at least four judged gate shards.
        if len(gradings) < max(1, min(MIN_GRADINGS, len(shards) * samples)):
            if should_stop is not None and should_stop():
                # A stop interrupted the grading. Nothing about the candidate was
                # established, so this is not a candidate that failed (#1468).
                reason = stop_reason_of(should_stop)
                return (False, mark_cancelled({SCORE_KEY: float("-inf")}, reason),
                        cancelled_text(reason))
            return False, {SCORE_KEY: float("-inf")}, (
                f"the judge returned only {len(gradings)} usable grades, which is not enough to decide"
            )

        median = statistics.median(gradings)
        spread = (max(gradings) - min(gradings)) if len(gradings) > 1 else 0.0
        deviation = statistics.pstdev(gradings)
        uncertainty = deviation if dispersion == "stddev" else spread
        raw = {criterion["id"]: median}
        scored = score_candidate(scorecard, raw, reference or raw)
        metrics = build_outcome(
            raw=raw,
            scored=scored,
            extra={GRADINGS_KEY: len(gradings), SPREAD_KEY: spread,
                   "gradingValues": gradings, "gradingStddev": deviation,
                   "gradingDispersion": dispersion},
        )

        if uncertainty > variance_threshold:
            # Undecidable, not bad. Recording it as a low score would turn the
            # judge's noise into a ranking signal.
            metrics[SCORE_KEY] = float("-inf")
            metrics[UNDECIDABLE_KEY] = True
            return False, metrics, (
                f"the {dispersion} across {len(gradings)} gradings, {uncertainty:.3f}, is over the "
                f"{variance_threshold:.3f} threshold, so this candidate is undecidable "
                f"(which is not the same as graded badly); normalized grades: {gradings}"
            )

        violations = evaluate_constraints(scorecard, raw, reference or raw)
        if violations:
            metrics[SCORE_KEY] = float("-inf")
            metrics[VIOLATED_KEY] = violations[0].constraint_id
            return False, metrics, violations[0].detail
        return True, metrics, ""

    def reward(metrics: Mapping[str, Any]) -> float:
        value = metrics.get(SCORE_KEY)
        if not isinstance(value, (int, float)):
            return 0.0
        return max(0.0, min(1.0, float(value)))

    def prompt(program: Program) -> str:
        return mutation_prompt(
            statement=statement,
            scorecard=scorecard,
            parent_code=program.code,
            parent_score=_finite(program.metrics.get(SCORE_KEY)),
            best_score=None,
            recent=(),
            rubric=rubric,
        )

    return Domain(
        name=str(scorecard.get("hash") or "judge"),
        entrypoint="",
        metric_key=str(criterion["id"]),
        metric_better="higher",
        initial_program=baseline_text,
        initial_summary="first draft",
        evaluate=evaluate,
        reward=reward,
        prompt=prompt,
        task_prompt=lambda shard: f"grading pass {shard}",
        test_shards=(),
        data_summary={"mode": "llm_judge"},
    )


def grader(
    complete: Callable[..., str],
    rubric: str,
    scale: Mapping[str, Any],
    source: str = "",
) -> Callable[[str, int], Optional[float]]:
    """Turn a completion callable into `(candidate, seed) -> score`.

    The prompt carries the rubric, the candidate, and — when there is one — the
    source material the candidate is supposed to be faithful to. **Nothing
    else**: no index, no iteration, no history. That is requirement 4, and it is
    enforced here rather than trusted to the caller, because the caller is the
    only place that knows the identity and so is the only place that could leak
    it.

    The source is what makes an anti-fabrication rubric possible. Measured on
    the first real judged run: asked for "checkable specifics" with nothing to
    check against, the search produced an abstract of invented benchmarks and
    percentages and scored full marks on every grading.
    """
    low = float(scale.get("min", 0))
    high = float(scale.get("max", 10))

    def grade(candidate: str, seed: int) -> Optional[float]:
        reply = complete(_JUDGE_PROMPT.format(
            candidate=candidate, high=high, low=low, rubric=rubric, seed=seed,
            source=(_SOURCE_BLOCK.format(source=source.strip()) if source.strip() else ""),
        ))
        return _first_number(reply, low, high)

    return grade


_SOURCE_BLOCK = """## Source material (what the grade must be faithful to)

{source}

"""

_JUDGE_PROMPT = """Grade the piece of writing below against the rubric.

## Rubric

{rubric}

{source}## What to grade

{candidate}

## Output

Output a single number between {low} and {high} and nothing else.
(Grading pass {seed}; it has nothing to do with the content, do not mention it.)"""

_NUMBER = re.compile(r"-?\d+(?:\.\d+)?")


def _first_number(reply: str, low: float, high: float) -> Optional[float]:
    match = _NUMBER.search(reply or "")
    if not match:
        # No answer is not a zero: a judge that failed to reply says nothing
        # about the candidate, and scoring it would say something.
        log.warning("judge returned no number: %r", (reply or "")[:120])
        return None
    value = float(match.group(0))
    return min(high, max(low, value))


def _normalise(value: float, scale: Mapping[str, Any]) -> float:
    low = float(scale.get("min", 0))
    high = float(scale.get("max", 10))
    if high <= low:
        return 0.0
    return (value - low) / (high - low)
