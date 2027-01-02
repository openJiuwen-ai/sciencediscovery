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

"""The PUCT search, with the model and the measurement substituted.

Everything between them is the shipping path and is not mocked: `PuctTree`,
`PuctStrategy`, `PuctTreeAggregator`, a real `Ledger` (a real git repo), and
`evolve` / `async_evolve` themselves. What these tests are for is the contract
the rest of the system reads — which events come out, in what order, carrying
what — and that it survives being driven by the framework rather than by a loop
of ours.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))

from sciencediscovery_evolve.cancellation import StopGate
from sciencediscovery_evolve.completion import CompletionUsage, completion_for
from sciencediscovery_evolve.engine import RunSpec
from sciencediscovery_evolve import puct_engine
from sciencediscovery_evolve.puct_engine import _prior_exponent
from sciencediscovery_evolve.puct_engine import PuctEngine
from sciencediscovery_evolve.vendor.puct.domain import Domain
from sciencediscovery_evolve.vendor.puct.program import Program
from sciencediscovery_evolve.vendor.puct.sandbox import SandboxCapability

BASELINE = '''"""Baseline."""


def train_and_predict(train_path, test_path):
    return [0.0]
'''

CANDIDATE = '''```python
"""Switched to gradient boosting."""


def train_and_predict(train_path, test_path):
    return [1.0]
```'''

SCORECARD: Dict[str, Any] = {
    "aggregate": "weighted_sum",
    "constraints": [],
    "criteria": [{
        "direction": "maximize", "id": "acc", "name": "accuracy",
        "measure": {
            "datasetCas": ["sha256:d"], "kind": "dataset_metric",
            "metric": {"direction": "maximize", "name": "accuracy"},
            "split": {"gateShards": 4, "rolloutShards": 4, "seed": 0,
                      "shardRows": 4, "testShards": 2, "trainRows": None},
            "target": "y",
        },
        "normalize": {"kind": "identity"}, "weight": 1.0,
    }],
    "hash": "sha256:card", "schemaVersion": 1, "solvedThreshold": 0.999,
}


def spec(**overrides: Any) -> RunSpec:
    base: Dict[str, Any] = {
        "algorithm": "puct", "expansions": 2, "scorecard": SCORECARD,
        "scorecard_hash": "sha256:card", "search_id": "run-1",
        "statement": "Push the accuracy up", "dataset_dir": "/staged",
        "baseline_code": BASELINE, "workers": 1,
        "llm_url": "http://127.0.0.1:4310/x", "llm_token": "run-token",
        "sandbox": SandboxCapability(backend="seatbelt"),
        "options": {"mode": "serial"},
    }
    base.update(overrides)
    return RunSpec(**base)


def test_default_completion_inherits_low_effort_and_judge_remains_independent(monkeypatch):
    captured = {}
    monkeypatch.setattr(puct_engine, "completion_for", lambda *_args, **kwargs: captured.update(kwargs))
    frozen = spec(thinking="disabled", thinking_effort="", judge_url="http://judge", judge_token="judge")
    puct_engine._default_completion(frozen, None, lambda: False)
    assert captured["thinking"] == "disabled" and captured["thinking_effort"] is None
    judge = puct_engine._judge_spec(frozen)
    assert judge.llm_token == "judge"
    assert judge.thinking == "enabled" and judge.thinking_effort == "low"
    assert frozen.thinking == "disabled" and frozen.thinking_effort == ""


class Harness:
    """A fake model and a fake measurement; everything between them is real."""

    def __init__(
        self,
        replies: Optional[List[str]] = None,
        scores: Optional[List[float]] = None,
        *,
        capped: bool = False,
        completion_tokens: int = 300,
        violate_from: Optional[int] = None,
        test_shards: Tuple[int, ...] = (8, 9),
        cancel_at: Optional[int] = None,
        cancel_cause: str = "budget",
        cancel_reason: str = "token budget reached (600000)",
        cancel_during_evaluation: bool = False,
        cancel_during_baseline: bool = False,
        fail_baseline: str = "",
        cancel_on_test_shards: bool = False,
        fail_then_stop_at: Optional[int] = None,
        test_shard_failure: str = "",
        raise_on_test_shards_at: Optional[int] = None,
        omit_usage: bool = False,
    ) -> None:
        self.replies = replies if replies is not None else [CANDIDATE] * 12
        self.scores = scores or [0.4, 0.6, 0.7, 0.8, 0.9]
        self.capped = capped
        self.completion_tokens = completion_tokens
        self.violate_from = violate_from
        self.test_shards = test_shards
        #: Which completion call (0-based) is abandoned by a stop, and what
        #: stopped it. The fake reports it through `on_cancelled`, exactly as
        #: the real client does, so the classification below the engine is the
        #: shipping one rather than a re-implementation.
        self.cancel_at = cancel_at
        self.cancel_cause = cancel_cause
        self.cancel_reason = cancel_reason
        #: Trip the gate from inside a candidate evaluation instead of a model
        #: call — the other place a stop cuts work short.
        self.cancel_during_evaluation = cancel_during_evaluation
        #: Trip the gate from inside the initial baseline evaluation instead of
        #: a model call or an expansion.
        self.cancel_during_baseline = cancel_during_baseline
        #: Make the initial baseline evaluation fail genuinely, without a
        #: cancellation marker, to guard the non-cancelled seed path.
        self.fail_baseline = fail_baseline
        #: Trip the gate from inside the *held-out* evaluation — the window
        #: between `finish()`'s own stop check and the final measurement.
        self.cancel_on_test_shards = cancel_on_test_shards
        #: Which call reports a genuine provider failure first and only then
        #: sees the run stopped: the two must not be confused.
        self.fail_then_stop_at = fail_then_stop_at
        #: A genuine held-out failure: trips the gate and then reports an
        #: ordinary invalid result *with no cancellation marker*, which is what
        #: a real domain does for a broken candidate.
        self.test_shard_failure = test_shard_failure
        #: Raise from the n-th held-out evaluation (1-based) instead of scoring,
        #: for the run-fault and "retry blew up" paths.
        self.raise_on_test_shards_at = raise_on_test_shards_at
        self._test_calls = 0
        self.gate: Optional[StopGate] = None
        self.prompts: List[str] = []
        self.events: List[Dict[str, Any]] = []
        self.evaluated: List[Tuple[str, Tuple[int, ...]]] = []
        self._reply = 0
        self._score = 0
        self._evaluation_cancelled = False
        self._test_cancel = False
        #: Set to make the injected model report that the call never returned,
        #: as opposed to returning an empty string.
        self.call_failure = ""
        #: What the shipping client does when the provider answers with an
        #: error body (HTTP 422) or omits `usage`: the call returns, and no
        #: usage object is ever produced.
        self.omit_usage = omit_usage
        #: Whether this domain scores an empty candidate as an ordinary zero,
        #: the way three of the four real ones do.
        self.scores_empty_as_zero = False

    def stop(self, reason: str = "", cause: str = "") -> None:
        """Trip this run's gate, as the control plane's stop request does."""
        assert self.gate is not None, "the harness is built in run()"
        self.gate.stop(reason=reason or self.cancel_reason, cause=cause or self.cancel_cause)

    # -- injected model --------------------------------------------------------
    def completion_factory(self, run_spec: RunSpec, on_usage: Any, should_stop: Any):
        def complete(
            prompt: str,
            sink: Optional[Callable[[CompletionUsage], None]] = None,
            on_failure: Any = None,
            on_cancelled: Any = None,
        ) -> str:
            self.prompts.append(prompt)
            if self.cancel_at is not None and self._reply == self.cancel_at:
                self._reply += 1
                self.stop()
                if on_cancelled is not None:
                    on_cancelled(self.gate.reason)
                return ""
            if self.fail_then_stop_at is not None and self._reply == self.fail_then_stop_at:
                self._reply += 1
                if on_failure is not None:
                    on_failure("HTTP 500: upstream refused")
                self.stop()
                return ""
            if self.gate is not None and self.gate():
                # What the shipping client does when the run is already stopping:
                # no request is paid for, and the abandonment is reported through
                # its own sink instead of looking like an empty reply.
                self._reply += 1
                if on_cancelled is not None:
                    on_cancelled(self.gate.reason)
                return ""
            reply = self.replies[min(self._reply, len(self.replies) - 1)]
            self._reply += 1
            if sink is not None and not self.omit_usage:
                sink(CompletionUsage(total=1_000, completion=self.completion_tokens,
                                     capped=self.capped))
            if self.call_failure and on_failure is not None:
                on_failure(self.call_failure)
            return reply
        return complete

    # -- injected measurement --------------------------------------------------
    def domain_factory(self, **_kwargs: Any) -> Domain:
        def evaluate(code: str, shards: Sequence[int]) -> Tuple[bool, Dict[str, Any], str]:
            self.evaluated.append((code, tuple(shards)))
            gate = self.gate
            on_test_shards = tuple(shards) == tuple(self.test_shards) and bool(code.strip())
            if on_test_shards:
                self._test_calls += 1
            if (self.raise_on_test_shards_at is not None
                    and self._test_calls == self.raise_on_test_shards_at):
                raise RuntimeError("the evaluator could not report a result")
            is_baseline = "0.0" in code and "1.0" not in code
            if self.fail_baseline and is_baseline:
                return False, {"score": float("-inf")}, self.fail_baseline
            if (self.cancel_during_baseline and not self._evaluation_cancelled
                    and is_baseline):
                self._evaluation_cancelled = True
                self.stop()
                reason = self.gate.reason if self.gate is not None else "a stop request"
                return False, {"score": float("-inf"), "cancelled": True,
                               "cancelReason": reason}, reason
            if (self.cancel_on_test_shards and not self._test_cancel and on_test_shards):
                self._test_cancel = True
                self.stop()
                gate = self.gate
            if (self.test_shard_failure and not self._test_cancel and on_test_shards):
                self._test_cancel = True
                self.stop()
                # A real measurement that came back invalid, with nothing to
                # suggest it was a stop: no `cancelled` key, non-empty error.
                return False, {"score": float("-inf")}, self.test_shard_failure
            if gate is not None and gate.is_set() and gate():
                # What `run_killable` gives every real domain: a stopped
                # evaluation is cancelled, unless the reporter lifted the stop
                # for the one bounded finalization a budget stop allows.
                return False, {"score": float("-inf"), "cancelled": True,
                               "cancelReason": gate.reason}, gate.reason
            if (self.cancel_during_evaluation and not self._evaluation_cancelled
                    and code.strip() and not ("0.0" in code and "1.0" not in code)):
                self._evaluation_cancelled = True
                self.stop()
                reason = gate.reason if gate is not None else "a stop request"
                return False, {"score": float("-inf"), "cancelled": True,
                               "cancelReason": reason}, reason
            if not code.strip():
                if self.scores_empty_as_zero:
                    # What the judged, gated and scripted domains all do: an
                    # empty candidate is a blank page to mark, an emptied
                    # entrypoint to test, a module with nothing in it to import.
                    # Each of them comes back a perfectly ordinary zero.
                    return True, {"acc": 0.0, "score": 0.0, "seconds": 0.1}, ""
                # And what the measured domain does, only because its AST gate
                # happens to refuse an empty source.
                return False, {"score": float("-inf")}, "gate: empty source"
            if "0.0" in code and "1.0" not in code:      # the baseline
                return True, {"acc": 0.3, "score": 0.3, "seconds": 1.0}, ""
            index = self._score
            self._score += 1
            value = self.scores[min(index, len(self.scores) - 1)]
            if value < 0:
                return False, {"score": float("-inf")}, "the candidate failed to run: ZeroDivisionError"
            if self.violate_from is not None and index >= self.violate_from:
                return False, {"acc": value, "score": float("-inf"), "violated": "too-slow"}, \
                    "training time 412s is over the 300s veto limit"
            return True, {"acc": value, "score": value, "seconds": 1.0}, ""

        return Domain(
            name="test", entrypoint="train_and_predict", metric_key="acc",
            metric_better="higher", initial_program=BASELINE, initial_summary="the baseline program",
            evaluate=evaluate,
            reward=lambda metrics: max(0.0, min(1.0, float(metrics.get("score") or 0.0))),
            prompt=lambda program: f"improve this program: {program.change_summary}",
            task_prompt=lambda shard: f"shard {shard}",
            test_shards=self.test_shards,
        )

    def run(self, run_spec: Optional[RunSpec] = None,
            stop: Optional[StopGate] = None) -> List[Dict[str, Any]]:
        gate = stop if stop is not None else StopGate()
        self.gate = gate
        engine = PuctEngine(
            completion_factory=self.completion_factory,
            domain_factory=self.domain_factory,
            store_root=Path(self._store),
        )
        engine.run(run_spec or spec(), self.events.append, gate)
        return self.events

    _store = "/tmp"

    def of(self, kind: str) -> List[Dict[str, Any]]:
        return [event for event in self.events if event["type"] == kind]

    def types(self) -> List[str]:
        return [event["type"] for event in self.events]


@pytest.fixture(autouse=True)
def staged(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """The dataset and the candidate runtime are other files' contracts."""
    from sciencediscovery_evolve import puct_engine
    from sciencediscovery_evolve.measurement import CriterionPlan, Dataset, Shard

    shards = tuple(
        Shard(index=index, role=role, train=tmp_path / "t.csv",
              test=tmp_path / "x.csv", truth=(1.0,))
        for index, role in [(0, "rollout"), (1, "rollout"), (2, "rollout"), (3, "rollout"),
                            (4, "gate"), (5, "gate"), (6, "gate"), (7, "gate"),
                            (8, "test"), (9, "test")]
    )
    dataset = Dataset((CriterionPlan("acc", "accuracy", shards),))
    monkeypatch.setattr(puct_engine, "load_dataset", lambda root, card: dataset)
    monkeypatch.setattr(puct_engine, "missing_candidate_runtime", lambda: [])
    Harness._store = str(tmp_path / "candidates")


