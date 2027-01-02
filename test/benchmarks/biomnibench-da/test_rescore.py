# Copyright (C) 2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0
import importlib.util
from pathlib import Path
import tempfile
import unittest
import json
from unittest.mock import patch

def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

rescore = load('rescore')
from judge_usage import allows_unknown_judge_usage


class RescoreTests(unittest.TestCase):
    def test_unknown_judge_attempts_are_not_zero_cost(self):
        usage = {'usage': {'prompt_tokens': 10, 'completion_tokens': 2, 'total_tokens': 12}}
        summary = rescore.usage_summary([{'status': 'error'}, usage])
        self.assertEqual(summary['total'], 12)
        self.assertEqual(summary['unknown_attempts'], 1)
        self.assertFalse(summary['complete'])
        self.assertTrue(rescore.usage_summary([usage])['complete'])
        self.assertFalse(rescore.usage_summary([])['complete'])

    def test_only_proven_failed_transport_usage_may_warn(self):
        scored = {'status': 'scored', 'usage': {'prompt_tokens': 10, 'completion_tokens': 2, 'total_tokens': 12}}
        timeout = {'status': 'error', 'error_type': 'HTTPError', 'error': 'HTTP 524'}
        summary = rescore.usage_summary([timeout, timeout, scored])
        self.assertEqual(summary['total'], 12)
        self.assertEqual(summary['unknown_attempts'], 2)
        self.assertEqual(summary['transport_unknown_attempts'], 2)
        self.assertEqual(summary['blocking_unknown_attempts'], 0)
        self.assertTrue(allows_unknown_judge_usage(summary))
        for attempt in [{}, {'status': 'scored'}, {'status': 'error', 'error_type': 'ValueError'},
                        {'status': 'error', 'error_type': 'HTTPError', 'error': 'HTTP 401'},
                        {'status': 'error', 'error_type': 'HTTPError', 'error': 'HTTP 429'},
                        {'status': 'error', 'failure_kind': 'network', 'http_status': 400}]:
            with self.subTest(attempt=attempt):
                self.assertFalse(allows_unknown_judge_usage(rescore.usage_summary([attempt, scored])))
        known = rescore.usage_summary([dict(timeout, usage=scored['usage']), scored])
        self.assertTrue(known['complete'])
        self.assertEqual(known['total'], 24)
        self.assertFalse(allows_unknown_judge_usage(rescore.usage_summary([timeout])))

    def test_rescoring_retains_original_evidence_and_unknown_previous_cost(self):
        with tempfile.TemporaryDirectory() as root:
            evidence = Path(root) / 'evidence'
            evidence.mkdir()
            (evidence / 'benchmark-metrics.json').write_text(json.dumps({'case_id': 'da-14-1', 'integration_status': 'passed', 'measurements': {'generation_tokens': 100}}))
            (evidence / 'research-evidence.json').write_text(json.dumps({'delivery': {'status': 'passed'}}))
            (evidence / 'trace.md').write_text('original trace')
            (evidence / 'answer.txt').write_text('original answer')
            previous = evidence / 'quality-scorecard.attempts'
            previous.mkdir()
            (previous / 'attempts.json').write_text('[{"status":"error"}]')
            output = Path(root) / 'new-evaluation'
            def judge(*args, **kwargs):
                (output / 'quality-scorecard.json').write_text('{"status":"scored","score":90}')
                attempts = output / 'quality-scorecard.attempts'
                attempts.mkdir()
                (attempts / 'attempts.json').write_text('[{"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}]')
                return type('Result', (), {'returncode': 0})()
            with patch.object(rescore, 'require_official'), patch.object(rescore.subprocess, 'run', side_effect=judge) as run:
                report = rescore.rescore(evidence, Path(root) / 'rubric', output)
            self.assertEqual(run.call_count, 1)
            self.assertEqual(report['evaluation']['score'], 90)
            self.assertTrue(report['judge_usage']['complete'])
            self.assertFalse(report['all_evaluations_usage_complete'])
            self.assertFalse(report['full_e2e_rerun'])
            self.assertEqual((evidence / 'trace.md').read_text(), 'original trace')
            # An intervening evaluation with unknown usage must not disappear.
            (previous / 'attempts.json').write_text('[{"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}]')
            failed = Path(root) / 'failed-evaluation'
            failed.mkdir()
            output = Path(root) / 'third-evaluation'
            with patch.object(rescore, 'require_official'), patch.object(rescore.subprocess, 'run', side_effect=judge):
                report = rescore.rescore(evidence, Path(root) / 'rubric', output, prior_evaluations=[failed])
            self.assertFalse(report['all_evaluations_usage_complete'])
            self.assertFalse(allows_unknown_judge_usage(report['all_evaluations_usage']))

    def test_rescore_counts_known_prior_attempts_and_warns_only_for_transport_unknowns(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            evidence = root / 'evidence'; evidence.mkdir()
            (evidence / 'benchmark-metrics.json').write_text(json.dumps({
                'case_id': 'da-14-1', 'integration_status': 'passed', 'measurements': {'generation_tokens': 100}}))
            (evidence / 'research-evidence.json').write_text('{"delivery":{"status":"passed"}}')
            (evidence / 'trace.md').write_text('original trace')
            (evidence / 'answer.txt').write_text('original answer')
            previous = evidence / 'quality-scorecard.attempts'; previous.mkdir()
            (previous / 'attempts.json').write_text(json.dumps([
                {'status': 'error', 'error_type': 'HTTPError', 'error': 'HTTP 524'},
                {'status': 'error', 'usage': {'prompt_tokens': 10, 'completion_tokens': 2, 'total_tokens': 12}}]))
            prior = root / 'prior'; (prior / 'quality-scorecard.attempts').mkdir(parents=True)
            (prior / 'quality-scorecard.attempts/attempts.json').write_text(json.dumps([
                {'status': 'error', 'failure_kind': 'network'}]))
            output = root / 'rescored'
            def judge(*args, **kwargs):
                (output / 'quality-scorecard.json').write_text('{"status":"scored","score":90}')
                attempts = output / 'quality-scorecard.attempts'; attempts.mkdir()
                (attempts / 'attempts.json').write_text(json.dumps([
                    {'status': 'scored', 'usage': {'prompt_tokens': 10, 'completion_tokens': 2, 'total_tokens': 12}}]))
                return type('Result', (), {'returncode': 0})()
            with patch.object(rescore, 'require_official'), patch.object(rescore.subprocess, 'run', side_effect=judge):
                report = rescore.rescore(evidence, root / 'rubric', output, prior_evaluations=[prior, prior, evidence, output])
            recovered = json.loads((output / 'benchmark-metrics.json').read_text())
            self.assertEqual(recovered['measurements']['judge_tokens'], 24)
            self.assertEqual(recovered['measurements']['total_tokens'], 124)
            self.assertEqual(recovered['measurements']['reported_total_tokens'], 124)
            self.assertEqual(recovered['measurements']['total_tokens_basis'], 'known-lower-bound')
            self.assertEqual(recovered['judge_usage']['unknown_attempts'], 2)
            self.assertFalse(recovered['judge_usage']['complete'])
            self.assertTrue(allows_unknown_judge_usage(report['all_evaluations_usage']))
            self.assertEqual((evidence / 'trace.md').read_text(), 'original trace')
            self.assertFalse(report['full_e2e_rerun'])
