// Electron-only regression helper for macOS update bundle cleanup.
// Run with: ELECTRON_RUN_AS_NODE=1 <electron> --experimental-strip-types --no-warnings <this> <root> <result.json>
// The asar fs patch only exists inside Electron; plain Node cannot reproduce ENOTDIR.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupStaleMacUpdateBundles, removeAppBundleTree } from "../../src/release-updater.ts";

const [root, resultFile] = process.argv.slice(2);
const originalFs = createRequire(process.execPath)("original-fs");
const out = { steps: [], logs: [] };
const step = (name, value) => out.steps.push({ name, value });
const valueOf = (name) => out.steps.find((entry) => entry.name === name)?.value;

/** Minimal valid ASAR archive: one file (hello.txt), header aligned to 4 bytes. */
function makeAsar(path) {
  let json = JSON.stringify({ files: { "hello.txt": { size: 5, offset: "0" } } });
  while (json.length % 4 !== 0) json += " ";
  const jsonBytes = Buffer.from(json);
  const header = Buffer.alloc(16 + jsonBytes.length);
  header.writeUInt32LE(4, 0);
  header.writeUInt32LE(8 + jsonBytes.length, 4);
  header.writeUInt32LE(4 + jsonBytes.length, 8);
  header.writeUInt32LE(jsonBytes.length, 12);
  jsonBytes.copy(header, 16);
  // original-fs: patched fs refuses to write/read a path ending in .asar.
  originalFs.writeFileSync(path, Buffer.concat([header, Buffer.from("hello")]));
}

try {
  const apps = join(root, "Applications");
  const target = join(apps, "ScienceDiscovery.app");
  originalFs.mkdirSync(join(target, "Contents", "Resources"), { recursive: true });
  makeAsar(join(target, "Contents", "Resources", "app.asar"));
  for (const stale of ["ScienceDiscovery.app.old-41001", "ScienceDiscovery.app.update-41002"]) {
    originalFs.mkdirSync(join(apps, stale, "Contents", "Resources"), { recursive: true });
    makeAsar(join(apps, stale, "Contents", "Resources", "app.asar"));
  }
  step("electron", process.versions.electron);
  step("node", process.versions.node);

  const removed = await cleanupStaleMacUpdateBundles(join(target, "Contents", "MacOS", "ScienceDiscovery"), (line) => out.logs.push(line));
  step("removed", removed);
  step("targetExists", originalFs.existsSync(join(target, "Contents", "Resources", "app.asar")));
  step("staleOldExists", originalFs.existsSync(join(apps, "ScienceDiscovery.app.old-41001")));
  step("staleUpdateExists", originalFs.existsSync(join(apps, "ScienceDiscovery.app.update-41002")));

  // Direct best-effort helper: a bundle containing a real app.asar is removed
  // through original-fs, without ENOTDIR / EBUSY from the patched fs.
  const fresh = join(apps, "Fresh.app");
  originalFs.mkdirSync(join(fresh, "Contents", "Resources"), { recursive: true });
  makeAsar(join(fresh, "Contents", "Resources", "app.asar"));
  step("freshRemoved", removeAppBundleTree(fresh, (line) => out.logs.push(line)));
  step("freshExists", originalFs.existsSync(fresh));

  out.ok = removed === 2
    && valueOf("targetExists") === true
    && valueOf("staleOldExists") === false
    && valueOf("staleUpdateExists") === false
    && valueOf("freshRemoved") === true
    && valueOf("freshExists") === false;
} catch (error) {
  out.ok = false;
  out.error = String(error && error.stack || error);
}
writeFileSync(resultFile, JSON.stringify(out, null, 2), "utf8");
process.exit(out.ok ? 0 : 1);
