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

"""Scoring by a model, which is the only non-deterministic mode there is.

Every test here is one of the five things that follow from that, and each one
fails quietly if it is left out: a single sample read as a measurement, noise
recorded as a bad candidate, or a judge told which version it is looking at.
"""

from __future__ import annotations

import copy
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Dict, List, Optional

import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))

from sciencediscovery_evolve.cancellation import BUDGET, CAUSE_TEXT, StopGate
from sciencediscovery_evolve.judge_domain import grader, judge_domain
from sciencediscovery_evolve.text_candidate import extract_text

RUBRIC = "Is the conclusion up front; is the argument supported; is there padding. 0-3 each, 9 total."

CARD: Dict[str, Any] = {
    "aggregate": "weighted_sum",
    "constraints": [],
    "criteria": [{
        "direction": "maximize", "id": "quality", "name": "quality",
        "measure": {
            "blind": True, "judgeModelId": "judge-1", "kind": "llm_judge",
            "rubricCas": "sha256:r", "samplesPerCandidate": 1,
            "scale": {"max": 9, "min": 0},
            "split": {"gateShards": 4, "rolloutShards": 4, "seed": 0,
                      "shardRows": 1, "testShards": 0, "trainRows": None},
            "varianceThreshold": 0.2,
        },
        "normalize": {"kind": "identity"}, "weight": 1.0,
    }],
    "hash": "sha256:judge", "schemaVersion": 1, "solvedThreshold": 0.85,
}


def domain(scores: List[Optional[float]], card: Optional[Dict[str, Any]] = None):
    """A judge that returns these numbers in order, cycling."""
    calls: List[str] = []

    def grade(candidate: str, seed: int) -> Optional[float]:
        calls.append(candidate)
        return scores[min(len(calls) - 1, len(scores) - 1)]

    built = judge_domain(
        scorecard=card or CARD, rubric=RUBRIC, grade=grade,
        statement="Make this piece better", baseline_text="first draft",
    )
    return built, calls


def test_the_median_decides_not_a_single_sample() -> None:
    # One sample of a noisy scorer is a coin flip that the tree would treat as a
    # measurement.
    built, calls = domain([5.4, 4.5, 4.5, 4.5])
    valid, metrics, error = built.evaluate("candidate", (0, 1, 2, 3))

    assert valid, error
    assert len(calls) == 4
    assert metrics["gradings"] == 4
    # Median of 0.6, 0.5, 0.5, 0.5 → 0.5. Believing the first call would have
    # recorded 0.6, and the tree would have ranked on a coin flip.
    assert metrics["quality"] == pytest.approx(0.5)


def test_a_spread_too_wide_is_undecidable_rather_than_bad() -> None:
    # Recording it as a low score would turn the judge's noise into a ranking
    # signal and poison the denominator for every later iteration.
    built, _ = domain([0.0, 9.0, 0.0, 9.0])
    valid, metrics, error = built.evaluate("candidate", (0, 1, 2, 3))

    assert not valid
    assert metrics["undecidable"] is True
    assert metrics["score"] == float("-inf")
    # And it says which it is: "could not tell" is not "is bad".
    assert "undecidable" in error
    assert "not the same as graded badly" in error


def test_a_judge_that_does_not_answer_is_not_a_zero() -> None:
    # A judge that failed to reply says nothing about the candidate; scoring it
    # would say something.
    built, _ = domain([None, None, None, None])
    valid, metrics, error = built.evaluate("candidate", (0, 1, 2, 3))

    assert not valid
    assert "usable grades" in error
    assert metrics["score"] == float("-inf")


def test_an_empty_candidate_is_a_failure_before_any_call_is_paid_for() -> None:
    built, calls = domain([5.0])
    valid, _metrics, error = built.evaluate("   ", (0, 1, 2, 3))

    assert not valid
    assert "candidate is empty" in error
    assert calls == [], "an empty candidate is not worth four model calls"