# --- The event sequence -------------------------------------------------------


def test_a_search_emits_the_sequence_the_rest_of_the_system_reads() -> None:
    harness = Harness()
    harness.run(spec(expansions=2))

    kinds = harness.types()
    assert kinds[0] == "search_started"
    assert "seeded" in kinds
    assert kinds[-1] == "search_finished"
    assert len(harness.of("expanded")) == 2
    # One selection per expansion: a search that emits two nodes for one
    # selection has a tree the graph cannot draw.
    assert len(harness.of("selected")) == len(harness.of("expanded"))
    assert harness.of("search_finished")[0]["status"] == "succeeded"


def test_the_held_out_shards_are_the_scorecard_s_gate_shards() -> None:
    # The engine splits its task list by *position*, so ordering rollout before
    # gate is what makes its held-out set exactly the gate shards rather than an
    # arbitrary fraction. Getting this wrong would score every node on shards
    # the search had already optimised against, silently.
    harness = Harness()
    harness.run(spec(expansions=1))

    scored = [shards for _, shards in harness.evaluated if len(shards) > 1]
    assert scored, "nodes are scored on a shard set, not one shard at a time"
    assert all(set(shards) == {4, 5, 6, 7} for shards in scored[:-1]), scored


def test_the_winner_is_measured_once_on_shards_that_took_no_part() -> None:
    harness = Harness(test_shards=(8, 9))
    harness.run(spec(expansions=1))

    assert harness.evaluated[-1][1] == (8, 9)
    # The only number in the run the search never optimised against.
    assert harness.of("search_finished")[0]["bestTestScore"] is not None


# --- What a node's fate means under PUCT --------------------------------------


def test_becoming_the_best_is_what_acceptance_means_here() -> None:
    # There is no per-candidate statistical gate in PUCT: every candidate becomes
    # a node, the tree's rank ordering is the selection pressure, and the ledger
    # publishes the best. So "accepted" is "this node became the best".
    harness = Harness(scores=[0.9, 0.5])
    harness.run(spec(expansions=2))

    merged = harness.of("merged")
    assert merged[0]["accepted"] is True
    assert merged[1]["accepted"] is False
    assert merged[1]["category"] == "below-threshold"


def test_a_failed_candidate_still_enters_the_tree() -> None:
    # Every measurement fails, so the worker's fix-it loop spends its redraws
    # and hands the last one forward anyway. That is the case this pins: a
    # candidate that could not be saved is a node, not a gap.
    harness = Harness(scores=[-1.0])
    harness.run(spec(expansions=2))

    expanded = harness.of("expanded")
    # Upstream scores a failure -inf and appends it anyway: dropping it would
    # change the rank denominator and the prior on every later iteration.
    assert expanded[0]["valid"] is False
    assert expanded[0]["score"] is None
    assert len(expanded) == 2
    assert harness.of("merged")[0]["category"] == "candidate-failed"
    # And the redraws it spent are on the record rather than silent.
    assert any("drawn again" in event["message"] for event in harness.of("log"))


def test_a_constraint_violation_is_a_refusal_that_names_the_constraint() -> None:
    # A veto is a wall, not a cost: the candidate scored well and is refused
    # anyway. Under PUCT that has to look like a failed node — `-inf` keeps it out
    # of `best()` the same way a crash does — but it stays distinguishable.
    harness = Harness(violate_from=0)
    harness.run(spec(expansions=1))

    merged = harness.of("merged")[0]
    assert merged["accepted"] is False
    assert merged["category"] == "constraint-violated"
    assert merged["rejectedBy"] == "too-slow"


def test_an_empty_reply_cut_off_by_the_thinking_budget_says_so() -> None:
    harness = Harness(replies=[""], capped=True, completion_tokens=16_001)
    harness.run(spec(expansions=1, max_tokens_per_call=16_000))

    error = harness.of("expanded")[0]["error"]
    assert "16001" in error and "hidden thinking" in error


def test_a_call_that_never_returned_is_not_reported_as_an_empty_reply() -> None:
    # Measured on a real endpoint: a thinking-enabled whole-program rewrite ran
    # 900 seconds without the provider sending a response header, the proxy's
    # ceiling cut it off, and the search recorded "the model returned an empty
    # reply" — which
    # sends the reader looking for output that was never produced. The two need
    # opposite fixes: one is the provider or the ceiling, one is the prompt.
    harness = Harness(replies=[""])
    harness.call_failure = "fetch failed"
    harness.run(spec(expansions=1))

    error = harness.of("expanded")[0]["error"]
    assert "returned nothing" in error and "fetch failed" in error


