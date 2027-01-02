// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { randomUUID } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { prepareHyperbotRuntime } from "../test/helpers/hyperbot-runtime.mjs";

const [root, scienceUrl] = process.argv.slice(2);
const shutdown = new AbortController();
const stopped = new Promise((resolve) => shutdown.signal.addEventListener("abort", resolve, { once: true }));
const stop = () => shutdown.abort();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

let sidecar;
try {
  const webSearch = process.env.SCIENCE_E2E_HYPERBOT_WEB_SEARCH === "1";
  const dataDir = process.env.SCIENCE_DISCOVERY_DATA_DIR?.trim() || process.env.SCIENCE_AGENT_DATA_DIR?.trim();
  const runtime = await prepareHyperbotRuntime(root, { tools: true, webSearch, dynamicPort: true, dataDir });
  // All case models are selected in ScienceDiscovery and routed by execution ID.
  sidecar = await runtime.start(scienceUrl, { url: "http://127.0.0.1:1/v1",
    token: webSearch ? process.env.DEEPSEEK_API_KEY ?? "" : randomUUID(), model: "ci-readiness" });
  shutdown.signal.throwIfAborted();
  await sidecar.checkWorker();
  await checkHostContract(runtime.env);
  shutdown.signal.throwIfAborted();
  const environment = Object.entries(runtime.env).map(([key, value]) => `${key}=${value}\n`).join("");
  const temporary = join(root, "startup.env.tmp");
  await writeFile(temporary, environment, { mode: 0o600, flag: "wx" });
  await rename(temporary, join(root, "startup.env"));
  console.log("Hyperbot Worker and host execution contract are ready");
  await Promise.race([stopped, sidecar.exited.then(() => { throw new Error("Hyperbot exited during E2E"); })]);
} catch (error) {
  if (!shutdown.signal.aborted) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} finally {
  await sidecar?.close();
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
}

async function checkHostContract(env) {
  const base = `${env.SCIENCE_AGENT_HYPERBOT_URL}/v1/host-executions`;
  const headers = { authorization: `Bearer ${env.SCIENCE_AGENT_HYPERBOT_TOKEN}`, "content-type": "application/json" };
  const externalId = `ci-readiness-${randomUUID()}`;
  const submit = await fetch(base, {
    method: "POST", headers, signal: AbortSignal.timeout(8_000), redirect: "error",
    body: JSON.stringify({
      externalId, version: 1, input: "CI contract readiness", modelRoute: env.SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE,
      model: { id: "ci-readiness", acceptsImages: false },
      toolCatalog: { id: env.SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG, version: env.SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION },
      tools: [{ name: "readiness_tool", description: "CI catalog validation", parameters: { type: "object" }, discover: true }],
      context: { revision: "ci-readiness", history: [] }, budget: { maxModelCalls: 0 },
    }),
  });
  if (submit.status !== 202 || (await submit.json()).externalId !== externalId) {
    throw new Error(`Hyperbot lacks the required execution-scoped model and tool catalog contract (HTTP ${submit.status})`);
  }
  const claim = await fetch(`${base}/${externalId}/tools/ci-readiness/claim`, {
    method: "POST", headers, signal: AbortSignal.timeout(8_000), redirect: "error",
    body: JSON.stringify({ claimant: "ci-readiness" }),
  });
  if (claim.status !== 404 || (await claim.json()).error !== "host_tool_wait_not_found") {
    throw new Error("Hyperbot lacks the required host tool claim contract");
  }
  const actions = await fetch(`${env.SCIENCE_AGENT_HYPERBOT_URL}/v1/actions`, {
    headers: { authorization: `Bearer ${env.SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN}` },
    signal: AbortSignal.timeout(8_000),
    redirect: "error",
  });
  if (!actions.ok || !Array.isArray(await actions.json())) {
    throw new Error(`Hyperbot owner approval inbox is unavailable (HTTP ${actions.status})`);
  }
}
