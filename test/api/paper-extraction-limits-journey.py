#!/usr/bin/env python3
"""Real PDF worker CLI and real generated PDFs; no patched PDF reader/limits.

Run with the prepared paper service interpreter and --case R2-BPY-00N.
stdout reports numbered subprocess steps, actual exits and file assertions.
"""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import traceback

ROOT = Path(__file__).resolve().parents[2]
WORKER = ROOT / "services/paper/paper_worker.py"
STEPS = []


def extract(pdf, output, expected=0):
    command = [sys.executable, str(WORKER), str(pdf), str(output)]
    result = subprocess.run(command, capture_output=True, text=True, timeout=90)
    STEPS.append({"step": len(STEPS) + 1, "command": command, "expected_exit": expected,
                  "actual_exit": result.returncode, "stdout": result.stdout[-4000:], "stderr": result.stderr[-4000:]})
    assert result.returncode == expected, STEPS[-1]
    return result


def pdf_fixture(path, pages):
    from reportlab.pdfgen import canvas
    writer = canvas.Canvas(str(path), pagesize=(180, 120))
    for i in range(1, pages + 1):
        writer.drawString(10, 60, f"Unique paper text page {i}")
        writer.showPage()
    writer.save()


def byte_limit(p):
    pdf = p / "oversize.pdf"
    with pdf.open("wb") as handle:
        handle.write(b"%PDF-1.7\n"); handle.truncate(50 * 1024 * 1024 + 1)
    result = extract(pdf, p / "output", 1)
    assert "PDF exceeds the 52428800 byte limit" in result.stderr
    assert not (p / "output/manifest.json").exists()


def page_limit(p):
    pdf = p / "201-pages.pdf"; pdf_fixture(pdf, 201)
    result = extract(pdf, p / "output", 1)
    assert "PDF has 201 pages; the limit is 200" in result.stderr
    assert not (p / "output/manifest.json").exists() and not (p / "output/fulltext.md").exists()


def preview_limit(p):
    pdf = p / "25-pages.pdf"; pdf_fixture(pdf, 25)
    output = p / "output"; extract(pdf, output)
    manifest = json.loads((output / "manifest.json").read_text())
    assert manifest["pageCount"] == 25 and len(manifest["pages"]) == 25
    images = list(output.rglob("*.png"))
    assert len(images) == 24, [str(x) for x in images]
    assert "Unique paper text page 25" in (output / "fulltext.md").read_text()
    assert manifest["inputSha256"] == hashlib.sha256(pdf.read_bytes()).hexdigest()
    assert manifest["pdfBytes"] == pdf.stat().st_size


def nonempty_output(p):
    pdf = p / "paper.pdf"; pdf_fixture(pdf, 1); output = p / "output"; output.mkdir()
    owned = output / "existing.txt"; owned.write_bytes(b"must be preserved")
    result = extract(pdf, output, 1)
    assert "Output directory must be empty" in result.stderr
    assert owned.read_bytes() == b"must be preserved" and list(output.iterdir()) == [owned]


CASES = {"R2-BPY-001": byte_limit, "R2-BPY-002": page_limit, "R2-BPY-003": preview_limit, "R2-BPY-004": nonempty_output}


def main():
    parser = argparse.ArgumentParser(description=__doc__); parser.add_argument("--case", choices=CASES, required=True)
    args = parser.parse_args(); status = "FAIL"; error = None
    try:
        with tempfile.TemporaryDirectory(prefix="paper-cli-") as directory: CASES[args.case](Path(directory))
        status = "PASS"
    except Exception: error = traceback.format_exc()
    print(json.dumps({"id": args.case, "status": status, "steps": STEPS, "error": error}))
    return 0 if status == "PASS" else 1


if __name__ == "__main__": raise SystemExit(main())
