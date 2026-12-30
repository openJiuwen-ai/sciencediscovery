# Sandbox Execution: `services/runner`

Runner is a rootless executor. Ordinary Agent execution uses `run_shell`, including `python -m`, Python files and `Rscript`, inside a Bubblewrap/seccomp sandbox with its Agent×Runner Workspace. Each call starts a fresh process; cwd, exports and interpreter memory do not carry across calls. Sandbox network access defaults to `none`; see §3.1. Runner also manages micromamba environments. Its default listener is `127.0.0.1:4311`, with API as its client.

## 1. Source structure

| File | Responsibility |
|---|---|
| `server.ts` | Routes, bearer/HMAC auth, Workspace admission and execution queue, startup preflight |
| `executor.ts` | Ephemeral Bubblewrap construction, quota/timeout, workspace snapshots |
| `execution-manager.ts` | Managed Shell lifetime, status/logs/cancel and committed Workspace receipts |
| `kernel-manager.ts`, `shell-session-manager.ts`, `session-env-profile.ts` | Legacy internal primitives; HTTP execution no longer starts persistent workers or injects saved profiles |
| `environment-store.ts` | micromamba catalog, in-place named environments and revision records |
| `npu-broker.ts` | Optional Host NPU Broker that starts allowlisted host NPU workloads under Runner control |
| `workloads/` | Broker default workload allowlist, Ascend smoke probe, and controlled adapters |
| `seccomp.ts` | x86_64/aarch64 BPF generated under runner runtime; baseline, network, and no-egress NPU compatibility profiles |
| `egress-gateway.ts` | Host-side exit for sandbox network access: a UDS HTTP service reused per policy revision, allowed domains and address classification |
| `egress-bridge.ts` | In-sandbox TCP→UDS bridge script, host interpreter probe, and bwrap bind arguments |
| `request-auth.ts` | HMAC-SHA256 token/timestamp/body hash with 30-second freshness |

## 2. HTTP surface

`GET /health` is unauthenticated. Status, environments/revisions/setup, and kernel teardown require bearer auth. `/execute` and `/execute-shell` additionally require timestamp/signature headers. When the NPU Broker is enabled, `GET /npu/workloads` uses bearer auth; `GET /npu/jobs?session_id=...` and job status/log/result endpoints use bearer auth plus Session checks; `POST /npu/jobs` and job cancel also require the freshness signature. Reusing an `executionId` within 60 seconds returns 409.

## 3. Sandbox construction

### Availability and repair

Installation, building and starting the workbench do not require a usable local sandbox. Source/Docker startup and the binary launcher keep API/UI running if the local Runner is unavailable. Agent turns without code execution may continue; a missing local Runner does not select or validate remote execution on its behalf.

Each Runner probes its own executable and sandbox profile. Authenticated `GET /health` includes `execution` with `instanceId`, `checkedAt`, dependency availability, sandbox usability, readiness and a diagnostic reason. Authenticated `GET /execution-capability` reads the cached report; `POST` refreshes it after repair, including the shared sandbox profile cache. API exposes these operations at `/api/runners/{runnerId}/execution-capability`. Older Runners without this endpoint have unknown readiness and must be upgraded, not assumed safe.

Runner settings show readiness and a **Recheck** button. The Agent can call `check_runner(runner_id?)` to refresh the target-side capability report without using a sandbox. This tool is diagnostic only: it does not execute code or request user input.

Session `runnerRecovery` selects pre-dispatch failure handling, and applies to the main Agent and its children. Omitted or `"fail"` preserves immediate `RUNNER_UNAVAILABLE` results without an automatic card; the Agent can explain the blocker and finish, continue unrelated work, or explicitly use `wait_for_runner`. Set `runnerRecovery: "ask"` through Session creation or `PATCH /api/sessions/{sessionId}` to opt in for subsequent runs. This is separate from execution authorization and has no settings UI.

With `"ask"`, when execution readiness fails before dispatch, the framework automatically pauses the execution tool, suspends its external-wait deadlines and displays a recovery card. This does not depend on the model calling `wait_for_runner` or saying it is waiting. The card identifies the Agent and attempted operation and offers repair/recheck, an available authorized Runner, or cancel-operation. Displaying these choices does not repair, install, switch machines or execute code. Each operation has its own decision.

Recheck and switch refresh readiness. If the selected route remains unavailable, the framework keeps the operation paused with updated diagnostics until another user decision; it does not poll automatically. Once ready or cancelled, the original call returns `RUNNER_UNAVAILABLE`, `dispatched: false`, an `operationId`, diagnostics and a `recovery` decision. It **never executes or replays the old call**. A new execution requires a new Agent tool call, with inputs and environments prepared on a switched Runner and normal permissions still enforced. After cancellation, the Agent must not resubmit the operation without a new user request. `wait_for_runner` remains available for unresolved operation IDs returned under `"fail"`.

Run cancellation, process shutdown or a ten-minute decision timeout clears the wait. Cards survive browser reloads via `GET /api/sessions/{sessionId}/execution-blocks`; responses use `POST /api/sessions/{sessionId}/execution-blocks/{id}`. These are in-memory waits, not recovery across API restarts. Repeated/stale responses cannot dispatch code. Runner settings periodically read the cached report so Agent-initiated checks are reflected there too.

The Runner also rejects unavailable sandbox execution with HTTP 503 and `EXECUTION_UNAVAILABLE`, before reserving the execution ID. Read/cancel/management endpoints remain accessible. There is **no unsandboxed fallback**, and Always Allow does not disable sandboxing. A successful probe verifies sandbox construction, not every scientific package or GPU dependency. Tool trajectories record checks and blocked outcomes; API operational logs contain `runner_wait_requested` and `execution_decision`; Runner logs contain `execution_unavailable`. Direct host execution requires the separate explicit consent flow described below on a reachable local or configured remote Runner.

### Sandbox profile

Startup checks required Bubblewrap options and executes a probe; failure marks execution unavailable without preventing management startup. Two parts of the sandbox shape can be refused by the environment, and both are settled by probing rather than guessing. `/proc` is settled first and `--disable-userns` second, on whichever `/proc` shape was chosen, so neither can be misdiagnosed as the other.

`/proc` defaults to `--proc /proc`, giving the sandbox its own procfs so it sees only its own processes. Docker's default readonlyPaths/maskedPaths make the kernel refuse that mount in the sandbox's own pid namespace (`Can't mount proc on /newroot/proc: Operation not permitted`); the runner then falls back to `--ro-bind /proc /proc` and warns. Executions still run, but the sandbox sees the container's process list. The official Compose file keeps the stronger shape with `systempaths=unconfined`; the fallback is never the default, and `privileged` is not the way to avoid it.