def test_a_thinking_cutoff_is_not_overwritten_by_the_generic_empty_reply() -> None:
    # The capped-thinking explanation is the more specific one and arrives
    # second; the generic note must not clobber it, and neither must it clobber
    # a call that failed outright.
    harness = Harness(replies=[""], capped=True, completion_tokens=16_001)
    harness.run(spec(expansions=1, max_tokens_per_call=16_000))

    assert "hidden thinking" in harness.of("expanded")[0]["error"]


def test_an_empty_reply_is_an_invalid_node_not_a_node_that_scored_zero() -> None:
    """A model call that returned nothing produced no program.

    Three of the four scoring modes would score that as an ordinary zero — the
    judge marks a blank page, the suite fails against an emptied entrypoint, the
    drafted evaluator imports a module with nothing in it — and a zero-scoring
    valid node is the search claiming it tried this direction and it was
    worthless. It tried nothing, and the tree would rank accordingly.
    """
    harness = Harness(replies=[""])
    # A domain that would happily score the blank page, like three of the four
    # real ones. The guard has to be above the domain, or each of them needs its
    # own copy of it and one will be forgotten.
    harness.scores_empty_as_zero = True
    harness.run(spec(expansions=1))

    expanded = harness.of("expanded")[0]
    assert expanded["valid"] is False
    assert expanded["score"] is None


def test_a_run_whose_scores_never_moved_says_so_out_loud() -> None:
    """Watched live: nine candidates, every score 0.6666667, "succeeded".

    The mutation prompt was describing a different contract than the evaluator
    was calling, so no edit ever touched the thing being measured — and nothing
    in the run said so. A flat score set is a scoring problem, and it has to be
    named before the status line frames the run as an achievement.
    """
    harness = Harness(replies=["```python\ndef train_and_predict(a, b):\n    return [0.5]\n```"] * 4,
                      scores=[0.3, 0.3, 0.3, 0.3])
    harness.run(spec(expansions=4))

    message = " ".join(event.get("message", "") for event in harness.of("log"))
    assert "candidates scored the same" in message


def test_a_run_whose_scores_did_move_is_not_nagged(): 
    harness = Harness(replies=["```python\ndef train_and_predict(a, b):\n    return [0.5]\n```"] * 4,
                      scores=[0.3, 0.5, 0.6, 0.7])
    harness.run(spec(expansions=4))

    message = " ".join(event.get("message", "") for event in harness.of("log"))
    assert "candidates scored the same" not in message


def test_a_search_in_which_nothing_ran_is_a_failure_not_a_success() -> None:
    harness = Harness(replies=[""])
    harness.run(spec(expansions=2))

    assert harness.of("search_finished")[0]["status"] == "failed"
    message = " ".join(event.get("message", "") for event in harness.of("log"))
    assert "produced a candidate that ran" in message


# --- Cancellation ---------------------------------------------------------------


def _logs(harness: Harness) -> str:
    return " ".join(event.get("message", "") for event in harness.of("log"))


def test_a_cancelled_completion_is_neither_an_empty_reply_nor_a_failed_candidate() -> None:
    """The reported run: at shutdown three nodes read "the model returned an
    empty reply" and were filed as `candidate-failed`.

    The calls were abandoned because the token budget ran out. Nothing about the
    model or the candidates was measured, and the record has to say which one it
    was — an empty reply sends the reader to the prompt or the token ceiling, a
    cancellation sends them to the budget.
    """
    harness = Harness(scores=[0.4, 0.6], cancel_at=1)
    harness.run(spec(expansions=2))

    abandoned = [event for event in harness.of("expanded") if not event["valid"]]
    assert abandoned, "the abandoned call still becomes a node, as upstream appends it"
    assert "not evaluated: cancelled by token budget reached (600000)" in abandoned[0]["error"]
    assert "empty reply" not in abandoned[0]["error"]

    merged = harness.of("merged")
    cancelled = [event for event in merged if event.get("category") == "cancelled"]
    assert cancelled, f"the abandoned node is filed as unevaluated, not failed: {merged}"
    assert all(event.get("category") != "candidate-failed" for event in merged)
    assert "not evaluated: cancelled by token budget reached (600000)" in cancelled[0]["reason"]


def test_a_candidate_cancelled_while_being_evaluated_is_unevaluated_not_failed() -> None:
    """Node 18 in the report: it generated code, its evaluation was cut short by
    the stop, and it was classified as `candidate-failed`.

    A program nobody measured has not failed anything, and the two categories
    are what the web and desktop verdicts read.
    """
    harness = Harness(cancel_during_evaluation=True)
    harness.run(spec(expansions=1, options={"mode": "serial"}))

    expanded = harness.of("expanded")
    assert expanded and expanded[0]["valid"] is False
    assert "not evaluated: cancelled by token budget reached (600000)" in expanded[0]["error"]
    merged = harness.of("merged")
    assert merged[0]["category"] == "cancelled"
    assert all(event["category"] != "candidate-failed" for event in merged)


@pytest.mark.parametrize("mode", ["serial", "async"])
def test_a_user_stop_during_baseline_evaluation_is_stopped_not_failed(mode: str) -> None:
    """A stop before the first `expanded` is a user stop, not a search failure.

    The domain marks the cancelled baseline evaluation; the aggregator used to
    ignore that marker and raise "the initial program failed to run", which the
    engine and API recorded as failed/search_failed (#3088).
    """
    harness = Harness(cancel_during_baseline=True, cancel_cause="user",
                      cancel_reason="user pressed stop")
    harness.run(spec(expansions=2, options={"mode": mode}))

    finished = harness.of("search_finished")
    assert len(finished) == 1
    assert finished[0]["status"] == "stopped"
    assert finished[0]["stopReason"] == "user pressed stop"
    assert finished[0]["bestNodeIndex"] is None
    assert harness.of("expanded") == []
    assert harness.of("seeded") == []
    logs = _logs(harness)
    assert "initial program failed to run" not in logs
    assert all(event.get("status") != "failed" for event in finished)


def test_a_genuine_baseline_failure_is_still_a_failed_search() -> None:
    harness = Harness(fail_baseline="SyntaxError: the initial program does not import")
    harness.run(spec(expansions=1, options={"mode": "serial"}))

    finished = harness.of("search_finished")[0]
    assert finished["status"] == "failed"
    assert "the initial program failed to run" in _logs(harness)
    assert "SyntaxError" in _logs(harness)


def test_a_token_budget_stop_still_scores_the_winner_on_the_held_out_shards() -> None:
    """The measured half of the report: the run ended with `bestTestScore: null`
    and "the best candidate failed on the test shards: the search was stopped".

    The candidate was already generated and paid for, and the held-out score is
    the only number the search never optimised against. A budget stop allows one
    bounded evaluation of it — with the stop lifted for that thread only, which
    is why the fake domain refuses to evaluate while the gate is armed.
    """
    harness = Harness(scores=[0.4, 0.6], cancel_at=1)
    harness.run(spec(expansions=2))

    finished = harness.of("search_finished")[0]
    assert finished["status"] == "stopped"
    assert finished["bestTestScore"] is not None, "the held-out score is not lost to the stop"
    assert harness.evaluated[-1][1] == (8, 9), "and it is the held-out shards that were scored"
    log = _logs(harness)
    assert "best candidate failed" not in log
    assert "not evaluated" not in log


def test_a_token_budget_stop_preserves_the_true_cause_instead_of_max_iters() -> None:
    """The terminal sidecar event said `stopReason: max_iters` while the control
    plane correctly recorded token exhaustion.

    The framework counts rollouts and has no way to know a budget gate ended the
    run; the stop request does, so that is what the record carries.
    """
    harness = Harness(scores=[0.4, 0.6], cancel_at=1)
    harness.run(spec(expansions=2))

    assert harness.of("search_finished")[0]["stopReason"] == "token budget reached (600000)"


def test_a_user_stop_is_obeyed_without_a_final_evaluation() -> None:
    """The opposite case: a person asked for the spending to stop, so no
    held-out evaluation is run — and the record still says plainly that the best
    candidate was never evaluated rather than that it failed."""
    harness = Harness(scores=[0.4], cancel_at=0, cancel_cause="user", cancel_reason="")
    harness.run(spec(expansions=1))

    finished = harness.of("search_finished")[0]
    assert finished["status"] == "stopped"
    assert "bestTestScore" not in finished
    assert (8, 9) not in [shards for _, shards in harness.evaluated], "a user stop is obeyed"
    assert finished["stopReason"] == "a user stop"
    log = _logs(harness)
    assert "not evaluated: cancelled by a user stop" in log
    assert "best candidate failed" not in log


def test_a_wall_clock_stop_is_obeyed_without_a_final_evaluation() -> None:
    harness = Harness(scores=[0.4], cancel_at=0,
                      cancel_cause="wall_clock", cancel_reason="")
    harness.run(spec(expansions=1))

    assert "bestTestScore" not in harness.of("search_finished")[0]
    assert (8, 9) not in [shards for _, shards in harness.evaluated]
    assert "not evaluated: cancelled by the wall-clock limit" in _logs(harness)


