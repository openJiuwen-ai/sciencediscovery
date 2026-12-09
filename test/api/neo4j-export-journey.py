# Copyright (C) 2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0
"""Actual dedicated Neo4j process, public sidecar schema, and two migration CLIs."""
import hashlib
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import time
import traceback
import httpx
from importlib.util import module_from_spec, spec_from_file_location

# Reuse only the journey process/HTTP fixture, never production graph helpers.
spec=spec_from_file_location('memory_process_fixture',Path(__file__).with_name('memory-durability-journey.py'))
fixture=module_from_spec(spec);spec.loader.exec_module(fixture)
ROOT=Path(__file__).resolve().parents[2]


def main():
    result={'id':'R2-CPY-018','status':'FAIL','steps':[]};sidecar=None;process=None
    with tempfile.TemporaryDirectory(prefix='owned-neo4j-export-') as directory:
        root=Path(directory)
        try:
            neo4j_home = os.environ.get('SCIENCE_ST_NEO4J_HOME')
            java = os.environ.get('SCIENCE_ST_JAVA_HOME')
            if not neo4j_home or not (Path(neo4j_home) / 'bin/neo4j').is_file():
                raise RuntimeError('BLOCKED: SCIENCE_ST_NEO4J_HOME must point to a Neo4j distribution')
            if not java or not (Path(java) / 'bin/java').is_file():
                raise RuntimeError('BLOCKED: SCIENCE_ST_JAVA_HOME must point to a Java 21 runtime')
            home = Path(neo4j_home)
            with socket.socket() as reserve:reserve.bind(('127.0.0.1',0));port=reserve.getsockname()[1]
            origin=f'http://127.0.0.1:{port}'
            conf=root/'conf';conf.mkdir()
            config={'server.default_listen_address':'127.0.0.1','server.http.listen_address':f'127.0.0.1:{port}',
                    'server.bolt.enabled':'false','server.https.enabled':'false','dbms.security.auth_enabled':'false',
                    'server.memory.heap.initial_size':'128m','server.memory.heap.max_size':'256m','server.memory.pagecache.size':'128m',
                    'server.directories.data':str(root/'database'),'server.directories.logs':str(root/'logs'),'server.directories.run':str(root/'run')}
            (conf/'neo4j.conf').write_text(''.join(f'{key}={value}\n' for key,value in config.items()))
            log=(root/'neo4j.log').open('w+')
            process=subprocess.Popen([str(home/'bin/neo4j'),'console'],env={**os.environ,'JAVA_HOME':java,'NEO4J_HOME':str(home),'NEO4J_CONF':str(conf)},stdout=log,stderr=subprocess.STDOUT,start_new_session=True)
            with httpx.Client(base_url=origin,trust_env=False,timeout=20) as client:
                deadline=time.monotonic()+90
                while True:
                    if process.poll() is not None:raise AssertionError((root/'neo4j.log').read_text())
                    try:
                        if client.get('/').status_code==200:break
                    except httpx.ConnectError:pass
                    assert time.monotonic()<deadline,(root/'neo4j.log').read_text()
                    time.sleep(.1)
                target=root/'target';target.mkdir();sidecar=fixture.Sidecar(target)
                sidecar.start({'SCIENCE_AGENT_MEMORY_GRAPH_BACKEND':'neo4j','SCIENCE_AGENT_MEMORY_GRAPH_NEO4J_HTTP':origin})
                assert sidecar.call('/internal/neo4j-password',{'password':'owned-fixture-only','http_uri':origin,'user':'neo4j'})['status']=='healthy'
                source=root/'source';source.mkdir();session='owned-session'
                nodes=[
                    {'id':'v1','labels':['Artifact'],'props':{'artifact_id':'owned-report','version':1,'name':'report.md','content_hash':'a'*64,'session_id':session}},
                    {'id':'v2','labels':['Artifact'],'props':{'artifact_id':'owned-report','version':2,'name':'report.md','content_hash':'b'*64,'session_id':session}},
                    {'id':'paper','labels':['Paper'],'props':{'session_id':session,'link':'https://owned.invalid/paper','title':'Owned paper','content_scope':'abstract'}},
                    {'id':'evidence','labels':['Evidence'],'props':{'evidence_id':'owned-evidence','session_id':session,'text':'Measured finding'}},
                    {'id':'claim','labels':['Claim'],'props':{'claim_id':'owned-claim','session_id':session,'text':'Bounded claim'}},
                ]
                edges=[{'id':'supersedes','src':'v2','dst':'v1','type':'supersedes','props':{'version':2}},
                       {'id':'citation','src':'paper','dst':'evidence','type':'supports','props':{'scope':'abstract'}},
                       {'id':'evidence-claim','src':'evidence','dst':'claim','type':'supports','props':{'confidence':.8}},
                       {'id':'report','src':'claim','dst':'v1','type':'supports','props':{'input_version':1}}]
                for name,rows in [('nodes',nodes),('edges',edges)]:
                    (source/(name+'.jsonl')).write_text(''.join(json.dumps(row)+'\n' for row in rows))
                hashes={path.name:hashlib.sha256(path.read_bytes()).hexdigest() for path in source.iterdir()}
                snapshots=[]
                for attempt in [1,2]:
                    command=[sys.executable,'-m','sciencediscovery_memory_graph.export_to_neo4j','--data-dir',str(source),'--http',origin,'--user','neo4j','--password-env','OWNED_NEO4J_PASSWORD']
                    executed=subprocess.run(command,env={**os.environ,'PYTHONPATH':str(ROOT/'services/memory-graph/src'),'OWNED_NEO4J_PASSWORD':'owned-fixture-only','NO_PROXY':'127.0.0.1,localhost','no_proxy':'127.0.0.1,localhost'},capture_output=True,text=True,timeout=60)
                    result['steps'].append({'step':attempt,'command':command,'exit':executed.returncode,'stdout':executed.stdout,'stderr':executed.stderr[-5000:]})
                    assert executed.returncode==0,result['steps'][-1]
                    snapshot=sidecar.snapshot();snapshots.append(snapshot)
                    assert len(snapshot['nodes'])==5 and len(snapshot['edges'])==4,snapshot
                    assert all('_local_id' not in row['properties'] for row in snapshot['nodes']),snapshot
                    assert hashes=={path.name:hashlib.sha256(path.read_bytes()).hexdigest() for path in source.iterdir()}
                assert snapshots[0]==snapshots[1],snapshots
                graph=snapshots[-1];versions=[n['properties'] for n in graph['nodes'] if 'Artifact'in n['labels']]
                assert {(n['version'],n['content_hash']) for n in versions}=={(1,'a'*64),(2,'b'*64)}
                result['status']='PASS'
        except BaseException as error:
            result['status']='BLOCKED' if str(error).startswith('BLOCKED:') else 'FAIL';result['error']=traceback.format_exc()
        finally:
            if sidecar:sidecar.stop();sidecar.log.close()
            if process and process.poll() is None:
                os.killpg(process.pid,signal.SIGTERM)
                try:process.wait(15)
                except subprocess.TimeoutExpired:os.killpg(process.pid,signal.SIGKILL);process.wait(5)
    print(json.dumps(result));return 0 if result['status']=='PASS' else 78 if result['status']=='BLOCKED' else 1


if __name__=='__main__':sys.exit(main())
