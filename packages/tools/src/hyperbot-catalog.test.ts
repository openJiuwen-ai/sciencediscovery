// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { HYPERBOT_CATALOG_DEFERRED_TOOLS, isHyperbotCatalogDeferred } from "./hyperbot-catalog.js";

test("Hyperbot catalog policy keeps everyday execution tools eager", () => {
  for (const name of [
    "run_shell", "check_runner", "wait_for_runner", "execution_status", "execution_logs",
    "execution_cancel", "request_sandbox_network", "request_direct_execution", "run_direct_shell",
    "list_files", "read_file", "list_artifacts", "read_artifact", "declare_artifact",
    "materialize_artifact", "artifact_download", "read_tool_output", "read_skill",
    "read_skill_resource", "task", "update_plan", "environment_list",
  ]) {
    assert.equal(isHyperbotCatalogDeferred({ name }), false, name);
  }
});

test("Hyperbot catalog policy defers rare tools and native deferred flags", () => {
  for (const name of HYPERBOT_CATALOG_DEFERRED_TOOLS) {
    assert.equal(isHyperbotCatalogDeferred({ name }), true, name);
  }
  assert.equal(isHyperbotCatalogDeferred({ name: "create_skill", deferred: true }), true);
  assert.equal(isHyperbotCatalogDeferred({ name: "mcp__x__y", deferred: true }), false);
  assert.equal(isHyperbotCatalogDeferred({ name: "mcp__arxiv__prepare_paper_download" }), false);
  assert.equal(isHyperbotCatalogDeferred({ name: "brand_new_helper" }), false);
});
