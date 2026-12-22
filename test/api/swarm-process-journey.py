# Copyright (C) 2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0
"""Owned actual pinned Swarm + production adapter processes; loopback models.

SCIENCE_ST_SWARM_PYTHON selects an installed workswarm0.2.6 runtime. Every run
gets a fresh SDK home and real gateway, management, model, MCP and HTTP wires.
"""
import argparse
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, ExitStack
from datetime import datetime, timedelta
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import random
import re
import signal
import socket
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from uuid import uuid4
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, urlsplit
from zipfile import ZipFile
import httpx
import websockets
import yaml

try:
    import fcntl
except ImportError:
    fcntl = None

REPO = Path(__file__).resolve().parents[2]


@contextmanager
def swarm_port_lock():
    """Serialize Swarm port selection and startup binding across concurrent workers."""
    if fcntl is None:
        yield
        return
    lock_path = Path(tempfile.gettempdir()) / 'sd-swarm-journey-bind.lock'
    with open(lock_path, 'a+', encoding='utf-8') as lock_file:
        fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)


def allocate_non_ephemeral_ports(services):
    """Pick free ports outside Linux's default ephemeral range (32768-60999)."""
    start = random.randrange(18000, 29000)
    candidates = list(range(start, 30000)) + list(range(18000, start))
    ports = {}
    with ExitStack() as reservations:
        idx = 0
        for service in services:
            while idx < len(candidates):
                port = candidates[idx]
                idx += 1
                sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                try:
                    sock.bind(('127.0.0.1', port))
                except OSError:
                    sock.close()
                    continue
                reservations.enter_context(sock)
                ports[service] = port
                break
            else:
                raise RuntimeError(f'No free non-ephemeral port available for {service}')
    return ports


def wait(check, seconds=90):
    deadline = time.monotonic()+seconds
    while time.monotonic()<deadline:
        value=check()
        if value:return value
        time.sleep(.05)
    raise AssertionError('Actual Swarm outcome timed out')


def port():
    with socket.socket() as reservation:
        reservation.bind(('127.0.0.1',0))
        return reservation.getsockname()[1]


class Swarm:
    def __init__(self, root, warmup_fault=False, *, prepare=None):
        self.root,self.logs,self.children,self.model_calls,self.bridge_calls=root,[],[],[],[]
        self.model_replies = {}
        self.model_errors = []
        self.held_prompts = {}
        self.marketplace = None
        self.swarm_python=os.environ.get('SCIENCE_ST_SWARM_PYTHON')
        if not self.swarm_python or not Path(self.swarm_python).is_file():
            raise RuntimeError('BLOCKED: SCIENCE_ST_SWARM_PYTHON must identify the actual pinned workswarm0.2.6 runtime')
        self.home=root/'sdk-home';self.home.mkdir()
        self.env={**os.environ,'HOME':str(self.home),'JIUWENSWARM_HOME':str(self.home),
                  'JIUWENSWARM_DATA_DIR':str(self.home/'.jiuwenswarm'),'NO_PROXY':'127.0.0.1,localhost',
                  'PYTHONPATH':str(REPO/'services/adapter/src/sciencediscovery_adapter'),
                  'SCIENCE_AGENT_JIUWENSWARM_BOOTSTRAP':'1'}
        self.wire=[];self.proxy_peers=set();self.inject_on_control=False;self.bridge_waiters={};self.model_final_entered=threading.Event();self.model_final_release=threading.Event();self.deny_gateway_until=0
        self.warmup_restore=None
        self.management_unavailable = False
        if warmup_fault:
            package=Path(subprocess.check_output([self.swarm_python,'-c','import jiuwenswarm,pathlib;print(pathlib.Path(jiuwenswarm.__file__).parent)'],text=True).strip())
            shadow=root/'fault-sdk';shutil.copytree(package,shadow/'jiuwenswarm',ignore=shutil.ignore_patterns('__pycache__'))
            module=shadow/'jiuwenswarm/llm_provider_compat_patch.py';self.warmup_restore=(module,module.read_bytes());text=module.read_text();signature='def apply_provider_compat_patches() -> None:\n';assert signature in text;text=text.replace(signature,signature+"    if not globals().get('_owned_fault_raised'):\n        globals()['_owned_fault_raised']=True\n        raise RuntimeError('Owned warmup fault for recovery control')\n",1);module.write_text(text)
            self.env['PYTHONPATH']=str(shadow)+os.pathsep+self.env['PYTHONPATH']
        self.sdk('jiuwenswarm.init_workspace',['--name','owned-st'])
        workspace = self.home / '.jiuwenswarm-instances/owned-st'
        config=workspace/'config/config.yaml'
        text=config.read_text()
        text=re.sub(r'^progressive_tool_enabled:.*$', 'progressive_tool_enabled: false',text,flags=re.M)
        if 'progressive_tool_enabled:' not in text:text='progressive_tool_enabled: false\n'+text
        config.write_text(text)
        if prepare:
            prepare(workspace, self.env)
        # Each suite owns a different SDK home, but the SDK's automatic port
        # configuration starts with the same port group in every home.
        # Hold a cross-process lock across port selection and startup binding,
        # and avoid Linux's ephemeral range so concurrent processes/clients
        # cannot claim the chosen ports before uvicorn binds them.
        with swarm_port_lock():
            ports = allocate_non_ephemeral_ports(('agent_server', 'gateway', 'web', 'frontend'))
            instances = self.home / '.jiuwenswarm/instances.yaml'
            instances.write_text(json.dumps({'instances': {'owned-st': {'workspace': str(workspace), 'ports': ports}}}),
                                 encoding='utf-8')
            self.swarm_launcher = self.launch([self.swarm_python,'-c',"import sys;sys.argv=['jiuwenswarm-start','--name','owned-st','app'];from jiuwenswarm.start_services import main;main()"],self.env,'swarm')
            def endpoints():
                output=self.sdk('jiuwenswarm.start_services',['--status','owned-st'],check=False)
                gateway=re.search(r'^\s*gateway:\s*(\d+)',output,re.M);web=re.search(r'^\s*web:\s*(\d+)',output,re.M)
                return (int(gateway[1]),int(web[1])) if re.search(r'^Status:\s*running',output,re.M) and gateway and web else None
            try:self.gateway_port,self.web_port=wait(endpoints,120)
            except AssertionError:raise AssertionError(''.join(self.logs[-60:]))
            def accepting():
                try:
                    for endpoint in [self.gateway_port,self.web_port]:
                        with socket.create_connection(('127.0.0.1',endpoint),timeout=.3):pass
                    return True
                except OSError:return False
            wait(accepting,90)
        async def first_ack():
            async with websockets.connect(f'ws://127.0.0.1:{self.gateway_port}/tui',proxy=None) as connection:
                frame=json.loads(await asyncio.wait_for(connection.recv(),15))
                assert frame['event']=='connection.ack',frame
        asyncio.run(first_ack())
        self.ack_at=time.monotonic()
        self.start_gateway_proxy()
        self.start_provider()
        self.trace_file=root/'adapter-trace.jsonl'
        adapter_port=port();self.origin=f'http://127.0.0.1:{adapter_port}'
        self.control_port = port()
        while self.control_port == adapter_port:
            self.control_port = port()
        self.control_token = 'owned-control-api-token'
        adapter_env={**os.environ,'SCIENCE_AGENT_BOUNDARY_TRACE':'1','SCIENCE_AGENT_BOUNDARY_TRACE_FILE':str(self.trace_file),'PYTHONPATH':str(REPO/'services/adapter/src'), 'SCIENCE_AGENT_HOST':'127.0.0.1','SCIENCE_AGENT_PORT':str(adapter_port),
                     'SCIENCE_AGENT_ADAPTER_PUBLIC_URL':self.origin,'SCIENCE_AGENT_ADAPTER_TOKEN':'owned-adapter-token','SCIENCE_AGENT_EXECUTOR':'jiuwenswarm',
                     'SCIENCE_AGENT_LEGACY_URL':f'http://127.0.0.1:{self.control_port}', 'SCIENCE_AGENT_AUTH_TOKEN':self.control_token,
                     'SCIENCE_AGENT_JIUWENSWARM_OVERRIDES':'1','JIUWENSWARM_GATEWAY_URL':f'ws://127.0.0.1:{self.proxy_port}/tui',
                     'JIUWENSWARM_MGMT_URL':f'ws://127.0.0.1:{self.mgmt_proxy_port}/ws','JIUWENSWARM_SRC':str(Path(self.swarm_python).parents[2]),'NO_PROXY':'127.0.0.1,localhost'}
        self.adapter_env = adapter_env
        self.start_adapter()

    def start_provider(self):
        owner=self

        class Provider(BaseHTTPRequestHandler):
            def log_message(self,*_args):pass
            def do_GET(self):
                if owner.marketplace:
                    reply = owner.marketplace.read(urlsplit(self.path))
                    if reply:
                        media, contents = reply
                        self.send_response(200)
                        self.send_header('content-type', media)
                        self.send_header('content-length', str(len(contents)))
                        self.end_headers()
                        self.wfile.write(contents)
                        return
                self.send_error(404)

            def do_POST(self):
                try:
                    body=json.loads(self.rfile.read(int(self.headers['content-length'])))
                    if self.path.startswith('/bridge/'):
                        label=self.path.split('/')[2]
                        owner.bridge_calls.append({'label':label,'body':body,'auth':self.headers.get('authorization')})
                        if label in owner.bridge_waiters:owner.bridge_waiters[label].wait(8)
                        if label=='lost':
                            self.connection.shutdown(socket.SHUT_RDWR);self.connection.close();return
                        if label=='unavailable':
                            self.send_response(503);self.end_headers();self.wfile.write(b'Owned executed HTTP 503');return
                        result={'text':'owned-artifact-'+label,'isError':False}
                        payload=json.dumps(result).encode();self.send_response(200);self.send_header('content-type','application/json');self.send_header('content-length',str(len(payload)));self.end_headers();self.wfile.write(payload);return
                    label=self.path.split('/')[2]
                    assert self.headers['authorization']=='Bearer owned-key-'+label
                    assert body['model']=='same-scientific-model'
                    names=[tool['function']['name'] for tool in body.get('tools',[])]
                    if not label.startswith('control-'):
                        assert all(not name.startswith('mcp_') for name in names),names
                    task_turn = any(message.get('role') == 'user' and f'Read the exact owned artifact for {label}' in str(message.get('content'))
                                    for message in body.get('messages', []))
                    owner.model_calls.append({'label': label, 'body': body,
                                              'purpose': self.headers.get('x-sciencediscovery-model-purpose'), 'task_turn': task_turn})
                    results=[message for message in body['messages'] if message['role']=='tool']
                    tool=next((name for name in names if name in ('read_artifact','lookup_record')),None)
                    scripted = owner.model_replies.get(label)
                    if scripted and task_turn and self.headers.get('x-sciencediscovery-model-purpose') != 'housekeeping':
                        delta, finish = scripted.pop(0)
                        pending_turn = owner.held_prompts.get(label)
                        if pending_turn:
                            entered, release = pending_turn
                            entered.set()
                            assert release.wait(30), 'Owned model turn was not released'
                    elif label.startswith('skill-') and not results and label!='skill-disabled':
                        assert 'skill_tool' in names,names
                        delta={'role':'assistant','tool_calls':[{'index':0,'id':'owned-call-'+label,'type':'function','function':{'name':'skill_tool','arguments':json.dumps({'skill_name':owner.skill_target})}}]};finish='tool_calls'
                    elif label=='skill-disabled':
                        assert owner.skill_target not in json.dumps(body['messages']),body['messages']
                        delta={'role':'assistant','content':'Completed owned task '+label};finish='stop'
                    elif not results and tool:
                        delta={'role':'assistant','tool_calls':[{'index':0,'id':'owned-call-'+label,'type':'function','function':{'name':tool,'arguments':json.dumps({'name':'notes-'+label+'.md','version':2})}}]};finish='tool_calls'
                    else:
                        if label=='completed-gap' and results:owner.model_final_entered.set();owner.model_final_release.wait(10)
                        assert label.startswith('skill-') or label in ('lost','unavailable','tool-timeout','approval-denied') or not results or ('owned-artifact-'+label) in json.dumps(results),results
                        if label.startswith('skill-'):
                            assert owner.skill_expected in json.dumps(results),results
                        delta={'role':'assistant','content':'Completed owned task '+label};finish='stop'
                    self.send_response(200);self.send_header('content-type','text/event-stream');self.end_headers()
                    for chunk in [{'choices':[{'index':0,'delta':delta,'finish_reason':None}]},{'choices':[{'index':0,'delta':{},'finish_reason':finish}],'usage':{'prompt_tokens':10,'completion_tokens':10,'total_tokens':20}}]:
                        self.wfile.write(('data: '+json.dumps(chunk)+'\n\n').encode())
                    self.wfile.write(b'data: [DONE]\n\n')
                except (BrokenPipeError, ConnectionResetError):
                    # A cancelled SDK request can close its provider response before release.
                    return
                except BaseException:
                    owner.model_errors.append(traceback.format_exc())
                    owner.logs.append(owner.model_errors[-1])
                    try:self.send_error(500,'Owned model fixture failed')
                    except OSError:pass
        self.provider=ThreadingHTTPServer(('127.0.0.1',0),Provider);self.provider.daemon_threads=True
        threading.Thread(target=self.provider.serve_forever,daemon=True).start()

    def start_adapter(self):
        self.adapter = self.launch([sys.executable, '-m', 'sciencediscovery_adapter.server'], self.adapter_env, 'adapter')
        self.client = httpx.Client(base_url=self.origin, headers={'authorization': 'Bearer owned-adapter-token'}, timeout=180, trust_env=False)

        def ready():
            try:return self.client.get('/agent/info').status_code==200
            except httpx.ConnectError:return False
        wait(ready,45)

    def restart_adapter(self):
        self.client.close()
        self.adapter.terminate()
        self.adapter.wait(15)
        self.start_adapter()

    def start_control(self):
        data = self.root / 'control-data'
        extensions = self.root / 'control-extensions.json'
        extensions.write_text('{"mcpServers":{}}', encoding='utf-8')
        env = {key: value for key, value in os.environ.items()
               if key.lower() not in {'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'}}
        env.update(SCIENCE_AGENT_HOST='127.0.0.1', SCIENCE_AGENT_PORT=str(self.control_port),
                   SCIENCE_AGENT_AUTH_TOKEN=self.control_token, SCIENCE_AGENT_EXECUTOR='jiuwenswarm',
                   SCIENCE_AGENT_DATA_DIR=str(data), SCIENCE_DISCOVERY_DATA_DIR=str(data), SCIENCE_AGENT_SAMPLE_SESSION='0',
                   SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH=str(extensions), SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE='0',
                   SCIENCE_AGENT_MEMORY_GRAPH_URL='http://127.0.0.1:1', SCIENCE_AGENT_RUNNER_URL='http://127.0.0.1:1',
                   NO_PROXY='127.0.0.1,localhost')
        env.update(self.control_executor_environment())
        if self.marketplace:
            env['SCIENCE_AGENT_SKILL_HUB_URL'] = f'http://127.0.0.1:{self.provider.server_port}'
        node = os.environ.get('SCIENCE_ST_CONTROL_NODE', 'node')
        entry = REPO / 'services/api/dist/server.js'
        argv = [node, str(entry)] if entry.is_file() else [node, '--import', 'tsx', str(REPO / 'services/api/src/server.ts')]
        self.control_process = self.launch(argv, env, 'control', cwd=REPO)
        self.control = httpx.Client(base_url=self.control_origin(), headers={'authorization': f'Bearer {self.control_token}'},
                                    timeout=35, trust_env=False)

        def ready():
            assert self.control_process.poll() is None, ''.join(self.logs[-40:])
            try:
                response = self.control.get('/api/health', timeout=3)
                if response.status_code != 200:
                    return False
                health = response.json()
                self.control_backend = health.get('agentExecutor')
                if self.control_backend == 'hyperbot' and not health.get('hyperbotConfigured'):
                    return False
                return health.get('service') is not None
            except httpx.TransportError:
                return False
        wait(ready, 30)

    def control_origin(self):
        return self.origin

    def control_executor_environment(self):
        return {'SCIENCE_AGENT_ADAPTER_URL': self.origin, 'SCIENCE_AGENT_ADAPTER_TOKEN': 'owned-adapter-token'}

    def restart_control(self):
        self.control.close()
        self.control_process.terminate()
        self.control_process.wait(timeout=19)
        self.start_control()

    def start_gateway_proxy(self):
        ready=threading.Event()
        self.proxy_loop=asyncio.new_event_loop()
        async def handler(client,upstream_port,channel):
            if channel=='gateway' and time.monotonic()<self.deny_gateway_until:
                await client.close();return
            if channel == 'management' and self.management_unavailable:
                await client.close();return
            if channel=='gateway':self.proxy_peers.add(client)
            try:
                async with websockets.connect(f'ws://127.0.0.1:{upstream_port}/'+('tui' if channel=='gateway' else 'ws'),proxy=None,max_size=None) as upstream:
                    async def forward(source,destination,direction):
                        async for raw in source:
                            frame=json.loads(raw);self.wire.append({'direction':direction,'channel':channel,'frame':frame})
                            await destination.send(raw)
                            if channel=='gateway' and direction=='adapter' and (frame.get('params') or {}).get('answers') and self.inject_on_control:
                                self.inject_on_control=False
                                # Deliver delayed completion frames for the control stream,
                                # while real SDK execution and its output lease stay active.
                                for event,payload in [('runtime.accepted',{'accepted':True}),('chat.final',{'content':'stale-owned-final'}),('chat.processing_status',{'is_complete':True,'is_processing':False})]:
                                    injected={'type':'event','event':event,'stream_request_id':frame['id'],'payload':payload}
                                    self.wire.append({'direction':'injected','frame':injected});await client.send(json.dumps(injected))
                    tasks=[asyncio.create_task(forward(client,upstream,'adapter')),asyncio.create_task(forward(upstream,client,'swarm'))]
                    done,pending=await asyncio.wait(tasks,return_when=asyncio.FIRST_COMPLETED)
                    for task in pending:task.cancel()
                    await asyncio.gather(*tasks,return_exceptions=True)
            except websockets.ConnectionClosed:pass
            finally:self.proxy_peers.discard(client)
        async def serve():
            self.proxy_stop=asyncio.Event()
            async with websockets.serve(lambda client:handler(client,self.gateway_port,'gateway'),'127.0.0.1',0,max_size=None) as server, websockets.serve(lambda client:handler(client,self.web_port,'management'),'127.0.0.1',0,max_size=None) as management:
                self.proxy_port=server.sockets[0].getsockname()[1];self.mgmt_proxy_port=management.sockets[0].getsockname()[1];ready.set();await self.proxy_stop.wait()
        self.proxy_thread=threading.Thread(target=lambda:self.proxy_loop.run_until_complete(serve()),daemon=True)
        self.proxy_thread.start();assert ready.wait(10)

    def drop_gateway(self):
        async def drop():
            for peer in list(self.proxy_peers):peer.transport.abort()
        asyncio.run_coroutine_threadsafe(drop(),self.proxy_loop).result(5)

    def rpc(self,method,params=None,*,ok=True,tui=False):
        request_id = f'owned-management-{uuid4().hex}'
        endpoint = f'ws://127.0.0.1:{self.gateway_port}/tui' if tui else f'ws://127.0.0.1:{self.web_port}/ws'

        async def ask():
            async with websockets.connect(endpoint,proxy=None,max_size=None) as connection:
                assert json.loads(await connection.recv())['event']=='connection.ack'
                await connection.send(json.dumps({'type':'req','id':request_id,'method':method,'is_stream':False,'params':params if params is not None else {}}))
                while True:
                    frame=json.loads(await asyncio.wait_for(connection.recv(),30))
                    if frame.get('id')==request_id and frame.get('type')=='res':
                        assert bool(frame.get('ok')) is ok,frame
                        return (frame.get('payload') or {}) if ok else frame
        return asyncio.run(ask())

    def sdk(self,module,args,check=True):
        result=subprocess.run([self.swarm_python,'-c',f'import sys;sys.argv=["owned-entry",*sys.argv[1:]];from {module} import main;main()',*args],env=self.env,cwd=self.root,capture_output=True,text=True,timeout=30)
        if check:assert result.returncode==0,result.stdout+result.stderr
        return result.stdout

    def launch(self,argv,env,label,*,cwd=None):
        child=subprocess.Popen(argv,env=env,cwd=cwd or self.root,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,start_new_session=True)
        self.children.append(child)
        def logs():
            for line in child.stdout:self.logs.append(label+': '+line)
        threading.Thread(target=logs,daemon=True).start()
        return child

    def task(self,label,approval='allow',tool='read_artifact',bridge_url=None,native_tools=None,tool_timeout=10,disconnect_at_approval=None,request_overrides=None):
        workspace=self.root/('workspace-'+label);workspace.mkdir(exist_ok=True)
        base=f'http://127.0.0.1:{self.provider.server_port}'
        spec={'sessionId':'owned-session-'+label,'runId':'owned-run-'+label,'prompt':'Read the exact owned artifact for '+label,'cwd':str(workspace),
              'tools':[{'name':tool,'description':'Read one owned artifact','inputSchema':{'type':'object','properties':{'name':{'type':'string'},'version':{'type':'integer'}},'required':['name','version']},'approval':approval}],
              'bridge':{'url':bridge_url or base+'/bridge/'+label,'token':'owned-bridge-'+label},'model':{'model':'same-scientific-model','baseUrl':base+'/model/'+label+'/v1','apiKey':'owned-key-'+label},
              'systemPrompt':'Use the provided read tool exactly once, then report its actual result.','toolTimeoutSeconds':tool_timeout,'nativeTools':native_tools or []}
        spec.update(request_overrides or {})
        state={'frames':[],'error':None,'spec':spec,'keepalives':0}
        def run():
            try:
                with self.client.stream('POST','/agent/runs',json=spec) as response:
                    assert response.status_code==200,response.read()
                    for line in response.iter_lines():
                        if not line.strip():
                            state['keepalives'] += 1
                            continue
                        frame = json.loads(line)
                        state['frames'].append(frame)
                        if disconnect_at_approval is not None and frame.get('event', {}).get('type') == 'permission.required':
                            assert disconnect_at_approval.wait(30), 'test did not release the owned HTTP stream'
                            return
            except BaseException:state['error']=traceback.format_exc()
        state['thread']=threading.Thread(target=run,daemon=True);state['thread'].start();return state

    def finish(self,state):
        state['thread'].join(150)
        assert not state['thread'].is_alive(),repr(state)+'\n'+''.join(self.logs[-30:])
        assert not state['error'],state['error']
        done=[frame['done'] for frame in state['frames'] if 'done'in frame]
        assert len(done)==1,repr(state)+'\n'+''.join(self.logs[-30:])
        assert done[0].get('status')=='completed',repr(state['frames'])+'\n'+''.join(self.logs[-40:])
        assert 'Completed owned task' in done[0]['finalText'],done
        return done[0]

    def close(self):
        if hasattr(self, 'control_reservation'):
            self.control_reservation.close()
        for _, release in getattr(self, 'held_prompts', {}).values():
            release.set()
        if getattr(self, 'swarm_python', None):
            try:self.sdk('jiuwenswarm.start_services',['--stop','owned-st'],check=False)
            except BaseException:pass
        for child in reversed(self.children):
            if child.poll() is None:
                child.terminate()
                try:child.wait(8)
                except subprocess.TimeoutExpired:child.kill();child.wait(5)
        if hasattr(self,'proxy_loop') and hasattr(self,'proxy_stop'):
            self.proxy_loop.call_soon_threadsafe(self.proxy_stop.set);self.proxy_thread.join(8)
        if hasattr(self,'provider'):self.provider.shutdown();self.provider.server_close()
        if hasattr(self,'client'):self.client.close()
        if hasattr(self,'control'):self.control.close()


