# Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
#
# http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""CDR sequence search: a population of fixed-length binders, not a program tree.

One committed child consumes one expansion. Each cycle selects a generation
route, folds its batch and runs quality checks before updating the population
once. Retries and role tools are separate executions, bounded by their own
cycle and phase limits. Every production score includes ESM-2 PLL.
Python still refuses a framework edit. A fold that measured a score keeps that
number on the same events PUCT plots, including when the 5 鑴?gate refuses it;
the refusal keeps it out of the population.

The population lives in this process. A restarted control plane cannot rebuild
it from the event log, so a CDR run is not resumed.
"""

from __future__ import annotations

import difflib
import hashlib
import json
import math
import os
import random
import time
from dataclasses import dataclass, field
from itertools import zip_longest
from pathlib import Path
from typing import Any, Callable, Optional

from . import events
from .candidates import CandidateStore
from .capabilities import ESM_SKILL, MPNN_SKILL, assess
from .cdr_design_memory import DesignMemory, open_design_memory
from .cdr_folds import fold_batch
from .engine import RunSpec
from .events import Emit
from .logging_config import get_logger

log = get_logger("cdr")

AMINO_ACIDS = frozenset("ACDEFGHIKLMNPQRSTVWY")
# Harness 0.0.6 `derive_fold_seeds`: search folds leave the configured anchor
# (group C's `[42]`) and each later cycle gets a new seed. The starting fold
# stays on the anchor, which is the `phase="initial"` case.
_ROTATED_SEED_UPPER = 2**31 - 1
POINT_SKILL = "cdr-point-mutation"
FULL_SKILL = "cdr-full-redesign"
CHAT_SKILLS = frozenset({POINT_SKILL, FULL_SKILL})
SKILL_BACKENDS = {
    POINT_SKILL: "llm",
    FULL_SKILL: "llm",
    MPNN_SKILL: "inverse_folding",
    ESM_SKILL: "esm2",
}
# Match the colleague CRLF2 workflow weights.
DEFAULT_SKILL_WEIGHTS = {
    POINT_SKILL: 0.5,
    FULL_SKILL: 0.1,
    ESM_SKILL: 0.2,
    MPNN_SKILL: 0.2,
}
DEFAULT_UNIFORM_FRACTION = 0.1
DEFAULT_ROUTER_STRATEGY = "agent"
#: Retries of a cycle whose design phase produced nothing, as ``cycle_retry_limit``.
CYCLE_RETRY_LIMIT = 2
#: Constrained-elite population, the harness ``ConstrainedElitePopulation`` defaults.
POPULATION_SIZE = 20
MIN_CDR_DISTANCE = 0.05
POSITION_REUSE_FRACTION = 0.75
MUTATION_REUSE_FRACTION = 0.30
#: Folds at or above this ipTM go to the quality check, as ``quality_check_threshold``.
QUALITY_THRESHOLD = 0.7
#: Harness contract default for ``reflection_interval``. ds10 sets 1.
DEFAULT_REFLECTION_INTERVAL = 20
RUNNER_RETRY_WAITS = (30, 60, 120)
#: Fold evidence the evaluator already returns, carried into the design prompt.
REPORTED_METRICS = (
    "iptm", "plddt", "cdr_contact_fraction", "framework_contact_fraction",
    "gate_passed", "esm2", "components",
)
ScoreFn = Callable[[dict[str, Any]], tuple[bool, float | None, str]]
CompleteFn = Callable[[str], str]
MeasureFn = Callable[[dict[str, Any]], dict[str, Any]]


@dataclass
class _Member:
    index: int
    sequence: str
    score: float | None
    visits: int = 0
    mutations: list[list[Any]] = field(default_factory=list)
    backbone: str | None = None
    depth: int = 0
    metrics: dict[str, Any] = field(default_factory=dict)
    gate: str = ""
    summary: str = "starting sequence"
    structure_path: str | None = None


class CdrEngine:
    """Generate CDR batches, measure and quality-check them, then retain constrained elites."""

    name = "cdr"
    #: The candidate is a sequence handed to the fixed NPU program. This engine
    #: does not execute model-written Python.
    requires_sandbox = False

    def __init__(
        self,
        *,
        complete: Optional[CompleteFn] = None,
        score: Optional[ScoreFn] = None,
        measure: Optional[MeasureFn] = None,
        store_root: Optional[Path] = None,
        memory: Optional[DesignMemory] = None,
    ) -> None:
        self._complete = complete
        self._score = score
        self._measure = measure
        self._injected_memory = memory
        # Same data dir every other engine writes to: the control plane reads the
        # winning candidate back from here to publish it, and a source that
        # landed anywhere else would leave the result as a bare hash.
        self._store = CandidateStore(store_root or Path(
            os.environ.get("SCIENCE_AGENT_EVOLVE_CANDIDATE_DIR")
            or Path(os.environ.get("SCIENCE_AGENT_DATA_DIR") or "data") / "evolve-candidates"
        ))

    def _remember(self, search_id: str, sequence: str) -> str:
        """Store a candidate sequence under the digest its events carry.

        The events reference candidates by content hash, and publication reads
        that hash back to get the winner's text. For a long time this engine
        emitted the hash without ever writing the file, so every CDR run's
        winner was unpublishable (`candidate_read_miss`) and the UI's candidate
        lookup answered 404. Storing is cheap and idempotent; a failure only
        costs the artifact, so it must not abort the search.
        """
        code_hash = _digest(sequence)
        try:
            self._store.put(search_id, sequence)
        except OSError as error:
            log.warning("run %s: could not store a candidate source: %s", search_id, error)
        return code_hash

    def run(self, spec: RunSpec, emit: Emit, should_stop: Callable[[], bool]) -> None:
        try:
            config = _config(spec.baseline_code)
            if self._measure is not None or (self._score is None and self._complete is None):
                measure = self._measure or _npu_measure(spec, should_stop)
                complete = self._complete
                if complete is None:
                    try:
                        complete = _model_complete(spec, should_stop, emit)
                    except _Refusal as refusal:
                        emit(events.log("warn", f"point mutation unavailable: {refusal}"))
                        complete = None
                if self._measure is None:
                    config = _preflight(config, complete, spec, should_stop, emit)
                self._run_measured(spec, emit, should_stop, config, measure, complete)
                return
            complete = self._complete or _model_complete(spec, should_stop, emit)
            score = self._score or _npu_score(spec, should_stop)
        except _Refusal as refusal:
            emit(events.log("error", str(refusal)))
            emit(events.search_finished("failed", None, 0))
            log.warning("run %s refused: %s", spec.search_id, refusal)
            return

        emit(events.search_started(spec.algorithm or self.name, spec.scorecard_hash))
        rng = random.Random(int(spec.options.get("seed", 42)))
        seed_payload = _payload(config, config["sequence"], [])
        seed_ok, seed_score, seed_error = score(seed_payload)
        seed_measured = _measured(seed_ok, seed_score)
        seed_admitted = seed_measured and not seed_error
        seed = _Member(
            index=0, sequence=config["sequence"],
            score=float(seed_score) if seed_admitted else None,
        )
        emit(events.seeded(
            0, float(seed_score) if seed_measured else None,
            code_hash=self._remember(spec.search_id, seed.sequence),
            code_chars=len(seed.sequence),
        ))
        if seed_measured:
            emit(events.evaluated(0, float(seed_score), {}))
        if not seed_admitted:
            emit(events.log("warn", seed_error or "the starting sequence was not scored"))

        population = [seed]
        best = 0 if seed_admitted else None
        produced = 0
        node = 0
        status = "succeeded"
        reason = "max_iters"
        while produced < spec.expansions:
            if should_stop():
                status, reason = "stopped", "stopped"
                break
            parent = _select(
                population,
                _temperature(produced, spec.expansions),
                rng,
                float(config.get("parent_fitness_uniform_fraction") or DEFAULT_UNIFORM_FRACTION),
            )
            parent.visits += 1
            emit(events.selected(parent.index, [{"nodeIndex": parent.index, "visits": parent.visits}]))
            try:
                proposals = _proposals(complete, config, parent, _batch(config, spec, produced))
            except _Refusal as refusal:
                node += 1
                produced += 1
                emit(events.expanded(
                    node, parent.index, parent.depth + 1, None, False,
                    change_summary="proposal rejected",
                    error=str(refusal),
                ))
                emit(events.merged(node, False, str(refusal), category="candidate-failed"))
                continue
            if not proposals:
                node += 1
                produced += 1
                emit(events.expanded(
                    node, parent.index, parent.depth + 1, None, False,
                    change_summary="no mutations",
                    error="the model returned no CDR mutations",
                ))
                emit(events.merged(node, False, "no mutations", category="candidate-failed"))
                continue
            for mutations in proposals:
                if produced >= spec.expansions or should_stop():
                    if should_stop():
                        status, reason = "stopped", "stopped"
                    break
                node += 1
                produced += 1
                child, summary, error = _apply(parent.sequence, config, mutations)
                if child is None:
                    emit(events.expanded(
                        node, parent.index, parent.depth + 1, None, False,
                        change_summary=summary, error=error,
                    ))
                    emit(events.merged(node, False, error or "rejected", category="constraint-violated"))
                    continue
                ok, value, why = score(_payload(config, child, mutations))
                admitted = _publish(
                    emit, node, parent.index, parent.depth + 1, summary,
                    self._remember(spec.search_id, child), len(child),
                    ok, value, why,
                )
                if not admitted:
                    emit(events.merged(node, False, why or "not scored", category="candidate-failed"))
                    continue
                population.append(_Member(
                    index=node, sequence=child, score=value, mutations=mutations, depth=parent.depth + 1,
                ))
                emit(events.merged(node, True, "entered the population"))
                emit(events.population([m.index for m in population], config["population_size"]))
                current = None if best is None else _score_of(population, best)
                if value is not None and (current is None or value >= current):
                    best = node
        post = config.get("post_refold") or {}
        if post.get("enabled") and status == "succeeded" and history:
            # The harness's terminal selection: 4 * top_k gate-passed parents,
            # 40 SolubleMPNN samples, 4 survivors each, one held-out refold seed,
            # ranked by the campaign loss. The search structure is reused, the
            # way post_mpnn.py reads parent.structure_path.
            passed = [item for item in history
                      if item.get("objective") is not None and not item.get("gate")]
            passed.sort(key=lambda item: item["objective"])
            pool = passed[: post["pool_size"]]
            if pool:
                survivors = int(post.get("mpnn_survivors") or 4)
                emit(events.log("info",
                    f"post-refold: {len(pool)} of {len(passed)} gate-passed candidates, "
                    f"{post['mpnn_samples']} MPNN samples, {survivors} kept, refold seed {post['seed']}"))
                # One evaluation job has a per-job wall clock. A chunk stays near
                # eight refolds, which is 8 / survivors parents.
                results = []
                chunk = max(1, 8 // survivors)
                for start in range(0, len(pool), chunk):
                    if should_stop():
                        break
                    part = pool[start:start + chunk]
                    plan = _payload(config, config["sequence"], [])
                    plan["post_refold"] = {
                        "pool": [{"node": item.get("node", 0), "sequence": item["sequence"],
                                  "loss": item["objective"],
                                  "structure_path": item.get("structure_path")}
                                 for item in part],
                        "mpnn_samples": post["mpnn_samples"], "mpnn_survivors": survivors,
                        "seed": post["seed"], "top_k": post["top_k"],
                        **({"mpnn_seed": post["mpnn_seed"]} if post.get("mpnn_seed") is not None else {}),
                    }
                    try:
                        reading = measure(plan)
                        results.extend(reading.get("post_refold_results") or [])
                    except Exception as error:
                        emit(events.log("warn", f"post-refold chunk failed: {error}"))
                    emit(events.log("info", f"post-refold: {len(results)}/{len(pool)} candidates rescored"))
                if results:
                    winner = min(results, key=lambda row: row["refold_loss"])
                    best = winner.get("node", best)
                    emit(events.log("info",
                        f"post-refold: {len(results)} candidates rescored; best node {winner.get('node')} "
                        f"loss {round(winner['refold_loss'], 4)} (search loss {winner.get('search_loss')})"))
        emit(events.search_finished(
            status, best, produced,
            stop_reason=reason, expansions_planned=spec.expansions,
        ))

    def _run_measured(
        self, spec: RunSpec, emit: Emit, should_stop: Callable[[], bool],
        config: dict[str, Any], measure: MeasureFn, complete: CompleteFn | None = None,
    ) -> None:
        """A bounded cycle transaction: generate, fold, quality, then one population update."""
        from .cdr_phases import CdrPhaseRunner
        from .cdr_tools import CdrTools

        emit(events.search_started(spec.algorithm or self.name, spec.scorecard_hash))
        config = {**config, "seed": _number({"seed": spec.options.get("seed", config.get("seed", 42))},
                                            "seed", 42, 0, 2**32 - 1, integer=True)}
        rng = random.Random(config["seed"])
        fold_workers = min(spec.workers, getattr(measure, "parallel_limit", spec.workers))
        emit(events.log("info", f"CDR fold workers: {fold_workers} (requested {spec.workers})"))
        tools = CdrTools(config, measure)
        # The evaluator names its per-run artifact directory with a bare 64-hex
        # digest, so the prefixed `sha256:` form is rejected as an invalid ID.
        tools.run_key = _digest(spec.search_id).split(":", 1)[1]
        phases = None
        if complete is not None and callable(getattr(complete, "chat", None)):
            phases = CdrPhaseRunner(complete.chat, tools, config, should_stop=should_stop, emit=emit)
            complete = phases
        try:
            analysis = _analyze(complete, config) if complete is not None else "none"
        except Exception as error:
            # Analysis steers the design prompt; it is not a prerequisite for
            # folding. Losing the whole search to one exhausted tool budget (or
            # a rate limit) threw away every candidate the run would have
            # measured, which is the expensive half. Degrade and keep going.
            if should_stop():
                emit(events.search_finished("stopped", None, 0))
                return
            emit(events.log("warn", f"CDR analyze failed: {error}; continuing without analysis"))
            analysis = "none"
        if should_stop():
            emit(events.search_finished("stopped", None, 0))
            return
        fold_seed_cache: dict[int, list[int]] = {}
        initial_seeds = _remember_fold_seeds(config, -1, "initial", fold_seed_cache)
        config["active_fold_seeds"] = initial_seeds
        emit(events.log("info", f"starting fold seeds {initial_seeds}"))
        seed_reading = measure(_payload(config, config["sequence"], []))
        if seed_reading.get("runner_lost") or tools.runner_lost:
            emit(events.log("error", str(seed_reading.get("error") or "runner lost")))
            emit(events.search_finished("failed", None, 0, stop_reason="runner_lost", expansions_planned=spec.expansions))
            return
        seed_score = seed_reading.get("score")
        seed_measured = _measured(bool(seed_reading.get("ok")), seed_score)
        any_scored = seed_measured
        seed_error = str(seed_reading.get("error") or "")
        seed_admitted = seed_measured and not seed_error
        seed = _Member(index=0, sequence=config["sequence"], score=float(seed_score) if seed_measured else None,
            backbone=seed_reading.get("backbone_pdb"), metrics=seed_reading.get("metrics") or {}, gate=seed_error,
            structure_path=seed_reading.get("structure_path"))
        emit(events.seeded(0, seed.score, code_hash=self._remember(spec.search_id, seed.sequence),
            code_chars=len(seed.sequence), gate_passed=seed_reading.get("gate_passed")))
        if seed_measured:
            emit(events.evaluated(0, seed.score, {}))
        if not seed_admitted:
            emit(events.log("warn", seed_error or "the starting sequence was not scored"))
        population = [seed] if seed_admitted else []
        reference = _cdr_slices(seed.sequence, config["cdr_regions"]) if seed_admitted else None
        working = seed if seed_measured and not seed_admitted else None
        tried = {seed.sequence}
        best = 0 if seed_admitted else None
        produced, node, physical = 0, 0, 1
        status, reason = "succeeded", "max_iters"
        outcomes: list[dict] = []
        tries: list[dict] = []
        history = [{"node": 0, "candidate_id": "node0", "parent_id": None, "sequence": seed.sequence,
            "chains": {config["chain"]: seed.sequence}, "cycle": -1, "skill_id": "initial",
            "objective": -seed.score if seed.score is not None else None, "metrics": seed.metrics,
            "mutations": [], "structure_id": seed_reading.get("structure_id"),
            "structure_path": seed_reading.get("structure_path"), "gate": seed.gate,
            "retained": seed_admitted}]
        tools.history = history
        reflection = "none"
        memory = (
            self._injected_memory
            if self._injected_memory is not None
            else open_design_memory(scope=str(spec.options.get("memory_scope") or ""))
        )
        memories = memory.retrieve(str(config.get("target_sequence") or ""), _memory_query(config))
        streak = 0
        previous_skill: str | None = None
        # Harness fires one full redesign when the no-improvement streak reaches
        # the threshold, then refuses another until this many cycles have passed.
        # The sentinel -threshold makes the first stagnant cycle eligible.
        stagnation_gap = int(config.get("stagnation_full_redesign_threshold") or 0)
        last_stagnation_redesign_cycle = -stagnation_gap
        cycles = config.get("cycles") or max(1, -(-spec.expansions // _batch(config, spec, 0)))
        defaults = dict(config)
        defaults["run_key"] = spec.search_id
        if any(stage["end_cycle"] >= cycles for stage in config["cycle_schedule"]):
            raise _Refusal("cycle_schedule end_cycle must be inside the run's cycle budget")
        sweep_done = False
        sweep_pruned = False

        # `cycles` describes the schedule's shape, not a hard stop. A cycle whose
        # proposals the chemistry refuses yields fewer candidates than the batch
        # width, and stopping there quietly delivers a run smaller than the one
        # that was asked for (342 of 400 in the first completed campaign). Keep
        # drawing cycles, holding the schedule at its last phase, until the
        # expansion budget is spent; the cap keeps a pathological task finite.
        max_cycles = cycles
        if config.get("fill_expansions", False):
            max_cycles = cycles + max(2, cycles // 2)
        for cycle in range(max_cycles):
            if produced >= spec.expansions or should_stop():
                if should_stop():
                    status, reason = "stopped", "stopped"
                break
            config = _cycle_config(defaults, min(cycle, cycles - 1))
            config["seed"] = defaults["seed"]
            fresh_cycle = cycle not in fold_seed_cache
            cycle_seeds = _remember_fold_seeds(config, cycle, "search", fold_seed_cache)
            config["active_fold_seeds"] = cycle_seeds
            if fresh_cycle:
                emit(events.log("info", f"cycle {cycle} fold seeds {cycle_seeds}"))
            tools.config = config
            tools.cycle = cycle
            if phases is not None:
                phases.config = config
            sweep = config.get("seed_sweep") or {}
            if sweep_done and not sweep_pruned and population:
                # The sweep's batch filled the population in one commit, and the
                # ordinary cycles then lost every candidate to
                # `capacity_not_retained` because the pool was already full.
                # Keep the best few and let the search work from them.
                sweep_pruned = True
                keep = max(1, int(sweep.get("keep") or 3))
                ordered = sorted(population, key=lambda member: member.score, reverse=True)
                population = ordered[:keep]
                emit(events.log("info", f"seed sweep kept {len(population)} of {len(ordered)} members"))
                emit(events.population([member.index for member in population], config["population_size"]))
            if population:
                kept, _actions = _retain(population, config, reference or [])
                population = [m for m in population if m.index in kept]
            top = max((m.score for m in population), default=None)
            committed = False
            for attempt in range(config["cycle_retry_limit"] + 1):
                if should_stop():
                    status, reason = "stopped", "stopped"
                    break
                width = _batch(config, spec, produced)
                parent = working or seed
                skill = "none"
                batch: list[tuple[list, dict]] = []
                try:
                    if population:
                        parent = _choose_parent(population, config, min(cycle, cycles - 1), cycles, rng, complete)
                    parent.visits += 1
                    stagnant = (complete is not None and stagnation_gap > 0
                        and streak >= stagnation_gap
                        and cycle - last_stagnation_redesign_cycle >= stagnation_gap)
                    if complete is not None and cycle < config["bootstrap_full_redesign_cycles"]:
                        skill = FULL_SKILL
                    elif stagnant:
                        skill = FULL_SKILL
                        last_stagnation_redesign_cycle = cycle
                        emit(events.log("info",
                            f"cycle {cycle} stagnation full redesign after {streak} cycles without a new best"))
                    else:
                        has_parent_backbone = bool(parent.backbone) or bool(parent.structure_path)
                        skill = _choose_skill(complete, config["seed"], cycle, has_parent_backbone,
                            config.get("skill_weights"), chat_ok=complete is not None,
                            strategy=config["router_selection_strategy"],
                            bootstrap=not population and complete is not None,
                            state={"parent": {"score": parent.score, "sequence": parent.sequence},
                                   "best": top, "streak": streak, "outcomes": outcomes})
                    if should_stop():
                        status, reason = "stopped", "stopped"
                        break
                    sweep = config.get("seed_sweep") or {}
                    if sweep.get("enabled") and not sweep_done:
                        # A measured search is a heavy-tailed draw: one lucky
                        # substitution carries a whole run. This pass folds the
                        # ESM2-ranked single mutants first, so the population
                        # starts from the best of them instead of the raw seed.
                        sweep_done = True
                        skill = ESM_SKILL
                        width = max(1, min(int(sweep.get("candidates") or 20), spec.expansions - produced))
                        emit(events.log("info", f"seed sweep: {width} guided single mutants on node {parent.index}"))
                    emit(events.log("info", f"cycle {cycle} drew {skill} on node {parent.index}"))
                    memories = memory.retrieve(str(config.get("target_sequence") or ""), _memory_query(config))
                    state = {"analysis": analysis, "best": top, "streak": streak, "reflection": reflection,
                        "memories": memories,
                        "tries": tries, "working": None if working is None else {
                            "sequence": working.sequence, "score": working.score, "metrics": working.metrics, "gate": working.gate},
                        "population": [{"node": m.index, "score": m.score, "depth": m.depth, "summary": m.summary}
                                       for m in sorted(population, key=lambda m: -m.score)]}
                    budget = dict(config)
                    if skill != POINT_SKILL:
                        budget["mutation_max"] = max(1, len(config["mutable"]))
                    to_fold: list[dict] = []
                    skipped: list[dict] = []
                    if skill in CHAT_SKILLS and complete is not None:
                        # Harness design phase: up to three attempts, and only
                        # point mutation / full redesign are asked again for the
                        # sequences still missing. A non-empty shortfall after
                        # that is folded; an empty batch fails the cycle.
                        proposals, skipped = _fill_chat_proposals(
                            complete, budget, parent, width, state, skill, tried)
                        children: set[str] = set()
                        for mutations in proposals:
                            if produced + len(to_fold) >= spec.expansions or should_stop():
                                break
                            child, summary, error = _apply(parent.sequence, budget, mutations)
                            if child is None:
                                # The proposal is still a node the operator must
                                # see: a cycle that asked for eight and delivered
                                # one used to leave no trace of the other seven.
                                skipped.append({"summary": summary,
                                                "reason": error or "the mutation set was refused"})
                                continue
                            if child in tried or child in children:
                                skipped.append({"summary": summary,
                                                "reason": "this sequence was already proposed"})
                                continue
                            children.add(child)
                            to_fold.append(_payload(config, child, mutations))
                        if len(proposals) < width:
                            emit(events.log("info",
                                f"cycle {cycle}: design returned {len(proposals)} of {width} proposals"))
                    else:
                        payload = {**_payload(config, parent.sequence, []), "propose": True, "skill": skill,
                            "num_sequences": width, "cycle": cycle, "proposal_seed": config["seed"] + cycle,
                            "excluded_sequences": sorted(tried)}
                        if fold_workers > 1:
                            payload["generation_only"] = True
                        if parent.backbone:
                            payload["parent_backbone_pdb"] = parent.backbone
                        if parent.structure_path:
                            payload["parent_structure_path"] = parent.structure_path
                        reading = measure(payload)
                        if not reading.get("generated"):
                            physical += 1
                        if reading.get("runner_lost"):
                            batch = [([], reading)]
                        else:
                            pending = _pending_folds(reading)
                            if pending:
                                # The proposal's own mutation list can be empty or
                                # outside the designable window (that is what the
                                # SolubleMPNN/ESM-2 paths used to hand back). The
                                # sequence is authoritative, so always carry it: the
                                # commit step derives the edits from it when needed.
                                reading.setdefault("sequence", pending[0]["sequence"])
                                if not reading.get("generated"):
                                    batch = [(pending[0]["mutations"], reading)]
                                remaining = pending[:width] if reading.get("generated") else pending[1:width]
                                to_fold = [_payload(config, item["sequence"], item["mutations"]) for item in remaining]
                            elif not reading.get("empty") and reading.get("error"):
                                raise _Refusal(str(reading["error"]))
                    # One job per lane folds its whole chunk: the model load
                    # (rdkit/torch import + checkpoint) is paid once per job,
                    # not once per candidate. The evaluator degrades to one
                    # fold per candidate if the batch will not run.
                    batch_size = (-(-len(to_fold) // fold_workers)) if config.get("fold_batch", True) else None
                    folded = fold_batch(to_fold, measure, fold_workers, should_stop, batch_size=batch_size)
                    physical += folded.attempts
                    batch.extend(folded.results)
                    if any(reading.get("runner_lost") for _mutations, reading in batch):
                        tools.runner_lost = True
                    if folded.error is not None and not tools.runner_lost and not should_stop():
                        raise folded.error
                    if should_stop():
                        status, reason = "stopped", "stopped"
                        break
                    if tools.runner_lost or any(r.get("runner_lost") for _m, r in batch):
                        status, reason = "failed", "runner_lost"
                        break
                    if not batch:
                        raise _Refusal("the model returned no new CDR mutations")
                    if not any(_measured(bool(r.get("ok")), r.get("score")) for _m, r in batch):
                        # The readings carry why each fold failed; without them
                        # the operator sees only "was not scored" and has no way
                        # to tell an NPU crash from a bad device binding.
                        reasons = sorted({str(r.get("error")) for _m, r in batch if r.get("error")})[:3]
                        raise _FoldBatchFailed(
                            "no candidate in the fold batch was scored"
                            + (f": {'; '.join(reasons)}" if reasons else ""))
                    any_scored = True
                    verdicts, quality_error = _quality_verdicts(complete, analysis, [r for _m, r in batch],
                        exempt=skill == FULL_SKILL, enabled=config["quality_check_enabled"],
                        threshold=config["quality_check_threshold"])
                    if tools.runner_lost:
                        status, reason = "failed", "runner_lost"
                        break
                    if should_stop():
                        status, reason = "stopped", "stopped"
                        break
                    if quality_error:
                        raise _Refusal("quality check failed: " + quality_error)
                except Exception as error:
                    label = f"retry {attempt + 1}" if attempt < config["cycle_retry_limit"] else "failed"
                    emit(events.log("warn", f"cycle {cycle} {label}: {error}; physical folds={physical}"))
                    if attempt == config["cycle_retry_limit"]:
                        emit(events.log("warn", f"cycle {cycle} skipped before population commit"))
                        if not config["skip_failed_cycles"]:
                            status, reason = "failed", "cycle_failed"
                    continue

                # Commit point: tried/history/population are unchanged until all phases succeeded.
                admitted: list[_Member] = []
                rejected: dict[int, str] = {}
                cycle_history: list[dict] = []
                for index, (mutations, reading) in enumerate(batch):
                    node += 1
                    produced += 1
                    emit(events.selected(parent.index, [{"nodeIndex": parent.index, "visits": parent.visits}]))
                    child, summary, error = _apply(parent.sequence, budget, mutations)
                    if child is None and isinstance(reading.get("sequence"), str):
                        derived = _mutations_between(parent.sequence, reading["sequence"],
                                                     config["mutable"], config["chain"])
                        if derived:
                            retry_child, retry_summary, retry_error = _apply(parent.sequence, budget, derived)
                            if retry_child is not None:
                                mutations, child, summary, error = derived, retry_child, retry_summary, retry_error
                    if child is None or reading.get("sequence", child) != child:
                        # Say what actually arrived, so a refused proposal can be
                        # diagnosed from the event log instead of guessed at.
                        emit(events.log("warn",
                            f"refused proposal built from {len(mutations)} mutations "
                            f"({str(mutations[:2])[:120]}), reading sequence "
                            f"{'set' if isinstance(reading.get('sequence'), str) else 'missing'}"))
                        emit(events.expanded(node, parent.index, parent.depth + 1, None, False,
                            change_summary=summary, error=error or "folded sequence does not match mutations"))
                        rejected[node] = error or "folded sequence does not match mutations"
                        continue
                    tried.add(child)
                    value, why = reading.get("score"), str(reading.get("error") or "")
                    eligible = _publish(emit, node, parent.index, parent.depth + 1, summary,
                        self._remember(spec.search_id, child), len(child),
                        bool(reading.get("ok")), value, why,
                        gate_passed=reading.get("gate_passed"))
                    member = _Member(index=node, sequence=child, score=value,
                        mutations=mutations, backbone=reading.get("backbone_pdb"), depth=parent.depth + 1,
                        metrics=reading.get("metrics") or {}, gate=why, summary=summary,
                        structure_path=reading.get("structure_path"))
                    if not eligible and _measured(bool(reading.get("ok")), value):
                        working = _prefer_working(member, working)
                    if eligible and verdicts[index] is False:
                        eligible, why = False, "quality check did not pass"
                    record = {"node": node, "parent": parent.index, "summary": summary, "score": value,
                        "candidate_id": f"node{node}", "parent_id": f"node{parent.index}",
                        "chains": {config["chain"]: child}, "cycle": cycle, "skill_id": skill,
                        "sequence": child, "objective": -value if _measured(bool(reading.get("ok")), value) else None,
                        "metrics": member.metrics, "mutations": summary.split(), "gate": why,
                        "quality_passed": verdicts[index], "structure_id": reading.get("structure_id"),
                        "structure_path": reading.get("structure_path")}
                    tries.append(record)
                    cycle_history.append(record)
                    if eligible:
                        admitted.append(member)
                    else:
                        rejected[node] = why or "not scored"
                if reference is None and admitted:
                    reference = _cdr_slices(max(admitted, key=lambda m: m.score).sequence, config["cdr_regions"])
                merged = [*population, *admitted]
                kept, actions = _retain(merged, config, reference or [])
                population = [m for m in merged if m.index in kept]
                for item in history + cycle_history:
                    item["retained"] = int(item["candidate_id"][4:]) in kept
                decisions = {member.index: (member.index in kept, actions[member.index]) for member in admitted}
                decisions.update({index: (False, why) for index, why in rejected.items()})
                admitted_indexes = {member.index for member in admitted}
                for index, (accepted, why) in sorted(decisions.items()):
                    # A member the population refused did pass its fold gate:
                    # it is not a failed candidate, and reading it as one hides
                    # the difference between "the fold never ran" and "the
                    # population had no room for it".
                    category = None if accepted else (
                        "not-retained" if index in admitted_indexes else "candidate-failed")
                    emit(events.merged(index, accepted, why, **({} if category is None else {"category": category})))
                for item in skipped:
                    # A refused proposal never folded, so it must not consume the
                    # expansion budget, but it does get a node number: the tree,
                    # the node list and the detail panel then show why the cycle
                    # delivered fewer candidates than it promised.
                    node += 1
                    emit(events.expanded(node, parent.index, parent.depth + 1, None, False,
                        change_summary=item["summary"], error=item["reason"]))
                    emit(events.merged(node, False, item["reason"], category="proposal-rejected"))
                # Membership changes are not implied by `merged`: the retain pass
                # can drop a member it kept in an earlier cycle. Say who is in
                # the population now so the run card can mark exactly those.
                emit(events.population([member.index for member in population],
                    config["population_size"]))
                best = max(population, key=lambda m: m.score).index if population else None
                after = max((m.score for m in population), default=None)
                streak = 0 if after is not None and (top is None or after > top) else streak + 1
                outcomes.append({"cycle": cycle, "skill": skill,
                    "scores": [r.get("score") for _m, r in batch if _measured(bool(r.get("ok")), r.get("score"))],
                    "admitted": len(admitted)})
                history.extend(cycle_history)
                tools.current = cycle_history
                if phases is not None:
                    phases.context = {"best": next((h for h in history if h["candidate_id"] == f"node{best}"), {}),
                                      "quality": {h["candidate_id"]: h["quality_passed"] for h in cycle_history}}
                committed = True
                should_reflect = complete is not None and (cycle + 1) % config["reflection_interval"] == 0
                reflected = False
                if should_reflect:
                    # Harness parity: exhausted reflection is non-fatal, keeps the previous
                    # reflection in effect, and leaves an explicit failure record.
                    last_error = ""
                    for reflection_attempt in range(config["cycle_retry_limit"] + 1):
                        if should_stop():
                            break
                        try:
                            reflection = _reflect(complete, cycle, skill, cycle_history)
                            reflected = True
                            break
                        except Exception as error:
                            last_error = str(error) or type(error).__name__
                            emit(events.log("warn", f"cycle {cycle} reflection retry {reflection_attempt}: {last_error}"))
                    if not reflected and not should_stop():
                        emit(events.log("warn",
                            f"cycle {cycle} reflection failed after {config['cycle_retry_limit'] + 1} attempts; "
                            f"the previous reflection stays in effect: {last_error}"))
                triggers = _case_triggers(
                    should_reflect=should_reflect,
                    global_best_improved=after is not None and (top is None or after > top),
                    previous_skill_id=previous_skill,
                    selected_skill_id=skill,
                    no_improvement_streak=streak,
                    cycle_history=cycle_history,
                )
                if triggers:
                    note = str(reflection) if reflected else _cycle_lesson(skill, cycle, cycle_history, after, triggers)
                    if memory.record(
                        str(config.get("target_sequence") or ""),
                        cycle,
                        note,
                        {"skill": skill, "best": after, "triggers": triggers, "search_id": spec.search_id},
                    ):
                        emit(events.log("info", f"cycle {cycle} recorded design memory"))
                previous_skill = skill
                break
            if status != "succeeded" or tools.runner_lost:
                if tools.runner_lost:
                    status, reason = "failed", "runner_lost"
                break
            if not committed:
                streak += 1
        if should_stop() and status == "succeeded":
            status, reason = "stopped", "stopped"
        if status == "succeeded" and not any_scored:
            status, reason = "failed", "no_scored_candidates"
            emit(events.log("error", "no candidate was successfully scored before the search budget ended"))
        post = config.get("post_refold") or {}
        if post.get("enabled") and status == "succeeded" and history:
            # Same terminal step as the score-tuple path. Service-mode runs,
            # including the desktop NPU campaigns, come through here.
            passed = [item for item in history
                      if item.get("objective") is not None and not item.get("gate")]
            passed.sort(key=lambda item: item["objective"])
            pool = passed[: post["pool_size"]]
            if pool:
                survivors = int(post.get("mpnn_survivors") or 4)
                refold_seed = _terminal_refold_seed(config, fold_seed_cache)
                emit(events.log("info",
                    f"post-refold: {len(pool)} of {len(passed)} gate-passed candidates, "
                    f"{post['mpnn_samples']} MPNN samples, {survivors} kept, refold seed {refold_seed}"))
                results = []
                chunk = max(1, 8 // survivors)
                for start in range(0, len(pool), chunk):
                    if should_stop():
                        break
                    part = pool[start:start + chunk]
                    plan = _payload(config, config["sequence"], [])
                    plan["post_refold"] = {
                        "pool": [{"node": item.get("node", 0), "sequence": item["sequence"],
                                  "loss": item["objective"],
                                  "structure_path": item.get("structure_path")}
                                 for item in part],
                        "mpnn_samples": post["mpnn_samples"], "mpnn_survivors": survivors,
                        "seed": refold_seed, "top_k": post["top_k"],
                        **({"mpnn_seed": post["mpnn_seed"]} if post.get("mpnn_seed") is not None else {}),
                    }
                    try:
                        reading = measure(plan)
                        results.extend(reading.get("post_refold_results") or [])
                    except Exception as error:
                        emit(events.log("warn", f"post-refold chunk failed: {error}"))
                    emit(events.log("info", f"post-refold: {len(results)}/{len(pool)} candidates rescored"))
                if results:
                    winner = min(results, key=lambda row: row["refold_loss"])
                    best = winner.get("node", best)
                    emit(events.log("info",
                        f"post-refold: {len(results)} candidates rescored; best node {winner.get('node')} "
                        f"loss {round(winner['refold_loss'], 4)} (search loss {winner.get('search_loss')})"))
        emit(events.log("info", f"CDR finished: physical folds={physical}, committed candidates={produced}"))
        emit(events.search_finished(status, best, produced, stop_reason=reason, expansions_planned=spec.expansions))


class _Refusal(Exception):
    pass


class _FoldBatchFailed(_Refusal):
    """No scored child; exhausted retries follow the configured cycle-skip policy."""


def _config(baseline: str) -> dict[str, Any]:
    try:
        parsed = json.loads(baseline)
    except json.JSONDecodeError as error:
        raise _Refusal("the CDR starting point is not JSON") from error
    if not isinstance(parsed, dict):
        raise _Refusal("the CDR starting point is not a JSON object")
    sequence = parsed.get("sequence")
    if not isinstance(sequence, str) or not sequence or any(letter not in AMINO_ACIDS for letter in sequence):
        raise _Refusal("sequence must be a non-empty amino-acid string")
    regions = parsed.get("cdr_regions")
    if not isinstance(regions, list) or not regions:
        raise _Refusal("cdr_regions must list inclusive 1-based ranges")
    mutable: set[int] = set()
    for region in regions:
        if not isinstance(region, list) or len(region) != 2:
            raise _Refusal("each cdr_regions entry is [start, end]")
        if any(type(position) is not int for position in region):
            raise _Refusal("CDR positions must be integers")
        start, end = int(region[0]), int(region[1])
        if start < 1 or end > len(sequence) or start > end:
            raise _Refusal("a CDR range falls outside the sequence")
        mutable.update(range(start, end + 1))
    # A task may design a subset of the annotated CDRs (the harness calls this
    # `designable_residues`): the gate still needs the full annotation, while the
    # search must only mutate what the design campaign makes variable.
    designable = parsed.get("designable_residues")
    if designable is not None:
        positions: set[int] = set()
        if isinstance(designable, str):
            for part in designable.split(","):
                piece = part.strip()
                if not piece:
                    continue
                bounds = piece.split(":")
                try:
                    start, end = int(bounds[0]), int(bounds[-1])
                except (TypeError, ValueError):
                    raise _Refusal("designable_residues must be ranges like 99:110") from None
                if start < 1 or end > len(sequence) or start > end:
                    raise _Refusal("a designable_residues range falls outside the sequence")
                positions.update(range(start, end + 1))
        elif isinstance(designable, list):
            for region in designable:
                if not isinstance(region, list) or len(region) != 2 or any(type(item) is not int for item in region):
                    raise _Refusal("designable_residues must be ranges like 99:110")
                start, end = int(region[0]), int(region[1])
                if start < 1 or end > len(sequence) or start > end:
                    raise _Refusal("a designable_residues range falls outside the sequence")
                positions.update(range(start, end + 1))
        else:
            raise _Refusal("designable_residues must be a string of ranges or a list of ranges")
        if not positions or not positions <= mutable:
            raise _Refusal("designable_residues must be inside the annotated CDRs")
        mutable = positions
    target = parsed.get("target_sequence")
    if not isinstance(target, str) or not target or any(letter not in AMINO_ACIDS for letter in target):
        raise _Refusal("target_sequence must be a non-empty amino-acid string")
    hotspots = parsed.get("target_hotspots") or []
    if (
        not isinstance(hotspots, list)
        or any(isinstance(item, bool) or not isinstance(item, int) or item < 1 or item > len(target) for item in hotspots)
    ):
        raise _Refusal("target_hotspots must be 1-based positions on the target sequence")
    chain = str(parsed.get("chain") or "D")
    config = {
        "sequence": sequence,
        "chain": chain,
        "target_sequence": target,
        "target_chain": str(parsed.get("target_chain") or "A"),
        "target_hotspots": hotspots,
        "cdr_regions": regions,
        "mutable": mutable,
        "candidates_per_cycle": int(parsed.get("candidates_per_cycle") or 8),
        "mutation_min": 1,
        "mutation_max": 3,
        "skill_weights": _skill_weights(parsed.get("skill_weights")),
        "router_selection_strategy": _router_strategy(parsed.get("router_selection_strategy")),
        "parent_fitness_uniform_fraction": _uniform_fraction(
            parsed.get("parent_fitness_uniform_fraction"),
        ),
        "reflection_interval": _reflection_interval(parsed.get("reflection_interval")),
    }
    config["candidates_per_cycle"] = _number(parsed, "candidates_per_cycle", 8, 1, 10000, integer=True)
    for name, default, lower, upper in (
        ("population_size", 20, 1, 10000), ("cycle_retry_limit", 2, 0, 5),
        ("seed", 42, 0, 2**32 - 1), ("phase_token_budget", 65536, 1, 1000000),
        ("bootstrap_full_redesign_cycles", 0, 0, 100000),
        ("stagnation_full_redesign_threshold", 0, 0, 100000),
    ):
        config[name] = _number(parsed, name, default, lower, upper, integer=True)
    for name, default, lower, upper in (
        ("constrained_min_cdr_distance", 0.05, 0, 1),
        ("constrained_max_position_reuse_fraction", 0.75, 1e-12, 1),
        ("constrained_max_mutation_reuse_fraction", 0.30, 1e-12, 1),
        ("quality_check_threshold", 0.7, 0, 1),
        ("parent_fitness_temperature_start", 1.0, 1e-12, 1000),
        ("parent_fitness_temperature_end", 0.2, 1e-12, 1000),
        # The harness bounds a phase by tool iterations alone. Here every tool call is
        # a remote job whose process start dominates, so the wall clock has to cover the
        # calls the turn limit already allows.
        ("phase_timeout_seconds", 900, 0.01, 3600),
    ):
        config[name] = _number(parsed, name, default, lower, upper)
    for name in ("cycles",):
        config[name] = _number(parsed, name, None, 1, 100000, integer=True) if name in parsed else None
    config["parent_fitness_temperature"] = (_number(parsed, "parent_fitness_temperature", None, 1e-12, 1000)
                                               if parsed.get("parent_fitness_temperature") is not None else None)
    enabled = parsed.get("quality_check_enabled", True)
    if not isinstance(enabled, bool):
        raise _Refusal("quality_check_enabled must be boolean")
    config["quality_check_enabled"] = enabled
    if not isinstance(parsed.get("skip_failed_cycles", True), bool):
        raise _Refusal("skip_failed_cycles must be boolean")
    config["skip_failed_cycles"] = parsed.get("skip_failed_cycles", True)
    strategy = parsed.get("parent_selection_strategy", "fitness")
    if strategy not in {"fitness", "greedy", "uniform", "llm"}:
        raise _Refusal("parent_selection_strategy must be fitness, greedy, uniform or llm")
    config["parent_selection_strategy"] = strategy
    config["cycle_schedule"] = _schedule(parsed.get("cycle_schedule", []), config)
    config["target_name"] = str(parsed.get("target_name") or "configured target")
    # One wide guided pass before the ordinary cycles. Opt-in: it costs folds
    # out of the run's expansion budget, so a task has to ask for it.
    sweep = parsed.get("seed_sweep") or {}
    if not isinstance(sweep, dict):
        raise _Refusal("seed_sweep must be an object")
    if set(sweep) - {"enabled", "candidates", "keep"}:
        raise _Refusal("seed_sweep accepts enabled, candidates and keep")
    enabled = sweep.get("enabled", False)
    if not isinstance(enabled, bool):
        raise _Refusal("seed_sweep.enabled must be boolean")
    # Kept aside: the post-refold block below used to reuse this name, so
    # turning post-refold on also turned the seed sweep on.
    sweep_enabled = enabled
    fold_batch_enabled = parsed.get("fold_batch", True)
    if not isinstance(fold_batch_enabled, bool):
        raise _Refusal("fold_batch must be boolean")
    config["fold_batch"] = fold_batch_enabled
    # Off by default: this sandbox ends every execution's process group, so a
    # resident worker survives no longer than the job that started it and the
    # model is loaded again anyway. Kept for runners that keep processes alive.
    service = parsed.get("opendde_service")
    if service is not None:
        if isinstance(service, str):
            service = {"url": service}
        if not isinstance(service, dict) or not isinstance(service.get("url"), str) or not service["url"]:
            raise _Refusal("opendde_service must be a URL or an object with a url")
        options = service.get("options", {})
        if not isinstance(options, dict):
            raise _Refusal("opendde_service.options must be an object")
        config["opendde_service"] = {"url": service["url"], "options": options}
        # A campaign that is compared against the harness must be able to rank
        # by the harness's own loss, which only the host can compute; the loss
        # service and the chosen objective travel with the fold block.
        if isinstance(service.get("loss_service"), dict):
            config["opendde_service"]["loss_service"] = service["loss_service"]
        if service.get("objective") in {"ranking", "harness_loss"}:
            config["opendde_service"]["objective"] = service["objective"]
    # Campaign calibration (the harness calls these cdr_contact_fraction_threshold
    # and hotspot_contact_cutoff_a): 0.0 disables the fraction test, 7.0 A matches
    # the site@7A campaign standard.
    threshold = parsed.get("cdr_contact_fraction_threshold", 0.5)
    if isinstance(threshold, bool) or not isinstance(threshold, (int, float)) or not 0.0 <= threshold <= 1.0:
        raise _Refusal("cdr_contact_fraction_threshold must be between 0 and 1")
    config["cdr_fraction_threshold"] = float(threshold)
    cutoff = parsed.get("hotspot_contact_cutoff_a", 5.0)
    if isinstance(cutoff, bool) or not isinstance(cutoff, (int, float)) or not 0.0 < cutoff <= 20.0:
        raise _Refusal("hotspot_contact_cutoff_a must be between 0 and 20")
    config["hotspot_cutoff_a"] = float(cutoff)
    msa = parsed.get("msa")
    if msa is not None:
        if not isinstance(msa, dict):
            raise _Refusal("msa must map a chain to its alignment paths")
        for chain_id, entry in msa.items():
            if not isinstance(entry, dict) or not isinstance(entry.get("paired") or entry.get("unpaired"), str):
                raise _Refusal("each msa entry needs paired or unpaired paths")
        config["msa"] = msa
    fold_worker_enabled = parsed.get("fold_worker", False)
    if not isinstance(fold_worker_enabled, bool):
        raise _Refusal("fold_worker must be boolean")
    config["fold_worker"] = fold_worker_enabled
    # Fill the expansion budget even when cycles under-deliver: a refused
    # proposal costs no fold, but the run was asked for N candidates and a
    # campaign comparison needs the same N on both sides.
    post = parsed.get("post_refold")
    if post is not None:
        if not isinstance(post, dict):
            raise _Refusal("post_refold must be an object")
        post_enabled = bool(post.get("enabled"))
        top_k = int(_number(post, "top_k", 50, 1, 1000, integer=True))
        config["post_refold"] = {
            "enabled": post_enabled,
            "top_k": top_k,
            # Harness: POST_REFOLD_POOL_MULTIPLIER = 4, MPNN_SURVIVORS_PER_PARENT = 4.
            "pool_size": int(_number(post, "pool_size", 4 * top_k, 1, 10000, integer=True)),
            "mpnn_samples": int(_number(post, "mpnn_samples", 40, 1, 500, integer=True)),
            "mpnn_survivors": int(_number(post, "mpnn_survivors", 4, 1, 40, integer=True)),
            "seed": int(_number(post, "seed", 226084786, 0, 2**31 - 1, integer=True)),
        }
        config["post_refold_seed_explicit"] = "seed" in post
        if post.get("mpnn_seed") is not None:
            config["post_refold"]["mpnn_seed"] = int(
                _number(post, "mpnn_seed", 0, 0, 2**32 - 1, integer=True))
    fill = parsed.get("fill_expansions", False)
    if not isinstance(fill, bool):
        raise _Refusal("fill_expansions must be boolean")
    config["fill_expansions"] = fill
    raw_seeds = parsed.get("fold_seeds")
    service = config.get("opendde_service")
    if raw_seeds is None and isinstance(service, dict):
        raw_seeds = (service.get("options") or {}).get("seeds")
    if raw_seeds is None:
        raw_seeds = [42]
    if not isinstance(raw_seeds, list) or not raw_seeds:
        raise _Refusal("fold_seeds must be a non-empty list of integers")
    fold_seeds: list[int] = []
    for item in raw_seeds:
        if isinstance(item, bool) or not isinstance(item, int) or not 0 <= item <= 2**32 - 1:
            raise _Refusal("fold_seeds must be integers in [0, 2**32 - 1]")
        fold_seeds.append(int(item))
    config["fold_seeds"] = fold_seeds
    rotate_seeds = parsed.get("rotate_seeds", True)
    if not isinstance(rotate_seeds, bool):
        raise _Refusal("rotate_seeds must be boolean")
    config["rotate_seeds"] = rotate_seeds
    config["seed_sweep"] = {
        "enabled": sweep_enabled,
        "candidates": int(_number(sweep, "candidates", 20, 1, 10000, integer=True)) if sweep_enabled else 0,
        # A sweep of N mutants fills N seats of a population that the ordinary
        # cycles then have to compete with; keeping only the best few leaves the
        # room a search needs to admit its own descendants.
        "keep": int(_number(sweep, "keep", 3, 1, 10000, integer=True)) if sweep_enabled else 0,
    }
    return config


def _number(data: dict, name: str, default: Any, lower: float, upper: float, *, integer=False) -> Any:
    value = data.get(name, default)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise _Refusal(f"{name} must be a finite number")
    if integer and not isinstance(value, int):
        raise _Refusal(f"{name} must be an integer")
    if not lower <= value <= upper:
        raise _Refusal(f"{name} must be between {lower} and {upper}")
    return value


def _schedule(stages: Any, config: dict) -> list[dict]:
    if not isinstance(stages, list):
        raise _Refusal("cycle_schedule must be a list")
    result, previous = [], -1
    allowed = {"start_cycle", "end_cycle", "num_sequences", "population_size", "router_skill_probabilities",
               "router_selection_strategy", "parent_fitness_temperature"}
    for raw in stages:
        if not isinstance(raw, dict) or set(raw) - allowed:
            raise _Refusal("unsupported cycle_schedule stage fields")
        stage = dict(raw)
        start = _number(stage, "start_cycle", None, 0, 100000, integer=True)
        end = _number(stage, "end_cycle", None, start, 100000, integer=True)
        if start <= previous or (config.get("cycles") and end >= config["cycles"]):
            raise _Refusal("cycle_schedule must be ordered, nonoverlapping and inside cycles")
        if len(stage) <= 2:
            raise _Refusal("cycle_schedule stage needs an override")
        for key in ("num_sequences", "population_size"):
            if key in stage:
                _number(stage, key, None, 1, 10000, integer=True)
        if "parent_fitness_temperature" in stage:
            _number(stage, "parent_fitness_temperature", None, 1e-12, 1000)
        if stage.get("router_selection_strategy", "agent") not in {"agent", "weighted"}:
            raise _Refusal("invalid scheduled router strategy")
        if "router_skill_probabilities" in stage:
            weights = _skill_weights(stage["router_skill_probabilities"])
            if not weights or any(not math.isfinite(w) or w < 0 for w in weights.values()) or not any(weights.values()):
                raise _Refusal("invalid scheduled skill probabilities")
            stage["router_skill_probabilities"] = weights
        result.append(stage)
        previous = end
    return result


def _cycle_config(defaults: dict, cycle: int) -> dict:
    config = dict(defaults)
    aliases = {"num_sequences": "candidates_per_cycle", "router_skill_probabilities": "skill_weights"}
    for stage in defaults.get("cycle_schedule", []):
        if stage["start_cycle"] <= cycle <= stage["end_cycle"]:
            for key, value in stage.items():
                if key not in {"start_cycle", "end_cycle"}:
                    config[aliases.get(key, key)] = value
            if "num_sequences" in stage:
                config["scheduled_batch"] = True
    return config


def _choose_parent(population: list[_Member], config: dict, cycle: int, cycles: int,
                   rng: random.Random, complete: CompleteFn | None) -> _Member:
    ordered = sorted(population, key=lambda member: member.score, reverse=True)
    strategy = config["parent_selection_strategy"]
    if strategy == "greedy":
        return ordered[0]
    if strategy == "uniform":
        return rng.choice(ordered)
    if strategy == "llm":
        if complete is None:
            raise _Refusal("LLM parent selection needs model access")
        table = [{"parent_id": f"node{m.index}", "score": m.score, "sequence": m.sequence} for m in ordered]
        if callable(getattr(complete, "parent_selection", None)):
            picked = complete.parent_selection(table)
        else:
            text = complete("Select a current population parent. Return JSON {\"parent_id\":\"nodeN\"}.\n" + json.dumps(table))
            picked = json.loads(text[text.find("{"):text.rfind("}") + 1]).get("parent_id")
        for member in ordered:
            if picked == f"node{member.index}":
                return member
        raise _Refusal("the model selected an unknown parent")
    temperature = config.get("parent_fitness_temperature")
    if temperature is None:
        progress = min(1.0, cycle / max(1, cycles - 1))
        start, end = config["parent_fitness_temperature_start"], config["parent_fitness_temperature_end"]
        temperature = start * (end / start) ** progress
    return _select(ordered, temperature, rng, config["parent_fitness_uniform_fraction"])


def _skill_weights(raw: Any) -> dict[str, float] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise _Refusal("skill_weights must be an object")
    if set(raw) - set(DEFAULT_SKILL_WEIGHTS):
        raise _Refusal("skill_weights contains an unsupported primary skill")
    weights: dict[str, float] = {}
    for key in (POINT_SKILL, FULL_SKILL, ESM_SKILL, MPNN_SKILL):
        if key not in raw:
            continue
        weights[key] = _number(raw, key, 0, 0, 1e12)
    if not weights or not any(weights.values()):
        raise _Refusal("skill_weights must enable at least one primary skill")
    return weights


def _router_strategy(raw: Any) -> str:
    value = str(raw or DEFAULT_ROUTER_STRATEGY).strip().lower()
    if value not in {"agent", "weighted"}:
        raise _Refusal("router_selection_strategy must be agent or weighted")
    return value


def _uniform_fraction(raw: Any) -> float:
    try:
        value = float(DEFAULT_UNIFORM_FRACTION if raw is None else raw)
    except (TypeError, ValueError):
        return DEFAULT_UNIFORM_FRACTION
    return min(1.0, max(0.0, value))


def _memory_query(config: dict[str, Any]) -> str:
    objective = str(config.get("objective_key") or "score")[:64]
    return f"antibody CDR optimization {objective} hotspot contact gate mutation lessons"


def _case_triggers(
    *,
    should_reflect: bool,
    global_best_improved: bool,
    previous_skill_id: str | None,
    selected_skill_id: str | None,
    no_improvement_streak: int,
    cycle_history: list[dict[str, Any]],
) -> list[str]:
    triggers: list[str] = []
    if should_reflect:
        triggers.append("reflection")
    if global_best_improved:
        triggers.append("global_best_improvement")
    if previous_skill_id is not None and selected_skill_id != previous_skill_id:
        triggers.append("workflow_transition")
    if (
        no_improvement_streak
        and selected_skill_id == FULL_SKILL
        and previous_skill_id != selected_skill_id
    ):
        triggers.append("stagnation_redesign")
    gated = [item for item in cycle_history if item.get("score") is not None]
    passed = sum(1 for item in gated if not item.get("gate"))
    if gated and 0 < passed < len(gated):
        triggers.append("mixed_gate_outcome")
    return triggers


def _cycle_lesson(
    skill: str,
    cycle: int,
    cycle_history: list[dict[str, Any]],
    best: float | None,
    triggers: list[str],
) -> str:
    scored = [item for item in cycle_history if item.get("score") is not None]
    best_child = max(scored, key=lambda item: float(item["score"])) if scored else None
    if best_child is None:
        summary = f"{skill} produced no scored child candidate in cycle {cycle}."
    else:
        summary = (
            f"{skill} cycle {cycle} best {best_child.get('summary') or best_child.get('sequence')} "
            f"score {best_child.get('score')}; population best {best}; "
            f"gate {'failed' if best_child.get('gate') else 'passed'}."
        )
    return f"{summary} triggers: {', '.join(triggers)}."


def _reflection_interval(raw: Any) -> int:
    """``reflection_interval`` as the harness contract reads it: an integer of at least 1.

    The harness default is 20. The CRLF2 ds10 config sets 1, so each cycle reflects.
    """
    if raw is None or isinstance(raw, bool):
        return DEFAULT_REFLECTION_INTERVAL
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return DEFAULT_REFLECTION_INTERVAL
    return max(1, value)


def _legal_skills(
    has_backbone: bool,
    weights: dict[str, float] | None,
    *,
    chat_ok: bool,
    bootstrap: bool = False,
) -> tuple[list[str], list[float]]:
    table = dict(weights) if isinstance(weights, dict) else dict(DEFAULT_SKILL_WEIGHTS)
    legal: list[str] = []
    chosen: list[float] = []
    for name in (POINT_SKILL, FULL_SKILL, ESM_SKILL, MPNN_SKILL):
        if bootstrap and name not in {FULL_SKILL, MPNN_SKILL}:
            continue
        weight = float(table.get(name, 0.0) or 0.0)
        if weight <= 0:
            continue
        if name in CHAT_SKILLS and not chat_ok:
            continue
        if name == MPNN_SKILL and not has_backbone:
            continue
        legal.append(name)
        chosen.append(weight)
    if not legal:
        if bootstrap:
            if not chat_ok:
                raise _Refusal("an empty population needs a full-redesign model or enabled inverse-folding")
            return [FULL_SKILL], [1.0]
        return [ESM_SKILL], [1.0]
    return legal, chosen


def _draw_skill(
    seed: int,
    cycle: int,
    has_backbone: bool,
    weights: dict[str, float] | None,
    *,
    chat_ok: bool,
) -> str:
    """Weighted draw used by ``weighted`` routing and as the agent fallback."""
    legal, chosen = _legal_skills(has_backbone, weights, chat_ok=chat_ok)
    return random.Random(f"protein-design-router:{seed}:{cycle}").choices(legal, weights=chosen, k=1)[0]


def _agent_pick_skill(
    complete: CompleteFn,
    legal: list[str],
    weights: list[float],
    state: dict[str, Any] | None = None,
) -> str:
    """Ask the chat model to pick one legal skill, the harness agent route.

    The harness design agent compares the routes against the parent, the search
    state and what earlier cycles did, so the prompt carries the same evidence.
    """
    state = state or {}
    total = sum(weights) or float(len(legal))
    streak = int(state.get("streak") or 0)
    lines = [
        "You are the Design Agent for an antibody CDR search. Return one JSON object only.",
        "",
        "SKILL SELECTION",
        "- Choose exactly one Router-allowed primary skill. Compare available routes against current evidence,",
        "  bottlenecks, and search radius, not list order or a single metric.",
        "",
        "=== ROUTER-ALLOWED PRIMARY SKILLS ===",
        "The Router checked runtime legality. Compare all listed skills and select exactly one.",
    ]
    for name, weight in zip(legal, weights):
        lines.append(f"- `{name}`: backend={SKILL_BACKENDS[name]}; prior={weight / total:.4f}")
    lines.append("- Return the chosen ID once as top-level `skill_id`; do not compose skills.")
    parent = state.get("parent")
    if isinstance(parent, dict):
        lines.extend([
            "",
            "=== PARENT ===",
            f"- Score (higher is better, score = -loss): {parent.get('score')}",
            f"- Sequence: {parent.get('sequence')}",
        ])
    lines.extend([
        "",
        "=== SEARCH STATE ===",
        f"- Best score so far: {state.get('best')}",
        f"- Consecutive cycles without global-best improvement: {streak}",
        "- " + (
            "Use the gate evidence and historical skill outcomes to choose a legal basin-changing proposal."
            if streak else "Continue refining the improved lineage."
        ),
    ])
    outcomes = state.get("outcomes") or []
    if outcomes:
        lines.extend(["", "=== HISTORICAL SKILL OUTCOMES ==="])
        for item in outcomes[-6:]:
            lines.append(
                f"- cycle {item['cycle']} `{item['skill']}`: folded {len(item['scores'])}, "
                f"admitted {item['admitted']}, best score {max(item['scores']) if item['scores'] else 'none'}"
            )
    lines.extend(["", '{"skill_id": "<id>", "selection_reason": "<short comparison>"}'])
    return _submit_route(complete, "\n".join(lines), legal)


def _submit_route(complete: CompleteFn, prompt: str, legal: list[str]) -> str:
    """Only the submitted route crosses the boundary to the executor."""
    submit = getattr(complete, "submit_route", None)
    text = submit(prompt, legal) if callable(submit) else complete(prompt)
    try:
        start, end = text.find("{"), text.rfind("}")
        parsed = json.loads(text[start:end + 1] if start >= 0 and end > start else text)
    except json.JSONDecodeError as error:
        raise _Refusal("the model did not return a skill_id") from error
    picked = str(parsed.get("skill_id") or "").strip() if isinstance(parsed, dict) else ""
    if picked not in legal:
        raise _Refusal("the model picked a skill that is not allowed")
    return picked


def _choose_skill(
    complete: CompleteFn | None,
    seed: int,
    cycle: int,
    has_backbone: bool,
    weights: dict[str, float] | None,
    *,
    chat_ok: bool,
    strategy: str,
    state: dict[str, Any] | None = None,
    bootstrap: bool = False,
) -> str:
    legal, chosen = _legal_skills(has_backbone, weights, chat_ok=chat_ok, bootstrap=bootstrap)
    if strategy == "agent" and complete is not None and chat_ok:
        try:
            return _agent_pick_skill(complete, legal, chosen, state)
        except _Refusal:
            # Preserve deterministic recovery. A backend fallback still needs
            # a valid submission before the executor can dispatch it.
            pass
    picked = random.Random(f"protein-design-router:{seed}:{cycle}").choices(legal, weights=chosen, k=1)[0]
    if complete is not None and chat_ok and picked not in CHAT_SKILLS:
        return _submit_route(complete,
            f'The router selected {picked}. Submit {{"skill_id": "{picked}"}}. '
            'The executor will request the official batch after validating the route.', [picked])
    return picked


def _pending_folds(reading: dict[str, Any]) -> list[dict[str, Any]]:
    """The generated batch, or an already-folded first sequence and its siblings."""
    mutations = reading.get("mutations")
    sequence = reading.get("sequence")
    if not reading.get("generated") and (not isinstance(mutations, list) or not isinstance(sequence, str)):
        return []
    pending = [] if reading.get("generated") else [{"sequence": sequence, "mutations": mutations}]
    portfolio = reading.get("portfolio")
    if isinstance(portfolio, list):
        for item in portfolio:
            if (
                isinstance(item, dict)
                and isinstance(item.get("sequence"), str)
                and isinstance(item.get("mutations"), list)
            ):
                pending.append({"sequence": item["sequence"], "mutations": item["mutations"]})
    return pending


def _measured(ok: bool, value: float | None) -> bool:
    return bool(ok) and not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(float(value))


def _publish(
    emit: Emit, node: int, parent: int, depth: int, summary: str, code_hash: str, code_chars: int,
    ok: bool, value: float | None, why: str, gate_passed: bool | None = None,
) -> bool:
    """Record a fold the way the run card reads it, and say whether it may breed.

    A measured score is valid even when the contact gate refuses the sequence.
    The chart and the node list read that score. The population does not.

    `gate_passed` is the fold's own verdict, kept apart from `why`: `why` also
    carries "the population had no room for this", which is not a gate failure,
    and a card that paints both amber cannot tell the reader which happened.
    """
    measured = _measured(ok, value)
    emit(events.expanded(
        node, parent, depth, float(value) if measured else None, measured,
        change_summary=summary,
        code_hash=code_hash,
        code_chars=code_chars,
        error=None if measured and not why else (why or "not scored"),
        gate_passed=gate_passed,
    ))
    if measured:
        emit(events.evaluated(node, float(value), {}))
    return measured and not why


def _batch(config: dict[str, Any], spec: RunSpec, produced: int) -> int:
    """Sequences one generation call asks for.

    A requested width of one is valid, as in the Harness contract.
    """
    requested = config["candidates_per_cycle"] if config.get("scheduled_batch") else spec.options.get("candidatesPerCycle", config["candidates_per_cycle"])
    try:
        size = int(requested)
    except (TypeError, ValueError):
        size = 8
    if size < 1:
        size = 1
    remaining = spec.expansions - produced
    return max(1, min(size, remaining))


def _derive_deterministic_seed(
    *, task_seed: int, anchors: list[int], phase: str, cycle: int | None, slot: int, avoid: set[int],
) -> int:
    """The harness hash. The payload text is part of the seed, so it stays literal."""
    anchor_text = ",".join(str(seed) for seed in anchors)
    attempt = 0
    while True:
        payload = (
            f"opendde-fold-seed-v1|task={task_seed}|base={anchor_text}|phase={phase}"
            f"|cycle={cycle}|slot={slot}|attempt={attempt}"
        )
        digest = hashlib.sha256(payload.encode("utf-8")).digest()
        candidate = 1 + (int.from_bytes(digest[:8], "big") % _ROTATED_SEED_UPPER)
        if candidate not in avoid:
            return candidate
        attempt += 1


def derive_fold_seeds(
    base_seeds: list[int] | None,
    *,
    task_seed: int = 42,
    cycle: int | None = None,
    phase: str = "search",
    rotate: bool = True,
    avoid: set[int] | None = None,
) -> list[int]:
    """One seed list for a fold, matching harness `derive_fold_seeds` for concrete seeds."""
    anchors = [int(seed) for seed in (base_seeds or [42])]
    if not rotate or phase == "initial":
        return list(anchors)
    blocked = set(avoid or ()) | set(anchors)
    derived: list[int] = []
    for slot in range(len(anchors)):
        value = _derive_deterministic_seed(
            task_seed=int(task_seed), anchors=anchors, phase=phase, cycle=cycle, slot=slot, avoid=blocked,
        )
        blocked.add(value)
        derived.append(value)
    return derived


def _remember_fold_seeds(config: dict[str, Any], cycle: int, phase: str, cache: dict[int, list[int]]) -> list[int]:
    """Keep a cycle's seeds stable across retries, and keep later cycles off seeds already used."""
    cached = cache.get(cycle)
    if cached is not None:
        return list(cached)
    used = {seed for seeds in cache.values() for seed in seeds}
    resolved = derive_fold_seeds(
        config.get("fold_seeds") or [42],
        task_seed=int(config.get("seed") or 42),
        cycle=cycle,
        phase=phase,
        rotate=bool(config.get("rotate_seeds", True)),
        avoid=used,
    )
    cache[cycle] = list(resolved)
    return list(resolved)


