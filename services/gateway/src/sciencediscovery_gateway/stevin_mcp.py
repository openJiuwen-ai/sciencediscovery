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

"""MCP bridge to a local Stevin, a Lean-checked mathematics workspace.

Stevin's own MCP server (`stevin-mcp`) listens on a loopback address behind a
bearer token and answers one JSON object per POST. This bridge exposes the same
tools over stdio and forwards every call unchanged.

The tools are declared here rather than mirrored from Stevin's `tools/list`:
the catalog can then list them while Stevin is stopped, so a call reaches this
bridge and comes back as a sentence the Agent can relay, and the schemas the
Agent is given are the ones reviewed in this repository.

Every failure is a tool error whose text is that sentence. The wording is part
of the contract with the Node client, which classifies an error by its text: a
stopped Stevin is the user's to start, not an outage of this bridge to retry.
"""

from __future__ import annotations

import json
import os
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit

import httpx
from mcp.server.fastmcp import FastMCP
from mcp.types import CallToolResult, TextContent
from pydantic import Field

SERVER = FastMCP("stevin")

DEFAULT_URL = "http://127.0.0.1:8620/mcp"
# The stateless revision of the protocol: every request names its version, and
# Stevin keeps nothing between calls, so no handshake has to survive a restart
# of either side.
PROTOCOL_VERSION = "2026-07-28"
# The name Stevin writes on a page's record beside what this bridge wrote.
CLIENT_NAME = "sciencediscovery"
# Stevin answers every tool within its own wait (40 seconds at most); the Node
# client gives a call 60.
TIMEOUT_SECONDS = 55
MAX_RESPONSE_BYTES = 5_000_000


def _endpoint() -> str:
    parts = urlsplit(os.environ.get("SCIENCE_AGENT_STEVIN_URL") or DEFAULT_URL)
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password \
            or parts.query or parts.fragment:
        raise ValueError("Stevin URL must be the HTTP(S) address of its MCP endpoint, without credentials or a query")
    return parts._replace(path=parts.path or "/mcp").geturl()


ENDPOINT = _endpoint()


def _refusal(message: str) -> CallToolResult:
    return CallToolResult(content=[TextContent(type="text", text=message)], isError=True)


def _not_running() -> CallToolResult:
    return _refusal(f"Stevin is not running at {ENDPOINT}; start it with ./stevinctl start in Stevin's checkout, which starts its MCP server too")


def _stevin_said(data: Any, fallback: str) -> str:
    """A refusal in Stevin's own words, with the page to open when it names one."""
    if not isinstance(data, dict) or not isinstance(data.get("error"), str):
        return fallback
    page = data.get("url")
    return f"Stevin: {data['error']}" + (f" (page: {page})" if isinstance(page, str) and page else "")


