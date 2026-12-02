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

"""A provider request that never answers must still say what failed (#1747)."""

from __future__ import annotations

import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))

import json
import unittest
from unittest.mock import patch

import httpx

from sciencediscovery_gateway import llm_wiki_mcp, public_biomed_mcp, uniprot_mcp
from sciencediscovery_gateway.http_errors import (
    TRANSPORT_FAILURE_MARKER,
    UnreachableProvider,
    describe_transport_failure,
)

# RFC 5737 TEST-NET-3: a host that is never a real provider.
BLACKHOLE = "https://203.0.113.1/"


def blackhole(request: httpx.Request) -> httpx.Response:
    """Answer the way httpx answers a connect that never completes.

    The empty string is the whole point: `str(exc)` is empty, so the SDK's
    `Error executing tool {name}: {exc}` used to reach the client with no tail.
    """
    raise httpx.ConnectTimeout("", request=request)


def transport_patch(module):
    client = httpx.AsyncClient
    return patch.object(
        module.httpx, "AsyncClient",
        side_effect=lambda **kwargs: client(transport=httpx.MockTransport(blackhole), **kwargs),
    )


class DescribeTransportFailureTests(unittest.TestCase):
    def test_names_class_host_and_budget_without_leaking_the_url(self) -> None:
        error = httpx.ConnectTimeout("", request=httpx.Request("GET", "https://example.org/x?token=secret"))
        described = describe_transport_failure(
            error, method="GET", url="https://api.example.org/records/42?api_key=secret", timeout=30,
        )
        text = str(described)
        self.assertIn("ConnectTimeout", text)
        self.assertIn("api.example.org", text)
        self.assertIn("30s", text)
        self.assertIn("GET", text)
        self.assertNotIn("/records/42", text)
        self.assertNotIn("api_key", text)
        self.assertNotIn("secret", text)

    def test_carries_the_same_facts_as_json(self) -> None:
        described = describe_transport_failure(
            httpx.ReadTimeout(""), method="post", url="https://api.example.org/v1", timeout=12.5,
        )
        marker = str(described).split(TRANSPORT_FAILURE_MARKER, 1)
        self.assertEqual(len(marker), 2)
        metadata = json.loads(marker[1])
        self.assertEqual(metadata["exception"], "ReadTimeout")
        self.assertEqual(metadata["method"], "POST")
        self.assertEqual(metadata["endpoint"], "https://api.example.org")
        self.assertEqual(metadata["host"], "api.example.org")
        self.assertEqual(metadata["timeoutS"], 12.5)
        self.assertEqual(metadata["phase"], "request")
        self.assertEqual(metadata["failureScope"], "unknown")

    def test_an_empty_exception_message_still_produces_a_diagnostic(self) -> None:
        # Both of these carry no text of their own; the wrapper must not either.
        for error in (httpx.ConnectTimeout(""), httpx.ReadTimeout(""), RuntimeError("")):
            text = str(describe_transport_failure(error, method="GET", url=BLACKHOLE, timeout=30))
            self.assertTrue(text.strip())
            self.assertIn(type(error).__name__, text)
            self.assertIn("203.0.113.1", text)
            self.assertIn(TRANSPORT_FAILURE_MARKER, text)

    def test_keeps_the_original_exception_for_callers_that_retry(self) -> None:
        error = httpx.RemoteProtocolError("peer closed connection")
        described = describe_transport_failure(error, method="GET", url=BLACKHOLE, timeout=30)
        self.assertIs(described.cause, error)
        self.assertIn("peer closed connection", str(described))


class BundledServerDiagnosticTests(unittest.IsolatedAsyncioTestCase):
    async def test_biomed_get_json_names_the_failure(self) -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(blackhole)) as client:
            with self.assertRaises(UnreachableProvider) as caught:
                await public_biomed_mcp._get_json(BLACKHOLE, client=client)
        text = str(caught.exception)
        self.assertIn("ConnectTimeout", text)
        self.assertIn("203.0.113.1", text)
        self.assertIn(f"{public_biomed_mcp.TIMEOUT:g}s", text)

    async def test_biomed_post_json_names_the_failure(self) -> None:
        with transport_patch(public_biomed_mcp):
            with self.assertRaises(UnreachableProvider) as caught:
                await public_biomed_mcp._post_json(BLACKHOLE, {"q": "x"})
        self.assertIn("203.0.113.1", str(caught.exception))

    async def test_biomed_reactome_enrichment_names_the_failure(self) -> None:
        with transport_patch(public_biomed_mcp):
            with self.assertRaises(UnreachableProvider) as caught:
                await public_biomed_mcp.reactome_enrichment(["TP53"])
        self.assertIn("ConnectTimeout", str(caught.exception))

    async def test_uniprot_query_names_the_failure(self) -> None:
        with transport_patch(uniprot_mcp):
            with self.assertRaises(UnreachableProvider) as caught:
                await uniprot_mcp._query("p53", 1)
        text = str(caught.exception)
        self.assertIn("ConnectTimeout", text)
        self.assertIn("25s", text)

    async def test_llm_wiki_request_names_the_failure(self) -> None:
        with transport_patch(llm_wiki_mcp):
            with self.assertRaises(UnreachableProvider) as caught:
                await llm_wiki_mcp._request("GET", "wiki/Overview.md")
        self.assertIn("ConnectTimeout", str(caught.exception))

    async def test_the_status_path_is_unchanged(self) -> None:
        def not_found(request: httpx.Request) -> httpx.Response:
            return httpx.Response(404, json={"error": "gone"})

        async with httpx.AsyncClient(transport=httpx.MockTransport(not_found)) as client:
            with self.assertRaises(RuntimeError) as caught:
                await public_biomed_mcp._get_json(BLACKHOLE, client=client)
        self.assertNotIsInstance(caught.exception, UnreachableProvider)
        self.assertIn("SOURCE_HTTP_ERROR", str(caught.exception))
        self.assertIn("HTTP 404", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
