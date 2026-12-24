// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { ReportReferenceBuffer } from "./report-references.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

test("publication snapshots are non-destructive, context scoped, and keep reservations after commit", () => {
  const buffer = new ReportReferenceBuffer();
  const reference = { id: "ev-1", kind: "evidence" as const, label: "evidence1" };
  buffer.addReference("main", reference);
  buffer.addReference("main", reference);
  buffer.addClaim("main", "claim-1");
  buffer.addClaim("main", "claim-1");
  const childReference = { id: "child-ev-1", kind: "evidence" as const, label: "evidence1" };
  buffer.addReference("child", childReference);
  buffer.addClaim("child", "child-claim");
  const failed = buffer.snapshot("main");
  assert.ok(failed.references[0]);
  failed.references[0].id = "tampered";
  assert.deepEqual(buffer.snapshot("main").references, [reference], "a failed/modified snapshot cannot consume or mutate pending state");
  const firstPublication = buffer.snapshot("main");
  firstPublication.commit(); firstPublication.commit();
  // A successful publication must not consume the turn's reservations: a
  // second report version published in the same turn still resolves them.
  const secondPublication = buffer.snapshot("main");
  assert.deepEqual(secondPublication.references, [reference]);
  assert.deepEqual(secondPublication.claimIds, ["claim-1"]);
  // Entries appended after the first snapshot are visible too, and other
  // execution contexts stay isolated.
  buffer.addReference("main", { id: "ev-2", kind: "evidence", label: "evidence2" });
  buffer.addClaim("main", "claim-2");
  secondPublication.commit();
  assert.deepEqual(buffer.snapshot("main").references.map(ref => ref.label), ["evidence1", "evidence2"]);
  assert.deepEqual(buffer.snapshot("main").claimIds, ["claim-1", "claim-2"]);
  assert.deepEqual(buffer.snapshot("child").references, [childReference]);
  assert.deepEqual(buffer.snapshot("child").claimIds, ["child-claim"]);
  buffer.snapshot().commit();
  assert.deepEqual(buffer.snapshot().references, [
    reference,
    childReference,
    { id: "ev-2", kind: "evidence", label: "evidence2" },
  ]);
  assert.deepEqual(buffer.snapshot().claimIds, ["claim-1", "child-claim", "claim-2"]);
});
