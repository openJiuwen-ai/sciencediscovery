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

"""`POST /agent/runs`: run one agent turn on JiuwenSwarm and stream its events.

The caller (the legacy API's executor) sends the prompt and the run's toolset.
The adapter hosts that toolset as an MCP server, points JiuwenSwarm at it for
this run only, and streams what happens back as NDJSON, one JSON object a line:

    {"event": {...}}                      a run event (see events.py)
    {"done": {"finalText": "...", ...}}   the run finished; last line

A call to a tool is forwarded to `bridge.url` with the bridge token, and the
answer `{"text": "...", "isError": false}` goes back to JiuwenSwarm.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import shlex
import sys
import uuid
from collections.abc import AsyncGenerator, AsyncIterator, Callable
from typing import Any, Literal

import httpx
import websockets
from fastapi import APIRouter, Header, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from . import gateway
from .config import Settings
from .configuration_capabilities import configuration_capabilities
from .diagnostics import emit as trace_boundary
from .events import RunEventMapper, classify_failure
from .llm_proxy import DEFAULT_ALIAS, LlmRoute, LlmRoutes
from .mcp_server import SERVER_NAME, Toolset, ToolsetRegistry
from .models import ModelProfile, ModelSync
from .schema import relax_schema
from .skills import SkillSync, sandbox_skill_paths

# SCIENCE_AGENT_ADAPTER_DEBUG=1 prints every tool event of every run to stderr.
_DEBUG = os.environ.get("SCIENCE_AGENT_ADAPTER_DEBUG") == "1"
logger = logging.getLogger("uvicorn.error.run_binding")


class ToolSpec(BaseModel):
    name: str
    description: str = ""
    inputSchema: dict[str, Any] = Field(default_factory=lambda: {"type": "object", "properties": {}})
    # What JiuwenSwarm's permission engine does before a call: "ask" the user, or "allow". Set once per tool name,
    # the first time a run brings it (JiuwenSwarm's own settings, or a user's "always", win after that).
    approval: Literal["allow", "ask"] = "allow"


class Bridge(BaseModel):
    url: str
    token: str = ""


class ModelSpec(BaseModel):
    model: str
    baseUrl: str
    apiKey: str = ""
    provider: str = "OpenAI"


class AgentRunRequest(BaseModel):
    sessionId: str
    runId: str | None = None
    agentId: str | None = None
    prompt: str
    mode: str = "agent.work.normal"
    cwd: str = "/tmp"
    tools: list[ToolSpec] = Field(default_factory=list)
    bridge: Bridge | None = None
    model: ModelSpec | None = None
    # The caller's system prompt for this run (needs `model`). `systemPromptMode` says what becomes of
    # JiuwenSwarm's own: "append" keeps it whole and adds this one after it; "replace" swaps it out.
    systemPrompt: str | None = None
    systemPromptMode: Literal["prepend", "append", "replace"] = "replace"
    # Added after JiuwenSwarm's prompt in "prepend": the part that changes every turn (the run contract).
    systemPromptTail: str | None = None
    # The JiuwenSwarm session that holds this agent's conversation: stable across runs, one per agent
    # (the main agent, and each subagent, of one caller session). JiuwenSwarm keeps and compresses the
    # context there; the adapter neither sends nor rebuilds any history. Defaults to `sessionId`.
    sessionKey: str | None = None
    # Names of JiuwenSwarm's own tools that stay visible to the model besides the toolset above
    # (for example `todo_create`). They run inside JiuwenSwarm, not over the bridge.
    nativeTools: list[str] = Field(default_factory=list)
    # "all": every one of JiuwenSwarm's own tools is offered too, and one of ours with the same name gives way.
    jiuwenSwarmTools: Literal["all", "listed"] = "listed"
    # More of JiuwenSwarm's own tools the model must not get, besides JIUWENSWARM_HOST_TOOLS, which it never gets
    # (they act on the host; see LlmRoute.hidden_native_tools).
    hiddenJiuwenSwarmTools: list[str] = Field(default_factory=list, max_length=100)
    # Longest a single tool call may take, in seconds; the run's own timeout, when the caller has one.
    toolTimeoutSeconds: int | None = Field(default=None, gt=0)
    # Only configuration(propose) is a bounded human wait; ordinary calls keep their deadline.
    configurationWaitTimeoutSeconds: int | None = Field(default=None, gt=0, le=86460)


# JiuwenSwarm's own tools that act on the host, outside ScienceDiscovery's sandbox and Runner (the API's
# JIUWENSWARM_HOST_TOOLS): no run's model may call them, in any tool mode.
JIUWENSWARM_HOST_TOOLS = frozenset({"bash", "read_file", "write_file", "edit_file", "glob", "list_files", "grep", "read_pdf"})


# JiuwenSwarm's configuration for web search (`config.set` keys): its two free engines and its paid-search keys.
JIUWENSWARM_WEB_CONFIG_KEYS = frozenset({
    "free_search_ddg_enabled", "free_search_bing_enabled",
    "jina_api_key", "bocha_api_key", "serper_api_key", "perplexity_api_key",
    "deepseek_api_key", "deepseek_search_enabled", "deepseek_fetch_enabled",
})


class JiuwenSwarmConfig(BaseModel):
    values: dict[str, str]


class SkillPackage(BaseModel):
    id: str = Field(pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
    path: str  # the frozen package on this host, with SKILL.md at its top
    hash: str


class SkillImport(BaseModel):
    skills: list[SkillPackage] = Field(max_length=200)


class SkillEnabled(BaseModel):
    enabled: bool


class AgentLanguage(BaseModel):
    language: Literal["zh", "en"]


class PermissionAnswer(BaseModel):
    decision: Literal["allow_once", "allow_matching", "deny"]


# The start of a JiuwenSwarm question about one of our tools: "mcp_sci_<tool>…" or, on a later generation of the
# shared server, "mcp_sci<ten digits>_<tool>…" (see llm_proxy._ANY_RUN_PREFIX).
_OUR_TOOL_QUESTION = re.compile(r"\s*mcp_sci(?:[0-9a-z]{10})?_([A-Za-z0-9_.\-]+)")
_MCP_INVOKE_ERROR_MARKER = "[182301]"


def _frame_reports_mcp_invoke_error(frame: dict[str, Any]) -> bool:
    """Whether a raw gateway tool result carries Swarm's `[182301]` invoke failure.

    The mapped tool output can abbreviate a gateway repr (for example a failed
    error text containing `error=`), so invalidation reads the raw payload.
    """
    if frame.get("type") != "event" or frame.get("event") != "chat.tool_result":
        return False
    payload = frame.get("payload")
    if not isinstance(payload, dict):
        return False
    for key in ("result", "raw_output"):
        value = payload.get(key)
        if value is None:
            continue
        if isinstance(value, str):
            text = value
        else:
            try:
                text = json.dumps(value, ensure_ascii=False)
            except (TypeError, ValueError):
                text = str(value)
        if _MCP_INVOKE_ERROR_MARKER in text:
            return True
    return False


def describe_approval(request: dict[str, Any], route: LlmRoute | None) -> None:
    """Say what a JiuwenSwarm approval question is about: the tool and the arguments of the call it stopped.

    Its question names the tool (`mcp_sci_run_shell（当前模式默认需确认）…`) but not the call; the model proxy saw
    the call go by. `toolName` is the bare tool name (`run_shell`), stable across calls: the API uses it, not the
    per-call text, to classify the privileged action the way the rest of ScienceDiscovery does (so a standing
    grant for that action, made outside a run, still applies to a call JiuwenSwarm stops). `summary` is the
    descriptive, per-call text for the approval card; unlike before, it is not reused as the resource. Its own
    text stays as the summary when no call matches.
    """
    question = str(request.get("summary") or "")
    call = route.take_call(question) if route else None
    if call is None:
        # No call left to match: JiuwenSwarm asked again about a call already described (measured: with parallel
        # calls it re-asks one after the others ran). One of ours is still named by its tool, not by JiuwenSwarm's
        # wording, so the card reads the same and a grant the user already gave for that tool still applies.
        ours = _OUR_TOOL_QUESTION.match(question)
        if ours:
            request["summary"] = request["toolName"] = ours.group(1)
        return
    name, arguments = call
    shown = name.removeprefix(route.tool_prefix) if route and name.startswith(route.tool_prefix) else name
    main = next((arguments[key] for key in ("command", "scriptPath", "code", "file_path", "path", "url", "query")
                 if isinstance(arguments.get(key), str) and arguments[key].strip()), None)
    detail = main if main is not None else json.dumps(arguments, ensure_ascii=False)
    extra = arguments.get("arguments")
    if main is not None and isinstance(extra, list) and extra and all(isinstance(item, str) for item in extra):
        # run_shell's arguments run with the command; the card shows what the user is approving.
        detail = f"{detail} {shlex.join(extra)}"
    text = f"{shown}: {detail}" if arguments else shown
    request["summary"] = text[:500]
    request["toolName"] = shown


_RETRYABLE_READ_TOOLS = frozenset({"read_artifact"})
# Fixed delays keep retries bounded and deterministic. These are deliberately
# short because the call is already protected by the run's total deadline.
_BRIDGE_RETRY_DELAYS_SECONDS = (0.05, 0.1)


def _retryable_bridge_error(error: BaseException) -> bool:
    # Only failures before an HTTP request can be dispatched are replayable.
    # ReadError/RemoteProtocolError and HTTP 5xx can arrive after the bridge
    # has executed the call, so retrying them could run a tool twice.
    return isinstance(error, (httpx.ConnectError, httpx.PoolTimeout))


def _bridge_http_status(error: BaseException) -> int | None:
    return error.response.status_code if isinstance(error, httpx.HTTPStatusError) else None


def bridge_caller(
    bridge: Bridge, client: httpx.AsyncClient, skill_directories: dict[str, str] | None = None,
    *, timeout_s: float | None = None, configuration_wait_timeout_s: float | None = None,
    trace_context: dict[str, Any] | None = None,
    on_transport_error: Callable[[Exception], None] | None = None,
):
    """Bind domain deadlines to this run's HTTP bridge, not the generic MCP protocol."""
    async def call(name: str, arguments: dict[str, Any]) -> tuple[str, bool]:
        deadline = (configuration_wait_timeout_s if name == "configuration"
                    and arguments.get("action") == "propose" and configuration_wait_timeout_s
                    else timeout_s)
        max_attempts = 1 + len(_BRIDGE_RETRY_DELAYS_SECONDS) if name in _RETRYABLE_READ_TOOLS else 1
        try:
            # A total call deadline, rather than HTTP read inactivity: a slow
            # response cannot prolong an ordinary tool by streaming bytes.
            async with asyncio.timeout(deadline):
                if skill_directories and name == "run_shell" and isinstance(arguments.get("command"), str):
                    arguments = {**arguments, "command": sandbox_skill_paths(arguments["command"], skill_directories)}
                for attempt in range(max_attempts):
                    try:
                        response = await client.post(
                            bridge.url, json={"name": name, "arguments": arguments},
                            headers={"authorization": f"Bearer {bridge.token}"} if bridge.token else {},
                        )
                        response.raise_for_status()
                        body = response.json()
                        return str(body.get("text", "")), bool(body.get("isError", False))
                    except (httpx.HTTPStatusError, httpx.TransportError, httpx.TimeoutException) as error:
                        status = _bridge_http_status(error)
                        if attempt + 1 >= max_attempts or not _retryable_bridge_error(error):
                            trace_boundary("tool.bridge.error", **(trace_context or {}), tool=name,
                                           attempt=attempt + 1, http_status=status,
                                           error_type=type(error).__name__)
                            if isinstance(error, httpx.TransportError) and on_transport_error is not None:
                                on_transport_error(error)
                            raise
                        trace_boundary("tool.bridge.retry", **(trace_context or {}), tool=name,
                                       attempt=attempt + 1, http_status=status,
                                       error_type=type(error).__name__)
                        await asyncio.sleep(_BRIDGE_RETRY_DELAYS_SECONDS[attempt])
        except TimeoutError:
            trace_boundary("tool.bridge.timeout", **(trace_context or {}), tool=name, timeout_s=deadline)
            return (f"Tool execution timed out after {deadline}s; "
                    "execution outcome may be incomplete; inspect state before retrying"), True
    return call