class HyperbotControl(Swarm):
    def __init__(self, root):
        self.root = root
        self.logs, self.children, self.model_calls = [], [], []
        self.model_replies, self.held_prompts, self.model_errors = {}, {}, []
        self.marketplace = None
        self.control_reservation = socket.socket()
        self.control_reservation.bind(('127.0.0.1', 0))
        self.control_port = self.control_reservation.getsockname()[1]
        self.control_token = 'owned-control-api-token'
        self.start_provider()
        env_file = root / 'hyperbot-environment.json'
        node = os.environ.get('SCIENCE_ST_CONTROL_NODE', 'node')
        sidecar = self.launch(
            [node, str(REPO / 'test/api/hyperbot-control-process.mjs'), str(root), str(self.control_port)],
            os.environ, 'hyperbot', cwd=REPO,
        )

        def ready():
            assert sidecar.poll() is None, ''.join(self.logs[-40:])
            return json.loads(env_file.read_text()) if env_file.is_file() else None

        self.hyperbot_env = wait(ready, 60)

    def control_origin(self):
        return f'http://127.0.0.1:{self.control_port}'

    def start_control(self):
        self.control_reservation.close()
        super().start_control()

    def control_executor_environment(self):
        return self.hyperbot_env


def parallel(system,steps):
    first=system.task('A');second=system.task('B',tool='lookup_record')
    a,b=system.finish(first),system.finish(second)
    assert {item['label'] for item in system.model_calls}=={'A','B'}
    assert sorted(item['label'] for item in system.bridge_calls)==['A','B'],system.bridge_calls
    for call in system.bridge_calls:
        label=call['label'];assert call['auth']=='Bearer owned-bridge-'+label
        assert call['body']['arguments']=={'name':'notes-'+label+'.md','version':2},call
    for call in system.model_calls:
        label=call['label'];names=[t['function']['name'] for t in call['body'].get('tools',[])]
        if not names:continue
        assert ('lookup_record' if label=='B' else 'read_artifact') in names,names
        assert ('read_artifact' if label=='B' else 'lookup_record') not in names,names
    assert {call['label'] for call in system.model_calls if call['body'].get('tools')}=={'A','B'}
    steps.append({'step':1,'expected':'Actual concurrent Swarm runs keep private model credentials and tool routes separate','actual':{'A':a,'B':b,'bridgeCalls':system.bridge_calls}})


def binding(system,steps):
    parent=system.task('parent',approval='ask')
    def question():
        return next((frame['event']['request'] for frame in parent['frames'] if frame.get('event',{}).get('type')=='permission.required'),None)
    asked=wait(question,120)
    assert not system.bridge_calls and parent['thread'].is_alive()
    sibling=system.task('sibling',tool='lookup_record');system.finish(sibling)
    assert parent['thread'].is_alive()
    original=next(item['frame'] for item in system.wire if item.get('channel')=='gateway' and item['direction']=='adapter' and item['frame'].get('method')=='chat.send' and (item['frame'].get('params') or {}).get('query')==parent['spec']['prompt'])
    generation=original['params']['mcp'][0]
    bound_at=next(index for index,item in enumerate(system.wire) if item['frame'] is original)
    held_until=len(system.wire)
    assert not any(item.get('channel')=='management' and item['frame'].get('method') in ('mcp.disconnect','mcp.delete_custom') and (item['frame'].get('params') or {}).get('name')==generation for item in system.wire[bound_at+1:held_until])
    response=system.client.post('/agent/approvals/'+asked['id'],json={'decision':'allow_once'})
    assert response.status_code==200,response.text
    terminal=system.finish(parent)
    assert sorted(call['label'] for call in system.bridge_calls)==['parent','sibling'],system.bridge_calls
    parent_call=next(call for call in system.bridge_calls if call['label']=='parent')
    assert parent_call['auth']=='Bearer owned-bridge-parent'
    assert parent_call['body']['arguments']['name']=='notes-parent.md'
    original=next(item['frame'] for item in system.wire if item.get('channel')=='gateway' and item['direction']=='adapter' and item['frame'].get('method')=='chat.send' and (item['frame'].get('params') or {}).get('query')==parent['spec']['prompt'])
    answer=next(item['frame'] for item in system.wire if item.get('channel')=='gateway' and item['direction']=='adapter' and (item['frame'].get('params') or {}).get('answers'))
    for key in ['run_model','mcp','cwd','project_dir','trusted_dirs']:
        assert answer['params'][key]==original['params'][key],(key,answer,original)
    assert answer['params']['query']==''
    methods={item['frame'].get('method') for item in system.wire[held_until:] if item.get('channel')=='management' and (item['frame'].get('params') or {}).get('name')==generation}
    assert {'mcp.disconnect','mcp.delete_custom'}<=methods,methods
    assert any(item['frame'].get('method')=='permissions.tools.delete' and any(tool.startswith('mcp_'+generation+'_') for tool in (item['frame'].get('params') or {}).get('tools',[])) for item in system.wire[held_until:])
    steps.append({'step':1,'expected':'A paused real Swarm run resumes its private model and generation after a sibling schema update','actual':{'question':asked['id'],'parent':terminal,'bridgeCalls':system.bridge_calls}})


def bridge_retries(system,steps):
    bridge=ThreadingHTTPServer(('127.0.0.1',0),system.provider.RequestHandlerClass,bind_and_activate=False)
    bridge.server_bind()
    bridge_url=f'http://127.0.0.1:{bridge.server_port}/bridge/recovered'
    recovered=system.task('recovered',bridge_url=bridge_url)
    def retry_seen():
        if not system.trace_file.exists():return False
        return '"event": "tool.bridge.retry"' in system.trace_file.read_text()
    started=False
    try:
        wait(retry_seen,120)
        bridge.server_activate();threading.Thread(target=bridge.serve_forever,daemon=True).start();started=True
        system.finish(recovered)
    finally:
        if started:bridge.shutdown()
        bridge.server_close()
    traces=[json.loads(line) for line in system.trace_file.read_text().splitlines()]
    retries=[record for record in traces if record['event']=='tool.bridge.retry' and record.get('run_id')=='owned-run-recovered']
    assert retries and all(record['error_type']=='ConnectError' for record in retries),retries
    assert len([item for item in system.bridge_calls if item['label']=='recovered'])==1
    steps.append({'step':1,'expected':'Actual pre-dispatch TCP refusal retries only the read and records one success','actual':{'retries':retries,'successfulDispatches':1}})
    for label in ['lost','unavailable']:
        state=system.task(label);system.finish(state)
        assert len([item for item in system.bridge_calls if item['label']==label])==1,system.bridge_calls
        traces=[json.loads(line) for line in system.trace_file.read_text().splitlines()]
        assert not any(record['event']=='tool.bridge.retry' and record.get('run_id')=='owned-run-'+label for record in traces)
        steps.append({'step':len(steps)+1,'expected':'Executed-and-lost response or HTTP503 never repeats the tool side effect','actual':{'branch':label,'dispatches':1}})
    system.finish(system.task('next-queued'))
    steps.append({'step':4,'expected':'A subsequent actual Swarm task is healthy','actual':{'completed':True}})


def waiting_question(state):
    return next((frame['event']['request'] for frame in state['frames'] if frame.get('event',{}).get('type')=='permission.required'),None)


def tool_timeout_isolation(system, steps):
    held = threading.Event()
    system.bridge_waiters['tool-timeout'] = held
    expired = system.task('tool-timeout', tool_timeout=3)
    try:
        wait(lambda: any(call['label'] == 'tool-timeout' for call in system.bridge_calls))
        healthy = system.task('tool-timeout-peer')
        completed = system.finish(expired)
        peer = system.finish(healthy)
        timed_out = [message for call in system.model_calls if call['label'] == 'tool-timeout'
                     for message in call['body']['messages'] if message['role'] == 'tool']
        assert any('timed out after 3s' in str(message).lower() for message in timed_out), timed_out
        assert not any('owned-artifact-tool-timeout' in str(message) for message in timed_out)
        assert [call['label'] for call in system.bridge_calls].count('tool-timeout') == 1
        assert [call['label'] for call in system.bridge_calls].count('tool-timeout-peer') == 1
        steps.append({'step': 1, 'expected': 'Only the overdue tool reports its deadline while the peer gets its own bytes',
                      'actual': {'timedRun': completed, 'peerRun': peer}})
    finally:
        held.set()


def approval_deny(system, steps):
    declined = system.task('approval-denied', approval='ask')
    question = wait(lambda: waiting_question(declined))
    response = system.client.post('/agent/approvals/' + question['id'], json={'decision': 'deny'})
    assert response.status_code == 200, response.text
    assert response.json() == {'answered': question['id'], 'decision': 'deny'}
    terminal = system.finish(declined)
    settled = [frame['event']['trace'] for frame in declined['frames']
               if frame.get('event', {}).get('type') == 'tool.completed']
    assert len(settled) == 1 and settled[0]['id'] == question['toolCallId'] and settled[0]['status'] == 'failed'
    assert 'Denied by the user' in settled[0]['output'], settled
    assert not any(call['label'] == 'approval-denied' for call in system.bridge_calls)
    sibling = system.task('approval-after-denial', approval='ask')
    pending = wait(lambda: waiting_question(sibling))
    assert pending['id'] != question['id']
    response = system.client.post('/agent/approvals/' + pending['id'], json={'decision': 'allow_once'})
    assert response.status_code == 200, response.text
    system.finish(sibling)
    assert [call['label'] for call in system.bridge_calls] == ['approval-after-denial']
    steps.append({'step': 1, 'expected': 'Denied approval resolves visibly without dispatch or impact on a later approval',
                  'actual': {'status': terminal['status'], 'dispatches': len(system.bridge_calls)}})


def unauthorized_approval(system, steps):
    state = system.task('unauthorized-answer', approval='ask')
    question = wait(lambda: waiting_question(state))
    path = '/agent/approvals/' + question['id']
    rejected = system.client.post(path, json={'decision': 'allow_once'}, headers={'authorization': 'Bearer other-owned-token'})
    assert rejected.status_code == 401 and rejected.json() == {'detail': 'unauthorized'}, rejected.text
    assert state['thread'].is_alive() and system.bridge_calls == []
    accepted = system.client.post(path, json={'decision': 'allow_once'})
    assert accepted.status_code == 200, accepted.text
    system.finish(state)
    assert [call['label'] for call in system.bridge_calls] == ['unauthorized-answer']
    steps.append({'expected': 'A rejected credential cannot consume a real unanswered approval',
                  'actual': {'rejected': rejected.status_code, 'accepted': accepted.status_code, 'ownedDispatches': 1}})


def invalid_approval_answer(system, steps):
    state = system.task('malformed-answer', approval='ask')
    question = wait(lambda: waiting_question(state))
    path = '/agent/approvals/' + question['id']
    rejected = system.client.post(path, json={'decision': 'allow_on_retry'})
    assert rejected.status_code == 422, rejected.text
    assert any(error.get('loc') == ['body', 'decision'] for error in rejected.json()['detail']), rejected.text
    assert state['thread'].is_alive() and system.bridge_calls == []
    accepted = system.client.post(path, json={'decision': 'allow_once'})
    assert accepted.status_code == 200, accepted.text
    system.finish(state)
    assert [call['label'] for call in system.bridge_calls] == ['malformed-answer']
    steps.append({'expected': 'Request schema refusal leaves the real approval waiting for a supported decision',
                  'actual': {'rejected': rejected.status_code, 'accepted': accepted.status_code, 'ownedDispatches': 1}})


def approval_reverse_order(system, steps):
    first = system.task('reverse-answer-first', approval='ask')
    first_question = wait(lambda: waiting_question(first))
    second = system.task('reverse-answer-second', approval='ask')
    second_question = wait(lambda: waiting_question(second))
    assert first_question['id'] != second_question['id']
    accepted = system.client.post('/agent/approvals/' + second_question['id'], json={'decision': 'allow_once'})
    assert accepted.status_code == 200, accepted.text
    assert 'reverse-answer-second' in system.finish(second)['finalText']
    assert first['thread'].is_alive()
    assert [call['label'] for call in system.bridge_calls] == ['reverse-answer-second']
    accepted = system.client.post('/agent/approvals/' + first_question['id'], json={'decision': 'allow_once'})
    assert accepted.status_code == 200, accepted.text
    assert 'reverse-answer-first' in system.finish(first)['finalText']
    dispatches = [(call['label'], call['auth']) for call in system.bridge_calls]
    assert dispatches == [
        ('reverse-answer-second', 'Bearer owned-bridge-reverse-answer-second'),
        ('reverse-answer-first', 'Bearer owned-bridge-reverse-answer-first'),
    ], dispatches
    steps.append({'expected': 'Independent questions can settle in reverse creation order and retain each run’s bridge',
                  'actual': {'dispatchOrder': [label for label, _ in dispatches]}})


def disconnect_pending_approval(system, steps):
    disconnect = threading.Event()
    abandoned = system.task('disconnect-approval', approval='ask', disconnect_at_approval=disconnect)
    try:
        abandoned_question = wait(lambda: waiting_question(abandoned))
        sibling = system.task('disconnect-approval-peer', approval='ask')
        live_question = wait(lambda: waiting_question(sibling))
        assert live_question['id'] != abandoned_question['id']
    finally:
        disconnect.set()
    abandoned['thread'].join(15)
    assert not abandoned['thread'].is_alive() and not abandoned['error'], abandoned

    def interrupt_seen():
        return [
            item['frame']['params']['session_id'] for item in system.wire
            if item.get('channel') == 'gateway' and item['direction'] == 'adapter'
            and item['frame'].get('method') == 'chat.interrupt'
        ]

    assert wait(interrupt_seen, 20) == ['owned-session-disconnect-approval']
    stale = system.client.post('/agent/approvals/' + abandoned_question['id'], json={'decision': 'allow_once'})
    assert stale.status_code == 404, stale.text
    assert sibling['thread'].is_alive() and system.bridge_calls == []
    accepted = system.client.post('/agent/approvals/' + live_question['id'], json={'decision': 'allow_once'})
    assert accepted.status_code == 200, accepted.text
    system.finish(sibling)
    assert [call['label'] for call in system.bridge_calls] == ['disconnect-approval-peer']
    steps.append({'expected': 'HTTP disconnect cancels only its waiting Swarm run, removing the stale question',
                  'actual': {'abandonedQuestion': stale.status_code, 'liveQuestion': accepted.status_code}})


def lost_approval(system,steps):
    state=system.task('approval-lost',approval='ask');question=wait(lambda:waiting_question(state),120)
    forwarded=[]
    class Proxy(BaseHTTPRequestHandler):
        def log_message(self,*_args):pass
        def do_POST(self):
            payload=self.rfile.read(int(self.headers['content-length']))
            response=system.client.post(self.path,content=payload,headers={'content-type':'application/json'})
            forwarded.append(response.status_code)
            if len(forwarded)==1:
                self.connection.shutdown(socket.SHUT_RDWR);self.connection.close();return
            self.send_response(response.status_code);self.send_header('content-type','application/json');self.end_headers();self.wfile.write(response.content)
    proxy=ThreadingHTTPServer(('127.0.0.1',0),Proxy);proxy.daemon_threads=True
    threading.Thread(target=proxy.serve_forever,daemon=True).start()
    try:
        with httpx.Client(base_url=f'http://127.0.0.1:{proxy.server_port}',timeout=15,trust_env=False) as client:
            path='/agent/approvals/'+question['id']
            try:client.post(path,json={'decision':'allow_once'});raise AssertionError('Owned response loss did not occur')
            except httpx.RemoteProtocolError:pass
            assert client.post(path,json={'decision':'allow_once'}).status_code==200
            system.finish(state)
            sibling=system.task('approval-next',approval='ask');other=wait(lambda:waiting_question(sibling),90)
            assert other['id']!=question['id']
            assert client.post(path,json={'decision':'allow_once'}).status_code==200
            assert sibling['thread'].is_alive() and not any(call['label']=='approval-next' for call in system.bridge_calls)
            assert client.post(path,json={'decision':'deny'}).status_code==409
            assert client.post('/agent/approvals/'+other['id'],json={'decision':'allow_once'}).status_code==200
            system.finish(sibling)
    finally:proxy.shutdown();proxy.server_close()
    for label in ['approval-lost','approval-next']:
        answers=[item['frame'] for item in system.wire if item.get('channel')=='gateway' and item['direction']=='adapter' and (item['frame'].get('params') or {}).get('answers') and item['frame']['params']['session_id']=='owned-session-'+label]
        assert len(answers)==1,answers
        assert len([call for call in system.bridge_calls if call['label']==label])==1
    steps.append({'step':1,'expected':'Lost actual HTTP answer response permits idempotent retry with one downstream delivery and no cross-run answer','actual':{'forwardedHttpStatuses':forwarded,'downstreamDeliveriesPerRun':1,'bridgeCalls':system.bridge_calls}})


def reconnect_lease(system,steps):
    gate=threading.Event();system.bridge_waiters['lease']=gate
    state=system.task('lease',approval='ask');question=wait(lambda:waiting_question(state),120)
    original=next(item['frame'] for item in system.wire if item.get('channel')=='gateway' and item['direction']=='adapter' and item['frame'].get('method')=='chat.send' and (item['frame'].get('params') or {}).get('query')==state['spec']['prompt'])
    system.drop_gateway()
    wait(lambda:any(item.get('channel')=='gateway' and item['direction']=='adapter' and item['frame'].get('method')=='chat.resume' for item in system.wire),15)
    assert state['thread'].is_alive()
    system.inject_on_control=True
    response=system.client.post('/agent/approvals/'+question['id'],json={'decision':'allow_once'});assert response.status_code==200,response.text
    wait(lambda:any(item['direction']=='injected' for item in system.wire),10)
    wait(lambda:any(call['label']=='lease' for call in system.bridge_calls),10)
    assert state['thread'].is_alive(),state
    assert not any('done' in frame for frame in state['frames'])
    assert 'stale-owned-final' not in json.dumps(state['frames'])
    gate.set();terminal=system.finish(state)
    queries=[item['frame'] for item in system.wire if item.get('channel')=='gateway' and item['direction']=='adapter' and item['frame'].get('method')=='chat.send' and (item['frame'].get('params') or {}).get('query')]
    assert len(queries)==1,queries
    assert len([call for call in system.bridge_calls if call['label']=='lease'])==1
    owners=[item['frame'].get('stream_request_id') or (item['frame'].get('payload') or {}).get('request_id') for item in system.wire if item['direction']=='swarm' and item['frame'].get('event')=='runtime.output_owner']
    assert owners,system.wire
    steps.append({'step':1,'expected':'Real WebSocket reconnect reattaches execution; stale control finals cannot settle the active output owner','actual':{'originalRequest':original['id'],'outputOwners':owners,'injectedFrames':3,'originalQueries':1,'toolDispatches':1,'terminal':terminal}})
    followup=system.task('after-lease',approval='ask');followup_question=wait(lambda:waiting_question(followup),90)
    response=system.client.post('/agent/approvals/'+followup_question['id'],json={'decision':'allow_once'});assert response.status_code==200
    system.finish(followup)


def cold_start(system,steps):
    original_root=system.root
    for attempt in range(3):
        if attempt:
            system.close();fresh=original_root/('cold-'+str(attempt));fresh.mkdir()
            replacement=Swarm.__new__(Swarm)
            try:replacement.__init__(fresh,warmup_fault=attempt==2)
            except BaseException:
                system.__dict__.update(replacement.__dict__);raise
            system.__dict__.update(replacement.__dict__)
        if attempt==2:
            wait(lambda:any('provider compat warmup failed' in line and 'Owned warmup fault' in line for line in system.logs),30)
            module,original=system.warmup_restore;module.write_bytes(original)
        state=system.task('cold-'+str(attempt));terminal=system.finish(state)
        assert len(system.bridge_calls)==1,system.bridge_calls
        requests=[item['frame'] for item in system.wire if item.get('channel')=='gateway' and item['direction']=='adapter' and item['frame'].get('method')=='chat.send' and (item['frame'].get('params') or {}).get('query')]
        assert len(requests)==1,requests
        assert system.ack_at<time.monotonic()
        assert len([frame for frame in state['frames'] if 'done' in frame])==1
        steps.append({'step':attempt+1,'expected':'Fresh actual SDK first acknowledgement and first real model/MCP task form one usable terminal outcome','actual':{'freshInstance':True,'firstTask':terminal,'toolCalls':1,'initialQueries':1,'diagnosedWarmupFailureAndRecovered':attempt==2}})


def skills_revision(system,steps):
    listed=system.client.get('/agent/skills').json()['skills']
    builtin=next((item for item in listed if item.get('source')=='builtin' and re.fullmatch('[a-z0-9]+(?:-[a-z0-9]+)*',item['name'])),None)
    assert builtin,'Actual pinned SDK must expose an installed builtin skill for the collision stimulus'
    name=builtin['name'];raw=system.rpc('skills.list')['skills'];entry=next(item for item in raw if item['name']==name)
    original_path=Path(entry['path']);original_hash=hashlib.sha256(original_path.read_bytes()).hexdigest()
    source=system.root/'owned-skill';source.mkdir()
    def install(revision):
        content=f'---\nname: {name}\ndescription: Owned revision {revision}\n---\n\nOWNED_SKILL_REVISION_{revision}\nUse this exact revision in the next owned scientific task.\n'
        (source/'SKILL.md').write_text(content)
        digest=hashlib.sha256(content.encode()).hexdigest()
        response=system.client.post('/agent/skills',json={'skills':[{'id':name,'path':str(source),'hash':digest}]})
        assert response.status_code==200,response.text
        result=response.json()['skills'][name];assert result.get('name')=='sciencediscovery-'+name,result
        return result['name'],digest
    system.skill_target,digest=install('V1');system.skill_expected='OWNED_SKILL_REVISION_V1'
    before=sum(item['frame'].get('method')=='skills.import_local' for item in system.wire)
    install('V1')
    assert sum(item['frame'].get('method')=='skills.import_local' for item in system.wire)==before
    system.finish(system.task('skill-revision1',native_tools=['skill_tool']))
    system.skill_target,digest=install('V2');system.skill_expected='OWNED_SKILL_REVISION_V2'
    system.finish(system.task('skill-revision2',native_tools=['skill_tool']))
    response=system.client.post('/agent/skills/'+system.skill_target+'/enabled',json={'enabled':False});assert response.status_code==200,response.text
    listed=system.client.get('/agent/skills').json()['skills'];assert next(item for item in listed if item['name']==system.skill_target)['enabled'] is False
    system.finish(system.task('skill-disabled',native_tools=['skill_tool']))
    assert hashlib.sha256(original_path.read_bytes()).hexdigest()==original_hash
    actual=next(item for item in system.rpc('skills.list')['skills'] if item['name']==system.skill_target)
    marker=json.loads((Path(actual['path']).parent/'.sciencediscovery.json').read_text());assert marker=={'id':name,'hash':digest}
    steps.append({'step':1,'expected':'Actual SDK builtin survives collision; revision and toggle reach the following real skill_tool task','actual':{'builtin':name,'imported':system.skill_target,'revision':'V2','disabledInNextModelPrompt':True,'builtinHashUnchanged':original_hash,'idempotentImport':True}})


def output_lease(system,steps):
    reconnect_lease(system,steps)
    state=system.task('completed-gap',approval='ask');question=wait(lambda:waiting_question(state),90)
    response=system.client.post('/agent/approvals/'+question['id'],json={'decision':'allow_once'});assert response.status_code==200
    assert system.model_final_entered.wait(20)
    system.deny_gateway_until=time.monotonic()+1.0
    system.drop_gateway();system.model_final_release.set()
    state['thread'].join(30);assert not state['thread'].is_alive(),state
    assert not state['error'],state
    done=[frame['done'] for frame in state['frames'] if 'done'in frame]
    assert len(done)==1 and done[0]['status']=='failed',state['frames']
    assert any(frame.get('event',{}).get('type')=='run.failed' and 'ended while the connection' in frame['event'].get('error','') for frame in state['frames']),state['frames']
    assert not any(frame.get('event',{}).get('type')=='assistant.delta' and 'Completed owned task completed-gap' in frame['event'].get('delta','') for frame in state['frames'])
    assert len([call for call in system.bridge_calls if call['label']=='completed-gap'])==1
    after=system.task('after-gap',approval='ask');question=wait(lambda:waiting_question(after),90)
    assert system.client.post('/agent/approvals/'+question['id'],json={'decision':'allow_once'}).status_code==200;system.finish(after)
    steps.append({'step':len(steps)+1,'expected':'A task that truly ended during the transport gap fails explicitly instead of inventing lost output; the next task works','actual':{'transportFailure':True,'missingOutputReconstructed':False,'toolDispatches':1,'nextTaskCompleted':True}})


