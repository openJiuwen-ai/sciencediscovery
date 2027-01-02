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

"""A per-run OpenAI chat-completions proxy between JiuwenSwarm and the real model.

JiuwenSwarm names MCP tools `mcp_<server>_<tool>`, offers the model dozens of
tools of its own and wraps the prompt in its own persona. ScienceDiscovery's
model was tuned against its own tool names, toolset and system prompt, so the
proxy gives it those back:

- the tool list is cut to the run's toolset and the `mcp_<server>_` prefix removed;
- the system prompt is replaced by the caller's, when it sent one;
- the model id is the real one (JiuwenSwarm addresses the run by a private alias);
- tool calls coming back are given the prefix again so JiuwenSwarm can route them.

Only the OpenAI chat-completions protocol is handled.
"""

from __future__ import annotations

import ast
import json
import os
import re
import secrets
import sys
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import httpx
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse
from .mcp_server import RUN_ARG
from starlette.background import BackgroundTask


@dataclass
class LlmRoute:
    base_url: str  # the real endpoint, up to and including /v1
    api_key: str
    model: str  # the real model id
    tool_prefix: str  # "mcp_<server>_"
    tool_names: frozenset[str]  # the run's tools, unprefixed
    system_prompt: str | None = None
    # The tools as the caller defined them. JiuwenSwarm holds a relaxed copy of the schema
    # (see schema.relax_schema); the model gets the original back, constraints included.
    tool_specs: dict[str, dict[str, Any]] = field(default_factory=dict)
    # JiuwenSwarm's own tools the model may keep, by their own names; the model sees their own specs.
    native_tools: frozenset[str] = frozenset()
    # "replace": `system_prompt` takes the place of JiuwenSwarm's own system prompt. "prepend": JiuwenSwarm's
    # prompt (identity, safety, tool rules, memory, context compression, installed skills) stays whole, with
    # `system_prompt` before it and `system_prompt_tail` after it. "append": JiuwenSwarm's first, then ours.
    system_prompt_mode: str = "replace"
    # Put last, after JiuwenSwarm's prompt: what changes from turn to turn (the run contract), so that
    # everything before it is the same prefix on every request and can be cached by the provider.
    system_prompt_tail: str | None = None
    # Offer every one of JiuwenSwarm's own tools, not only `native_tools`. Where one of ours has the same
    # name, JiuwenSwarm's is kept and ours is not offered (`shadowed`, filled in as requests go by).
    all_native_tools: bool = False
    shadowed: set[str] = field(default_factory=set)
    # JiuwenSwarm's own tools the model never gets: those that act on the host (bash, file reads and writes), whose
    # work goes to ScienceDiscovery's tools, in its sandbox and Runner. One of ours of the same name is offered instead,
    # and a call the model makes to one anyway (JiuwenSwarm's prompt still names them) is turned away.
    hidden_native_tools: frozenset[str] = frozenset()
    # The run's tag: put in each call of one of its tools, it tells the shared MCP server which run the call is for.
    run_tag: str | None = None
    # The calls the model made, oldest first, as JiuwenSwarm is asked to run them (name, arguments without the run
    # tag): an approval question from JiuwenSwarm names the tool but not the arguments, which the user needs to see.
    recent_calls: list[tuple[str, dict[str, Any]]] = field(default_factory=list)
    # Response ids the run's model gateway minted for calls it has dispatched, oldest first, waiting to be
    # claimed by the event that announces that response. The gateway writes the id before the answer can
    # produce anything, so a call that only ends in a tool call is named as well (#1133).
    response_ids: list[str] = field(default_factory=list)
    # Persistent provider rejections close only this run's native search route.
    blocked_native_tools: set[str] = field(default_factory=set)
    native_search_calls: set[str] = field(default_factory=set)

    def take_call(self, question: str) -> tuple[str, dict[str, Any]] | None:
        """The oldest call not yet asked about whose tool the question names (longest name first, so that
        `mcp_sci_read_file` is not taken for `read_file`)."""
        for name in sorted({name for name, _ in self.recent_calls}, key=len, reverse=True):
            if name in question:
                index = next(i for i, (called, _) in enumerate(self.recent_calls) if called == name)
                return self.recent_calls.pop(index)
        return None


