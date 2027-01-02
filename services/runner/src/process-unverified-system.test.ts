// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, readlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { executionOwner, observe, runnerProcess } from "../../../test/helpers/runner-process.js";

const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap", "status:external", "fixture:privileged"] });
test("R2C-RUN-003 actual ptrace-held sandbox exit makes cancellation unverified and fences only its workspace", { timeout: 90_000 }, async t => {
  assert.equal(process.getuid?.(), 0, "real ptrace fixture requires root CAP_SYS_PTRACE");
  const runner = await runnerProcess(t, { terminationGraceMs: 500 });
  assert.equal((await runner.submit("unobserved-kill", "echo entered > entered; sleep 60")).status, 202);
  await observe(() => readFile(resolve(runner.workspace, "entered"), "utf8").catch(() => ""), text => text === "entered\n", "real sandbox workload entered");
  const children = (await readFile(`/proc/${runner.child.pid}/task/${runner.child.pid}/children`, "utf8")).trim().split(/\s+/u);
  let target: string | undefined;
  for (const pid of children) if ((await readlink(`/proc/${pid}/exe`).catch(() => "")).endsWith("/bwrap")) target = pid;
  assert.ok(target, "locate the Runner's actual bwrap monitor");
  const ready = resolve(runner.root, "tracer-ready"), held = resolve(runner.root, "tracer-held"), release = resolve(runner.root, "tracer-release");
  const source = `import ctypes,os,sys,time
from pathlib import Path
pid=int(sys.argv[1]);libc=ctypes.CDLL(None,use_errno=True)
def ptrace(request,data=0):
 if libc.ptrace(request,pid,0,data)!=0: raise OSError(ctypes.get_errno(),'ptrace')
ptrace(0x4206,0x40)
Path(sys.argv[2]).write_text('attached')
_,status=os.waitpid(pid,0x40000000)
assert os.WIFSTOPPED(status) and status>>16==6, status
Path(sys.argv[3]).write_text('actual PTRACE_EVENT_EXIT held')
while not Path(sys.argv[4]).exists(): time.sleep(.01)
ptrace(7)
os.waitpid(pid,0x40000000)
`;
  const tracer = spawn("python3", ["-c", source, target, ready, held, release], { stdio: ["ignore", "pipe", "pipe"] });
  let output = ""; tracer.stderr.on("data", bytes => { output += bytes; });
  runner.beforeStop.unshift(async () => { if (tracer.exitCode === null && tracer.signalCode === null) { await writeFile(release, ""); const ended = once(tracer, "exit"); tracer.kill("SIGTERM"); await ended; } });
  await observe(() => readFile(ready, "utf8").catch(() => output), text => text === "attached", "actual ptrace attach succeeds");
  const owner = new URLSearchParams(executionOwner);
  assert.equal((await runner.request(`/shell-executions/unobserved-kill/cancel?${owner}`, "POST", {})).status, 202);
  await observe(() => readFile(held, "utf8").catch(() => output), text => text.includes("PTRACE_EVENT_EXIT"), "kernel holds actual killed monitor at exit event");
  const unknown = await runner.terminal("unobserved-kill");
  assert.equal(unknown.state, "unknown", JSON.stringify(unknown)); assert.equal(unknown.finishedAt, undefined); assert.equal(unknown.version, undefined);
  assert.equal(unknown.evidence?.processTerminated, undefined); assert.match(unknown.error ?? "", /could not be verified/u);
  assert.equal((await runner.submit("fenced", "echo wrong > forbidden")).status, 409);
  const other = resolve(runner.root, "projects", "ptrace-other", "sessions", "safe", "workspace"); await mkdir(other, { recursive: true });
  assert.equal((await runner.submit("ptrace-safe", "echo safe > result", { workspaceRoot: other })).status, 202);
  assert.equal((await runner.terminal("ptrace-safe")).state, "completed");
  const exited = once(tracer, "exit"); await writeFile(release, ""); assert.equal((await exited)[0], 0, output);
  assert.equal((await runner.get("unobserved-kill")).state, "unknown", "releasing tracer cannot manufacture an authoritative completed receipt");
});
