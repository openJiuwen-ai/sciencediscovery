"""Resolve the first-party packages frozen into the sd-services exe (#2209).

``assemble-backend.mjs`` prunes packages a backend does not ship from the staged
``envs-template/sd-services`` venv and passes the surviving module list to
PyInstaller through ``SD_FREEZE_SERVICES_PACKAGES``. This module is the Python
half of that contract: it reads the same ``services-packages.json`` manifest,
selects only those packages, and fails with an actionable message when the list
and the staged venv disagree - instead of letting ``copy_metadata`` raise
``PackageNotFoundError: sciencediscovery-adapter`` halfway through the build.

Keep the selection logic here (stdlib only) so it can be unit-tested without
PyInstaller: the spec only wires environment + importlib.metadata into it.
"""

from __future__ import annotations

import json
import os
import re

BACKENDS = ("hyperbot", "jiuwenswarm")
_SERVICE_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
_MODULE_RE = re.compile(r"^[a-z][a-z0-9_]*$")


class ServicesPackagesError(ValueError):
    """A manifest/selection problem that must stop the freeze build."""


def canonical_dist(name):
    """PEP 503/427 normalisation shared with the JS side."""
    return re.sub(r"[-_.]+", "_", str(name)).lower()


def validate_manifest(raw):
    if not isinstance(raw, dict) or not isinstance(raw.get("packages"), list) or not raw["packages"]:
        raise ServicesPackagesError("manifest must be an object with a non-empty 'packages' array")
    seen = {"service": {}, "module": {}, "dist": {}}
    packages = []
    for index, entry in enumerate(raw["packages"]):
        where = "packages[%d]" % index
        if not isinstance(entry, dict):
            raise ServicesPackagesError("%s must be an object" % where)
        service = entry.get("service")
        module = entry.get("module")
        dist = entry.get("dist")
        backends = entry.get("backends")
        if not isinstance(service, str) or not _SERVICE_RE.match(service):
            raise ServicesPackagesError('%s.service must be a lowercase directory name such as "memory-graph"' % where)
        if not isinstance(module, str) or not _MODULE_RE.match(module):
            raise ServicesPackagesError('%s.module must be a Python module name such as "sciencediscovery_memory_graph"' % where)
        if not isinstance(dist, str) or not dist:
            raise ServicesPackagesError('%s.dist must be the installed distribution name such as "sciencediscovery-memory-graph"' % where)
        if not isinstance(backends, list) or not backends or any(b not in BACKENDS for b in backends):
            raise ServicesPackagesError("%s.backends must list one or more of %s" % (where, ", ".join(BACKENDS)))
        unique_backends = []
        for backend in backends:
            if backend not in unique_backends:
                unique_backends.append(backend)
        for key, value in (("service", service), ("module", module), ("dist", canonical_dist(dist))):
            if value in seen[key]:
                raise ServicesPackagesError("%s.%s duplicates packages[%d].%s (%s)"
                                            % (where, key, seen[key][value], key, entry.get(key)))
            seen[key][value] = index
        packages.append({"service": service, "module": module, "dist": dist, "backends": unique_backends})
    for backend in BACKENDS:
        if not any(backend in pkg["backends"] for pkg in packages):
            raise ServicesPackagesError("manifest selects no package for backend %s" % backend)
    return packages


def load_manifest(path):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            raw = json.load(handle)
    except OSError as exc:
        raise ServicesPackagesError("cannot read services package manifest %s: %s" % (path, exc))
    except ValueError as exc:
        raise ServicesPackagesError("services package manifest %s is not valid JSON: %s" % (path, exc))
    return validate_manifest(raw)


def service_src_dir(pkg, repo_root):
    return os.path.join(repo_root, "services", pkg["service"], "src")


def installed_dist_names():
    """Installed distribution names visible to the running venv."""
    import importlib.metadata

    names = []
    for distribution in importlib.metadata.distributions():
        name = distribution.metadata["Name"]
        if name:
            names.append(name)
    return names


def select_services_packages(packages, requested=None, present=None, backend=None):
    """Return the manifest packages to collect, in manifest order.

    ``requested`` is the module list from ``SD_FREEZE_SERVICES_PACKAGES`` (None
    for a manual/sandbox run). ``present`` is the installed distribution names;
    a package with no installed dist-info cannot be frozen. Without an explicit
    list the backend selects the manifest packages (``backend`` or hyperbot),
    so a manual hyperbot spec run cannot freeze the Jiuwen adapter.
    """
    by_module = {pkg["module"]: pkg for pkg in packages}
    present_dists = {canonical_dist(name) for name in (present or ())}
    if requested is not None:
        if not isinstance(requested, list) or not requested:
            raise ServicesPackagesError(
                "SD_FREEZE_SERVICES_PACKAGES must be a non-empty JSON list of module names")
        seen = set()
        for module in requested:
            if not isinstance(module, str) or module not in by_module:
                raise ServicesPackagesError(
                    "SD_FREEZE_SERVICES_PACKAGES names unknown package %r (manifest has %s)"
                    % (module, ", ".join(by_module)))
            if module in seen:
                raise ServicesPackagesError("SD_FREEZE_SERVICES_PACKAGES lists %r twice" % module)
            seen.add(module)
        selected_modules = seen
        unselected_present = [pkg["module"] for pkg in packages
                              if pkg["module"] not in selected_modules
                              and canonical_dist(pkg["dist"]) in present_dists]
        if unselected_present:
            raise ServicesPackagesError(
                "staged venv still has dist metadata for %s but the requested freeze list excludes it; "
                "assemble must prune excluded packages from envs-template/sd-services before freezing"
                % ", ".join(unselected_present))
        missing = [pkg["module"] for pkg in packages
                   if pkg["module"] in selected_modules and canonical_dist(pkg["dist"]) not in present_dists]
        if missing:
            raise ServicesPackagesError(
                "no installed dist metadata for %s in the frozen venv; re-provision the sd-services venv"
                % ", ".join(missing))
        selected = [pkg for pkg in packages if pkg["module"] in selected_modules]
    else:
        backend = backend or "hyperbot"
        if backend not in BACKENDS:
            raise ServicesPackagesError(
                "unknown SD_PACKAGE_BACKEND %r (expected %s)" % (backend, " or ".join(BACKENDS)))
        selected = [pkg for pkg in packages if backend in pkg["backends"]]
        if not selected:
            raise ServicesPackagesError(
                "manifest selects no first-party sd-services package for SD_PACKAGE_BACKEND=%s" % backend)
        missing = [pkg["module"] for pkg in selected
                   if canonical_dist(pkg["dist"]) not in present_dists]
        if missing:
            raise ServicesPackagesError(
                "SD_PACKAGE_BACKEND=%s requires dist metadata for %s, but the frozen venv does not have it; "
                "re-provision .sciencediscovery-data/envs/sd-services"
                % (backend, ", ".join(missing)))
    if not selected:
        raise ServicesPackagesError("the resolved sd-services freeze package list is empty")
    return selected
