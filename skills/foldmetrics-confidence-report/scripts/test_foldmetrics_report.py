"""Self-contained checks for foldmetrics_report.py.

Skipped when foldmetrics or the foldmetrics example data is unavailable.
"""
from __future__ import annotations

import csv
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "foldmetrics_report.py"
try:
    import foldmetrics  # noqa: F401
    HAVE_FMX = True
except ImportError:
    HAVE_FMX = False
EXAMPLE = Path(os.environ.get("FOLDMETRICS_EXAMPLE_DATA", "/app/code/bio/foldmetrics/examples/data"))


class ReportTest(unittest.TestCase):
    def test_missing_input_exits_2(self):
        run = subprocess.run([sys.executable, str(SCRIPT), "/nonexistent", "--out-dir", "/tmp"], capture_output=True, text=True)
        self.assertEqual(run.returncode, 2)

    def test_invalid_top_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            run = subprocess.run([sys.executable, str(SCRIPT), tmp, "--out-dir", tmp, "--top", "0"], capture_output=True, text=True)
            self.assertEqual(run.returncode, 2)

    @unittest.skipUnless(HAVE_FMX, "foldmetrics is not installed")
    @unittest.skipUnless(EXAMPLE.is_dir(), "foldmetrics example data not found")
    def test_writes_tables_and_report(self):
        with tempfile.TemporaryDirectory() as tmp:
            run = subprocess.run([sys.executable, str(SCRIPT), str(EXAMPLE), "--out-dir", tmp, "--name", "t"], capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stderr)
            rows = list(csv.DictReader(open(Path(tmp) / "t.metrics.csv", encoding="utf-8")))
            self.assertGreater(len(rows), 0)
            self.assertIn("iptm", rows[0])
            text = (Path(tmp) / "t.report.md").read_text(encoding="utf-8")
            self.assertIn("每个 target 的汇总", text)
            self.assertTrue((Path(tmp) / "t.best_models.csv").is_file())


if __name__ == "__main__":
    unittest.main()
