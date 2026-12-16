# -*- mode: python ; coding: utf-8 -*-
# Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
r"""SD freeze spec for the sd-services tree (D3 P2-1).

Companion to sd-jw.spec; same thin-delta discipline. This tree has no
upstream spec of its own, so the shape follows the jw delta's proven
pattern instead:

  - entry: freeze/sd_exec_entry.py with SD_EXEC_TREE=services (set by
    the tree hook written below, same as the jw spec's)
  - entries (the REAL spawn contract, from start-stack.mjs / config.ts):
      evolve     -m sciencediscovery_evolve.server   (uvicorn FastAPI sidecar)
      gateway    stdio MCP trio (uniprot/public_biomed/llm_wiki), and
                 -m sciencediscovery_gateway.ink_read (the handwriting
                 reader's worker, with stevin_ink collected below)
      paper      paper_worker.py as a LOOSE FILE (runpy; -I contract needs
                 a real path -- same rule as the vendored puct runner,
                 probe A3)
      script channels  `-I <script> [args...]` and bare absolute `<path>.py`
                 map onto runpy.run_path (issue #2472): sandbox_command() and
                 evaluator_support.call_with_deadline() pass these shapes
                 once sys.executable is this exe (no `candidate` entry --
                 that module never existed)
      evaluator-support  DATA-ONLY (issue #2469): serves the readable
                 evaluator_support.py staged below as a data file
  - candidates four: collect_all numpy/pandas/scipy/scikit-learn (the
    A1 probe contract; sklearn's compiled core needs binaries+datas)
  - pdfplumber collected (pdfminer.six chain) for the paper worker

Divergence list vs the jw delta (this spec's six):
  1. venv: .sciencediscovery-data/envs/sd-services (the shared env)
  2. no jw gates (build_config sync / frontend dist) -- this tree has none
  3. excludes: the SAME subtraction set (0018 is jw-side; here the
     payload-slim sweep remains authoritative -- onnxruntime etc.)
  4. paper_worker.py + the vendored puct and openevolve runners staged as
     loose files next to the exe (TOC datas, NOT the PYZ)
  5. matplotlib is NOT collected (absent in this venv; evolve scoring
     never imports it -- assertion in verify_evolve_candidate_runtime)
  6. name sd-services; console=True (managed child, same as jw)
"""

import json
import os
import sys

from PyInstaller.utils.hooks import collect_all, collect_data_files, collect_submodules, copy_metadata

block_cipher = None

SPEC_DIR = os.path.abspath(globals().get("SPECPATH", os.getcwd()))
# [#2209] freeze/services-packages.json is the single package manifest shared
# with assemble-backend.mjs. services_packages.py holds the pure resolution
# logic so it can be unit-tested without PyInstaller.
sys.path.insert(0, SPEC_DIR)
from services_packages import (  # noqa: E402
    ServicesPackagesError,
    installed_dist_names,
    load_manifest,
    select_services_packages,
    service_src_dir,
)

sd_repo_root = os.path.abspath(os.path.join(SPEC_DIR, "..", "..", ".."))
project_root = os.path.abspath(
    os.path.join(sd_repo_root, ".sciencediscovery-data", "envs", "sd-services")
)
# [SD-D3 P1-5] assemble staged mode (mirror of sd-jw.spec): the staged
# venv IS the tree root for this spec — services venvs have no src
# wrapper, so project_root == the venv dir itself.
_staged_venv = os.environ.get("SD_FREEZE_VENV")
if _staged_venv:
    project_root = os.path.abspath(os.path.join(_staged_venv, ".."))

# [SD-D3 1] Same escape as sd-jw.spec: assemble 5.5b stages this venv
# into envs-template and builds from the STAGED copy (SD_FREEZE_VENV);
# manual/sandbox runs use the provisioned source venv.
_services_venv_scripts = os.environ.get("SD_FREEZE_VENV") or os.path.join(
    project_root, "Scripts" if sys.platform == "win32" else "bin"
)
if os.path.abspath(os.path.dirname(sys.executable)) != os.path.abspath(_services_venv_scripts):
    raise SystemExit(
        f"SD-D3: run this spec with the sd-services venv python ({_services_venv_scripts}), not {sys.executable}"
    )

datas = []
binaries = []
hiddenimports = []

