/**
 * E2E-META
 * Purpose: Verify offline uninstall through the Electron shell.
 * Steps:
 *   1. Verify that the unmodified offline Mac software-only uninstall keeps custom data and moves two owned app copies into independent Trash entries.
 * Environment: Native macOS Electron and an isolated local product stack. JiuwenSwarm is attached when the system fixture starts. Requires the disposable Mac explicitly selected by the test.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Exercises the uninstaller on owned copies and moves them to local Trash.
 */

import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

test("R2-APP-030 the unmodified offline Mac software-only uninstall keeps custom data and moves two owned app copies into independent Trash entries", { tag: ["@category:st", "@status:external", "@isolation:global", "@os:macos", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APP-030" }, { type: "capability", description: "Actual disposable macOS host, unprivileged user able to create an owned /Applications/ScienceDiscovery.app; ROUND2_MAC_DISPOSABLE_HOST=1; no existing installation or product process" }] }, async () => {
  test.setTimeout(120_000);
  expect(process.platform, "This test must never run against a Windows filesystem substitute").toBe("darwin");
  expect(process.env.ROUND2_MAC_DISPOSABLE_HOST, "The production script has a fixed /Applications candidate; a disposable Mac is required").toBe("1");
  expect(process.getuid?.()).not.toBe(0);
  const globalApp = "/Applications/ScienceDiscovery.app";
  expect(await access(globalApp).then(() => true).catch(() => false), "Refuse to touch a pre-existing installed application").toBe(false);
  const owned = await mkdtemp(resolve(tmpdir(), "sd-round2-offline-uninstall-")), home = resolve(owned, "home"), stamp = randomUUID();
  const localApp = resolve(home, "Applications/ScienceDiscovery.app"), data = resolve(home, "custom-data"), state = resolve(home, "Library/Application Support/sd-shell");
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  try {
    await mkdir(resolve(home, ".Trash"), { recursive: true }); await mkdir(globalApp);
    await writeFile(resolve(globalApp, "owned-round2-sentinel"), stamp);
    await mkdir(localApp, { recursive: true }); await writeFile(resolve(localApp, "owned-round2-sentinel"), stamp + "-home");
    await mkdir(data); await writeFile(resolve(data, "catalog.sqlite"), "owned custom data bytes"); await writeFile(resolve(data, "model-secrets.key"), "owned secret bytes");
    await mkdir(state, { recursive: true }); await writeFile(resolve(state, "wizard-state.json"), JSON.stringify({ step: "done", dataDir: data }));
    const child = spawn("/bin/bash", [resolve(root, "application/scripts/uninstall-mac.command")], { env: { ...process.env, HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
    let output = ""; child.stdout.on("data", bytes => { output += bytes; }); child.stderr.on("data", bytes => { output += bytes; });
    child.stdin.end("2\ny\n\n");
    const code = await new Promise<number | null>((done, reject) => { child.once("exit", done); child.once("error", reject); });
    expect(code, output).toBe(0);
    expect(await readFile(resolve(data, "catalog.sqlite"), "utf8")).toBe("owned custom data bytes");
    expect(await readFile(resolve(data, "model-secrets.key"), "utf8")).toBe("owned secret bytes");
    expect(JSON.parse(await readFile(resolve(state, "wizard-state.json"), "utf8")).dataDir).toBe(data);
    expect(await access(globalApp).then(() => true).catch(() => false)).toBe(false);
    expect(await access(localApp).then(() => true).catch(() => false)).toBe(false);
    const entries = (await readdir(resolve(home, ".Trash"))).filter(name => name.startsWith("Applications-ScienceDiscovery.app-")); expect(entries).toHaveLength(2);
    const markers = await Promise.all(entries.map(name => readFile(resolve(home, ".Trash", name, "owned-round2-sentinel"), "utf8")));
    expect(markers.sort()).toEqual([stamp, stamp + "-home"].sort());
    for (const name of entries) expect((await readdir(resolve(home, ".Trash", name))).filter(item => item.startsWith("ScienceDiscovery.app"))).toEqual([]);
    expect((await readdir(home)).some(name => name.startsWith("ScienceDiscovery-backup-"))).toBe(false);
    expect(output).toContain("数据与状态全部保留");
  } finally {
    // Only remove the fixed candidate if our unique marker still proves we
    // created it. Never move/delete an existing installation or another task's.
    if (await readFile(resolve(globalApp, "owned-round2-sentinel"), "utf8").catch(() => undefined) === stamp) await rm(globalApp, { recursive: true });
    await rm(owned, { recursive: true, force: true });
  }
});
