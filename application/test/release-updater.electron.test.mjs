// Electron-only regression: Electron patches fs so an app.asar path looks like a
// directory; removing an old .app through patched fs.rmSync throws ENOTDIR after
// the swap (macOS) and prevents relaunch. The cleanup path must use original-fs.
// Plain Node has no asar patch, so the fixture runs in Electron-as-Node. Skipped
// only when no Electron binary is available (set SD_ELECTRON_BIN to force one).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

function findElectron() {
  const candidates = [];
  if (process.env.SD_ELECTRON_BIN) candidates.push(process.env.SD_ELECTRON_BIN);
  try {
    // The electron package's main export is the path to its binary.
    const binary = createRequire(import.meta.url)("electron");
    if (typeof binary === "string") candidates.push(binary);
  } catch { /* package not installed in this profile */ }
  return candidates.find((candidate) => candidate && existsSync(candidate));
}

const electron = findElectron();

test("Electron asar-patched fs: macOS cleanup uses original-fs and removes stale bundles", {
  skip: electron ? false : "Electron binary not available (set SD_ELECTRON_BIN to run)",
}, () => {
  const root = mkdtempSync(join(tmpdir(), "sd-mac-electron-cleanup-"));
  const resultFile = join(root, "result.json");
  try {
    const result = spawnSync(electron, [
      "--experimental-strip-types", "--no-warnings",
      join(here, "helpers", "mac-update-cleanup.electron.mjs"), root, resultFile,
    ], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      encoding: "utf8",
      timeout: 120_000,
      windowsHide: true,
    });
    assert.equal(result.error, undefined, `Electron spawn failed: ${result.error}`);
    const output = existsSync(resultFile) ? JSON.parse(readFileSync(resultFile, "utf8")) : null;
    assert.ok(output, `helper produced no result (status=${result.status}, stderr=${(result.stderr ?? "").slice(0, 600)})`);
    assert.equal(output.ok, true, JSON.stringify(output, null, 2));
    const value = (name) => output.steps.find((entry) => entry.name === name)?.value;
    assert.equal(value("removed"), 2, "both stale bundles removed");
    assert.equal(value("targetExists"), true, "the running app bundle is untouched");
    assert.equal(value("staleOldExists"), false, ".old-<pid> removed");
    assert.equal(value("staleUpdateExists"), false, ".update-<pid> removed");
    assert.equal(value("freshRemoved"), true, "a bundle containing app.asar is removed without ENOTDIR/EBUSY");
    assert.equal(value("freshExists"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
