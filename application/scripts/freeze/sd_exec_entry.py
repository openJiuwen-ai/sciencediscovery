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

"""SD freeze exec-entry dispatcher (D3 P1-3).

One frozen exe per python tree (sd-jw.exe / sd-services.exe); argv[0]
after the entry name selects the real entry, argv[1:] forwards as-is.
The Node spawn contract swaps `python -m <module>` for
`<exe> <entry>` with ZERO other changes -- same argv, same env, same
exit codes (a subprocess that dies before main still exits non-zero,
whatever the bootloader prints).

WHICH TREE the exe dispatches for is fixed at BUILD time by the spec
(SD_TREE define): 'jw' entries come from the jw tree's real
[project.scripts] table (workswarm0.2.6), 'services' entries from the
five sd sidecars. Two specs, two exes, one dispatcher source.

Entry table -- jw tree (verified against pyproject [project.scripts]):
  start/stop/agentserver/gateway/cli/web/desktop/init/acp/jiuwenbox

Entry table -- services tree:
  evolve    sciencediscovery_evolve.server:main       (evolve sidecar)
  paper     paper_worker main                           (file entry, runpy)
  mcp:<n>   sciencediscovery_gateway.<n>_mcp:main      (stdio MCP servers)
  gateway   sciencediscovery_gateway.uniprot_mcp:main  (default MCP)
  evaluator-support  DATA-ONLY: hands out the readable evaluator_support.py
            (--copy-to <dir> / --print-path); imports no first-party module.
            Frozen, only the services exe carries the data file: in a frozen
            jw exe the name stays an unknown entry (exit 3).

CPython-compatible script channels (issue #2472):
  -I <script> [args...]   -> runpy.run_path(<script>, run_name="__main__")
  <absolute path>.py [args...] -> runpy.run_path(<path>, run_name="__main__")
  In a packaged build the evolve sidecar's sys.executable IS this exe
  (sd-services / sd-services.exe), and two evolve spawn sites hand it plain
  Python argv: sandbox_command() passes `[sys.executable, "-I", *inner]`
  (the evaluator shim `_entry.py` in the scratch cwd, and the vendored
  puct/openevolve runners by absolute path), and evaluator_support's
  call_with_deadline passes `[sys.executable, <abs>/evaluator_support.py,
  job, result, pid]`. Both map onto runpy.run_path here. The script keeps
  the caller's argv spelling (sys.argv == [<script>, *args]); `-I`'s
  isolation holds because runpy does not put the script's directory on
  sys.path either. The script's own sys.exit code and uncaught exceptions
  propagate exactly as CPython runs them; a script that cannot be opened is
  a usage error (exit 2, `sd-entry:`), like `-m` without a module name.
  Dispatched at module level ABOVE the services static import surface (like
  evaluator-support): those imports execute the gateway's import-time
  external_url() and die in a packaged exe whose spawn scrubbed
  SCIENCE_AGENT_EXTERNAL_URLS_PATH and runs from a scratch cwd (PR #2735 F1);
  a script spawn must never pay or depend on that import surface.

Python `-m` channel (issue #2874):
  `-m <module> [args...]` is dispatched at module level ABOVE the static
  import surface too (like evaluator-support and the script channels): the
  handwriting worker
  `python -m sciencediscovery_gateway.ink_read --profiles` must answer from
  its own module alone and must not load uniprot_mcp or require
  config/external-urls.json before it can run. main() keeps the same
  dispatch as its fallback.

Design notes:
- The dispatcher itself imports NOTHING beyond stdlib at module top;
  every entry module imports lazily inside main() so a bad entry cannot
  break the others (and cold-start stays patch-0010-shaped).
- `paper` is a FILE entry in the venv world (services/paper/
  paper_worker.py, run by absolute path). Frozen: the file is staged
  as a loose on-disk script (TOC datas) precisely because the -I-style
  subprocess contract needs a real path; runpy.run_path keeps that
  shape. See verify_evolve_vendored_runner_path.py for the same rule
  applied to the vendored puct/openevolve runners.
- `evaluator-support` is a DATA-ONLY entry (see [SD-D3 4c]): it serves a
  file, not a callable. Its source is a `datas` copy of
  evaluator_support.py that the services spec stages under _MEIPASS; it
  must NOT come from `evaluator_support.__file__`, which frozen points
  into the PYZ and does not exist on disk. It is dispatched before the
  tree tables and the static import surface so it also runs on a bare
  checkout. FROZEN, the dispatch is services-only (`SD_EXEC_TREE`), since
  only that payload stages the file; a frozen jw exe keeps reporting the
  name as an unknown entry. UNFROZEN it is available in every tree, which
  is what lets the contract's own `python sd_exec_entry.py
  evaluator-support --copy-to <dir>` run on a bare checkout.
- Exit-code discipline: die() prints to stderr and exits 2 (usage) /
  3 (unknown entry) / 1 (entry crash re-raise). Node treats non-zero
  uniformly -- no caller distinguishes 1 vs 2 today, and none may.
- Stdio encoding: reconfigured to UTF-8 at module top, before the static
  import surface (see [SD-D3 4b] below). A frozen exe ignores PYTHON*, so
  this is the ONLY place a Windows frozen child's encoding can be fixed.
"""

