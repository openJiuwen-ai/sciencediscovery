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

from __future__ import annotations

import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))

import asyncio
import json
import os
import re
import socket
import socketserver
import ssl
import tempfile
import threading
import time
import unittest
from contextlib import contextmanager
from datetime import UTC, date, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, patch

import httpx
from certifi import where as certifi_where

from sciencediscovery_gateway.http_errors import structured_failure
from sciencediscovery_gateway.public_biomed_mcp import (
    _PROVIDER_RATE_LIMITS,
    SERVER,
    _arxiv_get_paper,
    _arxiv_search,
    _get_text,
    _pdb_entry,
    _raise_for_status,
    _run_batch_search,
    _europe_pmc_search,
    _pmc_pdf_candidate,
    _preprint_prepare_pdf,
    _preprint_search,
    _pubmed_search,
    chembl_search_molecules,
    chembl_search_targets,
    chembl_similarity_search,
    clinvar_search_variants,
    ensembl_lookup_gene,
    geo_search_studies,
    pdb_lookup_structure,
    reactome_lookup_pathway,
)


PROXY_ENV_NAMES = (
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy",
)


class _RecordingHandler(BaseHTTPRequestHandler):
    """Answers both origin-form and forward-proxy absolute-form requests."""

    def do_GET(self) -> None:  # noqa: N802 - http.server naming
        self.server.seen.append(self.path)  # type: ignore[attr-defined]
        body = json.dumps({"struct": {"title": "CRAMBIN"}}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args: object) -> None:
        return


@contextmanager
def _recording_server():
    server = ThreadingHTTPServer(("127.0.0.1", 0), _RecordingHandler)
    server.seen = []  # type: ignore[attr-defined]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


@contextmanager
def _proxy_environment(**overrides: str):
    """Replace the whole proxy environment, the way the MCP control plane does
    when it spawns this server under a resolved policy."""
    with patch.dict(os.environ, {}, clear=False):
        for name in PROXY_ENV_NAMES:
            os.environ.pop(name, None)
        os.environ.update(overrides)
        yield


def _receive_exactly(connection: socket.socket, count: int) -> bytes:
    chunks = b""
    while len(chunks) < count:
        chunk = connection.recv(count - len(chunks))
        if not chunk:
            raise ConnectionError("SOCKS5 peer closed mid-message")
        chunks += chunk
    return chunks


def _relay(source: socket.socket, destination: socket.socket) -> None:
    try:
        while True:
            chunk = source.recv(65536)
            if not chunk:
                break
            destination.sendall(chunk)
    except OSError:
        pass
    finally:
        try:
            destination.shutdown(socket.SHUT_WR)
        except OSError:
            pass


