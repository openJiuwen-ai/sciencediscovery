#!/usr/bin/env bash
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

# Assemble the runtime payload embedded in one release binary.
#
# The payload carries the product's own pieces: Node, CPython, the built Web
# assets, the deployed Node services and micromamba. It deliberately does NOT
# carry uv or the gateway's third-party Python dependencies — the launcher
# restores those on the user's machine at first launch, from a configurable
# package index (Huawei Cloud mirror by default), pinned here to exact
# versions: a hash-locked requirements export of the root uv.lock (the uv
# workspace's single lockfile shared by the five sidecars) and
# a sha256-pinned uv wheel.
#
# JiuwenSwarm and its adapter ARE embedded (unlike the gateway): both are
# installed at build time into flat, PYTHONPATH-addressable directories rather
# than a venv, because a venv's shebangs and pyvenv.cfg hardcode the build
# machine's absolute path and stop working once the payload is extracted
# somewhere else. The launcher invokes each by importing its entry-point
# module directly (see serve.ts) instead of running the (broken, if it even
# shipped) console-script wrapper. JiuwenSwarm is installed straight from its
# PyPI release ("workswarm"), not cloned: the pinned tag's PyPI publish
# resolves its own git-pinned transitive dependency (openjiuwen) as a plain
# PyPI version, so no cloning or wheel-building is needed for it or its
# dependencies. JiuwenSwarm's own dependency closure is large (some 1GB+:
# transformers, onnxruntime, playwright, ...), so this is the single biggest
# contributor to release size; see docs/en/getting-started/deployment.md for
# the trade-off this was chosen over (first-launch install, like the
# gateway's deps get).
# Docker is never involved: every architecture-specific piece is downloaded
# from a pinned manifest, so both architectures build on any x86_64 or
# aarch64 host for the JiuwenSwarm path. The Hyperbot path additionally embeds
# a full Hyperbot headless runtime and must run on the target architecture
# (CI builds each matrix entry on a native runner).
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
repository_root="$(cd -- "$script_dir/../.." && pwd)"

architecture=""
output=""
version=""
shared_dir=""
backend="jiuwenswarm"

usage() {
  cat <<'EOF'
Usage: scripts/binary-release/build-payload.sh --arch <x86_64|aarch64> --output <dir> --version <version> [--shared <dir>] [--backend <jiuwenswarm|hyperbot>]

  --backend <name>  Agent backend to package (default: jiuwenswarm).
  --shared <dir>  Reuse architecture-independent stages (workspace deploy, Web
                  assets, Python wheels) prepared by a previous invocation.
EOF
}

while (($#)); do
  case "$1" in
    --backend) backend="${2:?--backend requires a value}"; shift 2 ;;
    --arch) architecture="${2:?--arch requires a value}"; shift 2 ;;
    --output) output="${2:?--output requires a value}"; shift 2 ;;
    --shared) shared_dir="${2:?--shared requires a value}"; shift 2 ;;
    --version) version="${2:?--version requires a value}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$architecture" in
  x86_64) runtime_architecture=x64; python_platform=x86_64-unknown-linux-gnu ;;
  aarch64) runtime_architecture=arm64; python_platform=aarch64-unknown-linux-gnu ;;
  *) echo "--arch must be x86_64 or aarch64" >&2; exit 2 ;;
esac
[[ -n "$output" ]] || { echo "--output is required" >&2; exit 2; }
[[ -n "$version" ]] || { echo "--version is required" >&2; exit 2; }

case "$backend" in
  jiuwenswarm)
    # Keep in step with scripts/jiuwenswarm.sh, which installs the same pinned tag
    # for source-mode development (there, by cloning; the git tag and the PyPI
    # release below are the same publish, just reached two different ways).
    jiuwenswarm_tag="${JIUWENSWARM_TAG:-workswarm0.2.6}"
    case "$jiuwenswarm_tag" in
      workswarm*) jiuwenswarm_pypi_version="${jiuwenswarm_tag#workswarm}" ;;
      *) echo "JIUWENSWARM_TAG must look like workswarm<version> (its PyPI package+version) to embed from PyPI; got: $jiuwenswarm_tag" >&2; exit 1 ;;
    esac
    ;;
  hyperbot) ;;
  *) echo "--backend must be jiuwenswarm or hyperbot" >&2; exit 2 ;;
