// Tests for src/release-updater.ts — release.yaml fetch, download and verify.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { UPDATE_ERROR_CODES, type UpdateChannel } from "../src/release-manifest.ts";
import { cleanupStaleMacUpdateBundles, createReleaseUpdater, installDownloadedUpdate, macAppBundlePath, parseVersionJson, staleMacUpdateBundleNames, updateCachePath } from "../src/release-updater.ts";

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
  assert.deepEqual(parseVersionJson(JSON.stringify({
    repoCommit: "fddf368d454e496f8d1fcead85f38e23f809ea3e", appVersion: "0.4.5", builtAt: "2026-12-23T13:42:18.739Z", platform: "darwin-arm64",
  })), {
    appVersion: "0.4.5", repoCommit: "fddf368d454e496f8d1fcead85f38e23f809ea3e", builtAt: "2026-12-23T13:42:18.739Z", platform: "darwin-arm64",
  }, "version.json repoCommit is kept so the marker can record build identity");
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

test("macOS startup cleanup targets only this app's stale .old-<pid>/.update-<pid> bundles", () => {
  assert.deepEqual(
    staleMacUpdateBundleNames("ScienceDiscovery.app", [
      "ScienceDiscovery.app",
      "ScienceDiscovery.app.old-123",
      "ScienceDiscovery.app.update-456",
      "ScienceDiscovery.app.old-notapid",
      "ScienceDiscovery.app.old-123.bak",
      "ScienceDiscovery.app.update-",
      "Other.app.old-1",
    ]),
    ["ScienceDiscovery.app.old-123", "ScienceDiscovery.app.update-456"],
  );
});

