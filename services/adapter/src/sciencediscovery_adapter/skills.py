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

"""Install ScienceDiscovery's skills as JiuwenSwarm skills.

With the JiuwenSwarm backend, skills are JiuwenSwarm's: its prompt lists the installed ones and the model
loads one with its `skill_tool`. A run's skills (the frozen packages the API staged for it) are imported
with `skills.import_local`, which copies a package into JiuwenSwarm's skills directory.

Each imported package carries a marker file with the skill's id and content hash. It tells an imported
ScienceDiscovery skill from one of JiuwenSwarm's own, and an unchanged skill is not imported again, also
after the adapter restarts. JiuwenSwarm's own skills are never overwritten: a ScienceDiscovery skill whose
name is taken is installed as `sciencediscovery-<id>`.

Limit: JiuwenSwarm has one skills directory for every session, so a skill imported for one session is
listed in the others too, at the revision imported last.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import shutil
import tempfile
import time
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

Rpc = Callable[..., Awaitable[dict[str, Any]]]

MARKER = ".sciencediscovery.json"
RENAMED_PREFIX = "sciencediscovery-"
_NAME_LINE = re.compile(r"^name:.*$", re.MULTILINE)
# [first-message-latency] S3b: how long a skills.list answer serves reads before
# re-fetching. JiuwenSwarm's skill set changes far less often than runs arrive
# (E1 measured three skills.list RPCs on the first-message path); the adapter
# performs every write itself and invalidates on each one, so a hit is only
# ever younger than the last write and the TTL bounds external edits (a direct
# JW-web change) before a read sees them. 0 disables the cache entirely.
DEFAULT_LIST_CACHE_TTL_S = 30.0
# A non-atomic rewrite of skills_state.json by another process can briefly leave
# invalid JSON. Import/toggle/state reads serialize through _defaults_lock; keep
# bounded retries for that external window before failing the listing.
_STATE_READ_ATTEMPTS = 5
_STATE_READ_RETRY_DELAY_S = 0.02

# ScienceDiscovery's default research profile. Explicit SDK toggles always win.
DEFAULT_DISABLED_BUILTINS = frozenset({
    "skill-creator", "skill-creator-normal", "swarmskill-creator", "skill-omni-creation",
    "skill-gen-4-enterprise-doc", "pptx-generator", "financial-document-parser",
    "advanced-daily-report", "harmonyos-dev-suite", "delayed-restart-app",
    "cross-channel-history-retrieval", "dynamic-memory-cli", "huawei-cloud-maas-setup",
})
LEGACY_IDEA_TREE_SKILLS = frozenset({
    "creative-material-design", "assessment-screening", "insight-aggregator",
})

logger = logging.getLogger(__name__)


def _marker(skill_dir: Path) -> dict[str, Any] | None:
    try:
        value = json.loads((skill_dir / MARKER).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def _name_for(skill_id: str, installed: dict[str, Path]) -> str:
    """The name to import a staged skill under: JiuwenSwarm's own skill of that name keeps it."""
    if skill_id in installed and _marker(installed[skill_id]) is None:
        return RENAMED_PREFIX + skill_id
    return skill_id


def _renamed(skill_md: str, name: str) -> str:
    """SKILL.md with its frontmatter `name` replaced (JiuwenSwarm installs a package under that name)."""
    if not skill_md.lstrip().startswith("---"):
        return skill_md
    start = skill_md.index("---") + 3
    end = skill_md.find("\n---", start)
    if end < 0:
        return skill_md
    head = _NAME_LINE.sub(f"name: {name}", skill_md[start:end], count=1)
    return skill_md[:start] + head + skill_md[end:]


