#!/usr/bin/env bash
# perf-smoke-linux.sh — skeleton for a future Linux desktop (Electron) smoke.
#
# Today Package builds a single-file Linux Hyperbot/Jiuwen binary
# (package-binary-release.sh), NOT an Electron AppImage/dir. There is no
# linux target in application/electron-builder.yml, no assemble-backend
# linux desktop dialect, and no install tree with shell.log / sessions.
# Claiming first/warm/chat on that binary would be forged — capability.json
# correctly marks sessions.* as notMeasured.
#
# What still has to land before this script can measure ③④⑤:
#   1. electron-builder.yml linux target (AppImage and/or dir) aligned with
#      win NSIS / mac DMG packaging
#   2. assemble-backend.mjs linux desktop dialect (or shared payload layout)
#      including Hyperbot external-service config the way Windows does
#   3. CI job that installs/unpacks the linux desktop artifact and uploads
#      perf-metrics-linux-* with sessions.json
#   4. This smoke: rails twin of perf-smoke-mac.sh / perf-smoke-win.ps1
#      (wizard/dataDir, log delta, mock model, Hyperbot stub when needed)
#
# Until then: exit 2 with a clear reason. Do not invent sessions.json.
set -euo pipefail
printf '[perf-smoke-linux] not implemented: Linux desktop Electron package is not in electron-builder yet.\n' >&2
printf '[perf-smoke-linux] binary-only Package metrics stay on perf-linux-binary-metrics.mjs (size/extract/residue).\n' >&2
printf '[perf-smoke-linux] see application/scripts/README-perf-budget.md — three-platform six-metric parity.\n' >&2
exit 2
