// Tests for src/release-updater.ts — release.yaml fetch, download and verify.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { UPDATE_ERROR_CODES, type UpdateChannel } from "../src/release-manifest.ts";
import { createReleaseUpdater, installDownloadedUpdate, macAppBundlePath, parseVersionJson, updateCachePath } from "../src/release-updater.ts";

const PAYLOAD = Buffer.from("ScienceDiscovery test payload bytes\n");
const PAYLOAD_SHA = createHash("sha256").update(PAYLOAD).digest("hex");
const MANIFEST_URL = "https://obs.example.test/release.yaml";

function manifestText(overrides: { sha?: string; dailyDate?: string } = {}): string {
  const sha = overrides.sha ?? PAYLOAD_SHA;
  return [
    "schema_version: 1",
    "default_channel: release",
    "release:",
    "  latest_version: \"0.4.4\"",
    "  latest_package: \"ScienceDiscovery-0.4.4-mac-arm64.dmg\"",
    "  packages:",
    "    win-x64:",
    "      file: \"ScienceDiscovery-0.4.4-win-x64-setup.exe\"",
    "      path: \"release/0.4.4/ScienceDiscovery-0.4.4-win-x64-setup.exe\"",
    `      sha256: \"${sha}\"`,
    "    mac-arm64:",
    "      file: \"ScienceDiscovery-0.4.4-mac-arm64.dmg\"",
    "      path: \"release/0.4.4/ScienceDiscovery-0.4.4-mac-arm64.dmg\"",
    `      sha256: \"${sha}\"`,
    "daily:",
    `  build_date: \"${overrides.dailyDate ?? "20261218"}\"`,
    "  latest_package: \"ScienceDiscovery-20261218-mac-arm64.dmg\"",
    "  packages:",
    "    win-x64:",
    "      file: \"ScienceDiscovery-20261218-win-x64-setup.exe\"",
    "      path: \"daily/20261218/ScienceDiscovery-20261218-win-x64-setup.exe\"",
    `      sha256: \"${sha}\"`,
    "",
  ].join("\n");
}

interface Recorded { events: string[]; progress: number[]; logs: string[]; }