def test_a_budget_stop_during_the_held_out_evaluation_retries_once_and_keeps_the_score() -> None:
    """The window the first fix missed: the stop lands *inside* the final
    evaluation, after `finish()` had already decided the run was not stopped.

    The evaluation comes back cancelled. Reporting that as "the best candidate
    failed on the test shards" is a false claim about the candidate and it loses
    the only number the run never optimised against. A budget stop may spend one
    more bounded evaluation, so the retry scores it — and the record still says
    `stopped`, not `succeeded` with the framework's `rounds`.
    """
    harness = Harness(scores=[0.4, 0.6], cancel_on_test_shards=True)
    harness.run(spec(expansions=1))

    finished = harness.of("search_finished")[0]
    assert finished["status"] == "stopped"
    assert finished["stopReason"] == "token budget reached (600000)"
    assert finished["bestTestScore"] is not None, "the retry's score is kept"
    assert [shards for _, shards in harness.evaluated].count((8, 9)) == 2, \
        "one cancelled attempt and exactly one bounded retry"
    log = _logs(harness)
    assert "best candidate failed" not in log
    assert "not evaluated" not in log


def test_a_user_stop_during_the_held_out_evaluation_reports_unevaluated() -> None:
    """The same window, for a stop nobody asked to be extended: no retry, no
    score, and an explicit "not evaluated" instead of a candidate failure."""
    harness = Harness(scores=[0.4], cancel_on_test_shards=True,
                      cancel_cause="user", cancel_reason="")
    harness.run(spec(expansions=1))

    finished = harness.of("search_finished")[0]
    assert finished["status"] == "stopped"
    assert finished["stopReason"] == "a user stop"
    assert "bestTestScore" not in finished
    assert [shards for _, shards in harness.evaluated].count((8, 9)) == 1, \
        "a user stop is obeyed without another evaluation"
    log = _logs(harness)
    assert "best candidate failed" not in log
    assert "not evaluated: cancelled by a user stop" in log


def test_a_budget_stop_whose_held_out_retry_blows_up_still_reports_the_stop() -> None:
    """The stop is recorded and then the retry raises.

    Settling "succeeded" with the framework's own `rounds`, no score and no
    sentence about the stop is the exact shape of the lost evidence this issue is
    about — and an exception is not a reason to forget why the run ended.
    """
    harness = Harness(scores=[0.4], cancel_on_test_shards=True,
                      raise_on_test_shards_at=2)
    harness.run(spec(expansions=1))

    finished = harness.of("search_finished")[0]
    assert finished["status"] == "stopped"
    assert finished["stopReason"] == "token budget reached (600000)"
    assert "bestTestScore" not in finished
    log = _logs(harness)
    assert "not evaluated: cancelled by token budget reached (600000)" in log
    assert "best candidate failed" not in log


def test_a_held_out_evaluation_that_cannot_run_is_a_run_fault_not_a_success() -> None:
    """Nobody stopped this run, so a held-out evaluation that raises is a fault.

    It used to propagate and fail the run. Swallowing it settles the search as
    "succeeded" with no held-out score, which claims a completed evaluation that
    never happened.
    """
    harness = Harness(scores=[0.4], raise_on_test_shards_at=1)
    with pytest.raises(RuntimeError, match="could not report a result"):
        harness.run(spec(expansions=1))

    assert harness.of("search_finished") == [], \
        "a crashed run must not claim to have finished successfully"


def test_a_genuine_held_out_failure_after_a_stop_is_still_a_candidate_failure() -> None:
    """The opposite mistake in the same window: the domain reported a real
    invalid result, with no cancellation marker, so the winner genuinely failed
    its tests. It keeps that sentence and is not retried."""
    harness = Harness(scores=[0.4],
                      test_shard_failure="the candidate failed to run: ZeroDivisionError")
    harness.run(spec(expansions=1))

    log = _logs(harness)
    assert "best candidate failed on the test shards" in log
    assert "ZeroDivisionError" in log
    assert "not evaluated" not in log
    assert [shards for _, shards in harness.evaluated].count((8, 9)) == 1, \
        "a measured failure is not retried into an 'unevaluated' answer"


def test_a_genuine_call_failure_is_not_relabelled_when_the_run_stops_right_after() -> None:
    """The opposite mistake, and the reason the reporter does not guess.

    A provider failure recorded for a call stays a provider failure even if the
    run is stopped a moment later. Relabelling it "cancelled" would bury the
    HTTP error that actually explains the missing candidate.
    """
    harness = Harness(replies=[""], fail_then_stop_at=0)
    harness.run(spec(expansions=1))

    error = harness.of("expanded")[0]["error"]
    assert "HTTP 500" in error and "returned nothing" in error
    assert "not evaluated" not in error
    assert harness.of("merged")[0]["category"] == "candidate-failed"


def test_a_genuine_empty_reply_is_still_reported_as_one() -> None:
    """The behaviour that must not change: a model that answered with nothing is
    an empty reply and a `candidate-failed` node, not a cancellation."""
    harness = Harness(replies=[""])
    harness.run(spec(expansions=1))

    assert harness.of("expanded")[0]["error"] == "the model returned an empty reply"
    assert harness.of("merged")[0]["category"] == "candidate-failed"


# --- Refusals -----------------------------------------------------------------


def test_a_resumed_search_is_refused_rather_than_renumbering_nodes() -> None:
    harness = Harness()
    harness.run(spec(resume_from_sequence=42))

    assert harness.of("search_finished")[0]["status"] == "failed"
    assert harness.of("search_started") == []
    assert any("cannot be resumed" in event.get("message", "") for event in harness.of("log"))


def test_a_search_without_a_scorecard_is_refused() -> None:
    harness = Harness()
    harness.run(spec(scorecard={}))
    assert harness.of("search_finished")[0]["status"] == "failed"


def test_a_normalisation_this_side_does_not_implement_refuses_the_run() -> None:
    carded = json.loads(json.dumps(SCORECARD))
    carded["criteria"][0]["normalize"] = {"kind": "linear"}
    harness = Harness()
    harness.run(spec(scorecard=carded))

    assert harness.of("search_finished")[0]["status"] == "failed"
    assert any("linear" in event.get("message", "") for event in harness.of("log"))


def test_the_tuning_reaches_the_tree_not_just_the_spec() -> None:
    """Asserted on the tree's own constructor arguments.

    The engine reads `options` and the tree is what acts on them, so an engine
    that read the key and forgot to pass it on would still satisfy every
    refusal test — and would run the search under the upstream default while
    reporting that it used a prior.
    """
    seen: Dict[str, Any] = {}
    real = puct_engine.PuctTree

    def spy(*args: Any, **kwargs: Any) -> Any:
        seen.update(kwargs)
        return real(*args, **kwargs)

    monkeypatch = pytest.MonkeyPatch()
    monkeypatch.setattr(puct_engine, "PuctTree", spy)
    try:
        harness = Harness()
        harness.run(spec(options={"mode": "serial", "c_puct": 0.4, "prior_exponent": 2.0}))
    finally:
        monkeypatch.undo()

    assert seen["c_puct"] == 0.4
    assert seen["prior_exponent"] == 2.0


# --- the model prior ----------------------------------------------------------


