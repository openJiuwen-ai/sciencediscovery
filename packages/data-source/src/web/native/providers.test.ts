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
 * Provider tests run against a real local HTTP server rather than a stubbed
 * transport: the parts most likely to break are request shape, status handling,
 * and payload normalization, and a hand-rolled fetch double would assert only
 * what the test itself invented.
 */

import { createTest } from "../../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";


import {
  NativeWebProviderClient,
  WebProviderError,
  errorDocumentCode,
  isErrorDocument,
} from "./index.js";
import { decodeBingRedirect, parseBingHtml, parseBraveHtml, parseDuckDuckGoHtml, parseDuckDuckGoRelayMarkdown, parseKeenableResponse } from "./free-engines.js";
import { assertPublicUrl, isBlockedAddress, PublicUrlError } from "./url-guard.js";

interface Captured {
  body: string;
  headers: IncomingMessage["headers"];
  method: string;
  url: string;
}

/** Start a throwaway HTTP server and return its origin plus captured requests. */
async function localServer(
  handler: (request: IncomingMessage, response: ServerResponse, captured: Captured) => void,
): Promise<{ close: () => Promise<void>; origin: string; requests: Captured[] }> {
  const requests: Captured[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const captured: Captured = {
        body: Buffer.concat(chunks).toString("utf8"),
        headers: request.headers,
        method: request.method ?? "",
        url: request.url ?? "",
      };
      requests.push(captured);
      handler(request, response, captured);
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const port = (server.address() as AddressInfo).port;
  return {
    close: () => new Promise<void>((resolveClose) => { server.close(() => resolveClose()); }),
    origin: `http://127.0.0.1:${port}`,
    requests,
  };
}

test("DuckDuckGo HTML parsing unwraps redirects and pairs snippets", () => {
  const html = `
    <div class="result">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.test%2Fp53&amp;rut=x">TP53 <b>gene</b></a>
      <a class="result__snippet">Tumor <b>suppressor</b> protein.</a>
    </div>
    <div class="result">
      <a class="result__a" href="https://direct.test/article">Direct result</a>
      <a class="result__snippet">Second snippet</a>
    </div>`;
  const results = parseDuckDuckGoHtml(html, 5);
  assert.equal(results.length, 2);
  assert.equal(results[0]?.url, "https://example.test/p53");
  assert.equal(results[0]?.title, "TP53 gene");
  assert.equal(results[0]?.content, "Tumor suppressor protein.");
  assert.equal(results[1]?.url, "https://direct.test/article");
});

test("DuckDuckGo parsing honours the result cap and skips malformed rows", () => {
  const row = (index: number) =>
    `<a class="result__a" href="https://example.test/${index}">Title ${index}</a><a class="result__snippet">S${index}</a>`;
  const html = `<a class="result__a" href="">   </a>${[1, 2, 3, 4, 5, 6, 7].map(row).join("")}`;
  assert.equal(parseDuckDuckGoHtml(html, 5).length, 5);
});

test("DuckDuckGo parsing decodes named references in result titles and snippets", () => {
  // The free-engine path shares the same extractor as the paid adapters; a page
  // that entity-escapes its titles must not leak `&eacute;` into the report.
  const html = `<div class="result">
      <a class="result__a" href="https://example.test/mull">M&uuml;ller &mdash; TP53</a>
      <a class="result__snippet">5&ndash;10 &hellip; &lsquo;tumour&rsquo; suppressor &deg;</a>
    </div>`;
  const rows = parseDuckDuckGoHtml(html, 5);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.title, "M\u00FCller \u2014 TP53");
  assert.equal(rows[0]?.content, "5\u201310 \u2026 \u2018tumour\u2019 suppressor \u00B0");
});

