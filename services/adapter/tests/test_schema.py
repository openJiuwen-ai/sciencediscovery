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

from sciencediscovery_adapter.llm_proxy import LlmRoute, rewrite_request
from sciencediscovery_adapter.schema import open_schema, relax_schema, restore_dropped_empties
import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))

TASK = {
    "type": "object", "additionalProperties": False, "required": ["prompt"],
    "properties": {
        "prompt": {"type": "string", "minLength": 1, "maxLength": 100},
        "timeout_seconds": {"type": "integer", "minimum": 7200, "maximum": 86400, "default": 7200},
        "tools": {"anyOf": [{"type": "null"}, {"type": "array", "items": {"type": "string", "minLength": 1}, "maxItems": 32}]},
        "mode": {"enum": ["a", "b"]},
    },
}


def test_bounds_that_only_make_validation_stricter_are_removed_everywhere():
    relaxed = relax_schema(TASK)
    assert relaxed["properties"]["timeout_seconds"] == {"type": "integer", "default": 7200}
    assert relaxed["properties"]["prompt"] == {"type": "string"}
    assert relaxed["properties"]["tools"]["anyOf"][1] == {"type": "array", "items": {"type": "string"}}


def test_what_a_call_is_made_of_is_kept():
    relaxed = relax_schema(TASK)
    assert relaxed["required"] == ["prompt"] and relaxed["type"] == "object"
    assert relaxed["properties"]["mode"] == {"enum": ["a", "b"]}
    assert "additionalProperties" not in relaxed


def test_relaxing_copies_and_does_not_touch_the_original():
    relax_schema(TASK)
    assert TASK["properties"]["timeout_seconds"]["minimum"] == 7200


def test_open_union_keeps_distinct_types_and_conflicting_sibling_constraints():
    nullable = {"anyOf": [{"type": "string", "const": "a"},
                           {"type": "string", "const": "b"}, {"type": "null"}]}
    assert open_schema(nullable) == {"anyOf": [{"type": "string"}, {"type": "null"}]}
    constrained = {"type": "object", "anyOf": [{"type": "string", "const": "a"}]}
    assert open_schema(constrained) == {"type": "object", "anyOf": [{"type": "string"}]}
    assert nullable["anyOf"][0]["const"] == "a"


def test_additional_properties_that_carry_a_schema_are_kept():
    schema = {"type": "object", "additionalProperties": {"type": "string", "maxLength": 3}}
    assert relax_schema(schema) == {"type": "object", "additionalProperties": {"type": "string"}}


PDB_TOOL = {
    "type": "object", "additionalProperties": False, "required": ["pdb_id"],
    "properties": {
        "pdb_id": {"type": "string", "pattern": "^[A-Za-z0-9]{4}$"},
        "format": {"type": "string", "default": "cif", "enum": ["cif", "pdb"]},
    },
}


def test_an_argument_named_like_a_keyword_is_not_dropped():
    # Under `properties` the key is a caller-chosen argument name, not the JSON
    # Schema `format` keyword. Dropping it left the JiuwenSwarm card without
    # `format`, so openjiuwen rejected the argument as an extra input.
    assert relax_schema(PDB_TOOL)["properties"]["format"] == {
        "type": "string", "default": "cif", "enum": ["cif", "pdb"]}
    assert open_schema(PDB_TOOL)["properties"]["format"] == {"type": "string", "default": "cif"}


def test_keyword_stripping_still_applies_at_schema_positions():
    assert relax_schema({"type": "string", "format": "uri", "pattern": "^x$"}) == {"type": "string"}
    assert open_schema({"type": "object", "enum": ["a"], "required": ["a"]}) == {"type": "object"}


def test_argument_names_matching_open_keywords_survive():
    schema = {"type": "object", "properties": {
        "enum": {"type": "string"}, "const": {"type": "string"}, "required": {"type": "array"}}}
    assert set(open_schema(schema)["properties"]) == {"enum", "const", "required"}


def test_named_arguments_keep_their_names_when_they_match_schema_keywords():
    schema = {
        "type": "object", "required": ["format"],
        "properties": {
            "format": {"type": "string", "enum": ["fasta"]},
            "required": {
                "type": "object", "properties": {"minimum": {"type": "integer", "minimum": 1}},
            },
        },
    }
    assert relax_schema(schema)["properties"]["format"] == {"type": "string", "enum": ["fasta"]}
    assert open_schema(schema) == {
        "type": "object",
        "properties": {
            "format": {"type": "string"},
            "required": {"type": "object", "properties": {"minimum": {"type": "integer"}}},
        },
    }


def test_the_model_gets_the_original_schema_and_description_back():
    route = LlmRoute(base_url="u", api_key="k", model="m", tool_prefix="mcp_sci_", tool_names=frozenset({"task"}),
                     tool_specs={"task": {"description": "Run a subagent.", "parameters": TASK}})
    body = {"tools": [{"type": "function", "function": {"name": "mcp_sci_task", "description": "relaxed", "parameters": relax_schema(TASK)}}],
            "messages": []}
    function = rewrite_request(body, route)["tools"][0]["function"]
    assert function["name"] == "task" and function["description"] == "Run a subagent."
    assert function["parameters"]["properties"]["timeout_seconds"]["minimum"] == 7200


PLAN = {"type": "object", "required": ["plan"], "properties": {
    "plan": {"type": "array"}, "explanation": {"type": "string"}, "paths": {"type": "array"}, "meta": {"type": "object"}}}


def test_a_dropped_required_empty_array_is_restored():
    assert restore_dropped_empties(PLAN, {}) == {"plan": []}


def test_a_dropped_required_empty_object_is_restored():
    schema = {"type": "object", "required": ["meta"], "properties": {"meta": {"type": "object"}}}
    assert restore_dropped_empties(schema, {}) == {"meta": {}}


def test_optional_arguments_and_present_ones_are_left_alone():
    assert restore_dropped_empties(PLAN, {"plan": [{"step": "x"}]}) == {"plan": [{"step": "x"}]}
    assert "paths" not in restore_dropped_empties(PLAN, {})


def test_a_required_scalar_is_never_invented():
    schema = {"type": "object", "required": ["command"], "properties": {"command": {"type": "string"}}}
    assert restore_dropped_empties(schema, {}) == {}


def test_the_input_is_not_mutated():
    arguments = {}
    restore_dropped_empties(PLAN, arguments)
    assert arguments == {}
