# Shell, environments and workspaces

When you run a command, it runs on a managed endpoint called a Runner. The selected software environment
provides Python, R, and other tools. Files created by the run live in a Workspace, which is separate from
the software environment. This page covers user-visible execution behavior. For Runner internals and
sandbox design, see [Sandbox execution](../developer-docs/sandbox-execution.md).

| Object | Identity and lifetime |
|---|---|
| Runner | A registered managed local, SSH-tunnel, or direct endpoint; commands run in the Bubblewrap/Seatbelt/AppContainer sandbox on Linux/macOS/Windows respectively, and fall back to direct unsandboxed execution — stated on the settings page — when the sandbox cannot start |
| Workspace | A persistent folder for one Agent instance on one Runner; the Session's main Agent and every child have separate roots |
| Environment | A managed Runner-local environment selected by ID and resolved to its latest version; it can contain both Python and R |
| Environment Revision | A record of package state and source, not a selectable historical environment copy |
| Execution | A record of one command that persists independently of the model turn that requested it; stopping that run (or its owning child Agent) cancels its non-terminal executions |
| Transfer | An explicitly started file-copy operation that maps files from a committed source snapshot to a target Workspace |

## Run and observe

Use `run_shell` with either `command` or `scriptPath`, optionally `runner_id` and `environment_id`. `scriptPath` accepts only Bash scripts and runs them with `/usr/bin/bash`; Python and R scripts use `command` with an explicit interpreter, for example `command="python -m module"`, `command="python analysis.py"` and `command="Rscript analysis.R"`. Each invocation starts a fresh process at the Workspace root. Working-directory and exported-variable changes do not survive into the next invocation; interpreter memory does not persist. Notebook support is not included.

Foreground `wait_ms` is a response-wait budget (default 10 seconds, maximum 30 seconds), not a process timeout. When it expires, the tool returns the still-running Execution ID. `background: true` returns after acceptance. `execution_status`, `execution_logs` and `execution_cancel` query or manage that ID without starting another Shell or taking the Workspace write lock. An execution stops on explicit cancellation, when the user stops the run or child Agent that started it, or when its owning Agent/Session is torn down. Cancellation waits for process cleanup and committed file state before publishing a terminal result. Stopping a run cancels every non-terminal execution it (or its child Agents) started, including `background: true` submissions, and suppresses their completion notices so they cannot wake a new run or answer the next user message.

The Session's **Trajectory** tab shows tool calls, executions, logs, transfers and system reminders. `unknown` means the final outcome could not be confirmed, for example after a lost response or API restart. It does not mean the command failed to run: inspect the Runner state before deciding whether to retry explicitly. After the Runner accepts a command, the API retries transient status-query failures against the original Execution ID without resubmitting it. Five consecutive retryable query failures also leave the outcome `unknown`; a successful query resets that count.

### Reading a finished execution

Three fields answer three different questions, and they are not interchangeable:

| Field | Question it answers | A command that exits 7 |
|---|---|---|
| `state` | Did the execution end with a published result? | `completed` |
| `outcome` | What did the command's own exit say? | `command-failed` |
| provenance `status` | Does the recorded run count as a success? | `failed` |

For an execution that records `outcome`, `state: "failed"` means it ended without a published result: nothing ran (a rejected submission, a sandbox that could not start, a quota breach), or its result could not be committed. Two shapes still carry a result under `state: "failed"`, so read `outcome` and the result before concluding that nothing ran. A record written before `outcome` existed stores a command that ran and exited non-zero as `state: "failed"` with its exit code and stderr in the result, and is read as `command-failed`. A run whose result could not be committed after the process exited ends as `state: "failed"` with `outcome: "infrastructure-failed"`, with its result still on the record. A non-zero exit code is the command's verdict, not the Runner's, so it arrives as `completed` with `outcome: "command-failed"`; the exit code and stderr are in the result, and the tool call is not reported as an error. Read `outcome` to tell a failed command from a broken execution. It is also `network-denied` when the command exited 0 but the sandbox refused at least one outbound host, and `cancelled` when cancellation stopped it. Only `command-failed` can be continued from a checkpoint: every other outcome leaves nothing to resume.

## Files and attribution

One Workspace admits one writer at a time, including Shell, edits, uploads, transfers and
lifecycle changes. Parallel writes use independent Workspaces. Readers and transfers use committed
snapshots rather than a running command's half-written files. A command reports success only after
cleanup and file-snapshot commit finish. Files, logs, and execution records are retained separately
for later tracing; late record updates do not replace the latest saved file.