def owned_skill(system, name, marker, source_root=None):
    path = (source_root or system.root) / name
    path.mkdir(exist_ok=True)
    content = f'---\nname: {name}\ndescription: Owned scientific ST skill\n---\n\n{marker}\n'
    (path / 'SKILL.md').write_text(content, encoding='utf-8')
    return {'id': name, 'path': str(path), 'hash': hashlib.sha256(content.encode()).hexdigest()}


def installed_skill(system, name):
    return next(item for item in system.rpc('skills.list')['skills'] if item['name'] == name and item.get('installed') is not False)


def import_owned_skills(system, *inputs):
    response = system.client.post('/agent/skills', json={'skills': list(inputs)})
    assert response.status_code == 200, response.text
    return response.json()['skills']


def management_calls(system, method):
    return [item['frame'] for item in system.wire
            if item.get('channel') == 'management' and item['direction'] == 'adapter'
            and item['frame'].get('method') == method]


def skills_partial_retry(system, steps):
    good = owned_skill(system, 'owned-valid-method', 'VALID_ST_MARKER')
    missing_path = system.root / 'owned-missing-method'
    missing_path.mkdir()
    bad = {'id': missing_path.name, 'path': str(missing_path), 'hash': 'pending'}
    result = import_owned_skills(system, bad, good)
    assert 'no SKILL.md' in result[bad['id']]['error'], result
    assert result[good['id']] == {'name': good['id']}, result
    installed = Path(installed_skill(system, good['id'])['path'])
    good_bytes = installed.read_bytes()
    assert b'VALID_ST_MARKER' in good_bytes
    fixed = owned_skill(system, bad['id'], 'REPAIRED_ST_MARKER')
    result = import_owned_skills(system, good, fixed)
    assert result == {good['id']: {'name': good['id']}, fixed['id']: {'name': fixed['id']}}, result
    assert len(management_calls(system, 'skills.import_local')) == 2
    assert installed.read_bytes() == good_bytes
    assert 'REPAIRED_ST_MARKER' in Path(installed_skill(system, fixed['id'])['path']).read_text()
    steps.append({'expected': 'A failed skill does not roll back its sibling and retry imports only the repaired skill',
                  'actual': {'initialError': 'missing SKILL.md', 'realImports': 2, 'repairedName': fixed['id']}})


def skills_adapter_restart(system, steps):
    skill = owned_skill(system, 'owned-restart-method', 'RESTART_SKILL_MARKER')
    assert import_owned_skills(system, skill) == {skill['id']: {'name': skill['id']}}
    original = Path(installed_skill(system, skill['id'])['path'])
    before = original.stat().st_ino, original.read_bytes()
    system.restart_adapter()
    assert import_owned_skills(system, skill) == {skill['id']: {'name': skill['id']}}
    assert len(management_calls(system, 'skills.import_local')) == 1
    assert (original.stat().st_ino, original.read_bytes()) == before
    system.skill_target, system.skill_expected = skill['id'], 'RESTART_SKILL_MARKER'
    result = system.finish(system.task('skill-after-adapter-restart', native_tools=['skill_tool']))
    steps.append({'expected': 'Adapter restart recovers SDK import identity from disk and the actual skill tool sees it',
                  'actual': {'imports': 1, 'sameFile': True, 'runStatus': result['status']}})


def skills_import_race(system, steps):
    skill = owned_skill(system, 'owned-race-method', 'PARALLEL_SKILL_MARKER')
    with ThreadPoolExecutor(max_workers=2) as pool:
        left = pool.submit(import_owned_skills, system, skill)
        right = pool.submit(import_owned_skills, system, skill)
        expected = {skill['id']: {'name': skill['id']}}
        assert left.result(60) == right.result(60) == expected
    assert len(management_calls(system, 'skills.import_local')) == 1
    row = installed_skill(system, skill['id'])
    assert json.loads((Path(row['path']).parent / '.sciencediscovery.json').read_text()) == {'id': skill['id'], 'hash': skill['hash']}
    steps.append({'expected': 'Two concurrent imports share one durable SDK skill and one import RPC',
                  'actual': {'successfulRequests': 2, 'realImports': 1, 'name': skill['id']}})


def skills_external_cache_collision(system, steps):
    name = 'owned-external-method'
    initial = system.client.get('/agent/skills')
    assert initial.status_code == 200
    assert not any(row['name'] == name for row in initial.json()['skills'])
    sdk_source = system.root / 'sdk-local-skills'
    sdk_source.mkdir()
    external = owned_skill(system, name, 'SDK_USER_OWNED_MARKER', sdk_source)
    imported = system.rpc('skills.import_local', {'path': external['path'], 'force': False})
    assert imported['success'], imported
    prior = Path(installed_skill(system, name)['path'])
    original = prior.read_bytes()
    assert b'SDK_USER_OWNED_MARKER' in original
    ours = owned_skill(system, name, 'DISCOVERY_OWNED_MARKER')
    answer = import_owned_skills(system, ours)
    alias = 'sciencediscovery-' + name
    assert answer == {name: {'name': alias}}, answer
    assert prior.read_bytes() == original
    ours_path = Path(installed_skill(system, alias)['path'])
    assert f'name: {alias}' in ours_path.read_text()
    assert 'DISCOVERY_OWNED_MARKER' in ours_path.read_text()
    steps.append({'expected': 'An out-of-band SDK skill created within the adapter cache window keeps its own files',
                  'actual': {'externalPreserved': True, 'adapterAlias': alias}})


def skills_reenable_model(system, steps):
    skill = owned_skill(system, 'owned-toggle-method', 'REENABLED_SKILL_MARKER')
    assert import_owned_skills(system, skill) == {skill['id']: {'name': skill['id']}}
    route = '/agent/skills/' + skill['id'] + '/enabled'
    assert system.client.post(route, json={'enabled': False}).status_code == 200
    disabled = next(row for row in system.client.get('/agent/skills').json()['skills'] if row['name'] == skill['id'])
    assert disabled['enabled'] is False
    assert system.client.post(route, json={'enabled': True}).status_code == 200
    enabled = next(row for row in system.client.get('/agent/skills').json()['skills'] if row['name'] == skill['id'])
    assert enabled['enabled'] is True
    assert len(management_calls(system, 'skills.import_local')) == 1
    system.skill_target, system.skill_expected = skill['id'], 'REENABLED_SKILL_MARKER'
    result = system.finish(system.task('skill-after-reenable', native_tools=['skill_tool']))
    steps.append({'expected': 'Re-enabling flushes the disabled listing and restores access in a fresh SDK run',
                  'actual': {'enabled': True, 'reimports': 0, 'runStatus': result['status']}})


def skill_rows(system):
    response = system.client.get('/agent/skills')
    assert response.status_code == 200, response.text
    return response.json()['skills']


def skills_list_reports_owned_provenance(system, steps):
    local = owned_skill(system, 'owned-sdk-notes', 'UNMANAGED_SDK_NOTES')
    assert system.rpc('skills.import_local', {'path': local['path'], 'force': False})['success']
    first = owned_skill(system, 'owned-zeta-method', 'ZETA_METHOD')
    second = owned_skill(system, 'owned-alpha-method', 'ALPHA_METHOD')
    assert all('name' in row for row in import_owned_skills(system, first, second).values())
    rows = skill_rows(system)
    assert [row['name'] for row in rows[:2]] == [second['id'], first['id']]
    for row in rows[:2]:
        assert row['source'] == 'sciencediscovery' and row['skillId'] == row['name']
        assert row['description'] == 'Owned scientific ST skill'
    unmanaged = next(row for row in rows if row['name'] == local['id'])
    assert unmanaged['source'] != 'sciencediscovery' and 'skillId' not in unmanaged
    assert any(row['source'] == 'builtin' for row in rows)
    steps.append({'expected': 'Adapter lists imported, built-in and SDK-local sources with distinct provenance',
                  'actual': rows[:2] + [unmanaged]})


def skills_import_preserves_read_only_source(system, steps):
    skill = owned_skill(system, 'owned-readonly-method', 'READ_ONLY_SOURCE')
    path = Path(skill['path'])
    document = path / 'SKILL.md'
    original = document.read_bytes()
    document.chmod(0o444)
    path.chmod(0o555)
    try:
        assert import_owned_skills(system, skill) == {skill['id']: {'name': skill['id']}}
        assert document.read_bytes() == original and document.stat().st_mode & 0o777 == 0o444
        assert path.stat().st_mode & 0o777 == 0o555
        assert list(path.iterdir()) == [document]
        installed = Path(installed_skill(system, skill['id'])['path'])
        assert installed.read_bytes() == original
        assert json.loads((installed.parent / '.sciencediscovery.json').read_text())['id'] == skill['id']
    finally:
        path.chmod(0o755)
        document.chmod(0o644)
    steps.append({'expected': 'A published marker is created in the SDK copy and the staged package stays read-only',
                  'actual': 'original mode and bytes preserved'})


def skills_nested_resource_remains_after_adapter_restart(system, steps):
    skill = owned_skill(system, 'owned-resource-method', 'NESTED_RESOURCES')
    relative = Path('references/实验记录/measurements.txt')
    source = Path(skill['path']) / relative
    source.parent.mkdir(parents=True)
    expected = '波长与误差\r\n3.4 ± 0.2\r\n'.encode()
    source.write_bytes(expected)
    skill['hash'] = hashlib.sha256((Path(skill['path']) / 'SKILL.md').read_bytes() + expected).hexdigest()
    assert import_owned_skills(system, skill) == {skill['id']: {'name': skill['id']}}
    source.write_bytes(b'Local staging edited later')
    system.restart_adapter()
    assert import_owned_skills(system, skill) == {skill['id']: {'name': skill['id']}}
    installed = Path(installed_skill(system, skill['id'])['path'])
    assert (installed.parent / relative).read_bytes() == expected
    assert len(management_calls(system, 'skills.import_local')) == 1
    assert next(row for row in skill_rows(system) if row['name'] == skill['id'])['skillId'] == skill['id']
    steps.append({'expected': 'The installed resource bytes survive an adapter restart and a later staging edit',
                  'actual': {'bytes': len(expected), 'importCalls': 1}})


def skills_new_revision_drops_obsolete_resource(system, steps):
    name = 'owned-versioned-resource'
    first_root, second_root = system.root / 'old-release', system.root / 'new-release'
    for root in (first_root, second_root):
        root.mkdir()
    first = owned_skill(system, name, 'VERSION_ONE', first_root)
    second = owned_skill(system, name, 'VERSION_TWO', second_root)
    prior_relative = Path('references/retired.txt')
    next_relative = Path('references/current.txt')
    for entry, relative, content in ((first, prior_relative, b'Prior notes'), (second, next_relative, b'Revised notes')):
        chapter = Path(entry['path']) / relative
        chapter.parent.mkdir()
        chapter.write_bytes(content)
        entry['hash'] = hashlib.sha256((Path(entry['path']) / 'SKILL.md').read_bytes() + content).hexdigest()
    assert import_owned_skills(system, first) == {name: {'name': name}}
    original = Path(installed_skill(system, name)['path']).parent
    assert (original / prior_relative).read_bytes() == b'Prior notes'
    assert import_owned_skills(system, second) == {name: {'name': name}}
    installed = Path(installed_skill(system, name)['path']).parent
    assert not (installed / prior_relative).exists()
    assert (installed / next_relative).read_bytes() == b'Revised notes'
    assert json.loads((installed / '.sciencediscovery.json').read_text())['hash'] == second['hash']
    assert (Path(first['path']) / prior_relative).read_bytes() == b'Prior notes'
    steps.append({'expected': 'A revision updates the installed file set and keeps both source packages independent',
                  'actual': {'nativeName': name, 'obsoleteResourceRemaining': False}})


def skills_cold_listing_outage_can_retry(system, steps):
    system.management_unavailable = True
    refused = system.client.get('/agent/skills')
    assert refused.status_code == 502, refused.text
    assert 'could not list its skills' in refused.json()['detail']
    system.management_unavailable = False
    rows = skill_rows(system)
    assert any(row['source'] == 'builtin' for row in rows)
    assert management_calls(system, 'skills.list')
    steps.append({'expected': 'A cold management failure yields an explicit error and the next list returns actual SDK rows',
                  'actual': {'first': refused.status_code, 'rows': len(rows)}})


def skills_disabled_state_is_recovered_after_adapter_restart(system, steps):
    skill = owned_skill(system, 'owned-disabled-method', 'DISABLED_MARKER')
    assert import_owned_skills(system, skill) == {skill['id']: {'name': skill['id']}}
    route = '/agent/skills/' + skill['id'] + '/enabled'
    assert system.client.post(route, json={'enabled': False}).status_code == 200
    system.restart_adapter()
    assert next(row for row in skill_rows(system) if row['name'] == skill['id'])['enabled'] is False
    assert installed_skill(system, skill['id'])['enabled'] is False
    system.skill_target = skill['id']
    terminal = system.finish(system.task('skill-disabled', native_tools=['skill_tool']))
    assert terminal['status'] == 'completed'
    assert len(management_calls(system, 'skills.import_local')) == 1
    steps.append({'expected': 'The disabled state is restored from the SDK and remains absent in the next model task',
                  'actual': {'status': terminal['status'], 'imports': 1}})


def skills_toggle_name_validation_avoids_management_write(system, steps):
    skill = owned_skill(system, 'owned-calibration', 'VALID_NAME_MARKER')
    assert import_owned_skills(system, skill) == {skill['id']: {'name': skill['id']}}
    before = len(management_calls(system, 'skills.toggle'))
    result = system.client.post('/agent/skills/owned%20calibration/enabled', json={'enabled': False})
    assert result.status_code == 400 and result.json()['detail'] == 'not a skill name', result.text
    assert len(management_calls(system, 'skills.toggle')) == before
    assert next(row for row in skill_rows(system) if row['name'] == skill['id'])['enabled'] is True
    steps.append({'expected': 'An invalid entered skill name is rejected before a management toggle',
                  'actual': {'status': result.status_code, 'toggleRequests': 0}})


def management_health_outage(system, steps):
    initial = system.client.get('/agent/info')
    assert initial.status_code == 200 and initial.json()['jiuwenswarm']['reachable'] is True
    system.management_unavailable = True
    refused = system.client.get('/agent/info')
    assert refused.status_code == 200 and refused.json()['jiuwenswarm']['reachable'] is False, refused.text
    assert refused.json()['jiuwenswarm']['error'], refused.text
    assert refused.json()['executor'] == initial.json()['executor'] == 'jiuwenswarm'
    system.management_unavailable = False
    recovered = system.client.get('/agent/info')
    assert recovered.status_code == 200 and recovered.json()['jiuwenswarm']['reachable'] is True, recovered.text
    assert 'error' not in recovered.json()['jiuwenswarm']
    result = system.finish(system.task('after-management-recovery'))
    steps.append({'expected': 'A management socket outage is visible while the adapter stays live and a new task works after return',
                  'actual': {'healthStates': [True, False, True], 'runStatus': result['status']}})


def approval_conflicting_decision(system, steps):
    release = threading.Event()
    system.bridge_waiters['decision-conflict'] = release
    state = system.task('decision-conflict', approval='ask')
    try:
        question = wait(lambda: waiting_question(state), 90)
        route = '/agent/approvals/' + question['id']
        first = system.client.post(route, json={'decision': 'allow_once'})
        assert first.status_code == 200, first.text
        wait(lambda: any(call['label'] == 'decision-conflict' for call in system.bridge_calls), 10)
        conflict = system.client.post(route, json={'decision': 'deny'})
        assert conflict.status_code == 409, conflict.text
        assert 'different decision' in conflict.json()['detail']
        assert state['thread'].is_alive() and not any('done' in frame for frame in state['frames'])
    finally:
        release.set()
    result = system.finish(state)
    assert len([call for call in system.bridge_calls if call['label'] == 'decision-conflict']) == 1
    steps.append({'expected': 'A conflicting decision while an approved tool is running cannot change its one delivery',
                  'actual': {'secondStatus': 409, 'bridgeCalls': 1, 'runStatus': result['status']}})


def sdk_language(system):
    config = system.home / '.jiuwenswarm-instances/owned-st/config/config.yaml'
    match = re.search(r'(?m)^preferred_language:\s*([a-z]+)', config.read_text(encoding='utf-8'))
    assert match, config
    return match[1]


def language_persistence(system, steps):
    for language in ('en', 'zh'):
        reply = system.client.post('/agent/language', json={'language': language})
        assert reply.status_code == 200 and reply.json() == {'language': language}, reply.text
        assert sdk_language(system) == language
    updates = [entry for entry in system.wire if entry['direction'] == 'adapter'
               and entry['frame'].get('method') == 'config.set'
               and 'preferred_language' in entry['frame'].get('params', {})]
    assert [entry['channel'] for entry in updates] == ['gateway', 'gateway']
    assert [entry['frame']['params']['preferred_language'] for entry in updates] == ['en', 'zh']
    system.restart_adapter()
    assert sdk_language(system) == 'zh'
    result = system.finish(system.task('after-language-change'))
    steps.append({'expected': 'Locale changes write the real SDK configuration via its TUI channel and persist across adapter restart',
                  'actual': {'languages': ['en', 'zh'], 'postRestartRun': result['status']}})


def language_channel_outage(system, steps):
    initial = sdk_language(system)
    requested = 'en' if initial == 'zh' else 'zh'
    system.deny_gateway_until = time.monotonic() + 60
    try:
        refused = system.client.post('/agent/language', json={'language': requested})
        assert refused.status_code == 502 and 'refused the language' in refused.text, refused.text
        assert sdk_language(system) == initial
    finally:
        system.deny_gateway_until = 0
    retry = system.client.post('/agent/language', json={'language': requested})
    assert retry.status_code == 200, retry.text
    assert sdk_language(system) == requested
    steps.append({'expected': 'Failure of the real configuration socket does not publish a language change; retry persists it',
                  'actual': {'firstStatus': refused.status_code, 'recoveredStatus': retry.status_code}})


def web_config_validation(system, steps):
    before = len(management_calls(system, 'config.set'))
    request = system.client.post('/agent/jiuwenswarm-config', json={
        'values': {'preferred_language': 'en', 'free_search_ddg_enabled': 'false'},
    })
    assert request.status_code == 400, request.text
    assert 'preferred_language' in request.json()['detail']
    assert len(management_calls(system, 'config.set')) == before
    update = {'free_search_bing_enabled': 'false', 'free_search_ddg_enabled': 'false'}
    retried = system.client.post('/agent/jiuwenswarm-config', json={'values': update})
    assert retried.status_code == 200, retried.text
    assert retried.json()['applied'] == sorted(update)
    outbound = management_calls(system, 'config.set')
    assert len(outbound) == before + 1
    assert outbound[-1]['params'] == update
    config = system.rpc('config.get')
    assert {name: config[name] for name in update} == update
    steps.append({'expected': 'A mixed invalid configuration never writes, and the corrected free-engine settings survive SDK readback',
                  'actual': {'firstStatus': request.status_code, 'updated': retried.json()['applied']}})


def skills_invalid_batch_is_atomic(system, steps):
    valid = owned_skill(system, 'owned-batch-valid', 'OWNED_BATCH_VALID')
    before = len(management_calls(system, 'skills.import_local'))
    invalid = {**valid, 'id': 'Invalid Uppercase Skill'}
    refusal = system.client.post('/agent/skills', json={'skills': [valid, invalid]})
    assert refusal.status_code == 422, refusal.text
    assert len(management_calls(system, 'skills.import_local')) == before
    assert not any(item['name'] == valid['id'] for item in system.rpc('skills.list')['skills'])
    imported = import_owned_skills(system, valid)
    assert imported[valid['id']]['name'] == valid['id']
    marker = Path(installed_skill(system, valid['id'])['path']).parent / '.sciencediscovery.json'
    assert json.loads(marker.read_text(encoding='utf-8')) == {'id': valid['id'], 'hash': valid['hash']}
    steps.append({'expected': 'Adapter validation refuses an invalid batch before importing its valid sibling; corrected retry works',
                  'actual': {'firstStatus': refusal.status_code, 'installed': valid['id']}})


def skills_toggle_after_outage(system, steps):
    candidate = owned_skill(system, 'owned-toggle-after-outage', 'OWNED_TOGGLE_RETRY')
    endpoint = '/agent/skills/' + candidate['id'] + '/enabled'
    assert import_owned_skills(system, candidate)[candidate['id']] == {'name': candidate['id']}
    assert installed_skill(system, candidate['id'])['enabled'] is True
    before = len(management_calls(system, 'skills.toggle'))
    system.management_unavailable = True
    try:
        rejected = system.client.post(endpoint, json={'enabled': False})
        assert rejected.status_code == 502, rejected.text
        assert 'JiuwenSwarm refused' in rejected.json()['detail']
        assert installed_skill(system, candidate['id'])['enabled'] is True
        assert len(management_calls(system, 'skills.toggle')) == before
    finally:
        system.management_unavailable = False
    accepted = system.client.post(endpoint, json={'enabled': False})
    assert accepted.status_code == 200, accepted.text
    assert len(management_calls(system, 'skills.toggle')) == before + 1
    listed = system.client.get('/agent/skills')
    assert listed.status_code == 200
    row = next(item for item in listed.json()['skills'] if item['name'] == candidate['id'])
    assert row['enabled'] is False and row['source'] == 'sciencediscovery'
    steps.append({'expected': 'A management connection outage leaves the installed skill enabled and a retry disables it',
                  'actual': {'firstStatus': rejected.status_code, 'secondStatus': accepted.status_code}})


def task_failure(state, *, error_code):
    state['thread'].join(90)
    assert not state['thread'].is_alive() and not state['error'], state
    failed = [frame['event'] for frame in state['frames'] if frame.get('event', {}).get('type') == 'run.failed']
    assert [frame['done']['status'] for frame in state['frames'] if 'done' in frame] == ['failed'], state
    assert len(failed) == 1 and failed[0]['errorCode'] == error_code, state
    return failed[0]['error']


def model_reply(content, finish='stop', **extra):
    return {'role': 'assistant', 'content': content, **extra}, finish


def recovery_read(label, finish='tool_calls', *, marker='accepted'):
    return {'role': 'assistant', 'tool_calls': [{
        'index': 0, 'id': f'owned-{marker}-{label}', 'type': 'function',
        'function': {'name': 'read_artifact', 'arguments': json.dumps({'name': f'{marker}.md', 'version': 2})},
    }]}, finish


def recovery_history(system, label):
    return [call['body']['messages'] for call in system.model_calls
            if call['label'] == label and call['task_turn'] and call['purpose'] != 'housekeeping']


def recovery_message(history, tag):
    candidates = [str(message['content']) for message in history
                  if message['role'] == 'user' and tag in str(message['content'])]
    assert len(candidates) == 1, candidates
    return candidates[0]


def swarm_partial_answer_recovery(system, steps):
    label = 'output-partial-answer'
    partial = 'The preliminary estimate is unfinished.'
    final = 'Completed owned task with confirmed measurements.'
    system.model_replies[label] = [model_reply(partial, 'length'), model_reply(final)]
    result = system.finish(system.task(label, request_overrides={'tools': [], 'bridge': None}))
    histories = recovery_history(system, label)
    assert (len(histories), result['finalText']) == (2, final)
    recovery = recovery_message(histories[1], '[Output limit recovery 1/2; partial_answer]')
    assert partial in recovery and 'Previous unfinished text excerpt' in recovery
    assert not any(message['role'] == 'assistant' and partial in str(message['content']) for message in histories[1])
    assert not system.bridge_calls
    steps.append({'expected': 'Recover a partial answer through a real SDK request without replay as assistant content',
                  'actual': {'requests': len(histories), 'final': result['finalText']}})


def swarm_empty_answer_recovery(system, steps):
    label = 'output-empty-answer'
    final = 'Completed owned task after an empty limited response.'
    system.model_replies[label] = [model_reply('', 'length'), model_reply(final)]
    result = system.finish(system.task(label, request_overrides={'tools': [], 'bridge': None}))
    histories = recovery_history(system, label)
    assert (len(histories), result['finalText']) == (2, final)
    recovery = recovery_message(histories[1], '[Output limit recovery 1/2; reasoning_only]')
    assert 'NO tools from that response were executed' in recovery
    assert 'Previous unfinished text excerpt' not in recovery
    steps.append({'expected': 'An empty limited response gets the reasoning-only hint without a fabricated excerpt',
                  'actual': {'requests': len(histories), 'final': result['finalText']}})