test("Bing parsing decodes the /ck/a redirect instead of returning a tracker URL", () => {
  // `a1` + base64url of https://example.test/p53 — the shape Bing wraps organic
  // hits in. Without decoding, every result URL would point back at bing.com.
  const wrapped = "https://www.bing.com/ck/a?!&&p=1&u=a1aHR0cHM6Ly9leGFtcGxlLnRlc3QvcDUz&ntb=1";
  assert.equal(decodeBingRedirect(wrapped), "https://example.test/p53");
  // Unrecognised shapes keep the original rather than guessing at a decode.
  assert.equal(decodeBingRedirect("https://www.bing.com/ck/a?u=zz%%%"), "https://www.bing.com/ck/a?u=zz%%%");
  assert.equal(decodeBingRedirect("https://plain.test/a"), "https://plain.test/a");

  const html = `<main aria-label="Search Results">
    <li class="b_algo"><h2><a href="${wrapped}">TP53 <strong>gene</strong></a></h2>
      <div class="b_caption"><p>Tumor suppressor &amp; guardian.</p></div></li>
    <li class="b_algo"><h2><a href="https://direct.test/x">Direct</a></h2><p>Second</p></li>
    <li class="b_ad"><h2><a href="https://ad.test/x">Ad</a></h2></li>
  </main>`;
  const rows = parseBingHtml(html, 5);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    content: "Tumor suppressor & guardian.",
    title: "TP53 gene",
    url: "https://example.test/p53",
  });
  assert.equal(rows[1]?.url, "https://direct.test/x");
});

test("Brave free-page parsing extracts each web result and honours the cap", () => {
  const block = (index: number) => `<div data-type="web">
    <a href="https://example.test/${index}"><div class="title">Result ${index}</div></a>
    <div class="snippet-description">Snippet ${index}</div>
  </div>`;
  const html = `<div data-type="news"><a href="https://news.test/x">News</a></div>${[1, 2, 3].map(block).join("")}`;
  const rows = parseBraveHtml(html, 2);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { content: "Snippet 1", title: "Result 1", url: "https://example.test/1" });
});

test("Keenable results become rows, and malformed entries are dropped without failing the whole answer", () => {
  const body = JSON.stringify({ results: [
    { title: "Agent benchmarks", url: "https://example.test/bench", snippet: "A survey of <b>agent</b> benchmarks." },
    { title: "No snippet" , url: "https://example.test/two" },
    { title: "No url", snippet: "dropped" },
    { title: "Bad scheme", url: "javascript:alert(1)" },
  ] });
  assert.deepEqual(parseKeenableResponse(body, 5), [
    { content: "A survey of agent benchmarks.", title: "Agent benchmarks", url: "https://example.test/bench" },
    { content: "", title: "No snippet", url: "https://example.test/two" },
  ]);
  assert.equal(parseKeenableResponse(body, 1).length, 1, "the caller's cap still applies");
  assert.throws(() => parseKeenableResponse("not json", 5), /unreadable/);
  assert.throws(() => parseKeenableResponse('{"results": "x"}', 5), /unreadable/);
});

test("the DuckDuckGo relay's markdown becomes rows without its own navigation links", () => {
  const text = [
    "Title: agent benchmark at DuckDuckGo",
    "",
    "[Agent benchmarks [1]](https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.test%2Fbench)",
    "example.test",
    "A survey.",
    "",
    "[Next page](https://duckduckgo.com/?q=agent&page=2)",
    "[![favicon](https://duckduckgo.com/favicon.ico)](https://example.test/favicon)",
    "[Duplicate](https://example.test/bench)",
    "[Second](https://example.test/two)",
  ].join("\n");
  assert.deepEqual(parseDuckDuckGoRelayMarkdown(text, 5), [
    { content: "", title: "Agent benchmarks [1]", url: "https://example.test/bench" },
    { content: "", title: "Second", url: "https://example.test/two" },
  ]);
  assert.equal(parseDuckDuckGoRelayMarkdown(text, 1).length, 1);
});

test("a page that no longer matches yields no rows instead of throwing", () => {
  // A layout change must degrade to "no results" so the aggregation moves to
  // the next engine; a parser exception would fail the whole search.
  for (const parse of [parseBingHtml, parseBraveHtml, parseDuckDuckGoHtml]) {
    assert.deepEqual(parse("<html><body><p>redesigned</p></body></html>", 5), []);
  }
});

