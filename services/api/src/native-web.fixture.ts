import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { externalUrl, type WebInvocation } from "@sciencediscovery/schema";
import { ownedHttp } from "./http.fixture.js";

/** Only the two upstream URLs change. Production HTTP, provider parsing,
 * fallback, permissions, cache and audit execute without replacements. */
export async function ownedNativeSearch(context: { after(fn: () => Promise<unknown>): void }) {
  const wire: Array<{ engine: string; method: string; path: string; body: string; authorization?: string }> = [];
  const resultUrl = "https://example.org/owned-native-web-observation";
  let freeResponses = 0;
  const upstream = await ownedHttp(async (request, response) => {
    let body = ""; for await (const chunk of request) body += chunk;
    const url = new URL(request.url!, "http://owned.invalid");
    const engine = url.pathname === "/paid" ? "tavily" : url.pathname === "/free" ? "duckduckgo" : "unexpected";
    wire.push({ engine, method: request.method!, path: request.url!, body, authorization: request.headers.authorization });
    if (engine === "tavily") {
      response.writeHead(503, { "content-type": "application/json" }); response.end('{"error":"owned paid engine unavailable"}'); return;
    }
    if (engine === "duckduckgo") {
      freeResponses++;
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(`<div class="result"><a class="result__a" href="${resultUrl}">Owned public observation</a><a class="result__snippet">Observed revision ${freeResponses} &amp; retained provenance.</a></div>`); return;
    }
    response.writeHead(500); response.end("Unexpected owned upstream route");
  });
  context.after(upstream.close);
  // JSON modules share their object with externalUrl's normal production
  // configuration. No repository file is rewritten, and only URL values move.
  const { default: urls } = await import(new URL("../../../config/external-urls.json", import.meta.url).href, { with: { type: "json" } }) as { default: { web: Record<string, string> } };
  const original = { tavily: urls.web.tavily_search_endpoint!, free: urls.web.duckduckgo_html_endpoint! };
  urls.web.tavily_search_endpoint = upstream.url + "/paid";
  urls.web.duckduckgo_html_endpoint = upstream.url + "/free";
  context.after(async () => { urls.web.tavily_search_endpoint = original.tavily; urls.web.duckduckgo_html_endpoint = original.free; });
  assert.equal(externalUrl("web.tavily_search_endpoint"), upstream.url + "/paid");
  assert.equal(externalUrl("web.duckduckgo_html_endpoint"), upstream.url + "/free");
  return { wire, resultUrl };
}

export function readNativeWebAudit(root: string): WebInvocation[] {
  const database = new DatabaseSync(resolve(root, "web-audit.sqlite"), { readOnly: true });
  try {
    return (database.prepare("SELECT record_json FROM web_invocations ORDER BY created_at, id").all() as Array<{ record_json: string }>).map(row => JSON.parse(row.record_json) as WebInvocation);
  } finally { database.close(); }
}

export function readNativeWebCache(root: string) {
  const database = new DatabaseSync(resolve(root, "web-cache.sqlite"), { readOnly: true });
  try { return database.prepare("SELECT * FROM web_cache ORDER BY cache_key").all(); }
  finally { database.close(); }
}
