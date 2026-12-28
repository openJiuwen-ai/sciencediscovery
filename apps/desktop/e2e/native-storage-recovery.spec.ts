// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify storage recovery through the Electron shell.
 * Steps:
 *   1. Verify that removing one encrypted account value leaves the other key and ciphertext unchanged across restart.
 *   2. Also verify that a raced directory at the account filename never becomes a plaintext store and can be repaired in the same renderer.
 * Environment: Native Windows Electron and an isolated local product stack. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { access, mkdir, readFile, rmdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, expect } from "./native-fixture.js";

type Storage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};
type WindowWithStorage = Window & { sdShell: { accountSessionStorage: Storage } };
const tags = ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"];

async function readOsCryptKey(userData: string): Promise<string | null> {
  try {
    const parsed = JSON.parse(await readFile(resolve(userData, "Local State"), "utf8")) as { os_crypt?: { encrypted_key?: unknown } };
    return typeof parsed.os_crypt?.encrypted_key === "string" && parsed.os_crypt.encrypted_key.length > 0
      ? parsed.os_crypt.encrypted_key
      : null;
  } catch {
    return null;
  }
}

async function restartAfterKeyFlush(native: { userData: string; restart: () => Promise<void> }): Promise<{ beforeKey: string | null; afterKey: string | null }> {
  // Chromium persists safeStorage's DPAPI-wrapped AES key asynchronously in
  // <userData>/Local State. Wait for it to land before restarting so the next
  // process does not mint a new key and fail to decrypt account-session.bin.
  await expect.poll(() => readOsCryptKey(native.userData), { timeout: 15_000 }).not.toBeNull();
  const beforeKey = await readOsCryptKey(native.userData);
  await native.restart();
  const afterKey = await readOsCryptKey(native.userData);
  return { beforeKey, afterKey };
}

