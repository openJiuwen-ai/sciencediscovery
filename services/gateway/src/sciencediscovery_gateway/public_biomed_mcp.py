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

"""Public biomedical MCP tools backed by provider-operated APIs.

These tools intentionally stop at structured records and artifact candidates.
All policy, permissions, cache, audit, normalization checks, and file-byte
downloads remain in the Node governance broker.
"""

from __future__ import annotations

import asyncio
import html
import hashlib
import json
import os
import re
import ssl
import time
import xml.etree.ElementTree as ET
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from typing import Any, AsyncIterator, Awaitable, Callable
from urllib.parse import quote
from weakref import WeakKeyDictionary

import certifi
import httpx
from mcp.server.fastmcp import FastMCP

from .http_errors import (
    StructuredToolFailure,
    UnreachableProvider,
    attach_tool_failure_envelopes,
    describe_transport_failure,
    failure_envelope,
    raise_for_status as _raise_for_status,
)
from .external_urls import external_url, format_external_url

SERVER = FastMCP("biomed")
TIMEOUT = 30


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _log_arxiv_http(
    *, started_at: str, elapsed_ms: int, params: dict[str, Any] | None,
    response: httpx.Response | None, error_type: str | None,
) -> None:
    """Optional per-attempt diagnostics; never persist the raw research query."""
    path = os.environ.get("SCIENCE_AGENT_ARXIV_HTTP_LOG")
    if not path:
        return
    query = str((params or {}).get("search_query", ""))
    headers = response.headers if response is not None else {}
    event = {
        "at": started_at,
        "elapsed_ms": elapsed_ms,
        "pid": os.getpid(),
        "query_sha256": hashlib.sha256(query.encode()).hexdigest(),
        "status": response.status_code if response is not None else None,
        "error_type": error_type,
        "retry_after": headers.get("retry-after"),
        "date": headers.get("date"),
        "server": headers.get("server"),
        "via": headers.get("via"),
        "x_cache": headers.get("x-cache"),
        "cf_ray": headers.get("cf-ray"),
    }
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            os.write(descriptor, (json.dumps(event, separators=(",", ":")) + "\n").encode())
        finally:
            os.close(descriptor)
    except OSError:
        # Diagnostics must never change the result of a provider call.
        pass


async def _get_json(
    url: str, *, params: dict[str, Any] | None = None, client: httpx.AsyncClient | None = None,
    fixed_endpoint: bool = False,
) -> Any:
    if client is None:
        async with httpx.AsyncClient(timeout=TIMEOUT, follow_redirects=False) as owned:
            return await _get_json(url, params=params, client=owned, fixed_endpoint=fixed_endpoint)
    try:
        response = await client.get(url, params=params, headers={"accept": "application/json"})
    except httpx.TransportError as error:
        raise describe_transport_failure(error, method="GET", url=url, timeout=TIMEOUT) from error
    _raise_for_status(response, fixed_endpoint=fixed_endpoint)
    return response.json()


async def _get_text(
    url: str,
    *,
    params: dict[str, Any] | None = None,
    accept: str = "text/plain",
    ssl_context: ssl.SSLContext | None = None,
    arxiv_diagnostics: bool = False,
    fixed_endpoint: bool = False,
) -> str:
    client_options = {"verify": ssl_context} if ssl_context is not None else {}
    async with httpx.AsyncClient(timeout=TIMEOUT, follow_redirects=False, **client_options) as client:
        started_at = _now()
        started = time.monotonic()
        response: httpx.Response | None = None
        error_type: str | None = None
        try:
            try:
                response = await client.get(url, params=params, headers={"accept": accept})
            except httpx.TransportError as error:
                raise describe_transport_failure(error, method="GET", url=url, timeout=TIMEOUT) from error
            _raise_for_status(response, fixed_endpoint=fixed_endpoint)
            return response.text
        except Exception as error:
            # Keep the provider-side class in the arXiv diagnostic even when the
            # failure was decorated for the wire.
            error_type = type(error.__cause__ or error).__name__
            raise
        finally:
            if arxiv_diagnostics:
                _log_arxiv_http(
                    started_at=started_at, elapsed_ms=round((time.monotonic() - started) * 1000),
                    params=params, response=response, error_type=error_type,
                )


async def _post_json(url: str, payload: Any) -> Any:
    async with httpx.AsyncClient(timeout=60, follow_redirects=False) as client:
        try:
            response = await client.post(url, json=payload, headers={"accept": "application/json"})
        except httpx.TransportError as error:
            raise describe_transport_failure(error, method="POST", url=url, timeout=60) from error
        _raise_for_status(response)
        return response.json()


def _citation(source: str, identifier: str, title: str, url: str, role: str = "database-record") -> dict[str, Any]:
    label = source if source in {"PDB", "GEO"} else source[0].upper() + source[1:]
    return {
        "identifier": identifier,
        "identifierType": f"{source} identifier",
        "label": f"{label} {identifier}: {title}",
        "markdown": f"[{label}:{identifier}]({url})",
        "role": role,
        "source": source.lower(),
        "url": url,
    }


def _record(
    source: str,
    identifier: str,
    title: str,
    url: str,
    data: Any,
    *,
    abstract: str | None = None,
    authors: list[str] | None = None,
    role: str = "database-record",
    scope: str = "structured-record",
    peer_review_status: str | None = None,
    warnings: list[str] | None = None,
    year: str | None = None,
) -> dict[str, Any]:
    citation = _citation(source, identifier, title, url, role)
    return {
        **({"abstract": abstract} if abstract else {}),
        "authors": authors or [],
        "citations": [citation],
        "contentScope": scope,
        "crossReferences": [],
        "fullTextRetrieved": False,
        "identifier": identifier,
        "identifierType": citation["identifierType"],
        **({"peerReviewStatus": peer_review_status} if peer_review_status else {}),
        "primaryCitation": citation,
        "source": source.lower(),
        "structuredData": data,
        "title": title,
        "url": url,
        "warnings": warnings or [],
        **({"year": year} if year else {}),
    }


def _result(
    source: str,
    tool: str,
    records: list[dict[str, Any]],
    *,
    artifacts: list[dict[str, Any]] | None = None,
    data: Any | None = None,
    warnings: list[str] | None = None,
) -> dict[str, Any]:
    return {
        **({"artifacts": artifacts} if artifacts is not None else {}),
        "attribution": source,
        **({"data": data} if data is not None else {}),
        "license": "Provider terms apply",
        "records": records,
        "retrievedAt": _now(),
        "sourceId": source.lower(),
        "toolId": tool,
        "untrusted": True,
        "warnings": warnings or [],
    }


# arXiv / PubMed / Europe PMC


def _clean(value: Any, limit: int = 4_000) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()[:limit]


def _truncate_utf8(value: str, max_bytes: int) -> str:
    encoded = value.encode("utf-8")
    if len(encoded) <= max_bytes:
        return value
    return encoded[:max_bytes].decode("utf-8", errors="ignore").rstrip()


def _compact_title(title: str) -> str:
    return _truncate_utf8(title, 900)


def _compact_authors(authors: list[str], *, compact: bool) -> list[str]:
    cleaned = [author for author in authors if author]
    if not compact:
        return cleaned
    return [bounded for author in cleaned[:8] if (bounded := _truncate_utf8(author, 150))]


_PROVIDER_RATE_LIMITS: dict[str, tuple[int, float]] = {
    # arXiv Terms of Use: at most one request every three seconds, single connection.
    "arxiv": (1, 3.0),
    # NCBI E-utilities without an API key: up to 3 requests/sec across callers.
    "pubmed": (2, 1.0 / 3.0),
    # Europe PMC REST API: up to 5 requests/sec across callers.
    "europe-pmc": (2, 1.0 / 5.0),
}


class _SourceRateLimiter:
    """Loop-scoped concurrency cap and start-interval pacer per provider."""

    def __init__(self, max_concurrency: int, min_interval_seconds: float) -> None:
        self.semaphore = asyncio.Semaphore(max(1, max_concurrency))
        self.min_interval_seconds = max(0.0, min_interval_seconds)
        self.pace_lock = asyncio.Lock()
        self.last_started: float | None = None

    @asynccontextmanager
    async def acquire(self) -> AsyncIterator[None]:
        async with self.semaphore:
            if self.min_interval_seconds > 0:
                async with self.pace_lock:
                    if self.last_started is not None:
                        wait = self.min_interval_seconds - (time.monotonic() - self.last_started)
                        if wait > 0:
                            await asyncio.sleep(wait)
                    self.last_started = time.monotonic()
            yield


_LOOP_PROVIDER_LIMITERS: WeakKeyDictionary[asyncio.AbstractEventLoop, dict[str, _SourceRateLimiter]] = (
    WeakKeyDictionary()
)


@asynccontextmanager
async def _provider_request_slot(source: str) -> AsyncIterator[None]:
    config = _PROVIDER_RATE_LIMITS.get(source)
    if config is None:
        yield
        return
    loop = asyncio.get_running_loop()
    per_source = _LOOP_PROVIDER_LIMITERS.get(loop)
    if per_source is None:
        per_source = {}
        _LOOP_PROVIDER_LIMITERS[loop] = per_source
    limiter = per_source.get(source)
    if limiter is None:
        limiter = _SourceRateLimiter(*config)
        per_source[source] = limiter
    async with limiter.acquire():
        yield


