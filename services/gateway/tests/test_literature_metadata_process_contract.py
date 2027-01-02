# Copyright (C) 2026 Huawei Technologies Co., Ltd.
# SPDX-License-Identifier: Apache-2.0
"""Exercise the MCP subprocess and its HTTP metadata upstreams on loopback."""

from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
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
SOURCE = Path(__file__).resolve().parents[1] / "src"


@dataclass
class Response:
    payload: bytes
    content_type: str
    status: int = 200
    declared_bytes: int | None = None


def response_json(payload, status=200):
    return Response(json.dumps(payload, ensure_ascii=False).encode(), "application/json", status)


def search_results(*identifiers):
    return response_json({"esearchresult": {"idlist": identifiers}})


def summaries(**items):
    return response_json({"result": items})


def europe_results(*items):
    return response_json({"resultList": {"result": items}})


def preprints(*records, total=None, status="ok"):
    message = {"status": status, **({"total": total} if total is not None else {})}
    return response_json({"messages": [message], "collection": records})


def preprint(doi, version="1", **fields):
    return {"doi": doi, "version": version, "title": "Calibration standard", "date": "2025-02-03", **fields}


def xml(body, status=200):
    return Response(body.encode(), "application/xml", status)


def bucket_page(keys=(), *, truncated=False, token=None):
    next_page = f"<NextContinuationToken>{escape(token)}</NextContinuationToken>" if token is not None else ""
    elements = "".join(f"<Contents><Key>{escape(key)}</Key></Contents>" for key in keys)
    return xml('<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
               f"<IsTruncated>{str(truncated).lower()}</IsTruncated>{elements}{next_page}</ListBucketResult>")


def linked_pmc(identifier):
    return xml(f"<eLinkResult><LinkSet><LinkSetDb><Link><Id>{escape(identifier)}</Id></Link>"
               "</LinkSetDb></LinkSet></eLinkResult>")


@asynccontextmanager
async def literature(*replies):
    requests = []

    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            url = urlsplit(self.path)
            requests.append((url.path, parse_qs(url.query), self.headers.get("Accept")))
            index = len(requests) - 1
            selected = replies[index] if index < len(replies) else response_json({"unexpected": url.path}, 500)
            self.send_response(selected.status)
            self.send_header("Content-Type", selected.content_type)
            self.send_header("Content-Length", str(selected.declared_bytes if selected.declared_bytes is not None else len(selected.payload)))
            self.end_headers()
            try:
                self.wfile.write(selected.payload)
            except (BrokenPipeError, ConnectionResetError):
                pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        with TemporaryDirectory(prefix="owned-literature-mcp-") as root:
            origin = f"http://127.0.0.1:{server.server_port}"
            config = Path(root) / "sources.json"
            config.write_text(json.dumps({"data_sources": {
                "ncbi": {
                    "eutils_esearch": origin + "/index",
                    "eutils_esummary": origin + "/summary",
                    "eutils_elink": origin + "/links",
                    "pmc_oa_package_bucket": origin + "/packages",
                    "pubmed_article_template": "https://literature.example.test/pmid/{pmid}",
                },
                "europe_pmc": {
                    "search_api": origin + "/europe",
                    "pmc_article_template": "https://literature.example.test/pmc/{identifier}",
                    "article_template": "https://literature.example.test/{source}/{identifier}",
                },
                "preprints": {
                    "details_by_range_template": origin + "/preprints/{server}/{start}/{end}/{cursor}",
                    "details_by_doi_template": origin + "/preprints/{server}/doi/{doi}",
                    "content_template": "https://literature.example.test/{server}/article/{doi}v{version}",
                    "pdf_template": "https://literature.example.test/{server}/file/{doi}v{version}.pdf",
                },
            }}), encoding="utf-8")
            env = {name: value for name, value in os.environ.items()
                   if name.lower() not in {"http_proxy", "https_proxy", "all_proxy", "no_proxy"}}
            env.update(PYTHONPATH=str(SOURCE), NO_PROXY="127.0.0.1", SCIENCE_AGENT_EXTERNAL_URLS_PATH=str(config))
            program = StdioServerParameters(command=sys.executable, args=["-m", "sciencediscovery_gateway.public_biomed_mcp"], env=env)
            async with stdio_client(program) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    yield session, origin, requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