def test_the_judge_is_shown_the_rubric_and_the_candidate_and_nothing_else() -> None:
    # Tell a judge this is version 7 and the previous scored 0.8, and "newer is
    # better" becomes a self-fulfilling ranking.
    seen: List[str] = []

    def complete(prompt: str) -> str:
        seen.append(prompt)
        return "7"

    grade = grader(complete, RUBRIC, {"max": 9, "min": 0})
    assert grade("candidate body", seed=3) == pytest.approx(7.0)

    prompt = seen[0]
    assert RUBRIC in prompt
    assert "candidate body" in prompt
    for leak in ("iteration", "parent", "previous round", "version", "0.8"):
        assert leak not in prompt, leak


def test_two_identical_candidates_can_be_graded_to_the_same_number() -> None:
    # The seed comes from the shard and the repetition, not from the text: a
    # seed derived from the candidate would make identical candidates
    # ungradable to the same score, and the tree would rank noise.
    seeds: List[int] = []

    def grade(candidate: str, seed: int) -> Optional[float]:
        seeds.append(seed)
        return 6.0

    built = judge_domain(scorecard=CARD, rubric=RUBRIC, grade=grade, baseline_text="")
    built.evaluate("the same text", (0, 1))
    first = list(seeds)
    seeds.clear()
    built.evaluate("the same text", (0, 1))

    assert seeds == first


def test_the_scale_is_normalised_into_zero_to_one() -> None:
    built, _ = domain([9.0, 9.0, 9.0, 9.0])
    _valid, metrics, _error = built.evaluate("candidate", (0, 1, 2, 3))
    # Full marks on a 0-9 rubric is 1.0, not 9.
    assert metrics["quality"] == pytest.approx(1.0)

    built, _ = domain([0.0, 0.0, 0.0, 0.0])
    _valid, metrics, _error = built.evaluate("candidate", (0, 1, 2, 3))
    assert metrics["quality"] == pytest.approx(0.0)


def test_a_reply_that_is_not_a_number_is_no_answer_rather_than_zero() -> None:
    grade = grader(lambda prompt: "this one reads well", RUBRIC, {"max": 9, "min": 0})
    assert grade("candidate", seed=0) is None


def test_a_judge_answering_outside_the_scale_is_clamped_not_believed() -> None:
    high = grader(lambda prompt: "42", RUBRIC, {"max": 9, "min": 0})
    assert high("candidate", seed=0) == pytest.approx(9.0)
    low = grader(lambda prompt: "-5", RUBRIC, {"max": 9, "min": 0})
    assert low("candidate", seed=0) == pytest.approx(0.0)


def test_the_mutation_prompt_carries_the_rubric_rather_than_the_program_contract() -> None:
    from sciencediscovery_evolve.vendor.puct.program import Program

    built, _ = domain([5.0])
    prompt = built.prompt(Program("p", 1, None, "current body", "the previous change", {}, True))

    assert RUBRIC in prompt
    assert "current body" in prompt
    # None of the program contract applies to a paragraph.
    assert "train_and_predict" not in prompt
    assert "import" not in prompt


# --- reading the rewritten text back -------------------------------------------


def test_a_fenced_rewrite_keeps_its_summary_line() -> None:
    candidate, summary = extract_text("Moved the conclusion up front.\n\n```\nthe new body\nsecond paragraph\n```")
    assert candidate == "the new body\nsecond paragraph"
    assert summary == "Moved the conclusion up front."


def test_an_unfenced_reply_is_the_candidate_rather_than_being_discarded() -> None:
    # Losing a perfectly good rewrite over formatting is the worse failure.
    candidate, summary = extract_text("Just this paragraph, no fence.")
    assert candidate == "Just this paragraph, no fence."
    assert summary == ""


def test_the_longest_block_wins_so_an_explanation_is_not_adopted() -> None:
    reply = ("Changed the opening.\n\n```\na short note\n```\n\n"
             "```\nthis is the complete new body, much longer, and the one to adopt.\n```")
    candidate, _summary = extract_text(reply)
    assert "complete new body" in candidate


