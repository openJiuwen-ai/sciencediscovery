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

import asyncio
import json
import re
import shutil
from collections.abc import Callable
from pathlib import Path

from sciencediscovery_adapter.skills import MARKER, SkillSync, sandbox_skill_paths
import pytest

pytestmark = pytest.mark.science_tags(category='ut', os='linux', arch=('amd64', 'arm64'))

URL = "ws://gw/ws"


class FakeJiuwenSwarm:
    """skills.list and skills.import_local over a real directory, as JiuwenSwarm does them."""

    def __init__(self, root: Path):
        self.root = root
        self.imports = []
        self.disabled = set()

    async def rpc(self, url, method, params=None, **kwargs):
        if method == "skills.list":
            return {"skills": [{"name": d.name, "path": str(d / "SKILL.md"), "description": f"{d.name} things", "installed": True,
                                "enabled": d.name not in self.disabled, "is_builtin_source": not (d / MARKER).exists(), "source": "builtin"}
                               for d in sorted(self.root.iterdir()) if d.is_dir()]
                              + [{"name": "not-installed", "path": "", "installed": False}]}
        if method == "skills.toggle":
            (self.disabled.discard if params["enabled"] else self.disabled.add)(params["name"])
            state_file = self.root / "skills_state.json"
            state = json.loads(state_file.read_text()) if state_file.exists() else {}
            state.setdefault("skill_configs", {})[params["name"]] = {"enabled": params["enabled"]}
            state_file.write_text(json.dumps(state))
            return {"success": True}
        assert method == "skills.import_local"
        source = Path(params["path"])
        name = re.search(r"^name:\s*(\S+)", (source / "SKILL.md").read_text(), re.MULTILINE).group(1)
        dest = self.root / name
        if dest.exists():
            if not (dest / MARKER).exists():
                return {"success": False, "detail": f"内置 Skill 不可覆盖: {name}"}
            shutil.rmtree(dest)
        shutil.copytree(source, dest)
        self.imports.append(name)
        return {"success": True, "skill": {"name": name}}


def package(tmp: Path, skill_id: str, body: str = "Do it.") -> Path:
    path = tmp / "staged" / skill_id
    path.mkdir(parents=True)
    (path / "SKILL.md").write_text(f"---\nname: {skill_id}\ndescription: {skill_id} things\n---\n\n{body}\n")
    (path / "scripts").mkdir()
    (path / "scripts" / "run.py").write_text("print(1)\n")
    for item in [path, *path.rglob("*")]:
        item.chmod(0o555 if item.is_dir() else 0o444)  # staged packages are read-only
    return path


def jiuwenswarm(tmp: Path, *own: str) -> FakeJiuwenSwarm:
    root = tmp / "jw-skills"
    root.mkdir()
    for name in own:
        (root / name).mkdir()
        (root / name / "SKILL.md").write_text(f"---\nname: {name}\ndescription: theirs\n---\n")
    return FakeJiuwenSwarm(root)


async def test_a_skill_is_imported_whole_with_its_marker(tmp_path):
    jw = jiuwenswarm(tmp_path)
    result = await SkillSync(jw.rpc, URL).sync([{"id": "evolve-design", "path": str(package(tmp_path, "evolve-design")), "hash": "h1"}])
    assert result == {"evolve-design": {"name": "evolve-design"}}
    installed = jw.root / "evolve-design"
    assert (installed / "scripts" / "run.py").read_text() == "print(1)\n"
    assert json.loads((installed / MARKER).read_text()) == {"id": "evolve-design", "hash": "h1"}


async def test_an_unchanged_skill_is_not_imported_again_even_by_a_new_adapter(tmp_path):
    jw = jiuwenswarm(tmp_path)
    skill = {"id": "evolve-design", "path": str(package(tmp_path, "evolve-design")), "hash": "h1"}
    await SkillSync(jw.rpc, URL).sync([skill])
    await SkillSync(jw.rpc, URL).sync([skill])
    assert jw.imports == ["evolve-design"]


async def test_a_new_revision_replaces_the_imported_one(tmp_path):
    jw = jiuwenswarm(tmp_path)
    sync = SkillSync(jw.rpc, URL)
    await sync.sync([{"id": "evolve-design", "path": str(package(tmp_path, "evolve-design")), "hash": "h1"}])
    newer = package(tmp_path / "v2", "evolve-design", body="Do it better.")
    await sync.sync([{"id": "evolve-design", "path": str(newer), "hash": "h2"}])
    assert jw.imports == ["evolve-design", "evolve-design"]
    assert "Do it better." in (jw.root / "evolve-design" / "SKILL.md").read_text()


