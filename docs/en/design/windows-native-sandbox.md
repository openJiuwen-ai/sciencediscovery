# Windows native sandbox (AppContainer) — design

Status: draft for issue #1690. Baseline `4594a4a36`. This document is the frozen v1 threat model and capability statement for the Windows-native sandbox; it is intentionally honest about where AppContainer isolation is weaker than bubblewrap/seccomp on Linux or Seatbelt on macOS.

## Goal

Run `run_shell` / `run_python` on Windows 10+ (x64) without WSL, without a kernel driver and without an installer that needs elevation, using only in-box Windows APIs: an AppContainer profile, explicit ACL grants, a low-integrity restricted token, a Job Object and process mitigation policies, launched by a small native helper `sdbox.exe`.

Out of scope: stronger-than-user isolation, anti-malware guarantees, hiding host paths from the process, GUI isolation beyond AppContainer defaults, and Windows versions below the supported floor.

## Threat model

Protected against a compromised or misbehaving agent process running inside the sandbox:

| Asset | Control |
| --- | --- |
| Files outside the granted roots (user profile, other drives, credentials in `%APPDATA%` / `%USERPROFILE%`) | AppContainer SID + explicit DACL grants: the token has no ACE on those paths, so opens fail with access denied. No `--ro`/`--rw` grant means no access. |
| Writes to system locations and other users' data | Low-integrity token plus AppContainer default deny; only granted roots get write ACEs. |
| Network egress by default | Zero capabilities (`internetClient`, `privateNetworkClientServer`, `internetClientServer` all absent) → Winsock initialization/`connect` fails. No proxy-only fallback: the process itself cannot open sockets. |
| Orphaned child processes after a run is cancelled | Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`; every descendant joins the job automatically. |
| Process escaping via elevated/signed-binary tricks | Process mitigation policies: no remote image loading where supported (`IMAGE_LOAD_NO_REMOTE_ALWAYS_ON`). The Microsoft-signed-only image policy is **not** enabled: the sandbox must run user-installed interpreters such as micromamba's `python.exe`, which are not Microsoft-signed. AppContainer already blocks admin-level operations; the restricted token removes `BUILTIN\Administrators` and powerful privileges. |

Not protected against (state plainly in user docs):

- Kernel or hypervisor vulnerabilities, hardware side channels, rowhammer-class attacks.
- Attacks that rely on graphics and windowing system calls. The "disable win32k system calls" mitigation is **not** enabled: measured on Windows, it makes extension libraries that carry their own initialization routine fail to start inside the container (`0xC0000142`) — Python's `_ssl`, `_hashlib` and `_ctypes` are all affected — and Program evolution has to load them. The policy would have narrowed the attack surface further, on top of the other two mitigations (no remote image loads, the AppContainer boundary); availability was chosen over that narrowing here. Item 8 of `native/sdbox/escape-check.mjs` pins this trade-off.
- A process that abuses functionality reachable through the readable `ALL APPLICATION PACKAGES` surface (system binaries, shared folders explicitly granted `--ro`, world-readable data) — the same exposure exists for any Windows AppContainer app.
- Covert channels via timing, CPU/disk usage or system-wide named objects readable by `ALL APPLICATION PACKAGES`.
- Processes deliberately left running with `run_shell` background semantics beyond the job lifetime; closing the job kills them.
- Anything the user explicitly grants with `--rw` (the workspace is writable by design; symlinks inside a granted root that point outside are resolved by the OS ACL check and stay denied).

Honest comparison with the other platforms:

| Property | Linux bubblewrap + seccomp | macOS Seatbelt | Windows AppContainer (this design) |
| --- | --- | --- | --- |
| Path visibility | mount namespace remaps the view; denied paths are not present | sandbox profile denies by path | ACL-based: denied paths are still *visible* (enumerable if the parent is listable), access is denied on open |
| Syscall granularity | seccomp-bpf filter | Seatbelt policy operations | no syscall filter; only mitigation policies (no remote image loads) |
| Network off | network namespace with no interfaces | deny network* operations | zero capabilities; Winsock fails at initialization/connect |
| Write confinement | read-only bind mounts | file-write* deny rules | ACE grants only on `--rw` roots |
| Escape surface | kernel namespace bugs | Seatbelt bugs | AppContainer boundary bugs; weaker than a dedicated VM |
| Elevation needed | user namespaces (sometimes disabled) | none | none (loopback exemption is NOT used; it needs admin) |

## Filesystem model

`sdbox.exe` takes explicit grants on the command line and touches only those paths in the DACL of the AppContainer SID:

- `--rw DIR` — grant FILE_ALL_ACCESS to the container SID on `DIR` (propagated to the subtree). Used for the workspace and the run temp directory.
- `--ro DIR` — grant FILE_GENERIC_READ | FILE_GENERIC_EXECUTE to the container SID on `DIR` and descendants. Used for the micromamba prefix and data directory.
- System directories under `%SystemRoot%` remain readable through `ALL APPLICATION PACKAGES`; nothing is granted there by this design.

Each grant is recorded as an explicit ACE for the container SID on the granted path's DACL: `sdbox.exe` uses `SetEntriesInAclW(SET_ACCESS)` to replace only that SID's own ACE and never rewrites ACEs for other SIDs. The grant step runs on **every** execution, once per `--ro`/`--rw` argument (`GetNamedSecurityInfoW` → `SetEntriesInAclW` → `SetNamedSecurityInfoW` each time). **Every execution gets its own AppContainer profile** (`sciencediscovery-agent-<random>` per launch), so concurrent or later launches never share a SID. When the child tree has exited, `sdbox.exe` revokes the ACEs it added on the granted roots (Windows propagates the removal to inherited child ACEs) and deletes the profile it created; a launch therefore leaves no residual access behind. The `--probe` path keeps its fixed `sciencediscovery.sdbox.probe` profile and deletes it after the probe. The launcher still never grants `%USERPROFILE%`, `%APPDATA%`, drive roots or the registry.

## Network modes

| Mode | Behavior | Notes |
| --- | --- | --- |
| `none` (default) | zero capabilities; process cannot open Winsock | Runner advertises `modes: ["none"]`, `enforced: true`, `enforcement: "appcontainer"` when the provider is usable |
| `domain-allowlist` | egress broker started inside the container's own network context; requests are mediated by the runner's existing gateway | Uses a container-internal broker, NOT a loopback exemption (which requires administrator rights and would break the no-elevation promise). The refusal path is honest: if the broker cannot start, every connection fails and the run reports it |
| `open` | `internetClient` capability granted | Only when the run's network setting asks for it |

## Launcher `sdbox.exe` (bwrap-shaped CLI)

```text
sdbox --profile <name> [--ro DIR]... [--rw DIR]... [--env K=V]... [--cwd DIR]
      [--no-network | --network open] [--timeout-ms N] [--probe] -- <command> [args...]