class _Socks5Handler(socketserver.BaseRequestHandler):
    """Minimal RFC 1928 CONNECT with no authentication, tunnelling to one origin.

    Only the domain address type is accepted, which is what a correctly wired
    client sends: the hostname is resolved by the proxy, not locally.
    """

    def handle(self) -> None:
        connection = self.request
        greeting = _receive_exactly(connection, 2)
        _receive_exactly(connection, greeting[1])
        connection.sendall(bytes([0x05, 0x00]))

        header = _receive_exactly(connection, 4)
        if header[1] != 0x01 or header[3] != 0x03:
            connection.sendall(bytes([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            return
        length = _receive_exactly(connection, 1)[0]
        host = _receive_exactly(connection, length).decode("utf-8")
        port = int.from_bytes(_receive_exactly(connection, 2), "big")
        self.server.targets.append(f"{host}:{port}")  # type: ignore[attr-defined]
        connection.sendall(bytes([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))

        with socket.create_connection(self.server.upstream) as upstream:  # type: ignore[attr-defined]
            outbound = threading.Thread(target=_relay, args=(connection, upstream), daemon=True)
            outbound.start()
            _relay(upstream, connection)
            outbound.join(timeout=5)

    def handle_error(self, *args: object) -> None:
        return


@contextmanager
def _socks5_proxy(upstream: tuple[str, int]):
    server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), _Socks5Handler)
    server.daemon_threads = True
    server.targets = []  # type: ignore[attr-defined]
    server.upstream = upstream  # type: ignore[attr-defined]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


class PdbProxyEnvironmentTests(unittest.IsolatedAsyncioTestCase):
    """The Node control plane hands this process a proxy only through the
    environment, so the bundled HTTP clients must keep honouring it. Node's own
    half of the same contract is pinned in
    `services/api/src/mcp/pdb-proxy.test.ts`."""

    async def test_pdb_metadata_request_goes_through_the_injected_proxy(self) -> None:
        with _recording_server() as proxy:
            port = proxy.server_address[1]
            with _proxy_environment(HTTP_PROXY=f"http://127.0.0.1:{port}"):
                with patch(
                    "sciencediscovery_gateway.public_biomed_mcp.format_external_url",
                    return_value="http://data.rcsb.org/rest/v1/core/entry/1CRN",
                ):
                    entry = await _pdb_entry("1crn")
            self.assertEqual(entry["struct"]["title"], "CRAMBIN")
            # Absolute-form request target: the metadata hop crossed the proxy.
            self.assertEqual(proxy.seen, ["http://data.rcsb.org/rest/v1/core/entry/1CRN"])

    async def test_pdb_metadata_request_goes_through_a_socks5_proxy(self) -> None:
        """SOCKS5 needs httpx's `socks` extra; without socksio httpx raises while
        building the client and the request never reaches the proxy."""
        with _recording_server() as origin:
            with _socks5_proxy(("127.0.0.1", origin.server_address[1])) as proxy:
                port = proxy.server_address[1]
                with _proxy_environment(HTTP_PROXY=f"socks5://127.0.0.1:{port}"):
                    with patch(
                        "sciencediscovery_gateway.public_biomed_mcp.format_external_url",
                        return_value="http://data.rcsb.org/rest/v1/core/entry/1CRN",
                    ):
                        entry = await _pdb_entry("1crn")
                self.assertEqual(entry["struct"]["title"], "CRAMBIN")
                # The proxy, not this process, resolved the RCSB hostname.
                self.assertEqual(proxy.targets, ["data.rcsb.org:80"])
            self.assertEqual(origin.seen, ["/rest/v1/core/entry/1CRN"])

    async def test_pdb_metadata_request_stays_direct_without_a_proxy(self) -> None:
        with _recording_server() as proxy, _recording_server() as origin:
            origin_port = origin.server_address[1]
            with _proxy_environment():
                with patch(
                    "sciencediscovery_gateway.public_biomed_mcp.format_external_url",
                    return_value=f"http://127.0.0.1:{origin_port}/rest/v1/core/entry/1CRN",
                ):
                    await _pdb_entry("1CRN")
            self.assertEqual(origin.seen, ["/rest/v1/core/entry/1CRN"])
            self.assertEqual(proxy.seen, [])


class PublicBiomedMcpTests(unittest.IsolatedAsyncioTestCase):
    async def test_biorxiv_and_medrxiv_fixtures_preserve_source_and_pdf_host(self) -> None:
        for source in ("biorxiv", "medrxiv"):
            payload = {"collection": [{
                "abstract": "A bounded abstract",
                "authors": "A. Author; B. Author",
                "date": "2026-01-01",
                "doi": "10.1101/2026.01.01.123456",
                "title": f"{source} result",
                "version": "2",
            }]}
            with patch(
                "sciencediscovery_gateway.public_biomed_mcp._get_json",
                new=AsyncMock(return_value=payload),
            ):
                search = await _preprint_search(source, "bounded", 30, 5, None)
                prepared = await _preprint_prepare_pdf(source, "10.1101/2026.01.01.123456", None)
            self.assertEqual(search["sourceId"], source)
            self.assertEqual(search["records"][0]["source"], source)
            self.assertEqual(prepared["artifacts"][0]["sourceId"], source)
            self.assertTrue(
                prepared["artifacts"][0]["sourceUrl"].startswith(f"https://www.{source}.org/")
            )

    async def test_chembl_molecule_search_prefers_the_indexed_name_filter(self) -> None:
        calls: list[tuple[str, dict[str, str]]] = []

        async def fake_get_json(url: str, *, params=None, client=None, fixed_endpoint=False):
            calls.append((url, dict(params or {})))
            # `__iexact` answers, so the slower full-text endpoint must not run.
            return {"molecules": [{"molecule_chembl_id": "CHEMBL25", "pref_name": "ASPIRIN"}]}

        with patch("sciencediscovery_gateway.public_biomed_mcp._get_json", new=fake_get_json):
            result = await chembl_search_molecules("aspirin", 1)
        self.assertEqual(len(calls), 1)
        self.assertTrue(calls[0][0].endswith("/molecule.json"))
        self.assertEqual(calls[0][1]["pref_name__iexact"], "aspirin")
        self.assertEqual(calls[0][1]["limit"], 1)
        self.assertEqual(result["records"][0]["identifier"], "CHEMBL25")

    async def test_chembl_molecule_search_falls_back_to_full_text(self) -> None:
        urls: list[str] = []

        async def fake_get_json(url: str, *, params=None, client=None, fixed_endpoint=False):
            urls.append(url)
            if url.endswith("/molecule.json"):
                return {"molecules": []}
            return {"molecules": [{"molecule_chembl_id": "CHEMBL9", "pref_name": "Lysine acetylsalicylate"}]}

        with patch("sciencediscovery_gateway.public_biomed_mcp._get_json", new=fake_get_json):
            result = await chembl_search_molecules("acetylsalicylic acid", 1)
        self.assertTrue(any(url.endswith("/molecule.json") for url in urls))
        self.assertTrue(any("/search.json" in url for url in urls))
        self.assertEqual(result["records"][0]["identifier"], "CHEMBL9")

    async def test_chembl_retries_one_transient_500(self) -> None:
        attempts = {"count": 0}

        async def fake_get_json(url: str, *, params=None, client=None, fixed_endpoint=False):
            attempts["count"] += 1
            if attempts["count"] == 1:
                raise RuntimeError(
                    "HTTP 500 from https://www.ebi.ac.uk SOURCE_HTTP_ERROR:"
                    '{"statusCode":500,"endpoint":"https://www.ebi.ac.uk","failureScope":"unknown"}'
                )
            return {"molecules": [{"molecule_chembl_id": "CHEMBL25", "pref_name": "ASPIRIN"}]}

        with patch("sciencediscovery_gateway.public_biomed_mcp._get_json", new=fake_get_json), \
                patch("sciencediscovery_gateway.public_biomed_mcp.asyncio.sleep", new=AsyncMock()):
            result = await chembl_search_molecules("aspirin", 1)
        self.assertEqual(attempts["count"], 2)
        self.assertEqual(result["records"][0]["identifier"], "CHEMBL25")

    async def test_chembl_does_not_retry_a_permanent_refusal(self) -> None:
        attempts = {"count": 0}

        async def fake_get_json(url: str, *, params=None, client=None, fixed_endpoint=False):
            attempts["count"] += 1
            raise RuntimeError(
                "HTTP 404 from https://www.ebi.ac.uk SOURCE_HTTP_ERROR:"
                '{"statusCode":404,"endpoint":"https://www.ebi.ac.uk","failureScope":"unknown"}'
            )

        with patch("sciencediscovery_gateway.public_biomed_mcp._get_json", new=fake_get_json):
            with self.assertRaises(RuntimeError):
                await chembl_search_molecules("aspirin", 1)
        self.assertEqual(attempts["count"], 1)

    async def test_preprint_prepare_accepts_both_minted_doi_prefixes(self) -> None:
        for source in ("biorxiv", "medrxiv"):
            for doi in ("10.1101/2026.01.01.123456", "10.64898/2026.11.30.26369252"):
                payload = {"collection": [{
                    "date": "2026-11-30", "doi": doi, "title": f"{source} {doi}", "version": "2",
                }]}
                with patch(
                    "sciencediscovery_gateway.public_biomed_mcp._get_json",
                    new=AsyncMock(return_value=payload),
                ):
                    prepared = await _preprint_prepare_pdf(source, doi, None)
                artifact = prepared["artifacts"][0]
                self.assertEqual(artifact["sourceId"], source)
                self.assertEqual(artifact["sourceRecordId"], doi)
                self.assertEqual(
                    artifact["sourceUrl"],
                    f"https://www.{source}.org/content/{doi}v2.full.pdf",
                )

    async def test_preprint_prepare_rejects_an_unregistered_doi_prefix(self) -> None:
        for doi in ("10.64899/2026.11.30.26369252", "10.1000/xyz", "doi:10.64898/2026.11.30.26369252"):
            with self.assertRaises(ValueError) as caught:
                await _preprint_prepare_pdf("medrxiv", doi, None)
            self.assertIn("10.64898/", str(caught.exception))

    async def test_preprint_search_requests_a_dated_range_from_the_newest_offset(self) -> None:
        calls: list[tuple[str, dict[str, str] | None]] = []
        pages = {
            # 61 records => the newest 30 start at offset 31.
            0: {"messages": [{"status": "ok", "total": 61}], "collection": []},
            1: {"messages": [{"status": "ok", "total": 61}], "collection": []},
            31: {
                "messages": [{"status": "ok", "total": 61}],
                "collection": [{
                    "abstract": "Liver abstract",
                    "authors": "A. Author",
                    "date": "2026-01-01",
                    "doi": "10.1101/2026.01.01.123456",
                    "title": "Liver preprint",
                    "version": "1",
                }],
            },
        }

        async def fake_get_json(url: str, *, params=None, client=None):
            calls.append((url, params))
            return pages[int(url.rsplit("/", 2)[1])]

        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(side_effect=fake_get_json),
        ):
            result = await _preprint_search("biorxiv", "liver", 30, 5, "immunology")

        pattern = re.compile(
            r"https://api\.biorxiv\.org/details/biorxiv/(\d{4}-\d{2}-\d{2})/(\d{4}-\d{2}-\d{2})/(\d+)/json"
        )
        # Probe offset 0 first, then scan backwards from the newest offset.
        self.assertEqual([pattern.fullmatch(url).group(3) for url, _ in calls], ["0", "31", "1"])
        start_text, end_text, cursor = pattern.fullmatch(calls[0][0]).groups()
        self.assertEqual(cursor, "0")
        start, end = date.fromisoformat(start_text), date.fromisoformat(end_text)
        self.assertEqual(end, datetime.now(UTC).date())
        self.assertEqual((end - start) + timedelta(days=1), timedelta(days=30))
        self.assertEqual([params for _, params in calls], [{"category": "immunology"}] * 3)
        self.assertEqual([record["identifier"] for record in result["records"]], ["10.1101/2026.01.01.123456"])
        self.assertIn("Scanned 1 of 61 preprints", result["warnings"][0])

    async def test_preprint_search_surfaces_a_rejected_provider_request(self) -> None:
        rejected = {
            "messages": [{"status": "Both dates must be in yyyy-mm-dd format"}],
            "collection": [],
        }
        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(return_value=rejected),
        ):
            with self.assertRaisesRegex(RuntimeError, "Both dates must be in yyyy-mm-dd format"):
                await _preprint_search("biorxiv", "liver", 30, 5, None)

    async def test_preprint_search_names_a_missing_total_as_an_oldest_first_scan(self) -> None:
        payload = {"collection": [{
            "abstract": "Liver abstract",
            "authors": "A. Author",
            "date": "2026-01-01",
            "doi": "10.1101/2026.01.01.123456",
            "title": "Liver preprint",
            "version": "1",
        }]}
        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(return_value=payload),
        ):
            result = await _preprint_search("biorxiv", "liver", 30, 5, None)

        self.assertEqual(len(result["records"]), 1)
        self.assertIn("did not report a total", result["warnings"][0])
        self.assertIn("oldest first", result["warnings"][0])

    async def test_preprint_search_prefers_newest_records_and_skips_repeats(self) -> None:
        requested: list[int] = []
        total = 66

        def item(identifier: int) -> dict[str, str]:
            return {
                "abstract": "",
                "authors": "A. Author",
                "date": "2026-01-01",
                "doi": f"10.1101/2026.01.01.{identifier}",
                "title": f"Liver preprint {identifier}",
                "version": "1",
            }

        pages = {
            0: [item(0)],
            total - 30: [item(65)],
            # The window shifts while paging, so a record can reappear.
            total - 60: [item(65), item(30)],
        }

        async def fake_get_json(url: str, *, params=None, client=None):
            cursor = int(url.rsplit("/", 2)[1])
            requested.append(cursor)
            return {"messages": [{"status": "ok", "total": total}], "collection": pages[cursor]}

        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(side_effect=fake_get_json),
        ):
            result = await _preprint_search("biorxiv", "liver", 30, 2, None)

        self.assertEqual(requested, [0, total - 30, total - 60])
        self.assertEqual(
            [record["identifier"] for record in result["records"]],
            ["10.1101/2026.01.01.65", "10.1101/2026.01.01.30"],
        )

    async def test_preprint_search_caps_the_scan_length(self) -> None:
        requested: list[int] = []

        async def fake_get_json(url: str, *, params=None, client=None):
            cursor = int(url.rsplit("/", 2)[1])
            requested.append(cursor)
            return {"messages": [{"status": "ok", "total": 66376}], "collection": []}

        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(side_effect=fake_get_json),
        ):
            result = await _preprint_search("biorxiv", "liver", 365, 5, None)

        # The 20-page budget includes the probe, which is reused as the tail.
        self.assertEqual(len(requested), 20)
        self.assertEqual(requested.count(0), 1)
        self.assertEqual(requested[0], 0)
        self.assertEqual(requested[1], 66376 - 30)
        self.assertIn("Scanned 0 of 66376 preprints", result["warnings"][0])

    async def test_preprint_search_treats_an_empty_window_as_a_result(self) -> None:
        empty = {"messages": [{"status": "no posts found"}], "collection": []}
        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(return_value=empty),
        ):
            result = await _preprint_search("biorxiv", "liver", 1, 5, "zoology")

        self.assertEqual(result["records"], [])
        self.assertEqual(len(result["warnings"]), 1)
        self.assertIn("no preprints published between", result["warnings"][0])

    async def test_preprint_search_reuses_the_probe_as_the_oldest_page(self) -> None:
        requested: list[int] = []
        total = 100

        def page(cursor: int) -> dict[str, Any]:
            return {
                "messages": [{"status": "ok", "total": total}],
                "collection": [{
                    "abstract": "",
                    "authors": "A. Author",
                    "date": "2026-01-01",
                    "doi": f"10.1101/2026.01.01.{offset}",
                    "title": f"Preprint {offset}",
                    "version": "1",
                } for offset in range(cursor, min(cursor + 30, total))],
            }

        async def fake_get_json(url: str, *, params=None, client=None):
            cursor = int(url.rsplit("/", 2)[1])
            requested.append(cursor)
            return page(cursor)

        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(side_effect=fake_get_json),
        ):
            result = await _preprint_search("biorxiv", "preprint", 30, 1000, None)

        # Offsets 0..9 only exist on the probe page, and it is never fetched twice.
        self.assertEqual(requested, [0, 70, 40, 10])
        self.assertEqual(len(result["records"]), total)
        self.assertIn("Scanned 100 of 100 preprints", result["warnings"][0])

    async def test_preprint_search_stops_at_the_time_budget(self) -> None:
        requested: list[int] = []

        async def fake_get_json(url: str, *, params=None, client=None):
            cursor = int(url.rsplit("/", 2)[1])
            requested.append(cursor)
            if cursor:
                await asyncio.sleep(30)
            return {"messages": [{"status": "ok", "total": 66376}], "collection": []}

        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(side_effect=fake_get_json),
        ), patch("sciencediscovery_gateway.public_biomed_mcp._PREPRINT_SCAN_SECONDS", 0.5):
            result = await _preprint_search("biorxiv", "liver", 365, 5, None)

        # The probe answered; the scan pages did not, and are dropped.
        self.assertEqual(requested[0], 0)
        self.assertEqual(requested[1], 66376 - 30)
        self.assertIn("time budget", result["warnings"][0])
        self.assertIn("older matches may be missing", result["warnings"][0])

    async def test_preprint_search_reconnects_after_a_dropped_connection(self) -> None:
        attempts: list[int] = []

        async def fake_get_json(url: str, *, params=None, client=None):
            cursor = int(url.rsplit("/", 2)[1])
            attempts.append(cursor)
            if cursor and attempts.count(cursor) == 1:
                raise httpx.RemoteProtocolError("Server disconnected without sending a response.")
            return {"messages": [{"status": "ok", "total": 61}], "collection": [{
                "abstract": "",
                "authors": "A. Author",
                "date": "2026-01-01",
                "doi": "10.1101/2026.01.01.123456",
                "title": "Liver preprint",
                "version": "1",
            }] if cursor == 31 else []}

        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(side_effect=fake_get_json),
        ):
            result = await _preprint_search("biorxiv", "liver", 30, 5, None)

        # Each scan page is tried twice: the drop, then the reconnect.
        self.assertEqual(attempts, [0, 31, 31, 1, 1])
        self.assertEqual(len(result["records"]), 1)

    async def test_preprint_search_keeps_pages_that_answered_before_the_budget(self) -> None:
        total = 100

        def page(cursor: int) -> dict[str, Any]:
            return {
                "messages": [{"status": "ok", "total": total}],
                "collection": [{
                    "abstract": "",
                    "authors": "A. Author",
                    "date": "2026-01-01",
                    "doi": f"10.1101/2026.01.01.{cursor}",
                    # The newest page does not match, so the scan moves on.
                    "title": "Other" if cursor == 70 else "Preprint",
                    "version": "1",
                }],
            }

        async def fake_get_json(url: str, *, params=None, client=None):
            cursor = int(url.rsplit("/", 2)[1])
            if cursor not in (0, 70, 40):
                await asyncio.sleep(30)
            return page(cursor)

        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(side_effect=fake_get_json),
        ), patch("sciencediscovery_gateway.public_biomed_mcp._PREPRINT_SCAN_SECONDS", 0.5):
            result = await _preprint_search("biorxiv", "preprint", 30, 10, None)

        # Offset 40 answered inside the budget and is matched; offset 10 hangs
        # and is dropped, and the warning says the scan stopped early.
        self.assertEqual([record["identifier"] for record in result["records"]], ["10.1101/2026.01.01.40"])
        self.assertIn("time budget", result["warnings"][0])

    async def test_preprint_search_bounds_the_probe_by_the_budget(self) -> None:
        async def fake_get_json(url: str, *, params=None, client=None):
            await asyncio.sleep(30)
            return {"messages": [{"status": "ok", "total": 61}], "collection": []}

        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(side_effect=fake_get_json),
        ), patch("sciencediscovery_gateway.public_biomed_mcp._PREPRINT_SCAN_SECONDS", 0.2):
            result = await _preprint_search("biorxiv", "liver", 30, 5, None)

        self.assertEqual(result["records"], [])
        self.assertEqual(len(result["warnings"]), 1)
        self.assertIn("did not answer the first page", result["warnings"][0])
        self.assertIn("time budget", result["warnings"][0])

    async def test_preprint_search_fetches_scan_pages_concurrently(self) -> None:
        in_flight = 0
        peak = 0

        async def fake_get_json(url: str, *, params=None, client=None):
            nonlocal in_flight, peak
            cursor = int(url.rsplit("/", 2)[1])
            if cursor == 0:
                return {"messages": [{"status": "ok", "total": 66376}], "collection": []}
            in_flight += 1
            peak = max(peak, in_flight)
            await asyncio.sleep(0.01)
            in_flight -= 1
            return {"messages": [{"status": "ok", "total": 66376}], "collection": []}

        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(side_effect=fake_get_json),
        ):
            await _preprint_search("biorxiv", "liver", 365, 5, None)

        self.assertGreaterEqual(peak, 2)

    async def test_server_registers_the_complete_manifest_tool_set(self) -> None:
        actual = {tool.name for tool in await SERVER.list_tools()}
        self.assertEqual(actual, {
            "arxiv_get_paper", "arxiv_prepare_paper_download", "arxiv_search",
            "biorxiv_lookup_doi", "biorxiv_prepare_paper_download", "biorxiv_search_preprints",
            "chembl_search_activities", "chembl_search_molecules", "chembl_search_targets",
            "chembl_similarity_search",
            "clinvar_get_assertions", "clinvar_lookup_accession", "clinvar_search_variants",
            "ensembl_lookup_gene", "ensembl_lookup_transcript", "ensembl_overlap_region",
            "ensembl_variant_consequence",
            "europe-pmc_prepare_paper_download", "europe-pmc_search",
            "geo_list_files", "geo_lookup_accession", "geo_prepare_dataset_download", "geo_search_studies",
            "medrxiv_lookup_doi", "medrxiv_prepare_paper_download", "medrxiv_search_preprints",
            "pdb_lookup_structure", "pdb_prepare_structure_download", "pdb_search_structures",
            "pubmed_prepare_paper_download", "pubmed_search",
            "reactome_enrichment", "reactome_lookup_pathway", "reactome_search_pathways",
        })

    async def test_database_results_use_manifest_source_identity(self) -> None:
        cases = []
        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._pdb_entry",
            new=AsyncMock(return_value={"struct": {"title": "Structure"}}),
        ):
            cases.append(("pdb", await pdb_lookup_structure("1abc")))
        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(return_value={"display_name": "Gene"}),
        ):
            cases.append(("ensembl", await ensembl_lookup_gene("ENSG00000141510")))
        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(return_value={"displayName": "Pathway"}),
        ):
            cases.append(("reactome", await reactome_lookup_pathway("R-HSA-123")))
        with (
            patch(
                "sciencediscovery_gateway.public_biomed_mcp._entrez_search",
                new=AsyncMock(return_value=["1"]),
            ),
            patch(
                "sciencediscovery_gateway.public_biomed_mcp._entrez_summary",
                new=AsyncMock(return_value=[{"accession": "VCV0001", "variation_id": "1"}]),
            ),
        ):
            cases.append(("clinvar", await clinvar_search_variants("VCV0001")))
        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(return_value={"molecules": [{"molecule_chembl_id": "CHEMBL25"}]}),
        ):
            cases.append(("chembl", await chembl_search_molecules("aspirin")))
        with (
            patch(
                "sciencediscovery_gateway.public_biomed_mcp._entrez_search",
                new=AsyncMock(return_value=["2"]),
            ),
            patch(
                "sciencediscovery_gateway.public_biomed_mcp._entrez_summary",
                new=AsyncMock(return_value=[{"accession": "GSE2", "title": "Study"}]),
            ),
        ):
            cases.append(("geo", await geo_search_studies("study")))

        for expected, result in cases:
            self.assertEqual(result["sourceId"], expected)
            self.assertEqual(result["records"][0]["source"], expected)
            self.assertEqual(result["records"][0]["primaryCitation"]["source"], expected)

    async def test_chembl_molecule_links_use_the_live_compound_page(self) -> None:
        molecules = {"molecules": [{"molecule_chembl_id": "CHEMBL25", "pref_name": "ASPIRIN"}]}
        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(return_value=molecules),
        ):
            search = await chembl_search_molecules("aspirin")
            similar = await chembl_similarity_search("CC(=O)OC1=CC=CC=C1C(=O)O")

        live = "https://www.ebi.ac.uk/chembl/explore/compound/CHEMBL25"
        for result in (search, similar):
            record = result["records"][0]
            self.assertEqual(record["url"], live)
            self.assertEqual(record["primaryCitation"]["url"], live)
            self.assertEqual(record["primaryCitation"]["markdown"], f"[Chembl:CHEMBL25]({live})")

        targets = {"targets": [{"target_chembl_id": "CHEMBL1806", "pref_name": "BRAF"}]}
        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(return_value=targets),
        ):
            target = await chembl_search_targets("BRAF")
        self.assertEqual(
            target["records"][0]["url"],
            "https://www.ebi.ac.uk/chembl/explore/target/CHEMBL1806",
        )

    async def test_arxiv_fixture_becomes_a_canonical_record(self) -> None:
        atom = """<?xml version="1.0"?>
        <feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">
          <opensearch:totalResults>8</opensearch:totalResults>
          <entry>
            <id>https://arxiv.org/abs/2101.00001v1</id>
            <title>Example preprint</title>
            <summary>Bounded abstract text.</summary>
            <published>2021-01-01T00:00:00Z</published>
            <updated>2021-01-02T00:00:00Z</updated>
            <author><name>A. Author</name></author>
          </entry>
        </feed>"""
        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_text",
            new=AsyncMock(return_value=atom),
        ):
            result = await _arxiv_search("example", 1, 3)
        self.assertEqual(result["sourceId"], "arxiv")
        self.assertEqual(result["records"][0]["identifier"], "2101.00001v1")
        self.assertEqual(
            result["records"][0]["primaryCitation"]["markdown"],
            "[Arxiv:2101.00001v1](https://arxiv.org/abs/2101.00001v1)",
        )
        self.assertEqual(result["records"][0]["peerReviewStatus"], "preprint")
        self.assertEqual(result["records"][0]["warnings"], [])
        self.assertEqual(result["warnings"], [
            "arXiv records are preprints or e-prints; preserve the submitted version."
        ])
        self.assertEqual(result["data"], {
            "hasMore": True,
            "nextOffset": 4,
            "offset": 3,
            "query": "example",
            "returned": 1,
            "sortBy": "relevance",
            "sortOrder": "descending",
            "total": 8,
        })

    async def test_arxiv_get_paper_uses_identifier_lookup_and_returns_one_complete_record(self) -> None:
        atom = """<?xml version="1.0"?>
        <feed xmlns="http://www.w3.org/2005/Atom">
          <entry>
            <id>https://arxiv.org/abs/2101.00001v1</id>
            <title>Example preprint</title>
            <summary>Complete abstract text.</summary>
            <published>2021-01-01T00:00:00Z</published>
            <updated>2021-01-02T00:00:00Z</updated>
            <author><name>A. Author</name></author>
          </entry>
        </feed>"""
        request_params = []

        async def get_text(_url, *, params, **_kwargs):
            request_params.append(params)
            return atom

        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_text",
            new=get_text,
        ):
            result = await _arxiv_get_paper("2101.00001v1")
        self.assertEqual(request_params, [{"id_list": "2101.00001v1", "max_results": 1}])
        self.assertEqual(result["toolId"], "get_paper")
        self.assertEqual(result["data"], {"requestedIdentifier": "2101.00001v1", "returned": 1})
        self.assertEqual(result["records"][0]["abstract"], "Complete abstract text.")

    async def test_arxiv_enables_tls_post_handshake_auth_without_changing_other_sources(self) -> None:
        atom = '<feed xmlns="http://www.w3.org/2005/Atom" />'
        client_options = []
        async_client = httpx.AsyncClient

        def make_client(**kwargs):
            client_options.append(kwargs.copy())
            return async_client(
                transport=httpx.MockTransport(lambda request: httpx.Response(200, text=atom)),
                **kwargs,
            )

        with patch("sciencediscovery_gateway.public_biomed_mcp.httpx.AsyncClient", side_effect=make_client):
            await _arxiv_search("trapped ion", 5)
            await _get_text("https://example.org/other-source")

        arxiv_context = client_options[0]["verify"]
        self.assertIsInstance(arxiv_context, ssl.SSLContext)
        self.assertTrue(arxiv_context.post_handshake_auth)
        self.assertTrue(arxiv_context.check_hostname)
        self.assertEqual(arxiv_context.verify_mode, ssl.CERT_REQUIRED)
        self.assertNotIn("verify", client_options[1])

    async def test_arxiv_tls_context_loads_certifi_roots_on_top_of_platform_trust(self) -> None:
        """#1679: the arXiv context must carry certifi roots, not only the OS store."""
        certifi_bundle = certifi_where()
        self.assertTrue(Path(certifi_bundle).is_file())

        # Reproduce the Windows runtime from the issue: a default context the
        # platform store gave no usable CA bundle, which the unfixed code then
        # handed to httpx as-is. The fix must load certifi into it.
        platform_context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        platform_context.check_hostname = True
        platform_context.verify_mode = ssl.CERT_REQUIRED
        self.assertEqual(platform_context.get_ca_certs(), [])
        default_context_calls: list[dict[str, Any]] = []
        loaded_ca_files: list[str | None] = []

        def create_default_context(**kwargs):
            default_context_calls.append(kwargs)
            return platform_context

        real_load_verify_locations = ssl.SSLContext.load_verify_locations

        def record_load_verify_locations(self, cafile=None, capath=None, cadata=None):
            loaded_ca_files.append(cafile)
            return real_load_verify_locations(self, cafile=cafile, capath=capath, cadata=cadata)

        atom = '<feed xmlns="http://www.w3.org/2005/Atom" />'
        async_client = httpx.AsyncClient
        contexts: list[ssl.SSLContext] = []

        def make_client(**kwargs):
            contexts.append(kwargs["verify"])
            return async_client(
                transport=httpx.MockTransport(lambda request: httpx.Response(200, text=atom)),
                **kwargs,
            )

        with (
            patch(
                "sciencediscovery_gateway.public_biomed_mcp.ssl.create_default_context",
                side_effect=create_default_context,
            ),
            patch.object(ssl.SSLContext, "load_verify_locations", record_load_verify_locations),
            patch("sciencediscovery_gateway.public_biomed_mcp.httpx.AsyncClient", side_effect=make_client),
        ):
            await _arxiv_search("trapped ion", 5)

        arxiv_context = contexts[0]
        # certifi is loaded by path, so the trust source is certifi and not
        # whatever the platform store happened to contain on this machine.
        self.assertIn(certifi_bundle, [str(path) for path in loaded_ca_files])
        self.assertTrue(arxiv_context.post_handshake_auth)
        self.assertTrue(arxiv_context.check_hostname)
        self.assertEqual(arxiv_context.verify_mode, ssl.CERT_REQUIRED)
        # The simulated empty platform trust now holds certifi's roots.
        self.assertGreater(len(arxiv_context.get_ca_certs()), 100)
        # The default context is still built without a cafile, so the platform
        # store and SSL_CERT_FILE roots remain loaded underneath certifi.
        self.assertEqual(default_context_calls, [{}])

    async def test_arxiv_429_diagnostics_keep_headers_without_logging_query(self) -> None:
        async_client = httpx.AsyncClient

        def make_client(**kwargs):
            return async_client(
                transport=httpx.MockTransport(lambda request: httpx.Response(
                    429, headers={"retry-after": "7", "x-cache": "Error from cloudfront"},
                )),
                **kwargs,
            )

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "arxiv-http.jsonl"
            with (
                patch.dict(os.environ, {"SCIENCE_AGENT_ARXIV_HTTP_LOG": str(path)}),
                patch("sciencediscovery_gateway.public_biomed_mcp.httpx.AsyncClient", side_effect=make_client),
            ):
                with self.assertRaisesRegex(RuntimeError, "HTTP 429"):
                    await _arxiv_search("secret cardiology query", 5)
            raw = path.read_text()
            event = json.loads(raw)
            self.assertEqual(event["status"], 429)
            self.assertEqual(event["retry_after"], "7")
            self.assertEqual(event["x_cache"], "Error from cloudfront")
            self.assertEqual(event["error_type"], "RuntimeError")
            self.assertEqual(len(event["query_sha256"]), 64)
            self.assertNotIn("secret cardiology query", raw)

    async def test_pubmed_empty_search_does_not_make_a_summary_request(self) -> None:
        getter = AsyncMock(return_value={"esearchresult": {"idlist": []}})
        with patch("sciencediscovery_gateway.public_biomed_mcp._get_json", new=getter):
            result = await _pubmed_search("missing", 5)
        self.assertEqual(result["records"], [])
        self.assertEqual(getter.await_count, 1)

    async def test_europe_pmc_fixture_preserves_pmcid(self) -> None:
        payload = {
            "resultList": {
                "result": [{
                    "abstractText": "Abstract",
                    "authorString": "A Author, B Author",
                    "firstPublicationDate": "2020-01-02",
                    "id": "123",
                    "pmcid": "PMC123",
                    "source": "PMC",
                    "title": "Open article",
                }]
            }
        }
        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(return_value=payload),
        ):
            result = await _europe_pmc_search("open", 5)
        self.assertEqual(result["records"][0]["identifier"], "PMC123")
        self.assertEqual(result["records"][0]["contentScope"], "abstract")

    async def test_pmc_candidate_reads_the_oa_package_bucket(self) -> None:
        # PMC retired the OA Web Service in 2026; the replacement service is the
        # OA package bucket, so the candidate is built from a listing key rather
        # than from a locator that no longer answers (#1049).
        listing = """<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
          <Contents><Key>PMC123.1/PMC123.1.pdf</Key></Contents>
          <Contents><Key>PMC123.2/PMC123.2.pdf</Key></Contents>
          <Contents><Key>PMC123.2/metadata.json</Key></Contents>
        </ListBucketResult>"""
        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_text",
            new=AsyncMock(return_value=listing),
        ):
            result = await _pmc_pdf_candidate("europe-pmc", "PMC123")
        artifact = result["artifacts"][0]
        # The newest package version wins, and the URL is built from the
        # configured bucket, never from a provider-supplied href.
        self.assertEqual(artifact["sourceUrl"],
                         "https://pmc-oa-opendata.s3.amazonaws.com/PMC123.2/PMC123.2.pdf")
        self.assertEqual(artifact["mimeType"], "application/pdf")

    async def test_pmc_candidate_prefers_the_article_pdf_over_a_supplement(self) -> None:
        # A version directory can hold both the article (`<PMCID>.<n>.pdf`) and a
        # supplement (`srep32040-s1.pdf`); the supplement sorts after the article
        # basename, so "take the last PDF" would hand the supplement to the
        # reader (#1049).
        listing = """<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
          <Contents><Key>PMC123.1/PMC123.1.pdf</Key></Contents>
          <Contents><Key>PMC123.1/srep32040-s1.pdf</Key></Contents>
        </ListBucketResult>"""
        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_text",
            new=AsyncMock(return_value=listing),
        ):
            result = await _pmc_pdf_candidate("europe-pmc", "PMC123")
        self.assertEqual(
            result["artifacts"][0]["sourceUrl"],
            "https://pmc-oa-opendata.s3.amazonaws.com/PMC123.1/PMC123.1.pdf",
        )

    async def test_pmc_candidate_selects_the_largest_integer_version(self) -> None:
        # Version 10 sorts before 2 lexicographically; the newest revision is the
        # largest integer.
        listing = """<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
          <Contents><Key>PMC123.2/PMC123.2.pdf</Key></Contents>
          <Contents><Key>PMC123.10/PMC123.10.pdf</Key></Contents>
        </ListBucketResult>"""
        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_text",
            new=AsyncMock(return_value=listing),
        ):
            result = await _pmc_pdf_candidate("europe-pmc", "PMC123")
        self.assertEqual(
            result["artifacts"][0]["sourceUrl"],
            "https://pmc-oa-opendata.s3.amazonaws.com/PMC123.10/PMC123.10.pdf",
        )

    async def test_pmc_candidate_walks_a_truncated_listing_to_the_article_pdf(self) -> None:
        # A version directory can fill the 40-key window, and the prefix can also
        # match a longer PMCID; the article PDF lives on a later page, so the
        # listing is walked with the continuation token instead of refused (#1049).
        page_one = """<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
          <IsTruncated>true</IsTruncated>
          <NextContinuationToken>next-page-token</NextContinuationToken>
          <Contents><Key>PMC123.1/PMC123.1.pdf</Key></Contents>
        </ListBucketResult>"""
        page_two = """<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
          <IsTruncated>false</IsTruncated>
          <Contents><Key>PMC123.2/PMC123.2.pdf</Key></Contents>
        </ListBucketResult>"""

        seen: list[dict] = []

        async def fake_get_text(url, *, params=None, accept="", ssl_context=None,
                                arxiv_diagnostics=False, fixed_endpoint=False):
            seen.append(dict(params or {}))
            if params and params.get("continuation-token") == "next-page-token":
                return page_two
            return page_one

        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_text",
            new=AsyncMock(side_effect=fake_get_text),
        ):
            result = await _pmc_pdf_candidate("europe-pmc", "PMC123")
        self.assertEqual(
            result["artifacts"][0]["sourceUrl"],
            "https://pmc-oa-opendata.s3.amazonaws.com/PMC123.2/PMC123.2.pdf",
        )
        # The real bucket defaults to the V1 document only when `list-type=2` is
        # absent, so every page must say V2; and the prefix must carry the
        # trailing dot so a longer PMCID (PMC1230) cannot fill the window.
        self.assertTrue(seen, "the listing was requested")
        self.assertTrue(
            all("list-type" in page and page["list-type"] == "2" for page in seen),
            "every page speaks ListObjects V2",
        )
        self.assertTrue(
            all(page.get("prefix") == "PMC123." for page in seen),
            "the prefix is the record's own version directory",
        )

    async def test_pmc_candidate_refuses_a_truncated_listing_without_a_continuation_token(self) -> None:
        # Truncation without a continuation token means the walk cannot proceed;
        # refuse rather than guess at the article key.
        listing = """<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
          <IsTruncated>true</IsTruncated>
          <Contents><Key>PMC123.1/PMC123.1.pdf</Key></Contents>
        </ListBucketResult>"""
        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_text",
            new=AsyncMock(return_value=listing),
        ):
            with self.assertRaisesRegex(ValueError, "truncated without a continuation token"):
                await _pmc_pdf_candidate("europe-pmc", "PMC123")

    async def test_pmc_candidate_reports_a_record_without_a_package(self) -> None:
        listing = """<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
          <Contents><Key>PMC123.1/metadata.json</Key></Contents>
        </ListBucketResult>"""
        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_text",
            new=AsyncMock(return_value=listing),
        ):
            with self.assertRaisesRegex(ValueError, "does not provide a PDF"):
                await _pmc_pdf_candidate("europe-pmc", "PMC123")

    async def test_pmc_candidate_ignores_a_key_that_leaves_the_bucket(self) -> None:
        # Keys come from the provider, so one that escapes the record's own
        # version directory must never become a download candidate.
        listing = """<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
          <Contents><Key>PMC123.1/../../attacker.example/paper.pdf</Key></Contents>
        </ListBucketResult>"""
        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_text",
            new=AsyncMock(return_value=listing),
        ):
            with self.assertRaisesRegex(ValueError, "does not provide a PDF"):
                await _pmc_pdf_candidate("europe-pmc", "PMC123")

    def test_raise_for_status_keeps_status_and_retry_after_but_not_the_query(self) -> None:
        request = httpx.Request("GET", "https://export.arxiv.org/api/query?search_query=secret")
        response = httpx.Response(429, headers={"retry-after": "5"}, request=request)
        with self.assertRaises(RuntimeError) as caught:
            _raise_for_status(response)
        message = str(caught.exception)
        self.assertIn("429", message)
        self.assertIn("retry-after: 5", message)
        self.assertIn("export.arxiv.org", message)
        self.assertNotIn("secret", message)

    def test_406_classification_requires_edge_evidence_and_excludes_request_errors(self) -> None:
        request = httpx.Request("GET", "https://export.arxiv.org/api/query?search_query=secret")
        for body, headers, scope in [
            ("<title>406 Not Acceptable</title>", {}, "endpoint"),
            ("blocked", {"x-cache": "Error from cloudfront"}, "endpoint"),
            ("invalid query syntax", {"x-cache": "Error from cloudfront"}, "request"),
            ("unknown refusal", {}, "unknown"),
        ]:
            with self.assertRaises(RuntimeError) as caught:
                _raise_for_status(httpx.Response(406, text=body, headers=headers, request=request))
            metadata = json.loads(str(caught.exception).split("SOURCE_HTTP_ERROR:", 1)[1])
            self.assertEqual(metadata["failureScope"], scope)
            self.assertEqual(metadata["statusCode"], 406)
            self.assertEqual(metadata["endpoint"], "https://export.arxiv.org")
            self.assertNotIn("secret", str(caught.exception))
            self.assertNotIn(body, str(caught.exception))

    def test_gone_responses_are_attributed_to_the_configured_endpoint(self) -> None:
        # A retired provider path answers 404 for records that exist, so the
        # scope must say "the service is gone" instead of "we did not classify
        # it" — otherwise the client reports the record as absent (#1049).
        request = httpx.Request("GET", "https://www.ncbi.nlm.nih.gov/pmc/utils/oa/oa.fcgi?id=PMC1")
        for status in (404, 405, 410):
            with self.assertRaises(RuntimeError) as caught:
                _raise_for_status(httpx.Response(status, request=request), fixed_endpoint=True)
            metadata = json.loads(str(caught.exception).split("SOURCE_HTTP_ERROR:", 1)[1])
            self.assertEqual(metadata["failureScope"], "endpoint")
            self.assertEqual(metadata["statusCode"], status)
            self.assertEqual(metadata["endpoint"], "https://www.ncbi.nlm.nih.gov")

    def test_gone_record_lookups_stay_unclassified_without_the_flag(self) -> None:
        # A record-scoped URL (a PDB entry, a Reactome pathway) that answers 404
        # means "no such record", not "the endpoint is gone". Without the
        # fixed-endpoint flag it must stay unclassified so the client reports
        # NOT_FOUND rather than an outage.
        request = httpx.Request("GET", "https://data.rcsb.org/rest/v1/core/entry/XXXX")
        for status in (404, 410):
            with self.assertRaises(RuntimeError) as caught:
                _raise_for_status(httpx.Response(status, request=request))
            metadata = json.loads(str(caught.exception).split("SOURCE_HTTP_ERROR:", 1)[1])
            self.assertEqual(metadata["failureScope"], "unknown")
            self.assertEqual(metadata["statusCode"], status)

    def test_a_server_error_stays_unclassified(self) -> None:
        request = httpx.Request("GET", "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi")
        with self.assertRaises(RuntimeError) as caught:
            _raise_for_status(httpx.Response(503, request=request))
        metadata = json.loads(str(caught.exception).split("SOURCE_HTTP_ERROR:", 1)[1])
        self.assertEqual(metadata["failureScope"], "unknown")

    def test_retry_after_supports_http_date_and_ignores_invalid_values(self) -> None:
        request = httpx.Request("GET", "https://export.arxiv.org/api/query")
        for header, expected in [("Thu, 01 Jan 1970 00:00:07 GMT", 7000), ("invalid", None), ("inf", None)]:
            with patch("sciencediscovery_gateway.http_errors.time.time", return_value=0):
                with self.assertRaises(RuntimeError) as caught:
                    _raise_for_status(httpx.Response(429, headers={"retry-after": header}, request=request))
            metadata = json.loads(str(caught.exception).split("SOURCE_HTTP_ERROR:", 1)[1])
            self.assertEqual(metadata.get("retryAfterMs"), expected)

    def test_raise_for_status_passes_successful_responses(self) -> None:
        request = httpx.Request("GET", "https://export.arxiv.org/api/query")
        _raise_for_status(httpx.Response(200, request=request))

    async def test_a_retrieval_window_reaches_each_provider_in_its_own_spelling(self) -> None:
        # arXiv carries the window inside search_query.
        seen: dict = {}

        async def arxiv_text(url, **kwargs):
            seen.update(kwargs)
            return '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"></feed>'

        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_text",
            new=AsyncMock(side_effect=arxiv_text),
        ):
            await _arxiv_search("example", 1, 0, "2020-01-02", "2020-03-04")
        self.assertIn(
            "submittedDate:[202001020000 TO 202003042359]",
            seen["params"]["search_query"],
        )

        # PubMed filters with its own parameters and a YYYY/MM/DD spelling.
        calls: list = []

        async def pubmed_json(url, **kwargs):
            calls.append(dict(kwargs.get("params") or {}))
            return {"esearchresult": {"idlist": []}}

        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(side_effect=pubmed_json),
        ):
            await _pubmed_search("p53", 5, "2020-01-02", "2020-03-04")
        self.assertEqual(calls[0]["mindate"], "2020/01/02")
        self.assertEqual(calls[0]["maxdate"], "2020/03/04")
        self.assertEqual(calls[0]["datetype"], "pdat")

        # Europe PMC takes it inside the query text.
        epmc: list = []

        async def europe_json(url, **kwargs):
            epmc.append(dict(kwargs.get("params") or {}))
            return {"resultList": {"result": []}}

        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(side_effect=europe_json),
        ):
            await _europe_pmc_search("open", 5, "2020-01-02", "2020-03-04")
        self.assertIn("FIRST_PDATE:[2020-01-02 TO 2020-03-04]", epmc[0]["query"])

    async def test_a_bare_cutoff_needs_only_the_end_of_the_window(self) -> None:
        calls: list = []

        async def stub(url, **kwargs):
            calls.append((url, dict(kwargs.get("params") or {})))
            return {"resultList": {"result": []}}

        with patch(
            "sciencediscovery_gateway.public_biomed_mcp._get_json",
            new=AsyncMock(side_effect=stub),
        ):
            await _europe_pmc_search("open", 5, None, "2020-03-04")
            await _pubmed_search("p53", 5, None, "2020-03-04")

        self.assertIn("FIRST_PDATE:[1800-01-01 TO 2020-03-04]", calls[0][1]["query"])
        # E-utilities drops a lone bound from the query translation, so the open
        # end has to be filled for the cutoff to reach the provider at all.
        self.assertEqual(calls[1][1]["mindate"], "1800/01/01")
        self.assertEqual(calls[1][1]["maxdate"], "2020/03/04")
        self.assertEqual(calls[1][1]["datetype"], "pdat")

    async def test_a_window_that_is_not_a_date_or_is_inverted_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            await _pubmed_search("p53", 5, "2020-13-01", None)
        with self.assertRaises(ValueError):
            await _arxiv_search("x", 1, 0, "2021-01-01", "2020-01-01")

    async def test_literature_search_preserves_canonical_structured_metadata(self) -> None:
        async def stub(url: str, *, params=None):
            if "esearch" in url:
                return {"esearchresult": {"idlist": ["33471974"]}}
            if "esummary" in url:
                return {"result": {"33471974": {
                    "uid": "33471974", "title": "BRCA1 risk", "pubdate": "2021 Feb",
                    "fulljournalname": "N Engl J Med", "authors": [{"name": "Hu C"}],
                    "articleids": [{"idtype": "doi", "value": "10.1056/NEJMoa2005936"}],
                    "history": [{"pubstatus": "pubmed", "date": "2021/01/20"}],
                    "references": ["huge-ref-list"],
                }}}
            return {"resultList": {"result": [{
                "id": "39475295", "source": "MED", "pmid": "39475295", "pmcid": "PMC11834567",
                "doi": "10.1200/JCO.24.01146", "title": "Second primary cancer risks",
                "authorString": "Allen I", "firstPublicationDate": "2025-01-01",
                "journalTitle": "J Clin Oncol", "citedByCount": 12,
                "abstractText": "Detailed abstract text.",
                "authorList": {"author": [{"fullName": "Allen I"}]},
                "meshHeadingList": {"meshHeading": [{"descriptorName": "BRCA1"}]},
                "fullTextUrlList": {"fullTextUrl": [{"url": "https://example.test/paper.pdf"}]},
            }]}}

        with patch("sciencediscovery_gateway.public_biomed_mcp._get_json", new=AsyncMock(side_effect=stub)):
            epmc = await _europe_pmc_search("brca1", 5)
            pm = await _pubmed_search("brca1", 5)

        epmc_meta = epmc["records"][0]["structuredData"]
        self.assertEqual(epmc_meta["doi"], "10.1200/JCO.24.01146")
        self.assertEqual(epmc_meta["journalTitle"], "J Clin Oncol")
        self.assertEqual(epmc_meta["citedByCount"], 12)
        self.assertIn("authorList", epmc_meta)
        self.assertIn("meshHeadingList", epmc_meta)
        self.assertIn("fullTextUrlList", epmc_meta)

        pm_meta = pm["records"][0]["structuredData"]
        self.assertEqual(pm_meta["fulljournalname"], "N Engl J Med")
        self.assertIn("articleids", pm_meta)
        self.assertIn("history", pm_meta)
        self.assertIn("references", pm_meta)

    async def test_batch_queries_isolate_failures_support_offset_and_compact_detail(self):
        async def stub(url: str, *, params=None):
            if "esearch" in url:
                term = params["term"]
                if term == "fail-q":
                    raise RuntimeError("upstream 503")
                return {"esearchresult": {"count": "12", "idlist": ["101", "102"]}}
            if "esummary" in url:
                return {"result": {
                    "101": {
                        "uid": "101", "title": "Paper A", "pubdate": "2023 Jan",
                        "fulljournalname": "Nature", "authors": [{"name": "A One"}],
                        "articleids": [{"idtype": "doi", "value": "10.1000/a"}],
                        "references": ["heavy-ref"],
                    },
                    "102": {
                        "uid": "102", "title": "Paper B", "pubdate": "2024 Feb",
                        "fulljournalname": "Science", "authors": [{"name": "B Two"}],
                    },
                }}
            q = params["query"]
            if q == "epmc-fail":
                raise RuntimeError("epmc timeout")
            return {
                "hitCount": 20,
                "resultList": {"result": [{
                    "id": "501", "source": "MED", "pmcid": "PMC501", "doi": "10.1000/epmc",
                    "title": "EPMC Compact", "authorString": "C Three",
                    "firstPublicationDate": "2025-02-01", "journalTitle": "Cell",
                    "abstractText": "Long abstract omitted in compact mode.",
                    "meshHeadingList": {"meshHeading": [{"descriptorName": "BRCA1"}]},
                }]},
            }

        with patch("sciencediscovery_gateway.public_biomed_mcp._get_json", new=AsyncMock(side_effect=stub)):
            pm_batch = await _pubmed_search(
                None, 2, offset=4, queries=["ok-q", "fail-q"], detail="compact",
            )
            epmc_batch = await _europe_pmc_search(
                None, 2, offset=2, queries=["epmc-ok", "epmc-fail"], detail="compact",
            )

        self.assertEqual(pm_batch["data"]["batch"], True)
        self.assertEqual(pm_batch["data"]["detail"], "compact")
        self.assertEqual(len(pm_batch["data"]["groups"]), 2)
        self.assertTrue(pm_batch["data"]["groups"][0]["ok"])
        self.assertEqual(pm_batch["data"]["groups"][0]["offset"], 4)
        self.assertEqual(pm_batch["data"]["groups"][0]["nextOffset"], 6)
        self.assertTrue(pm_batch["data"]["groups"][0]["hasMore"])
        self.assertFalse(pm_batch["data"]["groups"][1]["ok"])
        self.assertIn("upstream 503", pm_batch["data"]["groups"][1]["error"])
        self.assertNotIn("references", pm_batch["records"][0]["structuredData"])
        self.assertEqual(pm_batch["records"][0]["structuredData"]["doi"], "10.1000/a")

        self.assertEqual(epmc_batch["data"]["batch"], True)
        self.assertTrue(epmc_batch["data"]["groups"][0]["ok"])
        self.assertFalse(epmc_batch["data"]["groups"][1]["ok"])
        self.assertNotIn("abstract", epmc_batch["records"][0])
        self.assertNotIn("meshHeadingList", epmc_batch["records"][0]["structuredData"])
        self.assertEqual(epmc_batch["records"][0]["structuredData"]["journalTitle"], "Cell")

        with self.assertRaises(ValueError):
            await _pubmed_search("a", 5, queries=["b"])
        with self.assertRaises(ValueError):
            await _europe_pmc_search(None, 5, queries=[])

    async def test_batch_search_enforces_overall_deadline_and_keeps_partial_results(self) -> None:
        async def runner(item: str) -> dict[str, Any]:
            if item == "slow":
                await asyncio.sleep(5.0)
            return {
                "data": {"hasMore": False, "nextOffset": None, "offset": 0, "returned": 1, "total": 1},
                "records": [{"identifier": f"id:{item}", "title": item}],
                "warnings": [],
            }

        started = time.monotonic()
        result = await _run_batch_search(
            "arxiv",
            ["fast", "slow", "queued"],
            runner,
            max_concurrency=1,
            per_query_timeout=2.0,
            batch_timeout=0.06,
        )
        elapsed = time.monotonic() - started
        self.assertLess(elapsed, 0.8)
        groups = result["data"]["groups"]
        self.assertTrue(groups[0]["ok"])
        self.assertFalse(groups[1]["ok"])
        self.assertFalse(groups[2]["ok"])
        self.assertEqual([r["identifier"] for r in result["records"]], ["id:fast"])

    async def test_all_failed_batch_re_raises_prioritized_structured_failure(self) -> None:
        req = httpx.Request("GET", "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi")

        async def stub(url: str, *, params=None):
            term = params["term"]
            if term == "q1":
                _raise_for_status(httpx.Response(503, request=req))
            _raise_for_status(httpx.Response(429, headers={"retry-after": "3"}, request=req))

        with patch("sciencediscovery_gateway.public_biomed_mcp._get_json", new=AsyncMock(side_effect=stub)):
            with self.assertRaises(RuntimeError) as caught:
                await _pubmed_search(None, 5, queries=["q1", "q2"])
        failure = structured_failure(caught.exception)
        self.assertIsNotNone(failure)
        assert failure is not None
        self.assertEqual(failure.envelope["statusCode"], 429)
        self.assertEqual(failure.envelope["retryAfterMs"], 3000)

    async def test_shared_provider_limiter_paces_concurrent_pubmed_and_europe_pmc_calls(self) -> None:
        active = 0
        max_active = 0
        starts: list[float] = []

        async def stub(url: str, *, params=None):
            nonlocal active, max_active
            active += 1
            max_active = max(max_active, active)
            starts.append(time.monotonic())
            try:
                await asyncio.sleep(0.01)
                if "esearch" in url:
                    return {"esearchresult": {"count": "1", "idlist": ["101"]}}
                if "esummary" in url:
                    return {"result": {"101": {"uid": "101", "title": "Paper"}}}
                return {"hitCount": 1, "resultList": {"result": [{"id": "101", "source": "MED", "title": "Paper"}]}}
            finally:
                active -= 1

        self.assertEqual(_PROVIDER_RATE_LIMITS["arxiv"], (1, 3.0))
        self.assertEqual(_PROVIDER_RATE_LIMITS["pubmed"][0], 2)
        self.assertAlmostEqual(_PROVIDER_RATE_LIMITS["pubmed"][1], 1.0 / 3.0)
        self.assertEqual(_PROVIDER_RATE_LIMITS["europe-pmc"], (2, 0.2))

        with patch("sciencediscovery_gateway.public_biomed_mcp._get_json", new=AsyncMock(side_effect=stub)):
            await asyncio.gather(_europe_pmc_search("a", 1), _europe_pmc_search("b", 1), _europe_pmc_search("c", 1))
        self.assertLessEqual(max_active, 2)
        for prev, curr in zip(starts, starts[1:]):
            self.assertGreaterEqual(curr - prev, 0.17)

    async def test_europe_pmc_pagination_handles_unaligned_offsets_and_skipped_rows(self) -> None:
        dataset = [
            {"id": "100", "source": "MED", "title": "Item 0"},
            {"title": "Missing ID row"},
            {"id": "101", "source": "MED", "title": "Item 2"},
            {"id": "102", "source": "MED", "title": "Item 3"},
            {"id": "103", "source": "MED", "title": "Item 4"},
            {"id": "104", "source": "MED", "title": "Item 5"},
        ]

        async def stub(url: str, *, params=None):
            page = int(params.get("page", 1))
            page_size = int(params["pageSize"])
            start = (page - 1) * page_size
            return {
                "hitCount": len(dataset),
                "resultList": {"result": dataset[start:start + page_size]},
            }

        with patch("sciencediscovery_gateway.public_biomed_mcp._get_json", new=AsyncMock(side_effect=stub)):
            first = await _europe_pmc_search("q", limit=2, offset=1)
            second = await _europe_pmc_search("q", limit=2, offset=first["data"]["nextOffset"])

        self.assertEqual([r["identifier"] for r in first["records"]], ["101", "102"])
        self.assertEqual(first["data"]["nextOffset"], 4)
        self.assertTrue(first["data"]["hasMore"])
        self.assertEqual([r["identifier"] for r in second["records"]], ["103", "104"])
        self.assertIsNone(second["data"]["nextOffset"])
        self.assertFalse(second["data"]["hasMore"])

    async def test_compact_mode_bounds_authors_and_preserves_europe_pmc_lite_fields(self) -> None:
        many_authors = ", ".join(f"Author {i} " + ("X" * 170) for i in range(12))

        async def stub_json(url: str, *, params=None):
            if "esearch" in url:
                return {"esearchresult": {"count": "1", "idlist": ["101"]}}
            if "esummary" in url:
                return {"result": {
                    "101": {
                        "uid": "101",
                        "title": "PubMed " + ("β" * 600),
                        "pubdate": "2024 Jan",
                        "authors": [{"name": f"Author {i} " + ("Y" * 170)} for i in range(12)],
                    },
                }}
            return {
                "hitCount": 1,
                "resultList": {"result": [{
                    "id": "501", "source": "MED", "pmcid": "PMC501", "doi": "10.1000/lite",
                    "title": "Lite Title " + ("α" * 600),
                    "authorString": many_authors,
                    "pubYear": "2025",
                    "journalTitle": "Nature Methods",
                    "journalVolume": "22",
                    "journalIssue": "4",
                    "pageInfo": "123-130",
                    "citedByCount": 7,
                }]},
            }

        async def stub_text(url: str, **kwargs):
            authors_xml = "".join(f"<author><name>Author {i} " + ("Z" * 170) + "</name></author>" for i in range(12))
            return (
                '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">'
                f'<entry><id>https://arxiv.org/abs/2501.00001v1</id><title>{"γ" * 600}</title>'
                f'<published>2025-01-01T00:00:00Z</published>{authors_xml}</entry></feed>'
            )

        with patch("sciencediscovery_gateway.public_biomed_mcp._get_json", new=AsyncMock(side_effect=stub_json)), \
             patch("sciencediscovery_gateway.public_biomed_mcp._get_text", new=AsyncMock(side_effect=stub_text)):
            epmc = await _europe_pmc_search("q", 1, detail="compact")
            pm = await _pubmed_search("q", 1, detail="compact")
            ax = await _arxiv_search("q", 1, detail="compact")

        for result in (epmc, pm, ax):
            rec = result["records"][0]
            self.assertEqual(len(rec["authors"]), 8)
            self.assertLessEqual(len(rec["title"].encode("utf-8")), 900)
            self.assertTrue(all(len(author.encode("utf-8")) <= 150 for author in rec["authors"]))

        lite_meta = epmc["records"][0]["structuredData"]
        self.assertEqual(lite_meta["journalTitle"], "Nature Methods")
        self.assertEqual(lite_meta["volume"], "22")
        self.assertEqual(lite_meta["issue"], "4")
        self.assertEqual(lite_meta["pages"], "123-130")
        self.assertEqual(lite_meta["citedByCount"], 7)

    async def test_cancelling_batch_search_cancels_all_queued_and_running_tasks(self) -> None:
        baseline_tasks = set(asyncio.all_tasks())
        started = asyncio.Event()
        started_items: list[str] = []
        cancelled_items: list[str] = []

        async def runner(item: str) -> dict[str, Any]:
            started_items.append(item)
            started.set()
            try:
                await asyncio.sleep(10.0)
            except asyncio.CancelledError:
                cancelled_items.append(item)
                raise
            raise AssertionError("unreachable")

        batch_task = asyncio.create_task(
            _run_batch_search(
                "pubmed",
                ["q1", "q2", "q3"],
                runner,
                max_concurrency=1,
                per_query_timeout=5.0,
                batch_timeout=10.0,
            )
        )
        await started.wait()
        await asyncio.sleep(0)
        batch_task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await batch_task

        self.assertEqual(started_items, ["q1"])
        self.assertEqual(cancelled_items, ["q1"])
        self.assertEqual(set(asyncio.all_tasks()) - baseline_tasks, set())


if __name__ == "__main__":
    unittest.main()
