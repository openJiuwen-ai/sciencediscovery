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
export type PrivilegedAction = "sandbox_network" | "direct_code" | "code" | "connector" | "host";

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
  readAuthorization(id: string): PermissionAuthorization | undefined;
  readEpoch(): PermissionEpoch | undefined;
  requestPermission(
    action: PrivilegedAction,
    resource: string,
    summary: string,
    context?: { description?: PermissionDescription; executionId?: string; toolCallId?: string },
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
  const refused = new Map<string, { summary: string; times: number }>();
  const capabilityKey = (action: string, resource: string) => action + "\u0000" + resource;
  return {
    getEpoch: () => epoch,
    async requirePrivilege({ action, description, executionId, resource, signal, summary, toolCallId }) {
      // A grant rotates the epoch, and a new epoch starts clean: the refusal of
      // the epoch before it must not outlive the decision that replaced it.
      const rotated = bindings.readEpoch();
      if (rotated && rotated.id !== epoch.id) {
        refused.clear();
        epoch = rotated;
      }
      const key = capabilityKey(action, resource);
      const prior = refused.get(key);
      if (prior) {
        const times = prior.times + 1;
        refused.set(key, { summary: prior.summary, times });
        throw new Error(
          "Permission denied for the rest of this turn: " + prior.summary + " (asked " + times + " times). "
          + "Do not retry this capability with another tool; stop and tell the user what is blocked, or wait for a new turn.",
        );
      }
      const check = await bindings.requestPermission(action, resource, summary, {
        ...(description ? { description } : {}), ...(executionId ? { executionId } : {}), ...(toolCallId ? { toolCallId } : {}),
      });
      if (check.allowed) {
        const currentEpoch = bindings.readEpoch();
        if (currentEpoch && currentEpoch.id !== epoch.id) {
          refused.clear();
          epoch = currentEpoch;
        }
        return check.authorization;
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
        refused.set(key, { summary: check.request.summary, times: (refused.get(key)?.times ?? 0) + 1 });
        throw new Error(
          `Permission ${decisionOutcome(decision)}: ${check.request.summary}. `
          + "This capability is refused for the rest of this turn; do not retry it with another tool — stop and ask the user.",
        );
      }
      if (!decision.permissionAuthorizationId) throw new Error("Permission decision has no authorization record");
      const authorization = bindings.readAuthorization(decision.permissionAuthorizationId);
      if (!authorization) throw new Error("Permission authorization record was not found");
      const currentEpoch = bindings.readEpoch();
      if (currentEpoch) epoch = currentEpoch;
      return authorization;
    },
  };
}
