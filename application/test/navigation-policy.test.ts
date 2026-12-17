import test from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  classifyNavigation,
  parseHttpUrl,
  samePath,
  type NavigationPolicy,
} from "../src/navigation-policy.ts";

const UI = "http://127.0.0.1:4310";
const DIST = resolve("dist");
const SHELL_PAGES = ["loading.html", "fallback.html", "wizard.html"].map((name) => join(DIST, name));
const POLICY: NavigationPolicy = { uiUrl: UI, shellPages: SHELL_PAGES };

function page(name: string): string {
  return pathToFileURL(join(DIST, name)).href;
}

function decide(url: string, policy: NavigationPolicy = POLICY): string {
  return classifyNavigation(url, policy);
}

test("external http(s) leaves for the system browser", () => {
  assert.equal(decide("https://github.com/openJiuwen-ai/sciencediscovery"), "external");
  assert.equal(decide("http://example.com/"), "external");
  assert.equal(decide("HTTPS://EXAMPLE.COM/x"), "external");
  assert.equal(decide("https://example.com:8443/x"), "external");
});

test("the live UI origin is allowed, token fragment included", () => {
  assert.equal(decide(`${UI}/`), "allow");
  assert.equal(decide(`${UI}/#token=abc`), "allow");
  assert.equal(decide(`${UI}/sessions?x=1#token=abc`), "allow");
  assert.equal(decide(`${UI}/api/health`), "allow");
});

test("look-alike origins never become the app origin", () => {
  assert.equal(decide("http://127.0.0.1:43100/"), "external");
  assert.equal(decide("http://127.0.0.1:14310/"), "external");
  assert.equal(decide("http://127.0.0.1.evil.example/"), "external");
  assert.equal(decide("http://127.0.0.1@evil.example/"), "external");
  assert.equal(decide("https://127.0.0.1:4310/"), "external");
  assert.equal(decide("http://localhost:4310/"), "allow", "the other loopback spelling on the same port");
  assert.equal(decide("http://localhost:4311/"), "external");
});

test("a remote UI URL gets no loopback alias", () => {
  const remote: NavigationPolicy = { uiUrl: "https://sd.example.com/app", shellPages: SHELL_PAGES };
  assert.equal(decide("https://sd.example.com/app", remote), "allow");
  assert.equal(decide("http://127.0.0.1:4310/", remote), "external");
  assert.equal(decide("http://localhost:4310/", remote), "external");
});

test("only the three shell pages are allowed as file URLs", () => {
  for (const name of ["loading.html", "fallback.html", "wizard.html"]) {
    assert.equal(decide(page(name)), "allow", name);
  }
  assert.equal(decide(page("other.html")), "deny");
  assert.equal(decide("file:///C:/Windows/System32/calc.exe"), "deny");
  assert.equal(decide("file://host/share/dist/loading.html"), "deny", "a UNC share is not a shell page");
  assert.equal(decide("file://localhost" + new URL(page("loading.html")).pathname), "allow");
});

test("every other scheme is denied", () => {
  for (const url of [
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "blob:https://example.com/00000000-0000-0000-0000-000000000000",
    "ms-msdt:/id",
    "smb://host/share",
    "mailto:someone@example.com",
    "ftp://example.com/file",
    "about:blank",
  ]) {
    assert.equal(decide(url), "deny", url);
  }
});

test("unparseable input and an unknown UI URL deny without throwing", () => {
  assert.equal(decide("not a url"), "deny");
  assert.equal(decide(""), "deny");
  assert.equal(decide("http://127.0.0.1:4310/", { uiUrl: null, shellPages: SHELL_PAGES }), "external");
  assert.equal(decide("http://127.0.0.1:4310/", { uiUrl: "not a url", shellPages: SHELL_PAGES }), "external");
});

test("parseHttpUrl is the single http(s) gate", () => {
  assert.equal(parseHttpUrl("https://example.com/a?b=1")?.toString(), "https://example.com/a?b=1");
  assert.equal(parseHttpUrl("http://example.com")?.protocol, "http:");
  for (const value of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "not a url", "", null, 42, {}]) {
    assert.equal(parseHttpUrl(value), null, String(value));
  }
});

test("samePath normalizes Windows case and keeps Linux exact", () => {
  assert.equal(samePath("/a/B/loading.html", "/a/b/loading.html", true), true);
  assert.equal(samePath("/a/B/loading.html", "/a/b/loading.html", false), false);
  assert.equal(samePath("/a/./b/loading.html", "/a/b/loading.html"), true);
});
