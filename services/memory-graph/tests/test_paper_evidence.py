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

"""Paper evidence chain: a mirrored literature lookup must be citable (#2406).

``mcp__arxiv__get_paper`` (and the bioRxiv/medRxiv ``lookup_doi`` lookups)
mirror their record as a Paper node under the canonical ``arxiv.org/abs``
link. ``declare_evidence(source_paper_link=...)`` must find that Paper for
any spelling of the same paper (versioned URL, unversioned URL, bare id).
When no Paper exists but a WebPage for the same paper was fetched (for
example ``arxiv.org/html/<id>``), the 422 must say the WebPage cannot be an
Evidence source and point at the literature tool. Without any match the
instruction still names the way forward.
"""

from __future__ import annotations

from typing import Any

import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))
from fastapi.testclient import TestClient


HEADERS = {"authorization": "Bearer test-token"}

_BASE = {
    "content": "The method reaches 42% accuracy on the benchmark.",
    "locator": "abstract",
    "evidence_type": "QUOTE",
    "confidence": "HIGH",
    "strength": "MODERATE",
}


def _cypher(query: str, **params: Any) -> list[dict[str, Any]]:
    from sciencediscovery_memory_graph.backend import handle
    with handle().session() as s:
        result = s.run(query, **params)
        return [dict(r.items()) for r in result]


def _mirror_get_paper(
    client: TestClient,
    *,
    session_id: str,
    link: str,
    identifier: str,
) -> dict[str, Any]:
    return client.post(
        "/observe/tool-call",
        json={
            "task_id": f"subtask:mcp:get-paper-{identifier}",
            "session_id": session_id,
            "turn_id": "turn-get-paper",
            "tool_name": "mcp__arxiv__get_paper",
            "tool_type": "search",
            "source": "arxiv",
            "status": "completed",
            "result_count": 1,
            "products": [
                {
                    "product_type": "paper",
                    "link": link,
                    "title": "A citable preprint",
                    "identifier": identifier,
                    "identifier_type": "arXiv",
                    "year": "2025",
                    "authors": ["A. Author"],
                    "abstract": "An abstract.",
                    "source": "arxiv",
                },
            ],
        },
        headers=HEADERS,
    )


def test_normalize_link_collapses_arxiv_identifier_spellings() -> None:
    from sciencediscovery_memory_graph.persistence import _normalize_link

    canonical = "https://arxiv.org/abs/2511.16108"
    for spelling in (
        "https://arxiv.org/abs/2511.16108",
        "https://arxiv.org/abs/2511.16108v1",
        "http://arxiv.org/abs/2511.16108/",
        "2511.16108",
        "2511.16108v1",
        "arXiv:2511.16108",
        "arxiv:2511.16108v2",
    ):
        assert _normalize_link(spelling) == canonical, spelling
    # Old-style identifiers keep their archive/category prefix and drop vN too.
    old_canonical = "https://arxiv.org/abs/math.na/0601234"
    for spelling in (
        "math.NA/0601234",
        "math.NA/0601234v7",
        "https://arxiv.org/abs/math.NA/0601234v7",
    ):
        assert _normalize_link(spelling) == old_canonical, spelling
    # A non-arXiv host that merely shares the path shape is untouched.
    assert _normalize_link("https://example.com/abs/2511.16108") == \
        "https://example.com/abs/2511.16108"
    # Fetched html/pdf pages are WebPage URLs, not the Paper link: they keep
    # their own identity instead of collapsing onto the abs URL.
    assert _normalize_link("https://arxiv.org/html/2511.16108") == \
        "https://arxiv.org/html/2511.16108"
    assert _normalize_link("https://arxiv.org/pdf/2511.16108v1") == \
        "https://arxiv.org/pdf/2511.16108v1"


def test_get_paper_mirror_lands_a_paper_that_evidence_can_cite(
    local_client: TestClient,
) -> None:
    sid = "sess-paper-d4-ok"
    mirrored = _mirror_get_paper(
        local_client,
        session_id=sid,
        link="https://arxiv.org/abs/2511.16108v1",
        identifier="2511.16108v1",
    )
    assert mirrored.status_code == 200, mirrored.text
    rows = _cypher(
        "MATCH (p:Paper {session_id: $sid}) RETURN p.link AS link",
        sid=sid,
    )
    assert [r["link"] for r in rows] == ["https://arxiv.org/abs/2511.16108"]

    # The versioned abs link from the issue's DoD resolves to the Paper.
    versioned = local_client.post(
        "/persist/evidence",
        json={**_BASE, "session_id": sid,
              "source_paper_link": "https://arxiv.org/abs/2511.16108v1"},
        headers=HEADERS,
    )
    assert versioned.status_code == 200, versioned.text
    assert versioned.json()["status"] == "ok"
    assert versioned.json()["evidence_id"]

    # Unversioned and bare-id spellings extract from the same Paper node.
    for spelling in ("https://arxiv.org/abs/2511.16108", "2511.16108"):
        r = local_client.post(
            "/persist/evidence",
            json={**_BASE, "session_id": sid, "source_paper_link": spelling},
            headers=HEADERS,
        )
        assert r.status_code == 200, (spelling, r.text)
        assert r.json()["status"] == "ok"
    extracts = _cypher(
        "MATCH (p:Paper {session_id: $sid})-[:extracts]->(e:Evidence) "
        "RETURN count(e) AS c",
        sid=sid,
    )
    assert extracts[0]["c"] == 3


