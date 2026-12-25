// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

async function render(scenario: "chat" | "task") {
  // App imports CSS through unrelated artifact views. Keep the CSS loader,
  // classic-JSX React global, and browser globals out of the shared UT
  // process, exactly as the app render suite does.
  const { stdout } = await run(process.execPath, [
    // The harness mounts App; its views import CSS and illustrations, so the
    // child needs the same asset loader the suite itself registers (#2409 F8).
    "--import", "tsx",
    "--import", fileURLToPath(new URL("./support/css-preload.mjs", import.meta.url)),
    fileURLToPath(new URL("./support/queue-seat-render.ts", import.meta.url)),
    scenario,
  ], {
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    timeout: 90_000,
  });
  return stdout.trim();
}

test("the composer keeps its draft when the queue empties around it (F15)", async () => {
  assert.equal(await render("chat"), "F15 draft survives the queue emptying");
});

test("Memory opens only in the right task panel and keeps the composer draft", async () => {
  assert.equal(await render("task"), "Memory reads wait for expansion and the draft survives");
});
