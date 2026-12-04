// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createHash } from "node:crypto";
import { ArtifactPublicationError } from "@sciencediscovery/workspace";
import { classifyScientificArtifact } from "@sciencediscovery/schema";
import type { AgentTool } from "@sciencediscovery/tools";
import type { RuntimeToolCall } from "@sciencediscovery/runtime-core";
import { Type } from "typebox";
import { readFile, mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Value } from "typebox/value";

const dimensions = ["accuracy", "completeness", "robustness", "relevance", "methodology", "critical_reflection"] as const;
export type EvaluationScores = Record<typeof dimensions[number], number>;
export function resultEvaluationVerdict(input: {
  source_reliability: "RELIABLE" | "PARTIALLY_RELIABLE" | "UNRELIABLE";
  dimension_scores: EvaluationScores;
  hallucination_detected?: boolean;
  risk_items: Array<{ severity: "H" | "M" | "L" }>;
}): "ACCEPT_AND_PROCEED" | "CONDITIONAL" | "REVISE_AND_RETRY" {
  const scores = dimensions.map(key => input.dimension_scores[key]);
  if (scores.some(score => !Number.isFinite(score) || score < 0 || score > 10)) throw new Error("Scores must be finite numbers from 0 to 10");
  if (input.hallucination_detected || input.source_reliability !== "RELIABLE" || scores.some(score => score < 5)) return "REVISE_AND_RETRY";
  const mean = scores.reduce((sum, score) => sum + score, 0) / scores.length;
  if (mean < 6 || (mean < 8 && input.risk_items.length >= 3)) return "REVISE_AND_RETRY";
  return mean >= 8 && input.risk_items.length < 3 ? "ACCEPT_AND_PROCEED" : "CONDITIONAL";
}