def _terminal_refold_seed(config: dict[str, Any], cache: dict[int, list[int]]) -> int:
    """Held-out refold seed. An explicit post_refold.seed stays; otherwise derive one the harness way."""
    post = config.get("post_refold") or {}
    if config.get("post_refold_seed_explicit"):
        return int(post.get("seed") or 226084786)
    used = {seed for seeds in cache.values() for seed in seeds}
    derived = derive_fold_seeds(
        config.get("fold_seeds") or [42],
        task_seed=int(config.get("seed") or 42),
        cycle=None,
        phase="post_refold",
        rotate=bool(config.get("rotate_seeds", True)),
        avoid=used,
    )
    return int(derived[0])


def _payload(config: dict[str, Any], sequence: str, mutations: list[list[Any]]) -> dict[str, Any]:
    return {
        "fold_worker": bool(config.get("fold_worker")),
        **({"opendde_service": config["opendde_service"]} if config.get("opendde_service") else {}),
        "run_key": str(config.get("run_key") or ""),
        "cdr_regions": config["cdr_regions"],
        "chain": config["chain"],
        "mutations": mutations,
        # The designable positions, not just the CDR annotation: a task may make
        # only CDR3 variable (`designable_residues`) and the proposal skills must
        # not propose edits the engine will refuse.
        "mutable": sorted(config["mutable"]),
        "cdr_fraction_threshold": float(config.get("cdr_fraction_threshold", 0.0)),
        **({"msa": config["msa"]} if config.get("msa") else {}),
        "hotspot_cutoff_a": float(config.get("hotspot_cutoff_a", 5.0)),
        "sequence": sequence,
        "target_chain": config["target_chain"],
        "target_hotspots": config["target_hotspots"],
        "target_sequence": config["target_sequence"],
        "seed": config.get("seed", 42),
        **({"fold_seeds": list(config["active_fold_seeds"])} if config.get("active_fold_seeds") else {}),
    }


