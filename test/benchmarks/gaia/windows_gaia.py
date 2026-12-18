# Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0
"""Prepare or score the selected GAIA task on the GitHub runner."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

TASK_ID = "e9a2c537-8232-4c3f-85b0-b52de6bcba99"
REVISION = "682dd723ee1e1697e00360edccf2366dc8418dd9"
ATTACHMENT = "library-inventory.pdf"
PDF_SHA256 = "754d88b4edf7ac490263f1bc1987bbb26f84df444d05317e69b5a2874e321dc2"
BASE = f"https://huggingface.co/datasets/gaia-benchmark/GAIA/resolve/{REVISION}/2023/validation"
SCORER = "gaia-integer-v1"


def download(filename):
    token = os.environ.get("HF_TOKEN", "").strip()
    if not token:
        raise RuntimeError("HF_TOKEN with GAIA read access is required")
    request = Request(f"{BASE}/{filename}?download=true")
    # Send the token to Hugging Face only. The storage redirect is signed.
    request.add_unredirected_header("Authorization", f"Bearer {token}")
    try:
        with urlopen(request, timeout=45) as response:
            return response.read()
    except HTTPError as error:
        raise RuntimeError(f"GAIA download returned HTTP {error.code}") from None
    except (URLError, TimeoutError):
        raise RuntimeError("GAIA download failed or timed out") from None


def task():
    from pyarrow import BufferReader
    from pyarrow.parquet import read_table

    # Keep the source table and its reference answers out of the filesystem.
    rows = read_table(BufferReader(download("metadata.parquet")),
                      columns=["task_id", "Question", "Final answer", "file_name"]).to_pylist()
    matches = [row for row in rows if row["task_id"] == TASK_ID]
    if len(matches) != 1 or matches[0]["file_name"] != f"{TASK_ID}.pdf":
        raise RuntimeError("GAIA task or attachment does not match the pinned manifest")
    return matches[0]


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def prepare(directory):
    row = task()
    pdf = download(row["file_name"])
    if sha256(pdf).hexdigest() != PDF_SHA256:
        raise RuntimeError("GAIA PDF does not match the pinned SHA-256")
    directory.mkdir(parents=True, exist_ok=True)
    (directory / ATTACHMENT).write_bytes(pdf)
    write_json(directory / "input.json", {
        "taskId": TASK_ID, "revision": REVISION, "question": row["Question"],
        "attachment": ATTACHMENT, "sha256": PDF_SHA256,
    })


def verdict(reply, reference):
    """GAIA numeric match restricted to the agreed single-integer answer format."""
    if not isinstance(reference, str) or not re.fullmatch(r"-?[0-9]+", reference):
        raise ValueError("Pinned GAIA task must have an integer reference")
    lines = reply.strip().splitlines()
    marked = [line.strip() for line in lines if line.lstrip().startswith("FINAL ANSWER:")]
    match = re.fullmatch(r"FINAL ANSWER:[ \t]*(-?[0-9]{1,32})", marked[0]) if len(marked) == 1 else None
    if not match or marked[0] != lines[-1].strip():
        return "answer_format_error", 0
    return ("correct", 1) if int(match[1]) == int(reference) else ("incorrect", 0)


def score(directory, scorecard, enforce):
    result = {
        "taskId": TASK_ID, "revision": REVISION, "scorer": SCORER,
        "gating": enforce, "status": "client_result_missing", "score": None,
    }
    submission = directory / "submission.json"
    if submission.is_file():
        try:
            data = json.loads(submission.read_text(encoding="utf-8"))
            if data["taskId"] != TASK_ID or data["revision"] != REVISION or data["sha256"] != PDF_SHA256:
                raise ValueError("Submission provenance does not match the pinned task")
            result.update(runId=data["runId"], attachmentEvidence=data["attachmentEvidence"])
            status, points = verdict(data["reply"], task()["Final answer"])
            result.update(status=status, score=points)
        except Exception as error:
            result["status"] = "scoring_error"
            # Keep provider errors, answer text and references out of CI output.
            print(f"GAIA scoring failed ({type(error).__name__})")
    write_json(scorecard, result)
    print(f"GAIA {TASK_ID}: {result['status']} (gating={enforce})")
    return int(enforce and result["status"] != "correct")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("prepare", "score"))
    parser.add_argument("--input-dir", type=Path, required=True)
    parser.add_argument("--scorecard", type=Path)
    parser.add_argument("--enforce", action="store_true")
    args = parser.parse_args()
    if args.operation == "score":
        if args.scorecard is None:
            parser.error("score requires --scorecard")
        return score(args.input_dir, args.scorecard, args.enforce)
    try:
        prepare(args.input_dir)
    except RuntimeError as error:
        print(error)
        return 1
    except Exception as error:
        print(f"GAIA input preparation failed ({type(error).__name__})")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
