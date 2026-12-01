# Windows sandbox support via the WSL2 plugin (Provider B)

Status: design document, proposed. Requirement: #1690. This file records the delivery design for giving the Windows desktop the same bubblewrap + seccomp isolation Linux has, through the optional WSL2 sandbox plugin already specified in #400 and stubbed by #643. It does not change the `bubblewrap | seatbelt` sandbox enum, the Linux or macOS paths, or the "no WSL required" promise.

## Goal and delivery boundary

Deliver Provider B of the Windows execution-provider routing layer: a WSL2 instance, imported from a trimmed Debian rootfs, running the Linux runner with the full bubblewrap/seccomp sandbox, registered through the existing self-deployed runner channel. Users who cannot or will not install it keep Provider A (direct execution with fail-closed tightening), unchanged.

Out of scope: Provider C (remote), a native AppContainer sandbox (possible follow-up for WSL-incapable hosts), any change to POSIX behavior, and the plugin-center front page beyond the surfaces this design names.

## Current state and why this is the gap

`SCIENCE_AGENT_SANDBOX_PROVIDER=auto` resolves to `"none"` on win32, so `run_shell` executes unsandboxed through the starter environment's m2-bash, compensated by workspace allowlists, deny-all default networking, ask-on-dangerous approval locking, and the execution-router downgrade hook. `packages/execution-router` already models `windows-direct | wsl | remote` with the `wsl` slot stubbed `available: false`, and `detectWslState` (ready / inbox-enableable / needs-download) is implemented and unit-tested. What does not exist: the rootfs build chain, the instance lifecycle (import / terminate / unregister), the in-instance runner bootstrap and registration, the router slot flip, and the desktop install/rollback UX.

## Route decision

WSL2 runs a real Linux kernel, so the Linux sandbox stack is reused verbatim with zero threat-model rewrite. Rejected: AppContainer + Job Objects (weaker than bubblewrap, needs its own threat model, Chrome-scale engineering); Windows Sandbox / Hyper-V (Pro/Enterprise SKU only, per-execution VM boot breaks the first-run budget); Docker Desktop (heavy third-party dependency). JiuwenSwarm's jiuwenbox proves the pluggable-runtime-adapter pattern (`bwrap`/`conch`/`lite` behind one contract) that `ExecutionProvider` mirrors; it contains no Windows code and informs structure only.

## Architecture

```text
Windows host (Electron desktop)
 ├─ API (:4410) ←— existing self-deployed runner registration (token + endpoint)
 ├─ Runner-direct (:4311, sandbox=none)          Provider A — status quo
 ├─ [new] WSL plugin manager (application layer)
 │    ├─ wsl.exe bridge: UTF-16LE output, exit-code semantics, timeouts
 │    ├─ six-step install state machine with a resume journal
 │    └─ rootfs volume: ~200 MB Debian, version-pinned, SHA256-sealed, signed
 └─ [new] WSL instance "sciencediscovery-sandbox" (wsl --import)
      └─ Linux runner (bubblewrap + seccomp, ext4 workspace)
           ↕ 127.0.0.1 via WSL2 default localhost forwarding
      registers as a self-deployed runner → Provider B: sandboxed=true
```

| Decision | Choice | Rationale |
| --- | --- | --- |
| Rootfs base | Trimmed Debian (~200 MB: bash, bubblewrap, python3, ca-certificates, core libs), reproducibly built, distributed as a GitHub Releases plugin volume | Simplifies the redistribution-compliance review #400 requires; swap to Ubuntu is a one-line change if the review prefers it |
| Workspace | ext4 inside the instance | The 9p `/mnt/c` boundary is a ~10x I/O cliff and breaks the isolation assumption; artifacts reach the host via the existing workspace publication protocol |
| Runner integration | Reuse the self-deployed runner channel (`services/api/src/remote-runner.ts`) | No new wire protocol; answers #643's open question — the plugin center owns registration, the router's stub slot is filled verbatim |
| Network policy | In-instance egress gateway, Linux semantics (`none` default, `domain-allowlist` via consent) | Sandbox network consent works unchanged |
| Lifecycle | Install imports the instance; app exit terminates it (state persists); uninstall deregisters and clears the rootfs | #400's "no dead ends": one-click rollback, no residue |
| Memory | `.wslconfig` limits (default 4 GB / 4 vCPU, wizard-adjustable) | `vmmem` must not take over the host |

