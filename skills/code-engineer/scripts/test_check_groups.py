# Copyright (C) 2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from check_groups import check_rows


class GroupPreflightTests(unittest.TestCase):
    def setUp(self):
        self.rows = [
            {"measure": "risk", "exposure": "surgery", "years": 5, "population": "A"},
            {"measure": "risk", "exposure": "oral_contraceptives", "years": 10, "population": "A"},
        ]
        self.fields = ["measure", "exposure", "years", "population"]

    def strict_plan(self):
        return {"group_by": self.fields, "comparability_fields": self.fields,
                "dimensions": {"measure": {"fields": ["measure"]}, "exposure": {"fields": ["exposure"]},
                               "population": {"fields": ["population"]}, "time_horizon": {"fields": ["years"]},
                               "units": {"not_applicable": "The input has one dimensionless ratio measure only."}}}

    def test_real_trace_weak_plan_is_not_a_strict_scientific_preflight(self):
        rows = [{"metric_class": "HR", "outcome_group": "first", "comparison_group": "modifier",
                 "brca1_scope_raw": "yes", "value_unit": "ratio"}]
        weak = {"group_by": ["metric_class", "outcome_group", "comparison_group"],
                "comparability_fields": ["brca1_scope_raw", "value_unit"]}
        self.assertEqual(check_rows(rows, weak)["validation_scope"], "legacy_fields_only")
        with self.assertRaisesRegex(ValueError, "dimensions must declare"):
            check_rows(rows, weak, require_dimensions=True)

    def test_strict_dimensions_detect_mixed_exposures_before_aggregation(self):
        plan = self.strict_plan()
        self.assertTrue(check_rows(self.rows, plan, True)["ok"])
        plan["group_by"] = ["measure"]
        result = check_rows(self.rows, plan, True)
        self.assertFalse(result["ok"])
        self.assertEqual(set(result["errors"][0]["incompatible_fields"]), {"exposure", "years"})
        plan["comparability_fields"] = ["measure"]
        with self.assertRaisesRegex(ValueError, "included in comparability_fields"):
            check_rows(self.rows, plan, True)

    def test_missing_dimension_or_empty_justification_fails_closed(self):
        for change in [lambda p: p["dimensions"].pop("exposure"),
                       lambda p: p["dimensions"].update(units={"not_applicable": " "}),
                       lambda p: p["dimensions"].update(exposure={"fields": ["exposure"], "not_applicable": "unused"})]:
            plan = self.strict_plan()
            change(plan)
            with self.assertRaises(ValueError):
                check_rows(self.rows, plan, True)

    def test_risk_group_cannot_mix_exposures_or_time_horizons(self):
        result = check_rows(self.rows, {"group_by": ["measure"], "comparability_fields": self.fields})
        self.assertFalse(result["ok"])
        self.assertEqual(set(result["errors"][0]["incompatible_fields"]), {"exposure", "years"})

    def test_declared_separation_preserves_row_and_group_counts(self):
        result = check_rows(self.rows + [self.rows[0]], {"group_by": self.fields, "comparability_fields": self.fields})
        self.assertTrue(result["ok"])
        self.assertEqual(result["row_count"], 3)
        self.assertEqual(result["group_count"], 2)
        self.assertEqual([sample["row_count"] for sample in result["samples"]], [2, 1])

    def test_missing_metadata_does_not_silently_become_a_comparable_group(self):
        for value in [None, "", "unknown", "not reported", [], float("nan"), float("inf")]:
            row = dict(self.rows[0], years=value)
            result = check_rows([row], {"group_by": ["measure"], "comparability_fields": self.fields})
            self.assertFalse(result["ok"])
            self.assertIn("years", result["errors"][0]["missing_or_ambiguous"])
        for plan in [{}, {"group_by": ["measure"], "comparability_fields": []}, []]:
            with self.assertRaises(ValueError):
                check_rows(self.rows, plan)

    def test_cli_fails_before_analysis_and_records_the_exact_input_hashes(self):
        script = Path(__file__).with_name("check_groups.py")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "data.csv").write_text("measure,exposure,years,population\nrisk,surgery,5,A\nrisk,oral_contraceptives,10,A\n")
            (root / "plan.json").write_text(json.dumps({"group_by": ["measure"], "comparability_fields": self.fields}))
            command = [sys.executable, "-S", str(script), "--input", "data.csv", "--plan", "plan.json", "--output", "check.json"]
            failed = subprocess.run(command, cwd=root, capture_output=True, text=True, timeout=10)
            self.assertEqual(failed.returncode, 2, failed.stderr)
            result = json.loads((root / "check.json").read_text())
            self.assertFalse(result["ok"])
            self.assertEqual(len(result["input_sha256"]), 64)
            (root / "plan.json").write_text(json.dumps({"group_by": self.fields, "comparability_fields": self.fields}))
            passed = subprocess.run(command, cwd=root, capture_output=True, text=True, timeout=10)
            self.assertEqual(passed.returncode, 0, passed.stderr)
            updated = json.loads((root / "check.json").read_text())
            self.assertEqual(updated["input_sha256"], result["input_sha256"])
            self.assertNotEqual(updated["plan_sha256"], result["plan_sha256"])
            strict = subprocess.run(command + ["--require-dimensions"], cwd=root, capture_output=True, text=True, timeout=10)
            self.assertEqual(strict.returncode, 2)
            (root / "plan.json").write_text(json.dumps(self.strict_plan()))
            strict = subprocess.run(command + ["--require-dimensions"], cwd=root, capture_output=True, text=True, timeout=10)
            self.assertEqual(strict.returncode, 0, strict.stderr)
            self.assertEqual(json.loads((root / "check.json").read_text())["validation_scope"], "declared_dimensions")
            (root / "data.csv").write_text("measure,measure\nrisk,risk\n")
            malformed = subprocess.run(command, cwd=root, capture_output=True, text=True, timeout=10)
            self.assertEqual(malformed.returncode, 2)
            self.assertFalse(json.loads((root / "check.json").read_text())["ok"])
            original = (root / "data.csv").read_bytes()
            overwrite = subprocess.run(command[:-1] + ["data.csv"], cwd=root, capture_output=True, text=True, timeout=10)
            self.assertEqual(overwrite.returncode, 2)
            self.assertEqual((root / "data.csv").read_bytes(), original)


if __name__ == "__main__":
    unittest.main()