from __future__ import annotations

import runpy
import sys
from pathlib import Path

# [SD-D3 4b] Frozen stdio encoding.
#
# PyInstaller runs the app in an ISOLATED embedded interpreter that
# deliberately ignores PYTHON* environment variables -- the docs state it
# outright: "the typical means of passing options to Python interpreter do
# not apply, including environment variables (such as PYTHONUTF8 ...)".
# So the two env levers this repo already pulls (ci.yml's PYTHONUTF8=1 and
# start-stack.mjs's PYTHONIOENCODING ??= "utf-8") are both no-ops inside a
# frozen exe, and Windows stdio falls back to the ANSI code page
# (cp1252/cp936). The FIRST non-ASCII print then kills the process with
# UnicodeEncodeError.
#
# That is not hypothetical: `sd-jw.exe init` died on jiuwenswarm
# common/utils.py:1900 (`将使用语言`, position 19-23) before it could write
# instances.yaml, so the packaged app's first run never reached jw-ready and
# hung for the full 300 s budget. jw has ~840 non-ASCII output statements
# across 95 files (utils.py alone 45), so fixing that one line would only
# move the crash to the next one.
#
# Reconfigure HERE, before the static import surface below: those imports
# execute third-party module bodies, and a module-level print must not be
# what decides whether the exe starts. UTF-8 is a superset of every code page
# we would otherwise get, so ASCII-only streams (stdio MCP JSON-RPC, argv
# echo, usage text) stay byte-identical; `errors=` keeps a lone surrogate
# from being fatal. Upstream already does exactly this for its own CLI
# (jiuwenswarm/cli/_terminal.py:34-37), so this follows intent, not novelty.
for _stream in (sys.stdout, sys.stderr):
    _reconfigure = getattr(_stream, "reconfigure", None)
    if _reconfigure is None:
        continue
    try:
        _reconfigure(encoding="utf-8", errors="backslashreplace")
    except Exception:
        # Fail open: a stream that refuses reconfiguration (already replaced
        # by a non-TextIOWrapper, closed, detached) must never be the reason
        # the exe fails to start.
        pass

# Which tree this exe dispatches for: fixed by the spec via the
# SD_EXEC_TREE runtime-hook env or the exe name at build time. The
# jw spec sets it to "jw"; the (upcoming) services spec sets "services".
import os as _os

# Read once, here: the data-only entry below is decided BEFORE the tree tables
# are built. No first-party import is involved -- this is the same env lookup
# the `_SD_TREE` assignment further down reuses.
_SD_TREE_EARLY = _os.environ.get("SD_EXEC_TREE", "jw")


def _die(code: int, message: str) -> None:
    print(f"sd-entry: {message}", file=sys.stderr)
    raise SystemExit(code)


