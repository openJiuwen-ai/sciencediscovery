# Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
# Licensed under the Apache License, Version 2.0 (the "License");
# you may obtain a copy at http://www.apache.org/licenses/LICENSE-2.0
"""Bounded CDR role sessions using the existing run-scoped model transport.

Role text, skills and reflection schema originate from the pinned Harness;
see CDR_HARNESS_NOTICE.md. This module owns no population or chat-session state.
"""
from __future__ import annotations

import json
import time
from dataclasses import dataclass
from importlib.resources import files
from typing import Any, Callable, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool, ValidationError

from . import cdr_harness_prompts as prompts
from .cdr_harness_reflection import ReflectOutput
from .cdr_skill_session import USE_SKILL, catalog_prompt, load_skill


class PhaseError(RuntimeError):
    """A phase did not return a usable structured answer."""


class AnalyzeOutput(BaseModel):
    downstream_header: str = Field(min_length=1)
    report: str = ""
    evidence_provenance: list[str] = Field(default_factory=list)


class QualityResult(BaseModel):
    model_config = ConfigDict(extra="allow")
    expressivity: str = "Unknown"
    immunogenicity: str = "Unknown"
    aggregation: str = "Unknown"
    solubility: str = "Unknown"
    specificity: str = "Unknown"
    liability: str = "Unknown"
    pass_check: StrictBool
    reasoning: str
    overall_risk_level: str


class QualityOutput(BaseModel):
    results: dict[str, QualityResult]


class ParentDecision(BaseModel):
    selected_parent_name: str
    selection_mode: Literal["exploit", "explore"]
    confidence: Literal["low", "medium", "high"]
    rationale: str


class ParentOutput(BaseModel):
    parent_selection: ParentDecision


class RouteSubmission(BaseModel):
    skill_id: str = Field(min_length=1)


@dataclass(frozen=True)
class Profile:
    system: str
    skills: tuple[str, ...]
    allowed: tuple[str, ...]
    turns: int


PROFILES = {
    "analyze": Profile(prompts.ANALYZE_SYSTEM_PROMPT,
        ("epitope-analysis", "structure-analysis"),
        ("protrek_sequence_search", "protrek_structure_search"), 4),
    "reflect": Profile(prompts.REFLECT_SYSTEM_PROMPT,
        ("evolutionary-analysis", "epitope-analysis", "structure-analysis"),
        ("analyze_current_cycle_structure", "analyze_evolution_tree", "analyze_epitope"), 6),
    "quality": Profile(prompts.QUALITY_CHECK_SYSTEM_PROMPT,
        ("developability-filter",), ("check_antibody_developability",), 3),
    "design": Profile(prompts.DESIGN_SYSTEM_PROMPT,
        ("cdr-point-mutation", "cdr-full-redesign"), (), 6),
    "parent_selection": Profile(prompts.PARENT_SELECTION_SYSTEM_PROMPT, (), (), 1),
}


def json_object(text: str) -> dict[str, Any]:
    start, end = text.find("{"), text.rfind("}")
    try:
        value = json.loads(text[start:end + 1] if start >= 0 and end > start else text)
    except json.JSONDecodeError as error:
        # The decoder's own message names a column of text the log never shows, so a
        # phase that answered in prose reads as a bare "Expecting value" on the run.
        raise PhaseError(f"the phase answer is not JSON ({error}): {text[:300]!r}") from error
    if not isinstance(value, dict):
        raise PhaseError("the phase must return a JSON object")
    return value


