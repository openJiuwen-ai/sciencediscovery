// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";

import { createAgentPermissionRuntime } from "@sciencediscovery/governance";
import type { NativeWebProviderClient, WebProviderResponse } from "@sciencediscovery/data-source";
import { WebBroker } from "@sciencediscovery/data-source";
import type { PermissionRequest } from "@sciencediscovery/schema";

import { SessionStore } from "../store.js";

const context = {
  forceRefresh: false,
  projectId: "project-1",
  sessionId: "session-1",
  toolCallId: "call-1",
  turnId: "turn-1",
};

function gateway(calls: string[]): NativeWebProviderClient {
  return {
    async invoke(input: { provider: string }) {
      calls.push(input.provider);
      return { content: '{"results":[]}', durationMs: 1, isError: false } satisfies WebProviderResponse;
    },
  } as unknown as NativeWebProviderClient;
}

async function fixture() {
  const root = resolve(process.cwd(), ".tmp/r", `egress-consent-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  const store = new SessionStore(root);
  await store.load();
  const project = await store.createProject("Disclosure consent");
  const session = await store.createSession(project.id, "Consent", {}, {}, { allowUnconfiguredModel: true });
  await store.updateWebSettings({
    freeSearchEngines: { bing: false, "brave-html": false, duckduckgo: true },
    paidSearchProviders: [],
  });
  return { root, store, project, session };
}

function runtimeFor(store: SessionStore, sessionId: string, pending: PermissionRequest[]) {
  return createAgentPermissionRuntime(store.getSessionPermissionEpoch(sessionId)!, {
    emitRequired: request => { pending.push(request); },
    readAuthorization: id => store.getPermissionAuthorization(id),
    readEpoch: () => store.getSessionPermissionEpoch(sessionId),
    requestPermission: (action, resource, summary, context) => store.requestPermission(sessionId, action, resource, summary, context),
    waitForDecision: async (request) => {
      await store.decidePermissionRequest(request.id, "allow_once");
      return store.getPermissionRequest(request.id)!;
    },
  });
}

test("ask mode requires a disclosure card and then the ordinary search card, without echoing the value", async () => {
  const f = await fixture();
  try {
    await f.store.setApprovalMode(f.session.id, "ask_for_dangerous");
    const calls: string[] = [];
    const pending: PermissionRequest[] = [];
    const secret = randomUUID().replaceAll("-", "");
    const broker = new WebBroker(f.root, f.store, gateway(calls));
    await broker.search(`api_key=${secret}`, { ...context, sessionId: f.session.id }, runtimeFor(f.store, f.session.id, pending));

    assert.deepEqual(calls, ["duckduckgo"]);
    assert.deepEqual(pending.map((entry) => entry.action), ["web_disclosure", "connector"]);
    assert.equal(JSON.stringify(pending).includes(secret), false, "no card echoes the credential");
    assert.match(JSON.stringify(pending[0]), /\[redacted\]/u);
    assert.match(JSON.stringify(pending[1]), /\[redacted\]/u, "the ordinary search card uses the same redacted preview");
    const authorizations = f.store.listPermissionAuthorizations(f.session.id);
    const disclosure = authorizations.find((entry) => entry.action === "web_disclosure");
    assert.ok(disclosure);
    assert.equal(disclosure.source, "user_once");
    assert.equal(disclosure.outcome, "allowed");
    assert.match(disclosure.resource, /^web-disclosure:search:[a-f0-9]{64}$/u);
    assert.equal(authorizations.find((entry) => entry.action === "connector")?.source, "user_once");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("always_allow auto-authorizes the ordinary connector but still cards the disclosure", async () => {
  const f = await fixture();
  try {
    await f.store.setApprovalMode(f.session.id, "always_allow");
    const calls: string[] = [];
    const pending: PermissionRequest[] = [];
    const secret = randomUUID().replaceAll("-", "");
    const broker = new WebBroker(f.root, f.store, gateway(calls));
    await broker.search(`api_key=${secret}`, { ...context, sessionId: f.session.id }, runtimeFor(f.store, f.session.id, pending));

    assert.deepEqual(calls, ["duckduckgo"]);
    assert.deepEqual(pending.map((entry) => entry.action), ["web_disclosure"],
      "only the disclosure needs an explicit decision under Always Allow");
    const authorizations = f.store.listPermissionAuthorizations(f.session.id);
    assert.equal(authorizations.find((entry) => entry.action === "web_disclosure")?.source, "user_once");
    assert.equal(authorizations.find((entry) => entry.action === "connector")?.source, "always_allow");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
