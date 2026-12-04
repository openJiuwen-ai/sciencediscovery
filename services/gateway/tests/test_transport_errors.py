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

import asyncio
import json
import unittest
from typing import Any
from unittest.mock import AsyncMock, patch

import httpx
from jsonschema import Draft202012Validator
import mcp.types as types
from mcp.server.fastmcp import FastMCP
from mcp.shared.memory import create_connected_server_and_client_session

from sciencediscovery_gateway import llm_wiki_mcp, public_biomed_mcp, uniprot_mcp
from sciencediscovery_gateway.http_errors import (
    TRANSPORT_FAILURE_MARKER,
    StructuredToolFailure,
    UnreachableProvider,
    attach_tool_failure_envelopes,
    describe_transport_failure,
    failure_envelope,
)

# RFC 5737 TEST-NET-3: a host that is never a real provider.
BLACKHOLE = "https://203.0.113.1/"


def blackhole(request: httpx.Request) -> httpx.Response:
    """Answer the way httpx answers a connect that never completes.

    The empty string is the whole point: `str(exc)` is empty, so the SDK's
    `Error executing tool {name}: {exc}` used to reach the client with no tail.
    """
    raise httpx.ConnectTimeout("", request=request)


def refused(request: httpx.Request) -> httpx.Response:
    raise httpx.ConnectError("[Errno 111] Connection refused", request=request)


def transport_patch(module, handler=blackhole):
    client = httpx.AsyncClient
    return patch.object(
        module.httpx, "AsyncClient",
        side_effect=lambda **kwargs: client(transport=httpx.MockTransport(handler), **kwargs),
    )


def marker_of(text: str) -> dict:
    head, sep, tail = text.partition(TRANSPORT_FAILURE_MARKER)
    if not sep:
        raise AssertionError(f"no {TRANSPORT_FAILURE_MARKER} marker in: {text}")
    return json.loads(tail)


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
        metadata = marker_of(str(described))
        self.assertEqual(metadata["exception"], "ReadTimeout")
        self.assertEqual(metadata["method"], "POST")
        self.assertEqual(metadata["endpoint"], "https://api.example.org")
        self.assertEqual(metadata["host"], "api.example.org")
        self.assertEqual(metadata["budgetS"], 12.5)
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

    def test_a_refused_connection_is_not_reported_as_a_timeout(self) -> None:
        described = describe_transport_failure(
            httpx.ConnectError("[Errno 111] Connection refused"),
            method="GET", url="https://rest.uniprot.org/uniprotkb/search", timeout=25,
        )
        text = str(described)
        self.assertIn("ConnectError", text)
        # The Node client classifies by substring with its timeout branch first,
        # so a non-timeout failure may not carry the word anywhere — not in the
        # sentence, and not even in a JSON key.
        self.assertNotIn("timeout", text.lower())
        self.assertIn("never produced a response", text)
        for key in marker_of(text):
            self.assertNotIn("timeout", key.lower())

    def test_the_endpoint_keeps_a_non_default_port_and_brackets_ipv6(self) -> None:
        described = describe_transport_failure(
            httpx.ConnectTimeout(""), method="GET", url="http://127.0.0.1:8100/api/v1", timeout=55,
        )
        metadata = marker_of(str(described))
        self.assertEqual(metadata["endpoint"], "http://127.0.0.1:8100")
        self.assertEqual(metadata["host"], "127.0.0.1:8100")

        ipv6 = describe_transport_failure(
            httpx.ConnectTimeout(""), method="GET", url="http://[::1]:8100/api/v1", timeout=55,
        )
        self.assertEqual(marker_of(str(ipv6))["endpoint"], "http://[::1]:8100")

    def test_a_default_port_is_not_restated(self) -> None:
        described = describe_transport_failure(
            httpx.ConnectTimeout(""), method="GET", url="https://api.example.org:443/v1", timeout=30,
        )
        self.assertEqual(marker_of(str(described))["endpoint"], "https://api.example.org")


    def test_exception_text_with_a_url_is_reduced_to_its_origin(self) -> None:
        for detail in (
            "https://user:pw@api.example.org:8443/x?token=secret#frag",
            "HTTPS://user:pw@api.example.org:8443/x?token=secret#frag",
        ):
            error = httpx.ConnectError(f"failed connecting to {detail}")
            described = describe_transport_failure(error, method="GET", url="https://api.example.org/x?token=secret")
            text = str(described)
            self.assertIn("https://api.example.org:8443", text)
            self.assertNotIn("/x", text)
            self.assertNotIn("token=secret", text)
            self.assertNotIn("pw@", text)
            self.assertNotIn("#frag", text)
            self.assertNotIn("token=secret", described.envelope["message"])

        malformed = describe_transport_failure(
            httpx.ConnectError("failed connecting to https://proxy:abc/"),
            method="GET", url="https://api.example.org/x",
        )
        self.assertIn("failed connecting to <invalid-url>", str(malformed))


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

    async def test_a_wrapped_timeout_drops_only_its_own_page(self) -> None:
        total = 100

        def page(cursor: int) -> dict:
            return {
                "messages": [{"status": "ok", "total": total}],
                "collection": [{
                    "abstract": "",
                    "authors": "A. Author",
                    "date": "2026-01-01",
                    "doi": f"10.1101/2026.01.01.{cursor}",
                    "title": "Other" if cursor == 70 else "Preprint",
                    "version": "1",
                }],
            }

        async def fake_get_json(url: str, *, params=None, client=None):
            cursor = int(url.rsplit("/", 2)[1])
            if cursor == 10:
                # What the helper now raises for a page that timed out.
                raise describe_transport_failure(
                    httpx.ReadTimeout(""), method="GET", url=url, timeout=public_biomed_mcp.TIMEOUT,
                )
            if cursor == 40:
                return page(cursor)
            return page(cursor)

        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(side_effect=fake_get_json),
        ), patch("sciencediscovery_gateway.public_biomed_mcp._PREPRINT_SCAN_SECONDS", 0.5):
            result = await public_biomed_mcp._preprint_search("biorxiv", "preprint", 30, 10, None)

        # The page that timed out is dropped; the page that answered in the same
        # batch is still matched into the result.
        self.assertEqual([record["identifier"] for record in result["records"]], ["10.1101/2026.01.01.40"])
        self.assertIn("time budget", result["warnings"][0])


