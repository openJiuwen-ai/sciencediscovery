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

"""The profiles the ink worker can read with: one per domain.

A profile says what the model is told, which kinds of item it may list and
which notation it writes. The reading library ships one for mathematics; a
domain of another kind is one more entry in ``PROFILES`` whose ``build``
returns that domain's profile object, and one test.

The library is imported by the caller and handed in, so this module can list
the profiles, with their labels, where the library is not installed.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from types import ModuleType
from typing import Any

DEFAULT = "mathematics"


@dataclass(frozen=True)
class InkProfile:
    id: str
    label: str
    description: str
    # Given the imported library, the profile object its read() and items() take.
    build: Callable[[ModuleType], Any]


PROFILES: dict[str, InkProfile] = {
    profile.id: profile
    for profile in (
        InkProfile(
            id="mathematics",
            label="Mathematics",
            description="Formulas, equations and diagrams, read as LaTeX; items are claims, definitions, assumptions and questions.",
            build=lambda ink: ink.MATHEMATICS,
        ),
    )
}


def summaries() -> list[dict[str, str]]:
    """What GET /api/ink lists: id, label and description of every profile."""
    return [{"id": p.id, "label": p.label, "description": p.description} for p in PROFILES.values()]


def resolve(ink: ModuleType, profile_id: str) -> Any:
    """The library's profile object for an id; KeyError names an unknown one."""
    entry = PROFILES.get(profile_id)
    if entry is None:
        raise KeyError(f"There is no reading profile named {profile_id!r}; the profiles are {', '.join(PROFILES)}.")
    return entry.build(ink)