# How long JiuwenSwarm gets to finish unwinding a cancelled run before the adapter stops blocking on it.
# A cancelled execution stays "active" on its session there until it has unwound, and a run that
# binds its own per-run `run_model` in that window is refused by 0006-run-model-binding.patch
# ("Cannot replace model binding of an active session"). Reading the run to its terminal frame is
# what closes that window. The ceiling only bounds the *waiting*: a cancelled run that outlasts it
# keeps its session reserved (see `_LiveRun._drain_to_the_end`), so the follow-up run is refused
# with a diagnostic instead of binding into a possibly-active session.
CANCEL_DRAIN_TIMEOUT_S = 5.0
# How long a run waits for the previous run on its session to be drained, in total. Above the drain
# ceiling, because a run frees its session only once its own drain has ended. One absolute deadline
# covers the whole wait, retries included.
SESSION_WAIT_TIMEOUT_S = 15.0


class SessionBusyError(gateway.GatewayError):
    """The previous run on this JiuwenSwarm session has not finished cancelling yet.

    Opening this run anyway would bind a new `run_model` while JiuwenSwarm still marks the
    session active, which its 0006 patch refuses. Reported as a failed run naming the session
    and the previous run, so it is diagnosable and the caller can retry.
    """


class _SessionSlot:
    """The one run a JiuwenSwarm session (`jw_session`) may execute.

    Registered before its run opens the gateway connection, so a run that arrives while the
    previous one is still cancelling waits instead of racing the teardown. `drained` is what
    the next run waits for: this run is no longer executing in JiuwenSwarm. `stuck` says the
    previous run outlasted its drain ceiling, so this session is refused at once rather than
    waited on: JiuwenSwarm may still be executing that run.
    """

    __slots__ = ("session", "run_id", "drained", "stuck")

    def __init__(self, session: str, run_id: str | None) -> None:
        self.session = session
        self.run_id = run_id
        self.drained = asyncio.Event()
        self.stuck: str | None = None


