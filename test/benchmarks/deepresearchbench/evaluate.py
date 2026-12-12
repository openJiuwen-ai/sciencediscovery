#!/usr/bin/env python3
"""Pinned upstream RACE/FACT runner. Never treat missing evaluation as a pass."""
import argparse
import contextlib
import copy
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import threading
import time

from race_contract import ContractClient, VERSION as CONTRACT_VERSION
from source_reader import read_source

UPSTREAM_COMMIT = "852f4022d1f98fb707222e395405136e8f0e8d52"
DIMS = ("comprehensiveness", "insight", "instruction_following", "readability")
DEFAULT_FACT_WORKERS = 4
MAX_FACT_WORKERS = 8


def write(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")


class JudgeRecorder:
    """Keep concurrent calls and retries paired with deterministic evidence IDs."""
    def __init__(self, output, result):
        self.output, self.result = output, result
        self.lock = threading.Lock()
        self.local = threading.local()
        self.calls = {}
        self.serial = 0

    @contextlib.contextmanager
    def fact_group(self, index):
        self.local.group, self.local.attempt = index, 0
        try:
            yield
        finally:
            del self.local.group, self.local.attempt

    def client(self, original_client):
        recorder = self
        class RecordedClient(original_client):
            def _post(self, payload):
                response = super()._post(payload)
                write(recorder.output / f"judge-response-{recorder.local.evidence_id}.json", response)
                recorder.local.usage = response.get("usage")
                return response

            def generate(self, user_prompt, system_prompt="", **kwargs):
                with recorder.lock:
                    if hasattr(recorder.local, "group"):
                        recorder.local.attempt += 1
                        key = (1, recorder.local.group, recorder.local.attempt)
                        evidence_id = f"fact-{recorder.local.group + 1:04d}-{recorder.local.attempt:02d}"
                    else:
                        recorder.serial += 1
                        key = (0, recorder.serial, 0)
                        evidence_id = str(recorder.serial)
                recorder.local.evidence_id, recorder.local.usage = evidence_id, None
                started = time.monotonic()
                print(f"Judge call {evidence_id}: {self.model}", flush=True)
                write(recorder.output / f"judge-input-{evidence_id}.json",
                      {"model": self.model, "prompt": user_prompt, "system": system_prompt})
                record = {"evidence_id": evidence_id, "model": self.model}
                try:
                    answer = super().generate(user_prompt, system_prompt, **kwargs)
                    record["answer"] = answer
                    return answer
                except Exception as error:
                    record["error_type"] = type(error).__name__
                    raise
                finally:
                    record.update(seconds=time.monotonic() - started, usage=recorder.local.usage)
                    write(recorder.output / f"judge-output-{evidence_id}.json", record)
                    with recorder.lock:
                        recorder.calls[key] = record
                        recorder.result["judge_calls"] = [
                            {k: v for k, v in recorder.calls[key].items() if k != "answer"}
                            for key in sorted(recorder.calls)]
                        write(recorder.output / "scorecard.json", recorder.result)
        return RecordedClient


def validate_fact_groups(source, task_id, api_key, source_reader, validate, lang, output,
                         *, workers=DEFAULT_FACT_WORKERS, deadline=None, call_scope=None):
    if type(workers) is not int or not 1 <= workers <= MAX_FACT_WORKERS:
        raise ValueError(f"FACT workers must be between 1 and {MAX_FACT_WORKERS}")
    groups = source["citations_deduped"]

    def check(index, url, original):
        # Workers never mutate the source being serialized by the coordinator.
        group = copy.deepcopy(original)
        with call_scope(index) if call_scope else contextlib.nullcontext():
            try:
                if not url.startswith(("https://", "http://")):
                    raise ValueError("Invalid citation URL")
                group["source_read"] = {}
                group["url_content"] = read_source(url, api_key, provider=source_reader, deadline=deadline,
                                                   cache={}, diagnostic=group["source_read"])
                group["article_id"] = task_id
                verdict = validate((url, group), lang)
                group.update(validate_res=verdict["validate_res"], validate_error=verdict["error"])
            except Exception as error:
                group.update(validate_res=[], validate_error=type(error).__name__)
        return url, group

    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = [pool.submit(check, index, url, group) for index, (url, group) in enumerate(groups.items())]
        for future in as_completed(futures):
            url, group = future.result()
            groups[url] = group
            write(output / "validated.json", source)


def fact_metrics(groups):
    counts = dict(supported=0, unsupported=0, unknown=0)
    for group in groups.values():
        facts = group["facts"]
        results = group.get("validate_res", [])
        if group.get("validate_error"):
            counts["unknown"] += len(facts)
            continue
        if sorted(r["idx"] for r in results) != list(range(len(facts))):
            raise ValueError("FACT omitted or duplicated statement indices")
        for result in results:
            if result["result"] not in counts:
                raise ValueError("Unknown FACT verdict")
            counts[result["result"]] += 1
    checked = counts["supported"] + counts["unsupported"]
    total = checked + counts["unknown"]
    return {**counts, "total": total, "effective_citations": counts["supported"],
            "citation_accuracy": 100 * counts["supported"] / checked if checked else None,
            "verification_coverage": 100 * checked / total if total else 0}


def validate_race(raw, criteria):
    for dim in DIMS:
        expected = [c["criterion"] for c in criteria["criterions"][dim]]
        rows = raw.get(dim, [])
        if sorted(r["criterion"] for r in rows) != sorted(expected):
            raise ValueError(f"RACE missing/duplicate criteria: {dim}")
        for row in rows:
            for field in ("article_1_score", "article_2_score"):
                score = row[field]
                if isinstance(score, bool) or not isinstance(score, (int, float)) or not math.isfinite(score) or not 0 <= score <= 10:
                    raise ValueError("Invalid RACE score")


def gate(result, thresholds):
    if result.get("race", {}).get("status") != "completed":
        return "blocked"
    if result["race"]["overall_score"] * 100 < thresholds["race"]:
        return "failed"
    if result.get("fact", {}).get("status") != "completed":
        return "partial"
    fact = result["fact"]
    if (fact["citation_accuracy"] is None or fact["citation_accuracy"] < thresholds["fact"]
            or fact["verification_coverage"] < thresholds["coverage"] or fact["effective_citations"] < 1):
        return "failed"
    return "passed"


def fact_source_reader():
    return "deepseek-fetch" if os.environ.get("CI_E2E_BACKEND") == "hyperbot" else "jina"


def preflight(upstream, mode, *, source_reader=None):
    source_reader = source_reader or fact_source_reader()
    commit = subprocess.check_output(["git", "-C", str(upstream), "rev-parse", "HEAD"], text=True).strip()
    if commit != UPSTREAM_COMMIT:
        raise ValueError("Unexpected upstream revision; review evaluator changes before updating the pin")
    dirty = subprocess.check_output(["git", "-C", str(upstream), "diff", "HEAD", "--", "utils", "prompt", "data", "deepresearch_bench_race.py"], text=True)
    if dirty:
        raise ValueError("Upstream evaluator/data have tracked modifications")
    backend = os.environ.get("LLM_BACKEND", "openrouter")
    required = ["OPENAI_API_KEY" if backend == "openai" else "OPENROUTER_API_KEY"]
    if backend not in ("openai", "openrouter"):
        raise ValueError("LLM_BACKEND must be openai or openrouter")
    if mode == "full":
        required.append("DEEPSEEK_API_KEY" if source_reader == "deepseek-fetch" else "JINA_API_KEY")
    missing = [k for k in required if not os.environ.get(k)]
    if missing:
        raise ValueError("Missing evaluation credentials: " + ", ".join(missing))
    sys.path.insert(0, str(upstream))
    import requests, tqdm  # noqa: F401 — fail before the costly agent run
    from utils import api
    if mode == "full" and source_reader == "deepseek-fetch":
        api.READ_API_KEY = os.environ["DEEPSEEK_API_KEY"]
    return api


def evaluate(args, result):
    result["fact_workers"] = getattr(args, "fact_workers", DEFAULT_FACT_WORKERS)
    result["race"] = {"status": "running"}
    result["fact"] = {"status": "pending"} if args.mode == "full" else {"status": "skipped", "reason": "FACT disabled by race-only configuration"}
    result["scoring_contract"] = CONTRACT_VERSION
    source_reader = fact_source_reader()
    api = preflight(args.upstream, args.mode, source_reader=source_reader)
    from utils.clean_article import ArticleCleaner
    from utils.json_extractor import extract_json_from_markdown
    from deepresearch_bench_race import process_single_item
    from tqdm import tqdm
    source = json.loads(args.input.read_text())
    def row(relative):
        return next(json.loads(line) for line in (args.upstream / relative).read_text().splitlines()
                    if str(json.loads(line)["id"]) == str(source["id"]))
    task = row("data/prompt_data/query.jsonl")
    criteria = row("data/criteria_data/criteria.jsonl")
    reference = row("data/test_data/cleaned_data/reference.jsonl")
    if source["prompt"] != task["prompt"] or not source["article"].strip():
        raise ValueError("Input must carry the exact original benchmark prompt and a non-empty report")
    result.update(case_id=source["id"], report_sha256=hashlib.sha256(source["article"].encode()).hexdigest(),
                  judges={"race": api.Model, "clean": api.CLEAN_Model, "fact": api.FACT_Model},
                  judge_backend=api.LLM_BACKEND, upstream_commit=UPSTREAM_COMMIT,
                  reference_sha256=hashlib.sha256(reference["article"].encode()).hexdigest())
    if args.mode == "full":
        result["fact_source_reader"] = source_reader
    # These details are needed to compare runs. Do not persist endpoints or credentials.
    write(args.output / "criteria.json", criteria)
    write(args.output / "reference.json", reference)
    original_client = api.AIClient
    recorder = JudgeRecorder(args.output, result)
    RecordedClient = recorder.client(original_client)
    api.AIClient = RecordedClient
    try:
        # Imported FACT call_model uses api.AIClient dynamically, retaining official prompts.
        clean = ArticleCleaner(RecordedClient(model=api.CLEAN_Model)).clean_single(source, language=task["language"])
        if not clean or clean.get("error"):
            raise ValueError("RACE cleaning failed")
        write(args.output / "cleaned.json", clean)
        race = process_single_item(task, {task["prompt"]: clean}, {task["prompt"]: reference},
                                   {task["prompt"]: criteria}, ContractClient(RecordedClient(model=api.Model), criteria,
                                       extract_json_from_markdown, lambda name, value: write(args.output / name, value)),
                                   threading.Lock(), tqdm(total=1), 1, task["language"])
        if race.get("error"):
            raise ValueError("RACE evaluation failed; inspect judge artifacts")
        validate_race(json.loads((args.output / "race-normalized.json").read_text()), criteria)
        result["race"] = {**race, "status": "completed"}
        write(args.output / "scorecard.json", result)
        if args.mode != "full":
            return
        result["fact"] = {"status": "running"}
        from utils import extract, deduplicate, validate
        lang = {task["id"]: task["language"]}
        extract.run([source], str(args.output / "extracted.jsonl"), lang)
        if not isinstance(source.get("citations"), list):
            raise ValueError("FACT extraction failed")
        deduplicate.run([source], str(args.output / "deduplicated.jsonl"), lang)
        groups = source.get("citations_deduped")
        if not isinstance(groups, dict):
            raise ValueError("FACT deduplication failed")
        validate_fact_groups(source, task["id"], api.READ_API_KEY, source_reader, validate.validate, lang, args.output,
                             workers=getattr(args, "fact_workers", DEFAULT_FACT_WORKERS),
                             deadline=getattr(args, "deadline", None), call_scope=recorder.fact_group)
        result["fact"] = {"status": "completed", **fact_metrics(groups)}
    finally:
        api.AIClient = original_client


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--upstream", type=Path, required=True)
    parser.add_argument("--input", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--mode", choices=["race", "full"], default="full")
    parser.add_argument("--fact-workers", type=int,
                        default=os.environ.get("E2E_DRB_FACT_WORKERS", str(DEFAULT_FACT_WORKERS)),
                        help=f"Concurrent FACT source groups (1-{MAX_FACT_WORKERS}, default {DEFAULT_FACT_WORKERS})")
    parser.add_argument("--preflight", action="store_true")
    parser.add_argument("--budget-ms", type=float, help="Overall evaluator budget; the parent also enforces a hard process deadline")
    parser.add_argument("--min-race", type=float, default=40)
    parser.add_argument("--min-fact", type=float, default=70)
    parser.add_argument("--min-coverage", type=float, default=80)
    args = parser.parse_args()
    if not 1 <= args.fact_workers <= MAX_FACT_WORKERS:
        parser.error(f"--fact-workers must be between 1 and {MAX_FACT_WORKERS}")
    if args.budget_ms is not None and (not math.isfinite(args.budget_ms) or args.budget_ms <= 0):
        parser.error("--budget-ms must be positive and finite")
    args.upstream = args.upstream.resolve()
    if any(not math.isfinite(v) or not 0 <= v <= 100 for v in (args.min_race, args.min_fact, args.min_coverage)):
        parser.error("Quality thresholds must be in [0, 100]")
    if args.preflight:
        preflight(args.upstream, args.mode)
        print("Evaluation preflight passed")
        return 0
    if not args.input or not args.output:
        parser.error("--input and --output are required")
    os.umask(0o077)
    args.output.mkdir(parents=True, exist_ok=False)  # Never reuse cached scores from another attempt.
    started = time.monotonic()
    args.deadline = started + args.budget_ms / 1000 if args.budget_ms is not None else None
    thresholds = {"race": args.min_race, "fact": args.min_fact, "coverage": args.min_coverage}
    result = {"schema_version": 1, "status": "running", "mode": args.mode, "thresholds": thresholds,
              "race": {"status": "not_run"}, "fact": {"status": "not_run"}, "judge_calls": []}
    try:
        with (args.output / "evaluator.log").open("w") as log, contextlib.redirect_stdout(log), contextlib.redirect_stderr(log):
            evaluate(args, result)
        result["status"] = gate(result, thresholds)
    except Exception as error:
        result.update(status="error", error_type=type(error).__name__)
        for phase in ("race", "fact"):
            if result[phase]["status"] == "running":
                result[phase] = {"status": "error", "error_type": type(error).__name__}
            elif result[phase]["status"] in ("pending", "not_run"):
                result[phase] = {"status": "skipped", "reason": "Prerequisite evaluation failed"}
        # Keep detailed failures in a private local artifact, not the public scorecard.
        detail = str(error)
        for name, secret in os.environ.items():
            if any(word in name for word in ("KEY", "TOKEN", "SECRET")) and len(secret) >= 8:
                detail = detail.replace(secret, "[redacted]")
        diagnostic = args.output / "evaluation-error.json"
        with diagnostic.open("w") as stream:
            os.chmod(diagnostic, 0o600)
            json.dump({"error_type": type(error).__name__, "error": detail}, stream, indent=2)
        result["error_artifact"] = diagnostic.name
    finally:
        result["duration_seconds"] = time.monotonic() - started
        write(args.output / "scorecard.json", result)
    print(json.dumps({"status": result["status"], "output": str(args.output)}))
    return 0 if result["status"] == "passed" or (args.mode == "race" and result["status"] == "partial") else 1


if __name__ == "__main__":
    raise SystemExit(main())
