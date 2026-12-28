// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { before, describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});

import assert from "node:assert/strict";
import { register } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { ApiClient } from "../src/api/client.js";
import type { ModelProfile, ModelProvider } from "../src/api/types.js";
import type { WorkspaceActions, WorkspaceState } from "../src/app/use-workspace.js";
import { TEXT } from "../src/text.js";

const ACCOUNT_GATEWAY = "https://accounts.example.test";
const CREDITS_BASE = `${ACCOUNT_GATEWAY}/v1`;
const CUSTOM_BASE = "https://custom.example.test/v1";
const FORGED_BASE = `${ACCOUNT_GATEWAY}/v1.evil`;

// `accountsBaseUrl()` reads Vite's build-time `VITE_ACCOUNTS_API`. node:test has
// no Vite pipeline, so the same test-only global and loader the App render
// harness uses supplies the gateway before ModelSettings resolves it.
Object.assign(globalThis, { __SCIENCEDISCOVERY_TEST_ENV__: { VITE_ACCOUNTS_API: ACCOUNT_GATEWAY } });
register("./support/render-css-loader.mjs", import.meta.url);

let ModelSettings: typeof import("../src/views/settings/ModelSettings.js").ModelSettings;
before(async () => {
  ({ ModelSettings } = await import("../src/views/settings/ModelSettings.js"));
});

const noop = () => {};
const client = {} as ApiClient;
const actions = {
  confirmAction: noop,
  refreshCatalog: async () => {},
  setDefaultModel: async () => {},
  toast: noop,
} as unknown as WorkspaceActions;

function provider(name: string, baseUrl: string, id = "p-credits"): ModelProvider {
  return {
    baseUrl,
    hasApiToken: true,
    id,
    name,
    tokenOptional: false,
  } as unknown as ModelProvider;
}

function profile(
  id: string,
  name: string,
  over: Partial<ModelProfile> = {},
): ModelProfile {
  return { baseUrl: CUSTOM_BASE, id, model: `${id}-model`, name, ...over } as unknown as ModelProfile;
}

function render(signedIn: boolean, models: ModelProfile[], providers: ModelProvider[]): string {
  return renderToStaticMarkup(
    <ModelSettings
      actions={actions}
      adding={false}
      client={client}
      onAddingChange={noop}
      signedIn={signedIn}
      state={{ models, presets: [], providers } as unknown as WorkspaceState}
    />,
  );
}

function assertUnavailable(markup: string): void {
  assert.match(markup, /class="model-provider-card[^"]*is-unavailable"/u);
  assert.match(markup, /class="model-row[^"]*is-unavailable"/u);
  assert.match(markup, /class="model-row-main"[^>]*disabled=""/u);
  assert.equal(markup.split(TEXT.settings.model.requiresSignIn).length - 1, 2,
    "the provider card heading and its model row both say sign-in is required");
  assert.ok(!markup.includes(`aria-label="${TEXT.settings.model.test}"`), "no test action while signed out");
  assert.ok(!markup.includes(TEXT.settings.model.setDefault), "no set-default action while signed out");
  assert.ok(!markup.includes(`aria-label="${TEXT.settings.model.delete}"`), "no delete action while signed out");
}

function assertAvailable(markup: string, options: { deletable?: boolean } = {}): void {
  assert.ok(!markup.includes("is-unavailable"));
  assert.ok(!markup.includes(TEXT.settings.model.requiresSignIn));
  assert.doesNotMatch(markup, /class="model-row-main"[^>]*disabled=""/u);
  assert.equal(markup.split(`aria-label="${TEXT.settings.model.test}"`).length - 1, 1);
  assert.equal(markup.split(TEXT.settings.model.setDefault).length - 1, 1);
  assert.equal(
    markup.split(`aria-label="${TEXT.settings.model.delete}"`).length - 1,
    options.deletable === false ? 0 : 1,
  );
}

describe("a managed credits provider in the model settings", () => {
  for (const name of ["华为账号积分", "HUAWEI ID credits", "我的积分网关"]) {
    it(`is unavailable signed out and available signed in for provider name ${name}`, () => {
      const creditsProvider = provider(name, CREDITS_BASE);
      const creditsProfile = profile("m-credits", `${name} · credits-model`, {
        baseUrl: CUSTOM_BASE,
        providerId: creditsProvider.id,
      });

      const signedOut = render(false, [creditsProfile], [creditsProvider]);
      assertUnavailable(signedOut);

      const signedIn = render(true, [creditsProfile], [creditsProvider]);
      // A managed credits model is recreated on every sign-in, so it stays
      // non-deletable; every other action comes back.
      assertAvailable(signedIn, { deletable: false });
    });
  }

  it("recognizes a standalone credits profile by its own gateway URL", () => {
    const standalone = profile("m-standalone", "独立积分模型", { baseUrl: CREDITS_BASE });

    const signedOut = render(false, [standalone], []);
    assertUnavailable(signedOut);

    const signedIn = render(true, [standalone], []);
    assertAvailable(signedIn, { deletable: false });
  });

  it("does not mark a normal custom gateway unavailable", () => {
    const customProvider = provider("自定义网关", CUSTOM_BASE, "p-custom");
    const customProfile = profile("m-custom", "自定义网关 · deepseek", {
      baseUrl: CUSTOM_BASE,
      providerId: customProvider.id,
    });

    for (const signedIn of [false, true]) {
      const markup = render(signedIn, [customProfile], [customProvider]);
      assertAvailable(markup);
    }
  });

  it("does not mistake a similar provider name or forged prefix URL for the managed gateway", () => {
    const lookalikeProvider = provider("华为账号积分镜像", CUSTOM_BASE, "p-lookalike");
    const lookalikeProfile = profile("m-lookalike", "华为账号积分镜像 · deepseek", {
      baseUrl: CUSTOM_BASE,
      providerId: lookalikeProvider.id,
    });
    const forgedProvider = provider("HUAWEI ID credits", FORGED_BASE, "p-forged");
    const forgedProfile = profile("m-forged", "HUAWEI ID credits · deepseek", {
      baseUrl: FORGED_BASE,
      providerId: forgedProvider.id,
    });
    const forgedStandalone = profile("m-forged-standalone", "伪造网关模型", { baseUrl: FORGED_BASE });

    for (const signedIn of [false, true]) {
      assertAvailable(render(signedIn, [lookalikeProfile], [lookalikeProvider]));
      assertAvailable(render(signedIn, [forgedProfile], [forgedProvider]));
      const standalone = render(signedIn, [forgedStandalone], []);
      assert.match(standalone, /class="model-provider-card is-standalone"/u);
      assert.ok(!standalone.includes("is-unavailable"));
      assert.ok(!standalone.includes(TEXT.settings.model.requiresSignIn));
      assert.ok(standalone.includes(`aria-label="${TEXT.settings.model.test}"`));
    }
  });
});
