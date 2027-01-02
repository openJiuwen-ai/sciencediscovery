#!/usr/bin/env node
// sd-mock-model: a one-file OpenAI-compatible SSE model endpoint the perf
// smoke uses to give the first chat a real, deterministic model round trip
// (the smoke machine has no real model credentials; without a model the
// run dies at dispatch and the first-chat api segments never close).
//
// Serves POST /v1/chat/completions (stream:true) with a short fixed answer:
// one thinking-free text delta + one finish chunk with usage. Ignores auth
// (the gateway sends Bearer; any token is accepted — this is a loopback
// fixture, not a security boundary). Any other request gets 404.
//
// Usage: node sd-mock-model.mjs <port>
// <port> = 0 lets the kernel assign a free port atomically (no
// bind→close→listen TOCTOU window) — the actual port is printed on stdout
// as `sd-mock-model: listening on 127.0.0.1:<port>` for the smoke to read.
// Exits 0 on SIGTERM/SIGINT (best-effort, never used as a verdict signal).
import { createServer } from "node:http";

const port = Number(process.argv[2] ?? 0);
if (!Number.isInteger(port) || port < 0) {
  console.error("sd-mock-model: usage: node sd-mock-model.mjs <port>");
  process.exit(2);
}

const server = createServer((req, res) => {
  if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
    return;
  }
  // Drain the request body (the gateway sends the full prompt), then answer.
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    const model = (() => { try { return JSON.parse(body).model || "sd-mock"; } catch { return "sd-mock"; } })();
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    });
    const chunk = (delta, finish = null) =>
      `data: ${JSON.stringify({ id: "chatcmpl-smoke", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    res.write(chunk({ role: "assistant", content: "smoke-first-chat-ok" }));
    res.write(chunk({}, "stop"));
    // usage rides the final chunk (the gateway reads finish + usage there)
    res.write(`data: ${JSON.stringify({ id: "chatcmpl-smoke", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
});

server.listen(port, "127.0.0.1", () => {
  console.log(`sd-mock-model: listening on 127.0.0.1:${server.address().port}`);
});

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 500).unref(); });
}
