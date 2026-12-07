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

"""Route-level tests: auth, validation, the NDJSON stream and stop."""

from __future__ import annotations

import importlib
import json
import time
import unittest.mock

import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))
from fastapi.testclient import TestClient


@pytest.fixture()
def client(monkeypatch: pytest.MonkeyPatch) -> TestClient:
    monkeypatch.delenv("SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN", raising=False)
    module = importlib.import_module("sciencediscovery_evolve.server")
    importlib.reload(module)
    return TestClient(module.app)


def read_records(response) -> list[dict]:
    return [json.loads(line) for line in response.text.splitlines() if line.strip()]


def test_health_needs_no_auth(client: TestClient) -> None:
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json()["status"] == "healthy"


def test_startup_settles_a_research_a_previous_process_left_running(tmp_path) -> None:
    """#1456: the restart verdict lands at boot, before any read request.

    It goes through the app's own startup rather than calling the lifespan
    function directly, so this asserts the `lifespan=` wiring: without it the
    startup hook never runs in production and this test fails.
    """
    from sciencediscovery_evolve.vendor.idea_tree import research_service
    from sciencediscovery_evolve.vendor.idea_tree.research import ResearchStore, now

    store = ResearchStore(tmp_path)
    store.save(dict(id="research-1", projectId="p", sessionId="s", status="running",
                    activities=[dict(role="design", nodeId="ROOT", round=1, status="running",
                                     startedAt=now(), finishedAt=None, error=None)],
                    createdAt=now(), updatedAt=now()))
    module = importlib.import_module("sciencediscovery_evolve.server")

    # Both patches have to be active before the context manager starts the
    # lifespan: `TestClient.__enter__` is what runs the startup hook.
    with unittest.mock.patch.object(research_service, "_store", store), \
            unittest.mock.patch.object(research_service.log, "info") as info:
        with TestClient(module.app) as client:
            assert client.get("/health").status_code == 200

    info.assert_called_once_with("settled %d research(es) interrupted by a service restart", 1)
    settled = store.read("p", "s", "research-1")
    assert settled["status"] == "interrupted"
    assert settled["reason"] == "Service restarted; continue manually"
    assert settled["activities"][0]["status"] == "stopped"
    assert settled["activities"][0]["error"] == "Service restarted"


def test_a_run_streams_ndjson_records(client: TestClient) -> None:
    response = client.post("/runs", json={
        "search_id": "run-1", "scorecard_hash": "sha256:card", "expansions": 4,
    })
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("application/x-ndjson")

    records = read_records(response)
    assert [record["sequence"] for record in records] == list(range(1, len(records) + 1))
    assert records[0]["event"]["type"] == "search_started"
    assert records[-1]["event"]["type"] == "search_finished"
    assert all(record["createdAt"].endswith("Z") for record in records)


def test_sequence_numbers_can_resume(client: TestClient) -> None:
    response = client.post("/runs", json={
        "search_id": "run-resume", "scorecard_hash": "sha256:card",
        "expansions": 2, "resume_from_sequence": 40,
    })
    records = read_records(response)
    assert records[0]["sequence"] == 41


def test_an_unknown_algorithm_is_refused(client: TestClient) -> None:
    response = client.post("/runs", json={
        "search_id": "run-bad", "scorecard_hash": "sha256:card", "algorithm": "gepa",
    })
    assert response.status_code == 400
    assert response.json()["detail"]["code"] == "unknown_algorithm"


def test_an_unknown_engine_is_refused(client: TestClient) -> None:
    response = client.post("/runs", json={
        # `era` and `openevolve` used to stand in for "an engine that does
        # not exist yet"; both exist now, so this needs a name that still does not.
        "search_id": "run-bad", "scorecard_hash": "sha256:card", "engine": "nonexistent-engine",
    })
    assert response.status_code == 400
    assert response.json()["detail"]["code"] == "unknown_engine"


def test_stopping_an_unknown_search_is_not_an_error(client: TestClient) -> None:
    """The API races the stream's own completion, so this must be idempotent."""
    response = client.post("/runs/never-started/stop")
    assert response.status_code == 200
    assert response.json() == {"stopped": False}


def test_a_finished_run_leaves_no_in_flight_entry(client: TestClient) -> None:
    client.post("/runs", json={
        "search_id": "run-done", "scorecard_hash": "sha256:card", "expansions": 2,
    })
    assert client.get("/health").json()["running"] == "0"


