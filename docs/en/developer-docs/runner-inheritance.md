# Project and Session Runner inheritance

A Project provides default settings for a Session. It is not a permission ceiling for
the machines that a Session can select.

## Three responsibility levels

- **Settings → Runtime environments** maintain the global machine catalog, connection
  methods, credentials, and availability. Selecting a Runner opens **Connection and
  resources** and the **Scientific environments** section, which manages Python/R
  environments on that Runner; global package sources sit at the bottom of the overview.
- **Project**: the Project's `runnerIds` field is the complete list of machines its
  Sessions may use. The Desktop does not render a per-Project machine allowlist; the field
  is set through `PATCH /api/projects/:id`. Sessions without their own selection follow
  it, including later changes.
- **Session**: an explicit Session `runnerIds` replaces the Project list. The Desktop has
  no Session-level Runner row; set it through `PATCH /api/sessions/:id`.

The built-in Runner (`local`) is always in the catalog. A remote list only makes a machine a candidate.
Commands from the main Agent and Subagents still run against the Runner ID selected for
this run, and files are still synchronized explicitly.

## Exact behavior

| Session `runnerIds` | Effective rule |
| --- | --- |
| Unset | Inherit `Project.runnerIds`; a legacy Project `remoteRunnerHostIds` list is read as `local` plus those hosts, and a Project with neither uses the live catalog |
| Array, including `[]` | Completely replace the Project list; `[]` disables every Runner for the Session, including `local` |
| Update request passes `null` | Clear the override and restore dynamic inheritance |
| Update request omits the field | Keep the existing selection |

For example, if the Project allows only A, a Session can independently allow B or A+B.
Removing A from the Project later does not affect an overridden Session. It affects only
Sessions that remain in inheritance mode. An empty Project list likewise does not prevent
a Session from independently selecting B. Because `local` is an ordinary ID in `runnerIds`,
an explicit list must include it to keep built-in execution enabled. Writing `runnerIds`
also derives the legacy `remoteRunnerHostIds` field (without `local`) for older readers.

### Evolve NPU placement (v2)

Evolve uses the effective list above for each new submission. When only `local` is selected, the built-in Runner uses the session workspace and the NPU devices selected on this machine. An empty list disables execution. If the list includes remote Runners, Evolve keeps the first connected remote in list order. A disconnected remote list never triggers local execution.

The chosen Runner must have at least one selected NPU device. Discovery alone grants no device access. Status and cancellation stay on the Runner that received the submission, even if the selection changes later.

## Validation and security boundary

An independent selection does not bypass validation. A host must be registered in the
global catalog and have currently supported execution capability. Unknown or unavailable
machines cannot be newly selected. Actual execution and prompt directories use only the
Session's effective candidates, filtering machines that are currently unavailable. Do
not apply a second intersection with the Project list or use it to filter Session
options.

A global machine referenced by a Project or Session cannot be deleted directly; remove
the corresponding selection first. Saving passwords, host-key trust, Runner sandboxes,
and workspace boundaries do not change because of the inheritance rule.

## Settings writes

Settings has no shared footer save button: every pane writes on the press, and closing
Settings does not roll a saved change back. The Desktop no longer renders per-Project or
per-Session machine allowlists (nor a Session-level Runner row); change the selection
through `PATCH /api/projects/:id` or `PATCH /api/sessions/:id` with `runnerIds`, and pass
`null` on a Session to restore inheritance. Connecting or disconnecting a machine and
editing its resources or environments are separate per-row writes under **Settings →
Runtime environments**.

## Runtime environments and workspace management

Whenever the control plane connects to a remote Runner or prepares its remote environment,
including the first deployment and later reconnections, it both ensures the Runner binary
is present and places a pinned micromamba version, verified by SHA-256, at
`<data-dir>/scientific-envs/bin/micromamba` on that machine. This supports isolated
compute machines, which commonly cannot reach release sites while the control plane that
deploys them can. If the machine already has the same pinned version, it reads and
verifies the checksum once without transfer. If the control plane cannot obtain the
release artifact itself, it does not block the connection. The Runner's environment
initialization state explains what is missing and whether a mirror
(`SCIENCE_AGENT_MICROMAMBA_BASE_URL`) or local path
(`SCIENCE_AGENT_PROVISIONER_PATH`) can resolve it.

Remote-machine clocks often differ from this installation, especially on private networks
where machines may not reach an NTP source. A Runner accepts execution signatures only
when their timestamps are within 30 seconds of its own clock. At connection time, the
control plane measures the fixed offset from the Runner response and writes signatures
using that Runner's clock. An offset over 30 seconds is shown on the machine card as a
reminder to configure NTP. The machine's own logs and file timestamps remain offset.

Records, in contrast, always use this installation's clock. At the client boundary,
execution start/end times reported by the Runner are converted back with the same offset.
This retains the Runner's measured duration without allowing a machine clock to disrupt
the timeline.

In **Settings → Runtime environments**, first select a Runner, then open **Scientific
environments** to manage its Python/R environments. Remote operations go through the main
API to the selected Runner. SSH remains tunneled, self-managed deployments use their
configured endpoint, and a disconnected machine does not fall back to local execution.
Package-source preferences remain global; remote environments and revisions are not merged
into a local directory with the same name.

Known remote workspaces and their synchronization history are API-only: `GET
/api/runners/:runnerId/workspaces` lists the known Session workspaces (including archived
Sessions and historical usage after a machine is deselected), and `GET
/api/sessions/:sessionId/remote-workspace/sync-records` returns one Session's sync
records. A location may be empty or not yet created; this is not a scan of all directories
on the remote machine. The Desktop exposes no workspace-cleanup page. Deletion goes through
`DELETE /api/runners/:runnerId/workspaces/:sessionId` or `DELETE
/api/sessions/:sessionId/remote-workspace/delete?hostId=…`, removes the Session directory
on that Runner including Subagent subdirectories, and does not remove local files,
Artifacts, or history. It is rejected during an active run. The model still initiates file
transfer explicitly.

The Desktop exposes no Session-level Runner selection or remote-workspace cleanup controls.

## Regression entry points

- `services/api/src/store.test.ts`: independent machine selection, default changes,
  clearing/restoring inheritance, unknown/unavailable-machine validation, and reload.
- `services/api/src/remote-runner.test.ts`: when the Project default is empty, main-Agent
  and Subagent workspace operations remain authorized by the Session selection.
- `apps/desktop/e2e/remote-hosts.spec.ts`: Runtime environments navigation, machine
  registration and connection, per-Runner environment management, NPU selection, and the
  check that browsing the catalog changes no Project availability.
