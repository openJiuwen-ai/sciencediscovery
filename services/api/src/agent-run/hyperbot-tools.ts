// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type { HostToolSpec } from "@hyperbot/contracts";
import { DurableContextStore } from "@sciencediscovery/context";
import type { AgentEvent, AgentHistoryMessage } from "@sciencediscovery/orchestration";
import { toolDeferral, type ToolSpec } from "@sciencediscovery/tools";
import { workspaceRulesForTool } from "@sciencediscovery/workspace";

import { composeSystemPrompt, formatRunContract, createToolRegistry, startPluginScope, type NativeAgentOptions } from "../native-agent/index.js";
import { stateProvider, type ExternalAgentTrajectory } from "./external-agent-trajectory.js";
import { waitForRecording } from "./recording-wait.js";
import { RejectedCreationHints } from "./rejected-creation-hints.js";
import { ToolDispositionLedger, classifyNativeDisposition, classifyToolDisposition } from "./tool-disposition.js";

/** Hyperbot rejects a description over this length. */
const DESCRIPTION_LIMIT = 5_000;
const projectArtifactReadTool = "read_project_artifact";

/** Track native Skill pages without copying their bodies into a second loader. */
export class NativeSkillReads {
  private readonly seen = new Set<string>();
  private readonly pages = new Map<string, { name: string; offset: number }>();
  private readonly roots = new Map<string, string>();

  constructor(private readonly loaded: (name: string) => void) {}

  start(id: string, tool: string | undefined, args: Record<string, unknown>): void {
    if (tool === "read_skill" && args.path === undefined && typeof args.name === "string" && args.name && !this.seen.has(id)) {
      this.roots.set(id, args.name);
    }
  }

  observe(id: string, tool: string | undefined, args: Record<string, unknown>, output: string, status?: string): void {
    if (this.seen.has(id) || (tool !== "read_skill" && tool !== "read_tool_result")) return;
    this.seen.add(id);
    this.roots.delete(id);
    let receipt: Record<string, unknown> | undefined;
    try {
      const value: unknown = JSON.parse(output);
      if (value && typeof value === "object" && !Array.isArray(value)) receipt = value as Record<string, unknown>;
    } catch { /* Inline native Skill bodies are plain Markdown. */ }
    const failed = status !== undefined && status !== "complete"
      || receipt?.status === "error" || receipt?.status === "failed" || receipt?.ok === false || receipt?.error !== undefined
      || output.includes("[Hyperbot read receipt: read failed.") || !output.trim();
    if (tool === "read_skill") {
      // Reading an attached script/resource does not load the Skill instructions.
      if (args.path !== undefined || typeof args.name !== "string" || !args.name || failed) return;
      if (receipt?.status === "partial") {
        if (typeof receipt.result_id === "string" && typeof receipt.text === "string"
          && receipt.text && Number.isSafeInteger(receipt.next_offset) && Number(receipt.next_offset) > 0) {
          this.pages.set(receipt.result_id, { name: args.name, offset: Number(receipt.next_offset) });
        }
        return;
      }
      this.complete(args.name);
      return;
    }
    if (typeof args.result_id !== "string") return;
    const page = this.pages.get(args.result_id);
    if (!page || args.offset !== page.offset) return;
    // An unavailable/expired receipt must not strand the task behind a gate.
    if (failed || !receipt || receipt.result_id !== args.result_id || typeof receipt.text !== "string" || !receipt.text) {
      this.pages.delete(args.result_id);
      return;
    }
    if (receipt.next_offset === null) this.complete(page.name);
    else if (Number.isSafeInteger(receipt.next_offset) && Number(receipt.next_offset) > page.offset) {
      page.offset = Number(receipt.next_offset);
    } else this.pages.delete(args.result_id);
  }

  private complete(name: string): void {
    for (const [id, page] of this.pages) if (page.name === name) this.pages.delete(id);
    for (const [id, skill] of this.roots) if (skill === name) this.roots.delete(id);
    this.loaded(name);
  }

  allows(tool: string): boolean {
    return !this.pages.size && !this.roots.size
      || ["read_tool_result", "tool_search", "execution_status", "execution_logs", "execution_cancel"].includes(tool);
  }

