# Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
# http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))

import io
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from sciencediscovery_gateway import ink_profiles, ink_read

GRANT = {
    "SCIENCE_AGENT_INK_MODEL_URL": "http://127.0.0.1:4310/internal/ink-llm/r1/v1",
    "SCIENCE_AGENT_INK_MODEL_TOKEN": "grant-secret-token",
    "SCIENCE_AGENT_INK_MODEL": "vision-model",
}
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
STROKE = {"id": "s1", "t0": 1_700_000_000_000, "pointerId": 1, "pointerType": "pen",
          "points": [[10, 10, 0.5, 0, 0, 0], [20, 12, 0.6, 0, 0, 8]]}


def found(ok=True, why=None, reading="$x^2 + 1$", items=None, kind="expression", png=PNG, sent=True):
    """What stevin_ink.read_items returns, in the shape ink_read reads."""
    return types.SimpleNamespace(
        ok=ok, why=why, reading=reading,
        items=items if items is not None else [types.SimpleNamespace(kind="claim", text="x^2 + 1 > 0"), {"kind": "question", "text": "Is it?"}],
        ink=types.SimpleNamespace(kind=kind, png=png) if sent else None)


def fake_library(answer=None, fail=None):
    """Just the names ink_read and ink_profiles use: Model, MATHEMATICS, read_items.
    `ink.languages` holds the `language` of each call, "absent" when none was passed."""
    calls = []
    ink = types.ModuleType("stevin_ink")
    ink.MATHEMATICS = object()
    ink.languages = []

    class Model:
        def __init__(self, *, url, key, model, timeout):
            self.url, self.key, self.model, self.timeout = url, key, model, timeout

    async def read_items(model, *, profile, strokes=None, image=None, language="absent"):
        calls.append(("read_items", model, profile, strokes, image))
        ink.languages.append(language)
        if fail:
            raise fail
        return answer if answer is not None else found()

    ink.Model, ink.read_items = Model, read_items
    return ink, calls


def run(request, ink, argv=None, environ=None):
    stdin = io.StringIO(request if isinstance(request, str) else json.dumps(request))
    stdout = io.StringIO()
    with patch.object(ink_read, "load_library", lambda: ink), patch.object(sys, "stdin", stdin), patch.object(sys, "stdout", stdout):
        code = ink_read.main([] if argv is None else argv, GRANT if environ is None else environ)
    return code, json.loads(stdout.getvalue())


