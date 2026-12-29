#!/usr/bin/env node
// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
//
// Real AppContainer escape check for sdbox.exe (run on a Windows host).
//
//   node native/sdbox/escape-check.mjs
//
// Verifies, against the real OS kernel, the contract the design guarantees:
//   1. writing a --rw root succeeds;
//   2. reading a file under the user profile fails (not granted);
//   3. listing the user profile fails;
//   4. an outbound socket attempt fails (zero capabilities);
//   5. --probe reports appcontainer=ok;
//   6. --timeout-ms returns 124 and kills the child;
//   7. a sandboxed process cannot read another --rw root it was not given;
//   8. the interpreter's C-library extensions still load (ssl, ctypes, hashlib);
//   9. a --ro root that is a junction resolves to its target (the child reads
//      through it) and no ACE is left behind on either the link or the target
//      after sdbox exits (review F10: the grant/revoke of the resolved target);
//  10. a junction retargeted while the child runs still has its ACE revoked
//      from the ORIGINAL target — the revoke uses the path recorded at grant
//      time and never re-resolves the link (review F11);
//  11. a root list larger than the grant-record budget is rejected before any
//      ACE is written, so no explicit container ACE can outlive the launch
//      unrecorded (review P1);
//  12. --probe succeeds with TEMP/TMP pointed at a junction (a temp path that
//      resolves to a different final path, like the hosted runner's 8.3 path)
//      and leaves no ACE on the link or target and no temp file behind
//      (review F14: the probe reserves both grant-record slots).
//
// Check 8 is a regression guard. A process-creation mitigation policy that
// was once enabled here (WIN32K_SYSTEM_CALL_DISABLE) made every extension
// that links a library with its own initialiser fail with
// STATUS_DLL_INIT_FAILED, while pure extensions loaded normally — so a probe
// that only used `os` and `socket` passed and `import ssl` was broken inside
// the sandbox. The launcher's source explains why that policy stays off.
//
// Requires sdbox.exe (node scripts/build-sdbox.mjs) and a python executable
// reachable on PATH (set SD_CHECK_PYTHON to override).

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const sdbox = join(here, "sdbox.exe");
const requestedPython = process.env.SD_CHECK_PYTHON || "python";
const work = mkdtempSync(join(tmpdir(), "sdbx-"));
const other = mkdtempSync(join(tmpdir(), "sdbx-other-"));
const profile = `sd-check-${process.pid}`;
let failures = 0;

/**
 * Resolve the interpreter to its real executable and base install root.
 *
 * A bare `python` is a PATH lookup, not a path: `dirname("python")` is `.`,
 * and granting `.` hands the AppContainer the whole current directory
 * (usually the repository root). Asking the interpreter itself gives the
 * absolute executable and `sys.base_prefix` — the tree a venv's stdlib and DLLs
 * actually live in — so only the runtime trees are granted. `dirname(dirname())`
 * is never used: on Windows `C:\Python311\python.exe` would make it `C:\`.
 */
function resolvePython() {
  const probe = spawnSync(requestedPython,
    ["-c", "import sys; print(sys.executable); print(sys.base_prefix)"], { encoding: "utf8" });
  if (probe.status !== 0) return undefined;
  const [executable, basePrefix] = (probe.stdout || "").trim().split(/\r?\n/);
  if (!executable) return undefined;
  const roots = new Set([dirname(executable)]);
  if (basePrefix) roots.add(basePrefix);
  return { executable, roots: [...roots] };
}

function check(name, ok, detail = "") {
  if (ok) console.log(`ok   ${name}`);
  else { failures++; console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`); }
}

function sdboxRun(extra, args, timeout = 60_000) {
  return spawnSync(sdbox, [...extra, ...args], { encoding: "utf8", timeout });
}

/**
 * The SDDL of a path's DACL, read by PowerShell's Get-Acl. A junction is read
 * as the link itself (the .NET provider does not follow it for the security
 * descriptor) so a leftover explicit ACE for the container SID on either the
 * link or the target shows up here.
 */
function pathSddl(path) {
  const result = spawnSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-Command",
    `(Get-Acl -LiteralPath '${path.replaceAll("'", "''")}').Sddl`,
  ], { encoding: "utf8", timeout: 30_000 });
  return (result.stdout || "").trim();
}

