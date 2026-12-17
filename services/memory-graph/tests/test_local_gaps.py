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

"""Local-backend gaps: node cap, legacy ordering, concurrent writes, budgets, search artifacts."""

from __future__ import annotations

import threading
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

pytestmark = pytest.mark.science_tags(category="ut", os="linux", arch=("amd64", "arm64"))

HEADERS = {"authorization": "Bearer test-token"}


def _seed(data_dir, nodes: list[dict]) -> None:
    from sciencediscovery_memory_graph.local_graph import Store

    Store(data_dir).append(nodes, [])


def test_subgraph_truncates_at_the_node_limit(local_client: TestClient, tmp_path) -> None:
    session_id = "sess-cap"
    _seed(tmp_path / "graph", [
        {"id": f"cap-{i}", "labels": ["Task"],
         "props": {"task_id": f"subtask:cap:{i}", "session_id": session_id}}
        for i in range(501)
    ])
    body = local_client.get("/subgraph", params={"session_id": session_id}, headers=HEADERS).json()
    assert len(body["nodes"]) == 500
    assert body["truncated"] is True


def test_legacy_nodes_without_seq_follow_finished_at(local_client: TestClient, tmp_path) -> None:
    session_id = "sess-legacy"
    goal = f"goal:session:{session_id}"
    _seed(tmp_path / "graph", [
        {"id": "goal-1", "labels": ["ResearchGoal"],
         "props": {"goal_id": goal, "session_id": session_id}},
        {"id": "tc-3", "labels": ["ToolCall"],
         "props": {"task_id": "subtask:exec:3", "session_id": session_id,
                   "finished_at": "2026-07-30T00:00:03Z"}},
        {"id": "tc-1", "labels": ["ToolCall"],
         "props": {"task_id": "subtask:exec:1", "session_id": session_id,
                   "finished_at": "2026-07-30T00:00:01Z"}},
        {"id": "tc-2", "labels": ["ToolCall"],
         "props": {"task_id": "subtask:exec:2", "session_id": session_id,
                   "finished_at": "2026-07-30T00:00:02Z"}},
    ])
    from sciencediscovery_memory_graph.backend import handle
    from sciencediscovery_memory_graph.persistence import _link_subtasks_by_finish_time

    with handle().session() as session:
        _link_subtasks_by_finish_time(session, session_id)

    body = local_client.get("/subgraph", params={"session_id": session_id}, headers=HEADERS).json()
    ids = {node["extra"]["task_id"]: node["id"] for node in body["nodes"] if node["label"] == "ToolCall"}
    goal_id = next(node["id"] for node in body["nodes"] if node["label"] == "ResearchGoal")
    next_edges = {edge["source"]: edge["target"] for edge in body["edges"] if edge["type"] == "next"}
    order, current = [], next_edges.get(goal_id)
    while current and current not in order:
        order.append(current)
        current = next_edges.get(current)
    assert order == [ids["subtask:exec:1"], ids["subtask:exec:2"], ids["subtask:exec:3"]]


def test_concurrent_writes_keep_every_record(local_client: TestClient, tmp_path) -> None:
    session_id = "sess-concurrent"
    from sciencediscovery_memory_graph.backend import handle

    barrier = threading.Barrier(8)

    def write(index: int) -> None:
        barrier.wait(timeout=10)
        with handle().session() as session:
            session.run(
                "CREATE (n:Task {task_id: $task_id, session_id: $session_id})",
                task_id=f"subtask:conc:{index}", session_id=session_id,
            ).consume()

    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(write, range(16)))

    body = local_client.get("/subgraph", params={"session_id": session_id}, headers=HEADERS).json()
    tasks = [node for node in body["nodes"] if node["label"] == "Task"]
    assert len(tasks) == 16
    from sciencediscovery_memory_graph.local_graph import Store

    nodes, _, dead = Store(tmp_path / "graph").load()
    assert dead == 0
    assert len(nodes) == 16


def test_folded_products_stops_at_its_time_budget(local_client: TestClient, monkeypatch) -> None:
    session_id = "sess-budget"
    scope = "scope-budget"
    subagent = "budget-subagent"
    local_client.post("/observe/subagent", json={
        "subagent_id": subagent, "session_id": session_id, "turn_id": "turn-1",
        "objective": "collect two papers", "created_at": "2026-07-30T00:00:00Z", "status": "running",
    }, headers=HEADERS)
    for name in ("first", "second"):
        local_client.post("/observe/tool-call", json={
            "task_id": f"subtask:mcp:{name}", "session_id": session_id, "turn_id": "turn-1",
            "tool_name": "local_fixture_search", "tool_type": "search", "source": "test",
            "status": "completed", "result_count": 1, "parent_subagent_id": subagent,
            "products": [{"product_type": "paper", "link": f"paper:{name}", "title": f"{name} paper"}],
        }, headers=HEADERS)

    import sciencediscovery_memory_graph.local_backend as backend

    class JumpingClock:
        def __init__(self) -> None:
            self.ticks = 0

        def monotonic(self) -> float:
            self.ticks += 11
            return float(self.ticks)

    monkeypatch.setattr(backend, "time", JumpingClock())

    response = local_client.get("/subgraph", params={"session_id": session_id}, headers=HEADERS)
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "memory_graph_query_limit"


def test_search_artifacts_link_the_seed_and_winner(local_client: TestClient) -> None:
    session_id = "sess-search-art"
    payload = {
        "search_id": "search-1", "session_id": session_id,
        "artifacts": [
            {"artifact_id": "seed-1", "version": 1, "logical_name": "seed.py",
             "media_type": "text/x-python", "role": "seed"},
            {"artifact_id": "win-1", "version": 1, "logical_name": "winner.py",
             "media_type": "text/x-python", "role": "winner"},
        ],
    }
    assert local_client.post("/observe/search-artifacts", json=payload, headers=HEADERS).json() == {"linked": 2}
    empty = local_client.post("/observe/search-artifacts", json={
        "search_id": "search-1", "session_id": session_id, "artifacts": [],
    }, headers=HEADERS)
    assert empty.json() == {"linked": 0}

    body = local_client.get("/subgraph", params={"session_id": session_id}, headers=HEADERS).json()
    artifacts = {node["extra"]["artifact_id"]: node for node in body["nodes"] if node["label"] == "Artifact"}
    assert set(artifacts) == {"seed-1", "win-1"}
    tool = next(node["id"] for node in body["nodes"] if node["label"] == "ToolCall")
    edges = {(edge["type"], edge["source"], edge["target"]) for edge in body["edges"]}
    assert ("input", artifacts["seed-1"]["id"], tool) in edges
    assert ("produces", tool, artifacts["win-1"]["id"]) in edges