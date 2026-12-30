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

import React from "react";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { afterEach, test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import type { HyperbotConnectionPatch, HyperbotConnectionStatus } from "../src/api/hyperbot.js";
import { getHyperbotConnection, updateHyperbotConnection } from "../src/api/hyperbot.js";
import { setLanguage, TEXT } from "../src/text.js";
import { HyperbotSetupScreen } from "../src/views/HyperbotSetupScreen.js";
import { StubClient, json } from "./api-stub.js";

Object.defineProperty(globalThis, "document", {
  configurable: true,
  writable: true,
  value: { addEventListener() {}, documentElement: { lang: "" }, removeEventListener() {} },
});

afterEach(() => setLanguage("en"));

const unconfigured: HyperbotConnectionStatus = {
  enabled: true,
  configured: false,
  missing: ["url", "token", "modelRoute", "model"],
  source: null,
  hasToken: false,
  hasGatewayToken: false,
};

test("the first-run guide does not point to the removed settings page in either locale", () => {
  for (const language of ["zh-CN", "en"] as const) {
    setLanguage(language);
    assert.doesNotMatch(TEXT.boot.hyperbotBody, /设置|Settings/u);
  }
});

test("the first-run guide is actionable and lists exactly what is missing", () => {
  setLanguage("zh-CN");
  const html = renderToStaticMarkup(
    <HyperbotSetupScreen
      client={new StubClient().asClient()}
      onConfigured={() => undefined}
      onSkip={() => undefined}
      status={{ missing: ["url", "token", "modelRoute", "model"] }}
    />,
  );
  assert.ok(html.includes(TEXT.boot.hyperbotTitle));
  assert.ok(html.includes(TEXT.boot.hyperbotBody));
  assert.ok(html.includes("SCIENCE_AGENT_HYPERBOT_URL"));
  assert.ok(html.includes("SCIENCE_AGENT_HYPERBOT_TOKEN"));
  assert.ok(html.includes("SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE"));
  assert.ok(html.includes("GATEWAY_TOKEN"));
  assert.ok(html.includes(TEXT.boot.hyperbotSave));
  assert.ok(html.includes(TEXT.boot.hyperbotLater), "the reader can continue without a connection");
  assert.ok(!html.includes(TEXT.boot.hyperbotOpenSettings));
  // The guide explains the failure it replaced instead of only offering Retry.
  assert.ok(!html.includes(TEXT.boot.retry));
});

test("the connection client uses the documented routes and a token-only field set", async () => {
  const client = new StubClient();
  client.reply({ ...unconfigured });
  assert.deepEqual(await getHyperbotConnection(client.asClient()), unconfigured);
  assert.equal(client.calls[0]?.path, "/api/hyperbot/connection");

  const patch: HyperbotConnectionPatch = { url: "https://hyperbot.example.test", token: "science-hyperbot-fixture-token" };
  client.reply({ ...unconfigured, url: patch.url, hasToken: true, missing: ["modelRoute", "model"] });
  const saved = await updateHyperbotConnection(client.asClient(), patch);
  assert.equal(client.calls[1]?.path, "/api/hyperbot/connection");
  assert.equal(client.calls[1]?.init.method, "PUT");
  assert.deepEqual(json(client.calls[1]!), patch);
  assert.deepEqual(saved.missing, ["modelRoute", "model"]);
});
