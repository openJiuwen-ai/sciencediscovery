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

import type { PermissionAuthorization, PermissionDescription, PermissionEpoch, PermissionRequest } from "@sciencediscovery/schema";

/** Privileged action classes understood by the Agent-facing governance port. */
export type PrivilegedAction = "sandbox_network" | "direct_code" | "code" | "connector" | "directory" | "host";

export interface PrivilegeRequest {
  action: PrivilegedAction;
  /** Structured, client-localizable form of `summary`. Persisted with the
   *  request so a replay renders in the reader's current language. */
  description?: PermissionDescription;
  executionId?: string;
  resource: string;
  signal?: AbortSignal;
  summary: string;
  toolCallId?: string;
}

export type PermissionCheck =
  | { allowed: true; authorization: PermissionAuthorization }
  | { allowed: false; request: PermissionRequest };

export interface AgentPermissionRuntime {
  getEpoch(): PermissionEpoch;
  requirePrivilege(request: PrivilegeRequest): Promise<PermissionAuthorization>;
}

export interface AgentPermissionRuntimeBindings {
  emitRequired(request: PermissionRequest): void;
  /** When true this run may never wait on human input (#3168): a privilege that
   *  would need a card is denied immediately instead of being paused on. */
  humanInputDisabled?: boolean;
  /** Auto allowed this action without a card; the run may publish it. */
  onAutoAuthorized?(authorization: PermissionAuthorization): void;
  readAuthorization(id: string): PermissionAuthorization | undefined;
  readEpoch(): PermissionEpoch | undefined;
  requestPermission(
    action: PrivilegedAction,
    resource: string,
    summary: string,
    context?: { description?: PermissionDescription; executionId?: string; toolCallId?: string; dryRun?: boolean },
  ): Promise<PermissionCheck>;
  beginExternalWait?: (executionId?: string) => () => void;
  waitForDecision(request: PermissionRequest, signal?: AbortSignal): Promise<PermissionRequest>;
}

/**
 * The word a refused privilege carries into the tool result.
 *
 * `denied` and `expired` are different events and must not share one sentence
 * (#1765): "denied" says the user read the question and said no, while a wait
 * that ran out is a question nobody answered. Both stop the action, but telling
 * someone they refused something they never saw is a false record — and it
 * sends them looking for a decision they do not remember making.
 *
 * `cancelled` keeps its own word: the run ended underneath the question, which
 * is neither a refusal nor a timeout.
 */
function decisionOutcome(decision: PermissionRequest): string {
  if (decision.state === "expired") return "wait timed out unanswered; the action was not executed";
  if (decision.state === "cancelled") return "request was cancelled before a decision; the action was not executed";
  return "denied";
}

/**
 * What a later call in the same turn is told about a decision already made.
 *
 * It replays the decision's own word (#1765) and does not claim a second
 * question was asked: the reader saw one card, so the message must not report a
 * count that never happened (#1599 review).
 */
function refusalReplay(decision: PermissionRequest, summary: string): string {
  if (decision.state === "expired") {
    return `The permission question for ${summary} timed out unanswered earlier in this turn; the action was not executed. `
      + "Do not retry this capability with another tool — stop and tell the user what is blocked, or wait for a new turn.";
  }
  if (decision.state === "cancelled") {
    return `The permission question for ${summary} was cancelled before a decision earlier in this turn; the action was not executed. `
      + "Do not retry this capability with another tool — stop and tell the user what is blocked, or wait for a new turn.";
  }
  return `Permission denied for the rest of this turn: ${summary}. `
    + "Do not retry this capability with another tool; stop and tell the user what is blocked, or wait for a new turn.";
}

/**
 * Root RequestExecution permission cell. All main/correction/subagent AgentRuns
 * share this instance so grants refresh one live epoch reference.
 */
