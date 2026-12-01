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

"""Adapter application: migrated routes first, legacy proxy for the rest."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager, suppress

import sys

import httpx
from fastapi import FastAPI, Request
from fastapi.responses import Response

from .agent_runs import AgentRunner, agent_router
from .config import Settings
from .llm_proxy import DEFAULT_ALIAS, LlmRoutes, llm_router
from .mcp_server import ToolsetRegistry, mcp_router
from .network import InternalClient
from .proxy import proxy_to_legacy


async def forget_stale_aliases(runner) -> None:
    """Remove the per-run model aliases an earlier, abnormally ended process left in JiuwenSwarm."""
    try:
        # The default entry first: JiuwenSwarm refuses an empty model list, and it is the one entry kept.
        await runner.ensure_default_model()
        removed = await runner.models.prune(runner.settings.public_url, keep=frozenset({DEFAULT_ALIAS}))
    except Exception as error:  # JiuwenSwarm may not be up yet; nothing to clean then
        print(f"[adapter] could not clean stale model aliases: {error}", file=sys.stderr, flush=True)
        return
    if removed:
        print(f"[adapter] removed {removed} stale or placeholder model entr(y/ies) from JiuwenSwarm", file=sys.stderr, flush=True)


def create_app(settings: Settings | None = None, *, transport: httpx.AsyncBaseTransport | None = None) -> FastAPI:
    settings = settings or Settings.from_env()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        # No read timeout: SSE runs stay open for the whole agent run.
        timeout = httpx.Timeout(connect=5.0, read=None, write=60.0, pool=5.0)
        # Node's default HTTP keep-alive idle timeout is 5 seconds. Retire
        # pooled legacy sockets sooner so the next UI refresh opens a live
        # connection instead of racing the server's idle close. Keep extra
        # headroom for the parallel reads in a session refresh.
        legacy_limits = httpx.Limits(max_connections=200, keepalive_expiry=2.0)
        # The bridge serves request-scoped tool calls from the API process. A
        # call can wait for a repair card longer than Node's idle keep-alive
        # timeout, leaving a pooled socket that the next recovered call cannot
        # reuse. Tool calls may have side effects, so retrying a ReadError is
        # unsafe; avoid the stale pool instead.
        bridge_limits = httpx.Limits(max_keepalive_connections=0)
        async with (
            # All three clients bypass environment proxies for loopback
            # destinations: legacy/bridge by construction, models because a
            # user-configured model endpoint may itself be a local server
            # (e.g. an Ollama on 127.0.0.1) that must not be sent to the
            # ambient HTTP(S)/SOCKS proxy. External destinations (model
            # routes) are routed per-request through the lazy proxy-aware
            # client inside InternalClient, keeping SOCKS via the environment.
            InternalClient(base_url=settings.legacy_url, transport=transport, timeout=timeout,
                           limits=legacy_limits) as legacy,
            # Tool-bridge calls go to loopback URLs the caller names, not to the legacy base URL.
            InternalClient(timeout=timeout, limits=bridge_limits) as bridge,
            InternalClient(timeout=timeout) as models,
        ):
            app.state.legacy = legacy
            app.state.bridge = bridge
            app.state.models = models
            # [W39-L1'①] Stale-alias cleanup is best-effort housekeeping: when
            # the gateway is still down (fresh first boot) the awaited RPC
            # blocked uvicorn's lifespan for ~2.1s before the port even bound,
            # stalling the shell's UI-origin probe behind it. The await is the
            # only reason the cleanup ran before bind; fire-and-forget keeps
            # the same try/except semantics (gateway up → aliases pruned as
            # before; gateway down → the same stderr line, just later).
            stale_alias_task = asyncio.create_task(forget_stale_aliases(app.state.agent_runner))
            yield
            stale_alias_task.cancel()
            with suppress(asyncio.CancelledError):
                await stale_alias_task

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)

    registry = ToolsetRegistry()
    app.include_router(mcp_router(registry))
    routes = LlmRoutes()
    # A stable API endpoint resolves the current global model for each call,
    # including cron jobs after a run ends or either process restarts.
    routes.set_platform_default(
        base_url=f"{settings.legacy_url}/api/internal/llm/default/v1",
        api_key=settings.api_token, model=DEFAULT_ALIAS,
    )
    app.include_router(llm_router(routes, lambda: app.state.models))
    app.state.agent_runner = AgentRunner(settings, registry, lambda: app.state.bridge, routes)
    app.include_router(agent_router(app.state.agent_runner, settings))
    # Migrated routes are registered above this line, one router per domain.

    @app.api_route(
        "/{path:path}",
        methods=["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
        include_in_schema=False,
    )
    async def legacy(request: Request) -> Response:
        return await proxy_to_legacy(app.state.legacy, request)

    return app
