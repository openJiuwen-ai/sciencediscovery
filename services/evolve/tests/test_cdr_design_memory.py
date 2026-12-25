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

"""Reflection notes survive into the next cycle and the next run."""

from __future__ import annotations

import json
import threading

import pytest

pytestmark = pytest.mark.science_tags(category="ut", os="linux", arch=("amd64", "arm64"))

from sciencediscovery_evolve.cdr_design_memory import DesignMemory
from sciencediscovery_evolve.cdr_engine import CdrEngine, POINT_SKILL
from sciencediscovery_evolve.engine import RunSpec


def baseline() -> str:
    return json.dumps({
        "chain": "D",
        "cdr_regions": [[1, 3]],
        "fold_batch": False,
        "candidates_per_cycle": 2,
        "sequence": "ACDE",
        "target_chain": "A",
        "target_sequence": "GG",
        "reflection_interval": 1,
    })


def spec(**overrides) -> RunSpec:
    values = dict(
        search_id="cdr-memory",
        algorithm="cdr",
        expansions=4,
        scorecard_hash="sha256:card",
        scorecard={"criteria": [{"id": "score"}]},
        baseline_code=baseline(),
    )
    values.update(overrides)
    starting = json.loads(values["baseline_code"])
    starting.setdefault("cycles", values["expansions"])
    values["baseline_code"] = json.dumps(starting)
    return RunSpec(**values)


def measure(payload):
    sequence = payload.get("sequence")
    failed = sequence == "AWDE"
    return {
        "ok": not failed,
        "score": -1.0 if failed else -1.4,
        "error": "cdr_fraction 0.31 below 0.5" if failed else "",
        "sequence": sequence,
        "mutations": payload.get("mutations") or [],
        "metrics": {
            "iptm": 0.62, "plddt": 81.4, "cdr_contact_fraction": 0.31,
            "gate_passed": not failed,
        },
    }


def test_retrieve_returns_the_latest_recorded_reflection(tmp_path):
    memory = DesignMemory(tmp_path)
    assert memory.retrieve("GG") == []
    assert memory.record("GG", 0, "preserve W2")
    assert memory.record("GG", 1, "avoid cysteine")
    assert memory.retrieve("GG")[0] == "avoid cysteine"
    assert memory.retrieve("OTHER") == []


def test_later_cycle_and_later_run_see_recorded_memory(tmp_path):
    prompts: list[str] = []
    reflections = {"n": 0}

    def complete(prompt: str) -> str:
        if prompt.startswith("Return plain text under 80 words"):
            reflections["n"] += 1
            return f"lesson {reflections['n']}: preserve W2"
        if prompt.startswith("Return plain text"):
            return "analysis"
        if "ROUTER-ALLOWED" in prompt:
            return json.dumps({"skill_id": POINT_SKILL, "selection_reason": "refine"})
        prompts.append(prompt)
        index = len(prompts)
        position = (index % 4) + 1
        residue = "W" if index % 2 else "Y"
        return json.dumps({"mutations": [[["D", position, residue]]]})

    memory = DesignMemory(tmp_path)
    events: list[dict] = []
    CdrEngine(measure=measure, complete=complete, memory=memory).run(
        spec(expansions=8, baseline_code=json.dumps({**json.loads(baseline()), "cycles": 4})),
        events.append, lambda: False,
    )
    recorded = [event["message"] for event in events if event.get("type") == "log" and "recorded design memory" in str(event.get("message"))]
    assert reflections["n"] == 4
    assert len(recorded) >= 4
    assert any("REFLECTION (latest reflected cycle)" in prompt for prompt in prompts[1:])
    assert any("LONG-TERM DESIGN MEMORY" in prompt and "preserve W2" in prompt for prompt in prompts[1:])

    later: list[str] = []

    def again(prompt: str) -> str:
        if prompt.startswith("Return plain text"):
            return "second run lesson"
        if "ROUTER-ALLOWED" in prompt:
            return json.dumps({"skill_id": POINT_SKILL, "selection_reason": "refine"})
        later.append(prompt)
        return json.dumps({"mutations": [[["D", 2, "F"]]]})

    CdrEngine(measure=measure, complete=again, memory=DesignMemory(tmp_path)).run(
        spec(expansions=2), lambda _event: None, lambda: False,
    )
    assert later, "the second run never asked for a design"
    assert "LONG-TERM DESIGN MEMORY" in later[0]
    assert "preserve W2" in later[0]