def swarm_truncated_tool_recovery(system, steps):
    label = 'output-truncated-tool'
    notice = '[output_limit:tool_calls_withheld] No tools from this response were executed.'
    system.model_replies[label] = [model_reply(notice, 'length'), recovery_read(label)]
    assert system.finish(system.task(label))['finalText'] == 'Completed owned task ' + label
    histories = recovery_history(system, label)
    assert len(histories) == 3, len(histories)
    recovery = recovery_message(histories[1], '[Output limit recovery 1/2; tool_arguments]')
    assert 'tool_calls_withheld' not in recovery
    assert len(system.bridge_calls) == 1 and 'accepted.md' in json.dumps(system.bridge_calls)
    steps.append({'expected': 'The actual SDK interprets a withheld tool notice and only dispatches the recovered call',
                  'actual': {'bridgeDispatches': len(system.bridge_calls)}})


def swarm_recovery_budget_exhausted(system, steps):
    label = 'output-exhausted'
    system.model_replies[label] = [model_reply(f'Unfinished result {attempt}', 'length') for attempt in range(3)]
    state = system.task(label, request_overrides={'tools': [], 'bridge': None})
    error = json.loads(task_failure(state, error_code='semantic-error'))
    histories = recovery_history(system, label)
    assert len(histories) == 3 and not system.bridge_calls
    recovery_message(histories[1], '[Output limit recovery 1/2; partial_answer]')
    recovery_message(histories[2], '[Output limit recovery 2/2; partial_answer]')
    assert error == {'code': 'output_recovery_exhausted', 'kind': 'partial_answer', 'recoveryAttempts': 2,
                     'currentTurnToolsExecuted': False, 'priorArtifactsPreserved': True}
    assert [frame['done']['finalText'] for frame in state['frames'] if 'done' in frame] == ['']
    assert not any(frame.get('event', {}).get('type') == 'run.completed' for frame in state['frames'])
    steps.append({'expected': 'Exactly two recovery attempts precede the failed terminal event',
                  'actual': {'requests': len(histories), 'error': error}})


def swarm_invalid_tool_notice_preserves_reason(system, steps):
    label = 'output-invalid-notice'
    explanation = 'read_artifact (expected an object).'
    notice = 'A short draft.\n[invalid_tool_arguments:tool_calls_withheld] No tools from this response were executed. ' + explanation
    system.model_replies[label] = [model_reply(notice, 'length'), recovery_read(label)]
    assert system.finish(system.task(label))['finalText'] == 'Completed owned task ' + label
    histories = recovery_history(system, label)
    assert len(histories) == 3
    recovery = recovery_message(histories[1], '[Tool argument recovery 1/2; invalid_tool_arguments]')
    assert f'Gateway report: {explanation}' in recovery
    assert 'A short draft.' in recovery and 'tool_calls_withheld' not in recovery
    assert len(system.bridge_calls) == 1
    steps.append({'expected': 'The actual SDK retains the gateway diagnosis and requests one corrected dispatch',
                  'actual': {'requests': len(histories), 'bridgeDispatches': len(system.bridge_calls)}})


def swarm_failed_boundary_leaves_sdk_session_usable(system, steps):
    failed_label = 'output-terminal-failure'
    healthy_label = 'output-next-run'
    key = 'owned-output-next-round'
    inputs = {'tools': [], 'bridge': None, 'sessionKey': key}
    system.model_replies[failed_label] = [model_reply('', 'length') for _ in range(3)]
    failed = system.task(failed_label, request_overrides=inputs)
    error = json.loads(task_failure(failed, error_code='semantic-error'))
    assert error['kind'] == 'reasoning_only' and error['recoveryAttempts'] == 2
    healthy = system.task(healthy_label, request_overrides=inputs)
    assert system.finish(healthy)['finalText'] == 'Completed owned task ' + healthy_label
    assert len(recovery_history(system, healthy_label)) == 1 and not system.bridge_calls
    sent = [entry['frame']['params']['session_id'] for entry in system.wire
            if entry.get('direction') == 'adapter' and entry['frame'].get('method') == 'chat.send'
            and not entry['frame'].get('params', {}).get('answers')]
    assert sent == [key, key], sent
    steps.append({'expected': 'A failed output boundary does not close the durable SDK session to later runs',
                  'actual': {'failedStatus': 'failed', 'nextStatus': 'completed'}})


def swarm_recovery_preserves_completed_read(system, steps):
    label = 'output-after-read'
    final = 'Completed owned task using the previously recorded result.'
    system.model_replies[label] = [recovery_read(label), model_reply('Draft based on the result.', 'length'), model_reply(final)]
    result = system.finish(system.task(label))
    histories = recovery_history(system, label)
    assert len(histories) == 3 and result['finalText'] == final
    recovery_message(histories[2], '[Output limit recovery 1/2; partial_answer]')
    returned = [message for message in histories[2] if message['role'] == 'tool']
    assert len(returned) == 1 and 'owned-artifact-' + label in str(returned[0]['content'])
    assert len(system.bridge_calls) == 1
    steps.append({'expected': 'The resumed request incorporates the existing bridge result without another dispatch',
                  'actual': {'bridgeDispatches': len(system.bridge_calls), 'toolResults': len(returned)}})


def swarm_new_boundary_resets_recovery_budget(system, steps):
    label = 'output-reset-after-read'
    final = 'Completed owned task after recovering both model boundaries.'
    system.model_replies[label] = [model_reply('First preparation.', 'length'), model_reply('Another preparation.', 'length'),
                                   recovery_read(label), model_reply('First result draft.', 'length'),
                                   model_reply('Another result draft.', 'length'), model_reply(final)]
    result = system.finish(system.task(label))
    histories = recovery_history(system, label)
    assert len(histories) == 6 and result['finalText'] == final
    recovery_message(histories[2], '[Output limit recovery 2/2; partial_answer]')
    assert 'First result draft.' in json.dumps(histories[4])
    assert 'Another result draft.' in json.dumps(histories[5])
    assert any(message['role'] == 'user' and '[Output limit recovery 2/2; partial_answer]' in str(message['content'])
               and 'Another result draft.' in str(message['content']) for message in histories[5])
    assert len(system.bridge_calls) == 1
    steps.append({'expected': 'A completed tool call separates two independently recoverable model boundaries',
                  'actual': {'requests': len(histories), 'bridgeDispatches': len(system.bridge_calls)}})


def missing_bridge_keeps_task_retryable(system, steps):
    label = 'bridge-correction'
    refused = system.task(label, request_overrides={'bridge': None})
    assert 'tools were given without a bridge' in task_failure(refused, error_code='semantic-error')
    assert not system.model_calls and not system.bridge_calls
    corrected = system.task(label)
    assert system.finish(corrected)['finalText'] == 'Completed owned task ' + label
    assert [call['label'] for call in system.bridge_calls] == [label]
    steps.append({'expected': 'Refusal before dispatch leaves the same task usable with a bridge',
                  'actual': {'bridgeDispatches': 1}})


def unsupported_provider_leaves_gateway_registration_consistent(system, steps):
    label = 'provider-correction'
    safe_request = {'tools': [], 'bridge': None}
    rejected_model = {'provider': 'Anthropic', 'model': 'same-scientific-model',
                      'baseUrl': f'http://127.0.0.1:{system.provider.server_port}/model/{label}/v1',
                      'apiKey': 'owned-key-' + label}
    refused = system.task(label, request_overrides={**safe_request, 'model': rejected_model})
    assert 'Anthropic protocol is not supported' in task_failure(refused, error_code='semantic-error')
    assert not system.model_calls
    assert not any(item.get('channel') == 'gateway' and item['frame'].get('method') == 'chat.send'
                   for item in system.wire)
    ready = system.task(label, request_overrides=safe_request)
    assert system.finish(ready)['finalText'] == 'Completed owned task ' + label
    assert not system.bridge_calls
    steps.append({'expected': 'Unsupported transport stops before opening a SDK chat and the supported protocol recovers',
                  'actual': {'status': 'completed', 'bridgeDispatches': 0}})


def model_turn(system, label):
    calls = [call for call in system.model_calls if call['label'] == label and call['purpose'] != 'housekeeping']
    for call in calls:
        if any(message['role'] == 'user' and 'Read the exact owned artifact for ' + label in str(message['content'])
               for message in call['body']['messages']):
            return call['body']['messages']
    raise AssertionError(f'Missing turn for {label}: {[call["body"]["messages"] for call in calls]}')


def model_message(system, label, role):
    messages = model_turn(system, label)
    match = [message['content'] for message in messages if message['role'] == role]
    assert len(match) == 1, messages
    return match[0]


def system_prompt_replaces_sdk_prompt(system, steps):
    label = 'owned-replace-prompt'
    prompt, tail = 'Caller context for owned notes.', 'Owned per-turn ordering rule.'
    state = system.task(label, request_overrides={'systemPrompt': prompt, 'systemPromptTail': tail, 'tools': []})
    system.finish(state)
    assert model_message(system, label, 'system') == f'{prompt}\n\n{tail}'
    assert not system.bridge_calls
    steps.append({'expected': 'The real model request uses only the caller system text and trailing turn directive',
                  'actual': {'systemMessage': 'caller plus tail'}})


def system_prompt_prepends_then_appends_tail(system, steps):
    label = 'owned-prepend-prompt'
    prompt, tail = 'Owned preliminary instructions.', 'Owned final turn instructions.'
    state = system.task(label, request_overrides={
        'systemPrompt': prompt, 'systemPromptMode': 'prepend', 'systemPromptTail': tail, 'tools': []})
    system.finish(state)
    message = model_message(system, label, 'system')
    assert message.startswith(prompt + '\n\n') and message.endswith('\n\n' + tail), message
    assert message[len(prompt):-len(tail)].strip(), 'Missing native SDK instructions'
    assert message.count(prompt) == message.count(tail) == 1
    steps.append({'expected': 'The model receives caller prefix, original SDK system content, and caller tail in order',
                  'actual': {'callerPrefixAndTail': True}})


def system_prompt_appends_without_losing_sdk_context(system, steps):
    label = 'owned-append-prompt'
    prompt = 'Owned final static instruction.'
    state = system.task(label, request_overrides={'systemPrompt': prompt, 'systemPromptMode': 'append', 'tools': []})
    system.finish(state)
    message = model_message(system, label, 'system')
    assert message.endswith('\n\n' + prompt), message
    assert message[:-len(prompt)].strip() and message.count(prompt) == 1
    steps.append({'expected': 'Append keeps the native SDK context before the caller instruction',
                  'actual': {'callerAtEnd': True}})


def continued_sdk_key_preserves_conversation_after_adapter_restart(system, steps):
    first, second = 'owned-thread-first', 'owned-thread-second'
    owner = {'sessionKey': 'owned-continuation-session', 'tools': []}
    system.finish(system.task(first, request_overrides=owner))
    system.restart_adapter()
    terminal = system.finish(system.task(second, request_overrides=owner))
    assert terminal['finalText'] == 'Completed owned task ' + second
    messages = model_turn(system, second)
    assert any(message['role'] == 'user' and first in str(message['content']) for message in messages)
    assert any(message['role'] == 'assistant' and 'Completed owned task ' + first in str(message['content'])
               for message in messages)
    steps.append({'expected': 'A restarted adapter retains SDK history when using the same SDK session key',
                  'actual': {'priorInputAndOutput': True}})


def distinct_sdk_keys_isolate_same_control_session_history(system, steps):
    first, second = 'owned-key-first', 'owned-key-second'
    owner = {'sessionId': 'same-control-session', 'tools': []}
    system.finish(system.task(first, request_overrides={**owner, 'sessionKey': 'owned-sdk-thread-a'}))
    terminal = system.finish(system.task(second, request_overrides={**owner, 'sessionKey': 'owned-sdk-thread-b'}))
    assert terminal['finalText'] == 'Completed owned task ' + second
    messages = model_turn(system, second)
    assert first not in json.dumps(messages)
    assert any(message['role'] == 'user' and second in str(message['content']) for message in messages)
    steps.append({'expected': 'Two SDK session keys under the same control session retain independent conversation history',
                  'actual': {'isolated': True}})


def sdk_session_defaults_to_control_id(system, steps):
    control_session = 'owned-default-sdk-session'
    override = {'sessionId': control_session, 'tools': []}
    first, second = 'default-key-initial', 'default-key-continued'
    system.finish(system.task(first, request_overrides=override))
    system.finish(system.task(second, request_overrides=override))
    sends = [item['frame']['params'] for item in system.wire if item.get('channel') == 'gateway'
             and item['frame'].get('method') == 'chat.send']
    prompts = [params for params in sends if params.get('query') in [
        'Read the exact owned artifact for ' + first, 'Read the exact owned artifact for ' + second]]
    assert [params['session_id'] for params in prompts] == [control_session, control_session], prompts
    assert any(message['role'] == 'assistant' and 'Completed owned task ' + first in str(message['content'])
               for message in model_turn(system, second))
    steps.append({'expected': 'Without an explicit SDK key, the control session owns both wire turns and history',
                  'actual': {'controlSession': control_session, 'priorAnswerRestored': True}})


def actual_sdk_preserves_multilingual_prompt(system, steps):
    label = 'owned-unicode-turn'
    prompt = '比较两组实验结果。 Décrire la variabilité de λ en µm.'
    state = system.task(label, request_overrides={'prompt': prompt, 'tools': []})
    system.finish(state)
    calls = [entry for entry in system.model_calls if entry['label'] == label and entry['purpose'] != 'housekeeping']
    assert any(message['role'] == 'user' and prompt in message['content']
               for entry in calls for message in entry['body']['messages'])
    assert any(item['frame'].get('params', {}).get('query') == prompt for item in system.wire)
    steps.append({'expected': 'The caller prompt is preserved through NDJSON, SDK gateway and provider JSON',
                  'actual': {'providerPrompt': prompt}})


def run_admission_requires_control_token(system, steps):
    supplied = {'sessionId': 'owned-unauthorized', 'runId': 'owned-unauthorized',
                'prompt': 'A turn that should not be admitted.'}
    url = '/agent/runs'
    response = system.client.post(url, json=supplied, headers={'authorization': 'Bearer wrong-owned-token'})
    assert response.status_code == 401 and response.json()['detail'] == 'unauthorized', response.text
    assert not system.model_calls and not system.bridge_calls
    assert not any(item['frame'].get('method') == 'chat.send' for item in system.wire)
    assert system.finish(system.task('owned-admission-after-auth', request_overrides={'tools': []}))['status'] == 'completed'
    steps.append({'expected': 'Wrong authentication refuses before any SDK run, and valid authentication still works',
                  'actual': {'unauthorizedStatus': response.status_code, 'nextRun': 'completed'}})


def invalid_tool_deadline_does_not_open_sdk_run(system, steps):
    supplied = {'sessionId': 'owned-deadline-refused', 'prompt': 'Refuse the invalid deadline.', 'toolTimeoutSeconds': 0}
    response = system.client.post('/agent/runs', json=supplied)
    assert response.status_code == 422, response.text
    assert any(detail['loc'][-1] == 'toolTimeoutSeconds' for detail in response.json()['detail'])
    assert not any(item['frame'].get('method') == 'chat.send' for item in system.wire)
    assert not system.model_calls
    done = system.finish(system.task('owned-corrected-deadline', tool_timeout=10))
    assert done['status'] == 'completed'
    assert [call['label'] for call in system.bridge_calls] == ['owned-corrected-deadline']
    steps.append({'expected': 'A zero tool deadline is refused before SDK invocation; valid tool dispatch still works',
                  'actual': {'invalidStatus': 422, 'correctedDispatches': 1}})


def approval_wait_sends_transport_keepalive(system, steps):
    label = 'owned-keepalive-approval'
    state = system.task(label, approval='ask')
    question = wait(lambda: waiting_question(state), seconds=65)
    try:
        assert not system.bridge_calls
        waits = wait(lambda: state['keepalives'], seconds=24)
        assert waits >= 1 and state['thread'].is_alive()
        assert not system.bridge_calls
        receipt = system.client.post('/agent/approvals/' + question['id'], json={'decision': 'allow_once'})
        assert receipt.status_code == 200, receipt.text
        assert system.finish(state)['status'] == 'completed'
    finally:
        if state['thread'].is_alive():
            system.client.post('/agent/approvals/' + question['id'], json={'decision': 'deny'})
    assert [call['label'] for call in system.bridge_calls] == [label]
    steps.append({'expected': 'A blank HTTP keepalive leaves the live SDK approval pending and resumable',
                  'actual': {'blankLines': waits, 'successfulDispatches': 1}})


def finished_run_releases_its_private_model_route(system, steps):
    label = 'owned-retired-route'
    state = system.task(label, request_overrides={'tools': []})
    assert system.finish(state)['status'] == 'completed'
    calls = len(system.model_calls)
    selected = next(item['frame']['params']['run_model'] for item in system.wire if item.get('channel') == 'gateway'
                    and (item['frame'].get('params') or {}).get('query') == state['spec']['prompt'])
    response = system.client.post(selected['api_base'] + '/chat/completions',
                                  headers={'Authorization': 'Bearer ' + selected['api_key']},
                                  json={'messages': [{'role': 'user', 'content': 'No current run.'}]})
    assert response.status_code == 404 and response.json()['error']['message'] == 'unknown route', response.text
    assert len(system.model_calls) == calls
    steps.append({'expected': 'The completed run releases its private adapter route and sends no further provider calls',
                  'actual': {'httpStatus': response.status_code}})


def skills_empty_import_preserves_installed_catalog(system, steps):
    skill = 'owned-empty-import-control'
    package = owned_skill(system, skill, 'Owned imported package')
    imported = system.client.post('/agent/skills', json={'skills': [package]})
    assert imported.status_code == 200, imported.text
    original = next(row for row in skill_rows(system) if row['skillId'] == skill)
    before = len(system.wire)
    empty = system.client.post('/agent/skills', json={'skills': []})
    assert empty.status_code == 200 and empty.json() == {'skills': {}}, empty.text
    assert not any(item['direction'] == 'adapter' and item['frame'].get('method') == 'skills.import_local'
                   for item in system.wire[before:])
    after = next(row for row in skill_rows(system) if row['skillId'] == skill)
    assert after == original
    steps.append({'expected': 'An empty supported import preserves the existing SDK installation',
                  'actual': {'unchanged': after['name'], 'importReceipt': empty.json()}})


def readiness_reports_pinned_sdk_while_configuration_is_fail_closed(system, steps):
    endpoint = '/agent/configuration/capabilities'
    response = system.client.get(endpoint)
    assert response.status_code == 200, response.text
    config = response.json()
    assert config['backendId'] == 'jiuwenswarm' and config['protocolVersion'] == 1, config
    sdk_root = Path(system.adapter_env['JIUWENSWARM_SRC'])
    actual_checkout = subprocess.check_output(['git', '-C', str(sdk_root), 'rev-parse', 'HEAD'],
                                              text=True, timeout=5).strip()
    assert config['baseline']['workswarmCommit'] == actual_checkout, config
    assert any('0006-run-model-binding' in patch for patch in config['baseline']['patches']), config
    assert config['control'] == {'conditionalWrite': False, 'idempotentOperations': False, 'queryOperation': False}, config
    assert config['runtime']['exactResume'] is False and config['runtime']['durableInterrupt'] is False, config
    assert config['settings'] == [] and config['unavailableReasons'], config
    health = system.client.get('/agent/info')
    assert health.status_code == 200 and health.json()['jiuwenswarm']['reachable'] is True, health.text
    steps.append({'expected': 'The pinned available SDK is observable without advertising unsupported writes and resumes',
                  'actual': {'baseline': config['baseline'], 'reachable': True, 'runtime': config['runtime']}})


def deployment_capabilities(system):
    response = system.client.get('/agent/configuration/capabilities')
    assert response.status_code == 200, response.text
    result = response.json()
    assert result['backendId'] == 'jiuwenswarm' and result['protocolVersion'] == 1, result
    assert result['settings'] == [] and result['unavailableReasons'], result
    assert set(result['control'].values()) == {False}, result
    assert set(result['runtime'].values()) == {False}, result
    return result['baseline']


def deployment_execution(system, label):
    state = system.task(label, request_overrides={'tools': []})
    assert system.finish(state)['status'] == 'completed'
    matches = [entry for entry in system.wire if entry['channel'] == 'gateway' and entry['direction'] == 'adapter'
               and entry['frame'].get('method') == 'chat.send' and entry['frame']['params']['query'] == state['spec']['prompt']]
    assert len(matches) == 1, matches


def set_deployment_source(system, source):
    if source is None:
        del system.adapter_env['JIUWENSWARM_SRC']
    else:
        system.adapter_env['JIUWENSWARM_SRC'] = str(source)
    system.restart_adapter()


def staged_deployment_evidence(system):
    live = Path(system.adapter_env['JIUWENSWARM_SRC'])
    staged = system.root / 'staged SDK receipt'
    staged.mkdir()
    receipt = '.sciencediscovery-patches.json'
    definition = json.loads((live / receipt).read_text(encoding='utf-8'))
    for filename in definition['files']:
        target = staged / filename
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(live / filename, target)
    shutil.copyfile(live / receipt, staged / receipt)
    return staged, definition, receipt


def deployment_without_source_is_available(system, steps):
    set_deployment_source(system, None)
    baseline = deployment_capabilities(system)
    assert baseline == {'workswarmCommit': None, 'coreCommit': None, 'patches': []}, baseline
    deployment_execution(system, 'owned-deployment-without-source')
    steps.append({'expected': 'An unset source path does not invent deployment metadata or change actual SDK admission',
                  'actual': {'baseline': baseline, 'gatewayChats': 1}})


def deployment_nested_path_is_not_checkout(system, steps):
    sdk = Path(system.adapter_env['JIUWENSWARM_SRC'])
    assert deployment_capabilities(system)['workswarmCommit'] is not None
    set_deployment_source(system, sdk / 'jiuwenswarm')
    baseline = deployment_capabilities(system)
    assert baseline == {'workswarmCommit': None, 'coreCommit': None, 'patches': []}, baseline
    deployment_execution(system, 'owned-deployment-nested-source')
    steps.append({'expected': 'Pointing at a real checkout subdirectory does not claim the parent checkout as the supplied root',
                  'actual': {'baseline': baseline, 'gatewayChats': 1}})


def deployment_wheel_receipt_reports_patches(system, steps):
    staged, definition, _ = staged_deployment_evidence(system)
    set_deployment_source(system, staged)
    baseline = deployment_capabilities(system)
    assert baseline == {'workswarmCommit': None, 'coreCommit': None, 'patches': sorted(definition['patches'])}, baseline
    deployment_execution(system, 'owned-deployment-wheel-receipt')
    steps.append({'expected': 'The staged release can prove verified patches without claiming Git checkout metadata',
                  'actual': {'verifiedPatches': len(baseline['patches']), 'gatewayChats': 1}})


def deployment_one_changed_file_invalidates_the_receipt(system, steps):
    staged, definition, _ = staged_deployment_evidence(system)
    set_deployment_source(system, staged)
    original = deployment_capabilities(system)
    entry = staged / next(iter(definition['files']))
    initial = entry.read_bytes()
    entry.write_bytes(initial + b'\n# owned partial packaging write\n')
    try:
        invalid = deployment_capabilities(system)
        assert invalid['patches'] == [], invalid
        deployment_execution(system, 'owned-deployment-unverified-receipt')
    finally:
        entry.write_bytes(initial)
    assert deployment_capabilities(system) == original
    steps.append({'expected': 'One changed staged file invalidates the receipt, and replacing the original bytes restores it without restarting',
                  'actual': {'whileChanged': invalid['patches'], 'afterRestore': len(original['patches']), 'gatewayChats': 1}})


