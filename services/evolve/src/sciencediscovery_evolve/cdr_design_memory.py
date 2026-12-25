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

"""Cross-run CDR design memory, matching the harness DesignMemory hooks.

A finished cycle can record a reflection. The next cycle, and the next run
against the same target in the same research scope, retrieve those notes into
the design prompt. Memory is advisory: a missing or unreadable store never
fails the search.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

EXCERPT_LIMIT = 4
EXCERPT_CHARS = 600
STORE_CHARS = 2000
TAIL_BYTES = 65_536
SAFE_SCOPE = re.compile(r"[^A-Za-z0-9._-]+")


def default_memory_root() -> Path:
    return Path(
        os.environ.get("SCIENCE_AGENT_EVOLVE_MEMORY_DIR")
        or Path(os.environ.get("SCIENCE_AGENT_DATA_DIR") or "data") / "evolve-design-memory"
    )


def target_key(target: str) -> str:
    return hashlib.sha256(target.encode("utf-8")).hexdigest()


def scope_key(scope: str) -> str:
    cleaned = SAFE_SCOPE.sub("_", scope.strip())
    return cleaned[:180]


def record_id(scope: str, target: str, cycle: int, text: str, search_id: str = "") -> str:
    payload = f"{scope}\n{target}\n{cycle}\n{search_id}\n{text}".encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def bounded_design_memories(memories: list[str]) -> list[str]:
    result: list[str] = []
    seen: set[str] = set()
    remaining = STORE_CHARS
    marker = " ... [excerpt truncated]"
    for memory in memories:
        text = memory.strip()
        key = " ".join(text.split())
        if not key or key in seen:
            continue
        seen.add(key)
        budget = min(EXCERPT_CHARS, remaining - bool(result))
        if budget <= len(marker) or len(result) == EXCERPT_LIMIT:
            break
        if len(text) > budget:
            text = text[: budget - len(marker)].rstrip() + marker
        remaining -= len(text) + bool(result)
        result.append(text)
    return result


@contextmanager
def _exclusive_lock(path: Path) -> Iterator[None]:
    path.parent.mkdir(parents=True, exist_ok=True)
    handle = path.open("a+b")
    try:
        if handle.seek(0, os.SEEK_END) == 0:
            handle.write(b"\0")
            handle.flush()
        handle.seek(0)
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        yield
    finally:
        try:
            handle.seek(0)
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        except (OSError, ImportError, AttributeError):
            pass
        handle.close()


def _valid_utf8_prefix(data: bytes) -> bytes:
    while data:
        try:
            data.decode("utf-8")
            return data
        except UnicodeDecodeError as error:
            data = data[: error.start]
    return b""


def _repair_jsonl(path: Path) -> None:
    if not path.is_file():
        return
    data = path.read_bytes()
    repaired = _valid_utf8_prefix(data)
    if repaired and not repaired.endswith(b"\n"):
        newline = repaired.rfind(b"\n")
        repaired = repaired[: newline + 1] if newline >= 0 else b""
    if repaired != data:
        path.write_bytes(repaired)
        ids_file = _ids_path(path)
        if ids_file.exists():
            ids_file.unlink()


def _ids_path(path: Path) -> Path:
    return path.with_suffix(".ids")


def _lock_path(path: Path) -> Path:
    return path.with_suffix(".lock")


def _read_ids(path: Path) -> set[str]:
    ids_file = _ids_path(path)
    if ids_file.is_file():
        try:
            return {line.strip() for line in ids_file.read_text(encoding="utf-8").splitlines() if line.strip()}
        except (OSError, UnicodeDecodeError):
            pass
    found: set[str] = set()
    if path.is_file():
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except (OSError, UnicodeDecodeError):
            lines = []
        for line in lines:
            if not line.strip():
                continue
            try:
                record = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(record, dict) and record.get("id"):
                found.add(str(record["id"]))
        try:
            ids_file.write_text("".join(f"{item}\n" for item in sorted(found)), encoding="utf-8")
        except OSError:
            pass
    return found


def _append_id(path: Path, identity: str) -> None:
    with _ids_path(path).open("a", encoding="utf-8") as handle:
        handle.write(identity + "\n")
        handle.flush()
        os.fsync(handle.fileno())


def _complete_tail_lines(path: Path) -> list[str]:
    with path.open("rb") as handle:
        handle.seek(0, os.SEEK_END)
        size = handle.tell()
        if size == 0:
            return []
        handle.seek(max(0, size - TAIL_BYTES))
        data = handle.read()
        handle.seek(size - 1)
        ended_with_newline = handle.read(1) == b"\n"
    text = data.decode("utf-8", errors="replace")
    if size > TAIL_BYTES:
        newline = text.find("\n")
        if newline >= 0:
            text = text[newline + 1 :]
        else:
            return []
    lines = text.splitlines()
    if text and not ended_with_newline and lines:
        lines = lines[:-1]
    return lines


class NullDesignMemory:
    def retrieve(self, target: str, query: str = "") -> list[str]:
        return []

    def record(self, target: str, cycle: int, text: str, extra: dict[str, Any] | None = None) -> bool:
        return False


def open_design_memory(
    memory: DesignMemory | NullDesignMemory | None = None,
    scope: str = "",
) -> DesignMemory | NullDesignMemory:
    if memory is not None:
        return memory
    if os.environ.get("SCIENCE_AGENT_EVOLVE_MEMORY", "1").strip() == "0":
        return NullDesignMemory()
    if not (os.environ.get("SCIENCE_AGENT_DATA_DIR") or os.environ.get("SCIENCE_AGENT_EVOLVE_MEMORY_DIR")):
        return NullDesignMemory()
    if not scope_key(scope):
        return NullDesignMemory()
    return DesignMemory(scope=scope)


def cleanup_memory_scope(scope: str, root: Path | None = None) -> None:
    key = scope_key(scope)
    if not key:
        return
    path = (Path(root) if root is not None else default_memory_root()) / key
    if not path.exists():
        return
    for child in path.glob("*"):
        if child.is_file():
            child.unlink(missing_ok=True)
    path.rmdir()


class DesignMemory:
    def __init__(self, root: Path | None = None, scope: str = "local") -> None:
        self.root = Path(root) if root is not None else default_memory_root()
        self.scope = scope_key(scope) or "local"

    def _dir(self) -> Path:
        return self.root / self.scope

    def _path(self, target: str) -> Path:
        return self._dir() / f"{target_key(target)}.jsonl"

    def retrieve(self, target: str, query: str = "") -> list[str]:
        path = self._path(target)
        if not path.is_file():
            return []
        notes: list[str] = []
        try:
            lines = _complete_tail_lines(path)
        except (OSError, UnicodeDecodeError):
            return []
        for line in lines:
            if not line.strip():
                continue
            try:
                record = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(record, dict):
                continue
            text = str(record.get("text") or "").strip()
            if text:
                notes.append(text)
        if query:
            ranked = [note for note in notes if any(term in note.lower() for term in query.lower().split() if len(term) > 3)]
            notes = ranked or notes
        return bounded_design_memories(list(reversed(notes)))

    def record(self, target: str, cycle: int, text: str, extra: dict[str, Any] | None = None) -> bool:
        note = text.strip()
        if not note or note == "none":
            return False
        extra = extra or {}
        identity = record_id(self.scope, target, cycle, note, str(extra.get("search_id") or ""))
        try:
            self._dir().mkdir(parents=True, exist_ok=True)
            path = self._path(target)
            with _exclusive_lock(_lock_path(path)):
                _repair_jsonl(path)
                if identity in _read_ids(path):
                    return True
                payload = {**extra, "id": identity, "cycle": cycle, "text": note}
                with path.open("a", encoding="utf-8") as handle:
                    handle.write(json.dumps(payload, ensure_ascii=False) + "\n")
                    handle.flush()
                    os.fsync(handle.fileno())
                _append_id(path, identity)
            return True
        except (OSError, UnicodeDecodeError):
            return False
