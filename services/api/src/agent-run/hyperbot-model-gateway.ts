// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { ModelClientPolicy, ModelEndpoint } from "@sciencediscovery/model";
import { stripVisionImageMarkers, visionImageMarkers } from "@sciencediscovery/workspace";

import { prepareModelGateway, type ModelCallObserver, type ModelGatewayInputBudget, type ModelGatewayLifecycle } from "./jiuwenswarm-model-gateway.js";

const route = /^\/internal\/hyperbot-model\/(sd-[0-9a-f]{64})\/v1\/chat\/completions$/;
const registrations = new Map<string, {
  authorization: Buffer;
  gateway: ReturnType<typeof prepareModelGateway>;
}>();

export function registerHyperbotModelGateway(
  externalId: string,
  token: string,
  endpoint: ModelEndpoint,
  policy: ModelClientPolicy,
  signal: AbortSignal,
  allowImages: boolean,
  lifecycle: ModelGatewayLifecycle,
  observer?: ModelCallObserver,
  resolveToken?: () => string | undefined,
  inputBudget?: ModelGatewayInputBudget,
): () => void {
  signal.throwIfAborted();
  if (registrations.has(externalId)) throw new Error("The Hyperbot model gateway already has this execution");
  // Keep extracted text (including PDF text) but explain why the preview is absent.
  const callbacks: ModelGatewayLifecycle = allowImages ? lifecycle : {
    ...lifecycle,
    toolResultFeedback(input) {
      const feedback = lifecycle.toolResultFeedback?.(input);
      const text = feedback ?? input.content;
      if (!visionImageMarkers(text).length) return feedback;
      return [stripVisionImageMarkers(text), "Image omitted because the selected model does not support image input."].filter(Boolean).join("\n");
    },
  };
  const gateway = prepareModelGateway(endpoint, policy, signal, undefined, observer, callbacks, token, resolveToken, allowImages, undefined, inputBudget);
  const registration = { authorization: Buffer.from(`Bearer ${token}`), gateway };
  registrations.set(externalId, registration);
  const release = () => {
    signal.removeEventListener("abort", release);
    if (registrations.get(externalId) === registration) registrations.delete(externalId);
  };
  signal.addEventListener("abort", release, { once: true });
  return release;
}

export async function handleHyperbotModelGateway(
  request: IncomingMessage, response: ServerResponse, url: URL,
): Promise<boolean> {
  const match = route.exec(url.pathname);
  if (!match) return false;
  const registration = registrations.get(match[1]!);
  const authorization = Buffer.from(request.headers.authorization ?? "");
  if (!registration || authorization.length !== registration.authorization.length
    || !timingSafeEqual(authorization, registration.authorization)) {
    response.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
    return true;
  }
  await registration.gateway.handle(request, response);
  return true;
}