async def _arxiv_feed(params: dict[str, Any]) -> ET.Element:
    # arXiv's edge rejects cold requests from the default httpx TLS handshake
    # with HTTP 406. Advertising post-handshake auth restores the origin path;
    # it does not disable certificate verification or present a client cert.
    ssl_context = ssl.create_default_context()
    # A bare default context trusts whatever OpenSSL loaded from the platform
    # store, and on Windows installs that store can leave arXiv's chain without
    # a usable issuer ("unable to get local issuer certificate", #1679) even
    # though httpx's own default certifi verification reaches arXiv from the
    # same process. Add certifi's roots on top of the platform trust; passing
    # cafile to create_default_context() would replace the OS/SSL_CERT_FILE
    # roots instead of extending them.
    ssl_context.load_verify_locations(cafile=certifi.where())
    ssl_context.post_handshake_auth = True
    async with _provider_request_slot("arxiv"):
        payload = await _get_text(
            external_url("data_sources.arxiv.api_query"),
            params=params,
            accept="application/atom+xml",
            ssl_context=ssl_context,
            arxiv_diagnostics=True,
        )
    return ET.fromstring(payload)


_MAX_BATCH_QUERIES = 8
_BATCH_QUERY_TIMEOUT_SECONDS = 12.0
_BATCH_TOTAL_TIMEOUT_SECONDS: dict[str, float] = {
    "arxiv": 40.0,
    "pubmed": 28.0,
    "europe-pmc": 28.0,
}
_DEFAULT_BATCH_TIMEOUT_SECONDS = 28.0
_EUROPE_PMC_MAX_PAGE_FETCHES = 4


def _normalize_detail(detail: str | None) -> str:
    value = (detail or "full").strip().lower()
    if value not in {"compact", "full"}:
        raise ValueError("detail must be 'compact' or 'full'")
    return value


def _normalize_search_queries(query: str | None, queries: list[str] | None) -> tuple[bool, list[str]]:
    if query is not None and queries is not None:
        raise ValueError("Provide either query or queries, not both")
    if query is not None:
        if not isinstance(query, str) or not query.strip():
            raise ValueError("query must be a non-empty string")
        return False, [query]
    if queries is None:
        raise ValueError("Provide either query or queries")
    if not isinstance(queries, list) or not (1 <= len(queries) <= _MAX_BATCH_QUERIES):
        raise ValueError(f"queries must contain between 1 and {_MAX_BATCH_QUERIES} items")
    cleaned: list[str] = []
    for item in queries:
        if not isinstance(item, str) or not item.strip():
            raise ValueError("Each item in queries must be a non-empty string")
        cleaned.append(item.strip())
    return True, cleaned


def _compact_literature_metadata(source: str, item: dict[str, Any]) -> dict[str, Any]:
    compact: dict[str, Any] = {}
    if source == "pubmed":
        if journal := _clean(item.get("fulljournalname") or item.get("source"), 240):
            compact["journalTitle"] = journal
        for key in ("volume", "issue", "pages"):
            if value := _clean(item.get(key), 64):
                compact[key] = value
        for entry in item.get("articleids") or ():
            if not isinstance(entry, dict):
                continue
            id_type = entry.get("idtype")
            id_val = _clean(entry.get("value"), 120)
            if id_type == "doi" and id_val and "doi" not in compact:
                compact["doi"] = id_val
            elif id_type == "pmc" and id_val and "pmcid" not in compact:
                compact["pmcid"] = id_val
    elif source == "europe-pmc":
        for key in ("pmid", "pmcid", "doi"):
            if value := _clean(item.get(key), 120):
                compact[key] = value
        journal_info = item.get("journalInfo") if isinstance(item.get("journalInfo"), dict) else {}
        journal = journal_info.get("journal") if isinstance(journal_info.get("journal"), dict) else {}
        if title := _clean(item.get("journalTitle") or journal.get("title"), 240):
            compact["journalTitle"] = title
        if volume := _clean(item.get("journalVolume") or item.get("volume") or journal_info.get("volume"), 64):
            compact["volume"] = volume
        if issue := _clean(item.get("journalIssue") or item.get("issue") or journal_info.get("issue"), 64):
            compact["issue"] = issue
        if pages := _clean(item.get("pageInfo") or item.get("pages") or journal_info.get("pageInfo"), 64):
            compact["pages"] = pages
        if isinstance(item.get("citedByCount"), int):
            compact["citedByCount"] = item["citedByCount"]
    return compact


def _select_batch_failure(failures: list[BaseException]) -> BaseException:
    for exc in failures:
        envelope = getattr(exc, "envelope", None)
        if isinstance(envelope, dict) and (
            envelope.get("statusCode") == 429 or envelope.get("retryAfterMs") is not None
        ):
            return exc
    for exc in failures:
        if isinstance(exc, StructuredToolFailure) or isinstance(getattr(exc, "envelope", None), dict):
            return exc
    selected = failures[0]
    if isinstance(selected, TimeoutError) and not str(selected).strip():
        return TimeoutError("Batch query timed out")
    return selected


def _format_query_error(exc: BaseException, timeout_seconds: float) -> str:
    detail_msg = str(exc).strip()
    if not detail_msg and isinstance(exc, TimeoutError):
        detail_msg = f"Timed out after {timeout_seconds:g}s"
    return f"{type(exc).__name__}: {detail_msg}" if detail_msg else type(exc).__name__


async def _run_batch_search(
    source: str,
    queries: list[str],
    runner: Callable[[str], Awaitable[dict[str, Any]]],
    *,
    max_concurrency: int,
    detail: str = "full",
    per_query_timeout: float = _BATCH_QUERY_TIMEOUT_SECONDS,
    batch_timeout: float | None = None,
) -> dict[str, Any]:
    effective_batch_timeout = (
        batch_timeout if batch_timeout is not None
        else _BATCH_TOTAL_TIMEOUT_SECONDS.get(source, _DEFAULT_BATCH_TIMEOUT_SECONDS)
    )
    semaphore = asyncio.Semaphore(max_concurrency)
    deadline = time.monotonic() + effective_batch_timeout

    async def run_one(
        index: int, item: str,
    ) -> tuple[int, str, dict[str, Any] | None, str | None, BaseException | None]:
        async with semaphore:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                err = TimeoutError(f"Batch deadline of {effective_batch_timeout:g}s exceeded")
                return index, item, None, _format_query_error(err, effective_batch_timeout), err
            try:
                outcome = await asyncio.wait_for(
                    runner(item),
                    timeout=min(per_query_timeout, remaining),
                )
                return index, item, outcome, None, None
            except Exception as exc:
                return index, item, None, _format_query_error(exc, per_query_timeout), exc

    tasks: dict[
        asyncio.Task[tuple[int, str, dict[str, Any] | None, str | None, BaseException | None]],
        tuple[int, str],
    ] = {
        asyncio.create_task(run_one(index, item)): (index, item)
        for index, item in enumerate(queries)
    }
    done: set[asyncio.Task[tuple[int, str, dict[str, Any] | None, str | None, BaseException | None]]] = set()
    pending: set[asyncio.Task[tuple[int, str, dict[str, Any] | None, str | None, BaseException | None]]] = set()
    try:
        done, pending = await asyncio.wait(tasks.keys(), timeout=effective_batch_timeout)
    finally:
        unfinished = [task for task in tasks if not task.done()]
        for task in unfinished:
            task.cancel()
        if unfinished:
            await asyncio.gather(*unfinished, return_exceptions=True)

    outcomes: list[tuple[int, str, dict[str, Any] | None, str | None, BaseException | None]] = [
        task.result() for task in done
    ]
    for task in pending:
        index, item = tasks[task]
        err = TimeoutError(f"Batch deadline of {effective_batch_timeout:g}s exceeded")
        outcomes.append((index, item, None, _format_query_error(err, effective_batch_timeout), err))
    outcomes.sort(key=lambda entry: entry[0])
    records: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    groups: list[dict[str, Any]] = []
    warnings: list[str] = []
    seen_warnings: set[str] = set()
    failures: list[BaseException] = []

    def add_warning(text: str) -> None:
        if text and text not in seen_warnings:
            seen_warnings.add(text)
            warnings.append(text)

    for index, item, outcome, error, exc in outcomes:
        if error is not None or outcome is None:
            message = error or "Query failed"
            if exc is not None:
                failures.append(exc)
            groups.append({
                "error": message,
                "index": index,
                "ok": False,
                "query": item,
                "recordIds": [],
                "returned": 0,
            })
            add_warning(f"Query {index + 1} failed: {message}")
            continue
        sub_records = outcome.get("records") or []
        sub_data = outcome.get("data") if isinstance(outcome.get("data"), dict) else {}
        for warning in outcome.get("warnings") or []:
            add_warning(str(warning))
        record_ids: list[str] = []
        for record in sub_records:
            identifier = str(record.get("identifier", ""))
            if identifier:
                record_ids.append(identifier)
            if identifier not in seen_ids:
                seen_ids.add(identifier)
                records.append(record)
        groups.append({
            "hasMore": bool(sub_data.get("hasMore", False)),
            "index": index,
            "nextOffset": sub_data.get("nextOffset"),
            "offset": sub_data.get("offset", 0),
            "ok": True,
            "query": item,
            "recordIds": record_ids,
            "returned": len(sub_records),
            **({"total": sub_data["total"]} if "total" in sub_data and sub_data["total"] is not None else {}),
        })

    if groups and not any(group["ok"] for group in groups):
        raise _select_batch_failure(failures or [RuntimeError("All batch queries failed")])

    return _result(
        source,
        "search",
        records,
        data={
            "batch": True,
            "detail": detail,
            "groups": groups,
            "queryCount": len(queries),
            "returned": len(records),
        },
        warnings=warnings,
    )


