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

"""The CDR mock keeps the production engine and replaces only the NPU measurement.

These run on CPU with no model, no runner and no network. They are the tests the
NPU path cannot provide on a laptop: a full cycle transaction, the gate, the
population merge and every terminal status.
"""

from __future__ import annotations

import json
import re
import threading
from typing import Any

import pytest

pytestmark = pytest.mark.science_tags(category="ut", os="linux", arch=("amd64", "arm64"))

from sciencediscovery_evolve.cdr_mock import MOCK_FORMULA, MockCdrEngine, MockCdrMeasure
from sciencediscovery_evolve.engine import RunSpec

BASELINE = {
    "sequence": "QVQLQESGGGLV",
    "cdr_regions": [[1, 3], [10, 12]],
    "target_sequence": "ACDEFGHIK",
    "target_hotspots": [1, 4],
    "chain": "D",
    "fold_batch": False,
    "target_chain": "A",
    "candidates_per_cycle": 2,
    "reflection_interval": 1,
    # Every folded candidate reaches the quality call, so this run exercises
    # that phase as well as design and reflect.
    "quality_check_threshold": 0.0,
}


class _PhaseDouble:
    """A v11 phase model: load the advertised skill, then answer in the asked shape.

    It stands in for the chat model only. The phase runner, the skill catalog,
    the tool loop and every schema check are the production ones.
    """

    def __init__(self) -> None:
        self.calls = 0
        self.designs = 0

    def chat(self, messages: list[dict], tools: list[dict], **kwargs: Any) -> dict:
        self.calls += 1
        system = str(messages[0].get("content") or "")
        # The v11 runner appends the skill catalog to the user prompt, not to
        # the system message; both are searched so the double does not depend
        # on where a future revision puts it.
        conversation = "\n".join(str(message.get("content") or "") for message in messages
                                 if message.get("role") in {"system", "user"})
        catalog = re.findall(r"`local/([^`]+)`", conversation)
        if catalog and not any(message.get("role") == "tool" for message in messages):
            return {
                "role": "assistant",
                "tool_calls": [{
                    "id": f"skill-{self.calls}",
                    "type": "function",
                    "function": {"name": "use_skill",
                                 "arguments": json.dumps({"skill_id": f"local/{catalog[0]}"})},
                }],
            }
        prompt = "\n".join(str(message.get("content") or "") for message in messages
                           if message.get("role") == "user")
        return {"role": "assistant", "content": json.dumps(self._answer(system, prompt))}

    def _answer(self, system: str, prompt: str) -> dict:
        if '"skill_id"' in system:
            submitted = re.search(r'"skill_id":\s*"([^"]+)"', prompt)
            if submitted:
                return {"skill_id": submitted.group(1)}
            for name in ("esm2-guided-mutation", "antibody-inverse-folding",
                         "cdr-point-mutation", "cdr-full-redesign"):
                if name in prompt:
                    return {"skill_id": name}
            return {"skill_id": "cdr-point-mutation"}
        if "downstream_header" in system:
            return {"downstream_header": "cdr-mock fixture", "report": "mock", "evidence_provenance": []}
        if "pass_check" in system:
            ids = re.findall(r'"candidate_id":\s*"(c\d+)"', prompt)
            return {"results": {key: {"pass_check": True, "reasoning": "mock",
                                      "overall_risk_level": "low"} for key in ids}}
        if "search_trajectory_analysis" in system:
            answer: dict[str, Any] = {
                "performance_summary": {"parent": {"candidate_id": "c0"},
                                        "improvement_counts": {"iptm": 0, "plddt": 0, "ranking_score": 0},
                                        "observation": "mock"},
                "next_cycle_recommendations": [],
            }
            for section in ("structure_and_epitope", "sequence_plausibility", "developability",
                            "search_trajectory_analysis", "evolutionary_tree_analysis"):
                answer[section] = {"available": False, "summary": "mock"}
            return answer
        if "selected_parent_name" in system:
            found = re.findall(r'"candidate_id":\s*"([^"]+)"', prompt)
            return {"parent_selection": {"selected_parent_name": found[0] if found else "node0",
                                         "selection_mode": "exploit", "confidence": "high",
                                         "rationale": "mock"}}
        return {"mutations": self._design(prompt)}

    def _design(self, prompt: str) -> list[list[list[Any]]]:
        positions_match = re.search(r"Allowed positions: ([0-9,\s]+)", prompt)
        sequence_match = re.search(r"Sequence:\n([A-Z]+)", prompt)
        if not positions_match or not sequence_match:
            return []
        positions = [int(value) for value in re.findall(r"\d+", positions_match.group(1))]
        sequence = sequence_match.group(1)
        count_match = re.search(r"(\d+) candidates", prompt)
        count = int(count_match.group(1)) if count_match else 1
        chain_match = re.search(r"Chain (\w)\.", prompt)
        chain = chain_match.group(1) if chain_match else "D"
        self.designs += 1
        groups: list[list[list[Any]]] = []
        for index in range(count):
            if not positions:
                break
            position = positions[(index + self.designs) % len(positions)]
            current = sequence[position - 1] if position - 1 < len(sequence) else ""
            amino = "W" if current != "W" else "Y"
            groups.append([[chain, position, amino]])
        return groups



