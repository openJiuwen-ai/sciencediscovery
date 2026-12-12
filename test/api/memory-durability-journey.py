#!/usr/bin/env python3
"""Real memory sidecar process/HTTP/disk journeys; no production imports.

Run: services/memory-graph/.venv/bin/python test/api/memory-durability-journey.py --case ID
Uses loopback only, a private token and disposable persistent graph directory.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
from threading import Barrier
import time
import traceback
import urllib.error
from urllib.parse import urlencode
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
STEPS = []


class Sidecar:
    def __init__(self, directory):
        self.directory = directory; self.graph = directory / "graph"; self.graph.mkdir(exist_ok=True)
        self.log = (directory / "service.log").open("a+")
        self.token = "owned-memory-durability-token"
        self.process = None
        self.http = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def start(self, overrides=None):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
        self.origin = f"http://127.0.0.1:{port}"
        env = {**os.environ, "PYTHONPATH": str(ROOT / "services/memory-graph/src"),
               "SCIENCE_AGENT_MEMORY_GRAPH_PORT": str(port), "SCIENCE_AGENT_MEMORY_GRAPH_HOST": "127.0.0.1",
               "SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR": str(self.graph), "SCIENCE_AGENT_MEMORY_GRAPH_BACKEND": "local",
               "SCIENCE_AGENT_LOG_DIR": str(self.directory / "operational-logs"),
               "SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN": self.token, "NO_PROXY": "127.0.0.1,localhost"}
        env.update(overrides or {})
        self.process = subprocess.Popen([sys.executable, "-m", "sciencediscovery_memory_graph.server"], cwd=ROOT,
                                        env=env, stdout=self.log, stderr=subprocess.STDOUT)
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                self.log.flush(); raise RuntimeError((self.directory / "service.log").read_text()[-5000:])
            try:
                self.call("/internal/ping"); return
            except (OSError, urllib.error.URLError):
                time.sleep(0.05)
        raise TimeoutError("actual memory service did not start")

    def stop(self):
        if self.process and self.process.poll() is None:
            self.process.terminate()
            try: self.process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.process.kill(); self.process.wait(timeout=5)
        self.process = None

    def call(self, path, body=None, expected=200):
        request = urllib.request.Request(self.origin + path, data=None if body is None else json.dumps(body).encode(),
            headers={"authorization": "Bearer " + self.token, "content-type": "application/json"})
        started = time.monotonic()
        try:
            with self.http.open(request, timeout=30) as response:
                code, value = response.status, json.load(response)
        except urllib.error.HTTPError as error:
            code, value = error.code, json.load(error)
        STEPS.append({"step": len(STEPS) + 1, "path": path, "expected_status": expected,
                      "actual_status": code, "seconds": round(time.monotonic() - started, 3),
                      "response": value if len(str(value)) < 6000 else {"summary": "large graph response", "total": value.get("total")}})
        assert code == expected, STEPS[-1]
        return value

    def observe(self, name, status="running", session_id="owned-session", **extra):
        return self.call("/observe/subagent", {"subagent_id": name, "session_id": session_id, "turn_id": "turn",
            "objective": "Unicode provenance α", "created_at": "2026-11-01T00:00:00Z", "status": status, **extra})

    def snapshot(self, *scopes):
        return self.call("/internal/research-package/export", {"session_ids": list(scopes or ("owned-session",))})


def torn_tail(sidecar):
    sidecar.start(); sidecar.observe("original"); before = sidecar.snapshot(); sidecar.stop()
    target = sidecar.graph / "nodes.jsonl"; valid = target.read_bytes()
    with target.open("ab") as stream: stream.write(b'{"id":"torn-utf8","props":{"text":"\xe4\xb8')
    sidecar.start(); sidecar.observe("after-restart"); got = sidecar.snapshot()
    properties = [x["properties"] for x in got["nodes"]]
    assert {x["task_id"] for x in properties} == {"subtask:subagent:original", "subtask:subagent:after-restart"}
    assert len(before["nodes"]) == 1 and all(x["objective"] == "Unicode provenance α" for x in properties)
    rows = [json.loads(line) for line in target.read_text(encoding="utf-8").splitlines()]
    assert rows and all(x.get("id") != "torn-utf8" for x in rows)
    assert target.read_bytes().startswith(valid)


def unavailable_backend(sidecar):
    sidecar.start(); sidecar.observe("retained"); original = sidecar.snapshot()
    target = sidecar.graph / "nodes.jsonl"; before = hashlib.sha256(target.read_bytes()).hexdigest()
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0)); unavailable_port = s.getsockname()[1]
    sidecar.call("/internal/neo4j-password", {"password": "owned-unused", "http_uri": f"http://127.0.0.1:{unavailable_port}", "user": "neo4j"})
    selected = sidecar.call("/internal/backend", {"backend": "neo4j"})
    assert selected["status"] == "degraded"
    assert sidecar.observe("must-not-pollute") == {"status": "degraded", "written": 0}
    assert hashlib.sha256(target.read_bytes()).hexdigest() == before
    sidecar.call("/internal/backend", {"backend": "local"})
    assert sidecar.snapshot() == original
    sidecar.observe("next-local")
    assert len(sidecar.snapshot()["nodes"]) == 2


def terminal_first(sidecar):
    sidecar.start()
    finish = "2026-11-01T00:00:05Z"
    sidecar.observe("completed-first", "completed", finished_at=finish, summary="")
    sidecar.observe("timeout-first", "timed_out", finished_at=finish)
    got = sidecar.snapshot(); props = {x["properties"]["task_id"]: x["properties"] for x in got["nodes"]}
    completed = props["subtask:subagent:completed-first"]; timeout = props["subtask:subagent:timeout-first"]
    assert completed.get("finished_at") == finish, completed
    assert completed.get("summary") == "Subagent completed without a text response.", completed
    assert timeout.get("status") == "failed" and timeout.get("failure_reason") == "timed_out", timeout
    assert timeout.get("finished_at") == finish and completed["seq"] != timeout["seq"]
    sidecar.stop(); sidecar.start(); assert sidecar.snapshot() == got
    sidecar.observe("completed-first", "completed", finished_at=finish, summary="")
    sidecar.observe("timeout-first", "timed_out", finished_at=finish)
    assert sidecar.snapshot() == got


def query_budget(sidecar):
    # Persisted graph is the supported on-disk input, not a monkeypatched
    # interpreter budget. More than 50k candidates crosses the production cap.
    with (sidecar.graph / "nodes.jsonl").open("w") as handle:
        for i in range(50001):
            handle.write(json.dumps({"id": f"n{i}", "labels": ["WebPage"], "props": {"session_id": "owned-session", "web_page_id": f"p{i}", "url": f"https://example.test/{i}", "title": "fixture"}}) + "\n")
    sidecar.start()
    failed = sidecar.call("/query/by-node-type", {"session_id": "owned-session", "node_types": ["WebPage"]}, expected=503)
    assert "memory_graph_query_limit" in str(failed), failed
    started = time.monotonic(); ping = sidecar.call("/internal/ping")
    assert ping == {"status": "ok"} and time.monotonic() - started < 2


STAMP = "2026-11-01T00:00:00Z"
PACKAGE = "/internal/research-package/"


def import_fixture(sidecar, scopes, nodes, edges=()):
    body = {"session_ids": scopes, "nodes": nodes, "edges": list(edges)}
    assert sidecar.call(PACKAGE + "import", body) == {"ok": True}


def graph_node(label, key, identifier, scope="owned-session", archive_id=None, **properties):
    return {"id": archive_id or identifier, "labels": [label],
            "properties": {key: identifier, "session_id": scope, **properties}}


def graph_edge(source, target, kind, **properties):
    return {"source": source, "target": target, "type": kind, "properties": properties}


def search_event(sequence, kind, **properties):
    return {"sequence": sequence, "createdAt": STAMP, "event": {"type": kind, **properties}}


def post_search(sidecar, identifier, *records, **options):
    return sidecar.call("/observe/search-progress", {
        "search_id": identifier, "session_id": "owned-session", "records": list(records), **options,
    })


def search_graph(sidecar, identifier, **options):
    return sidecar.call("/query/search-graph", {"search_id": identifier, **options})


def search_cursor_restart(sidecar):
    sidecar.start()
    started = search_event(1, "search_started", algorithm="puct", scorecardHash="card-before-restart")
    seeded = search_event(2, "seeded", baselineScore=0.25, nodeIndex=0)
    assert post_search(sidecar, "cursor", started, seeded)["applied"] == 2
    before = search_graph(sidecar, "cursor")
    sidecar.stop()
    sidecar.start()
    poison = search_event(2, "seeded", baselineScore=0.99, nodeIndex=0)
    cost = search_event(3, "cost", tokens=123, cents=2)
    assert post_search(sidecar, "cursor", poison, cost) == {"applied": 1, "skipped": 1, "last_seq": 3}
    after = search_graph(sidecar, "cursor")
    assert after["nodes"] == before["nodes"] and after["edges"] == before["edges"]
    assert after["run"]["last_seq"] == 3 and after["run"]["tokens"] == 123


def search_window(sidecar):
    sidecar.start()
    post_search(sidecar, "bounded",
                search_event(1, "seeded", baselineScore=0.1, nodeIndex=0),
                search_event(2, "expanded", depth=1, nodeIndex=1, parentIndex=0, score=0.2, valid=True),
                search_event(3, "expanded", depth=2, nodeIndex=2, parentIndex=1, score=0.3, valid=True))
    window = search_graph(sidecar, "bounded", max_nodes=2)
    complete = search_graph(sidecar, "bounded")
    assert window["truncated"] is True and complete["truncated"] is False
    assert [node["node_index"] for node in window["nodes"]] == [0, 1]
    assert [node["node_index"] for node in complete["nodes"]] == [0, 1, 2]
    assert window["run"] == complete["run"]
    assert [e for e in window["edges"] if e["type"] == "expands"] == [
        {"source": 0, "target": 1, "type": "expands"}]
    assert {e["target"] for e in complete["edges"] if e["type"] == "expands"} == {1, 2}


def search_election_restart(sidecar):
    sidecar.start()
    post_search(sidecar, "election", search_event(1, "seeded", baselineScore=0.1, nodeIndex=0),
                search_event(2, "expanded", depth=1, nodeIndex=1, parentIndex=0, score=0.3, valid=True),
                search_event(3, "merged", accepted=True, nodeIndex=1, reason="owned first election"))
    sidecar.stop()
    sidecar.start()
    post_search(sidecar, "election",
                search_event(4, "expanded", depth=2, nodeIndex=2, parentIndex=1, score=0.6, valid=True),
                search_event(5, "merged", accepted=True, nodeIndex=2, reason="owned replacement election"),
                search_event(6, "search_finished", status="succeeded", bestNodeIndex=2, bestTestScore=0.55, candidates=3))
    settled = search_graph(sidecar, "election")
    assert [e["target"] for e in settled["edges"] if e["type"] == "elected"] == [2]
    assert settled["run"]["status"] == "succeeded" and settled["run"]["best_node_index"] == 2
    assert [node["score"] for node in settled["nodes"]] == [0.1, 0.3, 0.6]


def search_unprojected_candidates(sidecar):
    sidecar.start()
    post_search(sidecar, "projection", search_event(1, "seeded", baselineScore=0.1, nodeIndex=0),
                search_event(2, "expanded", depth=1, nodeIndex=1, parentIndex=0, score=None, valid=False,
                             error="owned evaluator refusal"), task_id="owned-search-task")
    folded = sidecar.call("/subgraph?session_id=owned-session")
    archived = sidecar.snapshot()
    view = search_graph(sidecar, "projection")
    assert {n["label"] for n in folded["nodes"]} == {"SearchRun", "ToolCall"}
    assert folded["edges"] == [{"source": "owned-search-task", "target": "projection", "type": "searches"}]
    assert len([n for n in archived["nodes"] if "SearchNode" in n["labels"]]) == 2
    assert view["nodes"][1].get("score") is None and view["nodes"][1]["error"] == "owned evaluator refusal"


def archive_shared_identity(sidecar):
    sidecar.start()
    nodes = [graph_node("DbRecord", "identifier", "same-key", archive_id=archive_id, source=source, title=source)
             for archive_id, source in [("catalog-a", "owned-a"), ("catalog-b", "owned-b")]]
    import_fixture(sidecar, ["owned-session"], nodes)
    sidecar.stop()
    sidecar.start()
    retained = sidecar.snapshot()
    assert len({n["id"] for n in retained["nodes"]}) == 2
    assert {(n["properties"]["identifier"], n["properties"]["source"]) for n in retained["nodes"]} == {
        ("same-key", "owned-a"), ("same-key", "owned-b")}


def archive_validation_reserves_nothing(sidecar):
    sidecar.start()
    snapshot = {"session_ids": ["owned-session"], "nodes": [graph_node("Task", "task_id", "planned")], "edges": []}
    assert sidecar.call(PACKAGE + "validate", snapshot) == {"ok": True}
    assert sidecar.snapshot() == {"nodes": [], "edges": []}
    sidecar.observe("independent-write")
    before = sidecar.snapshot()
    rejected = sidecar.call(PACKAGE + "import", snapshot, expected=400)
    assert rejected["detail"] == "Target memory graph must be empty"
    sidecar.stop()
    sidecar.start()
    assert sidecar.snapshot() == before


def archive_rejects_outside_scope(sidecar):
    sidecar.start()
    sidecar.observe("existing", session_id="existing-scope")
    before = sidecar.snapshot("existing-scope")
    incoming = {"session_ids": ["owned-session"], "nodes": [graph_node("Task", "task_id", "valid"),
                graph_node("Task", "task_id", "outside", scope="existing-scope")], "edges": []}
    rejected = sidecar.call(PACKAGE + "import", incoming, expected=400)
    assert rejected["detail"] == "Invalid graph node or session scope"
    assert sidecar.snapshot() == {"nodes": [], "edges": []}
    assert sidecar.snapshot("existing-scope") == before


def archive_rejects_reserved_property(sidecar):
    sidecar.start()
    nodes = [graph_node("Task", "task_id", "planned", _package_import="foreign-transaction")]
    rejected = sidecar.call(PACKAGE + "import", {"session_ids": ["owned-session"], "nodes": nodes, "edges": []}, expected=400)
    assert rejected["detail"] == "Invalid graph properties"
    assert sidecar.snapshot() == {"nodes": [], "edges": []}
    nodes[0]["properties"].pop("_package_import")
    import_fixture(sidecar, ["owned-session"], nodes)
    assert len(sidecar.snapshot()["nodes"]) == 1


def archive_discard_detaches_cross_scope_edge(sidecar):
    sidecar.start()
    keep = graph_node("Task", "task_id", "retained", scope="published-sibling")
    remove = graph_node("Task", "task_id", "fresh")
    import_fixture(sidecar, ["owned-session", "published-sibling"], [keep, remove],
                   [graph_edge("fresh", "retained", "next", from_snapshot=True)])
    assert len(sidecar.snapshot("owned-session", "published-sibling")["edges"]) == 1
    assert sidecar.call(PACKAGE + "discard", {"session_ids": ["owned-session"]}) == {"ok": True}
    sidecar.stop()
    sidecar.start()
    assert sidecar.call(PACKAGE + "discard", {"session_ids": ["owned-session"]}) == {"ok": True}
    remaining = sidecar.snapshot("owned-session", "published-sibling")
    assert [n["properties"]["task_id"] for n in remaining["nodes"]] == ["retained"]
    assert remaining["edges"] == []


def archive_concurrent_import(sidecar):
    sidecar.start()
    barrier = Barrier(2)

    def write(marker):
        nodes = [graph_node("Task", "task_id", f"{marker}-{index}") for index in range(240)]
        barrier.wait(timeout=10)
        request = urllib.request.Request(sidecar.origin + PACKAGE + "import",
            data=json.dumps({"session_ids": ["owned-session"], "nodes": nodes, "edges": []}).encode(),
            headers={"authorization": "Bearer " + sidecar.token, "content-type": "application/json"})
        try:
            with sidecar.http.open(request, timeout=20) as response:
                return marker, response.status, json.load(response)
        except urllib.error.HTTPError as error:
            return marker, error.code, json.load(error)

    with ThreadPoolExecutor(max_workers=2) as workers:
        answers = list(workers.map(write, ["first", "second"]))
    assert sorted(code for _, code, _ in answers) == [200, 400], answers
    winner = next(marker for marker, code, _ in answers if code == 200)
    assert next(body for _, code, body in answers if code == 400)["detail"] == "Target memory graph must be empty"
    sidecar.stop()
    sidecar.start()
    durable = sidecar.snapshot()
    assert {n["properties"]["task_id"] for n in durable["nodes"]} == {f"{winner}-{i}" for i in range(240)}


def scoped_evidence_delete(sidecar):
    sidecar.start()
    nodes = [graph_node("Evidence", "evidence_id", "owned-citation"),
             graph_node("WebPage", "web_page_id", "owned-web", url="https://example.test/owned"),
             graph_node("Evidence", "evidence_id", "foreign-citation", scope="sibling")]
    import_fixture(sidecar, ["owned-session", "sibling"], nodes,
                   [graph_edge("owned-web", "owned-citation", "extracts")])
    owned = {"node_type": "Evidence", "node_id": "owned-citation", "session_id": "owned-session"}
    before = sidecar.snapshot("owned-session", "sibling")
    refusal = sidecar.call("/delete/node", {**owned, "session_id": "sibling"}, expected=404)
    assert refusal["detail"]["code"] == "node_not_found"
    assert sidecar.snapshot("owned-session", "sibling") == before
    assert sidecar.call("/delete/node", owned)["deleted"] == 1
    sidecar.stop()
    sidecar.start()
    remaining = sidecar.snapshot("owned-session", "sibling")
    assert len(remaining["nodes"]) == 2 and remaining["edges"] == []
    assert any(n["properties"].get("evidence_id") == "foreign-citation" for n in remaining["nodes"])


def local_match_modes(sidecar):
    sidecar.start()
    nodes = [graph_node("WebPage", "web_page_id", identifier, scope=scope, title=title,
                        url="https://example.test/" + identifier)
             for identifier, scope, title in [("both", "owned-session", "Calibration Matrix"),
                                               ("one", "owned-session", "Calibration Only"),
                                               ("foreign", "sibling", "Calibration Matrix")]]
    import_fixture(sidecar, ["owned-session", "sibling"], nodes)
    base = {"query": "calibration matrix", "session_id": "owned-session"}
    all_hits = sidecar.call("/query/match", {**base, "mode": "all_terms"})
    any_hits = sidecar.call("/query/match", {**base, "mode": "any_term"})
    assert {hit["extra"]["web_page_id"] for hit in all_hits["hits"]} == {"both"}
    assert {hit["extra"]["web_page_id"] for hit in any_hits["hits"]} == {"both", "one"}
    assert all_hits["total"] == 1 and any_hits["total"] == 2


def versioned_provenance(sidecar):
    sidecar.start()
    input_nodes = [graph_node("Artifact", "artifact_id", "input", archive_id=f"input-v{version}", version=version,
                              path=f"input-v{version}.csv") for version in (1, 2)]
    output = graph_node("Artifact", "artifact_id", "output", version=1, path="output.csv")
    execution = graph_node("Code", "code_id", "analysis-execution")
    import_fixture(sidecar, ["owned-session"], [*input_nodes, output, execution], [
        graph_edge("input-v1", "analysis-execution", "input"), graph_edge("analysis-execution", "output", "produces"),
        graph_edge("input-v2", "input-v1", "supersedes"),
    ])
    sidecar.stop()
    sidecar.start()
    dependencies = sidecar.call("/query/artifact-provenance?artifact_id=output&version=1&session_id=owned-session")["dependencies"]
    assert len(dependencies) == 1, dependencies
    assert "input-v1.csv" in json.dumps(dependencies) and "input-v2.csv" not in json.dumps(dependencies)


def upload(sidecar, session, path, **changes):
    body = {
        "session_id": session,
        "file_id": f"source_file:session:{session}:{path}",
        "name": path,
        "path": path,
        "size": 7,
        "content_hash": hashlib.sha256(b"owned-v").hexdigest(),
        "media_type": "text/csv",
        "created_at": "2026-11-01T00:00:00Z",
        **changes,
    }
    assert sidecar.call("/observe/upload-file", body) == {"status": "healthy", "written": 1}
    return body


def first_goal(sidecar, session, text, **changes):
    body = {
        "session_id": session,
        "goal_id": f"goal:session:{session}",
        "core_objective": text,
        "domain": "calibration",
        "topic_scope": ["reference measurements"],
        "created_at": "2026-11-01T00:00:00Z",
        **changes,
    }
    assert sidecar.call("/observe/session-first-message", body) == {"status": "healthy", "written": 1}
    return body


def reopen_graph(sidecar):
    sidecar.stop()
    sidecar.start()


def identified(snapshot, label, key, identifier):
    matches = [row for row in snapshot["nodes"] if label in row["labels"] and row["properties"].get(key) == identifier]
    assert len(matches) == 1, matches
    return matches[0]


def feeds_from(snapshot, source_id, target_id):
    return [edge for edge in snapshot["edges"] if edge["type"] == "feeds"
            and edge["source"] == source_id and edge["target"] == target_id]


def upload_before_goal_restart(sidecar):
    sidecar.start()
    owner = upload(sidecar, "owned-session", "calibration.csv")
    foreign = upload(sidecar, "sibling-session", "calibration.csv")
    initial = sidecar.snapshot("owned-session", "sibling-session")
    assert {label for node in initial["nodes"] for label in node["labels"]} == {"SourceFile"}
    assert initial["edges"] == []
    reopen_graph(sidecar)
    goal = first_goal(sidecar, "owned-session", "Calibrate the owned instrument")
    reopened = sidecar.snapshot("owned-session", "sibling-session")
    owned_row = identified(reopened, "SourceFile", "file_id", owner["file_id"])
    other_row = identified(reopened, "SourceFile", "file_id", foreign["file_id"])
    goal_row = identified(reopened, "ResearchGoal", "goal_id", goal["goal_id"])
    assert len(feeds_from(reopened, owned_row["id"], goal_row["id"])) == 1
    assert not feeds_from(reopened, other_row["id"], goal_row["id"])
    assert len(reopened["edges"]) == 1


def upload_after_goal_restart(sidecar):
    sidecar.start()
    goal = first_goal(sidecar, "owned-session", "Compare instrument baselines")
    assert sidecar.snapshot()["edges"] == []
    reopen_graph(sidecar)
    file = upload(sidecar, "owned-session", "baseline.csv")
    saved = sidecar.snapshot()
    source_row = identified(saved, "SourceFile", "file_id", file["file_id"])
    goal_row = identified(saved, "ResearchGoal", "goal_id", goal["goal_id"])
    assert len(feeds_from(saved, source_row["id"], goal_row["id"])) == 1
    assert sidecar.call("/query/by-edge-type", {"edge_types": ["feeds"], "session_id": "owned-session"})["total"] == 1


def upload_overwrite_retains_type(sidecar):
    sidecar.start()
    first_goal(sidecar, "owned-session", "Track calibrated file changes")
    original = upload(sidecar, "owned-session", "measurements.csv")
    changed_bytes = hashlib.sha256(b"updated values").hexdigest()
    newer = upload(sidecar, "owned-session", "measurements.csv", content_hash=changed_bytes,
                   size=14, name="measurements revised.csv", media_type=None, created_at="2026-11-02T00:00:00Z")
    reopen_graph(sidecar)
    snapshot = sidecar.snapshot()
    stored = identified(snapshot, "SourceFile", "file_id", original["file_id"])["properties"]
    assert (stored["name"], stored["size"], stored["content_hash"]) == (newer["name"], 14, changed_bytes)
    assert stored["media_type"] == "text/csv" and stored["created_at"].startswith("2026-11-01")
    assert len(snapshot["edges"]) == 1


def goal_replay_after_reopen(sidecar):
    sidecar.start()
    goal = first_goal(sidecar, "owned-session", "Original experimental objective")
    upload(sidecar, "owned-session", "reference.csv")
    before = sidecar.snapshot()
    reopen_graph(sidecar)
    first_goal(sidecar, "owned-session", "A replay carrying different text", domain="different", topic_scope=["different"])
    after = sidecar.snapshot()
    assert after == before
    stored = identified(after, "ResearchGoal", "goal_id", goal["goal_id"])["properties"]
    assert stored["core_objective"] == goal["core_objective"]
    assert stored["topic_scope"] == goal["topic_scope"]


def cleanup_project_after_partial_session_cleanup(sidecar):
    sidecar.start()
    nodes = [
        graph_node("Artifact", "artifact_id", "retained-revision", scope="first", version=1, project_id="owned-project"),
        graph_node("SourceFile", "file_id", "second-private", scope="second", project_id="owned-project"),
        graph_node("SourceFile", "file_id", "foreign-private", scope="foreign", project_id="another-project"),
    ]
    import_fixture(sidecar, ["first", "second", "foreign"], nodes)
    assert sidecar.call("/cleanup/session", {"session_id": "first"})["marked"] == 1
    reopen_graph(sidecar)
    cleaned = sidecar.call("/cleanup/project", {"project_id": "owned-project", "session_ids": ["second"]})
    assert cleaned["deleted"] == 2, cleaned
    reopen_graph(sidecar)
    rows = sidecar.snapshot("first", "second", "foreign")["nodes"]
    assert [row["properties"]["file_id"] for row in rows] == ["foreign-private"]
    assert sidecar.call("/cleanup/project", {"project_id": "owned-project", "session_ids": ["second"]})["deleted"] == 0


def chain_existence_reflects_a_deleted_dependency(sidecar):
    sidecar.start()
    url = "https://example.test/owned-reference"
    nodes = [graph_node("WebPage", "web_page_id", "source", url=url),
             graph_node("Evidence", "evidence_id", "claim-evidence")]
    import_fixture(sidecar, ["owned-session"], nodes, [graph_edge("source", "claim-evidence", "extracts")])
    kind = "viewExtractedEvidenceForWebPage"
    chain = {"node_id": "url:" + url, "session_id": "owned-session", "kinds": [kind]}
    assert sidecar.call("/query/chain-exists", chain) == {kind: True}
    deleted = sidecar.call("/delete/node", {"node_type": "Evidence", "node_id": "claim-evidence", "session_id": "owned-session"})
    assert deleted["deleted"] == 1
    reopen_graph(sidecar)
    assert sidecar.call("/query/chain-exists", chain) == {kind: False}
    retained = sidecar.snapshot()
    assert [node["labels"] for node in retained["nodes"]] == [["WebPage"]] and retained["edges"] == []


def scope_expansion(sidecar, task="owned:research", session="owned-session", expected=200):
    return sidecar.call("/query/scope-expansion", {"scope_task_id": task, "session_id": session}, expected)


def group_expansion(sidecar, group="Artifact", session="owned-session", expected=200):
    return sidecar.call("/query/group-expansion", {"group_id": "_group:owned:research:" + group, "session_id": session}, expected)


def edge_triples(response):
    return {(edge["source"], edge["target"], edge["type"]) for edge in response["edges"]}


def research_scope(**properties):
    return graph_node("Task", "task_id", "owned:research", task_type="subagent", **properties)


def research_child(identifier, seq, parent="owned:research", **properties):
    return graph_node("ToolCall", "task_id", identifier, seq=seq, parent_subtask_id=parent, **properties)


def scope_expands_persisted_execution_spine(sidecar):
    sidecar.start()
    nodes = [research_scope(), research_child("later", 2), research_child("first", 1),
             graph_node("Code", "code_id", "analysis"),
             graph_node("Artifact", "artifact_id", "output", version=1)]
    links = [graph_edge("owned:research", "first", "contains"),
             graph_edge("first", "later", "next", method="scope_chain"),
             graph_edge("later", "analysis", "produces"),
             graph_edge("analysis", "output", "produces", path="output.csv")]
    import_fixture(sidecar, ["owned-session"], nodes, links)
    reopen_graph(sidecar)
    result = scope_expansion(sidecar)
    assert [node["id"] for node in result["nodes"][:2]] == ["first", "later"]
    assert edge_triples(result) == {
        ("owned:research", "first", "contains"), ("first", "later", "next"),
        ("later", "analysis", "produces"), ("analysis", "output#v1", "produces"),
    }
    assert result["total"] == 5 and result["truncated"] is False
    assert next(edge["extra"] for edge in result["edges"] if edge["target"] == "output#v1") == {"path": "output.csv"}


def scope_expansion_preserves_empty_scope(sidecar):
    sidecar.start()
    sidecar.observe("owned-empty")
    reopen_graph(sidecar)
    assert scope_expansion(sidecar, task="subtask:subagent:owned-empty") == {
        "nodes": [], "edges": [], "total": 0, "truncated": False,
    }
    assert any(row["properties"]["task_id"] == "subtask:subagent:owned-empty" for row in sidecar.snapshot()["nodes"])


def scope_expansion_rejects_regular_task(sidecar):
    sidecar.start()
    regular = graph_node("Task", "task_id", "ordinary-task", task_type="execution")
    import_fixture(sidecar, ["owned-session"], [regular, research_scope()])
    assert scope_expansion(sidecar, task="ordinary-task", expected=404)["detail"]["code"] == "not_found"
    assert scope_expansion(sidecar)["total"] == 0


def scope_expansion_filters_foreign_children(sidecar):
    sidecar.start()
    nodes = [research_scope(), research_child("owned-child", 1),
             research_child("sibling-child", 2, scope="sibling"),
             graph_node("Paper", "link", "sibling-paper", scope="sibling")]
    links = [graph_edge("owned:research", "owned-child", "contains"),
             graph_edge("owned-child", "sibling-paper", "produces"),
             graph_edge("sibling-child", "sibling-paper", "produces")]
    import_fixture(sidecar, ["owned-session", "sibling"], nodes, links)
    reopen_graph(sidecar)
    result = scope_expansion(sidecar)
    assert {node["id"] for node in result["nodes"]} == {"owned:research", "owned-child"}
    assert edge_triples(result) == {("owned:research", "owned-child", "contains")}
    assert scope_expansion(sidecar, session="sibling", expected=404)["detail"]["code"] == "not_found"


def group_expands_two_revisions_of_one_artifact(sidecar):
    sidecar.start()
    nodes = [research_scope(), research_child("first", 1), research_child("second", 2),
             graph_node("Code", "code_id", "code-first"), graph_node("Code", "code_id", "code-second"),
             graph_node("Paper", "link", "other-kind"),
             graph_node("Artifact", "artifact_id", "report", archive_id="version-one", version=1),
             graph_node("Artifact", "artifact_id", "report", archive_id="version-two", version=2)]
    links = [graph_edge("owned:research", "first", "contains"), graph_edge("first", "second", "next", method="scope_chain"),
             graph_edge("first", "code-first", "produces"), graph_edge("second", "code-second", "produces"),
             graph_edge("code-first", "version-one", "produces"), graph_edge("code-second", "version-two", "produces"),
             graph_edge("first", "other-kind", "produces")]
    import_fixture(sidecar, ["owned-session"], nodes, links)
    reopen_graph(sidecar)
    folded = sidecar.call("/subgraph?session_id=owned-session")
    group = next(node for node in folded["nodes"] if node["id"] == "_group:owned:research:Artifact")
    assert set(group["extra"]["members"]) == {"report#v1", "report#v2"}
    expanded = group_expansion(sidecar)
    assert {node["id"] for node in expanded["nodes"]} == set(group["extra"]["members"])
    assert {edge["target"]: edge["extra"] for edge in expanded["edges"]} == {
        "report#v1": {"surrogate": True, "via_child": "first"},
        "report#v2": {"surrogate": True, "via_child": "second"},
    }


def group_keeps_two_child_attributions_for_one_product(sidecar):
    sidecar.start()
    nodes = [research_scope(), research_child("first", 1), research_child("second", 2),
             graph_node("Paper", "link", "shared")]
    import_fixture(sidecar, ["owned-session"], nodes, [
        graph_edge("owned:research", "first", "contains"),
        graph_edge("first", "second", "next", method="scope_chain"),
        graph_edge("first", "shared", "produces"), graph_edge("second", "shared", "produces"),
    ])
    reopen_graph(sidecar)
    result = group_expansion(sidecar, group="Paper")
    assert result["total"] == 1 and [node["id"] for node in result["nodes"]] == ["shared"]
    assert len(result["edges"]) == 2
    assert sorted(edge["extra"]["via_child"] for edge in result["edges"]) == ["first", "second"]
    assert edge_triples(result) == {("owned:research", "shared", "produces")}


def group_disappears_after_persisted_session_cleanup(sidecar):
    sidecar.start()
    nodes = [research_scope(), research_child("first", 1), graph_node("Paper", "link", "reference")]
    import_fixture(sidecar, ["owned-session"], nodes, [
        graph_edge("owned:research", "first", "contains"), graph_edge("first", "reference", "produces"),
    ])
    assert group_expansion(sidecar, group="Paper")["total"] == 1
    assert sidecar.call("/cleanup/session", {"session_id": "owned-session"}) == {
        "status": "healthy", "marked": 0, "deleted": 3,
    }
    reopen_graph(sidecar)
    assert group_expansion(sidecar, group="Paper", expected=404)["detail"]["code"] == "not_found"
    assert sidecar.call("/subgraph?session_id=owned-session")["nodes"] == []


def node_filter_caps_to_most_recent_hits(sidecar):
    sidecar.start()
    nodes = [graph_node("Task", "task_id", f"recent-{i:03}",
                        created_at=f"2026-11-01T00:{i // 60:02}:{i % 60:02}Z")
             for i in range(502)]
    import_fixture(sidecar, ["owned-session"], nodes)
    result = sidecar.call("/query/by-node-type", {"session_id": "owned-session", "node_types": ["Task"]})
    assert result["total"] == 500 and result["truncated"] is True
    assert [node["id"] for node in result["hits"]] == [f"recent-{i:03}" for i in range(501, 1, -1)]


def node_filter_merges_labels_in_timestamp_order(sidecar):
    sidecar.start()
    rows = [graph_node("Paper", "link", "earlier", created_at="2026-11-01T00:00:00Z"),
            graph_node("Task", "task_id", "middle", created_at="2026-11-01T00:00:01Z"),
            graph_node("Paper", "link", "latest", created_at="2026-11-01T00:00:02Z"),
            graph_node("Code", "code_id", "excluded", created_at="2026-11-01T00:00:03Z")]
    import_fixture(sidecar, ["owned-session"], rows)
    reopen_graph(sidecar)
    result = sidecar.call("/query/by-node-type", {"node_types": ["Paper", "Task", "Paper"]})
    assert [(hit["id"], hit["label"]) for hit in result["hits"]] == [
        ("latest", "Paper"), ("middle", "Task"), ("earlier", "Paper"),
    ]
    assert result["total"] == 3 and result["truncated"] is False


def edge_filter_requires_both_endpoints_in_scope(sidecar):
    sidecar.start()
    nodes = [graph_node("Task", "task_id", name, scope=scope)
             for name, scope in [("a", "owned-session"), ("b", "owned-session"), ("foreign", "sibling")]]
    import_fixture(sidecar, ["owned-session", "sibling"], nodes, [
        graph_edge("a", "b", "next"), graph_edge("a", "foreign", "next"), graph_edge("foreign", "b", "next"),
    ])
    reopen_graph(sidecar)
    all_edges = sidecar.call("/query/by-edge-type", {"edge_types": ["next"]})
    owned = sidecar.call("/query/by-edge-type", {"edge_types": ["next"], "session_id": "owned-session"})
    assert edge_triples(all_edges) == {("a", "b", "next"), ("a", "foreign", "next"), ("foreign", "b", "next")}
    assert edge_triples(owned) == {("a", "b", "next")}
    assert {node["id"] for node in owned["nodes"]} == {"a", "b"}


def edge_filter_preserves_versioned_endpoints_and_properties(sidecar):
    sidecar.start()
    nodes = [graph_node("Artifact", "artifact_id", "report", archive_id=f"revision-{i}", version=i)
             for i in (1, 2, 3)]
    import_fixture(sidecar, ["owned-session"], nodes, [
        graph_edge("revision-3", "revision-2", "supersedes", first="three"),
        graph_edge("revision-2", "revision-1", "supersedes", first="two"),
    ])
    reopen_graph(sidecar)
    result = sidecar.call("/query/by-edge-type", {"edge_types": ["supersedes"]})
    assert {row["id"]: row["extra"]["version"] for row in result["nodes"]} == {
        "report#v1": 1, "report#v2": 2, "report#v3": 3,
    }
    assert len(result["nodes"]) == 3 and result["total"] == 2
    assert {edge["source"]: (edge["target"], edge["extra"]["first"]) for edge in result["edges"]} == {
        "report#v3": ("report#v2", "three"), "report#v2": ("report#v1", "two"),
    }


def trace(sidecar, node_id, expected=200, **options):
    body = {"node_id": node_id, "session_id": "owned-session", **options}
    return sidecar.call("/trace/provenance", body, expected)


def button_chain(sidecar, node_id, kind, expected=200, **options):
    body = {"node_id": node_id, "kind": kind, "session_id": "owned-session", **options}
    return sidecar.call("/query/chain", body, expected)


def claim(sidecar, expected=200, **citations):
    return sidecar.call("/persist/claim", {
        "content": "Measurement α is calibrated.",
        "claim_type": "finding", "confidence": "high", "locator": "§2",
        "session_id": "owned-session", **citations,
    }, expected)


def report_version(sidecar, version, execution_id):
    result = sidecar.call("/observe/execution", {
        "execution_id": execution_id, "session_id": "owned-session", "turn_id": "turn",
        "tool": "run_python", "language": "python", "code_hash": "owned-code-hash",
        "exit_code": 0, "status": "completed", "started_at": STAMP, "finished_at": STAMP,
        "produced_artifacts": [{"artifact_id": "report", "version": version, "path": "report.md"}],
    })
    assert result["status"] == "healthy", result


def link_report(sidecar, version, ids, expected=200):
    return sidecar.call("/persist/stated_in", {
        "artifact_id": "report", "artifact_version": version,
        "session_id": "owned-session", "claim_ids": ids,
    }, expected)


def trace_starts_at_terminal_after_reopen(sidecar):
    sidecar.start()
    first_goal(sidecar, "owned-session", "Check the source measurements", goal_id="owned-terminal")
    reopen_graph(sidecar)
    actual = trace(sidecar, "owned-terminal")
    assert actual["start_node"]["id"] == "owned-terminal"
    assert actual["start_node"]["label"] == "ResearchGoal"
    assert actual["chain"] == [] and actual["broken"] is False and actual["truncated"] is False
    assert actual["reason"] == "reached terminal node ResearchGoal"


def trace_finds_alternate_terminal_on_first_hop(sidecar):
    sidecar.start()
    nodes = [graph_node("Code", "code_id", "generator"),
             graph_node("Artifact", "artifact_id", "report", version=1),
             graph_node("Claim", "claim_id", "also-upstream")]
    import_fixture(sidecar, ["owned-session"], nodes, [
        graph_edge("generator", "report", "produces"), graph_edge("also-upstream", "report", "stated_in"),
    ])
    reopen_graph(sidecar)
    actual = trace(sidecar, "report", target_label="Code")
    assert actual["start_node"]["id"] == "report#v1"
    assert [(row["hop"], row["node"]["id"], row["via_edge"], row["is_terminal"]) for row in actual["chain"]] == [
        (1, "generator", "produces", True),
    ]
    assert actual["broken"] is False and actual["truncated"] is False


def trace_budget_reports_truncation_until_caller_extends_it(sidecar):
    sidecar.start()
    nodes = [graph_node("ResearchGoal", "goal_id", "goal"), graph_node("ToolCall", "task_id", "producer"),
             graph_node("Code", "code_id", "script"),
             graph_node("Artifact", "artifact_id", "report", version=1)]
    import_fixture(sidecar, ["owned-session"], nodes, [
        graph_edge("goal", "producer", "next"), graph_edge("producer", "script", "produces"),
        graph_edge("script", "report", "produces"),
    ])
    short = trace(sidecar, "report", max_hops=1)
    assert short["broken"] is False and short["truncated"] is True
    assert short["reason"] == "truncated at max_hops=1"
    assert [(row["hop"], row["node"]["id"]) for row in short["chain"]] == [(1, "script")]
    reopen_graph(sidecar)
    extended = trace(sidecar, "report", max_hops=3)
    assert [(row["hop"], row["node"]["id"]) for row in extended["chain"]] == [(1, "script"), (2, "producer"), (3, "goal")]
    assert extended["broken"] is False and extended["truncated"] is False


def trace_ignores_downstream_report_of_evidence(sidecar):
    sidecar.start()
    nodes = [graph_node("Evidence", "evidence_id", "owned-measurement"),
             graph_node("Claim", "claim_id", "published-claim"),
             graph_node("Artifact", "artifact_id", "published-report", version=1)]
    import_fixture(sidecar, ["owned-session"], nodes, [
        graph_edge("owned-measurement", "published-claim", "supports"),
        graph_edge("published-claim", "published-report", "stated_in"),
    ])
    assert button_chain(sidecar, "owned-measurement", "viewCitingArtifactForEvidence")["total"] == 3
    actual = trace(sidecar, "owned-measurement", target_label="Artifact")
    assert actual["start_node"]["id"] == "owned-measurement"
    assert actual["chain"] == [] and actual["broken"] is True and actual["truncated"] is False
    assert actual["reason"] == "no upstream of Evidence #owned-measurement"


def trace_breaks_at_foreign_tool_even_with_linked_artifact(sidecar):
    sidecar.start()
    nodes = [graph_node("ToolCall", "task_id", "foreign-tool", scope="sibling"),
             graph_node("Artifact", "artifact_id", "report", version=1),
             graph_node("Code", "code_id", "local-script")]
    import_fixture(sidecar, ["owned-session", "sibling"], nodes, [
        graph_edge("foreign-tool", "local-script", "produces"), graph_edge("local-script", "report", "produces"),
    ])
    unscoped = trace(sidecar, "report", session_id=None, target_label="ToolCall")
    assert unscoped["chain"][-1]["node"]["id"] == "foreign-tool" and unscoped["broken"] is False
    scoped = trace(sidecar, "report", target_label="ToolCall")
    assert [row["node"]["id"] for row in scoped["chain"]] == ["local-script"]
    assert scoped["broken"] is True and scoped["truncated"] is False
    assert scoped["reason"] == "no upstream of Code #local-script"


def trace_can_resolve_a_shared_paper_from_another_session(sidecar):
    sidecar.start()
    node = graph_node("Paper", "link", "shared-paper", scope="library")
    import_fixture(sidecar, ["library"], [node])
    reopen_graph(sidecar)
    actual = trace(sidecar, "shared-paper", target_label="Paper")
    assert actual["start_node"]["id"] == "shared-paper"
    assert actual["start_node"]["label"] == "Paper"
    assert actual["chain"] == [] and actual["broken"] is False
    assert actual["reason"] == "reached terminal node Paper"


def trace_foreign_private_start_is_unavailable_in_target_session(sidecar):
    sidecar.start()
    sidecar.observe("sibling-task", session_id="sibling")
    node_id = "subtask:subagent:sibling-task"
    denied = trace(sidecar, node_id, expected=404, target_label="Task")
    assert denied["detail"]["code"] == "not_found"
    allowed = trace(sidecar, node_id, session_id="sibling", target_label="Task")
    assert allowed["start_node"]["id"] == node_id and allowed["broken"] is False


def trace_reports_broken_after_using_a_durable_prefix(sidecar):
    sidecar.start()
    nodes = [graph_node("Paper", "link", "source"),
             graph_node("Evidence", "evidence_id", "evidence"),
             graph_node("Claim", "claim_id", "claim")]
    import_fixture(sidecar, ["owned-session"], nodes, [
        graph_edge("source", "evidence", "extracts"), graph_edge("evidence", "claim", "supports"),
    ])
    reopen_graph(sidecar)
    actual = trace(sidecar, "claim")
    assert [(row["hop"], row["node"]["id"], row["via_edge"]) for row in actual["chain"]] == [
        (1, "evidence", "supports"), (2, "source", "extracts"),
    ]
    assert actual["broken"] is True and actual["truncated"] is False
    assert actual["reason"] == "no upstream of Paper #source"


def code_output_chain_keeps_all_its_versions_and_excludes_sibling_code(sidecar):
    sidecar.start()
    nodes = [graph_node("Code", "code_id", "selected"), graph_node("Code", "code_id", "sibling")]
    for archive_id, identifier, version in [("report-v1", "report", 1), ("report-v2", "report", 2), ("other", "other", 1)]:
        nodes.append(graph_node("Artifact", "artifact_id", identifier, archive_id=archive_id, version=version))
    import_fixture(sidecar, ["owned-session"], nodes, [
        graph_edge("selected", "report-v1", "produces"), graph_edge("selected", "report-v2", "produces"),
        graph_edge("sibling", "other", "produces"),
    ])
    reopen_graph(sidecar)
    actual = button_chain(sidecar, "selected", "viewOutput")
    assert {node["id"] for node in actual["nodes"]} == {"selected", "report#v1", "report#v2"}
    assert edge_triples(actual) == {("selected", "report#v1", "produces"), ("selected", "report#v2", "produces")}


def code_producing_task_chain_is_available_without_a_research_goal(sidecar):
    sidecar.start()
    nodes = [graph_node("ToolCall", "task_id", "runner"), graph_node("Code", "code_id", "isolated-code")]
    import_fixture(sidecar, ["owned-session"], nodes, [graph_edge("runner", "isolated-code", "produces")])
    actual = button_chain(sidecar, "isolated-code", "viewProducingTask")
    assert edge_triples(actual) == {("runner", "isolated-code", "produces")}
    kinds = sidecar.call("/query/chain-exists", {
        "node_id": "isolated-code", "session_id": "owned-session", "kinds": ["viewProducingTask", "viewGoal"],
    })
    assert kinds == {"viewProducingTask": True, "viewGoal": False}


def claim_stores_only_validated_batch_after_stale_reference_is_corrected(sidecar):
    sidecar.start()
    imported = graph_node("Evidence", "evidence_id", "current-evidence")
    import_fixture(sidecar, ["owned-session"], [imported])
    before = sidecar.snapshot()
    invalid = claim(sidecar, expected=422, cites_evidence_aliases={"first": "current-evidence", "stale": "missing-evidence"})
    assert invalid["detail"]["code"] == "evidence_not_found"
    assert "stale" in invalid["detail"]["instruction"]
    assert sidecar.snapshot() == before
    valid = claim(sidecar, cites_evidence_aliases={"first": "current-evidence"})
    reopen_graph(sidecar)
    assert valid["chip_map"] == {
        "first": {"kind": "evidence", "id": "current-evidence", "label": "first", "session_id": "owned-session"},
    }
    result = sidecar.call("/query/by-edge-type", {"edge_types": ["supports"]})
    assert edge_triples(result) == {("current-evidence", valid["claim_id"], "supports")}


def claim_source_aliases_share_one_edge_but_preserve_both_labels(sidecar):
    sidecar.start()
    upload(sidecar, "owned-session", "calibration.csv", file_id="measurements", media_type="text/csv")
    result = claim(sidecar, cites_source_file_aliases={"source1": "measurements", "source2": "measurements"})
    assert set(result["chip_map"]) == {"source1", "source2"}
    assert {alias: chip["label"] for alias, chip in result["chip_map"].items()} == {"source1": "source1", "source2": "source2"}
    assert all(chip["kind"] == "sourcefile" and chip["id"] == "measurements" for chip in result["chip_map"].values())
    reopen_graph(sidecar)
    edges = sidecar.call("/query/by-edge-type", {"edge_types": ["supports"]})
    assert edges["total"] == 1
    assert edge_triples(edges) == {("measurements", result["claim_id"], "supports")}


def claim_versionless_artifact_alias_uses_latest_persisted_revision(sidecar):
    sidecar.start()
    report_version(sidecar, 1, "first")
    report_version(sidecar, 2, "second")
    reopen_graph(sidecar)
    declaration = claim(sidecar, cites_artifact_aliases={"report_alias": "report"})
    assert declaration["chip_map"] == {
        "report_alias": {"kind": "artifact", "id": "report", "label": "report_alias", "version": 2},
    }
    graph = sidecar.call("/query/by-edge-type", {"edge_types": ["supports"]})
    assert edge_triples(graph) == {("report#v2", declaration["claim_id"], "supports")}


def stated_in_is_linked_after_the_target_revision_is_observed(sidecar):
    sidecar.start()
    upload(sidecar, "owned-session", "observations.csv", file_id="input", media_type="text/csv")
    report_version(sidecar, 1, "previous-report")
    declaration = claim(sidecar, artifact_id="report", artifact_version=2, cites_source_file_aliases={"input": "input"})
    identity = declaration["claim_id"]
    assert sidecar.call("/query/by-edge-type", {"edge_types": ["stated_in"]})["total"] == 0
    report_version(sidecar, 2, "current-report")
    assert link_report(sidecar, 2, [identity])["linked"] == 1
    reopen_graph(sidecar)
    actual = sidecar.call("/query/by-edge-type", {"edge_types": ["stated_in"]})
    assert edge_triples(actual) == {(identity, "report#v2", "stated_in")}


def stated_in_refuses_missing_claim_before_mutating_existing_claim(sidecar):
    sidecar.start()
    report_version(sidecar, 1, "generated")
    upload(sidecar, "owned-session", "observations.csv", file_id="input", media_type="text/csv")
    identity = claim(sidecar, cites_source_file_aliases={"input": "input"})["claim_id"]
    refusal = link_report(sidecar, 1, [identity, "missing-claim"], expected=422)
    assert refusal["detail"]["code"] == "claim_not_found"
    assert sidecar.call("/query/by-edge-type", {"edge_types": ["stated_in"]})["total"] == 0
    assert link_report(sidecar, 1, [identity])["linked"] == 1
    actual = sidecar.call("/query/by-edge-type", {"edge_types": ["stated_in"]})
    assert edge_triples(actual) == {(identity, "report#v1", "stated_in")}


def stated_in_replay_after_restart_retains_one_edge_per_claim(sidecar):
    sidecar.start()
    claims = ["claim-first", "claim-second"]
    import_fixture(sidecar, ["owned-session"], [graph_node("Claim", "claim_id", identity) for identity in claims])
    report_version(sidecar, 1, "generated")
    assert link_report(sidecar, 1, claims)["status"] == "ok"
    reopen_graph(sidecar)
    assert link_report(sidecar, 1, list(reversed(claims)))["status"] == "ok"
    actual = sidecar.call("/query/by-edge-type", {"edge_types": ["stated_in"]})
    assert actual["total"] == 2
    assert edge_triples(actual) == {(identity, "report#v1", "stated_in") for identity in claims}


WEB_NOTE = "https://example.test/owned-note"


def observed_products(sidecar, task, products, session_id="owned-session", **options):
    return sidecar.call("/observe/tool-call", {
        "task_id": task, "session_id": session_id, "turn_id": "owned-tool-turn", "tool_name": "owned_note",
        "tool_type": "retrieval", "products": products, "result_count": len(products), **options,
    })


def web_note(url=WEB_NOTE, **attributes):
    return {"product_type": "web_page", "url": url, **attributes}


def web_content(sidecar, identity, session_id="owned-session"):
    return sidecar.call("/web-pages/content-hash?" + urlencode({"session_id": session_id, "web_page_id": identity}))


def declare_evidence_http(sidecar, expected=200, **overrides):
    return sidecar.call("/persist/evidence", {
        "session_id": "owned-session", "content": "The reference reading was stable.",
        "locator": "page 3, table 2", "evidence_type": "observation", "confidence": "high", "strength": "direct",
        **overrides,
    }, expected)


def extraction(snapshot, source, evidence_id):
    evidence = identified(snapshot, "Evidence", "evidence_id", evidence_id)
    sources = [edge["source"] for edge in snapshot["edges"]
               if edge["type"] == "extracts" and edge["target"] == evidence["id"]]
    assert sources == [source["id"]], (sources, source)
    return evidence["properties"]


def evidence_pdf_after_restart(sidecar):
    sidecar.start()
    uploaded = upload(sidecar, "owned-session", "校准-report.pdf", media_type="application/pdf")
    reopen_graph(sidecar)
    result = declare_evidence_http(sidecar, source_file_id=uploaded["file_id"], content="测量结果稳定")
    assert result["status"] == "ok" and result["evidence_id"]
    reopen_graph(sidecar)
    snapshot = sidecar.snapshot()
    source = identified(snapshot, "SourceFile", "file_id", uploaded["file_id"])
    metadata = extraction(snapshot, source, result["evidence_id"])
    assert metadata["source_file_id"] == uploaded["file_id"] and metadata["content"] == "测量结果稳定"
    assert metadata["locator"] == "page 3, table 2" and metadata["confidence"] == "high"
    assert metadata.get("source_paper_link") is None and metadata.get("source_webpage_link") is None


def evidence_pdf_uses_recorded_media_type(sidecar):
    sidecar.start()
    invalid = upload(sidecar, "owned-session", "readings.pdf", media_type="text/csv")
    original = sidecar.snapshot()
    refused = declare_evidence_http(sidecar, 422, source_file_id=invalid["file_id"])
    assert refused["detail"]["code"] == "source_file_not_pdf"
    assert "text/csv" in refused["detail"]["message"] and sidecar.snapshot() == original
    confirmed = upload(sidecar, "owned-session", "readings-from-archive.data", media_type="application/pdf")
    receipt = declare_evidence_http(sidecar, source_file_id=confirmed["file_id"])
    snap = sidecar.snapshot()
    source = identified(snap, "SourceFile", "file_id", confirmed["file_id"])
    assert extraction(snap, source, receipt["evidence_id"])["source_file_id"] == confirmed["file_id"]


def evidence_missing_upload_can_be_retried(sidecar):
    sidecar.start()
    identifier = "owned-pdf-mirror"
    missing = declare_evidence_http(sidecar, 422, source_file_id=identifier)
    assert missing["detail"]["code"] == "source_file_not_found"
    assert sidecar.snapshot() == {"nodes": [], "edges": []}
    reopen_graph(sidecar)
    upload(sidecar, "owned-session", "late-mirror.pdf", file_id=identifier, media_type="application/pdf")
    receipt = declare_evidence_http(sidecar, source_file_id=identifier)
    snap = sidecar.snapshot()
    source = identified(snap, "SourceFile", "file_id", identifier)
    assert extraction(snap, source, receipt["evidence_id"])["source_file_id"] == identifier


def evidence_scopes_web_page_body(sidecar):
    sidecar.start()
    observed_products(sidecar, "local-snippet", [web_note(snippet="A search preview.")])
    observed_products(sidecar, "foreign-body", [web_note(content_hash="sibling-page-full-body")], session_id="sibling")
    reopen_graph(sidecar)
    refused = declare_evidence_http(sidecar, 422, source_webpage_link=WEB_NOTE)
    assert refused["detail"]["code"] == "source_webpage_no_content"
    receipt = declare_evidence_http(sidecar, session_id="sibling", source_webpage_link=WEB_NOTE)
    durable = sidecar.snapshot("sibling")
    assert extraction(durable, identified(durable, "WebPage", "url", WEB_NOTE), receipt["evidence_id"])["session_id"] == "sibling"
    assert not any("Evidence" in row["labels"] for row in sidecar.snapshot()["nodes"])


def evidence_observed_body_repairs_snippet_refusal(sidecar):
    sidecar.start()
    observed_products(sidecar, "search-preview", [web_note(snippet="Source blurb.")])
    assert declare_evidence_http(sidecar, 422, source_webpage_link=WEB_NOTE)["detail"]["code"] == "source_webpage_no_content"
    observed_products(sidecar, "page-fetch", [web_note(content_hash="full-body-address")])
    reopen_graph(sidecar)
    receipt = declare_evidence_http(sidecar, source_webpage_link=WEB_NOTE + "/?utm_source=owned#methods")
    snapshot = sidecar.snapshot()
    source = identified(snapshot, "WebPage", "url", WEB_NOTE)
    assert source["properties"]["content_hash"] == "full-body-address"
    assert extraction(snapshot, source, receipt["evidence_id"])["source_webpage_link"] == WEB_NOTE


def evidence_uses_opaque_wiki_identity_after_restart(sidecar):
    sidecar.start()
    wiki = "workspace/wiki/calibration-protocol"
    observed_products(sidecar, "wiki-body", [web_note(identifier=wiki, content_hash="owned-wiki-body")])
    reopen_graph(sidecar)
    result = declare_evidence_http(sidecar, source_webpage_link=wiki)
    snapshot = sidecar.snapshot()
    page = identified(snapshot, "WebPage", "identifier", wiki)
    assert page["properties"]["url"] == WEB_NOTE
    assert extraction(snapshot, page, result["evidence_id"])["source_webpage_link"] == WEB_NOTE


def evidence_rejects_mixed_sources_without_writing(sidecar):
    sidecar.start()
    source = upload(sidecar, "owned-session", "single-source.pdf", media_type="application/pdf")
    observed_products(sidecar, "page-found", [web_note(content_hash="owned-web-body")])
    before = sidecar.snapshot()
    mixed = declare_evidence_http(sidecar, 422, source_file_id=source["file_id"], source_webpage_link=WEB_NOTE)
    assert mixed["detail"]["code"] == "ambiguous_source"
    reopen_graph(sidecar)
    assert sidecar.snapshot() == before
    no_source = declare_evidence_http(sidecar, 422)
    assert no_source["detail"]["code"] == "no_source"
    assert sidecar.snapshot() == before
    ok = declare_evidence_http(sidecar, source_webpage_link=WEB_NOTE)
    latest = sidecar.snapshot()
    assert extraction(latest, identified(latest, "WebPage", "url", WEB_NOTE), ok["evidence_id"])["source_webpage_link"] == WEB_NOTE


def evidence_repeat_keeps_two_independent_declarations(sidecar):
    sidecar.start()
    link = "https://example.test/papers/calibration"
    observed_products(sidecar, "paper-discovery", [{"product_type": "paper", "link": link, "title": "Independent observations"}])
    first = declare_evidence_http(sidecar, source_paper_link=link + "/")
    reopen_graph(sidecar)
    second = declare_evidence_http(sidecar, source_paper_link=link)
    reopen_graph(sidecar)
    snapshot = sidecar.snapshot()
    paper = identified(snapshot, "Paper", "link", link)
    assert first["evidence_id"] != second["evidence_id"]
    for receipt in [first, second]:
        metadata = extraction(snapshot, paper, receipt["evidence_id"])
        assert metadata["source_paper_link"] == link and metadata["session_id"] == "owned-session"
    assert len([row for row in snapshot["nodes"] if "Evidence" in row["labels"]]) == 2


def evidence_concurrent_extracts_stay_independent(sidecar):
    sidecar.start()
    uploaded = upload(sidecar, "owned-session", "shared-measurements.pdf", media_type="application/pdf")
    started = Barrier(2)

    def declare(locator):
        started.wait(5)
        return declare_evidence_http(sidecar, source_file_id=uploaded["file_id"], locator=locator)

    locators = ["page 1, value 4", "page 6, value 8"]
    with ThreadPoolExecutor(max_workers=2) as executor:
        receipts = list(executor.map(declare, locators))
    assert len({receipt["evidence_id"] for receipt in receipts}) == 2
    reopen_graph(sidecar)
    snapshot = sidecar.snapshot()
    source = identified(snapshot, "SourceFile", "file_id", uploaded["file_id"])
    assert [extraction(snapshot, source, receipt["evidence_id"])["locator"] for receipt in receipts] == locators


def memory_log(sidecar, *, directory=None):
    return (directory or sidecar.directory / "operational-logs") / "memory-graph.log"


def memory_log_routes_only_to_override(sidecar):
    redirected = sidecar.directory / "owned redirected logs"
    sidecar.start({"SCIENCE_AGENT_LOG_DIR": f" {redirected} "})
    session = "calibration-source-α"
    assert sidecar.observe("redirected-subagent", session_id=session)["status"] == "healthy"
    graph = sidecar.call("/subgraph?" + urlencode({"session_id": session}))
    assert graph["nodes"]
    text = memory_log(sidecar, directory=redirected).read_text(encoding="utf-8")
    assert "[service]" in text and f"session={session}" in text
    assert "observe/subagent done: subagent=redirected-subagent" in text
    assert "subgraph out:" in text
    assert not memory_log(sidecar).exists()


def memory_log_sidecar_threshold_overrides_global(sidecar):
    sidecar.start({"SCIENCE_AGENT_LOG_LEVEL": "DEBUG", "SCIENCE_AGENT_MEMORY_GRAPH_LOG_LEVEL": "error"})
    assert sidecar.observe("quiet-success")["status"] == "healthy"
    assert sidecar.call("/health")["status"] == "healthy"
    lines = memory_log(sidecar).read_text(encoding="utf-8")
    assert " INFO " not in lines and " DEBUG " not in lines and "quiet-success" not in lines
    assert sidecar.snapshot()["nodes"]


def memory_log_sensitive_request_is_redacted(sidecar):
    sidecar.start({"SCIENCE_AGENT_LOG_LEVEL": "INFO"})
    value = "calibration password=owned-synthetic-pass Authorization: Bearer owned-synthetic-bearer"
    response = sidecar.call("/query/match", {"query": value, "session_id": "owned-query-trace"})
    assert response["total"] == 0
    lines = memory_log(sidecar).read_text(encoding="utf-8")
    assert "calibration password=[REDACTED]" in lines and "session=owned-query-trace" in lines
    assert "owned-synthetic-pass" not in lines and "owned-synthetic-bearer" not in lines
    assert "match out: 0 hit(s)" in lines


def memory_log_occupied_directory_has_stderr_fallback(sidecar):
    blocked = sidecar.directory / "operational-logs"
    blocked.write_text("owned blocking file", encoding="utf-8")
    sidecar.start({"SCIENCE_AGENT_LOG_LEVEL": "INFO"})
    assert sidecar.observe("stderr-only-owned")["status"] == "healthy"
    assert blocked.read_text(encoding="utf-8") == "owned blocking file"
    assert "[service]  observe/subagent done: subagent=stderr-only-owned" in (sidecar.directory / "service.log").read_text(encoding="utf-8")
    sidecar.stop()
    blocked.unlink()
    sidecar.start({"SCIENCE_AGENT_LOG_LEVEL": "INFO"})
    assert sidecar.observe("restored-log-output")["status"] == "healthy"
    assert "subagent=restored-log-output" in memory_log(sidecar).read_text(encoding="utf-8")
    assert {row["properties"]["task_id"] for row in sidecar.snapshot()["nodes"]} == {
        "subtask:subagent:stderr-only-owned", "subtask:subagent:restored-log-output"}


def memory_log_rollover_keeps_two_prior_records(sidecar):
    sidecar.start({"SCIENCE_AGENT_LOG_LEVEL": "INFO", "SCIENCE_AGENT_LOG_MAX_BYTES": "1", "SCIENCE_AGENT_LOG_BACKUP_COUNT": "2"})
    for label in ("earliest", "middle", "latest"):
        sidecar.call("/subgraph?session_id=" + label)
    active = memory_log(sidecar)
    records = [path.read_text(encoding="utf-8") for path in (active, active.with_suffix(".log.1"), active.with_suffix(".log.2"))]
    assert "subgraph out: session=latest returned 0 node(s) and 0 edge(s)" in records[0], records
    assert "local folded query id=folded_products" in records[1] and "reason=ok" in records[1], records
    assert "subgraph in: reading graph for session=latest" in records[2], records
    assert all("session=earliest" not in row and "session=middle" not in row for row in records), records
    assert not active.with_suffix(".log.3").exists()
    assert sidecar.snapshot() == {"nodes": [], "edges": []}


def memory_log_invalid_limits_use_defaults(sidecar):
    sidecar.start({"SCIENCE_AGENT_LOG_LEVEL": "INFO", "SCIENCE_AGENT_LOG_MAX_BYTES": "zero", "SCIENCE_AGENT_LOG_BACKUP_COUNT": "-4"})
    for label in ("invalid-rotation-first", "invalid-rotation-second"):
        assert sidecar.observe(label)["status"] == "healthy"
    path = memory_log(sidecar)
    text = path.read_text(encoding="utf-8")
    assert "subagent=invalid-rotation-first" in text and "subagent=invalid-rotation-second" in text
    assert sorted(entry.name for entry in path.parent.iterdir()) == ["memory-graph.log"]


def memory_log_process_restart_appends_without_overwriting(sidecar):
    sidecar.start({"SCIENCE_AGENT_LOG_LEVEL": "INFO"})
    sidecar.call("/subgraph?session_id=before-service-restart")
    path = memory_log(sidecar)
    initial = path.read_bytes()
    assert b"session=before-service-restart" in initial
    sidecar.stop()
    sidecar.start({"SCIENCE_AGENT_LOG_LEVEL": "INFO"})
    sidecar.call("/subgraph?session_id=after-service-restart")
    observed = path.read_bytes()
    assert observed.startswith(initial) and b"session=after-service-restart" in observed[len(initial):]


def web_attachment_canonicalizes_tracking_variants(sidecar):
    sidecar.start()
    observed_products(sidecar, "lookup", [web_note("HTTP://Example.Test/owned-note/?utm_source=owned#notes", title="Original note")])
    assert web_content(sidecar, "url:" + WEB_NOTE) == {"content_hash": None, "found": True, "reason": None}
    reopen_graph(sidecar)
    observed_products(sidecar, "fetch", [web_note(content_hash="hash-of-owned-data")])
    assert web_content(sidecar, "url:" + WEB_NOTE) == {"content_hash": "hash-of-owned-data", "found": True, "reason": None}
    pages = [row for row in sidecar.snapshot()["nodes"] if "WebPage" in row["labels"]]
    assert len(pages) == 1 and pages[0]["properties"]["url"] == WEB_NOTE
    assert pages[0]["properties"]["title"] == "Original note"


def web_attachment_promotes_url_lookup_to_wiki_identity(sidecar):
    sidecar.start()
    observed_products(sidecar, "url-first", [web_note(title="Preview with URL only")])
    assert web_content(sidecar, "owned/wiki/path")["content_hash"] is None
    observed_products(sidecar, "wiki-second", [web_note(identifier="owned/wiki/path", content_hash="wiki-content")])
    reopen_graph(sidecar)
    assert web_content(sidecar, "owned/wiki/path")["content_hash"] == "wiki-content"
    assert web_content(sidecar, "url:" + WEB_NOTE)["content_hash"] == "wiki-content"
    page = identified(sidecar.snapshot(), "WebPage", "identifier", "owned/wiki/path")
    assert page["properties"]["url"] == WEB_NOTE and page["properties"]["retrieval_count"] == 2


def web_attachment_preserves_a_body_when_snippet_is_replayed(sidecar):
    sidecar.start()
    observed_products(sidecar, "first-body", [web_note(content_hash="body-persisted", title="Complete text")])
    reopen_graph(sidecar)
    observed_products(sidecar, "later-search", [web_note(snippet="A snippet only")])
    assert web_content(sidecar, "url:" + WEB_NOTE)["content_hash"] == "body-persisted"
    page = identified(sidecar.snapshot(), "WebPage", "url", WEB_NOTE)
    assert page["properties"]["has_full_content"] is True
    assert page["properties"]["snippet"] == "A snippet only"


def web_attachment_replaces_body_without_creating_a_second_page(sidecar):
    sidecar.start()
    observed_products(sidecar, "body-v1", [web_note(content_hash="body-v1", identifier="owned-page")])
    original = identified(sidecar.snapshot(), "WebPage", "identifier", "owned-page")
    observed_products(sidecar, "body-v2", [web_note(content_hash="body-v2", identifier="owned-page")])
    reopen_graph(sidecar)
    updated = identified(sidecar.snapshot(), "WebPage", "identifier", "owned-page")
    assert updated["id"] == original["id"]
    assert updated["properties"]["created_at"] == original["properties"]["created_at"]
    assert web_content(sidecar, "owned-page")["content_hash"] == "body-v2"
    assert updated["properties"]["retrieval_count"] == 2


def web_attachment_cleanup_keeps_another_sessions_same_url(sidecar):
    sidecar.start()
    observed_products(sidecar, "primary-page", [web_note(content_hash="primary-content")])
    observed_products(sidecar, "secondary-page", [web_note(content_hash="secondary-content")], session_id="second")
    assert web_content(sidecar, "url:" + WEB_NOTE)["content_hash"] == "primary-content"
    assert web_content(sidecar, "url:" + WEB_NOTE, "second")["content_hash"] == "secondary-content"
    sidecar.call("/cleanup/session", {"session_id": "owned-session"})
    reopen_graph(sidecar)
    assert web_content(sidecar, "url:" + WEB_NOTE) == {"content_hash": None, "found": False, "reason": None}
    assert web_content(sidecar, "url:" + WEB_NOTE, "second") == {
        "content_hash": "secondary-content", "found": True, "reason": None,
    }


def web_attachment_distinguishes_provider_outage_and_missing_content(sidecar):
    sidecar.start()
    observed_products(sidecar, "owned-found-page", [web_note(content_hash="dated-reading")])
    assert web_content(sidecar, "missing-page") == {"content_hash": None, "found": False, "reason": None}
    with socket.socket() as reserved:
        reserved.bind(("127.0.0.1", 0))
        endpoint = f"http://127.0.0.1:{reserved.getsockname()[1]}"
        sidecar.call("/internal/neo4j-password", {"password": "owned-unsupported", "http_uri": endpoint, "user": "neo4j"})
        assert sidecar.call("/internal/backend", {"backend": "neo4j"})["status"] == "degraded"
    degraded = web_content(sidecar, "url:" + WEB_NOTE)
    assert degraded == {"content_hash": None, "found": None, "reason": "memory_graph_unreachable"}
    reopen_graph(sidecar)
    assert web_content(sidecar, "url:" + WEB_NOTE) == {"content_hash": "dated-reading", "found": True, "reason": None}


def web_attachment_discards_keyless_products_but_keeps_valid_owned_output(sidecar):
    sidecar.start()
    result = observed_products(sidecar, "mixed-products", [
        {"product_type": "web_page", "title": "No owned URL"},
        {"product_type": "db_record", "identifier": "unnamed-source"},
        web_note(title="Published observation", content_hash="valid-body"),
    ])
    assert result["status"] == "healthy"
    reopen_graph(sidecar)
    snapshot = sidecar.snapshot()
    assert not any(row["properties"].get("title") == "No owned URL" for row in snapshot["nodes"])
    assert not any("DbRecord" in row["labels"] for row in snapshot["nodes"])
    assert identified(snapshot, "ToolCall", "task_id", "mixed-products")["properties"]["result_count"] == 3
    assert web_content(sidecar, "url:" + WEB_NOTE)["content_hash"] == "valid-body"


def web_attachment_subagent_binds_the_body_to_its_actual_child_call(sidecar):
    sidecar.start()
    sidecar.observe("reader", subagent_type="review")
    observed_products(sidecar, "subtask:mcp:lookup-note", [web_note(identifier="child-note", content_hash="child-body")],
                      parent_subagent_id="reader")
    reopen_graph(sidecar)
    snapshot = sidecar.snapshot()
    page = identified(snapshot, "WebPage", "identifier", "child-note")
    scope = identified(snapshot, "Task", "task_id", "subtask:subagent:reader")
    child = identified(snapshot, "ToolCall", "task_id", "subtask:subagent:reader:exec:lookup-note")
    assert {(edge["source"], edge["target"], edge["type"]) for edge in snapshot["edges"]} >= {
        (scope["id"], child["id"], "contains"), (child["id"], page["id"], "produces"),
    }
    assert web_content(sidecar, "child-note")["content_hash"] == "child-body"


def subagent_finish_preserves_original_scope_identity(sidecar):
    sidecar.start()
    scope_id = "subtask:subagent:owned-researcher"
    sidecar.observe("owned-researcher", objective="Original objective", subagent_type="review")
    original = identified(sidecar.snapshot(), "Task", "task_id", scope_id)
    reopen_graph(sidecar)
    sidecar.observe("owned-researcher", "completed", objective="Later completion wording",
                    created_at="2026-11-02T00:00:00Z", finished_at="2026-11-02T00:00:02Z",
                    subagent_type="specialist", summary="Finished the owned review")
    reopen_graph(sidecar)
    settled = identified(sidecar.snapshot(), "Task", "task_id", scope_id)
    assert settled["id"] == original["id"]
    assert settled["properties"]["objective"] == "Original objective"
    assert settled["properties"]["subagent_type"] == "review"
    assert settled["properties"]["seq"] == original["properties"]["seq"]
    assert settled["properties"]["created_at"] == original["properties"]["created_at"]
    assert settled["properties"]["summary"] == "Finished the owned review"
    assert settled["properties"]["status"] == "completed"


def subagent_running_replay_keeps_its_order_in_the_durable_session(sidecar):
    sidecar.start()
    sidecar.observe("first-owned", objective="First durable objective")
    sidecar.observe("next-owned", objective="Next durable objective")
    original = sidecar.snapshot()
    reopen_graph(sidecar)
    sidecar.observe("first-owned", objective="A changed replay", created_at="2026-11-02T00:00:00Z")
    actual = sidecar.snapshot()
    first_before = identified(original, "Task", "task_id", "subtask:subagent:first-owned")
    first_after = identified(actual, "Task", "task_id", "subtask:subagent:first-owned")
    later = identified(actual, "Task", "task_id", "subtask:subagent:next-owned")
    assert len(actual["nodes"]) == len(original["nodes"]) == 2
    assert first_after["properties"]["objective"] == "First durable objective"
    assert first_after["properties"]["seq"] == first_before["properties"]["seq"] < later["properties"]["seq"]
    assert first_after["properties"]["created_at"] == first_before["properties"]["created_at"]


def package_payload(nodes, edges=(), scopes=("owned-session",)):
    return {"session_ids": list(scopes), "nodes": nodes, "edges": list(edges)}


def archive_duplicate_wire_keys(sidecar):
    sidecar.start()
    first = graph_node("Task", "task_id", "owned-first", archive_id="same-key")
    second = graph_node("Task", "task_id", "owned-second", archive_id="same-key")
    incoming = package_payload([first, second])
    failure = sidecar.call(PACKAGE + "import", incoming, expected=400)
    assert failure["detail"] == "Invalid graph node or session scope"
    assert sidecar.snapshot() == {"nodes": [], "edges": []}
    second["id"] = "different-key"
    assert sidecar.call(PACKAGE + "import", incoming) == {"ok": True}
    assert {row["properties"]["task_id"] for row in sidecar.snapshot()["nodes"]} == {"owned-first", "owned-second"}


def archive_duplicate_product_identity(sidecar):
    sidecar.start()
    first = graph_node("Task", "task_id", "equal-identity", archive_id="first-key")
    second = graph_node("Task", "task_id", "equal-identity", archive_id="second-key")
    incoming = package_payload([first, second])
    assert sidecar.call(PACKAGE + "validate", incoming, expected=400)["detail"] == "Duplicate graph node identity"
    assert sidecar.call(PACKAGE + "import", incoming, expected=400)["detail"] == "Duplicate graph node identity"
    sidecar.stop(); sidecar.start()
    assert sidecar.snapshot() == {"nodes": [], "edges": []}


def archive_invalid_property_shape(sidecar):
    sidecar.start()
    valid = graph_node("Task", "task_id", "valid-neighbor", values=["precision μ", 3, False])
    broken = graph_node("Task", "task_id", "bad-shape", values=["ok", {"nested": 1}])
    incoming = package_payload([valid, broken])
    assert sidecar.call(PACKAGE + "import", incoming, expected=400)["detail"] == "Invalid graph properties"
    assert sidecar.snapshot() == {"nodes": [], "edges": []}
    broken["properties"]["values"] = ["corrected μ", 1.25, True]
    assert sidecar.call(PACKAGE + "import", incoming) == {"ok": True}
    sidecar.stop(); sidecar.start()
    values = {row["properties"]["task_id"]: row["properties"]["values"] for row in sidecar.snapshot()["nodes"]}
    assert values == {"valid-neighbor": ["precision μ", 3, False], "bad-shape": ["corrected μ", 1.25, True]}


def archive_invalid_relationship_properties(sidecar):
    sidecar.start()
    nodes = [graph_node("Task", "task_id", name) for name in ["earlier", "later"]]
    link = graph_edge("earlier", "later", "next", _package_node="foreign-marker")
    incoming = package_payload(nodes, [link])
    assert sidecar.call(PACKAGE + "validate", incoming, expected=400)["detail"] == "Invalid graph properties"
    assert sidecar.call(PACKAGE + "import", incoming, expected=400)["detail"] == "Invalid graph properties"
    assert sidecar.snapshot() == {"nodes": [], "edges": []}
    link["properties"] = {"verification": "later measurement"}
    assert sidecar.call(PACKAGE + "import", incoming) == {"ok": True}
    assert sidecar.snapshot()["edges"][0]["properties"] == {"verification": "later measurement"}


def archive_dangling_relationship(sidecar):
    sidecar.start()
    sidecar.observe("live", session_id="unrelated-scope")
    previous = sidecar.snapshot("unrelated-scope")
    nodes = [graph_node("Task", "task_id", "source", archive_id="first-key")]
    link = graph_edge("first-key", "subtask:subagent:live", "next")
    assert sidecar.call(PACKAGE + "import", package_payload(nodes, [link]), expected=400)["detail"] == "Invalid graph edge"
    assert sidecar.snapshot() == {"nodes": [], "edges": []}
    assert sidecar.snapshot("unrelated-scope") == previous


def archive_edge_vocabulary(sidecar):
    sidecar.start()
    nodes = [graph_node("Task", "task_id", name) for name in ["root", "leaf"]]
    edge = graph_edge("root", "leaf", "NEXT")
    assert sidecar.call(PACKAGE + "validate", package_payload(nodes, [edge]), expected=400)["detail"] == "Invalid graph edge"
    assert sidecar.snapshot() == {"nodes": [], "edges": []}
    edge["type"] = "next"
    assert sidecar.call(PACKAGE + "import", package_payload(nodes, [edge])) == {"ok": True}
    assert [rel["type"] for rel in sidecar.snapshot()["edges"]] == ["next"]


def archive_multi_scope_occupancy(sidecar):
    sidecar.start()
    sidecar.observe("existing", session_id="occupied")
    before = sidecar.snapshot("occupied")
    nodes = [graph_node("Task", "task_id", "allowed-if-unoccupied"),
             graph_node("Task", "task_id", "refused", scope="occupied")]
    incoming = package_payload(nodes, scopes=("owned-session", "occupied"))
    assert sidecar.call(PACKAGE + "import", incoming, expected=400)["detail"] == "Target memory graph must be empty"
    assert sidecar.snapshot() == {"nodes": [], "edges": []}
    assert sidecar.snapshot("occupied") == before
    assert sidecar.call(PACKAGE + "import", package_payload(nodes[:1])) == {"ok": True}
    assert len(sidecar.snapshot()["nodes"]) == 1


def archive_single_scope_export_excludes_cross_scope_edge(sidecar):
    sidecar.start()
    left = graph_node("Task", "task_id", "left")
    right = graph_node("Task", "task_id", "right", scope="linked-scope")
    edges = [graph_edge("left", "right", "next", summary="shared measurement")]
    import_fixture(sidecar, ["owned-session", "linked-scope"], [left, right], edges)
    sidecar.stop(); sidecar.start()
    assert sidecar.snapshot()["edges"] == []
    assert sidecar.snapshot("linked-scope")["edges"] == []
    both = sidecar.snapshot("owned-session", "linked-scope")
    assert len(both["nodes"]) == 2
    edge, = both["edges"]
    ids = {node["properties"]["task_id"]: node["id"] for node in both["nodes"]}
    assert edge == {"source": ids["left"], "target": ids["right"], "type": "next", "properties": {"summary": "shared measurement"}}


def archive_repeated_scope_arguments(sidecar):
    sidecar.start()
    nodes = [graph_node("Task", "task_id", name) for name in ["first", "last"]]
    import_fixture(sidecar, ["owned-session", "owned-session"], nodes, [graph_edge("first", "last", "next")])
    initial = sidecar.snapshot()
    assert len(initial["nodes"]) == 2 and len(initial["edges"]) == 1
    sidecar.stop(); sidecar.start()
    assert sidecar.snapshot("owned-session", "absent-scope", "owned-session") == initial


def archive_validation_checks_backend_reachability(sidecar):
    sidecar.start()
    incoming = package_payload([graph_node("Task", "task_id", "after-recovery")])
    with socket.socket() as unavailable:
        unavailable.bind(("127.0.0.1", 0))
        address = f"http://127.0.0.1:{unavailable.getsockname()[1]}"
        sidecar.call("/internal/neo4j-password", {"password": "owned-unused", "http_uri": address, "user": "neo4j"})
        assert sidecar.call("/internal/backend", {"backend": "neo4j"})["status"] == "degraded"
        assert sidecar.call(PACKAGE + "validate", incoming, expected=503)["detail"] == "Memory graph is unavailable"
        invalid = package_payload([graph_node("Task", "task_id", "invalid", scope="foreign")])
        assert sidecar.call(PACKAGE + "validate", invalid, expected=400)["detail"] == "Invalid graph node or session scope"
        sidecar.call("/internal/backend", {"backend": "local"})
    assert sidecar.call(PACKAGE + "validate", incoming) == {"ok": True}
    assert sidecar.snapshot() == {"nodes": [], "edges": []}
    assert sidecar.call(PACKAGE + "import", incoming) == {"ok": True}
    assert sidecar.snapshot()["nodes"][0]["properties"]["task_id"] == "after-recovery"


CASES = {
    "R2-BPY-014": torn_tail, "R2-BPY-015": unavailable_backend, "R2-BPY-016": query_budget, "R2-DPY-003": terminal_first,
    "ST-MG-SEARCH-CURSOR": search_cursor_restart,
    "ST-MG-SEARCH-WINDOW": search_window,
    "ST-MG-SEARCH-ELECTION": search_election_restart,
    "ST-MG-SEARCH-PROJECTION": search_unprojected_candidates,
    "ST-MG-ARCHIVE-DB-IDENTITY": archive_shared_identity,
    "ST-MG-ARCHIVE-VALIDATE-THEN-WRITE": archive_validation_reserves_nothing,
    "ST-MG-ARCHIVE-SCOPE": archive_rejects_outside_scope,
    "ST-MG-ARCHIVE-PROPERTY": archive_rejects_reserved_property,
    "ST-MG-ARCHIVE-DISCARD": archive_discard_detaches_cross_scope_edge,
    "ST-MG-ARCHIVE-CONCURRENCY": archive_concurrent_import,
    "ST-MG-PACKAGE-DUPLICATE-KEY": archive_duplicate_wire_keys,
    "ST-MG-PACKAGE-DUPLICATE-IDENTITY": archive_duplicate_product_identity,
    "ST-MG-PACKAGE-PROPERTY-SHAPE": archive_invalid_property_shape,
    "ST-MG-PACKAGE-EDGE-PROPERTY": archive_invalid_relationship_properties,
    "ST-MG-PACKAGE-DANGLING-EDGE": archive_dangling_relationship,
    "ST-MG-PACKAGE-EDGE-VOCABULARY": archive_edge_vocabulary,
    "ST-MG-PACKAGE-MIXED-OCCUPANCY": archive_multi_scope_occupancy,
    "ST-MG-PACKAGE-EXPORT-BOUNDARY": archive_single_scope_export_excludes_cross_scope_edge,
    "ST-MG-PACKAGE-REPEATED-SCOPES": archive_repeated_scope_arguments,
    "ST-MG-PACKAGE-VALIDATE-AVAILABILITY": archive_validation_checks_backend_reachability,
    "ST-MG-EVIDENCE-DELETE": scoped_evidence_delete,
    "ST-MG-EVIDENCE-WRITE-PDF": evidence_pdf_after_restart,
    "ST-MG-EVIDENCE-WRITE-TYPE": evidence_pdf_uses_recorded_media_type,
    "ST-MG-EVIDENCE-WRITE-LATE-UPLOAD": evidence_missing_upload_can_be_retried,
    "ST-MG-EVIDENCE-WRITE-SCOPE": evidence_scopes_web_page_body,
    "ST-MG-EVIDENCE-WRITE-WEB-REPAIR": evidence_observed_body_repairs_snippet_refusal,
    "ST-MG-EVIDENCE-WRITE-WIKI": evidence_uses_opaque_wiki_identity_after_restart,
    "ST-MG-EVIDENCE-WRITE-MIXED": evidence_rejects_mixed_sources_without_writing,
    "ST-MG-EVIDENCE-WRITE-REPEAT": evidence_repeat_keeps_two_independent_declarations,
    "ST-MG-EVIDENCE-WRITE-CONCURRENT": evidence_concurrent_extracts_stay_independent,
    "ST-MG-LOG-DESTINATION": memory_log_routes_only_to_override,
    "ST-MG-LOG-THRESHOLD": memory_log_sidecar_threshold_overrides_global,
    "ST-MG-LOG-REDACTION": memory_log_sensitive_request_is_redacted,
    "ST-MG-LOG-FALLBACK": memory_log_occupied_directory_has_stderr_fallback,
    "ST-MG-LOG-ROLLOVER": memory_log_rollover_keeps_two_prior_records,
    "ST-MG-LOG-LIMITS": memory_log_invalid_limits_use_defaults,
    "ST-MG-LOG-RESTART": memory_log_process_restart_appends_without_overwriting,
    "ST-MG-MATCH-MODES": local_match_modes,
    "ST-MG-ARTIFACT-PROVENANCE": versioned_provenance,
    "ST-MG-UPLOAD-BEFORE-GOAL": upload_before_goal_restart,
    "ST-MG-UPLOAD-AFTER-GOAL": upload_after_goal_restart,
    "ST-MG-UPLOAD-OVERWRITE": upload_overwrite_retains_type,
    "ST-MG-GOAL-REPLAY": goal_replay_after_reopen,
    "ST-MG-CLEANUP-PROJECT-REOPEN": cleanup_project_after_partial_session_cleanup,
    "ST-MG-CHAIN-DELETE": chain_existence_reflects_a_deleted_dependency,
    "ST-MG-QUERY-SCOPE-SPINE": scope_expands_persisted_execution_spine,
    "ST-MG-QUERY-SCOPE-EMPTY": scope_expansion_preserves_empty_scope,
    "ST-MG-QUERY-SCOPE-REGULAR-TASK": scope_expansion_rejects_regular_task,
    "ST-MG-QUERY-SCOPE-FOREIGN": scope_expansion_filters_foreign_children,
    "ST-MG-QUERY-GROUP-ARTIFACT-REVISIONS": group_expands_two_revisions_of_one_artifact,
    "ST-MG-QUERY-GROUP-SHARED-PRODUCT": group_keeps_two_child_attributions_for_one_product,
    "ST-MG-QUERY-GROUP-CLEANUP": group_disappears_after_persisted_session_cleanup,
    "ST-MG-QUERY-NODE-CAP": node_filter_caps_to_most_recent_hits,
    "ST-MG-QUERY-NODE-MIXED-ORDER": node_filter_merges_labels_in_timestamp_order,
    "ST-MG-QUERY-EDGE-SCOPE": edge_filter_requires_both_endpoints_in_scope,
    "ST-MG-QUERY-EDGE-REVISIONS": edge_filter_preserves_versioned_endpoints_and_properties,
    "ST-MG-TRACE-TERMINAL-START": trace_starts_at_terminal_after_reopen,
    "ST-MG-TRACE-FIRST-HOP-TARGET": trace_finds_alternate_terminal_on_first_hop,
    "ST-MG-TRACE-RETRY-WITH-BUDGET": trace_budget_reports_truncation_until_caller_extends_it,
    "ST-MG-TRACE-ONLY-UPSTREAM": trace_ignores_downstream_report_of_evidence,
    "ST-MG-TRACE-FOREIGN-STEP": trace_breaks_at_foreign_tool_even_with_linked_artifact,
    "ST-MG-TRACE-SHARED-PAPER": trace_can_resolve_a_shared_paper_from_another_session,
    "ST-MG-TRACE-FOREIGN-START": trace_foreign_private_start_is_unavailable_in_target_session,
    "ST-MG-TRACE-BROKEN-PREFIX": trace_reports_broken_after_using_a_durable_prefix,
    "ST-MG-BUTTON-CODE-OUTPUTS": code_output_chain_keeps_all_its_versions_and_excludes_sibling_code,
    "ST-MG-BUTTON-CODE-PRODUCER": code_producing_task_chain_is_available_without_a_research_goal,
    "ST-MG-CITATION-BATCH-RETRY": claim_stores_only_validated_batch_after_stale_reference_is_corrected,
    "ST-MG-CITATION-FILE-ALIASES": claim_source_aliases_share_one_edge_but_preserve_both_labels,
    "ST-MG-CITATION-LATEST-ARTIFACT": claim_versionless_artifact_alias_uses_latest_persisted_revision,
    "ST-MG-REPORT-DEFERRED-REVISION": stated_in_is_linked_after_the_target_revision_is_observed,
    "ST-MG-REPORT-CLAIM-VALIDATION": stated_in_refuses_missing_claim_before_mutating_existing_claim,
    "ST-MG-REPORT-REPLAY": stated_in_replay_after_restart_retains_one_edge_per_claim,
    "ST-MG-WEB-URL-NORMALIZATION": web_attachment_canonicalizes_tracking_variants,
    "ST-MG-WEB-WIKI-IDENTITY": web_attachment_promotes_url_lookup_to_wiki_identity,
    "ST-MG-WEB-SNIPPET-REPLAY": web_attachment_preserves_a_body_when_snippet_is_replayed,
    "ST-MG-WEB-BODY-REPLACEMENT": web_attachment_replaces_body_without_creating_a_second_page,
    "ST-MG-WEB-CLEANUP-SCOPE": web_attachment_cleanup_keeps_another_sessions_same_url,
    "ST-MG-WEB-OUTAGE": web_attachment_distinguishes_provider_outage_and_missing_content,
    "ST-MG-WEB-KEYLESS-PRODUCTS": web_attachment_discards_keyless_products_but_keeps_valid_owned_output,
    "ST-MG-WEB-SUBAGENT-PRODUCER": web_attachment_subagent_binds_the_body_to_its_actual_child_call,
    "ST-MG-SUBAGENT-FINISH-IDENTITY": subagent_finish_preserves_original_scope_identity,
    "ST-MG-SUBAGENT-RUNNING-REPLAY": subagent_running_replay_keeps_its_order_in_the_durable_session,
}


def main():
    parser = argparse.ArgumentParser(description=__doc__); parser.add_argument("--case", choices=CASES, required=True)
    args = parser.parse_args(); error = None; status = "FAIL"
    with tempfile.TemporaryDirectory(prefix="memory-durability-") as directory:
        sidecar = Sidecar(Path(directory))
        try:
            CASES[args.case](sidecar); status = "PASS"
        except Exception:
            error = traceback.format_exc()
        finally:
            sidecar.stop(); sidecar.log.close()
            logs = (Path(directory) / "service.log").read_text()[-8000:]
    print(json.dumps({"id": args.case, "status": status, "steps": STEPS, "error": error, "service_log": logs}))
    return 0 if status == "PASS" else 1


if __name__ == "__main__": raise SystemExit(main())