class _PromiseHarness(Harness):
    """A model whose replies carry a `PROMISE:` line, and that records the prompts."""

    def __init__(self, ratings: Optional[List[Optional[str]]] = None, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.ratings = ratings if ratings is not None else ["8"] * 20
        self._rating = 0

    def completion_factory(self, run_spec: RunSpec, on_usage: Any, should_stop: Any):
        inner = super().completion_factory(run_spec, on_usage, should_stop)

        def complete(prompt: str, sink: Any = None, on_failure: Any = None,
                     on_cancelled: Any = None) -> str:
            reply = inner(prompt, sink, on_failure)
            rating = self.ratings[min(self._rating, len(self.ratings) - 1)]
            self._rating += 1
            return reply if rating is None else f"{reply}\n\nPROMISE: {rating}"

        return complete


def test_the_default_asks_for_no_rating_and_reads_none() -> None:
    """At the upstream default the request is not even sent.

    It costs a line of prompt and a line of reply, and a run whose
    `prior_exponent` is 0 would ignore the number — so asking anyway is paying
    for nothing.
    """
    harness = _PromiseHarness()
    harness.run(spec(expansions=2))

    assert all("PROMISE:" not in prompt for prompt in harness.prompts)
    assert all(event.get("promise") is None for event in harness.of("expanded"))


def test_a_run_that_wants_a_prior_asks_in_the_mutation_prompt() -> None:
    """No second call. The rating rides the reply the search already paid for.

    This is the whole cost argument for the model prior: one call per expansion,
    the same as a run without one. A separate judging call would double it.
    """
    harness = _PromiseHarness()
    harness.run(spec(expansions=2, options={"mode": "serial", "prior_exponent": 2.0}))

    assert harness.prompts, "the mutation model was called"
    assert all("PROMISE:" in prompt for prompt in harness.prompts), \
        "every mutation prompt carries the request"
    # One call per expansion — the request adds prompts, not calls.
    assert len(harness.prompts) == len(harness.of("expanded"))


def test_the_rating_reaches_the_node_and_the_event() -> None:
    harness = _PromiseHarness(ratings=["9", "3"])
    harness.run(spec(expansions=2, options={"mode": "serial", "prior_exponent": 2.0}))

    # The event is what the panel and the graph read; that the tree hands the
    # same number to `FlatPuct` is `test_prior.py`'s job.
    assert [event.get("promise") for event in harness.of("expanded")] == [9.0, 3.0]


def test_a_reply_without_a_rating_still_becomes_a_node() -> None:
    """Absent is not zero, all the way through.

    Upstream appends a node for every expansion. A rating is metadata about the
    proposal and must never be the reason a candidate does not enter the tree —
    dropping one would change the rank denominator of every later iteration.
    """
    harness = _PromiseHarness(ratings=[None, "7"])
    harness.run(spec(expansions=2, options={"mode": "serial", "prior_exponent": 2.0}))

    expanded = harness.of("expanded")
    assert len(expanded) == 2
    assert expanded[0].get("promise") is None
    assert expanded[1].get("promise") == 7.0


def test_a_prior_exponent_that_is_not_a_number_refuses_before_anything_is_spent() -> None:
    # Refused alongside the other configuration faults, so a bad value is a
    # refusal rather than a run that starts and then dies.
    assert _prior_exponent({}) == 0.0
    assert _prior_exponent({"prior_exponent": 2}) == 2.0
    for bad in (-1, "sideways", float("inf")):
        with pytest.raises(ValueError):
            _prior_exponent({"prior_exponent": bad})

    harness = _PromiseHarness()
    harness.run(spec(options={"mode": "serial", "prior_exponent": "sideways"}))

    assert harness.of("search_finished")[0]["status"] == "failed"
    assert any("prior_exponent" in event.get("message", "") for event in harness.of("log"))
    assert harness.prompts == [], "nothing was spent on the refused run"


def test_a_discarded_proposal_is_said_out_loud_rather_than_vanishing() -> None:
    """The aggregator emitted `discarded` and nothing listened.

    Reconstructed from a live run: 20 selections, 18 expansions, and a panel
    that could only say "planned 20, made 18". The two missing ones were
    proposals the staleness filter threw away — each a model call the user paid
    for — and no event, no log and no counter recorded that they had existed.
    """
    harness = Harness()
    reporter_events: List[Dict[str, Any]] = []

    from sciencediscovery_evolve.puct_engine import _Reporter

    reporter = _Reporter.__new__(_Reporter)
    reporter.discarded = 0
    reporter.emit = reporter_events.append
    _Reporter.on_event(reporter, "discarded", {"ops": {"change_summary": "swapped in LZ77"}})

    assert reporter.discarded == 1
    assert reporter_events, "a discarded proposal leaves a trace"
    said = reporter_events[0]["message"]
    assert "thrown away" in said
    assert "swapped in LZ77" in said, "and says which one, so it is not an anonymous loss"
    assert harness.of("log") == []


# --- Counters -----------------------------------------------------------------# --- Counters -----------------------------------------------------------------


def test_visits_are_absolute_and_backpropagate_to_the_root() -> None:
    harness = Harness()
    harness.run(spec(expansions=3))

    for event in harness.of("selected"):
        assert event["ancestorVisits"][-1]["nodeIndex"] == 0, "the chain must reach the root"
    root = [event["ancestorVisits"][-1]["visits"] for event in harness.of("selected")]
    # Absolute counters, monotonically rising — a replayed delta double-counts.
    assert root == sorted(root)


def test_cost_reports_absolute_tokens_and_leaves_price_to_the_control_plane() -> None:
    harness = Harness()
    harness.run(spec(expansions=2))

    tokens = [event["tokens"] for event in harness.of("cost")]
    assert tokens == sorted(tokens)
    assert tokens[-1] == 2_000
    # No price table exists anywhere in this system; a fabricated cents figure
    # would be shown to the user as fact.
    assert all(event["cents"] == 0 for event in harness.of("cost"))
    # Every call reported its usage, so nothing here claims a lower bound.
    assert all("usageUnknown" not in event for event in harness.of("cost"))


def test_a_failed_call_without_usage_marks_the_run_unknown_instead_of_zero() -> None:
    # What the shipping client does on HTTP 422: the call returns empty, the
    # failure is reported through its own sink, and no `usage` object exists.
    # The reported total is 0 here, but that is a lower bound, not a fact.
    harness = Harness(replies=[""], omit_usage=True)
    harness.call_failure = "HTTP 422: the provider rejected every expansion"

    harness.run(spec(expansions=2))

    costs = harness.of("cost")
    assert costs, "the run still publishes its spend, even when that spend is unmeasured"
    assert costs[-1]["tokens"] == 0
    assert costs[-1]["usageUnknown"] is True, "zero reported tokens is not zero spend"
    assert all(event["usageUnknown"] is True for event in costs)


def test_a_preflight_stop_does_not_mark_a_fully_reported_run_unknown() -> None:
    # The stop lands between the engine's check and the completion client's, so
    # no request is sent and nothing can have been billed. Treating that as
    # "usage never arrived" relabelled a run whose every dispatched call
    # reported its tokens as unknown (review F2).
    class PreflightStopHarness(Harness):
        def completion_factory(self, run_spec: RunSpec, on_usage: Any, should_stop: Any):
            return completion_for(run_spec.llm_url, run_spec.llm_token,
                                  should_stop=lambda: True)

    harness = PreflightStopHarness()

    harness.run(spec(expansions=2))

    costs = harness.of("cost")
    assert costs, "the run still publishes its spend"
    assert costs[-1]["tokens"] == 0
    assert all("usageUnknown" not in event for event in costs), \
        "nothing was dispatched, so the total is a known zero"
    assert harness.of("expanded"), "the abandoned attempts are still recorded"


def test_a_successful_reply_with_no_usage_is_unknown_not_zero() -> None:
    # A 200 whose body carries no `usage` is the other way a call can be paid
    # for without its cost being known. The search itself still runs.
    harness = Harness(omit_usage=True)

    harness.run(spec(expansions=2))

    costs = harness.of("cost")
    assert costs[-1]["tokens"] == 0
    assert costs[-1]["usageUnknown"] is True
    assert harness.of("expanded"), "a missing usage object does not fail the search"


# --- What the framework buys ---------------------------------------------------


@pytest.mark.parametrize("mode", ["serial", "sync", "async"])
def test_every_mode_runs_the_same_search(mode: str) -> None:
    """`serial`, `sync` and `async` are one set of plug-ins under three drivers.

    Upstream runs all three to show the parallel ones are the same search rather
    than a different one that happens to be faster. Here it also means a real
    engine can be driven single-threaded for a reproduction, without falling
    back to the stub.
    """
    harness = Harness(scores=[0.5, 0.6, 0.7, 0.8])
    harness.run(spec(expansions=2, workers=2, options={"mode": mode}))

    assert harness.of("search_finished")[0]["status"] == "succeeded"
    assert len(harness.of("expanded")) == 2
    # Every node hangs off a parent that exists, whichever driver produced it.
    indices = {event["nodeIndex"] for event in harness.of("expanded")} | {0}
    for event in harness.of("expanded"):
        assert event["parentIndex"] in indices


def test_parallel_workers_do_not_collide_on_sequence_or_parent() -> None:
    # The tree reserves a visit at *selection* — upstream's virtual loss — so N
    # workers in flight get different parents rather than all being handed the
    # root. Without it `argmax(puct)` is deterministic and a wave is N copies of
    # one expansion.
    harness = Harness(scores=[0.5, 0.6, 0.7, 0.8, 0.9, 0.95])
    harness.run(spec(expansions=4, workers=2, options={"mode": "async"}))

    expanded = harness.of("expanded")
    assert len(expanded) == 4
    # Node indices are assigned by one thread (the merger), so they are unique
    # and contiguous however many workers produced them.
    assert sorted(event["nodeIndex"] for event in expanded) == [1, 2, 3, 4]
    # Root visits only ever rise, and every selection reserved one.
    root = [event["ancestorVisits"][-1]["visits"] for event in harness.of("selected")]
    assert root == sorted(root)
    assert len(set(root)) == len(root), "two selections must not report the same count"


# --- the judged mode, through the whole engine -----------------------------------

JUDGED_CARD: Dict[str, Any] = {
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
            "varianceThreshold": 0.3,
        },
        "normalize": {"kind": "identity"}, "weight": 1.0,
    }],
    "hash": "sha256:judge", "schemaVersion": 1, "solvedThreshold": 0.85,
}