  continuation(): string | undefined {
    if (!this.pages.size && !this.roots.size) return undefined;
    // A first page still awaiting its read_skill reply has no result_id to
    // continue with. Left out, the list reads as "nothing pending" while other
    // work is being refused.
    const requests = [
      ...[...this.roots].map(([, name]) => ({ name, waiting_for: "read_skill" })),
      ...[...this.pages].map(([result_id, page]) => ({ name: page.name, result_id, offset: page.offset })),
    ];
    return `Skill instructions are incomplete. Wait for any pending read_skill reply, then continue with native read_tool_result until next_offset is null before other work. Do not reload the first page. Pending reads: ${JSON.stringify(requests)}`;
  }
}

/**
 * Append a tool's own rules to its description, stopping before Hyperbot's
 * 5000-character description limit. A rule that would overflow is skipped whole.
 */
export function describeWithRules(description: string, rules: readonly string[]): string {
  let text = description;
  for (const rule of rules) {
    const next = `${text}\n\n${rule}`;
    if (next.length > DESCRIPTION_LIMIT) continue;
    text = next;
  }
  return text;
}


/** Drop host invitations to load Skill bodies via the sandbox tree.
 *
 * Hyperbot stages Skills for native `read_skill` / `search_skills`. Leaving
 * `$SCIENCEDISCOVERY_SKILLS_DIR` / `SKILL.md` read hints in tool prose makes the
 * model `cat` or `read_file` the package instead of calling `read_skill`.
 */
function scrubSkillFilesystemInvites(text: string): string {
  return text
    .replace(/\bUse run_shell with scriptPath to execute an existing workspace or Skill package Bash script without rewriting it; run Python and R scripts through command with an explicit interpreter \(for example command="python analysis\.py"\)\./g,
      "Use run_shell with scriptPath to execute an existing workspace Bash script without rewriting it; run Python and R scripts through command with an explicit interpreter (for example command=\"python analysis.py\").")
    .replace(/\s*Skill scripts may use \$SCIENCEDISCOVERY_SKILLS_DIR\./g, "")
    .replace(
      /If a skill matches, read its exact <package_path>\/SKILL\.md with read_file\. read_skill\(skillId\) remains a compatibility fallback for the same frozen instructions\./g,
      "If a skill matches, call Hyperbot's read_skill with name=<skill name>.",
    );
}

/** What a model is told when it finds a connector it may not use yet. */
export function unconnectedConnectorNotice(sourceId: string, name: string): string {
  return `Connector "${sourceId}" is not connected, so ${name} did not run. Call mcp_readiness with action="wait" and sourceIds=["${sourceId}"] to show the user the authorization card, or tell the user which access is missing. Never claim this tool returned results.`;
}

/**
 * Rejecting a deferred tool the model never saw, but handing over the schema with
 * the rejection. A search would only have produced this same text one request
 * later; disclosing it here is what the execution gate was waiting for, so the
 * retry runs instead of being rejected twice.
 *
 * `schemaBytes` is measured on the schema alone, not on the whole message, so a
 * reader can tell how much of the disclosure was actual schema.
 */
export function deferredSchemaDisclosure(spec: { description: string; name: string; parameters: unknown }) {
  const schema = JSON.stringify({ description: spec.description, name: spec.name, parameters: spec.parameters });
  return {
    schemaBytes: Buffer.byteLength(schema, "utf8"),
    content: [
      `Error: Tool '${spec.name}' is deferred and had not been promoted yet.`,
      "Its schema is included below, so retrying the same call with matching arguments runs it without a tool_search.",
      "",
      schema,
    ].join("\n"),
  };
}

/**
 * Enabled-but-unauthorized connectors: searchable, never runnable.
 *
 * A source the user enabled but never authorized still declares its tools in its
 * manifest. Submitting them as deferred placeholders lets the model discover the
 * connector and ask for access, instead of silently working around the gap or
 * inventing a result. A mounted tool always wins over its placeholder.
 */