class InkReadTest(unittest.TestCase):
    def setUp(self):
        self.staging = tempfile.TemporaryDirectory()
        self.addCleanup(self.staging.cleanup)
        self.out = self.staging.name

    def request(self, **overrides):
        return {"source": {"kind": "strokes", "strokes": [STROKE]}, "profile": "mathematics", "items": False, "out_dir": self.out,
                **overrides}

    def test_strokes_are_read_with_the_grant_and_the_profile(self):
        ink, calls = fake_library()
        code, answer = run(self.request(), ink)
        self.assertEqual(code, 0)
        self.assertEqual(answer, {"ok": True, "why": None, "kind": "expression", "text": "$x^2 + 1$", "description": None,
                                  "png_path": str(Path(self.out) / "reading.png"), "items": None})
        self.assertEqual((Path(self.out) / "reading.png").read_bytes(), PNG)
        _, model, profile, strokes, image = calls[0]
        self.assertEqual((model.url, model.key, model.model), (GRANT["SCIENCE_AGENT_INK_MODEL_URL"], "grant-secret-token", "vision-model"))
        self.assertIs(profile, ink.MATHEMATICS)
        self.assertEqual(strokes, [STROKE], "the strokes reach the library in Stevin's full shape")
        self.assertIsNone(image)

    def test_one_call_reads_the_ink_and_its_items_which_are_passed_on_only_when_asked(self):
        ink, calls = fake_library()
        code, answer = run(self.request(items=True), ink)
        self.assertEqual(code, 0)
        self.assertEqual(answer["items"], [{"kind": "claim", "text": "x^2 + 1 > 0"}, {"kind": "question", "text": "Is it?"}])
        self.assertEqual([call[0] for call in calls], ["read_items"], "one model call, items or not")
        ink, calls = fake_library()
        self.assertIsNone(run(self.request(items=False), ink)[1]["items"])
        self.assertEqual([call[0] for call in calls], ["read_items"])

    def test_the_interface_language_is_passed_by_its_name_and_nothing_without_one(self):
        ink, _ = fake_library()
        for language in ("zh-CN", "en", None):
            self.assertEqual(run(self.request(language=language), ink)[0], 0)
        self.assertEqual(run(self.request(), ink)[0], 0)
        self.assertEqual(ink.languages, ["Simplified Chinese", "English", "absent", "absent"],
                         "without a language the library is told nothing, so its prompts are unchanged")

    def test_a_drawing_with_writing_keeps_its_description_in_the_text(self):
        wheel = "A circle rests on a line; a point $P$ at its top, and the radius labelled $r$."
        ink, _ = fake_library(answer=found(reading=wheel, kind="diagram",
                                           items=[types.SimpleNamespace(kind="diagram", text=wheel)]))
        code, answer = run(self.request(), ink)
        self.assertEqual((code, answer["kind"], answer["text"], answer["description"]), (0, "diagram", wheel, None))

    def test_an_image_is_read_as_its_bytes(self):
        image = Path(self.out) / "photo.png"
        image.write_bytes(PNG)
        ink, calls = fake_library()
        code, _ = run(self.request(source={"kind": "image", "path": str(image)}), ink)
        self.assertEqual(code, 0)
        self.assertEqual(calls[0][4], PNG)
        self.assertIsNone(calls[0][3])

    def test_an_image_that_is_not_png_or_jpeg_or_too_large_is_refused(self):
        ink, calls = fake_library()
        text = Path(self.out) / "notes.png"
        text.write_bytes(b"not an image")
        self.assertEqual(run(self.request(source={"kind": "image", "path": str(text)}), ink), (2, {"error": "Only PNG and JPEG images can be read."}))
        big = Path(self.out) / "big.png"
        big.write_bytes(PNG + b"\x00" * (5 * 1024 * 1024))
        self.assertEqual(run(self.request(source={"kind": "image", "path": str(big)}), ink)[0], 2)
        self.assertEqual(calls, [])

    def test_an_unreadable_answer_is_the_libraries_sentence_not_a_failure(self):
        ink, _ = fake_library(answer=found(ok=False, why="Nothing legible was found.", reading="", items=[], kind=None, png=None))
        code, answer = run(self.request(items=True), ink)
        self.assertEqual(code, 0)
        self.assertEqual(answer["ok"], False)
        self.assertEqual(answer["why"], "Nothing legible was found.")
        self.assertIsNone(answer["items"], "no items are asked of a reading that failed")

    def test_a_model_failure_is_a_sentence_without_the_grant(self):
        ink, _ = fake_library(fail=RuntimeError("401 for token grant-secret-token"))
        code, answer = run(self.request(), ink)
        self.assertEqual(code, 0)
        self.assertFalse(answer["ok"])
        self.assertNotIn("grant-secret-token", json.dumps(answer))
        self.assertIn("[redacted]", answer["why"])

    def test_only_the_loopback_grant_is_accepted_as_the_model(self):
        ink, calls = fake_library()
        for url in ("https://api.provider.example/v1", "http://127.0.0.1:4310/internal/ink-llm/r1", "http://10.0.0.2:4310/v1"):
            code, answer = run(self.request(), ink, environ={**GRANT, "SCIENCE_AGENT_INK_MODEL_URL": url})
            self.assertEqual(code, 2, url)
            self.assertIn("loopback", answer["error"])
        self.assertEqual(run(self.request(), ink, environ={**GRANT, "SCIENCE_AGENT_INK_MODEL_TOKEN": ""})[0], 2)
        self.assertEqual(calls, [])

    def test_each_model_call_may_take_the_whole_budget_not_the_library_s_30_seconds(self):
        ink, calls = fake_library()
        code, _ = run(self.request(), ink)
        self.assertEqual(code, 0)
        model = calls[0][1]
        self.assertEqual(model.timeout, ink_read.TIMEOUT_SECONDS)

    def test_a_bad_request_is_refused_in_a_sentence(self):
        ink, calls = fake_library()
        self.assertEqual(run("{", ink), (2, {"error": "The request is not valid JSON."}))
        self.assertEqual(run(self.request(profile="chemistry"), ink)[0], 2)
        self.assertEqual(run(self.request(source={"kind": "strokes", "strokes": []}), ink), (2, {"error": "There is nothing drawn to read."}))
        self.assertEqual(run(self.request(out_dir="relative"), ink)[0], 2)
        self.assertEqual(run(self.request(language="Klingon"), ink), (2, {"error": "The language is one of zh-CN, en."}))
        self.assertEqual(run(self.request(), ink, argv=["--other"])[0], 2)
        self.assertEqual(calls, [])

    def test_without_the_library_the_worker_says_so(self):
        code, answer = run(self.request(), None)
        self.assertEqual(code, ink_read.EXIT_NOT_INSTALLED)
        self.assertEqual(answer, {"error": ink_read.NOT_INSTALLED})
        code, status = run("", None, argv=["--profiles"])
        self.assertEqual(code, 0)
        self.assertEqual(status["available"], False)
        self.assertEqual(status["why"], ink_read.NOT_INSTALLED)
        self.assertEqual([p["id"] for p in status["profiles"]], ["mathematics"])

    def test_the_real_import_is_none_when_the_module_is_absent(self):
        with patch.dict(sys.modules, {"stevin_ink": None}):
            self.assertIsNone(ink_read.load_library())

    def test_profiles_are_listed_with_the_library_present(self):
        ink, _ = fake_library()
        code, status = run("", ink, argv=["--profiles"])
        self.assertEqual((code, status["available"], status["why"]), (0, True, None))
        self.assertEqual(status["profiles"], ink_profiles.summaries())