test.describe("Native Windows account storage boundaries", { tag: tags }, () => {
  test("removing one encrypted account value leaves the other key and ciphertext unchanged across restart", async ({ native }) => {
    await native.renderer(() => {
      const storage = (window as WindowWithStorage).sdShell.accountSessionStorage;
      storage.setItem("owned-first", "first account");
      storage.setItem("owned-remaining", "other account");
    });
    const disk = resolve(native.userData, "account-session.bin");
    const original = JSON.parse(await readFile(disk, "utf8"));
    await native.renderer(() => (window as WindowWithStorage).sdShell.accountSessionStorage.removeItem("owned-first"));
    const retained = JSON.parse(await readFile(disk, "utf8"));
    expect(retained["owned-first"]).toBeUndefined();
    expect(retained["owned-remaining"]).toBe(original["owned-remaining"]);
    const { beforeKey, afterKey } = await restartAfterKeyFlush(native);
    const values = await native.renderer(() => {
      const storage = (window as WindowWithStorage).sdShell.accountSessionStorage;
      return [storage.getItem("owned-first"), storage.getItem("owned-remaining")];
    });
    const encryptionAvailable = await native.app.evaluate(({ safeStorage }) => safeStorage.isEncryptionAvailable());
    const afterDisk = JSON.parse(await readFile(disk, "utf8"));
    expect(values, JSON.stringify({
      encryptionAvailable,
      keyPreserved: beforeKey === afterKey,
      beforeHasKey: Boolean(beforeKey),
      afterHasKey: Boolean(afterKey),
      afterDiskKeys: Object.keys(afterDisk).sort(),
      ciphertextPreserved: afterDisk["owned-remaining"] === original["owned-remaining"],
    })).toEqual([null, "other account"]);
  });

  test("the longest supported Unicode key and value still persist as real Windows ciphertext", async ({ native }) => {
    await native.renderer(() => {
      const storage = (window as WindowWithStorage).sdShell.accountSessionStorage;
      storage.setItem("测".repeat(128), "😀".repeat(32768));
    });
    const disk = resolve(native.userData, "account-session.bin");
    const raw = await readFile(disk, "utf8");
    expect(raw).not.toContain("😀");
    expect(JSON.parse(raw)["测".repeat(128)]).toBeTruthy();
    await restartAfterKeyFlush(native);
    expect(await native.renderer(() => {
      const storage = (window as WindowWithStorage).sdShell.accountSessionStorage;
      return storage.getItem("测".repeat(128)) === "😀".repeat(32768);
    })).toBe(true);
  });

  test("a well-formed native store with mixed old value types salvages the legitimate encrypted account", async ({ native }) => {
    const disk = resolve(native.userData, "account-session.bin");
    await native.renderer(() => (window as WindowWithStorage).sdShell.accountSessionStorage.setItem("owned-readable", "still valid"));
    const original = JSON.parse(await readFile(disk, "utf8"));
    await writeFile(disk, JSON.stringify({ ...original, "invalid-number": 37, "invalid-object": { old: "object" } }));
    expect(await native.renderer(() => {
      const storage = (window as WindowWithStorage).sdShell.accountSessionStorage;
      return [storage.getItem("owned-readable"), storage.getItem("invalid-number"), storage.getItem("invalid-object")];
    })).toEqual(["still valid", null, null]);
    await native.renderer(() => (window as WindowWithStorage).sdShell.accountSessionStorage.setItem("owned-new", "saved alongside"));
    await restartAfterKeyFlush(native);
    expect(await native.renderer(() => {
      const storage = (window as WindowWithStorage).sdShell.accountSessionStorage;
      return [storage.getItem("owned-readable"), storage.getItem("owned-new")];
    })).toEqual(["still valid", "saved alongside"]);
    const repaired = JSON.parse(await readFile(disk, "utf8"));
    expect(repaired["owned-readable"]).toBe(original["owned-readable"]);
    expect(Object.keys(repaired).sort()).toEqual(["owned-new", "owned-readable"]);
  });

  test("an empty encrypted value remains present after restart until explicitly removed", async ({ native }) => {
    const disk = resolve(native.userData, "account-session.bin");
    await native.renderer(() => (window as WindowWithStorage).sdShell.accountSessionStorage.setItem("owned-empty", ""));
    await restartAfterKeyFlush(native);
    expect(await native.renderer(() => (window as WindowWithStorage).sdShell.accountSessionStorage.getItem("owned-empty"))).toBe("");
    expect(JSON.parse(await readFile(disk, "utf8"))["owned-empty"]).toBeTruthy();
    await native.renderer(() => (window as WindowWithStorage).sdShell.accountSessionStorage.removeItem("owned-empty"));
    expect(await native.renderer(() => (window as WindowWithStorage).sdShell.accountSessionStorage.getItem("owned-empty"))).toBeNull();
    expect(JSON.parse(await readFile(disk, "utf8"))["owned-empty"]).toBeUndefined();
  });

  test("a raced directory at the account filename never becomes a plaintext store and can be repaired in the same renderer", async ({ native }) => {
    const disk = resolve(native.userData, "account-session.bin");
    await expect(access(disk)).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(disk);
    const protectedFile = resolve(disk, "owned-note.txt");
    await writeFile(protectedFile, "owned unrelated bytes", "utf8");
    expect(await native.renderer(() => {
      const storage = (window as WindowWithStorage).sdShell.accountSessionStorage;
      storage.setItem("owned-retry", "private replacement");
      return storage.getItem("owned-retry");
    })).toBeNull();
    expect(await readFile(protectedFile, "utf8")).toBe("owned unrelated bytes");
    const { unlink } = await import("node:fs/promises");
    await unlink(protectedFile);
    await rmdir(disk);
    await native.renderer(() => (window as WindowWithStorage).sdShell.accountSessionStorage.setItem("owned-retry", "private replacement"));
    expect(await native.renderer(() => (window as WindowWithStorage).sdShell.accountSessionStorage.getItem("owned-retry"))).toBe("private replacement");
    expect(await readFile(disk, "utf8")).not.toContain("private replacement");
  });
});
