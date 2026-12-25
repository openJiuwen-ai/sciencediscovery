# Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
"""A CDR search that runs on CPU: the NPU measurement is replaced, nothing else.

The real CDR engine hands every candidate to OpenDDE on an NPU and folds it.
That makes the rest of the feature — routing, phases, gate, quality check,
constrained elite population, events, API and UI — untestable on a machine with
no NPU. This module keeps that machinery exactly as it is and replaces only the
measurement seam that `CdrEngine` accepts through ``measure=``:

* fold: a deterministic heuristic over the sequence, not a structure model
* generation: point mutations inside the CDR regions toward a planted motif,
  not ESM-2 or SolubleMPNN
* analysis tools: synthetic evidence, not PLIP/epitope/ProTreK
* probe: skipped, because `CdrEngine` does not probe when a measurement is
  injected

Everything the engine does with the result — the 5 Å gate verdict, the quality
call, population constraints, retries, budget arithmetic, terminal events — is
the production code path. Model calls for the design/quality/reflect phases are
*not* mocked: when the run carries a model proxy they go to the real model, so
a chat-driven CDR run can be exercised end to end on CPU.

Scores are synthetic and must never be read as structural evidence. Every
reading carries ``metrics["mock"] = True`` and ``metrics["formula"] =
"cdr-mock-v1"``, and the run starts with a log line that says so.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import sys
import threading
import time
import uuid
from typing import Any, Callable, Iterable

from . import events
from .cdr_engine import CdrEngine
from .engine import RunSpec

#: Reported next to the real evaluator's ``vhh-confidence-contact8-proxy-v2`` so
#: a reader can tell which numbers came from where.
MOCK_FORMULA = "cdr-mock-v1"

#: Mirrors the weights of the production evaluator, so the loss components a
#: prompt sees have the same names and rough scale.
MOCK_WEIGHTS = {
    "plddt": 1.0,
    "i_plddt": 1.0,
    "pae": 0.1,
    "i_pae": 0.5,
    "i_ptm": 1.0,
    "con": 0.1,
    "i_con": 0.1,
    "rg": 0.1,
    "dgram_cce": 0.01,
}

AMINO_ACIDS = "ACDEFGHIKLMNPQRSTVWY"

#: The gate the production evaluator applies: a CDR contact fraction above one
#: half, and CDR3 touching a hotspot when hotspots are configured.
GATE_FRACTION = 0.5

#: A backbone shaped like what the evaluator hands back, so the SolubleMPNN
#: route stays legal and the payload keeps its ``parent_backbone_pdb``.
MOCK_BACKBONE = (
    "ATOM      1  CA  ALA D   1       0.000   0.000   0.000  1.00  0.00           C\n"
    "ATOM      2  CA  ALA A   1       4.000   0.000   0.000  1.00  0.00           C\n"
    "END\n"
)

SCENARIOS = ("normal", "gate_fail", "runner_lost_once", "empty", "slow")


def _mutable(regions: Iterable[Iterable[int]]) -> list[int]:
    """1-based positions covered by the CDR ranges, in order and without repeats."""
    positions: list[int] = []
    seen: set[int] = set()
    for start, end in regions:
        for position in range(int(start), int(end) + 1):
            if position not in seen:
                seen.add(position)
                positions.append(position)
    return positions


def _motif(target_sequence: str, positions: list[int], hotspots: list[int]) -> dict[int, str]:
    """The hidden sequence the mock search is climbing toward.

    Derived only from the starting point, so the same baseline always produces
    the same landscape and two runs can be compared exactly. It is a fixture,
    not a model of binding.
    """
    seed = sum(ord(letter) for letter in target_sequence) * 131 + sum(hotspots or [1]) * 17 + len(positions)
    generator = random.Random(f"cdr-mock-motif:{seed}")
    return {position: generator.choice(AMINO_ACIDS) for position in positions}


def _quality(sequence: str, motif: dict[int, str]) -> float:
    """Share of mutable positions that already carry the motif residue, 0..1."""
    if not motif:
        return 0.0
    matches = sum(1 for position, residue in motif.items() if sequence[position - 1] == residue)
    return matches / len(motif)


class MockCdrMeasure:
    """The ``measure`` seam the real ``CdrEngine`` accepts, answered on CPU.

    One call is one of three things, decided by the payload the engine already
    sends: a proposal request, an analysis-tool request, or a fold.
    """

    def __init__(
        self,
        spec: RunSpec,
        should_stop: Callable[[], bool],
        *,
        scenario: str = "normal",
        parallel_limit: int = 4,
        fold_delay: float = 0.0,
    ) -> None:
        if scenario not in SCENARIOS:
            scenario = "normal"
        self.spec = spec
        self.should_stop = should_stop
        self.scenario = scenario
        self.parallel_limit = max(1, int(parallel_limit))
        self.fold_delay = max(0.0, float(fold_delay))
        self.folds = 0
        self._lock = threading.Lock()
        self._lost_once = False

    # -- entry point -------------------------------------------------------

    def __call__(self, payload: dict[str, Any]) -> dict[str, Any]:
        if self.should_stop() or (payload.get("_batch_stop", lambda: False)()):
            return {"ok": False, "error": "the search was stopped"}
        if payload.get("analysis_tool"):
            return {"tool_result": self._analysis(payload)}
        if payload.get("propose"):
            return self._proposal(payload)
        return self._fold(payload)

    # -- generation --------------------------------------------------------

    def _proposal(self, payload: dict[str, Any]) -> dict[str, Any]:
        if self.scenario == "empty":
            return {"ok": False, "empty": True,
                    "error": "cdr-mock scenario 'empty' returns no mutations"}

        sequence = str(payload["sequence"])
        chain = str(payload.get("chain") or "D")
        positions = _mutable(payload.get("cdr_regions") or [])
        motif = _motif(str(payload.get("target_sequence") or ""), positions,
                       list(payload.get("target_hotspots") or []))
        excluded = {str(item) for item in (payload.get("excluded_sequences") or [])}
        width = max(1, int(payload.get("num_sequences") or 8))
        skill = str(payload.get("skill") or "cdr-point-mutation")

        generator = random.Random(
            f"cdr-mock-propose:{sequence}:{payload.get('cycle')}:"
            f"{payload.get('proposal_seed')}:{skill}"
        )
        portfolio: list[dict[str, Any]] = []
        seen = set(excluded) | {sequence}
        for _ in range(width * 4):
            if len(portfolio) >= width or self.should_stop():
                break
            child, mutations = self._mutate(sequence, chain, positions, motif, generator)
            if child is None or child in seen:
                continue
            seen.add(child)
            portfolio.append({"sequence": child, "mutations": mutations})

        if not portfolio:
            return {"ok": False, "empty": True,
                    "error": "cdr-mock: the CDR space is exhausted for this parent"}
        return {"generated": True, "portfolio": portfolio, "skill": skill}

    @staticmethod
    def _mutate(
        sequence: str, chain: str, positions: list[int], motif: dict[int, str],
        generator: random.Random,
    ) -> tuple[str | None, list[list[Any]]]:
        """One to three substitutions inside the CDRs, biased toward the motif."""
        if not positions:
            return None, []
        mismatched = [position for position in positions
                      if motif.get(position) and sequence[position - 1] != motif[position]]
        count = generator.randint(1, min(3, len(positions)))
        # Hill-climbing stands in for the structure model: most children fix a
        # residue the motif wants, some explore at random so the population is
        # not all one step from the parent.
        pool = mismatched if mismatched and generator.random() < 0.8 else positions
        chosen = generator.sample(pool, min(count, len(pool)))
        characters = list(sequence)
        mutations: list[list[Any]] = []
        for position in chosen:
            current = characters[position - 1]
            wanted = motif.get(position) or generator.choice(AMINO_ACIDS)
            amino = wanted if wanted != current else generator.choice(
                [letter for letter in AMINO_ACIDS if letter != current]
            )
            if amino == current:
                continue
            characters[position - 1] = amino
            mutations.append([chain, position, amino])
        if not mutations:
            return None, []
        return "".join(characters), mutations

    # -- fold --------------------------------------------------------------

    def _fold(self, payload: dict[str, Any]) -> dict[str, Any]:
        if self.fold_delay and not self._sleep(self.fold_delay):
            return {"ok": False, "error": "the search was stopped"}

        with self._lock:
            self.folds += 1
            folds = self.folds
            if self.scenario == "runner_lost_once" and not self._lost_once:
                self._lost_once = True
                return {"ok": False, "runner_lost": True,
                        "error": "cdr-mock scenario 'runner_lost_once': simulated runner loss"}

        sequence = str(payload["sequence"])
        positions = _mutable(payload.get("cdr_regions") or [])
        motif = _motif(str(payload.get("target_sequence") or ""), positions,
                       list(payload.get("target_hotspots") or []))
        hotspots = list(payload.get("target_hotspots") or [])
        quality = _quality(sequence, motif)

        contact = 0.30 + 0.65 * quality
        if self.scenario == "gate_fail":
            contact = 0.40
        contact = round(min(0.99, max(0.0, contact)), 4)
        hotspot_touched = (not hotspots) or quality >= 0.5
        gate_passed = contact > GATE_FRACTION and hotspot_touched

        iptm = round(0.45 + 0.50 * quality, 4)
        plddt = round(55.0 + 42.0 * quality, 2)
        esm2 = round(-(1.2 + 3.0 * (1.0 - quality)), 4)

        components = {
            "plddt": 1.0 - plddt / 100.0,
            "i_plddt": 1.0 - plddt / 100.0,
            "pae": 0.28 - 0.12 * quality,
            "i_pae": 0.20 - 0.10 * quality,
            "i_ptm": 1.0 - iptm,
            "con": 0.90 - 0.50 * quality,
            "i_con": 0.60 - 0.50 * quality,
            "rg": 0.40 - 0.20 * quality,
            "dgram_cce": 0.70 - 0.40 * quality,
        }
        loss = sum(MOCK_WEIGHTS[name] * value for name, value in components.items())
        loss += 0.1 * -esm2
        if not gate_passed:
            loss += 0.05
        # A tie-break smaller than one motif step (>= 0.25 for a six-position
        # motif): identical quality still ranks deterministically, but two
        # different sequences never share a score. The population tests need
        # distinct scores to tell a duplicate rejection from a retention.
        loss += (int(hashlib.sha256(sequence.encode("utf-8")).hexdigest()[:8], 16) % 1000) / 100_000.0

        reason = ""
        if not gate_passed:
            reason = (f"CDR contact fraction {contact} or the CDR3 hotspot failed "
                      f"the 5 A gate (cdr-mock)")

        reading: dict[str, Any] = {
            "ok": True,
            "score": -loss,
            "error": reason,
            "mutations": payload.get("mutations"),
            "sequence": sequence,
            "backbone_pdb": MOCK_BACKBONE,
            "structure_id": hashlib.sha256(sequence.encode("utf-8")).hexdigest(),
            "metrics": {
                "iptm": iptm,
                "plddt": plddt,
                "cdr_contact_fraction": contact,
                "framework_contact_fraction": round(1.0 - contact, 4),
                "gate_passed": gate_passed,
                "esm2": esm2,
                "components": {name: round(value, 6) for name, value in components.items()},
                "mock": True,
                "formula": MOCK_FORMULA,
                "detail": f"cdr-mock fold #{folds}",
            },
        }
        return reading

    # -- analysis tools ----------------------------------------------------

    def _analysis(self, payload: dict[str, Any]) -> dict[str, Any]:
        name = str(payload.get("analysis_tool") or "")
        candidates = [item for item in (payload.get("candidates") or []) if isinstance(item, dict)]
        ids = [str(item.get("candidate_id")) for item in candidates if item.get("candidate_id")]
        if name == "protrek_sequence_search":
            # The production build reports the external search as unavailable;
            # the mock keeps that shape so the prompt's evidence rule holds.
            return {"available": False, "reason": "cdr-mock: external sequence search is not mocked"}
        if name == "analyze_evolution_tree":
            history = payload.get("history") or []
            return {"available": True, "tool": name, "history_count": len(history),
                    "note": "cdr-mock synthetic evidence"}
        return {"available": True, "tool": name, "candidate_ids": ids,
                "contacts": [], "note": "cdr-mock synthetic evidence"}

    # -- helpers -----------------------------------------------------------

    def _sleep(self, seconds: float) -> bool:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if self.should_stop():
                return False
            time.sleep(min(0.05, max(0.0, deadline - time.monotonic())))
        return not self.should_stop()


class MockCdrEngine:
    """The real CDR engine with the NPU measurement replaced by ``MockCdrMeasure``.

    A new ``CdrEngine`` is built per run because the injected measurement is
    per-run state; sharing one engine instance across concurrent runs would mix
    their folds and scenario counters.
    """

    name = "cdr_mock"
    #: The mock executes no model-written code either.
    requires_sandbox = False

    def __init__(
        self,
        *,
        complete: Any = None,
        scenario: str | None = None,
        parallel_limit: int = 4,
        fold_delay: float = 0.0,
        announce: bool = True,
    ) -> None:
        self.complete = complete
        self.scenario = scenario
        self.parallel_limit = parallel_limit
        self.fold_delay = fold_delay
        self.announce = announce

    def run(self, spec: RunSpec, emit: Callable[[dict], None], should_stop: Callable[[], bool]) -> None:
        scenario = (self.scenario
                    or os.environ.get("CDR_MOCK_SCENARIO")
                    or str((spec.options or {}).get("mockScenario") or "normal"))
        if scenario not in SCENARIOS:
            scenario = "normal"
        measure = MockCdrMeasure(
            spec, should_stop, scenario=scenario,
            parallel_limit=self.parallel_limit, fold_delay=self.fold_delay,
        )
        if self.announce:
            emit(events.log(
                "info",
                f"cdr-mock: NPU fold, ESM-2 and SolubleMPNN are replaced by a deterministic "
                f"CPU heuristic; scores are synthetic (scenario={scenario})",
            ))
        engine = CdrEngine(complete=self.complete, measure=measure)
        engine.run(spec, emit, should_stop)


def main(argv: list[str] | None = None) -> int:
    """Run one mock CDR search without the API, the sidecar or an NPU.

    ``python -m sciencediscovery_evolve.cdr_mock --baseline start.json``
    """
    parser = argparse.ArgumentParser(description="Run a CDR search on CPU with the NPU fold mocked.")
    parser.add_argument("--baseline", required=True,
                        help="the CDR starting-point JSON (sequence, cdr_regions, target_sequence, ...)")
    parser.add_argument("--expansions", type=int, default=4, help="committed candidates (default 4)")
    parser.add_argument("--workers", type=int, default=2, help="parallel folds (default 2)")
    parser.add_argument("--candidates-per-cycle", type=int, default=2, help="candidates per cycle (default 2)")
    parser.add_argument("--seed", type=int, default=42, help="search seed (default 42)")
    parser.add_argument("--scenario", default=os.environ.get("CDR_MOCK_SCENARIO", "normal"),
                        choices=SCENARIOS, help="which mock behaviour to exercise")
    parser.add_argument("--fold-delay", type=float, default=0.0,
                        help="seconds to sleep per fold, to watch a live panel or press stop")
    parser.add_argument("--json", action="store_true", help="print raw events instead of a summary")
    args = parser.parse_args(argv)

    baseline = open(args.baseline, encoding="utf-8").read() if args.baseline != "-" else sys.stdin.read()
    spec = RunSpec(
        search_id=f"cdr-mock-{uuid.uuid4().hex[:12]}",
        algorithm="cdr",
        expansions=max(1, args.expansions),
        scorecard_hash=MOCK_FORMULA,
        baseline_code=baseline,
        workers=max(1, args.workers),
        options={
            "candidatesPerCycle": max(1, args.candidates_per_cycle),
            "seed": args.seed,
            "mockScenario": args.scenario,
        },
    )

    stop = threading.Event()
    finished: dict[str, Any] = {}

    def emit(event: dict) -> None:
        if args.json:
            print(json.dumps(event, ensure_ascii=False, sort_keys=True), flush=True)
            return
        kind = event.get("type")
        if kind in {"log"}:
            print(f"[{event.get('level')}] {event.get('message')}")
        elif kind == "evaluated":
            print(f"  evaluated node {event.get('nodeIndex')}: {event.get('reward')}")
        elif kind == "merged":
            print(f"  merged node {event.get('nodeIndex')}: accepted={event.get('accepted')} "
                  f"({event.get('reason')})")
        elif kind == "search_finished":
            finished.update(event)

    try:
        MockCdrEngine(scenario=args.scenario, fold_delay=args.fold_delay).run(spec, emit, stop.is_set)
    except KeyboardInterrupt:
        stop.set()
        print("interrupted", file=sys.stderr)
        return 130
    if not args.json:
        print(
            f"finished: status={finished.get('status')} bestNode={finished.get('bestNodeIndex')} "
            f"candidates={finished.get('candidates')} stop={finished.get('stopReason')}"
        )
    return 0 if finished.get("status") == "succeeded" else 1


if __name__ == "__main__":
    raise SystemExit(main())