test("macOS startup cleanup removes stale bundles in place and keeps the target app", async () => {
  const root = mkdtempSync(join(tmpdir(), "sd-mac-cleanup-"));
  try {
    const apps = join(root, "Applications");
    const target = join(apps, "ScienceDiscovery.app");
    mkdirSync(join(target, "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(target, "Contents", "MacOS", "ScienceDiscovery"), "binary");
    const oldBundle = join(apps, "ScienceDiscovery.app.old-123");
    mkdirSync(join(oldBundle, "Contents"), { recursive: true });
    writeFileSync(join(oldBundle, "Contents", "marker"), "old");
    const updateBundle = join(apps, "ScienceDiscovery.app.update-456");
    mkdirSync(join(updateBundle, "Contents"), { recursive: true });
    writeFileSync(join(updateBundle, "Contents", "marker"), "new");
    const otherApp = join(apps, "Other.app.old-9");
    mkdirSync(otherApp, { recursive: true });
    const logs: string[] = [];
    const removed = await cleanupStaleMacUpdateBundles(join(target, "Contents", "MacOS", "ScienceDiscovery"), (line) => logs.push(line));
    assert.equal(removed, 2);
    assert.equal(existsSync(oldBundle), false, "the old backup bundle is removed");
    assert.equal(existsSync(updateBundle), false, "the abandoned staging bundle is removed");
    assert.equal(existsSync(otherApp), true, "another app's bundle is untouched");
    assert.equal(existsSync(join(target, "Contents", "MacOS", "ScienceDiscovery")), true, "the running app bundle is untouched");
    assert.equal(logs.filter((line) => line.includes("removed stale update bundle")).length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("macOS swap clears the install marker before relaunch and removes the old bundle", {
  skip: process.platform === "win32" ? "POSIX fake installer scripts" : false,
}, () => {
  const root = mkdtempSync(join(tmpdir(), "sd-mac-swap-"));
  const fakeBin = join(root, "bin");
  const apps = join(root, "Applications");
  const target = join(apps, "ScienceDiscovery.app");
  const dmg = join(root, "update.dmg");
  const eventsFile = join(root, "events.log");
  const oldPath = process.env.PATH;
  const oldLog = process.env.SD_FAKE_LOG;
  try {
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(join(target, "Contents", "MacOS"), { recursive: true });
    mkdirSync(join(target, "Contents", "Resources"), { recursive: true });
    writeFileSync(join(target, "Contents", "MacOS", "ScienceDiscovery"), "old");
    writeFileSync(join(target, "Contents", "Resources", "app.asar"), "dummy");
    writeFileSync(dmg, "fake dmg");
    const scripts: Record<string, string> = {
      hdiutil: [
        "#!/bin/sh",
        "printf 'hdiutil %s\\n' \"$*\" >> \"$SD_FAKE_LOG\"",
        "mount=''", "prev=''", "for arg in \"$@\"; do", "  if [ \"$prev\" = '-mountpoint' ]; then mount=\"$arg\"; fi", "  prev=\"$arg\"", "done",
        "if [ -n \"$mount\" ]; then mkdir -p \"$mount/Fake.app/Contents/Resources\"; printf 'new' > \"$mount/Fake.app/Contents/Resources/marker\"; fi",
        "exit 0", "",
      ].join("\n"),
      ditto: [
        "#!/bin/sh",
        "printf 'ditto\\n' >> \"$SD_FAKE_LOG\"",
        "mkdir -p \"$2/Contents\"",
        "printf 'new' > \"$2/Contents/new-marker\"",
        "exit 0", "",
      ].join("\n"),
      open: ["#!/bin/sh", "printf 'open\\n' >> \"$SD_FAKE_LOG\"", "exit 0", ""].join("\n"),
    };
    for (const [name, body] of Object.entries(scripts)) {
      const scriptPath = join(fakeBin, name);
      writeFileSync(scriptPath, body);
      chmodSync(scriptPath, 0o755);
    }
    process.env.PATH = fakeBin + delimiter + (oldPath ?? "");
    process.env.SD_FAKE_LOG = eventsFile;
    let quitCalls = 0;
    let clearResult = true;
    installDownloadedUpdate({
      downloadedPath: dmg,
      update: {
        available: true, channel: "release", version: "0.4.5",
        package: { file: "ScienceDiscovery-0.4.5-mac-arm64.dmg", path: "test/update/ScienceDiscovery-0.4.5-mac-arm64.dmg", sha256: "a".repeat(64) },
        url: "https://obs.example.test/test/update/ScienceDiscovery-0.4.5-mac-arm64.dmg",
      },
      platform: "darwin",
      execPath: join(target, "Contents", "MacOS", "ScienceDiscovery"),
      log: (line) => appendFileSync(eventsFile, `log:${line}\n`),
      quitApp: () => { quitCalls += 1; appendFileSync(eventsFile, "quit\n"); },
      clearInstallMarker: () => { appendFileSync(eventsFile, "clear-marker\n"); return clearResult; },
    });
    const events = readFileSync(eventsFile, "utf8").split("\n");
    const clearAt = events.indexOf("clear-marker");
    const openAt = events.indexOf("open");
    assert.ok(clearAt >= 0, "the swap calls clearInstallMarker");
    assert.ok(openAt >= 0, "the mocked open relaunches the updated app");
    assert.ok(clearAt < openAt, "the marker is cleared before `open -n` launches the new instance");
    assert.equal(quitCalls, 1, "the old process quits after opening the new app");
    assert.equal(existsSync(join(target, "Contents", "new-marker")), true, "the staged bundle replaced the target");
    assert.equal(existsSync(`${target}.old-${process.pid}`), false, "the old bundle backup was removed");
    assert.equal(existsSync(`${target}.update-${process.pid}`), false, "the staging bundle was cleaned up");
    assert.ok(events.some((line) => line.includes("update: replaced") && line.includes("relaunching")));
    assert.ok(events.includes("log:update: install marker cleared after swap (completed)"), "success is logged only when clear reports true");

    // A reported clear failure must be logged as a failure, without blocking
    // relaunch; the build-identity comparison is the fallback next launch.
    const offset = readFileSync(eventsFile, "utf8").length;
    clearResult = false;
    installDownloadedUpdate({
      downloadedPath: dmg,
      update: {
        available: true, channel: "release", version: "0.4.5",
        package: { file: "ScienceDiscovery-0.4.5-mac-arm64.dmg", path: "test/update/ScienceDiscovery-0.4.5-mac-arm64.dmg", sha256: "a".repeat(64) },
        url: "https://obs.example.test/test/update/ScienceDiscovery-0.4.5-mac-arm64.dmg",
      },
      platform: "darwin",
      execPath: join(target, "Contents", "MacOS", "ScienceDiscovery"),
      log: (line) => appendFileSync(eventsFile, `log:${line}\n`),
      quitApp: () => { quitCalls += 1; appendFileSync(eventsFile, "quit\n"); },
      clearInstallMarker: () => { appendFileSync(eventsFile, "clear-marker\n"); return clearResult; },
    });
    const failedEvents = readFileSync(eventsFile, "utf8").slice(offset).split("\n");
    assert.ok(failedEvents.includes("log:update: install marker clear after swap failed; next launch falls back to build identity"), "a false clear result logs failure");
    assert.ok(!failedEvents.includes("log:update: install marker cleared after swap (completed)"), "a failed clear never logs success");
    assert.ok(failedEvents.includes("open"), "relaunch still happens after a clear failure");
    assert.equal(quitCalls, 2, "the second swap still opens the new app and quits the old one");
  } finally {
    process.env.PATH = oldPath ?? "";
    if (oldLog === undefined) delete process.env.SD_FAKE_LOG; else process.env.SD_FAKE_LOG = oldLog;
    rmSync(root, { recursive: true, force: true });
  }
});
