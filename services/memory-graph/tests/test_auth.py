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

"""Loopback Bearer auth: unset means open, set means exact match, health stays public."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

pytestmark = pytest.mark.science_tags(category="ut", os="linux", arch=("amd64", "arm64"))

HEADERS = {"authorization": "Bearer test-token"}


def test_an_unset_token_leaves_protected_routes_open(
    local_client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Local development without a token is permissive; the loopback bind is the boundary."""
    monkeypatch.delenv("SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN")
    response = local_client.get("/subgraph", params={"session_id": "sess-open"})
    assert response.status_code == 200
    assert response.json()["nodes"] == []


def test_a_missing_or_wrong_token_is_refused(local_client: TestClient) -> None:
    assert local_client.get("/subgraph", params={"session_id": "sess-auth"}).status_code == 401
    wrong = local_client.get(
        "/subgraph", params={"session_id": "sess-auth"}, headers={"authorization": "Bearer nope"}
    )
    assert wrong.status_code == 401
    assert wrong.json()["detail"] == "invalid internal token"


def test_the_configured_token_is_accepted(local_client: TestClient) -> None:
    response = local_client.get(
        "/subgraph", params={"session_id": "sess-auth"}, headers=HEADERS
    )
    assert response.status_code == 200


def test_health_stays_public_while_a_token_is_configured(local_client: TestClient) -> None:
    """The API's readiness probe cannot carry the internal token."""
    assert local_client.get("/health").status_code == 200