esac

for tool in node pnpm uv tar; do
  command -v "$tool" >/dev/null || { echo "$tool is required to build a release payload." >&2; exit 1; }
done

# Every stage runs from the repository root or a sub-shell inside a package, so
# the caller's relative paths are resolved once, up front.
absolute_path() { # <path>
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    *) printf '%s/%s\n' "$PWD" "${1#./}" ;;
  esac
}
output="$(absolute_path "$output")"
shared_dir="$(absolute_path "${shared_dir:-$(dirname -- "$output")/shared}")"

cd "$repository_root"
mkdir -p "$shared_dir"

# --------------------------------------------------------------------------
# Architecture-independent stages. The workspace is pure TypeScript and the
# two local Python distributions are py3-none-any, so these are built once and
# reused for every architecture.
# --------------------------------------------------------------------------

# The requirements export ships to users, so prove it carries nothing it must
# not: no index or artifact URLs (mirror choice stays with the user) and no
# build-machine paths of any form.
#
# The set itself is not asserted here. `uv export --frozen` derives it from the
# committed root uv.lock (running inside a member directory resolves through
# the workspace lock), so it cannot change without a lockfile change, which
# is visible in review. A hardcoded pin and hash count was tried
# and only rotted: it was written against a 201-package tree, the gateway's
# dependencies moved into the Node control plane, and every release build then
# failed on the count until someone noticed.
assert_requirements_clean() { # <requirements file>
  local requirements="$1"
  if grep -nE '(^|[[:space:]])(--index-url|--extra-index-url|--find-links|-e)([[:space:]]|$)|[[:alpha:]][[:alnum:]+.-]*://|[[:space:]]@[[:space:]]' "$requirements" >&2; then
    echo "The requirements export must not contain registry, artifact, direct, or editable URLs." >&2
    exit 1
  fi
  if grep -nE '/home/|/root/|/Users/|/tmp/|[[:alpha:]]:\\Users\\|\.missioncrew|MissionCrew|\.worktrees' "$requirements" >&2; then
    echo "The requirements export leaks a build-machine path." >&2
    exit 1
  fi
  # Reported, not asserted: the numbers make a dependency change visible in
  # the build log without turning one into a build failure.
  echo "Requirements export verified: $(grep -Ec '^[A-Za-z0-9._-]+==' "$requirements" || true) pins,"\
    "$(grep -c -- '--hash=sha256:' "$requirements" || true) hashes, no URLs, no local paths." >&2
}

