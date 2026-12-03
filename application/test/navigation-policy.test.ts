import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  appOriginSet,
  classifyNavigation,
  externalHttpUrl,
  type NavigationPolicy,
} from "../src/navigation-policy.ts";

// Issue #1827's test plan: https://github.com/... -> external, http://example.com
// -> external, the app's own origin (including a #token= fragment) -> allow,
// loading.html and the other local pages -> allow, javascript:/data:/file:/
// ms-msdt: -> deny, a malformed URL -> deny without throwing.
const UI = "http://127.0.0.1:4310";
const LOCAL_DIR = join("/opt", "sciencediscovery", "dist");
const POLICY: NavigationPolicy = {
  appOrigins: [UI],
  localPages: [
    join(LOCAL_DIR, "loading.html"),
    join(LOCAL_DIR, "fallback.html"),
    join(LOCAL_DIR, "wizard.html"),
  ],
};
const tokenUrl = `${UI}/#token=abc123`;

function verdict(raw: unknown) {
  return classifyNavigation(raw, POLICY);
}

test("external https and http links go to the system browser", () => {
  assert.deepEqual(verdict("https://github.com/openJiuwen-ai/sciencediscovery/issues/1827"), {
    action: "external",
    url: "https://github.com/openJiuwen-ai/sciencediscovery/issues/1827",
  });
  assert.deepEqual(verdict("http://example.com/report"), { action: "external", url: "http://example.com/report" });
});

test("the app's own origin is allowed, fragment and path included", () => {
  assert.deepEqual(verdict(tokenUrl), { action: "allow", url: tokenUrl });
  assert.deepEqual(verdict(`${UI}/`), { action: "allow", url: `${UI}/` });
  assert.deepEqual(verdict(`${UI}/settings?tab=mcp#row-2`), {
    action: "allow",
    url: `${UI}/settings?tab=mcp#row-2`,
  });
});

test("the localhost spelling of the live UI port is the same app origin", () => {
  assert.equal(verdict("http://localhost:4310/#token=abc").action, "allow");
  // ...and the configured spelling is still recognised when the policy names
  // localhost instead of 127.0.0.1 (SD_SHELL_UI_URL without a port).
  assert.equal(
    classifyNavigation("http://127.0.0.1:8123/", { appOrigins: ["http://localhost:8123"] }).action,
    "allow",
  );
});

test("a different port or a look-alike host is external, not the app origin", () => {
  // No string prefix matching: both start with the app origin's text.
  assert.deepEqual(verdict("http://127.0.0.1:43100/"), { action: "external", url: "http://127.0.0.1:43100/" });
  assert.equal(verdict("http://127.0.0.1.example.com:4310/").action, "external");
  // Not even a parseable URL: the port swallows the suffix, so it is denied
  // rather than opened.
  assert.deepEqual(verdict("http://127.0.0.1:4310.example.com/"), { action: "deny", reason: "malformed" });
  assert.equal(verdict("https://127.0.0.1:4310/").action, "external");
});

test("the shell's local pages are allowed; other local files are not", () => {
  // pathToFileURL on both sides: on Windows a bare `file://` + backslash path
  // resolves against the current drive, which is not the URL the policy stores.
  for (const page of ["loading.html", "fallback.html", "wizard.html"]) {
    const url = pathToFileURL(join(LOCAL_DIR, page)).href;
    assert.deepEqual(verdict(url), { action: "allow", url }, page);
  }
  assert.deepEqual(verdict("file:///C:/Windows/System32/calc.exe"), { action: "deny", reason: "scheme" });
  assert.deepEqual(verdict(pathToFileURL(join(LOCAL_DIR, "other.html")).href), {
    action: "deny",
    reason: "scheme",
  });
});