class JudgeHarness(Harness):
    """The real judge domain, with only the two model calls faked.

    Deliberately *not* injecting the domain: the bug this covers was that the
    domain worked and the wiring around it did not — a judged run has no staged
    dataset, so the task list has to come from the scorecard instead, and
    nothing that stubbed the domain would have noticed.
    """

    def __init__(self, marks: List[float], replies: Optional[List[str]] = None) -> None:
        super().__init__(replies=replies or ["Made it more specific.\n\n```\nthe new abstract body\n```"] * 12)
        self.marks = marks
        self._mark = 0
        self.judge_prompts: List[str] = []

    def completion_factory(self, run_spec: RunSpec, on_usage: Any, should_stop: Any):
        def complete(prompt: str, sink: Any = None, on_failure: Any = None,
                     on_cancelled: Any = None) -> str:
            # Both prompts carry the rubric — the mutator should know what it
            # is aiming at — so the grader is told apart by its own opening.
            if prompt.startswith("Grade the piece of writing below against the rubric"):
                self.judge_prompts.append(prompt)
                mark = self.marks[min(self._mark, len(self.marks) - 1)]
                self._mark += 1
                return str(mark)
            self.prompts.append(prompt)
            reply = self.replies[min(self._reply, len(self.replies) - 1)]
            self._reply += 1
            if sink is not None:
                sink(CompletionUsage(total=1_000, completion=300, capped=False))
            return reply
        return complete


def judged_spec(**overrides: Any) -> RunSpec:
    base: Dict[str, Any] = {
        "scorecard": JUDGED_CARD,
        "rubric": "Is the conclusion up front (0-3); is the argument supported (0-3); is there padding (0-3)",
        "baseline_code": "This is a very hollow first draft.",
        "judge_url": "http://127.0.0.1:4310/x",
        "judge_token": "judge-token",
        "dataset_dir": "",
    }
    base.update(overrides)
    return spec(**base)


def test_a_judged_search_runs_without_a_dataset() -> None:
    # The mode exists for searches that have none. The task list has to come
    # from the scorecard's shard counts instead of from staged shards.
    harness = JudgeHarness(marks=[3, 3, 3, 3, 7, 7, 7, 7, 7, 7, 7, 7])
    harness.run(judged_spec(expansions=1))

    assert harness.of("search_finished")[0]["status"] == "succeeded", \
        " ".join(event.get("message", "") for event in harness.of("log"))
    assert len(harness.of("expanded")) == 1
    assert harness.of("expanded")[0]["valid"] is True


def test_more_gradings_are_asked_for_when_the_card_asks_for_more() -> None:
    # The shard counts are the only place a judged search says how many
    # independent gradings it wants, so they have to reach the judge.
    lean = JudgeHarness(marks=[5] * 60)
    lean.run(judged_spec(expansions=1))
    assert lean.judge_prompts, "the judge was never called"

    thorough_card = json.loads(json.dumps(JUDGED_CARD))
    thorough_card["criteria"][0]["measure"]["split"]["gateShards"] = 8
    thorough = JudgeHarness(marks=[5] * 60)
    thorough.run(judged_spec(expansions=1, scorecard=thorough_card))

    assert len(thorough.judge_prompts) > len(lean.judge_prompts)


def test_the_judge_never_sees_which_candidate_it_is_marking() -> None:
    harness = JudgeHarness(marks=[6] * 40)
    harness.run(judged_spec(expansions=2))

    for prompt in harness.judge_prompts:
        for leak in ("nodeIndex", "parent", "iteration", "previous version", "#1", "#2"):
            assert leak not in prompt, leak


def test_a_judged_run_without_a_rubric_is_refused_before_anything_is_spent() -> None:
    harness = JudgeHarness(marks=[5] * 8)
    harness.run(judged_spec(rubric="   "))

    assert harness.of("search_finished")[0]["status"] == "failed"
    assert any("no rubric" in event.get("message", "") for event in harness.of("log"))
    assert harness.judge_prompts == []


def test_a_judged_run_without_a_judge_token_is_refused_rather_than_silent() -> None:
    harness = JudgeHarness(marks=[5] * 8)
    harness.run(judged_spec(judge_token=""))

    assert harness.of("search_finished")[0]["status"] == "failed"
    assert any("graded by a model" in event.get("message", "") for event in harness.of("log"))


def test_too_few_gradings_is_refused_with_the_number() -> None:
    thin = json.loads(json.dumps(JUDGED_CARD))
    thin["criteria"][0]["measure"]["split"]["gateShards"] = 2
    harness = JudgeHarness(marks=[5] * 8)
    harness.run(judged_spec(scorecard=thin))

    assert harness.of("search_finished")[0]["status"] == "failed"
    # The unit is now "group" for both modes — a repeated grading here, a set of
    # test ids under a test gate — so the message says group.
    assert any("allots 2" in event.get("message", "") for event in harness.of("log"))


def test_a_crash_inside_the_domain_is_not_a_successful_run() -> None:
    """Found by breaking an import while deduplicating helpers.

    The framework catches whatever a worker raises, so a `NameError` in our own
    code becomes "no proposals" — and a run that produced nothing at all must
    not report success. The distinction matters because the two have opposite
    fixes: a search that found nothing is a hard problem, and a search that
    crashed is a bug in this repository.
    """
    class Broken(Harness):
        def domain_factory(self, **kwargs: Any) -> Domain:
            built = super().domain_factory(**kwargs)
            from dataclasses import replace

            def explode(program: Any) -> str:
                raise NameError("_finite is not defined")

            return replace(built, prompt=explode)

    harness = Broken()
    harness.run(spec(expansions=2))

    assert harness.of("search_finished")[0]["status"] == "failed"
    assert harness.of("expanded") == []


def test_the_framework_s_stop_reason_reaches_the_run() -> None:
    """A search that stops at 7 of 24 has to say why.

    `stop_reason` / `error` / `retired_workers` come back on the framework's
    result and were being dropped on the floor: the status line then read
    "succeeded" for a run whose workers had died on their second call, with
    nothing anywhere to contradict it.
    """
    from sciencediscovery_evolve.puct_engine import _Reporter

    class _Tree:
        nodes = [object()] * 8   # seed + 7 expansions

    emitted: List[Dict[str, Any]] = []
    reporter = _Reporter.__new__(_Reporter)
    reporter.tree = _Tree()
    reporter.emit = emitted.append

    class _Outcome:
        stop_reason = "patience"
        error = ""
        retired_workers = 3

    reporter.note_outcome(_Outcome(), planned=24)

    said = " ".join(json.dumps(event, ensure_ascii=False) for event in emitted)
    assert "3 workers dropped out" in said   # the workers that died
    assert "24" in said and "7" in said   # planned versus actual
    assert "patience" in said             # the framework's own word for it


def test_a_run_that_spent_its_budget_says_nothing_extra() -> None:
    """max_iters is the ordinary ending; narrating it would be noise."""
    from sciencediscovery_evolve.puct_engine import _Reporter

    class _Tree:
        nodes = [object()] * 25

    emitted: List[Dict[str, Any]] = []
    reporter = _Reporter.__new__(_Reporter)
    reporter.tree = _Tree()
    reporter.emit = emitted.append

    class _Outcome:
        stop_reason = "max_iters"
        error = ""
        retired_workers = 0

    reporter.note_outcome(_Outcome(), planned=24)

    assert emitted == []
    # Quiet in the log, but still on the record: a run that stops at 8 of 20
    # has to be answerable afterwards, and staying quiet is not the same as
    # throwing the reason away.
    assert reporter._stop_reason == "max_iters"


def test_the_stop_reason_survives_onto_the_finish_event() -> None:
    """Where the reason is actually recoverable from, after the run.

    A live run planned 20 expansions and made 8. The framework had said why;
    the reporter declined to log the ordinary reasons and kept no field, so
    the only account of it was gone by the time anyone asked.
    """
    from sciencediscovery_evolve import events

    event = events.search_finished(
        "succeeded", 2, 9, best_test_score=0.5708,
        stop_reason="max_iters", expansions_planned=20,
    )

    assert event["stopReason"] == "max_iters"
    assert event["expansionsPlanned"] == 20
    assert event["candidates"] == 9      # planned versus actual, side by side


def _fix_loop(draws, checker, *, attempts=2):
    """Drive the real `make_propose` fix-it loop and report what it did.

    Nothing about the decision is restated here: the loop, the check and the
    keep-the-last-draw rule are all `make_propose`'s. Two earlier versions of a
    helper like this spelled the decision out themselves and went on passing
    after the original was corrected, proving only that the copy worked.
    """
    from sciencediscovery_evolve.vendor.puct.search import make_propose
    from sciencediscovery_evolve.vendor.puct.tree import PuctTree

    tree = PuctTree(c_puct=1.0)
    tree.seed(Program("p0", 0, None, "seed", "baseline", {"score": 0.5}, True, ""), 0.5)

    prompts, events_seen = [], []
    drawn = iter(draws)

    def complete(prompt, iteration):
        prompts.append(prompt)
        return (*next(drawn), None)

    class _Domain:
        @staticmethod
        def prompt(program):
            return "improve it"

        @staticmethod
        def reward(metrics):
            return max(0.0, float(metrics["score"]))

    propose = make_propose(
        tree, complete, _Domain(),
        on_event=lambda kind, payload: events_seen.append((kind, payload)),
        check=checker,
        repair_prompt=lambda code, error: f"fix: {error}",
        repair_attempts=attempts,
    )
    payload = json.loads(propose("", _task(), "", 0.0))
    return payload, prompts, [p for k, p in events_seen if k == "repaired"]