# Shipped bytes must not reference this build machine. Text files across the
# whole payload are scanned for the repository root and the builder's HOME;
# a hit fails the build instead of leaking a private path to every user.
assert_no_build_paths() { # <payload root>
  local root="$1" needle pattern leaks=""
  # Exact current-machine roots avoid treating valid runtime constants such as
  # /tmp or URL paths containing /home/ as build-machine disclosure. The match
  # also has to sit on path boundaries at both ends: a builder running as root
  # has HOME=/root, and a substring search for that flags the Model Context
  # Protocol's own `/roots/list_changed` on the right and a fixture path like
  # `/workspace/root script.sh` on the left. Neither discloses anything.
  #
  # jiuwenswarm/, adapter/, and hyperbot/ hold third-party (or upstream-vendor)
  # trees whose generic-word needles are noise rather than build-machine
  # disclosure: a bare $HOME like this build's /root inside an XML `</root>`
  # tag or SSH tooling's default `/root/.ssh`; JiuwenSwarm's and Hyperbot's
  # openjiuwen git-worktree agent sandboxing literally uses a `.worktrees`
  # directory, coincidentally the same convention this check otherwise polices
  # for this build agent's own workspace; and Hyperbot's worker wheel SBOMs
  # embed upstream `path+file:///home/runner/...` references the same way
  # memory-graph's approved pydantic_core/watchfiles SBOMs do. install_flat_python
  # (and Hyperbot's scrubHyperbotBuildMetadata) already strip the one thing a
  # --target install of a *local* wheel can leak there (direct_url.json), and
  # $repository_root/$shared_dir/$output — genuinely specific to this build,
  # never a plausible coincidence — stay fully scanned everywhere, so excluding
  # those three trees from the generic needles only drops noise, not coverage.
  for needle in "$repository_root" "$shared_dir" "$output"; do
    if [[ -n "$needle" ]]; then
      pattern="$(printf '%s' "$needle" | sed 's/[][\\.*^$(){}?+|/]/\\&/g')"
      leaks+="$(grep -rIlE -- "(^|[^[:alnum:]])$pattern([^[:alnum:]]|\$)" "$root" || true)"$'\n'
    fi
  done
  for needle in "${HOME:-}" "${USERPROFILE:-}"; do
    if [[ -n "$needle" ]]; then
      pattern="$(printf '%s' "$needle" | sed 's/[][\\.*^$(){}?+|/]/\\&/g')"
      # Known upstream SBOM references may share GitHub's /home/runner with
      # this builder. Filter only those reference values, never entire files;
      # the exact build-root scan above remains unconditional.
      leaks+="$( { grep -rIlE --exclude-dir=jiuwenswarm --exclude-dir=adapter --exclude-dir=hyperbot -- "(^|[^[:alnum:]])$pattern([^[:alnum:]]|\$)" "$root" || true; } \
        | node "$repository_root/scripts/binary-release/filter-upstream-sbom-paths.mjs" "$root" "$needle")"$'\n'
    fi
  done
  leaks+="$(grep -rIlE --exclude-dir=jiuwenswarm --exclude-dir=adapter --exclude-dir=hyperbot '\.missioncrew|MissionCrew|\.worktrees' "$root" || true)"
  leaks="$(printf '%s\n' "$leaks" | sed '/^$/d' | sort -u)"
  if [[ -n "$leaks" ]]; then
    echo "Payload files leak build-machine paths:" >&2
    echo "$leaks" | head -20 >&2
    exit 1
  fi
  echo "Payload scan: no build-machine paths found." >&2
}

# pnpm's deploy metadata names its content-addressable store, and generated
# command shims can embed the staging directory in NODE_PATH. Node's library
# resolution does not consume .modules.yaml, and the only regular-file shim in
# this payload is yaml's optional CLI (the API imports the library directly).
prune_pnpm_build_metadata() { # <deployed app root>
  local root="$1" shim
  find "$root" -name .modules.yaml -type f -delete
  while IFS= read -r -d '' shim; do
    if grep -IqF -- "$shared_dir" "$shim"; then
      rm -f -- "$shim"
    fi
  done < <(find "$root" -path '*/node_modules/.bin/*' -type f -print0)
}

