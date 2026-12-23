// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, chown, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { RemoteComputeClient } from "../../packages/executor/src/remote-compute.js";
import { cleanupTempDir } from "../../services/api/src/testing/temp-dir.js";
import { observe } from "./runner-process.js";

const run = promisify(execFile);
export async function ownedSshd(t: TestContext) {
  assert.equal(process.getuid?.(), 0, "the private OpenSSH mount/passwd namespace requires root");
  const sshd = process.env.SCIENCE_AGENT_TEST_SSHD ?? "/usr/sbin/sshd";
  const helpers = process.env.SCIENCE_AGENT_TEST_SSHD_HELPERS ?? "/usr/lib/openssh";
  const root = await mkdtemp(resolve(tmpdir(), "sd-ssh-st-")); await chmod(root, 0o755);
  const home = resolve(root, "home"); await mkdir(home); await chown(home, 1000, 1000);
  const xdg = resolve(root, "xdg"); await mkdir(xdg); await chown(xdg, 1000, 1000);
  const temporary = resolve(xdg, "tmp"); await mkdir(temporary); await chown(temporary, 1000, 1000);
  const key = resolve(root, "client-key"), hostKey = resolve(root, "host-key");
  for (const file of [key, hostKey]) await run("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", file]);
  await copyFile(`${key}.pub`, resolve(root, "authorized_keys")); await chmod(resolve(root, "authorized_keys"), 0o644);
  const users = (await readFile("/etc/passwd", "utf8")).trimEnd().split("\n")
    .filter(line => !/^(sshd|science-st):/.test(line));
  const passwd = [
    ...users,
    "sshd:NP:65534:65534:owned privsep:/nonexistent:/usr/sbin/nologin",
    `science-st:NP:1000:1000:owned SSH test:${home}:/bin/sh`,
    "",
  ].join("\n");
  await writeFile(resolve(root, "passwd"), passwd); await chmod(resolve(root, "passwd"), 0o644);
  const listener = createServer(); await new Promise<void>(done => listener.listen(0, "127.0.0.1", done));
  const address = listener.address(); assert.ok(address && typeof address === "object"); const port = address.port;
  await new Promise<void>(done => listener.close(() => done()));
  const config = resolve(root, "sshd_config");
  await writeFile(config, ["ListenAddress 127.0.0.1", `Port ${port}`, `HostKey ${hostKey}`, `PidFile ${root}/sshd.pid`,
    `AuthorizedKeysFile ${root}/authorized_keys`, "StrictModes no", "PasswordAuthentication no", "KbdInteractiveAuthentication no", "UsePAM no",
    "PermitRootLogin no", "AllowUsers science-st", "LogLevel VERBOSE", "Subsystem sftp internal-sftp", "AllowTcpForwarding yes", "AllowStreamLocalForwarding yes",
    `SetEnv XDG_DATA_HOME=${xdg} TMPDIR=${temporary} SCIENTIFIC_ENVS=0`, "PrintMotd no"].join("\n") + "\n");
  let daemon: ReturnType<typeof spawn> | undefined, output = "";
  const start = async () => {
    daemon = spawn("/usr/bin/bwrap", ["--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--ro-bind", "/", "/",
      "--ro-bind", resolve(root, "passwd"), "/etc/passwd", "--bind", root, root, "--ro-bind", helpers, "/usr/lib/openssh",
      "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/run", "--dir", "/run/sshd", "--", sshd, "-D", "-e", "-f", config],
      { stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, LD_LIBRARY_PATH: resolve(dirname(helpers), "x86_64-linux-gnu") } });
    daemon.stdout!.on("data", bytes => { output += bytes; }); daemon.stderr!.on("data", bytes => { output += bytes; });
    await observe(async () => output, text => text.includes(`Server listening on 127.0.0.1 port ${port}`) || daemon!.exitCode !== null, "owned OpenSSH daemon starts");
    assert.equal(daemon.exitCode, null, output);
  };
  const stop = async () => {
    if (!daemon || daemon.exitCode !== null || daemon.signalCode !== null) return;
    const end = once(daemon, "exit"); process.kill(-daemon.pid!, "SIGTERM"); await end;
  };
  t.after(async () => {
    try { await stop(); }
    finally { await cleanupTempDir(root, { label: "owned-sshd dataDir" }); }
  });
  await start();
  const untrusted = { destination: "127.0.0.1", port, credentials: { username: "science-st", privateKey: await readFile(key, "utf8") } };
  const client = new RemoteComputeClient("/unused-owned-ssh-config"); t.after(() => client.close());
  const challenge = await client.readHostKey(untrusted).catch(error => { throw new Error(String(error) + "\n" + output); });
  const access = { ...untrusted, trustedHostKey: { algorithm: challenge.algorithm, fingerprint: challenge.fingerprint } };
  const capabilities = await client.probe(access).catch(error => { throw new Error(String(error) + "\n" + output); });
  assert.equal(capabilities.platform, "Linux", output);
  return { root, home, xdg, port, client, access, capabilities, output: () => output, stop, start, hostKey,
    rotateKey: async () => { await stop(); await rm(hostKey); await rm(`${hostKey}.pub`); await run("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", hostKey]); output = ""; await start(); } };
}