# [SD-D3 4c] `evaluator-support`: a DATA-ONLY entry.
#
# The evolve-design skill asks the agent to put evaluator_support.py into its
# run_shell workspace before rehearsing the per-call deadline. In the packaged
# app that cannot be done from python: the module lives in this exe's PYZ
# (frozen, `evaluator_support.__file__` names a .pyc that is NOT on disk) and
# the agent's interpreter (SCIENCE_AGENT_PYTHON_PATH) is a different python
# that cannot import it at all -- so `shutil.copy(s.__file__, '.')` fails in
# every packaged run and reads like "evolve is not initialised". This entry
# hands out the READABLE source instead: the services spec names
# evaluator_support.py under `datas`, so COLLECT stages it in _MEIPASS.
#
# Placement matters twice. It sits ABOVE the tree-specific static import
# surface, so `python application/scripts/freeze/sd_exec_entry.py
# evaluator-support --copy-to .` works on a bare checkout (the imports below
# cannot be satisfied there). And it imports no first-party module, so it
# adds no cold-start cost to either tree.
#
# Which runs may use it: only the services payload stages the data file, so a
# FROZEN jw exe must not accept the name at all -- accepting it there could
# only fail later with "no readable source", which reads like a broken install
# instead of a command that exe never had. Unfrozen it stays available in
# every tree: the contract's own verification command runs this file with the
# default `jw` tree from a bare checkout.
_EVALUATOR_SUPPORT_ENTRY = "evaluator-support"
_EVALUATOR_SUPPORT_FILENAME = "evaluator_support.py"
_EVALUATOR_SUPPORT_PACKAGE = "sciencediscovery_evolve"
_EVALUATOR_SUPPORT_USAGE = (
    "usage: <services-exe> evaluator-support --copy-to <dir> | --print-path "
    "(--copy-to writes <dir>/evaluator_support.py, replacing it if present; "
    "--print-path prints the source path it would copy)"
)


def _evaluator_support_source() -> Path:
    """Absolute path of the readable evaluator_support.py this exe serves.

    Frozen: the `datas` copy under _MEIPASS -- PyInstaller onedir points
    _MEIPASS at `<onedir>/<name>/_internal`, which is where COLLECT puts datas.
    Unfrozen: the repo source tree. One code path, two roots, one filename, so
    both forms hand out the same bytes.

    Never `evaluator_support.__file__`: frozen, it points into the PYZ and is
    not a file on disk.
    """
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        return Path(meipass) / _EVALUATOR_SUPPORT_PACKAGE / _EVALUATOR_SUPPORT_FILENAME
    # application/scripts/freeze/sd_exec_entry.py -> repo root
    return (
        Path(__file__).resolve().parents[3]
        / "services"
        / "evolve"
        / "src"
        / _EVALUATOR_SUPPORT_PACKAGE
        / _EVALUATOR_SUPPORT_FILENAME
    )


def _evaluator_support_copy(directory: str) -> Path:
    """Write <directory>/evaluator_support.py, overwriting what is there.

    The bytes are the source file's bytes; the temp-file + os.replace dance
    keeps a failed copy from leaving a half-written evaluator_support.py
    behind (an agent would import it and get a bogus SyntaxError).
    """
    import tempfile

    source = _evaluator_support_source()
    if not source.is_file():
        _die(3, f"{_EVALUATOR_SUPPORT_ENTRY}: no readable source at {source}")
    target_dir = Path(directory)
    try:
        target_dir.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        _die(3, f"{_EVALUATOR_SUPPORT_ENTRY}: cannot create {target_dir}: {exc}")
    target = target_dir / _EVALUATOR_SUPPORT_FILENAME
    tmp_name = None
    try:
        fd, tmp_name = tempfile.mkstemp(
            prefix=".evaluator_support.", suffix=".tmp", dir=str(target_dir)
        )
        with _os.fdopen(fd, "wb") as handle:
            handle.write(source.read_bytes())
        _os.replace(tmp_name, target)
        tmp_name = None
    except OSError as exc:
        _die(3, f"{_EVALUATOR_SUPPORT_ENTRY}: cannot write {target}: {exc}")
    finally:
        if tmp_name is not None:
            try:
                _os.unlink(tmp_name)
            except OSError:
                pass
    return target


