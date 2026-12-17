# Copyright (C) 2026 Huawei Technologies Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

from contextlib import asynccontextmanager, contextmanager
from dataclasses import dataclass, field
import gzip
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
from threading import Thread
import unittest

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
import pytest

pytestmark = pytest.mark.science_tags(category="st", os="linux", arch=("amd64", "arm64"))

MODULE = "sciencediscovery_gateway.llm_wiki_mcp"
SOURCE = Path(__file__).resolve().parents[1] / "src"
TOKEN = "owned-wiki-product-fixture"


@dataclass
class Reply:
    raw: bytes = b""
    status: int = 200
    headers: dict[str, str] = field(default_factory=dict)


def ok_json(value):
    return Reply(json.dumps(value, ensure_ascii=False).encode("utf-8"))


def page_reply():
    return ok_json({"path": "a.md", "content": "Local measurement", "sources": ["owned-ref"]})


def process_environment(origin, token=TOKEN):
    env = {
        **os.environ,
        "PYTHONPATH": str(SOURCE),
        "SCIENCE_AGENT_LLM_WIKI_URL": origin,
        "NO_PROXY": "localhost,127.0.0.1",
        "no_proxy": "localhost,127.0.0.1",
    }
    for key in ("http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
        env.pop(key, None)
    if token is None:
        env.pop("SCIENCE_AGENT_LLM_WIKI_TOKEN", None)
    else:
        env["SCIENCE_AGENT_LLM_WIKI_TOKEN"] = token
    return env


@contextmanager
def upstream(*replies):
    request_log = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def respond(self):
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length) if length else b"null"
            request_log.append((self.command, self.path, json.loads(body), self.headers.get("Authorization")))
            index = len(request_log) - 1
            reply = replies[index] if index < len(replies) else Reply(status=500)
            self.send_response(reply.status)
            headers = {"Content-Type": "application/json", "Content-Length": str(len(reply.raw)), **reply.headers}
            for key, value in headers.items():
                self.send_header(key, value)
            self.end_headers()
            try:
                self.wfile.write(reply.raw)
            except (BrokenPipeError, ConnectionResetError):
                pass

        do_GET = respond
        do_POST = respond

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", request_log
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


@asynccontextmanager
async def open_tools(origin, *, token=TOKEN):
    parameters = StdioServerParameters(
        command=sys.executable, args=["-m", MODULE], env=process_environment(origin, token),
    )
    async with stdio_client(parameters) as (incoming, outgoing):
        async with ClientSession(incoming, outgoing) as session:
            await session.initialize()
            yield session


async def invoke(session, name, arguments, *, expect_error=False):
    result = await session.call_tool(name, arguments)
    text = "\n".join(item.text for item in result.content if item.type == "text")
    assert bool(result.isError) == expect_error, text
    return text if expect_error else json.loads(text)


