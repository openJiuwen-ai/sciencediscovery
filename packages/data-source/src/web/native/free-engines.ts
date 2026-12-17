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

/**
 * Free search engines: no credential.
 *
 * DuckDuckGo, Bing and Brave read the vendors' public result pages, so they
 * share one failure mode — a layout change yields zero rows, which the
 * aggregation treats as a failed attempt. Keenable is a JSON API answering from
 * its own index, so a page redesign cannot break it. That is why there are
 * several: one engine being blocked, rate-limited or restyled should not take
 * web search down.
 */

import { externalUrl, formatExternalUrl } from "@sciencediscovery/schema";

import { ProviderRequestError, providerRequest, statusErrorCode } from "./http.js";
import { decodeEntities, firstMatch, sliceBlocks, textOf } from "./html.js";
import type { ProviderCallOptions, SearchRow } from "./types.js";

const BROWSER_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

/** How long a direct DuckDuckGo request may take before the Jina relay gets the rest of the budget. */
export const DUCKDUCKGO_DIRECT_TIMEOUT_MS = 4_000;

/** CJK queries get a Chinese locale, matching what the engines expect. */
function containsCjk(value: string): boolean {
  return /[㐀-䶿一-鿿豈-﫿]/.test(value);
}

function searchHeaders(query: string): Record<string, string> {
  return {
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "accept-language": containsCjk(query)
      ? "zh-CN,zh-Hans;q=0.9,zh;q=0.8,en;q=0.6"
      : "en-US,en;q=0.9",
    "user-agent": BROWSER_USER_AGENT,
  };
}

// ── DuckDuckGo ──────────────────────────────────────────────────────────────

/** DuckDuckGo wraps outbound links; unwrap to the real destination. */
export function unwrapDuckDuckGoUrl(href: string): string {
  const value = href.startsWith("//") ? `https:${href}` : href;
  try {
    const parsed = new URL(value, "https://duckduckgo.com");
    return parsed.searchParams.get("uddg") ?? parsed.toString();
  } catch {
    return value;
  }
}