test("a keyed provider without a credential fails before any request", async () => {
  const client = new NativeWebProviderClient();
  await assert.rejects(
    client.invoke({ operation: "search", provider: "tavily", request: "TP53" }),
    (error: unknown) => error instanceof WebProviderError
      && error.code === "unauthorized"
      && error.retryable === false,
  );
});

test("an empty query is rejected as invalid input, not attempted", async () => {
  const client = new NativeWebProviderClient();
  await assert.rejects(
    client.invoke({ operation: "search", provider: "duckduckgo", request: "   " }),
    (error: unknown) => error instanceof WebProviderError && error.code === "invalid-input",
  );
});

test("provider error documents are reported as failures, not cached content", () => {
  assert.equal(isErrorDocument("Error: No results found"), true);
  assert.equal(isErrorDocument('{"error": "No results found", "query": "x"}'), true);
  assert.equal(isErrorDocument('{"results": []}'), false);
  assert.equal(isErrorDocument('[{"title": "ok"}]'), false);
  assert.equal(errorDocumentCode("Error: HTTP 429 too many requests"), "rate-limited");
  assert.equal(errorDocumentCode('{"status":429}'), "rate-limited");
  assert.equal(errorDocumentCode("status:429"), "rate-limited");
  assert.notEqual(errorDocumentCode("Error: fetch failed for http://127.0.0.1:42913/"), "rate-limited");
  assert.notEqual(errorDocumentCode("Error: fetch failed for http://127.0.0.1:429/"), "rate-limited");
  assert.equal(errorDocumentCode("Error: unauthorized"), "unauthorized");
  assert.equal(errorDocumentCode("Error: request timed out"), "timeout");
  assert.equal(errorDocumentCode("Error: nothing matched"), "semantic-error");
});

test("web_fetch refuses private and loopback targets", async () => {
  for (const address of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "192.168.1.1", "::1", "fd00::1"]) {
    assert.equal(isBlockedAddress(address), true, address);
  }
  for (const address of ["8.8.8.8", "93.184.216.34", "2606:2800::1"]) {
    assert.equal(isBlockedAddress(address), false, address);
  }
  await assert.rejects(assertPublicUrl("http://localhost/x"), PublicUrlError);
  await assert.rejects(assertPublicUrl("https://user:pw@example.test/x"), PublicUrlError);
  await assert.rejects(assertPublicUrl("file:///etc/passwd"), PublicUrlError);
  // A public name that resolves into private space must still be refused.
  await assert.rejects(
    assertPublicUrl("https://internal.example.test/x", async () => ["10.1.2.3"]),
    PublicUrlError,
  );
  await assert.rejects(
    assertPublicUrl("https://unresolved.example.test/x", async () => []),
    { name: "PublicUrlError", message: "host could not be resolved" },
  );
  await assert.rejects(
    assertPublicUrl("https://mixed.example.test/x", async () => ["93.184.216.34", "fd00::1"]),
    { name: "PublicUrlError", message: /^local and private network URLs are not allowed: mixed\.example\.test resolved to fd00::1 \(blocked by rule: unique-local fc00::\/7\)\./ },
  );
  assert.equal(
    await assertPublicUrl("https://example.test/x", async () => ["93.184.216.34"]),
    "https://example.test/x",
  );
});

