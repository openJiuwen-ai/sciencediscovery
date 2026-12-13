# Hyperbot TypeScript dependencies

The API uses two local npm archives for the host client and wire contracts.
They were built from
[Hyperbot `1598c88`](https://github.com/ThinkFlowLab/hyperbot/tree/1598c88166eedfb6dd45aaf0d3b35e8181556747),
the same revision used for the bundled server. Their npm manifests declare
`0.0.2`. The pinned source includes the host execution and native attachment
changes from [Hyperbot PR #106](https://github.com/ThinkFlowLab/hyperbot/pull/106),
the JSON read receipt fix from [Hyperbot PR #108](https://github.com/ThinkFlowLab/hyperbot/pull/108),
the MCP read deadline and failure receipt fixes from
[Hyperbot PR #109](https://github.com/ThinkFlowLab/hyperbot/pull/109),
opt-in concurrent host tool waits from
[Hyperbot PR #110](https://github.com/ThinkFlowLab/hyperbot/pull/110),
and a Worker reminder as a run approaches its configured tool-iteration limit
from [Hyperbot PR #111](https://github.com/ThinkFlowLab/hyperbot/pull/111).
The server revision also fixes webpage evidence receipts and supports 12 attached
Skill resources and includes bounded opt-in native reads from
[Hyperbot PR #120](https://github.com/ThinkFlowLab/hyperbot/pull/120). The contracts archive was repacked from this commit to keep Worker
validation aligned with the native Skill read limits. Relative to `1f13db3`,
only `package/worker-protocol-v1.json` changed in the extracted package.
Its three `maxLength` values changed from 8192 to 36864 for the enclosing
content, 7168 to 32768 for Markdown, and 4096 to 16384 for resource content.
The upstream npm manifest still declares `0.0.2`. The revision and SHA-256
identify this build, since the package version alone is ambiguous.
The contracts SHA-256 changed from
`58866633e658479fd61109b7ec77ca37b468d8c76b9cfed45477148fb1fff89c` to
`92c5cd37d8ef0a0f2b0d049ce3905c099a33e2e688396e65763d70e26172ae2c`.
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