# --- first-party packages: resolved from the shared manifest (#2209) ---
# assemble-backend.mjs prunes packages the selected backend does not ship
# (hyperbot excludes sciencediscovery-adapter) and passes the surviving module
# list through SD_FREEZE_SERVICES_PACKAGES. A manual/sandbox run has no such
# variable, so resolve the same manifest by SD_PACKAGE_BACKEND (default
# hyperbot) instead of freezing every installed package. Either way the list
# comes from services-packages.json - there is no second package list here.
_manifest_path = os.environ.get("SD_FREEZE_SERVICES_MANIFEST") or os.path.join(
    SPEC_DIR, "services-packages.json"
)
_package_backend = os.environ.get("SD_PACKAGE_BACKEND", "hyperbot")
try:
    _manifest_packages = load_manifest(_manifest_path)
    _raw_requested = os.environ.get("SD_FREEZE_SERVICES_PACKAGES")
    if _raw_requested is not None:
        try:
            _requested = json.loads(_raw_requested)
        except ValueError as _exc:
            raise ServicesPackagesError(
                "SD_FREEZE_SERVICES_PACKAGES is not valid JSON: %s" % _exc
            )
    else:
        _requested = None
    _selected_packages = select_services_packages(
        _manifest_packages, requested=_requested, present=installed_dist_names(),
        backend=_package_backend,
    )
except ServicesPackagesError as _exc:
    raise SystemExit("SD-D3: %s" % _exc)

# [D3 P3-4, W13 — the silent-empty-collection incident] collect_submodules
# resolves through the RUNNING venv's import machinery, and the staged
# venv's editable .pth files have already been placeholdered to
# @@SD_BACKEND_ROOT@@ by assemble §6 (which runs BEFORE 5.5b) — a path
# that exists nowhere at freeze time. Result: all four packages silently
# collected ZERO modules; only the packages the dispatcher statically
# imports survived into the exe, and the installed app died at the
# adapter (the UI's front door) with ModuleNotFoundError. The dev sandbox
# never saw it because its probe builds ran from the SOURCE venv, whose
# .pth still points at the real repo. Fix: prepend the selected src trees
# (pathex already carries them for the entry script) to sys.path so
# package resolution works regardless of the venv's editable state, and
# FAIL LOUDLY when a package yields no modules — a silent zero is never
# a valid answer for a package we own.
_first_party_srcs = []
for _pkg in _selected_packages:
    _src = service_src_dir(_pkg, sd_repo_root)
    if not os.path.isdir(_src):
        raise SystemExit(
            "SD-D3: first-party src tree missing for freeze (%s): %s" % (_pkg["module"], _src)
        )
    _first_party_srcs.append(_src)
# slice-assign keeps list.insert's 2-arg contract while prepending the whole
# set in order (insert(0, *paths) is a TypeError — caught by the first full
# assemble run).
sys.path[:0] = _first_party_srcs
for _pkg in _selected_packages:
    pkg = _pkg["module"]
    mods = collect_submodules(pkg)
    if not mods:
        # W13: an empty sweep means the resolver found no package — with
        # the src trees on sys.path above this can only mean breakage,
        # never "the package is empty". Refuse to build a hollow exe.
        raise SystemExit(f"SD-D3: collect_submodules({pkg!r}) returned ZERO modules — refusing to freeze a hollow exe")
    hiddenimports += mods
    datas += copy_metadata(_pkg["dist"], recursive=True)

# evolve engine deps with dynamic import surfaces (agentdescent ports)
hiddenimports += collect_submodules("agentdescent")

# --- candidates four (A1 contract): full collect_all, binaries+datas ---
for pkg in ("numpy", "pandas", "scipy", "sklearn"):
    d, b, h = collect_all(pkg)
    datas += d
    binaries += b
    hiddenimports += h

# --- compiled cores the A1 probe touches (scipy.fft / sklearn extmath /
#     pandas _libs) are covered by collect_all above; explicit anyway ---
hiddenimports += [
    "scipy.fft",
    "sklearn.utils.extmath",
    "pandas._libs.lib",
]

# --- paper worker chain: pdfplumber + pdfminer.six ---
for pkg in ("pdfplumber", "pdfminer"):
    d, b, h = collect_all(pkg)
    datas += d
    binaries += b
    hiddenimports += h
hiddenimports += collect_submodules("pdfminer")

# --- handwriting reader: the gateway's ink_read worker loads stevin_ink by
#     name at run time (importlib.import_module), which the analysis cannot
#     follow, so the library is collected here; aiohttp with its compiled
#     dependencies and Pillow are what it imports ---
for pkg in ("stevin_ink", "aiohttp", "multidict", "yarl", "frozenlist", "propcache", "PIL"):
    d, b, h = collect_all(pkg)
    datas += d
    binaries += b
    hiddenimports += h
datas += copy_metadata("stevin-ink", recursive=True)

# --- FastAPI/uvicorn sidecar surface ---
hiddenimports += collect_submodules("uvicorn")
d, b, h = collect_all("pydantic")
datas += d
binaries += b
hiddenimports += h

