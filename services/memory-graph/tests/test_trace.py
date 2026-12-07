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

"""Provenance trace outcomes on the local backend: reached, broken, truncated, missing."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

pytestmark = pytest.mark.science_tags(category="ut", os="linux", arch=("amd64", "arm64"))

HEADERS = {"authorization": "Bearer test-token"}


def _first_message(client: TestClient, session_id: str) -> None:
    response = client.post(
        "/observe/session-first-message",
        json={
            "session_id": session_id,
            "goal_id": f"goal:session:{session_id}",
            "core_objective": "Chart the mutation frequency of TP53",
            "domain": "Biology",
            "topic_scope": [],
            "created_at": "2026-07-27T00:00:00Z",
        },
        headers=HEADERS,
    )
    assert response.status_code == 200
    assert response.json()["status"] == "healthy"


def _execution(client: TestClient, session_id: str, artifact_id: str) -> None:
    response = client.post(
        "/observe/execution",
        json={
            "execution_id": f"exec-{artifact_id}",
            "session_id": session_id,
            "turn_id": f"turn-{artifact_id}",
            "tool": "run_python",
            "language": "python",
            "code_hash": f"hash-{artifact_id}",
            "exit_code": 0,
            "status": "succeeded",
            "started_at": "2026-07-30T00:00:01Z",
            "finished_at": "2026-07-30T00:00:02Z",
            "produced_artifacts": [{
                "artifact_id": artifact_id,
                "path": f"{artifact_id}.csv",
                "logical_name": f"{artifact_id}.csv",
                "version": 1,
                "media_type": "text/csv",
            }],
        },
        headers=HEADERS,
    )
    assert response.status_code == 200
    assert response.json()["status"] == "healthy"


def _trace(client: TestClient, session_id: str, node_id: str, max_hops: int = 8) -> dict:
    response = client.post(
        "/trace/provenance",
        json={"node_id": node_id, "session_id": session_id, "max_hops": max_hops},
        headers=HEADERS,
    )
    assert response.status_code == 200
    return response.json()


def test_a_trace_reaches_the_research_goal(local_client: TestClient) -> None:
    session_id = "sess-trace-goal"
    _first_message(local_client, session_id)
    _execution(local_client, session_id, "art-goal")
    body = _trace(local_client, session_id, "art-goal")
    assert body["broken"] is False
    assert body["truncated"] is False
    assert "reached terminal node ResearchGoal" in body["reason"]
    assert body["chain"][-1]["is_terminal"] is True
    assert body["chain"][-1]["node"]["label"] == "ResearchGoal"


def test_a_trace_is_truncated_at_the_hop_limit(local_client: TestClient) -> None:
    session_id = "sess-trace-trunc"
    _first_message(local_client, session_id)
    _execution(local_client, session_id, "art-trunc")
    body = _trace(local_client, session_id, "art-trunc", max_hops=1)
    assert body["broken"] is False
    assert body["truncated"] is True
    assert "truncated at max_hops=1" in body["reason"]
    assert body["chain"], "the first hop is still recorded"


def test_a_chain_without_a_goal_is_broken(local_client: TestClient) -> None:
    """No ResearchGoal was written, so the upstream walk stops and says so."""
    session_id = "sess-trace-broken"
    _execution(local_client, session_id, "art-broken")
    body = _trace(local_client, session_id, "art-broken")
    assert body["broken"] is True
    assert body["truncated"] is False
    assert "no upstream of" in body["reason"]


def test_an_unknown_start_node_is_not_found(local_client: TestClient) -> None:
    response = local_client.post(
        "/trace/provenance",
        json={"node_id": "no-such-node", "session_id": "sess-trace-missing"},
        headers=HEADERS,
    )
    assert response.status_code == 404
    assert response.json()["detail"]["code"] == "not_found"


def test_invalid_bounds_are_rejected_before_any_query(local_client: TestClient) -> None:
    for payload, code in (
        ({"node_id": " ", "max_hops": 8}, "bad_request"),
        ({"node_id": "art", "max_hops": 0}, "bad_request"),
        ({"node_id": "art", "max_hops": 33}, "bad_request"),
        ({"node_id": "art", "target_label": "Nope"}, "bad_request"),
    ):
        response = local_client.post("/trace/provenance", json=payload, headers=HEADERS)
        assert response.status_code == 400
        assert response.json()["detail"]["code"] == code