class SkillSync:
    def __init__(self, rpc: Rpc, mgmt_url: str, list_cache_ttl_s: float = DEFAULT_LIST_CACHE_TTL_S) -> None:
        self._rpc = rpc
        self._url = mgmt_url
        self._lock = asyncio.Lock()
        self._defaults_lock = asyncio.Lock()
        # JiuwenSwarm's directory of each imported skill -> its ScienceDiscovery id, for sandbox_skill_paths.
        self.directories: dict[str, str] = {}
        self._list_cache_ttl_s = list_cache_ttl_s
        # (cached answer, expiry) — the answer is the raw skills list both
        # _installed() and listed() derive from; None means "fetch next read".
        self._list_cache: tuple[list[dict[str, Any]] | None, float] = (None, 0.0)
        # Bumped by every write, so a fetch that straddles one knows its answer
        # predates it and must not go back into the cache (see _raw_listed).
        self._writes = 0

    async def _raw_listed(self) -> list[dict[str, Any]]:
        """The skills.list RPC answer, shared by _installed() and listed(), cached for _list_cache_ttl_s.

        A cache hit never changes what JiuwenSwarm receives: every write path
        (import_local, toggle) runs through this adapter and invalidates on
        success, so the cached answer is always at least as fresh as the last
        write. TTL=0 disables the cache and every read re-fetches (today's
        behaviour, kept as the kill switch).

        An answer fetched while a write was in flight is older than that write, so
        it is served to the one caller who asked and then dropped: caching it would
        undo the invalidation the write just made and serve the pre-write state for
        a whole TTL. `listed()` and `set_enabled()` take no lock (a read must not
        queue behind a slow import), so this interleaving is reachable whenever two
        runs prepare at once.
        """
        cached = self._cached_list()
        if cached is not None:
            return cached
        writes = self._writes
        listed = (await self._rpc(self._url, "skills.list", {})).get("skills", [])
        if self._list_cache_ttl_s > 0 and self._writes == writes:
            self._list_cache = (listed, time.monotonic() + self._list_cache_ttl_s)
        return listed

    def _cached_list(self) -> list[dict[str, Any]] | None:
        """The cached answer if it still serves, else None. No await: the answer cannot go stale mid-call."""
        if self._list_cache_ttl_s <= 0:
            return None
        cached, expires = self._list_cache
        return cached if cached is not None and expires > time.monotonic() else None

    def _invalidate_list_cache(self) -> None:
        self._writes += 1
        self._list_cache = (None, 0.0)

    async def _installed(self) -> dict[str, Path]:
        """Every skill JiuwenSwarm has, by name, with its directory."""
        found: dict[str, Path] = {}
        for skill in await self._raw_listed():
            name, path = skill.get("name"), skill.get("path")
            if isinstance(name, str) and isinstance(path, str) and path:
                found[name] = Path(path).parent
        return found

    async def _apply_research_defaults(self, skills: list[dict[str, Any]]) -> bool:
        """Initialize only absent toggles through SDK RPC; preserve packages and explicit choices.

        SDK skills.list paths point at installed <skills>/<name>/SKILL.md. The
        canonical skills_state.json beside those directories distinguishes an
        implicit enabled default from a user's explicit enable, which the list
        response alone cannot do. Never write that SDK file ourselves.
        """
        changed = False
        installed_names = {skill.get("name") for skill in skills if skill.get("installed") is not False and isinstance(skill.get("name"), str)}
        async with self._defaults_lock:
            for skill in skills:
                name, path = skill.get("name"), skill.get("path")
                if not isinstance(name, str) or not isinstance(path, str) or not path or skill.get("installed") is False:
                    continue
                # Keep the secondary presentation implementation when the preferred package is absent.
                if name == "pptx-generator" and "ppt-creation" not in installed_names:
                    continue
                directory = Path(path).parent
                marker = _marker(directory)
                skill_id = marker.get("id") if marker else None
                retired = isinstance(skill_id, str) and skill_id in LEGACY_IDEA_TREE_SKILLS
                native = marker is None and skill.get("is_builtin_source") and name in DEFAULT_DISABLED_BUILTINS
                if not retired and not native:
                    continue
                state_file = directory.parent / "skills_state.json"
                for attempt in range(_STATE_READ_ATTEMPTS):
                    try:
                        state = json.loads(state_file.read_text(encoding="utf-8"))
                        break
                    except FileNotFoundError:
                        state = {}
                        break
                    except ValueError as error:
                        if attempt + 1 >= _STATE_READ_ATTEMPTS:
                            raise RuntimeError("Cannot read SDK skill choices; research defaults were not applied") from error
                        await asyncio.sleep(_STATE_READ_RETRY_DELAY_S)
                    except OSError as error:
                        raise RuntimeError("Cannot read SDK skill choices; research defaults were not applied") from error
                if not isinstance(state, dict) or not isinstance(state.get("skill_configs", {}), dict):
                    raise RuntimeError("Invalid SDK skill choices; research defaults were not applied")
                if name in state.get("skill_configs", {}):
                    continue
                await self._set_enabled(name, False)
                changed = True
        return changed

    async def listed(self) -> list[dict[str, Any]]:
        """The skills JiuwenSwarm has installed, each with where it came from: `sciencediscovery` (imported from
        ScienceDiscovery, with its id there), `builtin` (shipped with JiuwenSwarm) or JiuwenSwarm's own source name."""
        raw = await self._raw_listed()
        if await self._apply_research_defaults(raw):
            raw = await self._raw_listed()
        skills: list[dict[str, Any]] = []
        for skill in raw:
            name, path = skill.get("name"), skill.get("path")
            if not isinstance(name, str) or skill.get("installed") is False:
                continue
            marker = _marker(Path(path).parent) if isinstance(path, str) and path else None
            source = "sciencediscovery" if marker else "builtin" if skill.get("is_builtin_source") else str(skill.get("source") or "local")
            skills.append({
                "name": name,
                "description": str(skill.get("description") or "").strip(),
                "enabled": skill.get("enabled") is not False,
                "source": source,
                **({"skillId": marker.get("id")} if marker and isinstance(marker.get("id"), str) else {}),
            })
        return sorted(skills, key=lambda item: (item["source"] != "sciencediscovery", item["name"]))

    async def set_enabled(self, name: str, enabled: bool) -> None:
        """Switch a skill on or off for every session (JiuwenSwarm applies it to sessions started afterwards)."""
        async with self._defaults_lock:
            await self._set_enabled(name, enabled)

    async def _set_enabled(self, name: str, enabled: bool) -> None:
        answer = await self._rpc(self._url, "skills.toggle", {"name": name, "enabled": enabled})
        if not answer.get("success", False):
            raise RuntimeError(str(answer.get("detail") or answer)[:300])
        # Write-through: the cached list is stale from here.
        self._invalidate_list_cache()

    async def sync(self, skills: list[dict[str, str]]) -> dict[str, dict[str, str]]:
        """Import each `{id, path, hash}` that JiuwenSwarm lacks or has at another hash.

        Returns, by id, the name JiuwenSwarm lists it under, or the reason it could not be imported.
        """
        async with self._lock:
            result, installed, imported_any = await self._sync(skills)
            try:
                # [first-message-latency] S3a: one skills.list per sync in the steady state.
                # The directories map only carries SD-marked skills, and those can only appear
                # through this adapter's own imports — a run that imports nothing changes no
                # directory, so the listing _sync already took is the whole answer.
                directories = (await self._installed()).values() if imported_any else installed.values()
                for directory in directories:
                    marker = _marker(directory)
                    if marker and isinstance(marker.get("id"), str):
                        self.directories[str(directory)] = marker["id"]
            except Exception as error:  # only path rewriting depends on it
                logger.warning("could not list JiuwenSwarm's skill directories: %s", error)
            return result

    async def _sync(self, skills: list[dict[str, str]]) -> tuple[dict[str, dict[str, str]], dict[str, Path], bool]:
        # Whether the listing below can be a TTL old. Taken before it, since a fetch
        # is what would answer it; after, only this adapter's own writes can change it.
        cached = self._cached_list() is not None
        installed = await self._installed()
        result: dict[str, dict[str, str]] = {}
        imported_any = False
        fresh: dict[str, Path] | None = None  # a listing taken now, for naming a new package
        for skill in skills:
            skill_id, source, digest = skill["id"], Path(skill["path"]), skill["hash"]
            name = _name_for(skill_id, installed)
            current = _marker(installed[name]) if name in installed else None
            if current and current.get("id") == skill_id and current.get("hash") == digest:
                result[skill_id] = {"name": name}
                continue
            if cached and name not in installed:
                # Importing under the plain id, with `force` — the one step here that
                # destroys something the user made, since a JiuwenSwarm skill created
                # after a cached listing was taken is invisible to it and would be
                # replaced instead of renamed. The adapter cannot invalidate a write
                # it did not make, so name the package from a listing taken now. Once
                # per sync: a new skill is rare, and a sync that imports nothing never
                # gets here, so the steady state keeps the single listing.
                if fresh is None:
                    self._invalidate_list_cache()
                    fresh = await self._installed()
                name = _name_for(skill_id, fresh)
            try:
                await self._import(source, skill_id, name, digest)
                imported_any = True
                result[skill_id] = {"name": name}
            except Exception as error:  # a refused package must not stop the run
                logger.warning("could not import skill %s into JiuwenSwarm: %s", skill_id, error)
                result[skill_id] = {"error": str(error)[:300]}
        return result, installed, imported_any

    async def _import(self, source: Path, skill_id: str, name: str, digest: str) -> None:
        if not (source / "SKILL.md").is_file():
            raise ValueError(f"no SKILL.md in {source}")
        with tempfile.TemporaryDirectory(prefix="sd-skill-") as staging:
            package = Path(staging) / name
            # The staged package is read-only; the copy gets the marker (and a new name, if it has one).
            shutil.copytree(source, package)
            for path in [package, *package.rglob("*")]:
                path.chmod(path.stat().st_mode | 0o200)
            if name != skill_id:
                skill_md = package / "SKILL.md"
                skill_md.write_text(_renamed(skill_md.read_text(encoding="utf-8"), name), encoding="utf-8")
            (package / MARKER).write_text(json.dumps({"id": skill_id, "hash": digest}), encoding="utf-8")
            # JiuwenSwarm rewrites skills_state.json during import. Take the
            # state-file read lock here (inside sync's _lock, never the reverse)
            # so a concurrent listed() cannot observe a partial write.
            async with self._defaults_lock:
                answer = await self._rpc(self._url, "skills.import_local", {"path": str(package), "force": True}, timeout=120)
        if not answer.get("success", False):
            raise RuntimeError(str(answer.get("detail") or answer)[:300])
        # Write-through: the cached list predates this import.
        self._invalidate_list_cache()


