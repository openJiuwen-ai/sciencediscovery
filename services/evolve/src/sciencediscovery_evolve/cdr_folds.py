# Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
# Licensed under the Apache License, Version 2.0 (the "License");
# you may obtain a copy at http://www.apache.org/licenses/LICENSE-2.0
"""Bounded per-cycle folds; workers never modify population or emit events.

A fold is one remote job. Starting one job per candidate pays the model load
once per candidate, so a batch of candidates can instead be folded by one job
that hands the whole batch to OpenDDE's own batch inference (``predict_many``
in the evaluator, mirroring ``fold.py::predict_batch``). The evaluator falls
back to one fold per candidate when the batch will not run, so grouping is a
cost optimisation and never a new failure mode.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
import threading
from typing import Callable


@dataclass
class FoldBatch:
    results: list[tuple[list, dict]] = field(default_factory=list)
    attempts: int = 0
    error: Exception | None = None


def _groups(count: int, workers: int, batch_size: int | None) -> list[list[int]]:
    """Split the fold indexes into the jobs to run, one job per worker lane."""
    if not batch_size or count <= 1:
        return [[index] for index in range(count)]
    lanes = max(1, min(workers, count))
    per_job = max(1, min(int(batch_size), -(-count // lanes)))
    return [list(range(start, min(start + per_job, count))) for start in range(0, count, per_job)]


def _job_payload(payloads: list[dict], indexes: list[int]) -> dict:
    payload = dict(payloads[indexes[0]])
    if len(indexes) > 1:
        payload["candidates"] = [
            {**{key: value for key, value in payloads[index].items() if key != "mutations"},
             "mutations": payloads[index].get("mutations") or []}
            for index in indexes
        ]
        payload.pop("mutations", None)
    return payload


def fold_batch(payloads: list[dict], measure: Callable[[dict], dict], workers: int,
               should_stop: Callable[[], bool], batch_size: int | None = None) -> FoldBatch:
    outcome = FoldBatch()
    if not payloads:
        return outcome
    groups = _groups(len(payloads), workers, batch_size)
    lanes = min(len(groups), max(1, workers))
    cancelled = threading.Event()
    lock = threading.Lock()
    readings: list[dict | None] = [None] * len(payloads)
    next_group = 0

    def worker(slot: int) -> None:
        nonlocal next_group
        while True:
            with lock:
                if cancelled.is_set() or should_stop() or next_group == len(groups):
                    return
                group = groups[next_group]
                next_group += 1
                outcome.attempts += 1
            payload = _job_payload(payloads, group)
            if lanes > 1:
                payload.update(_device_slot=slot, _batch_stop=cancelled.is_set)
            try:
                reading = measure(payload)
                batch = reading.get("readings")
                if isinstance(batch, list) and len(batch) == len(group):
                    for index, item in zip(group, batch):
                        # The candidate this job submitted owns the sequence; the
                        # evaluator's reading carries the fold's own fields and a
                        # `None` placeholder here means "not stated", not "differs".
                        item["sequence"] = payloads[index]["sequence"]
                        readings[index] = item
                else:
                    reading["sequence"] = payload["sequence"]
                    readings[group[0]] = reading
                if reading.get("runner_lost") or any(
                        isinstance(item, dict) and item.get("runner_lost") for item in readings if item):
                    cancelled.set()
            except Exception as error:
                with lock:
                    if outcome.error is None:
                        outcome.error = error
                cancelled.set()
                return

    if lanes == 1:
        worker(0)
    else:
        with ThreadPoolExecutor(max_workers=lanes, thread_name_prefix="cdr-fold") as pool:
            futures = [pool.submit(worker, slot) for slot in range(lanes)]
            for future in futures:
                future.result()
    outcome.results = [(payload["mutations"], reading) for payload, reading in zip(payloads, readings)
                       if reading is not None]
    return outcome