def _model_complete(spec: RunSpec, should_stop: Callable[[], bool], emit: Emit) -> CompleteFn:
    if not spec.llm_url or not spec.llm_token:
        raise _Refusal("CDR search needs the run's model proxy")
    from .completion import CompletionUsage, completion_for

    spent = [0]

    def note(usage: CompletionUsage) -> None:
        # The card replaces the token total, the way PUCT's cost event does.
        spent[0] += usage.total
        emit(events.cost(spent[0], 0))

    return completion_for(
        spec.llm_url, spec.llm_token,
        max_tokens=spec.max_tokens_per_call,
        thinking=spec.thinking or None,
        thinking_effort=spec.thinking_effort or None,
        on_usage=note,
        should_stop=should_stop,
    )


def _npu_score(spec: RunSpec, should_stop: Callable[[], bool]) -> ScoreFn:
    from .npu_job import NpuJobError, interpret_npu_job, npu_client_from_spec

    try:
        client = npu_client_from_spec(spec.options, spec.candidate_timeout_seconds)
    except NpuJobError as error:
        raise _Refusal(str(error)) from error
    criteria = list(spec.scorecard.get("criteria") or [])
    metric = str(criteria[0].get("id") or "score") if criteria else "score"

    def score(payload: dict[str, Any]) -> tuple[bool, float | None, str]:
        if should_stop():
            return False, None, "the search was stopped"
        try:
            job, artifact = client.run(json.dumps(payload, sort_keys=True), should_stop)
        except NpuJobError as error:
            return False, None, str(error)
        valid, metrics, error = interpret_npu_job(job, artifact, metric_key=metric)
        # The 5 鑴?gate decides who may be a parent. The fold's score is still
        # the number the run card plots, the same way PUCT plots a node that
        # ran and then lost.
        if valid and artifact and artifact.get("gate_passed") is False:
            return True, float(metrics["score"]), str(artifact.get("error") or error or "gate")
        if not valid:
            return False, None, error or "not scored"
        return True, float(metrics["score"]), ""

    return score


