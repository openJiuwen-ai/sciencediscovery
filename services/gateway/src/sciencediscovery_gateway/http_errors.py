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
from typing import Any

import httpx

TRANSPORT_FAILURE_MARKER = "SOURCE_TRANSPORT_ERROR:"
HTTP_FAILURE_MARKER = "SOURCE_HTTP_ERROR:"

_URL_PATTERN = re.compile(r"https?://\S+", re.IGNORECASE)


def _origin_for_url(value: str) -> str:
    """Return scheme://host[:non-default-port] for a URL found in prose."""
    try:
        target = httpx.URL(value)
        host = target.host or "<unknown host>"
        if ":" in host and not host.startswith("["):
            host = f"[{host}]"
        default_port = {"http": 80, "https": 443}.get((target.scheme or "").lower())
        authority = host if target.port is None or target.port == default_port else f"{host}:{target.port}"
        return f"{target.scheme or 'https'}://{authority}"
    except (httpx.InvalidURL, ValueError):
        return "<invalid-url>"


def _origin_only_text(value: str) -> str:
    """Strip every URL in exception prose down to its origin.

    Diagnostics still get the provider name when an exception carries one, but
    credentials, paths, queries and fragments never reach the sentence or the
    failure `message` that is copied onto the wire.
    """
    return _URL_PATTERN.sub(lambda match: _origin_for_url(match.group(0)), value)

# The contract every consumer reads: `kind` is the typed discriminator, the
# rest are the facts `node-client.ts` used to re-parse out of the sentence.
# `records`/`untrusted` exist so a failure keeps the shape of a result without
# ever being mistaken for one: `ok` is false and `isError` stays true.
ENVELOPE_VERSION = 1


def failure_envelope(
    kind: str,
    *,
    message: str,
    failure_kind: str | None = None,
    status_code: int | None = None,
    endpoint: str | None = None,
    failure_scope: str | None = None,
    retry_after_ms: int | None = None,
    exception: str | None = None,
    phase: str | None = None,
    budget_s: float | None = None,
    tool_id: str | None = None,
) -> dict[str, Any]:
    """Build the structured failure payload a failed `tools/call` carries.

    `isError` stays true on the wire — this is a failure, not a result — but the
    cause and the attributed facts travel as typed fields instead of prose the
    consumer has to guess from. Only values a provider already publishes are
    copied here (scheme/host/port, status, retry budget); paths, queries,
    userinfo and response bodies never enter it.
    """
    envelope: dict[str, Any] = {
        "ok": False,
        "version": ENVELOPE_VERSION,
        "kind": kind,
        "records": [],
        "untrusted": True,
        "message": message,
    }
    if failure_kind is not None:
        envelope["failureKind"] = failure_kind
    if status_code is not None:
        envelope["statusCode"] = status_code
    if endpoint is not None:
        envelope["endpoint"] = endpoint
    if failure_scope is not None:
        envelope["failureScope"] = failure_scope
    if retry_after_ms is not None:
        envelope["retryAfterMs"] = retry_after_ms
    if exception is not None:
        envelope["exception"] = exception
    if phase is not None:
        envelope["phase"] = phase
    if budget_s is not None:
        envelope["budgetS"] = budget_s
    if tool_id is not None:
        envelope["toolId"] = tool_id
    return envelope


class StructuredToolFailure(RuntimeError):
    """A tool failure that carries a typed envelope beside its sentence.

    `str(exc)` stays exactly what the old text channel produced, so a consumer
    that only reads prose is unaffected. FastMCP renders only the sentence on
    the raise path, so `attach_tool_failure_envelopes` re-emits the envelope as
    `structuredContent`; that keeps one wire contract whether the tool raises or
    returns a `CallToolResult` itself.
    """

    def __init__(
        self,
        message: str,
        *,
        envelope: dict[str, Any],
        cause: BaseException | None = None,
    ) -> None:
        super().__init__(message)
        self.envelope = envelope
        self.cause = cause


