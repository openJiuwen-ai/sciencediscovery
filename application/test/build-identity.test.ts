// Build identity of a packaged payload: the version.json fields the About page
// reads, and the SD_BUILD_* variables the shell forwards to the API.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildIdentity,
  packagedEnv,
  packagedPaths,
  payloadIdentity,
  readBuildManifest,
} from "../src/bootstrap.ts";

const SHA = "44d09cd6a1f69f3f0a5c0f70f0a3e6b5c2d1e0f9";
const BUILT_AT = "2026-11-30T18:26:01.000Z";

async function resourcesWith(t: { after: (fn: () => Promise<void>) => void }, manifest?: unknown): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sd-build-id-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const resources = join(root, "resources");
  await mkdir(resources, { recursive: true });
  if (manifest !== undefined) {
    await writeFile(
      join(resources, "version.json"),
      typeof manifest === "string" ? manifest : JSON.stringify(manifest),
      "utf8",
    );
  }
  return resources;
}

test("payloadIdentity keeps its string form for the three version.json inputs", async (t) => {
  // Complete: the stamp is keyed on both halves.
  const full = await resourcesWith(t, { repoCommit: SHA, builtAt: BUILT_AT });
  assert.equal(payloadIdentity(full), `${SHA}@${BUILT_AT}`);

  // Degraded: one half is missing, and the stamp says which.
  const commitOnly = await resourcesWith(t, { repoCommit: SHA });
  assert.equal(payloadIdentity(commitOnly), `${SHA}@?`);
  const builtOnly = await resourcesWith(t, { builtAt: BUILT_AT });
  assert.equal(payloadIdentity(builtOnly), `?@${BUILT_AT}`);

  // Missing/unreadable: no identity at all, so the caller re-judges safely.
  const missing = await resourcesWith(t);
  assert.equal(payloadIdentity(missing), null);
  const invalid = await resourcesWith(t, "{ not json");
  assert.equal(payloadIdentity(invalid), null);
});

test("readBuildManifest returns the structured fields and drops placeholders", async (t) => {
  const full = await resourcesWith(t, {
    appVersion: "0.4.0",
    repoCommit: SHA,
    builtAt: BUILT_AT,
    platform: "win32",
    bytecode: { py: 1, pyc: 1 },
  });
  assert.deepEqual(readBuildManifest(full), {
    appVersion: "0.4.0",
    repoCommit: SHA,
    builtAt: BUILT_AT,
    platform: "win32",
  });

  // "unknown" is assemble-backend's no-git fallback, and an empty string is
  // what a visible SD_BUILD_*="" would be: neither is an identity.
  const degraded = await resourcesWith(t, { appVersion: " 0.4.0 ", repoCommit: "unknown", builtAt: "" });
  assert.deepEqual(readBuildManifest(degraded), { appVersion: "0.4.0" });

  const missing = await resourcesWith(t);
  assert.equal(readBuildManifest(missing), null);
  assert.equal(readBuildManifest(await resourcesWith(t, { unrelated: true })), null);
});

test("buildIdentity merges the manifest with the shell's app version and platform", async (t) => {
  const full = await resourcesWith(t, {
    appVersion: "0.4.0",
    repoCommit: SHA,
    builtAt: BUILT_AT,
    platform: "win32",
  });
  // The payload's own values win over the running shell's.
  assert.deepEqual(
    buildIdentity(full, { appVersion: "9.9.9", platform: "darwin" }),
    { appVersion: "0.4.0", repoCommit: SHA, builtAt: BUILT_AT, platform: "win32" },
  );

  // An older payload without appVersion/platform still contributes the build
  // stamp, while the shell supplies the two fields it can know.
  const degraded = await resourcesWith(t, { repoCommit: SHA, builtAt: BUILT_AT });
  assert.deepEqual(
    buildIdentity(degraded, { appVersion: "0.4.0", platform: "darwin" }),
    { appVersion: "0.4.0", repoCommit: SHA, builtAt: BUILT_AT, platform: "darwin" },
  );

  // A dev checkout has no packaged resources: app.getVersion() is real, the
  // commit/time are genuinely unknown.
  assert.deepEqual(
    buildIdentity(null, { appVersion: "0.4.0", platform: "linux" }),
    { appVersion: "0.4.0", platform: "linux" },
  );
});

test("packagedEnv forwards the build identity to the stack only when present", async (t) => {
  const full = await resourcesWith(t, {
    appVersion: "0.4.0",
    repoCommit: SHA,
    builtAt: BUILT_AT,
    platform: "win32",
  });
  const env = packagedEnv(packagedPaths(full, "win32"), "D:\\data", "win32");
  assert.equal(env.SD_BUILD_APP_VERSION, "0.4.0");
  assert.equal(env.SD_BUILD_COMMIT, SHA);
  assert.equal(env.SD_BUILD_AT, BUILT_AT);

  const degraded = await resourcesWith(t, { repoCommit: "unknown", builtAt: BUILT_AT });
  const partial = packagedEnv(packagedPaths(degraded, "win32"), "D:\\data", "win32");
  assert.equal(partial.SD_BUILD_APP_VERSION, undefined);
  assert.equal(partial.SD_BUILD_COMMIT, undefined, "the unknown fallback must not be forwarded as a commit");
  assert.equal(partial.SD_BUILD_AT, BUILT_AT);

  const missing = await resourcesWith(t);
  const none = packagedEnv(packagedPaths(missing, "win32"), "D:\\data", "win32");
  assert.equal(none.SD_BUILD_APP_VERSION, undefined);
  assert.equal(none.SD_BUILD_COMMIT, undefined);
  assert.equal(none.SD_BUILD_AT, undefined);
});
