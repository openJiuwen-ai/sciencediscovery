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

"""The PUCT tree search, wired the way upstream's own ERA port wires it.

`futs.search`'s loop body is a Strategy plus an Aggregator (`vendor/puct/search.py`);
AgentDescent supplies the workers, the ledger, the evidence cards, the staleness
handling and the barrier-free runtime. This module is the wiring plus the parts
that are ours: the scorecard as a :class:`Domain`, the model call, and turning
the search into the event stream the rest of the system reads.

**Why not a loop of our own.** An earlier revision drove `PuctTree` directly and
hand-rolled the wave scheduling, on the reasoning that `evolve()` reports only
round aggregates and could not describe a tree. That was wrong in its premise:
`aggregator_factory` is a documented parameter of both `evolve` and
`async_evolve`, `AggregatorProtocol` is the seam it plugs into, and upstream's
the upstream port puts the whole tree there. Everything the hand-rolled version had to
build — worker pool, virtual loss, wave dispatch, the "results as they finish"
consumer — is machinery the engine already owns and has tested.

**Three modes over one set of plug-ins.** `serial` and `sync` go through
`evolve` (one worker, or N with a round barrier); `async` goes through
`async_evolve` (no barrier, staleness policy live). Upstream uses that to show
the parallel runs are the same search; here it also means a real engine can be
run single-threaded when a reproduction needs one, without the stub.
"""

from __future__ import annotations

import math

import os
import tempfile
import threading
from contextlib import nullcontext
from pathlib import Path
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple

from . import events
from .acceptance import paired_evidence
from .cancellation import (
    CAUSE_TEXT,
    BaselineCancelled,
    cancelled_reason,
    cancelled_text,
    is_cancelled,
    relax_stop,
    stop_allows_finalization,
    stop_reason_of,
)
from .candidates import CandidateStore
from .completion import CompletionUnavailable, CompletionUsage, completion_for, dispatched
from .engine import RunSpec
from .events import Emit
from .logging_config import get_logger
from .measurement import (
    GATE,
    ROLLOUT,
    Dataset,
    DatasetError,
    load_dataset,
    missing_candidate_runtime,
    shard_indices,
)
from .judge_domain import GRADING_CONCURRENCY, grader, judge_domain
from .outcome import SCORE_KEY, normalized_criteria, raw_measurements
from .scorecard import KNOWN_NORMALIZE
from .scorecard_domain import scorecard_domain
from .text_candidate import extract_text
from .prompt import repair_prompt, with_promise_request
from .vendor.puct.program import extract_program, read_promise
from .vendor.puct.search import (
    PuctStrategy,
    PuctTreeAggregator,
    make_propose,
    make_reward,
    make_run,
)
from .vendor.puct.tree import PuctTree, Node

log = get_logger("puct")

#: How long the run may sit past its expansion budget before the engine is told
#: to wind down. The budget is `max_iters`; this is the safety net for a backend
#: that never returns.
_MAX_SECONDS = 24 * 3600.0

#: How long `async_evolve` waits for in-flight workers once it is done.
_SHUTDOWN_GRACE = 120.0


def _rollout_budget(expansions: int) -> int:
    """`max_iters` in the unit upstream actually counts: worker rollouts.

    Not expansions, and passing one for the other is what made a run of 20 stop
    at 5. Upstream increments its counter once per clean rollout, but only calls
    `propose` when that rollout scored **below** `solved_threshold` — a task it
    already solves needs no proposal. So every solved rollout spends a slot of
    the budget and produces no candidate, and upstream's own wrapper says as
    much by computing `max_iters = rounds * n_workers`.

    Measured on two live runs: a linkage search whose shards each held a single
    record scored 0 or 1 with nothing between, 11 of 16 shards came out at 1.0,
    and 20 rollouts yielded 5 expansions; a compression search yielded 8.

    Five times, then. A solved rollout costs one sandbox evaluation and **no
    model call**, so headroom here is paid in seconds rather than tokens, and
    the real cap on expansions is the tree's own `candidate_limit`, which
    refuses to select a parent past it.
    """
    return max(1, int(expansions)) * 5


class _Refusal(RuntimeError):
    """A run-level fault: the search cannot start, or cannot mean anything."""

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.message = message


class _Usage:
    """Token spend, on top of the framework's own counter.

    `agentdescent.agents.Usage` already does the hard half — thread-safe totals
    of calls, tokens and seconds, which is exactly what the cost event carries —
    so it is used rather than reimplemented.

    What it does not have is **which expansion** a call belonged to, and this
    engine needs that: with three calls in flight there is no such thing as "the
    last call", and blaming expansion 3's empty reply on expansion 5's token
    count is worse than not explaining it at all.
    """

    def __init__(self) -> None:
        from agentdescent.agents import Usage

        self.totals = Usage()
        self._per_expansion: Dict[int, CompletionUsage] = {}
        self._unknown = False
        self._lock = threading.Lock()

    def add(self, iteration: int, usage: CompletionUsage) -> None:
        self.totals.record(completion_tokens=usage.completion,
                           prompt_tokens=max(0, usage.total - usage.completion))
        with self._lock:
            self._per_expansion[iteration] = usage

    def mark_unknown(self) -> None:
        """A call may have been paid for without reporting what it cost.

        Once set this stays set: a later successful call cannot recover the
        usage of an earlier one, so clearing it would turn a lower bound back
        into a claim of an exact total.
        """
        with self._lock:
            self._unknown = True

    @property
    def unknown(self) -> bool:
        with self._lock:
            return self._unknown

    def read(self) -> int:
        return self.totals.total_tokens

    def of(self, iteration: int) -> Optional[CompletionUsage]:
        with self._lock:
            return self._per_expansion.get(iteration)


