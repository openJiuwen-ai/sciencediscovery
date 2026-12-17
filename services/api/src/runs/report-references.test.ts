// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { ReportReferenceBuffer } from "./report-references.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

test("publication snapshots are non-destructive, context scoped, and commit only captured entries", () => {
  const buffer = new ReportReferenceBuffer();
  const reference = { id: "ev-1", kind: "evidence" as const, label: "evidence1" };
  buffer.addReference("main", reference);
  buffer.addReference("main", reference);
  buffer.addClaim("main", "claim-1");
  buffer.addClaim("main", "claim-1");
  buffer.addReference("child", reference);
  buffer.addClaim("child", "child-claim");
  const failed = buffer.snapshot("main");
  assert.ok(failed.references[0]);
  failed.references[0].id = "tampered";
  assert.deepEqual(buffer.snapshot("main").references, [reference], "a failed/modified snapshot cannot consume or mutate pending state");
  const captured = buffer.snapshot("main");
  buffer.addReference("main", { id: "ev-2", kind: "evidence", label: "evidence2" });
  buffer.addClaim("main", "claim-2");
  captured.commit(); captured.commit();
  assert.deepEqual(buffer.snapshot("main").references.map(ref => ref.label), ["evidence2"]);
  assert.deepEqual(buffer.snapshot("main").claimIds, ["claim-2"]);
  assert.deepEqual(buffer.snapshot("child").references, [reference]);
  assert.deepEqual(buffer.snapshot("child").claimIds, ["child-claim"]);
  buffer.snapshot().commit();
  assert.deepEqual(buffer.snapshot().references, []);
  assert.deepEqual(buffer.snapshot().claimIds, []);
});