async def test_a_name_jiuwenswarm_already_uses_is_kept_for_its_own_skill(tmp_path):
    jw = jiuwenswarm(tmp_path, "skill-creator")
    result = await SkillSync(jw.rpc, URL).sync([{"id": "skill-creator", "path": str(package(tmp_path, "skill-creator")), "hash": "h1"}])
    assert result == {"skill-creator": {"name": "sciencediscovery-skill-creator"}}
    assert (jw.root / "skill-creator" / "SKILL.md").read_text().count("theirs") == 1
    ours = (jw.root / "sciencediscovery-skill-creator" / "SKILL.md").read_text()
    assert ours.startswith("---\nname: sciencediscovery-skill-creator\n") and "Do it." in ours


async def test_a_refused_skill_is_reported_and_the_others_still_imported(tmp_path):
    jw = jiuwenswarm(tmp_path)
    broken = tmp_path / "broken"
    broken.mkdir()
    result = await SkillSync(jw.rpc, URL).sync([
        {"id": "broken", "path": str(broken), "hash": "h"},
        {"id": "evolve-design", "path": str(package(tmp_path, "evolve-design")), "hash": "h1"},
    ])
    assert "error" in result["broken"] and result["evolve-design"] == {"name": "evolve-design"}


async def test_the_list_says_which_skills_came_from_sciencediscovery_and_which_are_on(tmp_path):
    jw = jiuwenswarm(tmp_path, "xlsx", "skill-creator")
    sync = SkillSync(jw.rpc, URL)
    await sync.sync([{"id": "skill-creator", "path": str(package(tmp_path, "skill-creator")), "hash": "h1"}])
    await sync.set_enabled("xlsx", False)
    listed = await sync.listed()
    assert listed == [
        {"name": "sciencediscovery-skill-creator", "description": "sciencediscovery-skill-creator things", "enabled": True, "source": "sciencediscovery", "skillId": "skill-creator"},
        {"name": "skill-creator", "description": "skill-creator things", "enabled": False, "source": "builtin"},
        {"name": "xlsx", "description": "xlsx things", "enabled": False, "source": "builtin"},
    ]


async def test_sync_records_where_jiuwenswarm_keeps_each_imported_skill(tmp_path):
    jw = jiuwenswarm(tmp_path, "evolve-design")  # its own skill of that name: ours is renamed
    sync = SkillSync(jw.rpc, URL)
    await sync.sync([{"id": "evolve-design", "path": str(package(tmp_path, "evolve-design")), "hash": "h1"}])
    assert sync.directories == {str(jw.root / "sciencediscovery-evolve-design"): "evolve-design"}


def counting_rpc(jw: FakeJiuwenSwarm) -> tuple[Callable, dict[str, int]]:
    calls: dict[str, int] = {}

    async def rpc(url, method, params=None, **kwargs):
        calls[method] = calls.get(method, 0) + 1
        return await jw.rpc(url, method, params, **kwargs)

    return rpc, calls


async def test_a_sync_that_imports_nothing_lists_the_skills_only_once(tmp_path):
    jw = jiuwenswarm(tmp_path)
    skill = {"id": "evolve-design", "path": str(package(tmp_path, "evolve-design")), "hash": "h1"}
    await SkillSync(jw.rpc, URL).sync([skill])  # first adapter life: imports
    rpc, calls = counting_rpc(jw)
    sync = SkillSync(rpc, URL)  # fresh adapter, empty directories map
    assert await sync.sync([skill]) == {"evolve-design": {"name": "evolve-design"}}
    assert calls.get("skills.list") == 1
    # the single listing still populated the directories map for path rewriting
    assert sync.directories == {str(jw.root / "evolve-design"): "evolve-design"}


async def test_a_sync_that_imports_relists_to_refresh_the_directories_map(tmp_path):
    jw = jiuwenswarm(tmp_path)
    rpc, calls = counting_rpc(jw)
    sync = SkillSync(rpc, URL)
    await sync.sync([{"id": "evolve-design", "path": str(package(tmp_path, "evolve-design")), "hash": "h1"}])
    assert calls.get("skills.list") == 2  # unchanged: pre-import listing + post-import refresh
    assert sync.directories == {str(jw.root / "evolve-design"): "evolve-design"}