def _arxiv_records(root: ET.Element, *, detail: str = "full") -> list[dict[str, Any]]:
    atom = {"atom": "http://www.w3.org/2005/Atom"}
    records: list[dict[str, Any]] = []
    compact = detail == "compact"
    for entry in root.findall("atom:entry", atom):
        raw_id = _clean(entry.findtext("atom:id", default="", namespaces=atom), 200)
        article_prefix = format_external_url("data_sources.arxiv.article_template", identifier="")
        identifier = raw_id.removeprefix(article_prefix).removeprefix(article_prefix.replace("https://", "http://", 1))
        if not re.fullmatch(r"(?:\d{4}\.\d{4,5}|[A-Za-z.-]+/\d{7})(?:v\d+)?", identifier):
            continue
        title = _clean(entry.findtext("atom:title", default="", namespaces=atom), 1_000) or f"arXiv {identifier}"
        if compact:
            title = _compact_title(title)
        abstract = None if compact else _clean(entry.findtext("atom:summary", default="", namespaces=atom), 20_000)
        authors = _compact_authors(
            [
                _clean(author.findtext("atom:name", default="", namespaces=atom), 200)
                for author in entry.findall("atom:author", atom)
            ],
            compact=compact,
        )
        published = _clean(entry.findtext("atom:published", default="", namespaces=atom), 40)
        structured = {"published": published} if compact else {
            "published": published, "updated": _clean(entry.findtext("atom:updated", default="", namespaces=atom), 40),
        }
        records.append(_record(
            "arxiv",
            identifier,
            title,
            format_external_url("data_sources.arxiv.article_template", identifier=identifier),
            structured,
            abstract=abstract or None,
            authors=authors,
            role="preprint",
            scope="abstract" if abstract else "metadata",
            peer_review_status="preprint",
            year=published[:4] if re.match(r"\d{4}", published) else None,
        ))
    return records


def _arxiv_total(root: ET.Element, returned: int) -> int:
    namespace = {"opensearch": "http://a9.com/-/spec/opensearch/1.1/"}
    raw = _clean(root.findtext("opensearch:totalResults", default="", namespaces=namespace), 32)
    return int(raw) if raw.isdigit() else returned


_ISO_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _date_window(from_date: str | None, to_date: str | None) -> tuple[str | None, str | None] | None:
    """Validate an optional retrieval window, or None when neither end is given.

    A systematic review declares its cutoff before it searches, and filtering the
    <=25 records a relevance-ordered provider happens to return is not that
    window — so the constraint has to reach the provider. Both ends are ISO dates
    and either may be omitted, which covers a cutoff (`to_date` only) and an
    interval (#1892).
    """
    start = (from_date or "").strip() or None
    end = (to_date or "").strip() or None
    for value in (start, end):
        if value is None:
            continue
        # A shape check alone would accept 2020-13-01; the provider would then
        # quietly return nothing, which reads like "no such literature".
        try:
            if not _ISO_DATE.fullmatch(value):
                raise ValueError
            datetime.strptime(value, "%Y-%m-%d")
        except ValueError:
            raise ValueError("from_date and to_date must be ISO dates (YYYY-MM-DD)") from None
    if start is not None and end is not None and start > end:
        raise ValueError("from_date must not be after to_date")
    return (start, end) if start is not None or end is not None else None


async def _arxiv_search(query: str | None, limit: int = 5, offset: int = 0,
                        from_date: str | None = None, to_date: str | None = None,
                        *, queries: list[str] | None = None, detail: str = "full") -> dict[str, Any]:
    normalized_detail = _normalize_detail(detail)
    window = _date_window(from_date, to_date)
    is_batch, query_list = _normalize_search_queries(query, queries)
    if is_batch:
        return await _run_batch_search(
            "arxiv",
            query_list,
            lambda item: _arxiv_search(item, limit, offset, from_date, to_date, detail=normalized_detail),
            max_concurrency=1,
            detail=normalized_detail,
        )
    single_query = query_list[0]
    normalized_query = single_query if ":" in single_query else f"all:{single_query}"
    if window is not None:
        start, end = window
        # arXiv spells its window as one bracketed range inside the query.
        submitted = (start or "0001-01-01").replace("-", "") + "0000"
        until = (end or "9999-12-31").replace("-", "") + "2359"
        normalized_query = f"({normalized_query}) AND submittedDate:[{submitted} TO {until}]"
    bounded_limit = max(1, min(limit, 25))
    bounded_offset = max(0, min(offset, 10_000))
    root = await _arxiv_feed({
        "max_results": bounded_limit,
        "search_query": normalized_query,
        "sortBy": "relevance",
        "sortOrder": "descending",
        "start": bounded_offset,
    })
    records = _arxiv_records(root, detail=normalized_detail)
    total = _arxiv_total(root, len(records))
    returned = len(records)
    next_offset = bounded_offset + returned
    has_more = returned > 0 and next_offset < total
    return _result(
        "arxiv", "search", records,
        data={
            "hasMore": has_more,
            "nextOffset": next_offset if has_more else None,
            "offset": bounded_offset,
            "query": single_query,
            "returned": returned,
            "sortBy": "relevance",
            "sortOrder": "descending",
            "total": total,
        },
        warnings=["arXiv records are preprints or e-prints; preserve the submitted version."],
    )


async def _arxiv_get_paper(identifier: str) -> dict[str, Any]:
    normalized = identifier.strip()
    if not re.fullmatch(r"(?:\d{4}\.\d{4,5}|[A-Za-z.-]+/\d{7})(?:v\d+)?", normalized):
        raise ValueError("Invalid arXiv identifier")
    root = await _arxiv_feed({"id_list": normalized, "max_results": 1})
    records = _arxiv_records(root)
    if not records:
        raise ValueError(f"arXiv record {normalized} was not found")
    return _result(
        "arxiv", "get_paper", records[:1],
        data={"requestedIdentifier": normalized, "returned": 1},
        warnings=["arXiv records are preprints or e-prints; preserve the submitted version."],
    )


async def _pubmed_search(query: str | None, limit: int = 5,
                         from_date: str | None = None, to_date: str | None = None,
                         *, offset: int = 0, queries: list[str] | None = None,
                         detail: str = "full") -> dict[str, Any]:
    normalized_detail = _normalize_detail(detail)
    window = _date_window(from_date, to_date)
    is_batch, query_list = _normalize_search_queries(query, queries)
    if is_batch:
        return await _run_batch_search(
            "pubmed",
            query_list,
            lambda item: _pubmed_search(item, limit, from_date, to_date, offset=offset, detail=normalized_detail),
            max_concurrency=2,
            detail=normalized_detail,
        )
    single_query = query_list[0]
    bounded_limit = max(1, min(limit, 25))
    bounded_offset = max(0, min(offset, 10_000))
    search_params: dict[str, Any] = {"db": "pubmed", "retmax": bounded_limit, "retmode": "json", "term": single_query}
    if bounded_offset > 0:
        search_params["retstart"] = bounded_offset
    if window is not None:
        # E-utilities filters by publication date with its own parameters and a
        # YYYY/MM/DD spelling.
        start, end = window
        # E-utilities translates a publication-date range only when both bounds are
        # present: a lone `maxdate` (or a lone `mindate`) is dropped from the query
        # translation and the provider returns the unfiltered set, which reads as
        # "no such literature". Fill the open end, as arXiv and Europe PMC already
        # do, so a bare cutoff still reaches the provider (#1892 review).
        search_params["mindate"] = (start or "1800-01-01").replace("-", "/")
        search_params["maxdate"] = (end or "2100-12-31").replace("-", "/")
        search_params["datetype"] = "pdat"
    async with _provider_request_slot("pubmed"):
        search = await _get_json(
            external_url("data_sources.ncbi.eutils_esearch"),
            params=search_params,
        )
    esearch = search.get("esearchresult", {})
    raw_count = esearch.get("count")
    total = int(raw_count) if str(raw_count).isdigit() else None
    raw_idlist = esearch.get("idlist", [])
    ids: list[str] = []
    consumed_raw = 0
    for raw_value in raw_idlist:
        consumed_raw += 1
        if re.fullmatch(r"\d{1,9}", str(raw_value)):
            ids.append(str(raw_value))
            if len(ids) >= bounded_limit:
                break
    if not ids:
        return _result("pubmed", "search", [], data={
            "hasMore": False,
            "nextOffset": None,
            "offset": bounded_offset,
            "query": single_query,
            "returned": 0,
            **({"total": total} if total is not None else {}),
        })
    async with _provider_request_slot("pubmed"):
        summaries = await _get_json(
            external_url("data_sources.ncbi.eutils_esummary"),
            params={"db": "pubmed", "id": ",".join(ids), "retmode": "json"},
        )
    result = summaries.get("result", {})
    records: list[dict[str, Any]] = []
    compact = normalized_detail == "compact"
    for pmid in ids:
        item = result.get(pmid, {})
        title = _clean(item.get("title"), 1_000) or f"PubMed {pmid}"
        if compact:
            title = _compact_title(title)
        authors = _compact_authors(
            [_clean(author.get("name"), 200) for author in item.get("authors", []) if isinstance(author, dict)],
            compact=compact,
        )
        pubdate = _clean(item.get("pubdate"), 40)
        structured = _compact_literature_metadata("pubmed", item) if compact and isinstance(item, dict) else item
        records.append(_record(
            "pubmed",
            pmid,
            title,
            format_external_url("data_sources.ncbi.pubmed_article_template", pmid=pmid),
            structured,
            authors=authors,
            role="primary-literature",
            scope="metadata",
            year=(re.search(r"\d{4}", pubdate).group(0) if re.search(r"\d{4}", pubdate) else None),
        ))
    returned = len(records)
    next_offset = bounded_offset + consumed_raw
    has_more = total is not None and returned > 0 and next_offset < total
    return _result("pubmed", "search", records, data={
        "hasMore": has_more,
        "nextOffset": next_offset if has_more else None,
        "offset": bounded_offset,
        "query": single_query,
        "returned": returned,
        **({"total": total} if total is not None else {}),
    })


