// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

test("the App send path gates evolve design drafts on a fresh readiness read and recovers once", async () => {
  // App imports CSS through unrelated artifact views, so this runs in its own
  // process for the same reason idea-send-journey does.
  const { stdout } = await run(process.execPath, [
    "--import", "tsx",
    "--import", fileURLToPath(new URL("./support/css-preload.mjs", import.meta.url)),
    fileURLToPath(new URL("./support/evolve-send-gate-render.ts", import.meta.url)),
  ], {
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    // Cold loading the App's TSX module graph can exceed 30 seconds on a WSL-mounted checkout.
    timeout: 120_000,
  });
  assert.equal(stdout.trim(),
    "Journey: evolve design sends are gated while unready, preserve the draft, and recover exactly once");
});