def deployment_core_commit_never_enables_configuration_writes(system, steps):
    staged, definition, _ = staged_deployment_evidence(system)
    info = staged / '.venv/lib/python3.12/site-packages/openjiuwen-1.0.dist-info'
    info.mkdir(parents=True)
    (info / 'METADATA').write_text('Metadata-Version: 2.1\nName: openjiuwen\nVersion: 1.0\n', encoding='utf-8')
    commit = hashlib.sha1(b'owned fixture core revision').hexdigest()
    direct = info / 'direct_url.json'
    direct.write_text(json.dumps({'url': 'https://example.invalid/owned-core', 'vcs_info': {'vcs': 'git', 'commit_id': commit}}), encoding='utf-8')
    set_deployment_source(system, staged)
    baseline = deployment_capabilities(system)
    assert baseline['coreCommit'] == commit and baseline['patches'] == sorted(definition['patches']), baseline
    direct.write_text('{', encoding='utf-8')
    unreadable = deployment_capabilities(system)
    assert unreadable['coreCommit'] is None and unreadable['patches'] == baseline['patches'], unreadable
    deployment_execution(system, 'owned-deployment-core-metadata')
    steps.append({'expected': 'Recognized core revision metadata does not enable conditional writes or durable interrupts and unreadable metadata leaves patch evidence accurate',
                  'actual': {'validMetadata': baseline['coreCommit'], 'invalidMetadata': unreadable['coreCommit'], 'gatewayChats': 1}})


def boundary_records(path):
    return [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines()]


def boundary_trace_disabled_keeps_sdk_execution(system, steps):
    system.adapter_env.pop('SCIENCE_AGENT_BOUNDARY_TRACE')
    system.restart_adapter()
    deployment_execution(system, 'owned-tracing-disabled')
    assert not system.trace_file.exists()
    steps.append({'expected': 'Disabled boundary diagnostics never create the local trace during a real SDK chat',
                  'actual': {'traceCreated': False, 'gatewayChats': 1}})


def boundary_trace_matches_and_excludes_content(system, steps):
    label = 'owned-private-trace-fields'
    state = system.task(label, request_overrides={'prompt': 'Private calibration text α-TRACE-419'})
    assert system.finish(state)['status'] == 'completed'
    log = system.trace_file.read_text(encoding='utf-8')
    events = [row for row in boundary_records(system.trace_file) if row.get('run_id') == state['spec']['runId']]
    assert events[0]['event'] == 'run.started' and events[-1]['event'] == 'run.released', events
    assert events[-1]['status'] == 'completed' and events[-1]['terminal'] is True, events[-1]
    allowed = {'timestamp', 'event', 'run_id', 'agent_id', 'session_id', 'swarm_session', 'run_tag', 'request_id', 'connection',
               'tool', 'status', 'error_type', 'elapsed_ms', 'result_chars', 'tool_count', 'terminal', 'event_type', 'tool_call_id', 'attempt', 'http_status'}
    assert any(row['event'] == 'run.tools.registered' for row in events), events
    for row in events:
        if row['event'] in {'run.tools.registered', 'mcp.generation.interrupted'}:
            assert set(row) <= allowed | {'generation'}, row
            assert re.fullmatch(r'sci(?:[0-9]{10})?', row['generation']), row
        else:
            assert set(row) <= allowed, row
    assert state['spec']['prompt'] not in log and state['spec']['model']['apiKey'] not in log and state['spec']['bridge']['token'] not in log
    assert system.trace_file.stat().st_mode & 0o777 == 0o600
    assert len([call for call in system.bridge_calls if call['label'] == label]) == 1
    steps.append({'expected': 'The actual task and tool have one correlated metadata-only trace in a private log file',
                  'actual': {'records': len(events), 'mode': '0600', 'gatewayChats': 1}})


def boundary_trace_append_after_adapter_restart(system, steps):
    deployment_execution(system, 'owned-trace-before-restart')
    prior = system.trace_file.read_bytes()
    assert b'owned-run-owned-trace-before-restart' in prior
    system.restart_adapter()
    deployment_execution(system, 'owned-trace-after-restart')
    combined = system.trace_file.read_bytes()
    assert combined.startswith(prior)
    rows = boundary_records(system.trace_file)
    starts = [item['run_id'] for item in rows if item['event'] == 'run.started']
    terminals = [item['run_id'] for item in rows if item['event'] == 'run.released']
    expected = ['owned-run-owned-trace-before-restart', 'owned-run-owned-trace-after-restart']
    assert starts == terminals == expected, rows
    steps.append({'expected': 'A restarted Adapter appends independently identified chat evidence without replacing prior lines',
                  'actual': {'terminalRuns': terminals, 'gatewayChats': 2}})


def boundary_trace_io_failure_recovers_without_agent_restart(system, steps):
    blocker = system.root / 'not-a-log-directory'
    blocker.write_text('owned file occupying the diagnostic parent', encoding='utf-8')
    trace = blocker / 'boundary.jsonl'
    system.adapter_env['SCIENCE_AGENT_BOUNDARY_TRACE_FILE'] = str(trace)
    system.restart_adapter()
    deployment_execution(system, 'owned-trace-path-unavailable')
    assert not trace.exists()
    assert any('Boundary diagnostic write failed (details omitted)' in line for line in system.logs), system.logs[-15:]
    blocker.unlink()
    deployment_execution(system, 'owned-trace-path-restored')
    rows = boundary_records(trace)
    assert not any(row.get('run_id') == 'owned-run-owned-trace-path-unavailable' for row in rows)
    assert any(row.get('run_id') == 'owned-run-owned-trace-path-restored' and row['event'] == 'run.released' for row in rows)
    steps.append({'expected': 'Failure to open the local log leaves actual SDK execution intact and a repaired parent enables later diagnostics',
                  'actual': {'diagnosticRowsAfterRepair': len(rows), 'gatewayChats': 2}})


def sdk_permissions_file(system):
    return system.home / '.jiuwenswarm-instances/owned-st/config/config.yaml'


def sdk_persisted_permissions(system):
    return yaml.safe_load(sdk_permissions_file(system).read_text(encoding='utf-8'))['permissions']


def sdk_permission_batch_durable(system, steps):
    before = sdk_persisted_permissions(system)
    owned = {'owned_measure_read': 'ask', 'owned_log_read': 'deny', 'owned_result_view': 'allow'}
    update = system.rpc('permissions.tools.update', {'tools': owned})
    assert update['tools'] == {**(before.get('tools') or {}), **owned}, update
    system.restart_adapter()
    state = sdk_persisted_permissions(system)
    assert state == {**before, 'tools': update['tools']}, state
    assert system.rpc('permissions.tools.get')['tools'] == state['tools']
    steps.append({'expected': 'The real SDK keeps all three levels and unrelated permissions after Adapter restart', 'actual': owned})


def sdk_permission_batch_normalized(system, steps):
    initial = system.rpc('permissions.tools.get')['tools']
    owned = {'  owned_document_read  ': {'*': ' ASK '}, 'owned_summary_read': ' Deny '}
    update = system.rpc('permissions.tools.update', {'tools': owned})['tools']
    assert update == {**initial, 'owned_document_read': 'ask', 'owned_summary_read': 'deny'}, update
    assert sdk_persisted_permissions(system)['tools'] == update
    steps.append({'expected': 'A real management connection normalizes legacy and scalar rule values', 'actual': update})


def sdk_permission_repeat_update_skips_write(system, steps):
    body = {'tools': {'owned_stable_read': 'ask'}}
    first = system.rpc('permissions.tools.update', body)
    config = sdk_permissions_file(system)
    fingerprint = (config.stat().st_mtime_ns, config.read_bytes())
    assert system.rpc('permissions.tools.update', body) == first
    assert (config.stat().st_mtime_ns, config.read_bytes()) == fingerprint
    steps.append({'expected': 'Replaying an already applied management update gives the same receipt without rewriting YAML', 'actual': first})


def sdk_permission_repeat_delete_preserves_sibling(system, steps):
    original = system.rpc('permissions.tools.get')['tools']
    additions = {'owned_remove_read': 'deny', 'owned_keep_read': 'ask'}
    system.rpc('permissions.tools.update', {'tools': additions})
    body = {'tools': ['  owned_remove_read  ', 'owned_remove_read', 'owned_absent_read']}
    deleted = system.rpc('permissions.tools.delete', body)
    assert deleted['tools'] == {**original, 'owned_keep_read': 'ask'}, deleted
    config = sdk_permissions_file(system)
    fingerprint = (config.stat().st_mtime_ns, config.read_bytes())
    assert system.rpc('permissions.tools.delete', body) == deleted
    assert (config.stat().st_mtime_ns, config.read_bytes()) == fingerprint
    steps.append({'expected': 'A trimmed duplicate delete and retry preserve the independent permission and file bytes', 'actual': deleted})


def sdk_permission_bad_delete_is_atomic(system, steps):
    tool = 'owned_retire_target'
    system.rpc('permissions.tools.update', {'tools': {tool: 'deny'}})
    path = sdk_permissions_file(system)
    before = path.read_bytes()
    failure = system.rpc('permissions.tools.delete', {'tools': [tool, '  ']}, ok=False)
    assert failure['code'] == 'BAD_REQUEST' and 'non-empty tool names' in failure['error'], failure
    assert path.read_bytes() == before and sdk_persisted_permissions(system)['tools'][tool] == 'deny'
    assert tool not in system.rpc('permissions.tools.delete', {'tools': [tool]})['tools']
    steps.append({'expected': 'Malformed retirement does not partially remove the available rule', 'actual': failure['code']})


def sdk_permission_concurrent_retire_and_create(system, steps):
    first = {'owned_start_read': 'ask', 'owned_retire_read': 'deny'}
    original = system.rpc('permissions.tools.update', {'tools': first})['tools']
    with ThreadPoolExecutor(max_workers=2) as pool:
        delete = pool.submit(system.rpc, 'permissions.tools.delete', {'tools': ['owned_retire_read']})
        create = pool.submit(system.rpc, 'permissions.tools.update', {'tools': {'owned_new_read': 'ask'}})
        assert 'owned_retire_read' not in delete.result()['tools']
        assert create.result()['tools']['owned_new_read'] == 'ask'
    expected = {**original, 'owned_new_read': 'ask'}
    expected.pop('owned_retire_read')
    assert system.rpc('permissions.tools.get')['tools'] == expected
    assert sdk_persisted_permissions(system)['tools'] == expected
    steps.append({'expected': 'Two independent management connections keep both non-overlapping effects', 'actual': {'retired': True, 'added': True}})


def sdk_permission_adapter_generation_is_one_batch(system, steps):
    before = len(system.wire)
    tools = [{'name': name, 'description': 'Read owned fixture data', 'approval': approval,
              'inputSchema': {'type': 'object', 'properties': {'name': {'type': 'string'}, 'version': {'type': 'integer'}},
                              'required': ['name', 'version']}}
             for name, approval in [('read_artifact', 'ask'), ('lookup_record', 'allow'), ('owned_read_summary', 'ask')]]
    state = system.task('managed-permission-batch', request_overrides={'tools': tools})
    pending = wait(lambda: waiting_question(state) or state['error'])
    assert isinstance(pending, dict), pending
    updates = [entry['frame']['params']['tools'] for entry in system.wire[before:]
               if entry['direction'] == 'adapter' and entry['channel'] == 'management'
               and entry['frame'].get('method') == 'permissions.tools.update']
    assert len(updates) == 1 and len(updates[0]) == len(tools), updates
    assert all(any(name.endswith('_' + tool['name']) and level == tool['approval'] for name, level in updates[0].items())
               for tool in tools), updates
    assert all(sdk_persisted_permissions(system)['tools'][key] == value for key, value in updates[0].items())
    assert system.bridge_calls == []
    assert system.client.post('/agent/approvals/' + pending['id'], json={'decision': 'allow_once'}).status_code == 200
    outcome = system.finish(state)
    assert [item['label'] for item in system.bridge_calls] == ['managed-permission-batch']
    steps.append({'expected': 'Adapter publishes one permission batch before the actual SDK pauses the tool and the authorized run resumes',
                  'actual': {'registered': len(updates[0]), 'status': outcome['status']}})


def control_json(system, method, path, status=200, **options):
    response = system.control.request(method, path, **options)
    assert response.status_code == status, (method, path, status, response.text)
    return response.json()


def control_model(system, label, profile=None):
    base_url = f'http://127.0.0.1:{system.provider.server_port}/model/{label}/v1'
    return control_json(system, 'POST', '/api/models', 201, json={
        'name': profile or f'Owned Swarm model {label}', 'model': 'same-scientific-model',
        'apiVariant': 'openai', 'apiProtocol': 'openai-chat-completions', 'apiToken': f'owned-key-{label}', 'baseUrl': base_url,
    })


def control_project(system, label, model_label=None):
    model = control_model(system, model_label or label)
    project = control_json(system, 'POST', '/api/projects', 201, json={'name': f'Owned Swarm project {label}'})
    session = project['firstSession']['id']
    control_json(system, 'PATCH', f'/api/sessions/{session}', json={'title': f'Owned research {label}', 'modelId': model['id'],
                 'enabledConnectorIds': [], 'enabledSkillIds': [], 'skillSelectionMode': 'selected'})
    return project, session, model


def control_prompt(label, content):
    return f'Read the exact owned artifact for {label}. {content}'


def control_run(system, session, label, content, replies):
    prompt = control_prompt(label, content)
    system.model_replies[label] = list(replies)
    started = control_json(system, 'POST', f'/api/sessions/{session}/runs', 201, json={'content': prompt})
    settled = control_wait(system, session, started['id'])
    assert settled['status'] == 'completed', (settled, system.model_errors)
    assert not system.model_replies[label], system.model_replies[label]
    outgoing = control_chats(system, prompt)
    assert len(outgoing) == 1, outgoing
    return settled, prompt, outgoing[0]


def control_wait(system, session, identifier):
    def settled():
        current = control_json(system, 'GET', f'/api/sessions/{session}/runs/{identifier}')
        return current if current['status'] in {'completed', 'failed', 'cancelled', 'interrupted'} else None
    return wait(settled, 60)


def first_control_model_turns(system):
    for call in system.model_calls:
        if call['purpose'] == 'housekeeping' or not call['task_turn']:
            continue
        messages = call['body']['messages']
        index = next((i for i in range(len(messages) - 1, -1, -1) if messages[i]['role'] == 'user'), -1)
        if index >= 0 and not any(row['role'] in {'tool', 'assistant'} for row in messages[index + 1:]):
            yield messages[index]['content'], call['body']


def control_chats(system, prompt):
    if isinstance(system, HyperbotControl):
        return [body for content, body in first_control_model_turns(system) if prompt in str(content)]
    return [entry['frame']['params'] for entry in system.wire if entry['channel'] == 'gateway'
            and entry['direction'] == 'adapter' and entry['frame'].get('method') == 'chat.send'
            and (entry['frame'].get('params') or {}).get('query') == prompt]


def control_events(system, session, key):
    return control_json(system, 'GET', f'/api/sessions/{session}/runs/{key}/events')


def model_text(value):
    return {'role': 'assistant', 'content': value}, 'stop'


def model_tool(name, args, key):
    return {'role': 'assistant', 'tool_calls': [{'index': 0, 'id': key, 'type': 'function',
            'function': {'name': name, 'arguments': json.dumps(args)}}]}, 'tool_calls'


def assert_control_reply(system, session, prompt, answer):
    record = control_json(system, 'GET', f'/api/sessions/{session}')
    assert [(row['role'], row['content']) for row in record['messages']][-2:] == [('user', prompt), ('assistant', answer)], record['messages']


def swarm_control_text_and_events(system, steps):
    label = 'control-event-text'
    _, session, model = control_project(system, label)
    output = 'Owned validated results: 量测 β 🧪.'
    outcome, prompt, request = control_run(system, session, label, 'Record this multilingual calibration.', [model_text(output)])
    assert outcome['settingsSnapshot']['modelId'] == model['id']
    if isinstance(system, HyperbotControl):
        assert request['model'] == model['model'], request
    else:
        assert request.get('run_model'), request
    assert_control_reply(system, session, prompt, output)
    rows = control_events(system, session, outcome['id'])
    terminal = [row for row in rows if row['event']['type'] == 'run.completed']
    assert len(terminal) == 1 and terminal[0]['runId'] == outcome['id'], rows
    assert terminal[0]['event']['message']['content'] == output
    assert ''.join(row['event']['delta'] for row in rows if row['event']['type'] == 'assistant.delta') == output
    steps.append({'expected': 'Control stores Unicode text and one terminal event after the selected Agent answers',
                  'actual': {'agentBackend': system.control_backend, 'eventCount': len(rows), 'modelId': model['id']}})


def swarm_control_restart_replay(system, steps):
    label = 'control-restart-replay'
    _, session, _ = control_project(system, label)
    first, first_prompt, first_chat = control_run(system, session, label, 'Keep the protocol marker OMEGA-197.', [model_text('Retained OMEGA-197.')])
    events = control_events(system, session, first['id'])
    system.restart_control()
    assert control_events(system, session, first['id']) == events
    assert len(control_chats(system, first_prompt)) == 1
    _, _, new_chat = control_run(system, session, label, 'Recover the preceding marker.', [model_text('The marker is OMEGA-197.')])
    if isinstance(system, HyperbotControl):
        assert 'Retained OMEGA-197.' in json.dumps(new_chat['messages'])
    else:
        assert new_chat['session_id'] == first_chat['session_id'], (first_chat, new_chat)
    last = next(item['body'] for item in reversed(system.model_calls) if item['task_turn'])
    assert 'Keep the protocol marker OMEGA-197' in json.dumps(last['messages'])
    steps.append({'expected': 'Control restarts without replaying the historical run and the same actual SDK session supplies its context',
                  'actual': {'storedEventCount': len(events), 'historicalChatCount': 1}})


def swarm_control_package_restart_receipt(system, steps):
    label = 'control-package-restart'
    source, session, _ = control_project(system, label)
    answer = 'Measured 7.25 mL from the two calibration vials: 体积 β.'
    _, prompt, _ = control_run(system, session, label, 'Record and preserve the two calibration readings.', [model_text(answer)])
    source_route = f"/api/projects/{source['project']['id']}/research-package"
    exported = system.control.get(source_route, params={'sessionId': session, 'level': 'complete',
                                                       'includeFullTrajectory': '0', 'includeFullMemoryGraph': '0'})
    assert exported.status_code == 200, exported.text
    target = control_json(system, 'POST', '/api/projects', 201, json={'name': 'Owned import after Control process restart'})
    target_id = target['firstSession']['id']
    route = f"/api/projects/{target['project']['id']}/research-package"
    inspected = control_json(system, 'POST', f'{route}/inspect', content=exported.content)
    assert inspected['valid'] and inspected['packageChecksum']
    before = control_json(system, 'GET', f'/api/sessions/{target_id}')
    params = {'sessionId': target_id, 'inspectionChecksum': inspected['packageChecksum']}
    system.restart_control()
    refused = control_json(system, 'POST', f'{route}/import', 409, params=params, content=b'')
    assert 'upload it again' in refused['error'], refused
    assert control_json(system, 'GET', f'/api/sessions/{target_id}') == before
    imported = control_json(system, 'POST', f'{route}/import', 201, params={'sessionId': target_id}, content=exported.content)
    assert imported['importedSessionIds'] == [target_id]
    assert imported['sourcePackageChecksum'] == inspected['packageChecksum']
    assert_control_reply(system, target_id, prompt, answer)
    assert len(control_chats(system, prompt)) == 1
    steps.append({'expected': 'A real Control process restart loses the inspection receipt, and resending the archive restores the SDK transcript without replaying its turn',
                  'actual': {'importedSessions': len(imported['importedSessionIds']), 'sdkChats': 1}})


def swarm_control_sibling_context_isolation(system, steps):
    label = 'control-sibling-context'
    project, first, model = control_project(system, label)
    second = control_json(system, 'POST', f"/api/projects/{project['project']['id']}/sessions", 201,
                          json={'title': 'Owned independent context', 'modelId': model['id']})['id']
    _, _, left = control_run(system, first, label, 'Only this scope holds PRIVATE-CAL-820.', [model_text('Recorded the private marker.')])
    _, prompt, right = control_run(system, second, label, 'Check only this sibling context.', [model_text('Independent result.')])
    if isinstance(system, HyperbotControl):
        assert 'PRIVATE-CAL-820' in json.dumps(left['messages'])
        assert 'Recorded the private marker.' not in json.dumps(right['messages'])
        assert [row['content'] for row in control_json(system, 'GET', f'/api/sessions/{first}')['messages']][-1] == 'Recorded the private marker.'
    else:
        assert left['session_id'] != right['session_id'], (left, right)
    last = next(item['body'] for item in reversed(system.model_calls) if item['task_turn'])
    assert 'PRIVATE-CAL-820' not in json.dumps(last['messages'])
    assert_control_reply(system, second, prompt, 'Independent result.')
    steps.append({'expected': 'Sibling Control sessions use distinct real SDK sessions without inheriting their private dialogue', 'actual': {'isolated': True}})


def swarm_control_archive_resume(system, steps):
    label = 'control-archive-resume'
    _, session, _ = control_project(system, label)
    _, _, first_chat = control_run(system, session, label, 'Record the pre-archive batch.', [model_text('Pre-archive recorded.')])
    control_json(system, 'POST', f'/api/sessions/{session}/archive', json={})
    denied = control_json(system, 'POST', f'/api/sessions/{session}/runs', 409, json={'content': control_prompt(label, 'Keep archived work paused.')})
    assert 'archiv' in json.dumps(denied).lower()
    assert not control_chats(system, control_prompt(label, 'Keep archived work paused.'))
    control_json(system, 'POST', f'/api/sessions/{session}/restore', json={})
    _, prompt, active = control_run(system, session, label, 'Continue the restored batch.', [model_text('Restoration verified.')])
    if isinstance(system, HyperbotControl):
        assert 'Record the pre-archive batch.' in json.dumps(active['messages'])
        assert 'Pre-archive recorded.' in json.dumps(active['messages'])
    else:
        assert first_chat['session_id'] == active['session_id']
    assert_control_reply(system, session, prompt, 'Restoration verified.')
    steps.append({'expected': 'Archive refuses submission upstream, then restoration reuses the live SDK conversation', 'actual': {'refusalStatus': 409}})


def swarm_control_workspace_list(system, steps):
    label = 'control-workspace-list'
    _, session, _ = control_project(system, label)
    filename = 'owned-校准-measurements.txt'
    control_json(system, 'POST', f'/api/sessions/{session}/workspace/upload', 201,
                 files={'files': (filename, b'owned control workspace input', 'text/plain')})
    outcome, _, _ = control_run(system, session, label, 'Check the filenames available to this turn.', [
        model_tool('list_files', {}, 'owned-control-list-files'), model_text('The owned file was listed.'),
    ])
    model_requests = [item['body'] for item in system.model_calls if item['task_turn'] and item['label'] == label]
    assert any(filename in json.dumps(body['messages'], ensure_ascii=False) for body in model_requests)
    events = control_events(system, session, outcome['id'])
    assert any(row['event']['type'] == 'tool.completed' and row['event'].get('trace', {}).get('name') == 'list_files' for row in events), events
    steps.append({'expected': 'The actual SDK invokes the Control bridge and receives the uploaded Unicode filename', 'actual': {'filename': filename}})


def swarm_control_workspace_read(system, steps):
    label = 'control-workspace-read'
    _, session, _ = control_project(system, label)
    data = 'Owned atomic value Ω: 7611.'
    filename = 'owned-reading.txt'
    control_json(system, 'POST', f'/api/sessions/{session}/workspace/upload', 201,
                 files={'files': (filename, data.encode(), 'text/plain')})
    outcome, prompt, _ = control_run(system, session, label, 'Read the calibration value from the owned file.', [
        model_tool('read_file', {'path': filename}, 'owned-control-read-file'), model_text('Verified the stored calibration value.'),
    ])
    model_requests = [item['body'] for item in system.model_calls if item['task_turn'] and item['label'] == label]
    assert any(data in json.dumps(body['messages'], ensure_ascii=False) for body in model_requests)
    assert_control_reply(system, session, prompt, 'Verified the stored calibration value.')
    downloaded = system.control.get(f'/api/sessions/{session}/file', params={'path': filename})
    assert downloaded.status_code == 200 and downloaded.content == data.encode()
    assert any(row['event']['type'] == 'tool.completed' and row['event'].get('trace', {}).get('name') == 'read_file'
               for row in control_events(system, session, outcome['id']))
    steps.append({'expected': 'The tool executes via the Control bridge and returns the exact uploaded data to the actual SDK model',
                  'actual': {'file': filename, 'bytes': len(data.encode())}})