def _measure_reading(
    artifact: dict[str, Any] | None,
    valid: bool,
    metrics: dict[str, Any],
    error: str,
) -> dict[str, Any]:
    """Keep the folded child and the rest of the batch the job already generated.

    The fold score and the 5 鑴?gate describe the sequence that just ran. The
    other sequences in ``portfolio`` have not been folded yet. Dropping them
    makes the engine open a new round for every child.
    """
    reading: dict[str, Any] = {
        "mutations": artifact.get("mutations") if artifact else None,
        "sequence": artifact.get("sequence") if artifact else None,
        "backbone_pdb": artifact.get("backbone_pdb") if artifact else None,
        "structure_id": artifact.get("structure_id") if artifact else None,
        # In service mode the fold writes on the compute host; the inverse folding
        # skill needs that path to run SolubleMPNN there instead of falling back
        # to ESM-2 inside the sandbox.
        "structure_path": artifact.get("structure_path") if artifact else None,
        # The design prompt needs the evidence behind the score, the way the
        # harness hands the agent its metric context and gate feedback.
        "metrics": {name: artifact.get(name) for name in REPORTED_METRICS if artifact and name in artifact},
    }
    # The fold's own verdict, kept at the top level so the engine can put it on
    # the node: `error` also carries "the population had no room for this",
    # which is not a gate failure.
    if artifact and isinstance(artifact.get("gate_passed"), bool):
        reading["gate_passed"] = bool(artifact["gate_passed"])
    portfolio = artifact.get("portfolio") if artifact else None
    if isinstance(portfolio, list):
        reading["portfolio"] = portfolio
    if valid and artifact and artifact.get("gate_passed") is False:
        reading.update({
            "ok": True,
            "score": float(metrics["score"]),
            "error": str(artifact.get("error") or error or "gate"),
        })
        return reading
    if not valid:
        reading.update({"ok": False, "error": error or "not scored"})
        return reading
    reading.update({"ok": True, "score": float(metrics["score"]), "error": ""})
    return reading