async def _europe_pmc_search(query: str | None, limit: int = 5,
                             from_date: str | None = None, to_date: str | None = None,
                             *, offset: int = 0, queries: list[str] | None = None,
                             detail: str = "full") -> dict[str, Any]:
    normalized_detail = _normalize_detail(detail)
    window = _date_window(from_date, to_date)
    is_batch, query_list = _normalize_search_queries(query, queries)
    if is_batch:
        return await _run_batch_search(
            "europe-pmc",
            query_list,
            lambda item: _europe_pmc_search(item, limit, from_date, to_date, offset=offset, detail=normalized_detail),
            max_concurrency=2,
            detail=normalized_detail,
        )
    single_query = query_list[0]
    effective_query = single_query
    if window is not None:
        # Europe PMC takes the window inside the query itself.
        start, end = window
        effective_query = f"({effective_query}) AND (FIRST_PDATE:[{start or '1800-01-01'} TO {end or '2100-12-31'}])"
    bounded_limit = max(1, min(limit, 25))
    bounded_offset = max(0, min(offset, 10_000))
    compact = normalized_detail == "compact"
    records: list[dict[str, Any]] = []
    cursor = bounded_offset
    total: int | None = None

    for _ in range(_EUROPE_PMC_MAX_PAGE_FETCHES):
        page = (cursor // bounded_limit) + 1
        page_start = (page - 1) * bounded_limit
        skip = max(0, cursor - page_start)
        params: dict[str, Any] = {
            "format": "json",
            "pageSize": bounded_limit,
            "query": effective_query,
            "resultType": "lite" if compact else "core",
        }
        if page > 1:
            params["page"] = page
        async with _provider_request_slot("europe-pmc"):
            payload = await _get_json(
                external_url("data_sources.europe_pmc.search_api"),
                params=params,
            )
        raw_hit_count = payload.get("hitCount")
        if total is None and (isinstance(raw_hit_count, int) or str(raw_hit_count).isdigit()):
            total = int(raw_hit_count)
        raw_items = payload.get("resultList", {}).get("result", [])
        if not raw_items or skip >= len(raw_items):
            break
        for item in raw_items[skip:]:
            cursor += 1
            pmcid = _clean(item.get("pmcid"), 32).upper()
            source_id = _clean(item.get("id"), 80)
            source = _clean(item.get("source"), 20).upper()
            identifier = pmcid if re.fullmatch(r"PMC\d{1,12}", pmcid) else source_id
            if not identifier:
                continue
            title = _clean(item.get("title"), 1_000) or f"Europe PMC {identifier}"
            if compact:
                title = _compact_title(title)
            abstract = None if compact else _clean(item.get("abstractText"), 20_000)
            url = (
                format_external_url("data_sources.europe_pmc.pmc_article_template", identifier=pmcid)
                if pmcid
                else format_external_url(
                    "data_sources.europe_pmc.article_template", source=source or "MED", identifier=source_id
                )
            )
            year_raw = _clean(item.get("firstPublicationDate") or item.get("pubYear"), 40)
            structured = _compact_literature_metadata("europe-pmc", item) if compact else item
            authors = _compact_authors(
                [name.strip() for name in _clean(item.get("authorString"), 4_000).split(",")],
                compact=compact,
            )
            records.append(_record(
                "europe-pmc",
                identifier,
                title,
                url,
                structured,
                abstract=abstract or None,
                authors=authors,
                role="primary-literature",
                scope="abstract" if abstract else "metadata",
                year=year_raw[:4] or None,
            ))
            if len(records) >= bounded_limit:
                break
        if len(records) >= bounded_limit or len(raw_items) < bounded_limit:
            break
        if total is not None and cursor >= total:
            break

    returned = len(records)
    next_offset = cursor
    has_more = total is not None and returned > 0 and next_offset < total
    return _result("europe-pmc", "search", records, data={
        "hasMore": has_more,
        "nextOffset": next_offset if has_more else None,
        "offset": bounded_offset,
        "query": single_query,
        "returned": returned,
        **({"total": total} if total is not None else {}),
    })


async def _pmc_pdf_candidate(source: str, identifier: str) -> dict[str, Any]:
    pmcid = identifier.strip().upper()
    if source == "pubmed":
        async with _provider_request_slot("pubmed"):
            links = await _get_text(
                external_url("data_sources.ncbi.eutils_elink"),
                params={"db": "pmc", "dbfrom": "pubmed", "id": identifier, "linkname": "pubmed_pmc", "retmode": "xml"},
                accept="application/xml",
                fixed_endpoint=True,
            )
        root = ET.fromstring(links)
        linked = root.findtext(".//LinkSetDb/Link/Id", default="")
        if not re.fullmatch(r"\d{1,12}", linked):
            raise ValueError(f"PubMed {identifier} has no linked open-access PMC record")
        pmcid = f"PMC{linked}"
    if not re.fullmatch(r"PMC\d{1,12}", pmcid):
        raise ValueError("PDF preparation requires a PMID or PMCID")
    # PMC retired the OA Web Service (oa.fcgi) in 2026; the service that replaced
    # it is the PMC OA package bucket. Ask it for this record's keys instead of
    # asking a locator that no longer answers, so a provider retirement degrades
    # into "this record has no package" rather than "the download tool is gone".
    # The bucket is a fixed service path with no record identifier, so a "gone"
    # answer is an endpoint outage, not a missing record.
    bucket = external_url("data_sources.ncbi.pmc_oa_package_bucket").rstrip("/") + "/"
    # The listing is S3 XML, so its elements carry the S3 namespace; match on the
    # local name to stay independent of the exact namespace URI.
    keys: list[str] = []
    continuation: str | None = None
    while True:
        # `list-type=2` makes the bucket answer in the V2 document shape, whose
        # `NextContinuationToken` is the token the next page sends. The default
        # V1 listing returns `NextMarker` instead, so without `list-type=2` a
        # truncated page carries no continuation token and the walk below would
        # refuse records it can serve. The prefix carries the trailing dot so a
        # longer PMCID (``PMC1230`` next to ``PMC123``) cannot flood the window.
        params: dict[str, Any] = {"prefix": f"{pmcid}.", "list-type": "2", "max-keys": "40"}
        if continuation:
            params["continuation-token"] = continuation
        listing = await _get_text(
            bucket,
            params=params,
            accept="application/xml",
            fixed_endpoint=True,
        )
        root = ET.fromstring(listing)
        keys += [key.text.strip() for key in root.findall(".//{*}Contents/{*}Key") if key.text]
        # A version directory with many files can exceed the 40-key window, and
        # the record's own article PDF can live in the first page while a newer
        # version sits behind the boundary. Walk the listing to its end instead
        # of refusing on truncation, so a bucket that can serve the record keeps
        # serving it (#1049).
        if root.findtext(".//{*}IsTruncated", default="false").strip().lower() != "true":
            break
        next_token = root.findtext(".//{*}NextContinuationToken", default="").strip()
        if not next_token:
            raise ValueError("PMC OA package listing is truncated without a continuation token")
        continuation = next_token
    # Prefer the version whose directory holds the article PDF named after the
    # record itself (`<PMCID>.<n>/<PMCID>.<n>.pdf`). A package directory can also
    # hold supplements (`srep32040-s1.pdf`, `mmc1.pdf`, `peerj-*.pdf`), and those
    # sort after the article basename, so "take the last PDF" hands the supplement
    # to the reader as if it were the article (#1049).
    article_keys = [
        key for key in keys
        if re.fullmatch(rf"{pmcid}\.\d+/{pmcid}\.\d+\.pdf", key)
    ]
    if not article_keys:
        raise ValueError("PMC OA record does not provide a PDF")
    def version_of(key: str) -> int:
        return int(re.match(rf"{pmcid}\.(\d+)/", key).group(1))
    # The newest version is the largest integer revision, not the lexicographic
    # maximum: PMC123.10 sorts before PMC123.2 as a string.
    key = max(article_keys, key=version_of)
    href = bucket + key
    if not href.startswith(bucket):
        raise ValueError("PMC OA PDF URL escaped its fixed host allowlist")
    license_name = "NCBI PMC open-access article license"
    return _result(source, "prepare_paper_download", [], artifacts=[{
        "attribution": "Open-access article PDF provided by PubMed Central.",
        "format": "pdf",
        "id": f"{source}:{identifier}:pdf",
        "kind": "paper",
        "license": license_name,
        "logicalName": f"{source}-{identifier}-{pmcid}.pdf",
        "mimeType": "application/pdf",
        "sourceId": source,
        "sourceRecordId": identifier,
        "sourceUrl": href,
    }], warnings=["The PDF is a download candidate and has not been downloaded or read yet."])


@SERVER.tool()
async def arxiv_search(query: str | None = None, limit: int = 5, offset: int = 0,
                       from_date: str | None = None, to_date: str | None = None,
                       queries: list[str] | None = None, detail: str = "full") -> dict[str, Any]:
    """Search arXiv metadata and abstracts, supporting batch queries and compact shortlists."""
    return await _arxiv_search(query, limit, offset, from_date, to_date, queries=queries, detail=detail)


@SERVER.tool()
async def arxiv_get_paper(identifier: str) -> dict[str, Any]:
    """Get complete arXiv metadata and abstract for one versioned identifier."""
    return await _arxiv_get_paper(identifier)


@SERVER.tool()
async def arxiv_prepare_paper_download(identifier: str) -> dict[str, Any]:
    """Prepare an arXiv PDF download candidate."""
    normalized = identifier.strip()
    if not re.fullmatch(r"(?:\d{4}\.\d{4,5}|[A-Za-z.-]+/\d{7})(?:v\d+)?", normalized):
        raise ValueError("Invalid arXiv identifier")
    return _result("arxiv", "prepare_paper_download", [], artifacts=[{
        "attribution": "arXiv e-print provided by Cornell University.",
        "format": "pdf",
        "id": f"arxiv:{normalized}:pdf",
        "kind": "paper",
        "license": "Per-record arXiv submission license",
        "logicalName": f"arxiv-{normalized.replace('/', '_')}.pdf",
        "mimeType": "application/pdf",
        "sourceId": "arxiv",
        "sourceRecordId": normalized,
        "sourceUrl": format_external_url("data_sources.arxiv.pdf_template", identifier=normalized),
    }], warnings=["The PDF is a download candidate and has not been downloaded or read yet."])


@SERVER.tool()
async def pubmed_search(query: str | None = None, limit: int = 5, offset: int = 0,
                        from_date: str | None = None, to_date: str | None = None,
                        queries: list[str] | None = None, detail: str = "full") -> dict[str, Any]:
    """Search PubMed metadata, supporting batch queries, pagination, and compact shortlists."""
    return await _pubmed_search(query, limit, from_date, to_date, offset=offset, queries=queries, detail=detail)


@SERVER.tool()
async def pubmed_prepare_paper_download(identifier: str) -> dict[str, Any]:
    """Prepare the linked open-access PMC PDF for a PMID."""
    if not re.fullmatch(r"\d{1,9}", identifier.strip()):
        raise ValueError("PubMed PDF preparation requires a PMID")
    return await _pmc_pdf_candidate("pubmed", identifier.strip())


@SERVER.tool(name="europe-pmc_search")
async def europe_pmc_search(query: str | None = None, limit: int = 5, offset: int = 0,
                            from_date: str | None = None, to_date: str | None = None,
                            queries: list[str] | None = None, detail: str = "full") -> dict[str, Any]:
    """Search Europe PMC metadata and abstracts, supporting batch queries, pagination, and compact shortlists."""
    return await _europe_pmc_search(query, limit, from_date, to_date, offset=offset, queries=queries, detail=detail)


@SERVER.tool(name="europe-pmc_prepare_paper_download")
async def europe_pmc_prepare_paper_download(identifier: str) -> dict[str, Any]:
    """Prepare an open-access PMC PDF for a PMCID."""
    return await _pmc_pdf_candidate("europe-pmc", identifier)


# bioRxiv / medRxiv


_PREPRINT_PAGE_SIZE = 30
_PREPRINT_MAX_PAGES = 20
_PREPRINT_CONCURRENCY = 4
# The Node MCP transport kills a search tool call after 30 s, so the scan has
# to leave room for the response to travel back.
_PREPRINT_SCAN_SECONDS = 20.0
# The provider uses this status for a window that legitimately holds no posts;
# it carries no total and an empty collection, exactly like a rejection.
_PREPRINT_EMPTY_STATUS = "no posts found"


def _preprint_provider_message(payload: Any) -> dict[str, Any]:
    messages = payload.get("messages") if isinstance(payload, dict) else None
    if isinstance(messages, list) and messages and isinstance(messages[0], dict):
        return messages[0]
    return {}


def _preprint_status(payload: Any) -> str:
    return str(_preprint_provider_message(payload).get("status", "")).strip().lower()


def _preprint_total(payload: Any) -> int | None:
    total = _preprint_provider_message(payload).get("total")
    try:
        return max(0, int(total))
    except (TypeError, ValueError):
        return None


def _require_preprint_provider_ok(server: str, payload: Any) -> None:
    status = str(_preprint_provider_message(payload).get("status", "")).strip()
    # Rejected requests still return HTTP 200 with an empty collection, so the
    # provider's status message is the only failure signal available. An empty
    # window is not a rejection: it reports its own status, and the caller
    # turns that into "no preprints published between ...".
    if status and status.lower() not in {"ok", _PREPRINT_EMPTY_STATUS}:
        raise RuntimeError(f"{server} rejected the preprint request: {status}")


def _preprint_record(server: str, item: dict[str, Any]) -> dict[str, Any]:
    doi = str(item.get("doi", ""))
    title = str(item.get("title", doi))
    url = format_external_url(
        "data_sources.preprints.content_template", server=server, doi=doi, version=item.get("version", "1")
    )
    return _record(
        server,
        doi,
        title,
        url,
        item,
        abstract=str(item.get("abstract", "")) or None,
        authors=[name.strip() for name in str(item.get("authors", "")).split(";") if name.strip()],
        role="preprint",
        scope="abstract",
        warnings=["This record is a preprint and has not completed peer review."],
        year=str(item.get("date", ""))[:4] or None,
    )


async def _preprint_search(server: str, query: str, days: int, limit: int, category: str | None) -> dict[str, Any]:
    if not query.strip():
        raise ValueError("query must not be empty")
    if days < 1:
        raise ValueError("days must be at least 1")
    # The provider only accepts yyyy-mm-dd ranges; UTC keeps "today" from
    # landing in the future for the provider's timezone.
    end = datetime.now(UTC).date()
    start = end - timedelta(days=days - 1)
    params = {"category": category} if category else None
    deadline = time.monotonic() + _PREPRINT_SCAN_SECONDS

    terms = query.lower().split()
    records: list[dict[str, Any]] = []
    seen: set[str] = set()
    # Offsets whose records have actually been scanned; pages overlap by design
    # at the tail, so the reported coverage counts distinct records.
    covered: set[int] = set()
    pages: dict[int, Any] = {}
    truncated = False

    def absorb(cursor: int) -> bool:
        """Scan one page newest-first; True when the caller's limit is met."""
        payload = pages[cursor]
        collection = payload.get("collection", []) if isinstance(payload, dict) else []
        covered.update(range(cursor, cursor + len(collection)))
        for item in reversed(collection):
            doi = str(item.get("doi", ""))
            if doi in seen:
                continue
            searchable = " ".join(
                str(item.get(key, "")) for key in ("title", "abstract", "authors", "category")
            ).lower()
            if terms and not all(term in searchable for term in terms):
                continue
            seen.add(doi)
            records.append(_preprint_record(server, item))
            if len(records) >= limit:
                return True
        return False

    # One connection for the whole scan: every page otherwise pays a fresh TLS
    # handshake, which is what pushed a full scan past the tool deadline.
    async with httpx.AsyncClient(timeout=TIMEOUT, follow_redirects=False) as client:

        async def fetch(cursor: int) -> Any:
            url = format_external_url(
                "data_sources.preprints.details_by_range_template",
                server=server,
                start=start.isoformat(),
                end=end.isoformat(),
                cursor=cursor,
            )
            for attempt in range(2):
                try:
                    return await _get_json(url, params=params, client=client)
                except (json.JSONDecodeError, UnicodeDecodeError) as error:
                    # Retry the same page within the scan deadline. Never expose
                    # provider response text or turn a parse failure into zero hits.
                    if attempt:
                        message = f"{server} returned invalid JSON for a preprint search page after retry"
                        raise StructuredToolFailure(
                            message,
                            envelope=failure_envelope(
                                "provider", message=message, failure_kind="invalid-json",
                                phase="response", tool_id=f"{server}_search_preprints",
                            ),
                            cause=error,
                        ) from error
                except (UnreachableProvider, httpx.TransportError) as error:
                    # A decorated failure keeps the provider-side exception on
                    # `cause`; a transport error raised at this seam directly
                    # (a mock, or a caller that skips the helper) is its own.
                    cause = getattr(error, "cause", None) or error
                    if isinstance(cause, httpx.TimeoutException):
                        raise
                    # The provider can close an idle keep-alive connection
                    # between pages; one retry reconnects instead of failing
                    # the whole scan. The pool discards the broken connection.
                    if attempt:
                        raise

        try:
            # The probe is the first thing the search does, so it has to be
            # inside the same budget; otherwise a slow first page alone can put
            # the call past the transport deadline before any scan begins.
            pages[0] = await asyncio.wait_for(
                fetch(0), timeout=max(0.0, deadline - time.monotonic())
            )
        except TimeoutError:
            window = f"{start.isoformat()} to {end.isoformat()}"
            return _result(server, "search_preprints", [], warnings=[
                f"The provider did not answer the first page for {window} within the "
                f"{_PREPRINT_SCAN_SECONDS:.0f}-second time budget, so no preprints were scanned; "
                "try again or narrow the window."
            ])
        _require_preprint_provider_ok(server, pages[0])
        total = _preprint_total(pages[0])
        if total is None and _preprint_status(pages[0]) == _PREPRINT_EMPTY_STATUS:
            total = 0
        if total is None:
            queue = [0]
        else:
            # The provider serves the window oldest-first and the trailing path
            # segment is a record offset (cursor 1 starts one record after
            # cursor 0), so scan from the newest offset down to the oldest. The
            # probe already paid for offset 0, so it is reused as the tail
            # instead of being fetched again.
            newest_cursor = max(0, total - _PREPRINT_PAGE_SIZE)
            queue = list(range(newest_cursor, 0, -_PREPRINT_PAGE_SIZE))[:_PREPRINT_MAX_PAGES - 1]
            if 0 not in queue:
                queue.append(0)

        first_batch = True
        while queue and len(records) < limit:
            if queue[0] in pages:
                if absorb(queue.pop(0)):
                    break
                continue
            if time.monotonic() >= deadline:
                truncated = True
                break
            # The newest page is fetched alone, because it usually fills the
            # limit; only a scan that needs more pays for parallel requests.
            width = 1 if first_batch else _PREPRINT_CONCURRENCY
            first_batch = False
            batch: list[int] = []
            while queue and len(batch) < width and queue[0] not in pages:
                batch.append(queue.pop(0))
            # Each page gets the budget that is left; a page that does not
            # answer in time is dropped, but the rest of the batch is still
            # used rather than thrown away with it.
            remaining = max(0.0, deadline - time.monotonic())
            outcomes = await asyncio.gather(
                *(asyncio.wait_for(fetch(cursor), timeout=remaining) for cursor in batch),
                return_exceptions=True,
            )
            for cursor, outcome in zip(batch, outcomes):
                if isinstance(outcome, BaseException):
                    # A wrapped transport failure keeps the provider-side
                    # exception on `cause`; classify on that, so a page that only
                    # timed out is dropped instead of discarding the pages that
                    # did answer in the same batch.
                    cause = getattr(outcome, "cause", None) or outcome
                    if isinstance(cause, (TimeoutError, httpx.TimeoutException)):
                        truncated = True
                        continue
                    raise outcome
                _require_preprint_provider_ok(server, outcome)
                pages[cursor] = outcome
            for cursor in batch:
                if cursor in pages and absorb(cursor):
                    break
            if truncated:
                break

    scanned = len(covered)
    window = f"{start.isoformat()} to {end.isoformat()}"
    if total == 0:
        warning = f"The provider reports no preprints published between {window}."
    elif total is None:
        warning = (
            f"The provider did not report a total for {window}, so only the first {scanned} preprints "
            "(oldest first) were scanned; text filtering was applied client-side."
        )
    else:
        warning = (
            f"Scanned {scanned} of {total} preprints published between {window}, newest first; "
            "text filtering was applied client-side."
        )
    if truncated:
        warning += (
            f" The scan stopped at its {_PREPRINT_SCAN_SECONDS:.0f}-second time budget after "
            f"{scanned} preprints, so older matches may be missing."
        )
    return _result(server, "search_preprints", records, warnings=[warning])


async def _preprint_lookup(server: str, doi: str) -> dict[str, Any]:
    payload = await _get_json(format_external_url(
        "data_sources.preprints.details_by_doi_template", server=server, doi=quote(doi, safe="/")
    ))
    records = []
    for item in payload.get("collection", []):
        identifier = str(item.get("doi", doi))
        title = str(item.get("title", identifier))
        url = format_external_url(
            "data_sources.preprints.content_template",
            server=server,
            doi=identifier,
            version=item.get("version", "1"),
        )
        records.append(_record(
            server, identifier, title, url, item,
            abstract=str(item.get("abstract", "")) or None,
            authors=[name.strip() for name in str(item.get("authors", "")).split(";") if name.strip()],
            role="preprint", scope="abstract",
            warnings=["This record is a preprint and has not completed peer review."],
            year=str(item.get("date", ""))[:4] or None,
        ))
    return _result(server, "lookup_doi", records)

# bioRxiv and medRxiv mint new DOIs under 10.64898/ while older records keep
# 10.1101/. The product manifest (`PREPRINT_DOI_PREFIXES`) accepts the same set;
# keep both lists in step (config/test/external-urls.test.mjs checks them).
_PREPRINT_DOI_RE = re.compile(r"10\.(?:1101|64898)/.+")


async def _preprint_prepare_pdf(server: str, doi: str, version: int | None) -> dict[str, Any]:
    normalized = doi.strip()
    if not _PREPRINT_DOI_RE.fullmatch(normalized):
        raise ValueError(
            "doi must be a bioRxiv/medRxiv DOI beginning with 10.1101/ or 10.64898/"
        )
    payload = await _get_json(format_external_url(
        "data_sources.preprints.details_by_doi_template", server=server, doi=quote(normalized, safe="/")
    ))
    collection = payload.get("collection", [])
    if not collection:
        raise ValueError(f"{server} did not return a record for {normalized}")
    versions = [
        int(item.get("version", 1))
        for item in collection
        if str(item.get("version", "1")).isdigit()
    ]
    selected_version = version if version is not None else max(versions or [1])
    if selected_version not in versions:
        raise ValueError(f"{server} record {normalized} does not provide version {selected_version}")
    logical_doi = normalized.replace("/", "_")
    return _result(server, "prepare_paper_download", [], artifacts=[{
        "attribution": f"Preprint PDF provided by {server}.",
        "format": "pdf",
        "id": f"{server}:{normalized}:v{selected_version}:pdf",
        "kind": "paper",
        "license": f"{server} article license; verify the per-record license before redistribution",
        "logicalName": f"{server}-{logical_doi}-v{selected_version}.pdf",
        "mimeType": "application/pdf",
        "sourceId": server,
        "sourceRecordId": normalized,
        "sourceUrl": format_external_url(
            "data_sources.preprints.pdf_template",
            server=server,
            doi=normalized,
            version=selected_version,
        ),
    }], warnings=["The PDF is a download candidate and has not been downloaded or read yet."])


@SERVER.tool()
async def biorxiv_search_preprints(query: str, days: int = 30, limit: int = 5, category: str | None = None) -> dict[str, Any]:
    """Search recent bioRxiv preprints."""
    return await _preprint_search("biorxiv", query, days, limit, category)


@SERVER.tool()
async def biorxiv_lookup_doi(doi: str) -> dict[str, Any]:
    """Look up a bioRxiv DOI."""
    return await _preprint_lookup("biorxiv", doi)

@SERVER.tool()
async def biorxiv_prepare_paper_download(doi: str, version: int | None = None) -> dict[str, Any]:
    """Prepare a bioRxiv PDF candidate without downloading bytes."""
    return await _preprint_prepare_pdf("biorxiv", doi, version)


@SERVER.tool()
async def medrxiv_search_preprints(query: str, days: int = 30, limit: int = 5, category: str | None = None) -> dict[str, Any]:
    """Search recent medRxiv preprints."""
    return await _preprint_search("medrxiv", query, days, limit, category)


@SERVER.tool()
async def medrxiv_lookup_doi(doi: str) -> dict[str, Any]:
    """Look up a medRxiv DOI."""
    return await _preprint_lookup("medrxiv", doi)


@SERVER.tool()
async def medrxiv_prepare_paper_download(doi: str, version: int | None = None) -> dict[str, Any]:
    """Prepare a medRxiv PDF candidate without downloading bytes."""
    return await _preprint_prepare_pdf("medrxiv", doi, version)


# RCSB PDB


async def _pdb_entry(pdb_id: str) -> dict[str, Any]:
    normalized = pdb_id.upper()
    if not re.fullmatch(r"[A-Z0-9]{4}", normalized):
        raise ValueError("pdb_id must contain four letters or digits")
    return await _get_json(format_external_url("data_sources.rcsb.entry_template", identifier=normalized))


def _pdb_record(pdb_id: str, data: dict[str, Any]) -> dict[str, Any]:
    title = str(data.get("struct", {}).get("title") or f"PDB {pdb_id}")
    info = data.get("rcsb_entry_info", {})
    accession = data.get("rcsb_accession_info", {})
    return _record(
        "pdb", pdb_id, title,
        format_external_url("data_sources.rcsb.structure_template", identifier=pdb_id), data,
        scope="curated-record",
        year=str(accession.get("initial_release_date", ""))[:4] or None,
        warnings=[
            f"Experimental method/resolution metadata must be interpreted from the structured record; resolution_combined={info.get('resolution_combined')}."
        ],
    )


@SERVER.tool()
async def pdb_search_structures(query: str, limit: int = 5) -> dict[str, Any]:
    """Full-text search released PDB structures."""
    search = await _post_json(external_url("data_sources.rcsb.search_api"), {
        "query": {"type": "terminal", "service": "full_text", "parameters": {"value": query}},
        "request_options": {"paginate": {"start": 0, "rows": min(limit, 25)}},
        "return_type": "entry",
    })
    records = []
    for hit in search.get("result_set", [])[:limit]:
        pdb_id = str(hit.get("identifier", "")).upper()
        if pdb_id:
            records.append(_pdb_record(pdb_id, await _pdb_entry(pdb_id)))
    return _result("pdb", "search_structures", records)


@SERVER.tool()
async def pdb_lookup_structure(pdb_id: str) -> dict[str, Any]:
    """Look up one PDB structure."""
    normalized = pdb_id.upper()
    return _result("pdb", "lookup_structure", [_pdb_record(normalized, await _pdb_entry(normalized))])


@SERVER.tool()
async def pdb_prepare_structure_download(pdb_id: str, format: str = "cif") -> dict[str, Any]:
    """Prepare an RCSB structure file candidate without downloading bytes."""
    normalized = pdb_id.upper()
    await _pdb_entry(normalized)
    if format not in {"cif", "pdb"}:
        raise ValueError("format must be cif or pdb")
    return _result("pdb", "prepare_structure_download", [], artifacts=[{
        "attribution": "Structure file provided by RCSB PDB.",
        "format": format,
        "id": f"pdb:{normalized}:{format}",
        "kind": "structure",
        "license": "RCSB PDB data usage policy",
        "logicalName": f"{normalized}.{format}",
        "mimeType": "chemical/x-mmcif" if format == "cif" else "chemical/x-pdb",
        "sourceId": "pdb",
        "sourceRecordId": normalized,
        "sourceUrl": format_external_url(
            "data_sources.rcsb.download_template", identifier=normalized, format=format
        ),
    }])


# Ensembl


def _ensembl_record(identifier: str, data: Any, kind: str) -> dict[str, Any]:
    item = data if isinstance(data, dict) else {}
    title = str(item.get("display_name") or item.get("external_name") or f"Ensembl {kind} {identifier}")
    return _record(
        "ensembl", identifier, title,
        format_external_url("data_sources.ensembl.id_template", identifier=identifier),
        data, scope="curated-record",
    )


async def _ensembl_lookup(identifier: str, tool: str) -> dict[str, Any]:
    data = await _get_json(
        format_external_url("data_sources.ensembl.lookup_template", identifier=quote(identifier)),
        params={"expand": 1},
    )
    return _result("ensembl", tool, [_ensembl_record(identifier, data, tool)])


@SERVER.tool()
async def ensembl_lookup_gene(id: str, species: str = "human") -> dict[str, Any]:
    """Look up one Ensembl gene stable ID."""
    del species
    return await _ensembl_lookup(id, "lookup_gene")


@SERVER.tool()
async def ensembl_lookup_transcript(id: str, species: str = "human") -> dict[str, Any]:
    """Look up one Ensembl transcript stable ID."""
    del species
    return await _ensembl_lookup(id, "lookup_transcript")


@SERVER.tool()
async def ensembl_overlap_region(region: str, species: str = "human", feature: str = "gene") -> dict[str, Any]:
    """Retrieve Ensembl features overlapping a region."""
    data = await _get_json(
        format_external_url(
            "data_sources.ensembl.overlap_template",
            species=quote(species),
            region=quote(region, safe=":.-"),
        ),
        params={"feature": feature},
    )
    records = [
        _ensembl_record(str(item.get("id", f"{region}:{index}")), item, feature)
        for index, item in enumerate(data[:100])
    ]
    return _result("ensembl", "overlap_region", records, warnings=["Results are capped at 100 features."])


@SERVER.tool()
async def ensembl_variant_consequence(id: str, species: str = "human") -> dict[str, Any]:
    """Fetch Ensembl VEP consequences for a known variant."""
    data = await _get_json(format_external_url(
        "data_sources.ensembl.vep_template", species=quote(species), identifier=quote(id)
    ))
    record = _record(
        "ensembl", id, f"Variant consequences for {id}",
        format_external_url("data_sources.ensembl.variation_template", species=species, identifier=quote(id)),
        data, scope="analysis-result",
    )
    return _result("ensembl", "variant_consequence", [record])


# Reactome


@SERVER.tool()
async def reactome_search_pathways(query: str, limit: int = 5, species: str = "Homo sapiens") -> dict[str, Any]:
    """Search Reactome pathways."""
    data = await _get_json(
        external_url("data_sources.reactome.search_api"),
        params={"query": query, "species": species, "types": "Pathway", "cluster": "true"},
    )
    entries = data.get("results", data if isinstance(data, list) else [])
    records = []
    for item in entries[:limit]:
        identifier = str(item.get("stId") or item.get("dbId") or "")
        title = str(item.get("name") or item.get("displayName") or identifier)
        if identifier:
            records.append(_record(
                "reactome", identifier, title,
                format_external_url("data_sources.reactome.detail_template", identifier=identifier),
                item, scope="curated-record",
            ))
    return _result("reactome", "search_pathways", records)


@SERVER.tool()
async def reactome_lookup_pathway(id: str) -> dict[str, Any]:
    """Look up one Reactome stable pathway identifier."""
    data = await _get_json(format_external_url("data_sources.reactome.data_query_template", identifier=quote(id)))
    title = str(data.get("displayName") or id)
    return _result("reactome", "lookup_pathway", [
        _record(
            "reactome", id, title,
            format_external_url("data_sources.reactome.detail_template", identifier=id),
            data, scope="curated-record",
        )
    ])


@SERVER.tool()
async def reactome_enrichment(identifiers: list[str], species: str = "Homo sapiens") -> dict[str, Any]:
    """Run Reactome over-representation analysis."""
    if not identifiers or len(identifiers) > 500:
        raise ValueError("identifiers must contain 1 to 500 values")
    async with httpx.AsyncClient(timeout=60, follow_redirects=False) as client:
        analysis_url = external_url("data_sources.reactome.analysis_api")
        try:
            response = await client.post(
                analysis_url,
                content="\n".join(identifiers),
                params={"pageSize": 100, "page": 1, "species": species},
                headers={"accept": "application/json", "content-type": "text/plain"},
            )
        except httpx.TransportError as error:
            raise describe_transport_failure(error, method="POST", url=analysis_url, timeout=60) from error
        _raise_for_status(response, fixed_endpoint=True)
        data = response.json()
    pathways = data.get("pathways", [])
    records = []
    for item in pathways[:100]:
        identifier = str(item.get("stId") or "")
        if identifier:
            records.append(_record(
                "reactome", identifier, str(item.get("name") or identifier),
                format_external_url("data_sources.reactome.detail_template", identifier=identifier),
                item, scope="analysis-result",
            ))
    return _result("reactome", "enrichment", records, data={"summary": data.get("summary")})


# NCBI ClinVar / GEO helpers


async def _entrez_search(db: str, term: str, limit: int) -> list[str]:
    data = await _get_json(
        external_url("data_sources.ncbi.eutils_esearch"),
        params={"db": db, "retmax": min(limit, 25), "retmode": "json", "term": term},
    )
    return [str(item) for item in data.get("esearchresult", {}).get("idlist", [])]


async def _entrez_summary(db: str, ids: list[str]) -> list[dict[str, Any]]:
    if not ids:
        return []
    data = await _get_json(
        external_url("data_sources.ncbi.eutils_esummary"),
        params={"db": db, "id": ",".join(ids), "retmode": "json", "version": "2.0"},
    )
    result = data.get("result", {})
    return [result[item] for item in result.get("uids", ids) if isinstance(result.get(item), dict)]


def _clinvar_record(item: dict[str, Any]) -> dict[str, Any]:
    identifier = str(item.get("accession") or item.get("uid") or item.get("variation_id") or "")
    title = str(item.get("title") or item.get("variation_name") or f"ClinVar {identifier}")
    return _record(
        "clinvar", identifier, title,
        format_external_url(
            "data_sources.ncbi.clinvar_variation_template",
            variation_id=item.get("variation_id") or item.get("uid"),
        ),
        item, scope="curated-record",
        warnings=["Review status and conflicting submissions must not be collapsed into one assertion."],
    )


@SERVER.tool()
async def clinvar_search_variants(query: str, limit: int = 5) -> dict[str, Any]:
    """Search ClinVar with Entrez syntax."""
    items = await _entrez_summary("clinvar", await _entrez_search("clinvar", query, limit))
    return _result("clinvar", "search_variants", [_clinvar_record(item) for item in items])


@SERVER.tool()
async def clinvar_lookup_accession(accession: str) -> dict[str, Any]:
    """Look up a ClinVar accession."""
    ids = await _entrez_search("clinvar", f"{accession}[accn]", 5)
    items = await _entrez_summary("clinvar", ids)
    return _result("clinvar", "lookup_accession", [_clinvar_record(item) for item in items])


@SERVER.tool()
async def clinvar_get_assertions(accession: str) -> dict[str, Any]:
    """Retrieve the full ClinVar XML assertion record."""
    ids = await _entrez_search("clinvar", f"{accession}[accn]", 5)
    xml = await _get_text(
        external_url("data_sources.ncbi.eutils_efetch"),
        params={"db": "clinvar", "id": ",".join(ids), "rettype": "vcv", "retmode": "xml"},
        accept="application/xml",
    ) if ids else ""
    return _result(
        "clinvar", "get_assertions", [],
        data={"accession": accession, "xml": xml[:4_000_000]},
        warnings=["Assertion XML is untrusted source data; preserve individual SCV submissions and review status."],
    )


# ChEMBL


def _chembl_records(kind: str, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    records = []
    for item in items:
        identifier = str(item.get(f"{kind}_chembl_id") or item.get("activity_id") or item.get("molecule_chembl_id") or "")
        title = str(item.get("pref_name") or item.get("target_pref_name") or item.get("standard_type") or identifier)
        if identifier:
            # ChEMBL retired explore/molecule; explore/compound is the live molecule page
            # (compound_report_card is only a 301 hop to it).
            template = (
                "data_sources.chembl.molecule_template"
                if kind == "molecule"
                else "data_sources.chembl.explore_template"
            )
            records.append(_record(
                "chembl", identifier, title,
                format_external_url(
                    template,
                    kind=kind,
                    identifier=identifier.removeprefix("CHEMBL"),
                ),
                item, scope="curated-record",
            ))
    return records


# EBI's ChEMBL API answers a burst of identical requests with 500s and then
# recovers, so one bounded retry turns most of those into a normal answer.
_CHEMBL_RETRY_SECONDS = 1.5
# Errors a retry cannot fix: the provider is refusing the request itself.
_CHEMBL_PERMANENT_HTTP = frozenset({400, 401, 403, 404, 405, 406, 410, 422})


async def _chembl_get_json(url: str, params: dict[str, Any]) -> dict[str, Any]:
    """GET one stable ChEMBL collection, retrying a transient 5xx once.

    Both endpoints are idempotent reads, unlike a governed mutation; one extra
    attempt after a short pause is what the Windows run's 500s needed. A
    timeout is not retried here -- the tool's own deadline is nearly spent by
    then, and the browser-side broker already reports it as retryable.
    """
    last: Exception | None = None
    for attempt in range(2):
        try:
            data = await _get_json(url, params=params)
            return data if isinstance(data, dict) else {}
        except httpx.TimeoutException:
            raise
        except httpx.TransportError as error:
            last = error
        except RuntimeError as error:
            if attempt or not _chembl_is_transient_failure(error):
                raise
            last = error
        if attempt == 0:
            await asyncio.sleep(_CHEMBL_RETRY_SECONDS)
    raise last if last is not None else RuntimeError("ChEMBL request failed")


def _chembl_is_transient_failure(error: Exception) -> bool:
    """True for the 5xx/429 shapes a second attempt can clear."""
    message = str(error)
    if "SOURCE_HTTP_ERROR:" not in message:
        return False
    try:
        status = int(json.loads(message.split("SOURCE_HTTP_ERROR:", 1)[1]).get("statusCode", 0))
    except (ValueError, TypeError, AttributeError):
        return False
    return status not in _CHEMBL_PERMANENT_HTTP


async def _chembl_molecules_by_name(query: str, limit: int) -> list[dict[str, Any]]:
    """Indexed preferred-name lookup, the fast path for a molecule search.

    The full-text endpoint is what ChEMBL documents for free text, but it is
    measured at 6-20 s per call against EBI with intermittent HTTP 500s, while
    filtering the same collection on `pref_name` answers in ~2-15 s and is
    stable. A name that matches nothing here is still worth the full-text
    attempt (synonyms, misspellings), so an empty list is not an error.
    """
    for params in (
        {"pref_name__iexact": query, "limit": limit},
        {"pref_name__istartswith": query, "limit": limit},
    ):
        data = await _chembl_get_json(external_url("data_sources.chembl.molecule_api"), params)
        items = data.get("molecules", [])
        if items:
            return _chembl_records("molecule", items)
    return []


async def _chembl_search(resource: str, query: str, limit: int) -> dict[str, Any]:
    bounded = min(limit, 25)
    if resource == "molecule":
        records = await _chembl_molecules_by_name(query, bounded)
        if records:
            return _result("chembl", "search_molecules", records)
    data = await _chembl_get_json(
        format_external_url("data_sources.chembl.resource_search_template", resource=resource),
        {"q": query, "limit": bounded},
    )
    plural = {"molecule": "molecules", "target": "targets"}[resource]
    return _result("chembl", f"search_{plural}", _chembl_records(resource, data.get(plural, [])))


@SERVER.tool()
async def chembl_search_molecules(query: str, limit: int = 5) -> dict[str, Any]:
    """Search ChEMBL molecules."""
    return await _chembl_search("molecule", query, limit)


@SERVER.tool()
async def chembl_search_targets(query: str, limit: int = 5) -> dict[str, Any]:
    """Search ChEMBL targets."""
    return await _chembl_search("target", query, limit)


@SERVER.tool()
async def chembl_search_activities(limit: int = 5, molecule_chembl_id: str | None = None, target_chembl_id: str | None = None) -> dict[str, Any]:
    """Search ChEMBL activities by molecule and/or target."""
    params: dict[str, Any] = {"limit": min(limit, 25)}
    if molecule_chembl_id:
        params["molecule_chembl_id"] = molecule_chembl_id
    if target_chembl_id:
        params["target_chembl_id"] = target_chembl_id
    if len(params) == 1:
        raise ValueError("molecule_chembl_id or target_chembl_id is required")
    data = await _get_json(external_url("data_sources.chembl.activity_api"), params=params)
    return _result("chembl", "search_activities", _chembl_records("activity", data.get("activities", [])))


@SERVER.tool()
async def chembl_similarity_search(smiles: str, similarity: int = 70, limit: int = 5) -> dict[str, Any]:
    """Search ChEMBL molecules by SMILES similarity."""
    data = await _get_json(
        format_external_url(
            "data_sources.chembl.similarity_template",
            smiles=quote(smiles, safe=""),
            similarity=similarity,
        ),
        params={"limit": min(limit, 25)},
    )
    return _result("chembl", "similarity_search", _chembl_records("molecule", data.get("molecules", [])))


# GEO


def _geo_record(item: dict[str, Any]) -> dict[str, Any]:
    accession = str(item.get("accession") or item.get("gse") or item.get("uid") or "")
    title = html.unescape(str(item.get("title") or f"GEO {accession}"))
    return _record(
        "geo", accession, title,
        format_external_url("data_sources.ncbi.geo_accession_template", accession=quote(accession)),
        item, abstract=html.unescape(str(item.get("summary", ""))) or None, scope="metadata",
    )


def _geo_paths(accession: str) -> tuple[str, str, str]:
    normalized = accession.upper()
    if not re.fullmatch(r"GSE\d+", normalized):
        raise ValueError("accession must be a GEO Series identifier such as GSE1000")
    bucket = f"{normalized[:-3]}nnn"
    base = format_external_url(
        "data_sources.ncbi.geo_series_template", bucket=bucket, accession=normalized
    )
    return normalized, f"{base}/matrix/{normalized}_series_matrix.txt.gz", f"{base}/soft/{normalized}_family.soft.gz"


@SERVER.tool()
async def geo_search_studies(query: str, limit: int = 5) -> dict[str, Any]:
    """Search GEO Series and DataSets."""
    ids = await _entrez_search("gds", f"({query}) AND (gse[ETYP] OR gds[ETYP])", limit)
    return _result("geo", "search_studies", [_geo_record(item) for item in await _entrez_summary("gds", ids)])


@SERVER.tool()
async def geo_lookup_accession(accession: str) -> dict[str, Any]:
    """Look up a GEO accession."""
    record_type = "gse" if accession.upper().startswith("GSE") else "gds"
    ids = await _entrez_search("gds", f"{accession}[ACCN] AND {record_type}[ETYP]", 1)
    return _result("geo", "lookup_accession", [_geo_record(item) for item in await _entrez_summary("gds", ids)])


@SERVER.tool()
async def geo_list_files(accession: str) -> dict[str, Any]:
    """List standard GEO Series matrix and family SOFT file candidates."""
    normalized, matrix, soft = _geo_paths(accession)
    return _result("geo", "list_files", [], data={
        "accession": normalized,
        "files": [{"format": "series-matrix", "url": matrix}, {"format": "soft", "url": soft}],
    }, warnings=["Standard paths are candidates; provider availability is checked during the governed download."])


@SERVER.tool()
async def geo_prepare_dataset_download(accession: str, format: str = "series-matrix") -> dict[str, Any]:
    """Prepare a standard GEO Series matrix or family SOFT candidate."""
    normalized, matrix, soft = _geo_paths(accession)
    if format not in {"series-matrix", "soft"}:
        raise ValueError("format must be series-matrix or soft")
    url = matrix if format == "series-matrix" else soft
    name = url.rsplit("/", 1)[-1]
    return _result("geo", "prepare_dataset_download", [], artifacts=[{
        "attribution": "Functional genomics file provided by NCBI GEO.",
        "format": "txt.gz" if format == "series-matrix" else "soft.gz",
        "id": f"geo:{normalized}:{format}",
        "kind": "expression-matrix" if format == "series-matrix" else "dataset",
        "license": "NCBI data usage policy",
        "logicalName": name,
        "mimeType": "application/gzip",
        "sourceId": "geo",
        "sourceRecordId": normalized,
        "sourceUrl": url,
    }], warnings=["Large GEO files are downloaded asynchronously after explicit permission."])


# Attach once at import: every module-level tool is registered by now, and the
# wrapper is what turns a decorated failure into `isError` + `structuredContent`
# at the protocol boundary (see http_errors.attach_tool_failure_envelopes).
attach_tool_failure_envelopes(SERVER)


def main() -> None:
    SERVER.run(transport="stdio")


if __name__ == "__main__":
    main()