prepare_shared() {
  if [[ -f "$shared_dir/.complete" && "$(cat "$shared_dir/.complete")" == "$backend" ]]; then
    echo "Reusing the architecture-independent stage in $shared_dir" >&2
    return
  fi
  rm -rf -- "$shared_dir"
  mkdir -p "$shared_dir/app/apps/desktop" "$shared_dir/wheels"

  echo "Building the workspace..." >&2
  pnpm install --frozen-lockfile --ignore-scripts
  pnpm build
  pnpm runner:binary

  # `pnpm deploy` writes a self-contained tree whose node_modules symlinks stay
  # inside the deployed directory. Placing each service at its repository path
  # keeps the API's `repositoryRoot` (four levels above dist/http) pointing at
  # the payload's app root, so Web assets and the paper worker resolve unchanged.
  # `pnpm deploy --prod` records the workspace as production-only, after which
  # every later pnpm command wants to reconcile and prompts before purging
  # node_modules. CI=true answers that prompt, and the full install afterwards
  # puts the checkout back the way the developer had it.
  echo "Deploying the Node services..." >&2
  for service in api runner; do
    rm -rf -- "$shared_dir/app/services/$service"
    CI=true pnpm deploy --filter "@sciencediscovery/$service" --prod --legacy "$shared_dir/app/services/$service"
  done
  CI=true pnpm install --frozen-lockfile --ignore-scripts

  cp -a apps/desktop/dist "$shared_dir/app/apps/desktop/dist"
  # Runtime URL loaders resolve this repository-level authority from the
  # payload app root; keep it alongside the deployed Node services and skills.
  mkdir -p "$shared_dir/app/config"
  cp config/external-urls.json "$shared_dir/app/config/external-urls.json"
  # The model catalog is not committed; packaging downloads one snapshot so a
  # first `serve` without network still knows context windows, prices and
  # thinking capabilities. The user refreshes it later from Settings.
  echo "Downloading the model catalog snapshot..." >&2
  node scripts/fetch-model-catalog.mjs \
    --output "$shared_dir/app/resources/model-catalog/models-dev.json" >&2
  [[ -s "$shared_dir/app/resources/model-catalog/models-dev.json" ]] \
    || { echo "The model catalog snapshot is missing from the payload." >&2; exit 1; }
  # The control API launches the paper worker by repository-relative path; the
  # optional PDF environment is provisioned into the data directory at runtime.
  mkdir -p "$shared_dir/app/services/paper"
  cp -a services/paper/. "$shared_dir/app/services/paper/"
  rm -rf -- "$shared_dir/app/services/paper/.venv"
  # The skill catalog reads the built-in packages from the repository root, and
  # the API refuses to start when they are missing.
  cp -a skills "$shared_dir/app/skills"

  echo "Building the gateway wheel and the first-launch bootstrap inputs..." >&2
  # The gateway is our own code and ships as a prebuilt wheel; the third-party
  # tree is restored on the user's machine instead.
  uv build --wheel --out-dir "$shared_dir/wheels" services/gateway

  # Export the locked third-party set with hashes. At first launch the
  # launcher feeds this to `uv pip install --require-hashes --index-url`, so
  # the versions stay exactly those of the root uv.lock (resolved through
  # the workspace lock from this member directory) while the
  # download goes through whatever package index the user configured —
  # uv.lock itself records pypi.org URLs and would bypass a mirror.
  # --no-header: the generated header would record this build's command line,
  # including build-machine absolute paths, inside a shipped artifact.
  (cd services/gateway && uv export --frozen --no-dev --no-emit-project --no-header \
    --format requirements.txt -o "$shared_dir/requirements-gateway.txt")

  if [[ "$backend" == jiuwenswarm ]]; then
    # The adapter is our own code too, same treatment as the gateway: a prebuilt
    # wheel plus a locked third-party requirements export, installed per
    # architecture below (its deps include compiled extensions, e.g. uvloop,
    # httptools, pydantic-core).
    echo "Building the adapter wheel..." >&2
    uv build --wheel --out-dir "$shared_dir/wheels" services/adapter
    (cd services/adapter && uv export --frozen --no-dev --no-emit-project --no-header \
      --format requirements.txt -o "$shared_dir/requirements-adapter.txt")
  fi

  uv build --wheel --out-dir "$shared_dir/wheels" services/memory-graph
  (cd services/memory-graph && uv export --frozen --no-dev --no-emit-project --no-header \
    --format requirements.txt -o "$shared_dir/requirements-memory-graph.txt")

  # JiuwenSwarm itself is installed straight from its PyPI release below, per
  # architecture (its dependency closure includes compiled extensions —
  # onnxruntime, faiss-cpu and friends — so it cannot be resolved once here
  # the way the gateway/adapter wheels are; there is also nothing of our own
  # to build a wheel from). No clone, no export: the pinned tag's PyPI publish
  # resolves cleanly with plain version pins, including its own transitive
  # dependency that upstream's lockfile pins from git.

  printf '%s\n' "$backend" > "$shared_dir/.complete"
}

# --------------------------------------------------------------------------
# Architecture-specific assembly.
# --------------------------------------------------------------------------