def swarm_control_model_switch(system, steps):
    original_label, next_label = 'control-model-first', 'control-model-next'
    _, session, original = control_project(system, original_label)
    next_model = control_model(system, next_label)
    first, _, _ = control_run(system, session, original_label, 'Store the initial model receipt.', [model_text('First provider result.')])
    control_json(system, 'PATCH', f'/api/sessions/{session}', json={'modelId': next_model['id']})
    second, _, _ = control_run(system, session, next_label, 'Use the revised model profile.', [model_text('Second provider result.')])
    earlier = control_json(system, 'GET', f"/api/sessions/{session}/runs/{first['id']}")
    assert earlier['settingsSnapshot']['modelId'] == original['id']
    assert second['settingsSnapshot']['modelId'] == next_model['id']
    assert [item['label'] for item in system.model_calls if item['task_turn']][-2:] == [original_label, next_label]
    steps.append({'expected': 'Two profiles with one public model ID stay distinct on the real SDK provider wire and in Run snapshots',
                  'actual': {'profiles': [original['id'], next_model['id']]}})


def swarm_control_legacy_sse(system, steps):
    label = 'control-compatibility-sse'
    _, session, _ = control_project(system, label)
    prompt = control_prompt(label, 'Use the compatibility message stream.')
    text = 'Actual SDK compatibility stream completed.'
    system.model_replies[label] = [model_text(text)]
    response = system.control.post(f'/api/sessions/{session}/messages', json={'content': prompt})
    assert response.status_code == 200 and response.headers['content-type'].startswith('text/event-stream'), response.text
    frames = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith('data: ')]
    assert len([frame for frame in frames if frame.get('type') == 'run.completed']) == 1, frames
    assert len(control_chats(system, prompt)) == 1
    assert_control_reply(system, session, prompt, text)
    assert any(text in json.dumps(frame) for frame in frames)
    steps.append({'expected': 'The compatibility message endpoint proxies a stream for one actual SDK Run and persists it',
                  'actual': {'contentType': response.headers['content-type'], 'frames': len(frames)}})


def control_held_run(system, session, label, content):
    prompt = control_prompt(label, content)
    entered, release = threading.Event(), threading.Event()
    system.held_prompts[label] = (entered, release)
    system.model_replies[label] = [model_text('The held sample is complete.')]
    run = control_json(system, 'POST', f'/api/sessions/{session}/runs', 201, json={'content': prompt})
    assert entered.wait(25), system.model_errors
    assert len(control_chats(system, prompt)) == 1
    return run, release


def swarm_control_queue_fifo(system, steps):
    label = 'control-queue-fifo'
    _, session, _ = control_project(system, label)
    held, release = control_held_run(system, session, label, 'Hold the first sample.')
    second_prompt = control_prompt(label, 'Process the second sample after the first.')
    third_prompt = control_prompt(label, 'Process the third sample after the second.')
    path = f'/api/sessions/{session}/runs'
    system.model_replies[label] = [model_text('Second sample complete.'), model_text('Third sample complete.')]
    second = control_json(system, 'POST', path, 201, json={'content': second_prompt})
    third = control_json(system, 'POST', path, 201, json={'content': third_prompt})
    assert [control_json(system, 'GET', f"{path}/{run['id']}")['status'] for run in [second, third]] == ['queued', 'queued']
    assert not control_chats(system, second_prompt) and not control_chats(system, third_prompt)
    release.set()
    assert [control_wait(system, session, run['id'])['status'] for run in [held, second, third]] == ['completed'] * 3
    if isinstance(system, HyperbotControl):
        dispatches = [str(content) for content, _ in first_control_model_turns(system)]
        assert len(dispatches) == 3 and second_prompt in dispatches[1] and third_prompt in dispatches[2], dispatches
    else:
        dispatches = [row['frame']['params']['query'] for row in system.wire if row['channel'] == 'gateway'
                      and row['direction'] == 'adapter' and row['frame'].get('method') == 'chat.send']
        assert dispatches[-2:] == [second_prompt, third_prompt]
    assert_control_reply(system, session, third_prompt, 'Third sample complete.')
    steps.append({'expected': 'Queued runs enter the SDK in submission order after the active run ends', 'actual': {'completed': 3}})


def swarm_control_cancel_queued(system, steps):
    label = 'control-cancel-queued'
    _, session, _ = control_project(system, label)
    held, release = control_held_run(system, session, label, 'Keep this active sample running.')
    discarded = control_prompt(label, 'Remove only this queued sample.')
    path = f'/api/sessions/{session}/runs'
    queued = control_json(system, 'POST', path, 201, json={'content': discarded})
    cancelled = control_json(system, 'POST', f"{path}/{queued['id']}/cancel", json={})
    assert cancelled['status'] == 'cancelled'
    assert control_json(system, 'GET', f"{path}/{held['id']}")['status'] == 'running'
    release.set()
    assert control_wait(system, session, held['id'])['status'] == 'completed'
    assert not control_chats(system, discarded)
    rows = control_events(system, session, queued['id'])
    assert len([row for row in rows if row['event']['type'] == 'run.cancelled']) == 1, rows
    control_json(system, 'POST', f"{path}/{queued['id']}/cancel", json={})
    assert control_events(system, session, queued['id']) == rows
    steps.append({'expected': 'Cancelling a queued run cancels only that run and emits one durable cancellation', 'actual': {'status': cancelled['status']}})


def swarm_control_queued_model_snapshot(system, steps):
    old_label, new_label = 'control-queue-model-first', 'control-queue-model-next'
    _, session, first_model = control_project(system, old_label)
    second_model = control_model(system, new_label)
    held, release = control_held_run(system, session, old_label, 'Hold dispatch while changing the profile.')
    prompt = control_prompt(old_label, 'Use the model selected when this sample was queued.')
    system.model_replies[old_label] = [model_text('Original queued model answered.')]
    queued = control_json(system, 'POST', f'/api/sessions/{session}/runs', 201, json={'content': prompt})
    control_json(system, 'PATCH', f'/api/sessions/{session}', json={'modelId': second_model['id']})
    release.set()
    assert control_wait(system, session, held['id'])['status'] == 'completed'
    completed = control_wait(system, session, queued['id'])
    assert completed['status'] == 'completed' and completed['settingsSnapshot']['modelId'] == first_model['id'], completed
    assert len(control_chats(system, prompt)) == 1
    assert_control_reply(system, session, prompt, 'Original queued model answered.')
    assert not [call for call in system.model_calls if call['label'] == new_label and call['task_turn']]
    steps.append({'expected': 'A queued run uses its admitted model snapshot while the Session gets a new default', 'actual': {'modelId': first_model['id']}})


def swarm_control_active_archive_gate(system, steps):
    label = 'control-active-archive'
    _, session, _ = control_project(system, label)
    held, release = control_held_run(system, session, label, 'Keep the current result in flight.')
    path = f'/api/sessions/{session}'
    denial = control_json(system, 'POST', f'{path}/archive', 409, json={})
    assert 'active run' in json.dumps(denial)
    assert not control_json(system, 'GET', path).get('archivedAt')
    release.set()
    assert control_wait(system, session, held['id'])['status'] == 'completed'
    control_json(system, 'POST', f'{path}/archive', json={})
    assert control_json(system, 'GET', path)['archivedAt']
    assert_control_reply(system, session, control_prompt(label, 'Keep the current result in flight.'), 'The held sample is complete.')
    steps.append({'expected': 'Active SDK execution blocks archive until the result is committed', 'actual': {'initialStatus': 409}})


def swarm_control_active_delete_gate(system, steps):
    label = 'control-active-delete'
    _, session, _ = control_project(system, label)
    held, release = control_held_run(system, session, label, 'Commit before deleting the owned conversation.')
    path = f'/api/sessions/{session}'
    body = {'confirmationId': session}
    denial = control_json(system, 'DELETE', path, 409, json=body)
    assert 'active run' in json.dumps(denial)
    assert control_json(system, 'GET', f"{path}/runs/{held['id']}")['status'] == 'running'
    release.set()
    assert control_wait(system, session, held['id'])['status'] == 'completed'
    assert control_json(system, 'DELETE', path, json=body) == {'deleted': session}
    control_json(system, 'GET', f"{path}/runs/{held['id']}/events", 404)
    steps.append({'expected': 'Normal deletion is gated while actual SDK execution is active, and confirmed deletion retires its durable run', 'actual': {'initialStatus': 409, 'finalStatus': 404}})


def swarm_control_current_stop_replay(system, steps):
    label = 'control-current-stop'
    _, session, _ = control_project(system, label)
    held, release = control_held_run(system, session, label, 'Cancel this active calculation.')
    path = f'/api/sessions/{session}/runs'
    accepted = control_json(system, 'POST', f'{path}/current/cancel', json={})
    assert accepted == {'cancelled': True, 'runId': held['id'], 'sessionId': session}
    release.set()
    assert control_wait(system, session, held['id'])['status'] == 'cancelled'
    terminal = [row for row in control_events(system, session, held['id']) if row['event']['type'] == 'run.status'
                and row['event']['status'] == 'cancelled']
    assert len(terminal) == 1, terminal
    idle = control_json(system, 'POST', f'{path}/current/cancel', json={})
    assert idle == {'cancelled': False, 'sessionId': session}
    assert terminal == [row for row in control_events(system, session, held['id']) if row['event']['type'] == 'run.status'
                        and row['event']['status'] == 'cancelled']
    steps.append({'expected': 'Current Stop acknowledges one active SDK run, then reports idle without a second terminal event', 'actual': {'runId': held['id'], 'replay': idle}})


def swarm_control_whitespace_no_dispatch(system, steps):
    label = 'control-whitespace'
    _, session, _ = control_project(system, label)
    path = f'/api/sessions/{session}/runs'
    before = len(system.model_calls) if isinstance(system, HyperbotControl) else len(system.wire)
    denied = control_json(system, 'POST', path, 400, json={'content': '\t\r\n  '})
    assert 'Message content is required' in json.dumps(denied)
    assert control_json(system, 'GET', path) == []
    if isinstance(system, HyperbotControl):
        assert len(system.model_calls) == before
    else:
        assert not any(row['frame'].get('method') == 'chat.send' for row in system.wire[before:])
    _, prompt, _ = control_run(system, session, label, 'Replace the empty submission with a sample.', [model_text('Corrected submission accepted.')])
    assert_control_reply(system, session, prompt, 'Corrected submission accepted.')
    steps.append({'expected': 'Blank submission creates no run or SDK turn, and the corrected message is accepted', 'actual': {'rejectionStatus': 400}})


def swarm_control_cross_session_run_receipt(system, steps):
    label = 'control-event-ownership'
    project, session, model = control_project(system, label)
    sibling = control_json(system, 'POST', f"/api/projects/{project['project']['id']}/sessions", 201,
                           json={'title': 'Separate measurement receipt', 'modelId': model['id']})['id']
    run, _, _ = control_run(system, session, label, 'Record the event journal owner.', [model_text('Receipt belongs to the original Session.')])
    path = f"/api/sessions/{sibling}/runs/{run['id']}"
    original = control_events(system, session, run['id'])
    assert any(row['event']['type'] == 'run.completed' for row in original)
    for suffix in ['', '/events']:
        control_json(system, 'GET', f'{path}{suffix}', 404)
    control_json(system, 'POST', f'{path}/cancel', 404, json={})
    assert control_events(system, session, run['id']) == original
    steps.append({'expected': 'Actual SDK run and event receipts can only be read or cancelled through their owning Session', 'actual': {'eventCount': len(original)}})


def todo_item(identifier, content, status='pending'):
    return {'id': identifier, 'content': content, 'activeForm': f'Processing {identifier}',
            'description': f'Owned step {identifier}', 'status': status}


def todo_case(system, suffix, action_calls, initial=None):
    label = f'control-todo-{suffix}'
    project, session, _ = control_project(system, label)
    if initial is None:
        initial = [todo_item('measure', 'Measure 体积'), todo_item('record', 'Record β')]
    calls = [('todo_create', {'tasks': initial}), *action_calls]
    answer = 'Owned plan changes recorded.'
    run, prompt, _ = control_run(system, session, label, 'Carry out the owned checklist.', [
        *(model_tool(name, arguments, f'todo-{index}') for index, (name, arguments) in enumerate(calls)),
        model_text(answer),
    ])
    provider = [item['body'] for item in system.model_calls if item['task_turn'] and item['label'] == label
                and item['purpose'] != 'housekeeping']
    assert provider, system.model_errors
    offered = {tool['function']['name'] for tool in provider[0]['tools']}
    assert {'todo_create', 'todo_modify', 'todo_list', 'todo_get'}.issubset(offered) and 'update_plan' not in offered
    rows = control_events(system, session, run['id'])
    assert_control_reply(system, session, prompt, answer)
    return project['project']['id'], session, run['id'], rows, provider[-1]['messages']


def todo_plans(rows):
    return [[(item['step'], item['status']) for item in row['event']['plan']['items']]
            for row in rows if row['event']['type'] == 'plan.updated']


def todo_bridge(system, project, session, run):
    return control_json(system, 'POST', f'/api/projects/{project}/plugins/bridge',
                        params={'sessionId': session}, json={'apiVersion': 1, 'scope': {'projectId': project, 'sessionId': session},
                        'pluginId': 'plan', 'kind': 'query', 'method': 'state', 'input': {'runId': run}})['result']


def swarm_control_todo_create_and_replay(system, steps):
    project, session, run, rows, _ = todo_case(system, 'create', [])
    assert todo_plans(rows) == [[('Measure 体积', 'in_progress'), ('Record β', 'pending')]], rows
    before = todo_bridge(system, project, session, run)
    assert len(before) == 1 and before[0]['type'] == 'plan.updated', before
    system.restart_control()
    assert todo_bridge(system, project, session, run) == before
    assert todo_plans(control_events(system, session, run)) == todo_plans(rows)
    steps.append({'expected': 'The SDK todo creation publishes an ordered Unicode plan with durable bridge replay', 'actual': {'snapshots': len(before)}})


def swarm_control_todo_update_handoff(system, steps):
    _, _, _, rows, messages = todo_case(system, 'update', [('todo_modify', {'action': 'update', 'todos': [
        {'id': 'measure', 'status': 'completed'}, {'id': 'record', 'status': 'in_progress'},
    ]})])
    assert todo_plans(rows)[-1] == [('Measure 体积', 'completed'), ('Record β', 'in_progress')], rows
    assert 'Successfully updated 2 task(s)' in json.dumps(messages)
    steps.append({'expected': 'One SDK batch changes the completed step and the next active step in the same snapshot', 'actual': {'snapshots': len(todo_plans(rows))}})


def swarm_control_todo_cancel_projection(system, steps):
    _, _, _, rows, messages = todo_case(system, 'cancel', [
        ('todo_modify', {'action': 'cancel', 'ids': ['record']}), ('todo_get', {'id': 'record'}),
    ])
    assert todo_plans(rows)[-1] == [('Measure 体积', 'in_progress')], rows
    result = [message for message in messages if message.get('role') == 'tool' and message.get('tool_call_id') == 'todo-2']
    assert len(result) == 1 and 'cancelled' in result[0]['content'] and 'record' in result[0]['content'], result
    steps.append({'expected': 'A cancelled SDK task stays visible to todo_get and is omitted from the Control plan', 'actual': {'visible': todo_plans(rows)[-1]}})


def swarm_control_todo_delete_last(system, steps):
    _, _, _, rows, messages = todo_case(system, 'delete', [
        ('todo_modify', {'action': 'delete', 'ids': ['measure', 'record']}), ('todo_list', {}),
    ])
    assert todo_plans(rows)[-1] == [], rows
    assert 'Successfully deleted 2 task(s)' in json.dumps(messages)
    steps.append({'expected': 'Deleting the last SDK tasks emits an explicit empty plan snapshot', 'actual': {'snapshots': len(todo_plans(rows))}})


def swarm_control_todo_append_order(system, steps):
    _, _, _, rows, messages = todo_case(system, 'append', [('todo_modify', {'action': 'append', 'todos': [
        todo_item('review', 'Review the calculation'), todo_item('publish', 'Publish the summary'),
    ]})])
    assert [item[0] for item in todo_plans(rows)[-1]] == ['Measure 体积', 'Record β', 'Review the calculation', 'Publish the summary'], rows
    assert 'Successfully appended 2 task(s)' in json.dumps(messages)
    steps.append({'expected': 'Appended SDK tasks keep batch order and follow the existing pending item', 'actual': {'steps': 4}})


def swarm_control_todo_insert_before(system, steps):
    _, _, _, rows, messages = todo_case(system, 'insert-before', [('todo_modify', {'action': 'insert_before',
        'todo_data': {'target_id': 'record', 'items': [todo_item('check', 'Check the reading')]}})])
    assert [item[0] for item in todo_plans(rows)[-1]] == ['Measure 体积', 'Check the reading', 'Record β'], rows
    assert 'before target task' in json.dumps(messages)
    steps.append({'expected': 'Insertion before a pending SDK item preserves the first active item and moves the target down', 'actual': {'steps': 3}})


def swarm_control_todo_insert_after(system, steps):
    _, _, _, rows, messages = todo_case(system, 'insert-after', [('todo_modify', {'action': 'insert_after',
        'todo_data': {'target_id': 'record', 'items': [todo_item('check', 'Check the recorded value')]}})])
    assert [item[0] for item in todo_plans(rows)[-1]] == ['Measure 体积', 'Record β', 'Check the recorded value'], rows
    assert 'after target task' in json.dumps(messages)
    steps.append({'expected': 'Insertion after the final SDK item keeps the target in place and adds the new item last', 'actual': {'steps': 3}})


def swarm_control_todo_update_atomic(system, steps):
    _, _, _, rows, messages = todo_case(system, 'update-refusal', [
        ('todo_modify', {'action': 'update', 'todos': [{'id': 'measure', 'content': 'Do not persist this change'}, {'id': 'absent', 'status': 'completed'}]}),
        ('todo_get', {'id': 'measure'}),
    ])
    snapshots = todo_plans(rows)
    assert snapshots and all(plan == [('Measure 体积', 'in_progress'), ('Record β', 'pending')] for plan in snapshots), snapshots
    tool = {message.get('tool_call_id'): message['content'] for message in messages if message.get('role') == 'tool'}
    assert 'not found' in tool['todo-1'] and 'absent' in tool['todo-1']
    assert 'Measure 体积' in tool['todo-2'] and 'Do not persist' not in tool['todo-2']
    steps.append({'expected': 'A missing item aborts a mixed SDK update without changing an earlier valid row', 'actual': {'snapshots': len(snapshots)}})


def sdk_history(system, session, page, *, web=False, subagent=None):
    """Read the real SDK gateway's history stream as a newly attached client."""
    request_id = f'owned-history-{uuid4().hex}'
    endpoint = f'ws://127.0.0.1:{system.web_port}/ws' if web else f'ws://127.0.0.1:{system.gateway_port}/tui'
    params = {'session_id': session, 'page_idx': page}
    if subagent is not None:
        params['subagent_id'] = subagent

    async def ask():
        received = []
        async with asyncio.timeout(30):
            async with websockets.connect(endpoint, proxy=None) as connection:
                assert json.loads(await connection.recv())['event'] == 'connection.ack'
                await connection.send(json.dumps({
                    'type': 'req', 'id': request_id, 'method': 'history.get', 'is_stream': True,
                    'params': params,
                }))
                while True:
                    frame = json.loads(await connection.recv())
                    if frame.get('type') == 'res' and frame.get('id') == request_id:
                        assert frame.get('ok'), frame
                    event = frame.get('event')
                    content = frame.get('payload') or {}
                    if web:
                        if event not in {'history.message', 'todo.updated', 'chat.error'} or content.get('session_id') != session:
                            continue
                    elif frame.get('stream_request_id') != request_id:
                        continue
                    received.append((event, content))
                    if event == 'chat.error' or (event == 'history.message' and content.get('status') == 'done'):
                        return received
        return received

    return asyncio.run(ask())


def history_todo_snapshot(frames, session):
    snapshots = [value for name, value in frames if name == 'todo.updated']
    assert len(snapshots) == 1, frames
    assert snapshots[0].get('session_id') == session, snapshots
    assert frames[-1][0] == 'history.message' and frames[-1][1].get('status') == 'done', frames
    return snapshots[0]['todos']


def swarm_control_sdk_history_plan(system, steps):
    _, session, _, _, _ = todo_case(system, 'history-plan', [])
    frames = sdk_history(system, session, 1)
    todos = history_todo_snapshot(frames, session)
    assert [(item['id'], item['content']) for item in todos] == [
        ('measure', 'Measure 体积'), ('record', 'Record β')], frames
    assert any(name == 'history.message' and 'Owned plan changes recorded' in json.dumps(content)
               for name, content in frames[:-1]), frames
    steps.append({'expected': 'The newly attached gateway reader gets both owned transcript and Unicode plan before history completion',
                  'actual': {'page': 1, 'taskIds': [item['id'] for item in todos]}})


def swarm_control_sdk_history_after_delete(system, steps):
    _, session, _, _, _ = todo_case(system, 'history-delete', [('todo_modify', {
        'action': 'delete', 'ids': ['measure', 'record'],
    })])
    system.restart_adapter()
    frames = sdk_history(system, session, 1)
    assert history_todo_snapshot(frames, session) == [], frames
    assert any(name == 'history.message' and content.get('message') for name, content in frames), frames
    steps.append({'expected': 'The first history page after Adapter restart still carries an explicit empty snapshot for a deleted plan',
                  'actual': {'page': 1, 'tasks': 0}})


def swarm_control_sdk_history_bad_page(system, steps):
    _, session, _, _, _ = todo_case(system, 'history-page', [])
    missing = sdk_history(system, session, 500)
    assert missing[-1][0] == 'chat.error', missing
    assert 'page_idx' in str(missing[-1][1].get('error')), missing
    assert all(name != 'todo.updated' for name, _ in missing), missing
    valid = sdk_history(system, session, 1)
    assert [item['id'] for item in history_todo_snapshot(valid, session)] == ['measure', 'record'], valid
    steps.append({'expected': 'An invalid history page returns a terminal diagnostic without emitting a false plan snapshot',
                  'actual': {'invalidPage': 500, 'validPage': 1}})


def swarm_control_sdk_history_next_page(system, steps):
    suffix = 'history-paginated'
    _, session, _, _, _ = todo_case(system, suffix, [])
    label = f'control-todo-{suffix}'
    # Each submitted and completed turn gives this history two more restorable
    # records. Build a real second page across the SDK's 50-record page size.
    for index in range(26):
        control_run(system, session, label, f'Specimen record {index:02d}.', [model_text(f'Measured specimen {index:02d}.')])
    first = sdk_history(system, session, 1)
    second = sdk_history(system, session, 2)
    assert [item['id'] for item in history_todo_snapshot(first, session)] == ['measure', 'record'], first
    assert second[-1][0] == 'history.message' and second[-1][1].get('status') == 'done', second
    assert second[-1][1].get('page_idx') == 2 and second[-1][1].get('total_pages') >= 2, second
    assert any(name == 'history.message' and data.get('message') for name, data in second), second
    assert all(name != 'todo.updated' for name, _ in second), second
    steps.append({'expected': 'A valid later page delivers older history without re-flashing the first-page plan',
                  'actual': {'pages': second[-1][1]['total_pages'], 'pageTwoFrames': len(second)}})


def record_long_sdk_reply(system):
    label = 'control-history-fragments'
    _, session, _ = control_project(system, label)
    text = 'Calibration readings follow.\n' + '体积🧪 β\n' * 7500 + 'Final calibration record.'
    run, _, chat = control_run(system, session, label, 'Retain the full Unicode calibration report.', [model_text(text)])
    assert chat['session_id'] == session
    rows = control_events(system, session, run['id'])
    terminal = [row['event']['message']['content'] for row in rows if row['event']['type'] == 'run.completed']
    assert terminal == [text]
    return session, text


def history_final_records(frames):
    return [payload['message'] for event, payload in frames if event == 'history.message'
            and payload.get('message', {}).get('event_type') == 'chat.final']


def swarm_control_sdk_history_text_fragments(system, steps):
    session, text = record_long_sdk_reply(system)
    frames = sdk_history(system, session, 1, web=True)
    parts = history_final_records(frames)
    assert len(parts) > 1 and all('_part' in part for part in parts), [len(str(part)) for part in parts]
    assert len({part['_part']['record_id'] for part in parts}) == 1
    assert [part['_part']['part_idx'] for part in parts] == list(range(len(parts)))
    assert all(part['_part']['total_parts'] == len(parts) for part in parts)
    assert ''.join(part['content'] for part in parts) == text
    assert history_todo_snapshot(frames, session) == []
    steps.append({'expected': 'The Web history channel supplies every ordered fragment needed to reconstruct a long Unicode reply',
                  'actual': {'parts': len(parts), 'replyBytes': len(text.encode())}})