class _LiveRun:
    """Everything one run owns on the gateway side, so its teardown can outlive its generator.

    `AgentRunner.stream` yields this run's events. When the caller goes away the HTTP layer
    cancels the response task, and the generator is cancelled at its `yield`; every await in its
    `except`/`finally` is cancelled with it, so an interrupt sent there is never read to the end.
    The generator therefore hands the run to `finish()`, a task of its own: it interrupts, reads
    until JiuwenSwarm reports the run ended, and only then drops the per-run resources (model
    route, toolset, shared-server count, pending approvals). That ordering is also why the
    cancelled generator cannot strip the run's route or tool server while it still executes.
    """

    def __init__(self, runner: "AgentRunner", request: AgentRunRequest, jw_session: str,
                 slot: _SessionSlot, mapper: RunEventMapper, trace_context: dict[str, Any]) -> None:
        self.runner = runner
        self.request = request
        self.jw_session = jw_session
        self.slot = slot
        self.mapper = mapper
        self.trace_context = trace_context
        self.run: gateway.ChatRun | None = None
        self.token: str | None = None      # the registry's toolset token for this run
        self.llm_token: str | None = None  # the route token in this run's private `run_model`
        self.server = SERVER_NAME
        self.server_held = False
        self.terminal_status = "completed"
        self._context: Any = None
        self._finishing: asyncio.Task[None] | None = None
        self._late_drain: asyncio.Task[None] | None = None
        self._released = False

    async def open(self, url: str, params: dict[str, Any]) -> None:
        self._context = self.runner.chat_run(url, params)
        self.run = await self._context.__aenter__()
        trace_boundary("run.gateway.opened", **self.trace_context)

    def finish(self) -> asyncio.Task[None]:
        """Start, once, the task that interrupts and drains this run (bounded)."""
        if self._finishing is None:
            self._finishing = asyncio.create_task(self._finish())
            # The caller may already be gone and never await it; retrieve a failure anyway.
            self._finishing.add_done_callback(lambda task: task.cancelled() or task.exception())
        return self._finishing

    async def _finish(self) -> None:
        """Settle this run's session within the drain ceiling, or hand the rest to a later reader.

        The closed generator that started this never waits past that ceiling: when the cancelled run
        is still unwinding in JiuwenSwarm, the session stays reserved and `_drain_to_the_end` keeps
        reading in a task of its own. Nothing here may free the session on a guess: freeing it early
        is exactly what lets the next run bind a new `run_model` into an active session.
        """
        reason = None
        try:
            if self.server_held and self.run is not None and (
                not self.mapper.finished or self.terminal_status == "cancelled"
            ):
                # Mark before the first await. A different session can start
                # while this one is still waiting for its interrupt to drain.
                self.runner.mark_interrupted_server(self.server)
            if self.run is not None and not self.mapper.finished:
                self.mapper.request_cancel()
                reason = await self._interrupt_and_drain()
        except BaseException:
            # A teardown never loses the cleanup below, but must never wedge the session either.
            logger.warning("run-binding teardown failed run=%s swarm_session=%s",
                           self.request.runId, self.jw_session, exc_info=True)
            reason = "its cancel could not be completed"
        # `None` means the run is over: a terminal frame, or JiuwenSwarm reporting that no run is
        # active any more (`gateway.RunEndedError`). Only an unknown end keeps the session reserved.
        if self.run is None or reason is None:
            await self._close_and_release()
            return
        # JiuwenSwarm may still be executing the cancelled run. Keep the session, and this run's
        # model route, toolset and server slot, reserved: the next run on this session is refused
        # with a diagnostic instead of binding into a possibly-active session, and the late reader
        # below frees both once JiuwenSwarm really ends the run.
        self.runner.hold_session(self.slot, reason)
        self._late_drain = asyncio.create_task(self._drain_to_the_end())
        self._late_drain.add_done_callback(lambda task: task.cancelled() or task.exception())

    async def _interrupt_and_drain(self) -> str | None:
        """Ask JiuwenSwarm to stop the run and read it until it says the run ended.

        Returns `None` once the run is over, otherwise why that was not seen inside the ceiling.
        `ChatRun.cancel()` only sends `chat.interrupt`: the session stays active in JiuwenSwarm
        while the cancelled execution unwinds, and that is exactly the window in which a follow-up
        run's `run_model` binding is refused.
        """
        try:
            await self.run.cancel()
        except Exception:
            pass
        timeout = self.runner.cancel_drain_timeout_s
        try:
            # A fresh iterator on purpose: the cancellation that brought us here may have ended the
            # generator `stream` was iterating, and this run still has frames left to read.
            reader = self.run.__aiter__()
            async with asyncio.timeout(timeout):
                async for frame in reader:
                    self.mapper.feed(frame)
        except TimeoutError:
            trace_boundary("run.drain.timeout", **self.trace_context, timeout_s=timeout)
            logger.warning("run-binding cancel drain still open after %ss run=%s swarm_session=%s; "
                           "the session stays reserved until JiuwenSwarm ends that run",
                           timeout, self.request.runId, self.jw_session)
            return f"its teardown took longer than {timeout:g}s"
        except gateway.RunEndedError:
            # `chat.resume` said there is no run to take up: JiuwenSwarm ended it while the
            # connection was down. That is an observed end, so the session may be freed.
            trace_boundary("run.drain.ended", **self.trace_context)
            return None
        except Exception as error:
            # The connection is gone: no end of run left to read on this one.
            trace_boundary("run.drain.error", **self.trace_context, error_type=type(error).__name__)
            return "its end could not be read from the gateway"
        if self.mapper.finished:
            return None
        return "it ended without a terminal event"

    async def _drain_to_the_end(self) -> None:
        """Read a cancelled run that outlasted the drain ceiling until JiuwenSwarm ends it.

        It owns the session slot and the run's per-run resources meanwhile. When the run ends, both
        are released and the session is usable again. A gateway that answers `chat.resume` with "no
        run to take up" is reporting an end (`gateway.RunEndedError`) and frees them too. Only when
        the connection is gone and the gateway said nothing about the run does the end stay
        unknown: the session remains refused, because binding a new `run_model` there could still
        hit 0006's guard.
        """
        ended = False
        try:
            async for frame in self.run.__aiter__():
                self.mapper.feed(frame)
        except asyncio.CancelledError:
            raise
        except gateway.RunEndedError:
            # The gateway says no run is active any more: an observed end, not an unknown one.
            ended = True
            trace_boundary("run.drain.ended", **self.trace_context)
        except Exception as error:
            trace_boundary("run.drain.error", **self.trace_context, error_type=type(error).__name__)
        if ended or self.mapper.finished:
            await self._close_and_release()
            return
        self.runner.hold_session(self.slot, "its end could not be observed")

    async def _close_and_release(self) -> None:
        """JiuwenSwarm is done with this run: close its connection, free its session, drop its resources."""
        try:
            if self._context is not None:
                await self._context.__aexit__(None, None, None)
        except BaseException:
            pass
        self.runner.free_session(self.slot)
        await self._release()

    async def _release(self) -> None:
        """Drop what this run owned. Runs once, after the drain, so it cannot disturb a live run."""
        if self._released:
            return
        self._released = True
        if self.llm_token:
            self.runner.routes.remove(self.llm_token)
        if self.token:
            self.runner.registry.remove(self.token)  # the shared server stays; this run's calls find nothing now
        if self.server_held:
            try:
                await self.runner.release_shared_tools(self.server)
            except Exception:
                pass
        for request_id in [key for key, (_, owner, _) in self.runner.pending_approvals.items()
                           if owner is self.mapper]:
            self.runner.pending_approvals.pop(request_id, None)
        trace_boundary("run.released", **self.trace_context, run_tag=self.token, terminal=self.mapper.finished,
                       status="cancelled" if self.mapper._cancel_requested else self.terminal_status)
        logger.info("run-binding release run=%s agent=%s swarm_session=%s terminal=%s",
                    self.request.runId, self.request.agentId, self.jw_session, self.mapper.finished)