`--disable-userns` is added only when a probe proves it usable here, not based on the version or on `--help`: the option works by writing `user.max_user_namespaces`, so under LXC and container runtimes that mount `/proc/sys` read-only it fails and aborts the whole launch even on Bubblewrap 0.8+. The probe runs a minimal sandbox with the option, then without it, which separates an old Bubblewrap that rejects the unknown option from an environment that refuses the sysctl write, and both from a host where no sandbox builds at all. Whenever the option is omitted the runner warns and every other protection — namespaces, seccomp, the mount allowlist — is unchanged, so executions still run. Readiness and execution share this detection (`packages/sandbox-capability`). Workbench startup no longer requires launcher sandbox preflight to pass; the selected Runner reports execution readiness.

```text
--die-with-parent --new-session --unshare-all --unshare-user [--disable-userns]
--cap-drop ALL
read-only /usr plus system links, /dev; tmpfs /tmp
--proc /proc, or --ro-bind /proc /proc when a fresh procfs is refused
hide host Python/R when managed environments are enabled
read-only selected environment at /opt/science-env
bind Agent×Runner Workspace read-write at /workspace
--clearenv plus runner baseline; cwd selected explicitly for this call
--seccomp 3
```

Legacy synchronous requests abort on disconnect. Managed Shell Executions survive a client waiting deadline or disconnect; cancellation is explicit through the Execution management endpoint.

The macOS Seatbelt backend has no mount step at all: it denies by default and grants read/execute on the system trees instead. Its Shell `PATH` is assembled by `sandboxPathEntries` (`services/runner/src/executor.ts`) and `services/runner/src/system-path.ts`: the Command Line Tools directory or a selected environment's `bin` comes first when present, followed by core system directories (`/usr/bin:/bin:/usr/sbin:/sbin`), and then existing directories from `/etc/paths`, `/etc/paths.d/*` (for example `/Library/TeX/texbin`), and Homebrew (`/opt/homebrew/bin`, `/opt/homebrew/sbin`, `/usr/local/bin`, `/usr/local/sbin`) whose real paths fall inside `SEATBELT_EXECUTABLE_SUBPATHS` (`services/runner/src/seatbelt.ts`). Keeping core system directories ahead of third-party paths prevents Homebrew from silently shadowing system `python3`, `git`, or `bash`, and filtering against `SEATBELT_EXECUTABLE_SUBPATHS` keeps `PATH` aligned with the sandbox profile without widening it (#2072, #2969). Only name resolution changes: a tool that needs something the sandbox blocks still fails, as `ping` does with `ping: sendto: Operation not permitted`, and user-home toolchains (for example `~/.local/bin` or `~/.cargo/bin`) stay outside the sandbox read scope. The Linux sandbox keeps `/usr/bin:/bin`, so a command that depends on a macOS-only utility is not portable between the two; use `cksum`, `shasum` or `python3 -c 'import hashlib …'` when it must run on both.