SKILLS_VARIABLE = "SCIENCEDISCOVERY_SKILLS_DIR"


def sandbox_skill_paths(command: str, directories: dict[str, str]) -> str:
    """A shell command with JiuwenSwarm's copy of a skill replaced by the package the sandbox mounts.

    JiuwenSwarm's `skill_tool` points the model at the skill in its own skills directory, which the Runner
    sandbox does not have; the same frozen package is there as `$SCIENCEDISCOVERY_SKILLS_DIR/<id>`. The
    variable is written so that it expands where the path stood: bare, in double quotes, or in single quotes.
    """
    found = sorted((d for d in directories if d and d in command), key=len, reverse=True)
    if not found:
        return command
    out: list[str] = []
    single = double = False
    index = 0
    while index < len(command):
        char = command[index]
        match = next((d for d in found if command.startswith(d, index)
                      and (index + len(d) == len(command) or not (command[index + len(d)].isalnum() or command[index + len(d)] in "-_."))), None)
        if match:
            target = f"/{directories[match]}"
            variable = f"${SKILLS_VARIABLE}"
            out.append(f"'\"{variable}\"'{target}" if single else f"{variable}{target}" if double else f"\"{variable}\"{target}")
            index += len(match)
            continue
        if char == "\\" and not single:
            out.append(command[index:index + 2])
            index += 2
            continue
        if char == "'" and not double:
            single = not single
        elif char == '"' and not single:
            double = not double
        out.append(char)
        index += 1
    return "".join(out)