def _runner_absent(error: Exception) -> bool:
    text = str(error)
    return text.startswith("runner ") and ("not connected" in text or "failed:" in text or "CDR placement changed" in text)


def _pause(seconds: float, should_stop: Callable[[], bool]) -> bool:
    for _ in range(int(seconds)):
        if should_stop():
            return False
        time.sleep(1)
    return True


def _npu_probe(spec: RunSpec, should_stop: Callable[[], bool]) -> dict[str, Any]:
    """One NPU execution that reports which components this host has. It folds nothing."""
    from .npu_job import NpuJobError, npu_client_from_spec

    try:
        client = npu_client_from_spec(spec.options, spec.candidate_timeout_seconds)
    except NpuJobError as error:
        raise _Refusal(str(error)) from error
    try:
        _job, artifact = client.run(json.dumps({"probe": True}), should_stop)
    except NpuJobError as error:
        return {"error": str(error)}
    if not isinstance(artifact, dict):
        return {"error": "the NPU probe returned no report"}
    return artifact


def _apply_preflight(
    config: dict[str, Any], report: dict[str, Any], chat_ok: bool, emit: Emit,
) -> dict[str, Any]:
    """Switch off each skill the probe could not satisfy, and refuse if nothing can run."""
    result = assess(report)
    for note in result.notes:
        emit(events.log("info", note))
    if not result.fold_ok:
        reason = result.fold_reason or str(report.get("error") or "unknown")
        raise _Refusal(f"this NPU host cannot fold a candidate: {reason}")
    weights = dict(config.get("skill_weights") or DEFAULT_SKILL_WEIGHTS)
    for skill, reason in result.unavailable.items():
        weights[skill] = 0.0
        emit(events.log("warn", f"skill {skill} is off for this run: {reason}"))
    runnable = [
        skill for skill in (POINT_SKILL, FULL_SKILL, ESM_SKILL, MPNN_SKILL)
        if float(weights.get(skill, 0.0) or 0.0) > 0 and (skill not in CHAT_SKILLS or chat_ok)
    ]
    if not runnable:
        detail = "; ".join(f"{skill}: {reason}" for skill, reason in result.unavailable.items())
        raise _Refusal(f"no skill can run on this host ({detail or 'no skill weight is set'})")
    return {**config, "skill_weights": weights}


