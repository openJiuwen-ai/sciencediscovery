"""Exercise both tool-session loops with a local pagination job and mock models.

Run with the evolve and OpenDDE Harness Python dependencies installed:
    PYTHONPATH=/path/to/OpenDDE-Harness python scripts/compare_preview_dispatch.py

The reference Harness revision is fdab4f0ade76db41a300f1bab4c931540dc7a557.
"""
import argparse
import asyncio
import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal
from unittest.mock import patch

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "services/evolve/src"))

from pydantic import BaseModel
from sciencediscovery_evolve.cdr_phases import CdrPhaseRunner, Profile, PROFILES
from opendde_harness.plugin.protein_design.agents.profiles import AgentProfile, AgentRole
from opendde_harness.plugin.protein_design.agents.session import OpenDDEHarnessStructuredSession
from opendde_harness.plugin.protein_design.tools.agent import ProteinDesignToolRegistry, ToolDefinition
from opendde_harness.providers.base import LLMResponse, ToolCallRequest
from opendde_harness.providers.messages import text_of


class Decision(BaseModel):
    layout: Literal["single", "paged"]


TOOL = "preview_layout"
DESCRIPTION = "Preview how many pages the current text needs."
PARAMETERS = {"type": "object", "properties": {}, "additionalProperties": False}
PAGE_SIZE = 32


class PrintJob:
    def __init__(self, text):
        self.text = text
        self.events = []

    def preview(self):
        pages = (len(self.text) + PAGE_SIZE - 1) // PAGE_SIZE
        self.events.append("preview")
        return {"page_count": pages, "sample_id": "draft"}

    def decide(self, receipt):
        if receipt["sample_id"] != "draft":
            raise ValueError("unexpected preview receipt")
        self.events.append("read_receipt")
        return Decision(layout="single" if receipt["page_count"] == 1 else "paged")

    def print_files(self, decision, directory):
        self.events.append("dispatch")
        width = len(self.text) if decision.layout == "single" else PAGE_SIZE
        for start in range(0, len(self.text), width):
            name = f"page-{start // width + 1:04}.txt"
            (directory / name).write_text(self.text[start:start + width], encoding="utf-8")


class LocalTools:
    def __init__(self, job):
        self.job = job

    def definitions(self, allowed):
        assert tuple(allowed) == (TOOL,)
        return [{"type": "function", "function": {
            "name": TOOL, "description": DESCRIPTION, "parameters": PARAMETERS}}]

    def execute(self, name, arguments, **kwargs):
        assert name == TOOL and arguments == {}
        return self.job.preview()


def run_sd(job):
    def chat(messages, tools, **kwargs):
        last = messages[-1]
        if last["role"] == "tool":
            assert last["tool_call_id"] == "preview-1"
            received = json.loads(last["content"])
            assert received["ok"]
            return {"content": job.decide(received["result"]).model_dump_json()}
        assert last["role"] == "user" and tools[0]["function"]["name"] == TOOL
        return {"tool_calls": [{"type": "function", "id": "preview-1",
                 "function": {"name": TOOL, "arguments": "{}"}}]}

    runner = CdrPhaseRunner(chat, LocalTools(job), {}, should_stop=lambda: False, emit=lambda _: None)
    with patch.dict(PROFILES, {"pagination": Profile(DESCRIPTION, (), (TOOL,), 2)}):
        return Decision.model_validate(runner.run("pagination", "Choose a layout.", Decision))


async def run_harness(job):
    async def preview(context, arguments):
        assert arguments == {}
        return job.preview()

    class Provider:
        async def chat_with_retry(self, messages, tools, **kwargs):
            last = messages[-1]
            if last["role"] == "toolResult":
                assert last["toolCallId"] == "preview-1"
                received = json.loads(text_of(last))
                assert received["ok"]
                return LLMResponse(content=job.decide(received["result"]).model_dump_json())
            assert last["role"] == "user" and tools[0]["function"]["name"] == TOOL
            return LLMResponse(content=None, tool_calls=[
                ToolCallRequest(id="preview-1", name=TOOL, arguments={})], finish_reason="tool_calls")

    registry = ProteinDesignToolRegistry([ToolDefinition(TOOL, DESCRIPTION, PARAMETERS, preview)])
    session = OpenDDEHarnessStructuredSession(Provider(), "local", tool_registry=registry)
    profile = AgentProfile(AgentRole.DESIGN, DESCRIPTION, Decision, (), (TOOL,), 2)
    return await session.run(profile, "Choose a layout.")


async def compare(text):
    if not text:
        raise ValueError("supply at least one character")
    results = {}
    for system in ("SD", "Harness"):
        job = PrintJob(text)
        with TemporaryDirectory() as tmp:
            directory = Path(tmp)
            decision = run_sd(job) if system == "SD" else await run_harness(job)
            assert not list(directory.iterdir()), "preview wrote a final output"
            job.print_files(decision, directory)
            files = sorted(directory.iterdir())
            expected_count = (len(text) + PAGE_SIZE - 1) // PAGE_SIZE
            assert decision.layout == ("single" if expected_count == 1 else "paged")
            assert len(files) == expected_count
            assert "".join(path.read_text(encoding="utf-8") for path in files) == text
            assert job.events == ["preview", "read_receipt", "dispatch"]
            results[system] = {"events": job.events, "decision": decision.layout,
                               "files": [path.name for path in files]}
    assert results["SD"] == results["Harness"]
    return results


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--text", action="append", help="repeat to compare multiple inputs")
    args = parser.parse_args()
    for sample in args.text or ["a", "x" * PAGE_SIZE, "y" * (PAGE_SIZE + 1), "z" * 70]:
        print(json.dumps({"characters": len(sample), **asyncio.run(compare(sample))}))