class AgentRunner:
    """Runs agent turns. The gateway calls are attributes so tests can replace them."""

    def __init__(
        self, settings: Settings, registry: ToolsetRegistry, client: Callable[[], httpx.AsyncClient],
        routes: LlmRoutes | None = None,
    ) -> None:
        self.settings = settings
        self.registry = registry
        self.routes = routes or LlmRoutes()
        self.client = client  # a getter: the HTTP client exists only while the app runs
        self.chat_run = gateway.ChatRun
        self.rpc = gateway.rpc
        self.models = ModelSync(lambda *a, **k: self.rpc(*a, **k), settings.mgmt_url)
        self.skills = SkillSync(lambda *a, **k: self.rpc(*a, **k), settings.mgmt_url)
        self._shared_lock = asyncio.Lock()
        self._shared_registered = False
        # The shared server's generations (see ensure_shared_tools): the current name, how many runs are on each
        # name still registered, and the approval level each tool was first given (a new name needs them all again).
        self._generation = 0
        self._server = SERVER_NAME
        self._server_runs: dict[str, int] = {}
        self._server_tools: dict[str, set[str]] = {}
        # Generations invalidated by cancellation, a terminal bridge transport error or an observed
        # [182301] invoke failure. Bounded to live generations and cleared when they retire.
        self._tainted_servers: set[str] = set()
        self._approval_levels: dict[str, str] = {}
        self._permissions_on = False
        self._tool_approvals: dict[tuple[str, str], str] = {}
        self._pending_permission_deletes: set[str] = set()
        # Gateway question ids are model tool-call ids and can repeat across runs.
        # Expose a fresh adapter id to callers and retain the gateway id for the answer.
        self.pending_approvals: dict[str, tuple[Any, RunEventMapper, str]] = {}
        # Keep completed acknowledgements for lost HTTP responses. Never resend an
        # uncertain WebSocket delivery, and never evict an in-flight decision.
        self._approval_deliveries: dict[str, tuple[str, asyncio.Task[None]]] = {}
        # The one run each JiuwenSwarm session may execute (see _SessionSlot). A cancelled run frees
        # its session only after JiuwenSwarm has reported it ended; until then a new run waits here.
        self._session_slots: dict[str, _SessionSlot] = {}
        self.cancel_drain_timeout_s = CANCEL_DRAIN_TIMEOUT_S
        self.session_wait_timeout_s = SESSION_WAIT_TIMEOUT_S

    async def claim_session(self, jw_session: str, run_id: str | None) -> _SessionSlot:
        """Take this session's run slot, waiting (bounded) for the previous run's teardown.

        The check and the registration have no await between them, so two runs cannot both claim
        an empty slot. Only the previous owner frees a slot, and a cancelled run's owner is its
        drain task, so run N+1 cannot open its `ChatRun` before run N's session is inactive.

        One absolute deadline covers the whole wait, retries included, so a waiter that keeps losing
        the slot to other claimants still fails with the same diagnostic instead of waiting as long
        as runs keep arriving. A slot whose run already overran its drain ceiling is refused at
        once: JiuwenSwarm may still be executing that run (see `hold_session`).
        """
        loop = asyncio.get_running_loop()
        deadline = loop.time() + self.session_wait_timeout_s
        slot = _SessionSlot(jw_session, run_id)
        while True:
            current = self._session_slots.get(jw_session)
            if current is None:
                self._session_slots[jw_session] = slot
                return slot
            if current.stuck is not None:
                raise self._session_busy(current, current.stuck)
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise self._session_busy(current, f"waited {self.session_wait_timeout_s:g}s")
            try:
                await asyncio.wait_for(current.drained.wait(), remaining)
            except TimeoutError:
                raise self._session_busy(current, f"waited {self.session_wait_timeout_s:g}s") from None
            if self._session_slots.get(jw_session) is current:
                self._session_slots[jw_session] = slot
                return slot
            # Another waiting run took the slot first; the deadline above still applies.

    def _session_busy(self, slot: _SessionSlot, reason: str) -> SessionBusyError:
        trace_boundary("run.session.busy", session_id=slot.session, previous_run_id=slot.run_id, reason=reason)
        return SessionBusyError(
            f"JiuwenSwarm session {slot.session!r} is still finishing run {slot.run_id or 'unknown'} "
            f"({reason}); this run was not started, retry once that run ends")

    def free_session(self, slot: _SessionSlot) -> None:
        """This run no longer executes in JiuwenSwarm: let the next run on its session start."""
        if self._session_slots.get(slot.session) is slot:
            del self._session_slots[slot.session]
        slot.stuck = None
        slot.drained.set()

    def hold_session(self, slot: _SessionSlot, reason: str) -> None:
        """Keep this session reserved after its cancelled run outlasted the drain ceiling.

        Freeing it here would let the next run bind a new `run_model` while JiuwenSwarm may still be
        executing the old one, which 0006-run-model-binding refuses. So the slot stays, and
        `claim_session` refuses that session with a diagnostic naming it until a later reader sees
        the run end (`free_session`) or it is logged as never observed (`_drain_to_the_end`).
        """
        slot.stuck = reason
        trace_boundary("run.session.reserved", session_id=slot.session, run_id=slot.run_id, reason=reason)
        logger.warning("run-binding session reserved run=%s swarm_session=%s (%s): no follow-up run "
                       "may open until JiuwenSwarm ends that run",
                       slot.run_id, slot.session, reason)

    async def _finish_quietly(self, live: _LiveRun | None) -> None:
        """Finish a run's teardown, or (in a task already being cancelled) at least start it."""
        if live is None:
            return
        task = live.finish()
        try:
            await asyncio.shield(task)
        except BaseException:
            # Cancelled while waiting: the task is its own, so it still finishes on its own.
            pass

    async def ensure_default_model(self) -> None:
        """Point JiuwenSwarm's default model at the adapter (see `llm_proxy.DEFAULT_ALIAS`)."""
        await self.models.ensure_default(ModelProfile(
            DEFAULT_ALIAS, f"{self.settings.public_url}/llm/default/v1", self.routes.default_key, "OpenAI"))

    def mark_interrupted_server(self, server: str) -> None:
        """Keep existing users attached, but do not give new runs a possibly interrupted transport."""
        if server == self._server:
            trace_boundary("mcp.generation.interrupted", generation=server)
            self.taint_shared_tools(server, "run interrupted")

    def taint_shared_tools(self, server: str, reason: str) -> None:
        """Invalidate the active shared MCP generation so the next run rotates to a fresh one.

        JiuwenSwarm's shared MCP client can become unusable after a run holding it is cancelled,
        a tool bridge transport fails, or Swarm reports `[182301] execute invoke failed`. Rotate
        only future runs: sibling runs on this generation stay connected until their last release,
        then `release_shared_tools` retires and disconnects it. Only the active generation can be
        invalidated, so late callbacks from an older generation cannot grow state or rotate a new one.
        """
        if not server or server != self._server or server in self._tainted_servers:
            return
        self._tainted_servers.add(server)
        trace_boundary("mcp.server.tainted", server=server, reason=reason)
        logger.warning("Marking shared MCP server %s for rotation (%s)", server, reason)

    async def ensure_shared_tools(self, tools: list[dict[str, Any]], timeout_s: int) -> str:
        """Give JiuwenSwarm the one MCP server for every run's tools (see mcp_server), and its list again when a run
        brought a tool (or an argument) it did not have. Returns the server's name for this run, which holds it until
        `release_shared_tools`.

        A bare `mcp.connect` on an already-connected server does *not* make JiuwenSwarm re-read the tool
        list (confirmed live: a run whose only new tools arrived through that path never saw JiuwenSwarm
        issue `tools/list` again, so those tools were never callable) -- only a fresh registration does. But
        `mcp.disconnect` is global: done to the server other runs are calling through, it drops their calls in
        flight, and a run waiting on one (a `task` whose sub-agent is the very run that brought the new tools)
        never gets its result and hangs. So a new list goes to a new name, the next generation (`sci` + ten
        digits, see llm_proxy._ANY_RUN_PREFIX); the runs already on the old name keep it, and it is disconnected
        once the last of them has ended. An invalidated generation (`taint_shared_tools`) is rotated on the
        next run even when the tool catalog is unchanged.
        """
        if timeout_s <= 0:
            raise ValueError("Tool timeout must be positive")
        async with self._shared_lock:
            await self._delete_retired_permissions()
            previous = self._server if self._shared_registered else None
            old_shared = self.registry.shared.copy()
            old_approvals = self._approval_levels.copy()
            old_permissions_on = self._permissions_on
            names = {tool["name"] for tool in tools}
            # Keep historical tools only while their server generation serves a run.
            active = set().union(*(self._server_tools.get(server, set())
                                   for server, count in self._server_runs.items() if count > 0))
            retained = names | active
            policies = {name: level for name, level in self._approval_levels.items() if name in retained}
            for tool in tools:
                level = tool.get("approval") or "allow"
                if policies.setdefault(tool["name"], level) != level:
                    raise ValueError(f"Conflicting approval policy for {tool['name']}")
            # Stage catalog and policy changes until permissions are configured.
            preview = ToolsetRegistry()
            preview.shared = {name: tool for name, tool in old_shared.items() if name in retained}
            changed = preview.merge(tools) or set(old_shared) != set(preview.shared)
            tainted = self._server in self._tainted_servers
            if self._shared_registered and not changed and not tainted:
                await self._apply_approvals([{"name": name, "approval": level} for name, level in policies.items()], self._server)
                self._approval_levels = policies
                self.registry.shared = preview.shared
                self._server_tools.setdefault(self._server, set()).update(names)
            else:
                if previous is not None:
                    self._generation += 1
                    candidate = f"{SERVER_NAME}{self._generation:010d}"
                else:
                    candidate = self._server
                try:
                    await self._apply_approvals([{"name": name, "approval": level} for name, level in policies.items()], candidate)
                    self._approval_levels = policies
                    self.registry.shared = preview.shared
                    # An earlier adapter may have left this name registered with another URL (its token changed).
                    for method in ("mcp.disconnect", "mcp.delete_custom"):
                        try:
                            await self.rpc(self.settings.mgmt_url, method, {"name": candidate})
                        except Exception:
                            pass
                    await self.rpc(self.settings.mgmt_url, "mcp.register_custom", {
                        "name": candidate, "transport": "streamable-http",
                        # Toolset enforces each run's deadline; a longer child
                        # deadline must not replace its parent's transport.
                        "url": f"{self.settings.public_url}/mcp/{self.registry.token}", "timeout_s": self.settings.tool_timeout_s,
                    })
                    await self.rpc(self.settings.mgmt_url, "mcp.connect", {"name": candidate})
                except Exception:
                    self.registry.shared = old_shared
                    self._approval_levels = old_approvals
                    self._permissions_on = old_permissions_on
                    for key in [key for key in self._tool_approvals if key[0] == candidate]:
                        self._tool_approvals.pop(key, None)
                    # A lost acknowledgement may have persisted the batch. The
                    # failed candidate never served a run, so its rules can go.
                    self._pending_permission_deletes.update(f"mcp_{candidate}_{name}" for name in policies)
                    await self._delete_retired_permissions()
                    for method in ("mcp.disconnect", "mcp.delete_custom"):
                        try:
                            await self.rpc(self.settings.mgmt_url, method, {"name": candidate})
                        except Exception:
                            pass
                    raise
                self._server = candidate
                self._shared_registered = True
                # Only a successful registration clears the interruption (run release
                # retires the old tainted generation). Never retry a tool call whose
                # remote side effects are unknown.
                self._server_tools[candidate] = set(self.registry.shared)
                if previous is not None and not self._server_runs.get(previous):
                    await self._retire(previous)
            self._server_runs[self._server] = self._server_runs.get(self._server, 0) + 1
            return self._server

    async def release_shared_tools(self, server: str) -> None:
        """A run on `server` ended: an earlier generation nobody is on any more is disconnected."""
        async with self._shared_lock:
            self._server_runs[server] = self._server_runs.get(server, 1) - 1
            if server != self._server and self._server_runs[server] <= 0:
                await self._retire(server)

    async def _retire(self, server: str) -> None:
        self._server_runs.pop(server, None)
        self._tainted_servers.discard(server)
        retired_approvals = [key for key in self._tool_approvals if key[0] == server]
        self._server_tools.pop(server, None)
        for method in ("mcp.disconnect", "mcp.delete_custom"):
            try:
                await self.rpc(self.settings.mgmt_url, method, {"name": server})
            except Exception:
                pass
        # Swarm persists these per-generation names in its permissions config.
        # Dropping only our cache leaves an ever-growing config that every new
        # tool registration has to parse and rewrite. Retire only this inactive
        # generation's rules; live generations and unrelated policies stay put.
        self._pending_permission_deletes.update(f"mcp_{server}_{name}" for _, name in retired_approvals)
        await self._delete_retired_permissions()
        for key in retired_approvals:
            self._tool_approvals.pop(key, None)

    async def _delete_retired_permissions(self) -> None:
        if not self._pending_permission_deletes:
            return
        tools = sorted(self._pending_permission_deletes)
        try:
            await self.rpc(self.settings.mgmt_url, "permissions.tools.delete", {"tools": tools})
        except Exception:
            # Retry the idempotent batch on the next registration; forgetting a
            # failed delete would leave persisted generation names indefinitely.
            logger.warning("Could not retire inactive MCP tool permissions")
        else:
            self._pending_permission_deletes.difference_update(tools)

    def register_approval(self, event: dict[str, Any], run: Any, mapper: RunEventMapper) -> None:
        gateway_id = event["request"]["id"]
        request_id = f"approval-{uuid.uuid4().hex}"
        event["request"]["id"] = request_id
        self.pending_approvals[request_id] = (run, mapper, gateway_id)

    async def answer_approval(self, request_id: str, decision: str) -> None:
        """Resume a run paused on one of JiuwenSwarm's approval questions with the user's decision.

        A cancel racing this same approval closes the run's connection first often enough to matter: the
        caller (a deny sent on abort, `jiuwenswarm-agent.ts`'s `answerApproval`) has nothing left to resume
        by then, so that race is a no-op here rather than a 500 from an unhandled send-on-closed-socket.
        """
        previous = self._approval_deliveries.get(request_id)
        if previous is not None:
            prior_decision, delivery = previous
            if prior_decision != decision:
                raise ValueError("approval already has a different decision")
            await asyncio.shield(delivery)
            return
        pending = self.pending_approvals.pop(request_id, None)
        if pending is None:
            raise KeyError(request_id)
        run, mapper, gateway_id = pending
        answer, _ = mapper.decide(gateway_id, decision)
        async def deliver() -> None:
            try:
                await run.answer(gateway_id, "permission_interrupt", answer)
            except (gateway.GatewayError, websockets.WebSocketException) as error:
                if not mapper.finished and not mapper._cancel_requested:
                    raise gateway.GatewayError("approval delivery failed") from error

        for key, (_, task) in list(self._approval_deliveries.items()):
            if len(self._approval_deliveries) < 1024:
                break
            if task.done():
                del self._approval_deliveries[key]
        delivery = asyncio.create_task(deliver())
        # Retrieve failures even when the HTTP caller disappears before the result.
        delivery.add_done_callback(lambda task: task.exception() if not task.cancelled() else None)
        self._approval_deliveries[request_id] = (decision, delivery)
        await asyncio.shield(delivery)

    async def _apply_approvals(self, tools: list[dict[str, Any]], server: str) -> None:
        """JiuwenSwarm's permission engine decides every call (ScienceDiscovery's approval layer allows what it
        lets through). Switched on once; a tool it has not seen yet gets the level the API asked for."""
        started = asyncio.get_running_loop().time()
        if not self._permissions_on:
            await self.rpc(self.settings.mgmt_url, "config.set", {"permissions_enabled": True})
            self._permissions_on = True
        pending = {(server, tool["name"]): tool.get("approval") or "allow"
                   for tool in tools if (server, tool["name"]) not in self._tool_approvals}
        if pending:
            await self.rpc(self.settings.mgmt_url, "permissions.tools.update", {
                "tools": {f"mcp_{server}_{name}": level for (_, name), level in pending.items()},
            })
            # Publish the whole generation only after Swarm confirms persistence.
            self._tool_approvals.update(pending)
            self._pending_permission_deletes.difference_update(
                f"mcp_{server}_{name}" for _, name in pending)
        trace_boundary("mcp.permissions.ready", tool_count=len(tools),
                       elapsed_ms=round((asyncio.get_running_loop().time() - started) * 1000))

    async def stream(self, request: AgentRunRequest) -> AsyncGenerator[str, None]:
        name = SERVER_NAME
        jw_session = request.sessionKey or request.sessionId
        trace_context = {"run_id": request.runId, "agent_id": request.agentId,
                         "session_id": request.sessionId, "swarm_session": jw_session}
        trace_boundary("run.started", **trace_context, tool_count=len(request.tools))
        logger.info("run-binding start run=%s agent=%s session=%s swarm_session=%s tools=%d",
                    request.runId, request.agentId, request.sessionId, jw_session, len(request.tools))
        mapper = RunEventMapper(session_id=request.sessionId, mcp_prefixes=(f"mcp_{name}_",))
        params: dict[str, Any] = {
            "session_id": jw_session, "content": request.prompt, "query": request.prompt,
            "mode": request.mode, "cwd": request.cwd, "project_dir": request.cwd, "trusted_dirs": [request.cwd],
            "supports_user_interaction": True, "sci_persistent_output": True,
            "agent_ref": {"mode": request.mode, "id": "default"},
        }
        live: _LiveRun | None = None
        try:
            # The session's one run slot, claimed before the gateway connection opens. A run that
            # arrives while the previous one is still cancelling waits here (bounded) for its
            # teardown, instead of binding a new `run_model` into an active JiuwenSwarm session.
            slot = await self.claim_session(jw_session, request.runId)
            live = _LiveRun(self, request, jw_session, slot, mapper, trace_context)
            if request.tools:
                if request.bridge is None:
                    raise ValueError("tools were given without a bridge to run them")
                # JiuwenSwarm validates strictly; the model still sees the originals (see LlmRoute).
                live.token = self.registry.add(Toolset(
                    tools=[{**t.model_dump(), "inputSchema": relax_schema(t.inputSchema)} for t in request.tools],
                    call=bridge_caller(
                        request.bridge, self.client(), self.skills.directories,
                        timeout_s=request.toolTimeoutSeconds or self.settings.tool_timeout_s,
                        configuration_wait_timeout_s=request.configurationWaitTimeoutSeconds,
                        trace_context=trace_context,
                        on_transport_error=lambda error: self.taint_shared_tools(
                            live.server, f"bridge {type(error).__name__}") if live.server_held else None,
                    ),
                    # Generic transport ceiling; the bridge enforces each domain deadline.
                    timeout_s=max(request.toolTimeoutSeconds or self.settings.tool_timeout_s,
                                  request.configurationWaitTimeoutSeconds or 0),
                    trace_context=trace_context,
                ))
                trace_boundary("run.tools.bound", **trace_context, run_tag=live.token, tool_count=len(request.tools))
                # Before the model route: the server's name is in every tool name the model and JiuwenSwarm use.
                tools = [{**t.model_dump(), "inputSchema": relax_schema(t.inputSchema)} for t in request.tools]
                name = await self.ensure_shared_tools(tools, max(request.toolTimeoutSeconds or self.settings.tool_timeout_s, request.configurationWaitTimeoutSeconds or 0))
                trace_boundary("run.tools.registered", **trace_context, generation=name)
                live.server = name
                live.server_held = True
                mapper.mcp_prefixes = (f"mcp_{name}_",)
                params["mcp"] = [name]
            if request.model:
                if request.model.provider != "OpenAI":
                    raise ValueError(f"the {request.model.provider} protocol is not supported by this executor yet")
                # A private connection routes this run's tools and prompt without
                # changing the real model name or the global model configuration.
                hidden = frozenset(request.hiddenJiuwenSwarmTools) | JIUWENSWARM_HOST_TOOLS
                live.llm_token = self.routes.add(route := LlmRoute(
                    base_url=request.model.baseUrl.rstrip("/"), api_key=request.model.apiKey, model=request.model.model,
                    tool_prefix=f"mcp_{name}_", tool_names=frozenset(t.name for t in request.tools),
                    tool_specs={t.name: {"description": t.description, "parameters": t.inputSchema} for t in request.tools},
                    system_prompt=request.systemPrompt, system_prompt_mode=request.systemPromptMode,
                    system_prompt_tail=request.systemPromptTail,
                    native_tools=frozenset(request.nativeTools) - hidden, all_native_tools=request.jiuwenSwarmTools == "all",
                    hidden_native_tools=hidden, run_tag=live.token,
                ))
                # The gateway names each call it dispatches; announce its responses with those ids (#1133).
                mapper.response_ids = route.response_ids
                params["model_name"] = request.model.model
                # Private, in-memory session binding. Never publish per-run credentials
                # into Swarm's global model list or trigger a global model reload.
                params["run_model"] = {
                    "model_name": request.model.model,
                    "api_base": f"{self.settings.public_url}/llm/{live.llm_token}/v1",
                    "api_key": live.llm_token, "client_provider": "OpenAI",
                }
            await live.open(self.settings.gateway_url, params)
            async for frame in live.run:
                if live.server_held and _frame_reports_mcp_invoke_error(frame):
                    self.taint_shared_tools(live.server, "mcp invoke error 182301")
                for event in mapper.feed(frame):
                    if event["type"] in {"tool.started", "tool.completed", "permission.required",
                                          "assistant.response.settled", "run.failed", "run.cancelled"}:
                        trace = event.get("trace") or {}
                        trace_boundary("swarm.event", **trace_context, event_type=event["type"],
                                       tool=trace.get("name"), tool_call_id=trace.get("id"), status=trace.get("status"))
                    if live.server_held and event["type"] in {"tool.output", "tool.completed"}:
                        output = (event.get("chunk") if event["type"] == "tool.output"
                                  else (event.get("trace") or {}).get("output"))
                        if _MCP_INVOKE_ERROR_MARKER in str(output or ""):
                            self.taint_shared_tools(live.server, "mcp invoke error 182301")
                    if event["type"] == "run.failed":
                        live.terminal_status = "failed"
                    elif event["type"] == "run.cancelled":
                        live.terminal_status = "cancelled"
                        if live.server_held:
                            self.taint_shared_tools(live.server, "run cancelled")
                    if event["type"] == "permission.required":
                        self.register_approval(event, live.run, mapper)
                        route = self.routes.get(live.llm_token) if live.llm_token else None
                        describe_approval(event["request"], route)
                    if _DEBUG and event["type"].startswith("tool."):
                        print(f"[adapter-debug] {request.sessionId[:8]} {json.dumps(event, ensure_ascii=False)[:500]}",
                              file=sys.stderr, flush=True)
                    yield json.dumps({"event": event}, ensure_ascii=False) + "\n"
            if not mapper.finished:
                raise gateway.GatewayError("Swarm stream ended without a terminal event")
        except (gateway.GatewayError, ValueError, httpx.HTTPError) as error:
            if live is not None:
                live.terminal_status = "failed"
            trace_boundary("run.error", **trace_context, error_type=type(error).__name__)
            # Classify this message like every other `run.failed`, rather than asserting
            # the transport class for all three exception types. They are not one thing:
            # a `GatewayError("…stream ended without a terminal event")` is a protocol
            # fault and an unsupported-protocol `ValueError` is a configuration one, and
            # both used to be reported as a connection failure. The TS side now reads this
            # field, so a wrong class here would tell the reader to check a network that
            # is fine — the catch-all is the honest answer when the text names no cause.
            failure = {"type": "run.failed", "error": str(error), "errorCode": classify_failure(str(error))}
            await self._finish_quietly(live)
            yield json.dumps({"event": failure}, ensure_ascii=False) + "\n"
            yield json.dumps({"done": {"status": "failed", "finalText": "", "unmapped": mapper.unmapped, "cancelled": False}}) + "\n"
            return
        except BaseException:
            # The caller went away (or the task was cancelled): stop the run, but do it in a task
            # of its own. Awaiting the interrupt here would be cut short by the same cancellation
            # and JiuwenSwarm would go on executing the session with no one reading its end.
            await self._finish_quietly(live)
            raise
        await self._finish_quietly(live)
        yield json.dumps({"done": {
            "status": "cancelled" if mapper._cancel_requested else live.terminal_status,
            "finalText": mapper.final_text or "", "unmapped": mapper.unmapped,
            "cancelled": mapper._cancel_requested,
        }}, ensure_ascii=False) + "\n"


