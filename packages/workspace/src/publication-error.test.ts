// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { ToolRegistry } from "@sciencediscovery/tools";
import { ArtifactPublicationError } from "./publication-error.js";
import { createWorkspaceTools } from "./workspace.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

test("publication precondition errors remain structured and retryable through the registry", async () => {
  const failure = { code: "ARTIFACT_CITATION_UNRESOLVED" as const, message: "Unresolved report citation.",
    missingAliases: ["evidence1"], retryable: true as const, guidance: "Register evidence1, then retry." };
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
    declareArtifact: async () => { throw new ArtifactPublicationError(failure); },
  });
  const registry = new ToolRegistry(tools, { createResultMessage: (call, content) => ({ role: "tool" as const, toolCallId: call.id, content }) });
  const signal = new AbortController().signal;
  const result = await registry.execute({ id: "single", name: "declare_artifact", args: { path: "report.md" } }, signal);
  assert.equal(result.isError, true);
  assert.deepEqual(JSON.parse(result.content), { ok: false, error: failure });
  const batch = await registry.execute({ id: "batch", name: "declare_artifact", args: { paths: ["report.md"] } }, signal);
  assert.equal(batch.isError, true);
  assert.deepEqual(JSON.parse(batch.content).artifacts, [{ path: "report.md", ok: false, error: failure.message, errorDetails: failure }]);
});