async def test_two_listed_calls_within_the_ttl_share_one_rpc(tmp_path):
    jw = jiuwenswarm(tmp_path)
    rpc, calls = counting_rpc(jw)
    sync = SkillSync(rpc, URL)
    await sync.listed()
    await sync.listed()
    assert calls.get("skills.list") == 1


async def test_a_no_import_sync_and_the_next_listed_share_one_rpc(tmp_path):
    # The steady state this cache is for: back-to-back runs stage the same
    # skills, so _sync's listing already answers the reconcile's listed().
    jw = jiuwenswarm(tmp_path)
    skill = {"id": "evolve-design", "path": str(package(tmp_path, "evolve-design")), "hash": "h1"}
    await SkillSync(jw.rpc, URL).sync([skill])  # first adapter life: imports
    rpc, calls = counting_rpc(jw)
    sync = SkillSync(rpc, URL)
    await sync.sync([skill])  # no import -> one listing
    await sync.listed()  # same answer within the TTL -> no second RPC
    assert calls.get("skills.list") == 1


async def test_an_import_invalidates_the_list_cache(tmp_path):
    jw = jiuwenswarm(tmp_path)
    rpc, calls = counting_rpc(jw)
    sync = SkillSync(rpc, URL)
    await sync.sync([{"id": "evolve-design", "path": str(package(tmp_path, "evolve-design")), "hash": "h1"}])
    assert calls.get("skills.list") == 2  # pre-import + post-import refresh
    await sync.listed()  # cache was invalidated by the import, then repopulated by the refresh
    assert calls.get("skills.list") == 2


async def test_a_toggle_invalidates_the_list_cache(tmp_path):
    jw = jiuwenswarm(tmp_path, "xlsx")
    rpc, calls = counting_rpc(jw)
    sync = SkillSync(rpc, URL)
    await sync.listed()
    await sync.set_enabled("xlsx", False)
    await sync.listed()
    assert calls.get("skills.list") == 2  # one per side of the write


async def test_a_zero_ttl_disables_the_list_cache(tmp_path):
    jw = jiuwenswarm(tmp_path)
    rpc, calls = counting_rpc(jw)
    sync = SkillSync(rpc, URL, list_cache_ttl_s=0)
    await sync.listed()
    await sync.listed()
    assert calls.get("skills.list") == 2  # today's behaviour: every read re-fetches


async def test_a_fetch_that_straddles_a_write_does_not_cache_the_pre_write_answer(tmp_path):
    # F2: listed()/set_enabled() take no lock, so a fetch can be in flight across a
    # write from another run. The stale answer must serve its one caller and then be
    # dropped, not go back into the cache to undo the write's invalidation.
    jw = jiuwenswarm(tmp_path, "xlsx")
    calls = {"skills.list": 0}
    started, release = asyncio.Event(), asyncio.Event()

    async def gated_rpc(url, method, params=None, **kwargs):
        if method != "skills.list":
            return await jw.rpc(url, method, params, **kwargs)
        calls["skills.list"] += 1
        answer = await jw.rpc(url, method, params, **kwargs)  # snapshot before the write
        if calls["skills.list"] == 1:
            started.set()
            await release.wait()  # hold it open across run B's toggle
        return answer

    sync = SkillSync(gated_rpc, URL)
    fetch = asyncio.create_task(sync.listed())  # run A: fetch in flight
    await started.wait()
    await sync.set_enabled("xlsx", False)  # run B: toggle + invalidate
    release.set()
    first = await fetch  # A's pre-toggle answer
    assert next(s for s in first if s["name"] == "xlsx")["enabled"] is True
    # ...but it was not cached, so the next read re-fetches and sees the write.
    calls["skills.list"] = 0
    again = await sync.listed()
    assert calls["skills.list"] == 1
    assert next(s for s in again if s["name"] == "xlsx")["enabled"] is False


