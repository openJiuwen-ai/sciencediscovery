"""Progressive disclosure of the skills already bundled with the sidecar."""
from __future__ import annotations

from itertools import takewhile


USE_SKILL = {"type": "function", "function": {
    "name": "use_skill",
    "description": "Load skill instructions by the qualified ID in the available skill catalog.",
    "parameters": {"type": "object", "properties": {"skill_id": {"type": "string"}},
                   "required": ["skill_id"]},
}}


def catalog_prompt(documents: dict[str, str]) -> str:
    lines = ["Select a relevant skill from this catalog, then call `use_skill` with "
             "its exact qualified id before following its instructions. Skill bodies "
             "are loaded only through `use_skill`."]
    for name, document in sorted(documents.items()):
        # The six bundled frontmatters use either a plain line or an indented block.
        header = document.partition("\n---\n")[0]
        lines_after_key = header.partition("\ndescription:")[2].splitlines()
        value = lines_after_key[0].strip() if lines_after_key else ""
        description = value.strip("\"'")
        if value.startswith(("|", ">")):
            block = takewhile(lambda line: not line.strip() or line[0].isspace(), lines_after_key[1:])
            description = " ".join(line.strip() for line in block if line.strip())
        label = f"- **{name}** [`local/{name}`]"
        lines.append(f"{label}: {description}" if description else label)
    return "# Available skill catalog\n" + "\n\n".join(lines)


def load_skill(arguments: dict, documents: dict[str, str], loaded: set[str]) -> dict:
    skill_id = arguments.get("skill_id")
    name = skill_id.removeprefix("local/") if isinstance(skill_id, str) else ""
    if name not in documents:
        return {"ok": False, "error": f"unknown or Router-disallowed skill {skill_id!r}"}
    if name in loaded:
        return {"ok": False, "error": f"skill {skill_id!r} was already loaded"}
    loaded.add(name)
    return {"ok": True, "skill_id": name, "qualified_id": f"local/{name}", "skill_dir": None,
            "instructions": documents[name]}
