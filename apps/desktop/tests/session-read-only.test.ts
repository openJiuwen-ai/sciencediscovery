// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { listedSession, openSessionRecord, sessionReadOnly } from "../src/app/session-read-only.js";
import { catalogSession } from "./support/workspace-catalog.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const timestamp = "2026-01-01T00:00:00.000Z";

test("a listed imported snapshot is read-only before its detail arrives", () => {
  const snapshot = {
    ...catalogSession("snapshot-A"),
    researchSnapshot: {
      role: "imported_snapshot" as const, state: "ready" as const, sessionIds: ["snapshot-A"],
      packageChecksum: "fixture", operationId: "source", createdAt: timestamp, continuationAvailable: true,
    },
  };
  const ordinary = catalogSession("away");
  const listed = listedSession({ p: [snapshot, ordinary] }, "snapshot-A");
  assert.equal(sessionReadOnly(openSessionRecord(undefined, listed)), "evidence");
  assert.equal(sessionReadOnly(openSessionRecord(undefined, ordinary)), undefined);
});
