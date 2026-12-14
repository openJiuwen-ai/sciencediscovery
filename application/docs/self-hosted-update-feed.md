# Self-hosted / archived update feed (W43)

How to build an installer that looks for updates in a directory you control,
instead of the GitHub release feed. Every claim below was checked against the
installed `electron-updater@6.8.12` and `app-builder-lib@26.15.3`, in this
tree, not quoted from docs.

## Build it

```bash
node scripts/build-win.mjs --feed https://dl.example.com/sciencediscovery/ \
  --win --publish never
```

Omit `--feed` and nothing changes: `scripts/build-win.mjs` is only for the
self-hosted case, and the ordinary `pnpm dist` path still uses the GitHub feed
in `electron-builder.yml`.

The script rewrites the `publish:` block on the fly and hands the result to
electron-builder as a temporary config. It does not touch the committed file.

## What goes on the server

A static HTTP(S) directory. No API, no database, no admin UI. Three files per
release, all of which a normal Windows build already writes to `release/`:

| File | Role |
| --- | --- |
| `latest.yml` | the announcement — version, payload name, sha512 |
| `ScienceDiscovery-<version>-win-x64-setup.exe` | the payload (549MB) |
| `ScienceDiscovery-<version>-win-x64-setup.exe.blockmap` | makes the next update a delta |

Upload the three together and the release is published. Windows has no arch
suffix in the channel filename (`getChannelFilePrefix` returns `""` for
win32), so the name is always `latest.yml` — not `latest-win.yml`.

Two failure modes worth knowing before the first upload:

- **Missing `latest.yml`** fails at `GenericProvider.getLatestVersion()` with
  `ERR_UPDATER_CHANNEL_FILE_NOT_FOUND`, *before* any version comparison. The
  client reports "check failed" and never learns that a version exists.
- **Missing `.blockmap`** is silent. The download degrades to the full 549MB
  installer; the user sees a slower bar, not an error.

## Why the address cannot be changed after release

`app-update.yml` is written **into the artifact** at packaging time
(`PublishManager.onAfterPack`) and read by the shell at launch
(`AppUpdater.loadUpdateConfig` → `app.appUpdateConfigPath`). The feed address
is frozen into each installed build, not looked up per launch.

`autoUpdater.setFeedURL()` still exists, but the address it would be called
with has to come from somewhere the client can read — a config file, a
server — and no such channel exists here. Adding one (fetch a URL, then call
`setFeedURL`) is a security decision, not a config line: see the signature
note below.

So: **choose the feed per release, build from it, and keep it.** That is what
`--feed` is for. Rotating it later strands every client already installed.

## Signatures — read this before pointing at your own host

`NsisUpdater.verifySignature()` returns `null` — i.e. **passes** — when
`publisherName` is absent from the packaged `app-update.yml`, and
electron-builder only fills that field in when code-signing verification is
forced. An unsigned build served from a feed therefore installs whatever that
feed serves, from whoever serves it.

Self-hosting does not avoid signing. It changes **who can hand your users an
executable**. Point `--feed` at a host you control, and sign the builds.

## Why this is a script and not a second YAML file

The obvious shape — `electron-builder.selfhosted.yml` with
`extends: electron-builder.yml` and a different `publish` — does not work, and
fails **silently**, which is worse. Measured:

1. Configs merge with builder-util's `deepAssign`, whose array semantics are
   concat, not replace:

   ```
   deepAssign({ publish: [A] }, { publish: [B] })  →  [A, B]
   ```

   The inherited GitHub entry survives and lands **first**.

2. `PublishManager.getAppUpdatePublishConfiguration` writes
   `publishConfigs[0]` into `app-update.yml`. First entry wins. The artifact
   would still dial GitHub while the build log said "generic".

3. `--config.publish.url=...` does not help either. `mergePublish` applies the
   CLI object onto `publish[0]` rather than replacing the array, giving
   `provider: github` **with** a useless `url` key. Adding
   `--config.publish.provider=generic` does flip the provider, but leaves
   `owner`/`repo`/`releaseType` behind, and the schema validator **rejects**
   that mixture (`configuration.publish.0 should be one of these`).

Replacing the whole `publish:` block is the only reliable way, so
`scripts/build-win.mjs` does exactly that — and `test/build-win-feed.test.mjs`
pins the text surgery, including that the long rationale comment above
`publish:` is not mistaken for the block or eaten by it.

## Verifying a build before shipping it

```bash
# after packaging, the artifact carries its feed:
cat release/win-unpacked/resources/app-update.yml
#   provider: generic
#   url: https://dl.example.com/sciencediscovery/
#   channel: latest
#   updaterCacheDirName: science-discovery-updater

# and the feed itself must answer:
curl -sS https://dl.example.com/sciencediscovery/latest.yml
```

If the first command shows `provider: github`, the `publish` swap did not
happen — do not upload that build.