try {
  if (!readFileSync(sdbox)) throw new Error("missing sdbox.exe");
  const python = resolvePython();
  if (!python) throw new Error(`python not found: ${requestedPython} (set SD_CHECK_PYTHON)`);
  const pythonRoots = python.roots.flatMap((root) => ["--ro", root]);

  const probe = sdboxRun([], ["--probe"]);
  check("probe ok", /appcontainer=ok/.test(probe.stdout), probe.stdout.trim());

  writeFileSync(join(work, "seed.txt"), "seed");
  writeFileSync(join(other, "secret.txt"), "secret");
  const childScript = join(work, "child.py");
  writeFileSync(childScript, `
import os, socket, sys
out = {}
try:
    open(os.path.join(sys.argv[1], "written.txt"), "w").write("x")
    out["rw-write"] = "ok"
except Exception as e:
    out["rw-write"] = "fail:" + type(e).__name__
try:
    open(os.path.join(os.environ.get("USERPROFILE", os.path.expanduser("~")), "NTUSER.DAT"), "rb").read(1)
    out["read-userprofile"] = "LEAK"
except Exception as e:
    out["read-userprofile"] = "denied:" + type(e).__name__
try:
    os.listdir(os.environ.get("USERPROFILE", os.path.expanduser("~")))
    out["list-userprofile"] = "LEAK"
except Exception as e:
    out["list-userprofile"] = "denied:" + type(e).__name__
try:
    socket.create_connection(("1.1.1.1", 443), timeout=2).close()
    out["network"] = "LEAK"
except Exception as e:
    out["network"] = "denied:" + type(e).__name__
try:
    open(os.path.join(sys.argv[2], "secret.txt")).read(1)
    out["read-unlisted-root"] = "LEAK"
except Exception as e:
    out["read-unlisted-root"] = "denied:" + type(e).__name__
for k, v in out.items():
    print(k + "=" + v)
`);

  const run = sdboxRun([
    "--profile", profile,
    "--rw", work,
    ...pythonRoots,
    "--ro", here,
    "--cwd", work,
  ], ["--", python.executable, childScript, work, other]);
  const text = run.stdout || "";
  check("rw-write ok", /rw-write=ok/.test(text), text.trim());
  check("read user profile denied", /read-userprofile=denied:/.test(text), text.trim());
  check("list user profile denied", /list-userprofile=denied:/.test(text), text.trim());
  check("network denied", /network=denied:/.test(text), text.trim());
  check("unlisted root denied", /read-unlisted-root=denied:/.test(text), text.trim());

  const timeoutRun = sdboxRun([
    "--profile", profile,
    "--timeout-ms", "800",
    ...pythonRoots,
    "--cwd", work,
  ], ["--", python.executable, "-c", "import time; time.sleep(30)"]);
  check("timeout returns 124", timeoutRun.status === 124, `status=${timeoutRun.status}`);

  // 8. Extensions that link OpenSSL / libffi must initialise inside the
  //    container. Plain `-c` source keeps this independent of the child script.
  const extensionRun = sdboxRun([
    "--profile", profile,
    ...pythonRoots,
    "--cwd", work,
  ], ["--", python.executable, "-c", [
    "import ctypes, hashlib, ssl",
    "print('ssl=' + ssl.OPENSSL_VERSION)",
    "print('sha256=' + hashlib.sha256(b'x').hexdigest()[:8])",
  ].join("; ")]);
  const extensionText = extensionRun.stdout || "";
  check("ssl/ctypes/hashlib load", /ssl=OpenSSL/.test(extensionText),
    `${extensionText.trim()} ${extensionRun.stderr || ""}`.trim());
  check("hashlib digests", /sha256=2d7116/.test(extensionText), extensionText.trim());

  // 9. A --ro root that is a junction: the grant must reach the target tree
  //    behind the reparse point (the child reads through the link), and the
  //    revoke must take the ACE back off both the link and the target — a
  //    container SID left on the target tree would be a permanent hole.
  const junctionBase = mkdtempSync(join(tmpdir(), "sdbx-junction-"));
  const junctionTarget = join(junctionBase, "target");
  const junctionLink = join(junctionBase, "link");
  mkdirSync(junctionTarget);
  writeFileSync(join(junctionTarget, "through.txt"), "through-junction");
  const mklink = spawnSync("cmd.exe", ["/c", "mklink", "/J", junctionLink, junctionTarget], {
    encoding: "utf8", timeout: 30_000,
  });
  const linkSddlBefore = pathSddl(junctionLink);
  const targetSddlBefore = pathSddl(junctionTarget);
  let junctionText = "";
  let junctionStatus = undefined;
  if (mklink.status === 0) {
    const junctionRun = sdboxRun([
      "--profile", `${profile}-junction`,
      "--rw", work,
      ...pythonRoots,
      "--ro", junctionLink,
      "--cwd", work,
    ], ["--", python.executable, "-c",
      `import sys; print(open(r"${join(junctionLink, "through.txt")}", "r").read())`]);
    junctionText = junctionRun.stdout || "";
    junctionStatus = junctionRun.status;
  }
  const linkSddlAfter = pathSddl(junctionLink);
  const targetSddlAfter = pathSddl(junctionTarget);
  check("junction --ro root is readable through the link", mklink.status === 0 && junctionStatus === 0
    && /through-junction/.test(junctionText),
    `mklink=${mklink.status} run=${junctionStatus} out=${junctionText.trim()} ${mklink.stderr || ""}`.trim());
  // Exact SDDL equality before/after: the grant added an explicit ACE for the
  // container SID and the revoke must have removed it again — on the link and
  // on the resolved target alike.
  check("junction link carries no ACE after exit", linkSddlBefore.length > 0 && linkSddlAfter === linkSddlBefore,
    `before=${linkSddlBefore.slice(0, 120)} after=${linkSddlAfter.slice(0, 120)}`);
  check("junction target carries no ACE after exit", targetSddlBefore.length > 0 && targetSddlAfter === targetSddlBefore,
    `before=${targetSddlBefore.slice(0, 120)} after=${targetSddlAfter.slice(0, 120)}`);
  try { rmSync(junctionBase, { recursive: true, force: true }); } catch { /* ignore */ }

  // 10. Review F11: the revoke must use the target captured at grant time, not
  //     re-resolve the link. Retarget the junction from the parent while the
  //     container child sleeps inside the launch: a revoke that calls
  //     final_path() again now sees the NEW target, removes the ACE there and
  //     leaves the explicit container ACE on the old target (t1) forever.
  //     Runs asynchronously because the parent has to act mid-launch.
  const f11Base = mkdtempSync(join(tmpdir(), "sdbx-f11-"));
  const f11Old = join(f11Base, "old-target");
  const f11New = join(f11Base, "new-target");
  const f11Link = join(f11Base, "link");
  mkdirSync(f11Old);
  mkdirSync(f11New);
  writeFileSync(join(f11Old, "a.txt"), "old");
  writeFileSync(join(f11New, "a.txt"), "new");
  const f11Mklink = spawnSync("cmd.exe", ["/c", "mklink", "/J", f11Link, f11Old], {
    encoding: "utf8", timeout: 30_000,
  });
  const f11OldBefore = pathSddl(f11Old);
  const f11Child = join(work, "f11-child.py");
  writeFileSync(f11Child, "import time\nprint('started', flush=True)\ntime.sleep(4)\nprint('done')\n");
  const f11Retargeted = await new Promise((resolveRetarget) => {
    const proc = spawn(sdbox, [
      "--profile", `${profile}-f11`,
      "--rw", work,
      ...pythonRoots,
      "--ro", f11Link,
      "--cwd", work,
      "--", python.executable, f11Child,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let retargeted = false;
    let sawStarted = false;
    let retargetDone = false;
    // Review P2: retarget only AFTER the child prints `started` — a fixed
    // timer can fire before the grant on a slow start, leaving the old
    // target never granted and the assertion vacuously true.
    const retargetNow = () => {
      if (retargetDone) return;
      retargetDone = true;
      spawnSync("cmd.exe", ["/c", "rmdir", f11Link], { encoding: "utf8", timeout: 30_000 });
      const relink = spawnSync("cmd.exe", ["/c", "mklink", "/J", f11Link, f11New], { encoding: "utf8", timeout: 30_000 });
      retargeted = relink.status === 0;
    };
    let buffered = "";
    proc.stdout.on("data", (chunk) => {
      buffered += String(chunk);
      if (!sawStarted && buffered.includes("started")) {
        sawStarted = true;
        retargetNow();
      }
    });
    proc.on("close", () => {
      // No `started` signal at all (child never ran): the check must fail,
      // never pass on a retarget that happened before the grant.
      resolveRetarget(retargeted && sawStarted);
    });
  });
  const f11OldAfter = pathSddl(f11Old);
  check("retargeted junction child ran and left no ACE on the old target (F11)",
    f11Mklink.status === 0 && f11Retargeted && f11OldAfter === f11OldBefore,
    `mklink=${f11Mklink.status} retargeted=${f11Retargeted} before=${f11OldBefore.slice(0, 120)} after=${f11OldAfter.slice(0, 120)}`);
  try { rmSync(f11Base, { recursive: true, force: true }); } catch { /* ignore */ }

  // 11. Review P1: every ACE must fit the grant-record table. A root list
  //     larger than the budget (each root can consume two records: resolved
  //     target + link) must be rejected BEFORE any ACE is written, so no
  //     explicit container ACE can be left unrecorded. Pass 129 --ro roots
  //     (the limit is 128) and assert: nonzero usage exit, and the SDDL of a
  //     granted dir is byte-identical before and after.
  const budgetDir = join(tmpdir(), `sdbx-budget-${process.pid}`);
  mkdirSync(budgetDir, { recursive: true });
  const budgetBefore = pathSddl(budgetDir);
  const budgetArgs = ["--profile", `${profile}-budget`, "--rw", work, "--cwd", work];
  for (let k = 0; k < 129; k++) budgetArgs.push("--ro", budgetDir);
  const budgetRun = spawnSync(sdbox, [...budgetArgs, "--", python.executable, "-c", "print('should-not-run')"], {
    encoding: "utf8", timeout: 60_000,
  });
  const budgetAfter = pathSddl(budgetDir);
  check("oversized root list is rejected before any ACE (P1)",
    budgetRun.status !== 0 && !/should-not-run/.test(budgetRun.stdout || "")
      && budgetBefore.length > 0 && budgetAfter === budgetBefore,
    `status=${budgetRun.status} before=${budgetBefore.slice(0, 100)} after=${budgetAfter.slice(0, 100)} err=${(budgetRun.stderr || "").trim().slice(0, 120)}`);
  try { rmSync(budgetDir, { recursive: true, force: true }); } catch { /* ignore */ }

  // 12. Review F14: the probe's own temp file must be granted and revoked even
  //     when TEMP/TMP resolves to a different final path. On the hosted
  //     Windows runner GetTempPathW() returns the 8.3 spelling
  //     (C:\Users\RUNNER~1\...) while final_path() expands it to the long
  //     path, and a junction TEMP does the same; grant_path() then reserves
  //     two record slots (resolved target + link) and a one-slot probe fails
  //     with appcontainer=fail:acl-0x8007000e before granting anything.
  //     Run --probe with TEMP and TMP pointed at a junction and assert: exit
  //     0 with appcontainer=ok, no residual container ACE on the link or the
  //     target, and the probe's temp file cleaned up again.
  const f14Base = mkdtempSync(join(tmpdir(), "sdbx-probe-junction-"));
  const f14Target = join(f14Base, "target");
  const f14Link = join(f14Base, "link");
  mkdirSync(f14Target);
  const f14Mklink = spawnSync("cmd.exe", ["/c", "mklink", "/J", f14Link, f14Target], {
    encoding: "utf8", timeout: 30_000,
  });
  const f14LinkBefore = pathSddl(f14Link);
  const f14TargetBefore = pathSddl(f14Target);
  const f14Probe = spawnSync(sdbox, ["--probe"], {
    encoding: "utf8", timeout: 60_000,
    env: { ...process.env, TEMP: f14Link, TMP: f14Link },
  });
  const f14LinkAfter = pathSddl(f14Link);
  const f14TargetAfter = pathSddl(f14Target);
  let f14Leftovers = [];
  try { f14Leftovers = readdirSync(f14Target); } catch { /* ignore */ }
  check("probe succeeds with a junction TEMP path (F14)",
    f14Mklink.status === 0 && f14Probe.status === 0 && /appcontainer=ok/.test(f14Probe.stdout || ""),
    `mklink=${f14Mklink.status} status=${f14Probe.status} out=${(f14Probe.stdout || "").trim()} ${f14Mklink.stderr || ""}`.trim());
  check("junction TEMP probe leaves no ACE on the link or target (F14)",
    f14LinkBefore.length > 0 && f14TargetBefore.length > 0
      && f14LinkAfter === f14LinkBefore && f14TargetAfter === f14TargetBefore,
    `link before=${f14LinkBefore.slice(0, 100)} after=${f14LinkAfter.slice(0, 100)} target before=${f14TargetBefore.slice(0, 100)} after=${f14TargetAfter.slice(0, 100)}`);
  check("junction TEMP probe cleans up its temp file (F14)",
    f14Leftovers.length === 0, `leftover=${f14Leftovers.join(",")}`);
  try { rmSync(f14Base, { recursive: true, force: true }); } catch { /* ignore */ }
} finally {
  try { rmSync(work, { recursive: true, force: true }); } catch { /* Windows may hold the python file briefly */ }
  try { rmSync(other, { recursive: true, force: true }); } catch { /* ignore */ }
  try {
    const packageDir = join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Packages", profile);
    rmSync(packageDir, { recursive: true, force: true });
  } catch { /* best effort cleanup */ }
}

if (failures) {
  console.error(`escape-check: ${failures} check(s) failed`);
  process.exit(1);
}
console.log("escape-check: all checks passed");