async def _call(name: str, arguments: dict[str, Any]) -> CallToolResult:
    token = os.environ.get("SCIENCE_AGENT_STEVIN_TOKEN")
    headers = {
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tools/call",
        "Mcp-Name": name,
        "X-Stevin-Client": CLIENT_NAME,
        **({"Authorization": f"Bearer {token}"} if token else {}),
    }
    request = {
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {
            "name": name,
            "arguments": {key: value for key, value in arguments.items() if value is not None},
            "_meta": {"io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION},
        },
    }
    try:
        # The routing is the environment's, as for every bundled source. The
        # API names Stevin's host in NO_PROXY for this process (the server
        # entry's `direct_endpoints`), so no proxy is asked to reach an address
        # on the user's own machine and none is handed the token.
        async with httpx.AsyncClient(timeout=TIMEOUT_SECONDS, follow_redirects=False, headers=headers) as client:
            async with client.stream("POST", ENDPOINT, json=request) as response:
                body = bytearray()
                async for chunk in response.aiter_bytes():
                    body.extend(chunk)
                    if len(body) > MAX_RESPONSE_BYTES:
                        return _refusal("RESPONSE_TOO_LARGE: Stevin's answer exceeds 5 MB")
                status = response.status_code
    except httpx.ConnectError:
        return _not_running()
    except httpx.TimeoutException:
        return _refusal(f"Stevin at {ENDPOINT} did not answer within {TIMEOUT_SECONDS} seconds; ask again")
    except httpx.HTTPError:
        return _refusal(f"Stevin at {ENDPOINT} broke off its answer; ask again")
    if status == 401:
        return _refusal(
            f"Stevin at {ENDPOINT} {'did not accept the token' if token else 'needs a token'} (HTTP 401); "
            "set SCIENCE_AGENT_STEVIN_TOKEN to Stevin's MCP token (Copy token in Stevin's gear, Services tab, section MCP, "
            "or the output of ./stevinctl mcp token) and restart ScienceDiscovery")
    if status == 403:
        return _refusal(
            f"Stevin at {ENDPOINT} refused this caller (HTTP 403); "
            "SCIENCE_AGENT_STEVIN_URL must be the loopback address Stevin listens on")
    try:
        message = json.loads(body)
    except ValueError:
        message = None
    if not isinstance(message, dict):
        return _refusal(f"{ENDPOINT} answered HTTP {status} with something that is not Stevin's MCP server")
    error = message.get("error")
    if isinstance(error, dict):
        return _refusal(f"Stevin refused the request: {error.get('message') or 'no reason given'}")
    result = message.get("result")
    if not isinstance(result, dict):
        return _refusal(f"{ENDPOINT} answered HTTP {status} without a result")
    data = result.get("structuredContent")
    if result.get("isError"):
        return _refusal(_stevin_said(data, "Stevin refused the call without a reason"))
    if not isinstance(data, dict):
        return _refusal("Stevin's answer carries no structured content")
    return CallToolResult(
        content=[TextContent(type="text", text=json.dumps(data, ensure_ascii=False))],
        structuredContent=data,
        isError=False,
    )


Board = Annotated[str, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$",
                             description="The board's name: letters, digits, . _ -, starting with a letter or a digit.")]
Page = Annotated[str, Field(min_length=1, max_length=64,
                            description='The page of the board, as page_list or page_create names it ("1").')]
Row = Annotated[str, Field(min_length=1, max_length=64,
                           description="The row's identifier on its page (c3, d1, q2), from a record's ref.")]
Sentence = Annotated[str, Field(min_length=1, max_length=4000)]
Job = Annotated[str, Field(min_length=1, max_length=120,
                           description="A job this tool returned earlier: asks again for its result instead of starting work.")]
JobWait = Annotated[float, Field(ge=0, le=40,
                                 description="Seconds to wait for the job before answering that it runs (default 20).")]


@SERVER.tool()
async def stevin_status() -> CallToolResult:
    """What this Stevin is and whether it can work now: kernel, consent, what it opens to programs, money against the daily limit, a hold."""
    return await _call("stevin_status", {})


@SERVER.tool()
async def page_list(board: Board | None = None) -> CallToolResult:
    """The boards open to programs, or with board the pages of one."""
    return await _call("page_list", {"board": board})


@SERVER.tool()
async def page_create(board: Board) -> CallToolResult:
    """A new page on a board open to programs (a new board only when Stevin allows programs new boards), with its address for the person's browser."""
    return await _call("page_create", {"board": board})


@SERVER.tool()
async def page_read(board: Board, page: Page) -> CallToolResult:
    """The rows of a page as records."""
    return await _call("page_read", {"board": board, "page": page})


@SERVER.tool()
async def row_write(
    board: Board,
    page: Page,
    kind: Literal["claim", "definition", "assumption", "question", "note"],
    text: Sentence,
    defines: Annotated[str, Field(max_length=200)] | None = None,
    fixes: Annotated[list[Annotated[str, Field(max_length=200)]], Field(max_length=20)] | None = None,
    about: Annotated[list[Row], Field(max_length=50)] | None = None,
) -> CallToolResult:
    """Writes a claim, definition, assumption, question or note on a page as typed text."""
    return await _call("row_write", {
        "board": board, "page": page, "kind": kind, "text": text, "defines": defines, "fixes": fixes, "about": about,
    })


@SERVER.tool()
async def row_request(
    board: Board,
    page: Page,
    row: Row,
    verb: Literal["formalise", "prove", "ideas", "literature", "attack", "test", "compute"],
) -> CallToolResult:
    """Starts work on a row and returns its job at once."""
    return await _call("row_request", {"board": board, "page": page, "row": row, "verb": verb})


@SERVER.tool()
async def row_read(board: Board, page: Page, row: Row) -> CallToolResult:
    """One row in full: statement, signature, certificate, answers, evidence, jobs, costs."""
    return await _call("row_read", {"board": board, "page": page, "row": row})