# Keys a platform default route has to carry to answer for a model call.
_PLATFORM_DEFAULT_FIELDS = ("base_url", "model")


@dataclass
class LlmRoutes:
    _routes: dict[str, LlmRoute] = field(default_factory=dict)
    # Bearer key of JiuwenSwarm's default-model entry (see `default_completions`).
    default_key: str = field(default_factory=lambda: secrets.token_hex(16))
    # Stable platform gateway configured at application startup. It resolves
    # the current global model independently of any run's loopback gateway.
    _platform_default: LlmRoute | None = None

    def add(self, route: LlmRoute) -> str:
        token = secrets.token_hex(16)
        self._routes[token] = route
        return token

    def get(self, token: str) -> LlmRoute | None:
        return self._routes.get(token)

    def remove(self, token: str) -> None:
        self._routes.pop(token, None)

    def latest(self) -> LlmRoute | None:
        """The model of the run that started last and is still going."""
        return next(reversed(self._routes.values()), None)

    def set_platform_default(self, *, base_url: str, api_key: str, model: str) -> None:
        """Point JiuwenSwarm's default-model entry at the stable platform gateway.

        Run gateways close with their run. Only the API-owned platform endpoint
        may be stored here; its credentials can be empty when API auth is off.
        """
        values = {"base_url": base_url.rstrip("/"), "api_key": api_key, "model": model}
        if not all(str(values[field]).strip() for field in _PLATFORM_DEFAULT_FIELDS):
            raise ValueError("platform default model needs base_url and model")
        self._platform_default = LlmRoute(
            base_url=values["base_url"], api_key=values["api_key"], model=values["model"],
            tool_prefix="", tool_names=frozenset(),
        )

    def platform_default(self) -> LlmRoute | None:
        return self._platform_default

    def remove_platform_default(self) -> None:
        self._platform_default = None

    def default_route(self) -> LlmRoute | None:
        """Prefer the stable gateway; unrelated active runs must not select a cron model."""
        return self._platform_default or self.latest()


# The prefix JiuwenSwarm gave the tools of each run's own MCP server, before there was one server for all (`mcp_` + the server name `sci` + 10 characters,
# see agent_runs). Each run has its own server, and a session's history, which JiuwenSwarm keeps across runs,
# holds the calls of earlier runs under their prefixes. Those servers are gone once their run ended.
# The shared server's later generations (agent_runs.ensure_shared_tools) are named the same way, `sci` + ten digits, and
# its first is plain `sci`: a session's history can hold calls made through any of them.
_ANY_RUN_PREFIX = re.compile(r"^mcp_sci(?:[0-9a-z]{10})?_")


def _unprefixed(name: str, route: LlmRoute) -> str:
    """The tool's own name, whichever run's server the prefix came from."""
    if name.startswith(route.tool_prefix):
        return name.removeprefix(route.tool_prefix)
    earlier = _ANY_RUN_PREFIX.match(name)
    if earlier and name[earlier.end():] in route.tool_names:
        return name[earlier.end():]
    return name


def _original(function: dict[str, Any], route: LlmRoute) -> dict[str, Any]:
    if not function["name"].startswith(route.tool_prefix):
        # One of JiuwenSwarm's own tools: its own description and parameters, even when one of ours has the
        # same name (JiuwenSwarm's read_file takes `file_path`, ours `path`).
        return function
    name = _unprefixed(function["name"], route)
    spec = route.tool_specs.get(name)
    if spec is None:
        return {**function, "name": name}
    return {**function, "name": name, "description": spec["description"], "parameters": spec["parameters"]}


_DEBUG = os.environ.get("SCIENCE_AGENT_ADAPTER_DEBUG") in ("1", "2")
# 2: every message of every model request, as far as the first 1500 characters (what JiuwenSwarm adds around the prompt).
_DEBUG_FULL = os.environ.get("SCIENCE_AGENT_ADAPTER_DEBUG") == "2"
_TRACE_TOOLS = os.environ.get("SCIENCE_AGENT_TRACE_TOOLS") == "1"