/** Validate recognized structured evaluator reports before their version is created. */
export function assertEvaluationArtifact(body: string): void {
  let value: unknown;
  try { value = JSON.parse(body); }
  catch {
    if (!body.includes('"dimension_scores"') || !body.includes('"source_reliability"')) return;
    throw new ArtifactPublicationError({ code: "ARTIFACT_EVALUATION_INVALID", retryable: true,
      message: "The structured result evaluation is malformed JSON.", guidance: "Use evaluate_result and save its computed assessment before retrying publication." });
  }
  const evaluation = record(value);
  if (!evaluation || !("dimension_scores" in evaluation) || !("source_reliability" in evaluation)) return;
  const input = { dimension_scores: evaluation.dimension_scores, source_reliability: evaluation.source_reliability,
    risk_items: evaluation.risk_items ?? [], ...(evaluation.hallucination_detected !== undefined ? { hallucination_detected: evaluation.hallucination_detected } : {}) };
  const statuses = record(evaluation.dimension_status);
  if (!Value.Check(evaluationParameters, input) || evaluation.verdict !== resultEvaluationVerdict(input)
    || (statuses && dimensions.some(key => statuses[key] !== (input.dimension_scores[key] >= 5 ? "PASS" : "FAIL")))) {
    throw new ArtifactPublicationError({ code: "ARTIFACT_EVALUATION_INVALID", retryable: true,
      message: "The evaluation verdict does not match its source reliability, dimension scores and risks.",
      guidance: "Recompute with evaluate_result; any failing dimension or unreliable source requires REVISE_AND_RETRY. Publish the returned assessment." });
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function canonical(value: unknown, ancestors = new WeakSet<object>(), depth = 0): unknown {
  if (depth > 32) throw new Error("Tool arguments exceed the task-contract depth budget");
  if (value === null || typeof value !== "object") return value;
  if (ancestors.has(value)) throw new Error("Task-contract arguments must not contain cycles");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map(item => canonical(item, ancestors, depth + 1));
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(record(value)?.[key], ancestors, depth + 1)]));
  } finally { ancestors.delete(value); }
}
export function operationIdentity(tool: string, args: unknown): string {
  return createHash("sha256").update(JSON.stringify([tool, canonical(args)])).digest("hex");
}
function executionIdentity(call: RuntimeToolCall): string {
  const cwd = typeof call.args.cwd === "string" ? call.args.cwd.trim().replace(/^\.\//u, "").replace(/\/+$/u, "") || "." : ".";
  const scriptPath = typeof call.args.scriptPath === "string" ? call.args.scriptPath.replace(/^\.\//u, "") : undefined;
  return operationIdentity(call.name, { command: call.args.command, scriptPath, runner_id: call.args.runner_id ?? "local", cwd });
}
function path(value: string): string {
  const normalized = value.trim().replace(/\\/gu, "/").replace(/^\.\//u, "");
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/u.test(normalized)
    || normalized.split("/").some(part => !part || part === "." || part === "..") || /[\x00-\x1f]/u.test(normalized)) {
    throw new Error("A deliverable must be a safe workspace-relative path");
  }
  return normalized;
}
const mutating = /^(?:run_shell|run_direct_shell|task|declare_artifact|create_skill|propose_skill_library_update|publish_skill_library_update|environment_(?:create|delete|install|uninstall)|create_evolve_|evolve(?:_|$))/u;
const workflowSkill = /(?:^|[-_ ])(?:swarm|team|orchestrat\w*|evol\w*|skill[-_ ]?creat\w*)(?:$|[-_ ])/iu;
export function workflowForCall(call: Pick<RuntimeToolCall, "name" | "args">): string | undefined {
  if (call.name === "task" || /^(?:create|launch|run)_?(?:swarm|team|subagent)/u.test(call.name)) return "delegation";
  if (/^(?:(?:create|start|launch|run)_.*evol|evolve(?:_|$))/iu.test(call.name)) return "evolution";
  if (/^(?:create_skill|propose_skill_library_update|publish_skill_library_update)$/u.test(call.name)) return "skill-authoring";
  return undefined;
}

const contractParameters = Type.Object({
  artifacts: Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), { maxItems: 50 }),
  required_calls: Type.Array(Type.Object({ tool: Type.String({ minLength: 1, maxLength: 200 }), arguments: Type.Record(Type.String(), Type.Unknown()) }), { maxItems: 50 }),
}, { additionalProperties: false });
const evaluationParameters = Type.Object({
  hallucination_detected: Type.Optional(Type.Boolean()),
  source_reliability: Type.Union([Type.Literal("RELIABLE"), Type.Literal("PARTIALLY_RELIABLE"), Type.Literal("UNRELIABLE")]),
  dimension_scores: Type.Object({
    accuracy: Type.Number({ minimum: 0, maximum: 10 }), completeness: Type.Number({ minimum: 0, maximum: 10 }),
    robustness: Type.Number({ minimum: 0, maximum: 10 }), relevance: Type.Number({ minimum: 0, maximum: 10 }),
    methodology: Type.Number({ minimum: 0, maximum: 10 }), critical_reflection: Type.Number({ minimum: 0, maximum: 10 }),
  }, { additionalProperties: false }),
  risk_items: Type.Array(Type.Object({ item: Type.String({ maxLength: 1000 }), severity: Type.Union([Type.Literal("H"), Type.Literal("M"), Type.Literal("L")]) }), { maxItems: 50 }),
}, { additionalProperties: false });

const policyStateSchema = Type.Object({
  initialized: Type.Boolean(), artifacts: Type.Array(Type.String(), { maxItems: 200 }),
  required: Type.Array(Type.Tuple([Type.String(), Type.Object({ tool: Type.String(), succeeded: Type.Boolean() })]), { maxItems: 200 }),
  networkBlocks: Type.Array(Type.Tuple([Type.String(), Type.Array(Type.String())]), { maxItems: 1000 }),
  pendingExecutions: Type.Array(Type.Tuple([Type.String(), Type.String()]), { maxItems: 1000 }),
  outstanding: Type.Array(Type.Tuple([Type.String(), Type.String()]), { maxItems: 1000 }),
  traceCalls: Type.Integer({ minimum: 0, maximum: 33 }),
  planInUse: Type.Optional(Type.Boolean()), planNeedsUpdate: Type.Optional(Type.Boolean()),
  loaded: Type.Array(Type.String(), { maxItems: 1000 }), evaluationRequired: Type.Boolean(), evaluationRecorded: Type.Boolean(),
}, { additionalProperties: false });

export interface ConstraintFailure { code: string; message: string; feedback: string }
export interface ConstraintPolicyOptions {
  artifacts?: readonly string[];
  operations?: readonly { tool: string; fingerprint: string }[];
  statePath?: string;
  reviewer?: boolean;
  /** Explicit tool allowlists may omit metadata tools; retain host-owned requirements without broadening them. */
  requireManifest?: boolean;
  authorizeWorkflow?: (workflow: string, callId: string, signal?: AbortSignal) => Promise<void>;
  checkArtifacts?: (paths: string[]) => Promise<ConstraintFailure | undefined>;
}

