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

"""Score one candidate by a Runner shell execution, not by the local sandbox.

The fixed program in the execution template is what runs. The candidate is a
JSON object handed to that program as ``_EVOLVE_CANDIDATE``. Each candidate
gets its own execution id. Success is ``completed`` with ``device`` equal to
``npu``. A job that is still queued, running, or unknown, or that finished
without an NPU result, is invalid and carries no numeric score.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import threading
import zlib
import time
import urllib.error
import urllib.request
import uuid
from typing import Any, Callable, Mapping, Optional, Tuple
from urllib.parse import quote

from .directed_memory import FAULT_LIMIT
from .cancellation import CAUSE_TEXT, mark_cancelled, stop_reason_of
from .vendor.puct.domain import Domain
from .vendor.puct.program import Program

NOT_FINISHED = frozenset({"waiting", "queued", "running", "unknown"})
FAULT_STATUSES = frozenset({"failed", "cancelled", "interrupted"})
SIGNATURE_HEADER = "x-science-execution-signature"
TIMESTAMP_HEADER = "x-science-execution-timestamp"


class NpuJobError(RuntimeError):
    """This search asked for an NPU job and cannot submit one."""


def execution_signature(token: str, timestamp: str, body: str) -> str:
    """The Runner's execution signature: HMAC-SHA256 of timestamp and body hash."""
    body_hash = hashlib.sha256(body.encode("utf-8")).hexdigest()
    return hmac.new(token.encode("utf-8"), f"{timestamp}\n{body_hash}".encode("utf-8"), hashlib.sha256).hexdigest()


def score_for_search(metrics: Mapping[str, Any]) -> float:
    """The number ``search.py`` ranks by.

    A waiting, faulted, or rejected job has no measurement. The unchanged
    aggregator still indexes ``metrics["score"]``, so the sentinel is ``-inf``,
    which is not a stored ``0``. A completed job may legitimately score ``0``.
    """
    value = metrics.get("score")
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return float("-inf")
    return float(value)


def with_search_score(metrics: Mapping[str, Any]) -> dict[str, Any]:
    """Copy ``metrics``, filling the search sentinel when no score was measured."""
    copied = dict(metrics)
    if "score" not in copied:
        copied["score"] = float("-inf")
    return copied


def interpret_npu_job(
    job: Mapping[str, Any],
    artifact: Optional[Mapping[str, Any]],
    *,
    metric_key: str,
) -> Tuple[bool, dict[str, Any], str]:
    """Turn a Runner record into a measurement. A missing result is not ``0``."""
    status = str(job.get("status") or job.get("state") or "")
    if status in NOT_FINISHED:
        return False, {"job_status": "waiting"}, "job not finished"
    if status in FAULT_STATUSES:
        detail = str(job.get("detail") or "").strip()
        reason = f"job {status}"
        if detail:
            reason = f"{reason}: {detail}"
        return False, {"job_status": "fault"}, reason
    if status != "completed":
        return False, {"job_status": "fault"}, "job status unknown"
    if not artifact:
        return False, {"job_status": "fault"}, "artifact missing"
    if artifact.get("device") != "npu":
        return False, {"job_status": "fault"}, "device is not npu"
    # A candidate the evaluator refused never ran. Storing that as a measured
    # zero would spend a search node on a value outside the allowed range.
    if artifact.get("ran") is False:
        reason = str(artifact.get("error") or "the candidate did not run")
        return False, {"job_status": "rejected", "score": float("-inf")}, reason
    value = artifact.get(metric_key)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False, {"job_status": "fault"}, f"{metric_key} missing"
    score = float(value)
    return True, {"job_status": "completed", "device": "npu", metric_key: score, "score": score}, ""


# Compress larger programs to reduce transport volume. The API streams source
# through stdin; compression alone cannot guarantee a bounded command argument.
_COMPRESSION_THRESHOLD_BYTES = 96 * 1024


