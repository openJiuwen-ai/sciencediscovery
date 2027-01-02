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

import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))

import importlib
import json
import unittest
from unittest.mock import patch

import httpx
from mcp.server.fastmcp.exceptions import ToolError

from sciencediscovery_gateway import llm_wiki_mcp as wiki


class _Stream(httpx.AsyncByteStream):
    """A body available only as a stream: `response.text` raises ResponseNotRead
    until the caller reads it, which is what a real network response looks like."""

    def __init__(self, chunks):
        self._chunks = chunks
        self.pulled = 0

    async def __aiter__(self):
        for chunk in self._chunks:
            self.pulled += len(chunk)
            yield chunk


class LlmWikiTests(unittest.IsolatedAsyncioTestCase):
    def client(self, handler):
        client = httpx.AsyncClient
        return patch.object(wiki.httpx, "AsyncClient", side_effect=lambda **kwargs: client(transport=httpx.MockTransport(handler), **kwargs))

    async def test_search_calls_structured_retrieval_and_preserves_sources(self):
        def handle(request):
            self.assertEqual(request.method, "POST")
            self.assertEqual(request.url.path, "/api/v1/query/structured")
            self.assertEqual(json.loads(request.content), {"question": "Overview", "top_k": 3, "mode": "hybrid"})
            self.assertEqual(request.headers["Authorization"], "Bearer test")
            return httpx.Response(200, json={"sources": [{"page_id": "Overview.md", "source_refs": ["paper.md"]}]})
        with self.client(handle), patch.dict(wiki.os.environ, {"SCIENCE_AGENT_LLM_WIKI_TOKEN": "test"}):
            result = await wiki.search("Overview", 3)
        self.assertEqual(result["sources"][0]["source_refs"], ["paper.md"])

    async def test_get_page_encodes_paths_and_rejects_traversal_before_http(self):
        def handle(request):
            self.assertEqual(request.method, "GET")
            self.assertEqual(request.url.path, "/api/v1/wiki/知识/Overview 1.md")
            return httpx.Response(200, json={"path": "知识/Overview 1.md", "content": "body", "sources": ["doi:1"]})
        with self.client(handle):
            result = await wiki.get_page("知识/Overview 1.md")
        self.assertEqual(result["content"], "body")
        for path in ["../x", "/x", "a/../x", "a\\..\\x", "%2e%2e/x", "a?x"]:
            with self.assertRaises(ValueError):
                await wiki.get_page(path)

    async def test_windows_style_page_ids_from_search_round_trip_through_both_tools(self):
        requests = []

        def handle(request):
            requests.append((request.method, request.url.path, json.loads(request.content or b"null")))
            if request.method == "GET":
                return httpx.Response(200, json={"path": "sources/photoinduced-copper-catalyzed-asymmetric-c-o-c.md", "content": "body"})
            return httpx.Response(200, json={"pages": [{"path": "debates/fusion_v3_1_3_二烯.md", "content": "page"}], "missing": []})

        # Verbatim search outputs: the provider's index spellings this bridge must accept.
        windows_ids = [
            "sources\\photoinduced-copper-catalyzed-asymmetric-c-o-c.md",
            "debates\\fusion_v3_1_3_二烯.md",
            "concepts\\mechanisms\\phase-transfer-catalysis.md",
        ]
        with self.client(handle):
            page = await wiki.get_page(windows_ids[0])
            batch = await wiki.get_pages([windows_ids[1]])
        self.assertEqual(page["content"], "body")
        self.assertEqual(requests, [
            ("GET", "/api/v1/wiki/sources/photoinduced-copper-catalyzed-asymmetric-c-o-c.md", None),
            ("POST", "/api/v1/wiki/pages/batch", {
                "paths": ["debates/fusion_v3_1_3_二烯.md"], "max_tokens": 8000, "token_budget_enabled": True,
            }),
        ])
        # A requested backslash path that came back in slash form is not omitted.
        self.assertEqual(batch["omitted_paths"], [])
        self.assertFalse(batch["truncated_by_budget"])

    async def test_batch_counts_a_page_the_provider_echoes_with_windows_separators_as_returned(self):
        def handle(request):
            return httpx.Response(200, json={
                "pages": [{"path": "debates\\fusion_v3_1_3_二烯.md", "content": "page"}], "missing": [],
            })
        with self.client(handle):
            result = await wiki.get_pages(["debates\\fusion_v3_1_3_二烯.md"])
        self.assertEqual(result["omitted_paths"], [])
        self.assertFalse(result["truncated_by_budget"])

    async def test_both_tools_accept_and_refuse_the_same_page_paths(self):
        def handle(request):
            if request.method == "GET":
                return httpx.Response(200, json={"path": "a.md", "content": "body"})
            body = json.loads(request.content)
            return httpx.Response(200, json={"pages": [{"path": path, "content": "body"} for path in body["paths"]], "missing": []})

        accepted = ["sources/a.md", "sources\\a.md", "sources\\sub/a.md", "知识\\Overview 1.md"]
        refused = ["../secret", "/etc/passwd", "a/../b", "a//b", "a\\x\\..\\y", "..\\x",
                   "%2e%2e/x", "a%5Cb", "a?x", "a#x", "a:b", "C:\\Windows\\win.ini", "a\nb", "", "a" * 501]
        with self.client(handle):
            for path in accepted:
                result = await wiki.get_page(path)
                self.assertEqual(result["content"], "body", path)
                batched = await wiki.get_pages([path])
                self.assertFalse(batched["truncated_by_budget"], path)
            for path in refused:
                with self.assertRaises(ValueError, msg=path):
                    await wiki.get_page(path)
                with self.assertRaises(ValueError, msg=path):
                    await wiki.get_pages([path])

    async def test_batch_reports_unvisited_paths_and_corrects_budget_flag(self):
        def handle(request):
            self.assertEqual(request.url.path, "/api/v1/wiki/pages/batch")
            body = json.loads(request.content)
            self.assertTrue(body["token_budget_enabled"])
            self.assertEqual(body["max_tokens"], 100)
            return httpx.Response(200, json={"pages": [{"path": "a.md", "content": "A"}], "missing": ["b.md"], "truncated_by_budget": True})
        with self.client(handle):
            result = await wiki.get_pages(["a.md", "b.md", "c.md"], 100)
        self.assertEqual(result["omitted_paths"], ["c.md"])
        self.assertTrue(result["truncated_by_budget"])
        with self.client(handle):
            result = await wiki.get_pages(["a.md", "b.md"], 100)
        self.assertFalse(result["truncated_by_budget"])

    async def test_http_errors_redirects_and_oversized_results_are_not_hidden(self):
        # A redirect is never followed: it is a malformed Wiki answer.
        with self.client(lambda request: httpx.Response(302, headers={"location": "http://other.test"})):
            with self.assertRaisesRegex(ValueError, "unexpected redirect HTTP 302"):
                await wiki.get_page("a.md")
        # HTTP failures carry the shared typed envelope, so the readiness
        # classifier sees the statusCode instead of a generic "request failed".
        for status, failure_kind in [(404, "semantic-error"), (503, "server-error")]:
            with self.client(lambda request, status=status: httpx.Response(status, headers={"location": "http://other.test"})):
                with self.assertRaises(RuntimeError) as caught:
                    await wiki.get_page("a.md")
            envelope = caught.exception.envelope
            self.assertEqual(envelope["kind"], "http")
            self.assertEqual(envelope["statusCode"], status)
            self.assertEqual(envelope["failureKind"], failure_kind)
        # A non-JSON reply is an invalid response, not a decoder traceback.
        with self.client(lambda request: httpx.Response(200, content=b"<html>not json</html>")):
            with self.assertRaisesRegex(ValueError, "Invalid LLM Wiki JSON response"):
                await wiki.get_page("a.md")
        with self.client(lambda request: httpx.Response(200, content=b"x" * 101)), patch.object(wiki, "MAX_RESPONSE_BYTES", 100):
            with self.assertRaisesRegex(ValueError, "RESPONSE_TOO_LARGE"):
                await wiki.get_page("a.md")


    async def test_streamed_error_responses_are_typed_and_read_only_a_bounded_prefix(self):
        # A truly streaming 406: response.text is unavailable until the body is read,
        # so this fails with ResponseNotRead unless the bridge reads the body first.
        request_406 = _Stream([b"query syntax error"])
        with self.client(lambda request: httpx.Response(406, stream=request_406, headers={"content-type": "text/plain"})):
            with self.assertRaises(RuntimeError) as caught:
                await wiki.get_page("a.md")
        envelope = caught.exception.envelope
        self.assertEqual(envelope["kind"], "http")
        self.assertEqual(envelope["statusCode"], 406)
        self.assertEqual(envelope["failureScope"], "request")

        edge_406 = _Stream([b"<html><title>406 Not Acceptable</title></html>"])
        with self.client(lambda request: httpx.Response(406, stream=edge_406,
                                                        headers={"content-type": "text/html", "x-cache": "Error from cloudfront"})):
            with self.assertRaises(RuntimeError) as caught:
                await wiki.get_page("a.md")
        self.assertEqual(caught.exception.envelope["statusCode"], 406)
        self.assertEqual(caught.exception.envelope["failureScope"], "endpoint")

        # The 406 classification reads at most its 8192-byte prefix, never the whole body.
        big_406 = _Stream([b"x" * 4096] * 4)
        with self.client(lambda request: httpx.Response(406, stream=big_406, headers={"content-type": "text/plain"})):
            with self.assertRaises(RuntimeError):
                await wiki.get_page("a.md")
        self.assertLessEqual(big_406.pulled, 8192)

        # Other error statuses read no body at all.
        body_503 = _Stream([b"x" * 4096])
        with self.client(lambda request: httpx.Response(503, stream=body_503)):
            with self.assertRaises(RuntimeError) as caught:
                await wiki.get_page("a.md")
        self.assertEqual(body_503.pulled, 0)
        self.assertEqual(caught.exception.envelope["statusCode"], 503)

    async def test_mcp_catalog_and_call_apply_input_constraints(self):
        tools = {tool.name: tool for tool in await wiki.SERVER.list_tools()}
        self.assertEqual(set(tools), {"search", "get_page", "get_pages"})
        self.assertEqual(tools["get_pages"].inputSchema["properties"]["paths"]["maxItems"], 20)
        with self.assertRaises(ToolError):
            await wiki.SERVER.call_tool("search", {"query": "Overview", "limit": 100})

    def test_base_url_rejects_non_origin_configurations(self):
        for url in ["file:///tmp", "http://user:pass@localhost", "http://localhost/api", "http://localhost?token=x"]:
            with patch.dict(wiki.os.environ, {"SCIENCE_AGENT_LLM_WIKI_URL": url}), self.assertRaises(ValueError):
                importlib.reload(wiki)
        with patch.dict(wiki.os.environ, {"SCIENCE_AGENT_LLM_WIKI_URL": "http://127.0.0.1:8100"}):
            importlib.reload(wiki)


if __name__ == "__main__":
    unittest.main()