test("web_fetch refusals name the resolved address, the matching rule and an alternative route", async () => {
  // A public hostname that resolves into benchmark space (the usual proxy
  // fake-IP range) gets the address, the rule, the fake-IP note and a route.
  await assert.rejects(
    assertPublicUrl("https://github.com/verl-project/verl", async () => ["198.18.0.42"]),
    (error: unknown) => {
      assert.ok(error instanceof PublicUrlError);
      assert.match(error.message, /^local and private network URLs are not allowed: github\.com resolved to 198\.18\.0\.42 \(blocked by rule: benchmarking 198\.18\.0\.0\/15\)\./);
      assert.match(error.message, /fake-IP/i);
      assert.match(error.message, /run_shell/);
      return true;
    },
  );
  // Loopback and private ranges name their own rule.
  await assert.rejects(
    assertPublicUrl("https://internal.example.test/x", async () => ["10.1.2.3"]),
    /resolved to 10\.1\.2\.3 \(blocked by rule: private 10\.0\.0\.0\/8\)/,
  );
  await assert.rejects(
    assertPublicUrl("https://meta.example.test/x", async () => ["169.254.169.254"]),
    /resolved to 169\.254\.169\.254 \(blocked by rule: link-local 169\.254\.0\.0\/16\)/,
  );
  // localhost and an IP literal have no DNS step to report.
  await assert.rejects(
    assertPublicUrl("http://localhost/x"),
    /local and private network URLs are not allowed: localhost is a loopback host name\./,
  );
  await assert.rejects(
    assertPublicUrl("http://127.0.0.1/x"),
    /local and private network URLs are not allowed: 127\.0\.0\.1 \(blocked by rule: loopback 127\.0\.0\.0\/8\)\./,
  );
  // Public answers remain accepted, so the guard did not get stricter.
  assert.equal(
    await assertPublicUrl("https://github.com/verl-project/verl", async () => ["140.82.114.4"]),
    "https://github.com/verl-project/verl",
  );
});

test("a refused local or private URL is not steered towards run_shell + curl", async () => {
  // The shell route is only a sensible alternative when the refusal may be a
  // synthetic DNS answer for a public host (benchmarking / fake-IP range).
  // Steering loopback, private or link-local targets to curl would encourage
  // the model to bypass the SSRF guard for exactly the addresses it protects.
  for (const [url, resolve] of [
    ["http://localhost/x", undefined],
    ["http://127.0.0.1/x", undefined],
    ["https://internal.example.test/x", async () => ["10.1.2.3"]],
    ["https://meta.example.test/x", async () => ["169.254.169.254"]],
    ["https://private.example.test/x", async () => ["192.168.1.1"]],
  ] as const) {
    await assert.rejects(
      resolve === undefined ? assertPublicUrl(url) : assertPublicUrl(url, resolve),
      (error: unknown) => {
        assert.ok(error instanceof PublicUrlError, url);
        assert.doesNotMatch(error.message, /run_shell|\bcurl\b/u, `${url}: ${error.message}`);
        return true;
      },
    );
  }
  // The fake-IP route stays: its refusal is about a synthetic answer for a
  // public name, not about the page actually being local.
  await assert.rejects(
    assertPublicUrl("https://github.com/verl-project/verl", async () => ["198.18.0.42"]),
    (error: unknown) => {
      assert.ok(error instanceof PublicUrlError);
      assert.match(error.message, /run_shell \+ curl/u);
      return true;
    },
  );
});

test("web_fetch judges IPv4-mapped and IPv4-compatible IPv6 literals by their embedded IPv4", async () => {
  // Hex forms carry no dotted quad, so they exercise the IPv4 extraction, not the existing regex.
  for (const address of ["::ffff:7f00:1", "0:0:0:0:0:ffff:a9fe:a9fe", "::7f00:1", "::a9fe:a9fe"]) {
    assert.equal(isBlockedAddress(address), true, address);
  }
  // The dotted-quad path keeps its behaviour.
  assert.equal(isBlockedAddress("::ffff:127.0.0.1"), true);
  assert.equal(isBlockedAddress("::ffff:93.184.216.34"), false);
  // The gate rejects the hex forms too.
  await assert.rejects(assertPublicUrl("http://[::ffff:7f00:1]/"), PublicUrlError);
  await assert.rejects(assertPublicUrl("http://[0:0:0:0:0:ffff:a9fe:a9fe]/latest/meta-data/"), PublicUrlError);
  await assert.rejects(assertPublicUrl("http://[::7f00:1]/"), PublicUrlError);
  // And public IPv6 is still accepted, so the guard cannot become "reject everything".
  for (const address of ["2606:4700:4700::1111", "2001:4860:4860::8888"]) {
    assert.equal(isBlockedAddress(address), false, address);
  }
  // Reverse direction for the mapped/compatible forms: a public embedded IPv4 must stay public.
  assert.equal(isBlockedAddress("::ffff:808:808"), false);
  assert.equal(isBlockedAddress("::808:808"), false);
  assert.equal(
    await assertPublicUrl("http://[::ffff:8.8.8.8]/"),
    "http://[::ffff:8.8.8.8]/",
  );
  // The embedded IPv4 is judged by ipv4Blocked itself, so its whole range table applies.
  assert.equal(isBlockedAddress("::ffff:6440:1"), true, "CGNAT 100.64.0.1");
  assert.equal(isBlockedAddress("::ffff:c612:1"), true, "benchmark 198.18.0.1");
  assert.equal(
    await assertPublicUrl("https://[2606:4700:4700::1111]/x"),
    "https://[2606:4700:4700::1111]/x",
  );
});

