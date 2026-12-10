# Memory reads: a missing file is `file_not_found`

Related issue: `#2135`. Implementation: `services/adapter/src/sciencediscovery_adapter/memory_file_not_found_patch.py`, armed by `sitecustomize.py` after the deep adapter loads.

On the pinned `openjiuwen` (0.1.17 @ `ad0c9df`), `read_memory` and `memory_get` disagree when the path passes `validate_memory_path` but names no file: `read_memory` leaks `'NoneType' object has no attribute 'content'` and `memory_get` reports success with empty text. Both consumers are upstream functions, so there is nothing in this repository to change without either patching the pinned wheel or adding a recorded adapter shim. The owner decision of 2026-12-10 chose the adapter shim (option ②): no wheel edit, no dependency-pin change, no waiting for an upstream release.

## Rule (agreed 2026-12-10)

- A path that resolves inside the memory workspace but names no regular file answers one structured error from both tools: `success=false, error="file_not_found"` (the result also carries the resolved `path`).
- An existing file, including an empty one, keeps its original result: `read_memory` returns `success=true` with its content, `memory_get` returns `disabled=false` with its text.
- Any other failure keeps the upstream answer: an invalid path (`..`, absolute path, unresolvable workspace node), a missing workspace or manager, permissions, sandbox and transport errors are not reclassified as `file_not_found`.
- The memory tools are not copied into the adapter. The shim wraps the upstream operations and lets the upstream code decide everything except "valid path, no file".

## Implementation

`memory_file_not_found_patch` wraps two module attributes in `openjiuwen.core.memory.lite.memory_tool_ops`:

- `read_memory_with_context` returns `{"success": false, "path": <resolved>, "content": "", "error": "file_not_found"}`;
- `memory_get_with_context` returns the same error with `{"success": false, "path": <resolved>, "text": "", "disabled": true, "error": "file_not_found"}`.

The harness tools (`openjiuwen.harness.tools.memory`) bind the module, not the functions, and read `success` for `ReadMemoryTool` and `disabled` for `MemoryGetTool` on every call, so both wrappers reach the tool output as `success=false, error="file_not_found"`. `memory_get` also carries `success=false` so either mapping produces the same answer.

The wrapper runs the original function first. It rewrites only the exact upstream defect symptom (`read_memory`'s `'NoneType' object has no attribute 'content'`, or `memory_get`'s empty-text success), and then treats the path as absent only when `os.stat` raises `FileNotFoundError` or reports a non-regular file. A permission/stat failure, an invalid path, a missing workspace/manager/`sys_operation`, a sandbox view that can read the file, and every other error keep the original answer.

For callers that resolve the module attribute at call time (the harness tools this patch targets), the seam is visible even when the module was imported earlier. `openjiuwen.agent_teams.memory.member_memory_toolkit` instead binds `read_memory_with_context`/`memory_get_with_context` with a `from ... import` at import time; if it was imported before the shim armed, its member-memory tools keep the originals and are not covered.

`sitecustomize.py` does **not** import the memory package. Importing `openjiuwen.core.memory.lite` pulls in the memory, embedding and parser stack (measured several seconds), which would move cold-start work onto the JiuwenSwarm listen path that patch `0010` removed. Instead the shim arms a meta-path finder; the first application import of the memory module wraps its loader and applies the patch before `ensure_manager`/tool calls can run. This is the same import-hook mechanism as `shell_structure_patch.py`.

The wrapper is idempotent (a marker on each function plus the module latch), and a changed upstream shape logs `memory.file_not_found.patch_seam_missing` instead of guessing.

## Measured on the pinned version (openjiuwen 0.1.17 @ ad0c9df)

`Workspace` + local `SysOperation` + real `ReadMemoryTool` / `MemoryGetTool`:

| Case | Before | After |
|---|---|---|
| `read_memory` `missing.md` | `success=false`, error `'NoneType' object has no attribute 'content'` | `success=false`, error `file_not_found`, resolved path |
| `memory_get` `missing.md` | `success=true`, `text=""`, `disabled=false` | `success=false`, error `file_not_found`, `disabled=true` |
| `read_memory` `MEMORY.md` absent | NoneType leak | `success=false`, error `file_not_found` |
| `memory_get` date file absent | `success=true`, empty text | `success=false`, error `file_not_found` |
| `read_memory` existing `note.md` | `success=true`, content, line counts | unchanged |
| `memory_get` existing `USER.md` | `disabled=false`, text | unchanged |
| existing empty file | `success=true`, empty content/text | unchanged (`file_not_found` is not used) |
| invalid path (`../x.md`) | upstream `Invalid path: directory traversal not allowed` | unchanged |
| permission/stat failure on an existing path | upstream NoneType / empty success | unchanged (not `file_not_found`) |
| `memory_get` with the manager unavailable | `Memory manager not available` | unchanged |
| `read_memory` with `sys_operation` unavailable | `Read failed, no available sys_operation.` | unchanged |

## Coverage

The shim only exists in a JiuwenSwarm process started with `SCIENCE_AGENT_JIUWENSWARM_BOOTSTRAP=1` and the adapter package directory on `PYTHONPATH`. The venv/dev rail does that: `scripts/jiuwenswarm.sh`, non-frozen `scripts/jiuwenswarm.mjs`, `scripts/start-stack.sh` and the embedded launcher `services/launcher/src/jiuwenswarm.ts`.

The `tui` name from the issue is only the gateway's `/tui` WebSocket route (`JIUWENSWARM_GATEWAY_URL=ws://127.0.0.1:<gateway>/tui`); both the venv/dev rail and the frozen packaged rail serve it. The issue reports darwin + tui without naming a rail, so the reporter's own environment is **not established as covered**.

Not covered: packaged installs spawn the frozen `sd-jw` onedir (`scripts/jiuwenswarm.mjs` packaged mode; the macOS payload in `application/scripts/build-mac.sh`). `application/scripts/freeze/sd_runtime_hook.py` installs only the MCP call-timeout hook, not this adapter `sitecustomize`, so those processes keep the upstream answers. Other consumers of `openjiuwen` outside the covered processes, including the member-memory toolkit when imported early, are also unchanged. The upstream fix in `memory_tool_ops.py` (return `file_not_found` when the read result has no data) is still required for all of those paths; this shim is the in-repository compatibility fix for the venv/dev rail until the pin moves.