def test_a_stop_during_grading_is_unevaluated_not_a_bad_candidate() -> None:
    # A judge interrupted by a stop has no gradings to take a median of. Saying
    # "not enough usable grades" files it as a candidate that scored badly;
    # #1468 asks for it to be recorded as never evaluated, with the cause.
    gate = StopGate()
    gate.stop("", BUDGET)

    def grade(_candidate: str, _seed: int) -> Optional[float]:
        return None

    built = judge_domain(
        scorecard=CARD, rubric=RUBRIC, grade=grade,
        statement="Make this piece better", baseline_text="first draft",
        should_stop=gate,
    )
    valid, metrics, error = built.evaluate("candidate", (0, 1, 2, 3))

    assert not valid
    assert metrics["cancelled"] is True
    assert metrics["cancelReason"] == CAUSE_TEXT[BUDGET]
    assert error.startswith("not evaluated: cancelled by")


def test_stddev_tolerates_one_outlier_but_range_cards_keep_their_meaning() -> None:
    # Synthetic grades matching research-55's reported range, not its distribution.
    scores = [2.0] + [8.237] * 19
    legacy, _ = domain(scores)
    valid, metrics, _ = legacy.evaluate("candidate", tuple(range(20)))
    assert not valid
    assert metrics["spread"] == pytest.approx(0.693)

    card = copy.deepcopy(CARD)
    card["criteria"][0]["measure"]["dispersion"] = "stddev"
    modern, _ = domain(scores, card)
    valid, metrics, error = modern.evaluate("candidate", tuple(range(20)))
    assert valid, error
    assert metrics["quality"] == pytest.approx(8.237 / 9)
    assert metrics["gradingStddev"] < 0.2
    assert metrics["gradingValues"] == pytest.approx([value / 9 for value in scores])
    assert metrics["gradingDispersion"] == "stddev"


def test_stddev_still_refuses_broad_disagreement() -> None:
    card = copy.deepcopy(CARD)
    card["criteria"][0]["measure"]["dispersion"] = "stddev"
    built, _ = domain([0, 9] * 10, card)
    valid, metrics, error = built.evaluate("candidate", tuple(range(20)))
    assert not valid
    assert metrics["undecidable"]
    assert metrics["gradingStddev"] == pytest.approx(0.5)
    assert "stddev" in error
    assert "normalized grades" in error


def test_zero_threshold_is_respected_and_empty_shards_do_not_crash() -> None:
    card = copy.deepcopy(CARD)
    card["criteria"][0]["measure"]["varianceThreshold"] = 0
    built, _ = domain([4.5, 4.6, 4.5, 4.5], card)
    assert not built.evaluate("candidate", (0, 1, 2, 3))[0]
    assert not built.evaluate("candidate", ())[0]

    null_card = copy.deepcopy(CARD)
    null_card["criteria"][0]["measure"]["varianceThreshold"] = None
    null_built, _ = domain([4.5, 5.4, 4.5, 4.5], null_card)
    assert null_built.evaluate("candidate", (0, 1, 2, 3))[0]
    too_wide, _ = domain([4.5, 6.5, 4.5, 4.5], null_card)
    assert not too_wide.evaluate("candidate", (0, 1, 2, 3))[0]


def test_concurrent_candidates_share_a_grading_limit_and_keep_seed_order() -> None:
    lock = threading.Lock()
    active = 0
    peak = 0

    def grade(_text: str, seed: int) -> float:
        nonlocal active, peak
        with lock:
            active += 1
            peak = max(peak, active)
        time.sleep(0.02)
        with lock:
            active -= 1
        return 4.5 + seed / 10000

    built = judge_domain(scorecard=CARD, rubric=RUBRIC, grade=grade, concurrency=4)
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda text: built.evaluate(text, (0, 1, 2, 3)), ["a", "b"]))
    assert 1 < peak <= 4
    assert results[0] == results[1]
    assert results[0][1]["gradingValues"] == pytest.approx([4.5 / 9, 4.6 / 9, 4.7 / 9, 4.8 / 9])


def test_cancelled_concurrent_grading_makes_no_more_model_calls() -> None:
    gate = StopGate()
    calls = []

    def grade(_text: str, seed: int) -> Optional[float]:
        calls.append(seed)
        gate.stop("", BUDGET)
        return None

    built = judge_domain(scorecard=CARD, rubric=RUBRIC, grade=grade,
                         should_stop=gate, concurrency=4)
    valid, metrics, _ = built.evaluate("candidate", tuple(range(20)))
    assert not valid
    assert metrics["cancelled"]
    assert len(calls) == 1
