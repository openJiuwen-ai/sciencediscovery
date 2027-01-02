// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the License);

import { AsyncLocalStorage } from "node:async_hooks";

const searchTool = "web_search";
const failureHeader = "x-sd-search-failure";
const retentionMs = 15 * 60_000;
const maxRuns = 256;

/** What the ScienceDiscovery search relay named. Any other reply is left alone. */
const refusals = {
  provider_refused: {
    code: "WEB_SEARCH_REJECTED",
    message: "Every search provider refused the request, for example because of its authentication, IP reputation, account balance or configuration.",
  },
  not_configured: {
    code: "WEB_SEARCH_NOT_CONFIGURED",
    message: "ScienceDiscovery has no search provider configured, so web_search did not run.",
  },
};
const nextStep = "Changing query words cannot repair this. Do not call web_search again in this run. Use a source already found, read a known address with fetch_webpage, or state the source gap. A new run may search again once access is restored.";

/** The search relay reply for the tool call in progress. Hyperbot keeps its own scopes; this one is separate. */
const callScope = new AsyncLocalStorage();

/** Runs whose search the relay refused, oldest first. Bounded like Hyperbot's research cache. */
const refusedRuns = new Map();

function receipt(reason) {
  return { status: "unavailable", reason, code: refusals[reason].code, retryable: false,
    untrustedSources: [], next: `${refusals[reason].message} ${nextStep}` };
}

function refusedEarlier(runId) {
  const refused = refusedRuns.get(runId);
  return refused && Date.now() - refused.at <= retentionMs ? refused.reason : undefined;
}

function rememberRun(runId, reason) {
  refusedRuns.delete(runId);
  for (const [id, refused] of refusedRuns) {
    if (refusedRuns.size <= maxRuns && Date.now() - refused.at <= retentionMs) break;
    refusedRuns.delete(id);
  }
  refusedRuns.set(runId, { reason, at: Date.now() });
}

function reportsUnavailable(result) {
  try { return JSON.parse(result?.content).status === "unavailable"; } catch { return false; }
}

/** Read with every search relay reply. Hyperbot's search tool keeps only "unavailable", so the
 *  reason is noted here for the tool wrapper below. */
export function noteRelayFailure(response) {
  const reason = response.headers.get(failureHeader);
  const call = callScope.getStore();
  if (call && Object.hasOwn(refusals, reason)) call.refused = reason;
  return response;
}

/** Tell the model why the relay refused a search, and keep a run from repeating a search its
 *  provider already refused. */
export function searchFeedback(plugin, registered) {
  return {
    ...plugin,
    activate(host) {
      return plugin.activate({
        ...host,
        contribute(collection, provider) {
          if (collection.id !== registered.id) return host.contribute(collection, provider);
          return host.contribute(collection, {
            ...provider,
            async execute(tool, parameters, context) {
              if (tool !== searchTool) return provider.execute(tool, parameters, context);
              const runId = typeof context?.runId === "string" ? context.runId : undefined;
              const earlier = runId ? refusedEarlier(runId) : undefined;
              // Refused already in this run: answering costs no provider request.
              if (earlier) return { content: JSON.stringify(receipt(earlier)) };
              const call = {};
              const result = await callScope.run(call, () => provider.execute(tool, parameters, context));
              if (!call.refused || !reportsUnavailable(result)) return result;
              if (runId) rememberRun(runId, call.refused);
              return { ...result, content: JSON.stringify(receipt(call.refused)) };
            },
          });
        },
      });
    },
  };
}