def _preflight(
    config: dict[str, Any], complete: Optional[CompleteFn], spec: RunSpec,
    should_stop: Callable[[], bool], emit: Emit,
) -> dict[str, Any]:
    report = _npu_probe(spec, should_stop)
    return _apply_preflight(config, report, complete is not None, emit)


def _npu_measure(spec: RunSpec, should_stop: Callable[[], bool]) -> MeasureFn:
    """One runner execution returns the proposal, the fold, and the backbone."""
    from .npu_job import NpuJobError, interpret_npu_job, npu_client_from_spec

    try:
        client = npu_client_from_spec(spec.options, spec.candidate_timeout_seconds)
        proxy = getattr(client, "transport", "runner") == "api"
        parallel_limit = client.cdr_capacity() if proxy else 1
    except NpuJobError as error:
        raise _Refusal(str(error)) from error
    criteria = list(spec.scorecard.get("criteria") or [])
    metric = str(criteria[0].get("id") or "score") if criteria else "score"

    def measure(payload: dict[str, Any]) -> dict[str, Any]:
        batch_stop = payload.get("_batch_stop", lambda: False)
        stopped = lambda: should_stop() or batch_stop()
        if stopped():
            return {"ok": False, "error": "the search was stopped"}
        payload = {**payload, "fold_lane": payload.get("_device_slot", 0)}
        code = json.dumps({key: value for key, value in payload.items() if key not in {"_device_slot", "_batch_stop"}}, sort_keys=True)
        kwargs = {"device_slot": payload.get("_device_slot", 0)} if proxy and not payload.get("analysis_tool") else {}
        for wait in (*RUNNER_RETRY_WAITS, None):
            try:
                job, artifact = client.run(code, stopped, **kwargs)
                break
            except NpuJobError as error:
                if "CDR placement changed" in str(error):
                    return {"ok": False, "error": str(error), "runner_lost": True}
                if not _runner_absent(error):
                    return {"ok": False, "error": str(error)}
                # A refused submission never reached the runner, so trying again cannot
                # put a second fold on the card. A lost status read might have run it.
                # Only the proxy's pre-dispatch 409 refusal is safe to retry.
                # A lost POST response may already have launched the fold.
                if wait is None or not str(error).startswith("runner POST /shell-executions returned 409:"):
                    return {"ok": False, "error": str(error), "runner_lost": True}
                if not _pause(wait, stopped):
                    return {"ok": False, "error": "the search was stopped"}
        if job.get("status") == "unknown":
            return {"ok": False, "runner_lost": True, "error": "runner execution did not reach a verified terminal state"}
        if artifact and artifact.get("proposal") == "empty":
            return {
                "ok": False,
                "empty": True,
                "error": str(artifact.get("error") or "the model returned no CDR mutations"),
            }
        if job.get("status") == "completed" and artifact and artifact.get("proposal") == "generated" and artifact.get("device") == "npu":
            return {"generated": True, "portfolio": artifact.get("portfolio"), "skill": artifact.get("skill")}
        if payload.get("analysis_tool"):
            if isinstance(artifact, dict):
                return {"tool_result": artifact.get("tool_result")}
            detail = str(job.get("detail") or "no output from the runner")
            return {"error": f"analysis job {job.get('status') or 'unknown'} returned no artifact: {detail}"}
        readings = artifact.get("readings") if isinstance(artifact, dict) else None
        if isinstance(readings, list):
            # One job folded the whole chunk (the harness's batch inference):
            # score each reading on its own, and let the caller map them back.
            scored = []
            for item in readings:
                one = item if isinstance(item, dict) else {}
                if not isinstance(one.get("device"), str):
                    one = {**one, "device": "npu"}
                valid, metrics, error = interpret_npu_job(job, one, metric_key=metric)
                scored.append(_measure_reading(one, valid, metrics, error))
            if "candidates" not in payload:
                # A single candidate (the starting point, or one fold) is read
                # directly: the caller asked for one measurement, not a batch.
                return scored[0] if scored else {"ok": False, "error": "the fold returned no reading"}
            return {"readings": scored, "ok": any(reading.get("ok") for reading in scored), "device": "npu"}
        valid, metrics, error = interpret_npu_job(job, artifact, metric_key=metric)
        return _measure_reading(artifact, valid, metrics, error)

    measure.parallel_limit = parallel_limit
    return measure


def _binder_map(config: dict[str, Any], parent: "_Member") -> list[str]:
    """Read the binder the way a person reads a construct: CDR blocks, then the window.

    The terse prompts ("Return JSON only") gave the model a bare sequence and a
    list of integers; a proposal written against that reads like a benchmark
    fixture rather than a design brief, and it produced junk mutations outside
    the window. Naming the construct, showing the residues in the editable loop
    and stating what the fold already measured makes the request concrete.
    """
    sequence = parent.sequence
    lines = [f"Binder chain {config['chain']} ({len(sequence)} aa) - CDR blocks:"]
    for start, end in config["cdr_regions"]:
        block = sequence[max(0, start - 1):end]
        editable = all(position in config["mutable"] for position in range(start, end + 1))
        lines.append(f"  {start:>3}-{end:<3} {block:<14} {'<- editable window' if editable else '(framework, do not edit)'}")
    window = sorted(config["mutable"])
    residues = " ".join(f"{position}{sequence[position - 1]}" for position in window
                       if 0 < position <= len(sequence))
    lines.append(f"Editable positions {window[0]}-{window[-1]} (1-based, current residue attached):")
    lines.append("  " + residues)
    lines.append(f"Full binder sequence: {sequence}")
    return lines


def _evidence(
    config: dict[str, Any], parent: _Member, state: dict[str, Any] | None,
) -> list[str]:
    """The context blocks the harness design prompt carries around a proposal.

    Scoring evidence is the difference between a blind edit and a directed one:
    the fold already measured ipTM, pLDDT and the contact fractions, and the
    gate already said why it refused a sequence.
    """
    state = state or {}
    lines = [
        "=== OBJECTIVE ===",
        "- Minimize the OpenDDE fold loss; the reported score is -loss, so a higher score is better.",
        "- Loss combines pLDDT, interface pLDDT, PAE, interface PAE, ipTM, contact and radius terms,",
        "  minus 0.1 x the ESM-2 pseudo-log-likelihood.",
        "- A sequence only enters the population when the 5 A contact gate passes:",
        "  the CDR share of interface contacts must exceed 0.5.",
    ]
    # The harness design context names the target; without it the model cannot tell what the CDRs bind.
    lines.extend([
        "",
        "=== TARGET ===",
        f"- Chain {config['target_chain']} sequence: {config['target_sequence']}",
        f"- Hotspots (1-based): {config['target_hotspots'] or 'none given'}",
    ])
    if state.get("analysis"):
        lines.extend(["", "=== ANTIBODY HEADER / CDR MAP ===", str(state["analysis"])])
    memories = state.get("memories") or []
    lines.extend(["", "=== LONG-TERM DESIGN MEMORY ===", "\n".join(memories) if memories else "none"])
    lines.extend(["", "=== PARENT ===", f"- Score: {parent.score}"])
    if parent.metrics:
        for name in ("iptm", "plddt", "cdr_contact_fraction", "framework_contact_fraction", "esm2"):
            if parent.metrics.get(name) is not None:
                lines.append(f"- {name}: {parent.metrics[name]}")
        components = parent.metrics.get("components")
        if isinstance(components, dict):
            worst = sorted(components.items(), key=lambda item: -float(item[1] or 0.0))[:4]
            lines.append("- Largest loss terms: " + ", ".join(f"{k}={v}" for k, v in worst))
    if parent.gate:
        lines.append(f"- Gate feedback: {parent.gate}")
    working = state.get("working")
    if isinstance(working, dict) and working.get("sequence") != parent.sequence:
        lines.extend(["", "=== WORKING PARENT (best sequence measured so far that the gate refused) ==="])
        working_metrics = working.get("metrics") or {}
        lines.append(f"- Score: {working.get('score')}")
        for name in ("iptm", "cdr_contact_fraction"):
            if working_metrics.get(name) is not None:
                lines.append(f"- {name}: {working_metrics[name]}")
        if working.get("gate"):
            lines.append(f"- Gate feedback: {working['gate']}")
    population = state.get("population") or []
    if population:
        lines.extend(["", "=== POPULATION ==="])
        for item in population[:8]:
            lines.append(
                f"- node {item['node']} score {item['score']} depth {item['depth']} {item['summary']}"
            )
    tries = state.get("tries") or []
    if tries:
        lines.extend(["", "=== ALREADY MEASURED (do not repeat these edits) ==="])
        for item in tries[-14:]:
            gate = f" gate: {item['gate']}" if item.get("gate") else ""
            lines.append(f"- {item['summary'] or 'no change'} -> score {item['score']}{gate}")
    lines.extend([
        "",
        "=== SEARCH STATE ===",
        f"- Best score so far: {state.get('best')}",
        f"- Consecutive cycles without global-best improvement: {int(state.get('streak') or 0)}",
        "- " + (
            "Use the gate evidence and the measured history to choose a basin-changing proposal."
            if state.get("streak") else "Continue refining the improved lineage."
        ),
    ])
    if state.get("reflection") and state["reflection"] != "none":
        lines.extend(["", "=== REFLECTION (latest reflected cycle) ===", str(state["reflection"])])
    return lines