# --- the vendored runners: LOOSE FILES (probe A3 / -I contract) ---
_vendor_dir = os.path.join(sd_repo_root, "services", "evolve", "src", "sciencediscovery_evolve", "vendor", "puct")
datas += [(_vendor_dir, "sciencediscovery_evolve/vendor/puct")]
# openevolve/evaluator.py resolves its runner the same way
# (`RUNNER = Path(__file__).with_name("runner.py")`) and passes it as the
# first argv element to sandbox_command; frozen, __file__ points into the PYZ
# unless the directory is staged on disk like puct (issue #2472, W3).
_vendor_dir_oe = os.path.join(sd_repo_root, "services", "evolve", "src", "sciencediscovery_evolve", "vendor", "openevolve")
if not os.path.isfile(os.path.join(_vendor_dir_oe, "runner.py")):
    raise SystemExit(f"SD-D3: openevolve runner.py missing for freeze: {_vendor_dir_oe}")
datas += [(_vendor_dir_oe, "sciencediscovery_evolve/vendor/openevolve")]

# --- paper_worker.py: LOOSE FILE next to the exe (runpy file entry) ---
_paper_worker = os.path.join(sd_repo_root, "services", "paper", "paper_worker.py")
datas += [(_paper_worker, ".")]

# --- evaluator_support.py: READABLE SOURCE as data (issue #2469) ---
# The `evaluator-support` dispatcher entry hands this file out as a `.py`
# (--copy-to <dir> / --print-path) and script_domain.py reads it from
# `Path(__file__).with_name("evaluator_support.py")`, which frozen resolves to
# the same _MEIPASS directory. The module itself is already collected into the
# PYZ by the submodule sweep above, but a PYZ copy is bytecode that is not on
# disk -- the skill needs the source text. Destination is the DIRECTORY
# `sciencediscovery_evolve`, so this lands at
# `_MEIPASS/sciencediscovery_evolve/evaluator_support.py`.
_evaluator_support = os.path.join(
    sd_repo_root, "services", "evolve", "src", "sciencediscovery_evolve", "evaluator_support.py"
)
if not os.path.isfile(_evaluator_support):
    raise SystemExit(f"SD-D3: evaluator_support.py missing for freeze: {_evaluator_support}")
datas += [(_evaluator_support, "sciencediscovery_evolve")]

# --- mcp metadata: only `mcp` (the gateway MCP modules import it);
# fastmcp is a jw-tree dependency, absent here by design (the first
# build failed on copy_metadata("fastmcp") -- PackageNotFoundError). ---
datas += copy_metadata("mcp", recursive=True)

# [SD-D3 4] subtraction set (matches the jw delta; payload-slim's sweep
# stays authoritative for anything else that sneaks in)
excludes = [
    "tkinter",
    "numpy.tests",
    "scipy.tests",
    "pandas.tests",
    "sklearn.tests",
    "matplotlib",       # [SD-D3 5] absent from this venv by design
    "onnxruntime",
    "kubernetes",
    "playwright",
    "uv",
    "webview",
    "tox",
    "hypothesis",
    "mock",
    "coverage",
    "pip",
]

# [SD-D3 1] tree marker: the dispatcher reads SD_EXEC_TREE=services
_sd_tree_hook = os.path.join(SPEC_DIR, "_sd_tree_hook_services.py")
with open(_sd_tree_hook, "w", encoding="utf-8") as _fh:
    _fh.write('import os\nos.environ["SD_EXEC_TREE"] = "services"\n')

_sd_runtime_hook = os.path.join(SPEC_DIR, "sd_runtime_hook.py")
entry_script = os.path.join(SPEC_DIR, "sd_exec_entry.py")

a = Analysis(
    [entry_script],
    pathex=list(_first_party_srcs),
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[_sd_tree_hook, _sd_runtime_hook],
    excludes=excludes,
    win_no_prefer_redirects=False,
    win_private_assemblies=False,
    cipher=block_cipher,
    noarchive=False,
)
# collect_all and PyInstaller hooks also stage loose upstream test fixtures.
# Keep scientific runtime assets (including scipy.datasets) and public helpers
# such as numpy.testing. Filter only the test directories in these wheels.
def is_scientific_test_data(entry):
    parts = entry[0].replace("\\", "/").split("/")
    return parts[0] in ("numpy", "pandas", "scipy", "sklearn") and "tests" in parts[1:-1]


_data_count = len(a.datas)
a.datas = [entry for entry in a.datas if not is_scientific_test_data(entry)]
print(f"SD-D3: omitted {_data_count - len(a.datas)} upstream scientific test data files")

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="sd-services",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,  # [SD-D3 6] managed child, console semantics match venv python
    icon=None,
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name="sd-services",
)