/** Run-owned facts. Tool errors are recoverable; only declared obligations block completion. */
export class RunConstraintPolicy {
  private initialized = false;
  private readonly artifacts = new Set<string>();
  private readonly required = new Map<string, { tool: string; succeeded: boolean }>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly loaded = new Set<string>();
  private readonly knownNodes = new Set<string>();
  private readonly networkBlocks = new Map<string, readonly string[]>();
  private readonly networkAuthorizations = new Map<string, readonly string[]>();
  private evaluationRequired = false;
  private evaluationRecorded = false;
  private traceCalls = 0;
  private planInUse = false;
  private planNeedsUpdate = false;
  private readonly pendingExecutions = new Map<string, string>();
  private readonly outstanding = new Map<string, string>();
  private readonly ready: Promise<void>;
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly options: ConstraintPolicyOptions) {
    for (const value of options.artifacts ?? []) this.artifacts.add(path(value));
    for (const operation of options.operations ?? []) {
      if (!/^[a-f0-9]{64}$/u.test(operation.fingerprint) || !operation.tool) throw new Error("Invalid required operation fingerprint");
      this.required.set(operation.fingerprint, { tool: operation.tool, succeeded: false });
    }
    this.ready = this.restore();
    // Initialization failures belong to this run, never an unhandled process rejection.
    void this.ready.catch(() => undefined);
  }

  readonly tools: AgentTool[] = [{
    name: "register_task_requirements", label: "Task requirements",
    description: "Before execution, delegation or artifact publication, register the files and exact tool calls required to fulfil this task. Requirements are additive and cannot be silently removed. Use empty arrays for a task with no required files/calls. Register exact calls only when that exact operation is mandatory; omit exploratory or replaceable probes. Required calls are satisfied only by observed successful results; a successful identical retry counts. Do not include credentials in arguments.",
    parameters: contractParameters,
    execute: async (_id, input) => {
      await this.ready;
      if (!Value.Check(contractParameters, input)) throw new Error("Invalid task requirements");
      // Validate the whole replacement before applying any state.
      const paths = input.artifacts.map(path);
      const calls = input.required_calls.map(call => ({ key: operationIdentity(call.tool, call.arguments), tool: call.tool }));
      if (new Set([...this.artifacts, ...paths]).size > 200 || new Set([...this.required.keys(), ...calls.map(call => call.key)]).size > 200) throw new Error("Task requirement budget exceeded");
      paths.forEach(value => this.artifacts.add(value));
      calls.forEach(call => { if (!this.required.has(call.key)) this.required.set(call.key, { tool: call.tool, succeeded: false }); });
      this.initialized = true;
      await this.persist();
      return { content: [{ type: "text", text: JSON.stringify({ registered: true, artifacts: [...this.artifacts], requiredCalls: this.required.size }) }] };
    },
  }, {
    name: "evaluate_result", label: "Result evaluation", deferred: true,
    routing: { keywords: ["result-evaluator", "evaluate", "evaluation", "评估", "评价"], mode: "prefer", priority: 10 },
    description: "Record result-evaluator's structured assessment. The platform computes the verdict: unreliable sources or any dimension below 5 always require revision, irrespective of a claimed average. This records a judgment, not proof that scores are truthful. Return this computed verdict to the user.",
    parameters: evaluationParameters,
    execute: async (_id, input) => {
      await this.ready;
      if (!Value.Check(evaluationParameters, input)) throw new Error("Invalid result evaluation");
      const verdict = resultEvaluationVerdict(input);
      this.evaluationRecorded = true;
      await this.persist();
      return { content: [{ type: "text", text: JSON.stringify({ verdict, source_reliability: input.source_reliability, dimension_scores: input.dimension_scores, hallucination_detected: input.hallucination_detected ?? false, risk_items: input.risk_items }) }], details: { verdict } };
    },
  }];

  async before(call: RuntimeToolCall, signal?: AbortSignal): Promise<void> {
    await this.ready;
    signal?.throwIfAborted();
    if (mutating.test(call.name) && !this.initialized && this.options.requireManifest !== false) {
      throw new Error("TASK_REQUIREMENTS_REQUIRED: call register_task_requirements before execution or publication; ordinary read-only questions need no contract.");
    }
    const workflow = workflowForCall(call);
    if (workflow) {
      if (!this.options.authorizeWorkflow) throw new Error("WORKFLOW_CONSENT_REQUIRED: this workflow has no authorization channel");
      let approval = this.pending.get(workflow);
      if (!approval) {
        approval = this.options.authorizeWorkflow(workflow, call.id, signal);
        this.pending.set(workflow, approval);
        const clear = () => { if (this.pending.get(workflow) === approval) this.pending.delete(workflow); };
        void approval.then(clear, clear);
      }
      await approval;
    }
    if (call.name === "run_shell" || call.name === "run_direct_shell") {
      const unsettled = this.outstanding.get(executionIdentity(call));
      if (unsettled) throw new Error(`EXECUTION_UNSETTLED: inspect execution_status for ${unsettled}; do not replay an accepted or unknown execution`);
      const code = [call.args.command, call.args.scriptPath].filter(value => typeof value === "string").join("\n");
      const skillIds = [...code.matchAll(/(?:\$\{?SCIENCEDISCOVERY_SKILLS_DIR\}?|\/skills)\/([A-Za-z0-9_-]+)/gu)].map(match => match[1]);
      if (skillIds.some(id => !id || !this.loaded.has(id))) throw new Error("SKILL_NOT_LOADED: load the exact Skill instructions before executing its package scripts");
      for (const id of skillIds) if (id && workflowSkill.test(id)) {
        if (!this.options.authorizeWorkflow) throw new Error("WORKFLOW_CONSENT_REQUIRED: authorize execution of this skill workflow");
        await this.options.authorizeWorkflow(`skill:${id}`, call.id, signal);
      }
    }
    if (call.name === "trace_provenance") {
      if (!this.options.reviewer || typeof call.args.node_id !== "string" || !this.knownNodes.has(call.args.node_id)) {
        throw new Error("PROVENANCE_REVIEW_SCOPE: trace only a known node during reviewer authenticity verification");
      }
      if (this.traceCalls >= 32) throw new Error("PROVENANCE_REVIEW_BUDGET: provenance review trace budget exhausted");
      this.traceCalls += 1;
    }
  }

  async observe(call: RuntimeToolCall, result: { isError: boolean; content: string; details?: unknown }): Promise<void> {
    await this.ready;
    if (!result.isError) {
      const skill = call.args.skillId ?? call.args.skill_name;
      if ((call.name === "read_skill" || call.name === "skill_tool") && typeof skill === "string") {
        this.loaded.add(skill);
        if (/(?:^|[-_])result-evaluator$/u.test(skill)) this.evaluationRequired = true;
      }
      if (call.name === "read_file" && typeof call.args.path === "string") {
        const match = /(?:\$\{?SCIENCEDISCOVERY_SKILLS_DIR\}?|\/skills)\/([^/]+)\/SKILL\.md$/u.exec(call.args.path);
        if (match?.[1]) { this.loaded.add(match[1]); if (match[1] === "result-evaluator") this.evaluationRequired = true; }
      }
    }
    let details = result.details;
    if (details === undefined) { try { details = JSON.parse(result.content); } catch { /* Plain output has no structured facts. */ } }
    const object = record(details);
    const payload = record(object?.result) ?? object;
    if (call.name === "update_plan" && !result.isError && Array.isArray(object?.items)) {
      this.planInUse = object.items.length > 0;
      this.planNeedsUpdate = false;
    } else if (this.planInUse && object?.superseded !== true) this.planNeedsUpdate = true;
    // Produced scientific files are obligations even if the model omitted
    // them from its manifest. Hidden scratch/package files are not delivery.
    if (!result.isError && ["run_shell", "run_direct_shell", "execution_status"].includes(call.name)) {
      const files = [payload?.createdFiles, payload?.modifiedFiles].flatMap(value => Array.isArray(value) ? value : []);
      for (const file of files) {
        if (typeof file !== "string" || file.split(/[\\/]/u).some(part => part.startsWith(".") || part === "node_modules" || part === "__pycache__")) continue;
        if (classifyScientificArtifact(file) && !/\.(?:py|r|sh|js|ts|mjs|cjs)$/iu.test(file)) this.artifacts.add(path(file));
      }
    }
    const operationKey = [...this.required.values()].some(required => required.tool === call.name) ? operationIdentity(call.name, call.args) : "";
    const required = this.required.get(operationKey);
    const shellCall = call.name === "run_shell" || call.name === "run_direct_shell";
    const shellSucceeded = !result.isError && payload?.exitCode === 0
      && !["queued", "running", "unknown", "failed", "cancelled"].includes(String(object?.state));
    const domainSuccess = call.name === "task" ? (record(object?.subagent)?.status ?? object?.status) === "completed"
      : ["declare_claim", "declare_evidence"].includes(call.name) ? object?.status === "ok"
      : call.name === "declare_artifact" && Array.isArray(object?.artifacts) ? object.artifacts.every(item => record(item)?.ok === true)
      : true;
    if (required && domainSuccess && !result.isError && (!shellCall || shellSucceeded)) required.succeeded = true;
    const executionId = object?.executionId ?? object?.id;
    if (shellCall && typeof executionId === "string" && !shellSucceeded) {
      if (required) this.pendingExecutions.set(executionId, operationKey);
      if (["queued", "running", "unknown"].includes(String(object?.state))) this.outstanding.set(executionIdentity(call), executionId);
    }
    if (call.name === "execution_status" && typeof executionId === "string" && shellSucceeded) {
      const key = this.pendingExecutions.get(executionId);
      const pending = key ? this.required.get(key) : undefined;
      if (pending) pending.succeeded = true;
      this.pendingExecutions.delete(executionId);
    }
    const network = record(payload?.networkPermission);
    const outstandingKey = typeof executionId === "string" ? [...this.outstanding].find(([, id]) => id === executionId)?.[0] : undefined;
    const hostsOf = (value: unknown): string[] => Array.isArray(value) ? value.filter((host): host is string => typeof host === "string").map(host => host.trim().toLowerCase()) : [];
    if (call.name === "request_sandbox_network" && object) {
      const hosts = hostsOf(call.args.hosts);
      const key = `hosts:${encodeURIComponent(String(call.args.runner_id ?? "local"))}:${operationIdentity("network-hosts", [...hosts].sort())}`;
      if (["denied", "blocked", "dismissed"].includes(String(object.state))
        || (result.isError && /^Permission denied:/u.test(String(record(object.error)?.message)))) this.networkBlocks.set(key, hosts);
      if (!result.isError && object.state === "allowed" && typeof object.authorizationId === "string") this.networkAuthorizations.set(object.authorizationId, hosts);
    }
    if (call.name === "execution_status" && network && ["denied", "blocked", "dismissed"].includes(String(network.state))) {
      this.networkBlocks.set(outstandingKey ?? call.id, hostsOf(network.blockedHosts ?? network.hosts));
    }
    if (call.name === "execution_status" && typeof executionId === "string" && ["completed", "failed", "cancelled"].includes(String(object?.state))) {
      for (const [key, id] of this.outstanding) if (id === executionId) this.outstanding.delete(key);
    }
    if (call.name === "run_shell" || call.name === "run_direct_shell") {
      const executionKey = executionIdentity(call);
      if (network && ["denied", "blocked", "dismissed"].includes(String(network.state))) {
        this.networkBlocks.set(executionKey, hostsOf(network.blockedHosts ?? network.hosts));
      }
      if (!result.isError && payload?.exitCode === 0 && !["denied", "blocked", "dismissed"].includes(String(network?.state))) {
        this.networkBlocks.delete(executionKey);
        const token = call.args.network_authorization_id;
        const allowedHosts = typeof token === "string" ? this.networkAuthorizations.get(token) : undefined;
        if (allowedHosts) {
          for (const [key, hosts] of this.networkBlocks) {
            if (key.startsWith(`hosts:${encodeURIComponent(String(call.args.runner_id ?? "local"))}:`)
              && hosts.length && hosts.every(host => allowedHosts.includes(host))) this.networkBlocks.delete(key);
          }
          this.networkAuthorizations.delete(String(token));
        }
      }
    }
    if (!result.isError) {
      const add = (value: unknown): void => {
        if (typeof value === "string" && this.knownNodes.size < 1000) this.knownNodes.add(value);
      };
      if (call.name === "query_graph" && Array.isArray(object?.hits)) {
        for (const hit of object.hits.slice(0, 1000)) {
          const node = record(hit);
          if (node?.label === "Artifact" || node?.label === "Claim") add(node.id);
        }
      }
      if (call.name === "list_artifacts" && Array.isArray(object?.artifacts)) {
        object.artifacts.slice(0, 1000).forEach(artifact => add(record(artifact)?.id));
      }
      if (call.name === "declare_artifact") { add(object?.artifact_id); add(record(object?.artifact)?.id); }
      if (call.name === "declare_claim") add(object?.claimId);
    }
    await this.persist();
  }

  private async restore(): Promise<void> {
    if (!this.options.statePath) return;
    let contents: string;
    try { contents = await readFile(this.options.statePath, "utf8"); }
    catch (error) { if (record(error)?.code === "ENOENT") return; throw error; }
    const input: unknown = JSON.parse(contents);
    if (!Value.Check(policyStateSchema, input)) throw new Error("Invalid persisted task constraints");
    this.initialized = input.initialized;
    this.traceCalls = input.traceCalls;
    this.planInUse = input.planInUse ?? false;
    this.planNeedsUpdate = input.planNeedsUpdate ?? false;
    input.outstanding.forEach(([key, value]) => this.outstanding.set(key, value));
    input.artifacts.forEach(value => this.artifacts.add(path(value)));
    input.required.forEach(([key, value]) => this.required.set(key, value));
    input.networkBlocks.forEach(([key, hosts]) => this.networkBlocks.set(key, hosts));
    input.pendingExecutions.forEach(([key, value]) => this.pendingExecutions.set(key, value));
    input.loaded.forEach(value => this.loaded.add(value));
    this.evaluationRequired = input.evaluationRequired;
    this.evaluationRecorded = input.evaluationRecorded;
  }

  private persist(): Promise<void> {
    const statePath = this.options.statePath;
    if (!statePath) return Promise.resolve();
    const body = JSON.stringify({ initialized: this.initialized, artifacts: [...this.artifacts], required: [...this.required],
      networkBlocks: [...this.networkBlocks], pendingExecutions: [...this.pendingExecutions], outstanding: [...this.outstanding], traceCalls: this.traceCalls, planInUse: this.planInUse, planNeedsUpdate: this.planNeedsUpdate, loaded: [...this.loaded],
      evaluationRequired: this.evaluationRequired, evaluationRecorded: this.evaluationRecorded });
    this.writes = this.writes.then(async () => {
      await mkdir(dirname(statePath), { recursive: true });
      const temporary = `${statePath}.tmp`;
      await writeFile(temporary, body, { mode: 0o600 });
      await rename(temporary, statePath);
    });
    return this.writes;
  }

  async check(options: { ignorePlan?: boolean } = {}): Promise<ConstraintFailure | undefined> {
    await this.ready;
    await this.writes;
    const failures: ConstraintFailure[] = [];
    if (this.evaluationRequired && !this.evaluationRecorded) failures.push({ code: "RESULT_EVALUATION_REQUIRED", message: "The loaded evaluator has not submitted a structured assessment.", feedback: "Call evaluate_result with source reliability, all six dimension scores and risk items. Use its computed verdict; a failing dimension cannot be averaged into acceptance." });
    const failed = [...this.required.values()].filter(call => !call.succeeded);
    if (failed.length) failures.push({ code: "REQUIRED_OPERATION_UNRESOLVED", message: "Task-required operations have no observed successful result.", feedback: `Complete or successfully retry the registered operations: ${failed.map(call => call.tool).join(", ")}. Do not report them as successful while unresolved.` });
    if (this.networkBlocks.size) failures.push({ code: "REQUIRED_RETRIEVAL_BLOCKED", message: "Sandbox retrieval was blocked and has not succeeded.", feedback: "Required sandbox retrieval remains blocked. Do not substitute a web-search result for it. Obtain the required authorization and complete the retrieval, or state the blocker and leave the task incomplete." });
    if (!options.ignorePlan && this.planInUse && this.planNeedsUpdate) failures.push({ code: "PLAN_FINAL_UPDATE_REQUIRED", message: "The active plan has not been updated after subsequent tool work.", feedback: "After resolving the other task requirements, call update_plan with the final actual state. Keep unsuccessful steps unfinished, then provide the answer after its result." });
    if (this.artifacts.size && !this.options.checkArtifacts) failures.push({ code: "DELIVERABLE_VALIDATION_UNAVAILABLE", message: "This runtime cannot validate the required artifacts.", feedback: "The artifact validation port is unavailable. Report the limitation instead of claiming delivery was verified." });
    const artifacts = await this.options.checkArtifacts?.([...this.artifacts]);
    if (artifacts) failures.push(artifacts);
    const first = failures[0];
    return first ? { code: first.code, message: failures.map(failure => failure.message).join(" "), feedback: failures.map(failure => failure.feedback).join("\n") } : undefined;
  }
}
