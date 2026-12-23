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
//   7. a sandboxed process cannot read another --rw root it was not given.
//
// Requires sdbox.exe (node scripts/build-sdbox.mjs) and a python executable
// reachable on PATH (set SD_CHECK_PYTHON to override).

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const sdbox = join(here, "sdbox.exe");
const python = process.env.SD_CHECK_PYTHON || "python";
const work = mkdtempSync(join(tmpdir(), "sdbx-"));
const other = mkdtempSync(join(tmpdir(), "sdbx-other-"));
const profile = `sd-check-${process.pid}`;
let failures = 0;

function check(name, ok, detail = "") {
  if (ok) console.log(`ok   ${name}`);
  else { failures++; console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`); }
}

function sdboxRun(extra, args, timeout = 60_000) {
  return spawnSync(sdbox, [...extra, ...args], { encoding: "utf8", timeout });
}

try {
  if (!readFileSync(sdbox)) throw new Error("missing sdbox.exe");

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
    "--ro", dirname(python),
    "--ro", dirname(dirname(python)),
    "--ro", here,
    "--cwd", work,
  ], ["--", python, childScript, work, other]);
  const text = run.stdout || "";
  check("rw-write ok", /rw-write=ok/.test(text), text.trim());
  check("read user profile denied", /read-userprofile=denied:/.test(text), text.trim());
  check("list user profile denied", /list-userprofile=denied:/.test(text), text.trim());
  check("network denied", /network=denied:/.test(text), text.trim());
  check("unlisted root denied", /read-unlisted-root=denied:/.test(text), text.trim());

  const timeoutRun = sdboxRun([
    "--profile", profile,
    "--timeout-ms", "800",
    "--ro", dirname(python),
    "--ro", dirname(dirname(python)),
    "--cwd", work,
  ], ["--", python, "-c", "import time; time.sleep(30)"]);
  check("timeout returns 124", timeoutRun.status === 124, `status=${timeoutRun.status}`);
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
