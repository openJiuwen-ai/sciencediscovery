// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * Every user-visible string, in English.
 *
 * Typed as `Text`, which is the Chinese dictionary's shape: a missing or
 * misspelled key is a compile error rather than a blank label at runtime.
 * Placeholders and units stay in step with `zh.ts` by construction.
 */

import type { PermissionDescriptionRenderers } from "@sciencediscovery/schema";

import type { Text } from "./zh.js";

/** A version as it is printed to the user: with a leading "v", the way the
 *  update card writes it. The release feed carries the bare number, so the
 *  mark is added here — once, whatever the feed wrote. Only a number gets
 *  one: the About page passes its "unknown" word when it has no version, and
 *  a "v" in front of a word reads as a typo. */
function withV(version: string): string {
  return /^v?\d/u.test(version) ? `v${version.replace(/^v/u, "")}` : version;
}

/** in the Session workspace / in subagent X. */
function permissionScope(subagentId: string | undefined): string {
  return subagentId ? `in subagent ${subagentId}` : "in the Session workspace";
}

/** Run a shell script on build-01 in the Session workspace. */
function permissionWhere(remoteHostAlias: string | undefined, subagentId: string | undefined): string {
  return `${remoteHostAlias ? `on ${remoteHostAlias} ` : ""}${permissionScope(subagentId)}`;
}

/**
 * The approval sentence, composed from the request's structured description
 * (#1305). Wording here never comes from the server: the API has no Session
 * locale, so the client is the only place that knows the reader's language.
 */
const PERMISSION_DESCRIPTIONS: PermissionDescriptionRenderers = {
  shell: ({ command, remoteHostAlias, subagentId }) => `Run a shell script ${permissionWhere(remoteHostAlias, subagentId)}${command ? `\nCommand:\n${command}` : ""}`,
  python: ({ remoteHostAlias, subagentId }) => `Run Python code ${permissionWhere(remoteHostAlias, subagentId)}`,
  language: ({ language, remoteHostAlias, subagentId }) => `Run ${language} code ${permissionWhere(remoteHostAlias, subagentId)}`,
  "file-copy": ({ fileCount }) => `Copy ${fileCount} selected files between authorized Workspaces`,
  npu: ({ operation, subject, subagentId }) => operation === "run"
    ? `Run host NPU workload ${subject} ${permissionScope(subagentId)}`
    : `Cancel host NPU job ${subject} ${permissionScope(subagentId)}`,
  "direct-host": ({ account, command, cwd, runnerId, subagentId, target, workspaceRoot }) =>
    `DIRECT HOST EXECUTION: Runner ${runnerId}, ${target}, account ${account}, workspace ${workspaceRoot}, cwd ${cwd || "."}`
    + `${subagentId ? `, subagent ${subagentId}` : ""}. No sandbox filesystem, process or network isolation; host credentials may be accessible.`
    + ` The sandbox network mode and domain allowlist do not apply here, so a host just denied in the sandbox may still be reached through this channel.`
    + ` Host effects cannot all be tracked or rolled back. Allow similar covers this kind of command — the program plus the subcommands its CLI declares (for example gh issue edit, kubectl get pods), or this exact line for a program with no declared subcommand — for the rest of this Session on the same Runner, target, account, workspace and cwd, until it is revoked in settings; a flag before the subcommand is complete, a chained line or a wrapped line is covered only as itself. There is no fixed TTL.`
    + ` Approval does not execute. Command:\n${command}`,
  "specialist-runtime": ({ runtime, workspaceRoot }) =>
    `Run ${runtime} directly on the API host in ${workspaceRoot}. This removes the outer sandbox for this task; platform tools retain their own permissions.`,
  network: ({ hosts, purpose, runnerId }) =>
    `Sandbox network on ${runnerId} for this Agent run: ${hosts.join(", ")}. Purpose: ${purpose}.`
    + ` Approval adds these hosts to the allowed domains of the single execution that uses that authorization, without editing the configured allowlist; allowing the same hosts again later in this Agent run stops the card from reappearing.`
    + ` Deny blocks only this sandbox channel: the configured allowlist is unchanged, and direct host execution is not subject to the sandbox network policy.`,
  directory: ({ paths, purpose, runnerId }) =>
    `Mount host directories read-only into the sandbox on ${runnerId} for this Agent run: ${paths.join(", ")}. Purpose: ${purpose}.`
    + ` Approval applies only to the single execution that uses this authorization: readable inside the sandbox, never writable (writes fail), and no global setting changes.`
    + ` Deny keeps the status quo: these paths stay invisible to the sandbox.`,
  environment: ({ environmentId, language, manager, name, operation, runnerId }) => {
    const runner = runnerId ? ` on Runner ${runnerId}` : "";
    switch (operation) {
      case "create": return `Create named ${language ?? ""} environment ${name ?? environmentId ?? ""}${runner}`;
      case "delete": return `Delete named environment ${name ?? environmentId ?? ""}${runner}`;
      case "install": return `Install ${manager ?? ""} packages in named environment ${name ?? environmentId ?? ""}${runner}`;
      case "setup": return `Set up scientific environments on the selected Runner${runner}`;
      case "uninstall": return `Uninstall packages from named environment ${name ?? environmentId ?? ""}${runner}`;
    }
  },
  "workspace-sync": ({ direction, paths, runnerId }) => `${direction} Runner ${runnerId}: ${paths.join(", ")}`,
  "skill-publish": ({ proposalCount, subagentId }) => subagentId
    ? `Publish ${proposalCount} Skill Library proposal(s) from subagent ${subagentId}`
    : `Publish ${proposalCount} Skill Library proposal(s) in this Session`,
  "mcp-tool": ({ recovered, sourceId, toolId }) => `Call ${recovered ? "repaired " : ""}MCP tool ${sourceId}/${toolId}`,
  "artifact-download": ({ name, path }) => `Download ${name} to workspace path ${path}`,
  "remote-job": ({ command, hostAlias, mode }) => `Run ${mode.toUpperCase()} job on ${hostAlias}: ${command}`,
  web: ({ hostname, operation, query }) => operation === "fetch"
    ? `Fetch public web content from ${hostname ?? ""}`
    : `Search the public web for “${query ?? ""}”`,
  "tool-call": ({ detail, toolName }) => {
    const call = `Run ${toolName ? `tool ${toolName}` : "a tool call"} in this Session`;
    // The arguments being approved are shown verbatim: run_shell's resource is
    // the fixed workspace-code, so the command appears nowhere else.
    return detail ? `${call}\n${detail}` : call;
  },
};

/**
 * The same units as the Chinese dictionary: a wait is felt in seconds, then
 * minutes, and an hour is where the smaller units stop being readable. The
 * finished span and the live clock share it so they only differ in their
 * opening word.
 */
