# Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0
"""Platform stream EOF and the cold-session log redaction fast path."""

import asyncio
import json
import secrets
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from jiuwenswarm.common import utils
from jiuwenswarm.common.e2a.gateway_normalize import e2a_from_agent_fields
from jiuwenswarm.common.e2a.wire_codec import (
    encode_agent_chunk_for_wire,
    parse_agent_server_wire_chunk,
)
from jiuwenswarm.common.schema.agent import AgentRequest, AgentResponseChunk
from jiuwenswarm.common.schema.message import ReqMethod
from jiuwenswarm.gateway.routing import agent_client
from jiuwenswarm.server import agent_ws_server


class StreamCloseTests(unittest.IsolatedAsyncioTestCase):
    async def receive(self, payloads):
        client = agent_client.WebSocketAgentServerClient()
        client._ensure_connected_for_request = AsyncMock()
        client._delayed_cleanup_cancelled_request_id = AsyncMock()

        async def send(_wire):
            queue = client._message_queues["stream"]
            for index, (payload, complete) in enumerate(payloads):
                queue.put_nowait(encode_agent_chunk_for_wire(
                    AgentResponseChunk(request_id="stream", channel_id="tui",
                                       payload=payload, is_complete=complete),
                    response_id="stream", sequence=index,
                ))

        client._ws = SimpleNamespace(send=send)
        request = e2a_from_agent_fields(
            request_id="stream", channel_id="tui", session_id="session",
            params={"sci_persistent_output": True}, is_stream=True,
        )
        try:
            # A completed request must not need the legacy 700ms idle window.
            async with asyncio.timeout(0.2):
                return [chunk.payload async for chunk in client.send_request_stream(request)]
        finally:
            self.assertNotIn("stream", client._message_queues)

    async def test_explicit_eof_preserves_late_status_and_duplicate_completes(self):
        frames = [({"content": "hello"}, False), ({"is_complete": True}, True),
                  ({"is_complete": True}, True),
                  ({"event_type": "chat.processing_status", "is_processing": False}, False)]
        actual = await self.receive(frames + [({"event_type": "runtime.stream_closed"}, True)])
        self.assertEqual(actual, [payload for payload, _ in frames])

    async def test_eof_without_agent_completion_fails(self):
        with self.assertRaisesRegex(RuntimeError, "without a completion event"):
            await self.receive([({"event_type": "runtime.stream_closed"}, True)])

    async def server_stream(self, platform=True, fail=False):
        sent = []

        async def stream(_request):
            yield AgentResponseChunk(request_id="stream", channel_id="tui",
                                     payload={"is_complete": True}, is_complete=True)
            yield AgentResponseChunk(request_id="stream", channel_id="tui",
                                     payload={"event_type": "chat.processing_status",
                                              "is_processing": False})
            if fail:
                raise RuntimeError("stream failed after completion")

        async def send(wire):
            sent.append(parse_agent_server_wire_chunk(json.loads(wire)).payload)

        async def cleanup():
            sent.append("cleanup")

        server = object.__new__(agent_ws_server.AgentWebSocketServer)
        server._session_stream_tasks = {}
        server._is_readonly_goal_get_request = lambda _request: True
        server._is_stateless_method_request = lambda _request: True
        server._try_start_heartbeat_runtime = AsyncMock()
        server._get_stateless_agent = AsyncMock(return_value=SimpleNamespace(process_message_stream=stream))
        request = AgentRequest(
            request_id="stream", channel_id="tui", session_id="session",
            req_method=ReqMethod.CHAT_SEND, is_stream=True,
            params={"sci_persistent_output": True} if platform else {},
        )
        with patch("jiuwenswarm.server.runtime.agent_adapter.interface_deep.ensure_persistent_checkpointer",
                   new=AsyncMock()):
            if fail:
                with self.assertRaisesRegex(RuntimeError, "stream failed"):
                    await server._handle_stream_impl(SimpleNamespace(send=send), request, asyncio.Lock(),
                                                     on_response_stream_closed=cleanup)
            else:
                await server._handle_stream_impl(SimpleNamespace(send=send), request, asyncio.Lock(),
                                                 on_response_stream_closed=cleanup)
        self.assertFalse(server._session_stream_tasks)
        return sent

    async def test_server_eof_follows_trailing_status_and_cleanup(self):
        sent = await self.server_stream()
        self.assertEqual(sent[-2:], ["cleanup", {"event_type": "runtime.stream_closed"}])
        self.assertEqual(sent[-3]["event_type"], "chat.processing_status")

    async def test_native_stream_has_no_platform_eof(self):
        self.assertEqual((await self.server_stream(platform=False))[-1], "cleanup")

    async def test_failed_stream_does_not_publish_successful_eof(self):
        self.assertEqual((await self.server_stream(fail=True))[-1], "cleanup")


class RedactionFastPathTests(unittest.TestCase):
    def test_tool_list_skips_named_key_scan_but_still_masks_credentials(self):
        credential = "sk-" + secrets.token_hex(16)
        text = f"permission.rail.init tools_keys={['mcp_tool_' + str(i) for i in range(233)]} key={credential}"
        with patch.object(utils, "_NAMED_SENSITIVE_KV_PATTERN") as matcher:
            masked = utils._sanitize_log_text(text)
        matcher.sub.assert_not_called()
        self.assertNotIn(credential, masked)
        self.assertIn("fp:", masked)

    def test_guard_preserves_full_redaction_and_fingerprints(self):
        credential = secrets.token_hex(16)
        corpus = ["", "tools_keys=['mcp_read', 'mcp_write']", f"token={credential}",
                  f"Bearer {credential}", f"args=['--api-key', '{credential}']",
                  f"api_key={credential}, nested={{'PRIVATE_TOKEN': '{credential}'}}"]
        for key in ["MY_PRIVATE_KEY", "project_id", "AUTHORIZATION", "callback_token", "user-id"]:
            for separator in [":", "=", ": \n\t", " =\t"]:
                for quote in ["'", '"']:
                    corpus.append(f"config {quote}{key}{quote}{separator}{quote}{credential}{quote}")
        for text in corpus:
            with self.subTest(text=text):
                actual = utils._sanitize_log_text(text)
                # Force the original full path: the only difference is whether
                # the existing named-key regex is attempted.
                with patch.object(utils, "_QUOTED_LOG_VALUE_PATTERN") as guard:
                    guard.search.return_value = True
                    expected = utils._sanitize_log_text(text)
                self.assertEqual(actual, expected)
                self.assertEqual(utils._sanitize_log_text(actual), actual)