class CdrPhaseRunner:
    def __init__(self, chat: Callable, tools: Any, config: dict, *,
                 should_stop: Callable[[], bool], emit: Callable[[dict], None]) -> None:
        self.chat, self.tools, self.config = chat, tools, config
        self.should_stop, self.emit = should_stop, emit
        self.skills = json.loads(files(__package__).joinpath("cdr_skills.json").read_text(encoding="utf-8"))
        self.analysis = "none"
        self.context: dict[str, Any] = {}

    def run(self, role: str, prompt: str, schema: type[BaseModel] | None = None, *,
            route_ids: tuple[str, ...] = (), skill_ids: tuple[str, ...] | None = None) -> dict:
        if self.should_stop():
            raise PhaseError("the search was stopped")
        profile = PROFILES[role]
        menu = skill_ids if skill_ids is not None else route_ids or profile.skills
        documents = {name: self.skills[name] for name in profile.skills if name in menu}
        output_schema = schema.model_json_schema() if schema is not None else {"type": "object"}
        instructions = [profile.system.rstrip(),
            "# Output schema\nReturn one JSON object only. It must satisfy this JSON schema: "
            + json.dumps(output_schema, ensure_ascii=False, sort_keys=True)]
        if documents:
            instructions.append("# Skill handling\nSkills are advertised by name and description only. "
                "Call use_skill with an exact catalog id before applying that skill. "
                "Load only skills needed for this request; do not load the entire catalog.")
            prompt += "\n\n" + catalog_prompt(documents)
        instructions.append("Use only tools registered for this phase. Select structures by candidate_ids "
                            "from the verified catalog. Do not send structure paths or candidate databases.")
        if role == "design":
            instructions.append("ScienceDiscovery adapter: the exact JSON shape in the host request is authoritative. "
                "For a mutations request return its mutations array using the supplied 1-based positions. "
                "For routing return skill_id; for parent selection return parent_id. "
                "Generation backends are dispatched by the search engine after routing.")
        messages: list[dict] = [{"role": "system", "content": "\n\n".join(instructions)},
                                {"role": "user", "content": prompt}]
        allowed = profile.allowed + (("get_design_routes",) if route_ids else ())
        definitions = self.tools.definitions(profile.allowed)
        if route_ids:
            definitions.append({"type": "function", "function": {
                "name": "get_design_routes",
                "description": "Read the route IDs that the executor accepts for this submission.",
                "parameters": {"type": "object", "properties": {}, "additionalProperties": False},
            }})
        skill_tools = [USE_SKILL] if documents else []
        loaded: set[str] = set()
        skill_turns = 0
        missing_replies = 0
        # One phase may spend at most this many tokens across its turns. 65536
        # was enough for a quiet model, but with thinking enabled a single turn
        # can spend 20k on reasoning alone, so the reflect phase (six turns,
        # 24576 ceiling each) died with "token budget exhausted" after three
        # calls — the search then kept a stale reflection for the rest of the
        # run and stopped being steered. Three full turns per phase plus slack
        # keeps the guard while letting a thinking model finish.
        remaining = int(self.config.get("phase_token_budget", 196608))
        deadline = time.monotonic() + float(self.config.get("phase_timeout_seconds", 900))
        tree_calls = 0
        calls_used = 0
        ordinary_calls = 0
        resynthesised = False
        forced_final = False
        warned_unavailable: set[str] = set()
        turn = 0
        while turn <= profile.turns:
            if self.should_stop():
                raise PhaseError("the search was stopped")
            if remaining <= 0 or time.monotonic() >= deadline:
                raise PhaseError(f"{role} phase budget exhausted")
            # The tool budget is spent at `profile.turns` rounds; the round after
            # it is a synthesis round with no tools at all, so a model that keeps
            # reaching for one cannot burn it and leave the phase with nothing.
            final_round = turn >= profile.turns
            call_ceiling = min(24576, remaining)
            message = self.chat(messages, [] if final_round else definitions + skill_tools,
                max_tokens=call_ceiling, timeout=max(0.01, deadline - time.monotonic()))
            usage = message.get("_usage") or {}
            usage = usage if isinstance(usage, dict) else {}
            # What the phase actually spent is the generated part. A gateway
            # that reports a *cumulative* `total_tokens` (some proxies do) used
            # to be charged again on every turn, so a six-call analyze phase
            # exhausted the whole budget in one step and the run failed with
            # "analyze phase token budget exhausted" while the real spend was
            # a few thousand tokens. Completion is also the honest measure of
            # one turn: the prompt is bounded by the prompt itself.
            completion = usage.get("completion_tokens")
            total = usage.get("total_tokens")
            if isinstance(completion, (int, float)) and not isinstance(completion, bool) and 0 <= completion <= 2**53 - 1:
                spent = int(completion)
            elif isinstance(total, (int, float)) and not isinstance(total, bool) and 0 <= total <= 2**53 - 1:
                # Only a total is reported: charge it, but a report larger than
                # this call could emit is a cumulative figure some proxies send,
                # not one turn's spend. Charging it whole is what used to fail a
                # six-call phase on its first turn. It still drains the budget
                # (never looks free), so an overspending phase is stopped.
                spent = int(total) if total <= call_ceiling else int(call_ceiling) + 1
            else:
                spent = max(1, len(json.dumps(message, default=str)) // 4)
            content = message.get("content") or ""
            remaining -= spent
            if remaining < 0:
                raise PhaseError(f"{role} phase token budget exhausted")
            if message.get("_error"):
                raise PhaseError(str(message["_error"]))
            assistant = {k: v for k, v in message.items() if not k.startswith("_")}
            assistant["role"] = "assistant"
            calls = assistant.get("tool_calls") or []
            if not calls:
                try:
                    result = json_object(str(content))
                    if schema is not None:
                        result = schema.model_validate(result).model_dump(mode="json")
                except (PhaseError, ValidationError) as error:
                    # The harness agent loop synthesises a final answer rather than
                    # failing the task on one unusable turn. Allow one JSON repair.
                    if resynthesised:
                        raise PhaseError(f"{role}: {error}") from error
                    resynthesised = True
                    messages.append(assistant)
                    messages.append({"role": "user", "content":
                        "That answer was not usable. Reply with the JSON object the schema describes "
                        "and nothing else: no prose, no markdown fence, no tool call."})
                    continue
                selected = result.get("skill_id")
                if documents and (not loaded or (isinstance(selected, str) and selected in documents and selected not in loaded)):
                    missing_replies += 1
                    if missing_replies >= 3:
                        raise PhaseError(f"{role}: required skill was not loaded")
                    messages.extend([assistant, {"role": "user", "content":
                        "Before submitting final JSON, load the relevant skill with use_skill. "
                        "If submitting a skill_id from the catalog, load that skill."}])
                    continue
                self.emit({"type": "log", "level": "info", "message": f"{role} phase completed ({calls_used} tool calls)"})
                return result
            if not isinstance(calls, list):
                raise PhaseError(f"{role} exceeded its tool-turn limit")
            ids = [call.get("id") for call in calls if isinstance(call, dict)]
            if len(ids) != len(calls) or any(not isinstance(i, str) or not i for i in ids) or len(set(ids)) != len(ids):
                raise PhaseError("invalid tool call IDs")
            if any(not isinstance(call.get("function"), dict) for call in calls):
                raise PhaseError("invalid tool call function")
            ordinary = sum(call["function"].get("name") != "use_skill" for call in calls)
            if ordinary:
                if turn >= profile.turns:
                    # The synthesis round offered no tools at all and the model
                    # asked for one anyway. One explicit "answer now" beats both
                    # alternatives: killing the phase lost the analysis, and
                    # silently continuing would spend budget on a call nobody
                    # may execute.
                    if forced_final:
                        raise PhaseError(f"{role} exceeded its tool-turn limit")
                    forced_final = True
                    messages.append({"role": "user", "content":
                        "No more tool calls are available in this phase. Reply with the JSON object "
                        "the schema describes and nothing else."})
                    continue
                turn += 1
            else:
                skill_turns += 1
                if skill_turns > len(documents) + 3:
                    raise PhaseError(f"{role} exceeded its use_skill budget")
            if len(calls) > max(1, profile.turns * 4) or ordinary_calls + ordinary > profile.turns * 4:
                raise PhaseError(f"{role} exceeded its tool-call limit")
            ordinary_calls += ordinary
            messages.append(assistant)
            for call in calls:
                if self.should_stop() or time.monotonic() >= deadline:
                    raise PhaseError("phase stopped before executing tools")
                function = call.get("function") or {}
                name = function.get("name")
                # A tool outside the phase's registry is this engine's own wiring
                # fault, not something the model can answer differently.
                if name not in allowed and not (name == "use_skill" and documents):
                    raise PhaseError(f"tool is not allowed in {role}: {name}")
                try:
                    if name == "analyze_evolution_tree":
                        tree_calls += 1
                        if tree_calls > 1:
                            raise PhaseError("analyze_evolution_tree may be called once per reflection")
                    args = json.loads(function.get("arguments") or "{}")
                    if not isinstance(args, dict):
                        raise PhaseError("tool arguments must be an object")
                    if name == "use_skill":
                        result = load_skill(args, documents, loaded)
                    elif name == "get_design_routes":
                        if args:
                            raise ValueError("get_design_routes takes no arguments")
                        result = {"allowed_skill_ids": list(route_ids)}
                    else:
                        result = self.tools.execute(name, args, timeout=max(0.01, deadline - time.monotonic()))
                    receipt = result if name == "use_skill" else {"ok": True, "result": result}
                except Exception as error:
                    # Every harness tool answers a bad call with its error text and
                    # lets the agent try again; none of them ends the task. A phase
                    # that died on one rejected argument list threw away the whole
                    # search, which is what an empty candidate_ids list once did.
                    result = receipt = {"ok": False, "error": str(error)}
                calls_used += 1
                unavailable = isinstance(result, dict) and (result.get("available") is False or result.get("ok") is False)
                # Harness backends report failure text as `reason` (ours) or `result` (PLIP); show either.
                detail = str(result.get("error") or result.get("reason") or result.get("result") or "") if unavailable else ""
                reason = f" ({detail[:300]})" if detail else ""
                self.emit({"type": "log", "level": "info", "message": f"{role} tool {name}: " +
                    ("unavailable" + reason if unavailable else "completed")})
                messages.append({"role": "tool", "tool_call_id": call["id"],
                                 "content": json.dumps(receipt, ensure_ascii=False, default=str)})
                if unavailable and name not in warned_unavailable:
                    # A backend that is down for the whole run is not something a
                    # retry fixes; the analyze phase used to spend every tool round
                    # on ProTrek while it was unreachable and then die on the turn
                    # limit, taking the search with it.
                    warned_unavailable.add(name)
                    messages.append({"role": "user", "content":
                        f"{name} is unavailable for this run ({detail[:200]}). Do not call it again; "
                        "use the evidence you already have and answer with the JSON object."})
        raise PhaseError(f"{role} did not complete")

    def analyze(self, config: dict) -> str:
        chain, target = config["chain"], config["target_chain"]
        mutable = config["mutable"]
        prompt = prompts.ANALYZE_REPORT_PROMPT.format(
            target_name=config.get("target_name", "configured target"),
            target_sequence=json.dumps({target: config["target_sequence"]}),
            target_length=len(config["target_sequence"]), hotspots=config["target_hotspots"],
            binder_name="node0", binder_sequence={chain: config["sequence"]},
            binder_length=len(config["sequence"]),
            binder_fixed_residues={chain: [p for p in range(1, len(config["sequence"]) + 1) if p not in mutable]},
            binder_cdr_regions={chain: config["cdr_regions"]})
        prompt += '\nReturn the marked header as JSON field "downstream_header", with report and evidence_provenance.'
        result = self.run("analyze", prompt, AnalyzeOutput)
        self.analysis = result["downstream_header"]
        return self.analysis

    def reflect(self, cycle: int, skill: str, results: list[dict]) -> str:
        context = self.context
        best = context.get("best") or {}
        prompt = prompts.REFLECT_ANALYSIS_PROMPT.format(
            target_name=self.config.get("target_name", "configured target"),
            target_sequence=self.config["target_sequence"], target_length=len(self.config["target_sequence"]),
            hotspots=self.config["target_hotspots"], phase_analyze_summary=self.analysis,
            candidates_json_path="current-run history (available through analyze_evolution_tree)",
            objective_key="loss", minimize=True, binder_chain_ids=[self.config["chain"]],
            target_chain_ids=[self.config["target_chain"]], quality_check_summary=json.dumps(context.get("quality", {})),
            trajectory_summary=json.dumps(self.tools.history_summary()), cycle_num=cycle,
            parent_name=best.get("candidate_id", "none"), parent_backend="opendde",
            parent_sequence=best.get("sequence", ""), parent_iptm=best.get("metrics", {}).get("iptm"),
            parent_plddt=best.get("metrics", {}).get("plddt"), parent_ranking_score=best.get("objective"),
            parent_loglikelihood=best.get("metrics", {}).get("esm2"), parent_metric_context=json.dumps(best.get("metrics", {})),
            fold_results_table=json.dumps(results), structure_path_catalog=json.dumps(self.tools.catalog()),
            epitope_analysis="Call analyze_epitope for current-run candidate IDs; no contacts may be inferred.")
        result = self.run("reflect", prompt, ReflectOutput)
        return ReflectOutput.model_validate(result).to_design_directives()

    def quality(self, prompt: str) -> str:
        return json.dumps(self.run("quality", prompt, QualityOutput))

    def design(self, prompt: str) -> str:
        return json.dumps(self.run("design", prompt))

    def design_for_skill(self, prompt: str, skill_id: str) -> str:
        return json.dumps(self.run("design", prompt, skill_ids=(skill_id,)))

    def submit_route(self, prompt: str, legal: list[str]) -> str:
        return json.dumps(self.run("design", prompt, RouteSubmission, route_ids=tuple(legal)))

    def parent_selection(self, population: list[dict]) -> str:
        return str(self.run("parent_selection", "Select a current population parent. Higher score is better (score = -loss):\n" +
                           json.dumps(population), ParentOutput)["parent_selection"]["selected_parent_name"])

    def __call__(self, prompt: str) -> str:
        return self.design(prompt)