def test_the_token_is_enforced_when_configured(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN", "secret-token")
    module = importlib.import_module("sciencediscovery_evolve.server")
    importlib.reload(module)
    guarded = TestClient(module.app)

    assert guarded.post("/runs", json={
        "search_id": "run-auth", "scorecard_hash": "sha256:card", "expansions": 1,
    }).status_code == 401
    assert guarded.get("/health").status_code == 200, "the readiness probe stays open"
    assert guarded.post(
        "/runs",
        json={"search_id": "run-auth", "scorecard_hash": "sha256:card", "expansions": 1},
        headers={"Authorization": "Bearer secret-token"},
    ).status_code == 200


# --- model access -----------------------------------------------------------


def test_a_run_carries_a_proxy_token_and_never_a_provider_key(client: TestClient) -> None:
    """The sidecar executes model-written code, so what it is handed matters
    more than what it does with it: a run-scoped token for the control plane's
    proxy, never a key."""
    import importlib

    module = importlib.import_module("sciencediscovery_evolve.server")
    captured = {}

    class _Recording:
        name = "recording"
        requires_sandbox = False

        def run(self, spec, emit, should_stop) -> None:
            captured["llm_url"] = spec.llm_url
            captured["llm_token"] = spec.llm_token
            captured["spec"] = spec
            emit({"bestNodeIndex": None, "candidates": 0, "status": "succeeded",
                  "type": "search_finished"})

    module.ENGINES["recording"] = _Recording()
    try:
        response = client.post("/runs", json={
            "search_id": "run-llm", "scorecard_hash": "sha256:card", "engine": "recording",
            "expansions": 1,
            "llm": {"url": "/internal/evolve-llm/run-llm/v1/chat/completions", "token": "run-scoped"},
        })
        assert response.status_code == 200
        response.text  # drain the stream so the engine has run
    finally:
        module.ENGINES.pop("recording", None)

    assert captured["llm_token"] == "run-scoped"
    assert captured["llm_url"].endswith("/v1/chat/completions")


def test_what_an_engine_grades_with_reaches_it(client: TestClient) -> None:
    """The scorecard body, the goal and the staged dataset are the engine's
    inputs; the hash alone is an identity, not something to grade with."""
    import importlib

    module = importlib.import_module("sciencediscovery_evolve.server")
    captured = {}

    class _Recording:
        name = "recording"
        requires_sandbox = False

        def run(self, spec, emit, should_stop) -> None:
            captured["spec"] = spec
            emit({"bestNodeIndex": None, "candidates": 0, "status": "succeeded",
                  "type": "search_finished"})

    module.ENGINES["recording"] = _Recording()
    try:
        response = client.post("/runs", json={
            "search_id": "run-card", "scorecard_hash": "sha256:card", "engine": "recording",
            "expansions": 1, "statement": "Push the accuracy up",
            "scorecard": {"criteria": [{"id": "acc"}], "hash": "sha256:card"},
            "dataset_dir": "/staged/run-card", "baseline_code": "def train_and_predict(a, b): ...",
            "candidate_timeout_seconds": 45.0, "max_tokens_per_call": 32_000,
        })
        assert response.status_code == 200
        response.text
    finally:
        module.ENGINES.pop("recording", None)

    spec = captured["spec"]
    assert spec.scorecard["criteria"] == [{"id": "acc"}]
    assert spec.statement == "Push the accuracy up"
    assert spec.dataset_dir == "/staged/run-card"
    assert spec.baseline_code.startswith("def train_and_predict")
    assert spec.candidate_timeout_seconds == 45.0
    assert spec.max_tokens_per_call == 32_000


def test_a_failed_completion_is_an_empty_reply_not_an_exception() -> None:
    """An empty reply becomes a failed node; raising would lose the whole run
    because one model call failed."""
    from sciencediscovery_evolve.completion import CompletionUnavailable, completion_for

    # The endpoint is absolute and comes from the control plane: a sidecar that
    # had to guess the API's origin would turn every expansion into a failed
    # candidate for a reason that has nothing to do with candidates.
    complete = completion_for("http://127.0.0.1:1/internal/evolve-llm/x/v1/chat/completions", "t")
    assert complete("improve this program") == ""

    with pytest.raises(CompletionUnavailable):
        completion_for("", "")


def test_a_stop_takes_effect_during_a_model_call_not_after_it() -> None:
    """The user presses stop while a call is in flight and expects it to stop.

    A reasoning model rewriting a program takes minutes, and the request cannot
    be cancelled — so it is left to finish on a daemon thread and its answer is
    dropped. The call is already paid for either way; the difference is whether
    the user is made to wait for it. Observed on a real deployment: stop sat at
    "stopping..." for four minutes.
    """
    import threading

    from sciencediscovery_evolve.completion import completion_for

    started = threading.Event()
    release = threading.Event()

    def slow_urlopen(*_args, **_kwargs):
        started.set()
        release.wait(10)
        raise AssertionError("the call should have been abandoned before this returned")

    import urllib.request

    original = urllib.request.urlopen
    urllib.request.urlopen = slow_urlopen  # type: ignore[assignment]
    stopping = threading.Event()
    try:
        complete = completion_for(
            "http://127.0.0.1:1/chat/completions", "t", should_stop=stopping.is_set,
        )
        result: list[str] = []
        caller = threading.Thread(target=lambda: result.append(complete("improve this program")))
        caller.start()
        assert started.wait(5), "the request never started"
        stopping.set()
        caller.join(5)
        assert not caller.is_alive(), "stop did not take effect while the call was in flight"
        assert result == [""]
    finally:
        release.set()
        urllib.request.urlopen = original  # type: ignore[assignment]


def test_a_stopped_run_sends_no_further_model_requests() -> None:
    """Every expansion still queued when the user presses stop would otherwise
    fire a real, paid request and abandon it half a second later."""
    import urllib.request

    from sciencediscovery_evolve.completion import completion_for

    requests: list[object] = []

    def counting_urlopen(*args, **_kwargs):
        requests.append(args)
        raise AssertionError("no request should be sent once the run is stopped")

    original = urllib.request.urlopen
    urllib.request.urlopen = counting_urlopen  # type: ignore[assignment]
    try:
        complete = completion_for("http://127.0.0.1:1/chat/completions", "t", should_stop=lambda: True)
        assert [complete("improve this program") for _ in range(5)] == [""] * 5
    finally:
        urllib.request.urlopen = original  # type: ignore[assignment]
    assert requests == []


def test_a_quiet_stream_is_kept_alive_rather_than_left_to_time_out() -> None:
    """One expansion is minutes of silence, and the client's HTTP stack cannot
    tell that apart from a dead sidecar.

    undici's body timeout is 300 seconds, so on a real deployment the API
    aborted the response mid-run, the search died reporting `terminated`, and
    the sidecar's remaining calls 401'd against a token revoked with the run.
    The keep-alive is a bare newline: the NDJSON reader already skips empty
    lines, so it takes no sequence number and writes nothing to the log.
    """
    import importlib

    from sciencediscovery_evolve.events import HEARTBEAT, encode_ndjson

    module = importlib.import_module("sciencediscovery_evolve.server")
    monkey = module._HEARTBEAT_SECONDS
    module._HEARTBEAT_SECONDS = 0.05
    try:
        class _Slow:
            name = "slow"
            requires_sandbox = False

            def run(self, spec, emit, should_stop) -> None:
                time.sleep(0.4)  # quiet for several heartbeat intervals
                emit({"bestNodeIndex": None, "candidates": 0, "status": "succeeded",
                      "type": "search_finished"})

        module.ENGINES["slow"] = _Slow()
        try:
            client = TestClient(module.app)
            response = client.post("/runs", json={
                "search_id": "run-quiet", "scorecard_hash": "sha256:card",
                "engine": "slow", "expansions": 1,
            })
            assert response.status_code == 200
            body = response.text
        finally:
            module.ENGINES.pop("slow", None)
    finally:
        module._HEARTBEAT_SECONDS = monkey

    # Blank lines went down the wire...
    assert "\n\n" in body
    # ...and none of them is a record: the reader skips them, so the log holds
    # exactly what the engine produced.
    records = [json.loads(line) for line in body.splitlines() if line.strip()]
    assert len(records) == 1
    assert records[0]["sequence"] == 1
    assert records[0]["event"]["type"] == "search_finished"

    # The encoder is what lets raw bytes through untouched.
    assert list(encode_ndjson(iter([HEARTBEAT]))) == [b"\n"]


# --- Why the stop happened ----------------------------------------------------


def test_a_stop_request_carries_its_cause_into_the_engine(client: TestClient) -> None:
    """The sidecar gets a stop flag and no budget, so a token gate and a person
    pressing stop arrive as the same request unless the caller says which it is.

    That distinction is what `finish()` branches on: a budget stop may still run
    one bounded held-out evaluation, a user stop may not. Recorded before the
    flag is set, so the engine never sees the flag without the reason.
    """
    import threading

    module = importlib.import_module("sciencediscovery_evolve.server")
    seen: dict = {}
    ready = threading.Event()

    class _Waiting:
        name = "waiting"
        requires_sandbox = False

        def run(self, spec, emit, should_stop) -> None:
            ready.set()
            while not should_stop():
                time.sleep(0.01)
            seen["cause"] = getattr(should_stop, "cause", None)
            seen["reason"] = getattr(should_stop, "reason", None)
            emit({"bestNodeIndex": None, "candidates": 0, "status": "stopped",
                  "type": "search_finished", "stopReason": seen["reason"]})

    module.ENGINES["waiting"] = _Waiting()
    try:
        driver = threading.Thread(target=lambda: client.post("/runs", json={
            "search_id": "run-cause", "scorecard_hash": "sha256:card",
            "engine": "waiting", "expansions": 1,
        }), daemon=True)
        driver.start()
        assert ready.wait(5), "the engine started"
        response = client.post("/runs/run-cause/stop", json={
            "cause": "budget", "reason": "token budget reached (600000)",
        })
        assert response.json() == {"stopped": True}
        driver.join(5)
    finally:
        module.ENGINES.pop("waiting", None)

    assert seen["cause"] == "budget"
    assert seen["reason"] == "token budget reached (600000)"


def test_a_bare_stop_request_is_a_user_stop(client: TestClient) -> None:
    """The old body-less call every existing caller makes stays a user stop —
    the safe default, because it does not authorize any further spending."""
    import threading

    module = importlib.import_module("sciencediscovery_evolve.server")
    seen: dict = {}
    ready = threading.Event()

    class _Waiting:
        name = "waiting"
        requires_sandbox = False

        def run(self, spec, emit, should_stop) -> None:
            ready.set()
            while not should_stop():
                time.sleep(0.01)
            seen["cause"] = getattr(should_stop, "cause", None)
            seen["reason"] = getattr(should_stop, "reason", None)
            emit({"bestNodeIndex": None, "candidates": 0, "status": "stopped",
                  "type": "search_finished"})

    module.ENGINES["waiting"] = _Waiting()
    try:
        driver = threading.Thread(target=lambda: client.post("/runs", json={
            "search_id": "run-bare-stop", "scorecard_hash": "sha256:card",
            "engine": "waiting", "expansions": 1,
        }), daemon=True)
        driver.start()
        assert ready.wait(5)
        assert client.post("/runs/run-bare-stop/stop").json() == {"stopped": True}
        driver.join(5)
    finally:
        module.ENGINES.pop("waiting", None)

    assert seen["cause"] == "user"
    assert seen["reason"] == "a user stop"


def test_an_unrecognised_stop_cause_still_stops_and_is_a_user_stop():
    """The documented safe default, and the reason the endpoint cannot answer 422.

    A control plane from another version may send a cause this side has not
    heard of; rejecting the body would leave the run spending while the caller
    believed it had asked for a stop. `wall_clock` in particular exists so a
    hard limit on wall time does not become a `budget` stop that authorizes one
    more evaluation.
    """
    from sciencediscovery_evolve.cancellation import (
        BUDGET, FINISHED, USER, WALL_CLOCK, normalize_cause,
    )
    from sciencediscovery_evolve.server import StopRequest

    assert StopRequest(cause="wall_clock", reason="a sentence").cause == "wall_clock"
    for cause in (WALL_CLOCK, BUDGET, USER, FINISHED):
        assert normalize_cause(cause) == cause
    for unknown in ("", "   ", "budget_exhausted", "nonsense"):
        assert normalize_cause(unknown) == USER


# --- run lifecycle ------------------------------------------------------------


def test_a_duplicate_search_id_is_refused_while_the_first_run_is_in_flight(
    client: TestClient,
) -> None:
    """One search is one stream; two would append to the same event log and
    update the same tree, so the second request has to be answered rather than
    started. Once the first is over the id is free again."""
    import threading

    module = importlib.import_module("sciencediscovery_evolve.server")
    ready = threading.Event()
    release = threading.Event()

    class _Waiting:
        name = "waiting-duplicate"
        requires_sandbox = False

        def run(self, spec, emit, should_stop) -> None:
            ready.set()
            release.wait(5)
            emit({"bestNodeIndex": None, "candidates": 0, "status": "succeeded",
                  "type": "search_finished"})

    module.ENGINES[_Waiting.name] = _Waiting()
    payload = {
        "search_id": "run-duplicate", "scorecard_hash": "sha256:card",
        "engine": _Waiting.name, "expansions": 1,
    }
    driver = threading.Thread(target=lambda: client.post("/runs", json=payload), daemon=True)
    try:
        driver.start()
        assert ready.wait(5), "the first run never started"

        duplicate = client.post("/runs", json=payload)
        assert duplicate.status_code == 409
        assert duplicate.json()["detail"]["code"] == "already_running"

        release.set()
        driver.join(5)
        assert not driver.is_alive()
        assert "run-duplicate" not in module._running

        # The slot is a liveness record, not a lock on the id: once the first
        # stream is done the same search id can start again.
        reuse = client.post("/runs", json=payload)
        assert reuse.status_code == 200
        assert read_records(reuse)[-1]["event"]["type"] == "search_finished"
    finally:
        release.set()
        driver.join(5)
        module.ENGINES.pop(_Waiting.name, None)


def test_stopping_a_run_clears_its_in_flight_registration(client: TestClient) -> None:
    """A stopped stream must leave nothing behind: a leaked gate would make the
    next run of that search id answer 409 forever."""
    import threading

    module = importlib.import_module("sciencediscovery_evolve.server")
    ready = threading.Event()

    class _Waiting:
        name = "waiting-stop-clears"
        requires_sandbox = False

        def run(self, spec, emit, should_stop) -> None:
            ready.set()
            while not should_stop():
                time.sleep(0.01)
            emit({"bestNodeIndex": None, "candidates": 0, "status": "stopped",
                  "type": "search_finished"})

    module.ENGINES[_Waiting.name] = _Waiting()
    try:
        driver = threading.Thread(target=lambda: client.post("/runs", json={
            "search_id": "run-stop-clears", "scorecard_hash": "sha256:card",
            "engine": _Waiting.name, "expansions": 1,
        }), daemon=True)
        driver.start()
        assert ready.wait(5), "the run never started"
        assert "run-stop-clears" in module._running

        assert client.post("/runs/run-stop-clears/stop").json() == {"stopped": True}
        driver.join(5)
        assert not driver.is_alive()
        assert module._running == {}
    finally:
        module.ENGINES.pop(_Waiting.name, None)


def test_an_engine_failure_ends_the_stream_with_a_failed_finish(client: TestClient) -> None:
    """An engine that dies mid-run still has to close the stream. Without a
    terminal event the API cannot tell "died" from "still running", and the run
    would sit active forever."""
    module = importlib.import_module("sciencediscovery_evolve.server")

    class _Exploding:
        name = "exploding"
        requires_sandbox = False

        def run(self, spec, emit, should_stop) -> None:
            raise RuntimeError("cannot expand: disk on fire")

    module.ENGINES[_Exploding.name] = _Exploding()
    try:
        response = client.post("/runs", json={
            "search_id": "run-exploding", "scorecard_hash": "sha256:card",
            "engine": _Exploding.name, "expansions": 1,
        })
        assert response.status_code == 200
        records = read_records(response)
    finally:
        module.ENGINES.pop(_Exploding.name, None)

    events = [record["event"] for record in records]
    assert [event["type"] for event in events[-2:]] == ["log", "search_finished"]
    assert events[-2]["level"] == "error"
    assert "engine failed" in events[-2]["message"]
    assert "disk on fire" in events[-2]["message"]
    assert events[-1]["status"] == "failed"
    assert "run-exploding" not in module._running


def test_a_client_disconnect_stops_the_run_as_a_disconnect(client: TestClient) -> None:
    """Closing the stream is the control plane hanging up, not a budget stop.

    The cause matters to the engine: a disconnect must not authorize the bounded
    held-out evaluation a budget stop is allowed. The generator's ``finally`` is
    the one place that can tell the two apart after the fact.
    """
    from sciencediscovery_evolve.cancellation import DISCONNECT

    module = importlib.import_module("sciencediscovery_evolve.server")
    seen: dict = {}

    class _Forever:
        name = "forever"
        requires_sandbox = False

        def run(self, spec, emit, should_stop) -> None:
            emit({"algorithm": spec.algorithm, "scorecardHash": spec.scorecard_hash,
                  "type": "search_started"})
            while not should_stop():
                time.sleep(0.01)
            seen["cause"] = should_stop.cause

    gate = module.StopGate()
    spec = module._spec_of(module.RunRequest(
        search_id="run-disconnect", scorecard_hash="sha256:card",
        engine=_Forever.name, expansions=1,
    ))
    module._running["run-disconnect"] = gate
    stream = module._run_events(_Forever(), spec, gate)
    try:
        first = next(stream)
        assert first["event"]["type"] == "search_started"
        assert "run-disconnect" in module._running

        # What the ASGI server does when the client goes away mid-stream.
        stream.close()
    finally:
        stream.close()
        module._running.pop("run-disconnect", None)

    assert gate.cause == DISCONNECT
    assert seen["cause"] == DISCONNECT
    assert "run-disconnect" not in module._running