def test_a_failed_candidate_gets_one_repair_on_its_own_error() -> None:
    """Seven of ten candidates never ran on a live compression search.

    Each failure was discarded and the next expansion wrote the whole program
    again from the parent — a fresh design with a fresh bug. Most of those
    failures were one visible line: an import that raises, an index off by one.
    """
    checked = []

    def check(code):
        checked.append(code)
        if "return 1" in code:
            return True, {"score": 0.8}, ""
        return False, {"score": float("-inf")}, "IndexError: list index out of range"

    payload, prompts, repairs = _fix_loop(
        [("def solve():\n    return [][0]\n", "first try"),
         ("def solve():\n    return 1\n", "fixed it")],
        check,
    )

    assert payload["code"] == "def solve():\n    return 1\n", "the working draw goes forward"
    assert len(prompts) == 2
    assert "IndexError" in prompts[1], "the redraw is told what its own draw did"
    assert repairs and repairs[0]["attempt"] == 1
    assert "IndexError" in repairs[0]["why"]


def test_the_repair_log_line_carries_the_exception_not_the_stack() -> None:
    """One line per log event, or the panel becomes a wall of stack frames.

    Watched live: six repairs on one run, each log line 245-388 characters over
    4-8 lines, and the only part a reader acts on was the last sentence. The
    frames are not lost — the repair prompt gets the error untrimmed, which is
    the reader that needs a file and a line, and the node carries it too.
    """
    from sciencediscovery_evolve.vendor.puct.search import _tail

    traceback = (
        'shard 2: Traceback (most recent call last):\n'
        '  File "evaluate.py", line 66, in main\n'
        '    blob = compress(text)\n'
        '  File "/tmp/evolve-script-x/candidate.py", line 84, in compress\n'
        '    bpe_data.append(pair[0])\n'
        'ValueError: byte must be in range(0, 256)'
    )
    assert _tail(traceback, 300) == "ValueError: byte must be in range(0, 256)"

    # A semantic failure has no stack and is already one line: unchanged.
    assert _tail("round trip not lossless on 72 document(s)", 300) == \
        "round trip not lossless on 72 document(s)"
    assert _tail("", 300) == ""
    # And a single line longer than the cap still keeps its end, where the
    # exception's own words are.
    assert _tail("ValueError: " + "x" * 400, 20).endswith("x" * 20)


def test_the_check_reads_a_rollout_shard_and_never_the_held_out_ones() -> None:
    """The reason the loop moved off the merger, and the more important half.

    On the merger it evaluated on `_held_out_shards()` — the gate — and kept
    whichever attempt scored best there. A repaired candidate's gate score was
    then a maximum over three measurements where an unrepaired one's was a
    single measurement, and the two were ranked against each other. Here the
    engine hands the loop one rollout shard and the gate is measured once,
    later, by the merger.
    """
    from sciencediscovery_evolve.puct_engine import _rollout_check, _rollout_shards

    class _Spec:
        scorecard = {"criteria": [{"measure": {"split": {
            "rolloutShards": 4, "gateShards": 12, "testShards": 4,
        }}}]}

    shards = _rollout_shards(None, _Spec(), "custom_script")
    assert shards == (0,), "one rollout shard, and it is not a gate index"

    read = []
    domain = type("D", (), {"evaluate": staticmethod(
        lambda code, s: (read.append(tuple(s)) or (True, {"score": 1.0}, "")))})()
    _rollout_check(domain, shards)("x = 1")
    assert read == [(0,)]


def test_no_rollout_shard_means_no_fix_it_loop_rather_than_a_gate_read() -> None:
    # Falling back to the held-out shards would be the bug this move exists to
    # remove, so the loop is turned off instead.
    from sciencediscovery_evolve.puct_engine import _rollout_check

    assert _rollout_check(object(), ()) is None


def test_a_candidate_that_crashed_on_every_shard_is_repaired_too() -> None:
    """The case the first version of this missed, found in a live run.

    An evaluator that catches its own exceptions reports a *successful
    measurement of a broken candidate*: `valid: true`, score 0.0. Gating the
    loop on `valid` alone let seven such candidates through untouched.
    """
    seen = []

    def check(code):
        seen.append(code)
        if "good" in code:
            return True, {"score": 0.9}, ""
        # Valid, and worth nothing: the shape a guarded evaluator produces.
        return True, {"score": 0.0}, "every case came out wrong"

    payload, prompts, repairs = _fix_loop(
        [("broken", "first"), ("good", "second")], check)

    assert len(prompts) == 2, "a valid-but-worthless candidate is still debugged"
    assert payload["code"] == "good"
    assert repairs and "every case came out wrong" in repairs[0]["why"]


def test_a_working_but_worse_candidate_is_left_alone() -> None:
    """Repair is for candidates that did not run, not for ones that ran badly.

    A candidate scoring below its parent is the ordinary case the search exists
    to sort out; spending a second model call on it would be paying to remove
    the variation selection is supposed to weigh.
    """
    checked = []

    def check(code):
        checked.append(code)
        return True, {"score": 0.2}, ""      # runs, just not well

    payload, prompts, repairs = _fix_loop([("weak", "first"), ("never", "x")], check)

    assert len(prompts) == 1, "no redraw"
    assert payload["code"] == "weak"
    assert repairs == []


def test_the_last_draw_goes_forward_even_when_it_is_still_broken() -> None:
    """Upstream's rule, and the opposite of what the merger version did.

    The old one kept whichever attempt scored best on the gate, so a failed
    repair could not make things worse — at the cost of measuring three times on
    the split that decides the ranking. Here the loop buys attempts and does not
    hide a failure: if they run out, the last draw becomes the `-inf` node
    upstream would have appended on the first one.
    """
    def check(code):
        return True, {"score": 0.0}, f"still broken: {code}"

    payload, prompts, repairs = _fix_loop(
        [("first", "a"), ("second", "b")], check)

    assert len(prompts) == 2
    assert payload["code"] == "second", "the last draw, not the best of them"
    assert len(repairs) == 1, "the final draw is not checked, so it reports no verdict"


def test_each_repair_attempt_sees_what_the_last_one_produced() -> None:
    """A bounded loop, not one shot: each attempt reads its own predecessor.

    Measured over two live runs: eight one-shot repairs landed two, and the six
    that failed were each handed the original traceback with no view of what
    their own fix had done.
    """
    def check(code):
        return True, {"score": 0.0}, f"failure of {code}"

    _payload, prompts, _repairs = _fix_loop(
        [("draw1", "a"), ("draw2", "b"), ("draw3", "c")], check, attempts=3)

    assert len(prompts) == 3
    assert "failure of draw1" in prompts[1]
    assert "failure of draw2" in prompts[2], "the third attempt sees the second, not the first"


def test_debugging_stops_as_soon_as_the_candidate_works() -> None:
    # The point is a working candidate, not a full budget spent.
    calls = []

    def check(code):
        calls.append(code)
        return True, {"score": 0.7}, ""

    _payload, prompts, _repairs = _fix_loop(
        [("works", "a"), ("never", "b"), ("never", "c")], check, attempts=3)

    assert len(calls) == 1
    assert len(prompts) == 1


def test_the_loop_is_off_when_nothing_supplies_a_check() -> None:
    """Upstream appends a failed candidate as a `-inf` node and moves on.

    That is the behaviour without a check, and it has to stay reachable: the
    loop is an opt-in a task asks for, not something the port does to every run
    whether or not there is a rollout shard to spare.
    """
    from sciencediscovery_evolve.vendor.puct.search import make_propose
    from sciencediscovery_evolve.vendor.puct.tree import PuctTree

    tree = PuctTree(c_puct=1.0)
    tree.seed(Program("p0", 0, None, "seed", "baseline", {"score": 0.5}, True, ""), 0.5)
    prompts = []

    def complete(prompt, iteration):
        prompts.append(prompt)
        return "broken", "summary", None

    propose = make_propose(
        tree, complete,
        type("D", (), {"prompt": staticmethod(lambda p: "improve it")})(),
    )
    payload = json.loads(propose("", _task(), "", 0.0))

    assert len(prompts) == 1
    assert payload["code"] == "broken"


def test_the_seed_carries_its_source_so_a_diff_has_a_before() -> None:
    """Every diff in a run rendered as pure addition, nothing ever removed.

    `expanded` carried `codeHash`; `seeded` did not. The detail view diffs a
    candidate against `parent.codeHash`, and a flat tree — this search's normal shape,
    ten of eleven nodes forking from the root on one live run — means almost
    every parent *is* the root. With no hash there, the "before" side was
    empty and the whole candidate showed as new.
    """
    from sciencediscovery_evolve import events

    event = events.seeded(0, 0.5417, code_hash="sha256:abc", code_chars=5498)

    assert event["codeHash"] == "sha256:abc"
    assert event["codeChars"] == 5498
    # An older run that stored no seed source stays valid rather than carrying
    # a hash that resolves to nothing.
    assert "codeHash" not in events.seeded(0, 0.5417)


def test_the_engine_stores_the_seed_before_announcing_it() -> None:
    """A hash on the event is only useful if the source is fetchable by it."""
    import inspect

    from sciencediscovery_evolve.puct_engine import _Reporter

    source = inspect.getsource(_Reporter.on_event)
    seeded_block = source[source.index('kind == "seeded"'):source.index('kind == "node"')]
    assert "self.store.put(" in seeded_block
    assert "code_hash=seed_hash" in seeded_block


