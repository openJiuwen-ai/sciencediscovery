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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { afterEach, describe, test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { zstdCompressSync } from "node:zlib";

import { encodePayloadFooter } from "./payload-container.js";
import { readPayloadManifest } from "./payload-store.js";
import {
  DEFAULT_UPDATE_MANIFEST_URL,
  UPDATE_MANIFEST_URL_ENV,
  buildDateFromBuiltAt,
  compareBuildDates,
  compareSemver,
  downloadPackage,
  evaluateUpdate,
  fetchReleaseManifest,
  isValidBuildDate,
  localDailyBuildDate,
  localReleaseVersion,
  parseReleaseManifest,
  readUpdateChannel,
  replaceExecutable,
  resolveExecutablePath,
  resolveInstallTarget,
  resolvePackageUrl,
  resolveUpdateChannel,
  resolveUpdateManifestUrl,
  runUpdate,
  runUpdateCommand,
  sha256File,
  updateChannelFile,
  updatePlatformKey,
  writeUpdateChannel,
  type FetchLike,
  type UpdateJsonResult,
} from "./release-update.js";

const shaA = "a".repeat(64);

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((path) => rm(path, { force: true, recursive: true })));
});

async function tempRoot(prefix = "sd-update-"): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  temporaryRoots.push(root);
  return root;
}

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function releaseYaml(options: { version?: string; path?: string; sha?: string; dailyDate?: string } = {}): string {
  const version = options.version ?? "0.4.3";
  const packagePath = options.path ?? "packages/ScienceDiscovery-linux-x86_64";
  const sha = options.sha ?? shaA;
  const dailyDate = options.dailyDate ?? "20261217";
  return `schema_version: 1
updated_at: "2026-12-17T00:00:00Z"
default_channel: release

# Release channel
release:
  latest_version: "${version}"
  latest_package: "ScienceDiscovery-${version}-linux-x86_64"
  packages:
    linux-x86_64:
      file: "ScienceDiscovery-${version}-linux-x86_64"
      path: "${packagePath}"
      sha256: "${sha}"
    linux-aarch64:
      file: "ScienceDiscovery-${version}-linux-aarch64"
      path: "packages/ScienceDiscovery-arm64.bin"
      sha256: "${sha}"

daily:
  build_date: "${dailyDate}"
  latest_package: "ScienceDiscovery-${dailyDate}-linux-x86_64"
  packages:
    linux-x86_64:
      file: "ScienceDiscovery-${dailyDate}-linux-x86_64"
      path: "packages/ScienceDiscovery-daily.bin"
      sha256: "${sha}"
    linux-aarch64:
      file: "ScienceDiscovery-${dailyDate}-linux-aarch64"
      path: "packages/ScienceDiscovery-daily-arm64.bin"
      sha256: "${sha}"
`;
}

interface ServedFile {
  body: string | Buffer;
  status?: number;
}