function connectorPlaceholders(options: NativeAgentOptions, mounted: ReadonlyArray<{ name: string }>) {
  const mountedNames = new Set(mounted.map((spec) => spec.name));
  const sources = new Map<string, string>();
  const specs: Array<ToolSpec & { discover?: true }> = [];
  for (const tool of options.mcpReadiness?.omitted?.() ?? []) {
    if (mountedNames.has(tool.name) || sources.has(tool.name)) continue;
    sources.set(tool.name, tool.sourceId);
    const notice = unconnectedConnectorNotice(tool.sourceId, tool.name);
    const room = DESCRIPTION_LIMIT - notice.length - 2;
    const base = tool.description.length > room ? `${tool.description.slice(0, Math.max(0, room - 1))}…` : tool.description;
    specs.push({ name: tool.name, description: `${base}\n\n${notice}`, parameters: tool.parameters, discover: true });
  }
  return { specs, sources };
}

export async function prepareHyperbotTools(
  options: NativeAgentOptions, signal: AbortSignal, emit: (event: AgentEvent) => void,
  trajectory?: ExternalAgentTrajectory,
  nativeWebTools?: ReadonlySet<string>,
  /** Whether the model was offered this tool in any model request of the run.
   *  Absent in fixed mode, which cannot see the model requests. */
  isModelVisible?: (name: string) => boolean,
) {
  const durable = new DurableContextStore({ history: options.gatewayHistory,
    ...(options.runContract ? { runContract: options.runContract } : {}),
    skills: options.skills ?? [] });
  // Hyperbot runs native read_skill itself, so its calls never reach the SD
  // registry. Share the set create_skill's guard reads with both the registry
  // and the skill plugin; mark a load only after its native pages are complete.
  const loadedSkillIds = options.loadedSkillIds ?? new Set<string>();
  const hyperbotOptions: NativeAgentOptions = { ...options, projectArtifactReadTool, compactFixedPrompt: true };
  const hyperbotDeferTool = toolDeferral(hyperbotOptions.eagerToolNames);
  const plugins = await startPluginScope({ ...hyperbotOptions, loadedSkillIds }, durable, signal, undefined, hyperbotDeferTool);
  /** One disposition per proposed model call for this run (#2468 A10-01). */
  const dispositions = new ToolDispositionLedger();
  /** Creation targets refused before dispatch, for a narrow later hint (#2468 A9-04). */
  const rejectedCreations = new RejectedCreationHints();
  try {
    const nativePageReader = Boolean(options.webFetch && nativeWebTools?.has("fetch_webpage"));
    const nativeSearch = nativeWebTools?.has("web_search");
    // Mirror the page reader: only a native grant replaces the host tool, so a
    // Bot without native web_search (or a failed grant read) still submits the
    // product web_search the Session enabled.
    const registry = createToolRegistry({
      ...hyperbotOptions, loadedSkillIds, restrictSkillPackageReads: true,
      webSearch: nativeSearch ? undefined : hyperbotOptions.webSearch, ...(nativePageReader && { webFetch: undefined }),
    }, plugins, durable, {
      deferTool: hyperbotDeferTool,
      onProgress: (call, chunk) => emit({ type: "tool_execution_progress", toolCallId: call.id, toolName: call.name, chunk }),
    });
    // Hyperbot's agent-native-skills plugin already offers read_skill. Submitting
    // SD's host read_skill / read_skill_resource under the same names makes
    // ToolRegistry throw "Duplicate scoped tool" and would steal native calls.
    const hostedSkillTools = new Set(["read_skill", "read_skill_resource"]);
    // Drop SD <available_skills> and built-in specialist prose from
    // protectedInstructions: Hyperbot stages Skills for native read_skill /
    // search_skills, and task.specialistId is the canonical specialist index.
    const catalog = registry.catalogSpecs().filter((tool) => !hostedSkillTools.has(tool.name)).map((tool) => {
      if ((tool.name === "run_shell" || tool.name === "read_file") && typeof tool.description === "string") {
        const description = scrubSkillFilesystemInvites(tool.description);
        if (description !== tool.description) return { ...tool, description };
      }
      // A native page reader removes the host web_fetch, so the submitted
      // web_search description must name the tool the model is actually offered.
      if (tool.name === "web_search" && nativePageReader && typeof tool.description === "string") {
        const description = tool.description.replace(/\bweb_fetch\b/g, "fetch_webpage");
        if (description !== tool.description) return { ...tool, description };
      }
      if (tool.name !== "task" || typeof tool.description !== "string") return tool;
      // Non-compact task prose can carry an "Available specialists: …" block;
      // compact mode keeps the specialist and workflow ids in the schema and
      // loads the full catalog on demand through list_specialists.
      const description = tool.description.replace(
        /\s*Choose specialistId by semantic match against specialist descriptions\. Set specialistId so the specialist's instructions, skills, and connectors are applied\. Available specialists: [\s\S]*$/,
        " Choose specialistId from the specialistId parameter; that field lists each specialist's description, skills, and connectors.",
      );
      return description === tool.description ? tool : { ...tool, description };
    });
    // Mounted connectors follow the shared discovery policy; unready connectors
    // are submitted as searchable placeholders below instead.
    const mounted = catalog;
    const placeholders = connectorPlaceholders(options, mounted);
    const submittedCatalog = [...mounted, ...placeholders.specs];
    // A tool the model was never offered must not run. Keeping it unpromoted lets
    // the registry answer with its standard discovery guidance instead.
    const deferredNames = new Set(submittedCatalog.filter((spec) => spec.discover).map((spec) => spec.name));
    const eagerNames = new Set(submittedCatalog.filter((spec) => !spec.discover).map((spec) => spec.name));
    // The system prompt is fixed at submission, so a deferred tool's rules are
    // carried by its own description and reach the model when it is discovered.
    // A placeholder already ends with its own guidance; rules would only bloat it.
    const submitted: HostToolSpec[] = [...mounted.map((spec) => {
      const withRules = spec.discover
        ? { ...spec, description: describeWithRules(spec.description, workspaceRulesForTool(spec.name, eagerNames, options.githubShell?.execution?.sandbox === "none" || options.unsandboxedExecution)
          .map(rule => rule.replace(/\bread_artifact\b/g, projectArtifactReadTool))) }
        : spec;
      if ((withRules.name === "run_shell" || withRules.name === "read_file") && typeof withRules.description === "string") {
        const description = scrubSkillFilesystemInvites(withRules.description);
        return description === withRules.description ? withRules : { ...withRules, description };
      }
      return withRules;
    }), ...placeholders.specs].map(({ parameters, ...spec }) => {
      if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) {
        throw new Error(`Invalid Hyperbot tool schema for ${spec.name}`);
      }
      return { ...spec, parameters: parameters as Record<string, unknown> };
    });
    const promptSections = registry.promptSections("executor", deferredNames);
    trajectory?.useStateProviders({
      providers: [
        stateProvider("context.durable", () => durable.snapshot()),
        stateProvider("tools", () => ({ snapshot: registry.snapshot(), promptSections, specs: submitted })),
        // The ledger leaves memory with the run's own state (#2468 F1): a
        // proposed call's disposition is part of what the export carries.
        stateProvider("tools.dispositions", () => ({ counts: dispositions.counts(), records: dispositions.snapshot() })),
        ...plugins.contributions.flatMap((item) => item.stateProviders),
      ], scope: options.sessionId, signal,
    });
    const names = new Set(submittedCatalog.map(({ name }) => name));
    const { systemPrompt: workspacePrompt } = composeSystemPrompt(
      { ...hyperbotOptions, runContract: undefined, specialists: undefined, disclosedToolNames: eagerNames },
      names,
      [],
      promptSections,
    );
    const skillPrompt = scrubSkillFilesystemInvites(workspacePrompt
      .replace(/\bread_skill\(skillId\)/g, "read_skill with name=<skill name>")
      .replace(/\bread_skill_resource\b/g, "read_skill again with the same name and a resource path"));
    // Only a native tool reports its result through a read_tool_result receipt.
    const nativeResultTools = [
      ...(nativePageReader ? ["fetch_webpage"] : []),
      ...(nativeSearch ? ["web_search"] : []),
      "read_tool_result",
    ].join(", ");
    const systemPrompt = [
      nativePageReader ? skillPrompt.replace(/\bweb_fetch\b/g, "fetch_webpage") : skillPrompt,
      "When the request requires file access, code execution, or checking a live source, use the matching tool before reporting the result. If it is absent from the current tool list, use Hyperbot's tool_search with a short English action and object, select:tool_name for an exact name, or list:all to browse Hyperbot's catalog. Retry an empty or irrelevant search with a narrower query. Call the matching tool by its original name.",
      nativeSearch && "Use Hyperbot's web_search for public web searches. A routine lookup belongs in the main conversation. Delegate only when the request actually needs independent research or parallel work. If results could refer to different people or entities, summarize the ambiguity or ask for a distinguishing detail.",
      nativePageReader && "Use fetch_webpage for public page text. When a page is unavailable, try another public source or report the gap.",
      `Load Skill instructions only with Hyperbot's read_skill (name=<skill name>). Use search_skills when you need to discover a name. For attached resources, call read_skill again with the same name and that path. Never load a Skill via ${names.has("run_shell") ? "read_file, run_shell, cat" : "read_file or cat"}, or $SCIENCEDISCOVERY_SKILLS_DIR/…/SKILL.md — those paths are not the Skill loader. Do not call a host read_skill or read_skill_resource tool.`,
      "Use read_tool_result only when a response explicitly supplies a result_id and a non-null next_offset. Copy the result_id and pass next_offset as offset.",
      eagerNames.has(projectArtifactReadTool)
        ? `Use ${projectArtifactReadTool} for ScienceDiscovery Project artifact IDs and versions, including artifacts declared by a subagent. Use Hyperbot's read_artifact for native task attachment IDs.`
        : "Discover the ScienceDiscovery Project artifact reader with tool_search for Project artifact IDs and versions, including artifacts declared by a subagent. Use Hyperbot's read_artifact for native task attachment IDs.",
      "After fetch_webpage returns status partial, continue that same result with read_tool_result instead of fetching the URL again. Each fetch receipt reports remainingPages: when it is low (for example 2 or fewer), stop opening new pages and synthesize from the sources already read. After retrieval_budget_exhausted, stop fetching and use the sources already read. If fetch_webpage returns retryable:false, do not repeat that URL; try web_search for the title/DOI and an accessible copy, or another official/preprint source. State the evidence gap only if none works; do not claim the page was read.",
      "A page you read with fetch_webpage is a WebPage even when its URL is a DOI or publisher link: pass source_webpage_link to the evidence declaration tool (discover it with tool_search first). source_paper_link only resolves a Paper already in the graph (for example from a literature connector); otherwise it returns source_paper_not_found.",
      "Keep later turns cache-friendly: prefer paged reads (offset/limit, read_tool_result, execution log cursors) over dumping whole files or full stdout into chat; write large working data to workspace files and return paths/summaries; do not re-read the same artifact or report for verification when a short excerpt or checksum already confirms it.",
      names.has("task")
        ? "Use the platform task tool to delegate and collect results."
        : "Delegation is unavailable in this run.",
      names.has("read_tool_output") && `For a ScienceDiscovery host tool-output ref (tool-output-<16 hex>), use read_tool_output. Hyperbot native tool results (${nativeResultTools}) are read with read_tool_result using result_id and next_offset; never pass their IDs to read_tool_output.`,
    ].filter(Boolean).join("\n\n");
    // Mirror JiuwenSwarm's systemPromptTail: keep protectedInstructions / tools[] stable
    // across turns; the per-turn run contract is a trailing segment (appended to input).
    const systemPromptTail = options.runContract ? formatRunContract(options.runContract) : undefined;
    const transcript: AgentHistoryMessage[] = [];
    // Seed from the Session's ledger: a disclosure an earlier run already paid
    // for must not be paid again, even though this run builds a fresh registry.
    const agentId = options.versioning?.agentId ?? "";
    /** Deferred tools whose schema this Session already handed to the model. */
    const disclosed = new Set(options.toolDisclosure?.disclosed(agentId) ?? []);
    const nativeSkillReads = new NativeSkillReads(name => loadedSkillIds.add(name));
    return {
      nativeSkillReads,
      catalog: submitted, transcript, systemPrompt, ...(systemPromptTail ? { systemPromptTail } : {}),
      /** The deferred catalog this run submitted, for the run's model-input
       *  measurements. Native skill tools are left out: Hyperbot owns them. */
      deferredNames: () => new Set(deferredNames),
      /** Deferred tools a rejection already handed to the model. They execute
       *  without ever entering `tools`, so the metrics count them apart. */
      disclosedNames: () => new Set(disclosed),
      /** Every proposed call this run answered, with where it stopped. */
      dispositions: () => dispositions.snapshot(),
      dispositionCounts: () => dispositions.counts(),
      /** Record a call Hyperbot ran natively (tool_search, read_skill, a Worker
       *  denial), which never reaches this bridge (#2468 F1). */
      recordNativeCall: (entry: { callId: string; tool: string; status: string }) =>
        dispositions.record(classifyNativeDisposition(entry)),
      /** A Worker-side Deny of a creation call carries its arguments here, so a
       *  later ENOENT of that path can still cite the refusal (#2468 F4). */
      recordNativeRejection: (entry: { name: string; parameters: Record<string, unknown> }) =>
        rejectedCreations.noteRejection(entry),
      skillCount: options.skills?.length ?? 0,
      async execute(call: { callId: string; modelToolCallId: string; name: string; parameters: Record<string, unknown> }) {
        signal.throwIfAborted();
        if (!names.has(call.name)) throw new Error("Hyperbot requested a tool outside the execution catalog");
        const continuation = nativeSkillReads.continuation();
        if (continuation && !nativeSkillReads.allows(call.name)) {
          emit({ type: "tool_execution_start", toolCallId: call.callId, toolName: call.name, args: call.parameters });
          transcript.push({ role: "assistant", content: "", tool_calls: [{
            id: call.callId, type: "function", function: { name: call.name, arguments: JSON.stringify(call.parameters) },
          }] }, { role: "tool", tool_call_id: call.callId, name: call.name, content: continuation });
          emit({ type: "tool_execution_end", toolCallId: call.callId, toolName: call.name, isError: true,
            result: { content: [{ type: "text", text: continuation }], details: { incompleteSkill: true } } });
          return { ok: false, content: continuation };
        }
        const unconnected = placeholders.sources.get(call.name);
        if (unconnected) {
          // The connector is discoverable but not authorized: answer with the step
          // that authorizes it instead of running anything or failing opaquely.
          const content = unconnectedConnectorNotice(unconnected, call.name);
          // A connector the user never authorized is a permission refusal that
          // never dispatched; the ledger keeps it apart from a tool failure.
          const refusal = classifyToolDisposition({ callId: call.modelToolCallId, tool: call.name, isError: true,
            details: { error: { code: "PERMISSION_DENIED", dispatched: false, message: content, phase: "permission" } } });
          dispositions.record(refusal);
          emit({ type: "tool_execution_start", toolCallId: call.callId, toolName: call.name, args: call.parameters });
          transcript.push({ role: "assistant", content: "", tool_calls: [{
            id: call.callId, type: "function", function: { name: call.name, arguments: JSON.stringify(call.parameters) },
          }] }, { role: "tool", tool_call_id: call.callId, name: call.name, content });
          emit({ type: "tool_execution_end", toolCallId: call.callId, toolName: call.name, isError: true,
            result: { content: [{ type: "text", text: content }],
              details: { connector: unconnected, connected: false, disposition: refusal.disposition } } });
          return { ok: false, content };
        }
        // A deferred tool the model was never offered: reject once, with the schema
        // attached. That disclosure is what the gate was waiting for, so the retry
        // runs — and the model never has to guess a tool_search query.
        if (deferredNames.has(call.name) && isModelVisible && !isModelVisible(call.name) && !disclosed.has(call.name)) {
          disclosed.add(call.name);
          options.toolDisclosure?.record(agentId, call.name);
          const { content, schemaBytes } = deferredSchemaDisclosure(submitted.find((item) => item.name === call.name)
            ?? { description: "", name: call.name, parameters: {} });
          const disclosure = classifyToolDisposition({ callId: call.modelToolCallId, tool: call.name, isError: true,
            details: { error: { code: "DEFERRED_TOOL_NOT_PROMOTED", dispatched: false, message: content, phase: "validation" } } });
          dispositions.record(disclosure);
          emit({ type: "tool_schema_disclosed", toolCallId: call.callId, toolName: call.name, schemaBytes });
          emit({ type: "tool_execution_start", toolCallId: call.callId, toolName: call.name, args: call.parameters });
          transcript.push({ role: "assistant", content: "", tool_calls: [{
            id: call.callId, type: "function", function: { name: call.name, arguments: JSON.stringify(call.parameters) },
          }] }, { role: "tool", tool_call_id: call.callId, name: call.name, content });
          emit({ type: "tool_execution_end", toolCallId: call.callId, toolName: call.name, isError: true,
            result: { content: [{ type: "text", text: content }], details: { deferred: true, disposition: disclosure.disposition } } });
          return { ok: false, content };
        }
        if (!deferredNames.has(call.name) || !isModelVisible || isModelVisible(call.name) || disclosed.has(call.name)) {
          registry.promoteTools([call.name]);
        }
        emit({ type: "tool_execution_start", toolCallId: call.callId, toolName: call.name, args: call.parameters });
        const result = await registry.execute({ id: call.callId, name: call.name, args: call.parameters }, signal);
        // One disposition per proposed call, keyed by the model's call ID. It
        // rides along with the tool's own details, so the ordinary trace gains
        // the admission fact without a second tool record or a second usage
        // event (#2468 A10-01).
        const disposition = classifyToolDisposition({
          callId: call.modelToolCallId, tool: call.name, isError: result.isError, details: result.details,
        });
        dispositions.record(disposition);
        // A creation refused before dispatch — by validation or by a human/policy
        // denial — is exactly what a later ENOENT may cite (#2468 A9-04, F4).
        if (disposition.disposition === "validation_rejected" || disposition.disposition === "permission_rejected") {
          rejectedCreations.noteRejection({ name: call.name, parameters: call.parameters });
        }
        // A later read of a creation target this request already refused keeps
        // the true ENOENT and adds only the known admission fact (#2468 A9-04).
        const causalHint = result.isError
          ? rejectedCreations.explain({ name: call.name, parameters: call.parameters }, result.content)
          : undefined;
        const resultContent = causalHint ? `${result.content}\n${causalHint}` : result.content;
        const observedDetails = result.details !== null && typeof result.details === "object" && !Array.isArray(result.details)
          ? { ...(result.details as Record<string, unknown>), disposition: disposition.disposition,
            ...(causalHint ? { causalHint: "prior_creation_rejected_before_dispatch" } : {}) }
          : (result.details === undefined ? { disposition: disposition.disposition }
            : { disposition: disposition.disposition, result: result.details });
        if (trajectory) {
          const recorded = trajectory.observe({ call: { id: call.modelToolCallId, name: call.name, args: call.parameters },
            content: resultContent, details: observedDetails, isError: result.isError })
            .catch(() => console.warn("[hyperbot-agent] could not record the tool observation"));
          await waitForRecording(recorded, signal).catch(() => undefined);
        }
        const message = causalHint
          ? { ...result.message, content: `${String(result.message.content ?? result.content)}\n${causalHint}` }
          : result.message;
        transcript.push({ role: "assistant", content: "", tool_calls: [{
          id: call.callId, type: "function", function: { name: call.name, arguments: JSON.stringify(call.parameters) },
        }] }, message);
        emit({ type: "tool_execution_end", toolCallId: call.callId, toolName: call.name, isError: result.isError,
          result: { content: [{ type: "text", text: resultContent }], details: observedDetails } });
        return { ok: !result.isError, content: resultContent };
      },
      dispose: () => plugins.dispose(),
    };
  } catch (error) {
    await plugins.dispose();
    throw error;
  }
}