class InkProfilesTest(unittest.TestCase):
    def test_every_profile_builds_from_the_library_and_says_what_it_reads(self):
        ink, _ = fake_library()
        self.assertIn(ink_profiles.DEFAULT, ink_profiles.PROFILES)
        for profile_id, profile in ink_profiles.PROFILES.items():
            self.assertRegex(profile_id, r"^[a-z][a-z0-9-]{0,39}$")
            self.assertTrue(profile.label and profile.description)
            self.assertIsNotNone(ink_profiles.resolve(ink, profile_id))
        self.assertIs(ink_profiles.resolve(ink, "mathematics"), ink.MATHEMATICS)

    def test_an_unknown_profile_is_named(self):
        ink, _ = fake_library()
        with self.assertRaises(KeyError) as raised:
            ink_profiles.resolve(ink, "chemistry")
        self.assertIn("chemistry", raised.exception.args[0])


if __name__ == "__main__":
    unittest.main()


def test_the_installed_library_has_what_the_reader_uses():
    """stevin-ink is a dependency of this package: the gateway's environment has it, with the names
    and keywords ink_read uses. Everything else here runs against fake_library."""
    import inspect

    ink = ink_read.load_library()
    assert ink is not None, ink_read.NOT_INSTALLED
    assert ink.MATHEMATICS is not None
    inspect.signature(ink.Model).bind(url="http://127.0.0.1:1/v1", key="k", model="m", timeout=110)
    inspect.signature(ink.read_items).bind(object(), profile=ink.MATHEMATICS, strokes=[])
    inspect.signature(ink.read_items).bind(object(), profile=ink.MATHEMATICS, image=PNG)
    inspect.signature(ink.read_items).bind(object(), profile=ink.MATHEMATICS, image=PNG, language="Simplified Chinese")
    assert {"ok", "reading", "items", "ink"} <= set(ink.Items.__dataclass_fields__)
