# Hyperbot TypeScript dependencies

These are the output of the Hyperbot `pnpm pack` commands at
[9ed038c](https://github.com/ThinkFlowLab/hyperbot/tree/9ed038c7d0cb5597f5fa173b1a29df463bb23ad9),
the same revision used for the bundled server. The tarballs let frozen installs use
the SDK and contracts from that revision before an upstream release is available.

From the pinned Hyperbot checkout, run `pnpm install --frozen-lockfile` and
`pnpm build`, then run `pnpm --filter @hyperbot/contracts pack` and
`pnpm --filter @hyperbot/sdk pack`, passing `--pack-destination` with this directory
to each pack command. Update the server revision and refresh the SD lockfile
when replacing the packages.
