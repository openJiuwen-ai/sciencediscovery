// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test, describe, before, after } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import type { Server, ServerResponse } from "node:http";
import { resolve } from "node:path";

import type { ServerConfig } from "./bootstrap/config.js";
import { closeApiServer, createApiServer, specialistErrorStatus } from "./http/index.js";
import { cleanupTempDir } from "./testing/temp-dir.js";

type Reply = { status: number; body: { error?: string } & Record<string, unknown> };

describe("the Specialist routes answer a rejected input as a client error", () => {
  const cleanups: Array<() => unknown> = [];
  let server: Server;
  let request!: (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown) => Promise<Reply>;
  after(async () => {
    const ordered = cleanups.reverse();
    await Promise.all(ordered.map((cleanup) => cleanup()));
  });
  before(async () => {
    const root = resolve(process.cwd(), ".tmp", `specialists-http-${Date.now()}-${process.pid}`);
    await mkdir(root, { recursive: true });
    const config: ServerConfig = {
      authToken: "test-token", dataDir: root, host: "127.0.0.1", port: 0,
      gatewayIdleTimeoutMs: 240_000, gatewayTurnTimeoutMs: 0, kernelIdleTimeoutMs: 0,
      modelCatalogPath: resolve(root, "absent.json"), paperPythonPath: resolve(root, "no-python"), paperWorkerPath: resolve(root, "no-worker"),
      permissionWaitTimeoutMs: 0, runnerExecTimeoutMs: 0, runnerMaxOutputBytes: 1_000_000, runnerMaxWorkspaceBytes: 10_737_418_240,
      runnerToken: "runner-test-token", runnerUrl: "http://127.0.0.1:1", sshConfigPath: resolve(root, "ssh-config"), staticDir: resolve(root, "no-web"),
      workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
      memoryGraph: { url: "http://127.0.0.1:1", internalToken: "test" },
      evolve: { url: "http://127.0.0.1:1", internalToken: "test" },
    };
    server = createApiServer(config);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    cleanups.push(async () => {
      await closeApiServer(server);
      await cleanupTempDir(root, { label: "specialists-http dataDir" });
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("the test server did not bind a TCP address");
    }
    const origin = `http://127.0.0.1:${address.port}`;
    request = async (method, path, body) => {
      const response = await fetch(`${origin}${path}`, {
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: { authorization: "Bearer test-token", "content-type": "application/json" },
        method,
      });
      return { body: await response.json() as { error?: string } & Record<string, unknown>, status: response.status };
    };
  });

  test("a taken Specialist name is a 400 that keeps the store's wording", async () => {
    const specialist = { connectorIds: [], description: "d", enabledSkillIds: [], instructions: "i", name: "duplicate-name subject" };
    const first = await request("POST", "/api/specialists", specialist);
    assert.equal(first.status, 201, "the first create is accepted");
    const second = await request("POST", "/api/specialists", specialist);
    assert.equal(second.status, 400, "a duplicate name is client input, not a server fault");
    assert.equal(second.body.error, "Specialist name already exists");
  });

  test("an unknown Specialist id on PUT is a 404", async () => {
    const response = await request("PUT", "/api/specialists/nope", { name: "nope renamed" });
    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Specialist not found");
  });

  test("an unknown Specialist id on DELETE is a 404", async () => {
    const response = await request("DELETE", "/api/specialists/nope");
    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Specialist not found");
  });

  test("editing a built-in Specialist is a 400 that says it is read-only", async () => {
    const response = await request("PUT", "/api/specialists/builtin-assessment-screener", { name: "assessment-screener renamed" });
    assert.equal(response.status, 400);
    assert.equal(response.body.error, "Built-in specialists are read-only; only their enabled flag can be toggled");
  });

  test("changing the Reviewer feedback policy is a 400 that says it is read-only", async () => {
    const response = await request("PUT", "/api/reviewer-specialist/settings", { enabled: true, feedbackPolicy: "repair" });
    assert.equal(response.status, 400);
    assert.equal(response.body.error, "Reviewer Specialist feedback policy is read-only; completed reviews always use record and the field cannot be changed");
    const current = await request("GET", "/api/reviewer-specialist/settings");
    assert.equal(current.status, 200);
    assert.deepEqual(current.body, { enabled: true, feedbackPolicy: "record" });
  });

  test("toggling a built-in Specialist's enabled flag still answers 200 and flips it", async () => {
    const response = await request("PUT", "/api/specialists/builtin-assessment-screener", { enabled: false });
    assert.equal(response.status, 200, "the enabled toggle stays the documented writable field");
    assert.equal(response.body.enabled, false);
    const listed = await request("GET", "/api/specialists");
    assert.equal(listed.status, 200);
    const screener = (listed.body as unknown as Array<{ enabled: boolean; id: string }>).find((entry) => entry.id === "builtin-assessment-screener");
    assert.equal(screener?.enabled, false, "the toggle is persisted, not just echoed");
  });

  test("deleting a built-in Specialist still answers 400 and keeps its message", async () => {
    const response = await request("DELETE", "/api/specialists/builtin-assessment-screener");
    assert.equal(response.status, 400);
    assert.equal(response.body.error, "Built-in specialists cannot be deleted");
  });

  test("a custom Specialist can be disabled, edited while disabled, and enabled again", async () => {
    const created = await request("POST", "/api/specialists", {
      name: "custom toggle subject", description: "d", instructions: "i",
    });
    assert.equal(created.status, 201);
    const path = `/api/specialists/${created.body.id}`;
    const disabled = await request("PUT", path, { enabled: false });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.body.enabled, false);
    const edited = await request("PUT", path, { description: "edited while disabled" });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.enabled, false);
    const listed = await request("GET", "/api/specialists");
    assert.equal((listed.body as unknown as Array<{ id: string; enabled?: boolean }>).find(s => s.id === created.body.id)?.enabled, false);
    const invalid = await request("PUT", path, { enabled: "yes" });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, "enabled must be a boolean");
    const enabled = await request("PUT", path, { enabled: true });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.body.enabled, true);
    assert.equal(enabled.body.description, "edited while disabled");
  });

  test("specific capability access round-trips even with no lists", async () => {
    const created = await request("POST", "/api/specialists", {
      capabilityAccess: "specific",
      connectorIds: [],
      description: "d",
      enabledSkillIds: [],
      instructions: "i",
      name: "specific empty subject",
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.capabilityAccess, "specific");
    const listed = await request("GET", "/api/specialists");
    const stored = (listed.body as unknown as Array<{ capabilityAccess?: string; id: string }>)
      .find((entry) => entry.id === created.body.id);
    assert.equal(stored?.capabilityAccess, "specific", "an empty specific selection is not confused with full access");
  });

  test("a legacy Specialist without capabilityAccess infers it from its lists", async () => {
    const listed = await request("POST", "/api/specialists", {
      connectorIds: ["pubmed"],
      description: "d",
      enabledSkillIds: [],
      instructions: "i",
      name: "legacy specific subject",
    });
    assert.equal(listed.status, 201);
    assert.equal(listed.body.capabilityAccess, "specific", "a non-empty list keeps its restrictive meaning");
    const empty = await request("POST", "/api/specialists", {
      connectorIds: [],
      description: "d",
      enabledSkillIds: [],
      instructions: "i",
      name: "legacy all subject",
    });
    assert.equal(empty.status, 201);
    assert.equal(empty.body.capabilityAccess, "all", "two empty lists keep the inherited meaning");
  });

  test("a PUT with an unavailable skill id is still rejected", async () => {
    const created = await request("POST", "/api/specialists", {
      description: "d",
      instructions: "i",
      name: "unavailable skill PUT subject",
    });
    assert.equal(created.status, 201);
    const response = await request("PUT", `/api/specialists/${created.body.id}`, { enabledSkillIds: ["removed-skill"] });
    assert.equal(response.status, 400);
    assert.equal(response.body.error, "Specialist skills are unavailable: removed-skill");
  });

  test("a name-only PUT keeps an all-mode Specialist's own lists", async () => {
    const created = await request("POST", "/api/specialists", {
      capabilityAccess: "all",
      connectorIds: ["pubmed"],
      description: "d",
      enabledSkillIds: ["code-engineer"],
      instructions: "i",
      name: "all mode lists subject",
    });
    assert.equal(created.status, 201);
    const updated = await request("PUT", `/api/specialists/${created.body.id}`, { name: "all mode lists renamed" });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.capabilityAccess, "all");
    assert.deepEqual(updated.body.connectorIds, ["pubmed"], "full access keeps its own connector");
    assert.deepEqual(updated.body.enabledSkillIds, ["code-engineer"], "full access keeps its own skill");
  });

  test("a PUT without runtime preserves the stored advanced runtime options", async () => {
    const runtime = {
      execution: "direct",
      fallback: false,
      kind: "codex",
      model: "gpt-5.5",
      reasoningEffort: "high",
      timeoutSeconds: 120,
    };
    const created = await request("POST", "/api/specialists", {
      description: "d",
      instructions: "i",
      name: "runtime preservation subject",
      runtime,
    });
    assert.equal(created.status, 201);
    const updated = await request("PUT", `/api/specialists/${created.body.id}`, {
      description: "renamed only",
      name: "runtime preservation renamed",
    });
    assert.equal(updated.status, 200);
    assert.deepEqual(updated.body.runtime, runtime, "omitting runtime must not erase the stored options");
  });

  test("a removed skill cannot block a custom Specialist's flag-only PUT", async () => {
    const skill = await request("POST", "/api/skills", { name: "removed-toggle-skill", description: "temporary", instructions: "Check data." });
    assert.equal(skill.status, 201);
    assert.equal(typeof skill.body.id, "string");
    const skillId = String(skill.body.id);
    const created = await request("POST", "/api/specialists", { name: "Removed skill HTTP subject", description: "d", instructions: "i", enabledSkillIds: [skillId] });
    assert.equal(created.status, 201);
    assert.equal((await request("DELETE", `/api/skills/${encodeURIComponent(skillId)}`)).status, 200);
    const path = `/api/specialists/${created.body.id}`;
    const disabled = await request("PUT", path, { enabled: false });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.body.enabled, false);
    assert.equal((await request("PUT", path, { enabled: true })).body.enabled, true);
    const repaired = await request("PUT", path, { enabledSkillIds: [] });
    assert.equal(repaired.status, 200);
    assert.deepEqual(repaired.body.enabledSkillIds, []);
  });

  // One declaration per rejection the settings pane can provoke, driven through
  test("session creation rejects a Specialist disabled after selection and preserves earlier bindings", async () => {
    const specialist = await request("POST", "/api/specialists", { name: "Session binding subject", description: "d", instructions: "i" });
    assert.equal(specialist.status, 201);
    const project = await request("POST", "/api/projects", { name: "Specialist binding workspace" });
    assert.equal(project.status, 201);
    const path = `/api/projects/${project.body.id}/sessions`;
    const binding = { title: "Bound session", specialistId: specialist.body.id };
    const first = await request("POST", path, binding);
    assert.equal(first.status, 201);
    assert.equal(first.body.specialistId, specialist.body.id);
    const before = await request("GET", path);
    assert.equal((await request("PUT", `/api/specialists/${specialist.body.id}`, { enabled: false })).status, 200);
    const refused = await request("POST", path, binding);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "SPECIALIST_DISABLED");
    assert.deepEqual((await request("GET", path)).body, before.body);
    assert.equal((await request("GET", `/api/sessions/${first.body.id}`)).body.specialistId, specialist.body.id);
  });

  test("session creation rejects a nonexistent Specialist with 404 and creates no session", async () => {
    const project = await request("POST", "/api/projects", { name: "Missing specialist create workspace" });
    assert.equal(project.status, 201);
    const path = `/api/projects/${project.body.id}/sessions`;
    const before = await request("GET", path);
    assert.equal(before.status, 200);
    const refused = await request("POST", path, { title: "Unbound session", specialistId: "missing-abc123" });
    assert.equal(refused.status, 404);
    assert.equal(refused.body.error, "Specialist not found");
    assert.equal(refused.body.code, "SPECIALIST_NOT_FOUND");
    assert.deepEqual((await request("GET", path)).body, before.body, "a refused create must not add a session");
  });

  test("PATCH /api/sessions/:id rejects a nonexistent Specialist with 404 and keeps the existing binding", async () => {
    const specialist = await request("POST", "/api/specialists", { name: "PATCH binding subject", description: "d", instructions: "i" });
    assert.equal(specialist.status, 201);
    const project = await request("POST", "/api/projects", { name: "PATCH binding workspace" });
    assert.equal(project.status, 201);
    const sessionsPath = `/api/projects/${project.body.id}/sessions`;
    const bound = await request("POST", sessionsPath, { title: "Bound session", specialistId: specialist.body.id });
    assert.equal(bound.status, 201);
    const unbound = await request("POST", sessionsPath, { title: "Unbound session" });
    assert.equal(unbound.status, 201);
    assert.equal(unbound.body.specialistId, undefined);

    const boundPatch = await request("PATCH", `/api/sessions/${bound.body.id}`, { specialistId: "missing-abc123" });
    assert.equal(boundPatch.status, 404);
    assert.equal(boundPatch.body.error, "Specialist not found");
    assert.equal(boundPatch.body.code, "SPECIALIST_NOT_FOUND");
    assert.equal((await request("GET", `/api/sessions/${bound.body.id}`)).body.specialistId, specialist.body.id,
      "the existing specialist binding must survive a rejected PATCH");

    const unboundPatch = await request("PATCH", `/api/sessions/${unbound.body.id}`, { specialistId: "missing-abc123" });
    assert.equal(unboundPatch.status, 404);
    assert.equal(unboundPatch.body.error, "Specialist not found");
    assert.equal(unboundPatch.body.code, "SPECIALIST_NOT_FOUND");
    assert.equal((await request("GET", `/api/sessions/${unbound.body.id}`)).body.specialistId, undefined,
      "a rejected PATCH must not bind a previously unbound session");
  });

  test("session update rejects a disabled Specialist without persisting the binding", async () => {
    const specialist = await request("POST", "/api/specialists", { name: "Session update disabled subject", description: "d", instructions: "i" });
    assert.equal(specialist.status, 201);
    assert.equal((await request("PUT", `/api/specialists/${specialist.body.id}`, { enabled: false })).status, 200);
    const project = await request("POST", "/api/projects", { name: "Session update disabled workspace" });
    assert.equal(project.status, 201);
    const created = await request("POST", `/api/projects/${project.body.id}/sessions`, { title: "Unbound session" });
    assert.equal(created.status, 201);
    const path = `/api/sessions/${created.body.id}`;
    const before = await request("GET", path);
    assert.equal(before.body.specialistId, undefined);
    const refused = await request("PATCH", path, { specialistId: specialist.body.id });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "SPECIALIST_DISABLED");
    const after = await request("GET", path);
    assert.equal(after.body.specialistId, undefined, "the refused binding is not persisted");
    assert.equal(after.body.updatedAt, before.body.updatedAt, "a refused binding does not mutate the session");
  });

  test("session update clears a binding and keeps unrelated edits on an already-bound disabled Specialist", async () => {
    const specialist = await request("POST", "/api/specialists", { name: "Session update bound subject", description: "d", instructions: "i" });
    assert.equal(specialist.status, 201);
    const project = await request("POST", "/api/projects", { name: "Session update bound workspace" });
    assert.equal(project.status, 201);
    const created = await request("POST", `/api/projects/${project.body.id}/sessions`, {
      title: "Bound session", specialistId: specialist.body.id,
    });
    assert.equal(created.status, 201);
    assert.equal((await request("PUT", `/api/specialists/${specialist.body.id}`, { enabled: false })).status, 200);
    const path = `/api/sessions/${created.body.id}`;
    const renamed = await request("PATCH", path, { title: "Renamed after disable" });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.title, "Renamed after disable");
    assert.equal(renamed.body.specialistId, specialist.body.id, "an unrelated edit keeps the existing binding");
    const resent = await request("PATCH", path, { specialistId: specialist.body.id });
    assert.equal(resent.status, 200, "resending the unchanged binding is not a new binding");
    assert.equal(resent.body.specialistId, specialist.body.id);
    const cleared = await request("PATCH", path, { specialistId: null });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.specialistId, undefined, "null clears the binding");
    assert.equal((await request("GET", path)).body.specialistId, undefined);
  });

  test("session update binds an enabled Specialist", async () => {
    const specialist = await request("POST", "/api/specialists", { name: "Session update enabled subject", description: "d", instructions: "i" });
    assert.equal(specialist.status, 201);
    assert.equal((await request("PUT", `/api/specialists/${specialist.body.id}`, { enabled: true })).status, 200);
    const project = await request("POST", "/api/projects", { name: "Session update enabled workspace" });
    assert.equal(project.status, 201);
    const created = await request("POST", `/api/projects/${project.body.id}/sessions`, { title: "Unbound enabled session" });
    assert.equal(created.status, 201);
    const path = `/api/sessions/${created.body.id}`;
    const bound = await request("PATCH", path, { specialistId: specialist.body.id });
    assert.equal(bound.status, 200);
    assert.equal(bound.body.specialistId, specialist.body.id);
    assert.equal((await request("GET", path)).body.specialistId, specialist.body.id);
  });

  test("prompt examples round-trip through the API and invalid examples are client errors", async () => {
    const created = await request("POST", "/api/specialists", { name: "Example HTTP author", description: "d", instructions: "i", promptExamples: ["Check a dataset"] });
    assert.equal(created.status, 201);
    assert.deepEqual(created.body.promptExamples, ["Check a dataset"]);
    const path = `/api/specialists/${created.body.id}`;
    for (const examples of ["not-an-array", [12], [""], ["x".repeat(1001)], Array(11).fill("example")]) {
      assert.equal((await request("PUT", path, { promptExamples: examples })).status, 400);
    }
    assert.equal((await request("PUT", "/api/specialists/builtin-assessment-screener", { promptExamples: ["change"] })).status, 400);
    assert.deepEqual((await request("PUT", path, { description: "updated" })).body.promptExamples, ["Check a dataset"]);
    assert.deepEqual((await request("PUT", path, { promptExamples: [] })).body.promptExamples, []);
  });

  // One declaration per rejection the settings pane can provoke, driven through
  // the real store: the wording lives in services/api/src/store.ts, so a change
  // there fails this route test instead of only a hand-copied helper list.
  const specialist: (name: string, extra?: Record<string, unknown>) => Record<string, unknown> =
    (name, extra = {}) => ({ connectorIds: [], description: "d", enabledSkillIds: [], instructions: "i", name, ...extra });

  async function expectClientRejection(
    method: "POST" | "PUT",
    path: string,
    body: Record<string, unknown>,
    wording: string,
  ): Promise<void> {
    const response = await request(method, path, body);
    assert.equal(response.status, 400, "a rejection the store raises is client input, not a server fault");
    assert.equal(response.body.error, wording);
  }

  test("a missing name is a 400 that keeps the store's wording", async () => {
    await expectClientRejection("POST", "/api/specialists", { description: "d", instructions: "i" },
      "Specialist name is required");
  });

  test("an over-long description is a 400 that keeps the store's wording", async () => {
    await expectClientRejection("POST", "/api/specialists",
      specialist("long description subject", { description: "d".repeat(501) }),
      "Specialist description must be 1-500 characters");
  });

  test("an over-long instruction set is a 400 that keeps the store's wording", async () => {
    await expectClientRejection("POST", "/api/specialists",
      specialist("long instructions subject", { instructions: "i".repeat(20_001) }),
      "Specialist instructions must be 1-20000 characters");
  });

  test("an unknown skill is a 400 that keeps the store's wording", async () => {
    await expectClientRejection("POST", "/api/specialists",
      specialist("unknown skill subject", { enabledSkillIds: ["nope"] }),
      "Specialist skills are unavailable: nope");
  });

  test("an unknown connector is a 400 that keeps the store's wording", async () => {
    await expectClientRejection("POST", "/api/specialists",
      specialist("unknown connector subject", { connectorIds: ["nope"] }),
      "Specialist connectors are unavailable: nope");
  });

  test("an invalid capabilityAccess on POST is a 400 and creates no Specialist", async () => {
    for (const capabilityAccess of ["invalid-mode", ""]) {
      const name = `invalid capability access ${capabilityAccess || "empty"}`;
      await expectClientRejection("POST", "/api/specialists",
        specialist(name, { capabilityAccess }),
        "Specialist capabilityAccess must be all or specific");
      const listed = await request("GET", "/api/specialists");
      assert.equal(listed.status, 200);
      assert.equal((listed.body as unknown as Array<{ name: string }>).some((entry) => entry.name === name), false,
        "an invalid capabilityAccess must not persist a Specialist");
    }
  });

  test("an invalid capabilityAccess on PUT is a 400 and leaves the Specialist unchanged", async () => {
    const created = await request("POST", "/api/specialists", {
      capabilityAccess: "specific",
      connectorIds: ["pubmed"],
      description: "original description",
      enabledSkillIds: ["code-engineer"],
      instructions: "original instructions",
      name: "invalid capability access PUT subject",
    });
    assert.equal(created.status, 201);
    const path = `/api/specialists/${created.body.id}`;
    for (const capabilityAccess of ["invalid-mode", ""]) {
      await expectClientRejection("PUT", path, {
        capabilityAccess,
        description: "changed description",
        name: "changed name",
      }, "Specialist capabilityAccess must be all or specific");
      const listed = await request("GET", "/api/specialists");
      assert.equal(listed.status, 200);
      const stored = (listed.body as unknown as Array<Record<string, unknown>>).find((entry) => entry.id === created.body.id);
      assert.deepEqual(stored, created.body, "a rejected PUT must not change the stored Specialist");
    }
  });

  test("a non-boolean enabled toggle is a 400 that keeps the store's wording", async () => {
    await expectClientRejection("PUT", "/api/specialists/builtin-assessment-screener", { enabled: "yes" },
      "enabled must be a boolean");
  });

  test("a body that parses to a non-object is a 400, not a server fault", async () => {
    const created = await request("POST", "/api/specialists", null);
    assert.equal(created.status, 400, "a bare null body is malformed input, not a fault");
    assert.equal(created.body.error, "Request body must be a JSON object");
    const updated = await request("PUT", "/api/specialists/builtin-assessment-screener", null);
    assert.equal(updated.status, 400, "the built-in PUT rejects it the same way");
    assert.equal(updated.body.error, "Request body must be a JSON object");
    const array = await request("POST", "/api/specialists", []);
    assert.equal(array.status, 400, "an array carries no Specialist fields either");
  });

  test("a failed catalogue save is a 500, not a relabelled 400", async (context) => {
    // The settings store has no injection seam, so fail the HTTPS response
    // itself and throw the shape a real store fault has: `node:sqlite`'s
    // "cannot start a transaction within a transaction" carries
    // `code: "ERR_SQLITE_ERROR"`, which the shared classifier would read as
    // client input because of the word "cannot".
    server.prependOnceListener("request", (_request, response) => {
      const writeHead = response.writeHead.bind(response as ServerResponse);
      let injected = false;
      context.mock.method(response as ServerResponse, "writeHead", (...args: Parameters<ServerResponse["writeHead"]>) => {
        if (!injected) {
          injected = true;
          throw Object.assign(new Error("cannot start a transaction within a transaction"), { code: "ERR_SQLITE_ERROR" });
        }
        return writeHead(...args);
      });
    });
    const response = await request("POST", "/api/specialists", {
      connectorIds: [], description: "d", enabledSkillIds: [], instructions: "i", name: "internal-fault subject",
    });
    assert.equal(response.status, 500, "an unexpected fault must not be claimed as client input");
    assert.equal(response.body.error, "Internal server error");
  });
});