class UnreachableProvider(StructuredToolFailure):
    """A provider request that never produced a response.

    `raise_for_status` decorates a response that already exists, so a request
    that dies before one — connect failure, TLS stall, read timeout — used to
    reach the client as an empty tail. The MCP SDK renders a failed `tools/call`
    as `Error executing tool {name}: {exc}`, which makes `str(exc)` the entire
    diagnostic, and httpx leaves that empty for the timeouts observed in #1747.

    The original exception stays on `cause` because one call site retries a
    plain transport fault and must still tell it apart from a status failure.
    """

    def __init__(
        self,
        message: str,
        *,
        envelope: dict[str, Any],
        cause: BaseException | None = None,
    ) -> None:
        super().__init__(message, envelope=envelope, cause=cause)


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
    detail = _origin_only_text(str(error).strip())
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
    envelope = failure_envelope(
        "transport",
        message=message,
        failure_kind="timeout" if timed_out else "unreachable",
        endpoint=metadata["endpoint"],
        # A request that never arrived says nothing about the endpoint's
        # health, so the failure scope stays unclassified (#1747/#1049).
        failure_scope="unknown",
        # Only a timeout names a budget; anything else must not carry the word
        # "timeout" anywhere, or a transport fault is misclassified.
        budget_s=timeout if timed_out else None,
        exception=exception,
        phase="request",
    )
    return UnreachableProvider(
        message + " " + TRANSPORT_FAILURE_MARKER + json.dumps(metadata, separators=(",", ":")),
        envelope=envelope,
        cause=error,
    )


def raise_for_status(response: httpx.Response, *, fixed_endpoint: bool = False, body_text: str | None = None) -> None:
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
        # `body_text` lets a streaming caller pass a bounded prefix it read
        # itself instead of buffering the whole response here.
        body = (body_text if body_text is not None else response.text)[:8192].lower()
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
    # Keep the exception class unchanged (a plain `RuntimeError`) so existing
    # callers and the arXiv diagnostic that records `type(exc).__name__` are
    # unaffected; the envelope rides along as an attribute for the boundary
    # wrapper to lift into `structuredContent`.
    failure = RuntimeError(message + " " + HTTP_FAILURE_MARKER + json.dumps(metadata, separators=(",", ":")))
    failure.envelope = failure_envelope(  # type: ignore[attr-defined]
        "http",
        message=message,
        failure_kind=(
            "rate-limited" if response.status_code == 429
            else "server-error" if response.status_code >= 500
            else "unreachable" if failure_scope == "endpoint"
            else "semantic-error"
        ),
        status_code=response.status_code,
        endpoint=metadata["endpoint"],
        failure_scope=failure_scope,
        retry_after_ms=retry_ms,
    )
    raise failure


def structured_failure(error: BaseException) -> StructuredToolFailure | None:
    """Find the structured failure behind the SDK's `Error executing tool` wrapper.

    `Tool.run` re-raises every exception as `ToolError(...) from e`, so the
    decorated failure is the chain's `__cause__` (possibly nested). Walking it
    avoids relying on message text, which is the thing this change exists to
    stop doing.
    """
    seen: set[int] = set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, StructuredToolFailure):
            return current
        envelope = getattr(current, "envelope", None)
        if isinstance(envelope, dict):
            return StructuredToolFailure(str(current), envelope=envelope, cause=current.__cause__)
        current = current.__cause__ or current.__context__
    return None


def attach_tool_failure_envelopes(server: Any) -> None:
    """Re-emit a decorated tool failure as `isError` + `structuredContent`.

    FastMCP's raise path renders only `Error executing tool {name}: {exc}` and
    drops whatever metadata the exception carried, so a transport or HTTP
    failure loses its typed facts at the protocol boundary. Registering one
    wrapper around `FastMCP.call_tool` keeps the sentence byte-identical (the
    wrapper reuses the SDK's own message) while attaching the envelope.

    Returning a `CallToolResult` also skips the output-schema validation the SDK
    runs on a tool's declared return type, so the failing envelope is never
    rejected for not matching a success schema. Every other exception is
    re-raised untouched, so a plain `ValueError` keeps FastMCP's own rendering.
    """
    import mcp.types as types

    call_tool = server.call_tool

    async def wrapped(name: str, arguments: dict[str, Any]) -> Any:
        try:
            return await call_tool(name, arguments)
        except Exception as error:  # noqa: BLE001 - re-raised unless decorated
            failure = structured_failure(error)
            if failure is None:
                raise
            return types.CallToolResult(
                content=[types.TextContent(type="text", text=str(error))],
                structuredContent=failure.envelope,
                isError=True,
            )

    # Same registration FastMCP::_setup_handlers uses for tools/call; the
    # low-level server keeps its own validation disabled and FastMCP validates.
    server._mcp_server.call_tool(validate_input=False)(wrapped)