test("web_fetch judges NAT64, 6to4, IPv4-translated, Teredo and site-local literals by their embedded IPv4", async () => {
  // Each family decodes its embedded IPv4 and hands it to the same ipv4Blocked table, so the
  // loopback, RFC1918, link-local metadata and CGNAT rows all reject through one rule.
  const blocked = [
    // NAT64 well-known prefix 64:ff9b::/96
    "64:ff9b::7f00:1",        // 127.0.0.1
    "64:ff9b::a00:1",         // 10.0.0.1
    "64:ff9b::a9fe:a9fe",     // 169.254.169.254
    "64:ff9b::6440:1",        // 100.64.0.1
    // NAT64 local-use prefix 64:ff9b:1::/96
    "64:ff9b:1::7f00:1",
    "64:ff9b:1::a00:1",
    "64:ff9b:1::a9fe:a9fe",
    "64:ff9b:1::6440:1",
    // 6to4 2002::/16
    "2002:7f00:1::",
    "2002:a00:1::",
    "2002:a9fe:a9fe::",
    "2002:6440:1::",
    // IPv4-translated ::ffff:0:0:0/96
    "::ffff:0:7f00:1",
    "::ffff:0:a00:1",
    "::ffff:0:a9fe:a9fe",
    "::ffff:0:6440:1",
    // Teredo 2001:0::/32, whose client IPv4 is stored bitwise-inverted
    "2001:0:4136:e378:8000:63bf:80ff:fffe", // 127.0.0.1
    "2001:0:4136:e378:8000:63bf:f5ff:fffe", // 10.0.0.1
    "2001:0:4136:e378:8000:63bf:5601:5601", // 169.254.169.254
    "2001:0:4136:e378:8000:63bf:9bbf:fffe", // 100.64.0.1
    // Deprecated site-local fec0::/10 carries no IPv4 at all
    "fec0::1",
    "fec0:ffff::abcd",
  ];
  for (const address of blocked) {
    assert.equal(isBlockedAddress(address), true, address);
  }
  // Public embedded IPv4 values stay public: rejecting a whole prefix would break NAT64/6to4 egress.
  const allowed = [
    "64:ff9b::808:808",                     // NAT64 to 8.8.8.8
    "64:ff9b:1::808:808",                   // local-use NAT64 to 8.8.8.8
    "2002:808:808::",                       // 6to4 to 8.8.8.8
    "::ffff:0:808:808",                     // IPv4-translated 8.8.8.8
    "2001:0:4136:e378:8000:63bf:f7f7:f7f7", // Teredo client 8.8.8.8
    "2606:4700:4700::1111",                 // native public IPv6, none of these classes
  ];
  for (const address of allowed) {
    assert.equal(isBlockedAddress(address), false, address);
  }
  // The literal gate rejects a private embedded address in every family ...
  for (const address of [
    "64:ff9b::7f00:1", "64:ff9b:1::a00:1", "2002:7f00:1::", "::ffff:0:7f00:1",
    "2001:0:4136:e378:8000:63bf:3f57:fefe", "fec0::1",
  ]) {
    await assert.rejects(assertPublicUrl(`http://[${address}]/`), PublicUrlError, address);
  }
  // ... and accepts the public embedded values, so an IPv6-only/NAT64 network keeps web_fetch.
  for (const address of [
    "64:ff9b::808:808", "2002:808:808::", "::ffff:0:808:808",
    "2001:0:4136:e378:8000:63bf:f7f7:f7f7",
  ]) {
    assert.equal(await assertPublicUrl(`http://[${address}]/`), `http://[${address}]/`, address);
  }
});