def test_the_repair_is_told_what_the_environment_actually_has() -> None:
    """Replacing what does not exist needs knowing what does.

    Three candidates in one peak-detection run reached for `scipy.signal.cwt`,
    removed in SciPy 1.15. The repair was told to replace it and given no way
    to know what with; none of the three landed.
    """
    import re

    from sciencediscovery_evolve.prompt import repair_prompt

    text = repair_prompt("x = 1", "ImportError: cannot import name 'cwt'")

    assert re.search(r"scipy \d+\.\d+", text), text


def test_max_iters_is_a_rollout_budget_not_an_expansion_count() -> None:
    """A run of 20 stopped at 5, and the two units are why.

    Upstream increments its counter once per clean rollout but calls `propose`
    only when that rollout scored below `solved_threshold` — a task it already
    solves needs no proposal. Measured: a linkage search whose shards held one
    record each scored 0 or 1 with nothing between, 11 of 16 shards came out at
    1.0, and 20 rollouts bought 5 expansions.
    """
    from sciencediscovery_evolve.puct_engine import _rollout_budget

    # Enough headroom that the planned expansions stay reachable even when most
    # rollouts are solved-skips: at the 75% observed, 20 expansions need 80.
    assert _rollout_budget(20) >= 80
    assert _rollout_budget(1) >= 1          # never zero, which would stop at once


def test_the_engine_passes_the_rollout_budget_not_the_raw_expansions() -> None:
    """Pins the call site: the fix is worthless if `max_iters` is still fed
    `spec.expansions`, and a test on the helper alone would not notice."""
    import inspect

    from sciencediscovery_evolve.puct_engine import PuctEngine

    source = inspect.getsource(PuctEngine._search)
    assert "max_iters=_rollout_budget(spec.expansions)" in source
    assert "max_iters=spec.expansions" not in source


def test_a_summary_copied_from_the_parent_is_blanked() -> None:
    """Sixteen nodes all read "Lossless text compression: …" on a live run.

    The incremental-edit instruction ("leave the rest as it is") had the model keep
    the seed's spec-style docstring header verbatim, and the header doubles as
    the node label. An empty label is honest about carrying no information;
    sixteen identical ones actively claim the candidates are the same thing.
    """

    from sciencediscovery_evolve.vendor.puct.search import make_propose
    from sciencediscovery_evolve.vendor.puct.tree import PuctTree

    seed_code = '"""Lossless text compression: compress(text)->bytes."""\n\nx = 1\n'
    tree = PuctTree(c_puct=1.0)
    tree.seed(Program("p0", 0, None, seed_code, "baseline", {"score": 0.5}, True, ""), 0.5)

    class _Domain:
        @staticmethod
        def prompt(program):
            return "improve it"

    def complete(prompt, iteration):
        # The model returns new code but keeps the parent's docstring line.
        return ('"""Lossless text compression: compress(text)->bytes."""\n\nx = 2\n',
                "Lossless text compression: compress(text)->bytes.", None)

    propose = make_propose(tree, complete, _Domain())
    payload = json.loads(propose("", _task(), "", 0.0))
    assert payload["change_summary"] == ""

    # A genuinely new line survives untouched.
    def complete_fresh(prompt, iteration):
        return ('"""Switched to LZ77 sliding-window matching."""\n\nx = 3\n',
                "Switched to LZ77 sliding-window matching.", None)

    propose2 = make_propose(tree, complete_fresh, _Domain())
    payload2 = json.loads(propose2("", _task(), "", 0.0))
    assert payload2["change_summary"] == "Switched to LZ77 sliding-window matching."


def _task():
    from agentdescent.evolution import Task

    return Task(id="t0", prompt="p", meta={"shard": 0})


def test_rollouts_are_never_skipped_as_solved() -> None:
    """Upstream skips `propose` on a rollout whose task already scores past
    `solved_threshold` — sane for a multi-task bench, a budget shredder for a
    single-artifact tree search where the shard is a measurement, not a task.

    Measured live: an evaluator clamped any shard compressed past 50% to a
    flat 1.0, four of six rollout shards saturated, and a run planned for 20
    expansions made 12 — two-thirds of the rollout budget burned on skips.

    Narrowed to the assignment itself, because `_search` now *does* read the
    scorecard's `solvedThreshold` — as `target_reward`, which ends the run
    rather than turning a rollout into a no-op. The two knobs are separate and
    must stay that way: wiring the scorecard threshold into `solved_threshold`
    is exactly the budget shredding measured above.
    """
    import inspect

    from sciencediscovery_evolve.puct_engine import PuctEngine

    lines = [line.strip() for line in inspect.getsource(PuctEngine._search).splitlines()]
    skipped = [line for line in lines if '"solved_threshold"' in line]
    assert skipped == ['"solved_threshold": 2.0,']
    # ... and the scorecard's threshold is wired as the run's own stop instead.
    target = [line for line in lines if '"target_reward"' in line]
    assert len(target) == 1 and "solvedThreshold" in target[0]


@pytest.mark.parametrize("mode", ["serial", "async"])
def test_reaching_the_scorecard_s_solved_threshold_ends_the_run(mode: str) -> None:
    """A tree whose best node reaches the goal stops instead of spending the budget.

    Measured live (#948): three nodes scored 1.000 against the run's solved
    threshold, and the tree still produced and expanded #16-#23 before stopping
    at the 23/24 expansion cap — the stop reason named the budget, not the goal.
    The scorecard's own threshold is now the framework's `target_reward`, read
    against the tree's held-out best, on both drivers.
    """
    harness = Harness(scores=[1.0] * 12)
    harness.run(spec(expansions=8, options={"mode": mode},
                     scorecard={**SCORECARD, "solvedThreshold": 1.0}))

    finished = harness.of("search_finished")[0]
    assert finished["stopReason"] == "target_reward"
    assert finished["status"] == "succeeded"
    assert finished["expansionsPlanned"] == 8
    # The aim, stated as a number: the budget is not what ended this search.
    assert len(harness.of("expanded")) < 8
    # And the reason is on the record for whoever reads the run, not only in a
    # field: "made 1 of 8" with no explanation reads as a broken run.
    said = " ".join(str(event.get("message", "")) for event in harness.of("log"))
    assert "target_reward" in said


def test_an_unclosed_fence_still_yields_importable_code() -> None:
    """A truncated reply left ```python as candidate.py line 1 — SyntaxError
    at import, one whole expansion spent on a markdown artifact."""
    from sciencediscovery_evolve.vendor.puct.program import extract_program

    code, _ = extract_program("```python\nx = 1\ny = 2")
    assert code == "x = 1\ny = 2"
    # A stray trailing fence goes too.
    code2, _ = extract_program("```python\nz = 3\n```")
    # A properly paired fence takes the regex path and is unaffected.
    assert code2 == "z = 3"
    code3, _ = extract_program("```\nw = 4")
    assert code3 == "w = 4"


def test_unstable_baseline_is_reported_as_a_judge_failure() -> None:
    harness = JudgeHarness(marks=[0, 9, 0, 9])
    harness.run(judged_spec(expansions=1))
    assert harness.of("search_finished")[0]["status"] == "failed"
    messages = " ".join(event.get("message", "") for event in harness.of("log"))
    assert "baseline judge is unstable" in messages
    assert "normalized grades" in messages
    assert "initial program failed to run" not in messages
    assert harness.of("expanded") == []


def test_stddev_judged_search_can_expand_after_one_baseline_outlier() -> None:
    card = json.loads(json.dumps(JUDGED_CARD))
    measure = card["criteria"][0]["measure"]
    measure.update(dispersion="stddev", varianceThreshold=0.2)
    measure["split"]["gateShards"] = 20
    harness = JudgeHarness(marks=[0.063] + [6.3] * 19 + [7] * 60)
    harness.run(judged_spec(expansions=1, scorecard=card))
    assert harness.of("search_finished")[0]["status"] == "succeeded"
    assert len(harness.of("expanded")) == 1
    assert harness.of("expanded")[0]["valid"]


def test_stddev_judged_search_regrades_a_noisy_baseline_once_before_failing() -> None:
    card = json.loads(json.dumps(JUDGED_CARD))
    card["criteria"][0]["measure"].update(dispersion="stddev", varianceThreshold=0.2)

    # First 4-grading seed sample has pstdev ~0.44 (> 0.2), second settles at 6,
    # and the expansion grades at 7.
    recovered = JudgeHarness(marks=[1, 9, 1, 9, 6, 6, 6, 6] + [7] * 16)
    recovered.run(judged_spec(expansions=1, scorecard=card))
    assert recovered.of("search_finished")[0]["status"] == "succeeded"
    assert len(recovered.of("expanded")) == 1
    assert recovered.of("expanded")[0]["valid"]

    # Two consecutive undecidable seed samples still abort as an unstable judge.
    still_unstable = JudgeHarness(marks=[1, 9, 1, 9, 1, 9, 1, 9])
    still_unstable.run(judged_spec(expansions=1, scorecard=card))
    assert still_unstable.of("search_finished")[0]["status"] == "failed"
    messages = " ".join(event.get("message", "") for event in still_unstable.of("log"))
    assert "baseline judge is unstable" in messages
    assert still_unstable.of("expanded") == []