prune_escaping_symlinks() { # <root>
  local root="$1" link target
  while IFS= read -r -d '' link; do
    target="$(readlink -- "$link")"
    if [[ "$target" == /* ]] || [[ ! -e "$link" ]]; then
      echo "Pruning payload symlink that does not resolve inside the tree: ${link#"$root"/} -> $target" >&2
      rm -f -- "$link"
    fi
  done < <(find "$root" -type l -print0)
}

# pnpm copies the Runner SEA binaries into the API dependency as well as
# the standalone Runner service. Keep both paths and architectures, but
# let tar store byte-identical executables only once.
link_duplicate_runner_binaries() { # <payload app root>
  local app="$1" copy runner arch temporary
  local store="$app/services/api/node_modules/.pnpm"
  [[ -d "$store" ]] || return 0
  while IFS= read -r -d '' copy; do
    arch="$(basename -- "$(dirname -- "$copy")")"
    runner="$app/services/runner/dist/sea/$arch/sciencediscovery-runner"
    [[ -f "$runner" && ! -L "$runner" && ! "$runner" -ef "$copy" ]] || continue
    [[ "$(stat -c %a -- "$runner")" == "$(stat -c %a -- "$copy")" ]] || continue
    cmp -s -- "$runner" "$copy" || continue
    temporary="$(mktemp -- "${copy}.link.XXXXXX")"
    if ln -f -- "$runner" "$temporary"; then
      mv -f -- "$temporary" "$copy"
    else
      rm -f -- "$temporary"
    fi
  done < <(find "$store" -type f -path '*/@sciencediscovery/runner/dist/sea/linux-*/sciencediscovery-runner' -print0)
}

# A runtime downloaded for the wrong platform would only fail at start-up on
# the user's host, so the bundled interpreter's extension modules are checked
# here instead. (Third-party wheels are no longer embedded; first launch
# resolves them natively on the user's machine.)
verify_extension_architecture() { # <python prefix> <expected `file` fragment>
  local site="$1" expected="$2" mismatches
  # -type f skips the versioned .so symlinks CPython ships, which `file`
  # reports as links rather than ELF objects.
  mismatches="$(find "$site" -type f \( -name '*.so' -o -name '*.so.*' \) -print0 \
    | xargs -0 --no-run-if-empty file | grep -v "$expected" || true)"
  if [[ -n "$mismatches" ]]; then
    echo "Bundled Python extensions do not match $architecture:" >&2
    echo "$mismatches" | head -20 >&2
    exit 1
  fi
}

prepare_shared
assert_requirements_clean "$shared_dir/requirements-gateway.txt"
if [[ "$backend" == jiuwenswarm ]]; then
  assert_requirements_clean "$shared_dir/requirements-adapter.txt"
fi
assert_requirements_clean "$shared_dir/requirements-memory-graph.txt"

echo "Assembling the $architecture payload in $output" >&2
rm -rf -- "$output"
mkdir -p "$output"

# Keep the verified archives beside the payload, where the SEA build can also
# reuse the Node download. The payload only needs the extracted runtimes.
runtime_archive_cache="${BINARY_CACHE_DIR:-}"
if [[ "$runtime_archive_cache" != *[![:space:]]* ]]; then
  runtime_archive_cache="$(dirname -- "$output")/.downloads"
fi
BINARY_CACHE_DIR="$runtime_archive_cache" node "$script_dir/fetch-runtime.mjs" \
  --runtime node --arch "$architecture" --output "$output/node-dist"
mkdir -p "$output/node/bin"
cp "$output/node-dist/bin/node" "$output/node/bin/node"
cp "$output/node-dist/LICENSE" "$output/node/LICENSE"
# Only the interpreter is needed; npm and the C++ headers are build-host tools.
rm -rf -- "$output/node-dist"

BINARY_CACHE_DIR="$runtime_archive_cache" node "$script_dir/fetch-runtime.mjs" \
  --runtime python --arch "$architecture" --output "$output/python"
if [[ -e "$output/.downloads" ]]; then
  echo "The runtime download cache must be outside the release payload: $output/.downloads" >&2
  exit 1
fi

mkdir -p "$output/provisioner"
node "$repository_root/scripts/fetch-managed-micromamba.mjs" \
  --arch "$architecture" --output "$output/provisioner/micromamba"
chmod 0755 "$output/provisioner/micromamba"

# -a keeps the executable bits and the pnpm store symlinks intact.
cp -a "$shared_dir/app" "$output/app"
# Drop the @openai/codex vendored native toolchain (~437 MB) before the payload
# checks. pnpm deploy keeps the `.pnpm` store layout here, so the sweep matches
# the codex-package.json content marker and leaves the JS @openai/codex-sdk.
node "$script_dir/sweep-codex-vendor.mjs" "$output/app"
# The API statically imports the shared frontmatter helper; every backend
# payload needs it even when Hyperbot itself is not packaged.
mkdir -p "$output/app/config/hyperbot"
cp -a config/hyperbot/skill-frontmatter.mjs "$output/app/config/hyperbot/"
if [[ "$backend" == hyperbot ]]; then
  cp -a config/hyperbot/. "$output/app/config/hyperbot/"
  # Hyperbot headless must be built on the target architecture: the bundler
  # runs the target Node to install and deploy the server workspace.
  host_machine="$(uname -m)"
  case "$host_machine" in
    amd64|x86_64) host_architecture=x86_64 ;;
    aarch64|arm64) host_architecture=aarch64 ;;
    *) echo "Unsupported host architecture for Hyperbot bundling: $host_machine" >&2; exit 1 ;;
  esac
  if [[ "$architecture" != "$host_architecture" ]]; then
    echo "Hyperbot runtime must be bundled on the target architecture ($architecture); this host is $host_architecture." >&2
    exit 1
  fi
  # Keep the cache outside the artifact directory so CI uploads stay clean.
  hyperbot_cache="$repository_root/dist/.hyperbot-cache"
  mkdir -p "$hyperbot_cache"
  echo "Bundling the Hyperbot headless runtime for linux-$runtime_architecture..." >&2
  node "$script_dir/bundle-payload-hyperbot.mjs" \
    --arch "$architecture" \
    --destination "$output/hyperbot" \
    --cache "$hyperbot_cache" \
    --python "$output/python/bin/python3"
