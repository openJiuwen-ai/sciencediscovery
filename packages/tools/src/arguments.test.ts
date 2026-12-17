// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { invalidToolArguments, missingRequiredArguments, requiredArgumentsOf } from "./arguments.js";

test("a required argument counts as missing when it was left out or sent empty", () => {
  assert.deepEqual(missingRequiredArguments({ description: "Check the CSV" }, ["description", "prompt"]), ["prompt"]);
  assert.deepEqual(missingRequiredArguments({ description: "Check the CSV", prompt: "" }, ["description", "prompt"]), ["prompt"]);
  assert.deepEqual(missingRequiredArguments({ description: "Check the CSV", prompt: "   " }, ["description", "prompt"]), ["prompt"]);
  assert.deepEqual(missingRequiredArguments({ description: "", prompt: "do it" }, ["description", "prompt"]), ["description"]);
  assert.deepEqual(missingRequiredArguments({}, ["description", "prompt"]), ["description", "prompt"]);
  assert.deepEqual(missingRequiredArguments({ description: "Check the CSV", prompt: "do it" }, ["description", "prompt"]), []);
});

test("the tools that declare required arguments are listed by name", () => {
  const required = requiredArgumentsOf([
    { name: "task", requiredArguments: ["description", "prompt"] },
    { name: "read_file" },
    { name: "empty", requiredArguments: [] },
  ]);
  assert.deepEqual(required, { task: ["description", "prompt"] });
  assert.deepEqual(requiredArgumentsOf([]), {});
});

test("an invalid-arguments result tells the model the call can be re-issued", () => {
  const result = invalidToolArguments("Invalid task arguments: \"prompt\" is required.");
  assert.equal(result.isError, true);
  const details = result.details as { ok: boolean; error: { attempts: number; code: string; message: string; retryable: boolean } };
  assert.equal(details.ok, false);
  assert.equal(details.error.code, "INVALID_TOOL_ARGUMENTS");
  assert.equal(details.error.retryable, true);
  assert.equal(details.error.attempts, 1);
  assert.match(details.error.message, /"prompt" is required/);
  assert.deepEqual(JSON.parse(result.content[0]!.text), details);
});

test("a rejection says it never dispatched and names the field it refused (#2468 A8)", () => {
  const result = invalidToolArguments("wait_ms=90000 is outside 0..30000.", {
    constraint: "0..30000", field: "wait_ms", received: 90_000,
  });
  const details = result.details as { error: Record<string, unknown> };
  assert.equal(details.error["phase"], "validation");
  assert.equal(details.error["dispatched"], false, "a pre-dispatch rejection is not an execution failure");
  assert.equal(details.error["retryable"], true);
  assert.equal(details.error["field"], "wait_ms");
  assert.equal(details.error["received"], 90_000);
  assert.equal(details.error["constraint"], "0..30000");
  assert.deepEqual(JSON.parse(result.content[0]!.text), details);
});

test("a permission refusal is its own phase and names the policy code", () => {
  const result = invalidToolArguments("The user denied this command; nothing ran.", {
    code: "PERMISSION_DENIED", phase: "permission", retryable: false,
  });
  const details = result.details as { error: Record<string, unknown> };
  assert.equal(details.error["phase"], "permission");
  assert.equal(details.error["code"], "PERMISSION_DENIED");
  assert.equal(details.error["dispatched"], false);
  assert.equal(details.error["retryable"], false);
});

test("a quoted refusal value is bounded and never the whole argument object", () => {
  const long = "x".repeat(200);
  const result = invalidToolArguments("refused", { field: "command", received: long });
  const received = (result.details as { error: { received: string } }).error.received;
  assert.equal(received.length <= 64, true, "a long value is clipped instead of copied into the transcript");
  assert.match(received, /…$/u);

  const object = invalidToolArguments("refused", { field: "arguments", received: { secret: "value" } });
  assert.equal((object.details as { error: { received: string } }).error.received, "object");
  assert.doesNotMatch(JSON.stringify(object.details), /secret/u, "object content never reaches the transcript");
});
