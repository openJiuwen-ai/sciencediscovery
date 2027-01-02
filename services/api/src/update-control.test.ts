// Tests for the Linux About-page update API helper.
import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  UPDATE_CHANNEL_FILE,
  applyUpdate,
  checkForUpdate,
  classifyUpdateFailure,
  mapApplyJson,
  mapCheckJson,
  normalizeUpdateChannel,
  parseUpdateJson,
  readUpdateChannel,
  updateCommandArgs,
  writeUpdateChannel,
} from "./update-control.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});

test("channel file defaults to release, writes atomically and validates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sd-api-update-channel-"));
  try {
    assert.equal(await readUpdateChannel(dir), "release");
    assert.equal(await writeUpdateChannel(dir, "daily"), "daily");
    assert.equal(readFileSync(join(dir, UPDATE_CHANNEL_FILE), "utf8").trim(), "daily");
    assert.equal(await readUpdateChannel(dir), "daily");
    writeFileSync(join(dir, UPDATE_CHANNEL_FILE), "broken\n", "utf8");
    assert.equal(await readUpdateChannel(dir), "release");
    await assert.rejects(() => writeUpdateChannel(dir, "beta"), /Invalid update channel/);
    assert.equal(normalizeUpdateChannel("stable"), "release");
    assert.equal(normalizeUpdateChannel("dev"), "daily");
    assert.equal(normalizeUpdateChannel(0), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("maps the Linux update CLI JSON outcomes to the About page's CheckResult", () => {
  assert.deepEqual(mapCheckJson({ outcome: "up-to-date", current: "0.4.3", target: "0.4.3" }), { kind: "up-to-date", current: "0.4.3" });
  assert.deepEqual(mapCheckJson({ outcome: "update-available", current: "20261217", target: "20261220", version: "20261220" }), { kind: "available", version: "20261220" });
  assert.deepEqual(mapApplyJson({ outcome: "updated", current: "0.4.3", target: "0.4.4", version: "0.4.4" }), { ok: true, version: "0.4.4", restartRequired: true });
  assert.deepEqual(mapApplyJson({ outcome: "up-to-date", current: "0.4.4", target: "0.4.4" }), { ok: true, version: "0.4.4" });
  assert.equal(mapApplyJson({ outcome: "local-unknown", message: "cannot tell" }).ok, false);
  assert.deepEqual(parseUpdateJson("progress line\n{\"outcome\":\"up-to-date\",\"current\":\"0.4.3\"}\n"), { outcome: "up-to-date", current: "0.4.3" });
  assert.equal(parseUpdateJson("no json here"), null);
});

test("command args, check success and failure classification", async () => {
  assert.deepEqual(updateCommandArgs("/data", true), ["update", "--check", "--json", "--data-dir", "/data"]);
  assert.deepEqual(updateCommandArgs("/data", false), ["update", "--json", "--data-dir", "/data"]);
  const check = await checkForUpdate({
    binaryPath: "/bin/ScienceDiscovery",
    dataDir: "/data",
    run: async (file, args) => {
      assert.equal(file, "/bin/ScienceDiscovery");
      assert.deepEqual(args, updateCommandArgs("/data", true));
      return { stdout: "{\"outcome\":\"update-available\",\"version\":\"20261220\",\"target\":\"20261220\"}\n" };
    },
  });
  assert.deepEqual(check, { kind: "available", version: "20261220" });
  const failed = await checkForUpdate({
    binaryPath: "/bin/ScienceDiscovery",
    dataDir: "/data",
    run: async () => { throw Object.assign(new Error("fetch failed"), { stderr: "fetch failed: ENOTFOUND" }); },
  });
  assert.deepEqual(failed, { kind: "error", reason: "network" });
  const missing = await applyUpdate({
    binaryPath: "/bin/ScienceDiscovery",
    dataDir: "/data",
    run: async () => { throw Object.assign(new Error("exit 1"), { stderr: "release.yaml answered HTTP 404\n" }); },
  });
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? "", /404/);
  assert.equal(classifyUpdateFailure({ code: "ENOENT" }), "inactive");
  assert.equal(classifyUpdateFailure({ stderr: "request timed out" }), "timeout");
  assert.equal(classifyUpdateFailure({ stderr: "something odd" }), "unknown");
});

test("executes a real update binary and parses its JSON verdict", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sd-api-update-binary-"));
  try {
    const script = join(dir, "fake-ScienceDiscovery");
    writeFileSync(script, "#!/bin/sh\necho '{\"outcome\":\"update-available\",\"version\":\"0.4.4\",\"target\":\"0.4.4\",\"current\":\"0.4.3\"}'\n", { mode: 0o755 });
    chmodSync(script, 0o755);
    const result = await checkForUpdate({ binaryPath: script, dataDir: dir });
    assert.deepEqual(result, { kind: "available", version: "0.4.4" });
    const applied = await applyUpdate({
      binaryPath: script,
      dataDir: dir,
      run: async () => ({ stdout: "{\"outcome\":\"updated\",\"version\":\"0.4.4\",\"target\":\"0.4.4\",\"restartRequired\":true}\n" }),
    });
    assert.deepEqual(applied, { ok: true, version: "0.4.4", restartRequired: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
