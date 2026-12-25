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

"""The event stream this sidecar emits, and its NDJSON encoding.

Mirrors ``EvolveEvent`` / ``EvolveEventRecord`` in ``packages/schema`` — the Node
API parses exactly these shapes. Kept as plain dicts built by small helpers
rather than as pydantic models: the union has ten arms whose only consumer is
``json.dumps``, and a second schema definition here would be a second thing to
keep in sync.

Two encoding rules that are **not** style choices:

* ``-inf`` never goes on the wire. ``json.dumps`` writes it as the bare token
  ``-Infinity``, which is not valid JSON and which strict parsers (including
  ``JSON.parse``) reject. A failed candidate carries ``score: null`` and is
  marked ``valid: false``; the node still enters the tree, because dropping it
  would change the rank denominator of every later iteration.
* Counters are **absolute, never deltas**. ``visits`` (and, for openevolve, cell
  occupancy) are the only non-idempotent quantities in the system; a replayed
  delta double-counts where a replayed absolute does not. That is what lets the
  API drop everything at or below its watermark and lets a mid-run Neo4j outage
  be repaired by replaying the log.
"""

from __future__ import annotations

import json
import math
import threading
from datetime import datetime, timezone
from typing import Any, Callable, Iterator, Mapping, Sequence

#: What the sidecar hands its engines: one call per event.
Emit = Callable[[dict[str, Any]], None]


def finite(value: float | None) -> float | None:
    """``None`` for anything that is not a finite number.

    The failure sentinel upstream is ``-inf``; see the module docstring for why
    it must not reach the wire.
    """
    if value is None:
        return None
    number = float(value)
    return number if math.isfinite(number) else None


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class EventStream:
    """Assigns the monotonic sequence numbers the API's watermark relies on.

    Sequence numbering starts at 1 and is per search, so a resumed run continues
    the numbering it was handed rather than restarting (``start_at``).

    **Locked**, because with parallel workers `emit` is called from N threads at
    once and `+= 1` is not atomic. Two events sharing a sequence number is not a
    cosmetic problem: the API drops everything at or below its watermark, so the
    second one is silently discarded as a replay.
    """

    def __init__(self, start_at: int = 0) -> None:
        self._sequence = start_at
        self._lock = threading.Lock()

    @property
    def last_sequence(self) -> int:
        with self._lock:
            return self._sequence

    def record(self, event: dict[str, Any], created_at: str | None = None) -> dict[str, Any]:
        with self._lock:
            self._sequence += 1
            sequence = self._sequence
        return {
            "createdAt": created_at or utc_now(),
            "event": event,
            "sequence": sequence,
        }


#: A keep-alive. The NDJSON reader skips empty lines, so this carries no
#: sequence number, writes nothing to the log, and cannot be mistaken for
#: something that happened — it only proves the socket is still alive during a
#: long expansion.
HEARTBEAT = b"\n"


def encode_ndjson(records: Iterator[dict[str, Any] | bytes]) -> Iterator[bytes]:
    """One JSON object per line. ``allow_nan=False`` makes the -inf rule a
    crash here rather than a parse error three processes downstream.

    Raw bytes pass through untouched: that is how the keep-alive gets onto the
    wire without pretending to be a record.
    """
    for record in records:
        if isinstance(record, bytes):
            yield record
            continue
        yield (json.dumps(record, ensure_ascii=False, allow_nan=False) + "\n").encode("utf-8")


# --- Event constructors -----------------------------------------------------
# One per arm of the schema union. Thin by design: the value of having them is
# that the field names live in exactly one place on this side of the wire.


def search_started(algorithm: str, scorecard_hash: str) -> dict[str, Any]:
    return {"algorithm": algorithm, "scorecardHash": scorecard_hash, "type": "search_started"}


def seeded(
    node_index: int,
    baseline_score: float | None,
    *,
    code_hash: str | None = None,
    code_chars: int | None = None,
    gate_passed: bool | None = None,
) -> dict[str, Any]:
    """The root node, carrying its source the same way an expansion does.

    `code_hash` was missing here while `expanded` had it, and the detail view
    diffs a candidate against `parent.codeHash`. Almost every node's parent is
    the root — a flat tree is this search's normal shape — so with no hash on the seed
    the "before" side was empty and *every* diff rendered as pure addition,
    with nothing ever shown as removed.
    """
    event: dict[str, Any] = {
        "baselineScore": finite(baseline_score),
        "nodeIndex": node_index,
        "type": "seeded",
    }
    if code_hash:
        event["codeHash"] = code_hash
    if code_chars:
        event["codeChars"] = code_chars
    if gate_passed is not None:
        # The starting point's own gate verdict: it is never merged, so without
        # this a card can only guess, and guessing "not accepted = failed" paints
        # a perfectly good seed amber.
        event["gatePassed"] = bool(gate_passed)
    return event


