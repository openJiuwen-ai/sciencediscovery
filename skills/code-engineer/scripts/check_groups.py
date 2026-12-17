# Copyright (C) 2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0
"""Check explicit grouping/comparability fields before implementing an analysis."""
import argparse
import csv
import hashlib
import io
import json
import math
from pathlib import Path


DIMENSIONS = ("measure", "exposure", "population", "time_horizon", "units")


def check_rows(rows, plan, require_dimensions=False):
    def fields(name):
        values = plan.get(name)
        if (not isinstance(values, list) or not values
                or any(not isinstance(v, str) or not v.strip() for v in values)
                or len(set(values)) != len(values)):
            raise ValueError(f"{name} must contain unique nonempty column names")
        return values

    if not isinstance(plan, dict):
        raise ValueError("plan must be an object")
    group_by = fields("group_by")
    comparable = fields("comparability_fields")
    dimensions = plan.get("dimensions")
    omitted = {}
    if dimensions is not None or require_dimensions:
        if not isinstance(dimensions, dict) or not set(DIMENSIONS).issubset(dimensions):
            raise ValueError("dimensions must declare measure, exposure, population, time_horizon and units")
        for name, definition in dimensions.items():
            if not isinstance(definition, dict):
                raise ValueError(f"dimension {name} requires fields or a not_applicable reason")
            if set(definition) == {"fields"}:
                columns = definition["fields"]
                if (not isinstance(columns, list) or not columns
                        or any(not isinstance(column, str) or column not in comparable for column in columns)):
                    raise ValueError(f"dimension {name} fields must be included in comparability_fields")
            elif set(definition) == {"not_applicable"}:
                reason = definition["not_applicable"]
                if not isinstance(reason, str) or not reason.strip():
                    raise ValueError(f"dimension {name} requires a substantive not_applicable reason")
                omitted[name] = reason.strip()
            else:
                raise ValueError(f"dimension {name} requires fields OR not_applicable, not both")
    if not isinstance(rows, list) or not rows:
        raise ValueError("input must contain at least one data row")
    groups, errors = {}, []
    missing = {"", "unknown", "n/a", "na", "not reported", "not_reported"}
    for index, row in enumerate(rows, 1):
        if not isinstance(row, dict):
            raise ValueError(f"row {index} must be an object")
        invalid = [key for key in set(group_by + comparable)
                   if key not in row or row[key] is None
                   or isinstance(row[key], (list, dict))
                   or (isinstance(row[key], float) and not math.isfinite(row[key]))
                   or str(row[key]).strip().lower() in missing]
        if invalid:
            errors.append({"row": index, "missing_or_ambiguous": sorted(invalid)})
            continue
        key = tuple(json.dumps(row[field], sort_keys=True) for field in group_by)
        group = groups.setdefault(key, {"keys": {field: row[field] for field in group_by},
                                       "row_count": 0, "values": {field: set() for field in comparable}})
        group["row_count"] += 1
        for field in comparable:
            group["values"][field].add(json.dumps(row[field], sort_keys=True))
    for group in groups.values():
        conflicts = {field: [json.loads(value) for value in sorted(values)]
                     for field, values in group["values"].items() if len(values) > 1}
        if conflicts:
            errors.append({"group": group["keys"], "incompatible_fields": conflicts})
    return {"ok": not errors, "row_count": len(rows), "group_count": len(groups),
            "validation_scope": "declared_dimensions" if dimensions is not None else "legacy_fields_only",
            "dimensions": dimensions, "not_applicable": omitted,
            "error_count": len(errors), "errors": errors[:20],
            "samples": [{"keys": g["keys"], "row_count": g["row_count"]} for g in list(groups.values())[:5]],
            "limitation": "Checks declared fields only; does not certify scientific comparability or study independence."}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True)
    parser.add_argument("--plan", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--require-dimensions", action="store_true",
                        help="Reject plans that omit the five scientific comparability dimensions")
    args = parser.parse_args()
    if Path(args.output).resolve() in {Path(args.input).resolve(), Path(args.plan).resolve()}:
        parser.error("output must not overwrite the input or grouping plan")
    try:
        raw = Path(args.input).read_bytes()
        plan = Path(args.plan).read_bytes()
        text = raw.decode("utf-8-sig")
        if Path(args.input).suffix.lower() == ".csv":
            reader = csv.DictReader(io.StringIO(text))
            if not reader.fieldnames or len(set(reader.fieldnames)) != len(reader.fieldnames):
                raise ValueError("CSV requires unique column names")
            rows = list(reader)
            if any(None in row or any(value is None for value in row.values()) for row in rows):
                raise ValueError("CSV row width differs from its header")
        else:
            rows = json.loads(text)
        result = check_rows(rows, json.loads(plan), args.require_dimensions)
        result.update(input_sha256=hashlib.sha256(raw).hexdigest(), plan_sha256=hashlib.sha256(plan).hexdigest())
    except (OSError, ValueError, TypeError) as error:
        result = {"ok": False, "error": str(error)}
    Path(args.output).write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({key: value for key, value in result.items() if key != "samples"}, ensure_ascii=False))
    return 0 if result["ok"] else 2


if __name__ == "__main__":
    raise SystemExit(main())