export function createAgentPermissionRuntime(
  initialEpoch: PermissionEpoch,
  bindings: AgentPermissionRuntimeBindings,
): AgentPermissionRuntime {
  let epoch = initialEpoch;
  // A refusal is a state of this turn, not of one tool call (#1599). The reader
  // said no to `action`+`resource`; another tool reaching the same capability in
  // the same turn must not raise a second card, and the agent must be told that
  // the answer still stands so it stops shopping for a substitute. The map is
  // keyed by the capability the request is expressed in, so a new Permission
  // Epoch (the reader granted something) starts clean.
  //
  // A decision rotates the epoch even when it denies (#1599 review), so "the
  // epoch id changed" is not by itself a grant signal: the denial branch keeps
  // the local epoch current, which leaves a later rotation meaning a grant. The
  // replay keeps the recorded decision's own word instead of flattening every
  // outcome to "denied".
  const refused = new Map<string, string>();
  const capabilityKey = (action: string, resource: string) => action + "\u0000" + resource;
  return {
    getEpoch: () => epoch,
    async requirePrivilege({ action, description, executionId, resource, signal, summary, toolCallId }) {
      // A grant made after a refusal rotates the epoch, and a new epoch starts
      // clean: the refusal of the epoch before it must not outlive that grant.
      const rotated = bindings.readEpoch();
      if (rotated && rotated.id !== epoch.id) {
        refused.clear();
        epoch = rotated;
      }
      const key = capabilityKey(action, resource);
      const prior = refused.get(key);
      if (prior) throw new Error(prior);
      const check = await bindings.requestPermission(action, resource, summary, {
        ...(description ? { description } : {}), ...(executionId ? { executionId } : {}), ...(toolCallId ? { toolCallId } : {}),
        // #3168 (review F6): a run that may not wait on a person only needs to
        // know whether this privilege would have been auto-allowed. A dry run
        // answers that without persisting a pending PermissionRequest, so a
        // refusal leaves no orphan row for GET /api/permission-requests.
        ...(bindings.humanInputDisabled ? { dryRun: true } : {}),
      });
      if (check.allowed) {
        // No reader decision happened on this path: `allowed` here is a standing
        // grant, `always_allow`, or an approved preflight (#1599 review). Clearing
        // the refusals would forget a decision the reader did make, and absorbing
        // the epoch would hide the rotation a later real grant produces. Leave
        // both alone: the comparison at the top of the next call is the grant
        // signal.
        if (check.authorization.source === "auto") bindings.onAutoAuthorized?.(check.authorization);
        return check.authorization;
      }

      // #3168: this run may never wait on a person. A privilege that would
      // need a card is denied right here, without emitting the card or waiting
      // — and the refusal sticks for the turn, like a reader's denial.
      if (bindings.humanInputDisabled) {
        refused.set(key, `Permission denied: ${check.request.summary}. Human input is disabled for this run; stop and tell the user what is blocked.`);
        throw new Error(
          `Permission denied: ${check.request.summary}. `
          + "Human input is disabled for this run; this capability is refused for the rest of this turn — do not retry it with another tool.",
        );
      }

      bindings.emitRequired(check.request);
      const releaseExternalWait = bindings.beginExternalWait?.(executionId);
      let decision: PermissionRequest;
      try {
        decision = await bindings.waitForDecision(check.request, signal);
      } finally {
        releaseExternalWait?.();
      }
      if (decision.state !== "allowed") {
        // The decision rotated the epoch too, deny included. Read it here so the
        // refusal this decision just created is not mistaken for one a grant
        // replaced on the next call.
        const currentEpoch = bindings.readEpoch();
        if (currentEpoch) epoch = currentEpoch;
        refused.set(key, refusalReplay(decision, check.request.summary));
        throw new Error(
          `Permission ${decisionOutcome(decision)}: ${check.request.summary}. `
          + "This capability is refused for the rest of this turn; do not retry it with another tool — stop and ask the user.",
        );
      }
      if (!decision.permissionAuthorizationId) throw new Error("Permission decision has no authorization record");
      const authorization = bindings.readAuthorization(decision.permissionAuthorizationId);
      if (!authorization) throw new Error("Permission authorization record was not found");
      // The grant the reader just made also starts the turn clean.
      refused.clear();
      const currentEpoch = bindings.readEpoch();
      if (currentEpoch) epoch = currentEpoch;
      return authorization;
    },
  };
}