test("web_fetch judges dotted and hex spellings of an embedded IPv4 alike", async () => {
  // A trailing dotted quad is the same 32 bits as two hextets. Each family keeps its address in a
  // different position, so the dotted spelling must be placed there too rather than judged at the
  // tail: 6to4 carries it in hextets 1-2 and Teredo inverts hextets 6-7.
  const spellings = [
    ["2002:a9fe:a9fe::1.1.1.1", "2002:a9fe:a9fe::101:101"],                                 // 6to4 -> 169.254.169.254
    ["2001:0:4136:e378:8000:63bf:128.255.255.254", "2001:0:4136:e378:8000:63bf:80ff:fffe"], // Teredo -> 127.0.0.1
    ["2002:808:808::8.8.8.8", "2002:808:808::808:808"],                                     // 6to4 -> 8.8.8.8
    ["2001:0:4136:e378:8000:63bf:247.247.247.247", "2001:0:4136:e378:8000:63bf:f7f7:f7f7"], // Teredo -> 8.8.8.8
    ["64:ff9b::169.254.169.254", "64:ff9b::a9fe:a9fe"],                                     // NAT64 -> 169.254.169.254
    ["::ffff:0:127.0.0.1", "::ffff:0:7f00:1"],                                              // IPv4-translated -> 127.0.0.1
  ] as const;
  for (const [dotted, hex] of spellings) {
    assert.equal(isBlockedAddress(dotted), isBlockedAddress(hex), `${dotted} vs ${hex}`);
  }
  // Dotted spellings of private embedded values are blocked, at their own family's position ...
  for (const address of [
    "2002:a9fe:a9fe::1.1.1.1",                    // 6to4 to 169.254.169.254
    "2001:0:4136:e378:8000:63bf:128.255.255.254", // Teredo deobfuscates to 127.0.0.1
  ]) {
    assert.equal(isBlockedAddress(address), true, address);
    await assert.rejects(assertPublicUrl(`http://[${address}]/`), PublicUrlError, address);
  }
  // ... and dotted spellings of public embedded values stay allowed. URL parsing canonicalises an
  // IPv6 host to hex, so the gate confirms the same verdict for the equivalent canonical form.
  for (const address of [
    "2002:808:808::8.8.8.8",                     // 6to4 to 8.8.8.8
    "2001:0:4136:e378:8000:63bf:247.247.247.247", // Teredo deobfuscates to 8.8.8.8
  ]) {
    assert.equal(isBlockedAddress(address), false, address);
    assert.equal(await assertPublicUrl(`http://[${address}]/`), `http://[${address}]/`, address);
  }
  // The mapped forms keep their previous verdicts under both spellings.
  assert.equal(isBlockedAddress("::ffff:127.0.0.1"), true);
  assert.equal(isBlockedAddress("::ffff:93.184.216.34"), false);
  assert.equal(await assertPublicUrl("http://[::ffff:8.8.8.8]/"), "http://[::ffff:8.8.8.8]/");
});