def _analyze(complete: CompleteFn, config: dict[str, Any]) -> str:
    """One opening read of the CDR map, the harness analyze phase."""
    if callable(getattr(complete, "analyze", None)):
        return complete.analyze(config)
    groups = "; ".join(f"{start}-{end}" for start, end in config["cdr_regions"])
    prompt = "\n".join([
        "Return plain text under 120 words. Do not name or discuss the protein.",
        "Describe the designable loops of this binder and the CDR-localized strategy for later edits.",
        "Rules, as the harness analyze agent:",
        "- Use 1-based sequence positions and inclusive ranges, verified against the supplied sequence.",
        "- The CDR ranges are the annotation. Do not infer CDRs from anything else.",
        "- Never invent residue-residue contacts, interaction geometry, or affinity.",
        "- Mark sequence-derived hypotheses as hypotheses. Only state observations the evidence supports.",
        "- Do not explain standard concepts. Be concise.",
        f"Chain {config['chain']} sequence:\n{config['sequence']}",
        f"Designable CDR ranges (1-based, last range is CDR3): {groups}.",
        f"Target chain {config['target_chain']} sequence:\n{config['target_sequence']}",
        f"Target hotspots (1-based): {config['target_hotspots'] or 'none given'}.",
    ])
    try:
        return complete(prompt).strip()[:900] or "none"
    except _Refusal:
        return "none"


def _reflect(complete: CompleteFn, cycle: int, skill: str, results: list[dict[str, Any]]) -> str:
    """Summarise the cycle that just folded, the harness reflect phase."""
    if not results:
        return "none"
    if callable(getattr(complete, "reflect", None)):
        return complete.reflect(cycle, skill, results)
    lines = [
        "Return plain text under 80 words. Do not name or discuss the protein.",
        f"Cycle {cycle} used skill `{skill}`. These edits were folded:",
    ]
    for item in results:
        gate = f" gate: {item['gate']}" if item.get("gate") else ""
        lines.append(f"- {item['summary'] or 'no change'} -> score {item['score']}{gate}")
    lines.extend([
        "Use only the evidence above. Higher score is better; a score of None was not measured.",
        "Never invent contacts or measurements. Mark anything the evidence does not show as unknown.",
        "Say which positions or substitutions helped, which hurt, and what the next cycle should try.",
    ])
    try:
        return complete("\n".join(lines)).strip()[:600] or "none"
    except _Refusal:
        return "none"


def _mutation_groups(parsed: Any) -> list | None:
    """Mutation groups from either design shape the model may return.

    The host request asks for a top-level ``mutations`` array, but the harness
    design contract the model follows returns ``candidates[].mutations``. Both
    carry the same groups, so accept either instead of skipping the cycle.
    """
    if not isinstance(parsed, dict):
        return None
    if isinstance(parsed.get("mutations"), list):
        return parsed["mutations"]
    candidates = parsed.get("candidates")
    if isinstance(candidates, list):
        return [item["mutations"] for item in candidates
                if isinstance(item, dict) and isinstance(item.get("mutations"), list)]
    return None


def _repair_lines(repair: list[str] | None) -> list[str]:
    """The harness repair turn: fill only what is still missing."""
    if not repair:
        return []
    return [
        "",
        "Repair only the missing invalid candidates. Preserve this skill.",
        "Do not repeat sequences that were already accepted.",
        "Validation errors: " + "; ".join(repair),
        "Return corrected JSON only.",
    ]


def _proposals(
    complete: CompleteFn, config: dict[str, Any], parent: _Member, count: int,
    state: dict[str, Any] | None = None, repair: list[str] | None = None,
) -> list[list[list[Any]]]:
    prompt = "\n".join([
        "You are designing a VHH (nanobody) that binds the SARS-CoV-2 nucleocapsid protein.",
        f"The binder is chain {config['chain']} and the antigen is chain {config['target_chain']};",
        "the fold model scores the complex and the campaign keeps sequences whose interface is",
        "dominated by the CDR loops and that touch the antigen hotspots.",
        "",
        f"Task: propose {count} variants of the current binder, each with "
        f"{config['mutation_min']}-{config['mutation_max']} substitutions, all inside the editable window.",
        "",
        *_binder_map(config, parent),
        "",
        "Design guidance:",
        "- Only the editable window may change; every framework residue must stay as it is.",
        "- Prefer substitutions that can add polar or aromatic contacts toward the hotspots;",
        "  avoid changing the loop length.",
        "- Do not introduce a cysteine unless CDR3 already has one, and avoid creating an",
        "  N-X-S/T sequon (glycosylation motif) inside the loop.",
        "- Each variant must be a different sequence, not the same mutations restated.",
        "",
        *_evidence(config, parent, state),
        "",
        "Return JSON only, one array per variant, positions 1-based, chain id copied exactly:",
        '{"mutations": [[["D", 102, "W"], ["D", 105, "K"]], [["D", 106, "R"]]]}',
        *_repair_lines(repair),
    ])
    design = getattr(complete, "design_for_skill", None)
    text = design(prompt, POINT_SKILL) if callable(design) else complete(prompt)
    try:
        start, end = text.find("{"), text.rfind("}")
        parsed = json.loads(text[start:end + 1] if start >= 0 and end > start else text)
    except json.JSONDecodeError as error:
        raise _Refusal("the model did not return JSON") from error
    groups = _mutation_groups(parsed)
    if not isinstance(groups, list):
        raise _Refusal("the model JSON has no mutations list")
    proposals: list[list[list[Any]]] = []
    for group in groups[:count]:
        if isinstance(group, list) and group and all(isinstance(item, list) for item in group):
            proposals.append(group)
    return proposals


def _proposals_full(
    complete: CompleteFn, config: dict[str, Any], parent: _Member, count: int,
    state: dict[str, Any] | None = None, repair: list[str] | None = None,
) -> list[list[list[Any]]]:
    """Ask for a complete CDR assignment, then keep only residues that change."""
    ordered = sorted(config["mutable"])
    prompt = "\n".join([
        "You are designing a VHH (nanobody) that binds the SARS-CoV-2 nucleocapsid protein.",
        f"The binder is chain {config['chain']} and the antigen is chain {config['target_chain']}.",
        "",
        f"Task: propose {count} complete redesigns of the CDR3 loop. Give the full assignment of",
        f"the {len(ordered)} editable positions (keep the loop length), changing at least three of them.",
        "The rest of the framework stays untouched.",
        "",
        *_binder_map(config, parent),
        "",
        "Design guidance:",
        "- Design the loop as a unit: a beta-hairpin-like tip that can sit against the antigen",
        "  hotspots, with a polar or aromatic residue at the tip positions.",
        "- Keep the loop length fixed so the framework geometry does not have to move.",
        "- Do not introduce a cysteine unless CDR3 already has one, and avoid N-X-S/T sequons.",
        "- Each candidate must be a different sequence.",
        "",
        *_evidence(config, parent, state),
        "",
        "Return JSON only, one array per variant, positions 1-based, chain id copied exactly:",
        '{"mutations": [[["D", 99, "Y"], ["D", 100, "T"], ["D", 101, "A"]]]}',
        *_repair_lines(repair),
    ])
    design = getattr(complete, "design_for_skill", None)
    text = design(prompt, FULL_SKILL) if callable(design) else complete(prompt)
    try:
        start, end = text.find("{"), text.rfind("}")
        parsed = json.loads(text[start:end + 1] if start >= 0 and end > start else text)
    except json.JSONDecodeError as error:
        raise _Refusal("the model did not return JSON") from error
    groups = _mutation_groups(parsed)
    if not isinstance(groups, list):
        raise _Refusal("the model JSON has no mutations list")
    expected = {(config["chain"], pos) for pos in ordered}
    proposals: list[list[list[Any]]] = []
    for group in groups[:count]:
        if not isinstance(group, list) or not group or not all(isinstance(item, list) for item in group):
            continue
        covered: set[tuple[str, int]] = set()
        changed: list[list[Any]] = []
        valid = True
        for item in group:
            if len(item) != 3:
                valid = False
                break
            if type(item[1]) is not int:
                valid = False
                break
            chain, pos, amino = str(item[0]), int(item[1]), str(item[2])
            key = (chain, pos)
            if key in covered or key not in expected or amino not in AMINO_ACIDS:
                valid = False
                break
            covered.add(key)
            if parent.sequence[pos - 1] != amino:
                changed.append([chain, pos, amino])
        if not valid or covered != expected or not changed:
            continue
        proposals.append(changed)
    if not proposals:
        raise _Refusal("the model returned no complete CDR redesign")
    return proposals


def _fill_chat_proposals(
    complete: CompleteFn, config: dict[str, Any], parent: _Member, count: int,
    state: dict[str, Any] | None, skill: str, tried: set[str],
) -> tuple[list[list[list[Any]]], list[dict[str, str]]]:
    """Ask the design model up to three times for a full point or redesign batch.

    Matches the harness design loop: only these two skills are repaired, each
    repair asks for the sequences still missing, and a non-empty remainder is
    kept. No valid sequence after the three attempts fails the cycle.
    """
    ask = _proposals_full if skill == FULL_SKILL else _proposals
    accepted: list[list[list[Any]]] = []
    seen = set(tried)
    notes: list[str] = []
    last_skipped: list[dict[str, str]] = []
    for attempt in range(3):
        if len(accepted) >= count:
            break
        try:
            groups = ask(complete, config, parent, count - len(accepted), state, notes or None)
        except _Refusal as error:
            notes = [str(error)]
            last_skipped = [{"summary": "repair", "reason": str(error)}]
            continue
        rejected: list[dict[str, str]] = []
        fresh: list[str] = []
        for mutations in groups:
            child, summary, error = _apply(parent.sequence, config, mutations)
            reason = error or "this sequence was already proposed"
            if child is None or child in seen:
                rejected.append({"summary": summary, "reason": reason})
                fresh.append(f"{summary}: {reason}")
                continue
            seen.add(child)
            accepted.append(mutations)
            if len(accepted) >= count:
                break
        last_skipped = rejected
        if len(accepted) >= count:
            break
        kept = []
        for mutations in accepted:
            _child, summary, _error = _apply(parent.sequence, config, mutations)
            if summary:
                kept.append(f"already accepted {summary}")
        notes = [*kept, *fresh] or ["the batch is still short"]
    if not accepted:
        raise _Refusal(notes[-1] if notes else "the model returned no new CDR mutations")
    return accepted, last_skipped


def _mutations_between(parent: str, child: str, mutable: set[int], chain: str) -> list[list[Any]]:
    """The substitutions that turn the parent into a proposed sequence.

    SolubleMPNN and the ESM-2 path hand back a *sequence*; the mutation list that
    travelled with it can be empty, shifted, or longer than the designable window,
    and the validator then refuses an otherwise good candidate ("a candidate must
    contain 1 to 12 CDR substitutions"). Deriving the edits here makes the
    proposal's own bookkeeping irrelevant.
    """
    if not isinstance(child, str) or len(child) != len(parent):
        return []
    return [[chain, position, child[position - 1]]
            for position in sorted(mutable)
            if 0 < position <= len(parent) and parent[position - 1] != child[position - 1]]


def _apply(
    sequence: str, config: dict[str, Any], mutations: list[list[Any]],
) -> tuple[str | None, str, str]:
    child = sequence
    notes: list[str] = []
    seen: set[int] = set()
    low, high = int(config["mutation_min"]), int(config["mutation_max"])
    if not low <= len(mutations) <= high:
        return None, "mutation count", f"a candidate must contain {low} to {high} CDR substitutions"
    for mutation in mutations:
        if len(mutation) != 3:
            return None, "bad mutation", "a mutation is [chain, position, amino acid]"
        if type(mutation[1]) is not int:
            return None, "bad position", "a mutation position must be an integer"
        chain, pos, amino = str(mutation[0]), int(mutation[1]), str(mutation[2])
        if chain != config["chain"]:
            return None, f"{chain}{pos}", "the mutation names a different chain"
        if pos not in config["mutable"]:
            return None, f"{chain}{pos}{amino}", "the position is outside the CDRs"
        if pos in seen or amino not in AMINO_ACIDS:
            return None, f"{chain}{pos}{amino}", "the substitution is duplicated or not an amino acid"
        if child[pos - 1] == amino:
            return None, f"{chain}{pos}{amino}", "the substitution does not change the residue"
        seen.add(pos)
        child = child[:pos - 1] + amino + child[pos:]
        notes.append(f"{chain}{pos}{sequence[pos - 1]}{amino}")
    return child, " ".join(notes), ""