test("a drive-letter-shaped local page matches the same comparison on every platform", () => {
  // The packaged install lives on a drive. fileURLToPath maps the drive prefix
  // to the host platform's spelling and pathToFileURL maps it back to this exact
  // URL, so the case is Windows-shaped without depending on a Windows host.
  const page = "file:///C:/Program%20Files/ScienceDiscovery/dist/loading.html";
  const policy: NavigationPolicy = { appOrigins: [], localPages: [fileURLToPath(new URL(page))] };
  assert.deepEqual(classifyNavigation(page, policy), { action: "allow", url: page });
});

test("a file: URL with a host is a remote share, never one of the shell's pages", () => {
  const local = new URL(pathToFileURL(join(LOCAL_DIR, "loading.html")).href);
  // file://host/share is a UNC path on Windows: the same pathname must not
  // turn a remote file into an allowed internal page.
  const remoteHost = new URL(local.href);
  remoteHost.hostname = "attacker.example";
  assert.deepEqual(verdict(remoteHost.href), { action: "deny", reason: "scheme" });
  // file://localhost/<path> is the same local file and stays allowed.
  const localhost = new URL(local.href);
  localhost.hostname = "localhost";
  assert.deepEqual(verdict(localhost.href), { action: "allow", url: localhost.href });
});

test("non-http(s) schemes are denied and never external", () => {
  for (const url of [
    "javascript:alert(1)",
    "data:text/html,<h1>x</h1>",
    "ms-msdt:/id PCWDiagnostic",
    "smb://fileserver/share",
    "ftp://example.com/file",
    "mailto:someone@example.com",
    "about:blank",
  ]) {
    assert.deepEqual(verdict(url), { action: "deny", reason: "scheme" }, url);
  }
});

test("a malformed URL is denied instead of throwing", () => {
  for (const raw of [
    "",
    "   ",
    "not a url",
    "http://[::1",
    "https://",
    "//example.com/path",
    "javascript",
  ]) {
    assert.deepEqual(verdict(raw), { action: "deny", reason: "malformed" }, JSON.stringify(raw));
  }
  for (const raw of [undefined, null, 42, {}, []]) {
    assert.deepEqual(verdict(raw), { action: "deny", reason: "malformed" }, String(raw));
  }
});

test("scheme casing and whitespace are parsed, not compared as text", () => {
  assert.deepEqual(verdict("  HTTPS://github.com/x  "), {
    action: "external",
    url: "https://github.com/x",
  });
  assert.equal(verdict("HTTP://127.0.0.1:4310/").action, "allow");
});

test("appOriginSet adds loopback aliases and ignores unusable entries", () => {
  assert.deepEqual([...appOriginSet([UI])].sort(), ["http://127.0.0.1:4310", "http://localhost:4310"]);
  assert.deepEqual([...appOriginSet(["http://localhost:8123"])].sort(), [
    "http://127.0.0.1:8123",
    "http://localhost:8123",
  ]);
  // Explicit URLs outside loopback keep exactly one origin.
  assert.deepEqual([...appOriginSet(["https://ui.example.com/base/"])], ["https://ui.example.com"]);
  // A file: URL has the opaque origin "null": allowing that would allow every
  // opaque origin, so it is dropped.
  assert.deepEqual([...appOriginSet(["file:///opt/app/dist/loading.html", "nonsense", ""])], []);
  assert.deepEqual([...appOriginSet(undefined)], []);
});

test("externalHttpUrl is the single scheme gate for the open request", () => {
  assert.equal(externalHttpUrl("https://github.com/x"), "https://github.com/x");
  assert.equal(externalHttpUrl("HTTP://example.com/a b"), "http://example.com/a%20b");
  for (const raw of [
    "file:///C:/Windows/System32/calc.exe",
    "javascript:alert(1)",
    "data:text/html,x",
    "ms-msdt:/id",
    "smb://host/share",
    "not a url",
    "",
    null,
    7,
  ]) {
    assert.equal(externalHttpUrl(raw), null, String(raw));
  }
});
