# Hyperbot TypeScript dependencies

These archives were built from
[Hyperbot `dabfe63`](https://github.com/ThinkFlowLab/hyperbot/tree/dabfe63c074b6e163a8c65b266b7ab86d11f81e1),
the same revision used for the bundled server. It includes the v0.0.2 release and
the host execution SDK and native attachment changes from
[Hyperbot PR #106](https://github.com/ThinkFlowLab/hyperbot/pull/106).

From the pinned Hyperbot checkout, run `pnpm install --frozen-lockfile` and
`pnpm build`, then run `pnpm --filter @hyperbot/contracts pack` and
`pnpm --filter @hyperbot/sdk pack`, passing `--pack-destination` with this directory
to each pack command. Update the server revision and refresh the SD lockfile
when replacing the packages.
