import socket
from types import SimpleNamespace

import pytest

from sciencediscovery_evolve import cdr_offline
from sciencediscovery_evolve.cdr_offline import OfflineCdrEngine
from sciencediscovery_evolve.engine import RunSpec

pytestmark = pytest.mark.science_tags(category="ut", os="linux", arch=("amd64", "arm64"))


def test_offline_run_keeps_real_selection_and_quality(monkeypatch):
    def deny_network(*args, **kwargs):
        pytest.fail("offline fixture attempted a connection")

    monkeypatch.setattr(socket.socket, "connect", deny_network)
    events = []
    spec = RunSpec("offline-test", "cdr", 4, "fixture", baseline_code="unusable")
    OfflineCdrEngine(preview_seconds=0).run(spec, events.append, lambda: False)
    expanded = [(e["parentIndex"], e["score"]) for e in events if e["type"] == "expanded"]
    assert expanded == [(0, .6), (0, .8), (2, .9), (2, .95)]
    assert [e["accepted"] for e in events if e["type"] == "merged"] == [True, True, True, False]
    assert events[-1]["status"] == "succeeded" and events[-1]["bestNodeIndex"] == 3
    for role in ("analyze", "design", "quality", "reflect"):
        assert any(f"{role} tool use_skill: completed" in e.get("message", "") for e in events)


def test_offline_stop():
    events = []
    OfflineCdrEngine().run(RunSpec("stop", "cdr", 4, "fixture"), events.append, lambda: True)
    assert events[-1]["status"] == "stopped" and events[-1]["candidates"] == 0


def test_offline_stop_during_preview_wait(monkeypatch):
    events = []
    sleeps = []
    clock = SimpleNamespace(monotonic=lambda: 0.0, sleep=sleeps.append)
    monkeypatch.setattr(cdr_offline, "time", clock)

    spec = RunSpec("stop-during-preview", "cdr", 4, "fixture")
    OfflineCdrEngine().run(spec, events.append, lambda: bool(sleeps))
    assert len(sleeps) == 1
    assert events[-1]["status"] == "stopped"
