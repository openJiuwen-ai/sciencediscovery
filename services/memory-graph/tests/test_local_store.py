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

"""The local JSONL store: property types, torn tails, dangling edges, compaction."""

from __future__ import annotations

import pytest

from sciencediscovery_memory_graph.local_graph import Graph, Store, normalise_prop

pytestmark = pytest.mark.science_tags(category="ut", os="linux", arch=("amd64", "arm64"))


def _node(nid: str, task_id: str = "t1") -> dict:
    return {"id": nid, "labels": ["Task"], "props": {"task_id": task_id, "session_id": "s1"}}


def test_property_values_are_scalars_or_arrays_of_scalars() -> None:
    assert normalise_prop(None) is None
    assert normalise_prop(True) is True
    assert normalise_prop(1.5) == 1.5
    assert normalise_prop("x") == "x"
    assert normalise_prop([1, "a", (2, 3)]) == [1, "a", [2, 3]]


def test_objects_are_not_graph_properties() -> None:
    with pytest.raises(TypeError):
        normalise_prop({"a": 1})
    with pytest.raises(TypeError):
        normalise_prop([{"a": 1}])


def test_a_torn_tail_line_is_dropped_and_removed(tmp_path) -> None:
    store = Store(tmp_path / "graph")
    store.append([_node("n1")], [])
    with store.nodes_path.open("ab") as handle:
        handle.write(b'{"id":"n2"')
    nodes, edges, dead = store.load()
    assert set(nodes) == {"n1"}
    assert edges == {}
    assert dead == 0
    assert b'{"id":"n2"' not in store.nodes_path.read_bytes()


def test_a_missing_final_newline_is_repaired(tmp_path) -> None:
    store = Store(tmp_path / "graph")
    store.directory.mkdir(parents=True, exist_ok=True)
    store.nodes_path.write_text(
        '{"id":"n1","labels":["Task"],"props":{"task_id":"t1"}}', encoding="utf-8"
    )
    nodes, _, _ = store.load()
    assert set(nodes) == {"n1"}
    assert store.nodes_path.read_bytes().endswith(b"\n")


def test_edges_with_a_missing_endpoint_are_not_loaded(tmp_path) -> None:
    store = Store(tmp_path / "graph")
    store.append(
        [_node("n1")],
        [{"id": "e1", "type": "next", "src": "n1", "dst": "missing", "props": {}}],
    )
    graph = Graph(store)
    assert list(graph.nodes) == ["n1"]
    assert graph.rels == {}


def test_a_store_dominated_by_dead_lines_is_compacted_on_load(tmp_path) -> None:
    store = Store(tmp_path / "graph")
    dead = [{"id": "gone", "deleted": True} for _ in range(1001)]
    store.append(dead + [_node("n1")], [])
    Graph(store)
    lines = store.nodes_path.read_text(encoding="utf-8").splitlines()
    assert len(lines) == 1
    assert '"n1"' in lines[0]
    assert "deleted" not in lines[0]