test("web_fetch strips a zone id before judging dotted and hex spellings", async () => {
  // A zone id names an interface on the same address; it must not hide the embedded IPv4 from
  // either the dotted rewrite or the family decoding. The hex spellings of these already block.
  for (const address of [
    "::ffff:127.0.0.1%eth0",
    "2002:a9fe:a9fe::1.1.1.1%eth0",
    "64:ff9b:1:0:7f00:1:1.1.1.1%eth0",
  ]) {
    assert.equal(isBlockedAddress(address), true, address);
  }
  assert.equal(isBlockedAddress("::ffff:7f00:1%eth0"), true);
  assert.equal(isBlockedAddress("2002:a9fe:a9fe::101:101%eth0"), true);
  // Public zoned values stay allowed, dotted or hex.
  for (const address of ["2002:808:808::8.8.8.8%eth0", "2002:808:808::808:808%eth0"]) {
    assert.equal(isBlockedAddress(address), false, address);
  }
  // Link-local, unique-local and multicast zoned literals stay blocked.
  for (const address of ["fe80::1%eth0", "fd00::1%eth0", "ff02::1%eth0"]) {
    assert.equal(isBlockedAddress(address), true, address);
  }
});

test("web_fetch default-denies the non-canonical remainder of the local-use NAT64 prefix", async () => {
  // 64:ff9b:1::/48 is a local-use prefix whose NSP length is deployment-chosen (RFC 8215), so the
  // embedded IPv4 of a non-canonical suffix sits at a position this guard cannot know. A public
  // verdict there would be a guess that can hide a private address, so the remainder is denied
  // while the canonical /96 layout keeps being decoded.
  for (const address of [
    "64:ff9b:1:0:7f00:1:808:808", // non-canonical suffix: the embedded position is unknowable
    "64:ff9b:1:0:a9:fea9:fe00::", // non-canonical suffix: the embedded position is unknowable
    "64:ff9b:1:0:7f:0:100:0",     // conforming /64-NSP encoding of 127.0.0.1
  ]) {
    assert.equal(isBlockedAddress(address), true, address);
    await assert.rejects(assertPublicUrl(`http://[${address}]/`), PublicUrlError, address);
  }
  // The resolver path applies the same verdict.
  await assert.rejects(
    assertPublicUrl("http://example.com/", async () => ["64:ff9b:1:0:7f00:1:808:808"]),
    PublicUrlError,
  );
  // The canonical /96 layout is still decoded, so public NAT64 egress keeps working.
  for (const address of ["64:ff9b::808:808", "64:ff9b:1::808:808"]) {
    assert.equal(isBlockedAddress(address), false, address);
    assert.equal(await assertPublicUrl(`http://[${address}]/`), `http://[${address}]/`, address);
  }
});

test("web_fetch applies the same judgement to resolved addresses, not only literals", async () => {
  // The DNS path runs the same predicate, so a mapped literal returned by a resolver must reject.
  await assert.rejects(
    assertPublicUrl("http://example.com/", async () => ["::ffff:7f00:1"]),
    PublicUrlError,
  );
  // Every family added for #665 must reject on the resolver path too.
  for (const address of [
    "64:ff9b::7f00:1", "64:ff9b:1::a00:1", "2002:7f00:1::", "::ffff:0:7f00:1",
    "2001:0:4136:e378:8000:63bf:80ff:fffe", "fec0::1",
  ]) {
    await assert.rejects(
      assertPublicUrl("http://example.com/", async () => [address]),
      PublicUrlError,
      address,
    );
  }
  // A resolver answer that embeds a public IPv4 stays acceptable.
  assert.equal(
    await assertPublicUrl("http://example.com/", async () => ["2002:808:808::"]),
    "http://example.com/",
  );
});

