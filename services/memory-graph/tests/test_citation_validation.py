# Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
# Licensed under the Apache License, Version 2.0 (the "License");
"""Publication preflight tests; no graph service or network is started."""
from contextlib import contextmanager

import pytest
from fastapi import HTTPException
from sciencediscovery_memory_graph import server


class Driver:
    def __init__(self, counts=None, reachable=True):
        self.counts = iter(counts or [])
        self.reachable = reachable
        self.queries = []

    def is_reachable(self):
        return self.reachable

    @contextmanager
    def session(self):
        yield self

    def run(self, query, **parameters):
        self.queries.append((query, parameters))
        return self

    def single(self):
        return {"c": next(self.counts)}


def reference(kind="evidence", **overrides):
    return {"kind": kind, "id": "source-1", "label": "evidence1", "session_id": "session-1", **overrides}


def request(references):
    return server.ValidateCitationsRequest(references=references, allowed_session_ids=["session-1"])


@pytest.mark.science_tags(category="ut", os="linux", arch=("amd64", "arm64"))
def test_publication_requires_live_source_claim_relationship(monkeypatch):
    driver = Driver([1, 0])
    monkeypatch.setattr(server, "handle", lambda: driver)
    response = server.validate_citations(request([reference(), reference(id="deleted", label="evidence2")]))
    assert response == {"valid": False, "missing_aliases": ["evidence2"]}
    assert all("-[:supports]->(c:Claim)" in query and "c.session_id IN $scopes" in query for query, _ in driver.queries)


@pytest.mark.science_tags(category="ut", os="linux", arch=("amd64", "arm64"))
def test_foreign_session_and_unpinned_artifact_never_reach_query(monkeypatch):
    driver = Driver()
    monkeypatch.setattr(server, "handle", lambda: driver)
    response = server.validate_citations(request([reference(session_id="foreign"), reference(kind="artifact", label="artifact1")]))
    assert response["missing_aliases"] == ["evidence1", "artifact1"]
    assert driver.queries == []


@pytest.mark.science_tags(category="ut", os="linux", arch=("amd64", "arm64"))
def test_artifact_validation_pins_version_and_unavailable_graph_fails_closed(monkeypatch):
    driver = Driver([1])
    monkeypatch.setattr(server, "handle", lambda: driver)
    assert server.validate_citations(request([reference(kind="artifact", version=2)]))["valid"]
    query, parameters = driver.queries[0]
    assert "n.version = $version" in query
    assert parameters["version"] == 2
    monkeypatch.setattr(server, "handle", lambda: Driver(reachable=False))
    with pytest.raises(HTTPException) as failure:
        server.validate_citations(request([reference()]))
    assert failure.value.status_code == 503


@pytest.mark.science_tags(category="ut", os="linux", arch=("amd64", "arm64"))
def test_real_local_graph_checks_live_support_edges_and_versions(tmp_path, monkeypatch):
    from sciencediscovery_memory_graph.local_backend import LocalHandle
    driver = LocalHandle(tmp_path / "graph")
    monkeypatch.setattr(server, "handle", lambda: driver)
    with driver.session() as session:
        session.run("CREATE (e:Evidence {evidence_id: 'source-1', session_id: 'session-1'}) "
                    "CREATE (c:Claim {claim_id: 'claim-1', session_id: 'session-1'}) "
                    "CREATE (e)-[:supports]->(c)")
    assert server.validate_citations(request([reference()]))["valid"]
    with driver.session() as session:
        session.run("MATCH (:Evidence)-[r:supports]->(:Claim) DELETE r")
    assert not server.validate_citations(request([reference()]))["valid"]
