# ScienceDiscovery research evidence packages

ScienceDiscovery uses `.sdresearch` as the file suffix for research evidence packages. The package is provided by the `research-package` plugin, which is installed at build time and explicitly enabled by the host; the package itself is only a data format, not an executable plugin.

## Package format

The initial format identifier is `sciencediscovery-research-package`. The current schema version is `2`: starting with schema 2, session trajectory details are no longer written into `records.json`, but are written by SHA-256 content addressing into `trajectory/<sha256>.json` members, and `records.json` keeps only the index and pointers to the members (`detailsPaths`). When there are no trajectory members, the export still writes schema version `1`, exactly matching old packages. The default `packageKind` is `evidence`. The archive uses tar+gzip and contains:

- `manifest.json`: format version, source project/session, producer version, package kind, file inventory and omission notes;
- `records.json`: structured research records, such as claims, evidence references and run metadata;
- `README.md`: human-facing package description;
- `objects/<sha256>`: evidence objects, logs or artifacts content-addressed by SHA-256.
- `trajectory/<sha256>.json`: session trajectory detail members (since schema 2; identical content appears only once, and a single member does not exceed the importer's 64 MiB metadata limit);

On export, a size and SHA-256 checksum is written for every record and object. Import and inspect first validate archive paths, file types, duplicate entries, size limits, manifest integrity and all checksums before parsing records. The import API returns a read-only result; it does not run any code in objects, scripts, commands or the package. Old packages with schema version `1` still import normally; schemas newer than the current implementation are rejected as a whole package, with `RESEARCH_PACKAGE_SCHEMA_UNSUPPORTED` explaining why.

From each session, Web reaches session export or evidence package export through "more session actions → Export". Session export supports Markdown and browser printing to PDF, and can select the entire conversation or specified Prompts and their subsequent replies. Evidence package supports "Necessary export" and "Complete export", and can also select the workspace files to include.

Both profiles retain all visible messages in the selected session; the default content scope is as follows:

| Content | Necessary export (default) | Complete export |
| --- | --- | --- |
| Artifacts | Current versions and recursively referenced input versions | All existing versions within the selected scope |
| Workspace files | Uploaded inputs, artifact source files, and files related to retained executions | All existing files in the selected session |
| Executions and provenance | Original execution code and logs directly associated with current results, files and validation, plus the most recent successful execution | All existing task executions, code and logs |
| Validation | The most recent completed review of retained versions and related conclusions | All existing validation and audit records |
| Scientific memory | Nodes and relationships on the provenance ancestors of current results and related executions | By default, traceable nodes and relationships within the selected scope (the necessary export retains a subset); when "Include complete scientific memory graph" is checked, save the raw graph, including UI-hidden or unassociated nodes and relationships |
| Trajectory | The most recent model input, final output, related tool summaries (overlong summaries are explicitly marked truncated) | By default, save all trajectory summaries (including untimestamped entries; the necessary export retains a subset); when "Include complete trajectory" is checked, save all saved inputs, thinking chunks, tool details and raw run event streams instead |
| File revisions | Attribution and associations of the current revision | All existing revision metadata |
| Idea Tree research | Not included | Includes tree nodes, candidate plans, independent assessments and scores; on import, remaps project, session and research ids through the research engine and preserves it as a read-only snapshot |

Necessary export selects files by provenance and does not exclude files merely because of extensions such as `.py` or `.json`. Under "Custom content" you can adjust the file checkboxes, including clearing all; clearing files does not remove independently registered artifact content. Switching profiles restores the default selection for that profile. The preview shows the actual selected count and the downloaded `.sdresearch` file size estimate (the file is a gzip archive), with the uncompressed estimate for the same scope beside it, and the relation between them explained in the dialog; when files are not included it only says "Not included: N workspace files"; server omission details are not expanded on Desktop. The download size estimate is based on the uncompressed archive size, the measured compression ratio of the records JSON and the object payload types; actual bytes are subject to the download result; the preview does not generate or compress an archive. For a simple session with no omittable history, the content of the two exports may be similar; data is not artificially added to create a size difference.

After a session opens, the system precomputes in the background the necessary export, complete export, and complete export with complete trajectory sizes, without opening the export dialog first. The background checks the research content version every 3 seconds; when content is unchanged it reuses the preview, no longer expiring after 1 minute. It automatically recomputes after replies, files, execution records, or scientific memory changes written through this API. Once precomputation finishes, opening export shows the sizes for both profiles; when content has just updated or the first calculation has not finished, it shows a calculating state. Switching profiles or the complete trajectory option reuses existing results, identical requests are merged and computed serially; custom file selections are cached by content version and actual selected combination, and consecutive checks are merged. The preview uses file sizes and existing content identifiers, avoiding reading all workspace and artifact bytes to compute sizes, and does not generate an archive. An actual download always re-reads current content.

Structured records of the complete export are encoded as JSON bytes in small fragments; large records are parsed in byte segments on import, avoiding concatenating the entire session into one overly long string. The container remains tar+gzip, and the schema version is independent of this; the naming remains `.sdresearch`, old schema version 1 packages still import, and trajectories, model inputs, thinking and logs are not truncated because of this; post-import record saving and research copy integrity validation also avoid generating aggregate strings. This does not lift host memory and archive capacity limits.

If an artifact's input dependency belongs to another session, the necessary export also carries its source session so the dependency stays recoverable; it does not automatically include other unrelated sessions in the project. Import remaps session, execution, file and artifact ids for the target project, restores associations and persists them; cross-session artifacts still belong to the source session and cannot enter session B through session A's file list.

The complete export reads each session's Idea Tree research from the research engine (tree nodes, candidates, assessments, scores and source materials) and writes it into the `ideaResearch` section of `records.json`; when the engine is readable but the session has no research, it writes an empty entry too, so import does not misreport "confirmed no research" as an omission. When research is still running or pausing, the complete export skips that research and notes in `manifest.omissions` and the preview to pause the research before exporting; once research finishes and is saved, the next preview/export carries it. When the engine is unreadable, the export still completes and notes in `manifest.omissions` that it cannot confirm whether the research is carried in the package. The Desktop inspection and import cards show these omissions. Import writes carried research back to the engine; when packaged research cannot be restored, or an old package lacks that section and only a run record indicates research was started, import still returns success and lists the omission in the receipt.

The manifest, records and import/export receipts of new packages save `exportProfile`, recording the export profile, included and omitted counts, and history completeness. A necessary package allows creating a research copy, but copies only content already in the package and cannot recover omitted history; an internal snapshot capture does not re-mark it as a complete package. When the source was trimmed, choosing complete export again also retains the history-limited note. Old packages lacking this field remain compatible, and UI hints are based on actual content.

After import, you can view source, revisions and related artifacts in file provenance, view code, output and input evidence in artifact provenance, view saved logs in task execution records, and open the restored graph through "View this artifact in scientific memory". Historical executions are not connected to the original Runner or automatically rerun. When the graph service is unavailable, import retains the read-only snapshot and records the scientific memory restoration failure, while disabling continued research; after the service recovers, re-import is required.

When "Include complete trajectory" is checked in the complete export, it saves the full read-only trajectory details, including each call's frozen model input, thinking chunks, final return, tool parameters and results, and available Agent state. The default complete export and the necessary export both save the summaries described in the table above, with an explicit limit: the complete export summary covers all trajectory entries, while the necessary export summary covers only the most recent input, final output and related tools, so the complete export content is always no less than the necessary export. Import and creating a research copy only remap navigation ids, keep the body text in the package as-is, and do not substitute current context for historical input. A new research session displays the imported trajectory together with subsequent execution trajectories. If an old package contains raw context objects, the viewer remains compatible with the original session's identity association; trajectory logs or body already omitted when the old package was exported cannot be recovered from nothing and require exporting again in full from the original session.

## Read-only snapshot and continuing research

A newly imported session is saved as "Imported evidence snapshot · read-only". You can view messages, files, artifact versions, provenance, historical task logs and scientific memory, and can also download, export and archive. Message sending, uploads, executions and research setting changes are rejected by the backend; unarchiving does not release the evidence lock. Existing old imported sessions are not automatically locked.

The import completion dialog and the session input area both provide "Create a new session to continue research", and the input area also shows the snapshot read-only state. The system copies all associated sessions from the same import, and after restoration verifies messages, file hashes, artifact versions and dependencies, file revisions, execution logs, event streams and original scientific memory relations. The new session uses an independent workspace and remapped record ids, preserving original content and historical timestamps; the current model, runner and permissions use local configuration, and historical tasks or authorizations are not replayed. When a new research session is first opened, the source hint displays and disappears automatically after 10 seconds; switching or refreshing does not restart the timer.

Ordinary text files such as Python and JSON in the workspace do not need to be registered as artifacts; click them to view the original in a dialog. The text preview reads at most the first 256 KiB, and the exceeding part is explicitly noted as truncated; PNG, JPEG, GIF and WebP images are previewed directly from the full file. The download icon in the upper right gets the full original bytes and preserves the original filename, case and extension. Empty files, other binary files or unsupported encodings show a corresponding hint; Markdown and CSV continue using dedicated viewers. Read-only snapshots allow preview and download.

During copying it shows "Copying research records…", and tracks continuously through the in-app background task hint. Switching sessions or closing the import dialog does not cancel the server-side copy; after refreshing the page, task tracking resumes. When copying completes, the app enters the new session on its own, with no separate "Open session" entry; the copy also appears in the session list, and if the currently viewed session has left, enter it from the list. Only copies that finish verification open research; network retries use the same request id to avoid duplicate copies. A copy failure does not open a half-finished session, and cleans up within that operation's scope; when the graph service is unavailable, it retains an isolated state for cleanup after restart. A copy interrupted by a server restart prompts failure and allows retry, and does not promise resumption across a service restart. Content originally missing from the package and its explanation are preserved; when import restoration has an extra error, the full continue-research entry is not opened.

You can verify locally in order: after import, refresh and confirm it is still read-only; click continue research and check messages, artifact provenance, task logs and scientific memory; modify files in the new session and confirm the original snapshot content is unchanged. This flow still requires a running API, Runner and scientific memory service; static compilation cannot replace actual verification.

## Chat branching

User messages provide "Copy message", and ordinary model replies keep the existing copy action; historical replies replayed through execution trajectories also provide a copy button that copies the original reply body. After a completed formal reply, you can create an independent session that can continue research through "Branch to new chat" in more actions. The original session must have no running tasks; an imported read-only snapshot does not support branching directly, so first use "Create a new session to continue research", then branch from the writable research session.

A branch retains messages up to the selected reply and artifact versions with verifiable attribution, execution records, trajectories and file revisions, and does not include later messages or evidence. Historical files are restored only when the original bytes are still obtainable, without substituting current files for old versions; scientific memory inherits only nodes and relationships verifiable by version, execution and file content. Records with missing historical payloads or unclear attribution are listed in the branch boundary's "Inherited research records and scope note"; content already omitted from the source package cannot be recovered.

The branch boundary shows "Continue from chat"; clicking it returns to the direct source session and locates the original reply; this entry remains after refresh. Branches can branch again, each pointing to its direct source without modifying the original session. When the source has been deleted, branch content is retained and a note says it cannot return.

The interface is `POST /api/sessions/:sessionId/conversation-branches`, with a request body containing `messageId` and `requestId`. The same request id returns the same copy operation, and progress can be queried through the existing `GET /api/sessions/:sessionId/research-continuations/:operationId`, avoiding creating duplicate sessions when a connection is interrupted and retried.

## Reproduction limits

Passing validation means the package bytes are complete and the format is correct, not that the research conclusions have been reproduced. Obtaining reproducible conclusions still requires the same or compatible code, data, models, dependencies, hardware and randomness control conditions in the target environment. The `verified-reproduction` and `combined` types are reserved; the manifest and reproduction metadata can later be extended without changing the suffix.

## Host integration

The `research-package` plugin provider is connected to the API and Desktop hosts:

- `GET /api/projects/:projectId/research-package?sessionId=...` exports the project or a specified session;
- `POST /api/projects/:projectId/research-package/inspect` only validates and returns a package summary;
- `POST /api/projects/:projectId/research-package/import?sessionId=...` imports and saves the package.
- `POST /api/sessions/:sessionId/research-continuations` creates or queries an idempotent copy operation using `requestId`;
- `GET /api/sessions/:sessionId/research-continuations/:operationId` queries status and the new session entry.

Export automatically collects project/session metadata, session messages, run records, Artifact versions and workspace files; large objects are saved as `objects/<sha256>`, and records retain corresponding references. Import writes mappable records into the target project data directory and retains the original package for audit:

```text
projects/<projectId>/research-packages/<packageChecksum>/<operationId>/
  manifest.json
  records.json
  README.md
  objects/<sha256>
  receipt.json
  snapshot.sdresearch
```

Local copies after import are handled by package version: schema 1 packages keep the package's `manifest.json` and inline `records.json` as-is; schema 2 packages merge `trajectory/` members into records on import, write an inline `records.json` in the copy, and rewrite the manifest to schema `1`, recomputing the `records.json` manifest entry from the actual written bytes so the two are consistent with each other. The original archive `snapshot.sdresearch` always keeps the bytes unchanged from import.

When an old-version package lacks workspace current files, scientific memory or historical execution records, the system cannot reconstruct these from hashes or metadata and retains corresponding omission notes in the receipt; re-export from the original project using an updated version. Workspace revisions in the package currently save full revision metadata and current file bytes; old revision bytes and standalone Notebook execution history are not yet persisted, so restoring them is not promised. Running tasks are marked cancelled after import and are not automatically rerun; obtaining the same conclusion across environments also requires compatible software, data, models, hardware and randomness settings.