fi
prune_escaping_symlinks "$output/app"
prune_pnpm_build_metadata "$output/app"
link_duplicate_runner_binaries "$output/app"
# The API loads its module graph before listening; fail the build when a
# static relative import points at a file this payload did not stage.
node "$repository_root/scripts/lib/payload-relative-imports.mjs" \
  "$output/app/services/api/dist" "$output/app"
echo "API dist relative imports resolve inside the payload" >&2

# The gateway's dependency tree is not embedded. The payload instead carries
# the inputs the first-launch bootstrap needs: the hash-locked requirements
# export, the prebuilt gateway wheel, and (in the manifest below) the pinned
# uv wheel identity. At run time
# the dependencies land in the interpreter's own site directory of a venv
# built on the bundled CPython — the gateway starts stdio MCP servers through
# the MCP SDK, which forwards only an allow-listed environment, so a
# PYTHONPATH-based layout would break exactly there.
site_packages="python/lib/python3.12/site-packages"
echo "Staging the first-launch bootstrap inputs..." >&2
mkdir -p "$output/bootstrap/wheels"
cp "$shared_dir/requirements-gateway.txt" "$output/bootstrap/requirements-gateway.txt"
cp "$shared_dir"/wheels/sciencediscovery_gateway-*.whl "$output/bootstrap/wheels/"
gateway_wheel_name="$(basename "$(ls "$output"/bootstrap/wheels/sciencediscovery_gateway-*.whl)")"

# A pyvenv.cfg makes site.py treat the prefix as an environment, which disables
# the host user site directory (~/.local/lib/pythonX.Y/site-packages). Omitting
# the `home` key keeps the file relocatable: CPython then derives the prefix
# from the executable, so the payload works at whatever path it is unpacked to.
cat >"$output/python/pyvenv.cfg" <<'PYVENV'
# Isolates the bundled interpreter from host-installed Python packages.
include-system-site-packages = false
PYVENV

case "$architecture" in
  x86_64) verify_extension_architecture "$output/python" "x86-64" ;;
  aarch64) verify_extension_architecture "$output/python" "ARM aarch64" ;;
esac