def compact_program(program: str) -> str:
    """Optionally compress source before submitting it to the Runner proxy.

    Small programs are returned unchanged. A large one is zlib-compressed and
    wrapped in a bootstrap that executes it with ``__name__ == "__main__"``, so
    the evaluator's entry-point guard still runs it.
    """
    source = program.encode("utf-8")
    if len(base64.b64encode(source)) <= _COMPRESSION_THRESHOLD_BYTES:
        return program
    blob = base64.b64encode(zlib.compress(source, 9)).decode("ascii")
    return ("import base64, zlib\n"
            f"exec(compile(zlib.decompress(base64.b64decode({blob!r})), '<evolve-program>', 'exec'))\n")


def program_with_candidate(fixed: str, candidate: str) -> str:
    """Return the fixed program, with the candidate bound as data.

    The candidate text is not the program. It is parsed as a JSON object and
    assigned to ``_EVOLVE_CANDIDATE`` before the fixed program runs.
    """
    if not fixed.strip():
        raise NpuJobError("the NPU execution has no fixed program")
    try:
        parsed = json.loads(candidate)
    except json.JSONDecodeError as error:
        raise NpuJobError("the candidate is not JSON") from error
    if not isinstance(parsed, dict):
        raise NpuJobError("the candidate is not a JSON object")
    encoded = json.dumps(parsed, separators=(",", ":"), sort_keys=True)
    digest = hashlib.sha256(candidate.encode("utf-8")).hexdigest()
    binding = ("_EVOLVE_CANDIDATE = __import__('json').loads(" + repr(encoded) + ")\n"
               f"_EVOLVE_CANDIDATE_SHA256 = {digest!r}")
    # A future import has to stay at the top of the file. The CDR evaluator
    # starts with one, and putting the binding above it makes every job die
    # with SyntaxError before it folds.
    return _bind_after_preamble(fixed, binding)


def _skip_comments_and_blanks(lines: list[str], index: int) -> int:
    while index < len(lines) and (not lines[index].strip() or lines[index].lstrip().startswith("#")):
        index += 1
    return index


def _skip_docstring(lines: list[str], index: int) -> int:
    if index >= len(lines):
        return index
    stripped = lines[index].lstrip()
    quote = stripped[:3]
    if quote not in {'"""', "'''"}:
        return index
    if quote in stripped[3:]:
        return index + 1
    index += 1
    while index < len(lines) and quote not in lines[index]:
        index += 1
    return index + 1 if index < len(lines) else index


def _bind_after_preamble(fixed: str, binding: str) -> str:
    """Place the binding after the header Python requires to come first.

    A blank line between the module docstring and ``from __future__`` still
    belongs to that header. Inserting the binding there is a statement, and
    the future import then fails.
    """
    lines = fixed.splitlines(keepends=True)
    index = 1 if lines and lines[0].startswith("#!") else 0
    index = _skip_comments_and_blanks(lines, index)
    index = _skip_docstring(lines, index)
    index = _skip_comments_and_blanks(lines, index)
    while index < len(lines) and lines[index].lstrip().startswith("from __future__ import"):
        index += 1
        index = _skip_comments_and_blanks(lines, index)
    if index == 0:
        return binding + "\n" + fixed
    return "".join(lines[:index]) + binding + "\n" + "".join(lines[index:])


