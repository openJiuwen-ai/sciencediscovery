# Copyright (C) 2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0
"""Exercise the same CLI invocation that the Runner uses for the frozen skill."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


EXECUTOR = Path(__file__).with_name("execute.py").resolve()


class ExecutorWorkspaceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.workspace = Path(temp.name)
        self.env = dict(os.environ, SCIENCEDISCOVERY_SKILLS_DIR=str(EXECUTOR.parents[2]))

    def run_skill(self, *args, isolated=False):
        flags = ["-S"] if isolated else []
        return subprocess.run([sys.executable, *flags, str(EXECUTOR), *args], cwd=self.workspace,
                              env=self.env, capture_output=True, text=True, timeout=30)

    def test_workspace_files_and_structured_result(self):
        (self.workspace / "input.txt").write_text("6")
        code = ("from pathlib import Path\n"
                "n = int(Path('input.txt').read_text()) * 7\n"
                "Path('intermediate.txt').write_text(str(n))\n"
                "result = [{'value': n}]")
        run = self.run_skill("--action", "run", "--code", code, "--output-file", "out.json", isolated=True)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(json.loads((self.workspace / "out.json").read_text()), [{"value": 42}])
        self.assertEqual((self.workspace / "intermediate.txt").read_text(), "42")
        self.assertFalse((self.workspace / "__result__.json").exists())

    def test_child_failure_preserves_diagnostics_and_fails_tool(self):
        run = self.run_skill("--action", "run", "--code", "raise SystemExit(7)", "--output-file", "out.json")
        self.assertEqual(run.returncode, 7, run.stderr)
        self.assertEqual(json.loads((self.workspace / "out.json").read_text())["exit_code"], 7)

    def test_missing_managed_dependency_names_the_recovery_tool(self):
        run = self.run_skill("--action", "inspect", "--files", "sample.csv", isolated=True)
        self.assertNotEqual(run.returncode, 0)
        self.assertIn("duckdb", run.stderr)
        self.assertIn("environment_install", run.stderr)

    @unittest.skipUnless(importlib.util.find_spec("pandas"), "CSV loading requires pandas")
    def test_csv_is_bound_before_user_code(self):
        (self.workspace / "input data.csv").write_text("count\n2\n3\n")
        run = self.run_skill("--action", "run", "--files", "input data.csv", "--code",
                             "result = [{'sum': int(input_data['count'].sum())}]", "--output-file", "total.json")
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(json.loads((self.workspace / "total.json").read_text()), [{"sum": 5}])


if __name__ == "__main__":
    unittest.main()
