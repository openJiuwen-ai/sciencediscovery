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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ProxyServer, ProxySettingsDetails } from "@sciencediscovery/schema";

import { apiFixture } from "../http.fixture.js";

const registry = "/api/proxy/servers";

async function payload<T>(response: Response, status: number): Promise<T> {
  const text = await response.text();
  assert.equal(response.status, status, text);
  return JSON.parse(text) as T;
}

test("creating a proxy server past the 50-server limit answers 400 and writes no record", async (context) => {
  const api = await apiFixture(context);
  const initial = (await payload<ProxySettingsDetails>(await api.request("/api/proxy/settings"), 200)).servers.length;
  assert.ok(initial <= 50, `the seeded proxy registry starts above the cap: ${initial}`);
  for (let count = initial; count < 50; count += 1) {
    await payload<ProxyServer>(
      await api.json(registry, { kind: "system", name: `Cap-${count + 1}` }, "POST"),
      201,
    );
  }
  assert.equal(
    (await payload<ProxySettingsDetails>(await api.request("/api/proxy/settings"), 200)).servers.length,
    50,
    "the 50th proxy server can still be created",
  );

  const refused = await payload<{ error: string }>(
    await api.json(registry, { kind: "system", name: "Cap-51" }, "POST"),
    400,
  );
  assert.deepEqual(refused, { error: "At most 50 proxy servers can be configured" });
  const after = (await payload<ProxySettingsDetails>(await api.request("/api/proxy/settings"), 200)).servers;
  assert.equal(after.length, 50, "the rejected create writes no record");
  assert.equal(after.some((server) => server.name === "Cap-51"), false);

  const log = await readFile(resolve(api.root, "logs", "api.log"), "utf8").catch(() => "");
  assert.doesNotMatch(log, /unclassified_request_error/);

  const removable = after.find((server) => server.name.startsWith("Cap-"));
  assert.ok(removable, "a created proxy server is present for delete and re-create");
  await payload(await api.request(`${registry}/${removable.id}`, { method: "DELETE" }), 200);
  const replaced = await payload<ProxyServer>(
    await api.json(registry, { kind: "system", name: "Cap-51" }, "POST"),
    201,
  );
  assert.equal(replaced.name, "Cap-51");
});
