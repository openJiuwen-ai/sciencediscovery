// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { resolve } from "node:path";
import { writeHyperbotConnection } from "../../services/api/src/agent-run/hyperbot-connection.js";
import { apiFixture } from "../../services/api/src/http.fixture.js";
import { waitFor } from "../../services/api/src/native-artifact.fixture.js";
import { currentTest, recordAgentBackend } from "../support/tagged/context.mjs";
import { verifySwarmRuntime } from "../support/tagged/swarm.mjs";
import { prepareHyperbotRuntime } from "./hyperbot-runtime.mjs";

export async function startAgentFixtureSidecar(
  { port, dataDir }: { port: number; dataDir: string },
  model = { model: "owned-agent-fixture", token: "owned-agent-fixture-token" },
) {
  const runtime = await prepareHyperbotRuntime(resolve(dataDir, "agent"), { tools: true, dynamicPort: true, dataDir });
  // Host executions must reach the scripted model through the product gateway.
  const sidecar = await runtime.start(`http://127.0.0.1:${port}`, { ...model, url: "http://127.0.0.1:1/v1" });
  try {
    await sidecar.checkWorker();
    await writeHyperbotConnection({ dataDir, patch: {
      url: runtime.env.SCIENCE_AGENT_HYPERBOT_URL,
      token: runtime.env.SCIENCE_AGENT_HYPERBOT_TOKEN,
      ownerToken: runtime.env.SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN,
      gatewayToken: runtime.env.SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN,
      modelRoute: runtime.env.SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE,
      botId: runtime.env.SCIENCE_AGENT_HYPERBOT_BOT_ID,
      toolCatalog: { id: "science-tools", version: "1" },
    } });
  } catch (error) {
    await sidecar.close();
    throw error;
  }
  // The in-process Agent factory reads connection settings from this data directory.
  const priorDataDir = process.env.SCIENCE_DISCOVERY_DATA_DIR;
  process.env.SCIENCE_DISCOVERY_DATA_DIR = dataDir;
  return async () => {
    try { await sidecar.close(); } finally {
      if (priorDataDir === undefined) delete process.env.SCIENCE_DISCOVERY_DATA_DIR;
      else process.env.SCIENCE_DISCOVERY_DATA_DIR = priorDataDir;
    }
  };
}

export async function agentApiFixture(
  context: Parameters<typeof apiFixture>[0],
  model: { model: string; token: string },
  config?: Parameters<typeof apiFixture>[1],
  dependencies?: Parameters<typeof apiFixture>[2],
  options: Omit<NonNullable<Parameters<typeof apiFixture>[3]>, "prepareSidecar"> = {},
) {
  const backend = currentTest()?.entry.backend;
  assert.ok(backend === "hyperbot" || backend === "jiuwenswarm", "An Agent backend must be selected in the tagged plan");
  if (backend === "jiuwenswarm") await verifySwarmRuntime();
  const api = await apiFixture(context, config, dependencies, {
    ...options,
    prepareSidecar: backend === "hyperbot" ? options => startAgentFixtureSidecar(options, model) : undefined,
  });
  const health = await waitFor(async () => {
    const response = await api.request("/api/health");
    const state = await response.json() as {
      liveness?: string;
      agentExecutor: string;
      hyperbotConfigured?: boolean;
    };
    return { status: response.status, state };
  }, result => result.status !== 503 || result.state.liveness !== "starting");
  assert.equal(health.status, 200);
  const { state } = health;
  if (backend === "hyperbot") assert.equal(state.hyperbotConfigured, true, "Hyperbot connection is not configured");
  recordAgentBackend(state.agentExecutor);
  return api;
}