def selected(
    node_index: int,
    ancestor_visits: list[dict[str, int]],
    rank_score: float | None = None,
    puct: float | None = None,
) -> dict[str, Any]:
    event: dict[str, Any] = {
        "ancestorVisits": ancestor_visits,
        "nodeIndex": node_index,
        "type": "selected",
    }
    if rank_score is not None:
        event["rankScore"] = round(rank_score, 6)
    if puct is not None:
        event["puct"] = round(puct, 6)
    return event


def expanded(
    node_index: int,
    parent_index: int | None,
    depth: int,
    score: float | None,
    valid: bool,
    *,
    change_summary: str | None = None,
    code_hash: str | None = None,
    code_chars: int | None = None,
    error: str | None = None,
    iteration: int | None = None,
    promise: float | None = None,
    worker: int | None = None,
    island: int | None = None,
    program_id: str | None = None,
    inspiration_indexes: list[int] | None = None,
    gate_passed: bool | None = None,
) -> dict[str, Any]:
    event: dict[str, Any] = {
        "depth": depth,
        "nodeIndex": node_index,
        "parentIndex": parent_index,
        "score": finite(score),
        "type": "expanded",
        "valid": valid,
    }
    for key, value in (
        ("changeSummary", change_summary),
        ("codeHash", code_hash),
        ("codeChars", code_chars),
        ("error", error),
        ("iteration", iteration),
        ("promise", None if promise is None else round(float(promise), 4)),
        ("worker", worker),
        ("island", island),
        ("programId", program_id),
        ("inspirationIndexes", inspiration_indexes),
        ("gatePassed", gate_passed),
    ):
        if value is not None:
            event[key] = value
    return event


def evaluated(
    node_index: int,
    reward: float,
    criteria: dict[str, float],
    *,
    gate_score: float | None = None,
    rollout_score: float | None = None,
    raw_criteria: Mapping[str, float] | None = None,
) -> dict[str, Any]:
    """A candidate reached a score.

    ``gate_score`` and ``rollout_score`` are different measurements on different
    shards, and either may be absent: absent means "not measured", never zero.
    The OpenEvolve port publishes only the gate score, because no per-node
    rollout aggregate survives its rollout (#1457); readers fall back from an
    absent ``rolloutScore`` to the gate/score line. Events persisted before that
    correction may still carry the duplicate, so a reader must tolerate both.

    ``criteria`` is the documented normalised map. ``rawCriteria`` is what the
    evaluator actually measured, carried so the event log — the audit and
    replay record — can still show the 0.6 behind a normalised 0.3. Absent on
    events from a sidecar that predates it; consumers that care about raw units
    fall back to ``criteria`` for those, which is what it used to mean.

    Non-finite raw values are dropped rather than rounded: ``-inf`` is the
    failure sentinel and ``NaN`` is not JSON, and either one reaching
    ``encode_ndjson`` would crash the stream.
    """
    event: dict[str, Any] = {
        "criteria": {key: round(value, 6) for key, value in criteria.items()},
        "nodeIndex": node_index,
        "reward": round(reward, 6),
        "type": "evaluated",
    }
    if gate_score is not None:
        event["gateScore"] = round(gate_score, 6)
    if rollout_score is not None:
        event["rolloutScore"] = round(rollout_score, 6)
    if raw_criteria is not None:
        measured = {}
        for key, value in raw_criteria.items():
            number = finite(value)
            if number is not None:
                measured[key] = round(number, 6)
        event["rawCriteria"] = measured
    return event


def merged(
    node_index: int,
    accepted: bool,
    reason: str,
    *,
    category: str | None = None,
    rejected_by: str | None = None,
) -> dict[str, Any]:
    event: dict[str, Any] = {
        "accepted": accepted,
        "nodeIndex": node_index,
        "reason": reason,
        "type": "merged",
    }
    if category is not None:
        event["category"] = category
    if rejected_by is not None:
        event["rejectedBy"] = rejected_by
    return event


