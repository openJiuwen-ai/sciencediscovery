# Hyperbot TypeScript dependencies

These archives were built from
[Hyperbot `cbc34a3`](https://github.com/ThinkFlowLab/hyperbot/tree/cbc34a399153c77af62cd8e6539434f5097228eb),
the same revision used for the bundled server. It includes the v0.0.2 release and
the host execution SDK and native attachment changes from
[Hyperbot PR #106](https://github.com/ThinkFlowLab/hyperbot/pull/106).

From the pinned Hyperbot checkout, run `pnpm install --frozen-lockfile` and
`pnpm build`, then run `pnpm --filter @hyperbot/contracts pack` and
`pnpm --filter @hyperbot/sdk pack`, passing `--pack-destination` with this directory
to each pack command. Update the server revision and refresh the SD lockfile
when replacing the packages.