def test_evidence_paper_not_found_names_the_webpage_for_the_same_paper(
    local_client: TestClient,
) -> None:
    sid = "sess-paper-d4-webpage"
    seeded = local_client.post(
        "/observe/tool-call",
        json={
            "task_id": "subtask:web:paper-html",
            "session_id": sid,
            "turn_id": "turn-paper-html",
            "tool_name": "web_fetch",
            "tool_type": "search",
            "source": "web_fetch",
            "status": "completed",
            "result_count": 1,
            "products": [
                {"product_type": "web_page",
                 "url": "https://arxiv.org/html/2511.16108",
                 "title": "A citable preprint", "snippet": "snippet"},
            ],
        },
        headers=HEADERS,
    )
    assert seeded.status_code == 200, seeded.text

    r = local_client.post(
        "/persist/evidence",
        json={**_BASE, "session_id": sid,
              "source_paper_link": "https://arxiv.org/abs/2511.16108v1"},
        headers=HEADERS,
    )
    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert detail["code"] == "source_paper_not_found"
    message = detail["message"]
    assert "found WebPage" in message
    assert "https://arxiv.org/html/2511.16108" in message
    assert "cannot be an Evidence source" in message
    instruction = detail["instruction"]
    assert "mcp__arxiv__get_paper" in instruction
    assert "source_webpage_link" in instruction
    # The failed call must not leave an orphan Evidence behind.
    rows = _cypher(
        "MATCH (e:Evidence {session_id: $sid}) RETURN count(e) AS c", sid=sid)
    assert rows[0]["c"] == 0


def test_evidence_paper_not_found_matches_old_style_html_page_ignoring_case(
    local_client: TestClient,
) -> None:
    sid = "sess-paper-d4-oldstyle"
    seeded = local_client.post(
        "/observe/tool-call",
        json={
            "task_id": "subtask:web:oldstyle-html",
            "session_id": sid,
            "turn_id": "turn-oldstyle-html",
            "tool_name": "web_fetch",
            "tool_type": "search",
            "source": "web_fetch",
            "status": "completed",
            "result_count": 1,
            "products": [
                {"product_type": "web_page",
                 "url": "https://arxiv.org/pdf/math.NA/0601234v7",
                 "title": "An old-style preprint"},
            ],
        },
        headers=HEADERS,
    )
    assert seeded.status_code == 200, seeded.text

    r = local_client.post(
        "/persist/evidence",
        json={**_BASE, "session_id": sid,
              "source_paper_link": "https://arxiv.org/abs/math.NA/0601234v7"},
        headers=HEADERS,
    )
    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert detail["code"] == "source_paper_not_found"
    assert "found WebPage" in detail["message"]
    assert "https://arxiv.org/pdf/math.na/0601234v7" in detail["message"]


def test_evidence_paper_not_found_ignores_another_sessions_webpage(
    local_client: TestClient,
) -> None:
    seeded = local_client.post(
        "/observe/tool-call",
        json={
            "task_id": "subtask:web:paper-html-other",
            "session_id": "sess-paper-d4-other",
            "turn_id": "turn-paper-html-other",
            "tool_name": "web_fetch",
            "tool_type": "search",
            "source": "web_fetch",
            "status": "completed",
            "result_count": 1,
            "products": [
                {"product_type": "web_page",
                 "url": "https://arxiv.org/html/2508.06471",
                 "title": "Another session's page"},
            ],
        },
        headers=HEADERS,
    )
    assert seeded.status_code == 200, seeded.text

    r = local_client.post(
        "/persist/evidence",
        json={**_BASE, "session_id": "sess-paper-d4-mine",
              "source_paper_link": "https://arxiv.org/abs/2508.06471v1"},
        headers=HEADERS,
    )
    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert detail["code"] == "source_paper_not_found"
    assert "found WebPage" not in detail["message"]


def test_evidence_paper_not_found_without_match_still_explains_the_route(
    local_client: TestClient,
) -> None:
    r = local_client.post(
        "/persist/evidence",
        json={**_BASE, "session_id": "sess-paper-d4-none",
              "source_paper_link": "https://arxiv.org/abs/2409.19256v2"},
        headers=HEADERS,
    )
    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert detail["code"] == "source_paper_not_found"
    assert "found WebPage" not in detail["message"]
    instruction = detail["instruction"]
    assert "query_graph" in instruction
    assert "mcp__arxiv__get_paper" in instruction


def test_evidence_paper_must_belong_to_the_calling_session(
    local_client: TestClient,
) -> None:
    """A Paper mirrored in Session A must not satisfy Session B's declare_evidence.

    The write only matches ``(p:Paper {session_id, link})``, so a probe that
    ignored ``session_id`` let a cross-session link pass validation while the
    CREATE matched no row — returning ``{"status": "ok", "evidence_id": ...}``
    for an Evidence that was never written (a phantom id). The probe has to be
    scoped to the caller's session so the 422 fires instead.
    """
    sid_a = "sess-paper-f2-a"
    sid_b = "sess-paper-f2-b"
    mirrored = _mirror_get_paper(
        local_client,
        session_id=sid_a,
        link="https://arxiv.org/abs/2506.00001v1",
        identifier="2506.00001v1",
    )
    assert mirrored.status_code == 200, mirrored.text

    r = local_client.post(
        "/persist/evidence",
        json={**_BASE, "session_id": sid_b,
              "source_paper_link": "https://arxiv.org/abs/2506.00001v1"},
        headers=HEADERS,
    )
    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert detail["code"] == "source_paper_not_found"
    rows = _cypher(
        "MATCH (e:Evidence {session_id: $sid}) RETURN count(e) AS c", sid=sid_b)
    assert rows[0]["c"] == 0