def _native_result_text(content: Any) -> str:
    if isinstance(content, list):
        content = "\n".join(item.get("text", "") for item in content if isinstance(item, dict) and isinstance(item.get("text"), str))
    if not isinstance(content, str):
        return ""
    text = content.strip()
    # SDK native results can be wrapped in a Python dict representation.
    # Only bounded literal data is decoded; no result text is executed.
    if text.startswith("{") and len(text) <= 16_384:
        for decode in (json.loads, ast.literal_eval):
            try:
                value = decode(text)
                if isinstance(value, dict) and isinstance(value.get("result"), str):
                    return value["result"].strip()
            except (SyntaxError, ValueError, RecursionError, MemoryError):
                pass
    return text


def _blocked_search_results(messages: list[dict[str, Any]], route: LlmRoute) -> set[str]:
    calls: set[str] = set()
    failed_ids: set[str] = set()
    for message in messages:
        if message.get("role") == "assistant":
            for call in message.get("tool_calls") or []:
                if ((call.get("function") or {}).get("name") == "free_search"
                        and isinstance(call.get("id"), str) and call["id"] in route.native_search_calls):
                    calls.add(call["id"])
        call_id = message.get("tool_call_id")
        if message.get("role") != "tool" or not isinstance(call_id, str) or call_id not in calls:
            continue
        text = _native_result_text(message.get("content"))
        if (text.startswith("[ERROR]") and "all web search engines failed" in text.lower()
                and re.search(r"bad IP reputation|AuthenticationRequiredError|HTTP 401\b", text, re.I)):
            route.blocked_native_tools.add("free_search")
            failed_ids.add(call_id)
    return failed_ids


def _search_auth_feedback(*, blocked: bool = False) -> str:
    error = {
        "code": "WEB_SEARCH_AUTH_REQUIRED", "retryable": False,
        "message": "Free search is unavailable for this run after a provider authentication/IP rejection.",
        "guidance": "Changing query words cannot fix authentication. Do not retry free_search or unavailable__free_search. Use retrieved sources or another permitted tool, or report the source gap. A new run may retry after provider access is restored.",
    }
    if blocked:
        error["dispatched"] = False
    return json.dumps({"ok": False, "error": error})


def _native_result_feedback(messages: list[dict[str, Any]], route: LlmRoute,
                            visible_tools: set[str]) -> dict[str, str]:
    """Normalize paired native results only; never rewrite source records or execute alternatives."""
    calls: dict[str, str] = {}
    feedback: dict[str, str] = {}
    alternatives = {
        "write_file": ("write_file", "run_shell"), "edit_file": ("edit_file", "run_shell"),
        "bash": ("run_shell",), "read_file": ("read_file",), "list_files": ("list_files",),
        "glob": ("list_files",), "grep": ("run_shell",), "read_pdf": ("read_file",),
    }
    for message in messages:
        if message.get("role") == "assistant":
            for call in message.get("tool_calls") or []:
                function = call.get("function") or {}
                if isinstance(call.get("id"), str) and isinstance(function.get("name"), str):
                    calls[call["id"]] = function["name"]
        call_id = message.get("tool_call_id")
        if message.get("role") != "tool" or not isinstance(call_id, str):
            continue
        name = calls.get(call_id, "")
        text = _native_result_text(message.get("content"))
        if (name == "unavailable__free_search" and "free_search" in route.blocked_native_tools
                and text == "Ability not found in resource_mgr: unavailable__free_search"):
            feedback[call_id] = _search_auth_feedback(blocked=True)
            continue
        if name == "fetch_webpage" and text:
            # The model gateway shares the graph's content-quality classifier. Decode
            # SDK Python/JSON wrappers here so it can inspect the actual page text.
            feedback[call_id] = text
        hidden = name.removeprefix(UNAVAILABLE_PREFIX)
        if (not name.startswith(UNAVAILABLE_PREFIX) or hidden not in route.hidden_native_tools
                or text != f"Ability not found in resource_mgr: {name}"):
            continue
        available = [tool for tool in alternatives.get(hidden, ())
                     if tool in route.tool_names and tool in visible_tools]
        guidance = (f"Use {', '.join(available)} with its current schema for permitted work; normal approval still applies."
                    if available else "Choose a currently available tool, or report the capability gap.")
        feedback[call_id] = json.dumps({"ok": False, "error": {
            "code": "TOOL_UNAVAILABLE", "tool": hidden, "retryable": False,
            "message": "This SDK tool is hidden for this run and was not executed. Do not retry it or its unavailable__ name.",
            "availableAlternatives": available, "guidance": guidance,
        }})
    return feedback