async def invoke(session, tool, params, *, error=False):
    outcome = await session.call_tool(tool, params)
    output = "\n".join(item.text for item in outcome.content if item.type == "text")
    assert bool(outcome.isError) is error, output
    return output if error else json.loads(output)


class LiteratureMetadataProcessTest(unittest.IsolatedAsyncioTestCase):
    async def test_pubmed_search_forms_a_second_request_for_only_valid_requested_ids(self):
        async with literature(search_results("101", "invalid", "102", "103"), summaries()) as (client, _, calls):
            query = 'precision + "calibration λ"'
            result = await invoke(client, "pubmed_search", {"query": query, "limit": 2})
            self.assertEqual([row["identifier"] for row in result["records"]], ["101", "102"])
            self.assertEqual([(path, params) for path, params, _ in calls], [
                ("/index", {"db": ["pubmed"], "retmax": ["2"], "retmode": ["json"], "term": [query]}),
                ("/summary", {"db": ["pubmed"], "id": ["101,102"], "retmode": ["json"]}),
            ])

    async def test_pubmed_summary_normalizes_title_author_and_year_without_claiming_an_abstract(self):
        item = {"title": "  Calibration\n standard μ  ", "authors": [{"name": " A.  Analyst "}, {"name": ""}, "unknown"],
                "pubdate": "March 2024"}
        async with literature(search_results("210"), summaries(**{"210": item})) as (client, _, _):
            result = await invoke(client, "pubmed_search", {"query": "calibration"})
            record, = result["records"]
            self.assertEqual(record["title"], "Calibration standard μ")
            self.assertEqual(record["authors"], ["A. Analyst"])
            self.assertEqual(record["year"], "2024")
            self.assertEqual(record["contentScope"], "metadata")
            self.assertNotIn("abstract", record)
            self.assertFalse(record["fullTextRetrieved"])
            self.assertEqual(record["primaryCitation"]["url"], "https://literature.example.test/pmid/210")

    async def test_pubmed_missing_summary_preserves_search_order_and_marks_undated_metadata(self):
        async with literature(search_results("620", "619"),
                              summaries(**{"619": {"title": "Second search result", "pubdate": "undated"}})) as (client, _, _):
            records = (await invoke(client, "pubmed_search", {"query": "weather logger"}))["records"]
            self.assertEqual([row["title"] for row in records], ["PubMed 620", "Second search result"])
            self.assertEqual(records[0]["structuredData"], {})
            self.assertNotIn("year", records[1])

    async def test_pubmed_upper_refresh_window_is_enforced_on_the_actual_outbound_query(self):
        async with literature(search_results("200"), summaries()) as (client, _, calls):
            result = await invoke(client, "pubmed_search", {"query": "calibrated sensors", "limit": 40})
            self.assertEqual(calls[0][1]["retmax"], ["25"])
            self.assertEqual(len(result["records"]), 1)
            self.assertEqual(calls[1][1]["id"], ["200"])

    async def test_filtered_out_search_results_never_open_the_summary_endpoint(self):
        async with literature(search_results("id-missing", "5000000000", "")) as (client, _, calls):
            receipt = await invoke(client, "pubmed_search", {"query": "historical calibrations"})
            self.assertEqual(receipt["records"], [])
            self.assertEqual(receipt["warnings"], [])
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0][0], "/index")

    async def test_failed_pubmed_summary_does_not_poison_later_search_on_the_same_mcp_process(self):
        async with literature(search_results("881"), response_json({"error": "upstream unavailable"}, 503),
                              search_results("882"), summaries(**{"882": {"title": "Recovered index record"}})) as (client, _, calls):
            error = await invoke(client, "pubmed_search", {"query": "instrument status"}, error=True)
            self.assertIn("503", error)
            recovered = await invoke(client, "pubmed_search", {"query": "instrument retry"})
            self.assertEqual([row["title"] for row in recovered["records"]], ["Recovered index record"])
            self.assertEqual([row[0] for row in calls], ["/index", "/summary", "/index", "/summary"])

    async def test_europe_search_uses_pmc_article_identity_when_the_record_has_two_public_ids(self):
        row = {"pmcid": " pmc900 ", "id": "110", "source": "med", "title": "Sampling equipment",
               "authorString": "A. Coder, , B. Analyst", "abstractText": "A  numerical\n result.",
               "firstPublicationDate": "2025-10-02"}
        async with literature(europe_results(row)) as (client, _, calls):
            result = await invoke(client, "europe-pmc_search", {"query": 'instrument AND TITLE:"λ"', "limit": 2})
            record, = result["records"]
            self.assertEqual(record["identifier"], "PMC900")
            self.assertEqual(record["url"], "https://literature.example.test/pmc/PMC900")
            self.assertEqual(record["abstract"], "A numerical result.")
            self.assertEqual(record["authors"], ["A. Coder", "B. Analyst"])
            self.assertEqual(record["contentScope"], "abstract")
            self.assertEqual(calls[0][1], {"format": ["json"], "pageSize": ["2"],
                                          "query": ['instrument AND TITLE:"λ"'], "resultType": ["core"]})

    async def test_europe_search_skips_missing_id_and_keeps_non_pmc_source_article_without_full_text(self):
        async with literature(europe_results({"title": "Missing ID"}, {"id": "910", "source": " agr ", "abstractText": " "})) as (client, _, _):
            output = await invoke(client, "europe-pmc_search", {"query": "instrument housing"})
            row, = output["records"]
            self.assertEqual(row["title"], "Europe PMC 910")
            self.assertEqual(row["url"], "https://literature.example.test/AGR/910")
            self.assertEqual(row["contentScope"], "metadata")
            self.assertFalse(row["fullTextRetrieved"])
            self.assertNotIn("abstract", row)

    async def test_europe_metadata_retains_the_original_supplier_fields_and_reports_no_full_text(self):
        data = {"id": "111", "title": "Saturation control", "isOpenAccess": "Y",
                "fullTextUrlList": {"fullTextUrl": [{"url": "https://collection.example.test/paper.pdf"}]}}
        async with literature(europe_results(data)) as (client, _, calls):
            row, = (await invoke(client, "europe-pmc_search", {"query": "saturation"}))["records"]
            self.assertEqual(row["structuredData"], data)
            self.assertEqual(row["url"], "https://literature.example.test/MED/111")
            self.assertFalse(row["fullTextRetrieved"])
            self.assertEqual([call[0] for call in calls], ["/europe"])

    async def test_pmc_candidate_resolves_original_pubmed_identity_and_uses_the_highest_integer_package_version(self):
        async with literature(linked_pmc("123"), bucket_page(["PMC123.2/PMC123.2.pdf", "PMC123.10/PMC123.10.pdf",
                              "PMC123.20/supplement.pdf", "PMC1230.99/PMC1230.99.pdf"])) as (client, origin, calls):
            result = await invoke(client, "pubmed_prepare_paper_download", {"identifier": " 971 "})
            artifact, = result["artifacts"]
            self.assertEqual(artifact["sourceUrl"], origin + "/packages/PMC123.10/PMC123.10.pdf")
            self.assertEqual(artifact["sourceRecordId"], "971")
            self.assertEqual(artifact["logicalName"], "pubmed-971-PMC123.pdf")
            self.assertEqual(result["records"], [])
            self.assertIn("has not been downloaded", result["warnings"][0])
            self.assertEqual([entry[0] for entry in calls], ["/links", "/packages/"])
            self.assertEqual(calls[0][1]["id"], ["971"])
            self.assertEqual(calls[1][1]["prefix"], ["PMC123."])

    async def test_pmc_bucket_continuation_survives_reserved_characters_on_the_actual_http_wire(self):
        continuation = "offset/+ measurement?"
        async with literature(bucket_page(["PMC901.1/PMC901.1.pdf"], truncated=True, token=continuation),
                              bucket_page(["PMC901.3/PMC901.3.pdf"])) as (client, origin, calls):
            result = await invoke(client, "europe-pmc_prepare_paper_download", {"identifier": " pmc901 "})
            self.assertEqual(result["artifacts"][0]["sourceUrl"], origin + "/packages/PMC901.3/PMC901.3.pdf")
            self.assertEqual(calls[0][1], {"list-type": ["2"], "max-keys": ["40"], "prefix": ["PMC901."]})
            self.assertEqual(calls[1][1]["continuation-token"], [continuation])
            self.assertTrue(all(call[2] == "application/xml" for call in calls))

    async def test_missing_pmc_link_returns_a_record_diagnostic_without_querying_the_bucket(self):
        async with literature(xml("<links/>")) as (client, _, calls):
            result = await invoke(client, "pubmed_prepare_paper_download", {"identifier": "500"}, error=True)
            self.assertIn("PubMed 500 has no linked open-access PMC record", result)
            self.assertEqual([call[0] for call in calls], ["/links"])

    async def test_fixed_package_endpoint_not_found_is_reported_separately_from_a_record_without_a_pdf(self):
        async with literature(xml("", 404), bucket_page(["PMC777.1/supplement.pdf"])) as (client, _, calls):
            outage = await invoke(client, "europe-pmc_prepare_paper_download", {"identifier": "PMC777"}, error=True)
            empty = await invoke(client, "europe-pmc_prepare_paper_download", {"identifier": "PMC777"}, error=True)
            self.assertIn("404", outage)
            self.assertIn("does not provide a PDF", empty)
            self.assertEqual([call[0] for call in calls], ["/packages/", "/packages/"])

    async def test_a_truncated_package_response_without_token_refuses_to_choose_even_a_visible_pdf(self):
        async with literature(bucket_page(["PMC400.1/PMC400.1.pdf"], truncated=True)) as (client, _, calls):
            failure = await invoke(client, "europe-pmc_prepare_paper_download", {"identifier": "PMC400"}, error=True)
            self.assertIn("truncated without a continuation token", failure)
            self.assertEqual([call[0] for call in calls], ["/packages/"])

    async def test_identifier_validation_stops_a_request_with_the_wrong_source_before_http_dispatch(self):
        async with literature() as (client, _, calls):
            error = await invoke(client, "pubmed_prepare_paper_download", {"identifier": "PMC321"}, error=True)
            self.assertIn("requires a PMID", error)
            self.assertEqual(calls, [])


