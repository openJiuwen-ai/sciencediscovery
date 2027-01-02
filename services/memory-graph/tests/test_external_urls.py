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

"""External URL configuration: every malformed file is named, never silently defaulted."""

from __future__ import annotations

import json

import pytest

from sciencediscovery_memory_graph import external_urls

pytestmark = pytest.mark.science_tags(category="ut", os="linux", arch=("amd64", "arm64"))


@pytest.fixture(autouse=True)
def _clear_config_cache():
    external_urls._load_config.cache_clear()
    yield
    external_urls._load_config.cache_clear()


def _configure(monkeypatch: pytest.MonkeyPatch, tmp_path, payload) -> None:
    path = tmp_path / "external-urls.json"
    if isinstance(payload, str):
        path.write_text(payload, encoding="utf-8")
    else:
        path.write_text(json.dumps(payload), encoding="utf-8")
    monkeypatch.setenv("SCIENCE_AGENT_EXTERNAL_URLS_PATH", str(path))


def test_scalars_lists_and_templates_are_read(monkeypatch, tmp_path) -> None:
    _configure(monkeypatch, tmp_path, {
        "pubmed": "https://pubmed.ncbi.nlm.nih.gov",
        "engines": ["a", "b"],
        "tpl": "https://example.test/id/{id}",
    })
    assert external_urls.external_url("pubmed") == "https://pubmed.ncbi.nlm.nih.gov"
    assert external_urls.external_url_list("engines") == ("a", "b")
    assert external_urls.format_external_url("tpl", id=7) == "https://example.test/id/7"


def test_a_missing_file_is_named(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(external_urls, "_candidate_paths", lambda: [])
    with pytest.raises(RuntimeError, match="External URL configuration not found"):
        external_urls.external_url("pubmed")


def test_malformed_json_is_refused(monkeypatch, tmp_path) -> None:
    _configure(monkeypatch, tmp_path, "{not json")
    with pytest.raises(RuntimeError, match="Failed to load external URL configuration"):
        external_urls.external_url("pubmed")


def test_a_non_object_document_is_refused(monkeypatch, tmp_path) -> None:
    _configure(monkeypatch, tmp_path, [1, 2])
    with pytest.raises(RuntimeError, match="must contain a JSON object"):
        external_urls.external_url("pubmed")


def test_a_missing_key_is_named(monkeypatch, tmp_path) -> None:
    _configure(monkeypatch, tmp_path, {})
    with pytest.raises(RuntimeError, match="missing required key: pubmed"):
        external_urls.external_url("pubmed")


def test_a_non_string_value_is_refused(monkeypatch, tmp_path) -> None:
    _configure(monkeypatch, tmp_path, {"pubmed": 5})
    with pytest.raises(RuntimeError, match="must be a non-empty string"):
        external_urls.external_url("pubmed")
    _configure(monkeypatch, tmp_path, {"pubmed": ""})
    with pytest.raises(RuntimeError, match="must be a non-empty string"):
        external_urls.external_url("pubmed")


def test_a_list_with_an_empty_member_is_refused(monkeypatch, tmp_path) -> None:
    _configure(monkeypatch, tmp_path, {"engines": ["a", ""]})
    with pytest.raises(RuntimeError, match="array of non-empty strings"):
        external_urls.external_url_list("engines")
    _configure(monkeypatch, tmp_path, {"engines": "a"})
    with pytest.raises(RuntimeError, match="array of non-empty strings"):
        external_urls.external_url_list("engines")


def test_a_template_without_its_parameter_is_named(monkeypatch, tmp_path) -> None:
    _configure(monkeypatch, tmp_path, {"tpl": "https://example.test/id/{id}"})
    with pytest.raises(RuntimeError, match="requires parameter: id"):
        external_urls.format_external_url("tpl")