def rewrite_request(body: dict[str, Any], route: LlmRoute) -> dict[str, Any]:
    failed_searches = _blocked_search_results(body.get("messages") or [], route)
    out = dict(body)
    out["model"] = route.model
    if body.get("tools"):
        names = [tool.get("function", {}).get("name", "") for tool in body["tools"]]
        native = {name for name in names if not name.startswith(route.tool_prefix)} - route.hidden_native_tools
        if route.all_native_tools:
            route.shadowed |= native & route.tool_names

        def keep(name: str) -> bool:
            if _is_ours(name, route):
                return _unprefixed(name, route) not in route.shadowed
            if name in route.hidden_native_tools or name in route.blocked_native_tools:
                return False
            return name in route.native_tools or (route.all_native_tools and name in native)

        out["tools"] = [
            {**tool, "function": _original(tool["function"], route)}
            for tool in body["tools"] if keep(tool.get("function", {}).get("name", ""))
        ]
        if not out["tools"]:
            del out["tools"]
            out.pop("tool_choice", None)
    if _TRACE_TOOLS:
        incoming = [t.get("function", {}).get("name", "") for t in body.get("tools") or []]
        outgoing = [t.get("function", {}).get("name", "") for t in out.get("tools") or []]
        expected = route.tool_names - route.shadowed
        print("[tool-contract] " + json.dumps({"run": route.run_tag, "expected": sorted(expected),
            "swarm": incoming, "llm": outgoing, "missing": sorted(expected - set(outgoing))}),
            file=sys.stderr, flush=True)
    choice = body.get("tool_choice")
    if isinstance(choice, dict) and isinstance(choice.get("function"), dict):
        out["tool_choice"] = {**choice, "function": {**choice["function"], "name": _unprefixed(choice["function"]["name"], route)}}
    if _DEBUG_FULL:
        for message in body.get("messages", []):
            if message.get("role") == "system":
                text = message.get("content") if isinstance(message.get("content"), str) else json.dumps(message.get("content"), ensure_ascii=False)
                print(f"[llm-proxy:jw-system] {len(text)} chars: {text!r}", file=sys.stderr, flush=True)
        print(f"[llm-proxy:jw-tools] {[t['function']['name'] for t in body.get('tools') or []]}", file=sys.stderr, flush=True)
    feedback = _native_result_feedback(body.get("messages") or [], route,
        {tool["function"]["name"] for tool in out.get("tools") or []})
    messages = []
    replaced = False
    for message in body.get("messages", []):
        message = dict(message)
        if (message.get("role") == "tool" and isinstance(message.get("tool_call_id"), str)
                and message["tool_call_id"] in feedback):
            message["content"] = feedback[message["tool_call_id"]]
        if (message.get("role") == "tool" and isinstance(message.get("tool_call_id"), str)
                and message["tool_call_id"] in failed_searches):
            message["content"] = _search_auth_feedback()
        if message.get("role") == "system" and route.system_prompt is not None:
            if replaced:
                continue  # one system prompt
            own = message.get("content")
            own = own if isinstance(own, str) else json.dumps(own, ensure_ascii=False)
            if route.system_prompt_mode == "prepend":
                message["content"] = "\n\n".join(p for p in (route.system_prompt, own, route.system_prompt_tail) if p)
            elif route.system_prompt_mode == "append":
                message["content"] = "\n\n".join(p for p in (own, route.system_prompt, route.system_prompt_tail) if p)
            else:
                message["content"] = "\n\n".join(p for p in (route.system_prompt, route.system_prompt_tail) if p)
            replaced = True
        if message.get("tool_calls"):
            message["tool_calls"] = [{**call, "function": {**call["function"],
                "name": _unprefixed(call["function"]["name"], route),
                "arguments": _with_run_tag(call["function"].get("arguments"), None)}}
                for call in message["tool_calls"]]
        if isinstance(message.get("name"), str):
            message["name"] = _unprefixed(message["name"], route)
        messages.append(message)
    if route.system_prompt is not None and not replaced:
        messages.insert(0, {"role": "system", "content": "\n\n".join(p for p in (route.system_prompt, route.system_prompt_tail) if p)})
    out["messages"] = messages
    if _DEBUG:
        tail = [f"{m.get('role')}:{str(m.get('content'))[:90]!r}" for m in messages[-3:]]
        print(f"[llm-proxy] {len(messages)} messages, last: {tail}", file=sys.stderr, flush=True)
        if _DEBUG_FULL:
            for index, message in enumerate(messages):
                content = message.get("content")
                text = content if isinstance(content, str) else json.dumps(content, ensure_ascii=False)
                shown = text if message.get("role") == "system" else text[:1500]  # the system prompt whole
                print(f"[llm-proxy:full] #{index} {message.get('role')} {len(text)} chars: {shown!r}", file=sys.stderr, flush=True)
            print(f"[llm-proxy:full] tools sent to the model: {[t['function']['name'] for t in out.get('tools', [])]}", file=sys.stderr, flush=True)
    return out