# JiuwenSwarm and the adapter, embedded (see the file header for why this is a
# flat --target install rather than a venv). --python-platform picks the wheel
# platform, so this also works building aarch64 on an x86_64 host or vice
# versa (requires each dependency to publish a wheel for that platform, which
# is not guaranteed the way a native install would be); it does not need a
# foreign-architecture interpreter to run. --python 3.12 (a version, not a
# path) still has to resolve to *some* local 3.12 interpreter, of the host's
# own architecture, because uv's Requires-Python gate for a local (non-index)
# wheel checks the interpreter it ran with rather than --python-version alone
# — that flag only steers environment-marker evaluation, not this gate.
# install_flat_python <target dir> <requirements file> <wheel glob>...
install_flat_python() { # <target dir> <requirements file> <own-wheel glob> [more wheel globs...]
  local target="$1" requirements="$2" wheel_glob wheels=()
  shift 2
  for wheel_glob in "$@"; do
    wheels+=($(ls $wheel_glob))
  done
  mkdir -p "$target"
  uv pip install --target "$target" --python-platform "$python_platform" --python 3.12 \
    -r "$requirements" "${wheels[@]}"
  # uv records the exact source it installed a *local* (non-index) wheel
  # from — here, our own prebuilt wheel's absolute path under $shared_dir —
  # in that package's dist-info/direct_url.json. Nothing reads it at
  # runtime; left in, it's a build-machine path shipped to every user.
  find "$target" -path '*.dist-info/direct_url.json' -type f -delete
  # Not produced by a --target install of these two projects today, but
  # cheap insurance: any console-script wrapper here has this build's path
  # baked into its shebang and would fail (or worse, silently run some other
  # interpreter) once the payload is extracted somewhere else. The launcher
  # never runs one — it imports each entry point's module directly — so any
  # that did appear are dead weight at best.
  find "$target" -maxdepth 1 -name bin -type d -exec rm -rf -- {} +
  find "$target" -name '__pycache__' -type d -exec rm -rf -- {} + 2>/dev/null || true
}

echo "Installing memory-graph (target: $python_platform)..." >&2
install_flat_python "$output/memory-graph/site-packages" "$shared_dir/requirements-memory-graph.txt" \
  "$shared_dir"'/wheels/sciencediscovery_memory_graph-*.whl'

