# Copyright (C) 2026 Huawei Technologies Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

import csv
import hashlib
import io
import json
from datetime import datetime, timedelta
from pathlib import Path
import subprocess
import sys

import pytest
from PIL import Image
from reportlab.lib.pdfencrypt import StandardEncryption
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas

pytestmark = pytest.mark.science_tags(category="st", os="linux", arch=("amd64", "arm64"))

WORKER = Path(__file__).resolve().parents[1] / "paper_worker.py"
WARNING = "Some pages contain little embedded text; optional vision analysis is recommended"


def invoke(source, destination):
    return subprocess.run(
        [sys.executable, str(WORKER), str(source), str(destination)],
        capture_output=True, text=True, encoding="utf-8", timeout=90,
    )


def read_result(source, destination):
    result = invoke(source, destination)
    assert result.returncode == 0, result.stderr
    manifest = json.loads(result.stdout)
    assert manifest == json.loads((destination / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["inputSha256"] == hashlib.sha256(source.read_bytes()).hexdigest()
    return manifest


def text_pdf(source, *pages, encryption=None):
    writer = canvas.Canvas(str(source), pagesize=(350, 200), encrypt=encryption)
    for text in pages:
        if text:
            writer.drawString(12, 110, text)
        writer.showPage()
    writer.save()


def figure(writer, x, y, color=(22, 77, 125)):
    pixels = Image.new("RGB", (48, 42), color)
    writer.drawImage(ImageReader(pixels), x, y, width=48, height=42)


def table(writer, x, y, rows):
    width = 200
    for dx in (0, 120, width):
        writer.line(x + dx, y, x + dx, y + len(rows) * 20)
    for index in range(len(rows) + 1):
        writer.line(x, y + index * 20, x + width, y + index * 20)
    for index, row in enumerate(rows):
        for dx, value in zip((6, 126), row, strict=True):
            writer.drawString(x + dx, y + (len(rows) - index - 1) * 20 + 5, value)


def test_retries_after_a_valid_signature_with_no_pdf_catalog(tmp_path):
    source = tmp_path / "broken.pdf"
    destination = tmp_path / "extract"
    source.write_bytes(b"%PDF-1.7\ninvalid catalog\n%%EOF")
    result = invoke(source, destination)
    assert result.returncode == 1
    assert not result.stdout
    assert destination.is_dir() and not list(destination.iterdir())
    text_pdf(source, "Recovered document")
    manifest = read_result(source, destination)
    assert manifest["pageCount"] == 1
    assert "Recovered document" in (destination / manifest["textPath"]).read_text(encoding="utf-8")


def test_reports_missing_input_without_creating_destination(tmp_path):
    destination = tmp_path / "extract"
    result = invoke(tmp_path / "absent.pdf", destination)
    assert result.returncode == 1
    assert "FileNotFoundError" in result.stderr and "absent.pdf" in result.stderr
    assert not result.stdout and not destination.exists()


def test_rejects_a_destination_that_is_a_regular_file_without_replacing_it(tmp_path):
    source, destination = tmp_path / "paper.pdf", tmp_path / "extract"
    text_pdf(source, "Owned input")
    destination.write_text("owned data", encoding="utf-8")
    result = invoke(source, destination)
    assert result.returncode == 1
    assert "NotADirectoryError" in result.stderr
    assert destination.read_text(encoding="utf-8") == "owned data"


def test_password_required_failure_can_be_retried_in_the_same_destination(tmp_path):
    source, destination = tmp_path / "encrypted.pdf", tmp_path / "extract"
    text_pdf(source, "Protected paper", encryption=StandardEncryption("fixture-passphrase"))
    result = invoke(source, destination)
    assert result.returncode == 1
    assert "PDFPasswordIncorrect" in result.stderr and not result.stdout
    assert not list(destination.iterdir())
    text_pdf(source, "Unlocked paper")
    manifest = read_result(source, destination)
    assert "Unlocked paper" in (destination / manifest["textPath"]).read_text(encoding="utf-8")


def test_a_textless_page_keeps_its_preview_and_publishes_a_vision_handoff(tmp_path):
    source, destination = tmp_path / "scan.pdf", tmp_path / "extract"
    writer = canvas.Canvas(str(source), pagesize=(350, 200))
    figure(writer, 25, 30)
    writer.showPage()
    writer.save()
    manifest = read_result(source, destination)
    page, = manifest["pages"]
    figure_entry, = manifest["images"]
    assert page["needsVision"] and page["textCharacters"] == 0
    assert figure_entry["page"] == 1
    assert manifest["warnings"] == [WARNING]
    assert "No embedded text" in (destination / manifest["textPath"]).read_text(encoding="utf-8")
    for path in (page["previewPath"], figure_entry["path"]):
        with Image.open(destination / path) as rendered:
            assert rendered.format == "PNG"
            rendered.verify()


def test_the_vision_threshold_distinguishes_a_short_caption_from_full_text(tmp_path):
    source, destination = tmp_path / "mixed.pdf", tmp_path / "extract"
    text_pdf(source, "i" * 79, "i" * 80)
    manifest = read_result(source, destination)
    assert [(p["page"], p["textCharacters"], p["needsVision"]) for p in manifest["pages"]] == [
        (1, 79, True), (2, 80, False),
    ]
    assert manifest["warnings"] == [WARNING]


def test_blank_pages_keep_their_ordinals_between_populated_pages(tmp_path):
    source, destination = tmp_path / "three.pdf", tmp_path / "extract"
    text_pdf(source, "First page marker", "", "Last page marker")
    manifest = read_result(source, destination)
    sections = (destination / manifest["textPath"]).read_text(encoding="utf-8").split("## Page ")
    assert sections[1].startswith("1\n") and "First page marker" in sections[1]
    assert sections[2].startswith("2\n") and "No embedded text" in sections[2]
    assert sections[3].startswith("3\n") and "Last page marker" in sections[3]
    assert [p["previewPath"] for p in manifest["pages"]] == [
        "pages/page-0001.png", "pages/page-0002.png", "pages/page-0003.png",
    ]


def test_figure_bounds_are_clipped_before_the_preview_is_rendered(tmp_path):
    source, destination = tmp_path / "crop.pdf", tmp_path / "extract"
    writer = canvas.Canvas(str(source), pagesize=(150, 120))
    figure(writer, 135, 100)
    writer.showPage()
    writer.save()
    manifest = read_result(source, destination)
    record, = manifest["images"]
    assert record["bbox"] == [135.0, 0.0, 150.0, 20.0]
    with Image.open(destination / record["path"]) as rendered:
        assert rendered.size[0] > 0 and rendered.size[1] > rendered.size[0]


def test_a_figure_outside_the_page_does_not_create_an_empty_crop(tmp_path):
    source, destination = tmp_path / "outside.pdf", tmp_path / "extract"
    writer = canvas.Canvas(str(source), pagesize=(150, 120))
    figure(writer, 155, 130)
    writer.showPage()
    writer.save()
    manifest = read_result(source, destination)
    assert manifest["images"] == []
    assert not (destination / "images").exists()


def test_duplicate_image_boxes_collapse_only_within_each_page(tmp_path):
    source, destination = tmp_path / "figures.pdf", tmp_path / "extract"
    writer = canvas.Canvas(str(source), pagesize=(150, 120))
    figure(writer, 25, 30)
    figure(writer, 25, 30, (155, 77, 22))
    writer.showPage()
    figure(writer, 25, 30)
    writer.showPage()
    writer.save()
    manifest = read_result(source, destination)
    first, second = manifest["images"]
    assert first["bbox"] == second["bbox"]
    assert [(x["page"], x["path"]) for x in (first, second)] == [
        (1, "images/figure-0001-p1.png"), (2, "images/figure-0002-p2.png"),
    ]
    assert len(list((destination / "images").iterdir())) == 2


def test_reported_tables_roundtrip_escaped_csv_cells_and_table_metadata(tmp_path):
    source, destination = tmp_path / "table.pdf", tmp_path / "extract"
    writer = canvas.Canvas(str(source), pagesize=(235, 165))
    rows = [("Condition", "Label"), ("alpha, beta", 'has "quotes"'), ("café", "naïve")]
    table(writer, 10, 20, rows)
    writer.showPage()
    writer.save()
    manifest = read_result(source, destination)
    record, = manifest["tables"]
    raw_csv = (destination / record["csvPath"]).read_bytes()
    assert b'"alpha, beta"' in raw_csv and b'"has ""quotes"""' in raw_csv
    assert list(csv.reader(io.StringIO(raw_csv.decode("utf-8")))) == [list(row) for row in rows]
    assert (record["rows"], record["columns"], record["page"]) == (3, 2, 1)
    assert json.loads((destination / "tables.json").read_text(encoding="utf-8")) == [record]
    with Image.open(destination / record["previewPath"]) as preview:
        preview.verify()


def test_layout_rows_with_no_cell_content_are_omitted_from_the_csv(tmp_path):
    source, destination = tmp_path / "blank-row.pdf", tmp_path / "extract"
    writer = canvas.Canvas(str(source), pagesize=(235, 165))
    table(writer, 10, 20, [("Header", "Value"), ("", ""), ("Sample", "30")])
    writer.showPage()
    writer.save()
    manifest = read_result(source, destination)
    record, = manifest["tables"]
    assert record["rows"] == 2
    with (destination / record["csvPath"]).open(encoding="utf-8", newline="") as handle:
        assert list(csv.reader(handle)) == [["Header", "Value"], ["Sample", "30"]]


def test_manifest_relative_paths_survive_moving_the_extraction_directory(tmp_path):
    source, destination = tmp_path / "paper.pdf", tmp_path / "original" / "extracted"
    writer = canvas.Canvas(str(source), pagesize=(235, 270))
    figure(writer, 25, 120)
    table(writer, 10, 20, [("A", "B"), ("C", "D")])
    writer.showPage()
    writer.save()
    manifest = read_result(source, destination)
    moved = destination.rename(tmp_path / "relocated")
    paths = [
        manifest["textPath"], manifest["pages"][0]["previewPath"], manifest["images"][0]["path"],
        manifest["tables"][0]["csvPath"], manifest["tables"][0]["previewPath"],
    ]
    assert all(not Path(path).is_absolute() and (moved / path).is_file() for path in paths)


def test_reextracting_owned_bytes_into_a_fresh_directory_preserves_artifact_identity(tmp_path):
    source = tmp_path / "same.pdf"
    text_pdf(source, "A stable sample for repeated extraction")
    first_dir, second_dir = tmp_path / "first", tmp_path / "second"
    first = read_result(source, first_dir)
    second = read_result(source, second_dir)
    first_timestamp = datetime.fromisoformat(first.pop("generatedAt"))
    second_timestamp = datetime.fromisoformat(second.pop("generatedAt"))
    assert first_timestamp.utcoffset() == second_timestamp.utcoffset() == timedelta(0)
    assert first_timestamp <= second_timestamp
    assert first == second
    for path in (first["textPath"], first["pages"][0]["previewPath"], "tables.json"):
        assert (first_dir / path).read_bytes() == (second_dir / path).read_bytes()


def test_figure_cap_is_document_wide_and_text_and_tables_continue_after_it(tmp_path):
    source, destination = tmp_path / "many-figures.pdf", tmp_path / "extract"
    writer = canvas.Canvas(str(source), pagesize=(300, 200))
    for page in range(8):
        writer.drawString(12, 185, f"Owned image panel {page + 1}")
        for index in range(16):
            figure(writer, 15 + index % 4 * 58, 12 + index // 4 * 43)
        writer.showPage()
    writer.drawString(12, 185, "Text on the page after figure saturation")
    figure(writer, 15, 105)
    table(writer, 10, 12, [("Count", "Type"), ("129", "images")])
    writer.showPage()
    writer.save()
    manifest = read_result(source, destination)
    assert manifest["pageCount"] == 9
    assert manifest["limits"]["maxFigures"] == len(manifest["images"]) == 128
    assert manifest["images"][-1]["path"] == "images/figure-0128-p8.png"
    assert not (destination / "images/figure-0129-p9.png").exists()
    assert any(item == "Stopped after 128 figures" for item in manifest["warnings"])
    assert [item["page"] for item in manifest["tables"]] == [9]
    assert "Text on the page after figure saturation" in (destination / manifest["textPath"]).read_text(encoding="utf-8")


def test_table_cap_is_document_wide_and_later_figure_previews_still_publish(tmp_path):
    source, destination = tmp_path / "many-tables.pdf", tmp_path / "extract"
    writer = canvas.Canvas(str(source), pagesize=(490, 126))
    for page in range(128):
        table(writer, 12, 14, [("Version", "Owner"), (str(page + 1), "Left")])
        table(writer, 260, 14, [("Version", "Owner"), (str(page + 1), "Right")])
        writer.showPage()
    table(writer, 12, 14, [("Extra", "Table"), ("Excluded", "After cap")])
    figure(writer, 285, 62)
    writer.showPage()
    writer.save()
    manifest = read_result(source, destination)
    assert manifest["pageCount"] == 129
    assert manifest["limits"]["maxTables"] == len(manifest["tables"]) == 256
    assert manifest["tables"][-1]["csvPath"] == "tables/table-0256-p128.csv"
    assert not (destination / "tables/table-0257-p129.csv").exists()
    assert any(item == "Stopped after 256 tables" for item in manifest["warnings"])
    assert [item["page"] for item in manifest["images"]] == [129]
    assert (destination / manifest["images"][0]["path"]).is_file()


def test_a_single_column_grid_does_not_displace_the_valid_table_ordinal(tmp_path):
    source, destination = tmp_path / "one-column.pdf", tmp_path / "extract"
    writer = canvas.Canvas(str(source), pagesize=(350, 170))
    for x in (10, 85):
        writer.line(x, 20, x, 80)
    for y in (20, 40, 60, 80):
        writer.line(10, y, 85, y)
    for y, content in [(65, "Header"), (45, "First"), (25, "Second")]:
        writer.drawString(15, y, content)
    table(writer, 130, 20, [("Key", "Value"), ("A", "18")])
    writer.showPage()
    writer.save()
    manifest = read_result(source, destination)
    record, = manifest["tables"]
    assert record["csvPath"] == "tables/table-0001-p1.csv"
    assert record["columns"] == 2
    with (destination / record["csvPath"]).open(encoding="utf-8", newline="") as stream:
        assert list(csv.reader(stream)) == [["Key", "Value"], ["A", "18"]]


def test_distinct_overlapping_figure_extents_keep_two_previews(tmp_path):
    source, destination = tmp_path / "overlapping.pdf", tmp_path / "extract"
    writer = canvas.Canvas(str(source), pagesize=(210, 160))
    figure(writer, 18, 40, (11, 22, 200))
    figure(writer, 23, 40, (12, 180, 42))
    writer.showPage()
    writer.save()
    manifest = read_result(source, destination)
    first, second = manifest["images"]
    assert first["bbox"][0] == 18 and second["bbox"][0] == 23
    assert first["bbox"][2] > second["bbox"][0]
    assert first["path"] != second["path"]
    for record in (first, second):
        with Image.open(destination / record["path"]) as rendered:
            rendered.verify()


def test_clipping_an_image_to_less_than_eight_points_omits_it_without_discarding_the_next_image(tmp_path):
    source, destination = tmp_path / "too-narrow.pdf", tmp_path / "extract"
    writer = canvas.Canvas(str(source), pagesize=(200, 160))
    figure(writer, -42, 45)
    figure(writer, -40, 100)
    writer.showPage()
    writer.save()
    manifest = read_result(source, destination)
    kept, = manifest["images"]
    assert kept["bbox"] == [0.0, 18.0, 8.0, 60.0]
    assert kept["width"] == 8
    assert kept["path"] == "images/figure-0001-p1.png"
    with Image.open(destination / kept["path"]) as rendered:
        assert rendered.width < rendered.height and rendered.width > 0


def test_worker_resolves_relative_unicode_paths_from_the_callers_directory(tmp_path):
    directory = tmp_path / "调用处"
    directory.mkdir()
    source, destination = directory / "原始资料.pdf", directory / "结果"
    text_pdf(source, "Owned input with an international file name")
    result = subprocess.run([sys.executable, str(WORKER), source.name, destination.name],
                            cwd=directory, capture_output=True, text=True, encoding="utf-8", timeout=90)
    assert result.returncode == 0, result.stderr
    manifest = json.loads(result.stdout)
    assert manifest["inputSha256"] == hashlib.sha256(source.read_bytes()).hexdigest()
    assert manifest["textPath"] == "fulltext.md"
    assert "Owned input with an international file name" in (destination / manifest["textPath"]).read_text(encoding="utf-8")
