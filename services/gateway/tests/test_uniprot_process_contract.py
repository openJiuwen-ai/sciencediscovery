# Copyright (C) 2026 Huawei Technologies Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from urllib.parse import parse_qs, urlsplit

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
import pytest

pytestmark = pytest.mark.science_tags(category="st", os="linux", arch=("amd64", "arm64"))

SOURCE = Path(__file__).resolve().parents[1] / "src"
MODULE = "sciencediscovery_gateway.uniprot_mcp"
HEADER = "Entry\tEntry Name\tReviewed\tProtein names\tGene Names\tOrganism\tLength"


@dataclass
class Reply:
    body: str = ""
    status: int = 200
    headers: dict[str, str] = field(default_factory=dict)


@asynccontextmanager
async def open_provider(*replies):
    requests = []

    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            url = urlsplit(self.path)
            index = len(requests)
            requests.append((url.path, parse_qs(url.query), self.headers.get("Accept")))
            reply = replies[index] if index < len(replies) else Reply(status=500)
            body = reply.body.encode("utf-8")
            self.send_response(reply.status)
            for name, value in {
                "Content-Type": "text/tab-separated-values; charset=utf-8",
                "Content-Length": str(len(body)),
                **reply.headers,
            }.items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(body)

    provider = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
    worker = Thread(target=provider.serve_forever, daemon=True)
    worker.start()
    try:
        with TemporaryDirectory(prefix="owned-uniprot-process-") as root:
            origin = f"http://127.0.0.1:{provider.server_port}"
            config = Path(root) / "external-urls.json"
            config.write_text(json.dumps({"data_sources": {"uniprot": {
                "api_base": f"{origin}/fixture",
                "entry_template": "https://records.example.test/entry/{accession}",
            }}}), encoding="utf-8")
            env = {key: value for key, value in os.environ.items()
                   if key.lower() not in {"http_proxy", "https_proxy", "all_proxy", "no_proxy"}}
            env.update(PYTHONPATH=str(SOURCE), NO_PROXY="127.0.0.1",
                       SCIENCE_AGENT_EXTERNAL_URLS_PATH=str(config))
            params = StdioServerParameters(command=sys.executable, args=["-m", MODULE], env=env)
            async with stdio_client(params) as (incoming, outgoing):
                async with ClientSession(incoming, outgoing) as client:
                    await client.initialize()
                    yield client, requests, origin
    finally:
        provider.shutdown()
        provider.server_close()
        worker.join(timeout=5)


async def invoke(client, name, arguments, *, error=False):
    result = await client.call_tool(name, arguments)
    text = "\n".join(item.text for item in result.content if item.type == "text")
    assert bool(result.isError) is error, text
    return text if error else json.loads(text)