`workspace_transfer` discovers permitted Workspace IDs and explicitly starts, lists, queries or cancels transfers. Copies retain their source snapshot and per-file outcomes. Cancellation or partial failure keeps successfully committed files; byte progress alone does not prove publication. Local↔remote and parent↔child copies share this mechanism. No automatic mirror or implicit handoff replay occurs. Only files present in the local owned Workspace may be declared as Artifacts; remote output must first be copied back. Copying alone does not declare an Artifact.

## Importing task data

Use workspace-relative paths for task data. On Linux, the sandbox mounts the Session workspace at
`/workspace`; a host path such as `/workspace/NatureBench/data` refers to a different location inside
that sandbox. An absolute host symlink does not grant access to its target. Before executing user code,
the Runner rejects workspace symlinks whose targets are missing or unreadable inside the sandbox,
with the link path and instructions for importing the data. This check also applies to reused kernels.

Upload the real files, or copy them into a workspace-owned directory on the Runner host before starting
the command. For example, an operator can copy the dataset to `<session-workspace>/nb_data/`, remove
the external link, and use `nb_data/` directly or a relative link such as `naturebench_data -> nb_data`.
The product does not automatically copy external symlink targets. Use `workspace_transfer` for files
already in another managed Workspace; it does not import arbitrary host directories. After correcting
the data, retry the computation and verify its real outputs instead of substituting synthetic data.

### Reading host paths outside the sandbox (read-only consent)

When the data already lives on the host (for example `/HyperAI-Data/.../report.md`) and copying it is
impractical, name the path to the Agent in the conversation. The sandbox cannot see it by default (the
mount allowlist isolates it); the Agent calls `request_directory_access` to request a **read-only**
mount: a conversation permission card shows the exact paths and purpose, and the user approves or
denies. After approval the Agent passes a one-use token in the next `run_shell`, and that execution's
sandbox mounts the directory read-only: files are readable, writes fail outright (EROFS). Content
that needs changing should be copied into the workspace first.

![Directory permission card (en)](../../images/directory-card-en.png)

- Consent matches paths exactly: what is approved is the absolute path (or paths, in one declaration)
  the user confirmed, never widened to a parent directory and never a wildcard. The sandbox makes
  the directory readable **at the approved path** (even when the approved path is a host symlink:
  what is mounted is its canonical target, at the path the user approved).
  Linux binds the target at that path; macOS Seatbelt has no bind mount, so it grants the approved
  path and its canonical target as two read paths, which keeps the same "readable at the approved
  spelling" contract on both platforms.
- Full access (`always_allow`) mode **never skips** the directory card: every read-only directory
  grant must be confirmed by the user in the conversation. A directory card is also the one place
  where "allow matching" is not offered at all — not in the card, not in the web/desktop answer
  buttons, and not accepted by the decision API: every grant is bound to the paths its card named
  and to a one-use token, so a standing grant would answer "which paths" for requests the user
  never saw.
- The token is one-use, valid only for that execution, Agent and Runner; a denial keeps the paths
  invisible, and the Agent reports the blocked read explicitly.
- No read-write mount exists: writing to the host goes through the explicit `request_direct_execution`
  consent instead.
- Persistent sessions (persistent kernels/shells) do not accept one-use directory tokens; directory
  consent applies to one-shot executions.
- **Scope for Agent-initiated grants: the Runner service account's entire home tree (and any parent
  of it) is not grantable.** That boundary is designed for a lab server, where the account holds SSH
  keys, cloud credentials and Agent sockets, and one grant must never expose the whole home
  (including `.ssh`) to the sandbox. There is no home-subtree exception for
  `request_directory_access` because deciding which subtrees to allow needs a credential blacklist
  that would go stale, and one missing entry leaks a credential. On a desktop, put a directory an
  Agent should request on a data volume outside the home (for example `/Volumes/...` or `/data/...`),
  or copy it into the workspace first. The composer's explicit local file/folder selection is a
  separate, user-initiated path with its own narrower home rule; see the next section.
- Details (validation, denied roots and their subtrees, epoch snapshot semantics) live in
  [Sandbox execution](../developer-docs/sandbox-execution.md) 3.1.5.

### Local files and folders selected in the composer (read-only Session mounts)

When the user attaches a local file or folder through the composer's **Files** / **Folder** picker,
the path is recorded as a read-only context reference and is **not copied** into the Session
workspace. On send, the API validates the path (the approved spelling and its canonical target) and
adds it to the Session's Permission Epoch as a read-only mount:

- On a sandboxed local Runner, the selected file or folder is mounted read-only at the approved path;
  writes are refused (EROFS on Linux, read-only paths on macOS Seatbelt). Windows runs without an
  operating-system sandbox, so the desktop warns that read-only cannot be enforced there.
