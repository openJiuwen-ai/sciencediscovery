#!/usr/bin/env bash
# build-mac.sh — local Mac build gate (macOS adaptation, D3 §4 / D5 §2).
#
# Used by the CI package profile and for local pre-release validation on
# arm64 macOS. Run local builds from a terminal with access to the file tree.
#
# Steps (each gates the next; any failure aborts with exit 1):
#   0. environment preflight  — uv present, python provisioned, mirrors set
#   1. darwin shell unit tests — node --test over application/test
#   2. assemble --platform darwin-arm64 — full payload + its own gates
#      (A1 import smoke / A1b runtime probe / A2 required files / A6 bytecode)
#   3. payload spot checks     — darwin path markers, patch manifest, jw deep
#      file, symlink targets (the B3-2 acceptance items)
#   4. swarm-patches verify    — payload patch chain integrity (f25 lesson)
#   5. electron-builder --mac  — TWO modes (B4-1):
#      default: ad-hoc smoke. mac.identity is PINNED to "-" on the CLI —
#      identity auto-discovery is on by default and would silently pick the
#      real Developer ID certificate from the keychain (W12), which is not
#      what a smoke build means. Asserts Signature=adhoc afterwards.
#      SD_MAC_SIGN=1: full Developer ID sign + notarize chain, SINGLE
#      electron-builder invocation: the afterSign hook (scripts/after-
#      sign-refreeze.cjs) re-snapshots the frozen manifest, re-seals the
#      .app, then notarizes + staples it — all BEFORE electron-builder
#      builds the DMG/zip carriers, so they embed the notarized app AND
#      app-update.yml (PublishManager writes that file in afterPack,
#      which requires dmg/zip targets — the two-stage --prepackaged
#      layout dropped it). This script then notarizes + staples the DMG
#      itself (notarizing a DMG does not notarize the app inside — both
#      need their own ticket, Apple TN3125), and gates on spctl -a -vv.
#   6. perf smoke (opt-in) — launch the packed .app, wait for AGENT-READY,
#      judge shell.log against perf-budget.json (P3-1). SD_PERF_SMOKE=1
#      enables; SD_PERF_SMOKE_ARGS passes gate flags (CI machines pass
#      --hang-only: no local baseline — see perf-smoke-mac.sh header).
#
# Usage:
#   ./build-mac.sh             # full gate, ad-hoc smoke packaging
#   SD_MAC_SIGN=1 ./build-mac.sh   # full gate, signed + notarized release
#   SKIP_EB=1 ./build-mac.sh    # everything except electron-builder (step 5)
#   SD_PERF_SMOKE=1 ./build-mac.sh    # + step 6: perf smoke after packaging
#   SD_PERF_SMOKE=1 SD_PERF_SMOKE_ARGS="--hang-only" ./build-mac.sh   # CI
#
# Signing-mode credentials (kept out of git; naming per the account doc §4):
#   SD_MAC_SIGN=1 requires all of the signing material below; the default
#   (no env) build is ad-hoc and needs NONE of it:
#   SD_MAC_IDENTITY      REQUIRED when SD_MAC_SIGN=1 — signing identity
#                         string (bare certificate name; no default, inject
#                         from the release runner's keychain / CI secret)
#   SD_NOTARY_PROFILE    notarytool keychain profile (default: sd-notary)
#   SD_MAC_P8 + SD_MAC_KEY_ID + SD_MAC_ISSUER_ID
#                         notarize via the p8 API key directly instead of
#                         the keychain profile (paths/ids only, no secrets)
#   SD_MAC_P12 + SD_MAC_P12_PASS
#                         CI / relocated-machine mode: import the p12 into a
#                         TEMPORARY keychain (created on the fly, deleted on
#                         exit, search list restored) instead of using the
#                         login keychain. NOTE: the notary profile does NOT
#                         travel with the p12 — pair this with SD_MAC_P8, or
#                         store the profile on that machine's keychain first.
#
# Preconditions (the script checks and tells you, it does not provision):
#   - repo built: pnpm build ran at the repo root, services/*/dist exist
#     (the SHELL bundle itself is rebuilt automatically by step 1b — W16)
#   - .sciencediscovery-data provisioned ON THIS MACHINE (uv venvs with
#     darwin python): the repo's setup scripts do this; assemble sanity-
#     checks every input before copying.
set -euo pipefail

# --- locate the shell root from this script's own location -------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SHELL_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$SHELL_ROOT/.." && pwd)"
DATA_DIR="$REPO_ROOT/.sciencediscovery-data"
OUT_DIR="$SHELL_ROOT/build/resources"

step() { printf '\n\033[1;36m[build-mac] %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31m[build-mac] FAIL: %s\033[0m\n' "$*" >&2; exit 1; }

# --- 0. environment preflight -----------------------------------------------
step "0. environment preflight"

# Downloads from GitHub releases 502 through some networks; the npmmirror
# mirrors are the verified path (problems W11 — measured both ways).
export ELECTRON_MIRROR="${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}"
export ELECTRON_BUILDER_BINARIES_MIRROR="${ELECTRON_BUILDER_BINARIES_MIRROR:-https://npmmirror.com/mirrors/electron-builder-binaries/}"
echo "mirrors: ELECTRON_MIRROR=$ELECTRON_MIRROR"

command -v node >/dev/null 2>&1 || die "node not found on PATH"
echo "node $(node --version)"

# Headroom, not a fix: the real EMFILE fix is the @electron/osx-sign patch
# (patches/@electron__osx-sign@1.3.3.patch — W15). Upstream's pre-signing
# walkAsync fires unbounded concurrent isbinaryfile probes (each holds a raw
# fd across awaits); on this ~92k-file payload that exceeded even
# kern.maxfilesperproc (10240), so NO ulimit raise can fix it. The patch caps
# the probes at 64. This raise just keeps the soft limit comfortably above
# the residual peak (probe cap + codesign child fds + graceful-fs queues).
ulimit -n 4096 2>/dev/null || true
FD_LIMIT="$(ulimit -n)"
if [ "$FD_LIMIT" -lt 1024 ]; then
  die "file-descriptor limit is $FD_LIMIT — too low for packaging. Run: launchctl limit maxfiles 4096 unlimited (and restart the terminal), then rerun"
fi
echo "fd limit: $FD_LIMIT (headroom; EMFILE fix is the osx-sign patch, W15)"

# assemble takes the payload's base interpreter from the venv's realpath'd
# pyvenv.cfg home — the data dir must have been provisioned with a darwin
# python (uv-managed) on THIS machine. Missing dir = provision first.
[ -f "$DATA_DIR/envs/sd-services/pyvenv.cfg" ] \
  || die "missing $DATA_DIR/envs/sd-services/pyvenv.cfg — provision the data dir on this Mac first (uv venvs with darwin python), then rerun"
echo "data dir OK: $DATA_DIR"

[ -f "$REPO_ROOT/services/api/dist/server.js" ] \
  || die "missing services/api/dist — run the repo build (pnpm build) first, then rerun"
echo "repo build OK"

