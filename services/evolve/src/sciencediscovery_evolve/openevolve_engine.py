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

"""The OpenEvolve search, using the same Domain interface as PUCT.

Mirrors ``puct_engine.py``: same Domain selection (scorecard / test_gate /
custom_script / llm_judge), same ``_Reporter`` event stream, same
``_refuse_unrunnable`` checks. The only difference is ``OpenEvolveArchive``
(MAP-Elites + islands + ring migration) instead of ``PuctTree`` (flat-PUCT).

Both algorithms share the four scoring modes through the Domain seam — exactly
as issue #43 requires: "四种评分模式共用 Domain 接缝，与算法解耦。"
"""

from __future__ import annotations

import math
import os
import tempfile
import threading
from contextlib import nullcontext
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from . import events
from .candidates import CandidateStore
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
from .completion import CompletionUnavailable, CompletionUsage, completion_for, dispatched
from .engine import RunSpec
from .measurement import Dataset, missing_candidate_runtime
from .events import Emit, finite
from .logging_config import get_logger
from .outcome import SCORE_KEY, normalized_criteria, raw_measurements
from .vendor.openevolve import (
    OpenEvolveAggregator,
    OpenEvolveArchive,
    OpenEvolveStrategy,
    make_propose,
    make_run,
    make_reward,
)

log = get_logger("openevolve")

_MAX_SECONDS = 24 * 3600.0
_SHUTDOWN_GRACE = 120.0


class _Refusal(RuntimeError):
    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.message = message