function runSpan(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * Large counts the way English reads them: 15K, 24M, 1.5B.
 *
 * This is the counterpart of the Chinese table's 万 scale (#1394): the unit is
 * part of the sentence, so each dictionary states its own. Both switch at
 * 10 000, below which the plain grouped number is clearer in either language.
 */
function compactCount(value: number): string {
  if (value < 10_000) return Math.round(value).toLocaleString("en-US");
  const tiers = [[1_000_000_000, "B"], [1_000_000, "M"], [1_000, "K"]] as const;
  for (const [divisor, unit] of tiers) {
    const scaled = value / divisor;
    // A value that would print as four digits belongs to the next unit up (or,
    // above B, to the plain grouped number) — never to "1000K".
    if (scaled < 1 || scaled >= 999.5) continue;
    const rounded = scaled >= 100 ? Math.round(scaled) : Math.round(scaled * 10) / 10;
    return `${rounded}${unit}`;
  }
  return Math.round(value).toLocaleString("en-US");
}

/** A stage failure the engine prefixes with its role, e.g. `ideate: ...`. */
const IDEA_RESEARCH_STAGE_REASONS: Record<string, string> = {
  ideate: "The ideate stage produced no usable hypothesis, so the research was interrupted. Start a new research to keep exploring.",
};

function ideaResearchStageReason(reason: string): string | undefined {
  const stage = /^([a-z_]+):\s/u.exec(reason)?.[1];
  return stage === undefined ? undefined : IDEA_RESEARCH_STAGE_REASONS[stage];
}

export const EN: Text = {
  configurationLegacy: {
    title: "Enable connector", awaiting: "Awaiting confirmation", change: "Change", scope: "Scope", session: "This session only",
    continuation: "Original task", noTask: "No task was submitted", recorded: "Continuation recorded by the server", serverOwned: "Continuation is managed by the server",
    enable: (name: string) => `Enable ${name}`, userReason: (name: string) => `You requested access to ${name}.`, taskReason: (name: string) => `The original task requested ${name}.`,
    confirm: "Confirm and enable", decline: "Not now", saving: "Saving…", saved: "Saved", dismissed: "Not configured", stale: "Request out of date",
    dismissedDetail: "This connector was not enabled by this request.", staleDetail: "The settings or original task changed. This request cannot be applied.",
    countdown: (seconds: number) => `Previously authorized automatic configuration is due in ${seconds}s.`, due: "Waiting for the server to review the previously authorized automatic change.",
    waitRun: "Wait for the current task to reach a safe pause before deciding.", failed: "The decision could not be confirmed. Refresh its status before trying again.", refresh: "Refresh status",
  },
  researchPackage: {
    continueUnavailable: "This imported record is not fully restored and cannot be continued. Restore the missing services and import again.", continuationDowngraded: (count: number) => `Some immutable evidence is missing (${count} item${count === 1 ? "" : "s"}): this copy can still be continued, but results are not reproducible.`, sourceUnavailable: "The conversation or its project no longer exists. Refresh the session list and try again.",
    projectDestination: "Project", noProject: "No project", projectDestinationHint: "Added to Sessions by default. You may choose an existing project.",
    projectImport: (name: string) => `Import conversation into ${name}`, messageMenu: "Reply menu", packageContents: "Conversation, workspace files, artifacts and related research evidence.",
    title: "Research package", import: "Import conversation", export: "Export conversation", continue: "Continue chatting", branch: "Create branch chat", source: "Return to source",
    /** The fallback "save as" name for a session the server left untitled. */
    untitledSession: "Research session", downloadFailed: "The evidence package could not be downloaded. Try again.",
    copyReady: "Your copy is ready. Select Continue chatting to open it.", copyRetryFailed: "Copy failed. Select Continue chatting to try again.",
    readOnly: "Imported evidence · Read-only. Create an independent copy to continue with the retained materials.", copying: "Copying research in the background…", failed: "Operation failed",
    recalculating: "Recalculating…",
    omissionsSummary: (count: number) => `Not included: ${count} workspace file${count === 1 ? "" : "s"}`, download: "Download", preparing: "Preparing the package in the background…", close: "Close", closeBranch: "Close the branch dialog", copyMissing: "The conversation or operation record for this copy no longer exists; waiting has stopped. Create a new continuation.", copyPollingFailed: "Unable to read copy progress; retries have stopped. Refresh or try again later.", legacyUnavailable: "The local service is temporarily unavailable, retrying…", exportPollingFailed: "Unable to read export progress; retries have stopped. Export again later.", exportMissing: "The export task no longer exists. Export again.",
    exportDownloadStartTimeout: "Timed out waiting for the evidence package download to start. Check your connection and try again.",
    exportDownloadStalled: "The evidence package download stalled. Check your connection and try again.",
    necessary: "Necessary", recordsBytes: "Record data", retryPreview: "Recalculate size", previewRetrying: "Still calculating the size…", pendingLong: "The size preview is taking unusually long. Recalculate it, or cancel and try again later.", detailsRaw: "Technical details", taskMissing: "That export task no longer exists. Export again.", taskExpired: "The exported file has expired. Export again.", taskRestarted: "The export was still running when the service restarted. Export again.", taskRevisionChanged: "The conversation has changed. Recalculate the size preview, then export again.", complete: "Complete", exportTypes: "Export type", badgeConversation: "Conversation", badgeCurrentFiles: "Current files", badgeDependencies: "Dependencies", badgeFileVersions: "File versions", badgeHistory: "Existing history", selectAll: "Select all", filesWithCount: (count: number) => `Workspace files (${count})`, otherContent: "Also include", readOnlyTitle: "Read-only snapshot", readOnlyBadge: "Read only", readOnlyArchived: "Archived — read-only", contextFrom: "Context from", dropHint: "Drop or choose a research package", necessaryHint: "Keeps the conversation, the current files and the required dependencies", completeHint: "Includes every file, historical version and research record", graph: "Include the full scientific memory", estimate: "Estimated size", estimateDownload: "Estimated download", downloadNote: "The downloaded .sdresearch file is gzip-compressed: the estimate is the size of that download, and the uncompressed estimate is the archive it unpacks to.", estimateFailed: "Could not estimate the size", estimateUncompressed: "Uncompressed estimate", calculating: "Calculating scope and size…", sizeLimit: (size: string) => `Uncompressed limit: ${size}`, overLimit: (size: string, limit: string) => `This selection is ${size} uncompressed, over the ${limit} limit. Switch to the necessary export, or deselect the largest workspace files.`, overLimitNecessaryOnly: "The necessary export is already the smallest scope: only exporting anyway, or deselecting workspace files, can make it fit.", overLimitRisk: "Exporting anyway reads the whole scope and compresses it in memory: it can take a long time and may exhaust this machine's memory.", exportAnyway: "Export anyway", overLimitConfirmed: "Over-limit export confirmed. The package will exceed the documented limit.", packageTooLarge: "This research package is over the size limit this build accepts. If you exported it, export again with a smaller scope; if someone sent it to you, ask them for a smaller export.", packageMetadataTooLarge: "The record data is over the 64 MiB limit this build can read. If you exported it, including the full trajectory is what most often pushes it over: uncheck it and export again, or use the necessary export. If someone sent it to you, ask them for a smaller export.", evidenceOnly: "Packages support inspection and continuation. Import does not execute code or restore permission grants.", choose: "Select a .sdresearch package", objects: "content objects", importOmissions: (count: number) => `Not included: ${count} item${count === 1 ? "" : "s"}`, omissionText: {
          family: { artifact: "Artifact", cas: "Package object", evolve: "Evolution search", review: "Review record", run: "Run", trajectory: "Trajectory entry", version: "File version", workspace: "Workspace file" },
          hint: { artifact: "A version of this artifact was not carried in the package.", cas: "The package references object content that is missing.", evolve: "The evolution search's candidate trees, scores or budgets were not carried.", review: "A review record could not be written or read while packaging.", run: "The record of this run is incomplete.", trajectory: "A trajectory entry of this session could not be read.", version: "The original content of a file version is missing.", workspace: "A workspace file's content could not be read or is missing.", unparsed: "The package manifest carries this entry, but it is not readable text." },
          unrepresentable: "unrepresentable value",
          unparsed: (raw: string) => `${raw} (not readable text)`,
        }, importHint: "Restore conversation, files and evidence as a read-only snapshot. Continuing research creates an independent new session. The original record is preserved.", branchHint: "Choose a completed reply. The branch inherits the prefix and recoverable evidence, excluding later research.", reply: "Branch starting point", working: "Working…", startExport: "Start export", cancelAction: "Cancel", chooseFile: "Choose a file", reselect: "Choose another", retryInspect: "Inspect again", confirmImport: "Import", importedSuccess: "Research package imported.", importedSessionCount: (count: number) => `Research package imported: ${count} sessions.`, importedAlreadyInProject: "This research package is already in this project. The original session was opened and no duplicate copy was created.", exportSaving: "Saving package…", exportSaved: "Package saved", exportSaveFailed: "Failed to save the package", exportCanceled: "Export canceled", openLocation: "Open file location", exportsInProgress: (count: number) => `${count} export${count === 1 ? "" : "s"} in progress`, exportStageQueued: "Queued to pack", exportStagePackaging: "Packing…", exportRecords: "Export records", retrySave: "Retry save",
  },
  caseNotes: {
    title: "Case notes", search: "Find", hint: "Keywords or leave blank for recent notes", add: "New note", cancel: "Cancel",
    save: "Save note", saved: "Saved. You can find this note in the current scope.", pending: "Working…", retry: "Reload",
    source: "Source artifact", version: "Evidence version", choose: "Select", noFiles: "Saving requires a source artifact version.",
    goal: "Goal", action: "Action", outcome: "Outcome", conditions: "Conditions", limitations: "Limitations",
    check: "Check source", missing: "Source missing or inaccessible.", checked: "Source verified", empty: "No matching notes.",
    count: (shown: number, total: number) => `Showing ${shown} of ${total}`,
    unavailable: (n: number) => `Excluded ${n} notes with unavailable evidence.`,
    degraded: "Some indexes are unavailable. Keyword search still works.", failed: "Could not load. Try again.",
    saveFailed: "Save unconfirmed. Check the version or find recent notes before retrying.", locked: "Read-only snapshot. Find notes and check sources only.",
  },
  /** Research-case index status: saving is finished work, the enhanced index is
   *  built afterwards. Derived data only, so every failure must read as
   *  "rebuildable" rather than "the case is gone". */
  researchCase: {
    memoryTitle: "Memory",
    indexTitle: "Case index",
    indexScope: (scope: string) => `Scope: ${scope}`,
    indexReady: (count: number) => `${count} case${count === 1 ? "" : "s"} indexed`,
    indexIdle: "No cases in this scope yet",
    indexBuilding: (count: number) => `Indexing ${count} case${count === 1 ? "" : "s"}…`,
    indexPending: (count: number) => `${count} case${count === 1 ? "" : "s"} waiting to be indexed`,
    indexFailed: (count: number) => `${count} case${count === 1 ? "" : "s"} failed to index`,
    indexUnavailable: (reason: string) => `Index unavailable: ${reason}. Cases can still be found by keyword.`,
    indexDisabled: "The case index is off. Cases can still be found by keyword.",
    indexRetry: "Retry",
    indexRetrying: "Retrying…",
    indexRetryDone: (ready: number, failed: number) => failed
      ? `Retry finished: ${ready} ready, ${failed} still failing.`
      : `Retry finished: ${ready} ready.`,
    indexDegraded: "This recall answered from keywords; the case index did not take part.",
    indexEntryFailed: (reason: string) => `Reason: ${reason}`,
    semanticPending: (count: number) => `${count} case${count === 1 ? "" : "s"} waiting for a semantic vector`,
    backendsTitle: "Retrieval channels",
    backendKeyword: "Keywords",
    backendIndex: "Case index",
    backendSemantic: "Semantic search",
    backendOn: "Available",
    backendOff: "Not enabled",
    backendDown: (reason: string) => `Unavailable: ${reason}`,
    backendModel: (model: string) => `Model: ${model}`,
  },
  researchHistory: {
    title: "Sequence and structure history",
    scope: (scope: string) => `Scope: ${scope}`,
    sequence: "Sequence channel",
    structure: "Structure channel",
    unverified: "native retrieval is unverified",
    nativeUnverified: "Native MMseqs2 and Foldseek are unverified. A closed or unavailable channel degrades explicitly.",
    nativeVerified: "Native MMseqs2 and Foldseek have completed a search.",
    unavailable: (name: string, reason: string) => `${name} unavailable: ${reason}`,
    closed: (name: string, reason: string) => `${name} closed: ${reason}`,
    empty: (name: string) => `${name} is ready; no citable hit`,
    hits: (name: string) => `${name} has verified hits`,
    retry: "Check again",
    retryHint: "Check again drops this session's old preview and continue-receipt citations, then re-reads the current child receipt.",
    readFailed: "History channel status could not be read. This does not mean saved cases are gone.",
    queryTitle: "Query history by artifact version",
    queryHint: "Only server-verified provenance is shown. Unverified hits cannot be cited. A mock adapter is not native retrieval.",
    artifact: "Artifact",
    version: "Version",
    query: "Query history",
    querying: "Querying…",
    queryRetry: "Retry query",
    queryFailed: "History query failed. This does not mean saved cases are gone.",
    loadingArtifacts: "Loading artifacts…",
    artifactsFailed: "Could not load artifacts.",
    loadingVersions: "Loading versions…",
    versionsFailed: "Could not load versions.",
    noVersions: "This artifact has no versions to query.",
    retryLoading: "Retry loading",
    noArtifact: "This session has no artifact version to query.",
    noHits: "No verified history hit.",
    rejected: (count: number) => `${count} unverified hit${count === 1 ? "" : "s"} left out of the citable results`,
    citation: (name: string, version: number, sha256: string) => `${name} · version ${version} · ${sha256}`,
    channelBasis: (name: string, metric: string, value: number, unit: string) =>
      `${name}: ${metric} ${value} ${unit}`,
    notCitable: "Unverified hits cannot be cited",
  },
  /** Export history: the study packages this machine has saved, reachable again
   *  after the export dialog closed or the app restarted (#1154). */
  exportHistory: {
    title: "Export history",
    description: "Study packages saved on this machine, findable again",
    empty: "No study package has been saved yet.",
    noMatch: "No saved package matches the current filter.",
    unavailable: "Export history is available inside the desktop app only.",
    searchPlaceholder: "Search by filename or session",
    allProjects: "All projects",
    missing: "File moved or deleted",
    reveal: "Show in folder",
    forget: "Remove record",
    revealMissing: "The file was moved or deleted; you can remove this record.",
  },
  /** Session management: archiving moves a Session out of the sidebar, and this
   *  is where it goes — read-only while it waits, back to 活跃 with restore, and
   *  deleted for good only through the same confirmation the ⋯ menu uses. */
  sessionManagement: {
    title: "Session management",
    description: "Archived sessions, to restore or delete for good",
    empty: "No Session is archived.",
    noMatch: "No Session matches the current filter.",
    loading: "Reading the archived Sessions…",
    unreachable: "A project could not be read, so this list may be incomplete.",
    searchPlaceholder: "Search sessions",
    allProjects: "All projects",
    archivedAt: (when: string) => `Archived ${when}`,
    readOnly: "Read-only while archived — restore it to carry on",
    open: "Open",
    restore: "Restore",
    remove: "Delete for good",
  },
  appName: "ScienceDiscovery",
  languageTag: "en-US",

  boot: {
    checking: "Connecting to the local service…",
    offlineTitle: "Cannot reach the local service",
    offlineBody:
      "The local service did not respond. Make sure ScienceDiscovery is running, then try again.",
    retry: "Retry",
    noTokenTitle: "Credential required",
    noTokenBody:
      "Paste the access link from the startup output (it ends in #token=…) into the address bar, or paste the credential itself.",
    tokenLabel: "Access credential",
    tokenPlaceholder: "Paste the access credential",
    tokenSubmit: "Continue",
    rejectedTitle: "Credential not accepted",
    rejectedBody:
      "The local service rejected this credential. Copy the full access link from the startup output again.",
    localConnected: "The local service credential was accepted.",
    hyperbotTitle: "Connect Hyperbot",
    hyperbotBody:
      "This build runs on Hyperbot, which connects to a Hyperbot service you deploy. Add its connection details below, or open Settings \u203a Hyperbot connection later. Until then, messages cannot run.",
    hyperbotMissing: (labels: string) => `Still missing: ${labels}`,
    hyperbotSave: "Save and continue",
    hyperbotLater: "Configure later",
    hyperbotOpenSettings: "Open settings",
    hyperbotSaveFailed: "The settings were not saved",
  },

  login: {
    brandTitle: "Ask better questions. Run better research.",
    brandTagline: "Plan, execute and trace scientific work in one workbench — with a credit grant so you can try it before committing to anything.",
    benefitCredits: "500 credits on your first sign-in",
    benefitNoCard: "No card and no subscription — credits only",
    benefitByok: "Point it at your own model endpoint whenever you like",
    privacy: "Sign in with HUAWEI ID. We store the account identifier, display name and any email HUAWEI shares.",
    title: "Account sign-in",
    subtitle: "Signing in with HUAWEI ID grants credits you can spend on the free model. The sign-in button below opens the HUAWEI account page in your default browser (this application does not access or retain the HUAWEI ID phone number).",
    huaweiButton: "Continue with HUAWEI ID",
    skipToModel: "Skip for now and configure a custom model",
    localTokenLink: "Use a local access token",
    localTokenTitle: "Connect to the local service",
    localTokenBody:
      "This browser has no access credential yet. On the machine running ScienceDiscovery, read secrets/auth-token in the data directory (by default .sciencediscovery-data/secrets/auth-token) and paste it below; if SCIENCE_AGENT_AUTH_TOKEN is set, use that value.",
    localTokenRejected: "The local service refused this credential. Copy it again from secrets/auth-token on that machine and retry.",
    entering: "Entering the workspace…",
    redirecting: "Waiting for HUAWEI ID…",
    verifying: "Confirming your session…",
    errorTitle: "Sign-in did not complete",
    errorBody: "HUAWEI ID returned an error, or the account service could not verify the code. Try again.",
    timeoutBody: "The HUAWEI ID sign-in timed out. Try again, or configure a custom model to continue.",
    waitHint: "Waiting up to 5 minutes. If the browser did not open, or you closed it, cancel and try again.",
    cancelSignIn: "Cancel sign-in",
    accountServiceMissing:
      "This build has no account service address, so HUAWEI ID sign-in is unavailable. Ask whoever built the app to set VITE_ACCOUNTS_API and rebuild.",
    localTokenMissing: "Sign-in completed, but this machine's access credential could not be issued. Check that the local service is running and try again, or sign out.",
    retry: "Try again",
    successTitle: "Signed in",
    welcome: (name: string) => `Welcome, ${name}`,
    credits: (value: number) => `Credits available: ${value.toLocaleString("en-US")}`,
    enterWorkspace: "Enter the workspace",
    continueToModel: "Continue with a custom model",
    browserFailed: "The sign-in did not complete in the browser. Try again.",
    accountTab: "HUAWEI ID",
    modelTitle: "Custom model setup",
    modelEnter: "Save and enter the workspace",
  },

  account: {
    eyebrow: "HUAWEI ID",
    /** The name shown when HUAWEI shares no display name for the profile. */
    defaultName: "HUAWEI ID user",
    back: "Back to sessions",
    joined: (days: number) => `Joined ${days} days ago`,
    emailReadonly: (email: string) => `Email ${email}`,
    available: "Available credits",
    creditsUnit: "credits",
    tokenEstimate: "Approx. tokens",
    tokensUnit: "tokens",
    tokenCount: compactCount,
    conversations: "Conversations",
    conversationsUnit: "turns",
    earned: "Total earned",
    spent: "Total spent",
    todayEarned: "Earned today",
    rewardTitle: "Today's reward",
    rewardToday: "Today's sign-in reward received: +100 credits",
    rewardPending: "Received automatically after sign-in",
    day: (day: number) => `Day ${day}`,
    rewardHint: (days: number) => `${days} more consecutive days unlock the 7-day +50 bonus`,
    ledgerTitle: "Credit activity and spending",
    ledgerCapped: (rows: number) => `Showing the latest ${rows} rows; older activity is no longer listed.`,
    filter: { all: "All", earned: "Earned", spent: "Spent" },
    ledgerEmpty: "No credit activity yet.",
    biz: {
      REGISTER: "Sign-up bonus",
      CHECKIN: "Daily check-in",
      BONUS: "7-day check-in bonus",
      LLM_USAGE: "Model usage",
      ADMIN: "Manual adjustment",
      REFUND: "Refund",
    },
    afterBalance: (balance: string) => `Balance ${balance}`,
    perPage: "Rows per page",
    perPageUnit: "",
    pageOf: (page: number, total: number) => `Page ${page} / ${total}`,
    prevPage: "Previous",
    nextPage: "Next",
    jumpTo: "Go to",
    jumpUnit: "",
    jump: "Go",
    model: "Model",
    input: "Input",
    cached: "Cached",
    output: "Output",
    latency: "Latency",
    tokensTotal: "Total tokens",
    usageTitle: "Last 5 days",
    calls5: (count: number) => `${count} calls`,
    spent5: (credits: string) => `${credits} credits spent`,
    tokens5: (tokens: string) => `${tokens} tokens`,
    usageFoot: (average: string, model: string) => `Average ${average} credits per call · Most used ${model}`,
    devicesTitle: "Signed-in devices",
    currentDevice: "Current",
    signedInAt: (time: string) => `Signed in ${time}`,
    revokeDevice: "Sign out",
    deviceRevoked: "Signed out that device",
    deviceRevokeFailed: "Could not sign out that device. Try again.",
    profileTitle: "Name and account",
    displayName: "Display name",
    nameHint: "1–24 characters. Saving updates the sidebar and this page.",
    nameInvalid: "The display name must be 1–24 characters",
    email: "Email (read-only)",
    emailHint: "The email comes from HUAWEI ID and cannot be changed here.",
    save: "Save name",
    saveShort: "Save",
    editName: "Edit name",
    saved: "Display name saved",
    saveFailed: "Could not save. Try again.",
    rulesTitle: "Credit rules",
    rulesBody: "The first sign-in grants 500 credits; each day's first sign-in grants 100; every 7 consecutive check-ins adds 50. The token estimate is illustrative; actual usage is settled from model usage.",
    signOut: "Sign out",
    signOutTitle: "Confirm signing out of your HUAWEI account",
    signOutBody: "The HUAWEI credit model becomes unavailable after signing out.",
    loadFailed: "Could not load the account. Try again later.",
  },

  /** The narrow icon rail down the left edge. */
  rail: {
    task: "Sessions",
    settings: "Settings",
    user: "User",
  },
  sidebar: {
    title: "Research sessions",
    /** The splitter's accessible name; the current width is announced through
     *  `aria-valuenow`, so it is not repeated here. */
    resizeLabel: "Resize task list",
    githubStar: "Star this project on GitHub",
    newTask: "New session",
    project: "Projects",
    /** The standalone-conversation section, and the title the app shows
     *  wherever a Session outside a Project has to name one. */
    recent: "Sessions",
    noRecent: "No sessions",
    noProjects: "No projects yet",
    newProject: "New project",
    projectName: "Project name",
    /** Said under the name field when another Project already has that name;
     *  the service refuses the same name with a 409. */
    projectNameTaken: (name: string) => `A project named "${name}" already exists`,
    /** The `+` on a Project fold; the name is in it because a column of
     *  identical buttons is not distinguishable to a screen reader. */
    newSessionInProject: (name: string) => `New session in ${name}`,
    projectMenu: "Project menu",
    noTasks: "No sessions yet",
    /** The fold control's label: how many older Sessions pressing it reveals,
     *  computed from the list itself so the tail never reads as deleted. */
    showMore: (count: number) => `Show ${count} older ${count === 1 ? "Session" : "Sessions"}`,
    /** The rule a folded Project states above its page: the newest N are shown. */
    pageRule: (count: number) => `Latest ${count}`,
    searchRetry: "Retry",
    searchPlaceholder: "Search",
    searchLabel: "Search",
    /** The search button's tooltip with the key it answers to. The aria
     *  label stays the bare word: a screen reader is told the key through
     *  `aria-keyshortcuts`, and hearing it twice reads as noise (#1864). */
    searchLabelWithShortcut: (keys: string) => `Search (${keys})`,
    searchAll: "All",
    searchClose: "Close",
    searchKinds: "What to search",
    searchHint: "Type to search sessions, projects and artifacts, including messages inside a session.",
    searchProjects: "Projects",
    searchSessions: "Sessions",
    searchArtifacts: "Artifacts",
    searchEmpty: (query: string) => `Nothing matches "${query}". Search matches names, titles and messages inside a session.`,
    /** Why a name hit has no matching line when its body could not be read: the
     *  words follow block A's verdict, so they say which gate refused it. */
    searchUnsearchable: (reason: "binary" | "not_text" | "too_large") =>
      reason === "binary" ? "Content not searchable (binary file)"
        : reason === "too_large" ? "Content not searchable (over 2 MB)"
          : "Content not searchable (not a text file)",
    searchFailed: "Search failed. Try again.",
    searchShown: (shown: number, total: number) => `Showing ${shown} of ${total}`,
    searchMore: "Load more",
    searchMoreAny: "More results",
    collapseSidebar: "Collapse sidebar",
    expandSidebar: "Show sidebar",
    renameHint: "Double-click to rename",
    /** A Session row's own unfinished run; the server already picked one. */
    runStatus: {
      blocked: "Waiting for approval",
      queued: "Queued",
      running: "Running",
    },
    /** The background tasks summary the session list carries per row. */
    backgroundStatus: {
      blocked: "Needs confirmation",
      running: "Running",
      paused: "Paused",
    },
  },

  sessionBar: {
    workspaceToggle: "Workspace panel",
    sessionMenu: "Session menu",
    sessionTitle: "Session name",
    renameHint: "Double-click to rename",
    untitled: "Untitled session",
  },

  menu: {
    rename: "Rename",
    moveToProject: "Move to project",
    delete: "Delete",
    archive: "Archive",
    restore: "Restore",
    confirm: "Confirm",
    cancel: "Cancel",
    export: "Export",
  },

  localContext: {
    addContext: "Add context",
    menuLabel: "Add context",
    files: "Files",
    filesHint: "Choose local files as read-only context (not copied into the Session workspace).",
    folder: "Folder",
    folderHint: "Choose a local folder, list its files, and tick the entries to add.",
    noShell: "This surface cannot reach the local file manager. Use the desktop app.",
    readOnlyNote: "Local paths are referenced in place and are not copied into the Session workspace; session-level read-only mount enforcement is still pending (#1767), so sandbox-enforced read-only is not claimed yet.",
    /** Windows (provider=none) cannot enforce read-only, so the UI says so. */
    windowsReadOnly: "Commands on Windows have no operating-system sandbox isolation, so read-only cannot be enforced; only reference files and folders you trust.",
    pickFailed: "The selected path could not be read. Try again.",
    folderListFailed: "The folder contents could not be listed.",
    folderEmpty: "This folder has no files to list.",
    folderTruncated: (count: number) => `This folder is large; only the first ${count} files are listed.`,
    folderTitle: (name: string) => `Choose files in "${name}"`,
    wholeFolder: "Whole folder",
    filesSection: "Files in the folder",
    confirm: (count: number) => `Add context (${count})`,
    cancel: "Cancel",
    noneSelected: "Select at least one item.",
    tooMany: (max: number) => `A message can hold at most ${max} context references; the extra items were not added.`,
    remove: (label: string) => `Remove ${label}`,
    openInFileManager: (label: string) => `Open ${label} in the system file manager`,
    tray: "Added context",
    missing: (label: string) => `"${label}" no longer exists or cannot be reached. Remove it and choose again.`,
    notAuthorized: "The app has not been granted access to this path; choose it again to confirm.",
    invalid: "This path is invalid and cannot be opened in the file manager.",
    kindFile: "File",
    kindFolder: "Folder",
    unopenable: "The path could not be opened in the file manager.",
  },

  projectFolders: {
    /** The folder choice in the new-Project dialog. */
    localFolder: "Local folder (optional)",
    choose: "Choose a local folder",
    change: "Change folder",
    useManaged: "Use the app workspace instead",
    notChosen: "Not chosen — the Session workspace stays in the app data directory",
    hint: "When you choose one, this Project's Sessions read and write directly in that folder, and products land there too. Deleting the Project or a Session never deletes any file in the folder. Commands run on Windows have no operating-system sandbox isolation, so only choose a folder you trust.",
    open: "Open containing folder",
    reassign: "Choose another folder",
    missing: (name: string) => `The external folder for "${name}" no longer exists or cannot be reached. Choose another folder; the app will not silently create an empty one.`,
    reassigned: (name: string) => `The folder for "${name}" was updated.`,
    noFolder: (name: string) => `"${name}" has no external folder recorded.`,
    notAuthorized: "The app has not been granted access to this folder; choose it again to confirm.",
    noShell: "This surface cannot reach the local file manager. Use the desktop app.",
    unopenable: "The folder could not be opened.",
  },

  trajectory: {
    export: "Export trajectory",
    saveTitle: "Export trajectory (includes the full conversation and tool results; keep it safe)",
    saveButton: "Save",
    filterName: "Trajectory file (NDJSON)",
    untitled: "Session",
    fileSuffix: "trajectory",
    exported: (name: string) => `Trajectory exported: ${name}`,
    failed: "Could not export the trajectory",
  },

  trajectoryView: {
    viewConversation: "Chat",
    viewTrajectory: "Trajectory",
    title: "Trajectory",
    summary: (turns: number, entries: number, agents: number) => `${turns} turns · ${entries} records · ${agents} agents`,
    refresh: "Refresh",
    loading: "Reading the trajectory…",
    loadError: "Could not read the trajectory",
    retry: "Retry",
    empty: "This session has no trajectory yet. Run a task and come back.",
    untimed: "These records have no reliable time; they are listed in record order.",
    integrity: (count: number) => `Recording completeness (${count})`,
    loadEarlier: "Load earlier records",
    loadingEarlier: "Loading earlier records…",
    turn: (turn: number) => `Turn ${turn}`,
    noTimeGroup: "No recorded time",
    kind: {
      system: "System",
      context: "Context",
      user: "User",
      /* The model input keeps this turn's text, but nobody typed it: the client
         carried a stalled automatic design forward. */
      clientContinuation: "Client auto-continue",
      assistant: "Assistant",
      tool: "Tool",
      toolResult: "Tool result",
      mcp: "MCP",
      request: (number: number) => `Request ${number}`,
      compacted: "Compacted",
      trimmed: "History trimmed",
      uncompared: "Not compared",
      update: "Update",
    },
    requestMeta: (messages: number, tools: number) => `${messages} messages · ${tools} tools`,
    requestAria: (number: number) => `Request ${number}: open this call's complete snapshot`,
    retryBadge: "Retry",
    firstBadge: "First request",
    systemPromptRow: "System prompt",
    toolsRow: (count: number) => `${count} tool definitions`,
    compactedRow: (messages: number | undefined, pruned: number | undefined) =>
      ["Context compacted", messages === undefined ? "" : `${messages} messages merged`, pruned === undefined ? "" : `${pruned} tool results pruned`].filter(Boolean).join(" · "),
    trimmedRow: (messages: number | undefined, pruned: number | undefined) =>
      ["Older history changed", messages === undefined ? "" : `${messages} messages dropped`, pruned === undefined ? "" : `${pruned} tool results pruned`].filter(Boolean).join(" · "),
    uncomparedRow: "The previous request's input could not be read, so this request was not compared.",
    updateRow: (systemChanged: boolean, toolsChanged: boolean) =>
      [systemChanged ? "System prompt updated" : "", toolsChanged ? "Tool definitions updated" : ""].filter(Boolean).join(" · "),
    duration: "Duration",
    actualDuration: "Actual duration",
    equalWidth: "Equal width",
    turns: "Turns",
    calls: "Calls",
    collapseTurns: "Collapse every turn",
    expandTurns: "Expand every turn",
    collapseCalls: "Collapse every tool call and result",
    expandCalls: "Expand every tool call and result",
    search: "Search the trajectory",
    searchPlaceholder: "Search titles, tools, agents, status or content",
    searchEmpty: "No matching records.",
    searchEarlier: "The matching record may be on an earlier page; load earlier records.",
    clickToLoadEarlier: "Click to load earlier records",
    gapRows: (count: number) => `${count} earlier requests are not loaded`,
    timelineAria: "Trajectory timeline",
    laneMain: "Main Agent",
    subCalls: "Subcalls",
    subCallsTitle: "Expand or collapse every sub-agent",
    expandSubagent: (count: number) => `▸ ${count} records`,
    collapseSubagent: "▾ Collapse",
    subagentTitle: (label: string) => `Sub-agent · ${label}`,
    subagentRecords: (count: number) => `${count} records`,
    subagentLoading: "Reading the sub-agent's trajectory…",
    subagentError: "Could not read the sub-agent's trajectory",
    timeUnknown: "—",
    inspector: {
      overview: "Overview",
      raw: "Raw JSON",
      close: "Close inspector",
      showAll: "Show all",
      showLess: "Show less",
      type: "Type",
      agent: "Agent",
      turn: "Turn",
      status: "Status",
      started: "Started",
      ended: "Ended",
      duration: "Duration",
      request: "Request",
      messages: "Messages",
      mergedMessages: "Messages merged",
      prunedResults: "Tool results pruned",
      tools: "Tool definitions",
      rows: "New content",
      snapshot: "This request's complete snapshot",
      unavailable: "Nothing raw is available.",
      requestRows: (count: number) => `${count} new rows`,
      subagent: "Sub-agent",
      subagentType: "Sub-agent type",
      task: "Task",
      result: "Result",
      records: "Records",
      event: "Event",
      input: "Input",
      output: "Output",
      thinking: "Think",
      systemPrompt: "System prompt",
      toolList: "Tools",
      content: "Content",
      preview: "Preview",
      args: "Arguments",
      schema: "Schema",
      timing: "Timing",
      options: "Options",
      update: "Update",
      before: "Before",
      after: "After",
      toolsAdded: "Tools added",
      toolsRemoved: "Tools removed",
      unchanged: "No change",
      noConfig: "Options not recorded",
      comparisonUnavailable: "The previous request could not be read, so this comparison is unavailable",
      usage: "Usage",
      model: "Model",
      toolCalls: "Tool calls",
      loading: "Reading…",
      noTools: "This request has no tool definitions.",
      noArgs: "No arguments were recorded.",
      noResult: "No result was recorded.",
      noSchema: "No definition of this tool was found.",
      noContent: "No content was recorded.",
      /** The ledger's duration column. Not `trajectoryView.duration`, which is the
       *  toolbar's time-scale toggle (#2376). */
      elapsed: "Elapsed",
      /** The two halves of a model call, in the timing tab and the cell title. */
      firstOutput: "First output",
      generation: "Generation",
    },
    contextSource: {
      durable: (channel: string) => `Durable state · ${channel}`,
      attachment: (source: string) => `Attachment · ${source}`,
      runtime: "Runtime context",
      systemReminder: "Session reminder",
      other: (source: string) => source,
    },
    errors: {
      index: "Could not read the trajectory index",
      detail: "Could not read the record detail",
      inputs: "Could not read the new input rows",
    },
  },
  /** The accessible name of every dialog's top-right ×. The footer's Cancel
   *  is a different action; two of them in one dialog are indistinguishable to
   *  a screen reader or voice control (#1790). */
  dialog: {
    close: "Close",
  },

  /** The × on a notification dismisses that notification; it cancels nothing. */
  toast: {
    dismiss: "Dismiss notification",
    /** #1828: notifications above the visible cap wait behind one control. */
    more: (count: number) => `${count} more notification${count === 1 ? "" : "s"}`,
    collapse: "Show fewer",
  },

  composer: {
    /** After a design command is seeded the composer is no longer waiting for
     *  any request: the only useful next line is the goal itself. */
    evolvePlaceholder: "Describe what you want to optimize and how it should be scored",
    /** Shown under an Idea Tree token, which asks for a research task rather
     *  than a design goal. */
    ideaTreePlaceholder: "Describe the question to research and how to judge it",
    /** #2139: the effective thinking pair of the conversation, above the model list. */
    thinkingEffective: (mode: string, effort: string | undefined, source: string) =>
      `Thinking: ${mode}${effort === undefined ? "" : ` · ${effort}`} (${source})`,
    thinkingHint: "The next run of this conversation uses this thinking setting; following the provider default sends no thinking field. The model's own default is configured in Settings › Models.",
    /** Beside the disabled send button while the draft is only an Idea Tree
     *  command: the command without a task cannot start a research (#1631). */
    ideaTreeTaskMissing: "Add the research task to send: a bare Idea Tree command cannot start a research.",
    send: "Send",
    sendNoModel: "Choose a model before sending",
    sendBusy: "Sending, one moment",
    stop: "Stop",
    /** The ✕ on the design command token; the dialog only suggested it. */
    clearCommand: "Remove command",
    modelSelect: "Choose a model",
    addCustomModel: "Add a custom model",
    /** #2474: the outline badge a row carries when the signed-in account's
     *  credits pay for that model. */
    creditsModel: "Credits",
    /** The same fact in the row's accessible name: the badge is a short word in
     *  a grey box, which is nothing to a screen reader on its own. */
    creditsModelRow: (name: string) => `${name}, credits model`,
    creditsModelHint: "This model is billed to your HUAWEI account credits",
    pillLocked: "You can switch models when this run finishes",
    stopHint: "Closing the page or reloading will not stop the run. Stop it here explicitly.",
    uploadFile: "Upload files",
    sessionSettings: "Session settings",
    /** The action at the top of 会话设置: the way into program evolution. */
    evolveExperiment: "Program evolution experiment",
    ideaTree: "Idea Tree",
    experts: "Experts",
    expertsNone: "None",
    environment: "Scientific environment",
    environmentFollowGlobal: "Follow global",
    environmentSettingsFailed: "Could not read the Session environment setting.",
    environmentMissing: "This environment is no longer available",
    environmentMissingHint: "The external environment this Session was pinned to is no longer listed. Choose another one, or follow the global default.",
    environmentManaged: "Managed environment",
    environmentHint: "Applies to subsequent executions only; switching ends the current persistent kernel.",
    environmentLoadFailed: "The environment list could not be read.",
    environmentNone: "No external environment is available",
    expertsHint: "Bind a personal expert to this conversation.",
    expertsBindingHint: "Binding applies this role's instructions to the main agent; the external runtime starts only when work is delegated explicitly with the Specialist's ID.",
    expertsDisabled: "Disabled",
    boundExpertDisabledHint: "Disabled for new selections; this session keeps its binding. Choose None to stop using it in subsequent turns.",
    expertsBoundUnavailable: "Expert bound (unavailable)",
    boundExpertUnavailableHint: "This session still holds an expert binding, but its name or availability cannot be read right now. Check or clear it in Specialists in the left rail; this is not treated as unbound.",
    expertsSearch: "Search by name",
    expertsEmpty: "No matching experts.",
    expertsLoading: "Loading experts…",
    /** The `/` palette's name, for its listbox role. */
    skillsPalette: "Choose a skill",
    permission: "Ask for approval",
    permissionMode: "Permission mode",
    permissionAskDesc: "Always ask before editing external files or using the internet",
    permissionAuto: "Auto approve",
    permissionAutoDesc: "Read-only actions run without asking; everything else still asks",
    permissionFull: "Full access",
    permissionFullDesc: "Access the internet and any file on your computer without restriction",
    /** The pill stays usable during a run (#1330): the switch applies to the
     *  tool calls that have not run yet. It settles every waiting approval the
     *  new policy covers, including a direct-host command under full access. */
    permissionModeRunning: "Permission mode (this run is going; changes affect later tool calls)",
    /** Says what the server actually does: the switch waits for an executing
     *  tool to finish, then stops the session's kernels and shell sessions and
     *  loses their in-memory state; it settles a waiting approval only when the
     *  new policy covers it. Allow once is the safe path for a run that only
     *  needs the current request released. */
    permissionRunningHint: "Still running: the change affects later tool calls and stops this session's kernels and shell sessions (their in-memory state is lost; an executing tool finishes first, then the switch takes effect); only approvals the new policy covers are settled; to release only this request, use Allow once.",
    attachHint: (limit?: string) => limit === undefined
      ? "Files go into this session's workspace, where the agent can read them. You can also drag files onto the window."
      : `Files go into this session's workspace, where the agent can read them. A single file may be up to ${limit}. You can also drag files onto the window.`,
    attachArchived: "This session is archived and cannot be written to. Restore it before uploading.",
    /** Composer placeholder while the JiuwenSwarm cluster starts. */
    jwBlocked: "The agent cluster is starting. Chat unlocks when it is ready…",
  },

  ideaTreeOverride: {
    title: "Idea Tree parameters",
    hint: "These changes apply only to future researches in this conversation and do not affect global settings. Click \"Overwrite global settings\" to sync globally.",
    /** Beside a field: the deployment value it inherits, so the reader can see
     *  what 确认 would write and what releasing a pin means. */
    globalValue: (value: string) => `Global: ${value}`,
    /** Badge on a field whose draft differs from the deployment value. */
    overridden: "Overridden",
    template: "Research template",
    templateGeneral: "General scientific hypothesis",
    templateWater: "Water-treatment materials",
    intensity: "Exploration intensity",
    quick: "Quick",
    standard: "Standard",
    deep: "Deep",
    direction: "Score direction",
    maximize: "Maximize",
    maximizeDesc: "Higher scores are better",
    minimize: "Minimize",
    minimizeDesc: "Lower scores are better",
    maxDepth: "Maximum depth",
    maxNodes: "Maximum nodes",
    saveSession: "Confirm",
    pinned: "This conversation pins some parameters; the others still follow the global settings.",
    saveGlobal: "Overwrite global settings",
    cancel: "Cancel",
    loading: "Reading…",
    savedSession: "This conversation will use these settings",
    confirmSend: "Confirm",
    savedGlobal: "Written to the global settings",
    unchanged: "Nothing was changed here, so the global settings are untouched.",
    noSession: "Open a conversation to change the settings for it alone.",
  },
  /** Reviewer Specialist: the session's own toggle, and the review card the
   *  conversation draws at its checkpoint. */
  reviewer: {
    title: "Review",
    settings: "Auto-review",
    unavailable: "The Reviewer Specialist is off, so automatic review will not run for this session.",
    level: "Review level",
    /** Shown on the level row when automatic review is off: the level is not
     *  idle, a manual run still reads it. */
    levelManualHint: "Automatic review is off; Review now will still use this level.",
    levelQuickDesc: "Deterministic checks: structure, citation format, delivery completeness.",
    levelDeepDesc: "Adds source-by-source and computation evidence checks on top of Quick.",
    running: "Reviewing…",
    /** The stage the coordinator is in, when it says. It is what tells a
     *  reader that a long Deep review is working rather than stuck. */
    phase: {
      quick: "Running the quick checks",
      preparing: "Preparing the review…",
      computation: "Checking the computation evidence",
      citation: "Checking the citations",
    } as Record<string, string>,
    summaryPass: "No issues found",
    summaryFindings: (count: number) => `${count} ${count === 1 ? "issue" : "issues"}`,
    /** A warning is not a revision request; its row and badge say Warning. */
    summaryWarnings: (count: number) => `${count} ${count === 1 ? "warning" : "warnings"}`,
    summaryFindingsAndWarnings: (critical: number, warnings: number) =>
      `${critical} ${critical === 1 ? "issue" : "issues"} · ${warnings} ${warnings === 1 ? "warning" : "warnings"}`,
    summaryContradicted: "Contradicted",
    summaryPartlySupported: "Partly supported",
    summaryIncomplete: "Delivery incomplete",
    summaryUnverified: "Delivery unverified",
    summaryFailed: "Review failed",
    summarySkipped: "Review skipped",
    /** Nothing was raised, but the review itself said part of the claim was
     *  never examined. "No issues found" alone would read as a pass. */
    summaryPartial: (count: number) => `No issues found, but ${count} ${count === 1 ? "check was" : "checks were"} not run`,
    checks: (count: number) => `${count} ${count === 1 ? "check" : "checks"}`,
    /** One checkpoint can cover several artifacts; when their verdicts differ,
     *  the header's worst-of phrase would hide the clean ones. */
    outcomeCounts: (passed: number, attention: number) => `${passed} passed · ${attention} need attention`,
    checkNames: {
      structure: "Structure",
      citation: "Citation",
      computation: "Computation",
      completeness: "Completeness",
    } as Record<string, string>,
    /** What a category means, for the label above each claim. The label is one
     *  word ("Computation"), which is not enough to know what was compared
     *  with what. */
    labelTips: {
      structure: "Structure: checks the artifact's fields, format and provenance are complete. It does not judge whether the content is right.",
      citation: "Citation: checks the citation identifiers can be recognised and are well formed. It does not check whether the cited work supports the claim.",
      computation: "Computation: compares the numbers in the report with the evidence, checking the figures and the statistics agree.",
      completeness: "Completeness: checks every declared deliverable is present and not empty.",
      semantics: "Semantics: Deep review reads the cited source text and decides whether the claim is supported. Deep reviews only.",
      other: "General finding: not tied to one check, recorded during the review.",
      gaps: "Not checked: this review did not run this check, and the reason is below. Not checked is not a pass.",
      source: "Source verification: compares one claim with the source text and answers supported, partly supported, contradicted or inconclusive.",
    } as Record<"structure" | "citation" | "computation" | "completeness" | "semantics"
      | "other" | "gaps" | "source", string>,
    checkPass: (name: string) => `${name} passed`,
    passBody: "Nothing was found wrong with this check.",
    finding: "Issue",
    warning: "Warning",
    badgePass: "Pass",
    /** For a check that ran but could not conclude, or a delivery verdict no brief declared. */
    badgeUnconfirmed: "Unconfirmed",
    deepSemantic: "Semantics",
    source: "Source",
    gaps: "Not checked",
    gapChecks: {
      claim_support: "Claim support",
      citation_identity: "Citation identity",
      computation: "Computation",
    } as Record<string, string>,
    /** What the unperformed check would have covered, in the card's language.
     *  The server's own reason is an English template and is only the fallback
     *  for a check this map does not know. */
    gapBodies: {
      claim_support: "This review did not check the claims against their sources. Use Deep review to check that.",
      citation_identity: "This review did not check the papers' identity (authors, journal, year).",
      computation: "This review did not check the numbers against the computation evidence.",
    } as Record<string, string>,
    /** The claim-support gap as a Deep review leaves it. Asking the reader to
     *  run a Deep review again would contradict the level they just chose. */
    deepGapBodies: {
      inconclusive: "Deep review did try to check the claims against their sources but could not reach a verdict (enough source text may have been unavailable, or the excerpt may not clearly support or contradict the claim), so this check still counts as not performed. That does not mean the report is wrong.",
      noComparison: "Deep review found no claim it could compare with a source, so this check still counts as not performed.",
    },
    gapBodyUnknown: "This review did not run this check.",
    /** A citation-format-only Quick pass did not look at claim support. */
    citationOnlyNote: "This review checked citation format only; claim support was not checked.",
    /** Why a checkpoint produced nothing, by the server's reason code. */
    skipReasons: {
      specialist_disabled: "The Reviewer Specialist is off, so no review was produced.",
      automatic_review_disabled: "Automatic review is off for this session, so no review was produced.",
    } as Record<string, string>,
    skipUnknown: "No review was produced.",
    stale: "A newer version of this artifact exists, so this review is history.",
    outdated: " (outdated)",
    rerun: "Re-run review",
    rerunQueued: "Queued for review.",
    /** Ask for a review of the Session's current report-shaped artifacts
     *  without waiting for a new version to make the old verdict stale. */
    runNow: "Review now",
    stopRun: "Stop review",
    runStarted: "Review started.",
    runStopped: "Review stopped.",
    noCheckpoint: "There is no checkpoint to review again.",
    reused: "Reused the verdict for the same version",
    completeness: {
      complete: "Delivery complete",
      incomplete: "Delivery incomplete",
      unconfirmed: "No deliverable list declared",
      sourceBrief: "Checked against the deliverables this task declared.",
      sourceSession: "This task declared nothing; checked against the session's own declarations.",
      sourceNone: "No deliverable declaration was available, so delivery could not be confirmed.",
      missing: "Missing",
      empty: "Empty",
    },
    assessments: {
      SUPPORTED: "Supported",
      PARTIALLY_SUPPORTED: "Partly supported",
      CONTRADICTED: "Contradicted",
      INCONCLUSIVE: "Inconclusive",
    } as Record<string, string>,
    progress: (completed: number, total: number) => `${completed}/${total}`,
    queued: (count: number) => `${count} queued`,
    /** A bounded passage in a locked source; "locator" and evidence levels
     *  are internal vocabulary, so the card says what was found instead. */
    locators: (count: number) => `${count} source excerpt${count === 1 ? "" : "s"}`,
    sourceInconclusiveWith: (count: number) => count === 1
      ? "Found 1 source excerpt, but it is not enough to decide whether this claim holds."
      : `Found ${count} source excerpts, but not enough to decide whether this claim holds.`,
    sourceInconclusiveNone: "No source excerpt was found to judge this claim.",
    failedDetail: "The review reported an error.",
    empty: "This checkpoint produced no review record.",
    noReviews: "No reviews yet.",
    tab: "Review",
    levelName: (level: string): string => (level === "quick" ? "Quick" : "Deep"),
    levelPill: (level: string): string => (level === "quick" ? "Quick" : "Deep"),
    /** The pill only names the level; the tip carries what the name claims.
     *  The two levels differ in whether the cited source text is read. */
    levelTip: (level: string): string => (level !== "quick"
      ? "Deep review: on top of the Quick checks, reads the cited source text and evidence to verify each claim against its source."
      : "Quick review: deterministic structure, citation-format and delivery checks on this machine; no source text is read."),
  },

  /** The bottom-right banner while the JiuwenSwarm cluster is still starting
   *  (the shell bridge pushes progress; this is the idle wording). */
  jiuwen: {
    starting: "Agent cluster starting",
    preparing: "Initializing…",
  },

  upload: {
    dropTitle: "Drop to upload",
    dropBody: (limit?: string) => limit === undefined
      ? "The files go into the workspace, where the agent can read them."
      : `The files go into the workspace, where the agent can read them. A single file may be up to ${limit}.`,
    archived: "This session is archived and cannot be written to.",
    readOnly: "This session is read-only and cannot be written to.",
    /** The shell has not opened its Session yet: nothing is read-only, the
     *  gesture just arrived too early. */
    starting: "The workspace is still starting. Try again in a moment.",
    unlimited: "unlimited",
    busy: "Uploading…",
    /** A second batch is refused while the first is on the wire; "Uploading…"
     *  alone would have read as a status, not as an answer to the gesture. */
    busyRefusal: "An attachment is still uploading. Add more when the current upload finishes.",
    tooLarge: (name: string, limit: string) => `${name} exceeds ${limit} and was not uploaded.`,
    tooMany: (max: number) => `A message holds at most ${max} attachments.`,
    failed: (name: string, reason: string) => `${name}: ${reason}`,
  },

  /** The cards the composer holds: one per file, from the moment it is chosen
   *  until the message that carries it is sent. */
  attachment: {
    uploading: "Uploading…",
    failed: "Upload failed",
    retry: "Retry",
    remove: (name: string) => `Remove ${name}`,
    delete: "Delete",
    clear: "Clear attachments",
    /** The line under the name once the upload landed. */
    detail: (type: string, size: string) => (type === "" ? size : `${type} ${size}`),
    tray: "Attached files",
  },

  conversation: {
    configurationRefreshFailed: "Configuration requests could not refresh. The displayed state may be out of date; retry before confirming.",
    retryConfiguration: "Retry",
    copyAnswer: "Copy answer",
    copyPrompt: "Copy prompt",
    usage: {
      label: "Usage", heading: "Usage this turn", models: "Models", input: "Input", output: "Output",
      cacheRead: "Cache read", cacheWrite: "Cache write", reasoning: "Reasoning",
      unreported: "Not reported", incomplete: "Includes reported usage only; actual usage may be higher.",
      loading: "Loading usage…", failed: "Could not load usage.", retry: "Retry",
    },
    copied: "Copied",
    notices: {
      timeout_notice: "Timeout",
      configuration_notice: "Configuration update",
      wake_notice: "Interruption recovery",
      /* Not typed by the reader: the client carried a stalled automatic design
         forward. The turn still reaches the model; the transcript has to say
         whose words these are. */
      auto_continue_notice: "Client auto-continue",
    },
    cancelledReason: "The run was cancelled",
    /** A stopped run shows what is in the workspace and lets the reader
     *  publish one file. The heading is deliberately neutral: the listing is
     *  the workspace, not a verified "this run wrote it" set, and a file may
     *  already be an artifact from an earlier run or an upload. */
    cancelledFiles: (count: number, atLeast = false) => atLeast
      ? `This run was cancelled. The workspace has at least ${count} files.`
      : `This run was cancelled. The workspace has ${count} ${count === 1 ? "file" : "files"}.`,
    failedFiles: (count: number, atLeast = false) => atLeast
      ? `This run failed. The workspace has at least ${count} files.`
      : `This run failed. The workspace has ${count} ${count === 1 ? "file" : "files"}.`,
    publishArtifact: "Publish as artifact",
    publishArtifactNamed: (path: string) => `Publish ${path} as an artifact`,
    publishingArtifact: "Publishing…",
    publishArtifactRetry: "Retry publishing",
    artifactPublished: "Published as artifact",
    /** An import is registered when it arrives, so it has no publish action. */
    importedFile: "Imported",
    publishArtifactFailed: "Publishing failed. Try again.",
    /** Explains an automatic wake that follows an interrupted run, so the
     *  second run in the transcript is not a silent duplicate. */
    interruptedResume: (attempt: number) => `The previous run did not reach a completed state; this automatic wake is attempt ${attempt}. It only reports the interruption and background notifications and does not redo the interrupted task. See the run record for why it stopped.`,
    interruptedRun: (runId: string) => `Interrupted run: ${runId} (still marked as interrupted)`,
    thinking: "Reasoning",
    thinkingSteps: (count: number) => `${count} ${count === 1 ? "step" : "steps"}`,
    thinkingNow: "Planning the next step",
    workingTool: (name: string) => `Running ${name}`,
    workingSubagent: (task: string) => `Subagent working: ${task}`,
    elapsed: (ms: number) => `Worked for ${runSpan(ms)}`,
    /** The line of a run that completed its answer (#2391). */
    completedIn: (ms: number) => `Completed in ${runSpan(ms)}`,
    elapsedNow: (ms: number) => `Elapsed ${runSpan(ms)}`,
    /** The newest plan step the model marked in progress (`plan.updated`).
     *  The step text is the model's own wording; only the frame is ours. */
    workingPlan: (step: string) => `Working on plan step: ${step}`,
    /** The server's newest model turn (`agent.phase`), the stage a model-only
     *  stretch can name when no tool, child, or plan step is running (#1630). */
    turnStage: (turn: number) => `Turn ${turn}`,
    /** #1630: the live turn has gone quiet, but the server's own idle bound has
     *  not been reached. Both numbers are real; there is no ETA here. */
    progressWaiting: (idleMs: number, remainingMs: number, budgetMs: number) =>
      `No progress for ${runSpan(idleMs)} · server idle limit ${runSpan(budgetMs)} (${runSpan(remainingMs)} left)`,
    /** The same fact when the record carries no usable bound (`0` or absent):
     *  say only what was observed, never invent a budget. */
    progressWaitingNoBudget: (idleMs: number) => `No progress for ${runSpan(idleMs)}`,
    /** #1630: past the server's own bound. It may have stopped the run, but
     *  the client must not claim that before the timeout notice arrives. */
    progressOverdue: (idleMs: number, budgetMs: number) =>
      `No progress for ${runSpan(idleMs)}, beyond the server's ${runSpan(budgetMs)} idle limit; the server may have stopped this turn (no timeout notice received yet).`,
    /** Screen-reader announcement for the slow state. Deliberately free of
     *  the ticking seconds: the visible line updates every second, but the
     *  live region must announce only the transition into this state. */
    progressSlowAnnouncement: "The turn has not reported progress for a while; the server may still be working.",
    /** The same for the transition past the server's bound. */
    progressOverdueAnnouncement: "The turn has exceeded the server's idle limit; the server may have stopped it (no timeout notice received yet).",
    expand: "▸ Expand",
    collapse: "▼ Collapse",
    running: "Generating",
    queued: "Queued",
    blocked: "Waiting for approval",
    /** A blocked run whose record names the pending request: the reader can
     *  tell a permission wait from a configuration wait. Older runs fall back
     *  to the generic `blocked` word above. */
    blockedPermission: "Waiting for permission: approve or deny the request below",
    blockedConfiguration: "Waiting for configuration: apply or dismiss the change below",
    endedOnExpired: (action: string, resource: string) =>
      `This run ended on an unanswered authorization request and did not execute: ${action} · ${resource}`,
    endedOnCancelled: (action: string, resource: string) =>
      `This run was stopped while waiting for an authorization and did not execute: ${action} · ${resource}`,
    completed: "Completed",
    failed: "Failed",
    cancelled: "Cancelled",
    interrupted: "Interrupted",
    /** The gray seat's aria label (queued rows + the composer in one card):
     *  the list of runs waiting behind the live one. */
    queuedPanelTitle: "Queued",
    /** The grip's hover hint: dragging the row reorders the queue. */
    queuedReorderHint: "Drag to reorder",
    /** The pencil key: bring the queued prompt back to the composer. */
    queuedEdit: "Back to the composer",
    /** The upward-arrow key: put this queued prompt into the conversation
     *  now. The system picks the moment; the reader never has to judge it. */
    queuedSendNow: "Send now",
    queuedCancel: "Remove from queue",
    /** The queued run left the queue before it started. */
    queuedCancelToastCancelled: "Removed from the queue.",
    /** The scheduler took the run before the click landed; stopping the active
     *  run is the only cancel left. */
    queuedCancelToastStarted: "The queued run has already started. Use Stop to cancel it.",
    /** The run reached a terminal state on its own before the click. */
    queuedCancelToastFinished: "The queued run already finished.",
    /** The pencil's recall was refused: the composer holds a sentence the
     *  reader wrote, and a recall must not replace it. */
    queuedEditDraftKept: "The composer already holds your text, so the row stayed; send or clear the field to recall it.",
    /** The recall's cancel was already in flight when the reader typed: the
     *  sentence went back to the end of the queue, and the field was kept. */
    queuedEditLostToDraft: "You typed while the recall was in flight: the message went back to the end of the queue (the order may shift), and your text was kept.",
    /** The live run ended inside the recall's window: there is nothing to
     *  queue behind, so the sentence is appended to the draft and waits for
     *  the reader to send it (F36). */
    queuedEditNoLiveRun: "The turn has ended: the recalled message was appended to the composer, ready for you to send.",
    truncatedThinking: "This reasoning is long; only part of it is shown.",
    truncatedBody: "This content is long; only part of it is shown.",
    /** #1583: a tool-using turn stopped on a promise and was continued once. */
    autoContinued: "The turn stopped before continuing, so it was continued once automatically.",
    /** #1583: the one automatic continuation also stopped on a preamble. */
    autoContinuedStalled: "The automatic continuation also produced no result.",
    droppedEvents: (count: number) =>
      `${count} earlier ${count === 1 ? "event" : "events"} could not be replayed; the recoverable part is below.`,
    unknownEventsSummary: (count: number, kinds?: number) => kinds !== undefined && kinds > 1
      ? `This version skipped ${count} unsupported ${count === 1 ? "event" : "events"} (${kinds} types).`
      : `This version skipped ${count} unsupported ${count === 1 ? "event" : "events"}.`,
    unknownEventsGuidance: "This usually means the server is newer. Update the desktop app and try again; if the issue persists after updating, please send feedback.",
    unknownEventsUnnamed: "(unnamed event)",
    unknownEventsCheckUpdate: "Check for updates",
    unknownEventsFeedback: "Send feedback",
    unknownEventsDetails: "View event details",
    unknownEventsFirstSeen: (sequence: number) => `first #${sequence}`,
    unknownEventsLastSeen: (sequence: number) => `last #${sequence}`,
    unknownEventsOtherEvents: (count: number) => `plus ${count} ${count === 1 ? "event" : "events"} of other types`,
    unknownEventsFeedbackTitle: "This version skipped unsupported events",
    unknownEventsFeedbackBody: "The UI reported that this version skipped unsupported events. If the issue persists after updating, please add details here.",
    mcpReadiness: "MCP connector status",
    /** Full access auto-approved a sandbox egress request without showing a
     *  card; the transcript still has to say what was opened. */
    sandboxNetworkAuthorized: ({ hosts, purpose, runner }: { hosts: string; purpose: string; runner: string }) =>
      `Full access auto-approved sandbox network access for this execution on ${runner}: ${hosts}. Purpose: ${purpose}. Scope: this execution only.`,
    autoApprovedCount: (count: number) =>
      `Auto approve allowed ${count} action${count === 1 ? "" : "s"} without a card`,
    autoApprovedDetail: ({ action, command, reason }: { action: string; command?: string; reason: string }) =>
      `${action}${command ? ` · ${command}` : ""}: ${reason}`,
    /** Updates the live run sent that could not be read. The run carried on
     *  without them, so the turn may be missing a part. Deliberately plain
     *  language: no protocol or format names reach the user. */
    malformedFrames: (count: number) =>
      `Skipped ${count} ${count === 1 ? "update" : "updates"} that could not be read.`,
    streamEnded: "The connection ended and the run's state is unknown. Reload to fetch it again.",
    emptyTurn: "This turn produced no text.",
    toolCall: "Tool call",
    toolRunning: "Tool is running…",
    loadingResult: "Loading the full result…",
    noOutput: "The tool finished with no output.",
    toolInput: "Input",
    toolOutput: "Output",
    toolError: "Error",
    openInPanel: "Open in panel",
    searchAction: (query: string) => query ? `Search the web: ${query}` : "Search the web",
    listFilesAction: (path: string) => path && path !== "." ? `List files: ${path}` : "List workspace files",
    toolCompleted: (name: string) => `Called ${name}`,
    toolFailed: (name: string) => `Call failed: ${name}`,
    inputTruncated: "The input was truncated by the retention policy.",
    outputTruncated: "The output was truncated by the retention policy.",
    authorized: "Approved",
    resultUnavailable: "The result is temporarily unavailable.",
    uploads: {
      more: (count: number) => `${count} more ${count === 1 ? "file" : "files"}`,
      rest: "The other uploaded files",
    },
  },

  /** What one assistant turn produced, under the answer that produced it (#1252). */
  turnArtifacts: {
    title: "Produced this turn",
    updated: "Updated",
    more: (count: number) => `${count} more`,
    openPanel: "Open artifact panel",
    version: (value: number) => `v${value}`,
    kinds: {
      dataset: "Dataset", figure: "Figure", html: "Page", json: "JSON", latex: "LaTeX",
      markdown: "Document", notebook: "Notebook", other: "File", report: "Report", structure: "Structure",
    },
  },
  /** The files a turn wrote that its artifact cards do not show, listed under
   *  the answer once the run has ended (#1797). */
  turnFiles: {
    label: "Files written this turn",
    editedName: (name: string) => `Edited ${name}`,
    editedCount: (count: number) => `Edited ${count} files`,
    created: "Created",
    modified: "Modified",
    summary: (created: number, modified: number) =>
      [created > 0 ? `${created} created` : "", modified > 0 ? `${modified} modified` : ""].filter(Boolean).join(" · "),
    kinds: {
      dataset: "Data", figure: "Image", html: "Page", json: "JSON",
      markdown: "Document", other: "File", script: "Script",
    },
    expand: (count: number) => `Show ${count} more`,
    collapse: "Show less",
    open: "Show the run's change",
    diffTab: "Change",
    diffBinary: "A binary file changed; its change cannot be shown as lines.",
    diffCoarse: "The change is too large to line up line by line; only the added and removed counts are shown.",
    diffEmpty: "No line changed.",
    diffOversized: "The file is too large to compare here.",
    diffUnavailable: "The content from before the run could not be read, so there is nothing to compare.",
  },
  /** The prose's own reading of the workspace: a relative image, a link to a
   *  file, and a fenced block long enough to fold (#1797). */
  markdown: {
    imageLoading: (label: string) => `Loading image: ${label}`,
    imageMissing: (label: string) => `Image not found: ${label}`,
    imageFailed: (label: string) => `This image cannot be shown: ${label}`,
    imageUnreadable: (label: string) => `Could not read this image: ${label}`,
    imageOpen: "Open the image in the panel",
    fileOpen: (path: string) => `Open ${path} in the panel`,
    /** A fenced block with no info string. */
    codeBlock: "Code",
    codeCopied: "Copied",
    codeCopy: "Copy code",
    codeUnwrap: "Keep source columns",
    codeWrap: "Wrap lines",
  },
  subagent: {
    lineLabel: "Subagent",
    status: {
      running: "Running",
      completed: "Completed",
      failed: "Failed",
      cancelled: "Cancelled",
      timed_out: "Timed out",
    },
    detail: "Execution",
    output: "Output",
    /** The captured intermediate output of one step, when it still says
     *  something the finished result does not (#1431). */
    progress: "Progress",
    /** The complete result record — execution and runner identifiers,
     *  timestamps, `[omitted]` payload placeholders — folded away by default. */
    audit: "Audit trail",
    auditResult: "Result metadata",
    auditDetails: "Tool details",
    /** Actionable fields lifted out of the audit record into the output. */
    fieldInstruction: "Next step",
    fieldNetworkDeniedHosts: "Blocked hosts",
    fieldCreatedFiles: "Created files",
    fieldRecovery: "Recovery",
    /** The completion line's exit code, in the reader's language. */
    exitCode: (code: number) => `exit ${code}`,
    /** The wire states of a shell execution, named for a reader. */
    executionState: {
      queued: "Queued",
      running: "Running",
      completed: "Completed",
      failed: "Failed",
      cancelled: "Cancelled",
      unknown: "Unknown",
    },
    /** A run whose result record is not fully committed yet. */
    finalization: {
      pending: "finalization pending",
      failed: "finalization failed",
    },
    task: "Task",
    inputFiles: "Input files",
    emptySteps: "This subagent has not recorded any execution to show yet.",
    loading: "Loading the execution record…",
    stale: "The execution record is not refreshing, so what is shown may be behind.",
    thinking: "Reasoning",
    tool: "Tool",
    turns: (count: number) => `${count} ${count === 1 ? "turn" : "turns"}`,
    tokens: (count: number) => `${count} tokens`,
    failedTitle: "Execution failed",
    timedOutTitle: "Execution timed out",
    cancelledTitle: "Execution cancelled",
  },

  landing: {
    tagline: "SCIENCE, EXPLORED",
    placeholder: "What can I help you with…",
    clearCategory: "Clear category",
    projectDirectory: "Choose project",
    chooseProject: "Choose a project",
    noProject: "Don't work in a project",
    noProjectNote: "The session will appear under Sessions",
    categories: {
      research: "Literature",
      experiment: "Experiments",
      analysis: "Data analysis",
    },
    topics: {
      research: [
        { label: "State of the field", prompt: "Search and summarize the research on methods for detecting microplastics in water over the last three years: the main approaches, representative work, and what is still open." },
        { label: "Key techniques", prompt: "Survey the key techniques for extracting natural products, such as ultrasound-assisted extraction and supercritical CO₂, and compare when each applies, their strengths and limits, with representative papers." },
        { label: "Recent papers", prompt: "Find the important papers published recently on plant-derived natural antioxidants such as tea polyphenols and anthocyanins, group them by theme, and state each one's contribution." },
        { label: "Competing approaches", prompt: "Analyze how the leading teams or products in probiotic formulations approach the problem, and compare their trade-offs." },
      ],
      experiment: [
        { label: "Controlled design", prompt: "Design a controlled experiment on cell proliferation inhibition for me: the treatment and control groups, variable control, number of replicates, and the metrics." },
        { label: "Antioxidant assay", prompt: "Design an experiment to measure how well tea polyphenols scavenge free radicals: the reagents and equipment needed, how to group the samples, the steps, and the metrics." },
      ],
      analysis: [
        { label: "Proteomics", prompt: "Walk me through a proteomics analysis pipeline, from raw mass-spec files to a list of differentially abundant proteins: the input at each step, the usual tools, and the quality-control points to watch." },
        { label: "Single-cell sequencing", prompt: "Plan a single-cell sequencing analysis: quality control, clustering, cell annotation, and differential expression." },
      ],
    },
  },

  guide: {
    label: "Interface guide",
    step: (index: number, total: number) => `Step ${index} of ${total}`,
    skip: "Skip",
    back: "Back",
    next: "Next",
    done: "Start using it",
    steps: {
      composer: {
        title: "The composer",
        body: "Write what you need in the box in the middle and press Enter to send. The + on the left attaches files, the picker on the right chooses the model and the permission mode, and typing / references a Skill or a command directly. The first message turns this page into a conversation.",
      },
      settings: {
        title: "Settings",
        body: "“Skills”, “MCP” and “Specialists” are their own entries in the narrow left rail; “Settings” opens the rest of the configuration panel (models, networking, …), and every change applies at once — there is nothing to save.",
      },
      panel: {
        title: "The right panel",
        body: "The workspace panel on the right lists the artifacts and files this session produces; open one to preview it. Drag the divider on its left to widen it, or use the button in its header to collapse it.",
      },
    },
  },

  /** Scientific memory: the citations in a final report, and the card behind
   *  one that says what it is and where it came from. There is deliberately
   *  no graph here. */
  memory: {
    title: "Scientific memory",
    loading: "Reading scientific memory…",
    closeDialog: "Close",
    openChip: "See this citation's details and provenance",
    openSettings: "Open scientific memory settings",
    notFoundTitle: "This memory was not found",
    notFoundBody: "No record in memory matches this citation.",
    unlocatedTitle: "This memory cannot be located yet",
    unlocatedBody: "The memory service could not confirm which record this citation names, so the card neither shows it nor reports it missing.",
    deleteAction: "Delete this memory",
    deleteConfirmTitle: "Delete this memory?",
    deleteConfirmBody: (name: string) => `Delete “${name}”? Reports that cite it will still open, but the citation will show “not found”. This cannot be undone.`,
    deleteConfirmAccept: "Delete",
    deleting: "Deleting…",
    deleteFailed: "Could not delete this memory.",
    disabledTitle: "Scientific memory is off",
    disabledBody: "Turn it on in Settings → Scientific memory and a report's citations expand into their evidence and artifacts.",
    unreachableTitle: "Scientific memory is unavailable",
    unreachableBody: "The memory service did not answer. Try again in a moment.",
    authTitle: "Scientific memory rejected the access token",
    authBody: "The memory service answered but rejected the internal token this API uses. Make sure the API and the memory service share the same internal token, then check again.",
    errorTitle: "Could not read memory",
    retry: "Retry",
    previewTab: "Preview",
    provenanceTab: "Provenance",
    contentLabel: "Evidence content",
    sourceExcerpt: "Source excerpt",
    chipLabels: {
      evidence: "Evidence",
      artifact: "Artifact",
      sourcefile: "File",
      dbrecord: "Record",
      session: "Session",
      skill: "Skill",
      local_path: "Local path",
    },
    status: {
      healthy: "Running",
      unauthorized: "Credentials rejected",
      degraded: "Cannot connect",
      checking: "Checking",
      unknown: "Status unknown",
      recheck: "Check again",
    },
    field: {
      evidenceType: "Evidence type",
      locator: "Locator",
      confidence: "Confidence",
      source: "Source",
      recordedAt: "Recorded",
      name: "Name",
      version: "Version",
      mediaType: "Media type",
      path: "Path",
      session: "Session",
      hash: "Content hash",
    },
    version: (version: number) => `v${version}`,
    nodeLabels: {
      Artifact: "Artifact",
      Claim: "Claim",
      Code: "Code",
      DbRecord: "Database record",
      Evidence: "Evidence",
      Paper: "Paper",
      ResearchGoal: "Research goal",
      SearchCell: "Search cell",
      SearchNode: "Candidate",
      SearchRun: "Evolution run",
      SourceFile: "Uploaded file",
      Task: "Task",
      ToolCall: "Step",
      WebPage: "Web page",
    },
    provenance: {
      loading: "Reading provenance…",
      error: "Provenance could not be read.",
      retry: "Retry",
      noAbstract: "No abstract recorded.",
      sourcesEmpty: "No source paper, file, or web page was recorded.",
    },
    /** The evidence's source file follows the old UI's inline preview: PDFs in
     *  a frame, images inline, everything else behind a download link. */
    evidenceSource: {
      loadingFile: "Reading the file preview…",
      fileMissing: (name: string) => `${name} could not be found.`,
      fileFailed: "The file preview could not be read.",
      downloadFile: (name: string) => `Download ${name}`,
      unknownType: "Unknown type",
    },
    openArtifactFailed: "The artifact could not be opened.",
    artifactMissing: "The artifact panel has no record of this artifact.",
    /** The artifact dialog follows the previous client: version and download in
     *  the header, 预览 / 溯源 as the two tabs. */
    artifactDialog: {
      previewTab: "Preview",
      versionLabel: "version",
      versionOf: (version: number, total: number) => `v${version} of ${total}`,
      updatedInSession: (session: string) => `Updated in Session ${session}`,
      versionSource: (session: string) => `Source: ${session}`,
      deletedSession: "Deleted Session",
      download: "Download current version",
      downloadFailed: "Could not download artifact",
      // The dialog is on screen from the press; this is what its body says
      // until the version's bytes arrive.
      loading: "Opening artifact…",
      versionAria: "Artifact version",
    },
    /** An Artifact's provenance is the previous client's provenance tab: parents,
     *  code, execution log, and the managed environment of the run. */
    artifactProvenance: {
      dependencies: "upstream file",
      code: "Code",
      downloadScript: "Download script",
      execution: "Execution log",
      exitCode: (code: number | null) => `exit ${code ?? "unavailable"}`,
      workingDirectory: "Working directory",
      unavailable: "unavailable",
      stdoutEmpty: "stdout: empty",
      environment: "Managed package environment",
      noPackages: "No packages recorded",
      sourceSessionDeleted: "The source Session was deleted. Artifact content and version history are retained; Session execution details are unavailable.",
      processEnvironment: (count: number) => `Process environment (${count} variable${count === 1 ? "" : "s"})`,
      processEnvironmentEmpty: "No environment variables recorded.",
      processEnvironmentUnavailable: "Process environment unavailable (not recorded for this run).",
    },
  },

  permission: {
    required: "Permission required",
    authorizationTitle: "Operation authorization",
    allowOnce: "Allow once",
    allowMatching: "Allow this kind",
    deny: "Deny",
    details: "Details",
    action: "Action",
    resource: "Resource",
    requested: "Requested",
    decision: "Decision",
    decided: "Decided",
    execution: "Execution",
    toolCall: "Tool call",
    expiredEyebrow: "Permission expired",
    expiredNote:
      "The wait ran out, this request no longer grants anything, and the action did not run. The card stays as a record of what was asked.",
    waitUnlimited: "This run waits for your answer with no time limit.",
    waitLimited: (seconds: number) => `This run waits at most ${seconds} s; after that the action does not run.`,
    /** On the card's own question, when it is not the first ask of the turn: the
     *  same capability asked twice reads as one request, not two strangers. */
    requestCount: (count: number) => `Request ${count}: `,
    /** The refusals this turn already made, folded into one line. A decided card
     *  used to vanish, so the next ask looked like the first one (#1599). */
    refusedThisTurn: (count: number) => `Refused this turn (${count} request${count === 1 ? "" : "s"})`,
    actions: {
      artifact_download: "Download an artifact",
      code: "Run local code",
      connector: "Use a connector",
      direct_code: "Execute directly on the host (no sandbox)",
      directory: "Access a directory",
      host: "Connect to a host",
      remote_job: "Run a remote job",
      sandbox_network: "Sandbox network access",
    },
    description: PERMISSION_DESCRIPTIONS,
  },

  wizard: {
    title: "Choose a model provider",
    sub: "Choose the platform that serves your AI models; you'll add the model and credentials next.",
    art: {
      title: "AI Workbench",
      sub: "Finding better solutions",
    },
    workspace: {
      title: "Set up your research workspace",
      sub: "Artifacts, intermediate results and logs all land in this directory, in one place.",
      label: "Workspace directory",
      placeholder: "Choose or enter a directory path",
      browse: "Browse for a directory",
      useDefault: "Use the default location",
      note: "This only records the location you pick: the shell fixes the live data directory at launch, so changing this does not move existing data.",
      check: {
        writable: "✓ Directory is writable",
        notWritable: "✗ Directory is not writable (check permissions or antivirus)",
        freeUnknown: "⚠ Cannot read the disk's free space",
        free: (size: string) => `✓ ${size} free (5 GB recommended)`,
        freeLow: (size: string) => `✗ Only ${size} free; 5 GB is required`,
      },
      skip: "Skip and use the default",
      next: "Next",
    },
    boot: {
      title: "Preparing the environment",
      sub: "The first launch prepares the runtime (Python and its dependencies). This can take several minutes to a quarter of an hour, depending on disk speed and antivirus software.",
      starting: "Starting the local service…",
      waited: (seconds: number) => `Starting the local service… (${seconds}s elapsed)`,
      hint: "You can minimise the window while it starts; the first-time preparation is not interrupted.",
      checkingTitle: "Checking key components",
      checkingSub: "Once everything passes, you can configure a model.",
      readyTitle: "The environment is ready",
      readySub: "The key components passed; continue to configure a model to start using the app.",
      failedTitle: "Preparing the environment ran into a problem",
      failedSub: "Check the logs and try again; antivirus software may be blocking the preparation.",
      timeoutTitle: "Some components are not ready",
      timeoutSub: "The execution engine may be slow on its first preparation; wait a moment and check again.",
      fallbackError:
        "Unknown reason. Check the logs and try again; antivirus software may be blocking the preparation.",
      /* [U5c] The Seatbelt keys of this block (items.seatbelt,
         seatbeltFailedTitle/RetryHint/NotApplicable/OptInTitle) are retired
         with the wizard's Seatbelt row and banner: sandbox health lives in
         设置 › 连接 › 沙箱网络's status row alone (owner decision 2026-11-23). */
      items: {
        api: "Local API service",
        runner: "Execution engine (Python runtime)",
        model: "Default task model (optional; can be configured later in settings)",
      },
      notChecked: "Not checked",
      runnerNeedsToken: "Not checked (token required)",
      retry: "Check again",
      retryBoot: "Try again",
      logs: "Open the logs folder",
      next: "Next: choose a model",
    },
    back: "Back",
    optional: "Optional",
    provider: {
      baseUrl: "Base URL",
      apiKey: "API key",
      apiKeyPlaceholder: "Enter an API key",
      reveal: "Show",
      conceal: "Hide",
      model: "Model name",
      modelPlaceholder: "e.g. deepseek-chat",
      fetch: "Refresh list",
      fetching: "Refreshing…",
      fetchHint: "Read the provider's model list. You can also type a model name yourself.",
      choose: "Choose a model",
      noMatch: (query: string) =>
        `No model matches "${query}". You can still type the name yourself.`,
      empty: "The provider returned no models. Check the base URL and the key.",
      preset: "Provider type",
      tokenOptional: "Local service; optional",
    },
    custom: {
      option: "Custom (enter the address yourself)",
      name: "Custom gateway",
      protocol: "API protocol",
      protocols: {
        "anthropic-messages": "Anthropic Messages",
        "openai-chat-completions": "OpenAI Chat Completions",
        "openai-responses": "OpenAI Responses",
      },
    },
    testAndContinue: "Test and continue",
    retest: "Test again",
    finish: "Start using",
    testing: "Testing…",
    testOk: (latency: number) => `✓ Connected (${latency} ms)`,
    // A pass proves only that the provider answered one minimal request. One
    // visible line says what it does not cover; the full sentence stays in the
    // row's title. #1535 supersedes #824's "Basic check passed" verdict.
    basicCheckNotice: "Connectivity only; no session run, thinking or tool use.",
    missingKey: "Enter an API key first.",
    missingModel: "Choose or enter a model name first.",
    testCategories: {
      authorization: "The key was rejected. Check that it matches the chosen provider.",
      invalid_response:
        "The address responded, but not in a model API's format — the base URL is probably wrong.",
      missing_token: "This provider requires an API key.",
      network: "Cannot reach this address. Check the network or that the custom address is reachable.",
      not_found:
        "The endpoint returned 404. Check whether the base URL is missing or has an extra path segment.",
      ok: "Connected.",
      provider_error: "The provider returned an error. Try again later.",
      rate_limited: "Rate limited; the key itself works.",
      // A timeout says only that no response arrived in time: it does not mean
      // the address or key is wrong (#1750).
      timeout: "No response arrived within the test limit. This does not mean the address or key is wrong — the gateway or model may simply be slow to answer; raise the test timeout and retry.",
    },
    saveFailed: (message: string) => `Save failed: ${message}`,
  },

  settings: {
    close: "Close settings",
    /** See the zh dictionary: the mark's accessible name names the action. */
    hintAffordance: (title: string) => `Show the explanation for “${title}”`,
    general: {
      language: {
        heading: "Language",
        field: "Interface language",
        english: "English",
        // A language names itself: the Chinese option has to be readable to
        // someone who cannot yet read the page it sits on.
        chinese: "简体中文",
      },
      guide: {
        heading: "Interface guide",
        field: "Interface tour",
        action: "Replay",
      },
    },
    /** 设置 › 关于. The version comes from the installation's own version.json
     *  (through the shell) or, without a shell, from `/health`. A missing
     *  version says Unknown — never 0.0.0 or an empty row.
     *
     *  The version line carries the manual update check: it is the page that
     *  says which version is running, so "is there a newer one" belongs beside
     *  it. Below it, a shell that supports the release.yaml updater also offers
     *  the update channel (release / daily, default release). */
    about: {
      /** The line of the page: the running version, and the button that asks
       *  whether a newer one exists. */
      currentVersion: "Current version",
      update: {
        action: "Check for updates",
        checking: "Checking…",
        // Step-by-step narration while a check runs (W45), mirroring the
        // requests the shell really sends; before the first step is reported
        // the connecting sentence is the honest default.
        stepWaiting: "Connecting to the update server…",
        stepResolveRelease: "Fetching the list of published releases…",
        stepFetchManifest: "Reading the update manifest release.yaml…",
        stepFetchArtifact: "Fetching the installer details…",
        // Without the desktop app (settings opened in a browser) the line is
        // only this one sentence.
        unavailable: "The desktop app is not connected, so there is nothing to check with",
        // One sentence per outcome: what happened, and what to do about it.
        // The up-to-date line does not repeat the version: it is shown on the
        // same line, to the left of the button.
        upToDate: (_current: string) => "You are on the latest version",
        available: (version: string) => `Version ${withV(version)} is available — see the card in the bottom-left corner`,
        // The inline bridge (the Linux client) has no bottom-left card to point at.
        availableInline: (version: string) => `Version ${withV(version)} is available`,
        busy: "A download or a pending install is already in progress",
        // Five kinds of failure, because what to do next differs: a network
        // problem is worth another try; a release with no files is not. Being
        // offline and having no working proxy look the same to the app, so
        // the network line names both.
        networkFailed: "Could not reach the update server: the network is down, or the proxy is not working. Check the connection and try again",
        timeout: "The update server did not answer in time. Try again later",
        feedMissing: "The release page has no update file: this is not a problem with this computer's network. Ask the publisher to upload the installer again",
        unknown: "The update server returned something the app could not read. Try again later; if it keeps happening, contact the publisher",
        inactive: "This is a development build, so there is no update source to check",
        // The inline bridge's apply() installs from this row; Electron has no
        // apply, so these strings appear only on the Linux client.
        install: "Install update",
        installing: "Installing…",
        installed: "The update was downloaded and installed. Restart ScienceDiscovery to apply it",
        restartRequired: "Restart required",
        installFailed: "Could not install the update. Try again.",
      },
      /** Update channel: Release is stable-first; Daily gets features early.
       *  Release is the default; the shell refuses a switch while a download
       *  or an install owns the updater. */
      channel: {
        title: "Update channel",
        options: {
          release: { label: "Release", description: "For everyday use, with stability first" },
          daily: { label: "Daily", description: "Try new features early, but they may be unstable" },
        },
        /** Joins an option's name and its description on the page. */
        optionLine: (label: string, description: string) => `${label}: ${description}`,
        switching: "Switching…",
        busy: "A download or installation is in progress, so the channel cannot be switched right now",
        failed: "Could not switch the channel. Try again.",
      },
      unknown: "Unknown",
      loading: "Reading build information…",
    },
    loading: "Loading…",
    retry: "Retry",
    edit: "Edit",
    /** The pair above 技能 / MCP 服务器 / 专家's lists, which writes every row
     *  of the list at once. */
    enableAll: "Enable all",
    disableAll: "Disable all",
    saveFailed: "Save failed. Try again.",
    cancel: "Cancel",
    model: {
      add: "Add model",
      discardTitle: "Discard the unsaved changes?",
      discardBody: "What is filled in here has not been saved.",
      discardAccept: "Discard",
      discardKeep: "Keep editing",
      addHint: "Pick a provider, enter its address and key, then choose a model from the list it reports.",
      save: "Save",
      default: "Primary",
      empty: "No models yet. Without a model you cannot send messages.",
      setDefault: "Set as primary",
      defaultFailed: "Could not make this the default model. Try again.",
      test: "Test connection",
      testFailed: (message: string) => `✕ ${message}`,
      testOk: (latency: number) => `✓ Connected (${latency} ms)`,
      testOkNotice: "Connectivity only: it does not verify the full session run path, thinking, or tool use.",
      testOkShort: "Connectivity only; no session run, thinking or tool use.",
      timeout: "Test timeout (seconds)",
      timeoutHint: "How long one test may wait: a whole number of seconds from 1 to 60. It applies to this model only; without a value of its own, a model uses the default.",
      timeoutInvalid: "The test timeout must be a whole number of seconds from 1 to 60.",
      timeoutSaveFailed: "Could not save the test timeout. Try again.",
      lastTest: "Last test",
      lastTestPassed: "passed",
      lastTestFailed: "failed",
      lastTestLimit: (seconds: number) => `limit ${seconds} s`,
      lastTestProviderStatus: (status: number) => `provider status ${status}`,
      lastTestDestinationChanged: "The address or protocol changed after this test. Run it again.",
      copyDiagnostics: "Copy diagnostics",
      copied: "Copied",
      copyFailed: "Copy failed. Try again.",
      dismissResult: "Dismiss result",
      dismissFailed: "Could not clear the last result. Try again.",
      requiresSignIn: "Sign-in required",
      delete: "Delete",
      deleteConfirm: (name: string) => `Delete the model "${name}"?`,
      deleteBody: "Sessions explicitly using this model will need a new selection. Historical runs are preserved.",
      replacement: "New primary model",
      leaveUnset: "Leave unset",
      deleteFailed: "Could not delete this model. Try again.",
      expand: "Expand model settings",
      name: "Model name",
      nameHint: "Shown in this list and in a session's model menu.",
      nameRequired: "The name cannot be empty.",
      nameFailed: "Could not save the model name. Try again.",
      cancel: "Cancel",
      pickHint: "Choose from the models the provider reports; the pick is saved as soon as you make it. A model another entry already uses cannot be picked again.",
      switchFailed: "Could not switch this model. Try again.",
      addedOption: "Added",
      providerRefresh: "Refresh list",
      providerRefreshHint: "Ask the provider for its model list again instead of using the cached copy.",
      refreshing: "Reading…",
      saving: "Saving…",
      providerSource: "Provider response",
      /** #2139: the per-model thinking default, its effective value and source. */
      thinking: {
        title: "Thinking",
        mode: "Thinking mode",
        effort: "Thinking effort",
        modes: {
          auto: "Provider default (inherit)",
          disabled: "Off",
          enabled: "On",
        },
        defaultStop: "Default",
        unsupported: "Not supported by this API",
        mismatch: (saved: string) => `Saved ${saved} is not accepted by this endpoint: the run would use a supported value instead. Choose another value, or follow the provider default.`,
        reset: "Follow the provider default",
        saveFailed: "Could not save the thinking setting. Try again.",
        effective: (mode: string, effort: string | undefined) => effort === undefined ? `Effective: ${mode}` : `Effective: ${mode} · ${effort}`,
        source: {
          endpoint: "not sent by this endpoint",
          model: "model default",
          provider: "provider default",
          session: "session setting",
          settings: "project or deployment setting",
        },
      },
      /** #2368: the provider card's heading, its credential state and its
       *  newest probe. The model rows inside keep the per-model actions. */
      modelCount: (count: number) => `${count} ${count === 1 ? "model" : "models"}`,
      tokenSaved: "API key saved",
      tokenMissing: "API key missing",
      tokenOptional: "API key optional",
      providerEmpty: "No models under this provider yet.",
      standalone: "Standalone",
      /** The heading of a profile whose provider record is gone. */
      standaloneHint: "This model has no provider record; its actions still work.",
    },
    skills: {
      detail: "Details",
      empty: "No skills found.",
      search: "Search skills",
      searchPlaceholder: "Search skills…",
      /** The × inside the search field that puts the whole list back. */
      clearSearch: "Clear search",
      noMatches: "No skills match your search.",
      loadFailure: "This bundled skill failed to load",

      heading: "Skills",
      jiuwenSwarmOnly: "The current agent backend is not JiuwenSwarm, so skill switches are unavailable.",
      hyperbotUnsupported: "The Hyperbot backend does not load this skill.",
      noProject: "No project is available, so skill choices cannot be read.",
      off: "Off",
      on: "On",
      toggle: (name: string) => `Enable or disable "${name}"`,
      installedCount: (count: number) => `${count} installed`,
      /** The three tabs above the list. The count is part of the label, as in
       *  the handoff: every row the tab holds, not only those matching the
       *  current search. */
      tabs: {
        label: "Skill categories",
        all: (count: number) => `All skills (${count})`,
        mine: (count: number) => `My skills (${count})`,
        official: (count: number) => `Official skills (${count})`,
        basic: "Overview",
        files: "Files",
      },
      /** The way out of a package's own page. */
      back: "Back",
      /** 技能详情: the package's files on the left, one of them open on the right. */
      fileTree: {
        list: "Files",
        reading: "Reading the file…",
        copy: "Copy",
        download: "Download",
        copied: "Copied",
      },
      /** The tag on a card: a package that ships with the app, or one the user
       *  brought in. */
      cardTag: {
        builtIn: "Built-in",
        external: "External",
      },
      /** A category the user opened that holds no rows at all. */
      emptyScope: "No skills in this category yet.",
      /** The list's own subtitle. The directory's entry keeps the shorter line
       *  it uses as a tooltip; this page says what the page itself does. */
      listDescription: "Manage and install the skills agents can use",
      /** The native save dialog a Skill export opens. */
      exportDialog: {
        title: "Export Skill",
        filterName: "Skill ZIP",
        buttonLabel: "Save",
      },
      /** The one press that adds a Skill, and the three ways to do it. The
       *  hint is the second line of each entry: the three labels are short
       *  enough to look alike, and what differs is where the package comes
       *  from. */
      addMenu: {
        label: "Add skill",
        scratch: "Write from scratch",
        upload: "Upload skills",
        git: "Import from GitHub",
      },
      backToList: "Back to skills",
      createView: {
        title: "Write from scratch",
        description: "The name becomes the skill ID. The new package can be edited from the list afterwards.",
      },
      create: "Create",
      name: "Name",
      namePlaceholder: "For example, literature-review",
      nameHint: "Lowercase letters, digits, and hyphens only; this becomes the skill ID.",
      nameInvalid: "The name may contain only lowercase letters, digits, and single hyphens.",
      description: "Description",
      descriptionPlaceholder: "Say what this skill does and when to use it.",
      instructions: "Instructions",
      instructionsPlaceholder: "Write the steps, decision criteria, and output format. This becomes the body of SKILL.md.",
      license: "License",
      licensePlaceholder: "Optional, for example MIT",
      version: "Version",
      versionPlaceholder: "Optional, for example 1.0.0",
      compatibility: "Compatibility",
      compatibilityPlaceholder: "Optional, for example: needs Python 3.11 and network access",
      /** A skill that declared no version is still described by the revision it
       *  is installed at; the word carries it, so the card does not print the
       *  server's `revision:1` after a `v`. */
      revision: (revision: number) => `revision ${revision}`,
      source: {
        builtIn: "SD built-in",
        jiuwenBuiltIn: "JiuwenSwarm built-in",
        jiuwenLocal: "Installed in JiuwenSwarm",
        managed: "managed",
      },
      instructionsLoading: "Reading the instructions…",
      /** 技能 › one package: the instructions' section heading. */
      detailView: {
        files: "Files",
      },
      /** The chevron on a managed Skill's row. */
      rowMenu: {
        actions: (name: string) => `Actions for "${name}"`,
        export: "Export",
        edit: "Edit",
        delete: "Delete",
        exported: (name: string) => `Exported "${name}".`,
        exportUnsupported: "The backend could not find this Skill package. Make sure it runs the current build with the Skill export route, then retry.",
        exportFailed: "This Skill could not be exported.",
        deleteTitle: (name: string) => `Delete ${name}`,
        deleteBody: (name: string) =>
          `"${name}" is removed from this computer, along with its files and version history. This cannot be undone.`,
        deleteBlocked: (name: string, count: number) =>
          count === 1
            ? `"${name}" is still selected by 1 project or session. Deselect it there before deleting it.`
            : `"${name}" is still selected by ${count} projects or sessions. Deselect it there before deleting it.`,
        deleted: (name: string) => `Deleted "${name}".`,
        deleteFailed: "The Skill could not be deleted.",
      },
      uploadView: {
        title: "Upload skills",
        description: "Add a SKILL.md or a package from this computer to ScienceDiscovery.",
        dropTitle: "Drag a file here, or click to choose",
        dropHint:
          "One SKILL.md, or a .zip / .skill package that contains one. A ZIP brings its scripts and references with it.",
        reading: "Reading…",
        remove: "Remove",
        fileSize: (kilobytes: number) => `${kilobytes} KB`,
        writeInstead: "Write from scratch instead",
      },
      importAction: "Import",
      /** The close control every 技能 dialog carries. */
      closeDialog: "Close",
      /** 技能 › 上传技能, as the handoff's dialog. */
      uploadDialog: {
        hint: "A folder or .zip must contain SKILL.md; a lone .md needs the name and description in YAML. One archive holds one skill package — import a whole repository with \"Import from GitHub\".",
        chooseFile: "Choose file",
        dropTitle: "Choose a SKILL.md file",
        dropHint: "Click, or drag a package or file here",
        reselect: "Choose again",
        cancel: "Cancel",
        confirm: "OK",
        /** What the server refused, written from the facts in its refusal. */
        refusals: {
          entries: (actual: number, cap: number) => `The archive has ${actual} entries; the import accepts at most ${cap}.`,
          files: (actual: number, cap: number) => `The package has ${actual} files; the import accepts at most ${cap}.`,
          archiveBytes: (actual: string, cap: string) => `The archive is ${actual}; the limit is ${cap}.`,
          extractedBytes: (actual: string, cap: string) => `The unpacked package is ${actual}; the limit is ${cap}.`,
          fileBytes: (path: string, cap: string) => `"${path}" is over the ${cap} per-file limit.`,
          missingRoot: "The archive has no SKILL.md at its root.",
          severalRoots: "The archive's top level is not one package directory.",
          outsideRoot: "The archive contains files outside the package root.",
          onePackage: "One archive imports one skill package. To import a whole repository, use \"Import from GitHub\" and pick the skills you want.",
        },
      },
      /** 技能 › 从 GitHub 导入, as the handoff's dialog. */
      gitDialog: {
        subtitle: "Import from a public GitHub repository",
        advanced: "Advanced options",
        progress: (done: number, total: number) => `Importing (${done}/${total})`,
        importing: "Importing",
        invalidUrl: "That is not a valid URL. Enter it again.",
      },
      importBusy: "Importing…",
      backgroundImportDone: (count: number) => `Imported ${count} skills.`,
      backgroundImportPartial: (imported: number, failed: number) => `Imported ${imported}; ${failed} failed.`,
      backgroundImportEnableFailed: (imported: number, failed: number) =>
        `Imported ${imported}; ${failed} could not be enabled.`,
      backgroundImportFailed: "The background import failed.",
      backgroundImportFailures: (names: string, count: number) =>
        count > 3 ? `Failed: ${names} and ${count - 3} more` : `Failed: ${names}`,
      importFailed: "The import failed.",
      importSucceeded: (name: string) => `Imported "${name}".`,
      /** The 技能 page's own notices (design 1-4). */
      toastUploadDone: (name: string) => `"${name}" uploaded.`,
      toastUploadNotEnabled: (name: string) => `"${name}" was imported but could not be enabled.`,
      toastGitDone: "GitHub import done.",
      toastGitFailed: "GitHub import failed.",
      toastProgress: (done: number, total: number) => `Importing (${done}/${total})`,
      toastRetry: "Retry",
      git: {
        title: "Import from GitHub",
        description:
          "Inspect a repository first, then pick the packages to install. An import is pinned to the commit you saw.",
        url: "Repository URL",
        urlPlaceholder: "https://github.com/org/repo.git",
        ref: "Ref",
        refPlaceholder: "Optional, for example main",
        subdirectory: "Subdirectory",
        subdirectoryPlaceholder: "Optional, for example skills/my-skill",
        inspect: "Inspect",
        inspecting: "Inspecting…",
        inspectHint: "Cloning the repository and reading every SKILL.md. Usually seconds; a slow connection takes longer.",
        cancelInspect: "Cancel",
        inspectNetwork: "Could not reach GitHub. Check the network, proxy or VPN and try again.",
        inspectTimeout: "Connecting to GitHub timed out. Check the network, proxy or VPN and try again.",
        checkoutFailed: "The repository could not be checked out. Check its URL, the network and the proxy settings, then retry.",
        inspectFailed: "The repository could not be inspected.",
        commit: (commit: string) => `commit ${commit.slice(0, 12)}`,
        new: "New",
        update: "Update",
        unchanged: "Unchanged",
        invalid: "Unavailable",
        selectHint: "Choose the packages to import. Unchanged and unavailable packages cannot be imported.",
        found: (count: number) => count === 1 ? "Found 1 package" : `Found ${count} packages`,
        selectAll: "Select all",
        importSelected: (count: number) => `Import ${count} selected`,
        /** One inspection reads one page; when the repository carries more,
         *  this reads the next page and keeps the rows and ticks already
         *  shown. */
        loadMore: "Load more",
        loadingMore: "Loading…",
        loaded: (loaded: number, total: number) => `Loaded ${loaded} of ${total}`,
        empty: "No Skill package was found in this repository.",
      },
      editor: {
        edit: "Edit",
        title: (name: string) => `Edit ${name}`,
        hint: "Change the fields and files; a save applies to new sessions.",
        files: "Files",
        save: "Save",
        saving: "Saving…",
        saved: "Saved.",
        loadFailed: "The skill could not be read.",
        binary: "This file is not UTF-8 text and cannot be edited here.",
        readOnly: "Built-in skills are read-only.",
        conflict: "This skill changed while you were editing. Reopen it and try again.",
        name: "Name",
        description: "Description",
        descriptionHint: "This is how the agent decides when to use the skill — be specific.",
        instructions: "Instructions",
        license: "License",
        compatibility: "Compatibility",
        cancel: "Cancel",
        content: "Content",
        contentHint: "Markdown shown to the agent when the skill is invoked.",
        write: "Write",
        upload: "Upload",
        uploadTitle: "Upload a SKILL.md or text file",
        uploadHint: "Its contents fill the editor; switch back to Write to tweak.",
        contentReadFailed: "The selected file could not be read.",
        pasteHint: "Paste a full SKILL.md — if it has a --- metadata block at the top, the fields above auto-fill.",
        advanced: "Advanced settings",
        references: "References",
        referencesHint: "Supporting files (scripts, templates, data) the skill can read at runtime.",
        referencesUsage: (count: number, total: number, size: string, limit: string) =>
          `References: ${count} / ${total}; package: ${size} / ${limit}`,
        referencesDrop: "Drop reference files or click to browse",
        referencesDropHint: (directory: string) => `Saved under ${directory} in the skill.`,
        referencesEditHint: "Click a file below to edit it in place.",
        editResource: (path: string) => `Edit ${path}`,
        referenceDirectory: "Target directory",
        referenceDirectoryPlaceholder: "For example references, assets or scripts",
        referenceDirectoryHint: "New files are saved here; leave empty for the skill root.",
        referenceDirectoryInvalid: "The directory cannot be empty-segmented or contain . or ..",
        editingResource: (path: string) => `Editing reference file: ${path}`,
        saveFile: "Save file",
        closeReferenceEditor: "Close reference editor",
        /** 2-3: the file editor. */
        exit: "Exit editing",
        unsaved: "Unsaved",
        unsavedTitle: "Unsaved changes",
        unsavedBody: "This file is not saved. Any changes made here will be lost after leaving. Leave anyway?",
        deleteTitle: "Delete this item?",
        deleteBody: "This cannot be undone. Delete this item?",
        newFolder: "New folder",
        newFile: "New file",
        newFileIn: (path: string) => `New file in "${path}"`,
        uploadFile: "Upload",
        filePathPlaceholder: "File name or path, for example references/new.md",
        folderPathPlaceholder: "Folder name, for example references",
        invalidPath: "A name cannot be empty, start with /, or contain . or .. segments.",
        editPath: (path: string) => `Rename ${path}`,
        rename: "Rename",
        deleteAction: "Delete",
        deletePath: (path: string) => `Delete ${path}`,
        saveFailed: "The file could not be saved.",
        uploadNotText: (name: string) => `"${name}" is not a text file, so it cannot be uploaded as a skill file.`,
        referenceEditingHint: "Change it, then press Save file.",
        referenceNotText: (name: string) => `"${name}" is not UTF-8 text and cannot be imported as a reference file.`,
        addReferenceFailed: "The reference file could not be read.",
      },
    },
    network: {
      heading: "Network",
      sandbox: {
        heading: "Sandbox network",
        mode: "Sandbox network mode",
        noneDescription: "Prevent external network access. Tasks can only run in the local environment.",
        allowlistDescription: "Allow only domains in the allowlist. Other external network requests are blocked.",
        openDescription: "Allow external network access without restricting target domains. This may increase the risk of sensitive data leaving the sandbox.",
        listTitle: "Allowed domains",
        listHint: "Only domains in this list are allowed.",
        addEntry: "Add allowed domain",
        editEntry: "Edit allowed domain",
        address: "Website address",
        addressHint: "Enter a domain or URL. URLs are converted to domains; rules cover the entire domain, not a URL path.",
        note: "Note (optional)",
        notePlaceholder: "Add a note",
        cancelEntry: "Cancel",
        deleteEntry: "Delete allowed domain",
        duplicateEntry: "This domain is already in the allowlist.",
        invalidAddress: "Enter a domain such as example.org or *.example.org:443.",
        confirmEntry: "Confirm",
        modeNone: "No network",
        modeAllowlist: "Domain allowlist",
        modeOpen: "Open network",
        /** #2427 CF-T1: the confirmation's own button. The title above it
         *  already says Open network, so the button answers Confirm rather
         *  than repeating the choice. */
        modeOpenAccept: "Confirm",
        modeOpenWarning:
          "Open network lets any code in the sandbox reach any address, keeping only private-network filtering. Continue?",
        /** Why the mode pills cannot be pressed right now. Shown under them
         *  whenever they are disabled, so a press never looks ignored. */
        switching: "Saving the sandbox network settings. The mode cannot change until the save finishes.",
        staleMode: "The current sandbox network settings could not be read. Reload them before changing the mode.",
        saved: "Sandbox network saved",
        /** The allowlist editor. The accepted format is shown by the
         *  placeholder rather than explained in a sentence. */
        domains: "Allowed domains",
        domainsPlaceholder: "example.org\n*.example.org:443",
        emptyDomains: "Add at least one allowed domain.",
        saveDomains: "Save",
        scope: "Applies only to run_shell and code inside the sandbox; this is the starting policy for each execution, and an approval only widens that one execution.",
        approvalNote:
          "When an Agent needs a restricted domain, authorization is requested according to the current approval mode. In Open network mode, network requests are approved automatically without confirmation."
          + "\n"
          + "An authorization applies to that one execution only. If you keep allowing it for this Agent run, later requests for the same domain will not show another card. None of these authorizations change the network settings here."
          + "\n"
          + "This policy applies only to run_shell and code inside the sandbox. Under Full access approval mode these requests are approved without a card. Denying leaves this setting unchanged and blocks only the sandbox channel, because host execution is not subject to the sandbox network policy; under No network, one approval still gives that execution a temporary allowlist of exactly those hosts.",
        /** [mac-direct] Installation-level opt-in. With it on, local code
         *  execution leaves the sandbox: the full local execution stack is
         *  affected — the Agent's own ephemeral Shell/Python and evolution
         *  candidates run with your own file, network and environment access;
         *  persistent shell sessions and persistent kernels are offered only
         *  when a sandbox is available, so they are unavailable without one;
         *  evolution runs still ask to confirm each time. macOS shell only.
         *  Copy red line: state the full blast radius — never narrowed to
         *  "candidates only" (review 2026-11-23).
         *  [hint-split] Layered presentation (2026-11-24 user feedback): the
         *  hint keeps one lead sentence and the full blast radius moves to
         *  hintDetails; every point is preserved, the red line is unchanged —
         *  the copy tests assert over hint + hintDetails combined.
         *  [F29] The restart clause stays in the lead hint, not the details:
         *  flipping the switch gives no immediate feedback (the status row
         *  states the spawn-time mode until the next spawn), so the clause
         *  is the only thing that explains the window right after the flip —
         *  the one moment it matters, it must be always visible. */
        directExecution: {
          heading: "Sandbox",
          field: "Run local code without a sandbox",
          hint: "With this on, local code execution leaves the sandbox. Applies after a restart.",
          hintDetails: [
            "Code runs with your own file, network and environment access (including the Agent's own ephemeral Shell/Python and evolution candidates)",
            "Persistent shell sessions and persistent kernels need a sandbox, so they are unavailable",
            "R execution needs a sandbox and is unavailable while this is on (the direct channel supports Python only)",
            "Evolution runs still ask to confirm each time",
            ],
          showDetails: "Show full impact",
          hideDetails: "Hide",
        },
        /** [U5c] The sandbox status row of 设置 › 连接 › 沙箱网络 — the one place
         *  sandbox health is surfaced (owner decision 2026-11-23: the boot
         *  neither blocks nor mentions the sandbox; monitoring lives in
         *  settings alone). */
        status: {
          field: "Sandbox status",
          ok: "✓ macOS sandbox (Seatbelt) running — local code executes sandboxed",
          /** [F26] The adopted-stack window: this session attached to an
           *  already-running backend, so the mode the ok/optedOut sentences
           *  would assert is an inference from this shell's inputs, not the
           *  survivor's env — the row says so instead of guessing.
           *  [F26-followup] No restart advice: quitting stops only a stack
           *  this shell spawned, so a restart usually re-adopts the same
           *  surviving stack. The honest way to verify is to stop that
           *  backend and let the app spawn its own. */
          attached: "This session attached to an already-running backend stack; its sandbox mode is not verified by this session (not knowable from outside). To have the mode confirmed, stop that backend process first — interrupt it in the terminal that started it, or quit it from Activity Monitor — then let the app spawn its own stack.",
          /** [F16] The honest row: when the switch is ON, the session runs
           *  direct no matter what the probe said — the row must say so. The
           *  way back is the switch, not "restore and restart". */
          optedOut: "Local code currently executes directly, unsandboxed (the switch below is ON). Turn it off and restart the app to return to sandboxed mode.",
          /** [F22] The mid-session toggle-off window: the stack still runs
           *  direct but the switch is already OFF — tell the user the restart
           *  is what applies their change, not "turn off the switch" (which
           *  they just did). [F24] No probe clause here: this sentence only
           *  renders when the probe verdict is not "failed" (the failed branch
           *  wins the row), so a probe cause can never reach it. */
          optedOutSwitchOff: "Local code currently executes directly, unsandboxed (this session started with the switch on). Restart the app to return to sandboxed mode.",
          /** The probe failed this session — the cause follows from the
           *  structured detail (failCause sentence), the raw reason rides the
           *  dot's tooltip with the diagnostics. R execution needs a sandbox
           *  and is refused in this session too (F17). */
          failed: "The sandbox is unavailable: this session runs local code unsandboxed; R execution and persistent shell sessions/kernels are unavailable (see the switch below for what that means); evolution runs still ask to confirm each time.",
          /** Composed from detail.failCode — en sentences for the three
           *  structured causes (spawn-error / signal / exit-code). */
          failCause: {
            "spawn-error": "Cause: the sandbox-exec command was not found.",
            signal: "Cause: the probe process was killed by a signal before it could confirm Seatbelt.",
            "exit-code": "Cause: Seatbelt may be disabled under MDM control or nested virtualization.",
            },
        },
      },
    },
    /** 设置 › 连接 › GitHub 访问 (#2460). The token is write-only from the
     *  page's point of view: the server only answers whether one is stored
     *  and when it last changed, never the value. */
    githubAccess: {
      heading: "GitHub read-only token",
      eyebrow: "GitHub access",
      description:
        "Sandboxed commands (run_shell) use this token to access GitHub with read-only permissions. The token is stored encrypted and never shown on the page or in logs; write operations still require authorization and run on the host.",
      rowTitle: "Read-only GitHub access in the sandbox",
      statusConfigured: "Configured",
      statusUnconfigured: "Not configured",
      updatedPrefix: "Updated: ",
      configure: "Configure",
      replace: "Replace",
      remove: "Remove",
      removed: "GitHub read-only token removed",
      saved: "GitHub read-only token saved",
      dialogTitle: "Configure read-only token",
      dialogHint: "Create a Fine-grained token on GitHub: select only this repository and grant Read-only access for Pull requests / Issues / Contents.",
      tokenLabel: "Token",
      tokenPlaceholder: "github_pat_…",
      cancel: "Cancel",
      save: "Save",
      emptyToken: "The token cannot be empty.",
      networkHint: "The sandbox network is set to No network or does not allow api.github.com, so gh still cannot reach the internet after configuring the token.",
      openNetwork: "Open Sandbox network",
      removeTitle: "Remove the GitHub read-only token?",
      removeBody: "Sandboxed commands will no longer have read-only GitHub access. Each session's persistent shells and persistent kernels restart (they received the old token at launch) and lose their persisted state.",
    },
    runtime: {
      heading: "Remote",
      allowlist: {
        empty: "No remote machines yet. Register one above and wait for it to connect.",
        heading: "Allowed machines",
      },
      runner: {
        add: "Add a remote Runner",
        alias: "SSH alias or IP/hostname",
        aliasPlaceholder: "e.g. gpu-01 or 10.0.0.9",
        cancel: "Cancel",
        connect: "Connect",
        connecting: "Connecting…",
        connectLog: {
          empty: "No output from this connection yet.",
          heading: "Connection log",
          live: "Live",
        },
        cpuCores: (count: number) => `${count} ${count === 1 ? "core" : "cores"}`,
        credentials: {
          cancel: "Cancel",
          forget: "Forget the saved password, private key and passphrase",
          heading: "Login credentials",
          keyKeep: "Leave blank to keep the stored private key",
          note: "Credentials are write-only: the API never returns them, so leaving a field blank keeps the stored one.",
          passphraseKeep: "Leave blank to keep the stored passphrase",
          passphrasePlaceholder: "Leave blank if the key has no passphrase",
          secretKeep: "Leave blank to keep the stored password",
          save: "Save and test",
        },
        delete: "Delete",
        deleteBody:
          "The Runners connected on this machine will disconnect, and it will be removed from this project's allowed list. Results already produced are unaffected.",
        deleteConfirm: (name: string) => `Delete the machine "${name}"?`,
        destinationUnknown: "Address unknown",
        disconnect: "Disconnect",
        empty: "No Runners registered.",
        endpoint: "Address",
        endpointPlaceholder: "10.0.0.9:4311",
        keyFile: "Private key file",
        keyPair: {
          copied: "Copied",
          copy: "Copy public key",
          generate: "Generate a key pair",
          note: "The private key stays in the service's data directory and never passes through the browser. Add this public key line to the machine's ~/.ssh/authorized_keys, then test the connection again.",
          title: "Public key",
        },
        keyPlaceholder: "A path this service can read, e.g. ~/.ssh/id_ed25519",
        keyStored: "Private key stored",
        resources: {
          aria: "Runner resources",
          cores: "CPU cores",
          diskUnknown: "Workspace disk: unknown · measured after the Runner connects",
          diskUsed: "Disk used",
          gpu: (gpu: string) => `GPU: ${gpu}`,
          hours: "hours",
          load1m: "Load · 1 min",
          lowDisk: (available: string, required: string) =>
            `Not enough workspace disk space: only ${available} left, while the Runner's required components plus two base conda environments need about ${required}. Environment installation and file writes may fail.`,
          memoryUsed: "Memory used",
          meterUnknown: (label: string) => `${label}: unknown`,
          noMetrics: "Workspace disk: metrics unavailable",
          updated: "Updated",
          uptime: "Host uptime",
        },
        npu: {
          aiCore: (percent: number) => `AI Core ${percent}%`,
          aiCoreLabel: "AI Core utilisation",
          card: (chip: string, index: number) => `NPU ${index} · ${chip}`,
          cardChip: (card: number, die: number, chip: string, index: number) =>
            `NPU ${card} · die ${die} · ${chip} (device ${index})`,
          count: (total: number, usable: number) =>
            `${total} on this host · ${usable} usable in the sandbox`,
          discard: "Discard changes",
          memoryCaption: "Memory",
          memoryLabel: "Memory usage",
          none: "This host reports no Ascend cards.",
          noneUsable:
            "No card on this host can currently be opened in a sandbox, so none can be selected.",
          power: (watts: number) => `${watts} W`,
          powerLabel: "Power",
          renumbered:
            "Selected cards are renumbered from 0 inside the sandbox, so code can use device 0 directly.",
          save: "Save selection",
          saving: "Saving…",
          temperature: (celsius: number) => `${celsius} °C`,
          temperatureLabel: "Temperature",
          title: "NPU cards",
          unusable: "This card cannot be opened in a sandbox.",
          unusableSelected:
            "Runs that use it will keep failing until it is released; clear the checkbox to run without this card.",
          unsaved: "Selection not saved",
        },
        kind: {
          direct: "Self-hosted",
          local: "Local",
          ssh: "SSH",
        },
        kindLabel: "Connection type",
        local: "Local",
        localHelp: "Runs on this machine; no registration needed.",
        machineDetails: "Machine details",
        sandbox: {
          heading: "Directories the sandbox may read",
          help: "Absolute paths to models, code or environments already installed on this machine, one per line. CDR reuses them instead of downloading again. Reconnect the Runner after saving.",
          placeholder: "/data1/gs_agent/opendde",
          bwrap: "bubblewrap path (optional)",
          bwrapHelp: "Only needed when the system's own bwrap cannot start the sandbox.",
          save: "Save",
          saving: "Saving…",
          saved: "Saved; reconnect the Runner for it to take effect.",
        },
        noDetail: "This Runner has not reported its status yet.",
        passphrase: "Key passphrase",
        secret: "Login password",
        secretStored: "Password stored",
        port: "SSH port",
        portLabel: "Port",
        portPlaceholder: "Blank for 22",
        reachability: {
          checking: "Checking",
          checkingHelp: "Asking whether this machine is online.",
          offline: "Machine offline",
          offlineHelp: "The Runner is not connected and the machine itself does not respond.",
          online: "Machine online",
          onlineHelp: "The Runner is not connected yet, but the machine responds.",
          unknown: "Machine status unknown",
          unknownHelp:
            "No credentials are stored for this machine, so it cannot be asked whether it is online.",
        },
        register: "Register and test",
        registerDirect: "Register and connect",
        sshConfig: {
          import: "Import from ssh_config",
          importFailed: (alias: string) => `Could not import ${alias} from ssh_config`,
          listFailed: "Could not read ssh_config",
          loading: "Reading ssh_config…",
          none: "This ssh_config has no Host entries to import.",
          note: (alias: string, target: string, keyNote: string) =>
            `Imported ${alias}${target}${keyNote} — every field is still editable.`,
          noteKeyUnreadable:
            " — this installation cannot read that key file; choose another key file or generate a new key",
          noteTarget: (host: string) => ` (connecting to ${host})`,
          portPrefix: (port: number) => `port ${port}`,
        },
        keyBrowser: {
          aria: "Files on the machine running the app",
          browse: "Browse",
          browseFailed: "Cannot browse the app's machine",
          cancelSelection: "Clear selection",
          empty: "This directory has no files.",
          folder: "Folder",
          go: "Go",
          help: "These files belong to the machine running ScienceDiscovery — not this browser, and not the remote SSH target. Only the selected path is filled in; file contents are never shown.",
          home: "Home",
          loading: "Loading files…",
          nextPage: "Next page",
          pathLabel: "Directory or file path",
          previousPage: "Previous page",
          selectFile: "Select file",
          title: "Choose a key on the app's machine",
          unavailable: "unavailable",
          up: "Up one level",
        },
        runnerCommand: "Runner executable",
        state: {
          connectFailed: "Connection failed",
          connecting: "Connecting",
          disconnected: "Disconnected",
          error: "Error",
          ready: "Ready",
          starting: "Starting",
          stopped: "Stopped",
          unknown: "Unknown",
        },
        token: "Access token",
        tokenPlaceholder: "The remote runner's SCIENCE_AGENT_RUNNER_TOKEN",
        trust: {
          cancel: "Cancel",
          changed: (target: string) => `The host key of ${target} differs from last time.`,
          changedBody:
            "Either the machine changed its key, or something in between is answering for it. Continue only after checking that the new fingerprint really belongs to this machine.",
          confirm: "Trust and continue",
          unknown: (target: string) => `${target}'s host key is not known yet.`,
          unknownBody:
            "This is the first connection to this machine. It is the machine itself only if the fingerprint matches the one its administrator gave you.",
        },
        untrusted: "Host key unverified",
        unusable: "Currently unavailable",
        username: "Login user",
        usernamePlaceholder: "e.g. researcher",
      },
    },

    system: {
      title: "Settings",
      eyebrow: "Settings",
      navLabel: "Settings directory",
      navSearch: "Search settings",
      navSearchPlaceholder: "Search settings",
      navSearchClear: "Clear the search",
      navSearchEmpty: (query: string) => `No settings page matches “${query}”`,
      navSearchCount: (count: number) => `${count} settings ${count === 1 ? "page" : "pages"} match`,

      save: "Save",
      saving: "Saving…",
      categories: {
        system: "System",
        intelligence: "Intelligence",
        connection: "Connection",
        workspace: "Workspace",
        // The last category has no entry here. It holds one page that is
        // already called About, so the menu draws that page's line without a
        // heading above it instead of writing the word twice.
      },
      groups: {
        general: { label: "General", description: "Interface language and preferences for this device" },
        // 关于 has no sentence: the page is one line, whose label says it all.
        about: { label: "About", description: "" },
        memory: { label: "Scientific memory", description: "The memory service behind evidence and artifacts" },
        models: { label: "Models", description: "Profiles and provider credentials" },
        usage: { label: "Model usage", description: "Model tokens recorded by the connected service" },
        skills: { label: "Skills", description: "Create, import, edit, enable, or disable skills" },
        mcp: { label: "MCP servers", description: "Manage built-in and custom MCP services and choose the tool sources sessions use by default" },
        specialists: { label: "Specialists", description: "Reusable instructions and tool bundles" },
        "sandbox-network": { label: "Sandbox network", description: "Network access permissions for commands (run_shell)" },
        "github-access": { label: "GitHub access", description: "Token for read-only GitHub access from sandboxed commands" },
        remote: { label: "Runtime environments", description: "Runner connections, resources, scientific environments and global package sources" },
        quotas: { label: "Run quotas", description: "Concurrency, output, workspace and upload limits" },
        web: { label: "Web search", description: "Search, webpage fetching and cache for the active backend" },
        proxies: { label: "Network proxies", description: "Default proxy, servers and module policies" },
        timeouts: { label: "Timeouts", description: "Wall-clock limits and unlimited mode" },
        "session-management": { label: "Session management", description: "Archived sessions, to restore or delete for good" },
        "export-history": { label: "Export history", description: "Study packages saved on this machine" },
        "idea-tree": { label: "Idea Tree", description: "Configure research scope and stage prompt overrides" },
        hyperbot: { label: "Hyperbot connection", description: "The Hyperbot service this build connects to" },
      },
      global: {
        modelHeading: "Default model",
        model: "Default model",
        modelHint: "Used by a new session when it names no model.",
        modelUnset: "Not set",
        approval: "Default approval mode",
        approvalHint: "The permission mode new sessions inherit.",
        connectorsHeading: "Connectors",
        connectorsEmpty: "No connectors are available on this machine yet.",
      },
      mcp: {
        allMcp: "All MCP",
        myMcp: "My MCP",
        officialMcp: "Official MCP",
        searchMcp: "Search MCP",
        bulkHint: "Bulk actions affect only the custom servers shown. Built-in switches select sources by default.",
        bulkFailed: (names: string) => `Could not update: ${names}. Retry to update the remaining servers.`,
        tryIt: "Try it",
        tryUnavailable: "Enable the service before trying it. Built-in sources must be available.",
        noMatches: "No matching MCP servers",
        manualEntry: "Manual entry",
        importJsonEntry: "Import JSON",
        jsonSource: "JSON source",
        importFillHint: "Paste an mcpServers JSON object or upload a file. Review and edit the configuration below, then confirm to add it.",
        importEmptyHint: "Paste or upload JSON to fill the configuration fields.",
        chooseConfiguration: "Server configuration",
        duplicateName: "Server names must be unique.",
        timeoutInvalid: "Timeout must be an integer between 1 and 600 seconds.",
        commandRequired: "A command is required for STDIO.",
        urlInvalid: "Use an HTTP(S) URL without credentials or a fragment.",
        confirmAdd: (count: number) => count > 1 ? `Add ${count} servers` : "Confirm add",
        importFilled: (count: number) => `${count} configuration(s) filled. Review and edit before confirming.`,
        importProgress: (added: number, total: number) => `${added} of ${total} added. Only remaining configurations will be retried.`,
        addedCount: (count: number) => `${count} MCP servers added`,
        savedCheckFailed: (reason: string) => `Configuration saved. Connection check: ${reason}`,
        saving: "Saving…",
        importFieldInvalid: (name: string, field: string) => `Invalid ${field} in “${name}”. Correct the JSON and try again.`,
        configured: "Configured servers",
        details: "Server details",
        custom: "External",
        noDescription: "No description",
        builtinReadOnly: "Built-in sources are managed by the application and are read-only.",
        checkedAt: "Last checked",
        neverChecked: "No check recorded",
        checkHint: "Connection status is the last discovery or test result, not a continuous heartbeat. Service enablement and session default selection are independent.",
        waitingLocalService: "LLM Wiki needs an LLM Wiki service running on this machine (default http://127.0.0.1:8100). Start that service and this card becomes connected; its switch can then be turned on.",
        storedValue: "Stored securely",
        publisher: "Publisher / version",
        serviceEnabled: "Enabled",
        selected: "Selected",
        notSelected: "Not selected",
        authorized: "Authorized",
        authorizing: "Waiting for authorization",
        deleted: "MCP server deleted",
        retry: "Retry",
        more: (name: string) => `More actions for ${name}`,
        openDetails: (name: string) => `View ${name} details`,
        heading: "MCP servers",
        help: "Use by default selects sources for sessions that inherit global settings; explicit project or session selections take precedence. A session bound to a Specialist with specific capabilities replaces the session sources with only that Specialist's list, intersected with installed and enabled sources; Full access inherits the session sources and may add its own. Actual tool calls still depend on service readiness and permissions. Enable service in a custom server’s edit form controls its connection separately. Changes do not reconfigure a running task.",
        builtin: "Built-in",
        useByDefault: "Use by default",
        enableService: "Enable service",
        selectAll: "Select all",
        clearSelection: "Clear selection",
        empty: "No built-in or custom MCP sources are available yet.",
        editTitle: "Edit server",
        name: "Name",
        description: "Description",
        transport: "Transport",
        command: "Command",
        args: "Arguments",
        argsHint: "One argument per line.",
        cwd: "Working directory",
        url: "URL",
        timeout: "Timeout (seconds)",
        optional: "Optional",
        env: "Environment variables",
        headers: "Headers",
        key: "Key",
        value: "Value",
        secretSaved: "Stored; leave blank to keep",
        addEntry: "Add entry",
        removeEntry: "Remove this entry",
        secretKeyEmpty: "A key cannot be empty.",
        secretKeyDuplicate: "Keys must be unique.",
        secretRenameRequired: "A renamed key needs its value typed again.",
        authMode: "Authentication",
        authHeaders: "Headers",
        authOauth: "OAuth",
        clientId: "Client ID",
        clientSecret: "Client Secret",
        scope: "Scope",
        metadataUrl: "Client metadata URL",
        callback: "Callback URL",
        toolCount: (count: number) => `${count} tools`,
        statusReady: "Connected",
        statusError: "Connection failed",
        statusDisabled: "Disabled",
        statusUntested: "Not tested",
        statusDegraded: "Degraded",
        statusMisconfigured: "Misconfigured",
        statusUnavailable: "Unavailable",
        statusWaiting: "Waiting for local service",
        test: "Test",
        testPassed: "Connection test passed",
        tested: (status: string) => `Test result: ${status}`,
        saved: "MCP server saved",
        deleteTitle: (name: string) => `Delete the server “${name}”?`,
        deleteBody: (name: string) =>
          `Tools that depend on “${name}” stop working. Results already produced are unaffected.`,
        addServer: "Add MCP server",
        createTitle: "New MCP server",
        importServers: "Import",
        importPaste: "Paste JSON",
        importFile: "Upload JSON file",
        importFileLoaded: (name: string) => `File loaded: ${name}`,
        importFileTooLarge: "The JSON file must not exceed 1.5 MB.",
        importFileReadFailed: "Could not read the file. Select the JSON file again.",
        importTooMany: "Import at most 50 servers at a time.",
        importTitle: "Import MCP servers",
        importHint: "Paste a JSON spec with an mcpServers object; each server is written on its own and reports its own result.",
        importJson: "JSON",
        importPreview: "Preview",
        importRun: "Import servers",
        importResults: "Import results",
        importInvalidJson: "That is not valid JSON.",
        importNoServers: "The JSON needs a non-empty mcpServers object.",
        importBadEntry: (name: string) => `“${name}” is not a server configuration object.`,
        importAdded: "Added",
        importFailed: (reason: string) => `Failed: ${reason}`,
        tools: "Tools",
        toolsNone: "The server returned no tools.",
        testedResult: "Test result",
        done: "Done",
        unauthorized: "Not authorized",
        authorizationExpired: "Authorization expired",
        authorize: "Authorize",
        cancelAuthorization: "Cancel authorization",
        clearAuthorization: "Clear authorization",
        nameRequired: "A server name is required.",
        openAuthorization: "Open the authorization page",
        actions: (name: string) => `Actions for ${name}`,
        importChoice: "Import JSON",
      },
      web: {
        searchHeading: "Search",
        free: "Free search engines",
        freeHint: "No key needed; used as a fallback.",
        paid: "Paid providers",
        paidHint: "A provider with a key and enabled is tried first.",
        deepseek: "DeepSeek search",
        fetchHeading: "Fetch and cache",
        fetchProvider: "Fetch provider",
        searchCache: "Search cache (seconds)",
        fetchCache: "Fetch cache (seconds)",
        proxy: "Proxy policy",
        proxyHint: "The proxy Web search and fetch use.",
        keysHeading: "Provider keys",
        keysHint: "Keys are write-only: leave one empty to keep the stored key.",
        keySet: "Set",
        keyUnset: "Not set",
        keyPlaceholder: "Paste a new API key",
      },
      memory: {
        heading: "Memory graph",
        help: "Scientific memory keeps the evidence and artifacts a report cites as a graph; the citation buttons in a report read from it. Both reads and writes go through the memory service on this machine.",
        enabled: "Enable scientific memory",
        enabledHint: "When off, nothing is written to or read from memory. Existing data stays.",
      },
      ideaTree: {
        scopeHeading: "Research scope",
        template: "Research template",
        templateHint: "Determines how hypotheses and designs are framed",
        templateGeneral: "General scientific hypothesis",
        templateWater: "Water-treatment materials",
        intensity: "Exploration intensity",
        intensityHint: "Higher intensity explores more directions and uses more time and tokens",
        quick: "Quick",
        standard: "Standard",
        deep: "Deep",
        direction: "Score direction",
        directionHint: "Maximize means higher scores are better; minimize is the opposite",
        maximize: "Maximize",
        minimize: "Minimize",
        maxDepth: "Maximum depth",
        maxDepthHint: "Upper limit on tree levels",
        maxNodes: "Maximum nodes",
        maxNodesHint: "Node limit for the whole tree",
        tokens: "Token limit",
        tokensHint: "Total tokens per research; leave empty for no extra cap",
        noCap: "No extra cap",
        invalidDepth: "Enter a whole number from 1 to 20.",
        invalidNodes: "Enter a whole number from 2 to 10000.",
        invalidTokens: "Enter a whole number of at least 1, or leave it empty for no extra cap.",
        promptsHeading: "Stage prompt overrides",
        designPrompt: "Design stage",
        aggregatorPrompt: "Aggregate stage",
        propagatePrompt: "Insight propagation",
        promptHint: "Leave empty to use the template's built-in prompt",
        promptPlaceholder: "Enter custom prompt",
        promptModeDefault: "Default",
        promptModeCustom: "Custom",
        promptTooLong: "Prompts cannot exceed 1000 characters; shorten this prompt before saving it.",
        save: "Save",
        saving: "Saving…",
        saved: "Saved; it applies to later researches.",
        failed: "Saving failed.",
        unavailable: "The Idea Tree service is not ready yet. Please wait a moment and try again.",
      },
      specialists: {
        all: "All specialists", mine: "My specialists", official: "Official specialists", external: "Custom",
        skillSources: { all: "All skills", mine: "My skills", official: "Official skills", sourceFilter: "Skill source" },
        mcpSources: { all: "All MCP", mine: "My MCP", official: "Official MCP", sourceFilter: "MCP source" },
        sourceFilter: "Specialist source", search: "Search", noResults: "No matching specialists or capabilities.",
        configuration: "Configuration", allCapabilities: "All capabilities", noCapabilities: "No capabilities", configureSkills: "Configure skills", configureMcp: "Configure MCP services",
        skillConfiguration: "Skill configuration", mcpConfiguration: "MCP service configuration", unconfigured: "Not configured",
        promptExamples: "Try asking me (optional)", addExample: "Add prompt example", examplePlaceholder: "Enter a prompt example",
        exampleNumber: (index: number) => `Prompt example ${index}`, exampleTry: "Try in a new conversation; edit before sending",
        try: "Try it", tryDisabled: "Enable this specialist before starting a trial conversation.",
        view: (name: string) => `View specialist "${name}"`, back: "Back", details: "Specialist details",
        created: "Specialist created!", updated: "Specialist saved.", deleted: "Specialist deleted.",
        retry: "Retry", saving: "Saving…",
        emptySpecific: "No skills or MCP services selected: this role will use none.",
        confirm: "Confirm", selectedCount: (count: number) => `${count} selected`,
        unavailableCapability: (id: string) => `Unavailable capability: ${id}`,
        heading: "Specialists",
        add: "Add specialist",
        help: "A specialist is a reusable bundle of instructions and tools that work can be dispatched to.",
        /** The line under the built-in Review Specialist. It says who uses it,
         *  which is the only thing there is to say about it: it cannot be
         *  turned off, so there is no state to describe. */
        reviewerUse: "Used by Auto-review",
        builtIn: "Built-in",
        enabled: "Enabled",
        disabled: "Disabled",
        editTitle: "Edit specialist",
        name: "Name",
        namePlaceholder: "For example, RNA-seq reviewer",
        description: "Description",
        descriptionPlaceholder: "A short description shown in lists",
        instructions: "Instructions",
        instructionsHint: "Define this specialist's role and workflow. Platform tool and permission rules still apply.",
        instructionsPlaceholder: "For example, flag missing values and explain each anomaly.",
        runtime: "Runtime",
        runtimeHint: "An external runtime uses the matching command-line agent.",
        runtimeExternalNote: "The external runtime starts only when work is delegated explicitly with this Specialist's ID; binding it to a session applies its instructions only. This version does not bridge Skills or connectors to the external runtime yet.",
        runtimeNative: "Native",
        model: "Model",
        modelHint: "Leave empty to use the runtime's default model.",
        connectors: "Connectors",
        skills: "Skills",
        none: "Nothing to choose from.",
        capabilities: "Capabilities",
        capabilitiesHint: "The skills and connectors this specialist may use. Anything not chosen here stays invisible and uncallable in its sessions, even when enabled globally.",
        fullAccess: "Use all capabilities",
        defaultTag: "Default",
        fullAccessHint: "Use all of the main agent's skills and connectors, including ones added later. No per-item setup.",
        allAddsOwn: "These are added on top of the Session's own skills and connectors, which are still used.",
        orSpecific: "Choose available capabilities",
        addSkill: "Add skill",
        addConnector: "Add connector",
        noSkills: "No skills added yet.",
        unavailableSkill: (id: string) => `Unavailable skill: ${id}`,
        unavailableCapabilitiesHint: "Some selected skills or MCP servers are unavailable. Remove the unavailable entries before saving.",
        noConnectors: "No connectors added yet.",
        skillsNote: "The skill list starts empty and must be filled in by hand. Skills not listed here are invisible to this specialist, and calls to them are refused.",
        connectorsNote: "The connector list starts empty and must be filled in by hand. Connectors not listed here are invisible to this specialist, and calls to them are refused.",
        pickerTitle: "Add skills and connectors",
        pickerEmptySkills: "No skills to add.",
        pickerEmptyConnectors: "No connectors to add.",
        remove: "Remove",
        addSelected: "Add",
        deleteTitle: (name: string) => `Delete the specialist “${name}”?`,
        deleteBody: (name: string) =>
          `“${name}” can no longer be dispatched to. Results already produced are unaffected.`,
      },
      proxies: {
        defaultHeading: "Global settings",
        default: "Default policy",
        defaultHint: "Used by modules without a separate proxy policy.",
        serversHeading: "Proxy servers",
        empty: "No proxy servers registered yet.",
        add: "Add proxy",
        name: "Name",
        kind: "Kind",
        kindCustom: "Custom URL",
        kindEnvironment: "Environment variables",
        kindSystem: "System settings",
        // Same words as kindEnvironment on purpose: serverLabel drops the repeated
        // "name · kind" caption only while these two strings agree.
        environmentName: "Environment variables",
        url: "Proxy URL",
        credentialsSet: "Credentials set",
        urlHint: "For example http://proxy.example.test:8080",
        urlStored: "Saved; leave blank to keep",
        noUrl: "No URL",
        webHeading: "Web policy",
        web: "Web proxy",
        webHint: "The proxy search and fetch use.",
        mcpHeading: "MCP policy",
        mcpHint: "Each MCP server can pick its own proxy.",
        mcpEmpty: "No MCP servers yet.",
        inherit: "Inherit global default",
        none: "Do not use a proxy",
        // The design marks the built-in routes in the policy list and names the
        // four connection states on each row (issue #2425, PX-V3/PT-T1).
        builtIn: "Built-in",
        statusUntested: "Not tested",
        statusTesting: "Testing connection",
        statusFailed: "Connection failed",
        environmentConfigured: "Configured",
        environmentUnconfigured: "Not configured",
        environmentInvalid: "Invalid",
        environmentSource: (name: string) => `Effective source: ${name}`,
        systemNote: "Environment entries read the process's HTTP(S), ALL_PROXY, and NO_PROXY values; system entries resolve the desktop environment's proxy settings.",
        deleteTitle: (name: string) => `Delete the proxy “${name}”?`,
        deleteBody: (name: string) =>
          `Modules using “${name}” fall back to the global default. Connections already open are unaffected.`,
      },
      hyperbot: {
        heading: "Hyperbot connection",
        managed: "Docker starts the bundled Hyperbot and manages its connection automatically.",
        intro:
          "This build runs on Hyperbot, a headless service you deploy separately. These settings are saved on this machine and read by the local stack; you do not need to set environment variables.",
        unsupported: "These settings apply only when the Hyperbot backend is selected.",
        statusConnected: "Connected",
        statusMissing: "Not configured",
        statusError: "Configuration error",
        source: (source: string) => `Effective source: ${source}`,
        sourceEnv: "environment variables",
        sourceFile: "saved settings",
        sourcePreset: "preinstalled preset",
        missing: (labels: string) => `Still missing: ${labels}`,
        url: "Service URL",
        urlHint: "For example https://hyperbot.example.com. Loopback HTTP is accepted for a service on this machine.",
        token: "Application token",
        tokenHint: "Issued by the Hyperbot service for this application.",
        tokenStored: "Saved; leave blank to keep it",
        tokenAbsent: "Not saved",
        modelRoute: "Model route",
        modelRouteHint: "The route the Hyperbot service uses for this application, for example science-text.",
        model: "Model",
        modelHint: "The ScienceDiscovery model this Hyperbot route runs. Leave blank when a gateway token is set.",
        gatewayToken: "Gateway token (alternative to Model)",
        gatewayTokenHint: "Use the gateway mode when the Hyperbot service calls back through ScienceDiscovery's model gateway.",
        clearToken: "Remove saved token on save",
        clearGatewayToken: "Remove saved gateway token on save",
        gatewayTokenStored: "Saved; leave blank to keep it",
        botId: "Bot ID (optional)",
        botIdHint: "Enables the capabilities already granted to this application's Bot.",
        toolCatalog: "Tool catalog (optional)",
        toolCatalogId: "Catalog ID",
        toolCatalogVersion: "Catalog version",
        toolCatalogHint: "Lets the Hyperbot service call ScienceDiscovery tools.",
        unlimitedModelTurns: "Unlimited model turns (optional)",
        advanced: "Advanced",
        save: "Save",
        saved: "Saved. The next message uses these settings.",
        saveFailed: "Could not save the Hyperbot connection",
        fields: {
          url: "Service URL (SCIENCE_AGENT_HYPERBOT_URL)",
          token: "Application token (SCIENCE_AGENT_HYPERBOT_TOKEN)",
          modelRoute: "Model route (SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE)",
          model: "Model or gateway token (SCIENCE_AGENT_HYPERBOT_MODEL / GATEWAY_TOKEN)",
        },
      },
      usage: {
        range: "Usage period", today: "Today", week: "Last 7 days", month: "Last 30 days", all: "All time",
        refresh: "Refresh", refreshing: "Refreshing…", total: "Total tokens", input: "Input tokens", output: "Output tokens",
        totalColumn: "Total", inputColumn: "Input", outputColumn: "Output", model: "Model", byModel: "Usage by model (tokens)",
        unreported: "Not reported", incomplete: "Only reported usage is included. Actual usage may be higher.",
        empty: "No model usage recorded for this period.", updated: "Updated",
        skeleton: "Loading model usage…",
      },
      migrated: {
        common: {
          working: "Working…",
          saved: "Saved",
          save: "Save",
          cancel: "Cancel",
          edit: "Edit",
          remove: "Delete",
          refresh: "Refresh",
          invalidNumber: "Enter a valid number.",
          advanced: "Advanced settings",
        },
        environments: {
          heading: "Scientific environments",
          machinesHeading: "Execution machines",
          connectionHeading: "Connection and resources",
          overviewHint: "Select a Runner to manage its connection, machine resources and scientific environments.",
          back: "Back to runtime environments",
          skeleton: "Loading runtime environments…",
          runner: "Runner",
          local: "Built-in Runner",
          scope: "These environments are installed on this machine for tasks to execute code.",
          localHint: "The built-in Runner is on the backend host.",
          unavailable: "Connect this Runner above before managing its scientific environments.",
          setup: "Initialization status",
          setupHint: "Whether the environment installer and base environment are ready.",
          initialize: "Initialize environments",
          retry: "Retry initialization",
          states: {
            disabled: "Unavailable",
            failed: "Initialization failed",
            installing: "Initializing",
            "not-configured": "Not initialized",
            ready: "Ready",
          },
          environmentStates: { ready: "Ready", updating: "Updating", failed: "Update failed" },
          catalog: "Environments",
          catalogHint: "Base environments are read-only. Create a custom environment to install additional packages.",
          empty: "No environments are available on this machine yet.",
          base: "Base environment · read-only",
          managed: "Custom environment",
          create: "Create environment",
          creating: "Creating…",
          created: "Created",
          name: "Name",
          language: "Initial language",
          packages: "Packages to install",
          packagesHint: "Enter package names with optional versions, separated by spaces, commas, or newlines.",
          installedPackages: "Installed packages",
          installedPackagesHint: "Packages recorded in the current environment revision, for reference.",
          manager: "Package manager",
          install: "Install",
          revision: "Version",
          noSnapshot: "No package snapshot available.",
          externalAdd: "Add existing environment",
          externalTitle: "Add existing environment",
          externalHint: "Use a venv, conda or standalone Python installation that already exists on this machine. Installs write only when you authorize them; on platforms without a sandbox, code you run in this environment can still write.",
          externalPath: "Interpreter path",
          externalPathHint: "Enter the interpreter's absolute path, for example …/bin/python or …\\Scripts\\python.exe, or the environment root.",
          externalValidate: "Validate",
          externalValidating: "Validating…",
          externalValidationRequired: "Validate the interpreter first.",
          externalVersion: "Python version",
          externalInterpreter: "Interpreter",
          externalPackages: "Installed packages",
          externalNoPackages: "No packages were reported.",
          externalValid: "Available",
          externalWarning: "Available (with a warning)",
          externalInvalid: "Unavailable",
          externalReadOnly: "External · read-only",
          externalUnenforced: "External · read-only not enforced",
          externalStandaloneReadOnly: "External · standalone Python · read-only",
          externalStandaloneAuthorized: "External · standalone Python · installs allowed",
          externalStandaloneUnenforced: "External · standalone Python · read-only not enforced",
          externalUnenforcedNote: "This platform has no sandbox, so code can still write to this environment. \"Allow package installation\" only controls installs started by the platform; turning it off does not stop code from writing files directly.",
          externalDefault: "Default",
          externalUnavailable: "External environments are unavailable",
          externalAuthorize: "Allow package installation",
          externalAuthorized: "External · installs allowed",
          externalAuthorizeTitle: "Allow package installation into this environment?",
          externalAuthorizeBody: "The platform runs pip, package build backends and the post-install inventory directly on your machine, and writes into your environment; it may upgrade, overwrite or conflict with existing packages. Turning it off stops further writes.",
          externalAuthorizeBodyStandalone: "The platform runs pip, package build backends and the post-install inventory directly on your machine, and writes into this standalone Python installation's global site-packages; it may upgrade, overwrite or conflict with existing packages and affect other projects using the same interpreter. Turning it off stops further writes.",
          externalAuthorizeHint: "Off by default; only an explicit authorization lets platform installs write here. On platforms without a sandbox, code you run in this environment can still write.",
          externalSetDefault: "Set as default",
          externalClearDefault: "Clear default",
          externalRemoveTitle: "Remove external environment?",
          externalRemoveBody: "This removes only the record. Your Python environment on disk is not deleted or modified.",
          externalCreate: "Save",
          externalCreating: "Saving…",
          sources: "Global package sources",
          sourcesHint: "Package download sources shared by all Runners for later initialization and installation. Installed packages stay unchanged.",
          conda: "Conda source",
          pip: "Pip source",
          sourceLabels: {
            upstream: "Official upstream",
            tsinghua: "Tsinghua TUNA",
            ustc: "USTC",
            huawei: "Huawei Cloud",
          },
          deleteTitle: "Delete environment?",
          deleteBody: "This deletes this custom environment on the selected machine.",
          details: "Environment details",
        },
        web: {
          help: "Configure web search, fetching and cache for the active backend; JiuwenSwarm uses only its compatible subset.",
          unsupported: "This page currently supports only the JiuwenSwarm backend.",
          hyperbotHeading: "Hyperbot search",
          hyperbotHelp: "Hyperbot uses the DeepSeek key saved here first, then Jina, then the server DeepSeek key.",
          hyperbotGatewayRequired: "The Hyperbot search gateway is disabled. Saved settings take effect when the gateway is enabled.",
          hyperbotFreeHint: "When no DeepSeek or Jina key is configured, Hyperbot tries the enabled free search engines in order.",
          hyperbotRemoveBody: "After you remove the saved key, Hyperbot uses any remaining paid keys, the server key, or the enabled free engines.",
          hyperbotKeyHint: "Save this provider's search key for Hyperbot. Leave it blank to keep your current settings.",
          free: "Free search",
          freeHint: "No key required. Keep an engine enabled to search without paid credentials.",
          paid: "Paid search services",
          paidHint: "Saved keys make services available to JiuwenSwarm paid search. The backend determines attempt order; calls may incur charges.",
          paidNativeHint: "Enabled services with a saved key join search; the backend determines the attempt order. Calls may incur charges.",
          deepseekEnable: "Enable DeepSeek search and fetching",
          deepseekEnableHint: "Configure the DeepSeek API key first; when off, DeepSeek is not used for search or fetching.",
          deepseekDisabled: "DeepSeek is not enabled; saving its key does not turn it on.",
          fetchHeading: "Webpage fetching",
          fetchProvider: "Fetch with",
          fetchDefault: "JiuwenSwarm default",
          fetchNativeDefault: "Jina (default)",
          fetchCost: "Fetching with DeepSeek incurs charges.",
          fetchNativeHint: "Configure the matching API key before fetching with a paid provider; DeepSeek also needs the switch above.",
          fetchUnavailable: "The saved reader has no usable key or is not enabled; configure it above or choose another reader.",
          cacheHeading: "Fetch and cache",
          cacheHint: "Cached results are reused until they expire; 0 disables caching.",
          searchCache: "Search cache (seconds)",
          fetchCache: "Fetch cache (seconds)",
          proxyHeading: "Proxy policy",
          proxyMoved: "Web search and fetch use the proxy policy managed on the Network proxies page.",
          nativeActivation: "Saving applies to later web operations; saved status does not verify service connectivity.",
          keyRequired: "Configure the DeepSeek API key above before using it.",
          deepseekKeyHint: "Saving enables search and shares the key with webpage fetching. Leave blank to keep the saved key.",
          searchInactive: "Search inactive",
          reconfigureToEnable: "Save the key again to enable search.",
          deepseekRemoveBody: "Removing the key disables DeepSeek search and restores the JiuwenSwarm default fetcher.",
          key: "API Key",
          configure: "Configure key",
          configured: "Configured",
          missing: "Not configured",
          keyHint: "Leave blank to keep the saved key. Removal requires separate confirmation.",
          removeTitle: "Remove key?",
          removeBody: "This service will no longer be able to use the removed credential.",
          saved: "Settings saved",
          activation: "Saving attempts to synchronize JiuwenSwarm. Saved status does not verify connectivity or synchronization.",
        },
        proxy: {
          noProxy: "Bypass proxy",
          addBypass: "Add website",
          noProxyHint: "Separate hosts or domains with commas, e.g. localhost,.example.com. Leave blank to use the backend's NO_PROXY.",
          scope: "Proxy settings apply on the backend host.",
          swarmNote: "JiuwenSwarm search and webpage reading use separate network settings and are unaffected here.",
          test: "Test connection",
          testOk: "✓ Connected",
          testFailed: "✕ Connection failed",
          systemTest: "Connection testing is unavailable for system proxies.",
          deleteBody: "A proxy in use cannot be deleted. Change the settings that reference it first.",
          modules: "Module proxies",
          mcp: "MCP services",
          web: "Built-in Web search and reading",
          diagnostics: "Environment variable status",
          nameRequired: "Enter a proxy name.",
          urlRequired: "Enter a complete proxy URL.",
        }
      },
      connection: {
        heading: "Connection",
        help: "Connect to the ScienceDiscovery service on this machine with its local access token. External model API keys belong in Model registry.",
        token: "Local service access token",
        hint: "The token is stored in this browser, not in the service configuration.",
        storage: "Replacing the token reconnects the client with it immediately.",
        missing: "The token cannot be empty.",
      },
      timeouts: {
        heading: "Timeouts",
        help: "An operation is cancelled when it reaches its limit. Set an item to unlimited to remove its timeout.",
        gatewayIdle: "Gateway idle timeout",
        gatewayIdleHint: "How long to wait when a connection sends no new data.",
        gatewayTurn: "Turn timeout",
        gatewayTurnHint: "The longest a single conversational turn may take. When both are set, the turn limit is at least the idle limit; setting either one to unlimited removes the rule.",
        kernelIdle: "Kernel idle timeout",
        kernelIdleHint: "How long a persistent kernel may sit idle before it is reclaimed.",
        permissionWait: "Approval wait timeout",
        permissionWaitHint: "The longest wait for a user's approval. After it runs out the action does not run and the card stays, marked as expired. Set it to unlimited to wait until the user answers.",
        runnerExec: "Execution timeout",
        runnerExecHint: "The longest one code execution in the sandbox may take.",
        seconds: "seconds",
        unlimited: "Unlimited",
        saved: "Saved",
        orderError: "The turn timeout cannot be shorter than the gateway idle timeout. Raise the turn timeout, lower the idle timeout, or set one of them to unlimited.",
      },
      quotas: {
        heading: "Quotas",
        help: "Unlimited removes a byte limit. Output limits truncate retained output; workspace and upload limits restrict writes. Concurrency applies to later runs.",
        subagents: "Concurrent subagents",
        subagentsHint: "How many subagents one run may execute at once (1–10).",
        workspace: "Workspace quota",
        workspaceHint: "The total size of one session's workspace.",
        output: "Output retain limit",
        outputHint: "The stdout and stderr retained for one execution.",
        uploadFile: "Upload file limit",
        uploadFileHint: "The size of each file in an upload.",
        uploadRequest: "Upload request limit",
        uploadRequestHint: "The total size of one upload request.",
        gb: "GB",
      },
      runtime: {
        heading: "Runner",
        captured: "Read at",
        refresh: "Refresh",
        runnerVersion: "Runner version",
        sessionsHeading: "Running sessions",
        sessionsEmpty: "No sessions are running.",
        executionsHeading: "Executions",
        executionsEmpty: "No code is executing.",
        kernelsHeading: "Persistent kernels",
        kernelsEmpty: "No kernels are running.",
        teardown: "End kernel",
      },
      runner: {
        heading: "Runner",
        local: "Local Runner",
        localHelp: "Runs on this machine; nothing to register.",
        remoteHelp: "This machine's connection state, resources, and allowlist.",
        add: "Add remote Runner",
        addHelp: "Register a remote machine and execute on it once it connects.",
        state: "State",
        location: "Location",
        workspaceRoot: "Workspace root",
        missing: "This Runner was not found.",
        versionMismatch: (local?: string, remote?: string) =>
          `Runner versions differ: local ${local ?? "unknown"}, remote ${remote ?? "unknown"}.`,
      },
    },
  },


  workspace: {
    newTab: "New tab",
    artifacts: "Artifacts",
    collapsible: "Workspace",
    groups: {
      task: "Task",
      artifacts: "Artifacts",
      files: "Workspace",
    },
    empty: "No artifacts yet.",
    artifactsLoading: "Loading artifacts...",
    filesEmpty: "No files in the workspace yet.",
    /** The heading over the open Session's group of artifacts. */
    currentSession: "Current session",
    /** The heading of a group whose Session the app has no title for. */
    untitledSession: "Untitled session",
    filesTitle: (count: number) => `Workspace · ${count} ${count === 1 ? "file" : "files"}`,
    filesCount: (count: number) => `${count} ${count === 1 ? "file" : "files"}`,
    sessionRoot: "This session",
    root: "Workspace root",
    justNow: "just now",
    minutesAgo: (minutes: number) => `${minutes} min ago`,
    hoursAgo: (hours: number) => `${hours} h ago`,
    yesterday: "yesterday",
    daysAgo: (days: number) => `${days} d ago`,
    weeksAgo: (weeks: number) => `${weeks} w ago`,
    open: "Open",
    unsupported: "No preview for this type yet.",
    closeTab: "Close tab",
    resize: "Resize panel",
    resizeList: "Resize the list",
    expand: "Expand",
    collapsePanel: "Collapse panel",
    backToGroups: "Back to artifacts and files",
    allArtifacts: "All artifacts",
    download: "Download",
    fullscreen: "Read full screen",
    exitFullscreen: "Exit full screen",
    /** The three type sizes offered in full screen for Markdown and plain
     *  text; the number is the size in CSS pixels. */
    readerFont: "Text size",
    readerFontSize: (size: number) => `Text size ${size} pixels`,
    version: "Version",
    searchArtifacts: "Search artifacts",
    searchFiles: "Search files",
    searchEmpty: "Nothing matches.",
    /** The caption under a table that holds all of the document's rows. */
    tableRows: (count: number) => `${count} ${count === 1 ? "row" : "rows"}`,
    /** The same caption when the panel holds only the head of a larger table. */
    tableRowsShown: (shown: number, total: number) => `Showing the first ${shown} of ${total} rows`,
    /** A column whose first cell named nothing, named by where it sits. */
    tableColumn: (index: number) => `Column ${index}`,
    tableEmpty: "This table has no data.",
    workbookUnreadable: "This workbook could not be read. Download it to open it.",
    worksheets: "worksheets",
    imageAlt: (name: string) => `Preview of ${name}`,
    imageActual: "Show at actual size",
    imageFit: "Fit to the panel",
    pdfFallback: "If the page does not appear, download it:",
    tooLarge: "This file is too large to preview here. Download it to open it.",
    unrenderable: "This build has no preview for this file's format. Download it to open it.",
    sourceTruncated: "This file is long; only the beginning is shown.",
  },

  molstar: {
    loading: "Loading structure…",
    initFailed: "The structure view could not start.",
    viewerAria: (name: string) => `3D structure of ${name}`,
    atoms: (count: number) => `${count} atoms`,
    expand: "Expand to full screen",
    close: "Exit full screen",
    reset: "Reset the view",
    hint: "Drag with the left mouse button to rotate, the right to pan, and scroll to zoom",
    hintShort: "Left-drag rotates · right-drag pans · scroll zooms",
  },

  /** Program evolution: a search that improves itself against a scorecard.
   *
   *  The run card and the full panel share this block; the wording is written
   *  for the panel and shortened for the card, so a run is called the same
   *  thing in both places. */  evolve: {
    /** A provider failure cost the run expansions; the score came from fewer
     *  attempts than planned (#1669). */
    droppedExpansions: (count: number) => `${count} expansion${count === 1 ? "" : "s"} lost to a provider error (HTTP 422) — this score comes from fewer attempts.`,
    droppedExpansionsFailed: (count: number) => `${count} expansion${count === 1 ? "" : "s"} lost to a provider error (HTTP 422).`,
    title: "Program evolution",
    open: "Program evolution",
    moreRuns: (count: number) => `${count} more`,
    fewerRuns: "Show fewer",
    /* The whole card is a button, and what it opens is the task panel in the
       right column rather than an inline expand; the card says so instead of
       drawing a chevron that promises the other thing. */
    openPanel: "Open task panel",
    /* The run card at the foot of the transcript: waiting to start, or how long
       the search has been going. */
    notStarted: "Not started",
    rootRun: "Parent run",
    childRun: (parentId: string) => `Child run · parent ${parentId}`,
    working: "Optimising",
    elapsed: (seconds: number) => {
      const whole = Math.max(0, Math.floor(seconds));
      if (whole < 60) return `${whole}s elapsed`;
      const minutes = Math.floor(whole / 60);
      if (minutes < 60) return `${minutes} min elapsed`;
      const rest = minutes % 60;
      return rest === 0
        ? `${Math.floor(minutes / 60)} h elapsed`
        : `${Math.floor(minutes / 60)} h ${rest} min elapsed`;
    },
    autoPace: "Auto",
    autoPaceTitle: "Started without pausing at checkpoints",

    /* The checkpoint card's own chrome. The title and body are the model's
       words and arrive in the conversation's language already. */
    checkpoint: {
      cancel: "Cancel",
      eyebrow: (step: number, total?: number) => (total === undefined ? `Checkpoint ${step}` : `Checkpoint ${step}/${total}`),
      /* A card nobody is asked to approve is not a checkpoint: it records a step
         that is already done, so it is not called one and carries no badge. */
      stepEyebrow: (step: number, total?: number) => (total === undefined ? `Step ${step}` : `Step ${step}/${total}`),
      /* The band across the top of the card: what this card is waiting for on
         the left, which step it is on the right. */
      headerWaiting: "Checkpoint waiting for you",
      headerAnswered: "Checkpoint answered",
      headerStep: "Step",
      count: (step: number, total?: number) => (total === undefined ? `${step}` : `${step}/${total}`),
      confirm: "Looks right — continue",
      adjust: "Needs a change",
      /* "Needs a change" opens a labelled box inside the card; the confirm
         button stays dark until something is written in it. */
      adjustLabel: "What to change",
      adjustPlaceholder: "Describe the change, e.g. score this step more strictly.",
      /* Every confirmation reading the same left the model unable to tell which
         step it was answering; naming the step in the reply fixes that. */
      confirmReply: (step: number, total?: number) =>
        total === undefined ? `Confirm checkpoint ${step}, continue.` : `Confirm checkpoint ${step}/${total}, continue.`,
      autoContinue: (step: number, total?: number) =>
        total === undefined ? `Continue with step ${step}.` : `Continue with step ${step}/${total}.`,
      /* The other shape of the same stall: no card to continue from, and the
         turn simply ended before the search existed. */
      autoResume: "Finish the remaining checkpoints and call create_evolve_run to start the search. Do not stop before the search starts.",
      /* The same step ending twice is where the client stops carrying: one
         more push would be a paid turn answering a card that was already
         answered. The card says so — nothing else on screen moves. */
      autoStopped: "Auto-continue stopped",
      autoStoppedHint: "This step was already carried forward once, so the client will not push it again. Reply to carry the design on.",
      adjustDraft: "I'd like to change this step: ",
      busy: "This reply is still running; wait for it to finish.",
    },

    /* A stall with no card to carry "Auto-continue stopped": the checkpoint
       arrived as prose, its fence did not parse, or the turn called
       create_evolve_run and no search was created. The conversation stops
       there with nothing to press, so it says the search has not started and
       writes out the sentence that continues it. The button sends exactly the
       sentence the client sends when it can carry the design itself.

       A design started with pauses uses the same block for the same gap: when
       the model wrote the checkpoint as prose there is no card and no confirm
       button, though the design is in fact waiting for the reader. The block
       says only that the card is missing and writes the confirmation sentence
       out; the client never confirms on the reader's behalf. */
    stall: {
      title: "The search has not started",
      stopped: "Auto-continue stopped on this step: it was already carried once, so the client will not push it again.",
      unstarted: "This turn called create_evolve_run, but no search was created.",
      confirmTitle: "This checkpoint has no card",
      confirmDetail: (step: number, total?: number) =>
        (total === undefined ? `The design is waiting for your confirmation: checkpoint ${step} arrived as plain text, with no button to press.`
          : `The design is waiting for your confirmation: checkpoint ${step}/${total} arrived as plain text, with no button to press.`),
      /* A prose checkpoint with a title and a reply instruction but no ask in
         its closing paragraph cannot prove which step is waiting. Naming none
         is the safe sentence: confirming the wrong step is worse than a
         step-free nudge. */
      confirmGenericDetail: "This checkpoint arrived as text without a card; send the sentence below to continue.",
      confirmGenericReply: "Confirm and continue.",
      send: "Send this sentence to continue:",
      action: "Send this sentence",
    },

    create: {
      title: "New evolution run",
      algorithmLabel: "Choose a search algorithm",
      puctName: "PUCT",
      puctTags: ["Refines step by step", "Narrow search space"],
      puctPoints: [
        "PUCT expands the nodes most likely to pay off first",
        "Grows from the root one step at a time, keeping every candidate",
        "Visit counts and rank steer where the search goes next",
        "A single tree keeps refining the candidates it holds",
      ],
      openEvolveName: "OpenEvolve",
      openEvolveTags: ["Wide search space", "Avoids early convergence"],
      openEvolvePoints: [
        "A MAP-Elites grid keeps a diverse set of good candidates",
        "Populations evolve independently and swap elites regularly",
        "Ring migration spreads good designs across populations",
        "Mutations reference the global best and distinct candidates",
      ],
      cdrName: "CDR",
      cdrTags: ["Antibody sequence", "Fixed length"],
      cdrPoints: [
        "Keeps a population of antibody sequences",
        "Proposes point mutations inside the CDR ranges only",
        "Scores each sequence with one OpenDDE fold, then exits",
        "A failed fold or a framework edit does not enter the population",
      ],
      settingsLabel: "Settings",
      confirmLabel: "Pause at each checkpoint",
      confirmHint: "Each checkpoint stops and waits for your confirmation before continuing.",
      autoHint: "Off: the assistant designs and starts the search in one pass. Checkpoints are still shown, but it does not wait for you.",
      taskLabel: "Task",
      taskPlaceholder: "The task to evolve, with its constraints and how it is scored. For example: write a compressor and decompressor for text whose round trip is exactly lossless; the score is how much smaller the output gets.",
      parametersLabel: "Custom evolution parameters",
      parametersHint: "Set a starting value for each field of the program under evolution. The search tries different values for ticked ones; unticked ones always keep their starting value. These are starting values of the evolved program's JSON, not this run's budget: the assistant sets and shows the budget at checkpoint 3, and only reference limits are listed below.",
      /* Windows has no bwrap/seatbelt. There is no switch here, only two
         warnings: a banner under the title so the risk is seen at a glance,
         and an alert that asks again when the search is started. The answer
         travels with this one command (`--allow-direct`); it never becomes a
         setting someone sets once and forgets. */
      unisolatedBannerTitle: "This search runs candidate code without a sandbox",
      unisolatedBannerBody: "This machine has no usable sandbox. Candidates run as you: they can read and write your files, reach the network, and have no CPU or memory limits. You will be asked once more when you click “Fill input”.",
      unisolatedConfirmTitle: "Run candidate code without a sandbox?",
      unisolatedConfirmBody: "The search will execute candidate programs directly: no sandbox, no CPU or memory limits, and access to your files and network. Continue only if you understand those risks and accept them.",
      unisolatedConfirmCancel: "Cancel",
      unisolatedConfirmClose: "Close",
      unisolatedConfirmContinue: "Continue anyway",
      send: "Fill input",
      cancel: "Cancel",
      blockedRunning: "This session is already running; wait for it to finish before starting another.",
      blockedSearch: "This session already has a search running. Open it from its card in the conversation, or wait for it to finish before starting another.",
      blockedArchived: "An archived session cannot start a new run.",
    },

    /* The runtime is not usable. A person on a desktop can only read files and
       click a button, so this names the paths this product actually writes on
       Windows and the actions that actually exist. */
    setup: {
      bannerTitle: "The optimization process is unavailable; results may not be what you expect",
      bannerInstalling: "The optimization process is being prepared; you can fill the design into the input when it finishes",
      bannerAction: "View details",
      title: "The evolution runtime is unavailable",
      introMissing: "This machine has not installed the evolution runtime yet. This message disappears and “Fill input” becomes available once it is installed.",
      introError: "The evolution runtime did not start, or the local service could not authenticate to it.",
      introInstalling: "The evolution runtime is being prepared. This message disappears and “Fill input” becomes available when it finishes.",
      statusLabel: "Reported by the local service",
      whereTitle: "Start with the logs",
      logs: [
        {
          path: "%USERPROFILE%\\.sciencediscovery\\logs\\api.log",
          what: "The local service log; the error at the end names the step the install or start-up stopped at.",
        },
        {
          path: "%USERPROFILE%\\.sciencediscovery\\logs\\evolve.log",
          what: "The evolution engine's own log; read this when the engine starts but is still unusable.",
        },
        {
          path: "%USERPROFILE%\\.sciencediscovery\\evolve",
          what: "The runtime install folder; a missing folder or missing files means the install did not finish.",
        },
        {
          path: "<install folder>\\logs\\shell.log",
          what: "The desktop start-up log, by default in %LOCALAPPDATA%\\Programs\\ScienceDiscovery\\logs; read this when the app cannot reach the local service.",
        },
      ],
      whyTitle: "Common causes",
      whyBody: "First use with no runtime installed; the install was closed midway, or the evolve folder was deleted; a proxy or network failure blocked the download; less than 1 GiB of disk space is free; the deployment does not allow automatic installation.",
      fixTitle: "How to recover",
      fixBody: "Click “Prepare runtime” below to download and install again. If it was installed before and is broken, quit the app, delete %USERPROFILE%\\.sciencediscovery\\evolve, and install again. If it still fails, check the network and disk against the error at the end of api.log, then restart the app and try once more.",
      operator: "This deployment does not allow automatic installation. Ask an administrator to enable program evolution on the server; the status and logs above can be handed over as they are.",
      installing: "Preparing…",
      install: "Prepare runtime",
      close: "Close",
      /** The footer button. Every dialog's × is the plain "Close", so this one
       *  says what it closes instead of repeating it (#1790). */
      closeSheet: "Close runtime setup",
    },

    panel: {
      eyebrow: "Program evolution",
      close: "Close",
      stop: "Stop",
      stopping: "Stopping…",
      /* Between the stop request and the run settling, the card says what is
         still being wound down; otherwise those seconds look like nothing
         happened. Deliberately not a count: `selected` means the parent under
         puct and the new candidate under openevolve, and a discarded proposal
         never emits `expanded`, so the log has no trustworthy in-flight number
         and one would be a promise that never falls. */
      stoppingDetail: "Finishing the in-flight candidates…",
      stopHint: "Candidates found so far remain available after stopping.",
      fullscreen: "Full screen",
      exitFullscreen: "Exit full screen",
      fullTask: "Show the full goal",
    },

    continueRound: {
      title: "Continue from a committed round",
      hint: "Only a synthetic stub task can continue from a fully committed round. Production engines and read-only snapshots can only view history.",
      snapshot: "A read-only snapshot cannot start a continuation.",
      production: "The current production engine can only view history and cannot inherit a committed round.",
      noRound: "This run has no committed round to continue from.",
      continue: "Continue this round",
      continuing: "Continuing…",
      retry: "Retry continue",
      failed: "The continue request failed. The same request id will not create a second child run.",
      parent: (id: string) => `Parent run: ${id}`,
      child: (id: string) => `Child run: ${id}`,
      reused: (items: string) => `Reused: ${items}`,
      recomputed: (items: string) => `Recomputed: ${items}`,
      none: "none",
      nextSource: (reused: string, added: string) =>
        `The next round is built by the server from the committed list: reuse ${reused}, add ${added}.`,
      readFailed: "The latest round could not be read. The previous plan cannot be submitted until it is read again.",
      reload: "Read again",
      recheckCitations: "Recheck citations",
      preview: "Preview authorised evidence",
      previewFailed: "Authorised evidence could not be previewed. Continue can still be submitted separately.",
      retrieval: "Query history while continuing",
      retrievalObject: "Query object",
      retrievalOff: "History query is closed.",
      retrievalElapsed: (ms: number) => `History query time for this request · ${ms} ms`,
      channelCallCount: (count: number) => `${count} ${count === 1 ? "call" : "calls"} in this request`,
      retrievalNative: "Native MMseqs2 and Foldseek are unverified. These results come from a test adapter or an explicit degradation.",
      retrievalNativeVerified: "Native MMseqs2 and Foldseek have completed a search.",
      channelCalled: (name: string, called: string, status: string, hits: number) =>
        `${name} ${called}, status ${status}, verified hits ${hits}`,
      channelStatus: (name: string, status: string, hits: number) =>
        `${name} status ${status}, verified hits ${hits}`,
      calledYes: "called",
      calledNo: "not called",
    },

    status: {
      pending: "Queued",
      running: "Running",
      succeeded: "Succeeded",
      stopped: "Stopped",
      budget_exhausted: "Budget used up",
      failed: "Failed",
    },

    /* A card that says only "Failed" leaves the user unable to tell their own
       goal/evaluator from a service restart. The reason is translated from the
       machine-readable code; an old record with no reason says so plainly. */
    failure: {
      service_restart: "The service restarted and interrupted the search",
      sidecar_disconnected: "Lost the connection to the search process",
      sidecar_unavailable: "The search process is temporarily unavailable",
      search_failed: "The search or its evaluation failed",
      unknown: "No failure reason was recorded",
    },
    retry: "Retry",
    retrying: "Retrying…",
    retryFailed: "Retry failed; try again in a moment",

    metric: {
      best: "Best score",
      baseline: "Baseline",
      test: "Held-out test",
      candidates: "Candidates",
      depth: "Max depth",
    },

    /* The task detail: the right column's 任务 tab. The three handoffs set the
       order — overview, chart, tree and budget — and the node list and the tree
       are two readings of the same candidates. */
    detail: {
      best: "Best",
      valid: "Valid / total",
      generations: "Generations",
      algorithm: "Algorithm",
      engine: "Execution engine",
      tokens: "Token",
      chartTitle: "Live search results",
      locateBest: "Find best",
      bestPath: "Follow the outlined crowns and dashed gold line to the solid crown on the best node",
      cdrTreeHint: "Select a card for details. Use the arrow to toggle children.",
      zoomIn: "Zoom in",
      zoomOut: "Zoom out",
      resetZoom: "Reset zoom",
      treeStages: {
        draft: "Drafting",
        starting: "Starting",
        rfdiffusion: "Structure generation (RFdiffusion)",
        proteinmpnn: "Sequence design (ProteinMPNN)",
        protenix: "Structure prediction (Protenix)",
        screen: "Screening",
      },
      expandAll: "Expand all",
      collapseAll: "Collapse all",
      fitTree: "Fit view",
      toggleBranch: (index: number, count: number, expanded: boolean) =>
        `${expanded ? "Collapse" : "Expand"} ${count} ${count === 1 ? "child" : "children"} of node #${index}`,
      treeTitle: "Search tree",
      nodeList: "Nodes",
      generation: (depth: number) => `Gen ${String(depth).padStart(2, "0")}`,
      bestTag: "Best",
      gate: "Gate",
      gatePassed: "Passed",
      gateFailed: "Failed",
      gateAria: (passed: boolean): string => passed ? "Passed the gate check" : "Failed the gate check",
      populationTag: "Population",
      populationAria: "In the population now",
      budgetTitle: "Budget",
      score: "Score",
      children: "Children",
      source: "Code changes",
      expandSource: "Expand code changes",
      closeInspector: "Close node details",
      closeSource: "Close code changes",
      nodeTitle: (index: number) => `Node #${index}`,
      pendingNode: "Running",
      progressTitle: "This round",
      stages: {
        draft: "Drafting",
        starting: "Submitted",
        rfdiffusion: "RFdiffusion",
        proteinmpnn: "ProteinMPNN",
        protenix: "Protenix",
        screen: "Screening",
      },
      root: "Baseline",
      treeEmpty: "No nodes yet.",
      treeAria: (count: number) => `Search tree with ${count} nodes`,
    },

    chart: {
      title: "Live search results",
      aria: (baseline: string, best: string, candidates: number) =>
        `Score chart: baseline ${baseline}, current best ${best}, ${candidates} candidates.`,
      xAxis: "Expansions",
      best: "Best so far",
      significant: "Scored",
      objective: "Objective score",
      test: "Test",
      failed: "Failed",
      belowBaseline: "Below baseline",
      baseline: "Baseline",
      empty: "No scores to plot yet.",
    },

    inspector: {
      parent: "Parent",
      sequenceChanges: "Substitutions from parent",
      noSequenceChanges: "No substitutions were recorded for this candidate.",
      depth: "Depth",
      loading: "Reading source…",
      unavailable: "Source unavailable (it may have been pruned).",
      unchanged: "Identical to the parent.",
      noParent: "This is the baseline; it has no parent.",
      evaluatedFailure: "Evaluation failed",
      violated: "Constraint violated",
      cancelled: "Not evaluated (search stopped)",
      notEvaluatedShort: "Not evaluated",
      cancelledDetail: "The search stopped before this candidate was evaluated, so it has no score.",
      raw: "Raw message",
      hidden: (count: number) => `${count} unchanged lines folded`,
    },

    budget: {
      tokens: "Tokens",
      elapsed: "Elapsed",
      nodes: "Nodes",
    },

    notice: {
      placeholder: "This run used a placeholder scorecard, not one designed for it.",
    },
  },

  ideaTree: {
    fullscreen: "Full screen",
    exitFullscreen: "Exit full screen",
    heading: "Idea Tree research",
    researchType: "Idea Tree Research",
    empty: "This session has no Idea Tree research yet.",
    unavailable: "The Idea Tree service is not ready yet. Please wait a moment and try again.",
    objective: "Objective",
    legacyCard: "Legacy hypothesis tree",
    legacyHint: "This session's tree comes from an earlier version. It is readable here; the desktop cannot advance it.",
    legacyCount: (nodes: number) => `${nodes} nodes`,
    objectiveExpand: "Show all",
    objectiveCollapse: "Show less",
    retry: "Retry",
    clickRetry: "Click to retry",
    endConfirm: "Ending cannot be undone; the nodes it already grew stay.",
    status: {
      running: "Running",
      pausing: "Pausing",
      paused: "Paused",
      interrupted: "Interrupted",
      completed: "Completed",
      ended: "Ended",
      budget_exhausted: "Ended (budget used up)",
    },
    cardStatus: {
      running: "Processing",
      completed: "Completed",
      failed: "Generation failed",
    },
    panelStatus: {
      running: "Research in progress",
      pausing: "Pausing research",
      paused: "Research paused",
      interrupted: "Research interrupted",
      completed: "Research completed",
      ended: "Research ended",
      budget_exhausted: "Research ended (budget used up)",
    },
    elapsed: (seconds: number, completed: boolean) => {
      const whole = Math.max(0, Math.floor(seconds));
      const prefix = completed ? "Total" : "Elapsed";
      if (whole < 60) return `${prefix} ${whole}s`;
      const minutes = Math.floor(whole / 60);
      const secs = whole % 60;
      if (minutes < 60) {
        if (completed || secs === 0) return `${prefix} ${minutes}m`;
        return `${prefix} ${minutes}m ${secs}s`;
      }
      const hours = Math.floor(minutes / 60);
      const remMins = minutes % 60;
      return remMins === 0 ? `${prefix} ${hours}h` : `${prefix} ${hours}h ${remMins}m`;
    },
    tabs: {
      tree: "Optimization Tree",
      overview: "Task Overview",
    },
    overview: {
      title: "Research Task Overview",
      taskHeading: "Research Task",
    },
    metrics: {
      bestScore: "Best Score",
      recommendedCount: "Recommended",
      validNodes: "Valid / Total",
      depth: "Depth",
      tokens: "Token",
    },
    legend: {
      direction: "Direction",
      candidate: "Candidate",
      recommended: "Recommended",
      normal: "Normal",
      error: "Failed",
      pending: "Pending",
    },
    /** A queued end: the engine is abandoning the in-flight model call; the
     *  settled status is 已结束. */
    ending: "Ending",
    /** The queued stop and the bound it settles within, including the round. */
    pending: {
      pause: (intervalMs: number, round: number, total: number) =>
        `Pausing now: the in-flight model call is abandoned within ${intervalMs} ms (its request may still be billed) · round ${round}/${total}.`,
      end: (intervalMs: number, round: number, total: number) =>
        `Ending now: the in-flight model call is abandoned within ${intervalMs} ms (its request may still be billed) · round ${round}/${total}.`,
    },
    role: {
      ideate: "Ideating directions and improvements",
      select_directions: "Selecting research directions",
      design: "Designing candidates",
      aggregate: "Aggregating assessments",
      propagate: "Summarizing findings",
      complete: "Completed",
    },
    round: (round: number) => `Round ${round}`,
    batch: (done: number, total: number) => `${done}/${total} this round`,
    tokens: (tokens: number) => `${tokens} tokens`,
    tokensUnknown: "Token usage not reported",
    reason: (reason: string) => ideaResearchStageReason(reason) ?? reason,
    /** The engine's own sentence, shown under the localized summary when that
     *  summary replaces a stage failure; otherwise the summary is already the
     *  raw reason and there is nothing secondary to add. */
    reasonDetail: (reason: string) => ideaResearchStageReason(reason) === undefined ? undefined : reason,
    budgetExhausted: (used: number | null, limit: number | null) => {
      const spent = used === null ? "used tokens were not reported" : `${used} tokens used`;
      const cap = limit === null ? "no limit set" : `limit ${limit} tokens`;
      return `The token budget is used up and the research has ended (${spent}, ${cap}). To keep exploring, raise the token limit and start a new research.`;
    },
    roundBudgetSpent: (round: number, maxRounds: number) =>
      `The round budget is used up (${round} of ${maxRounds} rounds, with no pending batch). To keep exploring, start a new research.`,
    pause: "Pause",
    resume: "Continue",
    end: "End",
    open: "Open the task panel",
    create: {
      title: "Start an Idea Tree research",
      hint: "It runs in the background; open its card to see the tree, the nodes and the controls.",
      taskLabel: "Research task",
      taskPlaceholder: "One sentence on the question and its acceptance bounds",
      settingsToggle: "Settings",
      settingsHint: "Off uses the stored defaults.",
      start: "Start research",
      starting: "Starting…",
      cancel: "Cancel",
      failed: "Starting failed.",
      unavailable: "The Idea Tree service is not ready yet. Please wait a moment and try again.",
    },
    detail: {
      title: "Node detail",
      close: "Close node detail",
      tree: "Hypothesis tree",
      empty: "This research tree has no nodes yet.",
      unavailable: "Unavailable",
      none: "None",
      notPruned: "Not pruned",
      recommended: "Recommended",
      retryTag: "Retry",
      pendingHint: "Pending, queued...",
      runningHint: "Processing, generating candidate...",
      failedBanner: (reason?: string | null) => reason ? `Generation failed: ${reason}` : "Generation failed",
      zoom: {
        aria: "Canvas zoom",
        in: "Zoom in",
        out: "Zoom out",
        fit: "Fit width",
      },
      statusLabel: "Status",
      nodeTypeLabel: "Node type",
      searchLabel: "Exploration status",
      score: "Score",
      priority: "Priority",
      design: "Design",
      aggregate: "Summary",
      assessments: "Assessments",
      insight: "Insight",
      pruneReason: "Prune reason",
      artifacts: "Artifacts",
      stageStatus: {
        done: "Completed",
        none: "None",
        running: "Processing",
        artifactsRunning: "Generating artifacts",
        insightRunning: "Generating insights",
      },
      status: {
        pending: "Pending",
        running: "Processing",
        done: "Completed",
        needs_retry: "Failed",
        failed: "Failed",
      },
      search: {
        active: "Available for further exploration",
        pruned: "Pruned",
        queued: "Queued",
        evaluating: "Evaluating...",
      },
      kind: {
        direction: "Direction",
        candidate: "Candidate",
      },
    },
  },
  runFailure: {
    title: "Run failed",
    contentFilterTitle: "Model provider filtered the response",
    contentFilter: "The request reached the model service, but the provider marked the response as content-filtered and returned no usable answer. Open the technical details for the request ID and contact the provider to confirm the cause. A passing connection check does not certify a complete conversation.",
    titles: {
      timeout: "Run timed out",
      "rate-limited": "Model request limit reached",
      "semantic-error": "Unexpected run error",
      "server-error": "Model service error",
      "stream-dropped": "Model stream stopped",
      "stream-unreadable": "Model response unreadable",
      "transport-error": "Model connection failed",
      unauthorized: "Model authentication failed",
      "content-policy": "Content may contain sensitive information",
      "invalid-tool-call": "Invalid tool call",
      "model-credential-missing": "Model has no API key",
      "hyperbot-unconfigured": "Hyperbot is not configured",
    },
    timeout: "The run timed out and was terminated. Retry, or check the relevant timeout in System settings.",
    timeoutNoticeTitle: "Timeout notice",
    timeoutNotice: "A timeout was reported. Open the technical details to identify the affected operation and check the relevant timeout setting.",
    timeoutTitles: {
      gateway_idle: "Run timed out",
      gateway_turn: "Run timed out",
      permission_wait: "Permission wait timed out",
      runner_exec: "Tool execution timed out",
      kernel_idle: "Kernel idle timeout",
    },
    timeouts: {
      gateway_idle: (seconds: number) => `The Agent made no progress for ${seconds} ${seconds === 1 ? "second" : "seconds"}, so the run was terminated. Retry, or increase the Agent idle timeout in System settings.`,
      gateway_turn: (seconds: number) => `The Agent turn exceeded ${seconds} ${seconds === 1 ? "second" : "seconds"}, so the run was terminated. Split the task and retry, or increase the turn timeout in System settings.`,
      permission_wait: (seconds: number) => `The permission request was not handled within ${seconds} ${seconds === 1 ? "second" : "seconds"}, so the run was terminated. Retry and respond to permission requests promptly, or increase the permission wait timeout in System settings.`,
      runner_exec: (seconds: number) => `Tool execution exceeded ${seconds} ${seconds === 1 ? "second" : "seconds"}. Reduce the work per execution and retry, or increase the execution timeout in System settings.`,
      kernel_idle: (seconds: number) => `The kernel was idle for ${seconds} ${seconds === 1 ? "second" : "seconds"}. Retry, or increase the kernel idle timeout in System settings.`,
    },
    "rate-limited": "The model service is limiting requests because a request or usage limit was reached. The run has stopped. Retry later; if this persists, check the provider's limits and available quota.",
    // The backend uses semantic-error as a catch-all; do not assert a cause.
    "semantic-error": "An unexpected issue prevented the task from completing. Retry; if this persists, open the technical details to investigate.",
    "server-error": "The model service returned a server error and the run has stopped. Retry later; if this persists, check the service status or switch models.",
    "stream-dropped": "The model stream stopped before it produced a result, so the run did not finish. Retry; if this persists, open the technical details and include the request ID in your report.",
    "stream-unreadable": "The model's response could not be read, so the run did not finish. Retry; if this persists, try another model.",
    "transport-error": "The model service could not be reached and the run has stopped. Check your network, proxy settings and model service URL, then retry.",
    unauthorized: "The model service rejected the credentials and the run has stopped. Check the API key and access permissions in System settings' model registry, then retry. If you use the HUAWEI ID credits model, sign in again from the account page first.",
    "content-policy": "The model service's content safety review rejected this request (error code 403): the request may contain sensitive information. The run has stopped. Edit or remove the content and send it again.",
    "invalid-tool-call": "The model's tool call arguments could not be parsed. That call was not executed and the run has stopped. Retry; if this persists, switch models.",
    "model-credential-missing": "This model has no saved API key, so the run cannot start. Add one in Settings › Models and try again.",
    "hyperbot-unconfigured": "This build runs on Hyperbot, but its connection is incomplete, so the message could not run. Open Settings › Hyperbot connection, fill in the missing fields and send the message again.",
    unknown: "The task stopped before it could finish. Retry; if it fails again, open the technical details to investigate.",
    retry: "Retry this turn",
    /** The card's settings control: the button is named after its destination,
     *  not given a sentence of its own. */
    openSettings: (label: string) => `Open Settings › ${label}`,
    retryBlockedRunning: "A run is in progress; retry when it ends.",
    retryBlockedReadOnly: "This transcript is read-only, so a message cannot be sent again.",
    retryBlockedNoModel: "No model is available; add one in Settings and retry.",
    /** The English wording of the class token the backend appends to a fixed upstream
     *  string (`model stream <class>`). Same arrangement as `toolDiagnostics`: the
     *  producer writes a stable token, the renderer re-generates the sentence in the
     *  active language. It states what the gateway recorded, not a root cause. */
    streamCause: {
      "stream-dropped": "The gateway recorded the most recent model stream stopping partway through.",
      "stream-unreadable": "The gateway recorded the most recent unreadable model response.",
    },
    technicalDetails: "Technical details",
  },

  /** The stable diagnostics a Runner, the sandbox egress gateway or a proxy
   *  client writes into a tool result (#1382). The English dictionary keeps
   *  the producers' original wording, so an English UI reads exactly what it
   *  read before; the tool-result renderer re-generates the sentence through
   *  whichever dictionary is active. */
  toolDiagnostics: {
    timeout: (label: string, timeoutMs: number) => `${label} timed out after ${timeoutMs} ms`,
    networkDisabled: "sandbox network access is disabled for this execution",
    networkDisabledPolicy: "sandbox network access is disabled for this execution, so the DNS-style failure is the sandbox policy blocking outbound access, not a DNS problem. If the command needs network access, call request_sandbox_network with the exact hosts it requires and retry in a new run_shell call with the returned network_authorization_id.",
    domainNotAllowed: (host: string, port: number) =>
      `${host}:${port} is not in the sandbox network allowed domains`,
    ipLiteral: (host: string) =>
      `${host} is an IP address; sandbox network access allows domain names only`,
    privateAddress: (host: string) =>
      `${host} is a private address; enable private network access to allow it`,
    privateResolution: (host: string) =>
      `${host} resolves only to private or loopback addresses; enable private network access to allow it`,
    resolveFailed: (host: string, detail: string) => `${host} could not be resolved: ${detail}`,
    unreachable: (target: string) =>
      `Sandbox network access could not reach ${target} through this deployment's outbound route`,
    absoluteForm: "Sandbox network access expects absolute-form proxy requests",
    cannotForward: (protocol: string) => `Sandbox network access cannot forward ${protocol} without CONNECT`,
    tunnelFailed: (status: string) => `Tunnel connection failed: ${status}`,
  },

  errors: {
    generic: "Something went wrong",
    sessionCreate: "Could not create the session",
    noStream: "The response has no readable stream",
    modelUnavailable: "Selected model deleted; choose another",
    modelSignInRequired: "Sign in with HUAWEI ID to use the credits model",
    modelRequired: "No model is available yet. Configure one in Settings.",
    rename: "Rename failed",
    /** The Session twin of the sentence below: messages, run records,
     *  workspace files and tool outputs go; the Project's artifact and version
     *  records do not, because `deleteSession` never filters them. */
    deleteWarning: (title: string) =>
      `Deleting "${title}" is permanent: its messages, run records, workspace files and tool outputs go with it.`,
    typeToConfirm: (name: string) => `Type the project name "${name}" to confirm`,
    archivedBanner: "This session is archived and read-only. Restore it to send messages and run again.",
    archivedRestore: "Restore",
    archivedRestoring: "Restoring…",
    archivedBackToSessions: "Back to session management",
    archivedComposer: "An archived session cannot send messages. Restore it to continue.",
    draftNotSent: "The message was not sent: the conversation changed, and the text already in the composer was left untouched.",
    archiveBlockedByRun: "This session still has an unfinished run (running, waiting for approval, or queued). Wait for it to finish or stop before archiving, restoring, or moving.",
    moveBlockedByRun: "This session still has an unfinished run (running, waiting for approval, or queued). Wait for it to finish or stop before moving it.",
    moveBlockedReadOnly: "A read-only snapshot cannot be moved to another project.",
    moveBlockedArchived: "An archived session cannot be moved. Restore it first.",
    moveBlockedExternal: "Projects with an external workspace folder do not support moving sessions yet.",
    moveNoTargets: "There is no other project to move this session to.",
    archiveTearsDownKernel: "Archiving stops the scientific kernels it is running, and memory not yet on disk does not come back with it.",
    deleteProjectWarning: (name: string) =>
      `Deleting the project "${name}" also removes its sessions, their workspaces and their artifacts, and cannot be undone.`,
  },

  status: {
    localOnline: "Local runtime · Online",
    localDegraded: "Local runtime · Degraded",
    localOffline: "Local runtime · Offline",
  },

  feedback: {
    entry: "Feedback",
    dialogTitle: "Send feedback",
    selectPlaceholder: "Select one",
    requiredHint: "Frequency and impact are required",
    close: "Close",
    tab: {
      compose: "Compose",
      history: "My feedback",
    },
    kind: {
      label: "Type",
      bug: "Report a problem",
      idea: "Suggest an idea",
      other: "Other",
    },
    body: {
      label: "Description",
      placeholder: "Describe what happened or your idea (10–2000 characters)",
      counter: (count: number, max: number) => `${count}/${max}`,
      tooShort: (min: number) => `Please write at least ${min} characters`,
    },
    contact: {
      label: "Contact (optional)",
      placeholder: "Email or GitHub username",
      invalid: "This does not look like an email or GitHub username",
    },
    reproducibility: {
      label: "Frequency",
      always: "Always",
      sometimes: "Sometimes",
      once: "Once",
    },
    impact: {
      label: "Impact",
      blocker: "Unusable",
      major: "Slows down my work",
      minor: "Affects the experience",
    },
    diagnostics: {
      label: "Attach diagnostics",
      preview: "Preview what will be sent",
      none: "No diagnostics available for this feedback",
    },
    images: {
      label: "Screenshots (optional)",
      add: "Upload image",
      limit: (max: number) => `Up to ${max} images`,
      remove: "Remove screenshot",
      preparing: "Processing images…",
      truncated: (max: number, skipped: number) => `Only the first ${max} screenshots were attached; ${skipped} skipped.`,
      privacy: "Screenshots are visible to anyone with repository access; hide sensitive information first.",
      error: {
        type: "Only PNG, JPEG or WebP images are supported.",
        size: "This image is still too large after compression.",
        decode: "This image could not be read.",
      },
    },
    submit: "Submit",
    submitting: "Submitting…",
    success: {
      title: "Thank you",
      note: "Here is your receipt. We use it to update you on progress.",
      copyReceipt: "Copy receipt",
      copied: "Copied",
      done: "Done",
    },
    failure: {
      network: "Could not reach the feedback service. Your draft is kept.",
      timeout: "The request timed out. Your draft is kept.",
      forbidden: "The service rejected this request.",
      rateLimited: "You submitted too quickly. Please wait a bit and try again.",
      duplicate: "This feedback was already submitted.",
      tooLarge: "The message is too long. Shorten it and try again.",
      unavailable: "The service is temporarily unavailable. Please try again later.",
      invalid: "Some fields need attention.",
      fieldsTitle: "What needs attention",
      kept: "Your draft is kept; you can copy it or open a GitHub issue instead.",
      copyAll: "Copy everything",
      openIssue: "Open GitHub issue instead",
    },
    back: "Back",
    followUp: {
      title: "Add details",
      receiptLabel: "Receipt",
      label: "Additional details",
      placeholder: "Reproduction steps, logs or screenshots you want to add…",
      banner: (receipt: string) => `This will be added to ${receipt}; it does not create a new report.`,
      submit: "Send details",
      submitting: "Sending…",
      successTitle: "Details sent",
      successNote: "They were appended to the same report, so the maintainer sees them together.",
      done: "Done",
      notFound: "This report no longer exists; it may have been removed.",
      processing: "This follow-up is still being submitted; refresh in a moment.",
      unverified: "The follow-up may already be submitted; refresh before retrying, do not resend it.",
    },
    history: {
      empty: "No feedback submitted yet",
      delete: "Delete",
      followUp: "Add details",
      refresh: "Refresh progress",
      result: "Result",
      notes: "Updates",
      notesExpand: "Show full text",
      notesCollapse: "Show less",
      notesTruncated: "Earlier updates are on GitHub",
      issue: "View progress on GitHub",
      status: {
        submitted: "Submitted",
        received: "Received",
        "in-progress": "In progress",
        resolved: "Completed",
        declined: "Not planned",
        closed: "Closed",
        checking: "Checking…",
        failed: "Could not check",
        noRecord: "No record",
      },
    },
    pii: {
      warning: (kinds: string) => `This looks like it may contain personal information (${kinds}). Please remove it or confirm it is safe to send.`,
      confirm: "I confirm this is safe to send",
      phone: "phone number",
      idCard: "ID number",
      email: "email",
    },
  },

  /** The session header's background-task entry and its compact popover. */
  backgroundTasks: {
    title: "Background tasks",
    entry: (count: number) => `${count} background ${count === 1 ? "task" : "tasks"}`,
    entryAria: (count: number) => `${count} background ${count === 1 ? "task" : "tasks"}`,
    open: "View background tasks",
    activeGroup: (count: number) => `Active · ${count}`,
    endedGroup: (count: number) => `Ended · ${count}`,
    clear: "Clear",
    showMore: (count: number) => `Show ${count} more`,
    showLess: "Show less",
    exitCode: (code: number) => `exit code: ${code}`,
    empty: "No background tasks",
    kind: {
      evolve: "Evolve search",
      idea: "Idea Tree research",
      execution: "Background command",
    },
    status: {
      running: "Running",
      paused: "Paused",
      blocked: "Needs confirmation",
      completed: "Completed",
      failed: "Failed",
      stopped: "Stopped",
      interrupted: "Interrupted",
    },
    duration: (hours: number, minutes: number, seconds: number) => {
      const pad = (value: number) => String(value).padStart(2, "0");
      if (hours > 0) return `${hours} h ${pad(minutes)} min ${pad(seconds)} s`;
      if (minutes > 0) return `${minutes} min ${pad(seconds)} s`;
      return `${seconds} s`;
    },
    actions: {
      stop: "Stop",
      stopAria: (title: string) => `Stop ${title}`,
      confirmStop: "Confirm stop",
      stopping: "Stopping…",
      cancel: "Cancel",
      confirmTitle: (title: string) => `Stop ${title}?`,
      confirmBody: "Stopping ends this background task immediately; remaining work will not continue.",
      confirmAria: (title: string) => `Confirm stopping ${title}`,
      expand: "Expand details",
      collapse: "Collapse details",
      failed: "Action failed. Try again.",
    },
    detail: {
      title: "Title",
      status: "Status",
      kind: "Kind",
      startedAt: "Started",
      finishedAt: "Finished",
      elapsed: "Elapsed",
      target: "Target",
      id: "Task ID",
      summary: "Summary",
      progress: "Progress",
      copy: "Copy details",
      valueMissing: "—",
    },
    progress: {
      currentOf: (current: number, total: number) => `${current} / ${total}`,
      percent: (percent: number) => `${percent}%`,
    },
    notice: {
      title: "Background task notice",
      fallback: "Background task finished",
      finished: "A background task finished; the Agent will report the result.",
    },
  },
  automation: {
    rail: "Automation",
    title: "Scheduled tasks",
    subtitle: "Run a prompt in a session on a schedule; every firing starts one model turn.",
    back: "Back to session",
    noSession: "Open a session before managing its scheduled tasks.",
    sessionContext: (title: string) => `Current session: ${title}`,
    sessionUntitled: "Untitled session",
    loading: "Loading scheduled tasks…",
    emptyTitle: "No scheduled tasks yet",
    emptyHint: "A task fires automatically once created; creating or editing asks you to save explicitly.",
    newTask: "New scheduled task",
    refresh: "Refresh",
    listTitle: "Tasks",
    editorTitleNew: "New scheduled task",
    editorTitleEdit: "Edit scheduled task",
    tabs: { rules: "Rules", history: "Run history" },
    fields: {
      title: "Automation task name",
      titlePlaceholder: "e.g. Remind me every 5 minutes",
      prompt: "Automation task content",
      promptPlaceholder: "The prompt to send to the Agent when the task fires",
      target: "Run location",
      relatedSession: "Linked session",
      linkedSession: "Linked session",
      runTime: "Run time",
      repeat: "Repeat",
      timingKind: "Repeat",
      interval: "Repeat interval",
      intervalCycle: "Repeat cycle",
      time: "Time",
      weekday: "Day",
      cron: "Cron expression",
      cronPlaceholder: "e.g. */5 * * * *",
      timezone: "Timezone",
      timezonePlaceholder: "e.g. Asia/Shanghai",
      rrule: "RRULE",
      rrulePlaceholder: "DTSTART:20260101T090000Z\nRRULE:FREQ=DAILY",
    },
    timingKind: { every: "Fixed interval", after: "One delayed run", cron: "Cron expression", rrule: "RRULE", interval: "Interval", daily: "Daily", weekly: "Weekly" },
    targetMode: { related: "Linked session", independent: "Separate session" },
    weekday: { "0": "Sun", "1": "Mon", "2": "Tue", "3": "Wed", "4": "Thu", "5": "Fri", "6": "Sat" },
    units: { minutes: "minutes", hours: "hours", days: "days" },
    state: { active: "Active", paused: "Paused", ended: "Ended" },
    target: { this_session: "Current linked session", new_once: "New session on first run", new: "New session on every run" },
    repeatChoice: { everyMinutes: "Every N minutes", everyHours: "Every hour", everyDays: "Every N days", daily: "Daily", weekly: "Weekly", cron: "Cron expression" },
    deliveryState: { delivered: "Delivered", failed: "Failed" },
    timing: {
      every: (interval: string) => `Every ${interval}`,
      after: (interval: string) => `Once after ${interval}`,
      cron: (expression: string, timezone: string) => `Cron ${expression} (${timezone})`,
      rrule: (rrule: string) => `RRULE ${rrule}`,
      daily: (time: string) => `Daily ${time}`,
      weekly: (day: string, time: string) => `Every ${day} ${time}`,
    },
    interval: {
      seconds: (value: number) => `${value}s`,
      minutes: (value: number) => `${value} min`,
      hours: (value: number) => `${value} h`,
      days: (value: number) => `${value} d`,
    },
    lastDelivery: { never: "Never ran", delivered: "Last delivery succeeded", failed: "Last delivery failed" },
    nextRun: (time: string) => `Next run: ${time}`,
    nextRunRelative: (time: string, relative: string) => relative ? `Next run ${time} (in ${relative})` : `Next run ${time}`,
    nextRelative: {
      seconds: (value: number) => `${value}s`,
      minutes: (value: number) => `${value} min`,
      hours: (value: number) => `${value} h`,
    },
    nextRunNone: "No next run",
    lastRun: (label: string) => `Last result: ${label}`,
    actions: {
      edit: "Edit",
      pause: "Pause",
      resume: "Resume",
      delete: "Delete",
      deleteConfirm: (title: string) => `Press again to delete "${title}"`,
      saving: "Saving…",
      save: "Save changes",
      create: "Create task",
      creating: "Creating…",
      cancel: "Discard",
      close: "Close",
      backToList: "Back to list",
      more: "More actions",
      decrease: "Decrease",
      increase: "Increase",
    },
    unavailableTitle: "Task details",
    unavailableBody: "This task is unavailable; it may have been deleted.",
    card: {
      open: "Open",
      openLabel: (title: string) => `Open "${title}"`,
      deleted: "Deleted",
    },
    trigger: {
      explanation: "This notice triggered this reply.",
    },
    history: {
      title: "Run history",
      empty: "No runs yet",
      loading: "Loading run history…",
      dueAt: "Scheduled",
      deliveredAt: "Delivered",
      state: "Result",
      target: "Run location",
      error: "Error",
    },
    errors: {
      load: "Could not load scheduled tasks",
      save: "Could not save scheduled task",
      delete: "Could not delete scheduled task",
      pause: "Could not pause scheduled task",
      resume: "Could not resume scheduled task",
      history: "Could not load run history",
      titleRequired: "Enter a task name",
      promptRequired: "Enter the task prompt",
      intervalRequired: "Enter an interval greater than zero",
      cronRequired: "Enter a cron expression",
      timezoneRequired: "Enter a timezone",
      rruleRequired: "Enter an RRULE rule",
      timeRequired: "Enter a valid time (HH:MM)",
    },
  },
};
