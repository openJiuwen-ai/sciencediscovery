// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import { rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { prepareHyperbotRuntime } from "../helpers/hyperbot-runtime.mjs";

const [root, port] = process.argv.slice(2);
const dataDir = resolve(root, "control-data");
const runtime = await prepareHyperbotRuntime(resolve(root, "hyperbot"), { tools: true, dynamicPort: true, dataDir });
const sidecar = await runtime.start(`http://127.0.0.1:${port}`, {
  url: "http://127.0.0.1:1/v1",
  model: "same-scientific-model",
  token: "owned-model-fixture",
});
const stop = () => void sidecar.close().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
try {
  await sidecar.checkWorker();
  const envFile = resolve(root, "hyperbot-environment.json");
  await writeFile(envFile + ".tmp", JSON.stringify(runtime.env), { mode: 0o600 });
  await rename(envFile + ".tmp", envFile);
  await sidecar.exited;
} finally {
  await sidecar.close();
}
