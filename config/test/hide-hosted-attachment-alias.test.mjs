// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { hideHostedAttachmentAliasPlugin } from "../hyperbot/hide-hosted-attachment-alias.mjs";

test("hideHostedAttachmentAliasPlugin drops read_hyperbot_artifact from definitions", async () => {
  const store = { id: "state-store" };
  const artifacts = { id: "artifact-store" };
  const attachments = { id: "attachment-tools" };
  const attachmentReader = { id: "attachment-text-reader" };
  const toolServices = { attachments, attachmentReader };
  const persistenceServices = { store, artifacts };

  class AttachmentTools {
    constructor() {}
    definitions() {
      return [
        { binding: "read-input-artifact", definition: { name: "read_hyperbot_artifact" } },
      ];
    }
    execute() { return { content: "ok" }; }
  }

  const plugin = hideHostedAttachmentAliasPlugin({
    AttachmentTools,
    hostedAttachmentToolName: "read_hyperbot_artifact",
    toolServices,
    persistenceServices,
  });

  let provided;
  plugin.activate({
    require(service) {
      if (service === store || service === artifacts) return {};
      throw new Error(`unexpected require ${service.id}`);
    },
    get() { return undefined; },
    provide(service, value) {
      assert.equal(service, attachments);
      provided = value;
    },
  });

  assert.deepEqual(provided.definitions({}), []);
  assert.deepEqual(await provided.execute({}, {}, {}), { content: "ok" });
});

test("hideHostedAttachmentAliasPlugin keeps native read_artifact when that is the advertised name", async () => {
  const store = { id: "state-store" };
  const artifacts = { id: "artifact-store" };
  const attachments = { id: "attachment-tools" };
  const attachmentReader = { id: "attachment-text-reader" };
  class AttachmentTools {
    definitions() {
      return [{ binding: "read-input-artifact", definition: { name: "read_artifact" } }];
    }
    execute() { return { content: "native" }; }
  }
  const plugin = hideHostedAttachmentAliasPlugin({
    AttachmentTools,
    hostedAttachmentToolName: "read_hyperbot_artifact",
    toolServices: { attachments, attachmentReader },
    persistenceServices: { store, artifacts },
  });
  let provided;
  plugin.activate({
    require() { return {}; },
    get() { return undefined; },
    provide(_service, value) { provided = value; },
  });
  assert.equal(provided.definitions({})[0].definition.name, "read_artifact");
});