# --- 1. darwin shell unit tests ---------------------------------------------
step "1. darwin shell unit tests"
( cd "$SHELL_ROOT" && node --experimental-strip-types --no-warnings --test test/*.test.ts ) \
  || die "shell unit tests failed"
echo "unit tests green"

# --- 1b. shell bundle rebuild ------------------------------------------------
# W16: the packaged main.cjs must match the src/ that the payload was
# assembled against. A stale dist/ (shell built before a src change, then
# only assemble rerun) ships a new payload with the OLD path layout baked
# into main.cjs — observed live: basePython "python3" (pre-4fa8098) in the
# bundle vs "bin/python3" in src, so SCIENCE_AGENT_PYTHON_PATH pointed at a
# nonexistent file and start-stack fail-fasted. esbuild rebuilds both
# entries in seconds, so the gate owns the shell build instead of trusting
# the "pnpm build ran first" precondition (which the script cannot verify).
step "1b. shell bundle rebuild (esbuild)"
( cd "$SHELL_ROOT" && node scripts/build.mjs ) \
  || die "shell bundle rebuild failed"
[ -f "$SHELL_ROOT/dist/main.cjs" ] || die "shell rebuild produced no dist/main.cjs"
echo "shell bundle fresh: $(stat -f '%Sm' "$SHELL_ROOT/dist/main.cjs")"

# --- 2. assemble darwin-arm64 payload ---------------------------------------
step "2. assemble --platform darwin-arm64"
( cd "$SHELL_ROOT" && node scripts/assemble-backend.mjs --platform darwin-arm64 ) \
  || die "assemble-backend failed"
[ -f "$OUT_DIR/version.json" ] || die "assemble produced no version.json"

# --- 3. payload spot checks (B3-2 acceptance) --------------------------------
step "3. payload darwin spot checks"

# 3a. darwin path-family markers: POSIX interpreter layout, no win32
# trampolines/DLLs anywhere in the payload python trees.
[ -x "$OUT_DIR/python/bin/python3" ] || die "3a: missing <payload>/python/bin/python3"
[ -d "$OUT_DIR/python/lib" ]          || die "3a: missing <payload>/python/lib (POSIX stdlib layout)"
if find "$OUT_DIR/envs-template" -name "python.exe" -print -quit | grep -q .; then
  die "3a: win32 python.exe found in envs-template — payload is not darwin-shaped"
fi
if find "$OUT_DIR/python" -name "*.dll" -print -quit | grep -q .; then
  die "3a: win32 runtime DLLs found in bundled python — payload is not darwin-shaped"
fi
echo "3a. darwin path markers OK (bin/python3, lib/, no python.exe/.dll)"

# 3b. patch manifest: the jw tree carries the patch-state json assemble's
# required-files gate just verified; restate it here for the log.
[ -f "$OUT_DIR/backend/jw/.sciencediscovery-patches.json" ] \
  || die "3b: missing payload patch manifest (.sciencediscovery-patches.json)"
echo "3b. patch manifest present"

# 3c. jw deep file + venv python symlink targets rewritten to the RELATIVE
# bundled hop (W10: shipped venv symlinks must not point at build paths).
# [D3 P3-4] The venv rails are RETIRED from the payload (assemble 6b deletes
# backend/jw/.venv and envs-template/sd-services after the freeze builds):
# the frozen onedirs are the only Python runtime shipped, and 3d below gates
# exactly those. A venv here means a dual-rail build (SD_JW_FREEZE=0, the
# rollback window) — check its W10 symlink shape only when it ships.
JW_DEEP="$OUT_DIR/backend/jw/jiuwenswarm/common/config.py"
[ -f "$JW_DEEP" ] || die "3c: missing deep jw file: $JW_DEEP"
VENV_CHECKS=0
for venv in "$OUT_DIR/backend/jw/.venv" "$OUT_DIR/envs-template/sd-services"; do
  if [ ! -e "$venv/bin/python" ]; then
    continue   # retired rail (the P3-4 default) — 3d owns the frozen gate
  fi
  VENV_CHECKS=$((VENV_CHECKS + 1))
  target="$(readlink "$venv/bin/python" 2>/dev/null || true)"
  [ -n "$target" ] || die "3c: $venv/bin/python is not a symlink — venv shape changed"
  case "$target" in
    ../*python*) ;;   # relative hop at the bundled interpreter — the W10 fix
    *) die "3c: $venv/bin/python -> $target (not a relative bundled hop — W10 regression?)";;
  esac
done
if [ "$VENV_CHECKS" -gt 0 ]; then
  echo "3c. jw deep file + $VENV_CHECKS venv python symlinks OK (relative bundled hops)"
else
  echo "3c. jw deep file OK (venv rails retired — frozen onedirs are the runtime, 3d gates them)"
fi

# 3c/3d rail coverage [D3 P3-4]: every rail ships exactly ONE Python runtime —
# a venv (pre-D3, or the SD_JW_FREEZE=0 rollback window) or a frozen onedir
# (the P3-4 default). 3c and 3d each check the SHAPE of whichever one is
# present, so a rail carrying NEITHER leaves both of them silent and ships a
# payload that cannot start: the freeze never ran, or its output was lost.
#
# Coverage is asserted PER RAIL, not in aggregate. A half-frozen payload (jw
# frozen, services venv deleted) is exactly as dead as a fully emptied one,
# and a single "any venv? any manifest?" test passes it — the manifest does
# not have to mention a rail, and 3d reads an absent key as "venv rail only"
# without confirming that a venv exists for it.
FROZEN_MANIFEST="$OUT_DIR/frozen-manifest.json"
for rail in jw services; do
  case "$rail" in
    jw)       RAIL_VENV="$OUT_DIR/backend/jw/.venv/bin/python"
              RAIL_FROZEN="$OUT_DIR/backend/jw/frozen/sd-jw/sd-jw/sd-jw" ;;
    services) RAIL_VENV="$OUT_DIR/envs-template/sd-services/bin/python"
              RAIL_FROZEN="$OUT_DIR/envs-template/frozen/sd-services/sd-services/sd-services" ;;
  esac
  [ -e "$RAIL_VENV" ] || [ -f "$RAIL_FROZEN" ] \
    || die "3c/3d: rail '$rail' ships no Python runtime — venv retired ($RAIL_VENV absent) and frozen onedir not built ($RAIL_FROZEN absent)"
done

# 3d. [D3 P3-5] frozen onedir shape: when the frozen rails ship, their
# exes must exist and the integrity manifest must cover them. The mac
# freeze produces Mach-O sd-jw / sd-services (NOT .exe); both rails are
# probed so a half-frozen payload (only jw built) fails LOUD here, on
# the build machine, instead of silently falling back to the venv rail
# — the frozen rail being the default spawn path is the whole point.
if [ -f "$FROZEN_MANIFEST" ]; then
  for key in jw services; do
    if grep -q "\"$key\":" "$FROZEN_MANIFEST"; then
      case "$key" in
        jw)      exe="$OUT_DIR/backend/jw/frozen/sd-jw/sd-jw/sd-jw" ;;
        services) exe="$OUT_DIR/envs-template/frozen/sd-services/sd-services/sd-services" ;;
      esac
      [ -x "$exe" ] || die "3d: frozen rail '$key' in manifest but exe missing: $exe"
      file "$exe" | grep -q "Mach-O" || die "3d: frozen '$key' exe is not Mach-O: $exe"
    else
      echo "3d. frozen rail '$key' absent from manifest (venv rail ships it — asserted above) — OK"
    fi
  done
  echo "3d. frozen onedir shape OK (manifest-covered rails carry Mach-O exes)"
else
  echo "3d. no frozen manifest — rails carry no frozen onedir (pre-D3 or dual-rail); OK"
fi

# [D3 P3-5] codesign --deep timing note (mac full-chain day, see design D3):
# the frozen onedirs are NEW bundle content under Contents/Resources —
# codesign --deep --strict walks them like every other payload tree.
# Two frozen-specific properties matter for the seal:
#   1. the onedirs contain NO symlinks (PyInstaller COLLECT copies flat
#      files), so the W15 "invalid destination for symbolic link" class
#      cannot fire from them;
#   2. the frozen exes are READ-ONLY payloads at runtime — PYTHONDONTWRITEBYTECODE
#      forwarding (W26) is a venv-rail concern only; a frozen exe that
#      wrote __pycache__ next to its _internal would break the seal, and
#      the P1-1 acceptance proved none does (bootstrap's frozen-verify
#      hash check would also catch it post-first-run).

# --- 4. swarm-patches verify (f25 lesson: apply/verify double exit 0) --------
step "4. swarm-patches verify (payload patch chain)"
# Direct swarm-patches.py invocation (same as scripts/jiuwenswarm.mjs does):
# verify <target> <tag> over the PAYLOAD's jw tree, proving the shipped tree
# matches the patch manifest. [D3 P3-4] The venv rails are retired from the
# payload (assemble 6b), so this runs on the BUNDLED base interpreter — the
# same choice assemble's A2b gate made for the identical verify (swarm-patches
# .py is pure stdlib: argparse/hashlib/json/re). A venv here means a dual-rail
# build (SD_JW_FREEZE=0); its python is preferred then, byte-identical to the
# pre-retirement behaviour.
JW_VENV_PY="$OUT_DIR/backend/jw/.venv/bin/python"
BASE_PY="$OUT_DIR/python/bin/python3"
JW_TAG="${JIUWENSWARM_TAG:-workswarm0.2.6}"
if [ -e "$JW_VENV_PY" ]; then
  VERIFY_PY="$JW_VENV_PY"
elif [ -e "$BASE_PY" ]; then
  VERIFY_PY="$BASE_PY"
else
  die "no python for the patch verify: neither $JW_VENV_PY (retired rail) nor $BASE_PY (bundled base) exists"
fi
"$VERIFY_PY" "$REPO_ROOT/scripts/swarm-patches.py" verify "$OUT_DIR/backend/jw" "$JW_TAG" \
  || die "swarm-patches verify failed on the payload jw tree"
echo "patch chain verify OK (tag=$JW_TAG, python=$(basename "$VERIFY_PY"))"

# --- 5. electron-builder packaging (B3-3 smoke / B4-1 sign+notarize) --------
step "5. electron-builder --mac"
if [ "${SKIP_EB:-0}" = "1" ]; then
  echo "SKIP_EB=1 — skipping electron-builder (gate reduced to payload checks)"
else
  # --- 5a. resolve the signing mode ----------------------------------------
  # Default is ad-hoc SMOKE. Identity auto-discovery (CSC_IDENTITY_AUTO_DISCOVERY,
  # on by default) would silently pick the real Developer ID certificate now
  # living in the login keychain (W12) — so ad-hoc is PINNED via the CLI
  # dot-config override; setting CSC_NAME=- instead would NOT work (env var
  # is consumed by the inner findIdentity, which misses "-" and falls through
  # to reportError → signing silently skipped; qualifier "-" is only honored
  # from mac.identity — verified against app-builder-lib@26.15.3 sources).
  # NOTE: 26.15.3 REJECTS a "Developer ID Application:" prefix in
  # mac.identity ("Please remove prefix ... appropriate certificate will be
  # chosen automatically" — first SD_MAC_SIGN=1 run, 2026-11-12). The bare
  # cert name (e.g. "Haowen Zhong (UGV44NUA6W)") is what findIdentity matches.
  # Review F2/F5: NO personal default — the signing identity MUST be injected
  # (SD_MAC_IDENTITY env, e.g. from a CI secret or the release runner's
  # keychain) so an "official" build can never silently sign as an
  # individual contributor's certificate. The requirement is enforced INSIDE
  # the SD_MAC_SIGN=1 branch only: ad-hoc smoke builds (the default) and
  # build-mac-from-scratch.sh never need an identity and must keep running
  # without any SD_MAC_* env.
  SD_MAC_IDENTITY="${SD_MAC_IDENTITY:-}"
  SD_NOTARY_PROFILE="${SD_NOTARY_PROFILE:-sd-notary}"

  # --- 5b. temporary-keychain lifecycle (CI / relocated machine mode) --------
  # Trap-based cleanup: delete the keychain and restore the search list no
  # matter how the script exits (AppleDeveloper账号.md §4 discipline: p12
  # material lives in a throwaway keychain, never persisted in the login one).
  TEMP_KEYCHAIN=""
  TEMP_KEYCHAIN_SAVED_ARGS=()
  restore_temp_keychain() {
    if [ -n "$TEMP_KEYCHAIN" ]; then
      security delete-keychain "$TEMP_KEYCHAIN" >/dev/null 2>&1 || true
      if [ "${#TEMP_KEYCHAIN_SAVED_ARGS[@]}" -gt 0 ]; then
        security list-keychain -d user -s "${TEMP_KEYCHAIN_SAVED_ARGS[@]}" >/dev/null 2>&1 || true
      fi
    fi
  }
  trap restore_temp_keychain EXIT

  if [ "${SD_MAC_SIGN:-0}" = "1" ]; then
    # A signed build must never carry the `-unsigned` marker, so overwrite any
    # value that leaked in from the caller's environment: electron-builder reads
    # it from the environment, not from a config file, so an exported variable in
    # the shell would silently rename a notarized release. It has to be an
    # EMPTY STRING rather than `unset`: electron-builder interpolates
    # ${env.SD_MAC_UNSIGNED_SUFFIX} unconditionally, and app-builder-lib's
    # expandMacro() throws ERR_ELECTRON_BUILDER_ENV_NOT_DEFINED when
    # process.env[name] is null/undefined — an empty string is defined and
    # expands to nothing, which is why the release keeps its plain name.
    export SD_MAC_UNSIGNED_SUFFIX=""
    # Full signed release. The .app's sign → manifest re-snapshot → re-seal
    # → notarize → staple chain runs INSIDE the afterSign hook (scripts/
    # after-sign-refreeze.cjs), so electron-builder's DMG/zip carriers embed
    # the notarized app AND app-update.yml (written by PublishManager in
    # afterPack — requires dmg/zip targets, which the single-stage `--mac`
    # invocation provides). The DMG itself is signed by dmg.sign:true; its
    # notarization ticket + staple happen in 5e (TN3125: DMG and app
    # tickets are separate).
    # Review F2/F5: the identity requirement lives HERE — only the signed
    # release needs it. Ad-hoc smoke builds never read SD_MAC_IDENTITY.
    if [ -z "$SD_MAC_IDENTITY" ]; then
      die "SD_MAC_SIGN=1 requires SD_MAC_IDENTITY (bare certificate name, no 'Developer ID Application:' prefix) — inject it from the release runner's keychain or CI secret; there is deliberately no default"
    fi
    case "$SD_MAC_IDENTITY" in
      "Developer ID Application:"*|"Developer ID Installer:"*) \
        die "SD_MAC_IDENTITY must be the bare certificate name (26.15.3 rejects the 'Developer ID Application:' prefix): $SD_MAC_IDENTITY" ;;
    esac
    unset CSC_NAME || true
    unset CSC_KEYCHAIN || true
    if [ -n "${SD_MAC_P12:-}" ]; then
      # CI/relocation mode: import the p12 into a throwaway keychain.
      [ -f "$SD_MAC_P12" ] || die "SD_MAC_P12 set but file not found: $SD_MAC_P12"
      [ -n "${SD_MAC_P12_PASS:-}" ] || die "SD_MAC_P12 set but SD_MAC_P12_PASS missing"
      TEMP_KEYCHAIN="build-sd-$$.keychain"
      # save the WHOLE search list (multi-keychain setups) and restore it
      # verbatim. macOS ships bash 3.2 — no mapfile; read into a plain string
      # and let word-splitting do its thing inside the quoted-array expansion.
      KEYCHAIN_SAVED_STR="$(security list-keychain -d user | tr -d ' "')"
      TEMP_KEYCHAIN_SAVED_ARGS=($KEYCHAIN_SAVED_STR)
      security create-keychain -p "$SD_MAC_P12_PASS" "$TEMP_KEYCHAIN" \
        || die "failed to create temporary keychain $TEMP_KEYCHAIN"
      # Issue #2304: `security create-keychain` gives the keychain macOS's
      # default `lock-on-sleep timeout=300s`. The DMG is signed by dmg.sign
      # only AFTER the afterSign re-seal, notarization and staple — 16-25 min
      # later — and on a headless runner a locked keychain makes codesign
      # wait instead of failing, until the job cap kills it. electron-builder
      # cannot fix this for us: CSC_KEYCHAIN is exported below, so it reuses
      # THIS keychain instead of running its own unlock/set-keychain-settings.
      security set-keychain-settings "$TEMP_KEYCHAIN" \
        || die "failed to disable the auto-lock on $TEMP_KEYCHAIN"
      security unlock-keychain -p "$SD_MAC_P12_PASS" "$TEMP_KEYCHAIN" \
        || die "failed to unlock $TEMP_KEYCHAIN"
      security import "$SD_MAC_P12" -k "$TEMP_KEYCHAIN" -P "$SD_MAC_P12_PASS" \
        -T /usr/bin/codesign -T /usr/bin/security \
        || die "failed to import p12 into $TEMP_KEYCHAIN"
      # order matters: keychain-name LAST (account doc §4 template)
      security set-key-partition-list -S apple-tool:,apple:,codesign: \
        -s -k "$SD_MAC_P12_PASS" "$TEMP_KEYCHAIN" >/dev/null \
        || die "failed to set-key-partition-list on $TEMP_KEYCHAIN"
      security list-keychain -d user -s "$TEMP_KEYCHAIN" ${TEMP_KEYCHAIN_SAVED_ARGS[@]+"${TEMP_KEYCHAIN_SAVED_ARGS[@]}"} \
        || die "failed to add $TEMP_KEYCHAIN to the keychain search list"
      export CSC_KEYCHAIN="$TEMP_KEYCHAIN"
      export CSC_NAME="$SD_MAC_IDENTITY"
      echo "CI mode: temporary keychain $TEMP_KEYCHAIN imported (auto-deleted on exit)"
    else
      # This-machine mode: identity lives in the login keychain (B0-1); the
      # yml-level identity pin is handled by the CLI dot-config below.
      export CSC_NAME="$SD_MAC_IDENTITY"
    fi

    # Notarization credentials for the .app (electron-builder native path):
    # APPLE_KEYCHAIN_PROFILE matches getNotarizeOptions() priority — Apple ID
    # group > API key group > keychain profile. Clear the higher-priority
    # groups so a stale env can't hijack the mode (they'd also throw on
    # partial sets).
    unset APPLE_ID APPLE_APP_SPECIFIC_PASSWORD APPLE_TEAM_ID || true
    unset APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER || true
    if [ -n "${SD_MAC_P8:-}" ]; then
      [ -f "$SD_MAC_P8" ] || die "SD_MAC_P8 set but file not found: $SD_MAC_P8"
      [ -n "${SD_MAC_KEY_ID:-}" ] || die "SD_MAC_P8 set but SD_MAC_KEY_ID missing"
      [ -n "${SD_MAC_ISSUER_ID:-}" ] || die "SD_MAC_P8 set but SD_MAC_ISSUER_ID missing"
      export APPLE_API_KEY="$SD_MAC_P8"
      export APPLE_API_KEY_ID="$SD_MAC_KEY_ID"
      export APPLE_API_ISSUER="$SD_MAC_ISSUER_ID"
      echo "notary credentials: p8 API key ($SD_MAC_KEY_ID)"
    else
      export APPLE_KEYCHAIN_PROFILE="$SD_NOTARY_PROFILE"
      # Fail fast if the profile is missing (Agent-sandboxed probes can't see
      # keychain items, but the user terminal runs this — a hard die with the
      # recovery path is the honest gate here).
      if ! xcrun notarytool history --keychain-profile "$SD_NOTARY_PROFILE" >/dev/null 2>"$SHELL_ROOT/.notarytool-probe.err"; then
        cat "$SHELL_ROOT/.notarytool-probe.err" >&2 || true
        rm -f "$SHELL_ROOT/.notarytool-probe.err"
        die "notarytool profile '$SD_NOTARY_PROFILE' not usable — store it first:
  xcrun notarytool store-credentials $SD_NOTARY_PROFILE --key <p8> --key-id <key-id> --issuer <issuer-id>
(notary credentials doc lives outside this repo)"
      fi
      rm -f "$SHELL_ROOT/.notarytool-probe.err"
      echo "notary credentials: keychain profile $SD_NOTARY_PROFILE"
    fi

    # [P1-fix, review round 3] SINGLE-STAGE packaging (sign mode). The
    # two-stage `--mac dir` + `--prepackaged` layout dropped
    # app-update.yml (stage 1's afterPack sees targets:[] so PublishManager
    # returns without writing; stage 2's doPack returns early on
    # prepackaged and never emits afterPack) — the signed zip would carry
    # no embedded publish config and auto-update would break. The single
    # `--mac` invocation builds dmg+zip; the afterSign hook (afterSign-
    # refreeze.cjs) notarizes + staples the .app BEFORE the carriers are
    # built (macPackager.pack() runs doSignAfterPack → then
    # packageInDistributableFormat), so they still embed the notarized app.
    EB_ARGS=(--config.mac.identity="$SD_MAC_IDENTITY")
    # [F14] wipe THIS version's stale carriers before spending 10-40 min in
    # the notary: a previous failed run leaves a same-version DMG/zip/yml in
    # release/ (the dir is not wiped between runs), and the version-pinned
    # discovery below would then mistake a half-dead earlier artifact for
    # this build's output. Also remove the hook's notary zip (its rm runs
    # only on the success path) and the pre-packaged .app dir itself.
    APP_VERSION_EARLY="$(node -p "require('$SHELL_ROOT/package.json').version")"
    rm -f "$SHELL_ROOT"/release/*-"${APP_VERSION_EARLY}"-*.dmg \
          "$SHELL_ROOT"/release/*-"${APP_VERSION_EARLY}"-mac-*.zip \
          "$SHELL_ROOT"/release/*-"${APP_VERSION_EARLY}"-mac-*.zip.blockmap \
          "$SHELL_ROOT"/release/*-"${APP_VERSION_EARLY}"-mac-*.blockmap \
          "$SHELL_ROOT/release/latest-mac.yml" \
          "$SHELL_ROOT/release/sd-notary-app.zip"
    rm -rf "$SHELL_ROOT/release/mac-arm64"
    unset APP_VERSION_EARLY
  else
    # Ad-hoc smoke: pin identity to "-" so auto-discovery can't pick the
    # real certificate (W12). Asserts Signature=adhoc after packaging.
    unset CSC_NAME CSC_KEYCHAIN || true
    unset APPLE_ID APPLE_APP_SPECIFIC_PASSWORD APPLE_TEAM_ID || true
    unset APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER APPLE_KEYCHAIN_PROFILE || true
    # Mark the artifact as not-for-distribution. Both modes otherwise emit the
    # same `${version}-mac-${arch}` name, so an ad-hoc build cannot be told
    # from the signed release once downloaded — and this is the one Gatekeeper
    # rejects. electron-builder reads it via ${env.SD_MAC_UNSIGNED_SUFFIX} in
    # electron-builder.yml's mac.artifactName.
    export SD_MAC_UNSIGNED_SUFFIX="-unsigned"
    EB_ARGS=(--mac --config.mac.identity=-)
    # The signed branch wipes this version's carriers before notarizing; this
    # branch must do the same for its own, or the version-pinned discovery
    # below sees two DMGs and dies. Only the `-unsigned` carriers are ours: a
    # signed DMG from an earlier run belongs to a release build, not to this
    # verification one, and deleting it would throw away a notarized artifact.
    APP_VERSION_ADHOC="$(node -p "require('$SHELL_ROOT/package.json').version")"
    rm -f "$SHELL_ROOT"/release/*-"${APP_VERSION_ADHOC}"-*-unsigned.dmg \
          "$SHELL_ROOT"/release/*-"${APP_VERSION_ADHOC}"-*-unsigned.zip \
          "$SHELL_ROOT"/release/*-"${APP_VERSION_ADHOC}"-*-unsigned.zip.blockmap \
          "$SHELL_ROOT/release/latest-mac.yml"
    rm -rf "$SHELL_ROOT/release/mac-arm64"
    unset APP_VERSION_ADHOC
  fi

  ( cd "$SHELL_ROOT" && npx electron-builder "${EB_ARGS[@]}" --publish never ) \
    || die "electron-builder --mac failed"

  # --- 5b-bis. version-pinned artifact discovery (review F11) ----------------
  # A glob over release/ can pick up STALE artifacts from earlier builds
  # (the dir is not wiped between runs) — an older DMG/zip would then be
  # signed, notarized and listed as "the" release. Pin the discovery to
  # THIS build's version from package.json and assert exactly one match.
  # [P1-fix] Both modes are single-stage now: the DMG/zip carriers were
  # built by the same electron-builder invocation (from the .app the
  # afterSign hook already notarized + stapled).
  APP_VERSION="$(node -p "require('$SHELL_ROOT/package.json').version")"
  [ -n "$APP_VERSION" ] || die "could not read version from $SHELL_ROOT/package.json"
  APP="$SHELL_ROOT/release/mac-arm64/ScienceDiscovery.app"
  [ -d "$APP" ] || die "no packed .app at $APP"
  # macOS ships bash 3.2 — no mapfile; find|grep into newline-split strings,
  # count with wc, index with sed (same style as the keychain list above).
  #
  # The version pin is not enough on its own once the two modes emit different
  # names: a leftover signed DMG from an earlier release build would still
  # match `*-VERSION-*.dmg` during an ad-hoc run, and this script would then
  # assert ad-hoc signing on a notarized artifact. Match the suffix this mode
  # actually produces, so a stale carrier of the OTHER mode can never be
  # mistaken for this build's output.
  if [ "${SD_MAC_SIGN:-0}" = "1" ]; then
    DMG_GLOB="*-${APP_VERSION}-mac-*.dmg"
    # Exclude the ad-hoc carriers: this mode's name has no suffix, so the glob
    # above also matches `-unsigned.dmg` and would report two candidates.
    EXCLUDE_UNSIGNED=1
  else
    DMG_GLOB="*-${APP_VERSION}-mac-*-unsigned.dmg"
    EXCLUDE_UNSIGNED=0
  fi
  ZIP_GLOB="${DMG_GLOB%.dmg}.zip"
  if [ "$EXCLUDE_UNSIGNED" = "1" ]; then
    DMG_LIST="$(find "$SHELL_ROOT/release" -maxdepth 1 -name "$DMG_GLOB" 2>/dev/null | grep -v -- '-unsigned\.' || true)"
  else
    DMG_LIST="$(find "$SHELL_ROOT/release" -maxdepth 1 -name "$DMG_GLOB" 2>/dev/null || true)"
  fi
  DMG_COUNT="$(printf '%s' "$DMG_LIST" | grep -c . || true)"
  [ "$DMG_COUNT" = "1" ] \
    || die "expected exactly 1 DMG matching ${DMG_GLOB}, found ${DMG_COUNT}:
$DMG_LIST"
  DMG="$(printf '%s\n' "$DMG_LIST" | sed -n '1p')"
  if [ "$EXCLUDE_UNSIGNED" = "1" ]; then
    ZIP_LIST="$(find "$SHELL_ROOT/release" -maxdepth 1 -name "$ZIP_GLOB" 2>/dev/null | grep -v -- '-unsigned\.' | grep -v '\.blockmap$' || true)"
  else
    ZIP_LIST="$(find "$SHELL_ROOT/release" -maxdepth 1 -name "$ZIP_GLOB" 2>/dev/null | grep -v '\.blockmap$' || true)"
  fi
  ZIP_COUNT="$(printf '%s' "$ZIP_LIST" | grep -c . || true)"
  [ "$ZIP_COUNT" = "1" ] \
    || die "expected exactly 1 zip matching ${ZIP_GLOB}, found ${ZIP_COUNT}:
$ZIP_LIST"
  ZIP="$(printf '%s\n' "$ZIP_LIST" | sed -n '1p')"
  [ -s "$DMG" ] && [ -s "$ZIP" ] || die "expected a non-empty DMG and ZIP"
  echo "artifacts: $(basename "$DMG"), $(basename "$ZIP")"

  # --- 5c. signature assertion (both modes gate here) -----------------------
  codesign --verify --deep --strict --verbose=2 "$APP" 2>&1 \
    || die "codesign verify failed on the packed .app"
  SIGN_INFO="$(codesign -dv --verbose=2 "$APP" 2>&1 || true)"
  if [ "${SD_MAC_SIGN:-0}" = "1" ]; then
    # Authority must carry the Developer ID Application chain AND match the
    # exact identity requested (SD_MAC_IDENTITY) — a different signer would
    # fail the "migration-period dual-signer" rule (D4 §4) upstream anyway.
    printf '%s\n' "$SIGN_INFO" | grep -q '^Authority=Developer ID Application' \
      || die ".app is not Developer ID-signed — expected Authority=Developer ID Application, got:
$SIGN_INFO"
    printf '%s\n' "$SIGN_INFO" | grep -q "Authority=.*$SD_MAC_IDENTITY" \
      || die ".app signed by a different identity than requested:
  requested: $SD_MAC_IDENTITY
$SIGN_INFO"
    printf '%s\n' "$SIGN_INFO" | grep -q '^TeamIdentifier=.\+' \
      || die ".app TeamIdentifier is empty:
$SIGN_INFO"
    echo "codesign verify OK (Developer ID + hardened runtime, identity match)"
  else
    printf '%s\n' "$SIGN_INFO" | grep -q '^Signature=adhoc' \
      || die ".app is NOT ad-hoc signed — identity pin failed (W12 regression?):
$SIGN_INFO"
    echo "codesign verify OK (ad-hoc pinned)"
  fi

  # --- 5c'. frozen-manifest re-snapshot assertion -----------------------------
  # [F1-fix] electron-builder's afterSign hook (scripts/after-sign-refreeze.cjs)
  # re-snapshots frozen-manifest.json against the SIGNED tree and re-seals the
  # bundle. This gate verifies the packed .app carries the post-sign
  # manifest — comparing EVERY entry against the staged pre-sign manifest
  # (review F4: a single-entry probe cannot catch an interrupted walk):
  #   - every staged entry present in the .app manifest (nothing lost)
  #   - every MACH-O ENTRY's hash differs (the per-file sign pass rewrote it)
  #   - every non-Mach-O entry's hash is IDENTICAL (signing never touches it)
  # [F3 round 2] BOTH modes gate here: the ad-hoc per-file pass rewrites the
  # frozen Mach-O too (signIgnore no longer skips them), so an ad-hoc build
  # with the assemble-time manifest reddens every first launch of the smoke
  # profile just the same.
  # [P2-fix, review round 3] The gate is keyed on the MANIFEST's presence,
  # matching step 3d and the hook itself: a payload with no frozen onedirs
  # (pre-D3 / dual-rail shapes) prints the skip line and passes — the three
  # sites must agree, never one dying where its siblings tolerate.
  # A stale pre-sign manifest here means the hook did not run (unwired) or
  # its rewrite was lost: every first launch on this payload would fail
  # "frozen integrity: FAILED".
  APP_MANIFEST="$APP/Contents/Resources/frozen-manifest.json"
  if [ -f "$APP_MANIFEST" ]; then
    node -e '
      const staged = require(process.argv[1] + "/frozen-manifest.json");
      const packed = require(process.argv[2]);
      if (packed.files.length !== staged.files.length) {
        console.error("5c\x27: entry count " + packed.files.length + " != staged " + staged.files.length + " — the re-snapshot walk was interrupted");
        process.exit(1);
      }
      const stagedBy = new Map(staged.files.map(f => [f.path, f]));
      let changed = 0, identical = 0;
      for (const pf of packed.files) {
        const sf = stagedBy.get(pf.path);
        if (!sf) { console.error("5c\x27: unknown entry " + pf.path); process.exit(1); }
        if (sf.sha256 === pf.sha256) { identical++; }
        else { changed++; }
      }
      // WHAT THIS GATE ACTUALLY ENFORCES (review P3, round 3 — the claim
      // matches the check): entry count matches, at least one entry was
      // re-signed (hash changed), and no entry disappeared. It does NOT
      // classify by file type — a changed data file counts as "changed"
      // and an unchanged Mach-O counts as "identical"; the per-type
      // invariants live in the afterSign hook\x27s own self-check and in
      // the first-launch frozen-verify (which hashes every file).
      if (changed === 0) {
        console.error("5c\x27: ZERO entries changed — the .app manifest is still the pre-sign staged one; the afterSign re-snapshot did not take (hook unwired or its write was lost)");
        process.exit(1);
      }
      console.log("5c\x27. frozen manifest re-snapshotted post-sign: " + changed + " changed entries, " + identical + " identical entries, " + packed.files.length + " total (afterSign hook took)");
    ' "$SHELL_ROOT/build/resources" "$APP_MANIFEST" \
      || die "5c' failed"
  else
    echo "5c'. no frozen-manifest.json in the packed .app — rails carry no frozen onedir (pre-D3 / dual-rail); OK"
  fi

  # --- 5c". .app notarization gate (sign mode only) --------------------------
  # [P1-fix, review round 3] The .app's notarize + staple ran INSIDE the
  # afterSign hook (after the re-snapshot + re-seal), so the DMG/zip
  # carriers built afterwards embed the notarized bytes. This gate
  # validates that ticket: the staple lives INSIDE the .app, and the
  # DMG/zip artifacts were built from those exact bytes — post-hoc
  # patching cannot repair a stale carrier, so a failed validation is a
  # hard die, never a silent local re-staple.
  if [ "${SD_MAC_SIGN:-0}" = "1" ]; then
    xcrun stapler validate "$APP" 2>/dev/null \
      || die ".app notarization staple missing/invalid — the afterSign hook's notary submission failed or its staple was lost; check the build log above for notarytool output, rerun the gate after fixing the cause
  xcrun notarytool log <submission-id> --keychain-profile $SD_NOTARY_PROFILE
(a rebuild fixes the carriers; a hand re-staple would leave stale bytes inside DMG/zip)"
    echo "5c\". .app notarized + staple validated (afterSign hook chain took)"
  fi

  # --- 5c''''. embedded app-update.yml gate (both modes) ---------------------
  # [P1-fix, review round 3] The signed zip is the electron-updater
  # carrier and updater.ts reads its config from the app's EMBEDDED
  # app-update.yml — PublishManager writes that file in afterPack only
  # when the target list contains dmg/zip. The abandoned two-stage
  # layout (stage 1 --mac dir + stage 2 --prepackaged) never wrote it
  # (empty targets → early return; prepackaged → doPack returns before
  # afterPack) and the 5f gate (latest-mac.yml) could not catch that.
  # This gate checks the source .app here; 5e'' re-checks the copy inside
  # the zip and the DMG.
  APP_UPDATE_YML="$APP/Contents/Resources/app-update.yml"
  [ -f "$APP_UPDATE_YML" ] \
    || die "5c'''': $APP_UPDATE_YML missing — PublishManager did not write the embedded publish config (was this built with --mac dir / --prepackaged? the updater has no source to read; updater.ts reads exactly this file)"
  grep -q "provider: github" "$APP_UPDATE_YML" \
    || die "5c'''': app-update.yml does not carry the github publish provider:
$(cat "$APP_UPDATE_YML")"
  echo "5c''''. app-update.yml present in the .app (updater source OK)"

  # --- 5d. DMG/zip carrier content gate (both modes) ------------------------
  # [P1-fix, review round 3] The carriers must embed the app that passed
  # 5c'/5c" — same manifest, same app-update.yml, and in sign mode the
  # same staple. The zip is the updater's differential-download source
  # and the DMG is the install path; a carrier built from a different
  # (stale or pre-notarization) .app breaks update + install silently.
  # zip -T only tests archive integrity; unpack the ScienceDiscovery.app
  # entry and compare its frozen-manifest.json + app-update.yml against
  # the source .app (a full byte-compare of 500MB+ is needlessly slow —
  # the two config files are the load-bearing bytes this gate protects).
  CARRIER_TMP="$(mktemp -d)"
  # Both this trap and restore_temp_keychain must run at EXIT — a plain
  # `trap ... EXIT` here would SILENTLY REPLACE the keychain-restore trap
  # (bash keeps one handler per signal). Chain them: append the temp-dir
  # cleanup ahead of the existing handler (shellcheck disable=SC2064 —
  # the trap body needs the value now, not at exit). MOUNT_POINT joins
  # the chain when 5d-bis creates it (an attach failure would otherwise
  # leave the empty mktemp dir behind — review F16).
  # shellcheck disable=SC2064
  trap "rm -rf '$CARRIER_TMP'; restore_temp_keychain" EXIT
  ditto -x -k "$ZIP" "$CARRIER_TMP/zip" >/dev/null 2>&1 \
    || die "5d: could not unpack the zip carrier: $ZIP"
  ZIP_APP="$CARRIER_TMP/zip/ScienceDiscovery.app"
  [ -d "$ZIP_APP" ] || die "5d: the zip carrier embeds no ScienceDiscovery.app"
  if [ -f "$APP_MANIFEST" ]; then
    [ -f "$ZIP_APP/Contents/Resources/frozen-manifest.json" ] \
      || die "5d: the zip carrier's .app is missing frozen-manifest.json (built from a stale/pre-assemble app?)"
    cmp -s "$APP_MANIFEST" "$ZIP_APP/Contents/Resources/frozen-manifest.json" \
      || die "5d: the zip carrier's frozen-manifest.json differs from the packed .app — the carriers do not embed the gated app"
  fi
  cmp -s "$APP_UPDATE_YML" "$ZIP_APP/Contents/Resources/app-update.yml" \
    || die "5d: the zip carrier's app-update.yml differs from the packed .app (P1 regression is back — carriers built from a different app)"
  # [review round 5, HongyeZhou Optional 2] the zip is the updater's
  # differential-download source — its embedded .app must carry the SAME
  # notarization ticket the source .app got (5c" validated that one; the
  # manifest compare above cannot see the staple, which is stamped after
  # the manifest is rewritten). A ticketless .app inside the zip would
  # pass everything else and break offline first-launch Gatekeeper for
  # updater-installed copies.
  if [ "${SD_MAC_SIGN:-0}" = "1" ]; then
    xcrun stapler validate "$ZIP_APP" >/dev/null 2>&1 \
      || die "5d: the zip carrier's .app staple missing/invalid — the updater's source ships without a ticket; do NOT hand-fix, rerun the gate (a rebuild fixes the zip)"
  fi
  echo "5d. zip carrier embeds the gated .app (manifest + app-update.yml match)"

  # --- 5d-bis. DMG carrier content gate --------------------------------------
  # Same story as 5d, on the DMG: mount read-only, compare the manifest
  # + app-update.yml of the embedded .app, unmount. In sign mode 5e will
  # additionally re-validate the staple on the DMG-mounted copy.
  # [P1-fix round 4, zhaozhaozz] a custom -mountpoint must exist before
  # attach — DiskArbitration only auto-creates a mount point when none is
  # supplied (DAMount.c); a nonexistent path can fail the attach on some
  # OS versions even though this Mac's diskarbitrationd creates it. The
  # repo's own DMG gates (perf-install-gate-mac.sh) mktemp -d first; do
  # the same. [F16] the dir joins the chained EXIT trap via MNT_GUARD so
  # an attach failure cannot leave it behind; the inline path still
  # detaches + removes on the normal route (detach must precede rm).
  MOUNT_POINT="$(mktemp -d /tmp/sd-dmg-gate.XXXXXX)"
  # shellcheck disable=SC2064
  trap "rm -rf '$CARRIER_TMP' '${MOUNT_POINT:-}'; restore_temp_keychain" EXIT
  hdiutil attach -readonly -nobrowse -mountpoint "$MOUNT_POINT" "$DMG" >/dev/null 2>&1 \
    || die "5d-bis: could not mount the DMG: $DMG"
  DMG_APP="$MOUNT_POINT/ScienceDiscovery.app"
  [ -d "$DMG_APP" ] || { hdiutil detach "$MOUNT_POINT" >/dev/null 2>&1 || true; die "5d-bis: the DMG embeds no ScienceDiscovery.app"; }
  DMG_GATE_OK=1
  if [ -f "$APP_MANIFEST" ]; then
    [ -f "$DMG_APP/Contents/Resources/frozen-manifest.json" ] \
      || { DMG_GATE_OK=0; echo "5d-bis: DMG .app missing frozen-manifest.json" >&2; }
    cmp -s "$APP_MANIFEST" "$DMG_APP/Contents/Resources/frozen-manifest.json" \
      || { DMG_GATE_OK=0; echo "5d-bis: DMG .app frozen-manifest.json differs" >&2; }
  fi
  cmp -s "$APP_UPDATE_YML" "$DMG_APP/Contents/Resources/app-update.yml" \
    || { DMG_GATE_OK=0; echo "5d-bis: DMG .app app-update.yml differs (P1 regression)" >&2; }
  if [ "${SD_MAC_SIGN:-0}" = "1" ]; then
    # [P1-fix] the stapled ticket must ride into the DMG — validate it on
    # the mounted copy (the staple is a Mach-O blob inside the .app, the
    # compare above cannot see it).
    xcrun stapler validate "$DMG_APP" >/dev/null 2>&1 \
      || { DMG_GATE_OK=0; echo "5d-bis: DMG .app staple invalid (carrier built from a pre-notarization app)" >&2; }
  fi
  hdiutil detach "$MOUNT_POINT" >/dev/null 2>&1 || true
  rm -rf "$MOUNT_POINT"
  [ "$DMG_GATE_OK" = "1" ] \
    || die "5d-bis: the DMG carrier does not embed the gated .app — see the lines above; the carriers were built from a different app than the one 5c'/5c\" gated"
  echo "5d-bis. DMG carrier embeds the gated .app"

  # --- 5e. DMG notarization + Gatekeeper gate (sign mode only) --------------
  if [ "${SD_MAC_SIGN:-0}" = "1" ]; then
    # The DMG carries its own ticket (TN3125: stapling the DMG does NOT cover
    # the app inside; the app inside was already notarized+stapled by the
    # afterSign hook, gated in 5c" and re-validated inside the DMG in 5d-bis).
    # notarytool accepts the DMG bundle directly; submit then staple the DMG.
    if [ -n "${SD_MAC_P8:-}" ]; then
      xcrun notarytool submit "$DMG" --key "$SD_MAC_P8" \
        --key-id "$SD_MAC_KEY_ID" --issuer "$SD_MAC_ISSUER_ID" --wait \
        || die "notarytool submit (DMG) failed"
    else
      xcrun notarytool submit "$DMG" --keychain-profile "$SD_NOTARY_PROFILE" --wait \
        || die "notarytool submit (DMG) failed"
    fi
    xcrun stapler staple "$DMG" || die "stapler staple (DMG) failed"
    xcrun stapler validate "$DMG" || die "stapler validate (DMG) failed"
    # The M4 exit criterion, gated per release: Gatekeeper assessment must
    # accept both the installer and the app. (Command substitution instead
    # of a pipe: `spctl | grep -q` under pipefail dies on SIGPIPE once grep
    # exits early — capture once, grep the string.)
    # [mac-desktop] W24 — a DMG needs --context context:primary-signature:
    # without it Gatekeeper answers "Insufficient Context" (observed on the
    # first fully-notarized DMG, 2026-11-13: staple+validate both green,
    # plain `spctl -a -t open` rejected, the context-flagged form accepted
    # "source=Notarized Developer ID"). The .app assesses fine without a
    # context; the flag is DMG-only.
    SPCTL_DMG="$(spctl -a -vv -t open --context context:primary-signature "$DMG" 2>&1 || true)"
    printf '%s\n' "$SPCTL_DMG" | grep -q 'accepted' \
      || die "spctl rejected the DMG: $SPCTL_DMG"
    SPCTL_APP="$(spctl -a -vv -t execute "$APP" 2>&1 || true)"
    printf '%s\n' "$SPCTL_APP" | grep -q 'accepted' \
      || die "spctl rejected the .app: $SPCTL_APP"
    echo "spctl accepted DMG + .app — notarized release OK"

    # --- 5f. release asset manifest (B4-2: upload is manual, this gates) ---
    # The zip target emits latest-mac.yml + .blockmap alongside the carrier
    # zip (ArchiveTarget isWriteUpdateInfo=true — requires the publish
    # section to exist, which is why electron-builder.yml carries it).
    # Gate: all five assets must exist; upload itself is MANUAL (gh CLI or
    # the GitHub web UI) — commands printed below, run after review.
    LATEST_YML="$SHELL_ROOT/release/latest-mac.yml"
    [ -f "$LATEST_YML" ] || die "5f: missing latest-mac.yml (zip target did not write update info — is the publish section present in electron-builder.yml?)"
    # electron-builder 26.x appends .blockmap to the FULL carrier name
    # (ScienceDiscovery-…-mac-arm64.zip.blockmap); 25.x replaced the .zip
    # suffix (…-mac-arm64.blockmap). The 26.x name is not just the current
    # toolchain's output — it is the UPDATER CONTRACT: electron-updater's
    # Provider.getBlockMapFiles() fetches `${zipUrl.pathname}.blockmap`, so
    # a 25.x-named file is unreachable at update time regardless of what we
    # publish (verified in electron-updater@6.8.12 out/providers/Provider.js).
    # Gate accordingly: only ${ZIP}.blockmap (the name the updater requests)
    # is accepted; a legacy-named file beside this carrier is stale by
    # definition and must fail the gate (review round 2 on #1217).
    BLOCKMAP="${ZIP}.blockmap"
    if [ -f "$BLOCKMAP" ]; then
      if [ -f "${ZIP%.zip}.blockmap" ]; then
        die "5f: found BOTH ${ZIP}.blockmap (26.x name) and ${ZIP%.zip}.blockmap (25.x name) in $(dirname "$ZIP") — a stale same-version blockmap from a previous build/naming is present; clean release/ and rerun the gate"
      fi
    elif [ -f "${ZIP%.zip}.blockmap" ]; then
      die "5f: only the legacy ${ZIP%.zip}.blockmap (25.x name) exists, no ${ZIP}.blockmap — the 26.x build did not write its blockmap AND the updater can never fetch the legacy name (electron-updater requests \${zipUrl}.blockmap); clean release/ and rerun electron-builder (zip target) then the gate"
    else
      die "5f: missing ${ZIP}.blockmap (26.x name) / ${ZIP%.zip}.blockmap (25.x name) — the differential-update data was not written; rerun electron-builder (zip target) then the gate"
    fi
    # F11: the update feed must describe THIS build. A stale yml from an
    # earlier run (or a mismatched version) would push the wrong update to
    # every user — gate the version and the exact carrier filename.
    # (electron-builder writes `url:` entries + a `path:` carrier field.)
    YML_VERSION="$(sed -n 's/^version: *//p' "$LATEST_YML" | head -1)"
    [ "$YML_VERSION" = "$APP_VERSION" ] \
      || die "5f: latest-mac.yml version '$YML_VERSION' != this build's $APP_VERSION — stale update info, rerun the gate"
    grep -q "url: $(basename "$ZIP")" "$LATEST_YML" \
      || die "5f: latest-mac.yml does not list this build's zip '$(basename "$ZIP")' — stale update info, rerun the gate"
    # F4: the uninstaller must ship WITH the release — a macOS user who
    # wants out (or hits a broken install) has no other supported removal
    # path. Gate it here so a release cannot go out without it.
    UNINSTALLER="$SHELL_ROOT/scripts/uninstall-mac.command"
    [ -f "$UNINSTALLER" ] || die "5f: missing scripts/uninstall-mac.command (the supported macOS removal path — a release must ship it)"
    echo ""
    echo "=== release asset manifest (upload manually, D4 §1) ==================="
    for asset in "$DMG" "$ZIP" "$LATEST_YML" "$BLOCKMAP" "$UNINSTALLER"; do
      printf '  %s  (%s bytes)\n' "$(basename "$asset")" "$(stat -f%z "$asset")"
    done
    echo "======================================================================="
    echo "Create a draft release (v${SD_RELEASE_TAG:-<version>}), upload all five assets,"
    echo "verify Gatekeeper on a clean machine, then publish. gh CLI:"
    echo "  gh release create v<version> \\"
    echo "    '$DMG' '$ZIP' '$LATEST_YML' '$BLOCKMAP' '$UNINSTALLER' --draft --title 'v<version>'"
    echo "or with the API token electron-builder knows:"
    if [ "${SD_MAC_SIGN:-0}" = "1" ]; then
      echo "  GH_TOKEN=<token> npx electron-builder --mac --publish always \\"
      echo "    --config.mac.identity='$SD_MAC_IDENTITY'"
    else
      echo "  (this ad-hoc smoke build has no signing identity — for a signed"
      echo "   release rerun with SD_MAC_SIGN=1 + SD_MAC_IDENTITY)"
    fi
    echo "(update-source URL is frozen from first public release — D4 §5 iron rule;"
    echo " the publish block in electron-builder.yml IS that source of truth)"
  fi
fi

# --- 6. perf smoke (opt-in): launch the packed .app, judge its first run ------
# P3-1: the timing gate's build-side wiring. OFF by default (the packaging
# gate's exit behavior is unchanged for existing callers); CI's macos-desktop
# job turns it on with SD_PERF_SMOKE=1 + --hang-only (no baseline measured
# on the runner yet — the regression layer is machine-relative). Local
# release runs run it WITHOUT --hang-only once baselines exist (P3-2).
if [ "${SD_PERF_SMOKE:-0}" = "1" ]; then
  step "6. perf smoke (first launch, judged against perf-budget.json)"
  if [ "${SKIP_EB:-0}" = "1" ]; then
    die "SD_PERF_SMOKE=1 needs the packed .app — unset SKIP_EB (a smoke that measures nothing must not report green)"
  fi
  # APP was set by step 5's artifact discovery; re-assert its shape so a
  # half-cleaned release/ dir fails HERE with the smoke's name, not later.
  [ -d "$APP" ] || die "perf smoke: no packed .app at $APP — step 5 must run first"
  SMOKE_RC=0
  # shellcheck disable=SC2086 — SD_PERF_SMOKE_ARGS is word-split on purpose
  bash "$SCRIPT_DIR/perf-smoke-mac.sh" "$APP" ${SD_PERF_SMOKE_ARGS:-} || SMOKE_RC=$?
  [ "$SMOKE_RC" = "0" ] \
    || die "perf smoke FAILED (rc=$SMOKE_RC) — the gate report above names the component; smoke-shell.log kept via SD_SMOKE_KEEP=1"
  echo "perf smoke OK"
fi

# --- 7. six-metric gates (opt-in, same SD_PERF_SMOKE switch): size + install ---
# D4 (size) + D5 (install duration). The smoke above already covers S3/S4
# (first/warm sessions) and S6 (uninstall residue runs post-smoke, wired in
# CI directly because it needs the smoke's throwaway paths). All gates emit
# D3-unified JSON rows; CI concatenates them into the perf-metrics artifact.
if [ "${SD_PERF_SMOKE:-0}" = "1" ]; then
  step "7. size + install gates (D4/D5, six-metric guard)"

  # S1: installer size + payload composition (perf-size-gate.mjs; DMG from
  # step 5, version.json at the .app's Resources root — electron-builder
  # maps build/resources to Contents/Resources root).
  # Reuse step 5's mode-aware discovery instead of globbing again: a bare
  # `*-mac-*.dmg | head -1` also matches the `-unsigned` carrier, so on a
  # release/ dir that holds both modes' artifacts this gate would measure
  # whichever one `find` happened to list first — possibly the other build's.
  DMG_PATH="${DMG:-}"
  MANIFEST=""
  if [ -n "$DMG_PATH" ] && [ -d "$APP" ]; then
    MANIFEST="$APP/Contents/Resources/version.json"
    [ -f "$MANIFEST" ] || MANIFEST=""
  fi
  if [ -n "$DMG_PATH" ] && [ -n "$MANIFEST" ]; then
    SIZE_RC=0
    # NOTE: no SD_PERF_SMOKE_ARGS here — that env belongs to the TIMING
    # gate (perf-smoke → perf-gate: --hang-only et al); the size gate
    # takes none of them and rejects unknown flags with exit 2, so a
    # mis-forwarded flag cannot vanish silently.
    node "$SCRIPT_DIR/perf-size-gate.mjs" "$DMG_PATH" "$MANIFEST" || SIZE_RC=$?
    [ "$SIZE_RC" = "0" ] || die "size gate FAILED (rc=$SIZE_RC) — ballooned installer or payload piece above (component names in the report)"
  else
    die "size gate: DMG or version.json not found (DMG=${DMG_PATH:-none}) — a gate that measures nothing must not report green"
  fi

  # S2.1: install duration proxy (hdiutil attach + ditto the .app out).
  INSTALL_RC=0
  bash "$SCRIPT_DIR/perf-install-gate-mac.sh" "$DMG_PATH" || INSTALL_RC=$?
  [ "$INSTALL_RC" = "0" ] || die "install gate FAILED (rc=$INSTALL_RC) — the ditto timed out or the DMG failed to mount"
  echo "size + install gates OK"
fi

step "gate passed — payload at $OUT_DIR"