test("normalizers reduce each vendor payload to its documented shape", async () => {
  const { normalizeBraveResults, normalizeExaResults, normalizeJinaResults, normalizeTavilyResults } = await import("./search.js");
  const { renderExaContents, renderTavilyExtract } = await import("./fetch.js");

  assert.deepEqual(
    normalizeBraveResults(JSON.stringify({
      web: { results: [{ description: "<b>Tumor</b> suppressor", title: "TP53", url: "https://example.test/p53" }] },
    }), 5),
    [{ content: "Tumor suppressor", title: "TP53", url: "https://example.test/p53" }],
  );
  // A payload without the expected container must degrade to empty, not throw:
  // the caller turns "no results" into a fallback-eligible attempt.
  assert.deepEqual(normalizeBraveResults(JSON.stringify({}), 5), []);

  assert.deepEqual(
    normalizeTavilyResults(JSON.stringify({ results: [{ content: "snippet", title: "T", url: "https://a.test" }] }), 5),
    [{ content: "snippet", title: "T", url: "https://a.test" }],
  );

  assert.deepEqual(
    normalizeExaResults(JSON.stringify({ results: [{ highlights: ["one", "two"], title: "E", url: "https://b.test" }] }), 5),
    [{ content: "one\ntwo", title: "E", url: "https://b.test" }],
  );

  assert.deepEqual(
    normalizeJinaResults(JSON.stringify({ data: [{ description: "<b>SERP</b>", title: "J", url: "https://j.test" }] }), 5),
    [{ content: "SERP", title: "J", url: "https://j.test" }],
  );
  assert.deepEqual(normalizeJinaResults(JSON.stringify({}), 5), []);

  assert.equal(renderTavilyExtract({ failed_results: [{ error: "paywalled" }] }), "Error: paywalled");
  assert.equal(renderTavilyExtract({ results: [] }), "Error: No results found");
  assert.equal(renderTavilyExtract({ results: [{ raw_content: "body", title: "Doc" }] }), "# Doc\n\nbody");
  assert.equal(renderExaContents({ results: [{ text: "body", title: "" }] }), "# Untitled\n\nbody");
  assert.equal(
    renderTavilyExtract({ results: [{ raw_content: "x".repeat(5_000), title: "Long" }] }).length,
    "# Long\n\n".length + 4_096,
  );
});

test("keyed providers authenticate the way their vendor SDK did", async () => {
  // Tavily moved from `api_key` in the body to a bearer header in the SDK this
  // path replaced; Exa and Brave use their own header names. Getting this wrong
  // fails only against the live vendor, so pin the header shape here.
  const { buildTavilyAuthHeaders } = await import("./search.js");
  assert.deepEqual(buildTavilyAuthHeaders("k"), {
    authorization: "Bearer k",
    "content-type": "application/json",
  });
  assert.deepEqual(buildTavilyAuthHeaders(undefined), { "content-type": "application/json" });
});

test("the shared transport classifies status codes and bounds the body", async (context) => {
  const { MAX_PROVIDER_RESPONSE_BYTES, providerRequest, statusErrorCode, thrownErrorCode } = await import("./http.js");
  assert.equal(statusErrorCode(401), "unauthorized");
  assert.equal(statusErrorCode(403), "unauthorized");
  assert.equal(statusErrorCode(429), "rate-limited");
  assert.equal(statusErrorCode(503), "server-error");
  assert.equal(statusErrorCode(404), "semantic-error");
  assert.equal(thrownErrorCode(Object.assign(new Error("x"), { name: "AbortError" })), "timeout");
  assert.equal(thrownErrorCode(new Error("connect ECONNREFUSED")), "transport-error");

  const server = await localServer((request, response) => {
    if (request.url === "/big") {
      response.writeHead(200).end("x".repeat(MAX_PROVIDER_RESPONSE_BYTES + 1_024));
      return;
    }
    response.writeHead(429, { "content-type": "text/plain" }).end("slow down");
  });
  context.after(() => server.close());

  const limited = await providerRequest({ timeoutMs: 5_000, url: `${server.origin}/limited` });
  assert.equal(limited.statusCode, 429);
  assert.equal(statusErrorCode(limited.statusCode), "rate-limited");

  await assert.rejects(
    providerRequest({ timeoutMs: 5_000, url: `${server.origin}/big` }),
    /exceeded the 1 MB limit/,
  );
});

test("a hung endpoint is cut off by the operation budget", async (context) => {
  const { providerRequest, thrownErrorCode } = await import("./http.js");
  const server = await localServer((_request, response) => {
    // Headers only, body never completes: the wall-clock budget must win.
    response.writeHead(200, { "content-type": "text/plain" });
    response.write("partial");
  });
  context.after(() => server.close());

  await assert.rejects(
    providerRequest({ timeoutMs: 150, url: `${server.origin}/hang` }),
    (error: unknown) => thrownErrorCode(error) === "timeout",
  );
});
