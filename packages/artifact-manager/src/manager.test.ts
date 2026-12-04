// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import { ArtifactManager, artifactMediaType, type ArtifactVersionInput } from "./manager.js";

test("registerWorkspaceArtifact classifies and persists through domain ports", async () => {
  let saved: ArtifactVersionInput | undefined;
  const manager = new ArtifactManager(
    { putWorkspaceFile: async () => ({ hash: "a".repeat(64), size: 12 }) },
    {
      createVersion: async (input) => {
        saved = input;
        return {
          artifact: { createdAt: "now", createdInSessionId: input.sessionId, createdInSessionTitle: "s", currentVersion: 1, id: "a", kind: input.kind, logicalName: input.logicalName, name: input.logicalName, origin: input.origin, projectId: "p", sessionId: input.sessionId, updatedAt: "now" },
          version: { artifactId: "a", content: input.content, createdAt: "now", executionRunIds: [], id: "v", inputArtifactVersionIds: [], mediaType: input.mediaType, projectId: "p", sessionId: input.sessionId, version: 1 },
        };
      },
    },
  );
  await manager.registerWorkspaceArtifact({ path: "reports/final.md", sessionId: "s", workspaceRoot: "/w" });
  assert.equal(saved?.kind, "markdown");
  assert.equal(saved?.mediaType, "text/markdown");
  assert.equal(saved?.origin, "user_upload");
  assert.equal(saved?.forceNewVersion, undefined, "a normal publish leaves the new-version override off");
  await manager.registerWorkspaceArtifact({ forceNewVersion: true, path: "reports/final.md", sessionId: "s", workspaceRoot: "/w" });
  assert.equal(saved?.forceNewVersion, true, "an annotation-only republish can request a new number");
});

test("artifactMediaType has a conservative binary fallback", () => {
  assert.equal(artifactMediaType("model.pdb"), "chemical/x-pdb");
  assert.equal(artifactMediaType("result.unknown"), "application/octet-stream");
});

test("a nonexistent workspace file fails before the catalog port is called", async () => {
  let catalogCalls = 0;
  const manager = new ArtifactManager(
    { putWorkspaceFile: async () => { throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }); } },
    { createVersion: async () => { catalogCalls++; throw new Error("must not persist"); } },
  );
  await assert.rejects(
    manager.registerWorkspaceArtifact({ path: "missing.md", sessionId: "s", workspaceRoot: "/w" }),
    /ENOENT/,
  );
  assert.equal(catalogCalls, 0, "a missing file never reaches the catalog");
});

test("candidate validation runs on the staged content before the catalog port", async () => {
  const content = { hash: "b".repeat(64), size: 42 };
  let catalogCalls = 0;
  const manager = new ArtifactManager({ putWorkspaceFile: async () => content }, {
    createVersion: async () => { catalogCalls++; throw new Error("must not persist"); },
  });
  await assert.rejects(manager.registerWorkspaceArtifact({ path: "report.md", sessionId: "s", workspaceRoot: "/w",
    beforeCreateVersion: candidate => {
      assert.deepEqual(candidate.content, content);
      assert.equal(candidate.kind, "markdown");
      throw new Error("citation precondition failed");
    },
  }), /citation precondition failed/);
  assert.equal(catalogCalls, 0);
});
