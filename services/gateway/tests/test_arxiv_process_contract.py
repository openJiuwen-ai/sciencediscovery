# Copyright (C) 2026 Huawei Technologies Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

from contextlib import asynccontextmanager
from dataclasses import dataclass, field
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from urllib.parse import parse_qs, urlsplit
from xml.sax.saxutils import escape

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
import pytest

pytestmark = pytest.mark.science_tags(category="st", os="linux", arch=("amd64", "arm64"))
MODULE = "sciencediscovery_gateway.public_biomed_mcp"
SOURCE = Path(__file__).resolve().parents[1] / "src"


@dataclass
class Reply:
    body: bytes = b""
    status: int = 200
    headers: dict[str, str] = field(default_factory=dict)


def entry(identifier, *, title="Owned numerical research", summary="Owned numerical abstract.", scheme="https"):
    return f"""<entry>
      <id>{scheme}://articles.example.test/abs/{escape(identifier)}</id>
      <title>{escape(title)}</title><summary>{escape(summary)}</summary>
      <published>2026-01-02T00:00:00Z</published><updated>2026-01-04T00:00:00Z</updated>
      <author><name>A. Researcher</name></author>
    </entry>"""


def feed(*entries, total=None):
    count = "" if total is None else f"<open:totalResults>{escape(str(total))}</open:totalResults>"
    xml = ('<feed xmlns="http://www.w3.org/2005/Atom" xmlns:open="http://a9.com/-/spec/opensearch/1.1/">'
           + count + "".join(entries) + "</feed>")
    return Reply(xml.encode("utf-8"))


@asynccontextmanager
async def process_tools(*replies, log_as_directory=False):
    requests = []

    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            url = urlsplit(self.path)
            requests.append((url.path, parse_qs(url.query), self.headers.get("Accept")))
            position = len(requests) - 1
            reply = replies[position] if position < len(replies) else Reply(status=500)
            self.send_response(reply.status)
            for name, value in {
                "Content-Type": "application/atom+xml; charset=utf-8",
                "Content-Length": str(len(reply.body)),
                **reply.headers,
            }.items():
                self.send_header(name, value)
            self.end_headers()
            try:
                self.wfile.write(reply.body)
            except (BrokenPipeError, ConnectionResetError):
                pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
    worker = Thread(target=server.serve_forever, daemon=True)
    worker.start()
    try:
        with TemporaryDirectory(prefix="owned-arxiv-process-") as root:
            config = Path(root) / "external-urls.json"
            diagnostic = Path(root) / "arxiv-attempts.jsonl"
            if log_as_directory:
                diagnostic.mkdir()
            config.write_text(json.dumps({"data_sources": {"arxiv": {
                "api_query": f"http://127.0.0.1:{server.server_port}/owned-feed",
                "article_template": "https://articles.example.test/abs/{identifier}",
                "pdf_template": "https://files.example.test/pdf/{identifier}",
            }}}), encoding="utf-8")
            env = {
                key: value for key, value in os.environ.items()
                if key.lower() not in {"http_proxy", "https_proxy", "all_proxy", "no_proxy"}
            }
            env.update(PYTHONPATH=str(SOURCE), NO_PROXY="127.0.0.1",
                       SCIENCE_AGENT_EXTERNAL_URLS_PATH=str(config), SCIENCE_AGENT_ARXIV_HTTP_LOG=str(diagnostic))
            parameters = StdioServerParameters(command=sys.executable, args=["-m", MODULE], env=env)
            async with stdio_client(parameters) as (incoming, outgoing):
                async with ClientSession(incoming, outgoing) as client:
                    await client.initialize()
                    yield client, requests, diagnostic
    finally:
        server.shutdown()
        server.server_close()
        worker.join(timeout=5)


async def invoke(client, tool, params, *, error=False):
    result = await client.call_tool(tool, params)
    text = "\n".join(item.text for item in result.content if item.type == "text")
    assert bool(result.isError) is error, text
    return text if error else json.loads(text)


def log_entries(file):
    return [json.loads(line) for line in file.read_text(encoding="utf-8").splitlines()]


