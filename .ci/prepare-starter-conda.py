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

"""Prepare offline packages for tests that create a real Python starter."""

import argparse
import hashlib
import json
import os
import subprocess
import tempfile
import time
from pathlib import Path


def offline_view(root, packages, command):
    # As in the SSH fixture, micromamba's offline solver needs a flat view of
    # its channel-specific downloads. Never cache these job-local links.
    offline = Path(tempfile.mkdtemp(dir=root, prefix="offline-"))
    urls = []
    for record in packages.rglob("info/repodata_record.json"):
        package = json.loads(record.read_text(encoding="utf-8"))
        directory = record.parent.parent
        filename = package["fn"]
        if filename not in (directory.name + ".conda", directory.name + ".tar.bz2"):
            raise ValueError(f"Unexpected archive for {directory.name}")
        archive = directory.parent / filename
        digest = hashlib.sha256()
        with archive.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
        if digest.hexdigest() != package["sha256"]:
            raise ValueError(f"Invalid Conda archive: {archive.name}")
        (offline / directory.name).symlink_to(directory, target_is_directory=True)
        (offline / archive.name).hardlink_to(archive)
        urls.append(package["url"])
    if not urls:
        raise ValueError("No Conda packages were extracted")
    (offline / "urls.txt").write_text("\n".join(urls) + "\n", encoding="utf-8")
    # Check transitive dependencies too, even on an exact Actions cache hit.
    subprocess.run([*command, "--offline", "--dry-run"], check=True, timeout=60,
                   env={**os.environ, "MAMBA_ROOT_PREFIX": str(root / "verify"), "CONDA_PKGS_DIRS": str(offline)})
    return offline


def prepare(fixture):
    temp = Path(os.environ["RUNNER_TEMP"])
    root = temp / f"{fixture}-conda"
    root.mkdir(exist_ok=True)
    # Standard ST restores the public archives used by the online Runner test.
    # Only the kernel cleanup fixture receives the flat offline view.
    packages = temp / "st-starter-pkgs" if fixture == "kernel" else root / "pkgs"
    starter = subprocess.check_output([
        "node", "--input-type=module", "-e",
        'import { starterPackages } from "./services/runner/dist/platform/index.js";'
        'console.log(JSON.stringify(starterPackages("python")));',
    ], text=True)
    command = [str(temp / "st-micromamba"), "--no-rc", "create", "--yes", "--strict-channel-priority",
               "--override-channels", "--channel", "conda-forge", "--prefix", str(root / "seed"),
               *json.loads(starter)]
    if fixture == "desktop":
        command.append("pip")
    if packages.exists():
        try:
            return offline_view(root, packages, command)
        except (OSError, KeyError, ValueError, subprocess.SubprocessError) as error:
            print(f"Discarding incomplete {fixture} Conda cache: {error}", flush=True)
            packages.rename(root / "rejected-pkgs")

    for attempt in range(1, 4):
        try:
            subprocess.run([*command, "--download-only"], check=True, timeout=300,
                           env={**os.environ, "MAMBA_ROOT_PREFIX": str(root), "CONDA_PKGS_DIRS": str(packages)})
            break
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            if attempt == 3:
                raise
            print(f"{fixture} Conda download attempt {attempt} failed, retrying", flush=True)
            time.sleep(5 * attempt)
    return offline_view(root, packages, command)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fixture", choices=("desktop", "kernel"))
    cache = prepare(parser.parse_args().fixture)
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        print(f"cache={cache}", file=output)