function makeHarness(options: { channel?: UpdateChannel; builtAt?: string; manifest?: string; fetch?: typeof fetch; fetchManifest?: typeof fetch } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sd-release-updater-"));
  const events: string[] = [];
  const progress: number[] = [];
  const logs: string[] = [];
  let channel = options.channel ?? "release";
  let installed = 0;
  const manifest = options.manifest ?? manifestText();
  const defaultFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === MANIFEST_URL) return new Response(manifest, { status: 200, headers: { "content-type": "text/yaml" } });
    if (url.includes("ScienceDiscovery-0.4.4-win-x64-setup.exe") || url.includes("ScienceDiscovery-0.4.4-mac-arm64.dmg")) {
      return new Response(PAYLOAD, { status: 200, headers: { "content-length": String(PAYLOAD.length) } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const updater = createReleaseUpdater({
    manifestUrl: MANIFEST_URL,
    channel: () => channel,
    readIdentity: () => ({
      appVersion: "0.4.3",
      builtAt: options.builtAt ?? "2026-12-16T17:53:00.901Z",
      platform: process.platform === "win32" ? "win32-x64" : "darwin-arm64",
    }),
    appVersion: () => "0.4.3",
    platform: "win32",
    arch: "x64",
    userDataDir: dir,
    log: (line) => { logs.push(line); },
    fetch: options.fetch ?? defaultFetch,
    quitApp: () => { events.push("quit"); },
    install: (context) => {
      installed += 1;
      events.push(`install:${context.update.version}:${context.downloadedPath}`);
      context.quitApp();
    },
  });
  for (const event of ["update-available", "update-not-available", "download-progress", "update-downloaded", "error", "check-step"]) {
    updater.on(event, (...args: unknown[]) => {
      events.push(event);
      if (event === "check-step") events.push(`step:${String(args[0])}`);
      if (event === "download-progress") progress.push((args[0] as { percent?: number }).percent ?? -1);
    });
  }
  return {
    dir, updater, events, progress, logs,
    get installed() { return installed; },
    setChannel: (next: UpdateChannel) => { channel = next; },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("release channel checks, downloads, verifies and installs the selected package", async () => {
  const h = makeHarness();
  try {
    const checked = await h.updater.checkForUpdates();
    assert.equal(checked.isUpdateAvailable, true);
    assert.equal(checked.updateInfo.version, "0.4.4");
    assert.ok(h.events.includes("update-available"));
    assert.ok(h.events.includes("step:fetch-manifest"));
    await h.updater.downloadUpdate();
    assert.ok(h.events.includes("update-downloaded"));
    assert.ok(h.progress.includes(100));
    const cached = join(h.dir, "updates", "ScienceDiscovery-0.4.4-win-x64-setup.exe");
    assert.deepEqual(readFileSync(cached), PAYLOAD);
    h.updater.quitAndInstall();
    assert.equal(h.installed, 1);
    assert.ok(h.events.includes("quit"));
    assert.ok(h.logs.some((line) => /remote 0\.4\.4; update available/.test(line)));
  } finally { h.cleanup(); }
});

test("daily channel offers a newer build date and stays silent on the same date", async () => {
  const h = makeHarness({ channel: "daily", builtAt: "2026-12-16T17:53:00.901Z" });
  try {
    const checked = await h.updater.checkForUpdates();
    assert.equal(checked.isUpdateAvailable, true);
    assert.equal(checked.updateInfo.version, "20261218");
    const same = makeHarness({ channel: "daily", builtAt: "2026-12-17T17:00:00.000Z", manifest: manifestText({ dailyDate: "20261218" }) });
    try {
      assert.equal((await same.updater.checkForUpdates()).isUpdateAvailable, false);
      assert.ok(same.events.includes("update-not-available"));
    } finally { same.cleanup(); }
  } finally { h.cleanup(); }
});

test("already-current release does not prompt", async () => {
  const h = makeHarness({ manifest: manifestText().replace("latest_version: \"0.4.4\"", "latest_version: \"0.4.3\"") });
  try {
    const checked = await h.updater.checkForUpdates();
    assert.equal(checked.isUpdateAvailable, false);
    assert.ok(h.events.includes("update-not-available"));
    assert.equal(h.logs.some((line) => /update available/.test(line)), false);
  } finally { h.cleanup(); }
});

test("a manifest 404 and a transport failure map to the settings failure reasons", async () => {
  const missing = makeHarness({ fetch: (async () => new Response("gone", { status: 404 })) as typeof fetch });
  try {
    await assert.rejects(missing.updater.checkForUpdates(), (error: unknown) => (error as { code?: string }).code === UPDATE_ERROR_CODES.manifestNotFound);
  } finally { missing.cleanup(); }
  const offline = makeHarness({ fetch: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch });
  try {
    await assert.rejects(offline.updater.checkForUpdates(), (error: unknown) => (error as { code?: string }).code === UPDATE_ERROR_CODES.network);
  } finally { offline.cleanup(); }
});

test("a sha256 mismatch removes the partial file and never marks the download ready", async () => {
  const h = makeHarness({ manifest: manifestText({ sha: "b".repeat(64) }) });
  try {
    await h.updater.checkForUpdates();
    await assert.rejects(h.updater.downloadUpdate(), (error: unknown) => (error as { code?: string }).code === UPDATE_ERROR_CODES.checksumMismatch);
    assert.equal(h.events.includes("update-downloaded"), false);
    const dir = join(h.dir, "updates");
    assert.equal(existsSync(dir) ? readdirSync(dir).length : 0, 0, "a mismatched partial file must not be left behind");
    assert.throws(() => h.updater.quitAndInstall(), (error: unknown) => (error as { code?: string }).code === UPDATE_ERROR_CODES.installFailed);
  } finally { h.cleanup(); }
});

test("version.json parsing, safe cache paths and channel aliases are guarded", () => {
  assert.deepEqual(parseVersionJson(JSON.stringify({ appVersion: "0.4.3", builtAt: "2026-12-16T17:53:00Z", platform: "win32-x64" })), {
    appVersion: "0.4.3", builtAt: "2026-12-16T17:53:00Z", platform: "win32-x64",
  });
  assert.deepEqual(parseVersionJson("not json"), {});
  assert.throws(() => updateCachePath("C:/tmp", "../evil.exe"), (error: unknown) => (error as { code?: string }).code === UPDATE_ERROR_CODES.manifestInvalid);
  assert.match(updateCachePath("C:/tmp", "ok.exe"), /updates[\\/]ok\.exe$/);
});

test("macOS install resolves the .app bundle two levels above Contents/MacOS", () => {
  assert.equal(macAppBundlePath("/Applications/ScienceDiscovery.app/Contents/MacOS/ScienceDiscovery"), resolve("/Applications", "ScienceDiscovery.app"));
  assert.equal(macAppBundlePath("/Users/me/Applications/ScienceDiscovery.app/Contents/MacOS/ScienceDiscovery"), resolve("/Users/me/Applications", "ScienceDiscovery.app"));
  assert.ok(macAppBundlePath("/Applications/ScienceDiscovery.app/Contents/MacOS/ScienceDiscovery").endsWith(".app"));
});

test("macOS install with an in-bundle executable reaches the DMG step, not the .app bundle check", () => {
  // Regression for the off-by-one target path: before the fix this threw
  // `running executable is not inside an .app bundle` before touching hdiutil.
  // The fake nonexistent DMG is expected to fail at mount; what matters is that
  // the bundle path passed the guard.
  assert.throws(
    () => installDownloadedUpdate({
      downloadedPath: "/nonexistent/ScienceDiscovery-update.dmg",
      update: {
        available: true, channel: "release", version: "0.4.5",
        package: { file: "ScienceDiscovery-0.4.5-mac-arm64.dmg", path: "test/update/ScienceDiscovery-0.4.5-mac-arm64.dmg", sha256: "a".repeat(64) },
        url: "https://obs.example.test/test/update/ScienceDiscovery-0.4.5-mac-arm64.dmg",
      },
      platform: "darwin",
      execPath: "/Applications/ScienceDiscovery.app/Contents/MacOS/ScienceDiscovery",
      log: () => {},
      quitApp: () => {},
    }),
    (error: unknown) => {
      const candidate = error as { code?: string; message?: string };
      assert.equal(candidate.code, UPDATE_ERROR_CODES.installFailed);
      assert.doesNotMatch(String(candidate.message), /not inside an \.app bundle/);
      return true;
    },
  );
});
