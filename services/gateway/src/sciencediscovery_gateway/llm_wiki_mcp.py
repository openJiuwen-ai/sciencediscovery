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

"""Domain-independent, read-only MCP bridge to an LLM Wiki REST API."""

from __future__ import annotations

import json
import os
from typing import Annotated, Any
from urllib.parse import quote, urlsplit

import httpx
from mcp.server.fastmcp import FastMCP
from pydantic import Field

from .http_errors import attach_tool_failure_envelopes, describe_transport_failure, raise_for_status

SERVER = FastMCP("llm-wiki")


def _base_url() -> str:
    parts = urlsplit(os.environ.get("SCIENCE_AGENT_LLM_WIKI_URL") or "http://127.0.0.1:8100")
    if parts.scheme not in ("http", "https") or parts.username or parts.password \
            or parts.path not in ("", "/") or parts.query or parts.fragment:
        raise ValueError("LLM Wiki URL must be an HTTP(S) origin without credentials or a path")
    return parts._replace(path="", query="", fragment="").geturl()


BASE_URL = _base_url()
MAX_RESPONSE_BYTES = 2_000_000


def _fold_separators(path: str) -> str:
    """The Wiki index, and its echoes, may spell a page path with Windows separators."""
    return path.replace("\\", "/")


def _page_path(path: str) -> str:
    # Fold once here, before any check, so a page id search returned is usable
    # by every tool and one page has one spelling.
    path = _fold_separators(path)
    if (not 0 < len(path) <= 500 or any(c in path for c in "\\%?#:")
            or any(ord(c) < 32 for c in path)
            or any(part in {"", ".", ".."} for part in path.split("/"))):
        raise ValueError("Expected a relative Wiki page path")
    return path


async def _request(method: str, path: str, **kwargs: Any) -> dict[str, Any]:
    token = os.environ.get("SCIENCE_AGENT_LLM_WIKI_TOKEN")
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    url = f"{BASE_URL}/api/v1/{path}"
    async with httpx.AsyncClient(timeout=55, follow_redirects=False, headers=headers) as client:
        try:
            async with client.stream(method, url, **kwargs) as response:
                if response.is_redirect:
                    raise ValueError(f"Invalid LLM Wiki response: unexpected redirect HTTP {response.status_code}")
                if response.status_code >= 400:
                    if response.status_code == 406:
                        # The shared helper classifies a 406 from a bounded body
                        # prefix (edge rejection vs request error). Read only
                        # that prefix: never buffer the whole error body.
                        prefix = bytearray()
                        async for chunk in response.aiter_bytes():
                            prefix.extend(chunk)
                            if len(prefix) >= 8192:
                                break
                        raise_for_status(response, body_text=bytes(prefix[:8192]).decode("utf-8", "replace"))
                    raise_for_status(response)
                body = bytearray()
                async for chunk in response.aiter_bytes():
                    body.extend(chunk)
                    if len(body) > MAX_RESPONSE_BYTES:
                        raise ValueError("RESPONSE_TOO_LARGE: LLM Wiki response exceeds 2 MB")
                try:
                    return json.loads(body)
                except json.JSONDecodeError as error:
                    raise ValueError(f"Invalid LLM Wiki JSON response: {error.msg}") from error
        except httpx.TransportError as error:
            raise describe_transport_failure(error, method=method, url=url, timeout=55) from error


@SERVER.tool()
async def search(
    query: Annotated[str, Field(min_length=1, max_length=500)],
    limit: Annotated[int, Field(ge=1, le=25)] = 5,
) -> dict[str, Any]:
    """Retrieve Wiki pages and source references without LLM answer generation."""
    return await _request("POST", "query/structured", json={
        "question": query, "top_k": limit, "mode": "hybrid",
    })


@SERVER.tool()
async def get_page(path: str) -> dict[str, Any]:
    """Read one Wiki page, including its original source references."""
    return await _request("GET", f"wiki/{quote(_page_path(path), safe='/')}")


@SERVER.tool()
async def get_pages(
    paths: Annotated[list[str], Field(min_length=1, max_length=20)],
    max_tokens: Annotated[int, Field(ge=100, le=16000)] = 8000,
) -> dict[str, Any]:
    """Read selected Wiki pages within a token budget and report omitted paths."""
    # Normalize once: the request body and the comparison below must agree, or a
    # returned page is reported as omitted because it came back in slash form.
    normalized = [_page_path(path) for path in paths]
    result = await _request("POST", "wiki/pages/batch", json={
        "paths": normalized, "max_tokens": max_tokens, "token_budget_enabled": True,
    })
    # Derive truncation from returned paths rather than the provider's budget flag,
    # comparing in the folded form so a provider that echoes the Windows spelling
    # of a page it returned is not mistaken for one that omitted it.
    returned = {_fold_separators(page["path"]) for page in result["pages"]}
    missing = {_fold_separators(path) for path in result["missing"]}
    result["omitted_paths"] = [path for path in normalized if path not in returned and path not in missing]
    result["truncated_by_budget"] = bool(result["omitted_paths"])
    return result


# Attach once at import, after every tool is registered: see
# http_errors.attach_tool_failure_envelopes for why the boundary needs a wrapper.
attach_tool_failure_envelopes(SERVER)


if __name__ == "__main__":
    SERVER.run(transport="stdio")