def _evaluator_support_serviceable() -> bool:
    """Whether THIS process is allowed to serve the data-only entry.

    Frozen: only the services exe carries the staged data file, and the
    services runtime hook pins SD_EXEC_TREE=services at build time. A frozen
    jw exe therefore falls through to the normal entry flow, where the name is
    an unknown entry (exit 3 + usage) -- the same answer it gave before this
    entry existed.
    Unfrozen: always allowed, whatever the (defaulted) tree says, because the
    contract's own command runs this file directly on a bare checkout.
    """
    if getattr(sys, "_MEIPASS", None):
        return _SD_TREE_EARLY == "services"
    return True


def _evaluator_support(args: list[str]) -> None:
    if args in (["--help"], ["-h"]):
        print(_EVALUATOR_SUPPORT_USAGE)
        return
    if len(args) == 2 and args[0] == "--copy-to":
        print(_evaluator_support_copy(args[1]))
        return
    if args == ["--print-path"]:
        source = _evaluator_support_source()
        if not source.is_file():
            _die(3, f"{_EVALUATOR_SUPPORT_ENTRY}: no readable source at {source}")
        print(source)
        return
    # No flag, both flags, an unknown flag or a --copy-to without a directory:
    # a caller mistake, not a broken entry -- usage + exit 2, like every other
    # usage error in this dispatcher.
    _die(2, _EVALUATOR_SUPPORT_USAGE)


# Dispatched here, above the tree tables and the static import surface, so the
# entry works both in a frozen services exe and in a plain `python
# sd_exec_entry.py` run from a checkout with no sd packages installed. When the
# gate declines (frozen jw exe) the module keeps executing and main() reports
# the usual unknown-entry error.
if (
    __name__ == "__main__"
    and sys.argv[1:2] == [_EVALUATOR_SUPPORT_ENTRY]
    and _evaluator_support_serviceable()
):
    _evaluator_support(sys.argv[2:])
    raise SystemExit(0)


def _script_channel(args: list[str]) -> bool:
    """Dispatch the CPython-compatible script argv shapes (issue #2472).

    Returns True when `args` was a `-I <script> [args...]` or bare absolute
    `<path>.py [args...]` invocation (the script has run or usage-died by the
    time this returns). Returns False for every other argv so the caller falls
    through to the entry tables.

    Lives ABOVE the services static import surface, and is called at module
    level before it: a frozen services exe runs the tree's static imports on
    import (uniprot_mcp calls external_url() at import time and the evolve
    spawn clears SCIENCE_AGENT_EXTERNAL_URLS_PATH, so those imports die with
    RuntimeError in the packaged layout). Script spawns must never load
    sciencediscovery_evolve.server / the gateway MCP packages -- the same
    reason evaluator-support is dispatched at module level, and the cost of
    those imports would also dwarf a per-call deadline.
    """
    if args and args[0] == "-I":
        # `-I <script> [args...]`: what sandbox_command() passes as
        # `[sys.executable, "-I", *inner]` once sys.executable is a frozen exe.
        # runpy.run_path (not exec + compile) keeps the script's own sys.exit
        # code and uncaught-exception exit, and does not add the script's
        # directory to sys.path -- the same isolation CPython's -I gives.
        if len(args) < 2 or not args[1] or args[1].startswith("-"):
            _die(2, "usage: -I requires a script path: -I <script> [args...]")
        script = args[1]
        if not Path(script).is_file():
            _die(2, f"cannot open script {script!r}: no such file")
        # Keep the caller's spelling as argv[0]/__file__: the evaluator shim
        # names the relative `_entry.py`, the runners name absolute paths.
        sys.argv = [script, *args[2:]]
        runpy.run_path(script, run_name="__main__")
        return True

    # Bare absolute `<path>.py [args...]`: what evaluator_support's
    # call_with_deadline passes for its per-call helper. Only a real absolute
    # .py path takes this channel; any other absolute path stays an entry
    # name (unknown, exit 3) rather than being opened as Python.
    if args and args[0].lower().endswith(".py") and _os.path.isabs(args[0]):
        entry = args[0]
        if not Path(entry).is_file():
            _die(2, f"cannot open script {entry!r}: no such file")
        sys.argv = [entry, *args[1:]]
        runpy.run_path(entry, run_name="__main__")
        return True

    return False


