# Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
# Licensed under the Apache License, Version 2.0 (the "License");
"""CDR8: empty-population routing and missing Quality verdicts."""
import json

import pytest

from sciencediscovery_evolve import cdr_engine as cdr
from sciencediscovery_evolve.engine import RunSpec

pytestmark = pytest.mark.science_tags(category="ut", os="linux", arch=("amd64", "arm64"))


@pytest.mark.parametrize("strategy", ["weighted", "agent"])
@pytest.mark.parametrize("backbone", [False, True])
def test_CDR8_001_empty_population_excludes_point_and_esm_without_enabling_inverse(strategy, backbone):
    seen = []
    def choose(prompt):
        seen.append(prompt)
        return json.dumps({"skill_id": cdr.POINT_SKILL})
    picked = cdr._choose_skill(choose, 42, 0, backbone,
        {cdr.POINT_SKILL: 1, cdr.ESM_SKILL: 1, cdr.MPNN_SKILL: 0},
        chat_ok=True, strategy=strategy, bootstrap=True)
    assert picked == cdr.FULL_SKILL
    if strategy == "agent":
        menu = seen[0].split("=== ROUTER-ALLOWED PRIMARY SKILLS ===")[1].split("=== PARENT ===")[0]
        assert cdr.FULL_SKILL in menu and cdr.POINT_SKILL not in menu and cdr.ESM_SKILL not in menu


@pytest.mark.parametrize("backbone,expected", [(False, "cdr-full-redesign"), (True, "antibody-inverse-folding")])
def test_CDR8_001_bootstrap_respects_enabled_inverse_and_structure(backbone, expected):
    assert cdr._choose_skill(None, 42, 0, backbone, {cdr.MPNN_SKILL: 1},
        chat_ok=True, strategy="weighted", bootstrap=True) == expected


def test_CDR8_001_admitted_population_restores_the_configured_route():
    folds, out = [], []
    def complete(prompt):
        if prompt.startswith("Return plain text"):return "fixture"
        if "complete redesigns of the CDR3 loop" in prompt:
            return json.dumps({"mutations": [[["D", 1, "W"], ["D", 2, "W"], ["D", 3, "W"], ["D", 4, "E"]]]})
        return json.dumps({"mutations": [[["D", 4, "Y"]]]})
    def measure(payload):
        folds.append(payload["sequence"])
        return {"ok": True, "score": len(folds), "sequence": payload["sequence"],
            "error": "gate" if payload["sequence"] == "ACDE" else ""}
    config={"sequence":"ACDE","target_sequence":"GG","cdr_regions":[[1,4]],"chain":"D","target_chain":"A",
        "cycles":2,"candidates_per_cycle":1,"quality_check_enabled":False,"parent_selection_strategy":"greedy",
        "skill_weights":{cdr.POINT_SKILL:1},"router_selection_strategy":"weighted"}
    cdr.CdrEngine(complete=complete,measure=measure).run(RunSpec(search_id="cdr8",algorithm="cdr",expansions=2,
        scorecard_hash="fixture",baseline_code=json.dumps(config)),out.append,lambda:False)
    assert folds == ["ACDE","WWWE","WWWY"]
    assert out[-1]["status"] == "succeeded" and out[-1]["candidates"] == 2
    routes=[e["message"] for e in out if e["type"]=="log" and " drew " in e["message"]]
    assert cdr.FULL_SKILL in routes[0] and cdr.POINT_SKILL in routes[1]


@pytest.mark.parametrize("results,expected", [({},[False,False]),
    ({"c1":{"pass_check":True}},[False,True]),
    ({"c0":{"pass_check":False},"c1":{"pass_check":True},"unknown":{"pass_check":True}},[False,True])])
def test_CDR8_002_missing_and_unknown_quality_ids_do_not_retry(results, expected):
    readings=[{"ok":True,"score":1,"sequence":s,"metrics":{"iptm":0.9}} for s in ["WWWE","WWWY"]]
    verdicts,error=cdr._quality_verdicts(lambda _:json.dumps({"results":results}),"fixture",readings,exempt=False)
    assert verdicts == expected and error == ""


@pytest.mark.parametrize("answer", ["not JSON",'{"results":[]}','{"results":{"c0":{"pass_check":"true"}}}'])
def test_CDR8_002_invalid_quality_remains_a_phase_error(answer):
    verdicts,error=cdr._quality_verdicts(lambda _:answer,"fixture",
        [{"ok":True,"score":1,"sequence":"WWWE","metrics":{"iptm":0.9}}],exempt=False)
    assert verdicts == [False] and error