class PreprintMetadataProcessTest(unittest.IsolatedAsyncioTestCase):
    async def test_preprint_one_day_uses_the_same_utc_start_and_end_and_preserves_the_category(self):
        before = datetime.now(UTC).date().isoformat()
        category = "measurement + numerical analysis"
        async with literature(preprints(total=0)) as (client, _, calls):
            result = await invoke(client, "medrxiv_search_preprints", {"query": "calibration", "days": 1, "category": category})
            after = datetime.now(UTC).date().isoformat()
            self.assertEqual(len(calls), 1)
            path, query, accept = calls[0]
            _, _, server, start, end, cursor = path.split("/")
            self.assertEqual((server, start, cursor), ("medrxiv", end, "0"))
            self.assertIn(end, {before, after})
            self.assertEqual(query, {"category": [category]})
            self.assertEqual(accept, "application/json")
            self.assertIn(f"no preprints published between {start} to {end}", result["warnings"][0])

    async def test_preprint_matching_terms_can_appear_in_separate_metadata_fields_without_promoting_peer_review_status(self):
        selected = preprint("10.1101/owned.alpha", "3", title="Calibration assessment", abstract="Sparse quadrature results.",
                            authors=" A. Analyst ; ; Z. Reviewer ")
        excluded = preprint("10.1101/owned.beta", title="Calibration only", abstract="A separate report.")
        async with literature(preprints(selected, excluded, total=2)) as (client, _, calls):
            result = await invoke(client, "biorxiv_search_preprints", {"query": "SPARSE calibration"})
            record, = result["records"]
            self.assertEqual(record["identifier"], selected["doi"])
            self.assertEqual(record["authors"], ["A. Analyst", "Z. Reviewer"])
            self.assertEqual(record["abstract"], "Sparse quadrature results.")
            self.assertEqual(record["primaryCitation"]["role"], "preprint")
            self.assertIn("has not completed peer review", record["warnings"][0])
            self.assertFalse(record["fullTextRetrieved"])
            self.assertTrue(record["primaryCitation"]["url"].endswith("10.1101/owned.alphav3"))
            self.assertEqual(len(calls), 1)

    async def test_preprint_newest_window_is_fetched_on_the_wire_and_the_limit_excludes_an_older_matching_record(self):
        oldest = preprint("10.1101/owned.older")
        selected = preprint("10.1101/owned.newer")
        async with literature(preprints(oldest, total="61"), preprints(selected, total="61")) as (client, _, calls):
            result = await invoke(client, "biorxiv_search_preprints", {"query": "calibration", "limit": 1})
            self.assertEqual([record["identifier"] for record in result["records"]], [selected["doi"]])
            self.assertEqual([path.rsplit("/", 1)[-1] for path, _, _ in calls], ["0", "31"])
            self.assertTrue(all(not query for _, query, _ in calls))
            self.assertIn("Scanned 1 of 61", result["warnings"][0])

    async def test_preprint_overlapping_offsets_reuse_the_oldest_probe_and_keep_the_newest_duplicate(self):
        oldest = [preprint(f"10.1101/owned.other{index}", title="Unrelated measure") for index in range(30)]
        oldest[2] = preprint("10.1101/owned.unique-old")
        oldest[-1] = preprint("10.1101/owned.repeat", "1")
        newest = [*oldest[1:], preprint("10.1101/owned.repeat", "4")]
        async with literature(preprints(*oldest, total=31), preprints(*newest, total=31)) as (client, _, calls):
            result = await invoke(client, "biorxiv_search_preprints", {"query": "calibration", "limit": 5})
            self.assertEqual([row["identifier"] for row in result["records"]], ["10.1101/owned.repeat", "10.1101/owned.unique-old"])
            self.assertTrue(result["records"][0]["primaryCitation"]["url"].endswith("owned.repeatv4"))
            self.assertIn("Scanned 31 of 31", result["warnings"][0])
            self.assertEqual([path.rsplit("/", 1)[-1] for path, _, _ in calls], ["0", "1"])

    async def test_preprint_absent_total_marks_the_fallback_scan_and_does_not_invent_a_second_offset(self):
        row = preprint("10.1101/owned.only")
        async with literature(preprints(row, total="unknown")) as (client, _, calls):
            result = await invoke(client, "medrxiv_search_preprints", {"query": "calibration", "limit": 2})
            self.assertEqual(result["records"][0]["identifier"], row["doi"])
            self.assertIn("did not report a total", result["warnings"][0])
            self.assertIn("oldest first", result["warnings"][0])
            self.assertEqual([path.rsplit("/", 1)[-1] for path, _, _ in calls], ["0"])

    async def test_preprint_provider_rejection_is_distinguishable_from_a_true_empty_window_on_one_mcp_session(self):
        async with literature(preprints(status="Category not supported"), preprints(status="No posts found")) as (client, _, calls):
            failure = await invoke(client, "biorxiv_search_preprints", {"query": "calibration", "category": "unsupported"}, error=True)
            self.assertIn("biorxiv rejected the preprint request: Category not supported", failure)
            result = await invoke(client, "biorxiv_search_preprints", {"query": "calibration"})
            self.assertEqual(result["records"], [])
            self.assertIn("no preprints published", result["warnings"][0])
            self.assertEqual([query for _, query, _ in calls], [{"category": ["unsupported"]}, {}])

    async def test_preprint_empty_response_retries_the_same_page_and_recovers(self):
        record = preprint("10.1101/owned.recovered")
        async with literature(Response(b"", "application/json"), preprints(record, total=1)) as (client, _, calls):
            result = await invoke(client, "biorxiv_search_preprints", {"query": "calibration"})
            self.assertEqual([row["identifier"] for row in result["records"]], [record["doi"]])
            self.assertEqual(len(calls), 2)
            self.assertEqual(calls[0], calls[1])

    async def test_preprint_invalid_json_stays_a_typed_failure_after_one_retry(self):
        invalid = Response(b"<html>private diagnostic</html>", "text/html")
        async with literature(invalid, invalid) as (client, _, calls):
            result = await client.call_tool("biorxiv_search_preprints", {"query": "calibration"})
            self.assertTrue(result.isError)
            self.assertEqual(len(calls), 2)
            self.assertEqual(calls[0], calls[1])
            self.assertEqual(result.structuredContent["kind"], "provider")
            self.assertEqual(result.structuredContent["failureKind"], "invalid-json")
            self.assertEqual(result.structuredContent["toolId"], "biorxiv_search_preprints")
            self.assertEqual(result.structuredContent["phase"], "response")
            self.assertNotIn("private diagnostic", str(result))

    async def test_preprint_disconnected_probe_reconnects_once_using_the_same_range_and_returns_its_records(self):
        incomplete = Response(b'{"messages":', "application/json", declared_bytes=100)
        recovered = preprint("10.1101/owned.reconnected")
        async with literature(incomplete, preprints(recovered, total=1)) as (client, _, calls):
            result = await invoke(client, "biorxiv_search_preprints", {"query": "calibration"})
            self.assertEqual([record["identifier"] for record in result["records"]], [recovered["doi"]])
            self.assertEqual(len(calls), 2)
            self.assertEqual(calls[0], calls[1])

    async def test_preprint_blank_query_is_rejected_before_a_range_request_and_the_client_can_retry(self):
        async with literature(preprints(total=0)) as (client, _, calls):
            error = await invoke(client, "medrxiv_search_preprints", {"query": "  "}, error=True)
            self.assertIn("query must not be empty", error)
            self.assertEqual(calls, [])
            self.assertEqual((await invoke(client, "medrxiv_search_preprints", {"query": "calibration"}))["records"], [])
            self.assertEqual(len(calls), 1)

    async def test_preprint_doi_lookup_keeps_all_returned_versions_and_escapes_reserved_doi_characters(self):
        doi = "10.1101/owned+measure"
        async with literature(preprints(preprint(doi, "2"), preprint(doi, "10"))) as (client, _, calls):
            result = await invoke(client, "medrxiv_lookup_doi", {"doi": doi})
            self.assertEqual([record["identifier"] for record in result["records"]], [doi, doi])
            self.assertEqual([record["primaryCitation"]["url"] for record in result["records"]], [
                f"https://literature.example.test/medrxiv/article/{doi}v2", f"https://literature.example.test/medrxiv/article/{doi}v10",
            ])
            self.assertEqual(calls, [("/preprints/medrxiv/doi/10.1101/owned%2Bmeasure", {}, "application/json")])

    async def test_preprint_download_chooses_the_highest_numeric_version_without_fetching_candidate_bytes(self):
        doi = "10.1101/owned.versioned"
        async with literature(preprints(preprint(doi, "2"), preprint(doi, "10"), preprint(doi, "unknown"))) as (client, _, calls):
            result = await invoke(client, "biorxiv_prepare_paper_download", {"doi": f"  {doi} "})
            artifact, = result["artifacts"]
            self.assertEqual(artifact["sourceUrl"], f"https://literature.example.test/biorxiv/file/{doi}v10.pdf")
            self.assertEqual(artifact["id"], f"biorxiv:{doi}:v10:pdf")
            self.assertEqual(artifact["logicalName"], "biorxiv-10.1101_owned.versioned-v10.pdf")
            self.assertIn("has not been downloaded", result["warnings"][0])
            self.assertEqual([path for path, _, _ in calls], [f"/preprints/biorxiv/doi/{doi}"])

    async def test_preprint_explicit_old_version_is_preserved_after_a_failure_for_an_unavailable_version(self):
        doi = "10.1101/owned.history"
        metadata = preprints(preprint(doi, "1"), preprint(doi, "5"))
        async with literature(metadata, metadata) as (client, _, calls):
            error = await invoke(client, "medrxiv_prepare_paper_download", {"doi": doi, "version": 3}, error=True)
            self.assertIn("does not provide version 3", error)
            result = await invoke(client, "medrxiv_prepare_paper_download", {"doi": doi, "version": 1})
            self.assertEqual(result["artifacts"][0]["sourceUrl"], f"https://literature.example.test/medrxiv/file/{doi}v1.pdf")
            self.assertEqual([path for path, _, _ in calls], [f"/preprints/medrxiv/doi/{doi}"] * 2)

    async def test_preprint_missing_doi_metadata_has_a_record_error_without_a_pdf_request(self):
        doi = "10.1101/owned.missing"
        async with literature(preprints(total=0)) as (client, _, calls):
            failure = await invoke(client, "biorxiv_prepare_paper_download", {"doi": doi}, error=True)
            self.assertIn(f"biorxiv did not return a record for {doi}", failure)
            self.assertEqual([path for path, _, _ in calls], [f"/preprints/biorxiv/doi/{doi}"])

    async def test_europe_pmc_batch_queries_with_compact_detail_and_offset(self):
        row_a = {"pmcid": "PMC101", "id": "101", "source": "PMC", "title": "Study A",
                 "authorString": "A. One", "pubYear": "2024", "journalTitle": "J A",
                 "abstractText": "Abstract A"}
        row_b = {"pmcid": "PMC102", "id": "102", "source": "PMC", "title": "Study B",
                 "authorString": "B. Two", "pubYear": "2025", "journalTitle": "J B",
                 "abstractText": "Abstract B"}
        async with literature(
            response_json({"hitCount": 10, "resultList": {"result": [row_a]}}),
            response_json({"hitCount": 10, "resultList": {"result": [row_b]}}),
        ) as (client, _, calls):
            result = await invoke(client, "europe-pmc_search", {
                "queries": ["brca1", "tp53"],
                "limit": 1,
                "offset": 1,
                "detail": "compact",
            })
            self.assertTrue(result["data"]["batch"])
            self.assertEqual(result["data"]["detail"], "compact")
            self.assertEqual([g["query"] for g in result["data"]["groups"]], ["brca1", "tp53"])
            self.assertEqual(len(result["records"]), 2)
            self.assertTrue(all("abstract" not in r for r in result["records"]))
            self.assertTrue(all(params["resultType"] == ["lite"] and params["page"] == ["2"] for _, params, _ in calls))

    async def test_all_failed_batch_search_returns_mcp_tool_error(self):
        async with literature(
            response_json({"error": "rate limited"}, 429),
            response_json({"error": "rate limited"}, 429),
        ) as (client, _, _):
            error = await invoke(client, "europe-pmc_search", {"queries": ["brca1", "tp53"]}, error=True)
            metadata = json.loads(error.split("SOURCE_HTTP_ERROR:", 1)[1])
            self.assertEqual(metadata["statusCode"], 429)