def test_default_interval_still_records_a_best_improvement(tmp_path):
    memory = DesignMemory(tmp_path)
    prompts: list[str] = []

    def improve(payload):
        sequence = payload.get("sequence")
        return {
            "ok": True,
            "score": -1.0 if sequence != "ACDE" else -1.4,
            "error": "",
            "sequence": sequence,
            "mutations": payload.get("mutations") or [],
            "metrics": {
                "iptm": 0.62, "plddt": 81.4, "cdr_contact_fraction": 0.66,
                "gate_passed": True,
            },
        }

    def complete(prompt: str) -> str:
        if prompt.startswith("Return plain text"):
            return "analysis"
        if "ROUTER-ALLOWED" in prompt:
            return json.dumps({"skill_id": POINT_SKILL, "selection_reason": "refine"})
        prompts.append(prompt)
        return json.dumps({"mutations": [[["D", 2, "W"]]]})

    CdrEngine(measure=improve, complete=complete, memory=memory).run(
        spec(expansions=4, baseline_code=json.dumps({
            **json.loads(baseline()),
            "reflection_interval": 20,
            "cycles": 2,
        })),
        lambda _event: None, lambda: False,
    )
    notes = memory.retrieve("GG")
    assert notes, "a best-improvement cycle wrote no design memory"
    assert all("preserve W2" not in note for note in notes)

    later: list[str] = []

    def again(prompt: str) -> str:
        if prompt.startswith("Return plain text"):
            return "analysis"
        if "ROUTER-ALLOWED" in prompt:
            return json.dumps({"skill_id": POINT_SKILL, "selection_reason": "refine"})
        later.append(prompt)
        return json.dumps({"mutations": [[["D", 2, "F"]]]})

    CdrEngine(measure=improve, complete=again, memory=DesignMemory(tmp_path)).run(
        spec(expansions=2, baseline_code=json.dumps({
            **json.loads(baseline()),
            "reflection_interval": 20,
        })),
        lambda _event: None, lambda: False,
    )
    assert later, "the second run never asked for a design"
    assert "LONG-TERM DESIGN MEMORY" in later[0]
    assert "none" not in later[0].split("LONG-TERM DESIGN MEMORY", 1)[1][:80]


def test_scopes_do_not_share_the_same_target(tmp_path):
    first = DesignMemory(tmp_path, scope="project:a")
    second = DesignMemory(tmp_path, scope="project:b")
    assert first.record("GG", 0, "project a lesson")
    assert first.retrieve("GG") == ["project a lesson"]
    assert second.retrieve("GG") == []
    assert (tmp_path / "project_a").is_dir()
    assert not (tmp_path / "project:a").exists()


def test_corrupt_line_does_not_hide_earlier_records(tmp_path):
    memory = DesignMemory(tmp_path, scope="project:a")
    assert memory.record("GG", 0, "first lesson")
    assert memory.record("GG", 1, "second lesson")
    path = next((tmp_path / "project_a").glob("*.jsonl"))
    with path.open("a", encoding="utf-8") as handle:
        handle.write("{not-json\n")
    assert memory.record("GG", 2, "third lesson")
    notes = memory.retrieve("GG")
    assert "third lesson" in notes
    assert "first lesson" in notes
    assert "second lesson" in notes


