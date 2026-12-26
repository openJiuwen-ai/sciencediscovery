// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import assert from "node:assert/strict";

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import { ApiRequestError } from "../src/api/client.js";
import {
  enableCreatedSkills,
  retryEnableCreatedSkills,
  subscribeGitSkillImportEnableFailure,
  type GitSkillImportEnableFailure,
} from "../src/app/git-skill-import-job.js";
import type { GitSkillImportJob } from "../src/api/types.js";
import { TEXT } from "../src/text.js";
import { StubClient } from "./api-stub.js";

const job = (imported: GitSkillImportJob["imported"], id = "job-1"): GitSkillImportJob => ({
  done: imported.length,
  failures: [],
  id,
  imported,
  startedAt: "2026-11-20T00:00:00.000Z",
  status: "done",
  total: imported.length,
});

test("a finished import switches on only the packages it created", async () => {
  const stub = new StubClient()
    .reply({ backend: "jiuwenswarm", skills: [] })
    .reply({});
  await enableCreatedSkills(stub.asClient(), job([
    { created: true, id: "new-skill" },
    { created: false, id: "updated-skill" },
  ]));
  assert.deepEqual(
    stub.calls.map((call) => [call.path, call.init.method ?? "GET"]),
    [
      ["/api/jiuwenswarm/skills", "GET"],
      ["/api/jiuwenswarm/skills-by-id/new-skill", "PUT"],
    ],
  );
});

test("the pane and the store share one enable run per job", async () => {
  const stub = new StubClient()
    .reply({ backend: "jiuwenswarm", skills: [] })
    .reply({});
  const shared = job([{ created: true, id: "new-skill" }], "job-dedupe");
  await Promise.all([
    enableCreatedSkills(stub.asClient(), shared),
    enableCreatedSkills(stub.asClient(), shared),
  ]);
  assert.deepEqual(
    stub.calls.map((call) => call.path),
    ["/api/jiuwenswarm/skills", "/api/jiuwenswarm/skills-by-id/new-skill"],
  );
});

test("an unconfigured backend has no switches to turn on", async () => {
  const stub = new StubClient().reply({ backend: "unconfigured", skills: [] });
  await enableCreatedSkills(stub.asClient(), job([{ created: true, id: "new-skill" }], "job-2"));
  assert.deepEqual(stub.calls.map((call) => call.path), ["/api/jiuwenswarm/skills"]);
});

test("a Hyperbot backend also switches on the packages the import created", async () => {
  const stub = new StubClient()
    .reply({ backend: "hyperbot", skills: [] })
    .reply({});
  await enableCreatedSkills(stub.asClient(), job([{ created: true, id: "new-skill" }], "job-hyperbot"));
  assert.deepEqual(
    stub.calls.map((call) => [call.path, call.init.method ?? "GET"]),
    [
      ["/api/jiuwenswarm/skills", "GET"],
      ["/api/jiuwenswarm/skills-by-id/new-skill", "PUT"],
    ],
  );
});

test("a package Hyperbot refuses to load is reported as unsupported and not retried", async () => {
  const stub = new StubClient()
    .reply({ backend: "hyperbot", skills: [] })
    .fail(new ApiRequestError("Skill not found: bad-header", 404));
  const shared = job([{ created: true, id: "bad-header" }], "job-hyperbot-404");
  const seen: Array<GitSkillImportEnableFailure | undefined> = [];
  const unsubscribe = subscribeGitSkillImportEnableFailure((failure) => seen.push(failure));
  try {
    const outcome = await enableCreatedSkills(stub.asClient(), shared);
    assert.deepEqual(outcome.failed, [{
      id: "bad-header",
      message: TEXT.settings.skills.hyperbotUnsupported,
      retryable: false,
    }]);
    assert.equal(seen.at(-1)?.jobId, "job-hyperbot-404");
    assert.equal(seen.at(-1)?.message, TEXT.settings.skills.hyperbotUnsupported);
    assert.equal(seen.at(-1)?.retryable, false);
    const callsBeforeRetry = stub.calls.length;
    await retryEnableCreatedSkills(stub.asClient(), shared);
    assert.equal(stub.calls.length, callsBeforeRetry, "an unsupported package is not retried");
  } finally { unsubscribe(); }
});

test("an enable run that failed is reported and can be tried again", async () => {
  const stub = new StubClient()
    // First run: the runtime is unreachable.
    .fail(new ApiRequestError("JiuwenSwarm is unreachable", 503))
    // Second run: it answers, and the switch is accepted.
    .reply({ backend: "jiuwenswarm", skills: [] })
    .reply({});
  const shared = job([{ created: true, id: "new-skill" }], "job-retry");
  const seen: Array<GitSkillImportEnableFailure | undefined> = [];
  const unsubscribe = subscribeGitSkillImportEnableFailure((failure) => seen.push(failure));
  try {
    const first = await enableCreatedSkills(stub.asClient(), shared);
    assert.deepEqual(first.failed.map((entry) => entry.id), ["new-skill"]);
    assert.equal(seen.at(-1)?.jobId, "job-retry");
    assert.equal(seen.at(-1)?.count, 1);
    assert.equal(seen.at(-1)?.message, "JiuwenSwarm is unreachable");

    // A plain call still shares the failed run; the explicit retry is what
    // starts a fresh one.
    const sharedAgain = await enableCreatedSkills(stub.asClient(), shared);
    assert.equal(sharedAgain.failed.length, 1);
    assert.equal(stub.calls.length, 1);
    const second = await retryEnableCreatedSkills(stub.asClient(), shared);
    assert.deepEqual(second.failed, []);
    assert.deepEqual(
      stub.calls.map((call) => call.path),
      [
        "/api/jiuwenswarm/skills",
        "/api/jiuwenswarm/skills",
        "/api/jiuwenswarm/skills-by-id/new-skill",
      ],
    );
    assert.equal(seen.at(-1), undefined);
  } finally { unsubscribe(); }
});

test("an enable request that fails names the package that stayed off", async () => {
  const stub = new StubClient()
    .reply({ backend: "jiuwenswarm", skills: [] })
    .fail(new ApiRequestError("the switch refused the write", 500));
  const outcome = await enableCreatedSkills(stub.asClient(), job([
    { created: true, id: "stays-off" },
  ], "job-put-fail"));
  assert.deepEqual(outcome.failed, [{
    id: "stays-off",
    message: "the switch refused the write",
    retryable: true,
  }]);
});
