#!/usr/bin/env bash
# build-mac-signed-from-scratch.sh — one command from a bare checkout to a
# SIGNED + NOTARIZED macOS DMG (the release form users install directly).
#
# WHY THIS EXISTS
#   build-mac-from-scratch.sh ends ad-hoc by design (its notes §4): a
#   smoke build that quietly wears the Developer ID identity would be a
#   lie. The signed chain is a build-mac.sh mode (SD_MAC_SIGN=1), which
#   assumes the machine was already provisioned. This wrapper chains
#   provisioning + signed mode, so an agent (or human) with the signing
#   material can produce a distributable release from a fresh clone
#   without knowing the two-step dance. The decision tree (CI vs local,
#   credentials, troubleshooting) lives in README-signed-release.md.
#
# USAGE
#   cd sciencediscovery                       # a fresh clone, any branch
#   bash application/scripts/build-mac-signed-from-scratch.sh
#
#   Signing material — two modes, auto-detected (see README table):
#     login keychain: SD_MAC_IDENTITY + keychain profile sd-notary
#                     (xcrun notarytool store-credentials, done once)
#     p12 + p8 files: SD_MAC_IDENTITY + SD_MAC_P12 + SD_MAC_P12_PASS +
#                     SD_MAC_P8 + SD_MAC_KEY_ID + SD_MAC_ISSUER_ID
#                     (paths / plain strings, nothing secret on disk)
#   All six are REQUIRED in the p12 mode; none are needed before this
#   script starts provisioning — only before the packaging step starts.
#
# RELAYED ENV (passed through to build-mac.sh)
#   MICROMAMBA_SOURCE=<local copy>   reuse a downloaded micromamba (offline
#                                     friendliness; SHA256 still verified)
#   SD_PERF_SMOKE=1                  perf smoke after packaging (P3-1)
#
# AGENT NOTES (same as build-mac-from-scratch.sh §5)
#   Run OUTSIDE sandboxed brokered shells; export
#   CODEBUDDY_SAFE_DELETE_ENABLED=0 in the environment that spawns this.
#   Judge success by this script's own "SIGNED RELEASE DONE" line / exit 0,
#   never by a piped tee exit code.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
FROM_SCRATCH="$SCRIPT_DIR/build-mac-from-scratch.sh"

log() { printf '\n\033[1;35m[signed-from-scratch] %s\033[0m\n' "$*"; }
die() { printf '\033[1;31m[signed-from-scratch] FAIL: %s\033[0m\n' "$*" >&2; exit 1; }

# --- 0. signing material preflight (fail BEFORE paying for provisioning) ----
log "0. signing material preflight"
if [ -z "${SD_MAC_IDENTITY:-}" ]; then
  die "SD_MAC_IDENTITY is required for a signed build — the bare certificate name, e.g. the output of 'security find-identity -v -p codesigning'. See scripts/README-signed-release.md"
fi
P12_MODE=0
if [ -n "${SD_MAC_P12:-}" ] || [ -n "${SD_MAC_P8:-}" ]; then
  P12_MODE=1
  missing=()
  [ -n "${SD_MAC_P12:-}" ]      || missing+=("SD_MAC_P12 (path to the .p12)")
  [ -n "${SD_MAC_P12_PASS:-}" ] || missing+=("SD_MAC_P12_PASS")
  [ -n "${SD_MAC_P8:-}" ]       || missing+=("SD_MAC_P8 (path to the .p8)")
  [ -n "${SD_MAC_KEY_ID:-}" ]   || missing+=("SD_MAC_KEY_ID")
  [ -n "${SD_MAC_ISSUER_ID:-}" ]|| missing+=("SD_MAC_ISSUER_ID")
  if [ "${#missing[@]}" -gt 0 ]; then
    die "p12/p8 mode started (SD_MAC_P12 or SD_MAC_P8 seen) but incomplete: ${missing[*]} — pair the p12 with its pass and the p8 with key-id + issuer-id. See scripts/README-signed-release.md"
  fi
  [ -f "$SD_MAC_P12" ] || die "SD_MAC_P12 not a file: $SD_MAC_P12"
  [ -f "$SD_MAC_P8" ]  || die "SD_MAC_P8 not a file: $SD_MAC_P8"
  log "p12+p8 mode: temporary keychain will be created by build-mac.sh (deleted on exit)"
else
  # login-keychain mode: probe the notary profile NOW, not at build-mac.sh's
  # step 5 — this wrapper's promise is failing before the provisioning spend
  # (F3). The probe is the same one build-mac.sh runs; it names the recovery
  # command so the operator can fix and rerun without paying twice.
  log "login-keychain mode: identity '$SD_MAC_IDENTITY' + notary profile '${SD_NOTARY_PROFILE:-sd-notary}'"
  if ! xcrun notarytool history --keychain-profile "${SD_NOTARY_PROFILE:-sd-notary}" >/dev/null 2>/dev/null; then
    die "notarytool profile '${SD_NOTARY_PROFILE:-sd-notary}' not usable — store it first:
  xcrun notarytool store-credentials ${SD_NOTARY_PROFILE:-sd-notary} --key <p8> --key-id <key-id> --issuer <issuer-id>
(or switch to the p12+p8 mode: SD_MAC_P12 + SD_MAC_P12_PASS + SD_MAC_P8 + SD_MAC_KEY_ID + SD_MAC_ISSUER_ID — see scripts/README-signed-release.md)"
  fi
fi

# --- 1. provision (the full from-scratch chain, packaging skipped) ----------
log "1. provision (build-mac-from-scratch.sh, FROM_SCRATCH_SKIP_BUILD=1)"
FROM_SCRATCH_SKIP_BUILD=1 bash "$FROM_SCRATCH"

# --- 2. the signed + notarized release gate ---------------------------------
log "2. signed release gate (build-mac.sh SD_MAC_SIGN=1)"
# Same invocation shape as build-mac-from-scratch.sh step 6 (cd into
# application/, relative script path) — build-mac.sh anchors itself on its
# own location, but keeping the identical form reads better side by side.
( cd "$REPO_ROOT/application" && SD_MAC_SIGN=1 bash scripts/build-mac.sh \
  ) || die "build-mac.sh failed — see its output above for the failing gate"

# --- 3. evidence -------------------------------------------------------------
log "3. evidence"
DMG="$(ls -t "$REPO_ROOT/application/release/"*-mac-arm64.dmg 2>/dev/null | head -1 || true)"
[ -n "$DMG" ] || die "no DMG under application/release/ — the gate passed but the artefact is missing; look at build-mac.sh output above"
printf '\033[1;32m[signed-from-scratch] SIGNED RELEASE DONE\033[0m\n'
printf '  DMG:        %s\n' "$DMG"
printf '  uninstall:  application/scripts/uninstall-mac.command\n'
printf '  gate:       codesign verify + staple + notary + spctl all passed inside build-mac.sh (see its output)\n'
