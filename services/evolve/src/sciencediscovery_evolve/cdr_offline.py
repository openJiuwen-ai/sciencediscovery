"""A closed, two-cycle desktop fixture using the normal measured search engine."""
from __future__ import annotations

import json
import time

from . import events
from .cdr_engine import CdrEngine
from .cdr_phases import PROFILES
from .engine import RunSpec


class _Replies:
    def __init__(self):
        self.designs = iter(([[["D", 1, "W"]], [["D", 2, "W"]]],
                             [[["D", 3, "W"]], [["D", 4, "W"]]]))
        self.quality_round = 0

    def chat(self, messages, tools, **kwargs):
        role = next(name for name, profile in PROFILES.items()
                    if messages[0]["content"].startswith(profile.system.rstrip()))
        skill = {"analyze": "epitope-analysis", "design": "cdr-point-mutation",
                 "quality": "developability-filter", "reflect": "structure-analysis"}[role]
        if len(messages) == 2:
            return {"role": "assistant", "tool_calls": [{"id": "fixture-skill", "type": "function",
                "function": {"name": "use_skill", "arguments": json.dumps({"skill_id": f"local/{skill}"})}}]}
        if role == "analyze":
            answer = {"downstream_header": "Offline workflow fixture", "report": "Fixed input"}
        elif role == "design":
            answer = {"mutations": next(self.designs)}
        elif role == "quality":
            self.quality_round += 1
            answer = {"results": {key: {"pass_check": self.quality_round == 1 or key == "c0",
                                        "reasoning": "Fixed example", "overall_risk_level": "unknown"}
                                  for key in ("c0", "c1")}}
        else:
            answer = {"performance_summary": {"parent": {"candidate_id": "fixture"},
                          "improvement_counts": {"iptm": 0, "plddt": 0, "ranking_score": 0},
                          "observation": "Fixed example"}, "next_cycle_recommendations": []}
            for section in ("structure_and_epitope", "sequence_plausibility", "developability",
                            "search_trajectory_analysis", "evolutionary_tree_analysis"):
                answer[section] = {"available": False, "summary": "Offline fixture"}
        return {"role": "assistant", "content": json.dumps(answer)}


class OfflineCdrEngine:
    name = "cdr_offline"
    requires_sandbox = False

    def __init__(self, preview_seconds: float = 2) -> None:
        self.preview_seconds = preview_seconds

    def run(self, spec, emit, should_stop):
        # Construct a new spec so supplied endpoints, scripts, sequences and options
        # can never turn a fixture run into a model or remote execution.
        baseline = {"sequence": "AAAA", "target_sequence": "GG", "cdr_regions": [[1, 4]],
                    "cycles": 2, "candidates_per_cycle": 2, "parent_selection_strategy": "greedy",
                    "router_selection_strategy": "weighted", "skill_weights": {"cdr-point-mutation": 1},
                    "reflection_interval": 1, "cycle_retry_limit": 0}
        fixed = RunSpec(search_id=spec.search_id, algorithm="cdr", expansions=4, workers=2,
                        scorecard_hash=spec.scorecard_hash, baseline_code=json.dumps(baseline))
        scores = {"AAAA": .4, "WAAA": .6, "AWAA": .8, "AWWA": .9, "AWAW": .95}

        def measure(payload):
            if payload.get("analysis_tool"):
                return {"tool_result": {"available": False, "reason": "Offline fixture"}}
            sequence = payload["sequence"]
            # Leave time to inspect the live panel and press Stop. Each worker
            # observes the same stop gate as the outer engine.
            deadline = time.monotonic() + self.preview_seconds
            while time.monotonic() < deadline and not should_stop():
                time.sleep(.05)
            return {"sequence": sequence, "score": scores[sequence], "ok": True, "error": "",
                    "metrics": {"iptm": .9, "gate_passed": True}}

        emit(events.log("info", "离线试跑 · 固定模型回复和分数 · 2 轮 × 2 个并行候选"))
        CdrEngine(complete=_Replies(), measure=measure).run(fixed, emit, should_stop)
