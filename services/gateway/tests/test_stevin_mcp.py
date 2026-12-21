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

import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))

import importlib
import json
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

import httpx
from mcp.server.fastmcp.exceptions import ToolError

from sciencediscovery_gateway import stevin_mcp as stevin

PAGE_URL = "http://127.0.0.1:8765/?board=number-theory&page=2"
ROW = {
    "id": "stevin:number-theory/2/c1", "type": "stevin.row", "board": "number-theory", "page": "2", "ref": "c1",
    "kind": "claim", "text": "For every natural number $n$, $n + 0 = n$.", "marks": ["open"], "statement": None,
    "signer": None, "seq": 8, "url": PAGE_URL,
}

# What stevin-mcp lists: every tool with its arguments and those it requires.
STEVIN_TOOLS = {
    "stevin_status": ([], []),
    "page_list": (["board"], []),
    "page_create": (["board"], ["board"]),
    "page_read": (["board", "page"], ["board", "page"]),
    "row_write": (["board", "page", "kind", "text", "defines", "fixes", "about"], ["board", "page", "kind", "text"]),
    "row_request": (["board", "page", "row", "verb"], ["board", "page", "row", "verb"]),
    "row_read": (["board", "page", "row"], ["board", "page", "row"]),
    "row_adopt": (["board", "page", "row", "reply", "item"], ["board", "page", "row", "reply", "item"]),
    "job_stop": (["board", "page", "job"], ["job"]),
    "page_changes": (["board", "page", "since", "wait_s"], ["board", "page"]),
    "page_export": (["board", "page", "what", "job", "wait_s"], []),
    "formalise": (["text", "kind", "defines", "board", "page"], ["text"]),
    "mathlib_search": (["query", "mode", "limit"], ["query"]),
    "lean_compile": (["source", "names", "timeout_s", "job", "wait_s"], []),
    "row_offer_proof": (["board", "page", "row", "lean"], ["board", "page", "row", "lean"]),
    "archive_recheck": (["board", "page", "export", "job", "wait_s"], []),
}

# Words by which the Node MCP client takes a tool error for a failure of the
# transport, a rate limit or a missing record (`classifyError`, `errorCodeFor`
# in services/api/src/mcp/node-client.ts). A stopped Stevin is none of those.
CLASSIFIED = ["timed out", "timeout", "429", "rate limit", "too many requests", "connection", "transport", "network",
              "broken pipe", "reset by peer", "closed", "spawn", " 500", " 502", " 503", " 504", "server error",
              "service unavailable", "401", "unauthorized", "404", "not found"]


def answer(data, error=False):
    """One tools/call result as stevin-mcp writes it."""
    return {"jsonrpc": "2.0", "id": 1, "result": {
        "resultType": "complete", "content": [{"type": "text", "text": json.dumps(data)}],
        "structuredContent": data, "isError": error,
    }}


def text_of(result):
    return result.content[0].text