```

- Creates the AppContainer profile for the launch's unique `--profile` name (derived SID), grants the requested roots to that SID, and on exit revokes those ACEs and deletes the profile it created; a launch without `--profile` generates a unique name itself. The `--probe` path uses its own fixed profile and deletes it after the probe.
- Builds the restricted low-integrity token with the AppContainer SID; creates the process suspended in a Job Object with kill-on-close; assigns the process to the job before resuming.
- Sets mitigation policies before creating the process (`STARTUPINFOEX` with `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES`, plus job limits). Only "no remote image loading" is enabled today; "disable win32k system calls" is **not** enabled — see the "Not protected against" list for why.
- `--probe` prints a machine-readable capability line (`appcontainer=ok|fail;<reason>`) and exits 0/1; the `sandbox-capability` probe consumes it.
- Propagates the child exit code; writes diagnostics to stderr only.

## Decisions recorded for v1

| # | Decision | Choice | Why |
| --- | --- | --- | --- |
| D1 | Signing path | Azure Trusted Signing for the release artifact; unsigned dev builds are allowed only behind an explicit env override | Maintainer decision; no signing config exists in the repo today |
| D2 | Allowlist transport | egress broker inside the AppContainer (no loopback exemption) | No elevation; loopback exemption needs admin (F18) |
| D3 | CI lane | add `os: windows` tagged profile and a path-filtered PR job; full suite on daily/release | PR profile is currently fixed to linux (F19) |
| D4 | Design documentation | this file (en + zh) lands with the implementation PR in `docs/*/design/` | Prior design commit `2c3ee942` is unreachable (F23) |
| D5 | ACE revocation | Each execution uses a unique AppContainer profile/SID; `sdbox.exe` revokes the ACEs it added and deletes the profile it created at launch exit; only `--probe` keeps a fixed profile (and deletes it) | Resolves the review finding: a grant can no longer outlive its execution or leak to a concurrent or later launch sharing a SID |
| D6 | Windows default provider | `auto` resolves to `appcontainer` on Windows, the same way macOS gets Seatbelt and Linux gets Bubblewrap — the installer on all three desktop platforms enables its native sandbox by default (owner decision 2026-11-26). When the launcher is unavailable the degradation follows the established macOS behaviour: a failed startup probe (`sdbox.exe --probe`, 10 s ceiling) blocks nothing and shows no dialog, the session runs direct, and the one place it shows is the sandbox status row in 设置 › 连接 › 沙箱网络; the Runner probes again at startup and on failure falls back to `none`, recorded in `/health.sandbox.attempted`. The installer carries `sdbox.exe`, so no extra path is needed (a source checkout can pass `--sdbox <path>` or `SCIENCE_AGENT_SDBOX_PATH`); an explicit `SCIENCE_AGENT_SANDBOX_PROVIDER=none` remains available | The shipped behaviour has to match macOS/Linux: the Windows installer is sandboxed by default. The earlier reason for keeping `auto` on direct execution — that machines whose probe fails would fall back silently and misreport the shipped behaviour — is answered by the status row (the fallback is no longer silent), and the Runner's own probe-and-fallback keeps a missing launcher from locking the user out. `scripts/package-sd-windows.sh` (compiled in the dist stage) and `assemble-backend.mjs` (`--expect-sdbox` gate) carry `sdbox.exe`. Scope note: Program evolution on Windows is confined through the same `sdbox.exe` launcher (the Python sidecar's `appcontainer` backend), matching macOS — it runs direct after a per-run confirmation only when the launcher's probe fails, and the status row says so. Its reach is narrower than an agent run's: candidate code works only inside the run's own temp directory, so it is granted the interpreter directory read-only and that temp directory writable, and never the user's workspace |

## Acceptance criteria

1. Inside the sandbox, reading `%USERPROFILE%` fails and writing the workspace succeeds (probe evidence).
2. Network is off by default (zero capabilities; a connect attempt fails); allowlist mode works through the mediator when the run's policy approves it; refusal path is honest.
3. If the sandbox cannot start or fails its probe, the runner falls back to today's direct path explicitly and fail-closed — `always_allow` is refused/locked while the run is unsandboxed (governance wiring required before claiming fail-closed).
4. Zero regression: Linux/macOS paths and the `bubblewrap | seatbelt` enum semantics are unchanged; POSIX suites stay green.
5. Gates: `pnpm ci:l1` and the related `pnpm test:shared` slices pass; the new `windows-latest` lane is green (planned == executed == passed).
6. Every branch that switches on `SandboxKind` (executor, server network capability, desktop shell) has test coverage for `appcontainer`.
7. Sandbox status line and Recheck live in `apps/desktop` and are mapped in `source-test-map`.
8. This design is consistent with the final implementation.

## Delivery batches

| Batch | Content |
| --- | --- |
| B0 | Freeze threat model and this design document (en + zh); record the four decisions above |
| B1 | `sdbox.exe`: AppContainer profile/LSA, ACL grants, restricted token, Job Object, mitigation policies, CLI, `--probe`, build script, escape self-test |
| B2 | `appcontainer` provider in `sandbox-capability` (probe, cache, message) + `SandboxKind` extension in shared schema + branch audit |
| B3 | Runner win32 path: `executor.ts` `appcontainer` branch (launch arguments to `sdbox.exe`), `server.ts` provider resolution/readiness, wire `ExecutionGovernance` so unsandboxed runs cannot select `always_allow` |
| B4 | Network three modes: default zero-capability; allowlist broker; honest refusal; capability reporting |
| B5 | Router descriptor/badge and desktop settings status line + Recheck (preview required before UI change) |
| B6 | Tests, `os:windows` profile + path-filtered PR job, nightly real-device journey, docs updates |

## Test design

Unit: CLI argument construction, per-launch unique profile names, ACL grant convergence (repeated runs converge to the same ACE for one SID), per-launch cleanup (revoked ACEs and deleted profile), provider probe parsing/caching, schema enum validation, `SandboxKind` branch selection, refusal messages.
Integration: on Windows, `sdbox.exe --probe`; sandboxed read-denied/write-allowed; two executions with different granted roots stay isolated from each other and the same profile name cannot read a root after its launch exited; network zero-capability failure; job kill-on-close with a child process; fallback path reports honestly.
End-to-end: runner executes `run_shell`/`run_python` in a real AppContainer on a Windows host and the probe evidence matches the contract.
