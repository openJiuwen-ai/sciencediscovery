import copy
import math
import json
import os
import re
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from pathlib import Path
import unittest
from unittest.mock import patch

from evaluate import DIMS, JudgeRecorder, fact_metrics, gate, preflight, validate_fact_groups, validate_race


class EvaluationTests(unittest.TestCase):
    def test_parallel_fact_groups_match_serial_results_and_preserve_unknowns(self):
        original = {"citations_deduped": {
            **{f"https://example.org/{i}": {"facts": [f"claim-{i}"]} for i in range(6)},
            "file:///invalid": {"facts": ["invalid"]},
        }}
        runs = []
        for workers in (1, 4):
            source = copy.deepcopy(original)
            barrier = threading.Barrier(4) if workers == 4 else None
            lock = threading.Lock()
            active = peak = 0
            def read(url, key, **kwargs):
                kwargs["diagnostic"].update(attempts=1, cache_hit=False, errors=[])
                if url.endswith("/4"):
                    raise TimeoutError("fixture source unavailable")
                return url
            def validate(item, lang):
                nonlocal active, peak
                url, group = item
                self.assertEqual(lang, {59: "en"})
                if url.endswith("/5"):
                    raise ValueError("fixture judge failure")
                with lock:
                    active += 1
                    peak = max(peak, active)
                try:
                    if barrier:
                        barrier.wait(timeout=5)
                    return {"validate_res": [{"idx": 0, "result": "supported"}], "error": None}
                finally:
                    with lock:
                        active -= 1
            with tempfile.TemporaryDirectory() as tmp, patch("evaluate.read_source", side_effect=read):
                validate_fact_groups(source, 59, "fixture", "jina", validate, {59: "en"}, Path(tmp), workers=workers)
                runs.append((Path(tmp, "validated.json").read_bytes(), fact_metrics(source["citations_deduped"])))
            self.assertEqual(peak, workers)
        self.assertEqual(runs[0], runs[1])
        self.assertEqual(runs[1][1]["supported"], 4)
        self.assertEqual(runs[1][1]["unknown"], 3)
        self.assertEqual(original["citations_deduped"]["https://example.org/0"], {"facts": ["claim-0"]})

    def test_concurrent_judge_evidence_is_stable_and_keeps_failed_attempts(self):
        class Client:
            model = "fixture"
            def _post(self, payload):
                return {"answer": payload, "usage": {"total_tokens": 3}}
            def generate(self, prompt, system_prompt="", **kwargs):
                if prompt == "fail":
                    raise ValueError("fixture failed request")
                return self._post(prompt)["answer"]
        outputs = []
        for workers in (1, 4):
            with tempfile.TemporaryDirectory() as tmp:
                root, result = Path(tmp), {}
                recorder = JudgeRecorder(root, result)
                Recorded = recorder.client(Client)
                barrier = threading.Barrier(4) if workers == 4 else None
                def run(index):
                    with recorder.fact_group(index):
                        if barrier:
                            barrier.wait(timeout=5)
                        client = Recorded()
                        if index == 0:
                            with self.assertRaises(ValueError):
                                client.generate("fail")
                        return client.generate(f"source-{index}")
                with ThreadPoolExecutor(max_workers=workers) as pool:
                    self.assertEqual(list(pool.map(run, range(4))), [f"source-{i}" for i in range(4)])
                calls = result["judge_calls"]
                self.assertEqual(len(calls), 5)
                self.assertEqual(calls[0]["error_type"], "ValueError")
                self.assertIsNone(calls[0]["usage"])
                for call in calls:
                    evidence_id = call["evidence_id"]
                    recorded = json.loads((root / f"judge-output-{evidence_id}.json").read_text())
                    if "error_type" not in call:
                        request = json.loads((root / f"judge-input-{evidence_id}.json").read_text())
                        response = json.loads((root / f"judge-response-{evidence_id}.json").read_text())
                        self.assertEqual(recorded["answer"], request["prompt"])
                        self.assertEqual(response["answer"], request["prompt"])
                self.assertEqual(len(list(root.glob("judge-input-*.json"))), 5)
                self.assertEqual(len(list(root.glob("judge-output-*.json"))), 5)
                self.assertEqual(len(list(root.glob("judge-response-*.json"))), 4)
                outputs.append([{k: v for k, v in c.items() if k != "seconds"} for c in calls])
        self.assertEqual(outputs[0], outputs[1])

    def test_fact_worker_limits_are_checked_before_preflight(self):
        from evaluate import main
        for value in ("0", "9", "1.5", "bad"):
            with self.subTest(value=value), patch("sys.argv", ["evaluate", "--upstream", ".", "--preflight"]), \
                    patch.dict(os.environ, {"E2E_DRB_FACT_WORKERS": value}), \
                    patch("evaluate.preflight") as check, self.assertRaises(SystemExit) as error:
                main()
            self.assertEqual(error.exception.code, 2)
            check.assert_not_called()

    def test_fact_matches_upstream_denominator_and_exposes_unknowns(self):
        result = fact_metrics({"url": {"facts": ["a", "b", "c"], "validate_res": [
            {"idx": 0, "result": "supported"}, {"idx": 1, "result": "unsupported"}, {"idx": 2, "result": "unknown"}]}})
        self.assertEqual(result["citation_accuracy"], 50)
        self.assertAlmostEqual(result["verification_coverage"], 200 / 3)
        self.assertEqual(result["effective_citations"], 1)

    def test_fact_failed_fetch_is_unknown_not_success(self):
        result = fact_metrics({"url": {"facts": ["a", "b"], "validate_error": "Timeout"}})
        self.assertIsNone(result["citation_accuracy"])
        self.assertEqual(result["unknown"], 2)
        self.assertEqual(result["verification_coverage"], 0)

    def test_no_citations_is_not_success(self):
        result = fact_metrics({})
        self.assertIsNone(result["citation_accuracy"])
        self.assertEqual(result["effective_citations"], 0)

    def test_duplicate_or_missing_fact_verdicts_rejected(self):
        for indices in ([0, 0], [0], [0, 2]):
            with self.subTest(indices=indices), self.assertRaises(ValueError):
                fact_metrics({"url": {"facts": ["a", "b"], "validate_res": [
                    {"idx": i, "result": "supported"} for i in indices]}})

    def test_invalid_fact_verdict_rejected(self):
        with self.assertRaises(ValueError):
            fact_metrics({"url": {"facts": ["a"], "validate_res": [{"idx": 0, "result": "maybe"}]}})

    def test_race_requires_all_criteria_and_finite_scores(self):
        criteria = {"criterions": {d: [{"criterion": d}] for d in DIMS}}
        raw = {d: [{"criterion": d, "article_1_score": 8, "article_2_score": 9}] for d in DIMS}
        validate_race(raw, criteria)
        for score in (math.nan, math.inf, -1, 11, True, "8"):
            bad = copy.deepcopy(raw)
            bad[DIMS[0]][0]["article_1_score"] = score
            with self.subTest(score=score), self.assertRaises(ValueError):
                validate_race(bad, criteria)
        for rows in ([], raw[DIMS[0]] * 2):
            with self.assertRaises(ValueError):
                validate_race({**raw, DIMS[0]: rows}, criteria)

    def test_quality_gates_do_not_hide_partial_evaluation(self):
        thresholds = {"race": 40, "fact": 70, "coverage": 80}
        self.assertEqual(gate({}, thresholds), "blocked")
        result = {"race": {"status": "completed", "overall_score": .48}}
        self.assertEqual(gate(result, thresholds), "partial")
        result["fact"] = {"status": "completed", "citation_accuracy": 100,
                          "verification_coverage": 10, "effective_citations": 1}
        self.assertEqual(gate(result, thresholds), "failed")
        result["fact"]["verification_coverage"] = 90
        self.assertEqual(gate(result, thresholds), "passed")
        result["race"]["overall_score"] = .2
        self.assertEqual(gate(result, thresholds), "failed")

    def test_failed_phase_is_error_and_configured_skip_is_not_error(self):
        from evaluate import main
        for mode, phase in (("race", "race"), ("full", "fact")):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as tmp:
                output = Path(tmp) / "evaluation"
                def fail(args, result):
                    result["race"] = {"status": "running"} if phase == "race" else {"status": "completed", "overall_score": .5}
                    result["fact"] = {"status": "running"} if phase == "fact" else {"status": "skipped", "reason": "race-only configuration"}
                    raise ValueError("fixture invalid response")
                mask = os.umask(0o077)
                try:
                    with patch("sys.argv", ["evaluate", "--upstream", tmp, "--input", tmp+"/input.json", "--output", str(output), "--mode", mode]), patch("evaluate.evaluate", side_effect=fail):
                        self.assertEqual(main(), 1)
                finally:
                    os.umask(mask)
                result = json.loads((output / "scorecard.json").read_text())
                self.assertEqual(result[phase]["status"], "error")
                self.assertNotIn("not_run", json.dumps(result))
                if phase == "fact": self.assertEqual(result["race"]["overall_score"], .5)
                else: self.assertEqual(result["fact"]["status"], "skipped")
                self.assertIn("fixture invalid response", (output / "evaluation-error.json").read_text())

    def test_missing_credentials_block_preflight(self):
        from evaluate import UPSTREAM_COMMIT
        with patch.dict("os.environ", {}, clear=True), patch("subprocess.check_output", side_effect=[UPSTREAM_COMMIT, ""]):
            with self.assertRaisesRegex(ValueError, "OPENROUTER_API_KEY, JINA_API_KEY"):
                preflight(Path("unused"), "full")

    def test_hyperbot_full_preflight_uses_deepseek_credentials(self):
        from evaluate import UPSTREAM_COMMIT
        with patch.dict("os.environ", {"CI_E2E_BACKEND": "hyperbot", "OPENROUTER_API_KEY": "fixture"}, clear=True), \
                patch("subprocess.check_output", side_effect=[UPSTREAM_COMMIT, ""]):
            with self.assertRaisesRegex(ValueError, "Missing evaluation credentials: DEEPSEEK_API_KEY"):
                preflight(Path("unused"), "full")

    def test_upstream_changes_block_preflight(self):
        with patch("subprocess.check_output", return_value="wrong"):
            with self.assertRaisesRegex(ValueError, "revision"):
                preflight(Path("unused"), "race")