def test_truncated_tail_is_repaired_before_a_successful_write(tmp_path):
    memory = DesignMemory(tmp_path, scope="project:a")
    assert memory.record("GG", 0, "first lesson")
    path = next((tmp_path / "project_a").glob("*.jsonl"))
    with path.open("ab") as handle:
        handle.write(b'{"text": "half')
    assert memory.retrieve("GG") == ["first lesson"]
    assert memory.record("GG", 1, "second lesson")
    notes = memory.retrieve("GG")
    assert "second lesson" in notes
    assert "first lesson" in notes


def test_truncated_utf8_tail_does_not_hide_earlier_records(tmp_path):
    memory = DesignMemory(tmp_path, scope="project:a")
    assert memory.record("GG", 0, "first lesson")
    path = next((tmp_path / "project_a").glob("*.jsonl"))
    with path.open("ab") as handle:
        handle.write("记忆".encode("utf-8")[:2])
    assert memory.retrieve("GG") == ["first lesson"]
    assert memory.record("GG", 1, "second lesson")
    notes = memory.retrieve("GG")
    assert "second lesson" in notes
    assert "first lesson" in notes


def test_duplicate_record_is_idempotent(tmp_path):
    memory = DesignMemory(tmp_path, scope="project:a")
    extra = {"search_id": "run-1"}
    assert memory.record("GG", 0, "same lesson", extra)
    assert memory.record("GG", 0, "same lesson", extra)
    path = next((tmp_path / "project_a").glob("*.jsonl"))
    lines = [line for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert len(lines) == 1


def test_shared_engine_keeps_concurrent_scopes_apart(tmp_path, monkeypatch):
    monkeypatch.setenv("SCIENCE_AGENT_EVOLVE_MEMORY_DIR", str(tmp_path))
    monkeypatch.delenv("SCIENCE_AGENT_DATA_DIR", raising=False)
    barrier = threading.Barrier(2)
    errors: list[BaseException] = []
    proposals = {"run-a": 0, "run-b": 0}

    def improve(payload):
        sequence = payload.get("sequence")
        return {
            "ok": True,
            "score": -1.0 if sequence != "ACDE" else -1.4,
            "error": "",
            "sequence": sequence,
            "mutations": payload.get("mutations") or [],
            "metrics": {
                "iptm": 0.62, "plddt": 81.4, "cdr_contact_fraction": 0.66,
                "gate_passed": True,
            },
        }

    def complete(prompt: str) -> str:
        label = threading.current_thread().name
        if prompt.startswith("Return plain text"):
            return f"{label} lesson"
        if "ROUTER-ALLOWED" in prompt:
            return json.dumps({"skill_id": POINT_SKILL, "selection_reason": "refine"})
        if proposals.get(label, 0) == 0:
            barrier.wait(timeout=10)
        proposals[label] = proposals.get(label, 0) + 1
        position = (proposals[label] % 4) + 1
        residue = "W" if proposals[label] % 2 else "Y"
        return json.dumps({"mutations": [[["D", position, residue]]]})

    engine = CdrEngine(measure=improve, complete=complete)

    def run_scope(scope: str) -> None:
        try:
            engine.run(
                spec(search_id=scope, expansions=4, options={"memory_scope": scope}),
                lambda _event: None,
                lambda: False,
            )
        except BaseException as error:  # noqa: BLE001
            errors.append(error)

    first = threading.Thread(target=run_scope, args=("project:a",), name="run-a")
    second = threading.Thread(target=run_scope, args=("project:b",), name="run-b")
    first.start()
    second.start()
    first.join()
    second.join()
    assert errors == []
    notes_a = DesignMemory(tmp_path, scope="project:a").retrieve("GG")
    notes_b = DesignMemory(tmp_path, scope="project:b").retrieve("GG")
    assert notes_a and all("run-a" in note for note in notes_a)
    assert notes_b and all("run-b" in note for note in notes_b)
    assert all("run-b" not in note for note in notes_a)
    assert all("run-a" not in note for note in notes_b)

