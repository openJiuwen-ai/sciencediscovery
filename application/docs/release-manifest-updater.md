# release.yaml updater (Option A)

ScienceDiscovery desktop updates use one OBS-hosted manifest as the single
source of truth:

`https://sciencediscovery-releases.obs.cn-southwest-2.myhuaweicloud.com/release.yaml`

This document describes the manifest, the two channels, how each platform
compares and installs, how the channel is chosen in **设置 → 关于**, and how
the manifest is updated by CI. The old `electron-updater` feed path in
[self-hosted-update-feed.md](./self-hosted-update-feed.md) is retired for the
desktop app and kept only for historical reference.

## Channels

| Channel | UI label | Compared by | Example |
| --- | --- | --- | --- |
| `release` | 正式版 (default) | numeric semver `x.y.z` | `0.4.3` |
| `daily` | 开发版 | build date `YYYYMMDD` in Asia/Shanghai | `20261220` |

Only a strictly newer build is offered; equal or older manifests never
downgrade. The channel choice is persisted in `<userData>/update-channel`
(Electron) or `<dataDir>/update-channel` (Linux binary), defaulting to
`release`. `default_channel: release` in the manifest records the product
default; clients keep their own persisted choice.

Local identity comes from the packaged `version.json` / payload manifest:
`appVersion` for release comparisons, and `builtAt` converted to
`Asia/Shanghai` (or `buildDate` when present) for daily comparisons.
Converting to the Shanghai calendar date matters: a build stamped after
16:00 UTC has a different raw UTC date from its nightly label.

## release.yaml shape

The file is a deliberately small YAML subset: block mappings, quoted or bare
scalars, comments and blank lines. Lists, flow mappings, anchors and block
scalars are rejected loudly by both the client parser and the publisher, so a
bad hand edit never becomes a silent wrong update decision.

```yaml
schema_version: 1
updated_at: "2026-12-21T16:40:40+08:00"
default_channel: release

release:
  latest_version: "0.4.3"
  latest_package: "ScienceDiscovery-0.4.3-mac-arm64.dmg"
  packages:
    mac-arm64:
      file: "ScienceDiscovery-0.4.3-mac-arm64.dmg"
      path: "release/0.4.3/ScienceDiscovery-0.4.3-mac-arm64.dmg"
      sha256: "…64 hex…"
    win-x64: { … }
    linux-x86_64: { … }
    linux-aarch64: { … }

daily:
  build_date: "20261220"
  latest_package: "ScienceDiscovery-20261220-mac-arm64.dmg"
  packages:
    mac-arm64:
      file: "ScienceDiscovery-20261220-mac-arm64.dmg"
      path: "daily/20261220/ScienceDiscovery-20261220-mac-arm64.dmg"
      sha256: "…64 hex…"
    # win-x64 / linux-x86_64 / linux-aarch64 likewise
```

`path` is relative to the manifest URL. Platform keys map as:

| Runtime | Manifest key |
| --- | --- |
| Windows x64 | `win-x64` |
| macOS arm64 / x64 | `mac-arm64` / `mac-x64` |
| Linux x64 / arm64 | `linux-x86_64` / `linux-aarch64` |

The current packages are DMG (macOS), NSIS setup exe (Windows) and the
single-file binary (Linux). The table above uses flow braces only as
shorthand in prose; the required file syntax is the block mapping.

## Channel selection in 设置 → 关于

The shared Web UI renders an **更新渠道** card directly under the current
version row. It is offered only when a shell/API can actually save the
choice:

- **Electron (Windows/macOS):** `window.sdShell.update.channel()` /
  `setChannel()` over IPC (`sd-shell:update-channel-get` /
  `sd-shell:update-channel-set`).
- **Linux single-file binary (browser UI):** `apps/desktop/public/update-bridge.js`
  fills `window.sdShell.update` only when the Electron preload did not run.
  It calls authenticated local routes `GET/PUT /api/update/channel`,
  `POST /api/update/check` and `POST /api/update/apply`, which store the same
  `<dataDir>/update-channel` file and invoke `ScienceDiscovery update`.

Switching channels clears an offer from the old channel and immediately
re-checks the new one. A switch is refused (`reason: "busy"`) while a
download or pending install is in flight. A failed write leaves the previous
choice selected and shows “渠道切换失败，请重试”.

On Linux, checking from the About page runs `update --check --json`; when a
newer build is offered, the button becomes **安装更新**, which runs
`update --json` (download, SHA-256 verify, atomic binary replace) and tells
the user to restart ScienceDiscovery. The same operations remain available
in a terminal:

```bash
ScienceDiscovery update --check
ScienceDiscovery update --channel daily --check
ScienceDiscovery update --channel daily
```

## Install behaviour

- **Windows:** the downloaded NSIS installer is launched with
  `--updated --force-run` (the existing in-place upgrade patch), after the
  drain gate stops the backend; the installer relaunches the app.
- **macOS:** the DMG is mounted read-only, the `.app` is staged with `ditto`,
  the running bundle is swapped (with rollback on failure), the DMG is
  detached and the new app is opened.
- **Linux:** the single-file binary is staged next to itself, SHA-256
  verified, `chmod 0755`, then atomically renamed over the installed path
  with a hard-link/copy backup; the running process keeps the old inode
  until restarted. `/proc/self/exe` resolves the target path.

Every package download is verified against the manifest's `sha256`; a
mismatch deletes the partial file and fails the update. All operations are
user-initiated (card / About page button) — no silent background install.

## Publishing release.yaml

`.github/workflows/publish-obs.yml` updates the manifest after every release
or daily package upload has been verified publicly:

```bash
node .ci/obs-release-manifest.mjs \
  --channel <release|daily> --label <0.4.3|YYYYMMDD> \
  --upload-dir upload [--prefix release/0.4.3] \
  [--existing <file>] [--output <file>] [--dry-run]
```

The script merges only the publishing channel, preserves the other channel
and header comments, requires strictly newer labels, refuses incomplete
packages (mac-arm64 is mandatory), uploads with `public-read` and verifies
the public copy byte-for-byte. See `.ci/README.md` for the exact rules, IAM
requirement (root `release.yaml` write) and manual backfill commands.

## Tests

- `application/test/release-manifest.test.ts` — parser, semver/date rules, platform mapping
- `application/test/release-updater.test.ts` — fetch/download/SHA-256/events/install wiring
- `application/test/update-channel.test.ts` — channel store, busy switch, error classes
- `services/launcher/src/release-update.test.ts` — Linux CLI checker/replacer
- `services/api/src/update-control.test.ts` — Linux About API bridge helpers
- `.ci/obs-release-manifest.test.mjs` — manifest publisher
- `apps/desktop/tests/update-channel-row.test.tsx`, `update-check-row.test.tsx` — About UI
