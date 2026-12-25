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

"""Diagnostic stub rounds stay off until both the environment and the option ask."""

from __future__ import annotations

import hashlib

import pytest

pytestmark = pytest.mark.science_tags(category="ut", os="linux", arch=("amd64", "arm64"))

from sciencediscovery_evolve.engine import RunSpec
from sciencediscovery_evolve.stub_engine import StubEngine


def collect(expansions: int = 2, **overrides) -> list[dict]:
    spec = RunSpec(
        search_id=overrides.pop("search_id", "run-1"),
        algorithm=overrides.pop("algorithm", "era"),
        expansions=expansions,
        scorecard_hash=overrides.pop("scorecard_hash", "sha256:card"),
        **overrides,
    )
    events: list[dict] = []
    StubEngine().run(spec, events.append, lambda: False)
    return events


def test_two_and_six_steps_still_finish_without_a_round(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("SCIENCEDISCOVERY_STUB_DIAGNOSTIC", raising=False)
    for expansions in (2, 6):
        events = collect(expansions, options={"diagnosticRound": "synthetic-strings"})
        assert events[-1]["type"] == "search_finished"
        assert events[-1]["status"] == "succeeded"
        assert [event["type"] for event in events].count("round_completed") == 0


def test_the_environment_alone_keeps_the_pinned_sequence(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCIENCEDISCOVERY_STUB_DIAGNOSTIC", "1")
    events = collect(6)
    assert events[0]["type"] == "search_started"
    assert events[-1]["type"] == "search_finished"
    assert len(events) == 3 + (5 * 5) + 4
    assert all(event["type"] != "round_completed" for event in events)


def test_an_unknown_mode_is_ignored(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCIENCEDISCOVERY_STUB_DIAGNOSTIC", "1")
    events = collect(2, options={"diagnosticRound": "not-a-mode"})
    assert events[-1]["type"] == "search_finished"
    assert all(event["type"] != "round_completed" for event in events)


def test_synthetic_strings_are_a_real_round_before_search_finished(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCIENCEDISCOVERY_STUB_DIAGNOSTIC", "1")
    events = collect(2, search_id="synthetic", options={"diagnosticRound": "synthetic-strings"})
    kinds = [event["type"] for event in events]
    assert kinds[-1] == "search_finished"
    assert kinds.count("round_completed") == 1
    assert kinds.index("round_completed") < kinds.index("search_finished")
    finished = events[-1]
    assert finished["type"] == "search_finished"
    assert finished["status"] == "succeeded"
    round_event = next(event for event in events if event["type"] == "round_completed")
    assert round_event["commitId"] == "c1"
    assert round_event["engineRound"] == 1
    assert [item["itemId"] for item in round_event["items"]] == ["A", "B"]
    for item in round_event["items"]:
        assert item["content"] == f"{item['itemId']}:synthetic"
        assert "/" not in item["content"]
        assert "\\" not in item["content"]
        assert "\0" not in item["content"]
        assert item["sha256"] == hashlib.sha256(item["content"].encode("utf-8")).hexdigest()
        assert item["inputDigest"] == f"digest-{item['itemId']}"
        assert item["programVersion"] == "prog-1"
        assert item["modelVersion"] == "model-1"
        assert item["configDigest"] == "cfg-1"
        assert item["randomness"] == "seed-0"
        assert item["dependsOn"] == []
        assert item["versionId"] == "../../outside"


def test_a_bad_digest_is_not_the_content_hash(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCIENCEDISCOVERY_STUB_DIAGNOSTIC", "1")
    events = collect(2, options={"diagnosticRound": "bad-digest"})
    round_event = next(event for event in events if event["type"] == "round_completed")
    for item in round_event["items"]:
        assert item["sha256"] == "0" * 64
        assert item["sha256"] != hashlib.sha256(item["content"].encode("utf-8")).hexdigest()
    assert events[-1]["type"] == "search_finished"


def test_duplicate_mode_emits_the_same_round_twice(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCIENCEDISCOVERY_STUB_DIAGNOSTIC", "1")
    events = collect(2, options={"diagnosticRound": "duplicate"})
    rounds = [event for event in events if event["type"] == "round_completed"]
    assert len(rounds) == 2
    assert rounds[0] == rounds[1]
    assert events[-1]["type"] == "search_finished"


def test_hold_stops_without_a_round(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCIENCEDISCOVERY_STUB_DIAGNOSTIC", "1")
    spec = RunSpec(
        search_id="hold", algorithm="era", expansions=2, scorecard_hash="sha256:card",
        options={"diagnosticRound": "hold", "diagnosticHoldSeconds": 2},
    )
    events: list[dict] = []
    calls = {"n": 0}

    def should_stop() -> bool:
        calls["n"] += 1
        return calls["n"] > 2

    StubEngine().run(spec, events.append, should_stop)
    assert any(event["type"] == "expanded" for event in events)
    assert events[-1]["type"] == "search_finished"
    assert events[-1]["status"] == "stopped"
    assert all(event["type"] != "round_completed" for event in events)


def test_a_quiet_hold_still_emits_the_round(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCIENCEDISCOVERY_STUB_DIAGNOSTIC", "1")
    events = collect(2, options={"diagnosticRound": "hold", "diagnosticHoldSeconds": 0})
    assert [event["type"] for event in events].count("round_completed") == 1
    assert events[-1]["status"] == "succeeded"


def test_fail_has_an_error_and_no_round(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCIENCEDISCOVERY_STUB_DIAGNOSTIC", "1")
    events = collect(2, options={"diagnosticRound": "fail"})
    assert events[-2] == {"level": "error", "message": "diagnostic stub failed before publishing a round", "type": "log"}
    assert events[-1]["type"] == "search_finished"
    assert events[-1]["status"] == "failed"
    assert all(event["type"] != "round_completed" for event in events)


def test_a_stop_after_the_last_cost_emits_no_round(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCIENCEDISCOVERY_STUB_DIAGNOSTIC", "1")
    for mode in ("synthetic-strings", "duplicate", "hold"):
        events: list[dict] = []

        def emit(event: dict) -> None:
            events.append(event)

        def should_stop() -> bool:
            return sum(event["type"] == "cost" for event in events) >= 2

        spec = RunSpec(
            search_id="synthetic-review",
            algorithm="era",
            expansions=2,
            scorecard_hash="sha256:card",
            options={"diagnosticRound": mode, "diagnosticHoldSeconds": 0},
        )
        StubEngine().run(spec, emit, should_stop)
        assert events[-1]["type"] == "search_finished"
        assert events[-1]["status"] == "stopped", mode
        assert sum(event["type"] == "round_completed" for event in events) == 0, mode


def test_path_content_is_not_rewritten_into_search_finished(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCIENCEDISCOVERY_STUB_DIAGNOSTIC", "1")
    events = collect(2, options={"diagnosticRound": "path-content"})
    round_event = next(event for event in events if event["type"] == "round_completed")
    assert [item["content"] for item in round_event["items"]] == ["../outside", "C:\\outside"]
    assert events[-1]["type"] == "search_finished"
    assert "content" not in events[-1]