def population(node_indexes: list[int], capacity: int) -> dict[str, Any]:
    """The members a commit leaves in the population.

    `merged` answers "was this new node kept"; this answers "who is kept now",
    which differs as soon as a better candidate takes a member's slot or the
    reuse caps displace one. Sorted so a replayed event is byte-identical.
    """
    return {
        "capacity": int(capacity),
        "nodeIndexes": sorted(int(index) for index in node_indexes),
        "type": "population",
    }


def inserted(
    node_index: int,
    complexity_bin: int,
    diversity_bin: int,
    island: int,
    via: str,
) -> dict[str, Any]:
    """A candidate entered a MAP-Elites cell (openevolve only)."""
    return {
        "complexityBin": complexity_bin,
        "diversityBin": diversity_bin,
        "island": island,
        "nodeIndex": node_index,
        "type": "inserted",
        "via": via,
    }


def migrated(
    node_index: int,
    from_island: int,
    to_island: int,
) -> dict[str, Any]:
    """An elite was copied from one island to its neighbour (openevolve only)."""
    return {
        "fromIsland": from_island,
        "nodeIndex": node_index,
        "toIsland": to_island,
        "type": "migrated",
    }


def cost(tokens: int, cents: int) -> dict[str, Any]:
    return {"cents": cents, "tokens": tokens, "type": "cost"}


def search_finished(
    status: str,
    best_node_index: int | None,
    candidates: int,
    *,
    best_test_score: float | None = None,
    gate_evidence: Mapping[str, Any] | None = None,
    stop_reason: str = "",
    expansions_planned: int | None = None,
    dropped_expansions: int | None = None,
    dropped_reasons: Sequence[str] | None = None,
    attempts: int | None = None,
    generated: int | None = None,
    evaluated: int | None = None,
    archive_nodes: int | None = None,
) -> dict[str, Any]:
    """The terminal event, with each count named for the population it counts.

    ``candidates`` has always been archive entries, the baseline included. It is
    kept because existing readers subtract one to mean "expansions made", which
    is only true while a failed call and a duplicate program happen not to
    differ. ``attempts`` is the honest population for the expansion budget;
    ``generated`` counts distinct new programs (the seed excluded) and
    ``evaluated`` those that reached a score. Events written before these fields
    existed simply omit them, so readers fall back rather than see a zero.
    """
    event: dict[str, Any] = {
        "bestNodeIndex": best_node_index,
        "candidates": candidates,
        "status": status,
        "type": "search_finished",
    }
    if best_test_score is not None:
        event["bestTestScore"] = round(best_test_score, 6)
    # The point estimate above is one evaluation of one candidate. This is the
    # baseline measured on the same cases, paired and tested, so a reader can
    # tell "improved" from "scored higher on an easier split". Absent whenever
    # the gate could not supply it -- never zero-filled, because "no evidence"
    # and "evidence of no improvement" are different answers.
    if gate_evidence is not None:
        event["gateEvidence"] = dict(gate_evidence)
    # Recorded even when it is the dull one. Whether a run that planned 20
    # expansions and made 8 hit its iteration cap, lost its workers or timed
    # out is answerable only from here, and only if it is written down while
    # the framework's result is still in hand.
    if stop_reason:
        event["stopReason"] = stop_reason
    if expansions_planned is not None:
        event["expansionsPlanned"] = expansions_planned
    # Expansions the provider failed: the call came back as an error, so the slot
    # was paid for and produced no candidate. Recorded with the reasons so a run
    # can say "4 of 8 were lost to the provider" instead of only reporting a
    # score computed from half the attempts (#1669). `droppedReasons` is the raw
    # text and belongs in the detail view, never as the card's first line.
    if dropped_expansions is not None:
        event["droppedExpansions"] = dropped_expansions
    if dropped_reasons is not None:
        event["droppedReasons"] = list(dropped_reasons)
    if attempts is not None:
        event["attempts"] = attempts
    if generated is not None:
        event["generated"] = generated
    if evaluated is not None:
        event["evaluated"] = evaluated
    if archive_nodes is not None:
        event["archiveNodes"] = archive_nodes
    return event


def log(level: str, message: str) -> dict[str, Any]:
    return {"level": level, "message": message, "type": "log"}


def round_completed(commit_id: str, engine_round: int, items: list[dict[str, Any]]) -> dict[str, Any]:
    """One compute round finished.

    Distinct from ``search_finished``. Production engines do not emit this.
    An explicitly enabled diagnostic stub may. Callers must not rename a
    finished run into a round.
    """
    return {
        "commitId": commit_id,
        "engineRound": int(engine_round),
        "items": items,
        "type": "round_completed",
    }