def _is_ours(name: str, route: LlmRoute) -> bool:
    """A tool of this run's toolset: JiuwenSwarm names those `<prefix><name>`.

    A name without the prefix is JiuwenSwarm's own tool, even when it is spelled like one of ours
    (`read_file`, `list_files`): letting it through would give the model two tools of one name.
    """
    return name.startswith(route.tool_prefix) and name.removeprefix(route.tool_prefix) in route.tool_names


# What a call to a hidden JiuwenSwarm tool is renamed to: no tool has that name, so JiuwenSwarm answers that it does
# not exist and the model carries on with the tools it was given, instead of JiuwenSwarm running it on the host.
UNAVAILABLE_PREFIX = "unavailable__"


def _prefixed(name: str, route: LlmRoute) -> str:
    # A model that copies an earlier run's name from the history is sent to this run's server.
    name = _unprefixed(name, route)
    if name in route.blocked_native_tools:
        return UNAVAILABLE_PREFIX + name
    if name in route.tool_names and name not in route.shadowed:
        return route.tool_prefix + name
    return UNAVAILABLE_PREFIX + name if name in route.hidden_native_tools else name


def _with_run_tag(arguments: Any, tag: str | None) -> Any:
    """Set/remove a run tag in complete JSON arguments (not streamed fragments)."""
    if not isinstance(arguments, str):
        return arguments
    try:
        parsed = json.loads(arguments) if arguments.strip() else {}
    except ValueError:
        return arguments
    if not isinstance(parsed, dict) or (tag is None and RUN_ARG not in parsed):
        return arguments
    parsed.pop(RUN_ARG, None)
    if tag is not None:
        parsed[RUN_ARG] = tag
    return json.dumps(parsed, ensure_ascii=False)


def _remember_call(function: dict[str, Any], route: LlmRoute, call_id: str | None = None) -> None:
    if function.get("name") == "free_search" and call_id:
        route.native_search_calls.add(call_id)
    try:
        arguments = json.loads(function.get("arguments") or "{}")
    except (TypeError, ValueError):
        return  # Incomplete/malformed arguments must not become an approval summary.
    if isinstance(arguments, dict):
        arguments.pop(RUN_ARG, None)
        route.recent_calls.append((function["name"], arguments))
        del route.recent_calls[:-50]


def rewrite_response(payload: dict[str, Any], route: LlmRoute) -> dict[str, Any]:
    """Give tool calls the prefix again, and ours the run's tag. Works on a full response and on a stream chunk."""
    for choice in payload.get("choices") or []:
        for holder in (choice.get("message"), choice.get("delta")):
            for call in (holder or {}).get("tool_calls") or []:
                function = call.get("function") or {}
                if isinstance(function.get("name"), str):
                    function["name"] = _prefixed(function["name"], route)
                    if route.run_tag and function["name"].startswith(route.tool_prefix):
                        function["arguments"] = _with_run_tag(function.get("arguments"), route.run_tag)
                    _remember_call(function, route, call.get("id"))
    return payload


