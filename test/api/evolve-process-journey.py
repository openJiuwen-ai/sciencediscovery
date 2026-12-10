# Copyright (C) 2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0
"""Real Evolve process, real PUCT, owned HTTP model and sandbox executions.

Run with services/evolve/.venv/bin/python and --case R2-BPY-008.
No engine injection, ASGI client, or production helper imports are used.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import copy
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx

REPO = Path(__file__).resolve().parents[2]
CARD = {"aggregate": "weighted_sum", "constraints": [], "criteria": [{
    "direction": "maximize", "id": "score", "name": "score", "measure": {
        "kind": "custom_script", "scriptCas": "sha256:owned-evaluator",
        "split": {"gateShards": 4, "rolloutShards": 4, "testShards": 2, "seed": 0, "shardRows": 0},
    }, "normalize": {"kind": "identity"}, "weight": 1.0,
}], "hash": "sha256:owned-card", "schemaVersion": 1, "solvedThreshold": 0.999}
EVALUATOR = '''import json, os, candidate
with open(os.environ['SCIENCE_AGENT_RESULT'], 'w') as output:
    json.dump({'valid': True, 'metrics': {'score': candidate.solve(0)}, 'error': ''}, output)
'''


def wait(check, seconds=30):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(0.05)
    raise AssertionError("Timed out waiting for real process outcome")


class Journey:
    def __init__(self, root):
        self.root, self.log, self.calls = root, [], []
        self.model_requests = []
        self.release, self.requested = threading.Event(), threading.Event()
        self.answer = lambda body: "```python\ndef solve(x):\n    return 0.7\n```"
        self.respond = lambda body, authorization: self.answer(body)
        owner = self

        class Provider(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['content-length'])))
                owner.calls.append(body)
                authorization = self.headers.get("authorization")
                owner.model_requests.append((body, authorization))
                owner.requested.set()
                owner.release.wait(50)
                payload = json.dumps({"choices": [{"message": {"content": owner.respond(body, authorization)}, "finish_reason": "stop"}], "usage": {"total_tokens": 20, "completion_tokens": 10}}).encode()
                try:
                    self.send_response(200)
                    self.send_header('content-type', 'application/json')
                    self.send_header('content-length', str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                except (BrokenPipeError, ConnectionResetError):
                    pass

        self.provider = ThreadingHTTPServer(('127.0.0.1', 0), Provider)
        self.provider.daemon_threads = True
        threading.Thread(target=self.provider.serve_forever, daemon=True).start()
        env = {**os.environ, 'PYTHONPATH': str(REPO / 'services/evolve/src'),
               'SCIENCE_AGENT_DATA_DIR': str(root / 'data'), 'SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN': 'owned-local-only',
               'SCIENCE_AGENT_LOG_DIR': str(root / 'data' / 'logs'), 'SCIENCE_AGENT_EVOLVE_LOG_LEVEL': 'INFO',
               'NO_PROXY': '127.0.0.1,localhost'}
        self.process = subprocess.Popen([sys.executable, '-m', 'uvicorn', 'sciencediscovery_evolve.server:app', '--host', '127.0.0.1', '--port', '0'],
                                        env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        self.origin = None

        def logs():
            for line in self.process.stdout:
                self.log.append(line)
                match = re.search(r'Uvicorn running on (http://127.0.0.1:\d+)', line)
                if match:
                    self.origin = match.group(1)

        threading.Thread(target=logs, daemon=True).start()
        wait(lambda: self.origin or (self.process.poll() is not None and self.fail_logs()), 90)
        self.client = httpx.Client(base_url=self.origin, headers={'authorization': 'Bearer owned-local-only'}, timeout=70, trust_env=False)
        assert self.client.get('/health').json()['status'] == 'healthy'

    def fail_logs(self):
        raise AssertionError(''.join(self.log))

    def fail_state(self, state):
        raise AssertionError(repr(state) + ''.join(self.log))

    def spec(self, identifier):
        return {'search_id': identifier, 'scorecard_hash': CARD['hash'], 'engine': 'puct', 'algorithm': 'puct', 'expansions': 2,
                'scorecard': copy.deepcopy(CARD), 'script': EVALUATOR, 'baseline_code': 'def solve(x):\n    return 0.4\n',
                'candidate_timeout_seconds': 15, 'resume_from_sequence': 0,
                'sandbox': {'backend': 'bwrap', 'bwrap_path': 'bwrap'},
                'llm': {'url': f'http://127.0.0.1:{self.provider.server_port}/v1/chat/completions', 'token': 'owned-model-only'}}

    def stream(self, spec):
        state = {'lines': [], 'events': [], 'error': None}

        def run():
            try:
                with self.client.stream('POST', '/runs', json=spec) as response:
                    assert response.status_code == 200, response.read()
                    for line in response.iter_lines():
                        state['lines'].append(line)
                        if line.strip():
                            state['events'].append(json.loads(line))
            except BaseException as error:
                state['error'] = error

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        state['thread'] = thread
        return state

    def finish(self, state):
        state['thread'].join(90)
        assert not state['thread'].is_alive(), ''.join(self.log[-20:])
        if state['error']:
            raise state['error']
        assert state['events'][-1]['event']['type'] == 'search_finished', state
        return state['events'][-1]['event']

    def stop(self, identifier, cause):
        response = self.client.post('/runs/' + identifier + '/stop', json={'cause': cause})
        assert response.status_code == 200
        return response.json()

    def close(self):
        self.release.set()
        self.process.terminate()
        try:
            self.process.wait(8)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(5)
        self.provider.shutdown()
        self.provider.server_close()
        self.client.close()


def duplicate(journey, steps):
    spec = journey.spec('duplicate-live')
    state = journey.stream(spec)
    wait(lambda: journey.requested.is_set() or (not state['thread'].is_alive() and journey.fail_state(state)), 90)
    response = journey.client.post('/runs', json=spec)
    assert response.status_code == 409, response.text
    assert response.json()['detail']['code'] == 'already_running'
    assert journey.client.get('/health').json()['running'] == '1'
    steps.append({'step': 1, 'expected': 'Concurrent real run refused', 'actual': response.json()})
    journey.release.set()
    terminal = journey.finish(state)
    assert terminal['status'] == 'succeeded', terminal
    wait(lambda: journey.client.get('/health').json()['running'] == '0')
    again = journey.stream(spec)
    assert journey.finish(again)['status'] == 'succeeded'
    steps.append({'step': 2, 'expected': 'Completed stream releases identity', 'actual': {'running': journey.client.get('/health').json()['running'], 'resubmitted': True}})


def causes(journey, steps):
    for index, (first, second, score) in enumerate([('budget', 'user', True), ('user', 'budget', False), ('unknown-future-cause', 'budget', False)]):
        journey.requested.clear()
        journey.release.clear()
        spec = journey.spec('stop-cause-' + str(index))
        state = journey.stream(spec)
        wait(lambda: journey.requested.is_set() or (not state['thread'].is_alive() and journey.fail_state(state)), 90)
        assert journey.stop(spec['search_id'], first)['stopped']
        journey.stop(spec['search_id'], second)
        terminal = journey.finish(state)
        assert terminal['status'] == 'stopped', terminal
        assert ('bestTestScore' in terminal) == score, terminal
        text = json.dumps(state['events'])
        expected_reason = 'the search budget' if first == 'budget' else 'a user stop'
        assert expected_reason in text, text
        forbidden = 'a user stop' if first == 'budget' else 'the search budget'
        assert forbidden not in text, text
        steps.append({'step': index + 1, 'expected': 'First cause owns terminal and held-out branch', 'actual': {'first': first, 'second': second, 'terminal': terminal}})
        journey.release.set()


def stop_isolation(journey, steps):
    stopped_spec = journey.spec('parallel-stopped')
    healthy_spec = journey.spec('parallel-healthy')
    stopped_run = journey.stream(stopped_spec)
    healthy_run = journey.stream(healthy_spec)
    wait(lambda: len(journey.calls) == 2, 90)
    assert journey.client.get('/health').json()['running'] == '2'
    assert journey.stop(stopped_spec['search_id'], 'user') == {'stopped': True}
    stopped = journey.finish(stopped_run)
    assert stopped['status'] == 'stopped', stopped
    assert 'bestTestScore' not in stopped, stopped
    assert healthy_run['thread'].is_alive(), healthy_run
    assert journey.client.get('/health').json()['running'] == '1'
    assert journey.stop(stopped_spec['search_id'], 'user') == {'stopped': False}

    journey.release.set()
    healthy = journey.finish(healthy_run)
    assert healthy['status'] == 'succeeded', healthy
    assert healthy['bestTestScore'] == 0.7, healthy
    assert journey.client.get('/health').json()['running'] == '0'
    steps.append({'step': 1, 'expected': 'Stopping one search leaves its peer running and able to publish its result',
                  'actual': {'stopped': stopped, 'healthy': healthy}})


def stop_auth(journey, steps):
    spec = journey.spec('protected-active-stop')
    run = journey.stream(spec)
    wait(lambda: journey.requested.is_set(), 90)
    path = '/runs/' + spec['search_id'] + '/stop'
    with httpx.Client(base_url=journey.origin, timeout=10, trust_env=False) as other_client:
        missing = other_client.post(path, json={'cause': 'user'})
        incorrect = other_client.post(path, json={'cause': 'user'}, headers={'authorization': 'Bearer wrong-local-token'})
    for response in (missing, incorrect):
        assert response.status_code == 401, response.text
        assert response.json() == {'detail': 'invalid internal token'}
    assert journey.client.get('/health').json()['running'] == '1'
    journey.release.set()
    terminal = journey.finish(run)
    assert terminal['status'] == 'succeeded', terminal
    assert terminal['bestTestScore'] == 0.7, terminal
    assert journey.stop(spec['search_id'], 'user') == {'stopped': False}
    steps.append({'step': 1, 'expected': 'Requests without the configured token cannot stop an active search',
                  'actual': {'refusals': [missing.status_code, incorrect.status_code], 'terminal': terminal}})


def judged_probe_spec(journey, identifier):
    spec = journey.spec(identifier)
    spec.update(sandbox={}, baseline_code='Owned initial analysis with a measured conclusion.',
                rubric='Grade whether the conclusion is supported by observations, from 0 to 10.',
                source_material='Owned supplied observations: baseline readings are 3, 4, and 5.',
                judge=research_endpoint(journey))
    spec['scorecard']['criteria'][0]['measure'] = {
        'kind': 'llm_judge', 'blind': True, 'scale': {'min': 0, 'max': 10}, 'samplesPerCandidate': 1,
        'split': {'gateShards': 3, 'rolloutShards': 3, 'testShards': 0, 'shardRows': 1, 'seed': 0},
    }
    return spec


def probe_judged_input(journey, steps):
    spec = judged_probe_spec(journey, 'probe-judged-input')
    journey.answer = lambda body: '6' if spec['baseline_code'] in str(body['messages']) else '2'
    journey.release.set()
    response = journey.client.post('/probe', json=spec)
    assert response.status_code == 200, response.text
    probe = response.json()
    assert probe['flat'] is False and probe['baseline'] == 0.6 and probe['worsened'] == 0.2
    prompts = [str(call['messages']) for call in journey.calls]
    assert prompts and all(spec['source_material'] in prompt and spec['rubric'] in prompt for prompt in prompts)
    assert any(spec['baseline_code'] in prompt for prompt in prompts)
    assert any('This work did some things' in prompt for prompt in prompts)
    assert journey.client.get('/health').json()['running'] == '0'
    steps.append({'step': 1, 'expected': 'The HTTP probe sends both drafts with the same rubric and evidence and reports distinct marks',
                  'actual': probe})


def probe_flat_judge(journey, steps):
    spec = judged_probe_spec(journey, 'probe-flat-judge')
    journey.answer = lambda body: '5' if spec['baseline_code'] in str(body['messages']) else '5.02'
    journey.release.set()
    response = journey.client.post('/probe', json=spec)
    assert response.status_code == 200, response.text
    probe = response.json()
    assert probe['flat'] is True and probe['baseline'] != probe['worsened']
    assert len(journey.calls) >= 2 and journey.client.get('/health').json()['running'] == '0'
    steps.append({'step': 1, 'expected': 'A judge that barely distinguishes the two drafts reports a flat probe', 'actual': probe})


def probe_empty_baseline(journey, steps):
    spec = judged_probe_spec(journey, 'probe-empty')
    spec['baseline_code'] = '  \n '
    response = journey.client.post('/probe', json=spec)
    assert response.status_code == 400, response.text
    detail = response.json()['detail']
    assert detail['code'] == 'probe_failed' and 'no starting point' in detail['message']
    assert not journey.calls and journey.client.get('/health').json()['running'] == '0'
    steps.append({'step': 1, 'expected': 'A missing baseline refuses before contacting the judge or registering a run', 'actual': detail})


def sandbox_refusal_preserves_identity(journey, steps):
    spec = journey.spec('sandbox-required-search')
    refused = journey.client.post('/runs', json={**spec, 'sandbox': {}})
    assert refused.status_code == 400 and refused.json()['detail']['code'] == 'sandbox_unavailable'
    assert not journey.calls and journey.client.get('/health').json()['running'] == '0'
    journey.release.set()
    settled = journey.finish(journey.stream(spec))
    assert settled['status'] == 'succeeded' and settled['bestTestScore'] == 0.7
    steps.append({'step': 1, 'expected': 'Admission without isolation declines without consuming the search identity',
                  'actual': {'refusal': refused.status_code, 'retried': settled}})


def stream_cursor_offset(journey, steps):
    spec = journey.spec('cursor-offset-search')
    spec['resume_from_sequence'] = 321
    state = journey.stream(spec)
    assert journey.finish(state)['status'] == 'failed'
    assert not journey.calls and journey.client.get('/health').json()['running'] == '0'
    assert all(row['event']['type'] not in ('search_started', 'seeded', 'expanded') for row in state['events'])
    assert any('cannot be resumed' in row['event'].get('message', '') for row in state['events'])
    sequences = [row['sequence'] for row in state['events']]
    assert sequences == list(range(322, 322 + len(sequences)))
    steps.append({'step': 1, 'expected': 'A refused resume uses the supplied cursor without dispatching a new candidate or a model request',
                  'actual': {'first': sequences[0], 'last': sequences[-1]}})


def event_bodies(state, event_type):
    return [record['event'] for record in state['events'] if record['event']['type'] == event_type]


def expect_idle(journey):
    wait(lambda: journey.client.get('/health').json()['running'] == '0')


def stub_spec(journey, identifier, **changes):
    return {**journey.spec(identifier), 'engine': 'stub', 'sandbox': {}, 'llm': {}, **changes}


def unknown_algorithm_leaves_search_id_retryable(journey, steps):
    spec = stub_spec(journey, 'algorithm-then-retry')
    refused = journey.client.post('/runs', json={**spec, 'algorithm': 'owned-unknown'})
    assert refused.status_code == 400 and refused.json()['detail']['code'] == 'unknown_algorithm'
    assert not journey.calls and journey.client.get('/health').json()['running'] == '0'
    corrected = journey.stream({**spec, 'algorithm': 'era'})
    assert journey.finish(corrected)['status'] == 'succeeded'
    assert event_bodies(corrected, 'search_started')[0]['algorithm'] == 'era'
    expect_idle(journey)
    steps.append({'expected': 'Refusal leaves the id usable for a supported algorithm',
                  'actual': {'first': refused.status_code, 'actualAlgorithm': 'era'}})


def unknown_engine_does_not_open_a_provider_request(journey, steps):
    spec = journey.spec('engine-then-retry')
    refused = journey.client.post('/runs', json={**spec, 'engine': 'owned-unknown'})
    assert refused.status_code == 400 and refused.json()['detail']['code'] == 'unknown_engine'
    assert not journey.calls and journey.client.get('/health').json()['running'] == '0'
    journey.release.set()
    retried = journey.stream(spec)
    assert journey.finish(retried)['status'] == 'succeeded'
    assert journey.calls
    steps.append({'expected': 'The unknown engine fails before dispatch and a real engine can use the id',
                  'actual': {'first': refused.status_code, 'modelRequestsAfterRetry': len(journey.calls)}})


def stub_uses_the_external_cursor_for_every_event(journey, steps):
    spec = stub_spec(journey, 'stub-cursor', resume_from_sequence=24, expansions=5, workers=3)
    state = journey.stream(spec)
    terminal = journey.finish(state)
    sequences = [record['sequence'] for record in state['events']]
    assert sequences == list(range(25, 25 + len(sequences)))
    assert terminal['status'] == 'succeeded' and terminal['candidates'] == 6
    assert [event['worker'] for event in event_bodies(state, 'expanded')] == [0, 1, 2, 0, 1]
    assert not journey.calls
    steps.append({'expected': 'A deterministic stub stream starts beyond the previous cursor and labels workers',
                  'actual': {'first': sequences[0], 'last': sequences[-1], 'candidates': terminal['candidates']}})


def stub_stream_preserves_distinct_failed_and_constraint_nodes(journey, steps):
    state = journey.stream(stub_spec(journey, 'stub-scientific-outcome', expansions=6, baseline_score=0.25))
    terminal = journey.finish(state)
    expanded = {item['nodeIndex']: item for item in event_bodies(state, 'expanded')}
    merged = {item['nodeIndex']: item for item in event_bodies(state, 'merged')}
    assert event_bodies(state, 'seeded')[0]['baselineScore'] == 0.25
    assert expanded[3]['valid'] is False and expanded[3]['score'] is None
    assert expanded[5]['valid'] is True and merged[5]['category'] == 'constraint-violated'
    assert merged[5]['rejectedBy'] == 'too-slow' and merged[5]['accepted'] is False
    assert merged[3]['category'] == 'below-threshold' and merged[3]['accepted'] is False
    assert terminal['status'] == 'succeeded'
    steps.append({'expected': 'The shipped mock engine keeps failure and veto records separate on NDJSON',
                  'actual': {'baseline': 0.25, 'failed': expanded[3], 'veto': merged[5]}})


def waiting_model_does_not_consume_stream_sequence_for_heartbeat(journey, steps):
    spec = journey.spec('waiting-heartbeat')
    state = journey.stream(spec)
    try:
        wait(lambda: journey.requested.is_set(), 40)
        wait(lambda: '' in state['lines'], 23)
        assert journey.client.get('/health').json()['running'] == '1'
        assert not event_bodies(state, 'search_finished')
    finally:
        journey.release.set()
    terminal = journey.finish(state)
    assert terminal['status'] == 'succeeded'
    sequences = [record['sequence'] for record in state['events']]
    assert sequences == list(range(1, len(sequences) + 1))
    assert len(state['lines']) > len(sequences)
    steps.append({'expected': 'A blocked real model turn keeps the socket live without spending a sequence',
                  'actual': {'heartbeats': len(state['lines']) - len(sequences), 'completed': terminal['status']}})


def bad_parallel_mode_finishes_failed_and_allows_serial_retry(journey, steps):
    spec = journey.spec('mode-then-corrected')
    bad = journey.stream({**spec, 'workers': 2, 'options': {'mode': 'owned-invalid'}})
    assert journey.finish(bad)['status'] == 'failed'
    assert any('unknown search mode' in row['message'] for row in event_bodies(bad, 'log'))
    assert not journey.calls
    expect_idle(journey)
    journey.release.set()
    corrected = journey.stream({**spec, 'options': {'mode': 'serial'}})
    assert journey.finish(corrected)['status'] == 'succeeded'
    assert journey.calls
    steps.append({'expected': 'A mode error publishes a failed terminal and releases the search identity',
                  'actual': {'error': event_bodies(bad, 'log')[-1]['message'], 'retried': True}})


def mixed_measurement_card_refuses_before_seed(journey, steps):
    spec = journey.spec('mixed-domain-card')
    other = copy.deepcopy(spec['scorecard']['criteria'][0])
    other['id'] = 'other'
    other['measure']['kind'] = 'llm_judge'
    spec['scorecard']['criteria'].append(other)
    state = journey.stream(spec)
    assert journey.finish(state)['status'] == 'failed'
    assert not event_bodies(state, 'seeded') and not journey.calls
    assert any('mixes the measurement kinds' in row['message'] for row in event_bodies(state, 'log'))
    expect_idle(journey)
    steps.append({'expected': 'One engine cannot silently measure only part of a mixed scorecard',
                  'actual': {'diagnostic': event_bodies(state, 'log')[-1]['message'], 'modelCalls': 0}})


def custom_script_requires_evaluator_before_mutation(journey, steps):
    spec = journey.spec('missing-evaluator')
    state = journey.stream({**spec, 'script': ''})
    assert journey.finish(state)['status'] == 'failed'
    assert not journey.calls and not event_bodies(state, 'seeded')
    assert any('script' in row['message'].lower() for row in event_bodies(state, 'log'))
    expect_idle(journey)
    journey.release.set()
    corrected = journey.stream(spec)
    assert journey.finish(corrected)['status'] == 'succeeded'
    assert event_bodies(corrected, 'seeded')
    steps.append({'expected': 'A missing scripted evaluator fails before the seed; the corrected script works',
                  'actual': {'firstTerminal': 'failed', 'secondTerminal': 'succeeded'}})


def serial_execution_warns_that_requested_workers_will_not_be_used(journey, steps):
    spec = journey.spec('serial-worker-cap')
    spec.update(workers=4, options={'mode': 'serial'})
    journey.release.set()
    state = journey.stream(spec)
    assert journey.finish(state)['status'] == 'succeeded'
    assert any('asked for 4 workers' in row['message'] and 'mode is serial' in row['message']
               for row in event_bodies(state, 'log'))
    expansions = event_bodies(state, 'expanded')
    assert expansions and {event.get('worker', 0) for event in expansions} == {0}
    steps.append({'expected': 'Serial execution diagnoses ignored workers and emits single-worker activity',
                  'actual': {'workersRequested': 4, 'workerIds': sorted({event.get('worker', 0) for event in expansions})}})


def judged_search_keeps_the_judge_token_separate_from_the_mutator(journey, steps):
    spec = judged_probe_spec(journey, 'distinct-judge-credential')
    spec['judge']['token'] = 'owned-judge-only'
    spec['expansions'] = 1
    spec['scorecard']['criteria'][0]['measure']['split'].update(gateShards=4, rolloutShards=4)
    revision = 'Owned revised analysis with a stronger evidence interpretation.'

    def answer(body, authorization):
        prompt = json.dumps(body['messages'])
        if authorization == 'Bearer owned-judge-only':
            return '6' if spec['baseline_code'] in prompt else '8'
        return f'Revised the interpretation.\n\n```\n{revision}\n```'

    journey.respond = answer
    journey.release.set()
    state = journey.stream(spec)
    actual = journey.finish(state)
    assert actual['status'] == 'succeeded', event_bodies(state, 'log')
    assert {header for _, header in journey.model_requests} == {'Bearer owned-judge-only', 'Bearer owned-model-only'}
    graded = [json.dumps(body['messages']) for body, header in journey.model_requests if header == 'Bearer owned-judge-only']
    assert all(spec['source_material'] in prompt and spec['rubric'] in prompt for prompt in graded)
    assert any(spec['baseline_code'] in prompt for prompt in graded)
    assert any(revision in prompt for prompt in graded)
    steps.append({'expected': 'A model-graded search sends judge prompts with the dedicated judge token',
                  'actual': {'modelCalls': len(journey.calls), 'terminal': actual['status']}})


def probe_reply(journey, spec, status):
    journey.release.set()
    response = journey.client.post('/probe', json=spec)
    assert response.status_code == status, response.text
    expect_idle(journey)
    return response.json()


def grading_prompt(body):
    return '\n'.join(message['content'] for message in body['messages']
                     if isinstance(message.get('content'), str))


def probe_samples_use_the_median(journey, steps):
    spec = judged_probe_spec(journey, 'probe-repetition-median')
    measure = spec['scorecard']['criteria'][0]['measure']
    measure.update(samplesPerCandidate=2, varianceThreshold=0.35)
    grades = {0: '5', 1: '5', 1000: '5', 1001: '6', 2000: '6', 2001: '8'}
    observed = []

    def respond(body):
        prompt = grading_prompt(body)
        seed = int(re.search(r'Grading pass (\d+);', prompt).group(1))
        baseline = spec['baseline_code'] in prompt
        observed.append((baseline, seed))
        return grades[seed] if baseline else '2'

    journey.answer = respond
    body = probe_reply(journey, spec, 200)
    assert body == {'baseline': 0.55, 'flat': False, 'label': 'content replaced with empty phrases', 'worsened': 0.2}
    # Each candidate's parallel graders may arrive in any order. Keep the
    # phase order and require exactly one request per expected seed.
    assert sorted(observed[:len(grades)]) == [(True, seed) for seed in grades]
    assert sorted(observed[len(grades):]) == [(False, seed) for seed in grades]
    steps.append({'expected': 'Independent grading repeats contribute to the normalized median', 'actual': body})


def probe_spread_has_an_explicit_diagnostic(journey, steps):
    spec = judged_probe_spec(journey, 'probe-unstable-grader')
    spec['scorecard']['criteria'][0]['measure']['varianceThreshold'] = 0.1
    grades = iter(['2', '6', '9'])
    journey.answer = lambda _body: next(grades)
    result = probe_reply(journey, spec, 400)['detail']
    assert result['code'] == 'probe_failed'
    assert 'scoring is unstable on its own terms' in result['message']
    assert 'spread across 3 gradings' in result['message']
    assert len(journey.calls) == 3
    assert all(spec['baseline_code'] in grading_prompt(call) for call in journey.calls)
    steps.append({'expected': 'Excessive variance names a grading failure before evaluating the damaged copy', 'actual': result})


def probe_missing_grades_are_not_zero_scores(journey, steps):
    spec = judged_probe_spec(journey, 'probe-absent-grades')
    journey.answer = lambda _body: 'Unable to grade the given draft'
    detail = probe_reply(journey, spec, 400)['detail']
    assert detail['code'] == 'probe_failed'
    assert 'only 0 usable grades' in detail['message']
    assert len(journey.calls) == 3
    assert all(spec['baseline_code'] in grading_prompt(call) for call in journey.calls)
    steps.append({'expected': 'An unavailable baseline grade is a refusal rather than a numeric zero', 'actual': detail})


def probe_unrated_damaged_copy_remains_unknown(journey, steps):
    spec = judged_probe_spec(journey, 'probe-unknown-damage')
    journey.answer = lambda body: '6' if spec['baseline_code'] in grading_prompt(body) else 'No grade available'
    observed = probe_reply(journey, spec, 200)
    assert observed == {'baseline': 0.6, 'flat': False, 'label': 'content replaced with empty phrases', 'worsened': None}
    assert len(journey.calls) == 6
    assert all('This work did some things' in grading_prompt(call) for call in journey.calls[3:])
    steps.append({'expected': 'A graded baseline and ungraded damage preserve their different outcomes', 'actual': observed})


def probe_honors_the_actual_grading_scale(journey, steps):
    spec = judged_probe_spec(journey, 'probe-alternate-scale')
    spec['scorecard']['criteria'][0]['measure']['scale'] = {'min': 20, 'max': 40}
    journey.answer = lambda body: '30' if spec['baseline_code'] in grading_prompt(body) else '10'
    observed = probe_reply(journey, spec, 200)
    assert observed == {'baseline': 0.5, 'flat': False, 'label': 'content replaced with empty phrases', 'worsened': 0.0}
    assert len(journey.calls) == 6
    assert all('between 20.0 and 40.0' in grading_prompt(call) for call in journey.calls)
    steps.append({'expected': 'A nonzero lower endpoint clamps an out-of-range grade before normalization', 'actual': observed})


def probe_omits_an_empty_source_section(journey, steps):
    spec = judged_probe_spec(journey, 'probe-no-source-block')
    spec['source_material'] = '\n  \t'
    spec['scorecard']['criteria'][0]['measure']['split'] = {'gateShards': 1, 'rolloutShards': 7, 'testShards': 9}
    journey.answer = lambda body: '6' if spec['baseline_code'] in grading_prompt(body) else '3'
    observed = probe_reply(journey, spec, 200)
    assert observed['baseline'] == 0.6 and observed['worsened'] == 0.3
    assert len(journey.calls) == 2
    for call in journey.calls:
        prompt = grading_prompt(call)
        assert spec['rubric'] in prompt and '## Source material' not in prompt
        assert 'Grading pass 0;' in prompt
    steps.append({'expected': 'An empty source omits its heading and only the gate requests grading', 'actual': observed})


def missing_judge_does_not_use_mutator(journey, steps):
    spec = judged_probe_spec(journey, 'search-no-judge-credential')
    spec['judge'].pop('token')
    spec['scorecard']['criteria'][0]['measure']['split'].update(gateShards=4, rolloutShards=4)
    journey.release.set()
    failed = journey.stream(spec)
    assert journey.finish(failed)['status'] == 'failed'
    assert not journey.calls and not event_bodies(failed, 'seeded')
    assert any('given no access' in row['message'] for row in event_bodies(failed, 'log'))
    expect_idle(journey)
    retry = journey.stream(stub_spec(journey, spec['search_id'], expansions=1))
    assert journey.finish(retry)['status'] == 'succeeded'
    steps.append({'expected': 'A missing judge token refuses grading without borrowing the mutation token', 'actual': 'failed and released'})


def invalid_prior_is_refused_before_search_start(journey, steps):
    spec = judged_probe_spec(journey, 'search-invalid-prior')
    spec['options'] = {'prior_exponent': -0.75}
    journey.release.set()
    state = journey.stream(spec)
    assert journey.finish(state)['status'] == 'failed'
    assert not journey.calls and not event_bodies(state, 'search_started')
    assert any('prior_exponent must be a non-negative number' in row['message'] for row in event_bodies(state, 'log'))
    expect_idle(journey)
    steps.append({'expected': 'A negative prior is diagnosed before search admission events and model calls', 'actual': state['events']})


def unknown_normalization_is_refused_before_grading(journey, steps):
    spec = judged_probe_spec(journey, 'search-invalid-normalization')
    spec['scorecard']['criteria'][0]['normalize'] = {'kind': 'unregistered-scaling'}
    journey.release.set()
    state = journey.stream(spec)
    assert journey.finish(state)['status'] == 'failed'
    assert not journey.calls and not event_bodies(state, 'search_started')
    assert any('unregistered-scaling' in row['message'] and 'supported are' in row['message']
               for row in event_bodies(state, 'log'))
    expect_idle(journey)
    steps.append({'expected': 'Unsupported normalization gets a searchable terminal diagnostic', 'actual': state['events']})


def rejected_stop_preserves_the_active_grading_run(journey, steps):
    spec = journey.spec('search-stop-reason-bound')
    state = journey.stream(spec)
    wait(lambda: journey.requested.is_set(), 90)
    path = '/runs/' + spec['search_id'] + '/stop'
    refused = journey.client.post(path, json={'cause': 'user', 'reason': 'a' * 301})
    assert refused.status_code == 422
    assert any(problem['loc'][-1] == 'reason' for problem in refused.json()['detail'])
    assert journey.client.get('/health').json()['running'] == '1'
    assert state['thread'].is_alive()
    corrected = journey.client.post(path, json={'cause': 'user', 'reason': 'Stopping after sample review'})
    assert corrected.status_code == 200 and corrected.json() == {'stopped': True}
    assert journey.finish(state)['status'] == 'stopped'
    assert 'Stopping after sample review' in json.dumps(state['events'])
    expect_idle(journey)
    steps.append({'expected': 'An invalid stop reason leaves work running until a valid stop arrives', 'actual': refused.status_code})


def research_command(journey, operation, identifier='', **kwargs):
    response = journey.client.post('/idea-tree/research/command', json={
        'projectId':'owned-project', 'sessionId':'owned-session', 'researchId':identifier,
        'operation':operation, **kwargs})
    assert response.status_code == 200, response.text
    return response.json()


def research_endpoint(journey):
    return {'url':f'http://127.0.0.1:{journey.provider.server_port}/v1/chat/completions', 'token':'owned-model-only'}


def research_restart(journey, steps):
    # The parent owns cleanup; replace its process/client with the real restart.
    for operation in ['pause','end']:
        identifier = 'research-' + operation
        journey.requested.clear()
        research_command(journey, 'create', identifier, objective='Owned restart persistence experiment', llm=research_endpoint(journey), settings={'maxRounds':2})
        assert journey.requested.wait(30)
        pending = research_command(journey, operation, identifier)
        assert pending['research']['status'] == 'pausing', pending
        state_path = journey.root / 'data/idea-research/owned-project/owned-session' / (identifier+'.json')
        saved = json.loads(state_path.read_text())
        assert saved['pendingStop'] == operation and saved['status'] == 'pausing'
        assert any(activity['status']=='running' for activity in saved['activities'])
        journey.process.kill()
        journey.process.wait(5)
        journey.close()
        replacement = Journey(journey.root)
        journey.__dict__.update(replacement.__dict__)
        restored = research_command(journey, 'get', identifier)
        expected = 'paused' if operation == 'pause' else 'ended'
        assert restored['research']['status'] == expected, restored
        saved = json.loads(state_path.read_text())
        assert 'pendingStop' not in saved
        assert all(activity['status'] != 'running' for activity in saved['activities'])
        listed = research_command(journey, 'list')['items']
        assert any(item['research']['id']==identifier and item['research']['status']==expected for item in listed)
        with journey.client.stream('POST','/idea-tree/research/events',json={'projectId':'owned-project','sessionId':'owned-session','researchId':identifier,'operation':'events'}) as response:
            frames = [json.loads(line[6:]) for line in response.iter_lines() if line.startswith('data: ')]
        assert len(frames)==1 and frames[0]['graph']['full']
        assert frames[0]['research']['status']==expected
        assert not journey.calls
        if operation == 'end':
            response = journey.client.post('/idea-tree/research/command',json={'projectId':'owned-project','sessionId':'owned-session','researchId':identifier,'operation':'continue','llm':research_endpoint(journey)})
            assert response.status_code==409 and not journey.calls, response.text
        else:
            research_command(journey, 'continue', identifier, llm=research_endpoint(journey))
            assert journey.requested.wait(30)
            assert json.loads(state_path.read_text())['round']==saved['round']
            # End the resumed real engine before testing the other restart branch.
            journey.process.kill(); journey.process.wait(5); journey.close()
            replacement=Journey(journey.root); journey.__dict__.update(replacement.__dict__)
        steps.append({'step':len(steps)+1,'expected':'Persisted '+operation+' survives an actual killed process and boot reconciliation','actual':{'status':expected,'pendingStopRemoved':True,'continuedOnlyWhenExplicit':operation=='pause'}})


def research_answer(body):
    payload=json.loads(body['messages'][-1]['content'])
    if 'selectedParentIds' in payload:
        value={'candidates':[{'parentId':payload['selectedParentIds'][0],'direction':'Owned distinct mechanism','hypothesis':'Owned scientific hypothesis'}], 'reason':'One bounded direction'}
    else:
        value={'text':'Owned independent assessment','score':6,'strengths':[],'failureModes':[],'uncertainties':[],'evidenceGaps':[],'recommendedNextMoves':[],'constraintFlags':[],'confidence':0.5}
    time.sleep(0.15)
    return json.dumps(value)


def research_subscribers(journey, steps):
    journey.answer=research_answer
    identifier='research-subscribers'
    research_command(journey,'create',identifier,objective='Compare one bounded scientific direction',llm=research_endpoint(journey),settings={'maxRounds':1,'candidatesPerRound':1,'maxSearchRounds':1})
    assert journey.requested.wait(30)
    bodies={'projectId':'owned-project','sessionId':'owned-session','researchId':identifier,'operation':'events'}
    def subscriber(slow=False, first_only=False):
        state={'frames':[],'error':None}
        def read():
            try:
                with journey.client.stream('POST','/idea-tree/research/events',json=bodies) as response:
                    assert response.status_code==200
                    for line in response.iter_lines():
                        if line.startswith('data: '):
                            state['frames'].append(json.loads(line[6:]))
                            if first_only:return
                            if slow:time.sleep(0.25)
            except BaseException as error:state['error']=error
        state['thread']=threading.Thread(target=read,daemon=True);state['thread'].start();return state
    first=subscriber(slow=True); disconnected=subscriber(first_only=True)
    wait(lambda:first['frames'] and disconnected['frames'])
    disconnected['thread'].join(3)
    assert not disconnected['thread'].is_alive()
    journey.release.set()
    wait(lambda:len(first['frames'])>=3)
    reconnect=subscriber()
    for state in [first,reconnect]:
        state['thread'].join(45)
        assert not state['thread'].is_alive(),state
        assert state['error'] is None,state
        assert state['frames'][0]['graph']['full'] is True
        assert state['frames'][-1]['research']['status']=='completed',state['frames'][-1]
    calls=len(journey.calls)
    full=research_command(journey,'get',identifier)['graph']
    for state in [first,reconnect]:
        nodes={};edges={};revision=None
        for frame in state['frames']:
            graph=frame['graph']
            if graph['full']:
                nodes={};edges={}
            else:assert graph['since']==revision,graph
            revision=graph['revision']
            for item in graph['nodes']:nodes[item['id']]=item
            for item in graph['edges']:edges[(item['source'],item['target'],item['type'])]=item
            for removed in graph['removed']:nodes.pop(removed,None)
        assert set(nodes)=={item['id'] for item in full['nodes']}
        assert edges=={(item['source'],item['target'],item['type']):item for item in full['edges']}
        # Command GET carries heavy text; live graph intentionally omits it.
        for item in full['nodes']:
            assert nodes[item['id']]['status']==item['status']
    assert len(journey.calls)==calls
    assert any(not frame['graph']['full'] and len(frame['graph']['nodes'])<len(full['nodes']) for frame in first['frames'][1:])
    steps.append({'step':1,'expected':'Two actual SSE subscribers and reconnect converge through independent cursors','actual':{'slowFrames':len(first['frames']),'reconnectFrames':len(reconnect['frames']),'revision':full['revision'],'nodes':len(full['nodes']),'modelCalls':calls}})


def research_snapshot(identifier, *, status='paused', **research):
    return {
        'research': {'id': identifier, 'objective': 'Compare reproducible input summaries', 'status': status,
                     'settings': {}, **research},
        'graph': {'nodes': [
            {'id': 'root', 'parentId': None, 'hypothesis': 'Compare two branches', 'kind': 'direction', 'depth': 0},
            {'id': 'child', 'parentId': 'root', 'hypothesis': 'Check the first summary', 'kind': 'candidate', 'depth': 1},
        ]},
    }


def reopen_research(journey):
    journey.close()
    replacement = Journey(journey.root)
    journey.__dict__.update(replacement.__dict__)


def research_import_structure(journey, steps):
    identifier = 'research-validated-tree'
    snapshot = research_snapshot(identifier)
    for parent, message in [('missing', 'Invalid research tree parent'), ('grandchild', 'Invalid research tree reachability')]:
        invalid = copy.deepcopy(snapshot)
        invalid['graph']['nodes'][1]['parentId'] = parent
        invalid['graph']['nodes'].append({'id': 'grandchild', 'parentId': 'child', 'hypothesis': 'A result',
                                            'kind': 'candidate', 'depth': 2})
        refusal = journey.client.post('/idea-tree/research/command', json={
            'projectId': 'owned-project', 'sessionId': 'owned-session', 'operation': 'import', 'snapshot': invalid,
        })
        assert refusal.status_code == 400 and refusal.json()['detail'] == message, refusal.text
        assert research_command(journey, 'list')['items'] == []
    snapshot['graph']['nodes'][0]['childrenIds'] = ['untrusted-cached-child']
    snapshot['graph']['nodes'][1]['childrenIds'] = ['root']
    restored = research_command(journey, 'import', snapshot=snapshot)
    nodes = {node['id']: node for node in restored['graph']['nodes']}
    assert nodes['root']['childrenIds'] == ['child'] and nodes['child']['childrenIds'] == []
    assert research_command(journey, 'get', identifier)['graph']['edges'] == restored['graph']['edges']
    steps.append({'step': 1, 'expected': 'Only a connected parent graph is committed and the cached child list is rebuilt',
                  'actual': list(nodes)})


def research_import_running(journey, steps):
    identifier = 'research-imported-active'
    incoming = research_snapshot(identifier, status='pausing', pendingStop='end', activities=[
        {'id': 'previous-stage', 'status': 'completed'}, {'id': 'uncertain-stage', 'status': 'running'},
    ])
    restored = research_command(journey, 'import', snapshot=incoming)
    assert restored['research']['status'] == 'interrupted'
    assert 'pendingStop' not in restored['research']
    assert [a['status'] for a in restored['research']['activities']] == ['completed', 'stopped']
    assert research_command(journey, 'revisions')['items'][0]['active'] is False
    reopen_research(journey)
    after = research_command(journey, 'get', identifier)['research']
    assert after['status'] == 'interrupted' and after['activities'] == restored['research']['activities']
    assert not journey.calls
    steps.append({'step': 1, 'expected': 'Restored work is interrupted and never resumes the source stop or model work',
                  'actual': after['status']})


def research_materials_readback(journey, steps):
    identifier = 'research-restored-materials'
    material = 'Measurement note α\nOnly supplied observations should enter this archive. ✅'
    research_command(journey, 'import', snapshot=research_snapshot(identifier, materials=material))
    reopen_research(journey)
    ordinary = research_command(journey, 'get', identifier)
    extended = research_command(journey, 'get', identifier, includeMaterials=True)
    assert 'materials' not in ordinary['research']
    assert all('materials' not in item['research'] for item in research_command(journey, 'list')['items'])
    assert extended['research']['materials'] == material and extended['graph'] == ordinary['graph']
    steps.append({'step': 1, 'expected': 'Archive extraction retains the original Unicode source text; ordinary reads omit it',
                  'actual': extended['research']['materials']})


def research_duplicate_import(journey, steps):
    identifier = 'research-import-collision'
    incoming = research_snapshot(identifier, materials='first recovery source')
    research_command(journey, 'import', snapshot=incoming)
    reopen_research(journey)
    before = research_command(journey, 'get', identifier, includeMaterials=True)
    incoming['research']['materials'] = 'later conflicting recovery source'
    refused = journey.client.post('/idea-tree/research/command', json={
        'projectId': 'owned-project', 'sessionId': 'owned-session', 'operation': 'import', 'snapshot': incoming,
    })
    assert refused.status_code == 409 and refused.json()['detail'] == 'Research already exists'
    assert research_command(journey, 'get', identifier, includeMaterials=True) == before
    assert len(research_command(journey, 'list')['items']) == 1
    steps.append({'step': 1, 'expected': 'A second import cannot replace a restored research after process restart',
                  'actual': refused.status_code})


def research_parallel_sessions(journey, steps):
    first = 'research-local-one'
    second = 'research-local-two'
    objective = 'Compare two simple ranking rules'
    research_command(journey, 'create', first, objective=objective, llm=research_endpoint(journey))
    assert journey.requested.wait(20)
    refusal = journey.client.post('/idea-tree/research/command', json={
        'projectId': 'owned-project', 'sessionId': 'owned-session', 'operation': 'create', 'researchId': 'same-session',
        'objective': objective, 'llm': research_endpoint(journey),
    })
    assert refusal.status_code == 409 and 'already has running research' in refusal.json()['detail']
    research_command(journey, 'create', second, sessionId='sibling-session', objective=objective, llm=research_endpoint(journey))
    wait(lambda: len(journey.calls) == 2)
    assert research_command(journey, 'get', first)['research']['status'] == 'running'
    assert research_command(journey, 'get', second, sessionId='sibling-session')['research']['status'] == 'running'
    research_command(journey, 'end', first)
    wait(lambda: research_command(journey, 'get', first)['research']['status'] == 'ended')
    assert research_command(journey, 'get', second, sessionId='sibling-session')['research']['status'] == 'running'
    research_command(journey, 'end', second, sessionId='sibling-session')
    wait(lambda: research_command(journey, 'get', second, sessionId='sibling-session')['research']['status'] == 'ended')
    steps.append({'step': 1, 'expected': 'Same-session admission is serialized while an independent session keeps its own run',
                  'actual': {'refused': refusal.status_code, 'modelCalls': len(journey.calls)}})


def research_delete_active(journey, steps):
    first = 'research-delete-active'
    sibling = 'research-keep-sibling'
    research_command(journey, 'import', sessionId='sibling-session', snapshot=research_snapshot(sibling))
    research_command(journey, 'create', first, objective='Compare simple inputs', llm=research_endpoint(journey))
    assert journey.requested.wait(20)
    assert research_command(journey, 'delete') == {'deleted': True}
    wait(lambda: not research_command(journey, 'list')['items'])
    reopen_research(journey)
    assert not research_command(journey, 'list')['items']
    assert research_command(journey, 'get', sibling, sessionId='sibling-session')['research']['status'] == 'paused'
    steps.append({'step': 1, 'expected': 'Deleting the active session settles research and leaves no projection after restart',
                  'actual': {'deleted': first, 'retained': sibling}})


def research_budget_terminal(journey, steps):
    identifier = 'research-token-budget'
    research_command(journey, 'create', identifier, objective='Compare simple inputs with a tiny budget',
                     llm=research_endpoint(journey), settings={'maxTokens': 1})
    wait(lambda: research_command(journey, 'get', identifier)['research']['status'] == 'budget_exhausted')
    assert not journey.calls
    reopen_research(journey)
    for operation in ('pause', 'end'):
        assert research_command(journey, operation, identifier)['research']['status'] == 'budget_exhausted'
    response = journey.client.post('/idea-tree/research/command', json={
        'projectId': 'owned-project', 'sessionId': 'owned-session', 'operation': 'continue', 'researchId': identifier,
        'llm': research_endpoint(journey),
    })
    assert response.status_code == 409 and 'exhausted its token budget' in response.json()['detail']
    assert not journey.calls
    steps.append({'step': 1, 'expected': 'A spent token budget is terminal across all control commands and a restart',
                  'actual': {'resumeStatus': response.status_code, 'modelCalls': len(journey.calls)}})


def research_paths(journey, identifier):
    scope = journey.root / 'data' / 'idea-research' / 'owned-project' / 'owned-session'
    return scope / (identifier + '.json'), scope / '.summaries' / (identifier + '.json')


def research_projection_backfill(journey, steps):
    identifier = 'research-missing-summary'
    research_command(journey, 'import', snapshot=research_snapshot(identifier, materials='private archive material'))
    document, summary = research_paths(journey, identifier)
    expected = document.read_bytes()
    summary.unlink()
    offline_list = research_command(journey, 'list')
    assert offline_list['items'][0]['research']['id'] == identifier
    assert not summary.exists()
    assert document.read_bytes() == expected
    reopen_research(journey)
    assert summary.is_file()
    assert document.read_bytes() == expected
    assert research_command(journey, 'list') == offline_list
    summary_value = json.loads(summary.read_text(encoding='utf-8'))
    assert 'materials' not in summary_value and 'nodes' not in summary_value
    steps.append({'expected': 'List fallback is read-only and startup rebuilds a compact companion without rewriting the research',
                  'actual': {'projectionRebuilt': True, 'researchBytes': len(expected)}})


def research_projection_staleness(journey, steps):
    identifier = 'research-stale-summary'
    research_command(journey, 'import', snapshot=research_snapshot(identifier))
    document, summary = research_paths(journey, identifier)
    original_summary = summary.read_bytes()
    changed = json.loads(document.read_text(encoding='utf-8'))
    changed['objective'] = 'A longer recovered source objective α'
    document.write_text(json.dumps(changed, ensure_ascii=False), encoding='utf-8')
    before = research_command(journey, 'list')['items'][0]['research']
    assert before['objective'] == changed['objective'] and summary.read_bytes() == original_summary
    reopen_research(journey)
    after = research_command(journey, 'list')['items'][0]['research']
    stored = json.loads(summary.read_text(encoding='utf-8'))
    assert after == before and stored['objective'] == changed['objective']
    assert stored['_document']['size'] == document.stat().st_size
    assert stored['_document']['mtimeNs'] == document.stat().st_mtime_ns
    steps.append({'expected': 'A replaced full document invalidates its stale projection and startup syncs the marker',
                  'actual': {'objective': after['objective'], 'summaryUpdated': True}})


def research_projection_write_failure(journey, steps):
    identifier = 'research-projection-write-failure'
    document, summary = research_paths(journey, identifier)
    document.parent.mkdir(parents=True)
    summary.parent.write_text('owned projection path fault', encoding='utf-8')
    imported = research_command(journey, 'import', snapshot=research_snapshot(identifier))
    assert imported['research']['status'] == 'paused'
    assert document.is_file()
    assert research_command(journey, 'list')['items'][0]['research']['id'] == identifier
    assert summary.parent.read_text(encoding='utf-8') == 'owned projection path fault'
    summary.parent.unlink()
    reopen_research(journey)
    assert summary.is_file()
    assert research_command(journey, 'get', identifier)['graph'] == imported['graph']
    steps.append({'expected': 'A companion write failure leaves the authoritative tree readable and restart repairs the companion',
                  'actual': {'documentSurvived': True, 'projectionRebuilt': True}})


def research_rounds_exhausted(journey, steps):
    identifier = 'research-round-budget-exhausted'
    incoming = research_snapshot(identifier, round=2, batch=[])
    incoming['research']['settings']['maxRounds'] = 2
    imported = research_command(journey, 'import', snapshot=incoming)
    assert imported['research']['status'] == 'paused'
    reopen_research(journey)
    before = research_command(journey, 'revisions')
    response = journey.client.post('/idea-tree/research/command', json={
        'projectId': 'owned-project', 'sessionId': 'owned-session', 'operation': 'continue', 'researchId': identifier,
        'llm': research_endpoint(journey),
    })
    assert response.status_code == 409 and '2 of 2 rounds' in response.json()['detail'], response.text
    assert not journey.calls
    assert research_command(journey, 'revisions') == before
    assert research_command(journey, 'get', identifier)['research']['status'] == 'paused'
    steps.append({'expected': 'A reopened research with no pending batch refuses a no-op resume and leaves the archive revision stable',
                  'actual': {'resumeStatus': response.status_code, 'fingerprint': before}})


def research_explicit_end_terminal(journey, steps):
    identifier = 'research-end-idle'
    research_command(journey, 'import', snapshot=research_snapshot(identifier))
    prior = research_command(journey, 'revisions')
    ended = research_command(journey, 'end', identifier)
    assert ended['research']['status'] == 'ended' and ended['research']['reason'] == 'Ended by user'
    changed = research_command(journey, 'revisions')
    assert changed != prior and changed['items'][0]['active'] is False
    reopen_research(journey)
    assert research_command(journey, 'pause', identifier)['research']['status'] == 'ended'
    assert research_command(journey, 'end', identifier)['research']['status'] == 'ended'
    response = journey.client.post('/idea-tree/research/command', json={
        'projectId': 'owned-project', 'sessionId': 'owned-session', 'operation': 'continue', 'researchId': identifier,
        'llm': research_endpoint(journey),
    })
    assert response.status_code == 409 and response.json()['detail'] == 'Research has ended; create a new research'
    assert not journey.calls
    assert research_command(journey, 'revisions') == changed
    steps.append({'expected': 'End changes the durable revision once and repeat controls cannot reopen an ended research',
                  'actual': {'resumeStatus': response.status_code, 'fingerprint': changed}})


def research_orphan_checkpoint(journey, steps):
    identifier = 'research-crash-without-stop'
    research_command(journey, 'create', identifier, objective='Compare observations after a crash',
                     llm=research_endpoint(journey))
    assert journey.requested.wait(20)
    path, _ = research_paths(journey, identifier)
    before = json.loads(path.read_text())
    assert before['status'] == 'running' and 'pendingStop' not in before
    assert any(activity['status'] == 'running' for activity in before['activities'])
    journey.process.kill()
    journey.process.wait(5)
    reopen_research(journey)
    after = json.loads(path.read_text())
    assert after['revision'] == before['revision'] + 1, after
    assert after['status'] == 'interrupted' and after['reason'] == 'Service restarted; continue manually'
    assert all(activity['status'] != 'running' for activity in after['activities'])
    assert not journey.calls
    assert research_command(journey, 'revisions')['items'][0]['active'] is False
    reread = path.read_bytes()
    research_command(journey, 'get', identifier)
    research_command(journey, 'list')
    reopen_research(journey)
    assert path.read_bytes() == reread
    steps.append({'expected': 'Boot settles an unrequested crash once and keeps the original tree at a read-only checkpoint',
                  'actual': {'revisionDelta': 1, 'status': after['status'], 'modelReplays': len(journey.calls)}})


def research_import_owner(journey, steps):
    identifier = 'research-destination-scope'
    incoming = research_snapshot(identifier, projectId='source-project', sessionId='source-session',
                                 revision=98, materials='Owned content moved with the archive')
    restored = research_command(journey, 'import', snapshot=incoming)
    assert restored['research']['projectId'] == 'owned-project'
    assert restored['research']['sessionId'] == 'owned-session'
    assert restored['graph']['revision'] == 1
    reopen_research(journey)
    answer = research_command(journey, 'get', identifier, includeMaterials=True)
    assert answer['research']['materials'] == 'Owned content moved with the archive'
    assert answer['graph'] == restored['graph']
    other = journey.client.post('/idea-tree/research/command', json={
        'projectId': 'source-project', 'sessionId': 'source-session', 'operation': 'get',
        'researchId': identifier,
    })
    assert other.status_code == 404
    assert 'Owned content' not in other.text
    steps.append({'expected': 'Import assigns the request owner and a new revision without copying the source owner',
                  'actual': {'sourceStatus': other.status_code, 'revision': answer['graph']['revision']}})


def research_import_legacy_nodes(journey, steps):
    identifier = 'research-legacy-node-shape'
    incoming = research_snapshot(identifier)
    legacy = incoming['graph']['nodes'][1]
    legacy.update(stages=['legacy accidental projection'], subagentIds='old invalid scalar',
                  insightRecords=None, score=1.5, hypothesis='Recheck the observation', result='old generated result')
    restored = research_command(journey, 'import', snapshot=incoming)
    reopen_research(journey)
    current = research_command(journey, 'get', identifier)
    assert current['graph'] == restored['graph']
    child = next(item for item in current['graph']['nodes'] if item['id'] == 'child')
    assert child['hypothesis'] == 'Recheck the observation' and child['score'] == 1.5
    state, _ = research_paths(journey, identifier)
    raw_child = next(item for item in json.loads(state.read_text())['nodes'] if item['id'] == 'child')
    assert raw_child['stages'] == {} and raw_child['insightRecords'] == []
    assert 'subagentIds' not in raw_child and 'result' not in raw_child
    assert not journey.calls
    steps.append({'expected': 'Legacy derived or ill-shaped fields are rebuilt without dropping scientific node data',
                  'actual': {'score': child['score'], 'stages': raw_child['stages'], 'modelCalls': 0}})


def research_weights_admission(journey, steps):
    identifier = 'research-weight-atomicity'
    settings = {'assessorActivity': {'weight': 0.5}, 'assessorStability': {'weight': 0.3},
                'assessorSustainability': {'weight': 0.3}}
    request = {'projectId': 'owned-project', 'sessionId': 'owned-session', 'operation': 'create',
               'researchId': identifier, 'objective': 'Validate assessment weights',
               'llm': research_endpoint(journey), 'settings': settings}
    bad = journey.client.post('/idea-tree/research/command', json=request)
    assert bad.status_code == 422 and 'Assessment weights must sum to 1' in bad.text
    assert research_command(journey, 'list')['items'] == []
    assert not journey.calls
    settings['assessorSustainability']['weight'] = 0.2
    good = journey.client.post('/idea-tree/research/command', json=request)
    assert good.status_code == 200 and journey.requested.wait(20), good.text
    research_command(journey, 'end', identifier)
    wait(lambda: research_command(journey, 'get', identifier)['research']['status'] == 'ended')
    reopen_research(journey)
    saved = research_command(journey, 'get', identifier)['research']['settings']
    assert [saved[name]['weight'] for name in ['assessorActivity', 'assessorStability', 'assessorSustainability']] == [0.5, 0.3, 0.2]
    steps.append({'expected': 'Invalid weights do not reserve the research id, and corrected weights survive a real task',
                  'actual': {'firstStatus': bad.status_code, 'retainedWeights': [0.5, 0.3, 0.2]}})


def research_import_material_bound(journey, steps):
    identifier = 'research-materials-character-limit'
    materials = '测' * 32000
    incoming = research_snapshot(identifier, materials=materials + '尾')
    rejected = journey.client.post('/idea-tree/research/command', json={
        'projectId': 'owned-project', 'sessionId': 'owned-session', 'operation': 'import', 'snapshot': incoming,
    })
    assert rejected.status_code == 400 and '32000 characters' in rejected.text
    assert not research_command(journey, 'revisions')['items']
    incoming['research']['materials'] = materials
    research_command(journey, 'import', snapshot=incoming)
    reopen_research(journey)
    assert research_command(journey, 'get', identifier, includeMaterials=True)['research']['materials'] == materials
    assert len(materials.encode('utf-8')) == 96000
    steps.append({'expected': 'Archive import applies a character bound while preserving the exact larger UTF-8 representation',
                  'actual': {'rejectedCharacters': 32001, 'durableCharacters': len(materials), 'durableBytes': 96000}})


def research_projection_nonobject(journey, steps):
    identifier = 'research-nonobject-projection'
    research_command(journey, 'import', snapshot=research_snapshot(identifier))
    path, projection = research_paths(journey, identifier)
    original = path.read_bytes()
    projection.write_text('[]', encoding='utf-8')
    assert research_command(journey, 'list')['items'][0]['research']['id'] == identifier
    assert projection.read_text(encoding='utf-8') == '[]'
    reopen_research(journey)
    repaired = json.loads(projection.read_text(encoding='utf-8'))
    assert repaired['id'] == identifier
    assert repaired['_document']['size'] == len(original)
    assert path.read_bytes() == original
    steps.append({'expected': 'A valid JSON nonobject projection is ignored on read and regenerated at boot',
                  'actual': {'documentPreserved': True, 'repairedSummary': repaired['id']}})


def research_notoken_views(journey, steps):
    identifier = 'research-owned-private'
    research_command(journey, 'import', snapshot=research_snapshot(identifier, materials='Owned restricted material'))
    path, _ = research_paths(journey, identifier)
    original = path.read_bytes()
    base = {'projectId': 'owned-project', 'sessionId': 'owned-session', 'researchId': identifier}
    unauthenticated = httpx.Client(base_url=journey.origin, timeout=15, trust_env=False)
    try:
        statuses = []
        for route, operation in [('/command', 'get'), ('/events', 'events')]:
            response = unauthenticated.post('/idea-tree/research' + route, json={**base, 'operation': operation, 'includeMaterials': True})
            statuses.append(response.status_code)
            assert 'Owned restricted material' not in response.text
        assert statuses == [401, 401]
    finally:
        unauthenticated.close()
    assert research_command(journey, 'get', identifier, includeMaterials=True)['research']['materials'] == 'Owned restricted material'
    assert path.read_bytes() == original
    steps.append({'expected': 'Research archive content and events require the sidecar token and leave no read-side writes',
                  'actual': {'anonymousStatuses': statuses, 'authenticatedRead': True}})


def research_creation_defaults(journey, steps):
    first = research_command(journey, 'defaults')
    assert set(first['prompts']) == {'design', 'aggregate', 'propagate', *first['criteria']}
    assert len(first['criteria']) == 3
    assert all(isinstance(value, str) and value.strip() for value in first['prompts'].values())
    assert all(isinstance(value, str) and value.strip() for value in first['criteria'].values())
    research_command(journey, 'import', snapshot=research_snapshot('research-with-defaults'))
    reopen_research(journey)
    assert research_command(journey, 'defaults', sessionId='another-defaults-session') == first
    assert len(research_command(journey, 'list')['items']) == 1
    assert not journey.calls
    steps.append({'expected': 'Published prompts and criteria are stable sidecar defaults independent of stored research',
                  'actual': sorted(first['prompts'])})


def research_model_admission(journey, steps):
    identifier = 'research-model-admission'
    request = {'projectId': 'owned-project', 'sessionId': 'owned-session', 'operation': 'create',
               'researchId': identifier, 'objective': 'Owned comparison of two numerical summaries'}
    refusal = journey.client.post('/idea-tree/research/command', json=request)
    assert refusal.status_code == 400 and refusal.json()['detail'] == 'Model access is required', refusal.text
    assert research_command(journey, 'revisions')['items'] == []
    assert not research_paths(journey, identifier)[0].exists()
    assert not journey.calls
    started = research_command(journey, 'create', identifier, objective=request['objective'], llm=research_endpoint(journey))
    assert started['research']['status'] == 'running'
    assert journey.requested.wait(20)
    research_command(journey, 'end', identifier)
    wait(lambda: research_command(journey, 'get', identifier)['research']['status'] == 'ended')
    assert len(journey.calls) == 1
    steps.append({'expected': 'Missing model input leaves no durable research; the corrected request reuses the ID',
                  'actual': {'refused': refusal.status_code, 'modelCalls': len(journey.calls)}})


def research_blank_objective(journey, steps):
    identifier = 'research-blank-objective'
    refusal = journey.client.post('/idea-tree/research/command', json={
        'projectId': 'owned-project', 'sessionId': 'owned-session', 'operation': 'create',
        'researchId': identifier, 'objective': ' \t\n ', 'llm': research_endpoint(journey),
    })
    assert refusal.status_code == 400 and refusal.json()['detail'] == 'Research objective is required', refusal.text
    assert research_command(journey, 'list')['items'] == []
    assert not journey.calls
    objective = '重复测量验证'
    view = research_command(journey, 'create', objective=objective, llm=research_endpoint(journey))
    created = view['research']['id']
    assert re.fullmatch(r'research-[0-9a-f]{32}', created)
    assert view['graph']['nodes'][0]['hypothesis'] == objective
    assert journey.requested.wait(20)
    research_command(journey, 'pause', created)
    wait(lambda: research_command(journey, 'get', created)['research']['status'] == 'paused')
    reopened = research_command(journey, 'get', created)
    assert reopened['research']['objective'] == objective
    assert not research_paths(journey, identifier)[0].exists()
    steps.append({'expected': 'Blank objectives leave no state; a valid request without an ID creates a traceable root',
                  'actual': {'refused': refusal.status_code, 'generated': created}})


def research_history_order(journey, steps):
    old, recent = 'research-older-created', 'research-newer-created'
    research_command(journey, 'import', snapshot=research_snapshot(recent, createdAt='2026-04-02T00:00:00Z'))
    research_command(journey, 'import', snapshot=research_snapshot(old, createdAt='2026-04-01T00:00:00Z'))
    research_command(journey, 'end', old)
    reopen_research(journey)
    rows = [item['research'] for item in research_command(journey, 'list')['items']]
    assert [row['id'] for row in rows] == [recent, old]
    assert [row['status'] for row in rows] == ['paused', 'ended']
    assert rows[1]['updatedAt'] >= rows[0]['updatedAt']
    assert all('nodes' not in row and 'revision' not in row for row in rows)
    steps.append({'expected': 'Listing orders creation chronology independently of a real later terminal write',
                  'actual': [row['id'] for row in rows]})


def research_revision_live_guard(journey, steps):
    identifier = 'research-export-live'
    research_command(journey, 'create', identifier, objective='Compare a held output', llm=research_endpoint(journey))
    assert journey.requested.wait(20)
    live, = research_command(journey, 'revisions')['items']
    assert live['id'] == identifier and live['active'] is True and live['size'] > 0
    returned = research_command(journey, 'pause', identifier)
    assert returned['research']['status'] == 'pausing'
    wait(lambda: research_command(journey, 'get', identifier)['research']['status'] == 'paused')
    settled, = research_command(journey, 'revisions')['items']
    assert settled['id'] == identifier and settled['active'] is False
    assert int(settled['mtimeNs']) > int(live['mtimeNs'])
    reopen_research(journey)
    assert research_command(journey, 'revisions')['items'] == [settled]
    steps.append({'expected': 'Export revisions distinguish the running checkpoint from the durable paused checkpoint',
                  'actual': {'live': live['active'], 'settled': settled['active']}})


def research_terminal_event_replay(journey, steps):
    identifier = 'research-ended-event-frame'
    materials = 'Owned offline source notes'
    research_command(journey, 'import', snapshot=research_snapshot(
        identifier, status='ended', reason='Archived manually', materials=materials,
    ))
    request = {'projectId': 'owned-project', 'sessionId': 'owned-session', 'researchId': identifier, 'operation': 'get'}
    snapshots = []
    for _ in range(2):
        with journey.client.stream('POST', '/idea-tree/research/events', json=request) as response:
            assert response.status_code == 200
            assert response.headers['content-type'].startswith('text/event-stream')
            frame, = [json.loads(line[6:]) for line in response.iter_lines() if line.startswith('data: ')]
        assert frame['graph']['full'] is True
        assert frame['research']['status'] == 'ended' and frame['research']['reason'] == 'Archived manually'
        assert 'materials' not in frame['research']
        assert {item['id'] for item in frame['graph']['nodes']} == {'root', 'child'}
        snapshots.append(frame)
    assert snapshots[0] == snapshots[1]
    assert not journey.calls
    steps.append({'expected': 'Reconnecting to ended research receives one complete compact frame and reaches EOF',
                  'actual': {'frameCountPerConnection': 1, 'archiveRevision': snapshots[0]['graph']['revision']}})


def research_duplicate_node_repair(journey, steps):
    identifier = 'research-duplicate-node-repair'
    valid = research_snapshot(identifier)
    invalid = copy.deepcopy(valid)
    invalid['graph']['nodes'].append({
        'id': 'child', 'parentId': 'root', 'hypothesis': 'Different observation with the same ID',
        'kind': 'candidate', 'depth': 1,
    })
    refusal = journey.client.post('/idea-tree/research/command', json={
        'projectId': 'owned-project', 'sessionId': 'owned-session', 'operation': 'import', 'snapshot': invalid,
    })
    assert refusal.status_code == 400 and refusal.json()['detail'] == 'Duplicate research node', refusal.text
    assert research_command(journey, 'revisions')['items'] == []
    restored = research_command(journey, 'import', snapshot=valid)
    assert len(restored['graph']['nodes']) == 2
    assert restored['graph']['revision'] == 1
    assert not journey.calls
    steps.append({'expected': 'A duplicate tree key prevents publication and a repaired archive starts at revision one',
                  'actual': {'refused': refusal.status_code, 'revision': restored['graph']['revision']}})


def research_unknown_operation(journey, steps):
    identifier = 'research-unknown-operation'
    research_command(journey, 'import', snapshot=research_snapshot(identifier))
    path, _ = research_paths(journey, identifier)
    initial = path.read_bytes()
    rejected = journey.client.post('/idea-tree/research/command', json={
        'projectId': 'owned-project', 'sessionId': 'owned-session', 'operation': 'experimental-operation',
        'researchId': identifier,
    })
    assert rejected.status_code == 400 and rejected.json()['detail'] == 'Unknown research operation', rejected.text
    assert path.read_bytes() == initial
    assert research_command(journey, 'get', identifier)['research']['status'] == 'paused'
    assert not journey.calls
    steps.append({'expected': 'A valid archive stays unchanged when the command discriminator is unsupported',
                  'actual': rejected.status_code})


def rejected_archive(journey, snapshot, message):
    response = journey.client.post('/idea-tree/research/command', json={
        'projectId': 'owned-project', 'sessionId': 'owned-session', 'operation': 'import', 'snapshot': snapshot,
    })
    assert response.status_code == 400, response.text
    assert message in response.json()['detail'], response.text
    return response


def research_restore_objective_limit(journey, steps):
    identifier = 'research-objective-boundary'
    valid = research_snapshot(identifier, objective='假' * 16_000)
    oversized = copy.deepcopy(valid)
    oversized['research']['objective'] += '设'
    rejected_archive(journey, oversized, 'Research objective exceeds 16000 characters')
    assert research_command(journey, 'revisions')['items'] == []
    research_command(journey, 'import', snapshot=valid)
    reopen_research(journey)
    observed = research_command(journey, 'get', identifier)
    assert observed['research']['objective'] == valid['research']['objective']
    assert len(observed['research']['objective'].encode()) == 48_000
    steps.append({'expected': 'The objective bound applies to characters and a valid archive can reuse the refused id',
                  'actual': {'characters': len(observed['research']['objective'])}})


def research_restore_unique_root(journey, steps):
    identifier = 'research-with-two-root-nodes'
    valid = research_snapshot(identifier)
    bad = copy.deepcopy(valid)
    bad['graph']['nodes'][1]['parentId'] = None
    rejected_archive(journey, bad, 'Invalid research tree root')
    path, summary = research_paths(journey, identifier)
    assert not path.exists() and not summary.exists()
    restored = research_command(journey, 'import', snapshot=valid)
    roots = [node for node in restored['graph']['nodes'] if node['parentId'] is None]
    assert [node['id'] for node in roots] == ['root']
    assert roots[0]['childrenIds'] == ['child']
    steps.append({'expected': 'A second root refuses the archive before either tree or list projection is committed',
                  'actual': {'rootCount': len(roots)}})


def research_restore_rejects_boolean_score(journey, steps):
    identifier = 'research-score-type'
    snapshot = research_snapshot(identifier)
    snapshot['graph']['nodes'][1]['score'] = True
    rejected_archive(journey, snapshot, 'Invalid research node score')
    assert not research_paths(journey, identifier)[0].exists()
    snapshot['graph']['nodes'][1]['score'] = 0.0
    research_command(journey, 'import', snapshot=snapshot)
    reopen_research(journey)
    child = next(row for row in research_command(journey, 'get', identifier)['graph']['nodes'] if row['id'] == 'child')
    assert child['score'] == 0.0 and not isinstance(child['score'], bool)
    steps.append({'expected': 'Boolean scores are refused and an actual zero survives restart',
                  'actual': {'storedScore': child['score']}})


def research_restore_rejects_negative_depth(journey, steps):
    identifier = 'research-negative-depth'
    snapshot = research_snapshot(identifier)
    snapshot['graph']['nodes'][1]['depth'] = -1
    rejected_archive(journey, snapshot, 'Invalid research node depth')
    assert research_command(journey, 'list')['items'] == []
    snapshot['graph']['nodes'][1]['depth'] = 1
    restored = research_command(journey, 'import', snapshot=snapshot)
    assert [(row['id'], row['depth']) for row in restored['graph']['nodes']] == [('root', 0), ('child', 1)]
    assert research_command(journey, 'revisions')['items'][0]['size'] > 0
    steps.append({'expected': 'Invalid depth cannot publish a partial tree and corrected depth is preserved',
                  'actual': {'nodes': len(restored['graph']['nodes'])}})


def research_restore_null_legacy_materials(journey, steps):
    identifier = 'research-old-empty-materials'
    snapshot = research_snapshot(identifier, materials=None)
    restored = research_command(journey, 'import', snapshot=snapshot)
    assert 'materials' not in restored['research']
    reopen_research(journey)
    full = research_command(journey, 'get', identifier, includeMaterials=True)
    assert full['research']['materials'] == ''
    assert full['graph']['revision'] == restored['graph']['revision']
    assert not journey.calls
    steps.append({'expected': 'Legacy null materials import as empty text, available only to an explicit full read',
                  'actual': {'availableMaterialCharacters': len(full['research']['materials'])}})


def research_restore_terminal_usage_and_reason(journey, steps):
    identifier = 'research-terminal-accounting'
    snapshot = research_snapshot(identifier, status='completed', tokens=42, usageKnown=False,
                                 reason='Some provider usage was unavailable', activities=None)
    research_command(journey, 'import', snapshot=snapshot)
    reopen_research(journey)
    restored = research_command(journey, 'get', identifier)['research']
    assert restored['status'] == 'completed' and restored['reason'] == 'Some provider usage was unavailable'
    assert restored['tokens'] == 42 and restored['usageKnown'] is False
    assert restored['activities'] == []
    revisions = research_command(journey, 'revisions')
    assert revisions['items'][0]['active'] is False
    assert not journey.calls
    steps.append({'expected': 'Terminal snapshots retain partial usage and its reason while normalizing absent activities',
                  'actual': {'status': restored['status'], 'tokens': restored['tokens']}})


def research_restore_reconciles_healthy_sibling_on_damaged_archive(journey, steps):
    identifier = 'research-healthy-orphan'
    research_command(journey, 'import', snapshot=research_snapshot(identifier))
    real_path, _ = research_paths(journey, identifier)
    stale = json.loads(real_path.read_text(encoding='utf-8'))
    stale['status'] = 'running'
    real_path.write_text(json.dumps(stale), encoding='utf-8')
    damaged, _ = research_paths(journey, 'research-damaged-sibling')
    damaged.write_text('{"unfinished":', encoding='utf-8')
    reopen_research(journey)
    recovered = research_command(journey, 'get', identifier)['research']
    assert recovered['status'] == 'interrupted'
    assert 'Service restarted' in recovered['reason']
    assert damaged.read_text(encoding='utf-8') == '{"unfinished":'
    operational_log = (journey.root / 'data' / 'logs' / 'evolve.log').read_text(encoding='utf-8')
    assert any('skipped unreadable research' in line and 'research-damaged-sibling' in line
               for line in operational_log.splitlines())
    assert 'settled 1 research(es) interrupted by a service restart' in operational_log
    assert not journey.calls
    steps.append({'expected': 'Boot preserves unreadable evidence and still reconciles another orphaned record',
                  'actual': {'recoveredStatus': recovered['status']}})


def research_restore_delete_idle_archive(journey, steps):
    identifiers = ['research-idle-one', 'research-idle-two']
    for identifier in identifiers:
        research_command(journey, 'import', snapshot=research_snapshot(identifier))
    research_command(journey, 'import', snapshot=research_snapshot('research-retained-sibling'), sessionId='retained-session')
    assert research_command(journey, 'delete') == {'deleted': True}
    wait(lambda: all(not path.exists() for identifier in identifiers for path in research_paths(journey, identifier)))
    assert research_command(journey, 'delete') == {'deleted': True}
    reopen_research(journey)
    assert research_command(journey, 'revisions')['items'] == []
    assert research_command(journey, 'list')['items'] == []
    remaining = research_command(journey, 'list', sessionId='retained-session')['items']
    assert [item['research']['id'] for item in remaining] == ['research-retained-sibling']
    assert not journey.calls
    steps.append({'expected': 'Repeated idle archive cleanup removes projections and histories only in its own scope',
                  'actual': {'removed': len(identifiers), 'retained': len(remaining)}})


def legacy_tree(identifier='tree-catalyst', *, updated='2026-01-03T10:00:00Z', pending=False, lease=None):
    """A persisted v1 tree as written by the previous workflow Skill runner."""
    stamp = '2026-01-01T10:00:00Z'
    def node(index, parent, identifier, hypothesis, **fields):
        data = dict(id=identifier, hypothesis=hypothesis, priority=0, status='pending', searchStatus='active',
                    score=None, insight=None, result=None, artifactRefs=[], subagentIds=[], attemptCount=0,
                    activeExecutionId=None, lastExecutionId=None, completedResultHandle=None,
                    pruneReason=None, createdAt=stamp, updatedAt=stamp)
        data.update(fields)
        return dict(index=index, parent_index=parent, data=data)
    nodes = [
        node(0, None, 'ROOT', '比较催化剂', insight='Baseline without activation'),
        node(1, 0, '1', 'Vary metal composition', priority=3),
        node(2, 1, '1.1', 'Échantillon A à 30 °C', priority=5, status='done', score=7.5,
             insight='Stable but low activity', lastExecutionId='execution-a', completedResultHandle='result-a',
             artifactRefs=['catalog-artifact'], attemptCount=1),
        node(3, 0, '2', 'Vary the solvent'),
        node(4, 3, '2.1', 'Check aqueous sample', priority=4),
        node(5, 3, '2.2', 'Discard superseded solvent', searchStatus='pruned', pruneReason='Outside scope'),
    ]
    execution = dict(executionId='execution-a', nodeId='1.1', attempt=1, ownerRunId='original-run',
                     requestHash='sha256:request-a', status='done', finishedAt=stamp,
                     artifactRefs=['catalog-artifact'], checkpoints=[dict(stepKey='measurement', artifactRefs=['catalog-artifact'])])
    result = dict(handle='result-a', treeId=identifier, nodeId='1.1', executionId='execution-a',
                  attempt=1, requestHash='sha256:request-a', insight='Stable but low activity',
                  consumedAt=stamp, score=dict(value=7.5), resultDigest='sha256:result-a')
    records = {'execution-a': execution}
    if lease:
        records['execution-b'] = dict(executionId='execution-b', nodeId='2.1', ownerRunId='next-run', attempt=1,
                                      leaseExpiresAt=lease, status='running', requestHash='sha256:request-b', checkpoints=[])
        nodes[4]['data'].update(status='running', activeExecutionId='execution-b', lastExecutionId='execution-b',
                                attemptCount=1)
    executor = dict(kind='workflow_skill', key='idea-tree-team', fingerprint='sha256:frozen-workflow',
                    workflowSkill=dict(id='idea-tree-team'), scoreSpec=dict(direction='maximize', minimum=1, maximum=10))
    limits = dict(maxDepth=2, maxNodes=15, maxSearchRounds=6)
    propagation = dict(pendingNodeIds=['1', 'ROOT'] if pending else [],
                       entries={'1': dict(nodeId='1', status='pending', childDigest='sha256:frozen-children')} if pending else {})
    return dict(treeId=identifier, version=1, objective='Compare catalyst activity', nodes=nodes,
                **limits, executor=executor, settings={**limits, 'designSystemPrompt': 'Use existing measurements'},
                revision=8, searchRound=2 if lease else 1, createdAt=stamp, updatedAt=updated, finished=False,
                meta={}, context=dict(artifactVersions=[{'artifactId': 'catalog-artifact', 'version': 4}],
                                      contextDigest='sha256:frozen-context', preflightStatus='complete'),
                propagation=propagation, executions=records, results={'result-a': result},
                idempotency={'historic-key': dict(hash='sha256:historic', response={'revision': 8})})


def legacy_state(journey, trees=(), *, project='project', session='session'):
    path = journey.root / 'data' / 'idea-trees' / project / session / 'state.json'
    if trees:
        path.parent.mkdir(parents=True, exist_ok=True)
        document = dict(version=1, trees={tree['treeId']: tree for tree in trees},
                        creates={'historic-create': dict(hash='sha256:create', response={'revision': 1})})
        path.write_text(json.dumps(document, ensure_ascii=False), encoding='utf-8')
    return path


def legacy_call(journey, operation, parameters=None, *, project='project', session='session', status=200, headers=None):
    response = journey.client.post('/idea-tree/command', json={'projectId': project, 'sessionId': session,
                                   'operation': operation, 'params': parameters or {}}, headers=headers)
    assert response.status_code == status, response.text
    return response.json()['result' if status == 200 else 'detail']


def legacy_graph_preserves_parent_order(journey, steps):
    path = legacy_state(journey, [legacy_tree()])
    prior = path.read_bytes()
    graph = legacy_call(journey, 'readGraph', {'treeId': 'tree-catalyst'})
    assert [(edge['source'], edge['target'], edge['ordinal']) for edge in graph['edges']] == [
        ('ROOT', '1', 0), ('ROOT', '2', 1), ('1', '1.1', 0), ('2', '2.1', 0), ('2', '2.2', 1)]
    leaf = next(node for node in graph['nodes'] if node['id'] == '1.1')
    assert (leaf['depth'], leaf['parentId'], leaf['hypothesis']) == (2, '1', 'Échantillon A à 30 °C')
    assert all(edge['type'] == 'child' for edge in graph['edges']) and path.read_bytes() == prior
    steps.append({'expected': 'Stored indices project as stable parent IDs, ordered child edges and Unicode text',
                  'actual': {'tree': graph['treeId'], 'edges': graph['edges']}})


def legacy_compact_view_localized_content(journey, steps):
    path = legacy_state(journey, [legacy_tree()])
    before = path.read_bytes()
    summary = legacy_call(journey, 'view')
    lines = summary['markdown'].splitlines()
    assert lines[0] == '# Compare catalyst activity'
    assert any(line.startswith('    - 1.1 [done/active] Échantillon') for line in lines)
    assert '      Stable but low activity' in lines
    assert any(line.startswith('    - 2.2 [pending/pruned]') for line in lines)
    assert path.read_bytes() == before
    steps.append({'expected': 'Compact read preserves ancestry indentation, completed insight and pruning state',
                  'actual': {'lines': len(lines)}})


def legacy_node_view_links_its_own_execution(journey, steps):
    legacy_state(journey, [legacy_tree()])
    view = legacy_call(journey, 'view', {'format': 'node', 'nodeId': '1.1'})
    assert view['node']['id'] == '1.1' and view['node']['completedResultHandle'] == 'result-a'
    assert view['execution']['executionId'] == view['node']['lastExecutionId'] == 'execution-a'
    assert view['execution']['checkpoints'][0]['artifactRefs'] == ['catalog-artifact']
    assert view['executor']['fingerprint'] == 'sha256:frozen-workflow'
    assert view['propagation'] is None
    steps.append({'expected': 'Legacy node detail returns the checkpoint for that leaf and the frozen executor',
                  'actual': {'node': view['node']['id'], 'execution': view['execution']['executionId']}})


def legacy_pending_view_excludes_ineligible_nodes(journey, steps):
    legacy_state(journey, [legacy_tree(pending=True)])
    view = legacy_call(journey, 'view', {'format': 'pending'})
    assert [node['id'] for node in view['nodes']] == ['2.1'], view
    assert view['blockedByPropagation'] == '1'
    steps.append({'expected': 'Pending historical view omits internal, completed and pruned nodes while showing the gate',
                  'actual': {'eligible': ['2.1'], 'blockedBy': '1'}})


def legacy_constraints_view_preserves_pinned_context(journey, steps):
    legacy_state(journey, [legacy_tree(pending=True)])
    view = legacy_call(journey, 'view', {'format': 'constraints'})
    assert view['limits'] == {'maxDepth': 2, 'maxNodes': 15, 'maxSearchRounds': 6, 'searchRound': 1}
    assert view['context']['artifactVersions'] == [{'artifactId': 'catalog-artifact', 'version': 4}]
    assert view['settings']['designSystemPrompt'] == 'Use existing measurements'
    assert [(node['id'], node['score']) for node in view['completedLeaves']] == [('1.1', 7.5)]
    assert view['root']['childrenIds'] == ['1', '2'] and view['propagation']['pendingNodeIds'] == ['1', 'ROOT']
    steps.append({'expected': 'Constraint view preserves the exact saved context, budgets, proof and propagation order',
                  'actual': {'context': view['context'], 'limits': view['limits']}})


def legacy_full_view_hides_internal_ledgers(journey, steps):
    legacy_state(journey, [legacy_tree()])
    tree = legacy_call(journey, 'readTree')
    full = legacy_call(journey, 'view', {'format': 'full'})
    assert full == tree and tree['rootId'] == 'ROOT'
    assert {'executions', 'results', 'idempotency'}.isdisjoint(tree)
    assert tree['nodes']['1.1']['completedResultHandle'] == 'result-a'
    assert set(tree['nodes']) == {'ROOT', '1', '1.1', '2', '2.1', '2.2'}
    steps.append({'expected': 'Two full tree reads agree and expose public graph links without storage ledgers',
                  'actual': {'projectionKeys': sorted(tree), 'publishedNodeCount': len(tree['nodes'])}})


def legacy_execution_results_are_distinct(journey, steps):
    legacy_state(journey, [legacy_tree()])
    execution = legacy_call(journey, 'readExecution', {'executionId': 'execution-a'})
    verified = legacy_call(journey, 'readVerifiedResult', {'handle': 'result-a'})
    assert execution['status'] == 'done' and execution['nodeId'] == verified['nodeId'] == '1.1'
    assert verified['score']['value'] == 7.5 and verified['consumedAt'] is not None
    assert legacy_call(journey, 'listExecutions') == [execution]
    assert legacy_call(journey, 'listVerifiedResults') == [verified]
    assert legacy_call(journey, 'readExecution', {'executionId': 'result-a'}) is None
    assert legacy_call(journey, 'readVerifiedResult', {'handle': 'execution-a'}) is None
    steps.append({'expected': 'Execution and verified result lookups each accept their own persisted identifiers',
                  'actual': {'execution': execution['executionId'], 'result': verified['handle']}})


def legacy_list_prefers_active_work_over_recency(journey, steps):
    active = legacy_tree('tree-active', lease='2099-02-01T00:00:00Z')
    newer = legacy_tree('tree-newer', updated='2026-02-02T00:00:00Z')
    path = legacy_state(journey, [newer, active])
    before = path.read_bytes()
    listing = legacy_call(journey, 'list')
    assert listing['currentTreeId'] == 'tree-active'
    assert [(row['treeId'], row['runningNodeId']) for row in listing['trees']] == [('tree-active', '2.1'), ('tree-newer', None)]
    assert legacy_call(journey, 'readGraph')['treeId'] == 'tree-active'
    assert path.read_bytes() == before
    steps.append({'expected': 'A still-running legacy tree remains the default despite a newer idle record',
                  'actual': {'current': listing['currentTreeId']}})


def legacy_expired_lease_is_recovered_once(journey, steps):
    path = legacy_state(journey, [legacy_tree(lease='2001-02-01T00:00:00Z')])
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda _index: legacy_call(journey, 'list'), range(2)))
    assert [result['trees'][0]['revision'] for result in results] == [9, 9]
    stored = json.loads(path.read_text(encoding='utf-8'))['trees']['tree-catalyst']
    execution = stored['executions']['execution-b']
    assert execution['status'] == 'retryable_failure' and execution['failure']['reasonCode'] == 'lease_expired'
    assert stored['searchRound'] == 1 and stored['nodes'][4]['data']['status'] == 'needs_retry'
    bytes_after = path.read_bytes()
    assert sorted(entry.name for entry in path.parent.iterdir()) == ['state.json']
    reopen_research(journey)
    assert legacy_call(journey, 'list')['trees'][0]['revision'] == 9
    assert path.read_bytes() == bytes_after
    steps.append({'expected': 'Concurrent legacy reads recover an expired lease exactly once across restart',
                  'actual': {'executionStatus': execution['status'], 'revision': 9}})


def legacy_unknown_format_leaves_archive_intact(journey, steps):
    path = legacy_state(journey, [legacy_tree()])
    before = path.read_bytes()
    error = legacy_call(journey, 'view', {'format': 'csv'}, status=400)
    assert error == {'code': 'INVALID_ARGUMENT', 'message': 'Unknown view format'}
    assert legacy_call(journey, 'view', {'format': 'full'})['revision'] == 8
    assert path.read_bytes() == before
    steps.append({'expected': 'An invalid view request leaves the archived revision available to a corrected reader',
                  'actual': error})


def legacy_check_locates_missing_execution_and_parent(journey, steps):
    tree = legacy_tree()
    tree['nodes'][4]['parent_index'] = 7
    tree['nodes'][4]['data'].update(status='running', activeExecutionId='missing-execution')
    path = legacy_state(journey, [tree])
    old = path.read_bytes()
    verdict = legacy_call(journey, 'check')
    assert verdict == {'treeId': tree['treeId'], 'revision': 8, 'ok': False,
                       'errors': ['Invalid parent/index: 4', 'Missing execution: 4']}
    assert path.read_bytes() == old
    steps.append({'expected': 'Legacy validation identifies both missing relations without rewriting the input',
                  'actual': verdict})


def legacy_corrupt_json_only_blocks_its_owner(journey, steps):
    damaged = legacy_state(journey, [legacy_tree('tree-damaged')])
    sibling = legacy_state(journey, [legacy_tree('tree-sibling')], session='parallel')
    before = sibling.read_bytes()
    original = damaged.read_bytes()
    damaged.write_bytes(b'{"version":1,"trees":')
    error = legacy_call(journey, 'listTreeIds', status=503)
    assert error['code'] == 'STORAGE_ERROR' and 'storage failed' in error['message']
    assert legacy_call(journey, 'listTreeIds', session='parallel') == ['tree-sibling']
    assert sibling.read_bytes() == before and damaged.read_bytes() == b'{"version":1,"trees":'
    damaged.write_bytes(original)
    assert legacy_call(journey, 'listTreeIds') == ['tree-damaged']
    steps.append({'expected': 'Only the damaged history reports storage failure and repair recovers without restart',
                  'actual': {'damagedError': error['code'], 'siblingReadable': True}})


def legacy_delete_clears_only_requested_snapshot(journey, steps):
    owner = legacy_state(journey, [legacy_tree('tree-a'), legacy_tree('tree-b')])
    sibling = legacy_state(journey, [legacy_tree('tree-neighbor')], project='other-project')
    before = sibling.read_bytes()
    assert legacy_call(journey, 'deleteAll') is None
    assert json.loads(owner.read_text(encoding='utf-8')) == {'version': 1, 'trees': {}, 'creates': {}}
    reopen_research(journey)
    assert legacy_call(journey, 'listTreeIds') == []
    assert legacy_call(journey, 'deleteAll') is None
    assert legacy_call(journey, 'listTreeIds', project='other-project') == ['tree-neighbor'] and sibling.read_bytes() == before
    steps.append({'expected': 'Scoped deletion clears historical creation receipts, survives restart and preserves the sibling',
                  'actual': {'remainingOwnerTrees': [], 'siblingTree': 'tree-neighbor'}})


def legacy_mutation_gate_preserves_read_only_data(journey, steps):
    path = legacy_state(journey, [legacy_tree()])
    before = path.read_bytes()
    error = legacy_call(journey, 'addNode', {'treeId': 'tree-catalyst', 'parentId': 'ROOT', 'hypothesis': 'New trial'}, status=409)
    assert error['code'] == 'LEGACY_TREE_READ_ONLY'
    assert legacy_call(journey, 'readTree')['nodes']['ROOT']['childrenIds'] == ['1', '2']
    assert path.read_bytes() == before
    steps.append({'expected': 'New research cannot mutate the historical planner tree through the old command route',
                  'actual': {'gate': error['code']}})


def legacy_missing_reads_do_not_materialize_storage(journey, steps):
    path = legacy_state(journey)
    assert legacy_call(journey, 'list') == {'currentTreeId': None, 'trees': []}
    assert legacy_call(journey, 'listTreeIds') == []
    assert legacy_call(journey, 'readTree', {'treeId': 'absent'}) is None
    assert legacy_call(journey, 'readGraph', {'treeId': 'absent'}) is None
    assert not path.parent.exists() and not journey.calls
    steps.append({'expected': 'Normal empty history reads return valid empty results with no disk or model side effects',
                  'actual': {'diskCreated': path.parent.exists()}})


def legacy_unauthorized_delete_cannot_change_archive(journey, steps):
    path = legacy_state(journey, [legacy_tree()])
    before = path.read_bytes()
    error = legacy_call(journey, 'deleteAll', status=401, headers={'authorization': 'Bearer wrong-owner'})
    assert error == 'invalid internal token'
    assert path.read_bytes() == before
    assert legacy_call(journey, 'readTree')['treeId'] == 'tree-catalyst'
    steps.append({'expected': 'An invalid token cannot use the legacy deletion exception to remove private history',
                  'actual': {'authorizedReadAfterRefusal': True}})


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--case', required=True)
    identifier = parser.parse_args().case
    steps, result = [], {'id': identifier, 'status': 'FAIL'}
    with tempfile.TemporaryDirectory(prefix='evolve-process-st-') as root:
        journey = None
        try:
            journey = Journey(Path(root))
            {
                'R2-BPY-008': duplicate,
                'R2-BPY-010': causes,
                'ST-EVOLVE-PARALLEL-STOP': stop_isolation,
                'ST-EVOLVE-STOP-AUTH': stop_auth,
                'ST-EVOLVE-PROBE-INPUT': probe_judged_input,
                'ST-EVOLVE-PROBE-FLAT': probe_flat_judge,
                'ST-EVOLVE-PROBE-EMPTY': probe_empty_baseline,
                'ST-EVOLVE-SANDBOX-REFUSAL': sandbox_refusal_preserves_identity,
                'ST-EVOLVE-STREAM-CURSOR': stream_cursor_offset,
                'ST-EVOLVE-OUTCOME-ALGORITHM': unknown_algorithm_leaves_search_id_retryable,
                'ST-EVOLVE-OUTCOME-ENGINE': unknown_engine_does_not_open_a_provider_request,
                'ST-EVOLVE-OUTCOME-STUB-CURSOR': stub_uses_the_external_cursor_for_every_event,
                'ST-EVOLVE-OUTCOME-STUB-REASONS': stub_stream_preserves_distinct_failed_and_constraint_nodes,
                'ST-EVOLVE-OUTCOME-HEARTBEAT': waiting_model_does_not_consume_stream_sequence_for_heartbeat,
                'ST-EVOLVE-OUTCOME-INVALID-MODE': bad_parallel_mode_finishes_failed_and_allows_serial_retry,
                'ST-EVOLVE-OUTCOME-MIXED-MEASURES': mixed_measurement_card_refuses_before_seed,
                'ST-EVOLVE-OUTCOME-MISSING-EVALUATOR': custom_script_requires_evaluator_before_mutation,
                'ST-EVOLVE-OUTCOME-SERIAL-WORKERS': serial_execution_warns_that_requested_workers_will_not_be_used,
                'ST-EVOLVE-OUTCOME-JUDGE-CREDENTIAL': judged_search_keeps_the_judge_token_separate_from_the_mutator,
                'ST-EVOLVE-GRADE-MEDIAN': probe_samples_use_the_median,
                'ST-EVOLVE-GRADE-SPREAD': probe_spread_has_an_explicit_diagnostic,
                'ST-EVOLVE-GRADE-ABSENT': probe_missing_grades_are_not_zero_scores,
                'ST-EVOLVE-GRADE-DAMAGED': probe_unrated_damaged_copy_remains_unknown,
                'ST-EVOLVE-GRADE-SCALE': probe_honors_the_actual_grading_scale,
                'ST-EVOLVE-GRADE-SOURCE-EMPTY': probe_omits_an_empty_source_section,
                'ST-EVOLVE-GRADE-CREDENTIAL-ABSENT': missing_judge_does_not_use_mutator,
                'ST-EVOLVE-GRADE-PRIOR-INVALID': invalid_prior_is_refused_before_search_start,
                'ST-EVOLVE-GRADE-NORMALIZATION-INVALID': unknown_normalization_is_refused_before_grading,
                'ST-EVOLVE-GRADE-STOP-REASON': rejected_stop_preserves_the_active_grading_run,
                'ST-IDEA-LEGACY-GRAPH': legacy_graph_preserves_parent_order,
                'ST-IDEA-LEGACY-COMPACT': legacy_compact_view_localized_content,
                'ST-IDEA-LEGACY-NODE': legacy_node_view_links_its_own_execution,
                'ST-IDEA-LEGACY-PENDING': legacy_pending_view_excludes_ineligible_nodes,
                'ST-IDEA-LEGACY-CONSTRAINTS': legacy_constraints_view_preserves_pinned_context,
                'ST-IDEA-LEGACY-FULL': legacy_full_view_hides_internal_ledgers,
                'ST-IDEA-LEGACY-RESULTS': legacy_execution_results_are_distinct,
                'ST-IDEA-LEGACY-CURRENT': legacy_list_prefers_active_work_over_recency,
                'ST-IDEA-LEGACY-LEASE': legacy_expired_lease_is_recovered_once,
                'ST-IDEA-LEGACY-VIEW-VALIDATION': legacy_unknown_format_leaves_archive_intact,
                'ST-IDEA-LEGACY-INTEGRITY': legacy_check_locates_missing_execution_and_parent,
                'ST-IDEA-LEGACY-DAMAGE': legacy_corrupt_json_only_blocks_its_owner,
                'ST-IDEA-LEGACY-DELETE': legacy_delete_clears_only_requested_snapshot,
                'ST-IDEA-LEGACY-READONLY': legacy_mutation_gate_preserves_read_only_data,
                'ST-IDEA-LEGACY-EMPTY': legacy_missing_reads_do_not_materialize_storage,
                'ST-IDEA-LEGACY-DELETE-AUTH': legacy_unauthorized_delete_cannot_change_archive,
                'R2-DPY-001': research_restart,
                'R2-DPY-002': research_subscribers,
                'ST-IDEA-IMPORT-TREE': research_import_structure,
                'ST-IDEA-IMPORT-INTERRUPTED': research_import_running,
                'ST-IDEA-IMPORT-MATERIALS': research_materials_readback,
                'ST-IDEA-IMPORT-COLLISION': research_duplicate_import,
                'ST-IDEA-PARALLEL-ADMISSION': research_parallel_sessions,
                'ST-IDEA-DELETE-ACTIVE': research_delete_active,
                'ST-IDEA-TOKEN-TERMINAL': research_budget_terminal,
                'ST-IDEA-PROJECTION-BACKFILL': research_projection_backfill,
                'ST-IDEA-PROJECTION-STALE': research_projection_staleness,
                'ST-IDEA-PROJECTION-IO': research_projection_write_failure,
                'ST-IDEA-ROUND-TERMINAL': research_rounds_exhausted,
                'ST-IDEA-END-TERMINAL': research_explicit_end_terminal,
                'ST-IDEA-ORPHAN-CHECKPOINT': research_orphan_checkpoint,
                'ST-IDEA-IMPORT-OWNER': research_import_owner,
                'ST-IDEA-IMPORT-LEGACY-NODES': research_import_legacy_nodes,
                'ST-IDEA-WEIGHTS-ADMISSION': research_weights_admission,
                'ST-IDEA-MATERIAL-CHARACTER-BOUND': research_import_material_bound,
                'ST-IDEA-PROJECTION-NONOBJECT': research_projection_nonobject,
                'ST-IDEA-VIEW-AUTH': research_notoken_views,
                'ST-IDEA-DEFAULTS-RESTART': research_creation_defaults,
                'ST-IDEA-MODEL-ADMISSION': research_model_admission,
                'ST-IDEA-BLANK-OBJECTIVE': research_blank_objective,
                'ST-IDEA-HISTORY-CHRONOLOGY': research_history_order,
                'ST-IDEA-EXPORT-LIVE-REVISION': research_revision_live_guard,
                'ST-IDEA-TERMINAL-EVENT-REPLAY': research_terminal_event_replay,
                'ST-IDEA-IMPORT-DUPLICATE-NODE': research_duplicate_node_repair,
                'ST-IDEA-UNKNOWN-OPERATION': research_unknown_operation,
                'ST-IDEA-RESTORE-OBJECTIVE-LIMIT': research_restore_objective_limit,
                'ST-IDEA-RESTORE-UNIQUE-ROOT': research_restore_unique_root,
                'ST-IDEA-RESTORE-SCORE-TYPE': research_restore_rejects_boolean_score,
                'ST-IDEA-RESTORE-NODE-DEPTH': research_restore_rejects_negative_depth,
                'ST-IDEA-RESTORE-NULL-MATERIALS': research_restore_null_legacy_materials,
                'ST-IDEA-RESTORE-TERMINAL-USAGE': research_restore_terminal_usage_and_reason,
                'ST-IDEA-RESTORE-DAMAGED-SIBLING': research_restore_reconciles_healthy_sibling_on_damaged_archive,
                'ST-IDEA-RESTORE-IDLE-DELETE': research_restore_delete_idle_archive,
            }[identifier](journey, steps)
            result['status'] = 'PASS'
        except BaseException:
            result['error'] = traceback.format_exc()
            if journey:
                result['serviceLog'] = ''.join(journey.log[-30:])
        finally:
            if journey:
                journey.close()
    result['steps'] = steps
    print(json.dumps(result))
    return 0 if result['status'] == 'PASS' else 1


if __name__ == '__main__':
    sys.exit(main())