async function serveFiles(files: Record<string, ServedFile>, run: (origin: string) => Promise<void>): Promise<void> {
  const server = createServer((request, response) => {
    const path = request.url?.split("?")[0] ?? "/";
    const file = files[path];
    if (!file) {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found");
      return;
    }
    response.writeHead(file.status ?? 200, { "content-type": "application/octet-stream" });
    response.end(file.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server has no TCP address");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("release manifest parsing", () => {
  test("parses channels, comments and quoted values into the manifest shape", () => {
    const manifest = parseReleaseManifest(releaseYaml(), "release.yaml");
    assert.equal(manifest.schema_version, 1);
    assert.equal(manifest.updated_at, "2026-12-17T00:00:00Z");
    assert.equal(manifest.default_channel, "release");
    assert.equal(manifest.release?.latest_version, "0.4.3");
    assert.equal(manifest.release?.latest_package, "ScienceDiscovery-0.4.3-linux-x86_64");
    assert.deepEqual(manifest.release?.packages["linux-x86_64"], {
      file: "ScienceDiscovery-0.4.3-linux-x86_64",
      path: "packages/ScienceDiscovery-linux-x86_64",
      sha256: shaA,
    });
    assert.equal(manifest.daily?.build_date, "20261217");
    assert.equal(manifest.daily?.packages["linux-aarch64"]?.file, "ScienceDiscovery-20261217-linux-aarch64");
  });

  test("resolves package paths relative to the manifest URL and refuses absolute URLs", () => {
    assert.equal(
      resolvePackageUrl("https://obs.example/release.yaml", "packages/ScienceDiscovery-linux-x86_64"),
      "https://obs.example/packages/ScienceDiscovery-linux-x86_64",
    );
    assert.equal(
      resolvePackageUrl("https://obs.example/releases/release.yaml", "0.4.3/file"),
      "https://obs.example/releases/0.4.3/file",
    );
    assert.equal(
      resolvePackageUrl("https://obs.example/release.yaml", "/rooted/file"),
      "https://obs.example/rooted/file",
    );
    assert.throws(
      () => resolvePackageUrl("https://obs.example/release.yaml", "https://evil.example/file"),
      /relative to the manifest URL/,
    );
    assert.throws(
      () => resolvePackageUrl("https://obs.example/release.yaml", "//evil.example/file"),
      /relative to the manifest URL/,
    );
  });

  test("rejects unsupported YAML syntax with a line number", () => {
    assert.throws(
      () => parseReleaseManifest(`schema_version: 1
release:
	latest_version: "0.4.3"
`, "bad.yaml"),
      /bad.yaml:3: tab characters are not supported/,
    );
    assert.throws(
      () => parseReleaseManifest(`schema_version: 1
release:
  packages:
    - linux-x86_64
`, "bad.yaml"),
      /bad.yaml:4: YAML sequences are not supported/,
    );
    assert.throws(
      () => parseReleaseManifest(`schema_version: 1
release:
  packages: [linux-x86_64]
`, "bad.yaml"),
      /bad.yaml:3: flow collections/,
    );
    assert.throws(
      () => parseReleaseManifest(`schema_version: 1
release:
  latest_version: "0.4.3
`, "bad.yaml"),
      /bad.yaml:3: unterminated double-quoted string/,
    );
    assert.throws(
      () => parseReleaseManifest(`schema_version: 1
release:
  latest_version: "0.4.3"
  latest_version: "0.4.4"
`, "bad.yaml"),
      /bad.yaml:4: duplicate key "latest_version"/,
    );
    assert.throws(
      () => parseReleaseManifest(`schema_version: 1
release:
  latest_version: "0.4.3"
   packages: {}
`, "bad.yaml"),
      /bad.yaml:4: unexpected indentation; expected 2 spaces/,
    );
    assert.throws(
      () => parseReleaseManifest(`---
schema_version: 1
`, "bad.yaml"),
      /bad.yaml:1: YAML document markers/,
    );
  });

  test("validates schema version, package fields and digest format", () => {
    assert.throws(
      () => parseReleaseManifest(releaseYaml().replace("schema_version: 1", "schema_version: 2"), "release.yaml"),
      /unsupported schema_version 2; this updater understands schema_version 1/,
    );
    assert.throws(
      () => parseReleaseManifest(releaseYaml().replace("schema_version: 1", ""), "release.yaml"),
      /schema_version is required/,
    );
    assert.throws(
      () => parseReleaseManifest("schema_version: 1", "release.yaml"),
      /contains neither a release nor a daily channel/,
    );
    assert.throws(
      () => parseReleaseManifest(releaseYaml().replace(shaA, "abc"), "release.yaml"),
      /packages.linux-x86_64.sha256 must be a 64-character hexadecimal SHA-256 digest/,
    );
    const withoutFile = `schema_version: 1
release:
  latest_version: "0.4.3"
  packages:
    linux-x86_64:
      path: "packages/x"
      sha256: "${shaA}"
`;
    assert.throws(
      () => parseReleaseManifest(withoutFile, "release.yaml"),
      /packages.linux-x86_64.file must be a non-empty string/,
    );
    const badDate = `schema_version: 1
daily:
  build_date: "20261340"
  packages:
    linux-x86_64:
      file: "x"
      path: "x"
      sha256: "${shaA}"
`;
    assert.throws(
      () => parseReleaseManifest(badDate, "release.yaml"),
      /daily.build_date must be a valid YYYYMMDD date/,
    );
  });
});

describe("update decisions", () => {
  test("compares numeric x.y.z versions rather than strings", () => {
    assert.equal(compareSemver("0.4.10", "0.4.9"), 1);
    assert.equal(compareSemver("0.4.3", "0.4.3"), 0);
    assert.equal(compareSemver("0.4.2", "0.4.3"), -1);
    assert.equal(compareSemver("1.0.0", "0.99.99"), 1);
    assert.throws(() => compareSemver("0.4", "0.4.3"), /Invalid version "0.4"/);
    assert.throws(() => compareSemver("v0.4.3", "0.4.3"), /Invalid version "v0.4.3"/);
  });

  test("maps host platforms and selects the matching package", () => {
    assert.equal(updatePlatformKey("linux", "x64"), "linux-x86_64");
    assert.equal(updatePlatformKey("linux", "arm64"), "linux-aarch64");
    assert.throws(() => updatePlatformKey("darwin", "arm64"), /only supported for the Linux single-file binary/);
    assert.throws(() => updatePlatformKey("linux", "riscv64"), /does not support architecture riscv64/);
    const manifest = parseReleaseManifest(releaseYaml(), "release.yaml");
    const decision = evaluateUpdate({
      manifest,
      channel: "release",
      local: { appVersion: "0.4.2" },
      platformKey: "linux-aarch64",
    });
    assert.equal(decision.status, "update-available");
    if (decision.status === "update-available") {
      assert.equal(decision.platformKey, "linux-aarch64");
      assert.equal(decision.package.file, "ScienceDiscovery-0.4.3-linux-aarch64");
    }
  });

  test("release channel compares appVersion, falls back to version, and reports unknown builds", () => {
    const manifest = parseReleaseManifest(releaseYaml(), "release.yaml");
    const available = evaluateUpdate({
      manifest,
      channel: "release",
      local: { appVersion: "0.4.2", version: "nightly-20261217-abc" },
      platformKey: "linux-x86_64",
    });
    assert.equal(available.status, "update-available");
    if (available.status === "update-available") {
      assert.equal(available.current, "0.4.2");
      assert.equal(available.target, "0.4.3");
      assert.equal(available.currentSource, "appVersion");
      assert.equal(available.package.file, "ScienceDiscovery-0.4.3-linux-x86_64");
    }

    const fallback = evaluateUpdate({
      manifest,
      channel: "release",
      local: { version: "0.4.2" },
      platformKey: "linux-x86_64",
    });
    assert.equal(fallback.status, "update-available");
    if (fallback.status === "update-available") assert.equal(fallback.currentSource, "version");

    const latest = evaluateUpdate({
      manifest,
      channel: "release",
      local: { appVersion: "0.4.3" },
      platformKey: "linux-x86_64",
    });
    assert.equal(latest.status, "up-to-date");
    if (latest.status === "up-to-date") {
      assert.equal(latest.current, "0.4.3");
      assert.equal(latest.target, "0.4.3");
    }

    const unknown = evaluateUpdate({
      manifest,
      channel: "release",
      local: { version: "nightly-20261217-abc" },
      platformKey: "linux-x86_64",
    });
    assert.equal(unknown.status, "local-unknown");
    if (unknown.status === "local-unknown") assert.match(unknown.message, /Cannot determine the local release version/);
  });

  test("release channel reports a missing architecture package", () => {
    const onlyArm = `schema_version: 1
release:
  latest_version: "0.4.3"
  packages:
    linux-aarch64:
      file: "ScienceDiscovery-0.4.3-linux-aarch64"
      path: "packages/arm64.bin"
      sha256: "${shaA}"
`;
    const manifest = parseReleaseManifest(onlyArm, "release.yaml");
    assert.throws(
      () => evaluateUpdate({
        manifest,
        channel: "release",
        local: { appVersion: "0.4.2" },
        platformKey: "linux-x86_64",
      }),
      /no package for linux-x86_64 \(available: linux-aarch64\)/,
    );
  });

  test("daily channel compares build dates and converts builtAt through Asia/Shanghai", () => {
    assert.equal(buildDateFromBuiltAt("2026-12-17T15:59:59Z"), "20261217");
    assert.equal(buildDateFromBuiltAt("2026-12-17T16:00:00Z"), "20261218");
    assert.equal(buildDateFromBuiltAt("2026-12-17T18:00:00+08:00"), "20261217");
    assert.equal(buildDateFromBuiltAt("not-a-date"), undefined);
    assert.equal(isValidBuildDate("20261217"), true);
    assert.equal(isValidBuildDate("20261340"), false);
    assert.equal(isValidBuildDate("2026121"), false);
    assert.equal(compareBuildDates("20261217", "20261216"), 1);
    assert.equal(compareBuildDates("20261217", "20261217"), 0);
    assert.equal(compareBuildDates("20261216", "20261217"), -1);
    assert.throws(() => compareBuildDates("20261340", "20261217"), /Invalid build date/);

    assert.deepEqual(
      localDailyBuildDate({ buildDate: "20261217", builtAt: "2026-12-16T00:00:00Z", version: "nightly-20261215-abc" }),
      { value: "20261217", source: "buildDate" },
    );
    assert.deepEqual(
      localDailyBuildDate({ builtAt: "2026-12-17T18:00:00Z", version: "nightly-20261215-abc" }),
      { value: "20261218", source: "builtAt" },
    );
    assert.deepEqual(
      localDailyBuildDate({ version: "nightly-20261216-abc" }),
      { value: "20261216", source: "version" },
    );
    assert.equal(localDailyBuildDate({ version: "0.4.3" }), undefined);
    assert.equal(localReleaseVersion({ appVersion: "0.4.3", version: "nightly-20261217-abc" })?.source, "appVersion");
    assert.equal(localReleaseVersion({ version: "nightly-20261217-abc" }), undefined);

    const manifest = parseReleaseManifest(releaseYaml({ dailyDate: "20261217" }), "release.yaml");
    const available = evaluateUpdate({
      manifest,
      channel: "daily",
      local: { buildDate: "20261216", appVersion: "0.4.3" },
      platformKey: "linux-x86_64",
    });
    assert.equal(available.status, "update-available");
    if (available.status === "update-available") {
      assert.equal(available.current, "20261216");
      assert.equal(available.target, "20261217");
      assert.equal(available.currentSource, "buildDate");
    }

    const current = evaluateUpdate({
      manifest,
      channel: "daily",
      local: { builtAt: "2026-12-17T18:00:00Z" },
      platformKey: "linux-x86_64",
    });
    assert.equal(current.status, "up-to-date");
    if (current.status === "up-to-date") {
      assert.equal(current.current, "20261218");
      assert.equal(current.currentSource, "builtAt");
    }

    const unknown = evaluateUpdate({
      manifest,
      channel: "daily",
      local: { appVersion: "0.4.3", version: "0.4.3" },
      platformKey: "linux-x86_64",
    });
    assert.equal(unknown.status, "local-unknown");
    if (unknown.status === "local-unknown") {
      assert.match(unknown.message, /Cannot determine the local daily build date/);
      assert.match(unknown.message, /No update was installed/);
    }
  });

  test("reports a manifest without the selected channel", () => {
    assert.throws(
      () => evaluateUpdate({ manifest: { schema_version: 1 }, channel: "release", local: { appVersion: "0.4.2" } }),
      /no release channel section/,
    );
    assert.throws(
      () => evaluateUpdate({ manifest: { schema_version: 1 }, channel: "daily", local: { buildDate: "20261216" } }),
      /no daily channel section/,
    );
  });
});

describe("channel persistence", () => {
  test("defaults to release without creating a channel file", async () => {
    const dataDir = join(await tempRoot(), "data");
    const resolved = await resolveUpdateChannel({ dataDir });
    assert.equal(resolved.channel, "release");
    assert.equal(resolved.source, "default");
    assert.equal(await readUpdateChannel(dataDir), undefined);
    await assert.rejects(stat(updateChannelFile(dataDir)), { code: "ENOENT" });
  });

  test("persists an explicit channel and reuses it when the flag is omitted", async () => {
    const dataDir = join(await tempRoot(), "data");
    const saved = await resolveUpdateChannel({ dataDir, requested: "daily" });
    assert.equal(saved.channel, "daily");
    assert.equal(saved.source, "argument");
    assert.equal(await readFile(updateChannelFile(dataDir), "utf8"), "daily\n");

    const reused = await resolveUpdateChannel({ dataDir });
    assert.equal(reused.channel, "daily");
    assert.equal(reused.source, "file");

    const override = await resolveUpdateChannel({ dataDir, requested: "release" });
    assert.equal(override.channel, "release");
    assert.equal(await readFile(updateChannelFile(dataDir), "utf8"), "release\n");
    assert.equal((await resolveUpdateChannel({ dataDir })).channel, "release");
  });

  test("rejects a corrupt saved channel with its file path", async () => {
    const dataDir = join(await tempRoot(), "data");
    await mkdir(dataDir, { recursive: true });
    await writeUpdateChannel(dataDir, "release");
    await writeFile(updateChannelFile(dataDir), "beta\n");
    await assert.rejects(
      resolveUpdateChannel({ dataDir }),
      /update-channel contains "beta"; expected release or daily/,
    );
    await writeFile(updateChannelFile(dataDir), "");
    await assert.rejects(resolveUpdateChannel({ dataDir }), /contains an empty value/);
  });
});

describe("manifest URL, fetch and download", () => {
  test("defaults to the fixed OBS URL and allows an explicit override", () => {
    assert.equal(resolveUpdateManifestUrl({}), DEFAULT_UPDATE_MANIFEST_URL);
    assert.equal(
      DEFAULT_UPDATE_MANIFEST_URL,
      "https://sciencediscovery-releases.obs.cn-southwest-2.myhuaweicloud.com/release.yaml",
    );
    assert.equal(
      resolveUpdateManifestUrl({ [UPDATE_MANIFEST_URL_ENV]: "https://mirror.example/release.yaml" }),
      "https://mirror.example/release.yaml",
    );
    assert.equal(
      resolveUpdateManifestUrl({ [UPDATE_MANIFEST_URL_ENV]: "https://mirror.example/release.yaml" }, "https://override.example/release.yaml"),
      "https://override.example/release.yaml",
    );
    assert.throws(
      () => resolveUpdateManifestUrl({ [UPDATE_MANIFEST_URL_ENV]: "file:///tmp/release.yaml" }),
      /must use http or https/,
    );
    assert.throws(
      () => resolveUpdateManifestUrl({ [UPDATE_MANIFEST_URL_ENV]: "not a url" }),
      /not a valid URL/,
    );
  });

  test("fetches and parses the manifest, with clear HTTP and network errors", async () => {
    const manifest = await fetchReleaseManifest(
      "https://obs.example/release.yaml",
      async () => new Response(releaseYaml(), { status: 200 }),
    );
    assert.equal(manifest.release?.latest_version, "0.4.3");

    await assert.rejects(
      fetchReleaseManifest(
        "https://obs.example/release.yaml",
        async () => new Response("missing", { status: 404, statusText: "Not Found" }),
      ),
      /Could not fetch the update manifest from https:\/\/obs\.example\/release\.yaml: HTTP 404 Not Found/,
    );

    const offline: FetchLike = async () => {
      throw new TypeError("fetch failed");
    };
    await assert.rejects(
      fetchReleaseManifest("https://obs.example/release.yaml", offline),
      /Could not fetch the update manifest from https:\/\/obs\.example\/release\.yaml: fetch failed/,
    );
  });

  test("downloads with progress, verifies SHA-256 and leaves the verified file", async () => {
    const root = await tempRoot();
    const bytes = Buffer.from("new binary payload\n");
    const expected = sha256(bytes);
    const destination = join(root, "staged.bin");
    const progress: string[] = [];
    await serveFiles({ "/pkg.bin": { body: bytes } }, async (origin) => {
      const result = await downloadPackage({
        url: `${origin}/pkg.bin`,
        destination,
        expectedSha256: expected,
        label: "ScienceDiscovery-test-linux-x86_64",
        onProgress: (message) => progress.push(message),
      });
      assert.equal(result.bytes, bytes.length);
      assert.equal(result.sha256, expected);
    });
    assert.deepEqual(await readFile(destination), bytes);
    assert.equal(await sha256File(destination), expected);
    assert.ok(progress.some((line) => line.startsWith("Downloading ScienceDiscovery-test-linux-x86_64")));
    assert.ok(progress.some((line) => line.startsWith("Verified SHA-256 for ScienceDiscovery-test-linux-x86_64")));
  });

  test("deletes the download and reports a SHA-256 mismatch", async () => {
    const root = await tempRoot();
    const destination = join(root, "staged.bin");
    const bytes = Buffer.from("tampered bytes");
    await serveFiles({ "/pkg.bin": { body: bytes } }, async (origin) => {
      await assert.rejects(
        downloadPackage({
          url: `${origin}/pkg.bin`,
          destination,
          expectedSha256: shaA,
          label: "ScienceDiscovery-test-linux-x86_64",
        }),
        /SHA-256 mismatch for ScienceDiscovery-test-linux-x86_64: expected/,
      );
    });
    await assert.rejects(stat(destination), { code: "ENOENT" });
  });

  test("fails cleanly on an HTTP error and on a network error", async () => {
    const root = await tempRoot();
    const bytes = Buffer.from("payload");
    const destination = join(root, "staged.bin");
    await serveFiles({ "/release.yaml": { body: releaseYaml() } }, async (origin) => {
      await assert.rejects(
        downloadPackage({
          url: `${origin}/missing.bin`,
          destination,
          expectedSha256: sha256(bytes),
          label: "ScienceDiscovery-test-linux-x86_64",
        }),
        /HTTP 404/,
      );
    });
    await assert.rejects(stat(destination), { code: "ENOENT" });

    const offline: FetchLike = async () => {
      throw new TypeError("socket hang up");
    };
    await assert.rejects(
      downloadPackage({
        url: "https://obs.example/pkg.bin",
        destination,
        expectedSha256: sha256(bytes),
        label: "ScienceDiscovery-test-linux-x86_64",
        fetchImpl: offline,
      }),
      /Could not download ScienceDiscovery-test-linux-x86_64 from https:\/\/obs\.example\/pkg\.bin: socket hang up/,
    );
    await assert.rejects(stat(destination), { code: "ENOENT" });
  });
});

describe("atomic replacement", () => {
  test("replaces the executable atomically, backs up the old bytes and removes the backup", async () => {
    const root = await tempRoot();
    const executable = join(root, "ScienceDiscovery");
    const staged = join(root, "ScienceDiscovery.update");
    await writeFile(executable, "old binary\n", { mode: 0o755 });
    await writeFile(staged, "new binary\n", { mode: 0o600 });

    let seenBackup: string | undefined;
    let backupContent: string | undefined;
    const progress: string[] = [];
    const result = await replaceExecutable({
      executablePath: executable,
      stagedPath: staged,
      onProgress: (message) => progress.push(message),
      beforeRename: async ({ backupPath }) => {
        seenBackup = backupPath;
        backupContent = await readFile(backupPath, "utf8");
      },
    });

    assert.equal(await readFile(executable, "utf8"), "new binary\n");
    assert.equal(backupContent, "old binary\n");
    assert.equal((await stat(executable)).mode & 0o777, 0o755);
    assert.equal(result.executablePath, await realpath(executable));
    assert.equal(result.backupRemoved, true);
    assert.ok(seenBackup);
    if (seenBackup) await assert.rejects(stat(seenBackup), { code: "ENOENT" });
    assert.deepEqual(await readdir(root), ["ScienceDiscovery"]);
    assert.ok(progress.some((line) => line.startsWith("Backed up the current binary")));
  });

  test("rolls back by keeping the old binary when the final rename fails", async () => {
    const root = await tempRoot();
    const executable = join(root, "ScienceDiscovery");
    const staged = join(root, "ScienceDiscovery.update");
    await writeFile(executable, "old binary\n", { mode: 0o755 });
    await writeFile(staged, "new binary\n", { mode: 0o755 });

    try {
      await replaceExecutable({
        executablePath: executable,
        stagedPath: staged,
        beforeRename: () => {
          throw new Error("simulated rename failure");
        },
      });
      assert.fail("expected replaceExecutable to fail");
    } catch (error) {
      assert.match(String(error), /simulated rename failure/);
      assert.match(String(error), /previous binary is unchanged/);
    }
    assert.equal(await readFile(executable, "utf8"), "old binary\n");
    assert.equal((await stat(executable)).mode & 0o777, 0o755);
    assert.deepEqual(await readdir(root), ["ScienceDiscovery"]);
  });

  test("restores the backup when the executable path disappears before the rename", async () => {
    const root = await tempRoot();
    const executable = join(root, "ScienceDiscovery");
    const staged = join(root, "ScienceDiscovery.update");
    await writeFile(executable, "old binary\n", { mode: 0o755 });
    await writeFile(staged, "new binary\n", { mode: 0o755 });

    await assert.rejects(
      replaceExecutable({
        executablePath: executable,
        stagedPath: staged,
        beforeRename: async () => {
          await rm(executable);
          throw new Error("target vanished");
        },
      }),
      /Restored the previous binary from/,
    );
    assert.equal(await readFile(executable, "utf8"), "old binary\n");
    assert.deepEqual(await readdir(root), ["ScienceDiscovery"]);
  });

  test("resolves /proc/self/exe, the deleted case and the process.execPath fallback", async () => {
    const root = await tempRoot();
    const original = join(root, "original-bin");
    await writeFile(original, "binary", { mode: 0o755 });
    const canonical = await realpath(original);

    const link = join(root, "link-bin");
    await symlink(original, link);
    assert.equal(await resolveExecutablePath({ executablePath: link }), canonical);

    const proc = join(root, "proc-exe");
    await symlink(`${original} (deleted)`, proc);
    assert.equal(await resolveExecutablePath({ procSelfExe: proc }), canonical);

    const procMissing = join(root, "proc-missing");
    await symlink(`${join(root, "gone")} (deleted)`, procMissing);
    await assert.rejects(
      resolveExecutablePath({ procSelfExe: procMissing }),
      /deleted or replaced/,
    );

    const procAbsent = join(root, "no-proc");
    assert.equal(
      await resolveExecutablePath({ procSelfExe: procAbsent, fallbackPath: original }),
      canonical,
    );
  });

  test("reports missing targets and read-only install directories clearly", async () => {
    const root = await tempRoot();
    await assert.rejects(
      resolveInstallTarget({ executablePath: join(root, "missing") }),
      /no longer exists/,
    );

    const locked = join(root, "locked");
    await mkdir(locked);
    const target = join(locked, "ScienceDiscovery");
    await writeFile(target, "old", { mode: 0o755 });
    await chmod(locked, 0o555);
    try {
      if (process.getuid?.() !== 0) {
        await assert.rejects(
          resolveInstallTarget({ executablePath: target }),
          /not writable/,
        );
      }
    } finally {
      await chmod(locked, 0o755);
    }
  });
});

describe("Linux upgrade permission and disk faults", () => {
  test("reports a read-only Linux staging directory and leaves no partial file", async () => {
    const destination = join("/sys", `science-discovery-update-${process.pid}-${Date.now()}`);
    const bytes = Buffer.from("new Linux binary\n");
    await assert.rejects(
      downloadPackage({
        url: "https://obs.example/pkg.bin",
        destination,
        expectedSha256: sha256(bytes),
        label: "ScienceDiscovery-linux-x86_64",
        fetchImpl: async () => new Response(bytes, { status: 200 }),
      }),
      /Could not create the update staging file.*(?:read-only file system|permission denied).*Check that .* is writable/is,
    );
    await assert.rejects(stat(destination), { code: "ENOENT" });
  });

  test("cleans up the staged file when a Linux download hits ENOSPC", async () => {
    const root = await tempRoot();
    const destination = join(root, "staged.bin");
    const bytes = Buffer.from("new Linux binary\n");
    const enospc = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    await assert.rejects(
      downloadPackage({
        url: "https://obs.example/pkg.bin",
        destination,
        expectedSha256: sha256(bytes),
        label: "ScienceDiscovery-linux-x86_64",
        fetchImpl: async () => new Response(bytes, { status: 200 }),
        writeChunk: async () => {
          throw enospc;
        },
      }),
      /Download of ScienceDiscovery-linux-x86_64 from https:\/\/obs\.example\/pkg\.bin failed: ENOSPC: no space left on device/,
    );
    await assert.rejects(stat(destination), { code: "ENOENT" });
    assert.deepEqual(await readdir(root), []);
  });

  test("refuses a read-only Linux install directory and keeps the old executable", async (t) => {
    const root = await tempRoot();
    const locked = join(root, "locked");
    await mkdir(locked);
    const executable = join(locked, "ScienceDiscovery");
    const staged = join(locked, "ScienceDiscovery.update");
    await writeFile(executable, "old binary\n", { mode: 0o755 });
    await writeFile(staged, "new binary\n", { mode: 0o755 });
    await chmod(locked, 0o555);
    try {
      if (process.getuid?.() === 0) return t.skip("root bypasses directory mode bits");
      await assert.rejects(
        replaceExecutable({ executablePath: executable, stagedPath: staged }),
        /not writable|permission denied/,
      );
      assert.equal(await readFile(executable, "utf8"), "old binary\n");
    } finally {
      await chmod(locked, 0o755);
    }
  });
});

function payloadManifest(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    formatVersion: 1,
    product: "sciencediscovery",
    version: "0.4.2",
    appVersion: "0.4.2",
    builtAt: "2026-12-16T12:00:00Z",
    buildDate: "20261216",
    architecture: "x86_64",
    runtimeArchitecture: "x64",
    node: { version: "v22.19.0", path: "node/bin/node" },
    python: { version: "3.12.13", path: "python/bin/python3", sitePackages: "python/lib/python3.12/site-packages" },
    app: {
      root: "app",
      apiEntry: "app/services/api/dist/server.js",
      runnerEntry: "app/services/runner/dist/server.js",
      webDir: "app/apps/desktop/dist",
    },
    ...overrides,
  });
}