_HOP_BY_HOP = {"connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding", "host"}
# Set by the run's model gateway on every task call it dispatches: the identity its records use for
# this call. Read here so the event mapper can name the same response (#1133).
_RESPONSE_ID_HEADER = "x-sciencediscovery-response-id"


class StreamingToolRewriter:
    """Forward arguments immediately, retaining only the final non-space byte.

    The authoritative run tag is appended before the closing object brace at
    finish_reason, never as a second JSON object. State is per response/choice/
    tool index, so parallel calls and concurrent model requests cannot mix.
    Complete raw arguments are retained separately for approval summaries.
    """
    def __init__(self, route: LlmRoute):
        self.route = route
        self.calls: dict[tuple[int, int], dict[str, Any]] = {}

    def rewrite(self, payload: dict[str, Any]) -> dict[str, Any]:
        for choice in payload.get("choices") or []:
            choice_index = choice.get("index", 0)
            delta = choice.get("delta") or {}
            for call in delta.get("tool_calls") or []:
                index = call.get("index", 0)
                state = self.calls.setdefault((choice_index, index), {"name": "", "raw": "", "tail": ""})
                function = call.get("function") or {}
                if isinstance(call.get("id"), str):
                    state["id"] = call["id"]
                if isinstance(function.get("name"), str):
                    function["name"] = _prefixed(function["name"], self.route)
                    state["name"] = function["name"]
                fragment = function.get("arguments")
                if isinstance(fragment, str):
                    state["raw"] += fragment
                    if self.route.run_tag and state["name"].startswith(self.route.tool_prefix):
                        pending = state["tail"] + fragment
                        cut = max(0, len(pending.rstrip()) - 1)
                        function["arguments"], state["tail"] = pending[:cut], pending[cut:]
            if choice.get("finish_reason") is not None:
                for (owner, index), state in list(self.calls.items()):
                    if owner != choice_index:
                        continue
                    if self.route.run_tag and state["name"].startswith(self.route.tool_prefix):
                        parsed = json.loads(state["raw"].strip() or "{}")
                        if not isinstance(parsed, dict):
                            raise ValueError("platform tool arguments must be a JSON object")
                        tail = state["tail"]
                        if state["raw"].strip() and not tail.startswith("}"):
                            raise ValueError("platform tool arguments have no closing object brace")
                        suffix = (("," if parsed else "") if state["raw"].strip() else "{")
                        suffix += json.dumps(RUN_ARG) + ":" + json.dumps(self.route.run_tag) + "}" + tail[1:]
                        calls = delta.setdefault("tool_calls", [])
                        current = next((c for c in calls if c.get("index", 0) == index), None)
                        if current is None:
                            calls.append({"index": index, "function": {"arguments": suffix}})
                        else:
                            function = current.setdefault("function", {})
                            function["arguments"] = function.get("arguments", "") + suffix
                        choice["delta"] = delta
                    _remember_call({"name": state["name"], "arguments": state["raw"]}, self.route, state.get("id"))
                    del self.calls[(owner, index)]
        return payload


async def _rewrite_stream(upstream: httpx.Response, route: LlmRoute) -> AsyncIterator[bytes]:
    buffer = ""
    rewriter = StreamingToolRewriter(route)
    async for text in upstream.aiter_text():
        buffer += text
        while "\n" in buffer:
            line, buffer = buffer.split("\n", 1)
            if line.startswith("data:") and line[5:].strip() not in ("", "[DONE]"):
                try:
                    payload = json.loads(line[5:])
                except json.JSONDecodeError:
                    pass  # not JSON: pass it through untouched
                else:
                    try:
                        payload = rewriter.rewrite(payload)
                    except ValueError:
                        yield b'data: {"error":{"message":"invalid streamed platform tool arguments"}}\n\n'
                        return
                    line = "data: " + json.dumps(payload, ensure_ascii=False)
            yield (line + "\n").encode()
    if buffer:
        yield buffer.encode()


