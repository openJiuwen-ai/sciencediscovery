# Hyperbot TypeScript dependencies

The API uses two local npm archives for the host client and wire contracts.
They were built from
[Hyperbot `cbc34a3`](https://github.com/ThinkFlowLab/hyperbot/tree/cbc34a399153c77af62cd8e6539434f5097228eb),
the same revision used for the bundled server. Their npm manifests declare
`0.0.2`. The pinned source includes the host execution and native attachment
changes from [Hyperbot PR #106](https://github.com/ThinkFlowLab/hyperbot/pull/106)
and the JSON read receipt fix from
[Hyperbot PR #108](https://github.com/ThinkFlowLab/hyperbot/pull/108).
Pinning these client archives keeps the SDK and the server on the same host
execution and attachment contracts.

The [vendored component SBOM](./hyperbot.cdx.json) records the package versions,
source and archive SHA-256 hashes. The npm lockfile also pins the SHA-512
integrity. The pinned checkout has no root license file or license declaration
in either package manifest. The SBOM leaves those licenses unspecified.
Redistribution permission needs to be confirmed with the upstream maintainers.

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
refresh the lockfile and SBOM, then run the backend and packaging gates.