def _module_channel(args: list[str]) -> bool:
    """Dispatch CPython's `-m <module> [args...]` shape (issue #2874).

    Returns True when `args` was a `-m <module> [args...]` invocation (the
    module has run or usage-died by the time this returns). Returns False for
    every other argv so the caller falls through to the entry tables.

    Lives ABOVE the services static import surface, and is called at module
    level before it: the handwriting worker `python -m
    sciencediscovery_gateway.ink_read --profiles` must answer from the gateway
    package alone. The static surface imports sciencediscovery_evolve.server
    and uniprot_mcp, whose import-time external_url() lookup dies when no
    config/external-urls.json is reachable (a packaged child's cwd is not the
    repo root), so the worker would never reach its own main(). runpy keeps
    CPython's exit-code discipline: a nonzero sys.exit propagates and an
    uncaught exception exits 1.
    """
    if not args or args[0] != "-m":
        return False
    if len(args) < 2:
        _die(2, "usage: -m requires a module name")
    module = args[1].replace("-", "_")
    # console-script style: `python -m jiuwenswarm.app` runs the
    # module's __main__ guard equivalent -- use runpy.run_module.
    sys.argv = [args[1], *args[2:]]
    runpy.run_module(module, run_name="__main__", alter_sys=True)
    return True


# Same placement rule as evaluator-support above: script channels run before
# the tree tables and the static import surface, so a frozen services exe can
# start an evaluator/helper before any gateway/evolve import happens. When this
# returns False (every other argv) the module keeps executing and main()
# dispatches the named entries exactly as before.
if __name__ == "__main__" and _script_channel(sys.argv[1:]):
    raise SystemExit(0)


# Same placement rule: `-m <module>` runs before the tree tables and static
# import surface, so the ink worker (and any other -m spawn) never executes
# unrelated evolve/gateway import-time code. When this returns False (every
# other argv) the module keeps executing and main() dispatches the entries.
if __name__ == "__main__" and _module_channel(sys.argv[1:]):
    raise SystemExit(0)


# Same lookup, same value: `_SD_TREE_EARLY` exists only because the data-only
# entry is decided before the tables are built.
_SD_TREE = _SD_TREE_EARLY

_JW_ENTRIES = {
    # The REAL console scripts from the jw tree's [project.scripts] --
    # verified against the provisioned workswarm0.2.6 pyproject. SD's
    # spawn contract calls these exact entry points (start/agentserver/
    # gateway/acp...); jiuwenswarm.mjs maps venv entry names to these.
    "start": ("jiuwenswarm.start_services", "main"),
    "stop": ("jiuwenswarm.debug_launcher", "main"),
    "agentserver": ("jiuwenswarm.server.app_agentserver", "main"),
    "gateway": ("jiuwenswarm.gateway.app_gateway", "main"),
    "cli": ("jiuwenswarm.cli.main", "main"),
    "web": ("jiuwenswarm.channels.web.app_web", "main"),
    "desktop": ("jiuwenswarm.channels.desktop.desktop_app", "main"),
    "init": ("jiuwenswarm.init_workspace", "main"),
    "acp": ("jiuwenswarm.gateway.channel_manager.protocol.acp.acp_connect", "main"),
    "jiuwenbox": ("jiuwenbox.cli.jiuwenbox", "main"),
}

_SERVICES_ENTRIES = {
    # These names are the table of record for PyInstaller's static import
    # surface below and for the fallback dispatch; every target must be a real
    # module (a `candidate` entry pointing at a never-created module used to
    # sit here, and `gateway` bound the module rather than its main()).
    "evolve": ("sciencediscovery_evolve.server", "main"),
    "gateway": ("sciencediscovery_gateway.uniprot_mcp", "main"),
    # DATA-ONLY entry ([SD-D3 4c]): no module/attr -- it ships a file, not a
    # callable, and _evaluator_support() handles it before this table is
    # consulted. `None` keeps the name visible to the usage lists.
    "evaluator-support": None,
}

_ENTRIES = _JW_ENTRIES if _SD_TREE == "jw" else _SERVICES_ENTRIES