class StevinBridgeTests(unittest.IsolatedAsyncioTestCase):
    def client(self, handler):
        client = httpx.AsyncClient
        return patch.object(stevin.httpx, "AsyncClient", side_effect=lambda **kwargs: client(transport=httpx.MockTransport(handler), **kwargs))

    async def test_a_call_is_forwarded_with_the_token_the_client_name_and_the_stateless_protocol(self):
        def handle(request):
            self.assertEqual(request.method, "POST")
            self.assertEqual(str(request.url), "http://127.0.0.1:8620/mcp")
            self.assertEqual(request.headers["Authorization"], "Bearer test")
            self.assertEqual(request.headers["X-Stevin-Client"], "sciencediscovery")
            self.assertEqual(request.headers["MCP-Protocol-Version"], stevin.PROTOCOL_VERSION)
            self.assertEqual(request.headers["Mcp-Method"], "tools/call")
            self.assertEqual(request.headers["Mcp-Name"], "page_read")
            body = json.loads(request.content)
            self.assertEqual(body["method"], "tools/call")
            self.assertEqual(body["params"]["name"], "page_read")
            self.assertEqual(body["params"]["arguments"], {"board": "number-theory", "page": "2"})
            self.assertEqual(body["params"]["_meta"], {"io.modelcontextprotocol/protocolVersion": stevin.PROTOCOL_VERSION})
            return httpx.Response(200, json=answer({"board": "number-theory", "page": "2", "seq": 8, "url": PAGE_URL, "rows": [ROW]}))
        with self.client(handle), patch.dict(stevin.os.environ, {"SCIENCE_AGENT_STEVIN_TOKEN": "test"}):
            result = await stevin.page_read("number-theory", "2")
        self.assertFalse(result.isError)
        self.assertEqual(result.structuredContent["rows"][0]["id"], "stevin:number-theory/2/c1")
        self.assertEqual(json.loads(text_of(result)), result.structuredContent)

    async def test_arguments_left_out_are_not_sent(self):
        seen = []

        def handle(request):
            seen.append(json.loads(request.content)["params"])
            return httpx.Response(200, json=answer({"job": "export-1-ab", "status": "running"}))
        with self.client(handle):
            await stevin.page_export(job="export-1-ab", wait_s=40)
            await stevin.row_write("b", "1", "note", "Stay within the natural numbers.", about=["c1"])
            await stevin.stevin_status()
        self.assertEqual([call["arguments"] for call in seen], [
            {"job": "export-1-ab", "wait_s": 40},
            {"board": "b", "page": "1", "kind": "note", "text": "Stay within the natural numbers.", "about": ["c1"]},
            {},
        ])
        self.assertEqual([call["name"] for call in seen], ["page_export", "row_write", "stevin_status"])

    async def test_a_refusal_comes_back_in_stevins_words_with_the_page_to_open(self):
        refusal = {"error": "the statement is not signed: the mathematician reads it back and signs it on the page before any proof search",
                   "status": 409, "url": PAGE_URL}
        with self.client(lambda request: httpx.Response(200, json=answer(refusal, error=True))):
            result = await stevin.row_request("number-theory", "2", "c1", "prove")
        self.assertTrue(result.isError)
        self.assertIsNone(result.structuredContent)
        self.assertEqual(text_of(result), f"Stevin: {refusal['error']} (page: {PAGE_URL})")

    async def test_what_the_person_has_not_opened_to_programs_is_relayed_as_stevin_says_it(self):
        mcp_off = {"error": "MCP is off in Stevin's settings: the mathematician turns it on in the gear's Services tab "
                            "(the MCP check-mark), or with ./stevinctl mcp start", "consent": {"mcp": False}}
        not_open = {"error": "no board Demo is open to programs: the mathematician ticks the boards a program may use in "
                             "Stevin's settings (the gear, Services, MCP)", "status": 404}
        for refusal in (mcp_off, not_open):
            with self.client(lambda request, refusal=refusal: httpx.Response(200, json=answer(refusal, error=True))):
                result = await stevin.page_read("Demo", "1")
            self.assertTrue(result.isError)
            self.assertEqual(text_of(result), f"Stevin: {refusal['error']}")
            # A refusal of Stevin's is the user's to act on, never a missing record or an outage to retry.
            self.assertFalse(any(word in text_of(result).lower() for word in CLASSIFIED), text_of(result))

    async def test_a_stevin_that_is_not_running_is_one_plain_sentence(self):
        def handle(request):
            raise httpx.ConnectError("All connection attempts failed", request=request)
        with self.client(handle):
            result = await stevin.stevin_status()
        self.assertTrue(result.isError)
        message = text_of(result)
        self.assertEqual(message, "Stevin is not running at http://127.0.0.1:8620/mcp; start it with ./stevinctl start in Stevin's checkout, "
                         "which starts its MCP server too")
        self.assertNotIn("Traceback", message)
        for word in CLASSIFIED:
            self.assertNotIn(word, message.lower(), word)

    async def test_a_wrong_or_missing_token_says_which_variable_to_set(self):
        unauthorized = lambda request: httpx.Response(401, json={"error": "this service belongs to another installation"})
        with self.client(unauthorized), patch.dict(stevin.os.environ, {"SCIENCE_AGENT_STEVIN_TOKEN": "wrong"}):
            wrong = await stevin.page_list()
        with self.client(unauthorized), patch.dict(stevin.os.environ, {"SCIENCE_AGENT_STEVIN_TOKEN": ""}):
            missing = await stevin.page_list()
        for result, said in [(wrong, "did not accept the token"), (missing, "needs a token")]:
            self.assertTrue(result.isError)
            message = text_of(result)
            self.assertIn(said, message)
            # The Node client reads "401" as UNAUTHORIZED, which is not retried.
            self.assertIn("(HTTP 401)", message)
            self.assertIn("SCIENCE_AGENT_STEVIN_TOKEN", message)
            self.assertIn("./stevinctl mcp token", message)
            self.assertNotIn("wrong", message)

    async def test_no_answer_another_service_and_a_protocol_error_are_each_said_plainly(self):
        def slow(request):
            raise httpx.ReadTimeout("slow", request=request)

        def broken(request):
            raise httpx.RemoteProtocolError("peer went away", request=request)
        cases = [
            (slow, "did not answer within 55 seconds"),
            (broken, "broke off its answer"),
            (lambda request: httpx.Response(403, text="foreign origin"), "refused this caller (HTTP 403)"),
            (lambda request: httpx.Response(200, text="<html>hello</html>"), "something that is not Stevin's MCP server"),
            (lambda request: httpx.Response(302, headers={"location": "http://other.test"}), "something that is not Stevin's MCP server"),
            (lambda request: httpx.Response(200, json={"jsonrpc": "2.0", "id": 1}), "without a result"),
            (lambda request: httpx.Response(400, json={"jsonrpc": "2.0", "id": 1, "error": {"code": -32022, "message": "Unsupported protocol version"}}),
             "Stevin refused the request: Unsupported protocol version"),
            (lambda request: httpx.Response(200, json=answer({"rows": []}) | {"result": {"content": [], "isError": False}}), "no structured content"),
            (lambda request: httpx.Response(200, json=answer({"status": 500}, error=True)), "refused the call without a reason"),
        ]
        for handler, said in cases:
            with self.client(handler):
                result = await stevin.page_read("b", "1")
            self.assertTrue(result.isError, said)
            self.assertIn(said, text_of(result))
            self.assertNotIn("Traceback", text_of(result))
        for handler in (slow, broken):
            with self.client(handler):
                message = text_of(await stevin.page_read("b", "1")).lower()
            for word in CLASSIFIED:
                self.assertNotIn(word, message, word)

    async def test_an_oversized_answer_is_refused_not_cut(self):
        with self.client(lambda request: httpx.Response(200, content=b"x" * 101)), patch.object(stevin, "MAX_RESPONSE_BYTES", 100):
            result = await stevin.page_read("b", "1")
        self.assertTrue(result.isError)
        self.assertTrue(text_of(result).startswith("RESPONSE_TOO_LARGE:"))

    async def test_the_catalog_lists_stevins_tools_with_their_arguments(self):
        tools = {tool.name: tool for tool in await stevin.SERVER.list_tools()}
        self.assertEqual(list(tools), list(STEVIN_TOOLS))
        for name, (arguments, required) in STEVIN_TOOLS.items():
            schema = tools[name].inputSchema
            self.assertEqual(sorted(schema.get("properties", {})), sorted(arguments), name)
            self.assertEqual(sorted(schema.get("required", [])), sorted(required), name)
            self.assertTrue(tools[name].description, name)

    async def test_input_out_of_stevins_bounds_is_refused_before_any_request(self):
        def handle(request):
            raise AssertionError("an invalid call must not reach Stevin")
        invalid = [
            ("page_read", {"board": "../etc", "page": "1"}),
            ("page_read", {"board": "b"}),
            ("row_write", {"board": "b", "page": "1", "kind": "theorem", "text": "x"}),
            ("row_write", {"board": "b", "page": "1", "kind": "claim", "text": "x" * 4001}),
            ("row_request", {"board": "b", "page": "1", "row": "c1", "verb": "sign"}),
            ("page_changes", {"board": "b", "page": "1", "wait_s": 11}),
            ("page_export", {"board": "b", "page": "1", "what": ["pdf"]}),
            ("page_export", {"job": "export-1-ab", "wait_s": 41}),
            ("mathlib_search", {"query": "add zero", "limit": 31}),
            ("lean_compile", {"source": "import Mathlib", "timeout_s": 301}),
            ("archive_recheck", {"export": "../archive"}),
        ]
        with self.client(handle):
            for name, arguments in invalid:
                with self.assertRaises(ToolError, msg=f"{name} {arguments}"):
                    await stevin.SERVER.call_tool(name, arguments)

    async def test_a_call_through_the_server_returns_stevins_structured_content(self):
        status = {"commit": "8e46127301ce", "hold": None, "money": {"dailyUsd": 10.0, "spentTodayUsd": 0.01}}
        with self.client(lambda request: httpx.Response(200, json=answer(status))):
            result = await stevin.SERVER.call_tool("stevin_status", {})
        self.assertFalse(result.isError)
        self.assertEqual(result.structuredContent, status)

    def _recording_servers(self):
        """An owned Stevin and an owned proxy, each recording what it was handed."""
        def serve(seen, reply):
            class Handler(BaseHTTPRequestHandler):
                def do_POST(self):
                    seen.append((self.path, self.headers.get("Authorization")))
                    self.rfile.read(int(self.headers.get("Content-Length") or 0))
                    body = json.dumps(reply).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)

                def log_message(self, *args):
                    pass
            server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)
            return f"http://127.0.0.1:{server.server_address[1]}"

        at_stevin, at_proxy = [], []
        status = {"commit": "8e46127301ce", "hold": None}
        endpoint = serve(at_stevin, answer(status)) + "/mcp"
        # A proxy answers a request for an absolute address itself; this one records what it was handed.
        proxy = serve(at_proxy, {"jsonrpc": "2.0", "id": 1, "error": {"message": "the proxy answered"}})
        return endpoint, proxy, at_stevin, at_proxy, status

    @staticmethod
    def _without_proxy_variables():
        return {key: value for key, value in stevin.os.environ.items()
                if key.lower() not in ("no_proxy", "http_proxy", "https_proxy", "all_proxy")}

    async def test_with_its_host_in_no_proxy_a_proxy_is_not_used_and_never_sees_the_token(self):
        # The environment the API gives this process: the proxy its policy resolved
        # to, and Stevin's host in NO_PROXY, which the server entry's direct
        # endpoints put there.
        endpoint, proxy, at_stevin, at_proxy, status = self._recording_servers()
        environment = self._without_proxy_variables()
        environment.update({"HTTP_PROXY": proxy, "http_proxy": proxy, "ALL_PROXY": proxy, "all_proxy": proxy,
                            "NO_PROXY": "corp.example.test,127.0.0.1", "no_proxy": "corp.example.test,127.0.0.1",
                            "SCIENCE_AGENT_STEVIN_TOKEN": "test"})
        with patch.object(stevin, "ENDPOINT", endpoint), patch.dict(stevin.os.environ, environment, clear=True):
            result = await stevin.stevin_status()
        self.assertEqual(at_proxy, [])
        self.assertEqual(at_stevin, [("/mcp", "Bearer test")])
        self.assertFalse(result.isError, text_of(result))
        self.assertEqual(result.structuredContent, status)

    async def test_the_route_is_the_environments_as_for_every_bundled_source(self):
        # Without its host in NO_PROXY the bridge does what the environment says,
        # like any source: the exemption is the API's to give, not the bridge's to take.
        endpoint, proxy, at_stevin, at_proxy, _ = self._recording_servers()
        environment = self._without_proxy_variables()
        environment.update({"HTTP_PROXY": proxy, "http_proxy": proxy, "ALL_PROXY": proxy, "all_proxy": proxy})
        with patch.object(stevin, "ENDPOINT", endpoint), patch.dict(stevin.os.environ, environment, clear=True):
            await stevin.stevin_status()
        self.assertEqual(at_stevin, [])
        self.assertEqual(len(at_proxy), 1)

    async def test_with_no_proxy_set_the_systems_own_proxy_settings_are_never_read(self):
        # On Windows and macOS Python reads the system's proxy settings when the
        # environment has no proxy variable at all. Under the "direct" policy the
        # API gives this process NO_PROXY and nothing else, which is a proxy
        # variable, so the system's settings are not read. The lookup below is
        # the one those systems have, with a recording proxy as the system's; it
        # replaces `getproxies` where httpx imported it, a name inside httpx.
        endpoint, proxy, at_stevin, at_proxy, status = self._recording_servers()
        asked = []

        def system_proxies():
            asked.append(True)
            return {"http": proxy, "https": proxy}

        def getproxies():
            return urllib.request.getproxies_environment() or system_proxies()

        environment = self._without_proxy_variables()
        with patch.object(stevin, "ENDPOINT", endpoint), patch("httpx._utils.getproxies", getproxies):
            with patch.dict(stevin.os.environ, {**environment, "NO_PROXY": "127.0.0.1", "no_proxy": "127.0.0.1"},
                            clear=True):
                result = await stevin.stevin_status()
            self.assertEqual((asked, at_proxy), ([], []))
            self.assertEqual(at_stevin, [("/mcp", None)])
            self.assertEqual(result.structuredContent, status)
            # The lookup is the one in use: with no proxy variable it is the system's that answers.
            with patch.dict(stevin.os.environ, environment, clear=True):
                await stevin.stevin_status()
            self.assertEqual((asked, len(at_proxy)), ([True], 1))

    def test_the_address_is_an_mcp_endpoint_without_credentials(self):
        for url in ["file:///tmp/mcp", "http://user:secret@127.0.0.1:8920/mcp", "http://127.0.0.1:8920/mcp?token=x", "http://127.0.0.1:8920/mcp#x"]:
            with patch.dict(stevin.os.environ, {"SCIENCE_AGENT_STEVIN_URL": url}), self.assertRaises(ValueError):
                importlib.reload(stevin)
        with patch.dict(stevin.os.environ, {"SCIENCE_AGENT_STEVIN_URL": "http://127.0.0.1:9920"}):
            importlib.reload(stevin)
            self.assertEqual(stevin.ENDPOINT, "http://127.0.0.1:9920/mcp")
        # An unset variable, and the empty string extensions_config.json resolves an unset one to, are the default.
        for value in [None, ""]:
            environment = {key: item for key, item in stevin.os.environ.items() if key != "SCIENCE_AGENT_STEVIN_URL"}
            if value is not None:
                environment["SCIENCE_AGENT_STEVIN_URL"] = value
            with patch.dict(stevin.os.environ, environment, clear=True):
                importlib.reload(stevin)
                self.assertEqual(stevin.ENDPOINT, "http://127.0.0.1:8620/mcp")


if __name__ == "__main__":
    unittest.main()
