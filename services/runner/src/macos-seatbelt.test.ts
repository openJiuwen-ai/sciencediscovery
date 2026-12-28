// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { after, before, test } = createTest(import.meta.url, { tags: ["category:ut", "os:macos", "arch:amd64", "arch:arm64", "sandbox:seatbelt"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";


import { detectSeatbeltCapability } from "@sciencediscovery/sandbox-capability";
import type { PermissionEpoch } from "@sciencediscovery/schema";

import { executePython, executeShell, type ExecutorConfig } from "./executor.js";
import type { EnvironmentStore } from "./environment-store.js";
import { EgressGatewayRegistry } from "./egress-gateway.js";
import { SessionEnvProfileStore } from "./session-env-profile.js";
import { ShellSessionManager } from "./shell-session-manager.js";
import { startRunnerServer } from "./server.js";

let dataDir = "";
let workspaceRoot = "";
let seatbeltUsable = false;

before(async () => {
  if (process.platform !== "darwin") return;
  seatbeltUsable = (await detectSeatbeltCapability("/usr/bin/sandbox-exec")).sandboxUsable;
  const testRoot = resolve(process.cwd(), ".tmp");
  await mkdir(testRoot, { recursive: true });
  dataDir = await mkdtemp(join(testRoot, "science-agent-seatbelt-"));
  workspaceRoot = join(dataDir, "projects", "project", "session", "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(join(dataDir, "not-mounted-secret.txt"), "must-not-leak\n");
});

after(async () => {
  if (dataDir) await rm(dataDir, { force: true, recursive: true });
});

function epoch(id: string): PermissionEpoch {
  return {
    createdAt: new Date().toISOString(),
    environmentRevisionId: "macos-test",
    id,
    mounts: [{ mode: "read-write", source: "workspace" }],
    networkPolicy: "none",
    reason: "macOS Seatbelt integration test",
    secretRefs: [],
    sessionId: "macos-session",
  };
}

function config(): ExecutorConfig {
  return {
    bwrapPath: "bwrap",
    dataDir,
    execTimeoutMs: 10_000,
    maxOutputBytes: 1_000_000,
    maxWorkspaceBytes: 10_000_000,
    sandboxProvider: "seatbelt",
    seatbeltPath: "/usr/bin/sandbox-exec",
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

test("macOS Seatbelt writes only the workspace and denies direct network", async (context) => {
  if (process.platform !== "darwin" || !seatbeltUsable) {
    assert.fail("Seatbelt is unavailable on this host");
    return;
  }
  const secret = join(dataDir, "not-mounted-secret.txt");
  // Seatbelt always routes egress through a runner-owned gateway, even when the
  // policy is "none" — the deny-all gateway is what fails closed. Without a
  // registry the execution is refused before the sandbox is built.
  const gateways = new EgressGatewayRegistry(dataDir, undefined, async () => [
    { address: "127.0.0.1", family: 4 },
  ]);
  try {
    const result = await executePython(config(), {
      agentId: "main",
      code: [
        "from pathlib import Path",
        "import socket",
        "Path('created.txt').write_text('seatbelt')",
        `try:\n Path(${JSON.stringify(secret)}).read_text(); print('secret=leaked')\nexcept OSError:\n print('secret=denied')`,
        "try:\n socket.create_connection(('1.1.1.1', 53), timeout=0.1); print('network=leaked')\nexcept OSError as error:\n print(f'network=denied:{error.errno}')",
      ].join("\n"),
      executionId: "macos-seatbelt-python",
      permissionEpoch: epoch("macos-python"),
      workspaceRoot,
    }, undefined, undefined, undefined, gateways);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.sandbox, "seatbelt");
    assert.match(result.stdout, /secret=denied/);
    assert.match(result.stdout, /network=denied:1/);
    assert.deepEqual(result.createdFiles, ["created.txt"]);
    assert.equal(await readFile(join(workspaceRoot, "created.txt"), "utf8"), "seatbelt");
  } finally {
    await gateways.close();
  }
});

test("macOS Seatbelt PTC permits the bridge and deny-all proxy while keeping sd_tools read-only", async (context) => {
  assert.ok(seatbeltUsable, "Seatbelt is unavailable on this host");
  const gateways = new EgressGatewayRegistry(dataDir);
  context.after(() => gateways.close());
  const token = randomUUID();
  const bridge = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}` || req.url !== "/v1/batch" || req.method !== "POST") {
      res.writeHead(403).end();
      return;
    }
    req.resume();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      ok: true, results: [{ ok: true, invocationId: "mac-ptc" }],
    }));
  });
  // A listening control port distinguishes a Seatbelt denial from ECONNREFUSED.
  const control = createServer();
  async function listen(server: typeof bridge) {
    await new Promise<void>((ready, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", ready);
    });
    context.after(() => new Promise<void>((done) => {
      server.close(() => done());
      server.closeAllConnections();
    }));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return address.port;
  }
  const port = await listen(bridge);
  const blockedPort = await listen(control);
  const code = `python3 - <<'PY'
import errno, http.client, os, socket, sys, urllib.parse
from pathlib import Path
import sd_tools

assert os.environ["SD_PTC_URL"] == "http://127.0.0.1:${port}"
batch = sd_tools.batch_call([{"sourceId": "pubmed", "toolId": "search", "arguments": {"query": "tp53"}}])
assert batch[0]["invocationId"] == "mac-ptc"
try:
    with Path(sd_tools.__file__).open("ab"):
        raise AssertionError("helper is writable")
except PermissionError:
    pass

proxy = urllib.parse.urlsplit(os.environ["HTTP_PROXY"])
conn = http.client.HTTPConnection(proxy.hostname, proxy.port, timeout=2)
conn.request("GET", "http://example.invalid/")
assert conn.getresponse().status == 403
conn.close()
for target in [("127.0.0.1", ${blockedPort}), ("192.0.2.1", 443)]:
    try:
        with socket.create_connection(target, timeout=1):
            raise AssertionError("unexpected connection to %r" % (target,))
    except OSError as exc:
        assert exc.errno in (errno.EPERM, errno.EACCES), exc

print("stdout=" + os.environ["SD_PTC_TOKEN"])
print("stderr=" + os.environ["SD_PTC_TOKEN"], file=sys.stderr)
PY`;
  const chunks: Buffer[] = [];
  const result = await executeShell(config(), {
    agentId: "main", code, executionId: "macos-seatbelt-ptc",
    permissionEpoch: epoch("macos-ptc"),
    ptcBridge: { kind: "tcp", port, token },
    workspaceRoot,
  }, undefined, undefined, gateways, undefined, (_stream, chunk) => chunks.push(chunk));
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.sandbox, "seatbelt");
  assert.equal(result.networkPolicy, "none");
  assert.match(result.stdout, /stdout=\[REDACTED\]/);
  assert.match(result.stderr, /stderr=\[REDACTED\]/);
  assert.equal(JSON.stringify(result).includes(token), false);
  const streamed = Buffer.concat(chunks).toString();
  assert.ok(streamed.includes("[REDACTED]"));
  assert.equal(streamed.includes(token), false);
});

test("macOS Seatbelt execution leaves no background process behind", async (context) => {
  if (process.platform !== "darwin" || !seatbeltUsable) {
    assert.fail("Seatbelt is unavailable on this host");
    return;
  }
  // #2278: Seatbelt has no PID namespace. A process the command left running
  // used to outlive the execution and keep writing the workspace afterwards.
  const gateways = new EgressGatewayRegistry(dataDir, undefined, async () => [
    { address: "127.0.0.1", family: 4 },
  ]);
  try {
    const result = await executeShell(config(), {
      agentId: "main",
      code: "sleep 30 >/dev/null 2>&1 & printf '%s' $!",
      executionId: "macos-seatbelt-descendant",
      permissionEpoch: epoch("macos-descendant"),
      workspaceRoot,
    }, undefined, undefined, gateways);
    assert.equal(result.exitCode, 0, result.stderr);
    const pid = Number(result.stdout.trim());
    assert.ok(Number.isInteger(pid) && pid > 1, `the command reported its background process as ${result.stdout}`);
    // Registered only now that there is a process to remove. A hook that ran
    // while the pid was still unset would signal this test's own process group.
    context.after(() => { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } });
    // The kill is asynchronous, so the process can still be visible for a moment.
    for (let waited = 0; alive(pid) && waited < 2_000; waited += 10) {
      await new Promise((done) => setTimeout(done, 10));
    }
    assert.equal(alive(pid), false, "the background process outlived the execution");
  } finally {
    await gateways.close();
  }
});

test("macOS Seatbelt reaches an allowed domain only through the runner gateway", async (context) => {
  if (process.platform !== "darwin" || !seatbeltUsable) {
    assert.fail("Seatbelt is unavailable on this host");
    return;
  }
  const target = createServer((_request, response) => response.end("gateway-ok"));
  await new Promise<void>((resolveListen, reject) => {
    target.once("error", reject);
    target.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = target.address();
  assert.ok(address && typeof address !== "string");
  const gateways = new EgressGatewayRegistry(dataDir, undefined, async () => [
    { address: "127.0.0.1", family: 4 },
  ]);
  const permissionEpoch: PermissionEpoch = {
    ...epoch("macos-network"),
    networkAccess: {
      allowPrivateNetwork: true,
      allowedDomains: [`runner.test:${address.port}`],
      egressProxyPolicy: "inherit",
      mode: "domain-allowlist",
      revision: `macos-localhost-${address.port}`,
    },
    networkPolicy: "domain-allowlist",
  };
  try {
    const result = await executePython(config(), {
      agentId: "main",
      code: `import urllib.request\nprint(urllib.request.urlopen('http://runner.test:${address.port}', timeout=2).read().decode())`,
      executionId: "macos-seatbelt-network",
      permissionEpoch,
      workspaceRoot,
    }, undefined, undefined, undefined, gateways);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout.trim(), "gateway-ok");
    assert.equal(result.networkPolicy, "domain-allowlist");
  } finally {
    await gateways.close();
    target.closeAllConnections();
    await new Promise<void>((resolveClose) => target.close(() => resolveClose()));
  }
});

test("macOS persistent shell retains cwd and exports inside one Seatbelt", async (context) => {
  if (process.platform !== "darwin" || !seatbeltUsable) {
    assert.fail("Seatbelt is unavailable on this host");
    return;
  }
  const profiles = new SessionEnvProfileStore();
  const gateways = new EgressGatewayRegistry(dataDir, undefined, async () => [
    { address: "127.0.0.1", family: 4 },
  ]);
  const manager = new ShellSessionManager({ ...config(), idleTimeoutMs: 0 }, profiles, gateways);
  const permissionEpoch = epoch("macos-shell");
  try {
    const first = await manager.execute({
      agentId: "main",
      code: "export SCIENCE_TEST_VALUE=kept; mkdir -p nested; cd nested; printf first",
      executionId: "macos-shell-1",
      kernelMode: "persistent",
      permissionEpoch,
      workspaceRoot,
    });
    const second = await manager.execute({
      agentId: "main",
      code: "printf %s \"$SCIENCE_TEST_VALUE\"",
      executionId: "macos-shell-2",
      kernelMode: "persistent",
      permissionEpoch,
      workspaceRoot,
    });
    assert.equal(first.stdout, "first");
    assert.equal(second.stdout, "kept");
    // Seatbelt mounts nothing, so the shell reports the directory it really runs
    // in, by its physical path (#2071).
    assert.equal(second.workingDirectory, await realpath(join(workspaceRoot, "nested")));
    assert.equal(second.environmentRevisionId, "system-shell-seatbelt-v1");
    // A cwd the shell stored as a host path is where the next ephemeral Shell
    // and Python start.
    const profile = profiles.get("macos-session", "main", permissionEpoch.id);
    const ephemeral = await executeShell(config(), {
      agentId: "main",
      code: "pwd -P",
      executionId: "macos-shell-3",
      permissionEpoch,
      workspaceRoot,
    }, undefined, profile, gateways);
    assert.equal(ephemeral.exitCode, 0, ephemeral.stderr);
    assert.equal(ephemeral.stdout.trim(), second.workingDirectory);
    const python = await executePython(config(), {
      agentId: "main",
      code: "import os; print(os.getcwd())",
      executionId: "macos-shell-4",
      permissionEpoch,
      workspaceRoot,
    }, undefined, undefined, profile, gateways);
    assert.equal(python.exitCode, 0, python.stderr);
    assert.equal(python.stdout.trim(), second.workingDirectory);
  } finally {
    await manager.close();
    await gateways.close();
  }
});

test("macOS ephemeral shell reports the workspace's host path", async (context) => {
  if (process.platform !== "darwin" || !seatbeltUsable) {
    assert.fail("Seatbelt is unavailable on this host");
    return;
  }
  const gateways = new EgressGatewayRegistry(dataDir, undefined, async () => [
    { address: "127.0.0.1", family: 4 },
  ]);
  try {
    const result = await executeShell(config(), {
      agentId: "main",
      code: "printf shell-ok > shell.txt",
      executionId: "macos-seatbelt-shell",
      permissionEpoch: epoch("macos-ephemeral-shell"),
      workspaceRoot,
    }, undefined, undefined, gateways);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.workingDirectory, workspaceRoot);
    assert.equal(result.environmentRevisionId, "system-shell-seatbelt-v1");
    // Only roots valid on the NEXT call are reported: the workspace. The
    // private temp directory is per-execution and is removed before the result
    // is returned (review F4), so it must not be advertised.
    assert.deepEqual(result.writableRoots, [workspaceRoot]);
    // And the reported root really is usable by the second execution.
    const second = await executeShell(config(), {
      agentId: "main",
      code: "printf again > again.txt && cat again.txt",
      executionId: "macos-seatbelt-shell-2",
      permissionEpoch: epoch("macos-ephemeral-shell-2"),
      workspaceRoot,
    }, undefined, undefined, gateways);
    assert.equal(second.exitCode, 0, second.stderr);
    assert.equal(second.stdout.trim(), "again");
    assert.deepEqual(second.writableRoots, [workspaceRoot]);
    for (const root of second.writableRoots ?? []) {
      assert.equal(await stat(root).then(() => true, () => false), true, root);
    }
  } finally {
    await gateways.close();
  }
});

test("macOS Seatbelt opens a workspace file through the path the shell reports", async (context) => {
  if (process.platform !== "darwin" || !seatbeltUsable) {
    assert.fail("Seatbelt is unavailable on this host");
    return;
  }
  const gateways = new EgressGatewayRegistry(dataDir, undefined, async () => [
    { address: "127.0.0.1", family: 4 },
  ]);
  try {
    // #2071: `pwd` used to answer /workspace, a name only `cd` could translate.
    // The path a Shell reports has to be one any command can open.
    const result = await executeShell(config(), {
      agentId: "main",
      code: [
        "printf notes > notes.md",
        "here=$(pwd)",
        `cat "$here/notes.md"`,
        `ls "$here/notes.md" >/dev/null && printf opened`,
      ].join("\n"),
      executionId: "macos-seatbelt-reported-path",
      permissionEpoch: epoch("macos-reported-path"),
      workspaceRoot,
    }, undefined, undefined, gateways);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, "notesopened");
    assert.equal(await realpath(result.workingDirectory), await realpath(workspaceRoot));
  } finally {
    await gateways.close();
  }
});

test("macOS Seatbelt lets a command use its own file descriptors and /dev/zero, and no other device", async (context) => {
  if (process.platform !== "darwin" || !seatbeltUsable) {
    assert.fail("Seatbelt is unavailable on this host");
    return;
  }
  // #2280: process substitution, /dev/std* and `dd if=/dev/zero` are routine
  // shell idioms that the profile used to deny. They go through the real
  // executor and the real profile here, because no CI host runs Seatbelt.
  const gateways = new EgressGatewayRegistry(dataDir, undefined, async () => [
    { address: "127.0.0.1", family: 4 },
  ]);
  try {
    const result = await executeShell(config(), {
      agentId: "main",
      code: [
        // Reading a descriptor the process already holds.
        "printf here > input.txt",
        "cat /dev/stdin < input.txt; printf .",
        "/usr/bin/python3 -c \"print(open('/dev/stdin').read().strip())\" < input.txt; printf .",
        "cat <(printf substitute); printf .",
        // Writing one reaches the pipe the Runner already captures.
        "printf out > /dev/stdout; printf .",
        "dd if=/dev/zero of=zeros.bin bs=1024 count=2 2>/dev/null; wc -c < zeros.bin | tr -d ' \\n'; printf .",
        "ls /dev/fd > /dev/null && printf listed",
        // Nothing else under /dev opens, and the zero source is not writable. The
        // shell reports a refused redirection on its own stderr, which the
        // grouping discards.
        "{ if printf x > /dev/zero; then printf wrote-zero; fi; } 2>/dev/null",
        "if ls /dev > /dev/null 2>&1; then printf listed-dev; fi",
      ].join("\n"),
      executionId: "macos-seatbelt-dev-nodes",
      permissionEpoch: epoch("macos-dev-nodes"),
      workspaceRoot,
    }, undefined, undefined, gateways);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, "here.here\n.substitute.out.2048.listed");
    assert.equal(result.stderr, "", "no command may be refused by the sandbox");
  } finally {
    await gateways.close();
  }
});

test("macOS Seatbelt reads the shim cache without opening or writing the temp directory", async (context) => {
  if (process.platform !== "darwin" || !seatbeltUsable) {
    assert.fail("Seatbelt is unavailable on this host");
    return;
  }
  // The Xcode shims cache under the per-user temp directory, which is outside
  // the workspace and therefore denied (#1799). They are granted *read* on that
  // one file and nothing else: no write, and no hold on the directory, so a
  // command that writes a sibling is still refused.
  //
  // Read-only is a decision, not an oversight. Measured with this profile and
  // the cache deleted first, `/usr/bin/python3` exits 0 with or without the
  // write rules, so the grant bought nothing the user could observe while
  // letting sandboxed code leave bytes in a cache that unsandboxed Xcode tools
  // of the same account read afterwards.
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const userTemp = (await promisify(execFile)("getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }))
    .stdout.trim();
  assert.notEqual(userTemp, "");
  const sibling = join(userTemp, `science-shim-denial-${process.pid}`);
  const gateways = new EgressGatewayRegistry(dataDir, undefined, async () => [
    { address: "127.0.0.1", family: 4 },
  ]);
  try {
    // The profile grants the cache read-only on purpose, so the assertion is
    // that the shim still works anyway — that is what the write grant was
    // buying, and it was buying nothing. The shim is invoked by its full path:
    // `PATH` prefers the Command Line Tools binary, which is not a shim and
    // never touches the cache.
    const cacheFile = join(userTemp, "xcrun_db");
    const quiet = await executeShell(config(), {
      agentId: "main",
      code: "/usr/bin/python3 -c 'print(1)'",
      executionId: "macos-shim-cache-ok",
      permissionEpoch: epoch("macos-shim-cache"),
      workspaceRoot,
    }, undefined, undefined, gateways);
    // The command works without the write grant — that is why it is gone — and
    // the model-facing stderr is clean: either the cache was there to read, or
    // D1 stripped the complaint about not being able to refresh it.
    assert.equal(quiet.exitCode, 0, quiet.stderr);
    assert.equal(quiet.stderr, "", "the shim's warning must not reach the model");

    // Read is granted; write is not. Stated as a direct attempt rather than by
    // deleting the cache and hoping nothing else recreates it: any other Xcode
    // shim of this account — an IDE, a build, `git` in another terminal — would
    // put the file back inside the window and fail the case without the sandbox
    // being wrong.
    const overwrite = await executeShell(config(), {
      agentId: "main",
      code: `printf x >> '${cacheFile}'`,
      executionId: "macos-shim-cache-write",
      permissionEpoch: epoch("macos-shim-cache"),
      workspaceRoot,
    }, undefined, undefined, gateways);
    assert.notEqual(overwrite.exitCode, 0, "the shim cache must not be writable from the sandbox");
    assert.match(overwrite.stderr, /Operation not permitted/u);

    const siblingWrite = await executeShell(config(), {
      agentId: "main",
      code: `printf x > '${sibling}'`,
      executionId: "macos-shim-cache-denied",
      permissionEpoch: epoch("macos-shim-cache"),
      workspaceRoot,
    }, undefined, undefined, gateways);
    assert.notEqual(siblingWrite.exitCode, 0, "the shim grant must not extend to its siblings");
    assert.match(siblingWrite.stderr, /Operation not permitted/u);
    assert.equal(siblingWrite.diagnostic?.code, "SANDBOX_WRITE_DENIED");
    assert.equal(siblingWrite.diagnostic?.path, sibling);
  } finally {
    await gateways.close();
  }
});

test("macOS Seatbelt does not label a read-only EPERM as a write denial", async () => {
  if (process.platform !== "darwin" || !seatbeltUsable) {
    assert.fail("Seatbelt is unavailable on this host");
    return;
  }
  const gateways = new EgressGatewayRegistry(dataDir, undefined, async () => [
    { address: "127.0.0.1", family: 4 },
  ]);
  try {
    const read = await executeShell(config(), {
      agentId: "main",
      code: "ls /Applications",
      executionId: "macos-seatbelt-read-denied",
      permissionEpoch: epoch("macos-read-denied"),
      workspaceRoot,
    }, undefined, undefined, gateways);
    assert.notEqual(read.exitCode, 0);
    assert.match(read.stderr, /Operation not permitted/u);
    assert.notEqual(read.diagnostic?.code, "SANDBOX_WRITE_DENIED");
    assert.equal(read.diagnostic?.code, "SANDBOX_PATH_DENIED");
    assert.equal(read.diagnostic?.path, "/Applications");
    assert.match(read.diagnostic?.instruction ?? "", /request_directory_access/u);
  } finally {
    await gateways.close();
  }
});

test("macOS a user-site package survives the run_shell that installed it, and stays in its workspace", async () => {
  // D4 + F6 end to end. The unit tests pin the path arithmetic; this pins the
  // property the arithmetic exists for, through the real executor and a real
  // Seatbelt profile: a package installed by one `run_shell` is importable by
  // the next, and a second workspace on the same runner cannot import it.
  //
  // The marker is written rather than `pip install`ed so the case does not need
  // an index or a network grant; `PYTHONUSERBASE` is what puts the directory on
  // `sys.path`, and that is the part under test.
  if (process.platform !== "darwin" || !seatbeltUsable) {
    assert.fail("Seatbelt is unavailable on this host");
    return;
  }
  const gateways = new EgressGatewayRegistry(dataDir, undefined, async () => [
    { address: "127.0.0.1", family: 4 },
  ]);
  const otherWorkspace = join(dataDir, "projects", "other", "session", "workspace");
  await mkdir(otherWorkspace, { recursive: true });
  try {
    // Install: the interpreter reports where it will look, and the test writes
    // the module there, so the location comes from the sandbox rather than from
    // a path this test recomputes and could get wrong.
    const probe = await executeShell(config(), {
      agentId: "main",
      code: "/usr/bin/python3 -c 'import site; print(site.getusersitepackages())'",
      executionId: "macos-user-site-probe",
      permissionEpoch: epoch("macos-user-site"),
      workspaceRoot,
    }, undefined, undefined, gateways);
    assert.equal(probe.exitCode, 0, probe.stderr);
    const sitePackages = probe.stdout.trim();
    assert.ok(sitePackages !== "", "the interpreter must report a user site");
    await mkdir(sitePackages, { recursive: true });
    await writeFile(join(sitePackages, "seatbelt_user_site_marker.py"), "VALUE = 'persisted'\n");

    // A later execution imports it: the persistence #1799 asked for.
    const imported = await executeShell(config(), {
      agentId: "main",
      code: "/usr/bin/python3 -c 'import seatbelt_user_site_marker as m; print(m.VALUE)'",
      executionId: "macos-user-site-import",
      permissionEpoch: epoch("macos-user-site"),
      workspaceRoot,
    }, undefined, undefined, gateways);
    assert.equal(imported.exitCode, 0, imported.stderr);
    assert.equal(imported.stdout.trim(), "persisted");

    // A different workspace on the same runner must not see it. Without this the
    // base could be runner-global again and this case would still pass.
    const leaked = await executeShell(config(), {
      agentId: "main",
      code: "/usr/bin/python3 -c 'import seatbelt_user_site_marker'",
      executionId: "macos-user-site-other-workspace",
      permissionEpoch: epoch("macos-user-site"),
      workspaceRoot: otherWorkspace,
    }, undefined, undefined, gateways);
    assert.notEqual(leaked.exitCode, 0, "another workspace must not import this workspace's user site");
    assert.match(leaked.stderr, /ModuleNotFoundError/u);
  } finally {
    await gateways.close();
    await rm(otherWorkspace, { force: true, recursive: true });
  }
});

test("macOS Seatbelt writes an authorized external environment and refuses an unauthorized one", async (context) => {
  if (process.platform !== "darwin" || !seatbeltUsable) {
    assert.fail("Seatbelt is unavailable on this host");
    return;
  }
  const prefix = await mkdtemp(join(dataDir, "external-macos-"));
  const marker = join(prefix, "written.txt");
  const interpreter = await realpath("/usr/bin/python3");
  const gateways = new EgressGatewayRegistry(dataDir, undefined, async () => [
    { address: "127.0.0.1", family: 4 },
  ]);
  const storeFor = (writable: boolean) => ({
    capability: { available: true },
    resolveRuntimeForRequest: () => ({
      environment: { id: "external-macos-test", kind: "external" },
      interpreterPath: interpreter,
      prefixPath: prefix,
      revision: { id: "external-rev-macos-test" },
      writable,
    }),
  }) as unknown as EnvironmentStore;
  const code = [
    "from pathlib import Path",
    "try:",
    ` Path(${JSON.stringify(marker)}).write_text('ok'); print('write=ok')`,
    "except OSError as error:",
    " print(f'write=denied:{error.errno}')",
  ].join("\n");
  const run = async (writable: boolean) => await executePython(config(), {
    agentId: "main",
    code,
    executionId: `macos-external-${writable ? "authorized" : "read-only"}`,
    permissionEpoch: epoch(`macos-external-${writable ? "authorized" : "read-only"}`),
    workspaceRoot,
  }, undefined, storeFor(writable), undefined, gateways);
  try {
    const authorized = await run(true);
    assert.equal(authorized.exitCode, 0, authorized.stderr);
    assert.match(authorized.stdout, /write=ok/u);
    assert.equal(await readFile(marker, "utf8"), "ok");
    await rm(marker, { force: true });

    const readOnly = await run(false);
    assert.equal(readOnly.exitCode, 0, readOnly.stderr);
    assert.match(readOnly.stdout, /write=denied/u);
  } finally {
    await gateways.close();
    await rm(prefix, { force: true, recursive: true });
  }
});

test("macOS runner starts healthy and reports the real sandbox capabilities", async (context) => {
  if (process.platform !== "darwin" || !seatbeltUsable) {
    assert.fail("Seatbelt is unavailable on this host");
    return;
  }
  const server = await startRunnerServer({
    ...config(),
    authToken: "macos-runner-test",
    host: "127.0.0.1",
    npuBrokerEnabled: false,
    port: 0,
    scientificEnvsEnabled: false,
  });
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const response = await fetch(`http://127.0.0.1:${address.port}/health`, { headers: { authorization: "Bearer macos-runner-test" } });
    assert.equal(response.status, 200);
    const health = await response.json() as Record<string, unknown>;
    assert.equal(health.sandbox, "seatbelt");
    assert.equal(health.noNewPrivileges, false);
    assert.equal(health.seccompBaseline, null);
    assert.deepEqual((health.sandboxNetwork as { modes: string[] }).modes, ["none", "domain-allowlist", "open"]);
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});

test("macOS Seatbelt labels a curl output write refused by the sandbox as a write denial", async () => {
  if (process.platform !== "darwin" || !seatbeltUsable) {
    assert.fail("Seatbelt is unavailable on this host");
    return;
  }
  const gateways = new EgressGatewayRegistry(dataDir, undefined, async () => [
    { address: "127.0.0.1", family: 4 },
  ]);
  try {
    await writeFile(join(workspaceRoot, "curl-source.txt"), "curl-source\n");
    const refused = await executeShell(config(), {
      agentId: "main",
      code: `curl -sS -o /tmp/issue2406-curl.out file://${workspaceRoot}/curl-source.txt`,
      executionId: "macos-seatbelt-curl-denied",
      permissionEpoch: epoch("macos-curl-denied"),
      workspaceRoot,
    }, undefined, undefined, gateways);
    assert.notEqual(refused.exitCode, 0);
    assert.equal(refused.diagnostic?.code, "SANDBOX_WRITE_DENIED");
    assert.match(refused.diagnostic?.instruction ?? "", /not a network failure/);
    assert.match(refused.diagnostic?.instruction ?? "", /curl -o \.\/download\.out/);
    const allowed = await executeShell(config(), {
      agentId: "main",
      code: `curl -sS -o ./curl-output.out file://${workspaceRoot}/curl-source.txt && cat ./curl-output.out`,
      executionId: "macos-seatbelt-curl-allowed",
      permissionEpoch: epoch("macos-curl-allowed"),
      workspaceRoot,
    }, undefined, undefined, gateways);
    assert.equal(allowed.exitCode, 0, allowed.stderr);
    assert.match(allowed.stdout, /curl-source/);
    assert.equal(allowed.diagnostic, undefined);
  } finally {
    await gateways.close();
  }
});