class _Usage:
    def __init__(self) -> None:
        from agentdescent.agents import Usage

        self.totals = Usage()
        self._per_expansion: Dict[int, CompletionUsage] = {}
        self._unknown = False
        self._lock = threading.Lock()

    def add(self, iteration: int, usage: CompletionUsage) -> None:
        self.totals.record(
            completion_tokens=usage.completion,
            prompt_tokens=max(0, usage.total - usage.completion),
        )
        with self._lock:
            self._per_expansion[iteration] = usage

    def mark_unknown(self) -> None:
        """A call may have been paid for without reporting what it cost.

        Never cleared: a later successful call cannot recover an earlier
        call's usage, so clearing it would turn a lower bound back into a
        claim of an exact total.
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


class OpenEvolveEngine:
    """One search: seed, expand N times, report the winner.

    Uses the same Domain interface as PUCT — the four scoring modes
    (scorecard / test_gate / custom_script / llm_judge) are selected the same
    way, and only the algorithm state (OpenEvolveArchive instead of PuctTree)
    differs.
    """

    name = "openevolve"
    requires_sandbox = True

    def __init__(
        self,
        *,
        completion_factory: Optional[Callable[..., Callable[[str], str]]] = None,
        store_root: Optional[Path] = None,
    ) -> None:
        self._completion_factory = completion_factory or _default_completion
        self._store_root = store_root or Path(
            os.environ.get("SCIENCE_AGENT_EVOLVE_CANDIDATE_DIR")
            or Path(os.environ.get("SCIENCE_AGENT_DATA_DIR") or "data") / "evolve-candidates"
        )

    def run(self, spec: RunSpec, emit: Emit, should_stop: Callable[[], bool]) -> None:
        try:
            _refuse_unrunnable(spec)
            from .puct_engine import _mode_of, _load
            dataset = _load(spec) if _stages_rows(_mode_of(spec)) else Dataset(())
        except _Refusal as refusal:
            emit(events.log("error", refusal.message))
            emit(events.search_finished("failed", None, 0))
            log.warning("run %s refused: %s", spec.search_id, refusal.message)
            return

        emit(events.search_started(spec.algorithm, spec.scorecard_hash))
        if spec.workers > 1 and _mode(spec) == "serial":
            emit(events.log("warn", f"this search asked for {spec.workers} workers but mode is serial"))

        with tempfile.TemporaryDirectory(prefix=f"openevolve-ledger-{spec.search_id}-") as repo:
            try:
                self._search(spec, dataset, Path(repo), emit, should_stop)
            except _Refusal as refusal:
                emit(events.log("error", refusal.message))
                emit(events.search_finished("failed", None, 0))
                log.warning("run %s failed: %s", spec.search_id, refusal.message)

    def _search(
        self,
        spec: RunSpec,
        dataset: Any,
        repo: Path,
        emit: Emit,
        should_stop: Callable[[], bool],
    ) -> None:
        from agentdescent.evolution import evolve
        from agentdescent.async_evolve import async_evolve
        from agentdescent.staleness import get_policy

        from .directed_memory import EditMemory, guard_archive, guard_evaluate, redraw_known, watch_events

        # --- Domain selection: same as PUCT ---
        from .puct_engine import (
            _mode_of, _default_completion, _judge_spec, _scale_of,
            _tasks, _group_tasks, _stages_rows, _held_out_frac,
            _group_held_out_frac, _entrypoint_of,
        )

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
            from .judge_domain import GRADING_CONCURRENCY, grader, judge_domain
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
            from .scorecard_domain import scorecard_domain
            domain = scorecard_domain(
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
        # --- Algorithm state: OpenEvolveArchive instead of PuctTree ---
        archive = OpenEvolveArchive(
            archive_size=int(spec.options.get("archive_size", 20)),
            num_islands=int(spec.options.get("islands", 3)),
            feature_bins=int(spec.options.get("feature_bins", 4)),
            exploitation_ratio=float(spec.options.get("exploitation_ratio", 0.7)),
            migration_interval=int(spec.options.get("migration_interval", 4)),
            max_code_length=int(spec.options.get("max_code_length", 20_000)),
            rng_seed=int(spec.options.get("seed", 0) or 0),
            candidate_limit=spec.expansions,
        )
        if isinstance(direction, dict) and direction.get("editable"):
            guard_archive(archive, memory)
        strategy = OpenEvolveStrategy(domain)
        store = CandidateStore(self._store_root)
        usage = _Usage()
        reporter = _Reporter(spec, archive, domain, store, usage, emit, should_stop)
        archive.on_event = reporter.on_event

        complete = self._model_call(spec, reporter, should_stop)
        if isinstance(direction, dict) and direction.get("editable"):
            complete = redraw_known(
                complete, memory, lambda message: reporter.emit(events.log("info", message)),
                direction=direction,
            )
        tasks = (_tasks(dataset, spec.search_id) if _stages_rows(mode)
                 else _group_tasks(spec))

        artifact_id = "openevolve-" + "".join(
            char if char.isalnum() or char in "_.-" else "-" for char in spec.search_id
        )

        def factory(ledger: Any, verifier: Any, audit: Any, config: Any, policy: Any) -> Any:
            aggregator = OpenEvolveAggregator(
                ledger, verifier, archive, config, policy,
                domain=domain, artifact_id=artifact_id, on_event=reporter.on_event,
            )
            if isinstance(direction, dict) and direction.get("editable"):
                aggregator.on_event = watch_events(
                    aggregator.on_event, lambda level, message: reporter.emit(events.log(level, message)), memory,
                )
            aggregator.seed()
            # The raw measurements, not the aggregate: `relative_to_baseline`
            # divides by these, and a criterion literally named `score` is here
            # under its own id even though the flat dict's `score` is the
            # aggregate.
            baseline.update(raw_measurements(archive.best().metrics))
            return aggregator

        common: Dict[str, Any] = {
            "aggregator_factory": factory,
            "artifact_id": artifact_id,
            "blast_radius": 0.6,
            "held_out_frac": (_held_out_frac(dataset) if _stages_rows(mode)
                              else _group_held_out_frac(spec)),
            "n_workers": max(1, min(spec.workers, spec.expansions)),
            "propose": make_propose(archive, complete, domain, on_event=reporter.on_event),
            "repo_path": str(repo),
            "run": make_run(domain),
            "eval_concurrency": max(1, min(spec.workers, spec.expansions)),
            # Never skip a rollout as solved, as in the PUCT engine: a shard is a measurement of one
            # program, not a task to finish. Measured: the first candidate scored 1.0, every later
            # rollout counted as solved and proposed nothing, and a run planned for 4 expansions made 1.
            "solved_threshold": 2.0,
            # The scorecard's own solvedThreshold ends the whole run, as in the PUCT
            # engine, and separately from `solved_threshold`: this is the framework's
            # target stop, read against the archive's best held-out reward.
            "target_reward": float(spec.scorecard.get("solvedThreshold") or 0.999),
            "self_verify": False,
            "strategy": strategy,
            "usage": None,
        }

        mode_str = _mode(spec)
        reward = make_reward(domain)
        staleness_policy = get_policy(str(spec.options.get("staleness", "full")))
        try:
            outcome = None
            if mode_str == "async":
                outcome = async_evolve(
                    tasks, reward,
                    async_ratio=int(spec.options.get("async_ratio", 1)),
                    max_iters=spec.expansions,
                    max_seconds=_MAX_SECONDS,
                    shutdown_grace=_SHUTDOWN_GRACE,
                    staleness_policy=staleness_policy,
                    **common,
                )
            else:
                outcome = evolve(
                    tasks, reward,
                    rounds=max(1, spec.expansions // max(1, common["n_workers"])),
                    max_concurrency=1 if mode_str == "serial" else common["n_workers"],
                    max_seconds=_MAX_SECONDS,
                    staleness_policy=staleness_policy,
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
            raise _Refusal(str(error)) from error

        reporter.note_outcome(outcome, spec.expansions)
        reporter.finish("stopped" if should_stop() else "succeeded")

    def _model_call(
        self,
        spec: RunSpec,
        reporter: "_Reporter",
        should_stop: Callable[[], bool],
    ) -> Callable[[str, int], Tuple[str, str]]:
        try:
            complete = self._completion_factory(spec, None, should_stop)
        except CompletionUnavailable as error:
            raise _Refusal(f"this search has no model access: {error}") from error

        def call(prompt: str, iteration: int) -> Tuple[str, str]:
            if should_stop():
                archive = reporter.archive
                if archive is not None:
                    archive.candidate_limit = 0
                # Nothing was asked, so nothing failed. Without this the empty
                # reply below becomes "the model returned an empty reply", and
                # the node is filed as a candidate that did not run (#1468).
                reporter.note_cancelled(iteration)
                return "", ""

            # HTTP retry policy is shared with PUCT in completion_for. A valid
            # empty/capped reply must not be paid for again unchanged here.
            reported = False

            def note(spent: CompletionUsage) -> None:
                nonlocal reported
                reported = True
                reporter.note_usage(iteration, spent)

            reply = complete(prompt, note,
                             lambda reason: reporter.note_failure(iteration, reason),
                             lambda reason: reporter.note_cancelled(iteration, reason))
            if not reported and dispatched(reply):
                # The call failed, was abandoned mid-flight, or came back
                # without a `usage` object. The reported total is a lower
                # bound from here on, not an exact zero. A pre-flight stop
                # (`dispatched` false) never sent a request and keeps the
                # total known.
                reporter.usage.mark_unknown()
            code, summary = extract_program_reply(reply)
            if not code.strip():
                reporter.note_empty(iteration)
            return code, summary

        return call


# --- Turning the search into the event stream --------------------------------


class _Reporter:
    """The search's events, mirroring ``puct_engine._Reporter``.

    Uses the same Domain interface: ``domain.test_shards`` and ``domain.evaluate``
    for the final test score, ``SCORE_KEY`` for the score field name.
    """

    def __init__(
        self,
        spec: RunSpec,
        archive: Optional[OpenEvolveArchive],
        domain: Any,
        store: CandidateStore,
        usage: _Usage,
        emit: Emit,
        should_stop: Optional[Callable[[], bool]] = None,
    ) -> None:
        self.spec = spec
        self.archive = archive
        self.domain = domain
        self.store = store
        self.usage = usage
        self.emit = emit
        self.attempted = 0
        self.scored = 0
        self._distinct_scores: set = set()
        self.failures: List[str] = []
        self._empty: Dict[int, str] = {}
        self._inspiration_by_iteration: Dict[int, Optional[int]] = {}
        # The selected parent of each attempt, kept so a failed or empty call can
        # still report where in the tree it would have sat. Not the iteration:
        # that is the attempt ordinal, which OpenEvolve's archive does not order
        # by parentage.
        self._parent_id_by_iteration: Dict[int, Optional[str]] = {}
        # Recorded from the framework's outcome and carried on `search_finished`,
        # as the PUCT reporter does: a run that stopped at 1 of 8 expansions
        # because it reached the scorecard's threshold and one that stopped
        # because a worker died are not the same event, and this is the only
        # place that knows which.
        self._stop_reason = ""
        self._planned = spec.expansions
        # Why the run is ending travels on the gate: a token budget and a person
        # pressing stop want opposite things from `finish`, and the framework's
        # own `stop_reason` cannot tell them apart.
        self.should_stop = should_stop
        #: Calls abandoned by a stop, and the nodes they produced. Kept out of
        #: `_empty` and out of `failures` on purpose: the call produced nothing
        #: and nothing about it failed.
        self._cancelled: Dict[int, str] = {}
        self._cancelled_nodes: set[int] = set()
        self._cancelled_reasons: Dict[int, str] = {}
        self._lock = threading.Lock()

    def note_usage(self, iteration: int, spent: CompletionUsage) -> None:
        # Failed and non-winning candidates still spend tokens. Publish every
        # reported completion so the control plane can enforce the total cap.
        with self._lock:
            self.usage.add(iteration, spent)
            self.emit(events.cost(self.usage.read(), 0,
                                  usage_unknown=self.usage.unknown))

    def note_failure(self, iteration: int, reason: str) -> None:
        """The call itself did not come back. Emit once; skip if already emitted."""
        with self._lock:
            if iteration in self._empty:
                return
            self._empty[iteration] = f"this call did not return: {reason}"
        self.emit(events.expanded(
            iteration, None, self._attempt_depth(iteration), None, False,
            error=f"model call failed: {reason}",
            iteration=iteration,
        ))

    def note_cancelled(self, iteration: int, reason: str = "") -> None:
        """The call was abandoned because the run was stopped.

        A third outcome next to "the model answered" and "the call failed":
        nothing came back and nothing failed. Recorded here so `_node` does not
        have to infer it from an empty string, which is how a budget stop was
        reported as a model that had nothing to say (#1468).
        """
        with self._lock:
            self._cancelled.setdefault(
                iteration, str(reason or "").strip() or self._cancellation_reason(),
            )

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

    def note_empty(self, iteration: int) -> None:
        """Empty reply. Emit once; skip if note_failure already emitted."""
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
            spent = self.usage.of(iteration)
            if spent is not None and spent.capped:
                reasoning = (f", including {spent.reasoning} reported reasoning tokens"
                             if spent.reasoning is not None else "")
                self._empty[iteration] = (
                    f"the model returned no candidate code after using {spent.completion} output tokens"
                    f"{reasoning}, reaching the per-call ceiling of {self.spec.max_tokens_per_call}"
                )
            else:
                self._empty[iteration] = "the model returned an empty reply"
        self.emit(events.expanded(
            iteration, None, self._attempt_depth(iteration), None, False,
            error=self._empty[iteration],
            iteration=iteration,
        ))

    def on_event(self, kind: str, payload: Dict[str, Any]) -> None:
        if kind == "selected":
            iteration = payload["iteration"]
            parent_id = payload.get("parent_id")
            inspiration_id = payload.get("inspiration_id")
            inspiration_iteration: Optional[int] = None
            if inspiration_id and self.archive is not None:
                inspiration_program = self.archive.programs.get(inspiration_id)
                if inspiration_program is not None:
                    inspiration_iteration = inspiration_program.iteration
            with self._lock:
                self.attempted += 1
                self._inspiration_by_iteration[iteration] = inspiration_iteration
                self._parent_id_by_iteration[iteration] = parent_id
            self.emit(events.selected(iteration, []))
        elif kind == "seeded":
            metrics = payload.get("metrics", {})
            seed_score = metrics.get(SCORE_KEY)
            if isinstance(seed_score, (int, float)) and finite(float(seed_score)) is not None:
                self._distinct_scores.add(round(float(seed_score), 6))
            self.emit(events.seeded(0, seed_score))
        elif kind == "node":
            self._node(payload)
        elif kind == "best":
            self._best(payload)
        elif kind == "inserted":
            self.emit(events.inserted(
                payload["node_index"],
                payload["complexity_bin"],
                payload["diversity_bin"],
                payload["island"],
                payload["via"],
            ))
        elif kind == "migrated":
            self.emit(events.migrated(
                payload["node_index"],
                payload["from_island"],
                payload["to_island"],
            ))

    def _node(self, payload: Dict[str, Any]) -> None:
        from .vendor.openevolve import Program
        program: Program = payload["program"]
        metrics: Dict[str, Any] = payload["metrics"]
        valid = bool(payload.get("valid"))
        raw_score = metrics.get(SCORE_KEY)
        if isinstance(raw_score, (int, float)) and finite(float(raw_score)) is not None:
            self._distinct_scores.add(round(float(raw_score), 6))

        parent_index: Optional[int] = None
        if program.parent_id and self.archive is not None:
            parent_program = self.archive.programs.get(program.parent_id)
            if parent_program is not None:
                parent_index = parent_program.iteration

        code = program.code
        code_hash = self.store.put(self.spec.search_id, code) if code.strip() else None

        with self._lock:
            empty = self._empty.pop(program.iteration, "")
            cancelled = self._cancelled.pop(program.iteration, "")
            inspiration_iteration = self._inspiration_by_iteration.pop(program.iteration, None)
            self._parent_id_by_iteration.pop(program.iteration, None)
        if not cancelled and not empty and is_cancelled(metrics):
            # The domain marked this evaluation: it never ran, whatever the
            # framework's empty metrics say.
            cancelled = cancelled_reason(metrics) or self._cancellation_reason()
        if empty:
            # A recorded call failure keeps its own classification even if the
            # run stops a moment later: `note_failure` already published it, and
            # relabelling it as a cancellation would drop it from `failures`.
            cancelled = ""
        error = cancelled_text(cancelled) if cancelled else (empty or program.error)
        if cancelled:
            with self._lock:
                self._cancelled_nodes.add(program.iteration)
                self._cancelled_reasons[program.iteration] = cancelled
        elif not valid:
            self.failures.append(error or "the candidate produced no score")
        else:
            self.scored += 1

        self.emit(events.expanded(
            program.iteration, parent_index, self._depth_of(program),
            raw_score if valid else None, valid,
            change_summary=program.change_summary or None,
            code_hash=code_hash, code_chars=len(code) or None,
            error=error or None, iteration=program.iteration,
            island=program.island,
            program_id=program.program_id,
            inspiration_indexes=[inspiration_iteration] if inspiration_iteration is not None else None,
        ))
        if cancelled:
            # A classified event the clients already read: `expanded` carries no
            # category, and a node nobody measured must not borrow the
            # `candidate-failed` label (#1468).
            self.emit(events.merged(
                program.iteration, False, cancelled_text(cancelled), category="cancelled",
            ))
        if valid:
            # The event's `criteria` is the documented normalised half, so a
            # criterion named `score` is published instead of being filtered
            # out with the aggregate it shares a name with. The raw half rides
            # alongside it: the event log is the audit record, and 0.6 behind a
            # normalised 0.3 has to survive the process.
            criteria = normalized_criteria(metrics)
            reward = float(self.domain.reward(metrics))
            # Only the gate score is measured here: the archive's held-out
            # evaluation produces it, and no per-node rollout aggregate survives
            # the framework's rollout. Publishing the gate number again as
            # `rollout_score` drew one measurement twice (#1457) and looked like
            # a second, independent reading. Absent, not zero-filled: the UIs
            # fall back to `score`.
            self.emit(events.evaluated(
                program.iteration, reward, criteria,
                gate_score=float(raw_score),
                raw_criteria=raw_measurements(metrics),
            ))

    def _best(self, payload: Dict[str, Any]) -> None:
        from .vendor.openevolve import Program
        program: Program = payload["program"]
        self.emit(events.merged(
            program.iteration, True, "became the current best",
        ))
        with self._lock:
            self.emit(events.cost(self.usage.read(), 0,
                                  usage_unknown=self.usage.unknown))

    def note_outcome(self, outcome: Any, planned: int) -> None:
        if outcome is None:
            return
        reason = str(getattr(outcome, "stop_reason", "") or "")
        error = str(getattr(outcome, "error", "") or "")
        retired = int(getattr(outcome, "retired_workers", 0) or 0)
        # Attempts, not archive growth: a call that never returned spent one of
        # the round budget's rounds and emitted its own failed `expanded`, so
        # ``len(history) - 1`` reported a healthy six-round run as five (#1457).
        done = self.attempted
        # Carried to `search_finished` unconditionally, ordinary reasons included:
        # the summary says "made 1 of 8", and without this field the account of
        # why is unrecoverable.
        self._stop_reason = reason
        if self._is_stopped():
            # The framework counts rollouts, so a token-budget stop still calls
            # its ending `max_iters`. The gate knows which budget ran out.
            self._stop_reason = self._cancellation_reason()
        self._planned = planned

        if error:
            self.emit(events.log("warn", f"the search was ended by an error: {error[:300]}"))
        if retired:
            self.emit(events.log(
                "warn",
                f"{retired} workers retired — model calls failed repeatedly "
                "enough that the framework stopped trying.",
            ))
        # Only the counts decide this. OpenEvolve's normal ending is
        # `rounds`/`max_iters`, so silencing ordinary reasons (as PUCT does)
        # would also silence a genuine shortfall.
        if 0 <= done < planned and reason:
            self.emit(events.log(
                "info",
                f"planned {planned} expansions, ran {done}, stopped because {reason}.",
            ))

    def finish(self, status: str, *, test_score: Optional[float] = None) -> None:
        if status == "succeeded" and len(self._distinct_scores) == 1 and self.archive is not None and len(self.archive.history) > 3:
            self.emit(events.log(
                "warn",
                f"{len(self.archive.history)} candidates all scored the same "
                f"({next(iter(self._distinct_scores)):.4f}). The scoring is insensitive "
                "to these changes — likely the candidates don't implement the "
                "evaluator's required interface.",
            ))
        if status == "succeeded" and self.attempted and not self.scored:
            status = "failed"
            self.emit(events.log(
                "error",
                f"{self.attempted} expansions produced no runnable candidate. "
                "This is usually a model/API issue, not a scoring problem. "
                "Check the error column for each candidate and verify model access.",
            ))

        # Evaluate best on test shards — same as PUCT's _Reporter.finish
        best_test_score: Optional[float] = None
        if status != "failed" and self.archive is not None and self.archive.best_id is not None:
            best = self.archive.best()
            if best.valid and self.domain.test_shards:
                best_test_score, stopped = self._final_held_out(best)
                if stopped:
                    # A stop that landed while the held-out evaluation was
                    # running: the run did not finish, and saying so is what the
                    # terminal event was missing (#1468).
                    status = "stopped"
                    self._stop_reason = stopped

        if self._is_stopped() and not self._stop_reason:
            # `finish` also runs on paths that never saw the framework's outcome;
            # the gate is the only thing that knows why the run is ending.
            self._stop_reason = self._cancellation_reason()
        best_index: Optional[int] = None
        if self.archive is not None and self.archive.best_id is not None:
            best_index = self.archive.best().iteration
        attempts, generated, evaluated, nodes = self._counts()
        # The terminal total: a failed call can land after the last `best`, and
        # without this event the last `usageUnknown` never reaches run.json.
        with self._lock:
            self.emit(events.cost(self.usage.read(), 0,
                                  usage_unknown=self.usage.unknown))
        self.emit(events.search_finished(
            status, best_index, nodes, best_test_score=best_test_score,
            stop_reason=self._stop_reason,
            expansions_planned=self._planned,
            attempts=attempts, generated=generated, evaluated=evaluated,
            archive_nodes=nodes,
        ))

        log.info(
            "run %s finished: status=%s nodes=%d migrations=%d",
            self.spec.search_id, status, nodes,
            self.archive.migrations if self.archive is not None else 0,
        )

    def _final_held_out(self, best: Any) -> Tuple[Optional[float], str]:
        """The winner's held-out score, or an honest absence and its cause.

        A token or cost budget has already paid for this candidate: one bounded
        evaluation on the held-out shards spends wall time and no tokens, and
        its number is the only evidence in the run the search never optimised
        against. A stop that arrives *during* that evaluation is obeyed. Either
        way an interrupted evaluation is "not evaluated", never a candidate
        that failed — which is the sentence that lost this number (#1468).
        """
        reason = self._cancellation_reason()
        if self._is_stopped() and not stop_allows_finalization(self.should_stop):
            self._note_not_evaluated(reason)
            return None, reason

        relaxed = self._is_stopped()
        stopped = ""
        for attempt in (1, 2):
            context = relax_stop(self.should_stop) if relaxed else nullcontext()
            try:
                with context:
                    valid, metrics, error = self.domain.evaluate(
                        best.code, self.domain.test_shards,
                    )
                    if valid:
                        return float(metrics.get(SCORE_KEY) or 0.0), stopped
            except Exception as exc:  # noqa: BLE001 - a stop is not a fault
                recorded = stopped or (self._cancellation_reason() if self._is_stopped() else "")
                if not recorded:
                    self.emit(events.log("warn", f"test-shard evaluation failed: {exc}"))
                    return None, ""
                self._note_not_evaluated(recorded)
                return None, recorded

            # The domain's own marker is the signal: a genuine invalid result is
            # a candidate failure even if the run stopped a moment earlier.
            marked = cancelled_reason(metrics) if is_cancelled(metrics) else ""
            if not marked and self._is_stopped() and not str(error or "").strip():
                marked = self._cancellation_reason()
            if not marked:
                self.emit(events.log("warn", f"best candidate failed on test shards: {error}"))
                return None, ""
            if attempt == 1 and stop_allows_finalization(self.should_stop):
                # The budget stop landed mid-evaluation: one bounded retry.
                stopped = marked
                relaxed = True
                continue
            self._note_not_evaluated(marked)
            return None, marked

        reason = self._cancellation_reason()
        self._note_not_evaluated(reason)
        return None, reason

    def _note_not_evaluated(self, reason: str) -> None:
        """One sentence, used by every path that has no held-out score."""
        self.emit(events.log(
            "warn",
            f"the best candidate was {cancelled_text(reason)}; no held-out score is "
            "reported. This is an unevaluated candidate, not a candidate that failed",
        ))

    def _depth_of(self, program: Any) -> int:
        """Generations between the root and ``program``, read off its parent chain.

        The archive lets any entry parent a new program, so ancestry is not
        iteration order: 3 -> 2 -> 0 has depth 2. The root is depth 0, and a
        parent the archive no longer holds (or a cycle, which a corrupt ledger
        could carry) ends the walk rather than inventing generations.
        """
        parent_id = program.parent_id
        depth = 0
        seen: set = set()
        while parent_id and parent_id not in seen:
            seen.add(parent_id)
            parent = self.archive.programs.get(parent_id) if self.archive is not None else None
            if parent is None:
                break
            depth += 1
            parent_id = parent.parent_id
        return depth

    def _attempt_depth(self, iteration: int) -> int:
        """Where a failed or empty attempt would have sat, from its selection.

        Such an attempt produced no archive entry, but the ``selected`` event
        recorded the parent it was going to rewrite. No recorded or resolvable
        parent means 0 — never the attempt's iteration ordinal.
        """
        with self._lock:
            parent_id = self._parent_id_by_iteration.get(iteration)
        if not parent_id or self.archive is None:
            return 0
        parent = self.archive.programs.get(parent_id)
        return 0 if parent is None else self._depth_of(parent) + 1

    def _counts(self) -> Tuple[int, int, int, int]:
        """The four populations, named once, for ``search_finished``.

        ``attempts`` is what the expansion budget measures: every selection,
        including a call that never returned and a candidate whose code was a
        duplicate. ``generated`` counts distinct new programs, the seed
        excluded — ``OpenEvolveArchive.add_program`` refuses a ``program_id``
        it already holds, so regenerating identical code is one program.
        ``evaluated`` counts generated candidates that reached a score.
        ``archive`` is every stored node, the baseline included; that is what
        ``candidates`` has always meant on this event.
        """
        history = list(self.archive.history) if self.archive is not None else []
        baseline_id = getattr(self.archive, "baseline_id", None) if self.archive is not None else None
        if isinstance(baseline_id, str):
            generated = sum(1 for program in history if program.program_id != baseline_id)
        else:
            generated = sum(1 for program in history if program.iteration != 0)
        return self.attempted, generated, self.scored, len(history)


# --- Refusals and wiring helpers ---------------------------------------------


def _refuse_unrunnable(spec: RunSpec) -> None:
    """Same checks as PUCT: scorecard, normalize, packages, candidate runtime.

    OpenEvolve-specific max_tokens/thinking floors are in ``preflight.ts``
    (Node-side pre-flight), not here — the engine refuses only what PUCT does.
    """
    from .puct_engine import _mode_of
    from .scorecard import KNOWN_NORMALIZE

    if spec.resume_from_sequence:
        raise _Refusal(
            "OpenEvolve search cannot be resumed yet: the archive would have to be "
            "rebuilt from the event log first"
        )
    if not spec.scorecard:
        raise _Refusal("this search was given no scorecard, so there is no way to tell candidates apart")
    # Check normalize kinds (same as PUCT)
    for criterion in spec.scorecard.get("criteria") or []:
        kind = (criterion.get("normalize") or {}).get("kind")
        if kind not in KNOWN_NORMALIZE:
            raise _Refusal(
                f"criterion \"{criterion.get('name', criterion.get('id'))}\" uses the "
                f"normalisation {kind!r}, which this side does not know; supported are "
                f"{sorted(KNOWN_NORMALIZE)}"
            )
    if _mode_of(spec) == "llm_judge":
        if not spec.rubric.strip():
            raise _Refusal("this scorecard is graded by a model but was given no rubric")
        return
    if _mode_of(spec) == "npu_job":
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
        from .provision import ProvisionError, ensure
        try:
            installed, _note = ensure(spec.packages)
        except ProvisionError as error:
            raise _Refusal(str(error)) from error
        if installed:
            log.info("run %s provisioned %s", spec.search_id, ", ".join(installed))
    if _mode_of(spec) == "custom_script" and not spec.script.strip():
        raise _Refusal("this scorecard is scored by an evaluator script but was given none")
    missing = missing_candidate_runtime()
    if missing:
        raise _Refusal(
            f"the sidecar is missing the candidate runtime: {', '.join(missing)}. "
            "The AST gate lets candidates import them, so without them every candidate "
            "fails. Run `uv sync --extra candidates` in services/evolve"
        )

def _mode(spec: RunSpec) -> str:
    mode = str(spec.options.get("mode") or ("async" if spec.workers > 1 else "serial"))
    if mode not in ("async", "serial", "sync"):
        raise _Refusal(f"unknown search mode {mode!r}; choose serial / sync / async")
    return mode


def _stages_rows(mode: str) -> bool:
    """Whether this mode's shards are rows the control plane staged.

    Same as PUCT: only ``dataset_metric`` stages rows that need loading. Every
    other mode (custom_script, test_gate, llm_judge) gets its shards from the
    scorecard or the evaluator, not from a staged dataset directory.
    """
    return mode == "dataset_metric"


def _default_completion(spec: RunSpec, _usage: Any, should_stop: Callable[[], bool]) -> Callable[[str], str]:
    temperature = spec.options.get("temperature")
    retries = spec.options.get("model_retries", 2)
    backoff = spec.options.get("retry_backoff", 0.5)
    return completion_for(
        spec.llm_url,
        spec.llm_token,
        max_tokens=spec.max_tokens_per_call,
        temperature=float(temperature) if temperature is not None else None,
        thinking=spec.thinking or None,
        thinking_effort=spec.thinking_effort or None,
        timeout=float(spec.options.get("completion_timeout", 900.0)),
        max_retries=int(retries) if isinstance(retries, (int, float)) and not isinstance(retries, bool) else 2,
        retry_backoff=float(backoff) if isinstance(backoff, (int, float)) and not isinstance(backoff, bool) else 0.5,
        should_stop=should_stop,
    )


def extract_program_reply(reply: str) -> Tuple[str, str]:
    from .vendor.openevolve import extract_program
    return extract_program(reply)