class ArxivProcessContractTest(unittest.IsolatedAsyncioTestCase):
    async def test_legacy_versioned_pdf_candidate_uses_the_typed_artifact_id_without_fetching_a_file(self):
        async with process_tools() as (client, requests, _):
            output = await invoke(client, "arxiv_prepare_paper_download", {"identifier": "  math.NA/0601234v7  "})
            self.assertEqual(output["toolId"], "prepare_paper_download")
            self.assertEqual(output["records"], [])
            artifact, = output["artifacts"]
            self.assertEqual(artifact["sourceUrl"], "https://files.example.test/pdf/math.NA/0601234v7")
            self.assertEqual(artifact["logicalName"], "arxiv-math.NA_0601234v7.pdf")
            self.assertEqual(artifact["id"], "arxiv:math.NA/0601234v7:pdf")
            self.assertIn("has not been downloaded", output["warnings"][0])
            self.assertEqual(requests, [])

    async def test_typed_search_preserves_field_operators_and_a_complex_query_crosses_stdio_and_http_unchanged(self):
        query = 'ti:"finite-volume ✓" AND au:"A + B"'
        async with process_tools(feed(entry("2512.01234v2"), total=1)) as (client, requests, diagnostic):
            result = await invoke(client, "arxiv_search", {"query": query})
            self.assertEqual(result["data"]["query"], query)
            self.assertEqual(result["records"][0]["identifier"], "2512.01234v2")
            self.assertEqual(requests, [("/owned-feed", {
                "search_query": [query], "start": ["0"], "max_results": ["5"],
                "sortBy": ["relevance"], "sortOrder": ["descending"],
            }, "application/atom+xml")])
            self.assertEqual(log_entries(diagnostic)[0]["query_sha256"], hashlib.sha256(query.encode()).hexdigest())

    async def test_pagination_cursor_advances_by_normalized_records_and_preserves_the_provider_total(self):
        async with process_tools(
            feed(entry("bad-identifier"), entry("2512.01234"), total=13),
            feed(entry("2512.01235v3"), total=13),
        ) as (client, requests, _):
            first = await invoke(client, "arxiv_search", {"query": "quadrature", "offset": 11, "limit": 2})
            self.assertEqual((first["data"]["returned"], first["data"]["nextOffset"], first["data"]["total"]), (1, 12, 13))
            second = await invoke(client, "arxiv_search", {"query": "quadrature", "offset": first["data"]["nextOffset"]})
            self.assertEqual([item["identifier"] for item in second["records"]], ["2512.01235v3"])
            self.assertFalse(second["data"]["hasMore"])
            self.assertIsNone(second["data"]["nextOffset"])
            self.assertEqual([query["start"] for _, query, _ in requests], [["11"], ["12"]])

    async def test_incomplete_provider_total_falls_back_to_the_number_of_canonical_records(self):
        async with process_tools(feed(entry("2512.01234"), entry("invalid"), total="N/A")) as (client, requests, _):
            result = await invoke(client, "arxiv_search", {"query": "quadrature", "limit": 9, "offset": 0})
            self.assertEqual(result["data"]["total"], 1)
            self.assertEqual(result["data"]["returned"], 1)
            self.assertIsNone(result["data"]["nextOffset"])
            self.assertEqual(requests[0][1]["max_results"], ["9"])

    async def test_empty_later_page_stops_pagination_even_when_the_provider_reports_a_larger_total(self):
        async with process_tools(feed(total=99999)) as (client, requests, _):
            result = await invoke(client, "arxiv_search", {"query": "quadrature", "offset": 13000, "limit": 40})
            self.assertEqual(result["records"], [])
            self.assertFalse(result["data"]["hasMore"])
            self.assertIsNone(result["data"]["nextOffset"])
            self.assertEqual(result["data"]["total"], 99999)
            self.assertEqual(requests[0][1]["start"], ["10000"])
            self.assertEqual(requests[0][1]["max_results"], ["25"])

    async def test_legacy_http_feed_identity_becomes_a_canonical_https_metadata_only_record(self):
        async with process_tools(feed(entry("math.NA/0601234v7", title="", summary="   ", scheme="http"))) as (client, requests, _):
            result = await invoke(client, "arxiv_get_paper", {"identifier": "math.NA/0601234v7 "})
            record, = result["records"]
            self.assertEqual(record["url"], "https://articles.example.test/abs/math.NA/0601234v7")
            self.assertEqual(record["title"], "arXiv math.NA/0601234v7")
            self.assertEqual(record["contentScope"], "metadata")
            self.assertFalse(record["fullTextRetrieved"])
            self.assertNotIn("abstract", record)
            self.assertEqual(requests[0][1], {"id_list": ["math.NA/0601234v7"], "max_results": ["1"]})

    async def test_throttling_reports_retry_after_and_appends_a_hashed_attempt_record_before_explicit_retry(self):
        query = "confidential owned abstract query Ω"
        refusal = Reply(b"Upstream placeholder body", status=429, headers={"Retry-After": "2.5", "X-Cache": "Owned retry"})
        async with process_tools(refusal, feed(entry("2512.01234"))) as (client, requests, diagnostic):
            error = await invoke(client, "arxiv_search", {"query": query}, error=True)
            metadata = json.loads(error.split("SOURCE_HTTP_ERROR:", 1)[1])
            self.assertEqual((metadata["statusCode"], metadata["retryAfterMs"]), (429, 2500))
            self.assertEqual(len(requests), 1)
            self.assertNotIn(query, error)
            self.assertNotIn("Upstream placeholder body", error)
            await invoke(client, "arxiv_search", {"query": query})
            attempts = log_entries(diagnostic)
            self.assertEqual([item["status"] for item in attempts], [429, 200])
            self.assertEqual(attempts[0]["x_cache"], "Owned retry")
            self.assertEqual({item["query_sha256"] for item in attempts}, {hashlib.sha256(("all:" + query).encode()).hexdigest()})
            self.assertNotIn(query, diagnostic.read_text(encoding="utf-8"))

    async def test_connection_truncation_is_a_transport_diagnostic_and_the_same_stdio_session_recovers(self):
        truncated = Reply(b"<feed>", headers={"Content-Length": "9000"})
        async with process_tools(truncated, feed(entry("2512.01234"))) as (client, requests, diagnostic):
            error = await invoke(client, "arxiv_search", {"query": "owned truncated request"}, error=True)
            metadata = json.loads(error.split("SOURCE_TRANSPORT_ERROR:", 1)[1])
            self.assertEqual(metadata["method"], "GET")
            self.assertEqual(metadata["phase"], "request")
            self.assertEqual(log_entries(diagnostic)[0]["error_type"], "RemoteProtocolError")
            recovered = await invoke(client, "arxiv_search", {"query": "owned recovered request"})
            self.assertEqual(recovered["records"][0]["identifier"], "2512.01234")
            self.assertEqual(len(requests), 2)

    async def test_invalid_atom_is_a_failed_tool_call_and_does_not_poison_the_next_metadata_lookup(self):
        invalid = Reply(b"<feed><entry><title>Broken XML")
        async with process_tools(invalid, feed(entry("2512.01234"))) as (client, requests, _):
            failure = await invoke(client, "arxiv_get_paper", {"identifier": "2512.01234"}, error=True)
            self.assertIn("no element found", failure)
            result = await invoke(client, "arxiv_get_paper", {"identifier": "2512.01234"})
            self.assertEqual(result["records"][0]["title"], "Owned numerical research")
            self.assertEqual(len(requests), 2)

    async def test_valid_lookup_without_records_rejects_missing_paper_while_other_lookups_still_succeed(self):
        async with process_tools(feed(total=0), feed(entry("2512.01235"))) as (client, requests, _):
            failure = await invoke(client, "arxiv_get_paper", {"identifier": "2512.01234v2"}, error=True)
            self.assertIn("arXiv record 2512.01234v2 was not found", failure)
            result = await invoke(client, "arxiv_get_paper", {"identifier": "2512.01235"})
            self.assertEqual(result["data"]["requestedIdentifier"], "2512.01235")
            self.assertEqual([query["id_list"] for _, query, _ in requests], [["2512.01234v2"], ["2512.01235"]])

    async def test_diagnostics_file_open_failure_does_not_change_provider_results(self):
        async with process_tools(feed(entry("2512.01234")), log_as_directory=True) as (client, requests, diagnostic):
            result = await invoke(client, "arxiv_search", {"query": "quadrature"})
            self.assertEqual(result["records"][0]["identifier"], "2512.01234")
            self.assertEqual(len(requests), 1)
            self.assertTrue(diagnostic.is_dir())
            self.assertEqual(list(diagnostic.iterdir()), [])