def _cdr_slices(sequence: str, regions: list) -> list[str]:
    return [sequence[int(start) - 1:int(end)] for start, end in regions]


def _edit_distance(left: str, right: str) -> float:
    """Normalised edit distance, as the harness ``_normalized_edit_distance``."""
    if left == right:
        return 0.0
    normalizer = max(len(left), len(right))
    if normalizer == 0:
        return 0.0
    if len(left) == len(right):
        return sum(a != b for a, b in zip(left, right)) / normalizer
    previous = list(range(len(right) + 1))
    for left_index, left_residue in enumerate(left, start=1):
        current = [left_index]
        for right_index, right_residue in enumerate(right, start=1):
            current.append(min(
                current[-1] + 1,
                previous[right_index] + 1,
                previous[right_index - 1] + (left_residue != right_residue),
            ))
        previous = current
    return previous[-1] / normalizer


def _cdr_distance(left: list[str], right: list[str]) -> float:
    """Weighted CDR distance. Three CDRs on one chain weigh 0.25, 0.25, 0.50 as the harness does."""
    pairs = list(zip_longest(left, right, fillvalue=""))
    if not pairs:
        return 0.0
    weights = [0.25, 0.25, 0.50] if len(pairs) == 3 else [1.0 / len(pairs)] * len(pairs)
    return sum(weight * _edit_distance(a, b) for weight, (a, b) in zip(weights, pairs))


def _mutation_tokens(reference: list[str], regions: list[str]) -> tuple[set[str], set[str]]:
    """Positions and substitutions that differ from the starting CDRs, as the harness tokens them."""
    positions: set[str] = set()
    mutations: set[str] = set()
    for index, (left, right) in enumerate(zip_longest(reference, regions, fillvalue="")):
        prefix = f"CDR{index + 1}"
        matcher = difflib.SequenceMatcher(a=left, b=right, autojunk=False)
        for tag, i1, i2, j1, j2 in matcher.get_opcodes():
            if tag == "equal":
                continue
            paired = min(i2 - i1, j2 - j1)
            for offset in range(paired):
                position = f"{prefix}:{i1 + offset + 1}"
                positions.add(position)
                mutations.add(f"{position}:{left[i1 + offset]}>{right[j1 + offset]}")
            for left_index in range(i1 + paired, i2):
                position = f"{prefix}:{left_index + 1}"
                positions.add(position)
                mutations.add(f"{position}:{left[left_index]}>-")
            for insertion, right_index in enumerate(range(j1 + paired, j2), start=1):
                position = f"{prefix}:ins{i2 + 1}.{insertion}"
                positions.add(position)
                mutations.add(f"{position}:->{right[right_index]}")
    return positions, mutations


def _retain(
    members: list[_Member], config: dict[str, Any], reference: list[str],
) -> tuple[set[int], dict[int, str]]:
    """Which members the population keeps: best first, then the harness constraints.

    The order is the harness ``ConstrainedElitePopulation.update``: duplicates and
    capacity first, then the minimum CDR distance to every kept member, then the
    per-position and per-mutation reuse caps counted against the starting CDRs.
    """
    cap = max(1, int(config.get("population_size") or POPULATION_SIZE))
    min_distance = float(config.get("constrained_min_cdr_distance", MIN_CDR_DISTANCE))
    position_cap = max(1, math.ceil(cap * float(
        config.get("constrained_max_position_reuse_fraction", POSITION_REUSE_FRACTION))))
    mutation_cap = max(1, math.ceil(cap * float(
        config.get("constrained_max_mutation_reuse_fraction", MUTATION_REUSE_FRACTION))))
    kept: set[int] = set()
    actions: dict[int, str] = {}
    kept_regions: list[list[str]] = []
    positions_used: dict[str, int] = {}
    mutations_used: dict[str, int] = {}
    seen: set[str] = set()
    for member in sorted(members, key=lambda item: item.score, reverse=True):
        if member.sequence in seen:
            actions[member.index] = "duplicate_not_retained"
            continue
        seen.add(member.sequence)
        if len(kept_regions) >= cap:
            actions[member.index] = "capacity_not_retained"
            continue
        regions = _cdr_slices(member.sequence, config["cdr_regions"])
        nearest = min((_cdr_distance(regions, other) for other in kept_regions), default=math.inf)
        if nearest < min_distance:
            actions[member.index] = "cdr_distance_not_retained"
            continue
        positions, mutations = _mutation_tokens(reference, regions)
        if any(positions_used.get(token, 0) >= position_cap for token in positions):
            actions[member.index] = "position_reuse_not_retained"
            continue
        if any(mutations_used.get(token, 0) >= mutation_cap for token in mutations):
            actions[member.index] = "mutation_reuse_not_retained"
            continue
        kept.add(member.index)
        kept_regions.append(regions)
        actions[member.index] = "retained_constrained_elite"
        for token in positions:
            positions_used[token] = positions_used.get(token, 0) + 1
        for token in mutations:
            mutations_used[token] = mutations_used.get(token, 0) + 1
    return kept, actions


def _prefer_working(candidate: _Member, incumbent: _Member | None) -> _Member:
    """The harness ``WorkingParentTracker``: higher CDR contact fraction first, then score."""
    if incumbent is None:
        return candidate

    def contact(member: _Member) -> float:
        value = (member.metrics or {}).get("cdr_contact_fraction")
        return float(value) if isinstance(value, (int, float)) else 0.0

    def score(member: _Member) -> float:
        return float(member.score) if isinstance(member.score, (int, float)) else -math.inf

    if contact(candidate) != contact(incumbent):
        return candidate if contact(candidate) > contact(incumbent) else incumbent
    return candidate if score(candidate) > score(incumbent) else incumbent


#: The harness ``QUALITY_CHECK_SYSTEM_PROMPT``, verbatim. The completion call has no system
#: role yet, so it leads the quality prompt as its first block.
QUALITY_SYSTEM_PROMPT = """You are the Antibody Quality Agent.

Assess only the candidates and current-run evidence supplied by the workflow.
Treat objective measurements as authoritative, preserve candidate IDs exactly,
and never invent measurements, residue annotations, or experimental facts.
Missing evidence is uncertainty. Return the configured structured output with
one result for every supplied candidate and no additional candidates. Keep all
reasoning concise and use normal English spacing."""

#: The harness ``QUALITY_CHECK_BATCH_PROMPT`` layout, with the structured output
#: replaced by a JSON shape this engine parses itself.
QUALITY_PROMPT = "\n".join([
    "Assess the supplied antibody candidates.",
    "",
    "Return JSON only, shaped as {\"results\": {\"<candidate id>\": {\"pass_check\": true, \"reasoning\": \"<short>\"}}}.",
    "Include every supplied candidate ID exactly once. Do not alter or recompute the objective evidence.",
    "",
    "<antibody_identification>",
    "{analysis}",
    "</antibody_identification>",
    "",
    "<objective_developability_evidence>",
    "```json",
    "{objective}",
    "```",
    "</objective_developability_evidence>",
    "",
    "<candidates>",
    "{candidates}",
    "</candidates>",
])


def _context_json(value: Any) -> str:
    """The harness ``context_json``: compact, sorted keys, non-ASCII kept."""
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str)


def _developability_objective(keys: list[str]) -> dict[str, Any]:
    """The objective developability result the harness gets for antibody candidates.

    The open-source harness backend (``servers/backends/developability_filter.py``) is a
    stub that returns ``{"available": False}`` per candidate, and the harness wraps it as
    ``{"summary": ..., "results": ...}``. The colleague's CRLF2 run logged
    ``available:false``, so the quality agent judges from sequence alone. A real
    developability backend would add evidence the harness never had.
    """
    results = {key: {"available": False} for key in keys}
    return {"summary": results, "results": results}


def _quality_verdicts(
    complete: CompleteFn | None,
    analysis: str,
    readings: list[dict[str, Any]],
    *,
    exempt: bool,
    enabled: bool = True,
    threshold: float = QUALITY_THRESHOLD,
) -> tuple[list[bool | None], str]:
    """One batch quality check over the folds that passed the gate with ipTM at the threshold.

    Returns a verdict per reading: ``None`` when the check does not apply, otherwise
    whether the model let the candidate into the population. A candidate is admitted
    only when its ``pass_check`` is true. A phase failure returns an error so the
    engine retries the uncommitted cycle, including its folds. Missing candidate
    verdicts reject only those candidates, matching Harness's admission rule.
    """
    verdicts: list[bool | None] = [None] * len(readings)
    if complete is None or exempt or not enabled:
        return verdicts, ""
    eligible: dict[str, int] = {}
    summaries: list[dict[str, Any]] = []
    for index, reading in enumerate(readings):
        metrics = reading.get("metrics") or {}
        iptm = metrics.get("iptm")
        if not reading.get("ok") or reading.get("error"):
            continue
        if not isinstance(iptm, (int, float)) or float(iptm) < threshold:
            continue
        key = f"c{index}"
        eligible[key] = index
        summaries.append({
            "candidate_id": key,
            "sequence": reading.get("sequence"),
            "score": reading.get("score"),
            "metrics": {name: metrics.get(name) for name in REPORTED_METRICS if name in metrics},
        })
    if not eligible:
        return verdicts, ""
    objective = _developability_objective(list(eligible))
    prompt = "\n\n".join([
        QUALITY_SYSTEM_PROMPT,
        QUALITY_PROMPT.replace("{analysis}", analysis)
        .replace("{objective}", _context_json(objective))
        .replace("{candidates}", _context_json(summaries)),
    ])
    try:
        if callable(getattr(complete, "quality", None)):
            complete.tools.quality_candidates = summaries
            text = complete.quality(prompt)
        else:
            text = complete(prompt)
        start, end = text.find("{"), text.rfind("}")
        parsed = json.loads(text[start:end + 1] if start >= 0 and end > start else text)
        results = parsed.get("results") if isinstance(parsed, dict) else None
        if not isinstance(results, dict):
            raise ValueError("the quality check returned no results object")
        if any(not isinstance(item, dict) or type(item.get("pass_check")) is not bool for item in results.values()):
            raise ValueError("quality pass_check must be a boolean for every candidate")
    except Exception as error:  # the model call or its JSON failed; nothing from this batch is admitted
        for index in eligible.values():
            verdicts[index] = False
        return verdicts, str(error)
    for key, index in eligible.items():
        item = results.get(key)
        passed = isinstance(item, dict) and item.get("pass_check") is True
        verdicts[index] = passed
    return verdicts, ""


def _select(
    population: list[_Member],
    temperature: float,
    rng: random.Random,
    uniform_fraction: float = DEFAULT_UNIFORM_FRACTION,
) -> _Member:
    scored = [member for member in population if member.score is not None]
    pool = sorted(scored or population, key=lambda member: member.score if member.score is not None else -math.inf, reverse=True)
    if len(pool) == 1:
        return pool[0]
    finite = [member.score for member in pool if member.score is not None and math.isfinite(member.score)]
    if not finite or max(finite) == min(finite):
        softmax = [1.0] * len(pool)
    else:
        lower, upper = min(finite), max(finite)
        softmax = [
            math.exp(max(-700.0, ((member.score - lower) / (upper - lower) - 1.0) / max(temperature, 1e-6)))
            if member.score is not None else 0.0
            for member in pool
        ]
    total = sum(softmax)
    mix = min(1.0, max(0.0, float(uniform_fraction)))
    uniform = mix / len(pool)
    weights = [(1.0 - mix) * value / total + uniform for value in softmax]
    draw = rng.random() * sum(weights)
    cursor = 0.0
    for member, weight in zip(pool, weights):
        cursor += weight
        if draw <= cursor:
            return member
    return pool[-1]


def _temperature(cycle: int, cycles: int) -> float:
    """Anneal 1.0 to 0.2 geometrically over the cycles, as ``ParentSampler.temperature`` does."""
    progress = min(1.0, max(0.0, cycle / max(1, cycles - 1)))
    return 1.0 * (0.2 / 1.0) ** progress


def _score_of(population: list[_Member], index: int) -> float:
    for member in population:
        if member.index == index and member.score is not None:
            return member.score
    return float("-inf")


def positive_llr_substitutions(
    rows: list[dict[str, Any]], mutable: set[int], chain: str, limit: int,
) -> list[list[list[Any]]]:
    """Rank CDR substitutions by a positive ESM-2 log-likelihood ratio.

    Each row is one 1-based position from a deep mutational scan: ``Pos``,
    ``WT``, and one number per amino acid. A positive ratio is more plausible
    than the parent residue. Positions outside ``mutable`` stay fixed. Each
    returned group is a single substitution, highest ratio first.
    """
    ranked: list[tuple[float, int, str]] = []
    for row in rows:
        position = row.get("Pos")
        wild = row.get("WT")
        if isinstance(position, bool) or not isinstance(position, int) or position not in mutable:
            continue
        if not isinstance(wild, str) or len(wild) != 1:
            continue
        for amino, value in row.items():
            if amino in {"Pos", "WT", "WT_Score"} or amino not in AMINO_ACIDS or amino == wild:
                continue
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
                continue
            ratio = float(value)
            if ratio > 0:
                ranked.append((ratio, position, amino))
    ranked.sort(key=lambda item: (-item[0], item[1], item[2]))
    return [[[chain, position, amino]] for _, position, amino in ranked[:max(0, limit)]]


def _digest(sequence: str) -> str:
    return "sha256:" + hashlib.sha256(sequence.encode("utf-8")).hexdigest()