class RunnerNpuClient:
    """Submit one signed shell execution and wait for its terminal state."""

    def __init__(
        self,
        *,
        url: str,
        token: str,
        execution: Mapping[str, Any],
        session_id: str,
        agent_id: str,
        timeout: float,
        poll_seconds: float = 0.25,
        clock: Callable[[], int] = lambda: time.time_ns() // 1_000_000,
        transport: str = "runner",
    ) -> None:
        self.url = url.rstrip("/")
        self.token = token
        self.execution = dict(execution)
        self.session_id = session_id
        self.agent_id = agent_id
        self.timeout = timeout
        self.transport = transport
        self.poll_seconds = poll_seconds
        self.clock = clock
        fixed = self.execution.get("code")
        if not isinstance(fixed, str) or not fixed.strip():
            raise NpuJobError("the NPU execution has no fixed program")

    def run(
        self,
        code: str,
        should_stop: Optional[Callable[[], bool]] = None,
        *,
        on_stage: Optional[Callable[[str], None]] = None,
        device_slot: int | None = None,
    ) -> Tuple[dict[str, Any], Optional[dict[str, Any]]]:
        if should_stop is not None and should_stop():
            return {"status": "cancelled"}, None
        body = dict(self.execution)
        if device_slot is not None:
            if self.transport != "api":
                raise NpuJobError("CDR device slots require the API runner proxy")
            body["cdrDeviceSlot"] = device_slot
        body["code"] = compact_program(program_with_candidate(str(self.execution.get("code") or ""), code))
        execution_id = f"evolve-{uuid.uuid4().hex}"
        body["executionId"] = execution_id
        raw = json.dumps(body, separators=(",", ":"), sort_keys=True)
        _status, accepted = self._send("POST", "/shell-executions", raw)
        if not isinstance(accepted, dict):
            raise NpuJobError("the runner did not accept the NPU execution")
        deadline = time.monotonic() + self.timeout
        cursor = 0
        pending = ""
        announced = ""
        last_log = 0.0
        status_failures = 0
        if on_stage is not None:
            on_stage("starting")
            announced = "starting"
        while True:
            if should_stop is not None and should_stop():
                self._send("POST", self._execution_path(execution_id, "cancel"), "")
                return {"status": "cancelled", "execution_id": execution_id}, None
            if on_stage is not None and time.monotonic() - last_log >= 2:
                last_log = time.monotonic()
                cursor, pending, announced = self._stages(
                    execution_id, cursor, pending, announced, on_stage,
                )
            try:
                record = self._send("GET", self._execution_path(execution_id), None)[1]
            except NpuJobError:
                # A dropped status read is not a finished job. Keep the same
                # execution. A new submission would put a second job on the card.
                status_failures += 1
                if status_failures >= 8 or time.monotonic() >= deadline:
                    raise
                time.sleep(self.poll_seconds)
                continue
            status_failures = 0
            if not isinstance(record, dict):
                raise NpuJobError("the runner returned a status that is not an object")
            state = str(record.get("state") or record.get("status") or "")
            if state in NOT_FINISHED:
                if time.monotonic() >= deadline:
                    self._send("POST", self._execution_path(execution_id, "cancel"), "")
                    return {"status": "unknown", "execution_id": execution_id}, None
                time.sleep(self.poll_seconds)
                continue
            if state != "completed":
                job = {"status": state or "unknown", "execution_id": execution_id}
                detail = _failure_detail(record)
                if detail:
                    job["detail"] = detail
                return job, None
            stdout = str((record.get("result") or {}).get("stdout") or "")
            artifact = _artifact(stdout)
            if device_slot is not None and artifact and artifact.get("structure_id"):
                publication = self._send("POST", self._execution_path(execution_id, "publish"),
                                         json.dumps({"structureId": artifact["structure_id"]}))[1]
                if not isinstance(publication, dict) or publication.get("published") is not True:
                    raise NpuJobError("CDR artifact publication was not confirmed")
            return {"status": "completed", "execution_id": execution_id}, artifact

    def cdr_capacity(self) -> int:
        """Freeze the proxy-owned card layout; the sidecar only sees its size."""
        result = self._send("GET", "/capacity", None)[1]
        workers = result.get("workers") if isinstance(result, dict) else None
        if type(workers) is not int or not 1 <= workers <= 64:
            raise NpuJobError("the runner proxy returned an invalid CDR capacity")
        return workers

    def _stages(
        self,
        execution_id: str,
        cursor: int,
        pending: str,
        announced: str,
        on_stage: Callable[[str], None],
    ) -> Tuple[int, str, str]:
        """Read new stdout and report the latest ``EVOLVE_STAGE`` line."""
        path = self._execution_path(execution_id, "logs")
        if cursor:
            path += f"&cursor={cursor}"
        try:
            _status, page = self._send("GET", path, None)
        except (NpuJobError, json.JSONDecodeError):
            # A missing or non-JSON log page is not a score. The job keeps running.
            return cursor, pending, announced
        if not isinstance(page, dict):
            return cursor, pending, announced
        for chunk in page.get("chunks") or []:
            if isinstance(chunk, dict):
                pending += str(chunk.get("text") or "")
        next_cursor = page.get("nextCursor")
        if isinstance(next_cursor, int):
            cursor = next_cursor
        stage = announced
        keep = pending
        if "\n" in pending:
            lines, _, keep = pending.rpartition("\n")
            for line in lines.splitlines():
                if line.startswith("EVOLVE_STAGE "):
                    name = line.split(" ", 1)[1].strip()
                    if name:
                        stage = name
        if len(keep) > 4000:
            keep = keep[-2000:]
        if stage != announced:
            on_stage(stage)
        return cursor, keep, stage

    def _execution_path(self, execution_id: str, suffix: str = "") -> str:
        path = f"/shell-executions/{quote(execution_id, safe='')}"
        if suffix:
            path = f"{path}/{suffix}"
        return f"{path}?sessionId={quote(self.session_id, safe='')}&agentId={quote(self.agent_id, safe='')}"

    def _send(self, method: str, path: str, body: Optional[str]) -> Tuple[int, Any]:
        data = None if body is None else body.encode("utf-8")
        request = urllib.request.Request(self.url + path, data=data, method=method)
        if self.transport == "api":
            request.add_header("authorization", f"Bearer {self.token}")
        if body is not None:
            timestamp = str(self.clock())
            request.add_header(TIMESTAMP_HEADER, timestamp)
            request.add_header(SIGNATURE_HEADER, execution_signature(self.token, timestamp, body))
            request.add_header("content-type", "application/json")
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                payload = response.read().decode("utf-8")
                status = response.status
        except urllib.error.HTTPError as error:
            detail = error.read().decode("utf-8", errors="replace")
            raise NpuJobError(f"runner {method} {path} returned {error.code}: {detail}") from error
        except urllib.error.URLError as error:
            raise NpuJobError(f"runner {method} {path} failed: {error.reason}") from error
        if not payload:
            return status, {}
        try:
            loaded = json.loads(payload)
        except json.JSONDecodeError as error:
            # A body that is not JSON is a transport fault like any other status the
            # proxy refuses with. Raising NpuJobError keeps it inside the retry and
            # reporting paths instead of killing the run with a decoder traceback.
            raise NpuJobError(
                f"runner {method} {path} returned {status} with a body that is not JSON: {payload[:300]!r}"
            ) from error
        return status, loaded


