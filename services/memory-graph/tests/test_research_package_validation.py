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

"""Snapshot validation rejects every malformed shape before a single write."""

from __future__ import annotations

import pytest

from sciencediscovery_memory_graph.research_package import validate_snapshot

pytestmark = pytest.mark.science_tags(category="ut", os="linux", arch=("amd64", "arm64"))

SCOPES = ["s1"]


def _nodes() -> list[dict]:
    return [
        {"id": "node-1", "labels": ["Task"],
         "properties": {"task_id": "t1", "session_id": "s1"}},
        {"id": "node-2", "labels": ["ToolCall"],
         "properties": {"task_id": "tc1", "session_id": "s1"}},
    ]


def _edges() -> list[dict]:
    return [{"source": "node-1", "target": "node-2", "type": "next", "properties": {}}]


def test_a_valid_snapshot_groups_nodes_and_edges() -> None:
    grouped_nodes, grouped_edges = validate_snapshot(SCOPES, _nodes(), _edges())
    assert set(grouped_nodes) == {("Task",), ("ToolCall",)}
    assert len(grouped_edges["next"]) == 1


@pytest.mark.parametrize(
    "mutate, message",
    [
        (lambda nodes, edges: nodes[0].update(labels=["Nope"]), "Invalid graph node or session scope"),
        (lambda nodes, edges: nodes[1].update(id="node-1"), "Invalid graph node or session scope"),
        (lambda nodes, edges: nodes[0]["properties"].update(session_id="other"),
         "Invalid graph node or session scope"),
        (lambda nodes, edges: nodes[0]["properties"].pop("task_id"),
         "Invalid graph node or session scope"),
        (lambda nodes, edges: nodes[0]["properties"].update(blob={"nested": 1}),
         "Invalid graph properties"),
        (lambda nodes, edges: nodes[0]["properties"].update(_package_token="x"),
         "Invalid graph properties"),
    ],
)
def test_malformed_nodes_are_rejected(mutate, message) -> None:
    nodes, edges = _nodes(), _edges()
    mutate(nodes, edges)
    with pytest.raises(ValueError, match=message):
        validate_snapshot(SCOPES, nodes, edges)


def test_duplicate_node_identity_is_rejected() -> None:
    nodes = _nodes() + [{"id": "node-3", "labels": ["Task"],
                         "properties": {"task_id": "t1", "session_id": "s1"}}]
    with pytest.raises(ValueError, match="Duplicate graph node identity"):
        validate_snapshot(SCOPES, nodes, _edges())


@pytest.mark.parametrize(
    "mutate",
    [
        lambda edges: edges[0].update(type="weird"),
        lambda edges: edges[0].update(source="missing"),
        lambda edges: edges[0].update(target="missing"),
    ],
)
def test_malformed_edges_are_rejected(mutate) -> None:
    edges = _edges()
    mutate(edges)
    with pytest.raises(ValueError, match="Invalid graph edge"):
        validate_snapshot(SCOPES, _nodes(), edges)