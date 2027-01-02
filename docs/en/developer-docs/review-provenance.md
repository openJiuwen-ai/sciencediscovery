# Review and Provenance

Reviewer Specialist, claims/evidence, content-addressable storage (CAS), and Prompt Manifest make Artifacts traceable to recorded executions, outputs, or external records. User behavior is in [Runtime behavior](../reference/runtime-behavior.md#permissions-and-reviewer).

## 1. CAS

CAS stores immutable, verifiable bytes at SHA-256 addresses. New writes use separate Data and Agent State OCI pools under `versioning/`; legacy bare-hash reads also resolve the previous mixed layout. Temporary bytes are fsynced and published without overwriting existing objects. See [CAS](cas.md) for typed references, integrity checks, Linux trees and atomic live/history refs. No deletion/GC interface is provided.

Writers include provenance (code/stdout/stderr/files), Prompt Manifest (prompt/messages/response), MCP broker (request/raw/normalized result), and paper vision (request/raw response). Environment revisions use the same hash convention on the runner side. Review/provenance verifies references; previews/diffs/audit read content. Lightweight usage records refer indirectly through manifests. See [CAS](cas.md) for the package contract.

## 2. Execution records and Artifact association

Each sandbox run appends an `ExecutionRun` under `.sciencediscovery-data/execution-runs/<sessionId>.json`: tool/language, CAS references, exit code/times, environment revision, kernel mode/id, permission epoch, `networkPolicy` (the sandbox network mode the run actually used, `"none"` by default) and `networkAccessRevision` (the policy revision when an allowlist applied), `sandbox: "bubblewrap"`, changed files, status, plus:

- `workingDirectory`: actual sandbox cwd, legacy placeholder `workspace`, or `unavailable` before execution.
- `envSnapshot`: CAS reference to canonical sorted JSON of the effective environment, `null` when unavailable, absent in legacy records.

Ephemeral execution records the exact `--clearenv` injection; persistent kernel/shell records the worker environment after evaluation. Provenance UI shows cwd and a collapsed **Process environment**, separate from **Managed package environment**, and labels missing legacy snapshots instead of failing.

Each generated file appends an `ArtifactDerivation` with path, CAS reference, and execution IDs. This audit does not automatically make every diff a visible Artifact. Upload, MCP download, collected job output, or `declare_artifact` creates/appends a Project Artifact. Identity is `(projectId,name)` with stable `artifact_id`, origin, and creation-Session snapshot. Session deletion may remove its workspace but preserves Artifact versions and CAS, and provenance explains that the source Session was deleted.

Text-version diffs are calculated on demand from CAS with common prefix/suffix and added/removed/context lines, capped at 5000 lines per version, and are not persisted.

## 3. Prompt Manifest

Each model turn records model and endpoint host, CAS references for system/input/response, skill ID/hash/version/revision, optional specialist, token/cost, runtime settings, and `redactionStatus` (`not-applied` or `not-required`). There is no automatic secret redaction. `ModelInvocationUsage` stores only usage/time and manifest reference, not original content. Current call kinds primarily distinguish `task` and `paper-vision`; legacy kinds remain readable.

## 4. Reviewer Specialist

Reviewer Specialist and per-Session automatic review are on by default; new Sessions use the Quick level. Automatic review runs in the background when an eligible report artifact is registered, while **Review now** / **Re-run review**, an explicit request, or the `review_checkpoint` tool runs independently and does not determine main-run success. Quick review checks structure, citation format, computation provenance/Evidence links, and delivery completeness, persists normalized findings, renders a Reviewer card, and injects a summary into later main-agent context. Findings are read-only and do not mutate an Artifact or force another run. Deep adds source-by-source semantic verification and computation evidence checks on top of Quick; declared report/deliverable JSON artifacts are always reviewed at Quick in both automatic and manual review regardless of the Session level, while undeclared dataset or intermediate JSON stays excluded from Reviewer report candidates. The system-wide Reviewer switch (read by the desktop, with no matching Desktop settings page) disables all reviews, **Auto-review** in **Session settings** turns off automatic review for one Session, and **Review now** still uses the Session's **Review level**.

## 5. Claims and Evidence

- `Claim`: sentence-level assistant assertion with structured `[TYPE:ID]` references and review/turn IDs.
- `EvidenceItem`: deduplicated origin union: `mcp-record`, `paper`, `execution`, `artifact`, `remote-job`, or `user-input`.
- `EvidenceLink`: claim-to-evidence `supports`, `context`, or `contradicts` relation.
- `contentScope`: MCP content is `curated-record`, `abstract`, or `metadata`; `fullTextRetrieved` becomes true only after successful `paper_extract_pdf`, which is the condition for claiming the full text was read.

## Related documentation

- [Control plane](control-plane.md)
- [Science connectors](science-connectors.md)
- [Runtime behavior](../reference/runtime-behavior.md)