async def stream_with_keepalive(source: AsyncGenerator[str, None], interval: float = 15.0) -> AsyncIterator[str]:
    """Keep the HTTP body alive while a run waits on tools or user approval.

    Gateway WebSocket heartbeats are filtered before reaching this stream.
    A blank NDJSON line keeps transport readers alive without reporting agent
    progress or resetting the run's own idle deadline. Never cancel an active
    read just because a heartbeat is due: that would cancel the agent itself.
    """
    pending = None
    try:
        while True:
            if pending is None:
                pending = asyncio.create_task(anext(source))
            ready, _ = await asyncio.wait({pending}, timeout=interval)
            if not ready:
                yield "\n"
                continue
            try:
                item = pending.result()
            except StopAsyncIteration:
                return
            pending = None
            yield item
    finally:
        if pending is not None:
            pending.cancel()
            await asyncio.gather(pending, return_exceptions=True)
        await source.aclose()


def agent_router(runner: AgentRunner, settings: Settings) -> APIRouter:
    router = APIRouter()

    @router.get("/agent/configuration/capabilities")
    async def describe_configuration_capabilities(authorization: str | None = Header(default=None)) -> dict[str, Any]:
        accepted = {f"Bearer {token}" for token in (settings.agent_token, settings.api_token) if token}
        if accepted and authorization not in accepted:
            raise HTTPException(status_code=401, detail="unauthorized")
        return configuration_capabilities()

    @router.post("/agent/runs")
    async def create_run(body: AgentRunRequest, authorization: str | None = Header(default=None)) -> StreamingResponse:
        if settings.agent_token and authorization != f"Bearer {settings.agent_token}":
            raise HTTPException(status_code=401, detail="unauthorized")
        return StreamingResponse(stream_with_keepalive(runner.stream(body)), media_type="application/x-ndjson")

    @router.post("/agent/jiuwenswarm-config")
    async def jiuwenswarm_config(body: JiuwenSwarmConfig, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        """Apply the web settings to JiuwenSwarm (`config.set`). Only the keys it has for web search are accepted."""
        if settings.agent_token and authorization != f"Bearer {settings.agent_token}":
            raise HTTPException(status_code=401, detail="unauthorized")
        unknown = sorted(set(body.values) - JIUWENSWARM_WEB_CONFIG_KEYS)
        if unknown:
            raise HTTPException(status_code=400, detail=f"not a web search setting: {', '.join(unknown)}")
        try:
            result = await runner.rpc(settings.mgmt_url, "config.set", dict(body.values))
        except Exception as error:
            raise HTTPException(status_code=502, detail=f"JiuwenSwarm refused the settings: {str(error)[:200]}") from error
        return {"applied": sorted(body.values), "jiuwenswarm": result}

    @router.post("/agent/skills")
    async def import_skills(body: SkillImport, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        """Install a run's skills in JiuwenSwarm (see `skills.py`). Answers, by id, the name it has there or an error."""
        if settings.agent_token and authorization != f"Bearer {settings.agent_token}":
            raise HTTPException(status_code=401, detail="unauthorized")
        try:
            imported = await runner.skills.sync([skill.model_dump() for skill in body.skills])
        except Exception as error:
            raise HTTPException(status_code=502, detail=f"JiuwenSwarm could not list its skills: {str(error)[:200]}") from error
        return {"skills": imported}

    @router.post("/agent/language")
    async def set_language(body: AgentLanguage, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        """JiuwenSwarm's language (`preferred_language`): its own prompt, rails and tools, and the language it asks
        the model to answer in. One setting for every session; a session started afterwards uses it. Only the TUI
        channel's `config.set` has this key, so it goes there, not to the management channel."""
        if settings.agent_token and authorization != f"Bearer {settings.agent_token}":
            raise HTTPException(status_code=401, detail="unauthorized")
        try:
            result = await runner.rpc(settings.gateway_url, "config.set", {"preferred_language": body.language})
        except Exception as error:
            raise HTTPException(status_code=502, detail=f"JiuwenSwarm refused the language: {str(error)[:200]}") from error
        if "preferred_language" not in (result.get("updated") or []):
            raise HTTPException(status_code=502, detail=f"JiuwenSwarm did not take the language: {str(result)[:200]}")
        return {"language": body.language}

    @router.post("/agent/approvals/{request_id}")
    async def answer_approval(request_id: str, body: PermissionAnswer, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        """The user's decision on one of JiuwenSwarm's approval questions (`permission.required` in a run's stream)."""
        if settings.agent_token and authorization != f"Bearer {settings.agent_token}":
            raise HTTPException(status_code=401, detail="unauthorized")
        try:
            await runner.answer_approval(request_id, body.decision)
        except KeyError:
            raise HTTPException(status_code=404, detail="no run is waiting on that question") from None
        except ValueError:
            raise HTTPException(status_code=409, detail="approval already has a different decision") from None
        except gateway.GatewayError:
            raise HTTPException(status_code=502, detail="approval delivery failed") from None
        return {"answered": request_id, "decision": body.decision}

    @router.get("/agent/skills")
    async def list_skills(authorization: str | None = Header(default=None)) -> dict[str, Any]:
        """The skills JiuwenSwarm has installed, ScienceDiscovery's and its own, and whether each is on."""
        if settings.agent_token and authorization != f"Bearer {settings.agent_token}":
            raise HTTPException(status_code=401, detail="unauthorized")
        try:
            return {"skills": await runner.skills.listed()}
        except Exception as error:
            raise HTTPException(status_code=502, detail=f"JiuwenSwarm could not list its skills: {str(error)[:200]}") from error

    @router.post("/agent/skills/{name}/enabled")
    async def set_skill_enabled(name: str, body: SkillEnabled, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        """Switch one of JiuwenSwarm's skills on or off, for every session."""
        if settings.agent_token and authorization != f"Bearer {settings.agent_token}":
            raise HTTPException(status_code=401, detail="unauthorized")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", name):
            raise HTTPException(status_code=400, detail="not a skill name")
        try:
            await runner.skills.set_enabled(name, body.enabled)
        except Exception as error:
            raise HTTPException(status_code=502, detail=f"JiuwenSwarm refused: {str(error)[:200]}") from error
        return {"name": name, "enabled": body.enabled}

    @router.get("/agent/info")
    async def info(authorization: str | None = Header(default=None)) -> dict[str, Any]:
        """Which backend runs agent turns, and whether JiuwenSwarm answers: the way to check a deployment."""
        accepted = {f"Bearer {token}" for token in (settings.agent_token, settings.api_token) if token}
        if accepted and authorization not in accepted:
            raise HTTPException(status_code=401, detail="unauthorized")
        reachable, detail = True, None
        try:
            await runner.rpc(settings.mgmt_url, "models.list", timeout=5)
        except Exception as error:  # gateway down, refused, timed out
            reachable, detail = False, str(error)[:200]
        return {
            "adapter": True,
            "executor": settings.executor,
            "jiuwenswarm": {
                "gatewayUrl": settings.gateway_url, "managementUrl": settings.mgmt_url,
                "reachable": reachable, **({"error": detail} if detail else {}),
            },
            "toolTimeoutSeconds": settings.tool_timeout_s,
        }

    return router