class UniProtProcessContractTest(unittest.IsolatedAsyncioTestCase):
    async def test_search_dispatches_default_size_and_preserves_query_syntax(self):
        query = 'gene:"A + B" AND organism_name:"étude α"'
        async with open_provider(Reply(HEADER)) as (client, requests, _):
            tools = {tool.name: tool.inputSchema for tool in (await client.list_tools()).tools}
            self.assertEqual(set(tools), {"search", "lookup", "prepare_sequence"})
            self.assertEqual(tools["search"]["properties"]["limit"]["default"], 5)
            result = await invoke(client, "search", {"query": query})
            (path, params, accept), = requests
            self.assertEqual(path, "/fixture/uniprotkb/search")
            self.assertEqual({key: params[key] for key in ("query", "size", "format")}, {
                "query": [query], "size": ["5"], "format": ["tsv"],
            })
            self.assertIn("lit_pubmed_id", params["fields"][0].split(","))
            self.assertEqual(accept, "text/tab-separated-values")
            self.assertEqual((result["sourceId"], result["toolId"], result["untrusted"]), ("uniprot", "search", True))

    async def test_lookup_normalizes_accession_and_places_release_on_every_citation(self):
        row = Reply(HEADER + "\r\nP04637\tRECORD\treviewed\tCurated example",
                    headers={"X-UniProt-Release": "fixture-release-1"})
        async with open_provider(row) as (client, requests, _):
            result = await invoke(client, "lookup", {"accession": "  p04637\n"})
            record, = result["records"]
            self.assertEqual((result["toolId"], result["sourceVersion"]), ("lookup", "fixture-release-1"))
            self.assertEqual((requests[0][1]["query"], requests[0][1]["size"]), (["accession:P04637"], ["1"]))
            self.assertEqual(record["identifier"], "P04637")
            self.assertEqual(record["primaryCitation"]["sourceVersion"], "fixture-release-1")
            self.assertEqual(record["citations"], [record["primaryCitation"]])
            self.assertEqual(record["url"], "https://records.example.test/entry/P04637")
            self.assertEqual(record["primaryCitation"]["markdown"], "[UniProt:P04637](https://records.example.test/entry/P04637)")

    async def test_missing_release_after_versioned_response_does_not_reuse_prior_release(self):
        row = HEADER + "\nP04637\tRECORD\tunreviewed\tOwned annotation"
        async with open_provider(Reply(row, headers={"X-UniProt-Release": "previous"}), Reply(row)) as (client, requests, _):
            prior = await invoke(client, "search", {"query": "fixture"})
            latest = await invoke(client, "search", {"query": "fixture"})
            self.assertEqual(prior["sourceVersion"], "previous")
            self.assertNotIn("sourceVersion", latest)
            record, = latest["records"]
            self.assertNotIn("sourceVersion", record["primaryCitation"])
            self.assertNotIn("sourceVersion", record["citations"][0])
            self.assertEqual(len(requests), 2)
            self.assertEqual(datetime.fromisoformat(latest["retrievedAt"]).utcoffset(), timezone.utc.utcoffset(None))

    async def test_reordered_provider_columns_and_sparse_rows_keep_canonical_record_order(self):
        body = ("Length\tProtein names\tEntry Name\tEntry\tOrganism\r\n"
                "11\t  α measurement  \tIGNORED\tP04637\t sample organism \r\n"
                "12\tmissing accession\tIGNORED\t\t\r\n"
                "13\t\tRECORD_FALLBACK\tQ00001\r\n"
                "14\t\t\tQ00002\r\n")
        async with open_provider(Reply(body)) as (client, _, _):
            result = await invoke(client, "search", {"query": "fixture"})
            self.assertEqual([(row["identifier"], row["title"]) for row in result["records"]], [
                ("P04637", "α measurement"), ("Q00001", "RECORD_FALLBACK"), ("Q00002", "UniProtKB Q00002"),
            ])
            self.assertEqual([row["structuredData"]["organism"] for row in result["records"]], ["sample organism", "", ""])
            self.assertEqual([row["structuredData"]["length"] for row in result["records"]], ["11", "13", "14"])

    async def test_long_provider_annotation_fields_are_individually_bounded(self):
        header = "Entry\tInvolvement in disease\tFunction [CC]\tPubMed ID\tGene Names"
        fields = "\t".join(letter * 2001 for letter in ("β", "µ", "1"))
        async with open_provider(Reply(f"{header}\nP04637\t{fields}\tGENE")) as (client, _, _):
            record, = (await invoke(client, "search", {"query": "fixture"}))["records"]
            data = record["structuredData"]
            self.assertEqual((data["disease"], data["function"], data["pubmedIds"]),
                             ("β" * 2000, "µ" * 2000, "1" * 2000))
            self.assertEqual(data["geneNames"], "GENE")
            self.assertEqual(record["contentScope"], "curated-record")
            self.assertFalse(record["fullTextRetrieved"])

    async def test_invalid_search_size_is_refused_before_http_and_corrected_maximum_dispatches(self):
        async with open_provider(Reply(HEADER)) as (client, requests, _):
            for invalid in (0, 26):
                error = await invoke(client, "search", {"query": "fixture", "limit": invalid}, error=True)
                self.assertIn("between 1 and 25", error)
            self.assertEqual(requests, [])
            result = await invoke(client, "search", {"query": "fixture", "limit": 25})
            self.assertEqual(result["records"], [])
            self.assertEqual([row[1]["size"] for row in requests], [["25"]])

    async def test_blank_search_is_an_input_error_while_header_only_is_a_successful_empty_result(self):
        async with open_provider(Reply(HEADER)) as (client, requests, _):
            error = await invoke(client, "search", {"query": " \t\n "}, error=True)
            self.assertIn("query must not be empty", error)
            self.assertEqual(requests, [])
            result = await invoke(client, "search", {"query": "no matching study"})
            self.assertEqual((result["records"], result["warnings"]), ([], []))
            self.assertEqual(len(requests), 1)

    async def test_text_candidate_uses_explicit_format_and_never_requests_a_provider_file(self):
        async with open_provider() as (client, requests, origin):
            result = await invoke(client, "prepare_sequence", {"accession": " p04637-2 ", "format": "txt"})
            candidate, = result["artifacts"]
            self.assertEqual((candidate["id"], candidate["logicalName"]), ("uniprot:P04637-2:txt", "P04637-2.txt"))
            self.assertEqual(candidate["sourceUrl"], origin + "/fixture/uniprotkb/P04637-2.txt")
            self.assertEqual((candidate["format"], candidate["mimeType"]), ("txt", "text/plain"))
            self.assertIn("has not been read", result["warnings"][0])
            self.assertEqual((result["records"], requests), ([], []))

    async def test_bad_lookup_accession_is_rejected_before_provider_request(self):
        async with open_provider(Reply(HEADER)) as (client, requests, _):
            error = await invoke(client, "lookup", {"accession": "P04637 extra"}, error=True)
            self.assertIn("invalid UniProtKB format", error)
            self.assertEqual(requests, [])
            result = await invoke(client, "lookup", {"accession": "p04637-2"})
            self.assertEqual(result["records"], [])
            self.assertEqual([row[1]["query"] for row in requests], [["accession:P04637-2"]])

    async def test_rate_limit_passes_retry_after_without_echoing_query_or_provider_body(self):
        query = "Owned confidential synthetic search α"
        refusal = Reply("provider private response", 429, {"Retry-After": "3"})
        async with open_provider(refusal, Reply(HEADER)) as (client, requests, _):
            error = await invoke(client, "search", {"query": query}, error=True)
            detail = json.loads(error.split("SOURCE_HTTP_ERROR:", 1)[1])
            self.assertEqual((detail["statusCode"], detail["retryAfterMs"]), (429, 3000))
            self.assertNotIn(query, error)
            self.assertNotIn("provider private response", error)
            self.assertEqual(len(requests), 1)
            self.assertEqual((await invoke(client, "search", {"query": query}))["records"], [])
            self.assertEqual(len(requests), 2)

    async def test_truncated_tsv_is_a_transport_failure_and_the_stdio_session_recovers(self):
        broken = Reply(HEADER + "\nP04637", headers={"Content-Length": "4096"})
        complete = Reply(HEADER + "\nP04637\tRECORD\treviewed\tSample")
        async with open_provider(broken, complete) as (client, requests, origin):
            error = await invoke(client, "lookup", {"accession": "P04637"}, error=True)
            detail = json.loads(error.split("SOURCE_TRANSPORT_ERROR:", 1)[1])
            self.assertEqual((detail["method"], detail["endpoint"], detail["phase"]), ("GET", origin, "request"))
            result = await invoke(client, "lookup", {"accession": "P04637"})
            self.assertEqual([row["identifier"] for row in result["records"]], ["P04637"])
            self.assertEqual(len(requests), 2)