def _failure_detail(record: Mapping[str, Any]) -> str:
    """The last interpreter line, so a failed job is not only the word failed."""
    result = record.get("result")
    if not isinstance(result, dict):
        return ""
    text = str(result.get("stderr") or result.get("stdout") or "").strip()
    if not text:
        return ""
    return text.splitlines()[-1].strip()[:300]


def _artifact(stdout: str) -> Optional[dict[str, Any]]:
    text = stdout.strip()
    if not text:
        return None
    try:
        loaded = json.loads(text.splitlines()[-1])
    except json.JSONDecodeError:
        return None
    return loaded if isinstance(loaded, dict) else None


def npu_domain(
    *,
    scorecard: Mapping[str, Any],
    baseline_code: str,
    client: RunnerNpuClient,
    statement: str,
    should_stop: Optional[Callable[[], bool]] = None,
    attempt: Optional[Callable[[str], int]] = None,
    on_stage: Optional[Callable[[str], None]] = None,
) -> Domain:
    """A domain whose score comes back from the Runner."""
    criteria = list(scorecard.get("criteria") or [])
    metric_key = str(criteria[0].get("id") or "score") if criteria else "score"
    seen: dict[tuple[str, int], Tuple[bool, dict[str, Any], str]] = {}
    lock = threading.Lock()

    def evaluate(code: str, shards) -> Tuple[bool, dict[str, Any], str]:
        del shards
        # Shards share one measurement, including a failure. Once the search
        # records that fault, its next attempt must submit a fresh execution.
        # Serialize cache misses so concurrent shard calls cannot use the card
        # more than once for the same attempt.
        with lock:
            key = (code, attempt(code) if attempt else 0)
            cached = seen.get(key)
            if cached is not None:
                valid, metrics, error = cached
                return valid, dict(metrics), error
            result: Tuple[bool, dict[str, Any], str] = (
                False, with_search_score({"job_status": "fault"}), "job failed",
            )
            for _ in range(FAULT_LIMIT):
                try:
                    job, artifact = client.run(code, should_stop, on_stage=on_stage)
                except NpuJobError as error:
                    # The status read already retried this execution. Another
                    # submission would start a second job for the same candidate.
                    result = (False, with_search_score({"job_status": "fault"}), str(error))
                    break
                valid, metrics, error = interpret_npu_job(job, artifact, metric_key=metric_key)
                if not valid and str(job.get("status") or "") == "cancelled":
                    # The stop cancelled this execution. It measured nothing, so
                    # it is unevaluated rather than a fault in the candidate.
                    reason = stop_reason_of(should_stop) or CAUSE_TEXT[""]
                    metrics = mark_cancelled(dict(metrics), reason)
                    error = reason
                result = (valid, with_search_score(metrics), error)
                if result[0] or result[1].get("job_status") != "fault":
                    break
            valid, metrics, error = result
            if valid or (attempt is not None and metrics.get("job_status") == "fault"):
                seen[key] = result
            return valid, dict(metrics), error

    def reward(metrics: Mapping[str, Any]) -> float:
        return score_for_search(metrics)

    def prompt(program: Program) -> str:
        goal = " ".join(statement.split())
        if len(goal) > 80:
            goal = goal[:80].rstrip() + "..."
        if not goal:
            goal = "Raise the score."
        return (
            f"{goal}\n"
            "Higher is better. Change one allowed field. "
            "num_designs is an integer from 1 to 8. "
            "protenix_n_sample is an integer from 1 to 5. "
            "diffuser_t is an integer from 15 to 40. "
            "final_step is an integer from 1 to diffuser_t. "
            "protenix_use_msa is true or false. "
            "hotspots must be a non-empty subset of epitope_residues. "
            "The contact term of the score always uses the full epitope_residues list. "
            "Editing hotspots changes the design target only. "
            "A value outside these ranges is not scored and does not count. "
            "Reply with one JSON object and nothing else.\n"
            f"{program.code}"
        )

    def task_prompt(shard: int) -> str:
        return f"NPU job does not use shard {shard}"

    return Domain(
        name="npu-job",
        entrypoint="main",
        metric_key=metric_key,
        metric_better="higher",
        initial_program=baseline_code,
        initial_summary="NPU job result; a missing result is not a score",
        evaluate=evaluate,
        reward=reward,
        prompt=prompt,
        task_prompt=task_prompt,
        test_shards=(),
        data_summary={"metric": metric_key},
    )


def npu_client_from_spec(options: Mapping[str, Any], timeout: float) -> RunnerNpuClient:
    """Build the client from ``options['npu']``. Refuse when the runner is absent."""
    npu = options.get("npu")
    if not isinstance(npu, dict):
        raise NpuJobError("this search scores on NPU but was given no runner")
    url = npu.get("url")
    token = npu.get("token")
    execution = npu.get("execution")
    if not isinstance(url, str) or not url or not isinstance(token, str) or not token:
        raise NpuJobError("this search scores on NPU but was given no runner")
    if not isinstance(execution, dict):
        raise NpuJobError("this search scores on NPU but was given no execution template")
    if not isinstance(execution.get("code"), str) or not str(execution.get("code")).strip():
        raise NpuJobError("the NPU execution has no fixed program")
    return RunnerNpuClient(
        url=url,
        token=token,
        execution=execution,
        session_id=str(npu.get("sessionId") or ""),
        agent_id=str(npu.get("agentId") or ""),
        timeout=timeout,
        poll_seconds=float(npu.get("pollSeconds") or 0.25),
        transport=str(npu.get("transport") or "runner"),
    )
