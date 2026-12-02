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

"""Sanitized provider HTTP failures shared by the bundled MCP servers."""

from __future__ import annotations

import json
import re
import time
from email.utils import parsedate_to_datetime

import httpx

TRANSPORT_FAILURE_MARKER = "SOURCE_TRANSPORT_ERROR:"


class UnreachableProvider(RuntimeError):
    """A provider request that never produced a response.

    `raise_for_status` decorates a response that already exists, so a request
    that dies before one — connect failure, TLS stall, read timeout — used to
    reach the client as an empty tail. The MCP SDK renders a failed `tools/call`
    as `Error executing tool {name}: {exc}`, which makes `str(exc)` the entire
    diagnostic, and httpx leaves that empty for the timeouts observed in #1747.

    The original exception stays on `cause` because one call site retries a
    plain transport fault and must still tell it apart from a status failure.
    """

    def __init__(self, message: str, *, cause: BaseException | None = None) -> None:
        super().__init__(message)
        self.cause = cause


def describe_transport_failure(
    error: BaseException,
    *,
    method: str,
    url: str | httpx.URL,
    timeout: float | None = None,
) -> UnreachableProvider:
    """Name what failed and where a request never reached the provider.

    Same channel as SOURCE_HTTP_ERROR: one sentence an operator can act on, then
    the same facts as JSON for the consumer that wants them. Only scheme, host
    and — when it is not the scheme default — port are reported: a provider URL
    can carry an identifier or a credential in its path or query, and this
    diagnostic is not a place to leak either. The message never depends on the
    exception's own text, which is empty for the timeouts that motivated #1747.

    Two constraints come from the Node consumer, which classifies this text by
    substring with a timeout branch that runs before its transport branch
    (`services/api/src/mcp/node-client.ts`):

    - only a timeout may say a budget expired, because a refused connection or a
      DNS failure told that story is a wrong cause in the one channel #1747
      exists to make attributable;
    - no non-timeout failure may carry the word "timeout" anywhere, not even in
      a key name, or it is classified as a timeout — which is not a retryable
      status, so the retry and the stdio reconnect both stop happening.

    Hence the budget is `budgetS` in the JSON and is only spent on timeouts.
    """
    target = url if isinstance(url, httpx.URL) else httpx.URL(url)
    host = target.host or "<unknown host>"
    if ":" in host and not host.startswith("["):
        # A raw IPv6 literal needs brackets to be a usable origin.
        host = f"[{host}]"
    default_port = {"http": 80, "https": 443}.get((target.scheme or "").lower())
    port = target.port
    authority = host if port is None or port == default_port else f"{host}:{port}"
    exception = type(error).__name__
    detail = str(error).strip()
    timed_out = isinstance(error, (TimeoutError, httpx.TimeoutException))
    if timed_out:
        budget = "unset" if timeout is None else f"{timeout:g}s"
        message = f"{exception} from {authority}: no response within the {budget} {method.upper()} budget"
    else:
        message = f"{exception} from {authority}: the request never produced a response"
    if detail:
        message += f": {detail}"
    metadata = {
        "exception": exception,
        "method": method.upper(),
        "endpoint": f"{target.scheme or 'https'}://{authority}",
        "host": authority,
        "budgetS": timeout,
        "phase": "request",
        # A request that never arrived says nothing about the endpoint's
        # health, so this stays unclassified rather than blaming the provider.
        "failureScope": "unknown",
    }
    return UnreachableProvider(
        message + " " + TRANSPORT_FAILURE_MARKER + json.dumps(metadata, separators=(",", ":")),
        cause=error,
    )


def raise_for_status(response: httpx.Response, *, fixed_endpoint: bool = False) -> None:
    """Preserve status, Retry-After and refusal attribution without raw URLs/bodies.

    `fixed_endpoint` marks a URL that carries no record identifier — a service
    path the config points at directly, like the PMC OA package bucket. A "gone"
    answer from such a URL describes the endpoint itself: a retired route
    answers 404 here even for records that exist, and reporting NOT_FOUND reads
    to an agent as "this literature does not exist" (#1049). A record lookup
    (a PDB entry, a Reactome pathway) that answers 404 means "no such record",
    so it stays unclassified and the client reports NOT_FOUND.
    """
    if response.status_code < 400:
        return
    message = f"HTTP {response.status_code} {response.reason_phrase} from {response.request.url.host}"
    retry_after = response.headers.get("retry-after")
    retry_ms = None
    if retry_after:
        try:
            retry_ms = max(0, round(float(retry_after) * 1000))
        except (ValueError, OverflowError):
            try:
                retry_ms = max(0, round((parsedate_to_datetime(retry_after).timestamp() - time.time()) * 1000))
            except (ValueError, TypeError, OverflowError):
                pass
    if retry_ms is not None:
        message += f" (retry-after: {retry_ms / 1000:g})"
    failure_scope = "unknown"
    if fixed_endpoint and response.status_code in (404, 405, 410):
        failure_scope = "endpoint"
    elif response.status_code == 406:
        # Only a generic edge rejection is evidence of endpoint health. Query
        # validation errors (and unrecognized bodies) remain request-specific.
        body = response.text[:8192].lower()
        request_error = re.search(r"query|syntax|parameter|invalid|unsupported|malformed", body)
        edge_error = ("error from cloudfront" in response.headers.get("x-cache", "").lower()
                      or response.headers.get("cf-mitigated") == "challenge"
                      or re.search(r"<title>\s*(?:406\s+)?not acceptable\s*</title>", body))
        failure_scope = "request" if request_error else "endpoint" if edge_error else "unknown"
    metadata = {"statusCode": response.status_code,
                "endpoint": f"{response.request.url.scheme}://{response.request.url.host}",
                "failureScope": failure_scope}
    if retry_ms is not None:
        metadata["retryAfterMs"] = retry_ms
    # FastMCP preserves exception text across stdio. This provider-owned JSON
    # envelope avoids guessing endpoint attribution from arbitrary error prose.
    raise RuntimeError(message + " SOURCE_HTTP_ERROR:" + json.dumps(metadata, separators=(",", ":")))
