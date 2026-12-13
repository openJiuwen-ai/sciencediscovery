#!/usr/bin/env node
// sd-mock-hyperbot: a one-file Hyperbot headless stub for the Windows (and
// future Linux) Hyperbot-package perf smoke.
//
// Windows/Linux Hyperbot packages do NOT bundle the real Hyperbot runtime
// (assemble-backend includeHyperbot is darwin-only). They set
// SCIENCE_AGENT_EXECUTOR=hyperbot and expect an external headless service.
// Without SCIENCE_AGENT_HYPERBOT_* the API stays up (#2155) but creating a
// run fails immediately — first chat reaches FAILED and sessions.json never
// carries ⑤. This stub is that external service for CI: enough of
// POST /v1/host-executions + SSE events for a fixed-route run to succeed.
//
// Fixed-route smoke contract (hyperbot-agent.test.ts fixture shape):
//   - Bearer token required (smoke sets a 24+ char printable token)
//   - POST /v1/host-executions → 202 + { externalId, run }
//   - GET  .../events → model.call_started (purpose=agent, modelId=sd-mock)
//       + usage + run.state_changed succeeded, then close
//   - GET  .../<id> → succeeded run with non-empty output
//
// Usage: node sd-mock-hyperbot.mjs <port>
// <port> = 0 → kernel-assigned; prints
//   sd-mock-hyperbot: listening on 127.0.0.1:<port>
// Optional env SD_MOCK_HYPERBOT_MODEL (default sd-mock) sets model.call_started
// modelId so it matches SCIENCE_AGENT_HYPERBOT_MODEL / the session model.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

const port = Number(process.argv[2] ?? 0);
if (!Number.isInteger(port) || port < 0) {
  console.error("sd-mock-hyperbot: usage: node sd-mock-hyperbot.mjs <port>");
  process.exit(2);
}

const modelId = (process.env.SD_MOCK_HYPERBOT_MODEL || "sd-mock").trim() || "sd-mock";

/** @type {Map<string, { id: string, state: string, output: string | null }>} */
const runs = new Map();

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function runView(externalId, run) {
  return { externalId, run: { id: run.id, state: run.state, attempt: 0, output: run.output } };
}

const server = createServer(async (req, res) => {
  const auth = req.headers.authorization ?? "";
  if (!auth.startsWith("Bearer ") || auth.slice(7).trim().length < 1) {
    res.writeHead(401).end();
    return;
  }
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  try {
    if (req.method === "POST" && url.pathname === "/v1/host-executions") {
      const raw = await readBody(req);
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch { body = {}; }
      const externalId = typeof body.externalId === "string" && body.externalId
        ? body.externalId
        : randomUUID();
      const run = { id: "smoke-host-run", state: "queued", output: null };
      runs.set(externalId, run);
      json(res, 202, runView(externalId, run));
      return;
    }

    const eventsMatch = url.pathname.match(/^\/v1\/host-executions\/([^/]+)\/events$/);
    if (req.method === "GET" && eventsMatch) {
      const externalId = decodeURIComponent(eventsMatch[1]);
      const run = runs.get(externalId);
      if (!run) {
        json(res, 404, { error: "unknown execution" });
        return;
      }
      run.state = "succeeded";
      run.output = "smoke-first-chat-ok";
      const event = (id, entry) =>
        `id: ${id}\ndata: ${JSON.stringify({ id, runId: run.id, attempt: 0, ...entry })}\n\n`;
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
      });
      // modelId must equal the session's SCIENCE_AGENT_HYPERBOT_MODEL / model
      // field or hyperbot-agent rejects the stream.
      res.end(
        event(1, { type: "model.call_started", callId: "model-smoke-1", purpose: "agent", modelId })
        + event(2, {
          type: "model.usage_reported",
          purpose: "agent",
          usage: { status: "known", inputTokens: 8, outputTokens: 3 },
        })
        + event(3, { type: "run.state_changed", state: "succeeded" }),
      );
      return;
    }

    const getMatch = url.pathname.match(/^\/v1\/host-executions\/([^/]+)$/);
    if (req.method === "GET" && getMatch) {
      const externalId = decodeURIComponent(getMatch[1]);
      const run = runs.get(externalId);
      if (!run) {
        json(res, 404, { error: "unknown execution" });
        return;
      }
      if (run.state !== "succeeded") {
        run.state = "succeeded";
        run.output = run.output || "smoke-first-chat-ok";
      }
      json(res, 200, runView(externalId, run));
      return;
    }

    if (req.method === "POST" && /\/v1\/host-executions\/[^/]+\/cancel$/.test(url.pathname)) {
      await readBody(req);
      const cancelMatch = url.pathname.match(/^\/v1\/host-executions\/([^/]+)\/cancel$/);
      const externalId = cancelMatch ? decodeURIComponent(cancelMatch[1]) : "";
      const run = runs.get(externalId) || { id: "smoke-host-run", state: "cancelled", output: null };
      run.state = "cancelled";
      runs.set(externalId, run);
      json(res, 200, runView(externalId, run));
      return;
    }

    json(res, 404, { error: "not found" });
  } catch (error) {
    json(res, 500, { error: error instanceof Error ? error.message : String(error) });
  }
});

server.listen(port, "127.0.0.1", () => {
  const addr = server.address();
  const bound = typeof addr === "object" && addr ? addr.port : port;
  console.log(`sd-mock-hyperbot: listening on 127.0.0.1:${bound}`);
});

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  });
}