export function parseDuckDuckGoHtml(html: string, maxResults: number): SearchRow[] {
  const rows: SearchRow[] = [];
  const snippets = [...html.matchAll(/<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/g)]
    .map((match) => textOf(match[1] ?? ""));
  let index = 0;
  for (const match of html.matchAll(/<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    if (rows.length >= maxResults) break;
    const url = unwrapDuckDuckGoUrl(decodeEntities(match[1] ?? ""));
    const title = textOf(match[2] ?? "");
    if (!url || !title) continue;
    rows.push({ content: snippets[index] ?? "", title, url });
    index += 1;
  }
  return rows;
}

export async function searchDuckDuckGo(query: string, options: ProviderCallOptions): Promise<SearchRow[]> {
  const response = await providerRequest({
    body: new URLSearchParams({ kl: "wt-wt", q: query }).toString(),
    headers: { ...searchHeaders(query), "content-type": "application/x-www-form-urlencoded" },
    method: "POST",
    ...(options.proxy ? { proxy: options.proxy } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    timeoutMs: options.timeoutMs,
    url: externalUrl("web.duckduckgo_html_endpoint"),
  });
  if (response.statusCode !== 200) {
    throw new ProviderRequestError(`DuckDuckGo returned HTTP ${response.statusCode}`, statusErrorCode(response.statusCode));
  }
  return parseDuckDuckGoHtml(response.body, options.maxResults);
}

// ── Bing ────────────────────────────────────────────────────────────────────

/**
 * Decode a Bing `/ck/a` redirect back to its destination.
 *
 * Bing wraps organic links; without decoding, every result URL would point at
 * bing.com and `web_fetch` would follow a tracker instead of the page. The `a1`
 * prefix marks a base64url payload — anything else is either already a plain
 * URL or a shape this does not recognise, in which case the original is kept
 * rather than guessed at.
 */
export function decodeBingRedirect(href: string): string {
  let parsed: URL;
  try {
    parsed = new URL(href, "https://www.bing.com");
  } catch {
    return href;
  }
  if (!parsed.hostname.toLowerCase().endsWith("bing.com") || parsed.pathname !== "/ck/a") return href;
  const encoded = parsed.searchParams.get("u");
  if (!encoded) return href;
  if (encoded.startsWith("http://") || encoded.startsWith("https://")) return encoded;
  if (!encoded.startsWith("a1")) return href;
  const payload = encoded.slice(2);
  try {
    const decoded = Buffer.from(payload + "=".repeat((4 - (payload.length % 4)) % 4), "base64url").toString("utf8");
    return decoded.startsWith("http://") || decoded.startsWith("https://") ? decoded : href;
  } catch {
    return href;
  }
}

/** Parse Bing's organic `li.b_algo` blocks. */
export function parseBingHtml(html: string, maxResults: number): SearchRow[] {
  // Prefer the main results container so sidebars and ads stay out.
  const area = html.match(/<main[^>]+aria-label="Search Results"[\s\S]*?<\/main>/)?.[0] ?? html;
  const rows: SearchRow[] = [];
  const seen = new Set<string>();
  for (const block of sliceBlocks(area, /<li[^>]+class="[^"]*\bb_algo\b[^"]*"/)) {
    if (rows.length >= maxResults) break;
    const anchor = block.match(/<h2[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!anchor) continue;
    const url = decodeBingRedirect(decodeEntities(anchor[1] ?? ""));
    const title = textOf(anchor[2] ?? "");
    if (!url || !title || seen.has(url)) continue;
    seen.add(url);
    const caption = firstMatch(block, /<div[^>]+class="[^"]*\bb_caption\b[^"]*"[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/)
      ?? firstMatch(block, /<p[^>]*>([\s\S]*?)<\/p>/);
    rows.push({ content: caption ? textOf(caption) : "", title, url });
  }
  return rows;
}

export async function searchBing(query: string, options: ProviderCallOptions): Promise<SearchRow[]> {
  const url = new URL(externalUrl("web.bing_search_endpoint"));
  url.searchParams.set("q", query);
  if (containsCjk(query)) {
    url.searchParams.set("setlang", "zh-Hans");
    url.searchParams.set("mkt", "zh-CN");
    url.searchParams.set("cc", "CN");
  } else {
    url.searchParams.set("setlang", "en-US");
    url.searchParams.set("mkt", "en-US");
    url.searchParams.set("cc", "US");
  }
  const response = await providerRequest({
    headers: searchHeaders(query),
    ...(options.proxy ? { proxy: options.proxy } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    timeoutMs: options.timeoutMs,
    url: url.toString(),
  });
  if (response.statusCode !== 200) {
    throw new ProviderRequestError(`Bing returned HTTP ${response.statusCode}`, statusErrorCode(response.statusCode));
  }
  return parseBingHtml(response.body, options.maxResults);
}

// ── Brave (public result page, no key) ──────────────────────────────────────

/** Parse Brave's public SERP `div[data-type="web"]` blocks. */
export function parseBraveHtml(html: string, maxResults: number): SearchRow[] {
  const rows: SearchRow[] = [];
  const seen = new Set<string>();
  for (const block of sliceBlocks(html, /<div[^>]+data-type="web"/)) {
    if (rows.length >= maxResults) break;
    const href = firstMatch(block, /<a[^>]+href="(https?:\/\/[^"]+)"/);
    if (!href) continue;
    const url = decodeEntities(href);
    if (seen.has(url)) continue;
    const title = textOf(
      firstMatch(block, /<div[^>]+class="[^"]*\btitle\b[^"]*"[^>]*>([\s\S]*?)<\/div>/)
      ?? firstMatch(block, /<a[^>]+href="https?:\/\/[^"]+"[^>]*>([\s\S]*?)<\/a>/)
      ?? "",
    );
    if (!title) continue;
    seen.add(url);
    const snippet = firstMatch(block, /<div[^>]+class="[^"]*\bsnippet-description\b[^"]*"[^>]*>([\s\S]*?)<\/div>/)
      ?? firstMatch(block, /<div[^>]+class="[^"]*\bsnippet\b[^"]*"[\s\S]*?<div[^>]+class="[^"]*\bcontent\b[^"]*"[^>]*>([\s\S]*?)<\/div>/);
    rows.push({ content: snippet ? textOf(snippet) : "", title, url });
  }
  return rows;
}

export async function searchBraveHtml(query: string, options: ProviderCallOptions): Promise<SearchRow[]> {
  const url = new URL(externalUrl("web.brave_html_endpoint"));
  url.searchParams.set("q", query);
  url.searchParams.set("source", "web");
  const response = await providerRequest({
    headers: searchHeaders(query),
    ...(options.proxy ? { proxy: options.proxy } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    timeoutMs: options.timeoutMs,
    url: url.toString(),
  });
  if (response.statusCode !== 200) {
    throw new ProviderRequestError(`Brave returned HTTP ${response.statusCode}`, statusErrorCode(response.statusCode));
  }
  return parseBraveHtml(response.body, options.maxResults);
}

// ── Keenable (public search API, no key) ────────────────────────────────────

/** A Keenable answer: `results[]` where each entry has `title`, `url` and, usually, a `snippet`. */
export function parseKeenableResponse(body: string, maxResults: number): SearchRow[] {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new ProviderRequestError("Keenable returned an unreadable response", "semantic-error");
  }
  const results = (payload as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) {
    throw new ProviderRequestError("Keenable returned an unreadable response", "semantic-error");
  }
  const rows: SearchRow[] = [];
  for (const item of results) {
    if (rows.length >= maxResults) break;
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const url = typeof record.url === "string" ? record.url.trim() : "";
    if (!/^https?:\/\//u.test(url)) continue;
    rows.push({
      content: typeof record.snippet === "string" ? textOf(record.snippet) : "",
      title: typeof record.title === "string" ? textOf(record.title) : "",
      url,
    });
  }
  return rows;
}

/**
 * Query Keenable's public search endpoint. No key is sent, so the endpoint uses its per-IP allowance; the app names
 * itself in the required header. The JSON API fails as a whole instead of returning an empty result page.
 */
export async function searchKeenable(query: string, options: ProviderCallOptions): Promise<SearchRow[]> {
  const response = await providerRequest({
    body: JSON.stringify({
      query,
      max_results: Math.min(Math.max(1, options.maxResults), 50),
      snippet_max_length: 300,
      // Card links expire after a day, so a cited card could not be fetched later.
      disable_cards: true,
    }),
    headers: { ...searchHeaders(query), "content-type": "application/json", "x-keenable-title": "ScienceDiscovery" },
    method: "POST",
    ...(options.proxy ? { proxy: options.proxy } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    timeoutMs: options.timeoutMs,
    url: externalUrl("web.keenable_search_endpoint"),
  });
  if (response.statusCode !== 200) {
    throw new ProviderRequestError(`Keenable returned HTTP ${response.statusCode}`, statusErrorCode(response.statusCode));
  }
  return parseKeenableResponse(response.body, options.maxResults);
}

// ── DuckDuckGo through the Jina reader (blocked networks) ───────────────────

/**
 * Parse the markdown the Jina reader returns for DuckDuckGo's result page. Each result is one link; the site label
 * and description follow as plain lines, and descriptions are not recovered here, so these rows carry no snippet.
 */
export function parseDuckDuckGoRelayMarkdown(text: string, maxResults: number): SearchRow[] {
  const rows: SearchRow[] = [];
  const seen = new Set<string>();
  // Result favicons render as an image nested inside a link; drop them so they are not read as results.
  const cleaned = text
    .replace(/\[!\[[^\]\n]*\]\([^)\n]*\)\]\([^)\n]*\)/gu, "")
    .replace(/!\[[^\]\n]*\]\([^)\n]*\)/gu, "");
  for (const match of cleaned.matchAll(/\[((?:[^\[\]\n]|\[[^\]\n]*\])+)\]\((https?:\/\/[^\s)]+)\)/gu)) {
    if (rows.length >= maxResults) break;
    const title = textOf(match[1] ?? "");
    const url = unwrapDuckDuckGoUrl(decodeEntities(match[2] ?? ""));
    if (!title || title.startsWith("Image ") || seen.has(url)) continue;
    if (new URL(url).hostname.endsWith("duckduckgo.com")) continue;
    seen.add(url);
    rows.push({ content: "", title, url });
  }
  return rows;
}

