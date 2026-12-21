// Tests for src/release-manifest.ts — the release.yaml decision layer (Option A).
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_RELEASE_MANIFEST_URL,
  UPDATE_ERROR_CODES,
  buildDateInShanghai,
  compareSemver,
  normalizeBuildDate,
  parseReleaseManifest,
  parseSemver,
  parseUpdateChannel,
  platformKeyFor,
  resolvePackageUrl,
  selectReleaseUpdate,
} from "../src/release-manifest.ts";

const SHA = "a".repeat(64);
const MANIFEST_URL = DEFAULT_RELEASE_MANIFEST_URL;

function manifestText({ releaseVersion = "0.4.3", dailyDate = "20261217" } = {}): string {
  return [
    "# comment",
    "schema_version: 1",
    "updated_at: \"2026-12-17T11:25:00+08:00\"",
    "default_channel: release",
    "release:",
    `  latest_version: \"${releaseVersion}\"`,
    "  latest_package: \"ScienceDiscovery-0.4.3-mac-arm64.dmg\"",
    "  packages:",
    "    mac-arm64:",
    "      file: \"ScienceDiscovery-0.4.3-mac-arm64.dmg\"",
    "      path: \"release/0.4.3/ScienceDiscovery-0.4.3-mac-arm64.dmg\"",
    `      sha256: \"${SHA}\"`,
    "    win-x64:",
    "      file: \"ScienceDiscovery-0.4.3-win-x64-setup.exe\"",
    "      path: \"release/0.4.3/ScienceDiscovery-0.4.3-win-x64-setup.exe\"",
    `      sha256: \"${SHA}\"`,
    "    linux-x86_64:",
    "      file: \"ScienceDiscovery-0.4.3-linux-x86_64\"",
    "      path: \"release/0.4.3/ScienceDiscovery-0.4.3-linux-x86_64\"",
    `      sha256: \"${SHA}\"`,
    "daily:",
    `  build_date: \"${dailyDate}\"`,
    "  latest_package: \"ScienceDiscovery-20261217-mac-arm64.dmg\"",
    "  packages:",
    "    mac-arm64:",
    "      file: \"ScienceDiscovery-20261217-mac-arm64.dmg\"",
    "      path: \"daily/20261217/ScienceDiscovery-20261217-mac-arm64.dmg\"",
    `      sha256: \"${SHA}\"`,
    "    win-x64:",
    "      file: \"ScienceDiscovery-20261217-win-x64-setup.exe\"",
    "      path: \"daily/20261217/ScienceDiscovery-20261217-win-x64-setup.exe\"",
    `      sha256: \"${SHA}\"`,
    "",
  ].join("\n");
}

test("parses the release.yaml subset, comments and quoted scalars", () => {
  const manifest = parseReleaseManifest(manifestText());
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.defaultChannel, "release");
  assert.equal(manifest.updatedAt, "2026-12-17T11:25:00+08:00");
  assert.equal(manifest.release?.latestVersion, "0.4.3");
  assert.equal(manifest.release?.packages["win-x64"]?.path, "release/0.4.3/ScienceDiscovery-0.4.3-win-x64-setup.exe");
  assert.equal(manifest.daily?.buildDate, "20261217");
  assert.equal(manifest.daily?.packages["mac-arm64"]?.file, "ScienceDiscovery-20261217-mac-arm64.dmg");
});

test("rejects malformed, unsupported and dangerous manifests loudly", () => {
  const cases: Array<[string, RegExp]> = [
    ["schema_version: 2\nrelease:\n  latest_version: \"0.4.3\"\n  packages:\n    win-x64:\n      file: x\n      path: release/x.exe\n      sha256: " + SHA + "\n", /schema_version/],
    ["schema_version: 1\nrelease:\n  latest_version: 0.4\n  packages:\n    win-x64:\n      file: x\n      path: release/x.exe\n      sha256: " + SHA + "\n", /latest_version/],
    ["schema_version: 1\nrelease:\n  latest_version: \"0.4.3\"\n  packages:\n    win-x64:\n      file: x\n", /needs file, path and sha256/],
    ["schema_version: 1\nrelease:\n  latest_version: \"0.4.3\"\n  packages:\n    win-x64:\n      file: x\n      path: ../escape.exe\n      sha256: " + SHA + "\n", /must stay relative/],
    ["schema_version: 1\nrelease:\n  packages:\n    win-x64: [a]\n", /flow mappings|lists|unsupported/],
    ["schema_version: 1\nrelease:\n    bad\n", /expected a key/],
  ];
  for (const [text, pattern] of cases) {
    assert.throws(() => parseReleaseManifest(text), (error: unknown) => {
      assert.equal((error as { code?: string }).code, UPDATE_ERROR_CODES.manifestInvalid);
      assert.match((error as Error).message, pattern);
      return true;
    });
  }
});