def swarm_control_sdk_history_tui_limit(system, steps):
    session, text = record_long_sdk_reply(system)
    frames = sdk_history(system, session, 1)
    records = history_final_records(frames)
    assert len(records) == 1 and '_part' not in records[0], [len(str(record)) for record in records]
    reply = records[0]['content']
    prefix, suffix = reply.rsplit(' [truncated]', 1)
    assert suffix == '' and text.startswith(prefix) and len(prefix) < len(text)
    assert history_todo_snapshot(frames, session) == []
    steps.append({'expected': 'The TUI channel keeps its bounded single-record reply and completes history normally',
                  'actual': {'recordCount': len(records), 'returnedBytes': len(reply.encode())}})


def swarm_control_sdk_history_missing_subagent(system, steps):
    _, session, _, _, _ = todo_case(system, 'history-empty-child', [])
    frames = sdk_history(system, session, 1, subagent='owned-missing-member')
    assert history_final_records(frames) == []
    assert frames[-1][1].get('subagent_id') == 'owned-missing-member', frames
    assert frames[-1][1].get('total_pages') == 1, frames
    assert [item['id'] for item in history_todo_snapshot(frames, session)] == ['measure', 'record']
    leader = sdk_history(system, session, 1)
    assert history_final_records(leader) and leader[-1][1].get('subagent_id') == '', leader
    steps.append({'expected': 'The child history of an existing Session returns an empty routed receipt without substituting the leader transcript',
                  'actual': {'childRecords': 0, 'leaderReplies': len(history_final_records(leader))}})


class OwnedMarketplace:
    skill = 'owned-market-calibration'
    asset = f'methodology/calibration/{skill}'
    resource = 'references/coefficient.txt'

    def __init__(self):
        self.releases = {}
        self.downloads = []
        self.corrupt = False
        self.publish('v1', 'Retain CAL-SKILL-17 for the calibration ledger.', 'Precision β is 0.011.')

    def publish(self, version, instruction, resource):
        with BytesIO() as archive:
            with ZipFile(archive, 'w') as package:
                package.writestr('SKILL.md', f'---\nname: {self.skill}\ndescription: Owned calibration method.\n---\n\n{instruction}\n')
                package.writestr(self.resource, resource)
            data = archive.getvalue()
        self.releases[version] = data
        self.listing = {'id': self.asset, 'kind': 'skill', 'name': self.skill, 'version': version,
                        'download': {'sha256': hashlib.sha256(data).hexdigest(), 'size': len(data)}}

    def read(self, request):
        if request.path == '/api/v1/catalog':
            return 'application/json', json.dumps({'schemaVersion': 1, 'assets': [self.listing]}).encode()
        if request.path == f'/api/v1/artifacts/{quote(self.asset, safe="")}/content':
            version = parse_qs(request.query).get('version', [None])[0]
            self.downloads.append(version)
            content = self.releases.get(version)
            if content:
                return 'application/octet-stream', b'Owned damaged response' if self.corrupt else content
        return None


def marketplace_catalog(system):
    return control_json(system, 'GET', '/api/skill-marketplace/catalog', params={'refresh': 'wait'})


def marketplace_install(system, snapshot=None, status=201, **options):
    body = {'assetId': system.marketplace.asset, 'snapshotId': snapshot or marketplace_catalog(system)['snapshotId'], **options}
    return control_json(system, 'POST', '/api/skill-marketplace/install', status, json=body)


def marketplace_control(system, label):
    system.marketplace = OwnedMarketplace()
    system.start_control()
    _, session, _ = control_project(system, label)
    return session


def marketplace_select(system, session):
    return control_json(system, 'PATCH', f'/api/sessions/{session}', json={'enabledSkillIds': [system.marketplace.skill]})


def marketplace_sdk_entry(system):
    result = control_json(system, 'GET', '/api/jiuwenswarm/skills')
    assert result['backend'] == 'jiuwenswarm'
    return next((skill for skill in result['skills'] if skill.get('skillId') == system.marketplace.skill), None)


def marketplace_skill_result(system, session, label, note, *, path=None):
    args = {'skill_name': system.marketplace.skill}
    if path:
        args['relative_file_path'] = path
    key = 'owned-skill-' + uuid4().hex
    run, _, _ = control_run(system, session, label, note, [model_tool('skill_tool', args, key), model_text('Calibration instructions were read.')])
    provider = next(item for item in reversed(system.model_calls) if item['label'] == label and item['task_turn']
                    and item['purpose'] != 'housekeeping')
    results = [item['content'] for item in provider['body']['messages'] if item.get('role') == 'tool' and item.get('tool_call_id') == key]
    assert len(results) == 1, provider['body']['messages']
    receipts = [row for row in control_events(system, session, run['id']) if row['event']['type'] == 'tool.completed'
                and row['event'].get('trace', {}).get('name') == 'skill_tool']
    assert len(receipts) == 1, receipts
    return results[0]


def swarm_control_market_install(system, steps):
    label = 'control-market-first'
    session = marketplace_control(system, label)
    installed = marketplace_install(system)
    assert installed['status'] == 'imported'
    assert marketplace_sdk_entry(system) is None
    marketplace_select(system, session)
    text = marketplace_skill_result(system, session, label, 'Use the newly installed calibration instruction.')
    assert 'CAL-SKILL-17' in text
    skill = marketplace_sdk_entry(system)
    assert skill and skill['source'] == 'sciencediscovery' and skill['enabled']
    assert system.marketplace.downloads == ['v1']
    steps.append({'expected': 'A Marketplace install writes the local package and the first selected run loads it in the actual SDK', 'actual': {'skill': skill['skillId']}})


def swarm_control_market_update(system, steps):
    label = 'control-market-update'
    session = marketplace_control(system, label)
    first = marketplace_install(system)
    marketplace_select(system, session)
    original = marketplace_skill_result(system, session, label, 'Read the first Marketplace release.')
    system.marketplace.publish('v2', 'Calibrate against the updated CAL-SKILL-39.', 'Precision β is 0.025.')
    second = marketplace_install(system)
    current = marketplace_skill_result(system, session, label, 'Read the updated Marketplace release.')
    assert first['status'] == 'imported' and second['status'] == 'updated'
    assert 'CAL-SKILL-17' in original and 'CAL-SKILL-39' in current and 'CAL-SKILL-17' not in current
    assert system.marketplace.downloads == ['v1', 'v2']
    steps.append({'expected': 'The next SDK run imports the revised Marketplace bytes without serving the previous instruction', 'actual': {'releases': system.marketplace.downloads}})


def swarm_control_market_resource(system, steps):
    label = 'control-market-resource'
    session = marketplace_control(system, label)
    marketplace_install(system)
    marketplace_select(system, session)
    result = marketplace_skill_result(system, session, label, 'Read the nested calibration coefficient.', path=system.marketplace.resource)
    assert 'Precision β is 0.011.' in result
    assert 'CAL-SKILL-17' not in result
    assert marketplace_sdk_entry(system)['enabled'] is True
    steps.append({'expected': 'An SDK skill_tool call can load the installed Marketplace archive resource by its relative path', 'actual': {'resource': system.marketplace.resource}})


def swarm_control_market_unselected(system, steps):
    label = 'control-market-scope'
    session = marketplace_control(system, label)
    marketplace_install(system)
    control_run(system, session, label, 'Check the unselected installation.', [model_text('Only selected skills are active.')])
    assert marketplace_sdk_entry(system) is None
    marketplace_select(system, session)
    result = marketplace_skill_result(system, session, label, 'Load the package after selecting it for this Session.')
    assert 'CAL-SKILL-17' in result
    assert marketplace_sdk_entry(system)['enabled'] is True
    steps.append({'expected': 'The first run does not stage an unselected local skill. Selecting it makes the SDK install and read it.', 'actual': {'selected': system.marketplace.skill}})


def swarm_control_market_restart(system, steps):
    label = 'control-market-restart'
    session = marketplace_control(system, label)
    marketplace_install(system)
    marketplace_select(system, session)
    first = marketplace_skill_result(system, session, label, 'Read the staged instructions before restarting.')
    installed = marketplace_sdk_entry(system)
    system.restart_control()
    second = marketplace_skill_result(system, session, label, 'Read the staged instructions after restarting.')
    assert 'CAL-SKILL-17' in first and 'CAL-SKILL-17' in second
    assert marketplace_sdk_entry(system) == installed
    assert system.marketplace.downloads == ['v1']
    steps.append({'expected': 'Control restart preserves the Marketplace selection and SDK catalog identity without fetching the package again', 'actual': {'downloads': system.marketplace.downloads}})


def swarm_control_market_corruption(system, steps):
    label = 'control-market-corruption'
    session = marketplace_control(system, label)
    snapshot = marketplace_catalog(system)['snapshotId']
    system.marketplace.corrupt = True
    refusal = control_json(system, 'POST', '/api/skill-marketplace/install', 409,
                           json={'assetId': system.marketplace.asset, 'snapshotId': snapshot})
    assert refusal['code'] == 'SKILL_HUB_CONTENT_CHANGED' and 'sha256' in refusal['error'], refusal
    assert system.control.get(f'/api/skills/{system.marketplace.skill}').status_code == 404
    assert marketplace_sdk_entry(system) is None
    system.marketplace.corrupt = False
    assert marketplace_install(system, snapshot)['status'] == 'imported'
    marketplace_select(system, session)
    result = marketplace_skill_result(system, session, label, 'Load the corrected package from the same approved release.')
    assert 'CAL-SKILL-17' in result
    assert system.marketplace.downloads == ['v1', 'v1']
    steps.append({'expected': 'Bad Marketplace bytes do not create a local or SDK skill. Corrected bytes from the same release can be loaded.', 'actual': {'rejectionCode': refusal['code']}})


def sdk_cron(system, operation, params=None, *, ok=True):
    return system.rpc(f'cron.job.{operation}', params, ok=ok, tui=True)


def create_sdk_cron(system, **changes):
    parameters = {
        'name': 'Calibrate observation notebook',
        'description': 'Save the next verified notebook measurement.',
        'cron_expr': '15 8 * * *',
        'timezone': 'UTC',
        'targets': 'tui',
        'enabled': False,
        'mode': 'agent.work.normal',
        **changes,
    }
    return sdk_cron(system, 'create', parameters)['job']


def sdk_cron_store(system):
    matches = list(system.home.rglob('cron_jobs.json'))
    assert len(matches) == 1, matches
    return matches[0]


def sdk_cron_client_defaults(system, steps):
    metadata = sdk_cron(system, 'meta')
    assert metadata['default_mode'] in metadata['modes']
    job = create_sdk_cron(system, name='  Calibrate notebook  ', description='每天 Calibrate notebook', mode=None)
    assert job['name'] == job['description'] == 'Calibrate notebook'
    assert job['mode'] == metadata['default_mode']
    assert job['enabled'] is False
    normalized = {**job, 'mode': 'agent.work.normal'}
    restored = sdk_cron(system, 'get', {'id': job['id']})['job']
    assert restored == normalized, (restored, normalized)
    assert sdk_cron(system, 'list')['jobs'] == [normalized]
    steps.append({'actual': {'target': job['targets'], 'mode': job['mode'], 'storedMode': restored['mode'], 'durableId': job['id']}})


def sdk_cron_invalid_timezone(system, steps):
    job = create_sdk_cron(system)
    store = sdk_cron_store(system)
    previous = store.read_bytes()
    failed = sdk_cron(system, 'update', {'id': job['id'], 'patch': {
        'name': 'Uncommitted notebook edit',
        'timezone': 'No-Such-TZ-For-Local-Test',
    }}, ok=False)
    assert 'No-Such-TZ-For-Local-Test' in json.dumps(failed), failed
    assert store.read_bytes() == previous
    assert sdk_cron(system, 'get', {'id': job['id']})['job'] == job
    accepted = sdk_cron(system, 'update', {'id': job['id'], 'patch': {'name': 'Revised notebook', 'timezone': 'Asia/Kolkata'}})['job']
    assert accepted['name'] == 'Revised notebook' and accepted['timezone'] == 'Asia/Kolkata'
    steps.append({'actual': {'keptOriginal': True, 'correctedTimezone': accepted['timezone']}})


def sdk_cron_preview_offset(system, steps):
    job = create_sdk_cron(system, timezone='Asia/Kolkata', wake_offset_seconds=90)
    receipt = sdk_cron(system, 'preview', {'id': job['id'], 'count': 3})
    assert len(receipt['next']) == 3
    pushes = []
    for row in receipt['next']:
        push = datetime.fromisoformat(row['push_at'])
        wake = datetime.fromisoformat(row['wake_at'])
        assert push.utcoffset() == timedelta(hours=5, minutes=30)
        assert (push.hour, push.minute) == (8, 15)
        assert push - wake == timedelta(seconds=90)
        pushes.append(push)
    assert all(right - left == timedelta(days=1) for left, right in zip(pushes, pushes[1:]))
    assert sdk_cron(system, 'get', {'id': job['id']})['job'] == job
    steps.append({'actual': {'previewCount': len(pushes), 'wakeOffsetSeconds': 90, 'enabled': False}})


def sdk_cron_preview_cap(system, steps):
    job = create_sdk_cron(system)
    store = sdk_cron_store(system)
    before = store.stat().st_mtime_ns, store.read_bytes()
    upper = sdk_cron(system, 'preview', {'id': job['id'], 'count': 80})['next']
    lower = sdk_cron(system, 'preview', {'id': job['id'], 'count': 0})['next']
    assert len(upper) == 50 and len(lower) == 1
    assert len({row['push_at'] for row in upper}) == 50
    assert (store.stat().st_mtime_ns, store.read_bytes()) == before
    steps.append({'actual': {'upper': len(upper), 'lower': len(lower), 'writeOccurred': False}})


def sdk_cron_fixed_calendar_date(system, steps):
    scheduled = (datetime.now().astimezone() + timedelta(days=35)).date()
    expr = f'19 27 4 {scheduled.day} {scheduled.month} ? {scheduled.year}'
    job = create_sdk_cron(system, cron_expr=expr, delete_after_run=True)
    assert job['cron_expr'] == expr and job['delete_after_run'] is True
    preview = sdk_cron(system, 'preview', {'id': job['id'], 'count': 3})['next']
    assert len(preview) == 1, preview
    push = datetime.fromisoformat(preview[0]['push_at'])
    assert push.date() == scheduled and (push.hour, push.minute, push.second) == (4, 27, 19)
    assert push.utcoffset() == timedelta(0)
    assert sdk_cron(system, 'get', {'id': job['id']})['job'] == job
    steps.append({'actual': {'occurrences': len(preview), 'pushAt': push.isoformat(), 'autoDelete': True}})


def sdk_cron_schedule_field_layout(system, steps):
    job = create_sdk_cron(system)
    store = sdk_cron_store(system)
    before = store.read_bytes()
    refused = sdk_cron(system, 'update', {'id': job['id'], 'patch': {
        'description': 'This edit cannot be stored.', 'cron_expr': '0 15 8 * * *',
    }}, ok=False)
    assert 'got 6 fields' in json.dumps(refused), refused
    assert store.read_bytes() == before
    recovered = sdk_cron(system, 'update', {'id': job['id'], 'patch': {'cron_expr': '42 8 * * *'}})['job']
    assert recovered['cron_expr'] == '0 42 8 * * * *' and recovered['description'] == job['description']
    steps.append({'actual': {'sixFieldsRejected': True, 'storedCron': recovered['cron_expr']}})


def sdk_cron_schedule_field_value(system, steps):
    sibling = create_sdk_cron(system)
    store = sdk_cron_store(system)
    before = store.read_bytes()
    refused = sdk_cron(system, 'create', {
        'name': 'Out-of-range observation minute', 'description': 'Review the reference.',
        'timezone': 'UTC', 'cron_expr': '60 8 * * *', 'targets': 'tui', 'enabled': False,
    }, ok=False)
    assert refused.get('code') == 'BAD_REQUEST' and '60' in json.dumps(refused), refused
    assert store.read_bytes() == before
    assert sdk_cron(system, 'list')['jobs'] == [sibling]
    steps.append({'actual': {'code': refused['code'], 'retainedJob': sibling['id']}})


def sdk_cron_name_length(system, steps):
    name = '测' * 64
    job = create_sdk_cron(system, name=name)
    before = sdk_cron_store(system).read_bytes()
    refused = sdk_cron(system, 'update', {'id': job['id'], 'patch': {'name': name + '量'}}, ok=False)
    assert 'name must be at most 64 characters' in json.dumps(refused), refused
    assert sdk_cron_store(system).read_bytes() == before
    assert sdk_cron(system, 'get', {'id': job['id']})['job']['name'] == name
    steps.append({'actual': {'retainedCharacters': len(name), 'durableId': job['id']}})


def sdk_cron_description_limit(system, steps):
    kept = create_sdk_cron(system)
    name = '第二组校准'
    description = '观' * 500
    attempted = {'name': name, 'description': description + '测', 'targets': 'tui',
                 'timezone': 'UTC', 'cron_expr': '15 8 * * *', 'enabled': False}
    rejected = sdk_cron(system, 'create', attempted, ok=False)
    assert 'description must be at most 500 characters' in json.dumps(rejected), rejected
    assert sdk_cron(system, 'list')['jobs'] == [kept]
    corrected = sdk_cron(system, 'create', {**attempted, 'description': description})['job']
    assert sdk_cron(system, 'get', {'id': corrected['id']})['job']['description'] == description
    steps.append({'actual': {'acceptedDescriptionCharacters': len(description), 'priorJob': kept['id']}})


def sdk_cron_timeout_clear(system, steps):
    maximum = sdk_cron(system, 'meta')['max_timeout_seconds']
    job = create_sdk_cron(system, timeout_seconds=maximum)
    assert job['timeout_seconds'] == maximum
    before = sdk_cron_store(system).read_bytes()
    refused = sdk_cron(system, 'update', {'id': job['id'], 'patch': {'timeout_seconds': maximum + 1}}, ok=False)
    assert f'timeout_seconds must be at most {maximum}' in json.dumps(refused), refused
    assert sdk_cron_store(system).read_bytes() == before
    cleared = sdk_cron(system, 'update', {'id': job['id'], 'patch': {'timeout_seconds': None}})['job']
    assert 'timeout_seconds' not in cleared
    assert sdk_cron(system, 'get', {'id': job['id']})['job'] == cleared
    steps.append({'actual': {'acceptedMaximum': maximum, 'removedExplicitLimit': True}})


def sdk_cron_reschedule_paused(system, steps):
    job = create_sdk_cron(system)
    expired = sdk_cron(system, 'update', {'id': job['id'], 'patch': {'expired': True}})['job']
    assert expired['expired'] is True and expired['enabled'] is False
    revised = sdk_cron(system, 'update', {'id': job['id'], 'patch': {'cron_expr': '33 9 * * *'}})['job']
    assert revised['enabled'] is False and not revised.get('expired', False)
    upcoming = sdk_cron(system, 'preview', {'id': job['id'], 'count': 1})['next']
    assert len(upcoming) == 1
    push = datetime.fromisoformat(upcoming[0]['push_at'])
    assert (push.hour, push.minute) == (9, 33)
    assert sdk_cron(system, 'get', {'id': job['id']})['job'] == revised
    steps.append({'actual': {'schedule': revised['cron_expr'], 'enabled': False, 'expired': False}})


def sdk_cron_legacy_mode_aliases(system, steps):
    job = create_sdk_cron(system, mode='agent.fast')
    assert job['mode'] == 'agent.work.normal', job
    revised = sdk_cron(system, 'update', {'id': job['id'], 'patch': {'mode': 'agent.plan'}})['job']
    assert revised['mode'] == 'agent.work.plan', revised
    assert sdk_cron(system, 'get', {'id': job['id']})['job'] == revised
    assert revised['cron_expr'] == job['cron_expr'] and revised['enabled'] == job['enabled']
    steps.append({'actual': {'createdMode': job['mode'], 'updatedMode': revised['mode']}})


def sdk_cron_parallel_creates(system, steps):
    names = [f'Calibrate notebook {letter}' for letter in ('A', 'B', 'C', 'D')]
    barrier = threading.Barrier(len(names))

    def create(name):
        barrier.wait(timeout=10)
        return create_sdk_cron(system, name=name)

    with ThreadPoolExecutor(max_workers=len(names)) as pool:
        created = {job['id']: job for job in pool.map(create, names)}
    assert len(created) == len(names)
    assert set(names) == {job['name'] for job in created.values()}
    assert {job['id']: job for job in sdk_cron(system, 'list')['jobs']} == created
    assert {job['id']: job['name'] for job in json.loads(sdk_cron_store(system).read_bytes())['jobs']} == {
        key: job['name'] for key, job in created.items()
    }
    steps.append({'actual': {'distinctPersistedJobs': len(created)}})


def sdk_cron_reenable_expired(system, steps):
    job = create_sdk_cron(system)
    key = {'id': job['id']}
    expired = sdk_cron(system, 'update', {**key, 'patch': {'expired': True}})['job']
    assert expired['expired'] is True and expired['enabled'] is False
    resumed = sdk_cron(system, 'toggle', {**key, 'enabled': True})['job']
    assert resumed['expired'] is False and resumed['enabled'] is True
    assert resumed['cron_expr'] == job['cron_expr']
    assert sdk_cron(system, 'get', key)['job'] == resumed
    paused = sdk_cron(system, 'toggle', {**key, 'enabled': False})['job']
    assert paused['enabled'] is False and paused['expired'] is False
    steps.append({'actual': {'resumedWithoutExpiry': True, 'pausedAgain': True}})


def sdk_cron_delete_replay(system, steps):
    removed = create_sdk_cron(system, name='Retired calibration schedule')
    sibling = create_sdk_cron(system, name='Retained calibration schedule')
    key = {'id': removed['id']}
    assert sdk_cron(system, 'delete', key) == {'deleted': True}
    for operation in ('get', 'preview', 'delete'):
        failure = sdk_cron(system, operation, key, ok=False)
        assert 'job not found' in json.dumps(failure).lower(), failure
    assert sdk_cron(system, 'list')['jobs'] == [sibling]
    assert {row['id'] for row in json.loads(sdk_cron_store(system).read_bytes())['jobs']} == {sibling['id']}
    steps.append({'actual': {'removedId': removed['id'], 'retainedId': sibling['id']}})


def sdk_cron_legacy_work_mode(system, steps):
    original = create_sdk_cron(system)
    path = sdk_cron_store(system)
    catalog = json.loads(path.read_bytes())
    row = next(item for item in catalog['jobs'] if item['id'] == original['id'])
    row.pop('work_mode')
    staged = path.with_name('owned-legacy-jobs.json')
    staged.write_text(json.dumps(catalog), encoding='utf-8')
    staged.replace(path)

    restored = sdk_cron(system, 'get', {'id': original['id']})['job']
    assert restored['work_mode'] == 'code', restored
    assert restored['cron_expr'] == original['cron_expr']
    assert restored['enabled'] is False
    persisted = json.loads(path.read_bytes())['jobs']
    assert next(row for row in persisted if row['id'] == original['id'])['work_mode'] == 'code'
    before = path.stat().st_mtime_ns, path.read_bytes()
    assert sdk_cron(system, 'list')['jobs'] == [restored]
    assert (path.stat().st_mtime_ns, path.read_bytes()) == before
    steps.append({'actual': {'migratedWorkMode': restored['work_mode'], 'secondReadRewroteStore': False}})


@contextmanager
def hold_sdk_cron_store_lock(system, path):
    ready = system.root / 'cron-lock-held'
    lock = path.with_suffix(path.suffix + '.lock')
    source = (
        "import sys\n"
        "from pathlib import Path\n"
        "import portalocker\n"
        "with portalocker.Lock(sys.argv[1], timeout=5):\n"
        "    Path(sys.argv[2]).touch()\n"
        "    sys.stdin.read()\n"
    )
    with subprocess.Popen([system.swarm_python, '-c', source, str(lock), str(ready)],
                          stdin=subprocess.PIPE, stderr=subprocess.PIPE, env=system.env) as holder:
        try:
            wait(ready.exists, 12)
            assert holder.poll() is None
            yield
        finally:
            try:
                _, errors = holder.communicate(b'', timeout=10)
            except subprocess.TimeoutExpired:
                holder.kill()
                holder.communicate()
                raise
            assert holder.returncode == 0, errors.decode()


