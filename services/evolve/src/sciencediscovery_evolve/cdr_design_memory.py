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


def _lock_path(path: Path) -> Path:
    return path.with_suffix(".lock")


def _repair_tail(path: Path) -> None:
    try:
        handle = path.open("rb+")
    except FileNotFoundError:
        return
    with handle:
        handle.seek(0, os.SEEK_END)
        size = handle.tell()
        if size == 0:
            return
        handle.seek(-1, os.SEEK_END)
        if handle.read(1) == b"\n":
            return
        position = size
        buffered = b""
        while position > 0:
            step = min(TAIL_BYTES, position)
            position -= step
            handle.seek(position)
            buffered = handle.read(step) + buffered
            newline = buffered.rfind(b"\n")
            if newline >= 0:
                handle.truncate(position + newline + 1)
                return
        handle.truncate(0)


def _parse_jsonl_record(raw: bytes) -> dict[str, Any] | None:
    if not raw.strip():
        return None
    try:
        line = raw.decode("utf-8")
    except UnicodeDecodeError:
        return None
    try:
        record = json.loads(line)
    except json.JSONDecodeError:
        return None
    return record if isinstance(record, dict) else None


def _read_jsonl_bytes(path: Path) -> bytes:
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return b""


def _scan_jsonl_ids(data: bytes) -> set[str]:
    found: set[str] = set()
    if data and not data.endswith(b"\n"):
        newline = data.rfind(b"\n")
        data = data[: newline + 1] if newline >= 0 else b""
    for raw in data.splitlines():
        record = _parse_jsonl_record(raw)
        if record and record.get("id"):
            found.add(str(record["id"]))
    return found


def _complete_tail_records(path: Path) -> list[dict[str, Any]]:
    with path.open("rb") as handle:
        handle.seek(0, os.SEEK_END)
        size = handle.tell()
        if size == 0:
            return []
        handle.seek(max(0, size - TAIL_BYTES))
        data = handle.read()
        handle.seek(size - 1)
        ended_with_newline = handle.read(1) == b"\n"
    if size > TAIL_BYTES:
        newline = data.find(b"\n")
        if newline >= 0:
            data = data[newline + 1 :]
        else:
            return []
    if data and not ended_with_newline:
        newline = data.rfind(b"\n")
        data = data[: newline + 1] if newline >= 0 else b""
    records: list[dict[str, Any]] = []
    for raw in data.splitlines():
        record = _parse_jsonl_record(raw)
        if record is not None:
            records.append(record)
    return records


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

    def _ids_for(self, path: Path) -> set[str]:
        return _scan_jsonl_ids(_read_jsonl_bytes(path))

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
            records = _complete_tail_records(path)
        except (OSError, UnicodeDecodeError):
            return []
        for record in records:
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
                _repair_tail(path)
                identities = self._ids_for(path)
                if identity in identities:
                    return True
                payload = {**extra, "id": identity, "cycle": cycle, "text": note}
                with path.open("a", encoding="utf-8") as handle:
                    handle.write(json.dumps(payload, ensure_ascii=False) + "\n")
                    handle.flush()
                    os.fsync(handle.fileno())
            return True
        except (OSError, UnicodeDecodeError):
            return False
