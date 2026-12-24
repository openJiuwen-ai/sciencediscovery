// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { hyperbotConnectionMissing, loadHyperbotConnectionEnv } from "./lib/hyperbot-connection.mjs";
import { startBundledHyperbot } from "./lib/hyperbot-desktop.mjs";

const [repositoryRoot, dataDir, apiCommand, ...apiArgs] = process.argv.slice(2);
const connection = loadHyperbotConnectionEnv({ dataDir, repositoryRoot });
const externalEnv = { ...process.env, ...connection.env };
// A saved form from an older image can contain the previous loopback URL
// without its generated token. Only a complete file can select an external
// service; an explicitly supplied URL still selects the operator's endpoint.
const useExternal = Boolean(process.env.SCIENCE_AGENT_HYPERBOT_URL?.trim())
  || hyperbotConnectionMissing(externalEnv).length === 0;
if (connection.error) console.warn(`Ignoring the Hyperbot connection file: ${connection.error}`);

let hyperbot;
let api;
let apiExited;
let stopping = false;
function stop() {
  stopping = true;
  api?.kill("SIGTERM");
  hyperbot?.child.kill("SIGTERM");
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

try {
  // Keep file-derived settings out of the API environment so the API can
  // read later saves from the file. The operator's environment still wins.
  let apiEnv = process.env;
  if (!useExternal) {
    const home = process.env.SCIENCE_AGENT_BUNDLED_HYPERBOT_HOME;
    const python = process.env.SCIENCE_AGENT_BUNDLED_HYPERBOT_PYTHON;
    if (!home || !python) throw new Error("This image is missing the bundled Hyperbot runtime. Rebuild the Docker image.");
    console.log("Starting the bundled Hyperbot service...");
    hyperbot = await startBundledHyperbot({ home, repositoryRoot, directory: join(dataDir, "hyperbot"), python,
      publicPort: process.env.SCIENCE_AGENT_PORT || "4310" });
    if (stopping) hyperbot.child.kill("SIGTERM");
    apiEnv = {
      ...process.env,
      ...await hyperbot.ready,
      SCIENCE_AGENT_HYPERBOT_CONNECTION_MANAGED: "1",
    };
  }
  if (!stopping) {
    api = spawn(apiCommand, apiArgs, { stdio: "inherit", env: apiEnv });
    apiExited = once(api, "exit").then(([code]) => code ?? 1);
    process.exitCode = await Promise.race([
      apiExited,
      ...(hyperbot ? [hyperbot.exited.then((status) => {
        if (!stopping) console.error(`Bundled Hyperbot exited (${status}).`);
        return 1;
      })] : []),
    ]);
  }
} catch (error) {
  if (!stopping) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} finally {
  const shutdownRequested = stopping;
  stop();
  await Promise.allSettled([apiExited, hyperbot?.exited]);
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  if (shutdownRequested) process.exitCode = 0;
}