describe("runUpdate and the update command", () => {
  test("--check prints the available update without downloading or replacing", async () => {
    const root = await tempRoot();
    const executable = join(root, "ScienceDiscovery");
    await writeFile(executable, "old binary\n", { mode: 0o755 });
    const progress: string[] = [];
    const output: string[] = [];
    await serveFiles({ "/release.yaml": { body: releaseYaml({ path: "packages/new.bin" }) } }, async (origin) => {
      const result = await runUpdate({
        channel: "release",
        check: true,
        localManifest: { appVersion: "0.4.2" },
        manifestUrl: `${origin}/release.yaml`,
        executablePath: executable,
        platformKey: "linux-x86_64",
        onProgress: (message) => progress.push(message),
        onOutput: (message) => output.push(message),
      });
      assert.equal(result.exitCode, 0);
      assert.equal(result.outcome, "update-available");
    });
    assert.ok(progress.some((line) => line.includes("Checking for updates on the release channel")));
    assert.ok(output.some((line) => line.includes("Update available on the release channel: 0.4.2 -> 0.4.3.")));
    assert.ok(output.some((line) => line.startsWith("Package: ScienceDiscovery-0.4.3-linux-x86_64")));
    assert.ok(output.some((line) => line.includes("ScienceDiscovery update --channel release")));
    assert.ok(!output.some((line) => line.includes("Updated ScienceDiscovery")));
    assert.equal(await readFile(executable, "utf8"), "old binary\n");
    assert.deepEqual(await readdir(root), ["ScienceDiscovery"]);
  });

  test("reports up to date for both channels", async () => {
    const output: string[] = [];
    await serveFiles({ "/release.yaml": { body: releaseYaml() } }, async (origin) => {
      const release = await runUpdate({
        channel: "release",
        check: true,
        localManifest: { appVersion: "0.4.3" },
        manifestUrl: `${origin}/release.yaml`,
        platformKey: "linux-x86_64",
        onProgress: () => undefined,
        onOutput: (message) => output.push(message),
      });
      assert.equal(release.exitCode, 0);
      assert.equal(release.outcome, "up-to-date");

      const daily = await runUpdate({
        channel: "daily",
        check: true,
        localManifest: { buildDate: "20261217" },
        manifestUrl: `${origin}/release.yaml`,
        platformKey: "linux-x86_64",
        onProgress: () => undefined,
        onOutput: (message) => output.push(message),
      });
      assert.equal(daily.exitCode, 0);
      assert.equal(daily.outcome, "up-to-date");
    });
    assert.ok(output.some((line) => line.includes("0.4.3 is up to date on the release channel")));
    assert.ok(output.some((line) => line.includes("Daily build 20261217 is up to date on the daily channel")));
  });

  test("downloads, verifies and replaces the executable", async () => {
    const root = await tempRoot();
    const executable = join(root, "ScienceDiscovery");
    await writeFile(executable, "old binary\n", { mode: 0o755 });
    const newBytes = Buffer.from("new binary payload\n");
    const manifest = releaseYaml({ path: "packages/new.bin", sha: sha256(newBytes) });
    const progress: string[] = [];
    const output: string[] = [];
    await serveFiles(
      { "/release.yaml": { body: manifest }, "/packages/new.bin": { body: newBytes } },
      async (origin) => {
        const result = await runUpdate({
          channel: "release",
          check: false,
          localManifest: { appVersion: "0.4.2" },
          manifestUrl: `${origin}/release.yaml`,
          executablePath: executable,
          platformKey: "linux-x86_64",
          onProgress: (message) => progress.push(message),
          onOutput: (message) => output.push(message),
        });
        assert.equal(result.exitCode, 0);
        assert.equal(result.outcome, "updated");
      },
    );
    assert.equal(await readFile(executable, "utf8"), "new binary payload\n");
    assert.equal((await stat(executable)).mode & 0o777, 0o755);
    assert.deepEqual(await readdir(root), ["ScienceDiscovery"]);
    assert.ok(progress.some((line) => line.includes("Verified SHA-256 for ScienceDiscovery-0.4.3-linux-x86_64")));
    assert.ok(output.some((line) => line.includes("Updated ScienceDiscovery 0.4.2 -> 0.4.3.")));
    assert.ok(output.some((line) => line.includes("Restart ScienceDiscovery")));
  });

  test("a checksum mismatch leaves the executable and directory untouched", async () => {
    const root = await tempRoot();
    const executable = join(root, "ScienceDiscovery");
    await writeFile(executable, "old binary\n", { mode: 0o755 });
    const manifest = releaseYaml({ path: "packages/new.bin", sha: shaA });
    await serveFiles(
      { "/release.yaml": { body: manifest }, "/packages/new.bin": { body: Buffer.from("wrong bytes") } },
      async (origin) => {
        await assert.rejects(
          runUpdate({
            channel: "release",
            check: false,
            localManifest: { appVersion: "0.4.2" },
            manifestUrl: `${origin}/release.yaml`,
            executablePath: executable,
            platformKey: "linux-x86_64",
            onProgress: () => undefined,
            onOutput: () => undefined,
          }),
          /SHA-256 mismatch for ScienceDiscovery-0.4.3-linux-x86_64/,
        );
      },
    );
    assert.equal(await readFile(executable, "utf8"), "old binary\n");
    assert.deepEqual(await readdir(root), ["ScienceDiscovery"]);
  });

  test("daily unknown local date exits 0 with a hint; release unknown exits 1", async () => {
    const fetchImpl: FetchLike = async () => new Response(releaseYaml(), { status: 200 });
    const dailyOutput: string[] = [];
    const daily = await runUpdate({
      channel: "daily",
      check: true,
      localManifest: { appVersion: "0.4.3", version: "0.4.3" },
      manifestUrl: "https://obs.example/release.yaml",
      fetchImpl,
      platformKey: "linux-x86_64",
      onProgress: () => undefined,
      onOutput: (message) => dailyOutput.push(message),
    });
    assert.equal(daily.exitCode, 0);
    assert.equal(daily.outcome, "local-unknown");
    assert.ok(dailyOutput.some((line) => line.includes("Cannot determine the local daily build date")));
    assert.ok(dailyOutput.some((line) => line.includes("No update was installed")));

    const releaseOutput: string[] = [];
    const release = await runUpdate({
      channel: "release",
      check: true,
      localManifest: { version: "nightly-20261217-abc" },
      manifestUrl: "https://obs.example/release.yaml",
      fetchImpl,
      platformKey: "linux-x86_64",
      onProgress: () => undefined,
      onOutput: (message) => releaseOutput.push(message),
    });
    assert.equal(release.exitCode, 1);
    assert.equal(release.outcome, "local-unknown");
    assert.ok(releaseOutput.some((line) => line.includes("Cannot determine the local release version")));
  });

  test("runUpdateCommand persists the channel and reads the payload manifest from SCIENCE_DISCOVERY_PAYLOAD_DIR", async () => {
    const root = await tempRoot();
    const dataDir = join(root, "data");
    const payloadDir = join(root, "payload");
    await mkdir(payloadDir, { recursive: true });
    await writeFile(join(payloadDir, "manifest.json"), payloadManifest());

    const dailyBytes = Buffer.from("daily binary");
    const manifest = releaseYaml({ dailyDate: "20261217", path: "packages/daily.bin", sha: sha256(dailyBytes) });
    const progress: string[] = [];
    const output: string[] = [];
    await serveFiles({ "/release.yaml": { body: manifest } }, async (origin) => {
      const saved = await runUpdateCommand({
        channel: "daily",
        check: true,
        dataDir,
        env: { SCIENCE_DISCOVERY_PAYLOAD_DIR: payloadDir },
        manifestUrl: `${origin}/release.yaml`,
        platformKey: "linux-x86_64",
        onProgress: (message) => progress.push(message),
        onOutput: (message) => output.push(message),
      });
      assert.equal(saved.exitCode, 0);
      assert.equal(saved.outcome, "update-available");
      assert.equal(saved.channel, "daily");
      assert.equal(saved.channelSource, "argument");
      assert.ok(progress.some((line) => line.includes("Update channel set to daily")));
      assert.ok(output.some((line) => line.includes("Update available on the daily channel: build 20261216 -> 20261217.")));
      assert.equal(await readFile(updateChannelFile(dataDir), "utf8"), "daily\n");

      const reused = await runUpdateCommand({
        check: true,
        dataDir,
        env: { SCIENCE_DISCOVERY_PAYLOAD_DIR: payloadDir },
        manifestUrl: `${origin}/release.yaml`,
        platformKey: "linux-x86_64",
        onProgress: () => undefined,
        onOutput: () => undefined,
      });
      assert.equal(reused.channel, "daily");
      assert.equal(reused.channelSource, "file");
      assert.equal(reused.outcome, "update-available");
    });
  });

  test("reads the current manifest from an embedded payload without extracting the rest", async () => {
    const root = await tempRoot();
    const payloadDir = join(root, "embedded-payload");
    await mkdir(payloadDir, { recursive: true });
    await writeFile(join(payloadDir, "manifest.json"), payloadManifest({ appVersion: "0.4.3", buildDate: "20261217" }));
    await writeFile(join(payloadDir, "aaa-before.txt"), "must be skipped\n");
    await writeFile(join(payloadDir, "zzz-after.txt"), "must be skipped\n");
    const tarPath = join(root, "payload.tar");
    execFileSync("tar", ["--format=gnu", "--create", "--file", tarPath, "--directory", payloadDir, "."]);
    const compressed = zstdCompressSync(await readFile(tarPath));
    const container = join(root, "ScienceDiscovery");
    const prefix = Buffer.from("fake-elf-prefix\n");
    await writeFile(container, prefix);
    await appendFile(container, compressed);
    await appendFile(container, encodePayloadFooter({
      offset: prefix.length,
      size: compressed.length,
      id: sha256(compressed).slice(0, 32),
    }));

    const manifest = await readPayloadManifest({ containerPath: container, env: {} });
    assert.equal(manifest.appVersion, "0.4.3");
    assert.equal(manifest.buildDate, "20261217");
    assert.equal(manifest.version, "0.4.2");
  });

  test("the CLI dispatches update --check, persists --channel and prints to stdout", async () => {
    const root = await tempRoot();
    const dataDir = join(root, "data");
    const payloadDir = join(root, "payload");
    await mkdir(payloadDir, { recursive: true });
    await writeFile(join(payloadDir, "manifest.json"), payloadManifest());
    const mainPath = fileURLToPath(new URL("./main.ts", import.meta.url));
    const execFileAsync = promisify(execFile);
    await serveFiles({ "/release.yaml": { body: releaseYaml({ dailyDate: "20261217" }) } }, async (origin) => {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        ["--import", import.meta.resolve("tsx"), mainPath, "update", "--check", "--channel", "daily", "--data-dir", dataDir],
        {
          cwd: root,
          env: {
            ...process.env,
            SCIENCE_DISCOVERY_PAYLOAD_DIR: payloadDir,
            SCIENCE_DISCOVERY_UPDATE_MANIFEST_URL: `${origin}/release.yaml`,
          },
          timeout: 30_000,
        },
      );
      assert.match(stdout, /Update available on the daily channel: build 20261216 -> 20261217\./);
      assert.match(stdout, /Package: ScienceDiscovery-20261217-linux-(x86_64|aarch64)/);
      assert.match(stderr, /Checking for updates on the daily channel/);
      assert.match(stderr, /Update channel set to daily/);
    });
    assert.equal(await readFile(updateChannelFile(dataDir), "utf8"), "daily\n");
  });

  test("--json check emits one stable JSON object and no human stdout, keeping progress separate", async () => {
    const progress: string[] = [];
    const output: string[] = [];
    const json: UpdateJsonResult[] = [];
    await serveFiles({ "/release.yaml": { body: releaseYaml() } }, async (origin) => {
      const result = await runUpdate({
        channel: "release",
        check: true,
        json: true,
        localManifest: { appVersion: "0.4.2" },
        manifestUrl: `${origin}/release.yaml`,
        platformKey: "linux-x86_64",
        onProgress: (message) => progress.push(message),
        onOutput: (message) => output.push(message),
        onJson: (payload) => json.push(payload),
      });
      assert.equal(result.exitCode, 0);
      assert.equal(result.outcome, "update-available");
      assert.equal(result.json?.outcome, "update-available");
    });
    assert.deepEqual(output, []);
    assert.equal(json.length, 1);
    assert.deepEqual(json[0], {
      schemaVersion: 1,
      outcome: "update-available",
      channel: "release",
      current: "0.4.2",
      currentSource: "appVersion",
      target: "0.4.3",
      version: "0.4.3",
      exitCode: 0,
      updateAvailable: true,
      checkOnly: true,
      updated: false,
      restartRequired: false,
      platform: "linux-x86_64",
      package: {
        file: "ScienceDiscovery-0.4.3-linux-x86_64",
        path: "packages/ScienceDiscovery-linux-x86_64",
        sha256: shaA,
      },
      message: "Update available on the release channel: 0.4.2 -> 0.4.3.",
    });
    assert.ok(progress.some((line) => line.includes("Checking for updates on the release channel")));
  });

  test("--json reports up-to-date and local-unknown outcomes with null local fields", async () => {
    const fetchImpl: FetchLike = async () => new Response(releaseYaml(), { status: 200 });
    const upJson: UpdateJsonResult[] = [];
    const upOutput: string[] = [];
    const up = await runUpdate({
      channel: "release",
      check: true,
      json: true,
      localManifest: { appVersion: "0.4.3" },
      manifestUrl: "https://obs.example/release.yaml",
      fetchImpl,
      platformKey: "linux-x86_64",
      onProgress: () => undefined,
      onOutput: (message) => upOutput.push(message),
      onJson: (payload) => upJson.push(payload),
    });
    assert.equal(up.exitCode, 0);
    assert.equal(up.outcome, "up-to-date");
    assert.deepEqual(upOutput, []);
    assert.deepEqual(upJson[0], {
      schemaVersion: 1,
      outcome: "up-to-date",
      channel: "release",
      current: "0.4.3",
      currentSource: "appVersion",
      target: "0.4.3",
      version: "0.4.3",
      exitCode: 0,
      updateAvailable: false,
      checkOnly: true,
      updated: false,
      restartRequired: false,
      platform: null,
      package: null,
      message: "ScienceDiscovery 0.4.3 is up to date on the release channel (latest 0.4.3).",
    });

    const dailyJson: UpdateJsonResult[] = [];
    const daily = await runUpdate({
      channel: "daily",
      check: true,
      json: true,
      localManifest: { appVersion: "0.4.3", version: "0.4.3" },
      manifestUrl: "https://obs.example/release.yaml",
      fetchImpl,
      platformKey: "linux-x86_64",
      onProgress: () => undefined,
      onJson: (payload) => dailyJson.push(payload),
    });
    assert.equal(daily.exitCode, 0);
    assert.equal(daily.outcome, "local-unknown");
    assert.deepEqual(dailyJson[0], {
      schemaVersion: 1,
      outcome: "local-unknown",
      channel: "daily",
      current: null,
      currentSource: null,
      target: "20261217",
      version: "20261217",
      exitCode: 0,
      updateAvailable: false,
      checkOnly: true,
      updated: false,
      restartRequired: false,
      platform: null,
      package: null,
      message: "Cannot determine the local daily build date: the payload manifest has no usable buildDate, builtAt, or nightly-YYYYMMDD version. No update was installed.",
    });

    const releaseJson: UpdateJsonResult[] = [];
    const release = await runUpdate({
      channel: "release",
      check: true,
      json: true,
      localManifest: { version: "nightly-20261217-abc" },
      manifestUrl: "https://obs.example/release.yaml",
      fetchImpl,
      platformKey: "linux-x86_64",
      onProgress: () => undefined,
      onJson: (payload) => releaseJson.push(payload),
    });
    assert.equal(release.exitCode, 1);
    assert.equal(release.outcome, "local-unknown");
    assert.equal(releaseJson[0]?.exitCode, 1);
    assert.equal(releaseJson[0]?.current, null);
    assert.equal(releaseJson[0]?.target, "0.4.3");
    assert.equal(releaseJson[0]?.version, "0.4.3");
    assert.match(releaseJson[0]?.message ?? "", /Cannot determine the local release version/);
  });

  test("--json install reports updated/restartRequired after replacing the executable", async () => {
    const root = await tempRoot();
    const executable = join(root, "ScienceDiscovery");
    await writeFile(executable, "old binary\n", { mode: 0o755 });
    const newBytes = Buffer.from("new binary payload\n");
    const manifest = releaseYaml({ path: "packages/new.bin", sha: sha256(newBytes) });
    const progress: string[] = [];
    const output: string[] = [];
    const json: UpdateJsonResult[] = [];
    await serveFiles(
      { "/release.yaml": { body: manifest }, "/packages/new.bin": { body: newBytes } },
      async (origin) => {
        const result = await runUpdate({
          channel: "release",
          check: false,
          json: true,
          localManifest: { appVersion: "0.4.2" },
          manifestUrl: `${origin}/release.yaml`,
          executablePath: executable,
          platformKey: "linux-x86_64",
          onProgress: (message) => progress.push(message),
          onOutput: (message) => output.push(message),
          onJson: (payload) => json.push(payload),
        });
        assert.equal(result.exitCode, 0);
        assert.equal(result.outcome, "updated");
        assert.equal(result.json?.updated, true);
      },
    );
    assert.deepEqual(output, []);
    assert.equal(json.length, 1);
    assert.deepEqual(json[0], {
      schemaVersion: 1,
      outcome: "updated",
      channel: "release",
      current: "0.4.2",
      currentSource: "appVersion",
      target: "0.4.3",
      version: "0.4.3",
      exitCode: 0,
      updateAvailable: true,
      checkOnly: false,
      updated: true,
      restartRequired: true,
      platform: "linux-x86_64",
      package: {
        file: "ScienceDiscovery-0.4.3-linux-x86_64",
        path: "packages/new.bin",
        sha256: sha256(newBytes),
      },
      message: "Updated ScienceDiscovery 0.4.2 -> 0.4.3. Restart ScienceDiscovery to use the new version.",
    });
    assert.equal(await readFile(executable, "utf8"), "new binary payload\n");
    assert.deepEqual(await readdir(root), ["ScienceDiscovery"]);
    assert.ok(progress.some((line) => line.includes("Downloading ScienceDiscovery-0.4.3-linux-x86_64")));
    assert.ok(progress.some((line) => line.includes("Verified SHA-256")));
  });

  test("--json install failure emits no JSON and leaves stdout empty", async () => {
    const root = await tempRoot();
    const executable = join(root, "ScienceDiscovery");
    await writeFile(executable, "old binary\n", { mode: 0o755 });
    const manifest = releaseYaml({ path: "packages/new.bin", sha: shaA });
    const output: string[] = [];
    const json: UpdateJsonResult[] = [];
    await serveFiles(
      { "/release.yaml": { body: manifest }, "/packages/new.bin": { body: Buffer.from("wrong bytes") } },
      async (origin) => {
        await assert.rejects(
          runUpdate({
            channel: "release",
            check: false,
            json: true,
            localManifest: { appVersion: "0.4.2" },
            manifestUrl: `${origin}/release.yaml`,
            executablePath: executable,
            platformKey: "linux-x86_64",
            onProgress: () => undefined,
            onOutput: (message) => output.push(message),
            onJson: (payload) => json.push(payload),
          }),
          /SHA-256 mismatch/,
        );
      },
    );
    assert.deepEqual(output, []);
    assert.deepEqual(json, []);
    assert.equal(await readFile(executable, "utf8"), "old binary\n");
    assert.deepEqual(await readdir(root), ["ScienceDiscovery"]);
  });

  test("runUpdateCommand --json install returns the same stable JSON and persists the channel", async () => {
    const root = await tempRoot();
    const dataDir = join(root, "data");
    const executable = join(root, "ScienceDiscovery");
    await writeFile(executable, "old binary\n", { mode: 0o755 });
    const newBytes = Buffer.from("command json binary\n");
    const manifest = releaseYaml({ path: "packages/new.bin", sha: sha256(newBytes) });
    const output: string[] = [];
    const json: UpdateJsonResult[] = [];
    await serveFiles(
      { "/release.yaml": { body: manifest }, "/packages/new.bin": { body: newBytes } },
      async (origin) => {
        const result = await runUpdateCommand({
          channel: "release",
          check: false,
          json: true,
          dataDir,
          localManifest: { appVersion: "0.4.2" },
          manifestUrl: `${origin}/release.yaml`,
          executablePath: executable,
          platformKey: "linux-x86_64",
          onProgress: () => undefined,
          onOutput: (message) => output.push(message),
          onJson: (payload) => json.push(payload),
        });
        assert.equal(result.exitCode, 0);
        assert.equal(result.outcome, "updated");
        assert.equal(result.channel, "release");
        assert.equal(result.channelSource, "argument");
        assert.equal(result.json?.updated, true);
      },
    );
    assert.deepEqual(output, []);
    assert.equal(json.length, 1);
    assert.equal(json[0]?.outcome, "updated");
    assert.equal(json[0]?.updated, true);
    assert.equal(json[0]?.restartRequired, true);
    assert.equal(json[0]?.exitCode, 0);
    assert.equal(await readFile(updateChannelFile(dataDir), "utf8"), "release\n");
    assert.equal(await readFile(executable, "utf8"), "command json binary\n");
  });

  test("the CLI prints only JSON for update --json --check while status stays on stderr", async () => {
    const root = await tempRoot();
    const dataDir = join(root, "data");
    const payloadDir = join(root, "payload");
    await mkdir(payloadDir, { recursive: true });
    await writeFile(join(payloadDir, "manifest.json"), payloadManifest());
    const mainPath = fileURLToPath(new URL("./main.ts", import.meta.url));
    const execFileAsync = promisify(execFile);
    await serveFiles({ "/release.yaml": { body: releaseYaml({ dailyDate: "20261217" }) } }, async (origin) => {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        ["--import", import.meta.resolve("tsx"), mainPath, "update", "--json", "--check", "--channel", "daily", "--data-dir", dataDir],
        {
          cwd: root,
          env: {
            ...process.env,
            SCIENCE_DISCOVERY_PAYLOAD_DIR: payloadDir,
            SCIENCE_DISCOVERY_UPDATE_MANIFEST_URL: `${origin}/release.yaml`,
          },
          timeout: 30_000,
        },
      );
      assert.equal(stdout.trim().split("\n").length, 1);
      const payload = JSON.parse(stdout) as UpdateJsonResult;
      assert.equal(payload.schemaVersion, 1);
      assert.equal(payload.outcome, "update-available");
      assert.equal(payload.channel, "daily");
      assert.equal(payload.current, "20261216");
      assert.equal(payload.target, "20261217");
      assert.equal(payload.version, "20261217");
      assert.equal(payload.exitCode, 0);
      assert.equal(payload.updateAvailable, true);
      assert.equal(payload.checkOnly, true);
      assert.equal(payload.updated, false);
      assert.equal(payload.restartRequired, false);
      assert.match(payload.package?.file ?? "", /ScienceDiscovery-20261217-linux-(x86_64|aarch64)/);
      assert.match(stderr, /Checking for updates on the daily channel/);
      assert.match(stderr, /Update channel set to daily/);
    });
    assert.equal(await readFile(updateChannelFile(dataDir), "utf8"), "daily\n");
  });

  test("update --json errors exit non-zero with stderr and no JSON on stdout", async () => {
    const root = await tempRoot();
    const dataDir = join(root, "data");
    const payloadDir = join(root, "payload");
    await mkdir(payloadDir, { recursive: true });
    await writeFile(join(payloadDir, "manifest.json"), payloadManifest());
    const mainPath = fileURLToPath(new URL("./main.ts", import.meta.url));
    const execFileAsync = promisify(execFile);
    await serveFiles({}, async (origin) => {
      try {
        await execFileAsync(
          process.execPath,
          ["--import", import.meta.resolve("tsx"), mainPath, "update", "--json", "--check", "--data-dir", dataDir],
          {
            cwd: root,
            env: {
              ...process.env,
              SCIENCE_DISCOVERY_PAYLOAD_DIR: payloadDir,
              SCIENCE_DISCOVERY_UPDATE_MANIFEST_URL: `${origin}/release.yaml`,
            },
            timeout: 30_000,
          },
        );
        assert.fail("update --json should fail when the manifest is missing");
      } catch (error) {
        const failure = error as { code?: number | string; stdout?: string; stderr?: string };
        assert.equal(failure.code, 1);
        assert.equal(failure.stdout, "");
        assert.match(failure.stderr ?? "", /Could not fetch the update manifest/);
        assert.match(failure.stderr ?? "", /HTTP 404/);
      }
    });
  });
});