test("a store fault that is not the store's own rejection is never relabelled 400", () => {
  assert.equal(specialistErrorStatus(new Error("Specialist not found")), 404);
  assert.equal(specialistErrorStatus(new Error("Specialist name already exists")), 400);
  assert.equal(specialistErrorStatus(new Error("Built-in specialists are read-only; only their enabled flag can be toggled")), 400);
  assert.equal(specialistErrorStatus(new Error("Specialist skills are unavailable: nope")), 400);
  assert.equal(specialistErrorStatus(new Error("Specialist capabilityAccess must be all or specific")), 400);
  assert.equal(specialistErrorStatus(new Error("enabled must be a boolean")), 400);
  for (const fault of [new Error("Catalog database is not initialized"), new TypeError("database is locked"), new Error("ENOTDIR: not a directory")]) {
    assert.equal(specialistErrorStatus(fault), undefined,
      `an unexpected fault is answered 500 by the route, not claimed as client input: ${fault.message}`);
  }
});

test("every rejection the Specialist store raises is still a client error", () => {
  // The exact wording of services/api/src/store.ts, one entry per throw. A store
  // rejection that loses its mapping silently becomes a 500 the settings pane
  // cannot explain, so each one is pinned by its own message.
  const rejections = [
    "Specialist not found",
    "Specialist name is required",
    "Specialist description is required",
    "Specialist description must be 1-500 characters",
    "Specialist instructions must be 1-20000 characters",
    "Specialist capabilityAccess must be all or specific",
    "Specialist prompt examples must contain at most 10 nonempty strings of 1-1000 characters",
    "Specialist allowedTools must contain at most 128 exact tool names",
    "Specialist allowedTools requires native runtime",
    "Specialist name already exists",
    "Specialist skills are unavailable: nope",
    "Specialist connectors are unavailable: nope",
    "Built-in specialists are read-only; only their enabled flag can be toggled",
    "Built-in specialists cannot be deleted",
    "Specialist is referenced by a Session or subagent and cannot be deleted",
    "enabled must be a boolean",
  ];
  for (const message of rejections) {
    const status = specialistErrorStatus(new Error(message));
    assert.equal(status, message === "Specialist not found" ? 404 : 400,
      `the store's own rejection must keep its status, not fall through to 500: ${message}`);
  }
});

test("the helper claims no fault the store did not raise", () => {
  // This covers the mapping only; the route's 500 is proven above, against a
  // coded `node:sqlite` fault. These messages all match the legacy
  // isKnownClientInputError patterns, so they are exactly the ones the helper
  // must leave alone.
  const faults = [
    "Catalog contains an unknown value",
    "the scheduler must not be unlocked here",
    "sqlite cannot open the catalog database",
    "secret storage is unavailable",
  ];
  for (const message of faults) {
    assert.equal(specialistErrorStatus(new Error(message)), undefined,
      `only the store's own wording is a client error; the helper must leave this one: ${message}`);
  }
});
