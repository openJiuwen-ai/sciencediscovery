# Hyperbot TypeScript dependencies

The API uses two local npm archives for the host client and wire contracts.
They were built from
[Hyperbot `5aef389`](https://github.com/ThinkFlowLab/hyperbot/tree/5aef38978702cf4734ef9796348bede68d79457d),
the same revision used for the bundled server. Their npm manifests declare
`0.0.3`, which includes [Hyperbot PR #337](https://github.com/ThinkFlowLab/hyperbot/pull/337)
(`toolResultLimits.hostInlineLimit` for host-bounded tool outputs),
[Hyperbot PR #363](https://github.com/ThinkFlowLab/hyperbot/pull/363)
(`ToolReply.content` `maxLength: 128000` in the Worker wire protocol), and
[Hyperbot PR #467](https://github.com/ThinkFlowLab/hyperbot/pull/467)
(`toolResultLimits.skillInlineLimit` for native `read_skill` replies and 48 KiB
`maxDocumentBytes` / `SkillLoadRequest.markdown` with 52 KiB
`SkillLoadReply.content`) alongside the earlier host execution, concurrent wait,
and bounded native Skill read changes.
The SD extension checks the optional `@hyperbot/skills.skillReadCapabilities`
export before enabling larger native Skill files. Servers without that export
keep the legacy split documents. This pinned revision supports the capability
and receives explicit per-document read limits, capped by SD at 48 KiB for
the main file, 16 KiB per resource and 64 KiB for the complete native bundle.
Oversized main files retain legacy body splitting. This changes file admission,
not the run's inline/page limits or context-window budget, and continues to use
native `read_skill` for authorization, revision checks and load observations.
Pinning these client archives keeps the SDK and the server on the same host
execution and attachment contracts.

The [vendored component SBOM](./hyperbot.cdx.json) records the package versions,
license, source, and archive SHA-256 hashes. The npm lockfile also pins the
SHA-512 integrity. Both `0.0.3` packages declare `"license": "Apache-2.0"` in
their package manifests and bundle `package/LICENSE`, and the SBOM records
`Apache-2.0` accordingly.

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

The bundler also applies [`worker-timing.patch`](./worker-timing.patch) to the
pinned Worker source. It adds `[SD-PERF] stack hyperbot-worker-{boot,imports,runtime-init,listen} +Nms`
lines on stdout while keeping the `Hyperbot worker listening at ...` readiness
line unchanged, and adds opt-in `HYPERBOT_WORKER_IMPORTTIME` (`-X importtime`
re-exec) and `HYPERBOT_WORKER_PYC_REPORT=1` startup bytecode hit/miss reporting.
The patch participates in the bundle cache key so cached runtimes are rebuilt
when timing instrumentation changes.

The bundlers gate Worker dependency bytecode coverage (`workerPycVerdict`).
Linux binary and Docker payloads precompile the Worker startup dependency tree
during `bundleDesktopHyperbot` / `bundle-payload-hyperbot.mjs` with the target
Python (excluding unused `anthropic`/`transformers` bytecode so package size
and extraction stay smaller) and reject startup coverage below 90%. Desktop
builds precompile through `assemble-backend.mjs`, where Windows applies the
same optional-package exclusion while compiling `openai`, which `openjiuwen`
imports during Worker startup. Worker compileall runs with
`-f -s <workerRoot> -p hyperbot/worker` and checked-hash invalidation, so shipped
`.pyc` files carry runtime-neutral `hyperbot/worker/...` filenames instead of
build cache paths and still hit after relocation. Worker `uv pip install`
commands force `UV_COMPILE_BYTECODE=0`, and any pre-existing optional-package
`.pyc` trees are removed before the normalized compileall pass, so Docker's
global bytecode setting cannot leave excluded bytecode with build-stage paths.
The bundle cache recipe includes `hyperbot-pyc.mjs` and `pyc-budget.mjs` so
compile-plan changes invalidate cached bytecode.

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
