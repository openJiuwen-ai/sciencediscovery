# Hyperbot TypeScript dependencies

The API uses two local npm archives for the host client and wire contracts.
They were built from
[Hyperbot `v0.0.3` (`a7ac205`)](https://github.com/ThinkFlowLab/hyperbot/tree/a7ac205c4428e0feab1f543234021c772699daed),
the same revision used for the bundled server. Their npm manifests declare
`0.0.3`, which includes [Hyperbot PR #337](https://github.com/ThinkFlowLab/hyperbot/pull/337)
(`toolResultLimits.hostInlineLimit` for host-bounded tool outputs) alongside
the earlier host execution, concurrent wait, and bounded native Skill read
changes.
The SD extension checks the optional `@hyperbot/skills.skillReadCapabilities`
export before enabling larger native Skill files. Servers without that export
keep the legacy split documents. This pinned revision supports the capability
and receives explicit per-document read limits, capped by SD at 32 KiB for
the main file, 16 KiB per resource and 64 KiB for the complete native bundle.
Oversized main files retain legacy body splitting. This changes file admission,
not the run's inline/page limits or context-window budget, and continues to use
native `read_skill` for authorization, revision checks and load observations.
Pinning these client archives keeps the SDK and the server on the same host
execution and attachment contracts.

The [vendored component SBOM](./hyperbot.cdx.json) records the package versions,
source and archive SHA-256 hashes. The npm lockfile also pins the SHA-512
integrity. The pinned checkout has no root license file or license declaration
in either package manifest. The SBOM leaves those licenses unspecified.
Redistribution permission needs to be confirmed with the upstream maintainers.

For installers and Linux binaries, the bundler applies
[`server-skills.patch`](./server-skills.patch) to the pinned source. The patch
adds the workspace-local `@hyperbot/skills` dependency to the server
manifest and the corresponding lockfile entry. The bundler installs with
`pnpm install --frozen-lockfile` and uses that lockfile for the production deploy.
Each bundle includes `hyperbot/dependencies.json` beside `hyperbot/revision`.
It records a digest of the patched workspace lockfile and of the deployment
lockfile with build paths removed, plus the Python version and the resolved
Worker package names and versions. Worker transitive versions still resolve
at build time. The inventory records what shipped for that platform.

To rebuild, check out the pinned Hyperbot commit and use Node 24 and the
upstream project's pinned pnpm version. In the upstream checkout run:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @hyperbot/contracts pack --pack-destination /path/to/ScienceDiscovery/vendor/hyperbot
pnpm --filter @hyperbot/sdk pack --pack-destination /path/to/ScienceDiscovery/vendor/hyperbot
```

For an upgrade, confirm the new source's license and choose a revision with
compatible host execution, attachment and worker protocols. Update
`HYPERBOT_REVISION` in
[`bundle-hyperbot.mjs`](../../application/scripts/lib/bundle-hyperbot.mjs),
rebuild both archives, update the API dependency paths and workspace override,
refresh the lockfile and SBOM, then run the backend and packaging gates. If
the server does not yet include `@hyperbot/skills`, regenerate the patch from
the new revision by adding `"@hyperbot/skills": "workspace:*"` to the server
dependencies and running `pnpm install --lockfile-only --ignore-scripts` in
the source checkout. Confirm the resulting patch and frozen install before
upgrading the revision.