async def test_a_skill_created_after_the_cached_listing_is_renamed_not_overwritten(tmp_path):
    # F1: naming a new package is decided from a listing that can be a TTL old, and a
    # JiuwenSwarm skill the user created in that window is invisible to it. Since the
    # import is force=True and JiuwenSwarm silently replaces a non-builtin skill of the
    # same name, the name must be re-decided on a listing taken now.
    jw = jiuwenswarm(tmp_path)  # no own skills yet
    rpc, calls = counting_rpc(jw)
    sync = SkillSync(rpc, URL)
    await sync.listed()  # fill the cache with an empty listing
    # The user now creates their own JiuwenSwarm skill, unseen by the cache.
    own = jw.root / "skill-creator"
    own.mkdir()
    (own / "SKILL.md").write_text("---\nname: skill-creator\ndescription: theirs\n---\n")
    result = await sync.sync([{"id": "skill-creator", "path": str(package(tmp_path, "skill-creator")), "hash": "h1"}])
    assert result == {"skill-creator": {"name": "sciencediscovery-skill-creator"}}
    assert (own / "SKILL.md").read_text().count("theirs") == 1  # the user's skill survives
    assert (jw.root / "sciencediscovery-skill-creator" / "SKILL.md").read_text().startswith("---\nname: sciencediscovery-skill-creator\n")


async def test_a_sync_that_imports_nothing_never_relists_even_from_a_stale_cache(tmp_path):
    # The steady state must not pay for F1's guard: no import, no new name, no re-fetch.
    jw = jiuwenswarm(tmp_path)
    skill = {"id": "evolve-design", "path": str(package(tmp_path, "evolve-design")), "hash": "h1"}
    await SkillSync(jw.rpc, URL).sync([skill])  # first adapter life: imports
    rpc, calls = counting_rpc(jw)
    sync = SkillSync(rpc, URL)
    await sync.listed()  # cache the listing
    calls["skills.list"] = 0
    await sync.sync([skill])  # unchanged -> no import -> no new name -> no re-list
    assert calls.get("skills.list") == 0


def test_a_command_reading_jiuwenswarms_copy_of_a_skill_reads_the_sandbox_package():
    # Observed: skill_tool pointed the model at JiuwenSwarm's skills directory and it ran
    # `cat <that>/references/custom-script.md`, which the sandbox does not have.
    jw = "/root/.jiuwenswarm-instances/sd/agent/workspace/skills/sciencediscovery-evolve-design"
    dirs = {jw: "evolve-design"}
    assert sandbox_skill_paths(f"cat {jw}/references/custom-script.md", dirs) \
        == 'cat "$SCIENCEDISCOVERY_SKILLS_DIR"/evolve-design/references/custom-script.md'
    assert sandbox_skill_paths(f'cat "{jw}/a b.md"', dirs) == 'cat "$SCIENCEDISCOVERY_SKILLS_DIR/evolve-design/a b.md"'
    assert sandbox_skill_paths(f"cat '{jw}/a.md'", dirs) == "cat ''\"$SCIENCEDISCOVERY_SKILLS_DIR\"'/evolve-design/a.md'"
    assert sandbox_skill_paths(f"ls {jw}", dirs) == 'ls "$SCIENCEDISCOVERY_SKILLS_DIR"/evolve-design'
    # A longer name that only starts the same is another skill; a command without the path is untouched.
    assert sandbox_skill_paths(f"ls {jw}-2", dirs) == f"ls {jw}-2"
    assert sandbox_skill_paths("ls /workspace", dirs) == "ls /workspace"


async def test_research_defaults_disable_duplicate_and_unrelated_native_skills(tmp_path):
    jw = jiuwenswarm(tmp_path, "skill-creator", "ppt-creation", "pptx-generator", "financial-document-parser", "xlsx")
    sync = SkillSync(jw.rpc, URL)
    listed = {skill["name"]: skill["enabled"] for skill in await sync.listed()}
    assert listed == {"skill-creator": False, "ppt-creation": True, "pptx-generator": False, "financial-document-parser": False, "xlsx": True}
    assert (jw.root / "skill-creator" / "SKILL.md").exists()
    await sync.set_enabled("pptx-generator", True)
    restarted = SkillSync(jw.rpc, URL)
    assert next(skill for skill in await restarted.listed() if skill["name"] == "pptx-generator")["enabled"] is True