@SERVER.tool()
async def row_adopt(
    board: Board,
    page: Page,
    row: Row,
    reply: Annotated[str, Field(min_length=1, max_length=120)],
    item: Annotated[str, Field(min_length=1, max_length=40)],
) -> CallToolResult:
    """A step of an answer on a row becomes a row of its own."""
    return await _call("row_adopt", {"board": board, "page": page, "row": row, "reply": reply, "item": item})


@SERVER.tool()
async def job_stop(
    job: Annotated[str, Field(min_length=1, max_length=120)],
    board: Board | None = None,
    page: Page | None = None,
) -> CallToolResult:
    """Stops a job on a page, or one of Stevin's own (a compile, an export, a re-check)."""
    return await _call("job_stop", {"job": job, "board": board, "page": page})


@SERVER.tool()
async def page_changes(
    board: Board,
    page: Page,
    since: Annotated[int, Field(ge=0)] | None = None,
    wait_s: Annotated[float, Field(ge=0, le=10)] | None = None,
) -> CallToolResult:
    """What happened on a page after a point of its record; waits ten seconds at most."""
    return await _call("page_changes", {"board": board, "page": page, "since": since, "wait_s": wait_s})


@SERVER.tool()
async def page_export(
    board: Board | None = None,
    page: Page | None = None,
    what: Annotated[list[Literal["archive", "claims", "report"]], Field(min_length=1, max_length=3)] | None = None,
    job: Job | None = None,
    wait_s: JobWait | None = None,
) -> CallToolResult:
    """The page as files to fetch: the archive, the claims as Markdown, the report."""
    return await _call("page_export", {"board": board, "page": page, "what": what, "job": job, "wait_s": wait_s})


@SERVER.tool()
async def formalise(
    text: Sentence,
    kind: Literal["claim", "definition", "assumption"] | None = None,
    defines: Annotated[str, Field(max_length=200)] | None = None,
    board: Board | None = None,
    page: Page | None = None,
) -> CallToolResult:
    """A sentence is written as a row and the Formaliser is asked for its Lean statement; without page, on a new page of its own."""
    return await _call("formalise", {"text": text, "kind": kind, "defines": defines, "board": board, "page": page})


@SERVER.tool()
async def mathlib_search(
    query: Annotated[str, Field(min_length=1, max_length=500)],
    mode: Literal["name", "words", "pattern", "meaning"] | None = None,
    limit: Annotated[int, Field(ge=1, le=30)] | None = None,
) -> CallToolResult:
    """Declarations of the Mathlib this Stevin's kernel uses."""
    return await _call("mathlib_search", {"query": query, "mode": mode, "limit": limit})


@SERVER.tool()
async def lean_compile(
    source: Annotated[str, Field(min_length=1, max_length=200_000)] | None = None,
    names: Annotated[list[Annotated[str, Field(max_length=200)]], Field(max_length=50)] | None = None,
    timeout_s: Annotated[float, Field(ge=1, le=300)] | None = None,
    job: Job | None = None,
    wait_s: JobWait | None = None,
) -> CallToolResult:
    """Compiles Lean text on the pinned Mathlib, confined and without network."""
    return await _call("lean_compile", {
        "source": source, "names": names, "timeout_s": timeout_s, "job": job, "wait_s": wait_s,
    })


@SERVER.tool()
async def row_offer_proof(
    board: Board,
    page: Page,
    row: Row,
    lean: Annotated[str, Field(min_length=1, max_length=200_000)],
) -> CallToolResult:
    """Offers a whole Lean file as a proof of a row's signed statement; Stevin's kernel decides."""
    return await _call("row_offer_proof", {"board": board, "page": page, "row": row, "lean": lean})


@SERVER.tool()
async def archive_recheck(
    board: Board | None = None,
    page: Page | None = None,
    export: Annotated[str, Field(pattern=r"^ex-[0-9]+-[0-9a-f]+$")] | None = None,
    job: Job | None = None,
    wait_s: JobWait | None = None,
) -> CallToolResult:
    """Runs the certificate check again on a page's archive."""
    return await _call("archive_recheck", {"board": board, "page": page, "export": export, "job": job, "wait_s": wait_s})


if __name__ == "__main__":
    SERVER.run(transport="stdio")
