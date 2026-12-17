// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { once } from "node:events";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export async function startHyperbotFaultProxy(endpoint) {
  const claims = new Map();
  const submissions = [];
  const resolutions = [];
  let dropSubmit = false;
  let dropResolution;
  const server = createServer(async (request, response) => {
    const disconnected = new AbortController();
    response.once("close", () => disconnected.abort());
    try {
      const path = request.url;
      if (!path?.startsWith("/v1/host-executions")) { response.writeHead(404).end(); return; }
      const url = new URL(path, endpoint);
      const headers = new Headers();
      for (const key of ["authorization", "last-event-id", "accept", "content-type"]) {
        if (typeof request.headers[key] === "string") headers.set(key, request.headers[key]);
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = chunks.length ? Buffer.concat(chunks).toString("utf8") : undefined;
      const upstream = await fetch(url, { method: request.method, headers, body, signal: disconnected.signal, redirect: "error" });
      const contentType = upstream.headers.get("content-type") ?? "application/json";
      if (contentType.startsWith("text/event-stream") && upstream.body) {
        response.writeHead(upstream.status, { "content-type": contentType });
        response.flushHeaders();
        await pipeline(Readable.fromWeb(upstream.body), response);
        return;
      }
      const text = await upstream.text();
      let dropped = false;
      if (upstream.ok && request.method === "POST") {
        if (url.pathname === "/v1/host-executions") {
          const execution = JSON.parse(text);
          dropped = dropSubmit;
          dropSubmit = false;
          submissions.push({ externalId: execution.externalId, runId: execution.run.id, dropped });
        }
        const tool = /\/tools\/([^/]+)\/(claim|resolve)$/.exec(url.pathname);
        if (tool?.[2] === "claim") claims.set(tool[1], { name: JSON.parse(text).name, claimant: JSON.parse(body).claimant });
        if (tool?.[2] === "resolve") {
          const name = claims.get(tool[1])?.name;
          dropped = dropResolution !== undefined && dropResolution === name;
          if (dropped) dropResolution = undefined;
          resolutions.push({ callId: tool[1], name, body, dropped });
        }
      }
      if (dropped) response.destroy();
      else response.writeHead(upstream.status, { "content-type": contentType }).end(text);
    } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) { response.destroy(); return; }
      const status = error instanceof TypeError ? 503 : 500;
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: "fixture_transport_failed" }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}`, claims, submissions, resolutions,
    loseSubmitAcknowledgement() { dropSubmit = true; },
    loseResolutionAcknowledgement(name) { dropResolution = name; },
    close: async () => {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