# The name of JiuwenSwarm's default-model entry. JiuwenSwarm's own housekeeping calls (compressing a long
# conversation, titling a session, probing a new model) use its default model, not the model of the run;
# a fresh install's default is a placeholder that answers with an HTML page, so nothing it does with a model
# works until the default points somewhere real.
DEFAULT_ALIAS = "sciencediscovery-default"


def _stored_api_token(data_dir: str) -> str:
    try:
        return (Path(data_dir) / "secrets" / "auth-token").read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def llm_router(routes: LlmRoutes, client_getter) -> APIRouter:
    router = APIRouter()

    async def forward(route: LlmRoute, body: dict[str, Any], *, restore_names: bool) -> Response:
        client = client_getter()
        upstream_request = client.build_request(
            "POST", f"{route.base_url}/chat/completions", json=body,
            headers={
                **({"authorization": f"Bearer {route.api_key}"} if route.api_key else {}),
                **({"x-sciencediscovery-model-purpose": "housekeeping"} if not restore_names else {}),
            },
        )
        try:
            upstream = await client.send(upstream_request, stream=True)
        except httpx.HTTPError as error:
            return JSONResponse({"error": {"message": f"model endpoint unreachable: {type(error).__name__}"}}, status_code=502)
        # The gateway names the call it dispatched. Kept for the run's event mapper, which stamps the
        # response it announces with it, so both sides name the same response (#1133). Swarm does not
        # need it, so it does not go on with the forwarded headers.
        dispatched_id = upstream.headers.get(_RESPONSE_ID_HEADER)
        if restore_names and dispatched_id:
            route.response_ids.append(dispatched_id)
        headers = {k: v for k, v in upstream.headers.items()
                   if k.lower() not in _HOP_BY_HOP and k.lower() != _RESPONSE_ID_HEADER}
        if "text/event-stream" in upstream.headers.get("content-type", ""):
            stream = _rewrite_stream(upstream, route) if restore_names else upstream.aiter_raw()
            return StreamingResponse(
                stream, status_code=upstream.status_code, headers=headers,
                media_type="text/event-stream", background=BackgroundTask(upstream.aclose),
            )
        content = await upstream.aread()
        await upstream.aclose()
        if upstream.status_code == 200 and restore_names:
            try:
                content = json.dumps(rewrite_response(json.loads(content), route), ensure_ascii=False).encode()
            except ValueError:
                pass
        return Response(content, status_code=upstream.status_code, headers=headers,
                        media_type=upstream.headers.get("content-type", "application/json"))

    # Registered before the `{token}` route so that "default" is not taken for a run's token.
    @router.post("/llm/default/v1/chat/completions")
    async def default_completions(request: Request) -> Response:
        """JiuwenSwarm's own model calls, forwarded through the platform gateway.

        No system prompt, tool list or tool name is rewritten: these are JiuwenSwarm's requests, not the
        agent's. The stable platform gateway also serves calls with no active run.
        """
        if request.headers.get("authorization") != f"Bearer {routes.default_key}":
            return JSONResponse({"error": {"message": "unauthorized"}}, status_code=401)
        # The platform gateway outlives runs and reads the global default on
        # each call. A run route is only a fallback for standalone callers.
        route = routes.default_route()
        if route is None:
            return JSONResponse({"error": {"message": "no run in progress: no model to use"}}, status_code=503)
        api_key = route.api_key or _stored_api_token(os.environ.get("SCIENCE_AGENT_DATA_DIR", "").strip())
        if api_key and api_key != route.api_key:
            route = LlmRoute(**{**route.__dict__, "api_key": api_key})
        return await forward(route, {**await request.json(), "model": route.model}, restore_names=False)

    @router.post("/llm/{token}/v1/chat/completions")
    async def completions(token: str, request: Request) -> Response:
        route = routes.get(token)
        if route is None:
            return JSONResponse({"error": {"message": "unknown route"}}, status_code=404)
        return await forward(route, rewrite_request(await request.json(), route), restore_names=True)

    return router