class PuctEngine:
    """One search: seed, expand N times, report the winner."""

    name = "puct"
    #: Candidates are model-written Python that gets executed. A run without a
    #: backend is refused at the seam in `server.py`, not here.
    requires_sandbox = True

    def __init__(
        self,
        *,
        completion_factory: Optional[Callable[..., Callable[[str], str]]] = None,
        domain_factory: Optional[Callable[..., Any]] = None,
        store_root: Optional[Path] = None,
    ) -> None:
        self._completion_factory = completion_factory or _default_completion
        self._domain_factory = domain_factory or scorecard_domain
        # Same data dir the rest of the stack uses: a candidate source that
        # landed in the user's home directory would be invisible to every tool
        # that knows where this deployment keeps its state.
        self._store_root = store_root or Path(
            os.environ.get("SCIENCE_AGENT_EVOLVE_CANDIDATE_DIR")
            or Path(os.environ.get("SCIENCE_AGENT_DATA_DIR") or "data") / "evolve-candidates"
        )

    def run(self, spec: RunSpec, emit: Emit, should_stop: Callable[[], bool]) -> None:
        try:
            _refuse_unrunnable(spec)
            # A judged scorecard has no dataset and needs none; asking for one
            # would refuse exactly the runs this mode exists for.
            dataset = _load(spec) if _stages_rows(_mode_of(spec)) else Dataset(())
        except _Refusal as refusal:
            # Nothing measurable was set up, so every candidate would fail
            # identically. Reporting that as a search which found nothing would
            # send the user looking at their candidates for a fault that is in
            # the run's configuration.
            emit(events.log("error", refusal.message))
            emit(events.search_finished("failed", None, 0))
            log.warning("run %s refused: %s", spec.search_id, refusal.message)
            return

        emit(events.search_started(spec.algorithm, spec.scorecard_hash))
        if spec.workers > 1 and _mode(spec) == "serial":
            emit(events.log("warn", f"this search asked for {spec.workers} workers, but the mode is serial"))

        with tempfile.TemporaryDirectory(prefix=f"evolve-ledger-{spec.search_id}-") as repo:
            try:
                self._search(spec, dataset, Path(repo), emit, should_stop)
            except _Refusal as refusal:
                emit(events.log("error", refusal.message))
                emit(events.search_finished("failed", None, 0))
                log.warning("run %s failed: %s", spec.search_id, refusal.message)

    # -- the search ------------------------------------------------------------

    def _search(
        self,
        spec: RunSpec,
        dataset: Dataset,
        repo: Path,
        emit: Emit,
        should_stop: Callable[[], bool],
    ) -> None:
        from agentdescent.evolution import evolve
        from agentdescent.async_evolve import async_evolve
        from agentdescent.staleness import get_policy

        from .directed_memory import EditMemory, guard_evaluate, guard_tree, redraw_known, watch_events

        baseline: Dict[str, float] = {}
        memory = EditMemory()
        mode = _mode_of(spec)
        if mode == "test_gate":
            from .test_gate_domain import TestGateError, test_gate_domain

            if not spec.workspace_dir:
                raise _Refusal("test-gated scoring needs a copy of the workspace, and this search was given none")
            try:
                domain = test_gate_domain(
                    scorecard=spec.scorecard,
                    workspace=Path(spec.workspace_dir),
                    capability=spec.sandbox,
                    statement=str(spec.statement or ""),
                    entrypoint_path=_entrypoint_of(spec),
                    candidate_timeout=spec.candidate_timeout_seconds,
                    baseline=baseline,
                    should_stop=should_stop,
                )
            except TestGateError as error:
                raise _Refusal(str(error)) from error
        elif mode == "custom_script":
            from .script_domain import ScriptError, script_domain

            # The general case: no table to measure, no suite to run, no prose
            # to mark — so the drafting model wrote the evaluator. Same seam
            # again, which is the point of having cut one.
            try:
                domain = script_domain(
                    scorecard=spec.scorecard,
                    script=spec.script,
                    capability=spec.sandbox,
                    statement=str(spec.statement or ""),
                    baseline_code=spec.baseline_code,
                    candidate_timeout=spec.candidate_timeout_seconds,
                    baseline=baseline,
                    should_stop=should_stop,
                )
            except ScriptError as error:
                raise _Refusal(str(error)) from error
        elif mode == "llm_judge":
            # Nothing to execute and nothing to measure: a model reads the
            # candidate against a frozen rubric. Same `Domain` seam, so the
            # engine, the tree and the aggregator are unchanged — which is the
            # seam doing its job rather than a coincidence.
            domain = judge_domain(
                scorecard=spec.scorecard,
                rubric=spec.rubric,
                grade=grader(
                    self._completion_factory(_judge_spec(spec), None, should_stop),
                    spec.rubric,
                    _scale_of(spec),
                    spec.source_material,
                ),
                statement=str(spec.statement or ""),
                baseline_text=spec.baseline_code,
                baseline=baseline,
                concurrency=GRADING_CONCURRENCY,
                should_stop=should_stop,
            )
        elif mode == "npu_job":
            from .npu_job import NpuJobError, npu_client_from_spec, npu_domain

            try:
                client = npu_client_from_spec(spec.options, spec.candidate_timeout_seconds)
            except NpuJobError as error:
                raise _Refusal(str(error)) from error
            domain = npu_domain(
                scorecard=spec.scorecard,
                baseline_code=spec.baseline_code,
                client=client,
                statement=str(spec.statement or ""),
                should_stop=should_stop,
                attempt=memory.fault_count,
            )
        else:
            domain = self._domain_factory(
                scorecard=spec.scorecard,
                dataset=dataset,
                capability=spec.sandbox,
                statement=str(spec.statement or ""),
                baseline_code=spec.baseline_code,
                candidate_timeout=spec.candidate_timeout_seconds,
                baseline=baseline,
                should_stop=should_stop,
            )

        from .direction import bound_domain

        direction = spec.scorecard.get("direction")
        domain = bound_domain(domain, spec.baseline_code, direction)
        if isinstance(direction, dict) and direction.get("editable"):
            domain = guard_evaluate(domain, memory)
        tree = PuctTree(c_puct=float(spec.options.get("c_puct", 1.0)),
                        prior_exponent=_prior_exponent(spec.options),
                        candidate_limit=spec.expansions)
        if isinstance(direction, dict) and direction.get("editable"):
            guard_tree(tree, memory)
        store = CandidateStore(self._store_root)
        usage = _Usage()
        reporter = _Reporter(spec, tree, domain, store, usage, emit, should_stop=should_stop)

        complete = self._model_call(spec, usage, reporter, should_stop, tree)
        if isinstance(direction, dict) and direction.get("editable"):
            complete = redraw_known(
                complete, memory, lambda message: reporter.emit(events.log("info", message)),
                direction=direction,
            )
        tasks = (_tasks(dataset, spec.search_id) if _stages_rows(mode)
                 else _group_tasks(spec))
        # No colon: the engine refuses an artifact id that is not a safe
        # filename, because it becomes one inside the ledger's git repo.
        artifact_id = "puct-" + "".join(
            char if char.isalnum() or char in "_.-" else "-" for char in spec.search_id
        )

        def factory(ledger: Any, verifier: Any, audit: Any, config: Any, policy: Any) -> Any:
            aggregator = PuctTreeAggregator(
                ledger, verifier, tree, config, policy,
                domain=domain, artifact_id=artifact_id, on_event=reporter.on_event,
            )
            # Seeded here so the root's numbers are what everything after is
            # normalised against — the domain's baseline is empty until now.
            if isinstance(direction, dict) and direction.get("editable"):
                aggregator.on_event = watch_events(
                    aggregator.on_event, lambda level, message: reporter.emit(events.log(level, message)), memory,
                )
            aggregator.seed()
            # Raw measurements, not the aggregate: the reference a
            # `relative_to_baseline` criterion divides by, including a criterion
            # whose own id is `score`.
            baseline.update(raw_measurements(tree.root().program.metrics))
            return aggregator

        common: Dict[str, Any] = {
            "aggregator_factory": factory,
            "artifact_id": artifact_id,
            # A whole-program rewrite touches every key there is.
            "blast_radius": 1.0,
            # Positional, and documented as such: the held-out set is the tail of
            # the task list, so ordering rollout shards before gate shards makes
            # the engine's held-out set exactly the scorecard's gate shards.
            "held_out_frac": (_held_out_frac(dataset) if _stages_rows(mode)
                              else _group_held_out_frac(spec)),
            "n_workers": max(1, min(spec.workers, spec.expansions)),
            "propose": make_propose(
                tree, complete, domain, on_event=reporter.on_event,
                # The fix-it loop runs here, on the worker, and checks on a
                # rollout shard. Reading the held-out ones would let it choose
                # between attempts on the split that decides the ranking.
                check=_rollout_check(domain, _rollout_shards(dataset, spec, mode)),
                repair_prompt=repair_prompt,
            ),
            "repo_path": str(repo),
            "run": make_run(domain),
            # A held-out evaluation here is a sandboxed process, not an API call,
            # so the useful concurrency is the worker count.
            "eval_concurrency": max(1, min(spec.workers, spec.expansions)),
            # Never "solved": upstream skips `propose` on a rollout whose task
            # already scores past this, which makes sense for a multi-task bench
            # and none at all for a single-artifact tree search — the shard is a
            # *measurement*, not a task to finish, and a proposal is equally
            # valuable whichever shard this rollout happened to draw. Measured
            # on a live compression run: the evaluator clamped any shard
            # compressed past 50% to a flat 1.0, four of six rollout shards
            # saturated, and two-thirds of the rollout budget burned on skips —
            # a run planned for 20 expansions made 12 and stopped on max_iters
            # in under two minutes. The scorecard's own solvedThreshold keeps
            # governing the control plane; it just no longer turns rollouts
            # into no-ops.
            "solved_threshold": 2.0,
            # What *does* end the search is the scorecard's own solvedThreshold,
            # through the framework's separate target stop. Measured live: a tree
            # whose best node reached 1.000 went on to expand #16-#23 and stopped
            # at the 23/24 expansion cap with the goal already met. Kept apart
            # from `solved_threshold` above deliberately — that one decides
            # whether a rollout proposes, this one whether the run is over.
            "target_reward": float(spec.scorecard.get("solvedThreshold") or 0.999),
            "self_verify": False,
            "strategy": PuctStrategy(domain),
            "usage": None,
        }

        mode = _mode(spec)
        reward = make_reward(domain)
        try:
            outcome = None
            if mode == "async":
                outcome = async_evolve(
                    tasks, reward,
                    async_ratio=int(spec.options.get("async_ratio", 1)),
                    max_iters=_rollout_budget(spec.expansions),
                    max_seconds=_MAX_SECONDS,
                    shutdown_grace=_SHUTDOWN_GRACE,
                    # A discarded card is a whole trained-and-scored program, and
                    # the tree is append-only: a node's place in it is its parent
                    # index, so a late arrival is still a legitimate expansion of
                    # the parent it was drawn from. There is nothing for it to be
                    # stale against.
                    staleness_policy=get_policy(str(spec.options.get("staleness", "full"))),
                    **common,
                )
            else:
                outcome = evolve(
                    tasks, reward,
                    rounds=max(1, spec.expansions // max(1, common["n_workers"])),
                    max_concurrency=1 if mode == "serial" else common["n_workers"],
                    max_seconds=_MAX_SECONDS,
                    **common,
                )
        except BaselineCancelled as cancelled:
            # The baseline evaluation was stopped before any expansion. That is
            # a user stop, not an initial-program failure, so finalize as
            # stopped with the stop reason and no failed search record.
            reporter._stop_reason = cancelled.reason or reporter._cancellation_reason()
            reporter.finish("stopped")
            return
        except RuntimeError as error:
            # `PuctTreeAggregator.seed` refuses a root that will not run, and the
            # engine surfaces it here. Every score in the search is relative to
            # the root, so without it there is nothing for "better" to mean.
            raise _Refusal(str(error)) from error

        # Whatever the framework decided is the only account of why a run of 24
        # expansions stopped at 7. Discarding it — which this did — leaves the
        # status line saying "succeeded" for a search whose workers died on the
        # second call, and nothing anywhere that says otherwise.
        reporter.note_outcome(outcome, spec.expansions)
        reporter.finish("stopped" if should_stop() else "succeeded")

    def _model_call(
        self,
        spec: RunSpec,
        usage: _Usage,
        reporter: "_Reporter",
        should_stop: Callable[[], bool],
        tree: PuctTree,
    ) -> Callable[[str, int], Tuple[str, str, Optional[float]]]:
        """`(prompt, iteration) -> (code, change_summary, promise)`.

        Owned here rather than handed to the framework as an `Agent` so a stop, a
        token count and an empty reply each mean something to this engine.
        """
        try:
            # No client-level sink: every call supplies its own, because with N
            # expansions in flight a shared one cannot say which expansion a
            # token count belongs to.
            complete = self._completion_factory(spec, None, should_stop)
        except CompletionUnavailable as error:
            raise _Refusal(f"this search has no access to a model: {error}") from error

        # Asked for only when the prior will read it: the request costs a line
        # of prompt and a line of reply, and a run at the upstream default
        # ignores the number, so asking anyway would be paying for nothing.
        ask_promise = _prior_exponent(spec.options) > 0.0

        def call(prompt: str, iteration: int) -> Tuple[str, str, Optional[float]]:
            if should_stop():
                # Upstream's own way of saying "no more expansions": past the
                # candidate limit, `select_parent` returns None and the workers
                # wind down. Reusing it means a stop looks like a finished
                # budget rather than a special case.
                #
                # Recorded as a cancellation here, because this is the one path
                # that produced a node without ever calling the model: nothing
                # failed and nothing was measured, and the node's empty source
                # would otherwise read as "the model returned nothing".
                reporter.note_cancelled(iteration)
                tree.candidate_limit = 0
                return "", "", None
            # Whether *this* call reported a usage object. A failed, abandoned
            # or usage-less reply leaves it false; the run's total is then a
            # lower bound rather than an exact zero, and the cost event says so.
            reported = False

            def note(spent: CompletionUsage) -> None:
                nonlocal reported
                reported = True
                usage.add(iteration, spent)

            reply = complete(
                with_promise_request(prompt) if ask_promise else prompt,
                note,
                lambda reason: reporter.note_failure(iteration, reason),
                # A separate sink from `on_failure`, because an abandoned call is
                # not a call that failed: the next frame used to see one empty
                # string for both and report the stop as a model with nothing to
                # say.
                lambda reason: reporter.note_cancelled(iteration, reason),
            )
            if not reported and dispatched(reply):
                # Covers all three: the call never came back, it was abandoned
                # mid-flight, or it answered without a `usage` object. None of
                # them is evidence that nothing was spent. `dispatched` is
                # false only when the stop landed before the request was sent,
                # which cost nothing and leaves the total known.
                usage.mark_unknown()
            # A prompt or an abstract has no module docstring and may arrive
            # unfenced; reading it with the program parser would discard it.
            code, summary = (extract_text(reply) if _mode_of(spec) == "llm_judge"
                             else extract_program(reply))
            if not code.strip():
                reporter.note_empty(iteration)
            # Read from the same reply, so the prior costs no extra call.
            return code, summary, (read_promise(reply) if ask_promise else None)

        return call


# --- Turning the search into the event stream --------------------------------


class _Reporter:
    """The search's events, in the order the rest of the system reads them.

    Single-threaded by contract for everything but `note_empty`: the aggregator's
    `step` is the only caller of the node and sweep hooks, and `selected` is
    emitted from a worker but carries only that worker's own facts.
    """

    #: Class-level so an instance built without `__init__` — which several test
    #: harnesses here do — reads zero rather than raising from inside `swept`.
    discarded: int = 0
    #: The run's stop predicate, when the engine supplied one. Class-level for
    #: the same reason as `discarded`: `finish` and `_node` read it.
    should_stop: Optional[Callable[[], bool]] = None

    def __init__(
        self,
        spec: RunSpec,
        tree: PuctTree,
        domain: Any,
        store: CandidateStore,
        usage: _Usage,
        emit: Emit,
        should_stop: Optional[Callable[[], bool]] = None,
    ) -> None:
        self.spec = spec
        self.tree = tree
        self.domain = domain
        self.store = store
        self.usage = usage
        self.emit = emit
        # Why the run is ending travels on the gate itself: the control plane is
        # the only side that knows a token budget from a person pressing stop,
        # and the two want opposite things from `finish`.
        self.should_stop = should_stop
        # Empty until the framework returns. `finish` runs on paths where it
        # never does — a stop, a crash — and an absent reason has to be
        # distinguishable from a reason the framework declined to give.
        self._stop_reason = ""
        self._planned = spec.expansions
        self.attempted = 0
        self.scored = 0
        #: Proposals the staleness filter threw away. Counted so the finish
        #: event can say where the gap between planned and made went.
        self.discarded = 0
        #: Every finite score seen, rounded — one member after a whole run means
        #: the scoring could not tell any candidate from the seed.
        self._distinct_scores: set[float] = set()
        self.failures: List[str] = []
        #: Expansions the provider failed — the call came back as an error, so the
        #: slot was paid for and produced no candidate — with the reasons it gave.
        #: Counted apart from `failures` so the run can say "N expansions were
        #: lost to the provider" instead of only "search failed" (#1669).
        self.dropped_expansions = 0
        self.dropped_reasons: List[str] = []
        self._empty: Dict[int, str] = {}
        #: Iterations whose model call was abandoned by a stop, and the nodes they
        #: produced. Kept out of `_empty` and out of `failures` on purpose: the
        #: call produced nothing and nothing about it failed.
        self._cancelled: Dict[int, str] = {}
        self._cancelled_nodes: set[int] = set()
        self._cancelled_reasons: Dict[int, str] = {}
        self._sweep: List[Tuple[Node, Dict[str, Any]]] = []
        self._lock = threading.Lock()

    def _record_provider_loss(self, empty: str) -> bool:
        """Count an expansion the provider failed, with the reason it gave.

        Only a call that came back as an error counts: a model that answered with
        nothing is a prompt/ceiling problem, not the provider failing the request,
        and the two need opposite fixes. Returns whether this was such a loss.
        """
        prefix = "this call returned nothing: "
        if not empty.startswith(prefix):
            return False
        reason = empty[len(prefix):]
        # Only the class the proxy names counts. A structural 422, a 400/401/429
        # or a spent deadline is a different failure with a different fix, and
        # folding them here made the card claim "HTTP 422" for all of them
        # (#1669 review F2/F5, option A).
        if "model_stream_truncated" not in reason:
            return False
        self.dropped_expansions += 1
        self.dropped_reasons.append(reason)
        return True

    def note_failure(self, iteration: int, reason: str) -> None:
        """The call itself did not come back.

        Recorded ahead of `note_empty` and never overwritten by it: a call that
        was aborted after fifteen minutes and a model that answered with nothing
        are the same empty string one frame later, and they need opposite fixes.
        Measured on this stack: a thinking-enabled whole-program rewrite ran
        900 seconds without the provider sending a single response header, the
        proxy's ceiling cut it off, and the search recorded it as "the model
        returned an empty reply" — sending the reader to look for output that
        never existed.
        """
        with self._lock:
            self._empty[iteration] = f"this call returned nothing: {reason}"

    def note_cancelled(self, iteration: int, reason: str = "") -> None:
        """The call was abandoned because the run was stopped.

        A third outcome, next to "the model answered" and "the call failed".
        Nothing was returned and nothing failed: the request was dropped, and
        the node it becomes will never be measured. Recorded here so `_node`
        does not have to guess from an empty string, and so a stop is never
        reported as a model that had nothing to say.
        """
        with self._lock:
            self._cancelled.setdefault(
                iteration, str(reason or "").strip() or self._cancellation_reason(),
            )

    def note_empty(self, iteration: int) -> None:
        """Two failures wear the same empty reply and need opposite fixes."""
        spent = self.usage.of(iteration)
        with self._lock:
            if iteration in self._empty or iteration in self._cancelled:
                # Already explained by the call that never came back, or by the
                # stop that abandoned it. Neither is an empty model reply.
                return
            if self._is_stopped():
                # The run is ending; this candidate will never be measured, so
                # calling it an empty reply would blame the model for the stop.
                self._cancelled[iteration] = self._cancellation_reason()
                return
            if spent is not None and spent.capped:
                self._empty[iteration] = (
                    f"the model spent all {spent.completion} output tokens on hidden "
                    f"thinking and had not started the answer when it hit the "
                    f"{self.spec.max_tokens_per_call} per-call ceiling. Raise the ceiling, "
                    "or turn thinking off"
                )
            else:
                self._empty[iteration] = "the model returned an empty reply"

    def _cancellation_reason(self) -> str:
        """Why the run is stopping, in words; a neutral sentence when the
        predicate is a plain flag with no cause attached."""
        return stop_reason_of(self.should_stop) or CAUSE_TEXT[""]

    def _is_stopped(self) -> bool:
        """The stop flag itself, ignoring the bounded relaxation `finish` uses
        for one held-out evaluation: a relaxed evaluation must not make the run
        look un-stopped to everything else."""
        gate = self.should_stop
        if gate is None:
            return False
        return bool(getattr(gate, "is_set", gate)())

    def on_event(self, kind: str, payload: Dict[str, Any]) -> None:
        if kind == "selected":
            self.attempted += 1
            self.emit(events.selected(payload["parent_index"], payload["ancestors"]))
        elif kind == "seeded":
            seed_score = payload["metrics"].get(SCORE_KEY)
            if isinstance(seed_score, (int, float)) and math.isfinite(float(seed_score)):
                self._distinct_scores.add(round(float(seed_score), 6))
            # The seed's source goes into the same store an expansion's does.
            # Without it the detail view has no "before" to diff against, and
            # since almost every node's parent is the root, that meant every
            # diff in the run rendered as pure addition.
            seed_code = ""
            node = payload.get("node")
            if node is not None and getattr(node, "program", None) is not None:
                seed_code = getattr(node.program, "code", "") or ""
            seed_hash = self.store.put(self.spec.search_id, seed_code) if seed_code.strip() else None
            self.emit(events.seeded(
                0, payload["metrics"].get(SCORE_KEY),
                code_hash=seed_hash, code_chars=len(seed_code) or None,
            ))
        elif kind == "discarded":
            # A proposal the staleness filter threw away. It cost a model call
            # and produced no node, so a run that planned 20 expansions and made
            # 18 has these as the difference — and until this branch existed the
            # aggregator emitted the event and nobody listened, leaving the
            # shortfall on the panel with no explanation anywhere.
            self.discarded += 1
            self.emit(events.log(
                "warn",
                "a candidate was thrown away before it could be measured: the tree had moved "
                "on by the time it came back, so it was answering a question that no longer "
                f"had a place in the search ({str(payload.get('ops', {}).get('change_summary') or '').strip()[:120] or 'no summary'})",
            ))
        elif kind == "node":
            self._node(payload)
        elif kind == "swept":
            self._swept(payload)
        elif kind == "repaired":
            # An extra model call the user paid for, so it is said out loud. Not
            # whether it worked: the worker checks on one rollout shard and the
            # final draw is not checked at all, so the only measurement that
            # answers "did it land" is the node's own score on the gate, which
            # arrives with the next `expanded` event.
            #
            # "scored nothing", not "did not run": a candidate that runs and
            # gets every case wrong lands here just as often as one that raises.
            self.emit(events.log(
                "info",
                "a candidate scored nothing and was drawn again with its own error in hand "
                "(attempt %s): %s" % (payload.get("attempt", 1), payload.get("why", "")),
            ))

    def _node(self, payload: Dict[str, Any]) -> None:
        node: Node = payload["node"]
        metrics: Dict[str, Any] = payload["metrics"]
        raw_score = metrics.get(SCORE_KEY)
        if isinstance(raw_score, (int, float)) and math.isfinite(float(raw_score)):
            # Rounded, so float noise between two identical evaluations does
            # not read as two different scores.
            self._distinct_scores.add(round(float(raw_score), 6))
        ops: Dict[str, Any] = payload["ops"]
        code = str(ops.get("code") or "")
        iteration = int(ops.get("iteration") or 0)
        valid = bool(node.program.valid)
        code_hash = self.store.put(self.spec.search_id, code) if code.strip() else None

        with self._lock:
            # A stopped *model call* is known from its own sink; a stopped
            # *evaluation* is known from the domain's marker. Both are recorded
            # before this point, so no guessing from "the run is stopping" is
            # needed — and that guess is exactly what used to relabel a genuine
            # provider failure or a constraint violation as a cancellation.
            cancelled = self._cancelled.pop(iteration, "")
            empty = self._empty.pop(iteration, "")
            if not cancelled and not empty and is_cancelled(metrics):
                # The domain was stopped mid-evaluation and said so in the
                # metrics, which is how this survives the identity of the
                # domain being a closure.
                cancelled = cancelled_reason(metrics) or self._cancellation_reason()
            if empty:
                # A recorded call failure keeps its own classification even if
                # the run stops a moment later.
                cancelled = ""
            error = cancelled_text(cancelled) if cancelled else (empty or node.program.error)
            if cancelled:
                self._cancelled_nodes.add(node.index)
                self._cancelled_reasons[node.index] = cancelled
        if not valid and not cancelled:
            self.failures.append(error or "the candidate produced no score")
            self._record_provider_loss(empty)
        elif valid:
            self.scored += 1

        self.emit(events.expanded(
            node.index, node.parent_index, _depth(self.tree, node),
            metrics.get(SCORE_KEY) if valid else None, valid,
            change_summary=str(ops.get("change_summary") or "") or None,
            code_hash=code_hash, code_chars=len(code) or None,
            error=error or None, iteration=iteration,
            # Written down because it steered the search. A prior that moves
            # where the budget goes and leaves no trace is a run nobody can
            # explain afterwards.
            promise=node.promise,
        ))
        if valid:
            # The event's `criteria` is the documented normalised half, so a
            # criterion named `score` is published rather than filtered out;
            # `rawCriteria` carries the measurement behind it into the audit
            # record. Both numbers are the held-out one under PUCT: a node is
            # scored on the gate shards and ranked on that same score. Saying so
            # with two equal fields beats inventing a rollout figure that is not
            # measured.
            criteria = normalized_criteria(metrics)
            self.emit(events.evaluated(
                node.index, float(metrics[SCORE_KEY]), criteria,
                gate_score=float(metrics[SCORE_KEY]),
                rollout_score=float(metrics[SCORE_KEY]),
                raw_criteria=raw_measurements(metrics),
            ))
        self._sweep.append((node, metrics))

    def _swept(self, payload: Dict[str, Any]) -> None:
        best: Node = payload["best"]
        sweep, self._sweep = self._sweep, []
        cancelled_nodes = getattr(self, "_cancelled_nodes", set())
        cancelled_reasons = getattr(self, "_cancelled_reasons", {})
        for node, metrics in sweep:
            accepted = node.index == best.index and bool(payload.get("changed"))
            violated = metrics.get("violated")
            cancellation = (cancelled_reasons.get(node.index)
                            or (cancelled_reason(metrics) if is_cancelled(metrics) else ""))
            if node.program.valid:
                reason = "became the best node" if accepted else "did not beat the best node"
                category = None if accepted else "below-threshold"
            elif violated:
                # A veto is a measured refusal, not a stop: it keeps its own
                # classification even on a run that ended early.
                reason = node.program.error or "tripped a veto"
                category = "constraint-violated"
            elif cancellation:
                # Never measured, so never compared and never failed. Filing it
                # under `candidate-failed` is what made a budget stop look like
                # a search whose programs were all broken.
                reason = cancelled_text(cancellation)
                category = "cancelled"
            else:
                # Never reached the point of being compared, which is a different
                # problem from being compared and losing.
                reason = node.program.error or "the candidate did not run"
                category = "candidate-failed"
            self.emit(events.merged(
                node.index, accepted, reason,
                category=category,
                rejected_by=str(violated) if violated else None,
            ))
        # Absolute, never a delta: a replayed delta double-counts where a
        # replayed absolute does not. Cents stay 0 — this system has no price
        # table, and a fabricated number would be shown to the user as fact.
        self.emit(events.cost(self.usage.read(), 0, usage_unknown=self.usage.unknown))

    def note_outcome(self, outcome: Any, planned: int) -> None:
        """Say why the search stopped, when that is not "it ran out of budget".

        `stop_reason` and `retired_workers` come back on the framework's result
        and were being dropped. A run that ends early because every worker
        retired, or because a backend error killed it, is not the same event as
        one that spent its expansions — and told apart only here.

        The reason is recorded on `search_finished` unconditionally, including
        the ordinary ones this stays quiet about. Suppressing the log line for
        `max_iters` keeps a normal ending from reading like a fault; suppressing
        the *field* as well left a run that stopped at 8 of 20 expansions with
        no recoverable account of why, and the one number that would have
        explained it had been thrown away by this method.
        """
        if outcome is None:
            return
        reason = str(getattr(outcome, "stop_reason", "") or "")
        error = str(getattr(outcome, "error", "") or "")
        retired = int(getattr(outcome, "retired_workers", 0) or 0)
        done = len(self.tree.nodes) - 1  # the seed is not an expansion
        self._stop_reason = reason
        if self._is_stopped():
            # The framework counts rollouts, so a run the control plane stopped
            # on a token budget still calls its ending `max_iters`. That word is
            # the one the terminal event used to carry, and it hid the only fact
            # that mattered: which budget ran out. The gate knows.
            self._stop_reason = self._cancellation_reason()
        self._planned = planned

        if error:
            self.emit(events.log("warn", f"the search was ended by an error: {error[:300]}"))
        if retired:
            self.emit(events.log(
                "warn",
                f"{retired} workers dropped out partway through — their model calls failed "
                "often enough in a row that the framework stopped retrying them. This search "
                "will make noticeably fewer expansions than planned.",
            ))
        if 0 <= done < planned and self.discarded:
            # Said even when the framework's own stop reason is one of the dull
            # ones. `max_iters` names the budget, and on a run whose selections
            # all landed the budget was not the binding constraint — the
            # discarded proposals were, and pointing the reader at a budget knob
            # that was never the problem is worse than saying nothing.
            self.emit(events.log(
                "info",
                f"planned {planned} expansions, made {done}; {self.discarded} proposal(s) came "
                "back after the tree had moved on and were thrown away before they could be "
                "measured.",
            ))
        elif 0 <= done < planned and reason and reason not in ("max_iters", "max_calls"):
            self.emit(events.log(
                "info",
                f"planned {planned} expansions, made {done}; it stopped because {reason}.",
            ))

    def finish(self, status: str) -> None:
        if status == "succeeded" and len(self._distinct_scores) == 1 and len(self.tree.nodes) > 3:
            # Succeeded is a claim that the search searched. When every valid
            # candidate landed on the same number as the seed — watched a
            # Gaussian-integral run finish 9 nodes all at 0.6666667 — the run
            # walked blind: no candidate ever outranked another, selection had
            # nothing to select on, and "became the best node" was float noise. That is
            # a scoring problem, not a candidate problem, and it deserves to be
            # said before the status line frames the run as an achievement.
            self.emit(events.log(
                "warn",
                f"all {len(self.tree.nodes)} candidates scored the same "
                f"({next(iter(self._distinct_scores)):.4f}). The scoring is insensitive to "
                "these changes and the search got no signal at all — most likely the "
                "candidates do not implement the interface the evaluator calls, or the "
                "scoring only looks at a part none of them touched.",
            ))
        if status == "succeeded" and self.attempted and not self.scored:
            # Not "the search found nothing": nothing ever ran. Reporting that as
            # success sends the user looking at their scorecard for a fault that
            # is not there.
            status = "failed"
            common = max(set(self.failures), key=self.failures.count) if self.failures else "no reason given"
            self.emit(events.log(
                "error",
                f"none of the {self.attempted} expansions produced a candidate that ran; "
                f"the most common reason was: {common}",
            ))

        if self._is_stopped() and not self._stop_reason:
            # `finish` also runs on paths that never saw a framework outcome
            # (for example a stop during baseline seeding); the gate knows why.
            self._stop_reason = self._cancellation_reason()
        # A cancelled baseline leaves the tree unseeded: there is no root to
        # report or score, but the terminal event still has to close the run.
        best = self.tree.best() if self.tree.nodes else None
        test_score: Optional[float] = None
        gate_evidence: Optional[Dict[str, Any]] = None
        if (status != "failed" and best is not None and best.program.valid
                and self.domain.test_shards):
            test_score, gate_evidence, stopped = self._final_held_out(best)
            if stopped:
                # A stop that landed while the held-out evaluation was running.
                # The score may still be there (a budget stop's bounded retry
                # can produce it), but the search did not complete: saying
                # "succeeded" with the framework's own stop_reason would hide the
                # one fact that explains both the retry and the missing score.
                status = "stopped"
                self._stop_reason = stopped
        elif status != "failed" and best is not None and best.program.valid:
            # Said out loud rather than left to be inferred from a field that is
            # simply absent: a run that reserved no held-out cases cannot make a
            # claim about improvement, and that is different from a claim that
            # failed.
            self.emit(events.log(
                "info",
                "this run reserved no test shards, so its held-out score has no "
                "baseline to be paired against and no evidence of improvement "
                "is reported",
            ))

        # The terminal total, so the run record carries this run's final spend
        # and its completeness. A failed call can land after the last sweep, and
        # without this event that last `usageUnknown` never reaches run.json.
        self.emit(events.cost(self.usage.read(), 0, usage_unknown=self.usage.unknown))
        self.emit(events.search_finished(
            status,
            best.index if best is not None and best.program.valid else None,
            len(self.tree.nodes),
            best_test_score=test_score,
            gate_evidence=gate_evidence,
            stop_reason=self._stop_reason,
            expansions_planned=self._planned,
            # The real denominator for "did every attempt fail": slots the tree
            # actually selected for a model call, which is fewer than planned
            # when a budget stop ends the loop early (#1669 review F7).
            attempts=self.attempted,
            dropped_expansions=self.dropped_expansions,
            dropped_reasons=self.dropped_reasons,
        ))
        log.info("run %s finished: status=%s nodes=%d best=%s",
                 self.spec.search_id, status, len(self.tree.nodes),
                 best.index if best is not None else None)

    def _final_held_out(
        self, best: Node,
    ) -> Tuple[Optional[float], Optional[Dict[str, Any]], str]:
        """The winner's held-out score, or an honest absence and its reason.

        Three things can happen here, and only one of them is a candidate
        failure.

        A **token or cost budget** that ran out has already paid for this
        candidate. One bounded evaluation on the held-out shards spends wall
        time and no tokens, and its result is the only number in the run the
        search never optimised against — dropping it is how a search that spent
        its budget ends up with no evidence about the programs it built. So it
        runs, with the budget stop lifted for this thread only (workers abandoned
        by the same stop must stay abandoned) and with the domain's own execution
        timeout as the bound.

        A stop that arrives **during** that evaluation — after the run's own
        loop had already finished — cancels it. For a budget cause one bounded
        retry inside the same lifted window is still allowed; for a user stop, a
        wall-clock limit or an unknown cause there is no retry. Either way the
        answer is "not evaluated", never "failed": nothing about the program was
        established, and reporting it as a failure is what lost this run's
        evidence in the first place.

        Only an evaluation that actually ran and came back invalid is a
        candidate failure, and only that path says so.
        """
        reason = self._cancellation_reason()
        if self._is_stopped() and not stop_allows_finalization(self.should_stop):
            # Stopped before the finalization could start at all.
            self._note_not_evaluated(reason)
            return None, None, reason

        # A budget stop that has already fired still permits the one bounded
        # evaluation; the lift is thread-local so nothing else resumes.
        relaxed = self._is_stopped()
        stopped = ""
        for attempt in (1, 2):
            context = relax_stop(self.should_stop) if relaxed else nullcontext()
            try:
                with context:
                    valid, metrics, error = self.domain.evaluate(
                        best.program.code, self.domain.test_shards)
                    if valid:
                        # Paired evidence reads the starting program on these
                        # shards too, so it belongs in the same bounded window.
                        return (float(metrics[SCORE_KEY]),
                                self._paired_gate_evidence(metrics), stopped)
            except Exception:  # noqa: BLE001 - split below: a stop is not a fault
                # A stop that was already recorded still owns this outcome: the
                # retry blew up, but the evaluation never happened either, and
                # the run has to say so rather than settle "succeeded" with no
                # score and the framework's own `rounds`.
                recorded = stopped or (self._cancellation_reason() if self._is_stopped() else "")
                if not recorded:
                    # Nothing was stopped here, so an evaluation that cannot run
                    # is a fault in the run — the previous behaviour, and the
                    # one that surfaces it instead of hiding it behind a
                    # successful status with no evidence.
                    raise
                self._note_not_evaluated(recorded)
                return None, None, recorded

            # The domain's own marker is the signal. A domain that reported a
            # genuine invalid result — no marker — is a candidate failure even if
            # the run stopped a moment earlier, and it is not retried: retrying
            # would relabel a measured failure as "unevaluated".
            marked = cancelled_reason(metrics) if is_cancelled(metrics) else ""
            if not marked and self._is_stopped() and not str(error or "").strip():
                # Stopped, and the domain said nothing at all about this
                # candidate: there is no result to call a failure.
                marked = self._cancellation_reason()
            if not marked:
                # An evaluation that really ran and did not pass. The only path
                # on which this sentence is true.
                self.emit(events.log(
                    "warn", f"the best candidate failed on the test shards: {error}",
                ))
                return None, None, ""

            if attempt == 1 and stop_allows_finalization(self.should_stop):
                # The budget stop landed mid-evaluation: one bounded retry, with
                # the stop lifted for this thread. Anything else is obeyed now.
                stopped = marked
                relaxed = True
                continue
            self._note_not_evaluated(marked)
            return None, None, marked

        reason = self._cancellation_reason()
        self._note_not_evaluated(reason)
        return None, None, reason

    def _note_not_evaluated(self, reason: str) -> None:
        """One sentence, used by every path that has no held-out score."""
        self.emit(events.log(
            "warn",
            f"the best candidate was {cancelled_text(reason)}; no held-out score is "
            "reported. This is an unevaluated candidate, not a candidate that failed",
        ))

    def _paired_gate_evidence(
        self, candidate_metrics: Mapping[str, Any],
    ) -> Optional[Dict[str, Any]]:
        """The baseline on the same held-out cases as the winner, paired.

        `bestTestScore` alone is one evaluation of one program. The claim it is
        printed as -- "the search made progress it did not optimise against" --
        needs the starting program measured on those same cases, so the
        difference is a paired one rather than two runs of different splits.

        Every failure to get there is reported rather than papered over: an
        absent field says "the gate could not tell", while a field filled with
        zeros would say "the gate looked and found nothing", and those send the
        user to different places.
        """
        candidate_cases = candidate_metrics.get("caseResults")
        if not isinstance(candidate_cases, Mapping) or not candidate_cases:
            # Expected outside the test-gated mode: a dataset metric reports a
            # score per shard, not an outcome per case, so there is nothing to
            # pair. Said anyway, because a silently missing field is the thing
            # this field exists to stop.
            self.emit(events.log(
                "info",
                "this gate reports no per-case results, so its held-out score has no "
                "baseline to be paired against and no evidence of improvement is reported",
            ))
            return None
        # The tree's root program is the starting point the search actually
        # ranked everything against, which is the baseline this claim is about.
        try:
            valid, metrics, error = self.domain.evaluate(
                self.tree.root().program.code, self.domain.test_shards)
        except Exception as failure:  # noqa: BLE001 - see below
            # A test gate raises rather than returning invalid when it cannot
            # produce a report (no JUnit XML, a setup command that failed,
            # unparsable output). That is a missing half of the pairing, not a
            # failed search: the run already finished, and letting it escape
            # would make server.py send `search_finished("failed", None, 0)`
            # for a search that completed and has a real held-out score.
            self.emit(events.log(
                "warn",
                "the starting program could not be scored on the same test shards as the "
                f"winner, so there is no paired evidence of improvement: {str(failure)[:300]}",
            ))
            return None
        if not valid:
            self.emit(events.log(
                "warn",
                "the starting program could not be scored on the same test shards as the "
                f"winner, so there is no paired evidence of improvement: {error}",
            ))
            return None
        baseline_cases = metrics.get("caseResults")
        if not isinstance(baseline_cases, Mapping) or not baseline_cases:
            self.emit(events.log(
                "warn",
                "the starting program's evaluation on the test shards carried no per-case "
                "results, so there is no paired evidence of improvement",
            ))
            return None
        return paired_evidence(baseline_cases, candidate_cases)


# --- Refusals and wiring helpers ---------------------------------------------


def _refuse_unrunnable(spec: RunSpec) -> None:
    if spec.resume_from_sequence:
        raise _Refusal(
            "a PUCT search cannot be resumed yet: the tree would have to be rebuilt from "
            "the event log first, or new nodes reuse indices that are already taken and one "
            "index in the graph ends up with two different contents"
        )
    if not spec.scorecard:
        raise _Refusal("this search was given no scorecard, so there is no way to tell candidates apart")
    # Before the search starts, alongside the other configuration faults, so a
    # bad number is a refusal rather than a run that begins and then dies.
    try:
        _prior_exponent(spec.options)
    except ValueError as error:
        raise _Refusal(str(error)) from error
    for criterion in spec.scorecard.get("criteria") or []:
        kind = (criterion.get("normalize") or {}).get("kind")
        if kind not in KNOWN_NORMALIZE:
            raise _Refusal(
                f"criterion \"{criterion.get('name', criterion.get('id'))}\" uses the "
                f"normalisation {kind!r}, which this side does not know; supported are "
                f"{sorted(KNOWN_NORMALIZE)}"
            )
    if _mode_of(spec) == "llm_judge":
        # Nothing is executed, so neither the scientific stack nor the sandbox
        # is needed. Demanding them would refuse exactly the runs this mode
        # exists for — a prompt, an abstract, a protocol.
        if not spec.rubric.strip():
            raise _Refusal("this scorecard is graded by a model but was given no rubric")
        return
    if _mode_of(spec) == "npu_job":
        # The Runner executes this. The local sandbox is not a substitute, and
        # an unnamed edit surface would make the search a free rewrite.
        direction = spec.scorecard.get("direction")
        editable = direction.get("editable") if isinstance(direction, dict) else None
        if not isinstance(editable, list) or not editable:
            raise _Refusal(
                "an NPU search has to name the editable fields; it does not freely rewrite the program"
            )
        from .npu_job import NpuJobError, npu_client_from_spec

        try:
            npu_client_from_spec(spec.options, spec.candidate_timeout_seconds)
        except NpuJobError as error:
            raise _Refusal(str(error)) from error
        return
    if spec.packages:
        # Before anything is measured, and refused rather than warned about: a
        # run whose candidates were promised a library and did not get it fails
        # every expansion with ModuleNotFoundError and reads as a model that
        # cannot write code.
        from .provision import ProvisionError, ensure

        try:
            installed, _note = ensure(spec.packages)
        except ProvisionError as error:
            raise _Refusal(str(error)) from error
        if installed:
            log.info("run %s provisioned %s", spec.search_id, ", ".join(installed))
    if _mode_of(spec) == "custom_script" and not spec.script.strip():
        # Said here rather than at the first expansion: every candidate would
        # fail identically, and a search that reports twelve failed candidates
        # sends the user reading candidates for a fault in the configuration.
        raise _Refusal("this scorecard is scored by an evaluator script but was given none")
    missing = missing_candidate_runtime()
    if missing:
        raise _Refusal(
            f"the sidecar is missing the candidate runtime: {', '.join(missing)}. "
            "The AST gate lets candidates import them, so without them every candidate "
            "fails. Run `uv sync --extra candidates` in services/evolve"
        )


def _load(spec: RunSpec) -> Dataset:
    try:
        return load_dataset(spec.dataset_dir or None, spec.scorecard)
    except DatasetError as error:
        raise _Refusal(str(error)) from error


def _split_of(spec: RunSpec) -> Dict[str, int]:
    """The scorecard's shard counts.

    A judged search stages nothing, so its shard counts live only here — and a
    shard there is one independent grading rather than a group of rows. Reading
    them from the card keeps one source for both modes.
    """
    for criterion in spec.scorecard.get("criteria") or []:
        split = (criterion.get("measure") or {}).get("split")
        if isinstance(split, dict):
            return {
                "gate": int(split.get("gateShards") or 0),
                "rollout": int(split.get("rolloutShards") or 0),
            }
    return {"gate": 0, "rollout": 0}


def _stages_rows(mode: str) -> bool:
    """Whether this mode's shards are rows the control plane staged.

    One predicate rather than a list of modes repeated at each site. It was a
    list, and adding the fourth mode missed two of the three copies: the run
    started, reported "only 0 usable shards", and failed before its first candidate —
    because it had asked an empty dataset how many shards existed. Every other
    mode's shards come from the card, and what a shard *is* differs per mode
    (one grading, a set of test ids, whatever the evaluator slices) — which is
    exactly why counting them from a directory of rows is wrong for all of them.
    """
    return mode == "dataset_metric"


def _group_tasks(spec: RunSpec) -> List[Any]:
    """Rollout groups first, gate groups last.

    Same positional rule as the measured mode, and for the same reason: the
    engine splits its task list by position, so this ordering is what makes its
    held-out set exactly the groups that decide. A "group" is a repeated grading
    for a judged card and a set of test ids for a test-gated one — the same
    three-way split with a different unit.
    """
    from agentdescent.evolution import Task

    if _mode_of(spec) == "npu_job":
        # The search library refuses fewer than four tasks, and a hold-out
        # fraction of 0 or 1. The domain scores a program once and reuses that
        # result, so these four ids do not mean four trips to the card.
        return [
            Task(id=f"{spec.search_id}:npu-{index}", prompt="npu", meta={"shard": index})
            for index in range(4)
        ]

    counts = _case_groups(spec) if _mode_of(spec) == "test_gate" else _split_of(spec)
    total = counts["rollout"] + counts["gate"]
    if counts["gate"] < 4:
        raise _Refusal(
            f"the hold-out needs at least 4 groups to tell an improvement from noise; "
            f"this card allots {counts['gate']}"
        )
    return [
        Task(id=f"{spec.search_id}:group-{index}", prompt=f"group {index}",
             meta={"shard": index})
        for index in range(total)
    ]


def _tasks(dataset: Dataset, search_id: str) -> List[Any]:
    """Rollout shards first, gate shards last.

    The engine splits by **position** — the last `held_out_frac` of the sequence
    is held out, in the order given — so this ordering plus `_held_out_frac` is
    what makes the engine's held-out set exactly the scorecard's gate shards,
    rather than an arbitrary fraction of them.
    """
    from agentdescent.evolution import Task

    ordered: List[Any] = []
    for role in (ROLLOUT, GATE):
        for shard in shard_indices(dataset, role):
            ordered.append(Task(
                id=f"{search_id}:shard-{shard}",
                prompt=f"evaluate this program on shard {shard}",
                meta={"shard": shard},
            ))
    if len(ordered) < 4:
        raise _Refusal(
            f"this search has only {len(ordered)} usable shards; the acceptance gate needs "
            f"at least 4 to tell an improvement from noise"
        )
    return ordered


def _group_held_out_frac(spec: RunSpec) -> float:
    if _mode_of(spec) == "npu_job":
        # One of the four ids is held out. The fraction has to sit strictly
        # between 0 and 1 or the search library will not start.
        return 0.25
    counts = _case_groups(spec) if _mode_of(spec) == "test_gate" else _split_of(spec)
    total = counts["rollout"] + counts["gate"]
    if not counts["gate"] or not total:
        raise _Refusal("this scorecard allots no hold-out groups, so there is no acceptance gate")
    return counts["gate"] / total


def _held_out_frac(dataset: Dataset) -> float:
    gate = len(shard_indices(dataset, GATE))
    total = len(shard_indices(dataset, ROLLOUT)) + gate
    if not gate or not total:
        raise _Refusal("the staged dataset has no gate shards, so there is no acceptance gate")
    return gate / total


def _mode_of(spec: RunSpec) -> str:
    """The scorecard's measurement kind. One card, one mode — a mixed card is
    refused up front rather than half-measured."""
    criteria = spec.scorecard.get("criteria") or []
    kinds = {str((c.get("measure") or {}).get("kind") or "") for c in criteria}
    if len(kinds) > 1:
        raise _Refusal(
            f"one scorecard mixes the measurement kinds {sorted(kinds)}; this engine does "
            f"one at a time"
        )
    return next(iter(kinds), "dataset_metric")


def _entrypoint_of(spec: RunSpec) -> str:
    for criterion in spec.scorecard.get("criteria") or []:
        entry = (criterion.get("measure") or {}).get("entrypoint")
        if isinstance(entry, list) and entry:
            return str(entry[0])
    return ""


def _case_groups(spec: RunSpec) -> Dict[str, int]:
    for criterion in spec.scorecard.get("criteria") or []:
        split = (criterion.get("measure") or {}).get("caseSplit")
        if isinstance(split, dict):
            return {
                "gate": int(split.get("gateGroups") or 0),
                "rollout": int(split.get("rolloutGroups") or 0),
            }
    return {"gate": 0, "rollout": 0}


def _scale_of(spec: RunSpec) -> Dict[str, Any]:
    for criterion in spec.scorecard.get("criteria") or []:
        scale = (criterion.get("measure") or {}).get("scale")
        if isinstance(scale, dict):
            return scale
    return {"max": 10, "min": 0}


def _judge_spec(spec: RunSpec) -> RunSpec:
    """The same run, pointed at the judge's own proxy token.

    A separate token because the proxy pins the model to the token — which is
    what stops a caller choosing what it is billed for — so the grader cannot
    borrow the mutator's.
    """
    from dataclasses import replace

    if not spec.judge_url or not spec.judge_token:
        raise _Refusal("this scorecard is graded by a model, but this search was given no access to one")
    return replace(spec, llm_url=spec.judge_url, llm_token=spec.judge_token, thinking="enabled", thinking_effort="low")


def _mode(spec: RunSpec) -> str:
    mode = str(spec.options.get("mode") or ("async" if spec.workers > 1 else "serial"))
    if mode not in ("async", "serial", "sync"):
        raise _Refusal(f"unknown search mode {mode!r}; the choices are serial / sync / async")
    return mode


def _prior_exponent(options: Dict[str, Any]) -> float:
    """``options["prior_exponent"]``: how sharply the model's rating bends P(s,a).

    ``0.0`` is upstream — a uniform ``1/N`` for every node, to the
    floating-point bit — and is what an unset option means, so a run that says
    nothing about the prior is the search upstream ships.

    The power is the point rather than a knob for its own sake. Upstream's own
    arithmetic: with a prior proportional to the rating, a candidate rated 8
    against a mean of 5.5 gets 1.45x the exploration term and a dead end rated 2
    still gets 0.36x. Squared, those become 2.12x and 0.13x — the difference
    between widening exploration and *aiming* it.
    """
    raw = options.get("prior_exponent")
    if raw is None:
        return 0.0
    try:
        value = float(raw)
    except (TypeError, ValueError) as error:
        raise ValueError(f"prior_exponent must be a number, got {raw!r}") from error
    if not math.isfinite(value) or value < 0.0:
        raise ValueError(f"prior_exponent must be a non-negative number, got {value!r}")
    return value


def _rollout_shards(dataset: Dataset, spec: RunSpec, mode: str) -> Tuple[int, ...]:
    """What the worker's fix-it check may read: the rollout split, never the gate.

    One shard is enough and one is what it takes: the question is "does this
    candidate work at all", not "how well", and every extra shard is time on a
    worker that could be drawing the next candidate instead.
    """
    if _stages_rows(mode):
        shards = shard_indices(dataset, ROLLOUT)
    else:
        counts = _case_groups(spec) if mode == "test_gate" else _split_of(spec)
        shards = tuple(range(int(counts["rollout"])))
    return tuple(shards[:1])


def _rollout_check(
    domain: Any, shards: Tuple[int, ...],
) -> Optional[Callable[[str], Tuple[bool, Dict[str, Any], str]]]:
    """`code -> (valid, metrics, error)` on a rollout shard, or nothing.

    Absent when there is no rollout shard to spare, which turns the fix-it loop
    off rather than letting it fall back to the gate — a loop that cannot check
    without reading the deciding split should not run at all.
    """
    if not shards:
        return None

    def check(code: str) -> Tuple[bool, Dict[str, Any], str]:
        return domain.evaluate(code, shards)

    return check


def _depth(tree: PuctTree, node: Node) -> int:
    depth, cursor = 0, node
    while cursor.parent_index is not None:
        cursor = tree.nodes[cursor.parent_index]
        depth += 1
    return depth


def _default_completion(
    spec: RunSpec,
    on_usage: Optional[Callable[[CompletionUsage], None]],
    should_stop: Callable[[], bool],
) -> Callable[..., str]:
    """The mutation call, built once per run.

    The shared completion client retries transient HTTP failures under the
    stop gate. It never retries a completed empty or capped reply.
    """
    return completion_for(
        spec.llm_url, spec.llm_token,
        max_tokens=spec.max_tokens_per_call,
        thinking=spec.thinking or None,
        thinking_effort=spec.thinking_effort or None,
        timeout=float(spec.options.get("completion_timeout", 900.0)),
        on_usage=on_usage,
        should_stop=should_stop,
    )
