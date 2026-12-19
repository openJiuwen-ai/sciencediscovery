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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { apiFixture } from "./http.fixture.js";

test("apiFixture sets config.port to the bound port before createApiServer runs on start and restart", async (t) => {
  const previous = process.env.SCIENCE_AGENT_EXECUTOR;
  process.env.SCIENCE_AGENT_EXECUTOR = "jiuwenswarm";
  t.after(async () => {
    if (previous === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR;
    else process.env.SCIENCE_AGENT_EXECUTOR = previous;
  });

  const observedPorts: number[] = [];
  const api = await apiFixture(t, { port: 0 }, {}, {
    createServer: (config) => {
      assert.ok(config, "expected apiFixture to pass a ServerConfig");
      observedPorts.push(config.port);
      return createHttpServer((_request, response) => {
        response.statusCode = 204;
        response.end();
      });
    },
  });

  const firstBoundPort = Number(new URL(api.origin).port);
  assert.ok(firstBoundPort > 0, "expected a non-zero bound port on initial start");
  assert.equal(observedPorts.at(-1), firstBoundPort);

  await api.stop();
  await api.start();

  const secondBoundPort = Number(new URL(api.origin).port);
  assert.ok(secondBoundPort > 0, "expected a non-zero bound port on restart");
  assert.equal(observedPorts.at(-1), secondBoundPort);
});