@unittest.skipUnless(os.environ.get("DRB_UPSTREAM_DIR"), "Pinned evaluator checkout required for offline pipeline integration")
class UpstreamPipelineTests(unittest.TestCase):
    def test_full_pipeline_with_one_contract_correction_and_mock_fetch(self):
        # Actual upstream cleaner/scorer/extractor/deduplicator/validator, no paid calls.
        from evaluate import evaluate
        upstream = Path(os.environ["DRB_UPSTREAM_DIR"]).resolve()
        def row(path):
            return next(json.loads(l) for l in (upstream/path).read_text().splitlines() if json.loads(l)["id"] == 59)
        task = row("data/prompt_data/query.jsonl")
        criteria = row("data/criteria_data/criteria.jsonl")
        scores = {d: [{"criterion_id": f"{d}_{i:02d}", "criterion": c["criterion"], "analysis": "fixture", "article_1_score": 8,
                       "article_2_score": 8} for i, c in enumerate(criteria["criterions"][d], 1)] for d in DIMS}
        article = "# Bird navigation\n" + "Birds integrate multiple cues. " * 30
        missing_id = copy.deepcopy(scores)
        del missing_id["readability"][0]["criterion_id"]
        citations = [
            {"fact": "fixture-source-0 magnetic cues", "url": "https://example.org/0"},
            {"fact": "fixture-source-0 stars", "url": "https://example.org/0"},
            *[{"fact": f"fixture-source-{i} cues", "url": f"https://example.org/{i}"} for i in range(1, 4)],
        ]
        outputs = []
        for workers in (1, 4):
            # Only the sequential pre-FACT phases consume positional replies.
            # Concurrent validation replies are selected by source, never scheduling order.
            replies = iter([article, json.dumps(missing_id), json.dumps(scores), json.dumps(citations), "[1,2]"])
            attempts = {}
            lock = threading.Lock()
            barrier = threading.Barrier(4) if workers == 4 else None
            def post(*args, **kwargs):
                prompt = kwargs["json"]["messages"][-1]["content"]
                if "<reference>" in prompt:
                    index = int(re.search(r"fixture-source-(\d+)", prompt)[1])
                    with lock:
                        attempts[index] = attempts.get(index, 0) + 1
                        attempt = attempts[index]
                    if barrier and attempt == 1:
                        barrier.wait(timeout=5)
                    if index == 2 and attempt == 1:
                        return SimpleNamespace(status_code=503, text="fixture transient failure")
                    if index == 1 and attempt == 1:
                        answer = "invalid JSON"
                    else:
                        verdict = "unknown" if index == 3 else "supported"
                        answer = json.dumps([{"idx": 1, "result": verdict}] +
                                            ([{"idx": 2, "result": "unsupported"}] if index == 0 else []))
                else:
                    answer = next(replies)
                return SimpleNamespace(status_code=200, json=lambda: {"choices": [{"message": {"content": answer},
                    "finish_reason": "stop"}], "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}})
            def get(url, **kwargs):
                index = url.rsplit("/", 1)[-1]
                return SimpleNamespace(close=lambda: None, raise_for_status=lambda: None,
                    json=lambda: {"data": {"title": f"fixture-source-{index}", "content": "Reference content."}})
            with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {"LLM_BACKEND": "openai", "OPENAI_API_KEY": "fixture",
                    "CI_E2E_BACKEND": "jiuwenswarm", "JINA_API_KEY": "fixture", "RACE_MODEL": "fixture", "CLEAN_MODEL": "fixture", "FACT_MODEL": "fixture"}), \
                    patch("requests.post", side_effect=post), patch("requests.get", side_effect=get), patch("time.sleep"):
                root = Path(tmp)
                source = root/'input.json'
                source.write_text(json.dumps({"id":59,"prompt":task["prompt"],"article":article}))
                result = {}
                evaluate(SimpleNamespace(upstream=upstream, mode="full", input=source, output=root, fact_workers=workers), result)
                self.assertAlmostEqual(result["race"]["overall_score"], .5)
                self.assertEqual(result["fact"]["citation_accuracy"], 75)
                self.assertEqual(result["fact"]["verification_coverage"], 80)
                self.assertEqual(attempts, {0: 1, 1: 2, 2: 2, 3: 1})
                self.assertEqual(len(result["judge_calls"]), 11)
                self.assertEqual(sum(c["usage"] is None for c in result["judge_calls"]), 1)
                self.assertTrue((root / "race-contract-error-1.json").exists())
                self.assertTrue((root / "judge-response-3.json").exists())
                self.assertTrue((root / "judge-input-fact-0003-01.json").exists())
                self.assertFalse((root / "judge-response-fact-0003-01.json").exists())
                self.assertTrue((root / "judge-response-fact-0003-02.json").exists())
                calls = [{k: v for k, v in c.items() if k != "seconds"} for c in result["judge_calls"]]
                outputs.append((result["fact"], calls, (root / "validated.json").read_bytes()))
        self.assertEqual(outputs[0], outputs[1])



if __name__ == "__main__":
    unittest.main()
