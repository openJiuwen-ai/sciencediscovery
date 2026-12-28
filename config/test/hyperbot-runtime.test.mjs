// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";

import { createTest } from "../../test/support/tagged/compat.mjs";
import { hyperbotChildEnvironment, hyperbotEnabledTools } from "../../test/helpers/hyperbot-runtime.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });

test("forwards the native Hyperbot tool iteration budget when configured", () => {
  assert.deepEqual(
    hyperbotChildEnvironment({ SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS: "192" }),
    { SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS: "192" },
  );
  assert.deepEqual(
    hyperbotChildEnvironment({ SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS: " unlimited " }),
    { SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS: "unlimited" },
  );
});

test("does not add an unset or blank native Hyperbot tool iteration budget", () => {
  assert.deepEqual(hyperbotChildEnvironment({}), {});
  assert.deepEqual(hyperbotChildEnvironment({ SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS: "" }), {});
  assert.deepEqual(hyperbotChildEnvironment({ SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS: "   " }), {});
});

test("enables web search tools from the explicit webSearch option", () => {
  const previous = process.env.SCIENCE_E2E_HYPERBOT_WEB_SEARCH;
  try {
    delete process.env.SCIENCE_E2E_HYPERBOT_WEB_SEARCH;
    assert.deepEqual(hyperbotEnabledTools(true), [
      "propose_bot_memory",
      "revise_bot_memory",
      "web_search",
      "fetch_webpage",
    ]);
    process.env.SCIENCE_E2E_HYPERBOT_WEB_SEARCH = "1";
    assert.deepEqual(hyperbotEnabledTools(false), [
      "propose_bot_memory",
      "revise_bot_memory",
    ]);
  } finally {
    if (previous === undefined) delete process.env.SCIENCE_E2E_HYPERBOT_WEB_SEARCH;
    else process.env.SCIENCE_E2E_HYPERBOT_WEB_SEARCH = previous;
  }
});
