# Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0

import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import windows_gaia as gaia


class WindowsGaiaTest(unittest.TestCase):
    def test_numeric_verdict_uses_only_the_single_final_marker(self):
        self.assertEqual(gaia.verdict("Counted the rows.\r\nFINAL ANSWER: 12\r\n", "12"), ("correct", 1))
        self.assertEqual(gaia.verdict("FINAL ANSWER: 13", "12"), ("incorrect", 0))
        for reply in ("", "There are 12.", "FINAL ANSWER: 12 books", "FINAL ANSWER: 12\nMore",
                      "FINAL ANSWER: 12\nFINAL ANSWER: 12"):
            with self.subTest(reply=reply):
                self.assertEqual(gaia.verdict(reply, "12"), ("answer_format_error", 0))

    def test_prepare_keeps_the_reference_out_of_the_client_fixture(self):
        with TemporaryDirectory() as tmp:
            directory = Path(tmp)
            pdf = b"%PDF-1.7 synthetic test input"
            row = {"Question": "Synthetic prompt", "Final answer": "12", "file_name": "fixture.pdf"}
            with patch.object(gaia, "task", return_value=row), patch.object(gaia, "download", return_value=pdf), \
                    patch.object(gaia, "PDF_SHA256", gaia.sha256(pdf).hexdigest()):
                gaia.prepare(directory)
            self.assertEqual({entry.name for entry in directory.iterdir()}, {"input.json", gaia.ATTACHMENT})
            meta = json.loads((directory / "input.json").read_text(encoding="utf-8"))
            self.assertNotIn("Final answer", meta)

    def test_score_separates_wrong_answers_from_missing_results_and_grading_errors(self):
        with TemporaryDirectory() as tmp:
            directory = Path(tmp)
            card = directory / "scorecard.json"
            self.assertEqual(gaia.score(directory, card, False), 0)
            self.assertEqual(gaia.score(directory, card, True), 1)
            self.assertEqual(json.loads(card.read_text())["status"], "client_result_missing")
            gaia.write_json(directory / "submission.json", {
                "taskId": gaia.TASK_ID, "revision": gaia.REVISION, "sha256": gaia.PDF_SHA256,
                "runId": "run-1", "reply": "FINAL ANSWER: 13", "attachmentEvidence": "upload_verified",
            })
            with patch.object(gaia, "task", return_value={"Final answer": "12"}):
                self.assertEqual(gaia.score(directory, card, False), 0)
                self.assertEqual(gaia.score(directory, card, True), 1)
            result = json.loads(card.read_text())
            self.assertEqual((result["status"], result["score"]), ("incorrect", 0))
            self.assertNotIn("reply", result)
            with patch.object(gaia, "task", side_effect=RuntimeError("download failed")):
                self.assertEqual(gaia.score(directory, card, True), 1)
            self.assertEqual(json.loads(card.read_text())["status"], "scoring_error")