# Static import surface: PyInstaller's Analysis follows THESE (module-
# level, one per entry), not the string lookups in main(). Upstream's
# exe entry gets the same coverage from function-body imports; a
# dispatcher that only built module names at runtime would freeze an
# exe where every entry dies with ModuleNotFoundError (the first
# build did exactly that -- lesson: dynamic dispatch NEEDS a static
# import surface for the freezer). The aliasing also fails fast here,
# at build time, if an entry module moves upstream.
if _SD_TREE == "jw":
    # Static import surface: PyInstaller's Analysis follows THESE (module-
    # level, one per entry), not the string lookups in main(). Upstream's
    # exe entry gets the same coverage from function-body imports; a
    # dispatcher that only built module names at runtime would freeze an
    # exe where every entry dies with ModuleNotFoundError (the first
    # build did exactly that -- lesson: dynamic dispatch NEEDS a static
    # import surface for the freezer).
    # web/desktop/jiuwenbox are NOT imported: SD's Electron shell is the
    # UI, and webview is an [SD-D3 4] exclude -- importing desktop_app
    # here would pull webview back in and fail at freeze time.
    from jiuwenswarm.start_services import main as _e_start
    from jiuwenswarm.debug_launcher import main as _e_stop
    from jiuwenswarm.server.app_agentserver import main as _e_agentserver
    from jiuwenswarm.gateway.app_gateway import main as _e_gateway
    from jiuwenswarm.cli.main import main as _e_cli
    from jiuwenswarm.init_workspace import main as _e_init
    from jiuwenswarm.gateway.channel_manager.protocol.acp.acp_connect import main as _e_acp
    _STATIC = {
        "start": _e_start, "stop": _e_stop, "agentserver": _e_agentserver,
        "gateway": _e_gateway, "cli": _e_cli, "init": _e_init, "acp": _e_acp,
    }
    # Entries in _JW_ENTRIES but NOT in _STATIC (web/desktop/jiuwenbox)
    # stay dispatchable through the runtime table when run unfrozen.
else:
    # [SD-D3 P2-1] services static surface: start-stack.mjs spawns the
    # evolve sidecar as `<python> -m sciencediscovery_evolve.server`, so
    # the -m channel carries it; the STATIC surface below covers the
    # entry-table names (evolve/gateway) for table dispatch.
    # evolve: FastAPI sidecar (server.main reads argv itself)
    from sciencediscovery_evolve.server import main as _e_evolve
    # gateway: the dispatcher's gateway entry runs the uniprot MCP by
    # default; the mcp:<name> channel selects the other two at runtime.
    from sciencediscovery_gateway import uniprot_mcp as _g_uniprot
    from sciencediscovery_gateway import public_biomed_mcp as _g_public_biomed
    from sciencediscovery_gateway import llm_wiki_mcp as _g_llm_wiki
    _MCP_TABLE = {
        "uniprot": _g_uniprot, "public_biomed": _g_public_biomed, "llm_wiki": _g_llm_wiki,
    }
    _STATIC = {
        "evolve": _e_evolve,
        # .main, not the module: main() calls the value it gets from _STATIC,
        # and a module is not callable (the table fallback would have looked up
        # the attr for us, the static override must be the callable itself).
        "gateway": _g_uniprot.main,
    }