def sdk_cron_external_lock_release(system, steps):
    original = create_sdk_cron(system)
    path = sdk_cron_store(system)
    before = path.read_bytes()
    with ThreadPoolExecutor(max_workers=1) as pool:
        with hold_sdk_cron_store_lock(system, path):
            queued = pool.submit(create_sdk_cron, system, name='Calibration after lock release')
            assert sdk_cron(system, 'meta')['default_mode']
            assert not queued.done()
            assert path.read_bytes() == before
        created = queued.result(timeout=30)
    current = {job['id']: job for job in sdk_cron(system, 'list')['jobs']}
    assert current == {original['id']: original, created['id']: created}
    steps.append({'actual': {'metadataWhileLocked': True, 'durableJobsAfterRelease': len(current)}})


def sdk_cron_external_lock_timeout(system, steps):
    original = create_sdk_cron(system)
    path = sdk_cron_store(system)
    before = path.read_bytes()
    request = {'id': original['id'], 'patch': {'description': 'Keep the independently checked notebook result.'}}
    with hold_sdk_cron_store_lock(system, path):
        failure = sdk_cron(system, 'update', request, ok=False)
        assert 'temporarily unavailable' in json.dumps(failure).lower(), failure
        assert path.read_bytes() == before
    repaired = sdk_cron(system, 'update', request)['job']
    assert repaired['description'] == request['patch']['description']
    assert repaired['name'] == original['name']
    assert sdk_cron(system, 'get', {'id': original['id']})['job'] == repaired
    steps.append({'actual': {'bytesPreservedOnTimeout': True, 'retryPersisted': True}})


def sdk_cron_legacy_target_list(system, steps):
    original = create_sdk_cron(system)
    path = sdk_cron_store(system)
    catalog = json.loads(path.read_bytes())
    row = next(item for item in catalog['jobs'] if item['id'] == original['id'])
    row['targets'] = [None, {'channel_id': 'tui'}, {'channel_id': 'web'}]
    staged = path.with_name('owned-legacy-targets.json')
    staged.write_text(json.dumps(catalog), encoding='utf-8')
    staged.replace(path)
    before = path.stat().st_mtime_ns, path.read_bytes()
    restored = sdk_cron(system, 'get', {'id': original['id']})['job']
    assert restored['targets'] == 'tui'
    assert restored['id'] == original['id'] and restored['cron_expr'] == original['cron_expr']
    assert (path.stat().st_mtime_ns, path.read_bytes()) == before
    sdk_cron(system, 'update', {'id': original['id'], 'patch': {'name': 'Renamed legacy calibration'}})
    persisted = json.loads(path.read_bytes())['jobs']
    assert next(item for item in persisted if item['id'] == original['id'])['targets'] == 'tui'
    steps.append({'actual': {'selectedLegacyTarget': 'tui', 'persistedFormat': 'string'}})


def sdk_cron_sdk_restart(system, steps):
    original = create_sdk_cron(system, name='Persistent calibration notebook')
    sibling = create_sdk_cron(system, name='Archived calibration notebook')
    assert sdk_cron(system, 'delete', {'id': sibling['id']}) == {'deleted': True}
    path = sdk_cron_store(system)
    before = path.read_bytes()
    system.swarm_launcher.send_signal(signal.SIGINT)
    system.swarm_launcher.wait(timeout=30)
    system.swarm_launcher = system.launch([system.swarm_python, '-c',
                   "import sys; sys.argv=['jiuwenswarm-start','--name','owned-st','app']; "
                   "from jiuwenswarm.start_services import main; main()"], system.env, 'swarm-restart')

    def accepting():
        try:
            with socket.create_connection(('127.0.0.1', system.gateway_port), timeout=.3):
                return True
        except OSError:
            return False

    wait(accepting, 120)
    assert sdk_cron(system, 'list')['jobs'] == [original]
    assert sdk_cron(system, 'get', {'id': original['id']})['job'] == original
    assert 'job not found' in json.dumps(sdk_cron(system, 'get', {'id': sibling['id']}, ok=False)).lower()
    assert path.read_bytes() == before
    steps.append({'actual': {'preservedJob': original['id'], 'deletedJobStayedAbsent': sibling['id']}})


MEDIA_SWITCHES = ('VISION_ENABLED', 'AUDIO_ENABLED', 'VIDEO_ENABLED')
OWNED_AUDIO_ENV = (
    'AUDIO_API_BASE="http://127.0.0.1:1/v1"\n'
    'AUDIO_API_KEY="owned-test-key"\n'
    'AUDIO_MODEL_NAME="owned-spectral-audio"\n'
    'AUDIO_PROVIDER="OpenAI"\n'
)


def stage_sdk_media_environment(workspace, runtime, legacy='', exported=None):
    for key in list(runtime):
        if key.startswith(('VISION_', 'AUDIO_', 'VIDEO_')):
            del runtime[key]
    runtime.update(exported or {})
    path = workspace / 'config/.env'
    existing = path.read_text(encoding='utf-8') if path.exists() else ''
    lines = [line for line in existing.splitlines() if not re.match(r'^\s*(?:export\s+)?(?:VISION_|AUDIO_|VIDEO_)', line)]
    prefix = '\n'.join(lines + ['# Calibration observation settings', ''])
    path.write_text(prefix + legacy, encoding='utf-8')
    path.chmod(0o640)
    return path, path.read_bytes(), path.stat().st_mtime_ns


@contextmanager
def sdk_media_fixture(root, legacy='', exported=None):
    staged = []
    system = Swarm.__new__(Swarm)
    try:
        system.__init__(root, prepare=lambda ws, env: staged.append(stage_sdk_media_environment(ws, env, legacy, exported)))
        path, before, modified = staged[0]
        yield system, path, before, modified
    finally:
        system.close()


def sdk_media_keys(path):
    text = path.read_text(encoding='utf-8')
    keys = re.findall(r'(?m)^((?:VISION|AUDIO|VIDEO)_ENABLED)="(true|false)"$', text)
    assert len(keys) == len(dict(keys)), keys
    return dict(keys)


def sdk_media_roundtrip(system, steps, label, **details):
    before = len([item for item in system.wire if item.get('channel') == 'gateway'
                  and item.get('direction') == 'adapter' and item['frame'].get('method') == 'chat.send'])
    system.finish(system.task(label))
    after = len([item for item in system.wire if item.get('channel') == 'gateway'
                 and item.get('direction') == 'adapter' and item['frame'].get('method') == 'chat.send'])
    assert after - before == 1
    steps.append({'actual': {'gatewayChats': after - before, **details}})


def sdk_media_all_flags_in_environment(root, steps):
    flags = dict.fromkeys(MEDIA_SWITCHES, 'false')
    with sdk_media_fixture(root, exported=flags) as (system, path, before, modified):
        assert path.read_bytes() == before
        assert path.stat().st_mtime_ns == modified
        assert not path.with_name('.env.media-capability.lock').exists()
        assert sdk_media_keys(path) == {}
        sdk_media_roundtrip(system, steps, 'media-injected-switches', persistedSwitches=0, lockCreated=False)


def sdk_media_complete_legacy_audio(root, steps):
    with sdk_media_fixture(root, OWNED_AUDIO_ENV) as (system, path, before, _):
        actual = sdk_media_keys(path)
        assert actual == {'VISION_ENABLED': 'false', 'AUDIO_ENABLED': 'true', 'VIDEO_ENABLED': 'false'}
        assert path.read_bytes().startswith(before)
        sdk_media_roundtrip(system, steps, 'media-complete-legacy', switches=actual)


def sdk_media_incomplete_legacy_configuration(root, steps):
    legacy = OWNED_AUDIO_ENV.replace('AUDIO_MODEL_NAME="owned-spectral-audio"', 'AUDIO_MODEL_NAME="  "')
    with sdk_media_fixture(root, legacy) as (system, path, before, _):
        actual = sdk_media_keys(path)
        assert actual == dict.fromkeys(MEDIA_SWITCHES, 'false')
        assert path.read_bytes().startswith(before)
        assert 'AUDIO_MODEL_NAME="  "' in path.read_text(encoding='utf-8')
        sdk_media_roundtrip(system, steps, 'media-incomplete-legacy', switches=actual)


def sdk_media_preserve_explicit_disable(root, steps):
    with sdk_media_fixture(root, OWNED_AUDIO_ENV + 'AUDIO_ENABLED="false"') as (system, path, before, _):
        actual = sdk_media_keys(path)
        assert actual == dict.fromkeys(MEDIA_SWITCHES, 'false')
        assert path.read_bytes().startswith(before + b'\n')
        assert stat.S_IMODE(path.stat().st_mode) == 0o640
        assert not path.with_name('..env.media-capability.pending').exists()
        sdk_media_roundtrip(system, steps, 'media-explicit-disabled', switches=actual, permissions='0640')


def sdk_media_complete_from_runtime_override(root, steps):
    legacy = OWNED_AUDIO_ENV.replace('AUDIO_MODEL_NAME="owned-spectral-audio"\n', '')
    with sdk_media_fixture(root, legacy, {'AUDIO_MODEL_NAME': 'owned-runtime-spectral-audio'}) as (system, path, _, _):
        flags = sdk_media_keys(path)
        assert flags['AUDIO_ENABLED'] == 'true'
        assert 'AUDIO_MODEL_NAME' not in path.read_text(encoding='utf-8')
        sdk_media_roundtrip(system, steps, 'media-runtime-completes-config', switches=flags)


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--case',required=True)
    parser.add_argument('--backend', default='jiuwenswarm', choices=['jiuwenswarm', 'hyperbot'])
    args = parser.parse_args()
    identifier = args.case
    result={'id':identifier,'status':'FAIL','steps':[]};system=None
    with tempfile.TemporaryDirectory(prefix=f'owned-real-{args.backend}-') as root:
        try:
            fixture = HyperbotControl if args.backend == 'hyperbot' else Swarm
            system = fixture.__new__(fixture)
            media_cases = {
                'ST-SWARM-MEDIA-EXPORTED': sdk_media_all_flags_in_environment,
                'ST-SWARM-MEDIA-LEGACY': sdk_media_complete_legacy_audio,
                'ST-SWARM-MEDIA-INCOMPLETE': sdk_media_incomplete_legacy_configuration,
                'ST-SWARM-MEDIA-EXPLICIT-DISABLE': sdk_media_preserve_explicit_disable,
                'ST-SWARM-MEDIA-RUNTIME-FIELD': sdk_media_complete_from_runtime_override,
            }
            if identifier in media_cases:
                system = None
                media_cases[identifier](Path(root), result['steps'])
                result['status'] = 'PASS'
                print(json.dumps(result))
                return 0
            system.__init__(Path(root))
            if identifier.startswith('ST-SWARM-CONTROL-') and not identifier.startswith('ST-SWARM-CONTROL-MARKET-'):
                system.start_control()
                result['agentBackend'] = system.control_backend
                assert result['agentBackend'] == args.backend, result
            {'R2-SVC-001':bridge_retries,'R2-SVC-002':lost_approval,'R2-SVC-003':reconnect_lease,'R2-SVC-005':parallel,'R2-CPY-013':binding,'R2-CPY-014':output_lease,'R2-CPY-015':cold_start,'R2-CPY-019':skills_revision,
             'ST-SWARM-TOOL-DEADLINE':tool_timeout_isolation,'ST-SWARM-APPROVAL-DENY':approval_deny,
             'ST-SWARM-APPROVAL-AUTH':unauthorized_approval,'ST-SWARM-APPROVAL-SCHEMA':invalid_approval_answer,
             'ST-SWARM-APPROVAL-ORDER':approval_reverse_order,'ST-SWARM-APPROVAL-DISCONNECT':disconnect_pending_approval,
             'ST-SWARM-APPROVAL-CONFLICT': approval_conflicting_decision, 'ST-SWARM-MGMT-OUTAGE': management_health_outage,
             'ST-SWARM-SKILL-PARTIAL': skills_partial_retry, 'ST-SWARM-SKILL-RESTART': skills_adapter_restart,
             'ST-SWARM-SKILL-RACE': skills_import_race, 'ST-SWARM-SKILL-COLLISION': skills_external_cache_collision,
             'ST-SWARM-SKILL-REENABLE': skills_reenable_model,
             'ST-SWARM-LANGUAGE-PERSISTENCE': language_persistence,
             'ST-SWARM-LANGUAGE-OUTAGE': language_channel_outage,
             'ST-SWARM-WEB-CONFIG-VALIDATION': web_config_validation,
             'ST-SWARM-SKILL-BATCH-SCHEMA': skills_invalid_batch_is_atomic,
             'ST-SWARM-SKILL-TOGGLE-RETRY': skills_toggle_after_outage,
             'ST-SWARM-STAGED-PROVENANCE': skills_list_reports_owned_provenance,
             'ST-SWARM-STAGED-READONLY': skills_import_preserves_read_only_source,
             'ST-SWARM-STAGED-NESTED-RESOURCE': skills_nested_resource_remains_after_adapter_restart,
             'ST-SWARM-STAGED-RESOURCE-REVISION': skills_new_revision_drops_obsolete_resource,
             'ST-SWARM-STAGED-LIST-OUTAGE': skills_cold_listing_outage_can_retry,
             'ST-SWARM-STAGED-DISABLED-RESTART': skills_disabled_state_is_recovered_after_adapter_restart,
             'ST-SWARM-STAGED-INVALID-NAME': skills_toggle_name_validation_avoids_management_write,
             'ST-SWARM-RUN-DEFAULT-KEY': sdk_session_defaults_to_control_id,
             'ST-SWARM-RUN-UTF8': actual_sdk_preserves_multilingual_prompt,
             'ST-SWARM-RUN-ADMISSION': run_admission_requires_control_token,
             'ST-SWARM-RUN-DEADLINE-VALIDATION': invalid_tool_deadline_does_not_open_sdk_run,
             'ST-SWARM-RUN-KEEPALIVE': approval_wait_sends_transport_keepalive,
             'ST-SWARM-RUN-RELEASE-ROUTE': finished_run_releases_its_private_model_route,
             'ST-SWARM-RUN-EMPTY-IMPORT': skills_empty_import_preserves_installed_catalog,
             'ST-SWARM-RUN-CAPABILITIES': readiness_reports_pinned_sdk_while_configuration_is_fail_closed,
             'ST-SWARM-DEPLOYMENT-NO-SOURCE': deployment_without_source_is_available,
             'ST-SWARM-DEPLOYMENT-NESTED-ROOT': deployment_nested_path_is_not_checkout,
             'ST-SWARM-DEPLOYMENT-WHEEL-RECEIPT': deployment_wheel_receipt_reports_patches,
             'ST-SWARM-DEPLOYMENT-FILE-DRIFT': deployment_one_changed_file_invalidates_the_receipt,
             'ST-SWARM-DEPLOYMENT-CORE-METADATA': deployment_core_commit_never_enables_configuration_writes,
             'ST-SWARM-BOUNDARY-DISABLED': boundary_trace_disabled_keeps_sdk_execution,
             'ST-SWARM-BOUNDARY-PRIVATE-FILE': boundary_trace_matches_and_excludes_content,
             'ST-SWARM-BOUNDARY-RESTART-APPEND': boundary_trace_append_after_adapter_restart,
             'ST-SWARM-BOUNDARY-LOG-RECOVERY': boundary_trace_io_failure_recovers_without_agent_restart,
             'ST-SWARM-SDK-CRON-DEFAULTS': sdk_cron_client_defaults,
             'ST-SWARM-SDK-CRON-TIMEZONE-UPDATE': sdk_cron_invalid_timezone,
             'ST-SWARM-SDK-CRON-PREVIEW-OFFSET': sdk_cron_preview_offset,
             'ST-SWARM-SDK-CRON-PREVIEW-CAP': sdk_cron_preview_cap,
             'ST-SWARM-SDK-CRON-FIXED-DATE': sdk_cron_fixed_calendar_date,
             'ST-SWARM-SDK-CRON-FIELD-LAYOUT': sdk_cron_schedule_field_layout,
             'ST-SWARM-SDK-CRON-FIELD-VALUE': sdk_cron_schedule_field_value,
             'ST-SWARM-SDK-CRON-NAME-LIMIT': sdk_cron_name_length,
             'ST-SWARM-SDK-CRON-DESCRIPTION-LIMIT': sdk_cron_description_limit,
             'ST-SWARM-SDK-CRON-TIMEOUT-CLEAR': sdk_cron_timeout_clear,
             'ST-SWARM-SDK-CRON-RESCHEDULE-PAUSED': sdk_cron_reschedule_paused,
             'ST-SWARM-SDK-CRON-OLD-MODE-ALIASES': sdk_cron_legacy_mode_aliases,
             'ST-SWARM-SDK-CRON-PARALLEL-CREATE': sdk_cron_parallel_creates,
             'ST-SWARM-SDK-CRON-REENABLE': sdk_cron_reenable_expired,
             'ST-SWARM-SDK-CRON-DELETE-REPLAY': sdk_cron_delete_replay,
             'ST-SWARM-SDK-CRON-LEGACY-MODE': sdk_cron_legacy_work_mode,
             'ST-SWARM-SDK-CRON-LOCK-RELEASE': sdk_cron_external_lock_release,
             'ST-SWARM-SDK-CRON-LOCK-TIMEOUT': sdk_cron_external_lock_timeout,
             'ST-SWARM-SDK-CRON-LEGACY-TARGETS': sdk_cron_legacy_target_list,
             'ST-SWARM-SDK-CRON-RESTART': sdk_cron_sdk_restart,
             'ST-SWARM-OUTPUT-PARTIAL': swarm_partial_answer_recovery,
             'ST-SWARM-OUTPUT-EMPTY': swarm_empty_answer_recovery,
             'ST-SWARM-OUTPUT-TOOL': swarm_truncated_tool_recovery,
             'ST-SWARM-OUTPUT-EXHAUSTED': swarm_recovery_budget_exhausted,
             'ST-SWARM-OUTPUT-INVALID': swarm_invalid_tool_notice_preserves_reason,
             'ST-SWARM-OUTPUT-NEXT-RUN': swarm_failed_boundary_leaves_sdk_session_usable,
             'ST-SWARM-OUTPUT-CARRY': swarm_recovery_preserves_completed_read,
             'ST-SWARM-OUTPUT-RESET': swarm_new_boundary_resets_recovery_budget,
             'ST-SWARM-WIRE-MISSING-BRIDGE': missing_bridge_keeps_task_retryable,
             'ST-SWARM-WIRE-PROVIDER': unsupported_provider_leaves_gateway_registration_consistent,
             'ST-SWARM-WIRE-PROMPT-REPLACE': system_prompt_replaces_sdk_prompt,
             'ST-SWARM-WIRE-PROMPT-PREPEND': system_prompt_prepends_then_appends_tail,
             'ST-SWARM-WIRE-PROMPT-APPEND': system_prompt_appends_without_losing_sdk_context,
             'ST-SWARM-WIRE-SESSION-DURABLE': continued_sdk_key_preserves_conversation_after_adapter_restart,
             'ST-SWARM-PERMISSION-DURABLE': sdk_permission_batch_durable,
             'ST-SWARM-PERMISSION-NORMALIZED': sdk_permission_batch_normalized,
             'ST-SWARM-PERMISSION-REPLAY-UPDATE': sdk_permission_repeat_update_skips_write,
             'ST-SWARM-PERMISSION-REPLAY-DELETE': sdk_permission_repeat_delete_preserves_sibling,
             'ST-SWARM-PERMISSION-BAD-DELETE': sdk_permission_bad_delete_is_atomic,
             'ST-SWARM-PERMISSION-CONCURRENT': sdk_permission_concurrent_retire_and_create,
             'ST-SWARM-PERMISSION-GENERATION': sdk_permission_adapter_generation_is_one_batch,
             'ST-SWARM-CONTROL-TEXT-EVENTS': swarm_control_text_and_events,
             'ST-SWARM-CONTROL-RESTART-REPLAY': swarm_control_restart_replay,
             'ST-SWARM-CONTROL-PACKAGE-RESTART': swarm_control_package_restart_receipt,
             'ST-SWARM-CONTROL-SIBLING-ISOLATION': swarm_control_sibling_context_isolation,
             'ST-SWARM-CONTROL-ARCHIVE-RESTORE': swarm_control_archive_resume,
             'ST-SWARM-CONTROL-WORKSPACE-LIST': swarm_control_workspace_list,
             'ST-SWARM-CONTROL-WORKSPACE-READ': swarm_control_workspace_read,
             'ST-SWARM-CONTROL-MODEL-SWITCH': swarm_control_model_switch,
             'ST-SWARM-CONTROL-COMPAT-SSE': swarm_control_legacy_sse,
             'ST-SWARM-CONTROL-QUEUE-FIFO': swarm_control_queue_fifo,
             'ST-SWARM-CONTROL-CANCEL-QUEUED': swarm_control_cancel_queued,
             'ST-SWARM-CONTROL-QUEUED-MODEL': swarm_control_queued_model_snapshot,
             'ST-SWARM-CONTROL-ACTIVE-ARCHIVE': swarm_control_active_archive_gate,
             'ST-SWARM-CONTROL-ACTIVE-DELETE': swarm_control_active_delete_gate,
             'ST-SWARM-CONTROL-CURRENT-STOP': swarm_control_current_stop_replay,
             'ST-SWARM-CONTROL-BLANK-INPUT': swarm_control_whitespace_no_dispatch,
             'ST-SWARM-CONTROL-EVENT-OWNERSHIP': swarm_control_cross_session_run_receipt,
             'ST-SWARM-CONTROL-TODO-CREATE': swarm_control_todo_create_and_replay,
             'ST-SWARM-CONTROL-TODO-HANDOFF': swarm_control_todo_update_handoff,
             'ST-SWARM-CONTROL-TODO-CANCEL': swarm_control_todo_cancel_projection,
             'ST-SWARM-CONTROL-TODO-DELETE': swarm_control_todo_delete_last,
             'ST-SWARM-CONTROL-TODO-APPEND': swarm_control_todo_append_order,
             'ST-SWARM-CONTROL-TODO-BEFORE': swarm_control_todo_insert_before,
             'ST-SWARM-CONTROL-TODO-AFTER': swarm_control_todo_insert_after,
             'ST-SWARM-CONTROL-TODO-ATOMIC': swarm_control_todo_update_atomic,
             'ST-SWARM-CONTROL-HISTORY-PLAN': swarm_control_sdk_history_plan,
             'ST-SWARM-CONTROL-HISTORY-DELETE': swarm_control_sdk_history_after_delete,
             'ST-SWARM-CONTROL-HISTORY-PAGE': swarm_control_sdk_history_bad_page,
             'ST-SWARM-CONTROL-HISTORY-NEXT': swarm_control_sdk_history_next_page,
             'ST-SWARM-CONTROL-HISTORY-FRAGMENTS': swarm_control_sdk_history_text_fragments,
             'ST-SWARM-CONTROL-HISTORY-TUI-LIMIT': swarm_control_sdk_history_tui_limit,
             'ST-SWARM-CONTROL-HISTORY-MISSING-CHILD': swarm_control_sdk_history_missing_subagent,
             'ST-SWARM-CONTROL-MARKET-INSTALL': swarm_control_market_install,
             'ST-SWARM-CONTROL-MARKET-UPDATE': swarm_control_market_update,
             'ST-SWARM-CONTROL-MARKET-RESOURCE': swarm_control_market_resource,
             'ST-SWARM-CONTROL-MARKET-SELECTION': swarm_control_market_unselected,
             'ST-SWARM-CONTROL-MARKET-RESTART': swarm_control_market_restart,
             'ST-SWARM-CONTROL-MARKET-CORRUPTION': swarm_control_market_corruption,
             'ST-SWARM-WIRE-SESSION-ISOLATED': distinct_sdk_keys_isolate_same_control_session_history}[identifier](system,result['steps']);result['status']='PASS'
        except BaseException as error:
            result['status']='BLOCKED' if str(error).startswith('BLOCKED:') else 'FAIL';result['error']=traceback.format_exc()
            if system:result['serviceLog']=''.join(system.logs[-60:])
        finally:
            if system:system.close()
    print(json.dumps(result));return 0 if result['status']=='PASS' else 78 if result['status']=='BLOCKED' else 1


if __name__=='__main__':sys.exit(main())