if [[ "$backend" == jiuwenswarm ]]; then
  echo "Installing the adapter (target: $python_platform)..." >&2
  install_flat_python "$output/adapter/site-packages" "$shared_dir/requirements-adapter.txt" \
    "$shared_dir"'/wheels/sciencediscovery_adapter-*.whl'

  echo "Installing JiuwenSwarm $jiuwenswarm_tag from PyPI (target: $python_platform)..." >&2
  mkdir -p "$output/jiuwenswarm/site-packages"
  uv pip install --target "$output/jiuwenswarm/site-packages" \
    --python-platform "$python_platform" --python 3.12 \
    "workswarm==$jiuwenswarm_pypi_version"
  swarm_wheels="$(mktemp -d)"
  bash "$repository_root/scripts/build-swarm-wheel.sh" "$swarm_wheels" "$jiuwenswarm_tag"
  uv pip install --target "$output/jiuwenswarm/site-packages" --no-deps --reinstall \
    --python-platform "$python_platform" --python 3.12 "$swarm_wheels"/*.whl
  # The wheel is already fully patched; drop its apply receipt (exported by
  # build-swarm-wheel.sh next to the wheel) into site-packages so the apply
  # below recognizes the patched state via the digest short-circuit instead
  # of dying in per-patch reverse checks (later patches rewrite earlier hunks).
  cp "$swarm_wheels/jiuwenswarm-patches-manifest.json" \
    "$output/jiuwenswarm/site-packages/.sciencediscovery-patches.json"
  python3 "$repository_root/scripts/swarm-patches.py" apply "$output/jiuwenswarm/site-packages" "$jiuwenswarm_tag"
  python3 "$repository_root/scripts/swarm-patches.py" verify "$output/jiuwenswarm/site-packages" "$jiuwenswarm_tag"
  find "$output/jiuwenswarm/site-packages" -maxdepth 1 -name bin -type d -exec rm -rf -- {} +
  find "$output/jiuwenswarm/site-packages" -name '__pycache__' -type d -exec rm -rf -- {} + 2>/dev/null || true
fi

micromamba_version="$(node "$repository_root/scripts/fetch-managed-micromamba.mjs" \
  --arch "$architecture" --print-tsv | cut -f1)"
read_version() { # <runtime>
  node "$script_dir/fetch-runtime.mjs" --runtime "$1" --arch "$architecture" --print-json \
    | node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(0, "utf8")).version)'
}
node_version="$(read_version node)"
python_version="$(read_version python)"

# The uv wheel pin for this architecture, from the shared runtimes manifest.
read -r uv_version uv_project uv_wheel_filename uv_wheel_sha256 < <(node -e '
  const manifest = require(process.argv[1]);
  const entry = manifest.uv.architectures[process.argv[2]];
  if (!entry) throw new Error(`uv is not pinned for ${process.argv[2]}`);
  console.log([manifest.uv.version, manifest.uv.project, entry.filename, entry.sha256].join(" "));
' "$script_dir/runtimes.json" "$architecture")

# Build identity for the Linux self-updater. appVersion is the shell package
# version (the release channel compares release.yaml latest_version against it),
# while builtAt and buildDate describe the same instant in UTC and Asia/Shanghai
# so the daily channel does not depend on the build host timezone. Shanghai has
# been UTC+8 without daylight saving since 1991, so a fixed offset is exact.
build_metadata="$(node -e '
  const fs = require("node:fs");
  const packagePath = process.argv[1];
  const pkg = JSON.parse(fs.readFileSync(packagePath, "utf8"));
  const version = typeof pkg.version === "string" ? pkg.version.trim() : "";
  if (!version) {
    console.error(`${packagePath} has no version field`);
    process.exit(1);
  }
  const now = new Date();
  const builtAt = now.toISOString();
  const buildDate = new Date(now.getTime() + 8 * 60 * 60 * 1000)
    .toISOString().slice(0, 10).replace(/-/g, "");
  console.log([version, builtAt, buildDate].join(" "));
' "$repository_root/application/package.json")"
read -r app_version built_at build_date <<<"$build_metadata"
[[ -n "$app_version" && -n "$built_at" && -n "$build_date" ]] \
  || { echo "Could not derive appVersion, builtAt and buildDate for the payload manifest." >&2; exit 1; }

cat >"$output/manifest.json" <<EOF
{
  "formatVersion": 2,
  "product": "sciencediscovery",
  "version": "$version",
  "appVersion": "$app_version",
  "builtAt": "$built_at",
  "buildDate": "$build_date",
  "agentBackend": "$backend",
  "architecture": "$architecture",
  "runtimeArchitecture": "$runtime_architecture",
  "node": { "version": "$node_version", "path": "node/bin/node" },
  "python": {
    "version": "$python_version",
    "path": "python/bin/python3",
    "sitePackages": "$site_packages"
  },
  "micromamba": { "version": "$micromamba_version", "path": "provisioner/micromamba" },
  "app": {
    "root": "app",
    "apiEntry": "app/services/api/dist/server.js",
    "runnerEntry": "app/services/runner/dist/server.js",
    "webDir": "app/apps/desktop/dist"
  },
  "bootstrap": {
    "uv": {
      "version": "$uv_version",
      "project": "$uv_project",
      "wheelFilename": "$uv_wheel_filename",
      "wheelSha256": "$uv_wheel_sha256"
    },
    "requirementsPath": "bootstrap/requirements-gateway.txt",
    "gatewayWheelPath": "bootstrap/wheels/$gateway_wheel_name"
  },
EOF
if [[ "$backend" == jiuwenswarm ]]; then
  cat >>"$output/manifest.json" <<EOF
  "jiuwenswarm": {
    "tag": "$jiuwenswarm_tag",
    "sitePackages": "jiuwenswarm/site-packages",
    "adapterSitePackages": "adapter/site-packages"
  },
EOF
elif [[ "$backend" == hyperbot ]]; then
  cat >>"$output/manifest.json" <<EOF
  "hyperbot": {
    "home": "hyperbot",
    "profile": "app/config/hyperbot/profile.json",
    "identityScript": "hyperbot/scripts/hyperbot-identity.mjs"
  },
EOF
fi
cat >>"$output/manifest.json" <<'EOF'
  "memoryGraph": { "sitePackages": "memory-graph/site-packages" }
}
EOF

# The documented host baseline covers the whole Linux payload, not only Node:
# every bundled ELF and native Python extension must stay at glibc <= 2.28.
echo "Checking the assembled payload for glibc > 2.28 requirements..." >&2
node "$script_dir/check-glibc-baseline.mjs" --root "$output" --max-glibc 2.28

assert_no_build_paths "$output"

echo "Payload assembled: $(du -sh "$output" | cut -f1) in $output" >&2