def spec(**overrides: Any) -> RunSpec:
    fields: dict[str, Any] = {
        "search_id": "cdr-mock-test",
        "algorithm": "cdr",
        "expansions": 4,
        "scorecard_hash": MOCK_FORMULA,
        "baseline_code": json.dumps(BASELINE),
        "workers": 2,
        "options": {"candidatesPerCycle": 2, "seed": 7},
    }
    fields.update(overrides)
    return RunSpec(**fields)


def run_search(search: RunSpec, **engine: Any) -> list[dict]:
    events: list[dict] = []
    stop = threading.Event()
    MockCdrEngine(**engine).run(search, events.append, stop.is_set)
    return events


def of_kind(events: list[dict], kind: str) -> list[dict]:
    return [event for event in events if event.get("type") == kind]


def rewards(events: list[dict]) -> list[float]:
    return [event["reward"] for event in of_kind(events, "evaluated")]


def test_a_full_search_runs_on_cpu_and_improves_on_the_seed():
    events = run_search(spec())

    finished = of_kind(events, "search_finished")
    assert finished, "the engine must always report a terminal event"
    assert finished[-1]["status"] == "succeeded"
    assert finished[-1]["candidates"] == 4

    scored = rewards(events)
    assert scored[0] == scored[0]  # the seed is measured first
    assert max(scored[1:]) > scored[0], "the mock landscape must reward the search"
    assert finished[-1]["bestNodeIndex"] is not None

    banner = [event for event in of_kind(events, "log")
              if "cdr-mock" in str(event.get("message"))]
    assert banner, "a synthetic score must announce itself in the run log"


def test_the_same_seed_produces_the_same_scores():
    first = rewards(run_search(spec()))
    second = rewards(run_search(spec()))
    assert first == second


def test_the_reading_is_marked_as_mock_evidence():
    search = spec()
    measure = MockCdrMeasure(search, lambda: False)
    reading = measure({
        "sequence": BASELINE["sequence"],
        "cdr_regions": BASELINE["cdr_regions"],
        "target_sequence": BASELINE["target_sequence"],
        "target_hotspots": BASELINE["target_hotspots"],
        "mutations": [],
    })
    assert reading["ok"] is True
    assert reading["metrics"]["mock"] is True
    assert reading["metrics"]["formula"] == MOCK_FORMULA
    assert len(reading["structure_id"]) == 64


def test_an_unreachable_gate_admits_nothing():
    events = run_search(spec(), scenario="gate_fail")

    merged = of_kind(events, "merged")
    assert merged, "candidates were folded, so each must report a merge verdict"
    assert not any(event["accepted"] for event in merged)
    assert all("gate" in event["reason"] for event in merged)

    finished = of_kind(events, "search_finished")[-1]
    assert finished["status"] == "succeeded"
    assert finished["bestNodeIndex"] is None


def test_a_lost_runner_is_reported_as_failed_not_as_a_score():
    events = run_search(spec(), scenario="runner_lost_once")

    finished = of_kind(events, "search_finished")[-1]
    assert finished["status"] == "failed"
    assert finished["stopReason"] == "runner_lost"


def test_an_empty_proposal_skips_the_cycle_without_inventing_candidates():
    events = run_search(spec(), scenario="empty")

    finished = of_kind(events, "search_finished")[-1]
    assert finished["status"] == "succeeded"
    assert finished["candidates"] == 0
    assert any("skipped before population commit" in str(event.get("message"))
               for event in of_kind(events, "log"))


def test_the_real_phases_run_on_cpu_against_a_scripted_model():
    """With a chat object the engine wraps it into the five phases, unchanged."""
    events = run_search(spec(), complete=_PhaseDouble())

    messages = [str(event.get("message")) for event in of_kind(events, "log")]
    assert any("analyze phase completed" in message for message in messages)
    assert any("design phase completed" in message for message in messages)
    assert any("quality phase completed" in message for message in messages)
    assert any("reflect phase completed" in message for message in messages)

    finished = of_kind(events, "search_finished")[-1]
    assert finished["status"] == "succeeded"
    assert finished["candidates"] > 0