The Seatbelt profile also lets a command use its own file descriptors. `/dev/fd/N` is readable and writable, which is where `/dev/stdin`, `/dev/stdout` and `/dev/stderr` resolve, and `/dev/zero` is readable, so process substitution (`cat <(…)`), a redirect to `/dev/stdout` and `dd if=/dev/zero` work inside the sandbox. Nothing else under `/dev` is granted and `/dev/zero` stays read-only (#2280). `node test/api/sandbox-shell-idioms-journey.mjs` runs these idioms against a production Runner on a Mac.

### 3.1 Sandbox network access

Sandbox network access is a system setting. API snapshots it into every Permission Epoch (`networkPolicy` plus `networkAccess`, including a content-derived `revision`) and Runner shapes the sandbox from that snapshot. It is unrelated to the Network proxies settings, which govern the API/Gateway/MCP's own outbound calls and never affect sandbox code.

| Mode | Sandbox |
|---|---|
| `none` (default) | Exactly the historical behavior: `--unshare-all`, no `--share-net`, baseline seccomp denying every socket syscall, no channel mounted, no outbound environment injected |
| `domain-allowlist` | **Still** `--unshare-all` and **still no** `--share-net`. The only exit is a bind-mounted Unix domain socket |

The `domain-allowlist` data path:

```text
sandbox process (own netns, no interface)
  └─ HTTP_PROXY=http://127.0.0.1:18118
       └─ egress bridge (inside the sandbox, on the sandbox's own loopback)
            └─ /run/sciencediscovery/egress.sock (bind mount)
                 └─ egress gateway (in the runner process, runner's own user)
                      └─ allowed domains only → internet
```

Properties:

- **No root, no CAP_NET_ADMIN, no socat dependency.** The bridge is a product-owned stdlib Python script; its interpreter and standard library are bind-mounted read-only under `/opt/sciencediscovery-net/`. When the host has no usable python3 the mode fails closed and `/health.sandboxNetwork` reports why.
- **The host socket lives in a short runtime directory**, not in the data directory: `$RUNTIME_DIRECTORY` (systemd `RuntimeDirectory=`), `$XDG_RUNTIME_DIR`, `/run/user/<uid>`, `/tmp` in that order, with `<dataDir>/eg` only when none of them is usable. Each candidate is created `0700` and checked for ownership before use, so the length of `SCIENCE_DISCOVERY_DATA_DIR` no longer decides whether network access works; the sandbox always sees the fixed `/run/sciencediscovery/egress.sock`.
- The bridge listens before it forks and runs the real workload as its child with inherited stdio; the child's exit status is passed through.
- seccomp switches to the network profile: it allows only the socket family (`socket/connect/bind/listen/accept/accept4/socketpair`) and keeps denying ptrace, mount, setns, bpf, keyring, io_uring and the rest. Raw and packet sockets need `CAP_NET_RAW`, which `--cap-drop ALL` already removes.
- Entries are `example.org` or `*.example.org` (label-boundary match, never the apex), optionally with `:443` to pin a port. IP literals are rejected both as entries and as request targets, **except the loopback hosts** `127.0.0.1` and `localhost` (with an optional `:port`), which are accepted as explicit loopback entries.
- **Loopback entries (#2817)** authorize exactly one loopback host and port: `127.0.0.1:8000` allows `127.0.0.1:8000` only, a portless `127.0.0.1` allows any port on that host, and `localhost` never authorizes `127.0.0.1` (or vice versa) — the entry matches the host string the program itself calls. Nothing is resolved: the gateway dials `127.0.0.1` on the runner's host, which is how a local scoring service (an `npu_job` evaluator calling `http://127.0.0.1:<port>`) becomes reachable from a sandboxed program. The same bridge and audit log carry the request, and the entry is a standing grant like any other allowlist entry: sandboxed code can reach that host:port, so only add one when the service at that port is meant to be reachable by sandboxed workloads. Under `none` mode nothing changes — a loopback call there is refused by the sandbox's own empty namespace (`Connection refused`, reported with a `SANDBOX_LOOPBACK_REFUSED` diagnostic naming the allowlist path).
- The gateway resolves the name, classifies the addresses, rejects loopback, link-local and private space by default, and connects to the approved address so DNS cannot change between check and connect. An internal mirror can be enabled explicitly.
- Boundary: **TLS is not intercepted**. Filtering is by CONNECT / absolute-URI host name, so a broad entry remains a broad grant.
- Changing the policy rotates the Permission Epoch; new executions use the new policy snapshot.
- Scientific environment install networking (conda channels, pip index, offline cache) is independent of this policy.

#### In-conversation network consent

Before a Skill script or command needs HTTP access, the Agent calls
`request_sandbox_network` with exact `hosts` (optional `:port`), a short
`purpose`, and the intended `runner_id`. In Ask mode this pauses on a
conversation permission card showing the hosts and purpose. Allow once or
Allow same type returns a one-use `authorizationId`; pass it as
`network_authorization_id` on a **new** `run_shell` call. Always Allow
automatically approves these exact-host permission requests.
An explicit tool request declares hosts up front; an attributed allowlist denial
can also create that request after the failed execution. It returns a token
without replaying the execution. Only newly approved hosts are added; configured
allowlist entries remain allowed, and configured `open` remains open. Wildcards,
URLs and IP literals are not accepted by this consent path — a local scoring
service is authorized through the allowlist's loopback entries (above), not
through in-conversation consent, because evolve scoring executions read the
session's standing epoch rather than a one-use consent epoch.

Declare **all known required hosts together up front**. For example, if a script
needs both `a.example.org` and `b.example.org`, request both in one `hosts` list.
Approvals do not accumulate across executions: an observed denial includes only
hosts attempted in that execution. A script that stops at its first failure can
otherwise alternate between single-host requests. If another required host is
discovered, reconcile the previous execution's effects, then request the complete
known host set for a safe **new** execution. Consent never replays the script.

The token belongs to this Agent, run and Runner. It is consumed before
submission, including when the submission outcome is uncertain. Matching
consent covers the identical host set and scope during that Agent run;
revoking its grant invalidates unused tokens. It cannot pass to children,
another Runner or a later run. The execution receives a separate immutable
network epoch preserving configured access and adding approved hosts, with
the deployment's private-address filter and
outbound route. Neither the global setting nor the shared Session epoch is
expanded, and calls without a token retain their normal policy.

The token is also bound to the command, cwd and Runner of the execution that
produced it. A new `run_shell` carrying the token for exactly that command, cwd
and Runner reuses the shell approval already granted, so the network card is
the only new decision. A changed command or cwd, a token from an explicit
preflight request, or a shell approval that was auto-granted by Always Allow
asks for shell approval again (under Always Allow it is still auto-approved). A
different Runner or a consumed/foreign token is rejected before any card; a
revoked grant asks for shell approval again and is then rejected when the token
is consumed. The re-approved call still spends the token exactly once. This
reuse does not inherit Always Allow or direct-execution consent.

In allowlist mode each Shell execution has its own gateway. Missing-domain
denials return `networkDeniedHosts`, mark managed execution as failed even if
a script catches the HTTP error, and open the same permission card while the
owning run is active. The resulting `networkPermission` contains a decision
and, when approved, a token for a new call. **Nothing replays automatically**:
inspect output, files and remote effects before deciding whether a new call is
safe. Reconcile unknown execution outcomes before resubmitting. Unsupported
observed host names stay blocked with per-host reasons in
`networkPermission.blockedHosts`; they do not suppress cards for valid denied hosts.
Private-address or outbound-route failures do not authorize a bypass through this card.

Deny, cancellation or dismissal/expiry leaves egress blocked. Required
retrieval must be reported as blocked/incomplete with its reason; do not
silently substitute a web-search-only report that appears complete. In `none`
mode the baseline socket filter, private namespace and absence of a bridge are
unchanged. An opaque script cannot reliably reveal its intended hosts there:
its failure remains visible, and the Agent/Skill must explicitly declare known
hosts to request access. Automatic host-specific discovery is **not promised**.
Because the socket filter rejects outbound connections below the gateway, a
blocked command can look like a DNS outage (`curl: (6) Could not resolve
host: …`). When such a resolver or unreachable wording appears in a failed
Shell execution under `none`, the result carries a stable
`SANDBOX_NETWORK_DISABLED` diagnostic whose `instruction` says that sandbox
network access is disabled for this execution and how to request access, and
the `run_shell` model view includes the effective `networkPolicy`. The
diagnostic reports the policy, not a host: `networkDeniedHosts` stays absent
because no gateway observed a denial. Successful commands and failures without
such wording do not receive this diagnostic.
Skill authors should identify required hosts and instruct the Agent to request
them before running their scripts. MCP/Web host-side access and durable System
configuration → Sandbox network settings remain separate. A preflight banner
may assist discovery but does not replace live conversation consent.

#### In-conversation directory consent (D1, read-only)

When the user asks the Agent to read a host path outside the sandbox (for
example `/HyperAI-Data/.../report.md`), the bwrap mount allowlist leaves that
path invisible (`ENOENT`) by default. The Agent calls `request_directory_access`
with the exact **absolute directory paths** the user named (1–8 per
declaration), a short `purpose` and the target `runner_id`. In Ask mode this
pauses on a conversation permission card; the user **approves (read-only) or
denies** — no read-write option exists (host writes go through
`request_direct_execution`).

Approval returns a one-use `authorizationId`, passed as
`directory_authorization_id` on a **new** `run_shell` call. The Runner
re-validates each mount before binding: `realpath` canonicalization, must be a
directory, denied roots (the root itself and every directory under it — a mount
of `/etc/ssh` or `/root/.ssh` is the credential read the root refusal exists to
stop; macOS denies the whole `/private` tree and its data-volume alias
`/System/Volumes/Data`, because realpath resolves `/etc` and `/var` underneath
it; the service account's home tree; the Runner data dir and its parents), no
overlap with the data dir, a mount path that never collides with a
sandbox-reserved root or subtree (`/workspace`, `/skills`, `/tmp`, `/usr`, …
— `/workspace/sub` would shadow a workspace subtree the launch owns), no
`.`/`..` segments in the approved path, at most 16 mounts, deduplicated by
mount path. The bind is `--ro-bind <realpath> <approved path>` — **the sandbox
tree sees the bind exactly at the path the user's card showed**, even when the
approved path is a host symlink. The mount is **read-only**: writes fail at
the filesystem layer (EROFS) with no interception code. Inputs that need
changes should be copied into `/workspace` first. The denied-root list is
defined once in the schema package (`DENIED_DIRECTORY_MOUNT_ROOTS` /
`DENIED_DIRECTORY_MOUNT_ROOT_ALIASES`) and imported by both the API consent
gate and the Runner guard, so the two layers cannot drift apart.

Token semantics mirror the network consent: the token belongs to this Agent,
run and Runner; it is consumed before submission and cannot be replayed or
accumulated across executions; the authorized snapshot lands on a derived
Permission Epoch's `directoryMounts` (epoch id gains a `:directory:` suffix),
which restarts persistent kernels/shell sessions onto the new binding.
Persistent sessions do not accept request-level one-use tokens. Denied,
consumed, foreign or revoked tokens are rejected before any card appears.
Old epochs / old Runners (no `directoryMounts` field) keep their behaviour
(readers degrade to "no extra mounts"). One deliberate difference from network
consent: **directory consent is never auto-approved** — even under
`always_allow` (Full access) the card must appear (like `direct_code`: this
grant hands host data to a model-driven caller and requires a human decision),
so no `permission.auto_authorized` timeline path exists.

Windows (provider `none`) does not resolve POSIX mounts and is unchanged; on
macOS the Seatbelt side adds consented directories to `readPaths`, preserving
the readable-not-writable cross-platform semantics.

#### Local context selected in the composer (read-only Session mounts)

This is separate from Agent-initiated D1 consent above. When the user attaches a
local file or folder through the composer's **Files** / **Folder** picker, the
desktop records a `local_path` composer reference. The path is read-only context,
not a workspace copy: `localContextMountsFromReferences` validates the approved
spelling and its canonical target (absolute, no `.`/`..` segments, length and
control-character limits, exists, file/folder kind matches, not a denied root or
reserved sandbox path, and not a home/credential refusal), then the API adds
`{ kind, path }` entries to the Session's Permission Epoch through
`extendSessionPermissionEpoch`.

- **Home rule.** The user-selected path may be under the service account's home
  directory. The home directory itself, any ancestor of home, and every
  credential subtree in `DENIED_HOME_CONTEXT_SUBTREES` (`.ssh`, `.gnupg`, `.aws`,
  `.azure`, `.kube`, `.docker`, `.config/gcloud`, `.config/gh`, `.netrc`,
  `.git-credentials`, `.npmrc`, `.pypirc`, `Library/Keychains`) are refused,
  together with any ancestor of a credential subtree: `~/.config` and `~/Library`
  are refused because binding them would expose `~/.config/gcloud`,
  `~/.config/gh` or `~/Library/Keychains`. Paths such as `~/.config/other` and
  `~/Documents` remain allowed. `homeContextPathDenial` in the schema package is
  the single shared gate used by the API admission check and the Runner guard.
- **When it is added.** A normal run extends the epoch only after validation and
  just before the message is persisted, so a rejected message (including one over
  the 16-item cap) widens nothing. A queued message consumed by a running turn
  never starts its own run; its delivery path validates the references and
  extends the Session epoch before the message is handed to the model at the next
  turn boundary. If validation or extension fails, the queued run fails with
  that error and the message is not written. Mounts are Session-scoped,
  deduplicated by kind and path, pruned when a file is already inside a mounted
  folder, and limited to 16 items. Removing a composer chip does not revoke a
  mount, and later epoch rotations keep the accumulated set.
- **Runner and remote filtering.** The local Runner re-validates every mount
  before binding: `realpath`, existence and kind must match; D1 denied roots,
  reserved sandbox paths, home/credential denials and the Runner dataDir overlap
  are refused; bind is `--ro-bind <realpath> <approved path>` on Linux and
  read-only Seatbelt paths on macOS. `permissionEpochForRunner` hands the epoch
  unchanged only to the local Runner (`LOCAL_RUNNER_ID`); a remote Runner gets the
  epoch with `directoryMounts` entries that have `kind` stripped, leaving only
  D1 ticket mounts. Windows (provider `none`) has no OS sandbox and cannot
  enforce read-only, which the composer warns about.

### 3.2 Ascend NPU inside the sandbox

Selected Ascend chips are handed to the sandbox. An earlier revision of this document said they could not be, because a probe inside the bwrap namespace failed with `Container ID verify failed (session ct_id=0; device ct_id=...)`. That was measured while the host's whole `/dev` was visible, and it is what the driver does in that situation rather than a limit on device passthrough: inside a mount namespace the driver enumerates the cards it can see under the caller's `/dev`, all-or-nothing, so one card claimed by another tenant fails the call for every card. Exposing only the selected chips removes the condition, and `npu-smi info` and MindSpore both run inside the sandbox on a 910B3.

What the launch does:

- Keeps bubblewrap's fresh `--dev /dev` and adds one `--dev-bind` per selected chip, plus the management nodes the host actually has (`davinci_manager`, `devmm_svm`, `hisi_hdc`). A chip nobody selected is not present in the sandbox at all.
- Renumbers the selection from 0 in ascending device order, so rank 0..n-1 is `/dev/davinci0..n-1` whatever the host numbering is.
- Restates the CANN environment that `--clearenv` would otherwise wipe, including `/usr/local/Ascend/driver/lib64/common` on `LD_LIBRARY_PATH` (it holds the `libc_sec.so` that `libascend_hal.so` links), and binds `/etc/ascend_install.info` read-only when present.
- Prefixes `/usr/local/bin` to `PATH` only for a launch that carries chips, so `npu-smi` resolves as a command there and a non-NPU sandbox keeps the PATH it always had.
- Keeps `--unshare-all --unshare-user --cap-drop ALL` and the effective network policy. The sandbox receives single-record `passwd` and `group` files for the Runner UID/GID because CANN GE/TBE treats a failed `getpwuid` lookup as fatal even though basic MindSpore tensor operations tolerate it. NPU launches use a dedicated seccomp variant that permits the socket-family calls used while CANN/TE imports its Python modules. They receive no egress bridge and retain a private network namespace, so `networkPolicy=none` still has no external route. Ordinary non-NPU launches keep the baseline profile, and ptrace, mount, setns, bpf, keyring, io_uring, and the other baseline denials remain in force for NPU launches too.

What may be selected is decided per chip by a real probe, not by the host listing: a throwaway sandbox shaped like a real launch binds that one chip and runs `npu-smi info` in it. The host reports cards as healthy that a sandbox cannot open, so only a chip whose probe succeeded can be ticked, and every execution re-probes the chips it names before launching — a chip claimed by another tenant in the meantime fails the execution by name instead of failing deep inside a framework. Scope is the Ascend 910 series; other chips are listed and refused with the chip name in the reason.

Machine state is read through the driver's own DCMI interface (via the host Python, no compiled addon), falling back to `npu-smi info -m` plus `npu-smi info` when that is unavailable. Device identity is the chip logic id — the `N` in `/dev/davinciN` — never the card number, because a card can carry more than one compute die.

### 3.3 Ascend NPU Broker (optional host execution)

Separately from the above, Runner still exposes an opt-in Host NPU Broker for allowlisted host workloads that are not ordinary Agent executions:

- Ordinary Shell commands (including Python/R launched by Shell) and the legacy ephemeral language endpoints run inside Bubblewrap; NPU support does not loosen namespaces, seccomp, or network policy.
- The API exposes `run_npu_job` only when `SCIENCE_AGENT_NPU_BROKER=1`.
- Broker job children run in the host namespace so CANN, MindSpore, and Ascend device initialization can succeed.
- The Broker accepts only `workloadId` values from a JSON allowlist and starts commands with `shell: false`; the Agent cannot submit arbitrary host commands.
- `${repo:...}` and `${input:configPath}` templates are checked after `realpath`; repository paths must stay under the ScienceDiscovery checkout and input configs must stay under the current Session workspace.
- Protenix adapters also validate paths inside Agent-authored config files, including `workspace`, `run_dir`, `target_pdb`, and `framework_pdb`; only Session workspace paths and explicit read-only skill/deployment resource roots are allowed.
- status, logs, result, and cancel operations verify the Session id. Phase 1 marks active jobs as `interrupted` on Runner restart.

The exception is “allowlisted host model job,” not “host shell for the Agent.” NPU deployment variables live in [Configuration reference](../reference/configuration.md#environment-variables-local-mode), and the model-visible tool contract lives in [Built-in tools](../reference/builtin-tools.md#other-conditional-tools).

### 3.4 Read-only GitHub token in the sandbox

A person can register a repository-scoped, read-only fine-grained token (Pull requests / Issues / Contents set to Read-only) under **Settings → Connection → GitHub access**. The API stores it encrypted and hands it to the local Runner; inside the sandbox `gh` reads it as `GH_TOKEN`, so read-only queries no longer need to escalate to host direct execution. It is an explicit choice: with no token configured nothing changes.

- **Settings and storage**: `GET /api/github-access-settings` answers only `tokenConfigured` and an optional `updatedAt`; the token itself is never returned. `PUT` accepts exactly `{ "token": string | null }` — a string replaces, `null` removes. The token is stored AES-256-GCM encrypted with the shared master key under a dedicated context in the `github_sandbox_secret` table, never in plain text. Validation is format only (fine-grained `github_pat_…` or classic `gh[pousr]_…`), with no network probe; malformed tokens and unknown fields are refused with 400.
- **Changes take effect immediately**: adding, replacing or removing the token calls `teardownKernels` for every unarchived Session. Persistent shells and kernels receive `GH_TOKEN` once at launch and would otherwise keep using the old value. If that teardown does not reach the Runner, before reusing a persistent shell the Runner compares the token it was launched with against the token of the current request; when they differ (added, replaced or removed) it stops the old shell and starts a new one with the current token, reporting `memoryStateLost` in the result.
- **Where it is injected**: only the local Runner (`runnerId === "local"`) reads the token; a remote Runner never receives it, because the token belongs to this host. It is injected only into `run_shell` (one-shot executions and persistent shells at launch). `run_direct_shell` (explicitly authorized host direct execution) and `direct_code` never receive it, and neither do standalone Python/R kernels. The token is not written to the host environment and never appears in a permission card; `prepareShellExecutionContext` and the execution digest drop the field before anything is persisted.
- **Environment profiles**: the token is set after the Session env profile, so the profile can neither overwrite nor clear it; `GH_TOKEN`, `GITHUB_TOKEN` and `GH_ENTERPRISE_TOKEN` are reserved keys, so a persistent shell's exported environment and `env -0` never sediment the token into the Session profile.
- **Per platform**: on Linux bubblewrap passes `--setenv GH_TOKEN` (because of `--clearenv` this is the only way the token enters the sandbox; the host `/proc/<pid>/cmdline` shows it while the execution runs — see residual risks); on macOS Seatbelt injects it through `launchEnvironment` (spawn environment, not argv); on Windows / the `none` provider `buildDirectLaunch` injects it for `run_shell` through m2-bash.
- **Network prerequisite**: sandbox network access defaults to `none`. Even with a token, `gh` needs `api.github.com:443` to be allowed — set Sandbox network to open, or list `api.github.com` in the domain allowlist (`*.github.com` covers it too; a port-qualified entry matches only that port, so `api.github.com:8443` does not cover HTTPS). The settings page warns when the sandbox cannot reach GitHub and links to the Sandbox network page.
- **Redaction**: the token value is replaced with `[REDACTED]` in storage, output streams, execution results, returned environment variables, persistent-shell evaluation results and provenance snapshots; persistent-shell evaluations redact both the token of the current request and the token the shell was launched with; the `github_pat_` shape is redacted by pattern in logs and feedback text; new Runner and API logs record status only, never the token or request body.
- **Residual risks**: a process inside the sandbox can read `GH_TOKEN` and write it into workspace files or output — the token is read-only, scoped to this repository and removable in one click, which bounds the exposure; on Linux bubblewrap arguments expose the token in cmdline to the same user while the process lives (the Runner data directory and master key are already readable by that user, so the trust model is unchanged); `adoptShellOutcome` results adopted from outside have no token value to redact and rely on Runner-side redaction plus key-name fallback for `GH_TOKEN` and friends.
- **Auto-approval read-only `gh` allowlist**: in the Auto approve permission mode, read-only `gh` subcommands (`pr`/`issue` list, view, status, diff, checks; `repo view`; list and view commands under `label`/`release`/`run`/`workflow`/`search`/`cache`/`variable`/`secret`/`project`/`gist`/`org`; `auth status`; `status`) are approved directly under rule `github-read-only` with no permission card. Write commands, `gh api` writes or field-carrying requests, `--web`, `--show-token` and unknown flags still go through the ordinary authorization flow. The default Ask mode is unaffected, and shells on a remote Runner are not part of this automatic decision.

### 3.5 Governed Programmatic Tool Calling (PTC)

When a `run_shell` call passes `ptc_sources` (for example `["pubmed", "pdb", "uniprot"]`), the API starts an ephemeral, per-execution HTTP/1.1 JSON bridge backed by `McpGovernanceBroker` and injects a read-only stdlib Python client (`sd_tools`) via `PYTHONPATH` without modifying `/opt/science-env`. This lets scripts batch, filter, and join read-only MCP queries in one shell call while keeping credentials, rate limits, caching, and provenance in the API.

`sd_tools.batch_call` splits large lists into sequential requests (20 calls each by default) and preserves input order, including individual failures. Each request uses the supplied timeout. All requests share the execution budget. A request failure stops further dispatch and exposes completed batches through `PtcToolError.partial_results`.

Each entry in a supported `queries` array consumes one unit. Other calls cost one unit each. The bridge reserves the full cost before dispatch, including cache hits and partial failures. A group that exceeds the remaining budget returns `CALL_BUDGET_EXCEEDED` without consuming units. For multiple literature queries in one call, PTC defaults to `detail="compact"` when supported. Request `detail="full"` for abstracts and check `result.data.groups` for individual failures.

- **Independent of `networkPolicy`:** PTC reaches enabled built-in MCP sources through the API broker even when `networkPolicy` is `none`. PTC is off by default and enabled per `run_shell` call. The approval card warns that queries may reach external sources even when sandbox networking is disabled. The expanded details explain that the API makes the queries while the script retains its network restrictions.
- **Platform matrix and transport:** One unified HTTP/1.1 JSON + 256-bit CSPRNG Bearer token protocol (`timingSafeEqual`) serves all supported local Runner modes:
  - **Linux / Docker bubblewrap:** bind-mounts a per-execution Unix domain socket (`0700` dir / `0600` socket, ≤100-byte `sun_path` guard) at `/run/sciencediscovery/ptc.sock` and the helper at `/opt/sciencediscovery-ptc` (`--ro-bind`). Switches seccomp to the `"ptc"` variant (`multiarch-v1-ptc-af-unix`), which uses argument-aware BPF on `socket` / `socketpair` to allow `AF_UNIX` only (checking both halves of `args[0]`) while keeping `--unshare-all`, no egress bridge, and `AF_INET` / `AF_INET6` blocked with `EPERM`.
  - **macOS Seatbelt:** uses a loopback TCP listener (`127.0.0.1:0`) and grants only `(allow network-outbound (remote ip "localhost:<port>"))`, plus read-only access to the staged helper directory.
  - **Windows / POSIX direct execution (`sandbox: "none"`):** uses `127.0.0.1:0` loopback TCP with `NO_PROXY=127.0.0.1,localhost`. The card discloses the lack of sandbox isolation and possible external queries before expansion. Details explain that the API enforces tool permissions and limits.
  - **Remote SSH Runners and unknown sandbox kinds:** fail closed before any consent card with `PTC_UNSUPPORTED`.
- **Two-gate pre-authorization:** Keeping `action: "code"` (`workspace-code`) and `action: "connector"` (`ptc:<sha256-24>`) separate preserves least privilege and prevents shell `always_allow` grants from silently authorizing MCP data access. The hash lives in the second colon-separated segment so `permissionMatcherResource` and Desktop `permissionMatchingKey` keep distinct PTC scopes separate instead of collapsing them onto a shared prefix. In Auto mode, `ptc:<hash>` always asks. Both Hyperbot and JiuwenSwarm forward `ptc_sources` unchanged through `run_shell` and execute the same `prepareShell` gate; no mid-script permission cards are raised.
- **Read-only allowlist (fail-closed):** Only manually reviewed built-in `sourceId:toolId` pairs with explicit `readOnly: true`, `kind !== "artifact-plan"`, and `permission.action === "connector"` are admitted (`packages/mcp-sources/src/ptc-allowlist.ts`). All `artifact-plan` / download-preparation tools, omitted/`false` `readOnly` tools, and custom MCP connectors are rejected.
- **Budgets, cancellation, and secrets:** Per-execution API limits default to 100 units, concurrency 4, batch size 20, 256 KiB request body, 10 MiB cumulative response bytes, 60 s per-call timeout, and 10 min TTL. The bridge closes on `finally` and on parent abort, unlinking Unix sockets. `SD_PTC_SOCKET`, `SD_PTC_TOKEN`, and `SD_PTC_URL` are reserved from Session env profile overrides (`PROFILE_RESERVED_KEYS`). `ptcBridge` is stripped from restart-safe `ShellExecutionContext` snapshots, and `token` is redacted by both the Runner and `ProvenanceRecorder`.
- **Audit and Memory Graph:** Nested calls write full `McpInvocation` records (live, cached, and failed) linked via `parentToolCallId` and `ptcExecutionId` with unique synthetic child `toolCallId` values; trajectory attribution resolves owners through `parentToolCallId` without fake model tool steps. Registered tools mirror up to 20 records per call and 200 per execution in call order, including cache hits. PTC waits up to three seconds for each graph write acknowledgement. Check result warnings for truncated or unconfirmed registration. Retrieve omitted records separately with a registered tool before citing them. Graph failures do not discard MCP results.

## 4. Execution model and quotas

The workspace path contract depends on the target Runner's sandbox. Bubblewrap mounts the workspace read-write at `/workspace`, so `run_shell` rewrites a host workspace path in the command to that mounted spelling. Seatbelt and direct execution (`sandbox: "none"`, including the Windows desktop Runner) mount nothing: `pwd`, `workingDirectory` and the Session env profile carry the workspace's host path, and `run_shell` passes a host path through instead of rewriting it to `/workspace` (#2071, #2283). Use the host path or a path relative to the cwd there; outside bubblewrap `/workspace` neither exists nor is synthesized.

- Writes to the same physical Workspace serialize across processes. Different Workspaces can execute concurrently. The lease remains held until the workload exits and CAS snapshot/ref publication completes; status and logs do not take the write lease.
- Runner workspace defaults to 10 GiB and is checked before and every 100 ms during execution; `0` is unlimited. A workspace that is already over the limit is not refused (#2279). An execution there may remove content, or replace a file with one of the same or smaller size, but it may not leave the workspace larger than the size the workspace had when it first went over the limit. The Runner remembers that size for the workspace and only lowers it. An execution that leaves the workspace larger fails, and the files it created are removed. When files that already existed were made larger, no other execution can start in the workspace until that content is removed outside an execution or the quota is raised.
- Runner has no per-file execution quota (`maxFileBytes=0`).
- Retained stdout+stderr defaults to 1 GiB; excess is head/tail truncated but does not fail the run; `0` disables truncation.
- API upload limits are separate: 1 GiB per file and 10 GiB per multipart request.
- Legacy synchronous endpoints support a wall-clock execution limit (unlimited by default). Managed Shell Executions have no automatic kill at the client waiting deadline.
- There is no cgroup CPU or memory quota (`RESOURCE_LIMIT_MODE = "none"`). On Linux, Runner CPU cores can be limited through `taskset -c` affinity: a count of the first N allowed cores (`SCIENCE_AGENT_MAX_CPU_CORES` / request `maxCpuCores`) or an explicit core ID list (`SCIENCE_AGENT_CPU_CORE_IDS`, such as `0-1,4` / request `cpuCoreIds`), mutually exclusive. All tasks share the selected cores, non-Linux platforms ignore the limit, and changing it rebuilds persistent kernels/shells on the next execution.

### Inspect or modify quotas

```bash
curl -s -H "authorization: Bearer $TOKEN" http://127.0.0.1:4310/health | jq '.workspace, .runner.maxWorkspaceBytes, .runner.maxFileBytes, .runner.maxOutputBytes'
curl -s -H "authorization: Bearer $TOKEN" http://127.0.0.1:4310/api/quota-settings
```

The Desktop Quotas settings persist values for new executions. Environment seeds are `SCIENCE_AGENT_MAX_WORKSPACE_BYTES`, `SCIENCE_AGENT_MAX_OUTPUT_BYTES`, `SCIENCE_AGENT_WORKSPACE_MAX_BYTES`, and the upload file/request limits; `0` means unlimited for the relevant dimension.

## 5. Language runtimes

| Entry | Process |
|---|---|
| Ordinary `run_shell` | Fresh strict Bash; `scriptPath` accepts Bash scripts only, while `command` may launch Python modules/files, Rscript and other selected-environment tools |
| Legacy Python HTTP execution | Ephemeral `python3 -I -` |
| Legacy R HTTP execution | Ephemeral `R --vanilla --slave` |

Interpreters come from host `/usr/bin` or managed `/opt/science-env/bin`.

## 6. Scientific environments

- A fixed micromamba release and SHA256 are shared by runner, Docker, and packaging. Host mode downloads/caches on setup; Docker bakes and seeds it, so runtime need not fetch GitHub. Administrators may override the path.
- Bootstrap is asynchronous after health becomes available. Setup endpoints report phase/state/error and trigger serialized retry without terminating runner.
- Cold start creates only a read-only Python 3.12 base with numpy/pandas/scipy/matplotlib. The first explicit R named environment lazily creates an R 4.4 base with tidyverse/data.table.
- Catalog and source settings are instance-global. Bases are read-only; named environments update in place under an environment lock. Revision records support tracing, not selection of an old runnable prefix.
- Pip presets are upstream, TUNA, USTC, and Huawei Cloud; conda omits Huawei. Precedence is explicit request, global preset, upstream. Conda uses override/strict priority and an operator channel allowlist; exact built-in mirror URLs are accepted. Offline cache validates sources but uses local no-index/offline operation; CRAN/Bioconductor are rejected offline.
- Layout includes catalog, provisioner, micromamba, named environment prefixes, revision snapshots, and SHA256-addressed wheel copies under `.sciencediscovery-data/scientific-envs/`. New revision directories use the first 12 hex characters of the public ids (`task-xxxxxxxxxxxx/rev-xxxxxxxxxxxx`), so the default Windows data directory stays inside `MAX_PATH` even with `LongPathsEnabled=0`; catalog ids and API values remain the full `task-<uuid>`/`rev-<uuid>`. Existing full-id directories are resolved in place and never renamed, because relocating a conda prefix invalidates its recorded paths.
- Pip `indexUrl` must be credential-free HTTPS, at most 2048 characters, without query/fragment/whitespace/control characters. Package lists reject option injection and remote URLs. A Session-relative wheel is copied to persistent hash storage and its source/hash/distribution/version enter the revision snapshot.
- Direct package-manager mutation in `run_shell` is unsupported and the managed prefix is read-only in the sandbox.

## 7. Execution lifetime and migration

HTTP `/execute`, `/execute-shell` and `/shell-executions` reject `kernelMode=persistent` before creating a Workspace or starting code. Once-scoped permission does not silently downgrade that request. Omit the field or use `ephemeral`; use a managed Shell Execution for a long-running task.

A resident interpreter could otherwise leave a thread or subprocess writing after a call returned and the Workspace lease was released. On Linux, ephemeral executions end their Bubblewrap PID namespace before the final snapshot and lease release. On macOS, and with the `none` provider on POSIX, each execution runs in its own process group, and the Runner kills the rest of that group once the command has exited, so a background process cannot outlive the execution there either; a process that starts its own session is the exception (#2278). The Windows `none` provider has no process groups and keeps ending the process tree. A managed background Execution instead retains ownership while its workload runs; it is not a reusable interactive Shell.

A service stop (`SIGTERM` or `SIGINT`) cancels every execution still running and records each one as cancelled before the process leaves, through the same path as a request to cancel. The Runner waits up to eight seconds for that. An execution that has not ended by then stays as it was, and the Runner exits with status 1. `SIGHUP` stops a socket-mode Runner in the same way, because that Runner belongs to the SSH session that started it; a Runner that listens on a port does not handle `SIGHUP`. A Runner that is killed outright cannot cancel anything: on macOS and with the `none` provider, the processes of its running executions stay until they end on their own, and the next start marks those executions `unknown` and quarantines their workspaces.

Historical Session profiles are not injected. Select cwd and environment on every call; put required exports and commands in the same script. Python/R memory is not retained between calls. Notebook-style shared memory is outside this implementation.

A terminal Execution record carries two verdicts, not one. `state` says whether the execution ended with a published result; `outcome` says what the command's own exit code meant (`succeeded`, `command-failed`, `network-denied`, `infrastructure-failed`, `cancelled`). A non-zero exit is `completed` with `outcome: "command-failed"`, never `state: "failed"`. For a record that carries `outcome`, that state means the execution ended without a published result: nothing ran, such as a rejected submission or a sandbox that never started, or the result could not be committed — and then the record ends `failed` with `outcome: "infrastructure-failed"` and still holds its result. Records written before `outcome` existed stored a command that ran and exited non-zero as `state: "failed"` plus a non-zero exit code, and are read through the same rule. Read `outcome` and the result before concluding that nothing ran. Checkpoint continuation reads `outcome` for the same reason: it resumes only from a command that ran and failed, because a sandbox that never started leaves nothing to resume.

## 8. Real-model Runner recovery E2E

[`apps/desktop/e2e-real/runner.real.spec.ts`](../../../apps/desktop/e2e-real/runner.real.spec.ts)
contains two `tier:l3` real-model journeys. The existing merge-queue `merge`
profile selects both into the serialized basic worker; daily and release inherit
them. Ordinary PR L2 does not make these paid model calls.

- **Wait:** a natural-language task requires actual execution and asks to wait
  for the user's decision if the environment blocks it. The model must choose
  `wait_for_runner` itself. Assert that its operation ID matches the failed
  execution, the real UI displays the card and preserves it across reload,
  browser cancellation reaches the next model input, and the Agent completes
  without resubmitting code.
- **Finish:** the user asks for an explanation and explicitly does not want to
  wait. Assert that the model observes the Runner failure, returns a final
  answer, and never calls the waiting tool or leaves a pending card.

The test runs the real Runner HTTP implementation with a nonexistent sandbox
executable in a temporary directory. It does not change the host sandbox, mock
the model, insert a waiting card, or override tool choice. A Session is restricted
to that Runner; no code execution may reach its dispatch endpoints. A separate
hermetic ST verifies the fault fixture's connectivity and fail-closed behavior.

Run against an isolated prepared stack with `E2E_API_TOKEN`, `E2E_BASE_URL`
(or `E2E_API_URL`), `E2E_LLM_BASE_URL`, `E2E_LLM_MODEL`, and `E2E_LLM_TOKEN`:

```bash
cd .e2e
E2E_REAL=1 npx playwright test ../apps/desktop/e2e-real/runner.real.spec.ts --project=real
```

Each case has a four-minute deadline and no automatic retry. The standard journey
report, model inputs/tool protocol, target Runner requests, elapsed time and
provider-reported token ledger are attached, including on failure. No LLM judge
is used. One pass demonstrates that model's behavior on this run, not universal
instruction following; inspect the trace to distinguish a model decision error
from a missing tool, lost result, or UI defect. The CI-selected backend is recorded;
a native-backend pass does not certify Swarm, or vice versa.

## Related documentation

- [Shell, environments and workspaces](../core/execution-workspaces.md): user-visible execution behavior.
- [Control plane](control-plane.md)
- [Runtime architecture](architecture.md)
- [Configuration reference](../reference/configuration.md)
- [Ascend NPU Host Broker](ascend-npu-runner.md)

## Explicit direct execution

Prefer sandbox execution by default. When the user asks to skip the sandbox or
the Agent judges sandbox unsuitable, the Agent can call `request_direct_execution`
with `runner_id` (default `local`), an exact shell command and a workspace-relative
working directory. The selected local or configured remote Runner must be reachable;
its sandbox may still be ready. No prior sandbox failure is required. For recovery,
optional `operation_id` pins the Runner to a failed, undispatched operation;
`runner_id` must match if also supplied. Chat text alone does not grant consent. The conversation displays
separate host-execution consent, including the target Runner instance, OS account,
workspace, command and loss of isolation. Declining executes nothing. Approval
returns a decision only: the Agent must confirm the returned scope in a new
`run_direct_shell` call. Python is available through the system shell.

The direct shell does not load shell startup profiles or inherit an activated
conda environment. On Linux it starts with `PATH=/usr/bin:/bin`. On macOS it
starts with `/usr/bin:/bin:/usr/sbin:/sbin` followed by existing directories
from `/etc/paths`, `/etc/paths.d/*`, and Homebrew (`/opt/homebrew/{bin,sbin}`,
`/usr/local/{bin,sbin}`), without Seatbelt filtering because the execution is
already unrestricted and user-consented (#2969). System directories stay first,
so bare `python3` still resolves to `/usr/bin/python3` rather than Homebrew or
conda Python. For Homebrew or conda Python, include the installed interpreter's
absolute path in the command submitted for consent, for example
`/opt/homebrew/bin/python3 -c 'print(42)'` or
`/usr/local/bin/python3 -c 'print(42)'` when that interpreter exists on the target.
For conda, use the absolute path to the intended environment's `bin/python`.
User-home tools such as `~/.local/bin` or `~/.cargo/bin` are not added to the
direct shell `PATH`; call them by absolute path if needed. Changing the
interpreter or path changes the command and requires matching direct-execution
consent.

Always Allow authorizes host execution like any other action, and switching to it
settles a host request that is already waiting. Allow matching keeps a
Session-scoped grant on the command's class: the program plus the subcommands
its CLI declares — `gh issue edit …` shares `gh issue edit`, `kubectl get pods …`
shares `kubectl get pods`, while `gh issue close …` is its own class. A program
with no declared subcommand is matched by its exact line, so `rm -rf build` does
not cover `rm -rf build /etc`, and every `git` line is its own class (git declares
none, because its destructive power sits in flags and later operands). A flag before the subcommand is complete
(`gh --repo x issue edit …`), a line that chains commands, redirects,
substitutes or quotes, or runs under a wrapper (`sudo`, `env`, `sh -c`), is
matched only as itself. The grant is bound to the Runner, target,
account, workspace and cwd the command was approved on — the same words on
another Builder or workspace ask again — and covers later runs and child Agents
of that Session until it is revoked through the existing permission controls,
with no fixed TTL. Each returned authorization is consumed before submission,
including unsuccessful submissions. Run completion/cancellation invalidates
unused consent. A Runner restart changes its target instance identity and
requires new consent. Direct execution uses the existing OS account without elevation.

The normal Execution ID, logs, cancellation, timeout, workspace publication and
artifact provenance remain available. Execution records identify `sandbox: none`,
`networkPolicy: host`, and the authorization/target/account/run/Agent scope.
Unknown dispatch outcomes must be reconciled before further host execution; neither
approval nor recovery replays a command. Use `execution_status`, `execution_logs`
and `execution_cancel` to observe or cancel accepted work.

This is **not equivalent to sandbox execution**: host files, processes, credentials
and network can be accessed; CPU bandwidth, memory and network isolation are unavailable.
A configured CPU core count or core ID affinity limit still applies on Linux.
The shell receives a minimal environment without injected Runner credentials, but
this does not protect credentials stored on the host. Workspace quotas and artifact
tracking cover only the workspace, not all host effects. Cancellation kills the
process group; descendants that escape it are not guaranteed to terminate. Host
changes cannot generally be rolled back.

Delivered scope for issue #276 includes local and configured reachable remote
Runner ephemeral system-shell recovery. Agent-first selection in #406 also permits direct consent while the sandbox is ready.
The selected Runner (or failed operation for recovery) pins the Runner; consent includes its Runner ID and instance, OS account and target-side workspace.
The Runner validates the logical remote workspace and canonical cwd before consent
and revalidates them before execution. Grants cannot cross local/remote Runners,
workspaces or accounts. Prepare remote inputs explicitly; no local files are
implicitly copied. Remote output remains in its Runner workspace with a committed
workspace version and execution audit; use explicit workspace transfer to retrieve
files rather than treating remote paths as local artifacts.

A disconnect before submission executes nothing. A lost submission acknowledgement
or unresolved observation is an **unknown outcome**, not proof that nothing ran.
The API retains the Execution ID and never resubmits; reconcile that ID and target
workspace before any new host command. Unknown outcomes block further direct
consent for that Agent on the affected Runner. Timeout/cancel uses the existing
remote execution controls and preserves final errors and workspace versions.

The Agent decides which installed environment to use and asks the user when
needed. An unreachable Runner blocks direct execution: ask the user or network
administrator to check its service and connection. This path provides no SSH
maintenance or connection repair.
Run the API journey with both `node test/api/direct-execution-journey.mjs`
(sandbox-unavailable recovery) and `node test/api/direct-execution-journey.mjs --ready`
(agent-first selection with working Bubblewrap) after committing and building the candidate. Its remote fixture is a separately configured Runner on
loopback with its own data directory; it does not certify real-network or SSH
behavior and uses only a local scripted model.