/** The reader's rendering of the same DuckDuckGo page, for networks where the direct host does not answer. */
export async function searchDuckDuckGoViaJina(query: string, options: ProviderCallOptions): Promise<SearchRow[]> {
  const url = formatExternalUrl("web.duckduckgo_jina_search_template", { query: encodeURIComponent(query) });
  const response = await providerRequest({
    headers: { accept: "text/plain", "user-agent": BROWSER_USER_AGENT },
    ...(options.proxy ? { proxy: options.proxy } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    timeoutMs: options.timeoutMs,
    url,
  });
  if (response.statusCode !== 200) {
    throw new ProviderRequestError(`DuckDuckGo relay returned HTTP ${response.statusCode}`, statusErrorCode(response.statusCode));
  }
  return parseDuckDuckGoRelayMarkdown(response.body, options.maxResults);
}

/** Direct DuckDuckGo first with a short cap, then the Jina relay with the rest of the budget. */
export async function searchDuckDuckGoWithRelay(query: string, options: ProviderCallOptions): Promise<SearchRow[]> {
  const directTimeoutMs = Math.min(options.timeoutMs, DUCKDUCKGO_DIRECT_TIMEOUT_MS);
  try {
    return await searchDuckDuckGo(query, { ...options, timeoutMs: directTimeoutMs });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const remainingMs = Math.max(1_000, options.timeoutMs - directTimeoutMs);
    return await searchDuckDuckGoViaJina(query, { ...options, timeoutMs: remainingMs });
  }
}