class WikiProcessContractTest(unittest.IsolatedAsyncioTestCase):
    async def test_tool_advertises_default_search_limit_and_dispatches_exactly_that_default(self):
        with upstream(ok_json({"sources": [{"page_id": "a.md", "source_refs": ["owned-ref"]}]})) as (url, requests):
            async with open_tools(url) as session:
                descriptors = {item.name: item for item in (await session.list_tools()).tools}
                self.assertEqual(set(descriptors), {"search", "get_page", "get_pages"})
                self.assertEqual(descriptors["search"].inputSchema["properties"]["limit"]["default"], 5)
                result = await invoke(session, "search", {"query": "local evidence"})
                self.assertEqual(result["sources"][0]["source_refs"], ["owned-ref"])
            self.assertEqual(requests, [
                ("POST", "/api/v1/query/structured", {"question": "local evidence", "top_k": 5, "mode": "hybrid"}, f"Bearer {TOKEN}"),
            ])

    async def test_uncredentialed_wiki_uses_no_authorization_header_and_keeps_the_sources(self):
        with upstream(page_reply()) as (url, requests):
            async with open_tools(url, token=None) as session:
                output = await invoke(session, "get_page", {"path": "a.md"})
                self.assertEqual(output["sources"], ["owned-ref"])
            self.assertEqual(requests, [("GET", "/api/v1/wiki/a.md", None, None)])

    async def test_redirect_fails_as_one_tool_result_and_does_not_contact_the_redirect_destination(self):
        with upstream(page_reply()) as (redirect_target, target_requests):
            redirect = Reply(status=307, headers={"Location": redirect_target + "/unexpected-target"})
            with upstream(redirect, page_reply()) as (url, requests):
                async with open_tools(url) as session:
                    error = await invoke(session, "get_page", {"path": "a.md"}, expect_error=True)
                    self.assertIn("307", error)
                    self.assertEqual((await invoke(session, "get_page", {"path": "a.md"}))["content"], "Local measurement")
                self.assertEqual(len(requests), 2)
                self.assertEqual(target_requests, [])

    async def test_http_unavailable_remains_distinct_from_missing_page_and_retries_only_on_a_later_request(self):
        with upstream(Reply(status=503), Reply(status=404), page_reply()) as (url, requests):
            async with open_tools(url) as session:
                unavailable = await invoke(session, "get_page", {"path": "a.md"}, expect_error=True)
                self.assertIn("503", unavailable)
                self.assertEqual(len(requests), 1)
                missing = await invoke(session, "get_page", {"path": "b.md"}, expect_error=True)
                self.assertIn("404", missing)
                self.assertEqual(len(requests), 2)
                self.assertEqual((await invoke(session, "get_page", {"path": "a.md"}))["path"], "a.md")
            self.assertEqual([row[1] for row in requests], ["/api/v1/wiki/a.md", "/api/v1/wiki/b.md", "/api/v1/wiki/a.md"])

    async def test_early_close_of_provider_body_returns_a_transport_diagnostic_and_the_stdio_session_survives(self):
        partial = Reply(b'{"partial":', headers={"Content-Length": "1024"})
        with upstream(partial, page_reply()) as (url, requests):
            async with open_tools(url) as session:
                error = await invoke(session, "get_page", {"path": "a.md"}, expect_error=True)
                self.assertIn("SOURCE_TRANSPORT_ERROR:", error)
                diagnostics = json.loads(error.split("SOURCE_TRANSPORT_ERROR:", 1)[1])
                self.assertEqual(diagnostics["endpoint"], url)
                self.assertEqual(diagnostics["method"], "GET")
                self.assertNotIn(TOKEN, error)
                self.assertEqual((await invoke(session, "get_page", {"path": "a.md"}))["content"], "Local measurement")
            self.assertEqual(len(requests), 2)

    async def test_bad_provider_json_fails_the_call_instead_of_poisoning_a_following_batch(self):
        bad = Reply(b"{")
        recovered = ok_json({"pages": [{"path": "a.md", "content": "Retried"}], "missing": []})
        with upstream(bad, recovered) as (url, requests):
            async with open_tools(url) as session:
                error = await invoke(session, "search", {"query": "recoverable"}, expect_error=True)
                self.assertIn("Expecting property name", error)
                batch = await invoke(session, "get_pages", {"paths": ["a.md"]})
                self.assertEqual(batch["pages"], [{"path": "a.md", "content": "Retried"}])
                self.assertEqual(batch["omitted_paths"], [])
            self.assertEqual([row[1] for row in requests], ["/api/v1/query/structured", "/api/v1/wiki/pages/batch"])

    async def test_compressed_response_is_limited_after_decompression_and_can_be_read_again_below_the_limit(self):
        oversize = Reply(gzip.compress(b'{"sources":[]}' + b" " * 2_000_000), headers={"Content-Encoding": "gzip"})
        smaller = Reply(gzip.compress(b'{"sources":[{"page_id":"a.md"}]}'), headers={"Content-Encoding": "gzip"})
        self.assertLess(len(oversize.raw), 20_000)
        with upstream(oversize, smaller) as (url, requests):
            async with open_tools(url) as session:
                error = await invoke(session, "search", {"query": "decoded size"}, expect_error=True)
                self.assertIn("RESPONSE_TOO_LARGE", error)
                good = await invoke(session, "search", {"query": "decoded size"})
                self.assertEqual(good["sources"], [{"page_id": "a.md"}])
            self.assertEqual(len(requests), 2)

    async def test_budget_schema_refusal_does_not_reach_http_but_the_minimum_budget_can_fetch_the_page(self):
        returned = ok_json({"pages": [{"path": "a.md", "content": "Owned page"}], "missing": []})
        with upstream(returned) as (url, requests):
            async with open_tools(url) as session:
                refusal = await invoke(session, "get_pages", {"paths": ["a.md"], "max_tokens": 99}, expect_error=True)
                self.assertIn("max_tokens", refusal)
                self.assertEqual(requests, [])
                value = await invoke(session, "get_pages", {"paths": ["a.md"], "max_tokens": 100})
                self.assertFalse(value["truncated_by_budget"])
            self.assertEqual(requests[0][2], {"paths": ["a.md"], "max_tokens": 100, "token_budget_enabled": True})

    async def test_all_returned_batch_pages_clear_a_stale_provider_truncation_flag(self):
        reply = ok_json({"pages": [{"path": "nested/a.md", "content": "A"}, {"path": "nested/b.md", "content": "B"}],
                         "missing": ["absent/a.md"], "truncated_by_budget": True})
        with upstream(reply) as (url, requests):
            async with open_tools(url) as session:
                result = await invoke(session, "get_pages", {"paths": ["nested\\b.md", "absent/a.md", "nested\\a.md"]})
                self.assertEqual(result["omitted_paths"], [])
                self.assertFalse(result["truncated_by_budget"])
                self.assertEqual(result["missing"], ["absent/a.md"])
            self.assertEqual(requests[0][2]["paths"], ["nested/b.md", "absent/a.md", "nested/a.md"])

    async def test_file_name_punctuation_is_encoded_as_path_content_and_not_reinterpreted(self):
        with upstream(page_reply()) as (url, requests):
            async with open_tools(url) as session:
                await invoke(session, "get_page", {"path": "notes/α + beta&gamma.md"})
            self.assertEqual(requests[0][1], "/api/v1/wiki/notes/%CE%B1%20%2B%20beta%26gamma.md")

    def test_wiki_process_refuses_a_non_origin_configuration_before_accepting_tool_calls(self):
        with upstream(page_reply()) as (url, requests):
            result = subprocess.run(
                [sys.executable, "-m", MODULE], input="", capture_output=True,
                text=True, timeout=15, env=process_environment(url + "/extra"),
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("must be an HTTP(S) origin", result.stderr)
            self.assertEqual(result.stdout, "")
            self.assertEqual(requests, [])
