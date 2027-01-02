# A missing memory file: one error shape from both tools

Related issue: `#2135`. Implementation: `services/adapter/src/sciencediscovery_adapter/memory_tools_patch.py`, installed at interpreter start by `sitecustomize.py`.

On the pinned engine (`openjiuwen` @ `ad0c9dfb`) the two memory tools disagree about a file that does not exist:

- `read_memory` reads `read_result.data.content` in `read_memory_with_context`; with no file, `data` is `None`, so the Python message `'NoneType' object has no attribute 'content'` is returned as the error;
- `memory_get` returns an empty body with no `error`, and the tool layer maps `disabled=False` to `success=true`.

A caller therefore cannot tell a missing file from a broken tool, and has no structured code to branch on.

## Rule

- A memory file that does not exist → **both tools return** `success=false` with `error="file_not_found"`, carrying the `path` the caller asked about;
- no more `success=true` with an empty body, and no Python message used as the error;
- a file that exists answers exactly as before;
- an invalid path (`..`, absolute) keeps the engine's own refusal and is not reported as `file_not_found`.

## Implementation

Both tools resolve `read_memory_with_context` / `memory_get_with_context` on the `openjiuwen.core.memory.lite.memory_tool_ops` module for every call, so the patch wraps those two functions:

- it resolves the target through the engine's own `validate_memory_path` — a refused path is handed back to the engine unchanged;
- the engine answers first, and its own refusals keep their exact message; the structured answer is substituted only when the target's `stat` fails with `ENOENT`/`ENOTDIR` **and** the engine's answer is the unusable one (the `None` payload or the empty `memory_get` frame); a permission or I/O failure is never reported as a missing file;
- `memory_get`'s tool wrapper (`MemoryGetTool.invoke`) derives success from `disabled` rather than the payload's `success`, so that layer is wrapped too: a `file_not_found` payload becomes `success=false`, and every other result keeps the engine's mapping;
- the patch is idempotent; if the upstream shape changes and the two functions are missing it logs `memory.tools.patch_seam_missing` and leaves both tools alone rather than guessing.

## Coverage (honestly)

- The patch only applies inside the **JiuwenSwarm process**: `services/launcher/src/jiuwenswarm.ts` puts the adapter directory on `PYTHONPATH` and sets `SCIENCE_AGENT_JIUWENSWARM_BOOTSTRAP=1`, which is what makes `sitecustomize` install it;
- the **`tui` channel** the issue reports is that process: the same launch environment points `JIUWENSWARM_GATEWAY_URL` at `ws://127.0.0.1:<gatewayPort>/tui`, so the TUI session runs there and both tools on that path now answer the same way;
- the **frozen `sd-jw` entry** installs the same patch through its runtime hook (`application/scripts/freeze/sd_runtime_hook.py`), which is the frozen replacement for `sitecustomize`;
- the **agent-teams toolkit** (`openjiuwen.agent_teams.memory.member_memory_toolkit`) binds both functions at import time, so the patch imports that module at install time and repoints those two module globals — a toolkit imported *before* the patch is therefore rebound as well; what stays unwrapped is a module that copied the names into its own namespace with `from ... import` before the patch ran;
- **not covered**: a host that imports `openjiuwen` without either hook (a standalone script or unit test), and a deployment whose `sys_operation` is not a local filesystem — this repository's memory directory is a local directory in the workspace and the check stats a local path, so a remote filesystem would need this revisited.

## Measured

`services/adapter/tests/test_memory_tools_patch.py` (stand-in engine with the pinned shape):

| Case | Assertion |
|---|---|
| the disagreement without the patch (defect) | `read_memory`'s error contains `NoneType`; `memory_get`'s tool reports `success=true` and no error |
| both tools on a missing file | `success=false` and `error="file_not_found"` from both, `path` preserved; the tool layer is `success=false` too |
| an existing file, regression | both still return the body, `success=true`, `error=None` |
| a path outside the memory directory | keeps the engine's own refusal, not `file_not_found` |
| idempotence / missing seam | applying twice keeps the same function objects; a missing seam logs and changes nothing |

`services/adapter/tests/test_adapter_sitecustomize.py` additionally starts an interpreter with the real `PYTHONPATH` shape and asserts the hook installed both patches.
