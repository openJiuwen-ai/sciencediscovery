#!/usr/bin/env python3
"""Actual bundled Wiki stdio MCP -> real loopback HTTP retrieval journeys."""
import argparse
import asyncio
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sys
import threading
import traceback
from urllib.parse import unquote

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

ROOT = Path(__file__).resolve().parents[2]
STEPS = []


async def journey(case):
    requests = []; mode = {"large": case == "R2-BPY-006"}
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_): pass
        def respond(self, data):
            body = json.dumps(data, ensure_ascii=False).encode()
            self.send_response(200); self.send_header('content-type', 'application/json'); self.send_header('content-length', str(len(body))); self.end_headers(); self.wfile.write(body)
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            requests.append({"method": "POST", "path": self.path, "body": body, "auth": self.headers.get('Authorization')})
            if self.path.endswith('/query/structured'):
                if mode['large']:
                    self.send_response(200); self.send_header('content-type', 'application/json'); self.end_headers()
                    payload = b'{"sources":[]}' + b' ' * 2_000_001
                    try:
                        for offset in range(0, len(payload), 65536):
                            self.wfile.write(payload[offset:offset + 65536]); self.wfile.flush()
                    except (BrokenPipeError, ConnectionResetError): pass
                else: self.respond({"sources": [{"page_id": 'knowledge\\中 文.md', "source_refs": ['paper:original']}]})
            elif self.path.endswith('/wiki/pages/batch'):
                self.respond({"pages": [{"path": 'knowledge\\中 文.md', "content": 'actual knowledge', "sources": ['paper:original']}], "missing": ['absent\\not-found.md']})
            else: self.send_error(404)
        def do_GET(self):
            requests.append({"method": "GET", "path": unquote(self.path), "auth": self.headers.get('Authorization')})
            self.respond({"path": 'knowledge/中 文.md', "content": 'actual knowledge', "sources": ['paper:original']})
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    worker = threading.Thread(target=server.serve_forever, daemon=True); worker.start()
    env = {**os.environ, 'PYTHONPATH': str(ROOT / 'services/gateway/src'), 'SCIENCE_AGENT_LLM_WIKI_URL': f'http://127.0.0.1:{server.server_port}',
           'SCIENCE_AGENT_LLM_WIKI_TOKEN': 'owned-wiki', 'HTTP_PROXY': '', 'HTTPS_PROXY': '', 'ALL_PROXY': '', 'NO_PROXY': '127.0.0.1,localhost'}
    try:
        async with stdio_client(StdioServerParameters(command=sys.executable, args=['-m', 'sciencediscovery_gateway.llm_wiki_mcp'], env=env)) as (reader, writer):
            async with ClientSession(reader, writer) as session:
                await session.initialize()
                async def call(name, args, error=False):
                    response = await session.call_tool(name, args)
                    text = '\n'.join(x.text for x in response.content if x.type == 'text')
                    STEPS.append({'step': len(STEPS) + 1, 'tool': name, 'input': args, 'isError': bool(response.isError), 'result': text[:4000]})
                    assert bool(response.isError) == error, STEPS[-1]
                    return text if error else json.loads(text)
                result = await call('search', {'query': 'knowledge retrieval', 'limit': 3}, error=mode['large'])
                if mode['large']:
                    assert 'RESPONSE_TOO_LARGE' in result
                    mode['large'] = False
                    page = await call('get_page', {'path': 'knowledge\\中 文.md'})
                    assert page['content'] == 'actual knowledge'
                else:
                    path = result['sources'][0]['page_id']; assert result['sources'][0]['source_refs'] == ['paper:original']
                    page = await call('get_page', {'path': path}); assert page['sources'] == ['paper:original']
                    batch = await call('get_pages', {'paths': [path, 'absent\\not-found.md', 'budget\\omitted.md'], 'max_tokens': 100})
                    assert batch['omitted_paths'] == ['budget/omitted.md'] and batch['truncated_by_budget'] is True
                    assert batch['missing'] == ['absent\\not-found.md'] and batch['pages'][0]['content'] == 'actual knowledge'
                    assert requests[-1]['body'] == {'paths': ['knowledge/中 文.md', 'absent/not-found.md', 'budget/omitted.md'], 'max_tokens': 100, 'token_budget_enabled': True}
                    assert requests[1]['path'] == '/api/v1/wiki/knowledge/中 文.md'
                assert all(x['auth'] == 'Bearer owned-wiki' for x in requests)
    finally:
        server.shutdown(); server.server_close(); worker.join(timeout=5)


def main():
    parser = argparse.ArgumentParser(description=__doc__); parser.add_argument('--case', choices=['R2-BPY-005', 'R2-BPY-006'], required=True)
    args = parser.parse_args(); status = 'FAIL'; error = None
    try: asyncio.run(journey(args.case)); status = 'PASS'
    except Exception: error = traceback.format_exc()
    print(json.dumps({'id': args.case, 'status': status, 'steps': STEPS, 'error': error}, ensure_ascii=False))
    return 0 if status == 'PASS' else 1


if __name__ == '__main__': raise SystemExit(main())