class BoundaryEnvelopeTests(unittest.IsolatedAsyncioTestCase):
    """The protocol boundary must keep the typed failure, not only its sentence."""

    async def test_a_decorated_failure_carries_structured_content_with_its_text(self) -> None:
        server = FastMCP("boundary-failure")

        @server.tool()
        async def search(query: str) -> dict[str, Any]:
            """Fail through the shared transport path."""
            raise describe_transport_failure(
                httpx.ConnectTimeout("", request=httpx.Request("GET", "https://api.example.org/x?token=secret")),
                method="GET", url="https://api.example.org/x?token=secret", timeout=30,
            )

        attach_tool_failure_envelopes(server)

        async with create_connected_server_and_client_session(server) as session:
            result = await session.call_tool("search", {"query": "x"})

        self.assertTrue(result.isError)
        self.assertEqual(result.structuredContent["kind"], "transport")
        self.assertEqual(result.structuredContent["failureKind"], "timeout")
        self.assertEqual(result.structuredContent["endpoint"], "https://api.example.org")
        self.assertEqual(result.structuredContent["budgetS"], 30)
        self.assertFalse(result.structuredContent["ok"])
        self.assertEqual(result.structuredContent["records"], [])
        # The sentence is still the SDK's own, so a prose-only consumer is
        # byte-compatible; the JSON never leaks the path or the token.
        text = result.content[0].text
        self.assertIn("Error executing tool search:", text)
        self.assertIn("ConnectTimeout", text)
        self.assertNotIn("token=secret", text)
        self.assertNotIn("token=secret", result.structuredContent["message"])

    async def test_bundled_output_schemas_accept_failure_envelopes(self) -> None:
        # The TypeScript SDK validates structuredContent even on isError=true.
        # Bundled tools retain their dictionary success schemas, which must
        # also admit the failure payload rather than turning it into InvalidParams.
        envelope = failure_envelope(
            "transport", message="Provider unavailable", failure_kind="unreachable",
            endpoint="https://api.example.org", failure_scope="unknown",
        )
        checked = 0
        for server in (llm_wiki_mcp.SERVER, public_biomed_mcp.SERVER, uniprot_mcp.SERVER):
            for tool in await server.list_tools():
                if tool.outputSchema is not None:
                    message = f"{server.name}:{tool.name} outputSchema must accept the failure envelope"
                    self.assertEqual(
                        list(Draft202012Validator(tool.outputSchema).iter_errors(envelope)),
                        [],
                        message,
                    )
                    checked += 1
        self.assertGreater(checked, 0, "the success output schemas must stay published")

    async def test_the_http_status_envelope_is_typed(self) -> None:
        server = FastMCP("boundary-http")

        @server.tool()
        async def search(query: str) -> dict[str, Any]:
            """Answer with a rate limit."""
            request = httpx.Request("GET", "https://eutils.ncbi.nlm.nih.gov/entrez")
            public_biomed_mcp._raise_for_status(
                httpx.Response(429, headers={"retry-after": "3"}, request=request)
            )

        attach_tool_failure_envelopes(server)

        async with create_connected_server_and_client_session(server) as session:
            result = await session.call_tool("search", {"query": "x"})

        self.assertTrue(result.isError)
        envelope = result.structuredContent
        self.assertEqual(envelope["kind"], "http")
        self.assertEqual(envelope["failureKind"], "rate-limited")
        self.assertEqual(envelope["statusCode"], 429)
        self.assertEqual(envelope["retryAfterMs"], 3000)
        self.assertEqual(envelope["failureScope"], "unknown")

    async def test_a_plain_tool_error_stays_text_only(self) -> None:
        server = FastMCP("boundary-plain")

        @server.tool()
        async def echo(query: str) -> dict[str, Any]:
            """Reject bad input like a normal tool."""
            raise ValueError("query must not be empty")

        attach_tool_failure_envelopes(server)

        async with create_connected_server_and_client_session(server) as session:
            result = await session.call_tool("echo", {"query": "x"})

        self.assertTrue(result.isError)
        self.assertIsNone(result.structuredContent)
        self.assertIn("query must not be empty", result.content[0].text)

    async def test_a_returned_call_tool_result_is_untouched(self) -> None:
        import mcp.types as types
        server = FastMCP("boundary-own-result")

        @server.tool()
        async def search(query: str) -> types.CallToolResult:
            """Own the whole result, envelope included."""
            return types.CallToolResult(
                content=[types.TextContent(type="text", text="done")],
                structuredContent={"custom": True},
                isError=False,
            )

        attach_tool_failure_envelopes(server)

        async with create_connected_server_and_client_session(server) as session:
            result = await session.call_tool("search", {"query": "x"})

        self.assertFalse(result.isError)
        self.assertEqual(result.structuredContent, {"custom": True})


if __name__ == "__main__":
    unittest.main()