## Delivery batches

Each batch is independently deliverable. Estimates are for one engineer familiar with the repository, including unit tests and docs.

| Batch | Scope | Estimate |
| --- | --- | --- |
| B1 | wsl.exe process bridge (UTF-16LE, exit codes, timeouts), instance lifecycle (import / list / terminate / unregister), install state machine + resume journal | 10 d |
| B2 | Reproducible rootfs build chain (pinned versions, SHA256, signing), CI job, SBOM + license summary | 8 d |
| B3 | Runner-in-WSL: in-instance auto-start, token bootstrap, self-deployed registration, health probing, version alignment/upgrade | 8 d |
| B4 | Router integration: fill the stub slot, probe aggregation, hot re-probe after install, downgrade hook end-to-end | 5 d |
| B5 | Desktop UX: six-step wizard with real progress, settings sandbox card (per #1639), failure guidance, rollback, `.wslconfig` controls | 8 d |
| B6 | Test matrix (Win10 2004/22H2, Win11 22H2+), nightly WSL lane in L4, deployment-guide docs | 6 d |

Total: 45 person-days; ~54 with a 20% risk buffer (~2.5 months single-engineer).

## Implementation checklist

- [ ] B1 wsl bridge and instance lifecycle, with journal resume proven by a simulated interruption test.
- [ ] B2 rootfs build reproducible (SHA256 pin); `wsl --import` then bwrap probe passes inside the imported instance.
- [ ] B3 in-instance runner registers and reports ready through the API runner list; a `run_shell` completes end-to-end inside the sandbox.
- [ ] B4 badge switches sandboxed/direct with instance state; downgrade hook fires end-to-end on instance loss.
- [ ] B5 install/rollback journeys complete without a terminal; failures name the specific cause.
- [ ] B6 nightly WSL lane green with planned == executed == passed; docs cover install, rollback and troubleshooting.

## Test design

- Unit: UTF-16LE parsing, dism three-state output in en/zh, exit-code semantics, journal resume; router slot flip and downgrade hook (extend the existing `packages/execution-router` tests).
- Integration (hermetic): in-instance runner registration against a loopback API; capability refresh after simulated instance loss; workspace publication from ext4 to the host view.
- Real-machine journeys (nightly L4): fresh Win11 VM → install → `run_shell` inside bubblewrap (assert via the `/workspace` view and a probe command) → network `none` default holds → domain-allowlist via the consent card → uninstall leaves no residue.
- Regression: POSIX suites unchanged and green; machines without the plugin behave exactly as today.

## Acceptance criteria

See requirement #1690 for the full list. Headline: plugin install on a clean Windows 11 machine yields sandboxed `run_shell` with the Linux `/workspace` behavior; instance loss tightens `always_allow` sessions server-side and offers repair guidance; uninstall leaves no residue; zero regression without the plugin and on POSIX; `pnpm ci:l1` and the relevant `pnpm test:shared` slices pass.

## Risks

| Risk | Level | Mitigation |
| --- | --- | --- |
| wsl.exe output encoding varies by version/locale | Medium | Trust exit codes over stdout parsing; encoding handled and unit-tested in the B1 bridge |
| Enterprise policies disable virtualization/WSL | Medium | Probe reports honestly; Provider A keeps working (status quo) |
| Rootfs redistribution compliance | Medium | B2 gated on the review; Debian chosen to simplify it; SBOM + license summary produced by the build |
| In-instance runner version drift | Medium | Version-alignment check marks upgrade-pending rather than silently running |
