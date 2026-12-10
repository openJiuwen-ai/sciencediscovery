# Hyperbot TypeScript dependencies

These archives were built from
[Hyperbot `f939e0f`](https://github.com/ThinkFlowLab/hyperbot/tree/f939e0ff05427df56d8c7cbe4acae928aea61750),
the same revision used for the bundled server. It includes the v0.0.2 release and
the host execution SDK and native attachment changes from
[Hyperbot PR #106](https://github.com/ThinkFlowLab/hyperbot/pull/106).

From the pinned Hyperbot checkout, run `pnpm install --frozen-lockfile` and
`pnpm build`, then run `pnpm --filter @hyperbot/contracts pack` and
`pnpm --filter @hyperbot/sdk pack`, passing `--pack-destination` with this directory
to each pack command. Update the server revision and refresh the SD lockfile
when replacing the packages.