async def test_research_defaults_preserve_explicit_sdk_choices_and_custom_packages(tmp_path):
    jw = jiuwenswarm(tmp_path, "skill-creator", "ppt-creation", "pptx-generator")
    sync = SkillSync(jw.rpc, URL)
    await sync.set_enabled("skill-creator", True)
    await sync.set_enabled("ppt-creation", False)
    # A managed package with a colliding name has a different identity.
    (jw.root / "pptx-generator" / MARKER).write_text(json.dumps({"id": "my-custom-slides", "hash": "h"}))
    listed = {skill["name"]: skill["enabled"] for skill in await sync.listed()}
    assert listed == {"skill-creator": True, "ppt-creation": False, "pptx-generator": True}


async def test_legacy_idea_tree_skills_default_off_but_can_be_explicitly_enabled(tmp_path):
    jw = jiuwenswarm(tmp_path)
    sync = SkillSync(jw.rpc, URL)
    await sync.sync([{"id": "assessment-screening", "path": str(package(tmp_path, "assessment-screening")), "hash": "h"}])
    assert (await sync.listed())[0]["enabled"] is False
    await sync.set_enabled("assessment-screening", True)
    assert (await SkillSync(jw.rpc, URL).listed())[0]["enabled"] is True


async def test_corrupt_sdk_choices_do_not_trigger_default_writes(tmp_path):
    jw = jiuwenswarm(tmp_path, "skill-creator")
    (jw.root / "skills_state.json").write_text("broken")
    rpc, calls = counting_rpc(jw)
    with pytest.raises(RuntimeError, match="Cannot read SDK skill choices"):
        await SkillSync(rpc, URL).listed()
    assert calls.get("skills.toggle", 0) == 0


async def test_a_listing_does_not_read_a_partially_written_state_during_an_import(tmp_path):
    jw = jiuwenswarm(tmp_path, "skill-creator")
    partial_written = asyncio.Event()
    finish_import = asyncio.Event()
    original_rpc = jw.rpc

    async def rpc(url, method, params=None, **kwargs):
        if method != "skills.import_local":
            return await original_rpc(url, method, params, **kwargs)
        state_file = jw.root / "skills_state.json"
        state_file.write_text('{"skill_configs": {')  # a non-atomic write caught mid-flight
        partial_written.set()
        await finish_import.wait()
        answer = await original_rpc(url, method, params, **kwargs)
        state_file.write_text(json.dumps({"skill_configs": {}}))
        return answer

    sync = SkillSync(rpc, URL)
    sync_task = asyncio.create_task(sync.sync([
        {"id": "evolve-design", "path": str(package(tmp_path, "evolve-design")), "hash": "h1"},
    ]))
    await partial_written.wait()
    listed_task = asyncio.create_task(sync.listed())
    try:
        # The fixed adapter makes listed() wait on the import's state-file lock. Without
        # that lock it reads the partial file and fails before the import can finish.
        for _ in range(100):
            if listed_task.done():
                break
            await asyncio.sleep(0)
    finally:
        finish_import.set()
    try:
        listed = await listed_task
    finally:
        result = await sync_task
    assert result == {"evolve-design": {"name": "evolve-design"}}
    assert {skill["name"]: skill["enabled"] for skill in listed}["skill-creator"] is False


async def test_a_transient_partial_state_file_is_retried_before_failing(tmp_path):
    jw = jiuwenswarm(tmp_path, "skill-creator")
    state_file = jw.root / "skills_state.json"
    state_file.write_text('{"skill_configs": {')

    async def finish_write():
        await asyncio.sleep(0)
        state_file.write_text(json.dumps({"skill_configs": {"skill-creator": {"enabled": True}}}))

    writer = asyncio.create_task(finish_write())
    rpc, calls = counting_rpc(jw)
    listed = await SkillSync(rpc, URL).listed()
    await writer
    assert next(skill for skill in listed if skill["name"] == "skill-creator")["enabled"] is True
    assert calls.get("skills.toggle", 0) == 0


async def test_presentation_fallback_remains_available_if_preferred_package_is_absent(tmp_path):
    jw = jiuwenswarm(tmp_path, "pptx-generator")
    assert (await SkillSync(jw.rpc, URL).listed())[0]["enabled"] is True


async def test_malformed_import_identity_does_not_match_research_default_policy(tmp_path):
    jw = jiuwenswarm(tmp_path, "pptx-generator", "ppt-creation")
    (jw.root / "pptx-generator" / MARKER).write_text(json.dumps({"id": ["assessment-screening"]}))
    assert next(skill for skill in await SkillSync(jw.rpc, URL).listed() if skill["name"] == "pptx-generator")["enabled"] is True
