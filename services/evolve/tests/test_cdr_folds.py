# Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
# Licensed under the Apache License, Version 2.0 (the "License");
# you may obtain a copy at http://www.apache.org/licenses/LICENSE-2.0
"""A fold job can carry a whole chunk: one model load per job, not per candidate."""

from __future__ import annotations

import pytest

pytestmark = pytest.mark.science_tags(category="ut", os="linux", arch=("amd64", "arm64"))

from sciencediscovery_evolve.cdr_folds import _groups, fold_batch


def payloads(count: int) -> list[dict]:
    return [
        {"chain": "D", "mutations": [["D", index + 1, "W"]], "sequence": f"ACD{index}",
         "target_chain": "A", "target_sequence": "GG"}
        for index in range(count)
    ]


def test_a_batch_folds_the_whole_chunk_in_one_job_per_lane():
    jobs: list[list[str]] = []

    def measure(payload: dict) -> dict:
        chunk = payload.get("candidates") or [payload]
        jobs.append([item["sequence"] for item in chunk])
        return {"device": "npu", "ran": True,
                "readings": [{"ok": True, "score": -2.0, "sequence": item["sequence"]} for item in chunk]}

    outcome = fold_batch(payloads(5), measure, workers=2, should_stop=lambda: False, batch_size=3)
    assert sorted(len(job) for job in jobs) == [2, 3]
    assert outcome.attempts == 2
    assert len(outcome.results) == 5
    assert [reading["sequence"] for _mutations, reading in outcome.results] == [f"ACD{index}" for index in range(5)]


def test_without_a_batch_size_every_candidate_keeps_its_own_job():
    jobs: list[list[str]] = []

    def measure(payload: dict) -> dict:
        jobs.append([payload["sequence"]])
        return {"ok": True, "score": -2.0, "sequence": payload["sequence"]}

    outcome = fold_batch(payloads(3), measure, workers=2, should_stop=lambda: False)
    assert len(jobs) == 3
    assert len(outcome.results) == 3


def test_a_batch_that_reports_one_reading_still_keeps_the_first_candidate():
    """The evaluator may answer a batch with a single reading; that reading is
    the first candidate's, not a reason to lose the job."""

    def measure(payload: dict) -> dict:
        return {"ok": True, "score": -1.9, "sequence": payload["sequence"]}

    outcome = fold_batch(payloads(2), measure, workers=1, should_stop=lambda: False, batch_size=2)
    assert len(outcome.results) == 1
    assert outcome.results[0][1]["score"] == -1.9


def test_groups_never_leave_a_lane_without_work():
    assert _groups(4, 2, None) == [[0], [1], [2], [3]]
    assert _groups(4, 2, 2) == [[0, 1], [2, 3]]
    assert _groups(5, 2, 10) == [[0, 1, 2], [3, 4]]
    assert _groups(1, 4, 8) == [[0]]