- Mounts are Session-scoped and accumulate across sends (up to 16 distinct items, deduplicated, with a
  file inside an already-mounted folder folded into the folder). Removing a chip from the composer does
  not revoke already-added mounts, and later epoch rotations preserve them.
- Unlike Agent-initiated `request_directory_access`, a user-selected path may live under the home
  directory, but the home directory itself, its ancestors, and the credential subtrees listed in the
  schema package (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.azure`, `~/.kube`, `~/.docker`,
  `~/.config/gcloud`, `~/.config/gh`, `~/.netrc`, `~/.git-credentials`, `~/.npmrc`, `~/.pypirc`,
  `~/Library/Keychains`) are refused, along with any ancestor of a credential subtree (for example
  `~/.config` or `~/Library`).
- Only the local Runner receives these file/directory mounts. A remote Runner receives D1 ticket
  mounts but never the user's local context paths; the API filters them out before dispatch.

Details (validation, denied roots, epoch atomicity and remote filtering) live in
[Sandbox execution](../developer-docs/sandbox-execution.md#local-context-selected-in-the-composer-read-only-session-mounts).

## Environment changes

Use `environment_create`, `environment_install` and `environment_uninstall` to manage packages. The creation language selects initial tools, not a permanent restriction: conda can add Python or R, after which pip or CRAN/Bioconductor can operate in that same environment. Updates change the managed prefix in place without cloning every Revision. Execution resolves the latest state by environment ID and records the actual Revision used. Rebuilding a historical environment is not exposed to the Agent.

The sandbox mounts managed prefixes read-only. Prompt guidance routes package changes to management tools; Shell text is neither intercepted nor rewritten into package-management calls. A long-running reader and a package update are coordinated so an active execution cannot see a partly updated prefix.

## Completion, reminders and stopping

Completion notifications start a new turn when the owner is idle; otherwise they remain queued in the durable inbox. A result the owner already read through a tool call — a foreground `run_shell` wait that outlived the command, or `execution_status` / `execution_logs` on a finished execution — is marked read at that moment and does not start a turn; only an outcome the owner has not seen (a `background: true` submission, a wait that ran out, a reminder) wakes it. Child notifications resume the same child's context and Workspace, not the main Agent's, and a wake turn never rewrites how the child's delegated task ended. `timer_create` accepts exactly one of `after_ms` or timezone-qualified `at`; `timer_list` and `timer_cancel` manage one-time reminders. A reminder may name an `execution_id`; completion cancels its pending reminder. Timers deliver text, not executable commands, and do not acquire a Workspace write lock. Recurring timers are unsupported.

Stop closes the corresponding wake gate; Session Stop and Archive close the Session gate and cancel pending timers. Stop also cancels the stopped run's non-terminal executions and suppresses their completion notices; executions from other runs keep their results and notices recorded. A new user request resumes the Session and summarizes unread main-Agent notices without replaying commands. Explicit **Resume** reopens a separately stopped child after the Session has resumed. Restoring an archive alone does not resume automation, and cancelled old timers never reactivate.

A run stopped or failed before the model declares its Artifacts reports the Workspace in the conversation, with each file's name and size. The listing is the same bounded one a completed run carries (the first 500 files), scanned when the run ends; when it reaches that bound the notice says the Workspace has at least that many files. Every run-written file keeps its own publish action, while an imported file is labelled as imported and the service refuses to publish it. Publishing one of them as an Artifact is an explicit action, and stopping never declares anything automatically.

The producing run is read from the file's newest recorded workspace revision, not from the notice that offered it: the listing is the whole Workspace, so it can include an upload or a file an earlier run wrote. The file's current size and modification time are checked first, so bytes written after that revision are not credited to the run that wrote the previous ones. When the newest revision names a Session run, the version is recorded under it even if a later cancelled run's notice is where the reader clicked. The run that opened the notice is used when the newest revision does not name a Session run: a file no execution recorded (such as a write aborted before it was recorded), or a producer that is not a Session run (a paper-analysis job id, or a transfer recorded as `system`). Imported files — uploads, MCP downloads and remote-compute results — are not published this way: they are registered when they arrive and no run is stamped on them. When the publish creates the Artifact, its `originMeta` records `publishedBy: reader` and the run the reader published from; `origin` stays `llm_declared`, which the reviewer workflow reads, so a reader-published Artifact remains a reviewer candidate exactly as before. Publishing a new version of an Artifact that already exists keeps that Artifact's existing `originMeta`, so the reader action is not recorded there (a per-version marker would need a schema field).
