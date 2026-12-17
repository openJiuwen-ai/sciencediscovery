// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
// [W39-L3/L4] Install-time frozen-payload verify probe.
//
// Launched detached by installer.nsh's customInstall (W34-⑤, same tail
// window as the AV warm-up probes): the packaged exe in
// ELECTRON_RUN_AS_NODE mode runs this bundle against the JUST-EXTRACTED
// install tree and performs the full frozen-verify pass THERE, writing
// the same stamp the shell's bootstrapPackaged would write on the first
// launch. The first launch then reads a warm stamp and demotes to the
// stat+size fast tier — the r21 field box paid 1928ms of pure re-hash
// because its fresh data dir had no stamp, and on win32 the stamp now
// rides the install tree (bootstrap.frozenVerifyStampPath, W39-L3), so
// a verify done at install time benefits EVERY data dir this install
// ever sees.
//
// Why the installer must do it (not the build): the verify exists to
// catch what happens between the build machine and the RUNNING tree —
// broken extraction, AV quarantine, disk errors. A stamp written at
// build time would assert "the build machine hashed its tree", which
// is exactly the thing the manifest already says. Only a pass over the
// INSTALL tree is evidence about the install tree, and the extraction
// window (cache-hot files, W35-FINAL) is the cheapest moment to pay
// it: ~2-3s for 14k files while the user watches the progress page,
// instead of 1928ms off the first launch.
//
// Discipline (inherited from the W30/W34 probe family):
//   - detached (cmd start /b, innermost NUL redirection — W34R);
//   - best-effort: a probe that dies costs exactly the pre-W39 first
//     launch (the shell re-verifies in full, fail-safe);
//   - never blocks the installer, exit codes are diagnostics only.
//
// The inflight marker (<resources>\.frozen-verified.inflight) is the
// L4 completion gate's signal: when the shell's first launch lands
// inside the probe's window it parks briefly on the marker instead of
// double-verifying (bounded, fail-open — see bootstrapPackaged).

import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyFrozenPayload } from "./frozen-verify.ts";
import { payloadIdentity } from "./bootstrap.ts";

async function main(): Promise<number> {
  const resourcesPath = process.argv[2];
  if (!resourcesPath) {
    console.error("usage: ScienceDiscovery.exe (ELECTRON_RUN_AS_NODE=1) frozen-verify-probe.cjs <resourcesPath>");
    return 2;
  }
  // Same path bootstrapPackaged computes on win32 (frozenVerifyStampPath
  // with { resourcesPath }); spelled as a literal join here so the probe
  // never drags the whole bootstrap module graph into its bundle. A
  // contract test pins the two spellings equal.
  const stampPath = join(resourcesPath, ".frozen-verified");
  const inflightPath = `${stampPath}.inflight`;
  const lines: string[] = [];
  const log = (line: string): void => { lines.push(line); };
  try {
    writeFileSync(inflightPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), "utf8");
  } catch {
    // Read-only payload (DMG run of the win32 payload, locked-down ACL):
    // no marker, but still try the verify — a stamp write that fails is
    // logged by verifyFrozenPayload itself and the next start re-verifies.
  }
  let exitCode = 0;
  try {
    const verdict = await verifyFrozenPayload(resourcesPath, log, {
      stampPath,
      identity: payloadIdentity(resourcesPath),
    });
    if (!verdict.ok) {
      // Not the installer's problem to judge: the first launch surfaces
      // the readable error (bootstrapPackaged throws). Diagnostics only.
      exitCode = 3;
    }
  } catch (error) {
    log(`frozen-verify probe crashed: ${error instanceof Error ? error.message : String(error)}`);
    exitCode = 4;
  } finally {
    try { rmSync(inflightPath, { force: true }); } catch { /* best-effort */ }
  }
  if (lines.length > 0) console.log(lines.join("\n"));
  return exitCode;
}

main().then((code) => { process.exit(code); }).catch(() => { process.exit(4); });