test("release comparison is numeric semver, not string order", () => {
  assert.equal(compareSemver(parseSemver("0.4.10")!, parseSemver("0.4.9")!), 1);
  assert.equal(compareSemver(parseSemver("0.4.3")!, parseSemver("v0.4.3")!), 0);
  assert.equal(compareSemver(parseSemver("0.4.3")!, parseSemver("0.5.0")!), -1);
  assert.equal(parseSemver("0.4"), null);
  assert.equal(parseSemver("nightly-20261217-abc"), null);
});

test("release channel offers only strictly newer x.y.z versions", () => {
  const manifest = parseReleaseManifest(manifestText({ releaseVersion: "0.4.10" }));
  const newer = selectReleaseUpdate(manifest, {
    channel: "release", platform: "win32", arch: "x64",
    local: { appVersion: "0.4.9" }, manifestUrl: MANIFEST_URL,
  });
  assert.equal(newer.available, true);
  assert.equal(newer.version, "0.4.10");
  assert.equal(newer.url, MANIFEST_URL.replace(/release\.yaml$/, "release/0.4.3/ScienceDiscovery-0.4.3-win-x64-setup.exe"));
  const same = selectReleaseUpdate(manifest, {
    channel: "release", platform: "win32", arch: "x64",
    local: { appVersion: "0.4.10" }, manifestUrl: MANIFEST_URL,
  });
  assert.equal(same.available, false);
  const olderLocal = selectReleaseUpdate(manifest, {
    channel: "release", platform: "win32", arch: "x64",
    local: {}, appVersionFallback: "0.4.10", manifestUrl: MANIFEST_URL,
  });
  assert.equal(olderLocal.available, false);
});

test("daily comparison uses builtAt converted to Asia/Shanghai, not the UTC date", () => {
  const manifest = parseReleaseManifest(manifestText({ dailyDate: "20261218" }));
  // Installed on the 16th at 17:53 UTC = the 17th in Shanghai; 20261218 is newer.
  const shanghaiDate = buildDateInShanghai("2026-12-16T17:53:00.901Z");
  assert.equal(shanghaiDate, "20261217");
  const update = selectReleaseUpdate(manifest, {
    channel: "daily", platform: "darwin", arch: "arm64",
    local: { builtAt: "2026-12-16T17:53:00.901Z", appVersion: "0.4.3" }, manifestUrl: MANIFEST_URL,
  });
  assert.equal(update.available, true);
  assert.equal(update.version, "20261218");
  assert.match(update.url, /\/daily\/20261217\/ScienceDiscovery-20261217-mac-arm64\.dmg$/);
  const sameDay = parseReleaseManifest(manifestText({ dailyDate: "20261217" }));
  assert.equal(selectReleaseUpdate(sameDay, {
    channel: "daily", platform: "darwin", arch: "arm64",
    local: { builtAt: "2026-12-16T17:53:00.901Z" }, manifestUrl: MANIFEST_URL,
  }).available, false);
  assert.equal(buildDateInShanghai("not-a-date"), null);
  assert.equal(normalizeBuildDate("20260230"), null);
  assert.equal(normalizeBuildDate("20261217"), "20261217");
});

test("platform mapping and missing packages are explicit", () => {
  assert.equal(platformKeyFor("win32", "x64"), "win-x64");
  assert.equal(platformKeyFor("darwin", "arm64"), "mac-arm64");
  assert.equal(platformKeyFor("linux", "x64"), "linux-x86_64");
  assert.equal(platformKeyFor("linux", "arm64"), "linux-aarch64");
  assert.equal(platformKeyFor("freebsd", "x64"), null);
  const manifest = parseReleaseManifest(manifestText());
  assert.throws(() => selectReleaseUpdate(manifest, {
    channel: "release", platform: "darwin", arch: "x64",
    local: { appVersion: "0.4.0" }, manifestUrl: MANIFEST_URL,
  }), (error: unknown) => (error as { code?: string }).code === UPDATE_ERROR_CODES.packageMissing);
  assert.throws(() => selectReleaseUpdate(manifest, {
    channel: "release", platform: "win32", arch: "x64",
    local: {}, manifestUrl: MANIFEST_URL,
  }), (error: unknown) => (error as { code?: string }).code === UPDATE_ERROR_CODES.localVersionUnknown);
});

test("channel parsing defaults to release and keeps aliases", () => {
  assert.equal(parseUpdateChannel("release"), "release");
  assert.equal(parseUpdateChannel("daily"), "daily");
  assert.equal(parseUpdateChannel("dev"), "daily");
  assert.equal(parseUpdateChannel("nonsense"), null);
  assert.equal(resolvePackageUrl(MANIFEST_URL, "release/0.4.3/a.exe"), MANIFEST_URL.replace(/release\.yaml$/, "release/0.4.3/a.exe"));
});