def main() -> None:
    args = sys.argv[1:]

    # `-m <module>` passthrough: jw's start_services spawns its children
    # as `<python> -m jiuwenswarm.app ...` (venv-era contract). In the
    # frozen world sys.executable IS this exe, so the dispatcher must
    # honor -m exactly like python does -- including its exit-code
    # discipline (runpy: a nonzero sys.exit propagates; an uncaught
    # exception exits 1). This is the ONE compatibility shim that makes
    # jw-internal spawns work without patching start_services.
    # Desktop child-invocation flags: jw's app.py spawns its agent/
    # gateway children as `<exe> --desktop-run-agent` / `--desktop-run-
    # gateway` when sys.frozen (upstream's OWN frozen contract, kept
    # verbatim so app.py needs no patch). Forward each flag straight to
    # the corresponding -m target.
    _DESKTOP_FLAG_TO_MODULE = {
        "--desktop-run-agent": "jiuwenswarm.server.app_agentserver",
        "--desktop-run-gateway": "jiuwenswarm.gateway.app_gateway",
    }
    if args and args[0] in _DESKTOP_FLAG_TO_MODULE:
        module = _DESKTOP_FLAG_TO_MODULE[args[0]]
        sys.argv = [args[0], *args[1:]]
        runpy.run_module(module, run_name="__main__", alter_sys=True)
        return

    if args and args[0] == "-m":
        # Normally consumed by the module-level block above, before the static
        # import surface runs; handled here too so a caller that imports this
        # module and calls main() gets the same -m dispatch and exit codes.
        _module_channel(args)
        return

    # Script argv shapes (issue #2472): same handler as the module-level
    # dispatch above, kept here so a caller that imports this module and calls
    # main() still gets `-I <script>` and bare absolute `.py` dispatch.
    if _script_channel(args):
        return

    if not args:
        _die(2, f"usage: {sys.argv[0]} <entry> [args...]; entries: {sorted(_ENTRIES) + ['paper', 'mcp:<name>']}")

    entry, rest = args[0], args[1:]

    if entry == _EVALUATOR_SUPPORT_ENTRY and _evaluator_support_serviceable():
        # Normally consumed by the module-level block above, before the static
        # import surface runs; handled here too so a caller that imports this
        # module and calls main() gets the same behavior (including the frozen
        # jw refusal, which falls through to the unknown-entry check below).
        _evaluator_support(rest)
        return

    if entry == "paper":
        # Loose-file entry (see module docstring): the worker script is
        # staged on disk near the exe, not in the archive. COLLECT puts
        # datas under _internal/ (onedir layout) — exe-adjacent AND
        # _internal are both checked; venv layout services/paper/ is the
        # dev fallback.
        exe_dir = Path(sys.executable).resolve().parent
        candidates = [
            exe_dir / "paper_worker.py",
            exe_dir / "_internal" / "paper_worker.py",
            exe_dir / "paper" / "paper_worker.py",
        ]
        script = next((c for c in candidates if c.is_file()), None)
        if script is None:
            _die(3, f"paper entry: no paper_worker.py on disk near {sys.executable}")
        sys.argv = [str(script), *rest]
        runpy.run_path(str(script), run_name="__main__")
        return

    if entry.startswith("mcp:"):
        name = entry.split(":", 1)[1]
        # Services tree: the frozen MCP table (static imports above);
        # venv/dev run falls back to the dynamic import.
        table = globals().get("_MCP_TABLE")
        mod = table.get(name) if table else None
        if mod is None:
            module = f"sciencediscovery_gateway.{name}"
            try:
                mod = __import__(module, fromlist=["main"])
            except ImportError as exc:
                _die(3, f"unknown MCP server {name!r}: {exc}")
        main_fn = getattr(mod, "main", None)
        if not callable(main_fn):
            _die(3, f"mcp server {name!r} has no callable main()")
        sys.argv = [entry, *rest]
        main_fn()
        return

    if entry not in _ENTRIES:
        _die(3, f"unknown entry {entry!r}; known: {sorted(_ENTRIES) + ['paper', 'mcp:<name>']}")

    main_fn = _STATIC.get(entry)
    if main_fn is None:
        # Fallback to the table (covers dev-run of this file outside a
        # frozen build, where the static block may not have run).
        spec = _ENTRIES[entry]
        if spec is None:
            _die(3, f"entry {entry!r} has no importable target")
        module_name, attr = spec
        mod = __import__(module_name, fromlist=[attr])
        main_fn = getattr(mod, attr, None)
        if not callable(main_fn):
            _die(3, f"entry {entry!r}: {module_name}.{attr} is not callable")
    # console_scripts semantics: main() reads sys.argv[0:] itself.
    # Rewrite argv so sys.argv[1] is the first entry ARG, not the entry
    # NAME (passing *rest would break zero-arg mains -- the -c smoke
    # test caught exactly that).
    sys.argv = [sys.argv[0], *rest]
    main_fn()


if __name__ == "__main__":
    main()
